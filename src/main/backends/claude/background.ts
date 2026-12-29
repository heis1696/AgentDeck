import type { BackendBackgroundObservation, BackendSessionEvents, BackgroundWaitMonitorRequest } from '../types'
import { jsonString, type JsonObject } from '../cli-common'
import { attachBackgroundWaitMonitor, bgDrainGraceMs, bgStaleCapMs, bgWaitCapMs, buildBackgroundWaitSnapshot, formatBgDuration, type BackgroundTaskRecord } from '../background-tasks'
import { createClaudePidObserver } from './pid-registry'
import type { ClaudeBgState, ClaudeSettlementState, ClaudeTurnConfig, ClaudeUsageState } from './types'

/** 显式终态通知的 outcome 映射：仅对明确终态状态定性，缺失或未识别状态返回 undefined（保持 unknown，绝不捏造成功/失败） */
const CLAUDE_SUCCESS_STATUSES = new Set(['completed', 'succeeded', 'ok'])
const CLAUDE_FAILED_STATUSES = new Set([
  'failed', 'error', 'killed', 'cancelled', 'canceled',
  'timed_out', 'timeout', 'expired', 'aborted'
])

/** 创建后台任务台账与等待态（以 background_tasks_changed 为权威全量同步源） */
export function createClaudeBgState(
  events: BackendSessionEvents,
  usage: ClaudeUsageState,
  settlement: ClaudeSettlementState,
  config?: Pick<ClaudeTurnConfig, 'workdir' | 'pidRegistry'>
): ClaudeBgState {
  const pidObserver = createClaudePidObserver({
    getPid: () => settlement.processPid,
    getSessionId: () => settlement.sessionId,
    workdir: config?.workdir ?? '',
    isActive: () => !settlement.settled && state.bgWaiting && !settlement.runner?.isDetached()
  }, config?.pidRegistry)
  // ---- 后台任务台账与等待态（以 background_tasks_changed 为权威全量同步源） ----
  const state: ClaudeBgState = {
    bgTasks: new Map<string, BackgroundTaskRecord>(),
    bgFirstSeen: new Map<string, number>(),
    bgLabelsById: new Map<string, string>(),
    sawBackgroundTask: false,
    bgWaiting: false,
    bgWaitSince: 0,
    drainTimer: undefined,
    drainGen: 0,
    bgWaitController: undefined,
    bgWaitProgress: undefined,
    bgWaitTaskLiveness: undefined,
    bgWaitRemainingBudgetMs: undefined,
    bgWaitDrainStartedMono: undefined,
    bgWaitDrainClock: undefined,
    // ---- M3 观测信号（只增发可选 onMonitorSignal；调用方未提供时零开销，不改任何静默/上限裁决）----
    bgTerminalEmitted: new Set<string>(),
    bgStatusById: new Map<string, string>(),
    lastPidEvidence: undefined,
    lastVerifiedPidInstanceId: undefined,
    clearDrainTimer: () => {
      state.drainGen++
      if (state.drainTimer) { clearTimeout(state.drainTimer); state.drainTimer = undefined }
    },
    clearBgTimers: (
      outcome: 'settled' | 'manual-complete' | 'released' = 'released',
      releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
    ) => {
      state.clearDrainTimer()
      state.bgWaitProgress = undefined
      state.bgWaitTaskLiveness = undefined
      state.bgWaitRemainingBudgetMs = undefined
      state.bgWaitDrainStartedMono = undefined
      state.bgWaitDrainClock = undefined
      state.lastPidEvidence = undefined
      state.lastVerifiedPidInstanceId = undefined
      pidObserver.clear()
      const ctrl = state.bgWaitController
      state.bgWaitController = undefined
      ctrl?.finish(outcome, releaseReason)
    },
    exitBgWait: (
      outcome: 'settled' | 'manual-complete' | 'released' = 'settled',
      releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
    ) => {
      if (!state.bgWaiting) return
      state.bgWaiting = false
      state.clearBgTimers(outcome, releaseReason)
      settlement.runner?.resumeIdle()
      events.onBackgroundWait?.(null)
    },
    bgSnapshot: () =>
      buildBackgroundWaitSnapshot({
        since: state.bgWaitSince,
        tasks: [...state.bgTasks.values()].map((t) => {
          const liveness = state.bgWaitTaskLiveness?.[t.taskId]
          return liveness ? { ...t, liveness } : t
        }),
        canCompleteNow: true,
        ...(state.bgWaitProgress ? { progress: state.bgWaitProgress } : {})
      }),
    bgLabels: () => [...state.bgTasks.values()].map((t) => t.label).join('、'),
    bgNotificationOutcome: (status: string | undefined): 'succeeded' | 'failed' | 'lost' | undefined => {
      const normalized = status?.trim().toLowerCase()
      if (!normalized) return undefined
      if (CLAUDE_SUCCESS_STATUSES.has(normalized)) return 'succeeded'
      if (normalized === 'lost') return 'lost'
      if (CLAUDE_FAILED_STATUSES.has(normalized)) return 'failed'
      return undefined
    },
    /** 载荷输出文件路径线索（output_file / outputPath / log_path 任一非空字符串） */
    bgOutputPathOf: (rec: JsonObject): string | undefined => {
      for (const key of ['output_file', 'outputPath', 'log_path']) {
        const value = jsonString(rec[key])
        if (value) return value
      }
      return undefined
    },
    /** 台账条目 → 观测信号正文（缺省键不带；inTurn=回合内与否、sessionId 随当前会话） */
    bgObservation: (
      rec: BackgroundTaskRecord,
      event: BackendBackgroundObservation['event'],
      extra?: { status?: string; outcome?: BackendBackgroundObservation['outcome'] }
    ): BackendBackgroundObservation => ({
      event,
      providerTaskId: rec.taskId,
      providerSessionId: settlement.sessionId || undefined,
      ...(state.lastVerifiedPidInstanceId
        && settlement.processPid !== undefined
        && state.lastPidEvidence?.pid === settlement.processPid
        && state.lastPidEvidence?.sessionId === settlement.sessionId
        ? { providerInstanceId: state.lastVerifiedPidInstanceId }
        : {}),
      kind: rec.kind ?? 'other',
      label: rec.label,
      ...(rec.toolName ? { toolName: rec.toolName } : {}),
      ...(rec.command ? { command: rec.command } : {}),
      ...(rec.outputPath ? { outputPath: rec.outputPath } : {}),
      ...(rec.outputBytes !== undefined ? { outputBytes: rec.outputBytes } : {}),
      ...(rec.outputSignature !== undefined ? { outputSignature: rec.outputSignature } : {}),
      ...(rec.cancellable !== undefined ? { cancellable: rec.cancellable } : {}),
      startedAt: rec.startedAt,
      lastActivityAt: rec.lastActivityAt,
      ...(extra?.status ? { status: extra.status } : {}),
      ...(extra?.outcome ? { outcome: extra.outcome } : {}),
      inTurn: !state.bgWaiting
    }),
    emitBgSignal: (
      rec: BackgroundTaskRecord,
      event: BackendBackgroundObservation['event'],
      extra?: { status?: string; outcome?: BackendBackgroundObservation['outcome'] }
    ) => events.onMonitorSignal?.({ type: 'background-task', observation: state.bgObservation(rec, event, extra) }),
    /** task_notification / 静默移除共用的 terminal 发射入口（exactly-once） */
    emitBgTerminal: (
      rec: BackgroundTaskRecord,
      extra: { status?: string; outcome?: BackendBackgroundObservation['outcome'] }
    ) => {
      if (state.bgTerminalEmitted.has(rec.taskId)) return
      state.bgTerminalEmitted.add(rec.taskId)
      state.emitBgSignal(rec, 'terminal', extra)
    },
    /** 按需关联校验当前会话 Claude 主进程的 sessions/<pid>.json（仅作进程身份/存活补证，绝不推进进展或伪造终态） */
    queryPidRegistryTask: async (taskId: string, signal?: AbortSignal) => {
      if (settlement.settled || !state.bgWaiting || settlement.runner?.isDetached() || !state.bgTasks.has(taskId)) {
        return null
      }
      const evidence = await pidObserver.probe(taskId, signal)
      if (settlement.settled || !state.bgWaiting || settlement.runner?.isDetached() || !state.bgTasks.has(taskId)) {
        return null
      }
      state.lastPidEvidence = evidence
      if (evidence.verdict === 'verified' && evidence.trusted && evidence.hostLiveness === 'alive') {
        state.lastVerifiedPidInstanceId = evidence.providerInstanceId
        return { kind: 'output', status: 'started' }
      }
      state.lastVerifiedPidInstanceId = undefined
      return { kind: 'output', status: 'unknown' }
    },
    /** 挂载唯一后台等待监测句柄（首次进入等待或排水窗重现后台任务时复用，重入严格按单调剩余总预算扣减，§8） */
    attachBgWaitController: () => {
      if (state.bgWaitController) {
        const oldCtrl = state.bgWaitController
        state.bgWaitController = undefined
        if (oldCtrl.remainingTotalMs) state.bgWaitRemainingBudgetMs = oldCtrl.remainingTotalMs()
        oldCtrl.finish('released', 'superseded')
      }
      let remainingTotalMs = state.bgWaitRemainingBudgetMs ?? bgWaitCapMs()
      if (state.bgWaitDrainStartedMono !== undefined) {
        const nowMono = state.bgWaitDrainClock ? state.bgWaitDrainClock() : performance.now()
        const drainElapsed = Math.max(0, nowMono - state.bgWaitDrainStartedMono)
        remainingTotalMs = Math.max(0, remainingTotalMs - drainElapsed)
        state.bgWaitRemainingBudgetMs = remainingTotalMs
        state.bgWaitDrainStartedMono = undefined
        state.bgWaitDrainClock = undefined
      }
      const monitorReq: BackgroundWaitMonitorRequest = {
        since: state.bgWaitSince,
        totalMs: remainingTotalMs,
        tasks: () => [...state.bgTasks.values()].map((t) => ({
          taskId: t.taskId,
          label: t.label,
          kind: t.kind,
          startedAt: t.startedAt,
          lastActivityAt: t.lastActivityAt,
          outputPath: t.outputPath,
          outputBytes: t.outputBytes,
          outputSignature: t.outputSignature
        })),
        queryTask: (taskId, signal) => state.queryPidRegistryTask(taskId, signal),
        onStateChange: (update) => {
          if (settlement.settled || !state.bgWaiting || state.bgTasks.size === 0) return
          const prevProgress = state.bgWaitProgress
          state.bgWaitProgress = update.progress
          state.bgWaitTaskLiveness = update.taskLiveness
          events.onBackgroundWait?.(state.bgSnapshot())
          if (update.progress === 'stalled' && prevProgress !== 'stalled') {
            settlement.emit({ kind: 'status', text: `⏳ 后台任务持续 ${formatBgDuration(bgStaleCapMs())} 无新输出（存活状态未知，未自动取消：${state.bgLabels()}），继续等待或手动跳过` })
          }
        },
        onCapped: () => {
          if (settlement.settled || !state.bgWaiting) return
          if (state.bgTasks.size === 0) {
            // 兜底防线：台账已空时触顶绝不得静默吞掉导致 CLI/宿主看门狗永久冻结
            state.exitBgWait('released')
            settlement.finishWithLatest(false)
            return
          }
          // I06/I07：总上限到期绝不按 ok:true 成功收尾，绝不调用 runner.kill() 树杀后台子进程（改走 runner.detach() 释放逻辑回合与空闲看门狗），
          // 不把首回合半截回复发成 final，保留已累加用量，并经结构化 endReason 禁止自动重试
          const capError = `等待后台任务达到总上限（${formatBgDuration(bgWaitCapMs())}），结果尚未确认（未取消后台任务：${state.bgLabels()}）`
          try {
            settlement.emit({ kind: 'status', text: `⚠ ${capError}` })
            settlement.finish(false, usage.latestResult?.response ?? '', capError, { suppressFinal: true, waitOutcome: 'released', endReason: 'background-wait-capped' })
          } finally {
            settlement.runner?.detach()
          }
        },
        onReleased: (reason) => {
          if (settlement.settled || !state.bgWaiting) return
          const degradedError = reason === 'caller-inactive'
            ? `后台任务等待已随运行失活释放，结果尚未确认（未取消后台任务：${state.bgLabels()}）`
            : `后台任务监测已降级或释放，结果尚未确认（未取消后台任务：${state.bgLabels()}）`
          try {
            settlement.emit({ kind: 'status', text: `⚠ ${degradedError}` })
            settlement.finish(false, usage.latestResult?.response ?? '', degradedError, { suppressFinal: true, waitOutcome: 'released', endReason: 'background-wait-degraded' })
          } finally {
            settlement.runner?.detach()
          }
        }
      }
      const nextCtrl = events.onBackgroundWaitStart
        ? events.onBackgroundWaitStart(monitorReq)
        : attachBackgroundWaitMonitor(monitorReq)
      // 若 remainingTotalMs===0 在 open() 内同步触发 capped 并收尾，绝不反写已终结句柄
      if (state.bgWaiting && !settlement.settled) state.bgWaitController = nextCtrl
    },
    /** 进入后台等待态：状态行 + onBackgroundWait 快照 + 心跳续命 + MonitorManager 唯一裁决（M4） */
    enterBgWait: () => {
      state.clearDrainTimer()
      if (state.bgWaiting) {
        // 已在等待（回调回合又启动了新后台任务）：若此前已交权给排水窗则重挂唯一监测器，否则通知集合进展
        if (!state.bgWaitController) state.attachBgWaitController()
        else state.bgWaitController.noteProgress(`claude:reenter:${[...state.bgTasks.keys()].sort().join(',')}:${Date.now()}`, 'target-status')
        if (state.bgWaiting && !settlement.settled) events.onBackgroundWait?.(state.bgSnapshot())
        return
      }
      state.bgWaiting = true
      state.bgWaitSince = Date.now()
      state.bgWaitRemainingBudgetMs = bgWaitCapMs()
      state.bgWaitDrainStartedMono = undefined
      state.bgWaitDrainClock = undefined
      state.bgWaitProgress = undefined
      state.bgWaitTaskLiveness = undefined
      settlement.emit({ kind: 'status', text: `⏳ 后台任务还在跑（${state.bgTasks.size} 个：${state.bgLabels()}），跑完会自动继续` })
      events.onBackgroundWait?.(state.bgSnapshot())
      // M6（I05 / §2.2）：进入 post-turn 后台等待时冻结一次性 CLI 进程空转监测（宿主同步冻结回合看门狗），
      // 彻底撤除靠 heartbeatTimer 伪造心跳续命看门狗的旧机制，由 background-task 监测器唯一裁决。
      settlement.runner?.pauseIdle()
      state.attachBgWaitController()
    },
    /** 台账已清空但进程未退：等 runner.exited 收口；宽限兜底防异常挂死（收到回调新事件或台账重非空即取消） */
    armDrainGrace: (customMs?: number) => {
      if (state.drainTimer || state.bgTasks.size > 0 || settlement.settled) return
      const ms = customMs ?? bgDrainGraceMs()
      const myGen = ++state.drainGen
      state.drainTimer = setTimeout(() => {
        state.drainTimer = undefined
        if (settlement.settled || state.bgTasks.size > 0 || myGen !== state.drainGen) return
        settlement.finishWithLatest(false)
        void settlement.runner?.kill().catch(() => {})
      }, ms)
    },
    /** 逃生舱：跳过后台任务等待（显式人工裁决 manual-complete），按当前已有回复正常完成本逻辑回合 */
    completeBackgroundWait: async (): Promise<{ ok: boolean; error?: string }> => {
      if (settlement.settled || !state.bgWaiting || !usage.latestResult) return { ok: false, error: '当前不在后台任务等待中' }
      settlement.emit({ kind: 'status', text: `✓ 已跳过后台任务等待（已等 ${formatBgDuration(Date.now() - state.bgWaitSince)}，仍有 ${state.bgTasks.size} 个后台任务在跑），按当前回复完成本回合` })
      state.exitBgWait('manual-complete')
      settlement.finish(true, usage.latestResult.response, undefined, { waitOutcome: 'manual-complete' })
      void settlement.runner?.kill().catch(() => {})
      return { ok: true }
    }
  }
  return state
}
