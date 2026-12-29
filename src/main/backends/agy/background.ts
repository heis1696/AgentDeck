import type { BackendBackgroundObservation, BackendSessionEvents, BackgroundWaitMonitorRequest } from '../types'
import type { BackgroundTaskKind } from '../../../shared/types'
import { attachBackgroundWaitMonitor, bgStaleCapMs, bgWaitCapMs, buildBackgroundWaitSnapshot, formatBgDuration, type BackgroundTaskRecord } from '../background-tasks'
import { statAgyBackgroundLog } from '../agy-transcript'
import type { AgyBgState, AgySettlementState, AgyStepState, AgyTranscriptState, AgyUsageState } from './types'

// ---- 后台活动台账与等待态 ----
// agy（1.5.30+ 实测）对后台 run_command / schedule / invoke_subagent 会在进程内等全部回调
// 完成后才发唯一一个 event:"result"；且 run_command 后台运行期间在 stream-json 中不会发 DONE，
// 而是停在 ACTIVE 并按 step_index 队头阻塞后续 stdout 输出（真实进展落盘在 transcript.jsonl）。
export function createAgyBgState(
  events: BackendSessionEvents,
  usage: AgyUsageState,
  steps: AgyStepState,
  settlement: AgySettlementState,
  transcriptRef: { current?: AgyTranscriptState }
): AgyBgState {
  const state: AgyBgState = {
    bgTasks: new Map<string, BackgroundTaskRecord>(),
    bgTasksByStep: new Map<number, string>(),
    bgLogPaths: new Map<string, string>(),
    handledSystemSteps: new Set<number>(),
    bgWaiting: false,
    bgWaitSince: 0,
    bgWaitGen: 0,
    bgWaitController: undefined,
    bgWaitProgress: undefined,
    bgWaitTaskLiveness: undefined,
    anonymousBgSeq: 0,
    // ---- M3 观测信号（只增发可选 onMonitorSignal；调用方未提供时零开销，不改任何静默/上限裁决）----
    bgObservation: (
      rec: BackgroundTaskRecord,
      event: BackendBackgroundObservation['event'],
      extra?: { status?: string; outcome?: BackendBackgroundObservation['outcome'] }
    ): BackendBackgroundObservation => ({
      event,
      providerTaskId: rec.taskId,
      providerSessionId: settlement.sessionId || undefined,
      kind: rec.kind ?? 'other',
      label: rec.label,
      ...(rec.command ? { command: rec.command } : {}),
      ...(rec.outputPath ? { outputPath: rec.outputPath } : {}),
      ...(rec.outputBytes !== undefined ? { outputBytes: rec.outputBytes } : {}),
      ...(rec.outputSignature !== undefined ? { outputSignature: rec.outputSignature } : {}),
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
    registerBg: (
      stepIndex: number | undefined,
      kind: BackgroundTaskKind,
      label: string,
      opts?: { taskId?: string; startedAt?: number; logPath?: string }
    ) => {
      const id = opts?.taskId?.trim() || `agy_bg_${stepIndex ?? ++state.anonymousBgSeq}`
      if (settlement.settled) return id
      const now = Date.now()
      const prev = state.bgTasks.get(id)
      const logStat = opts?.logPath ? statAgyBackgroundLog(opts.logPath) : null
      const startedAt = prev?.startedAt ?? opts?.startedAt ?? now
      const lastActivityAt = Math.max(prev?.lastActivityAt ?? 0, startedAt, logStat?.mtimeMs ?? 0)
      state.bgTasks.set(id, {
        taskId: id,
        label: label || prev?.label || kind,
        kind,
        startedAt,
        lastActivityAt: lastActivityAt || now,
        // M3：输出文件路径线索（本进程后台日志）；已有线索不丢
        outputPath: opts?.logPath ?? prev?.outputPath,
        ...(logStat ? { outputBytes: logStat.size, outputSignature: logStat.signature } : prev?.outputBytes !== undefined ? { outputBytes: prev.outputBytes, outputSignature: prev.outputSignature } : {})
      })
      if (stepIndex !== undefined) state.bgTasksByStep.set(stepIndex, id)
      if (opts?.logPath) state.bgLogPaths.set(id, opts.logPath)
      // M3 观测：首次登记发 registered；已知条目仅在输出路径新增/字节指纹变化时发 updated
      const merged = state.bgTasks.get(id)
      if (merged) {
        if (!prev) state.emitBgSignal(merged, 'registered', { status: 'running' })
        else {
          const outputPathAdded = !!merged.outputPath && merged.outputPath !== prev.outputPath
          const outputChanged = merged.outputBytes !== undefined && merged.outputBytes !== prev.outputBytes
          if (outputPathAdded || outputChanged) state.emitBgSignal(merged, 'updated')
        }
      }
      return id
    },
    /** 移除真实存在的后台任务并发 terminal 观测（终态信号：step_update DONE/ERROR、transcript
     *  DONE/ERROR/FAILED、SYSTEM_MESSAGE finished、kill 等才允许走到这里）；
     *  无确证结果（如启发式弹出或未带退出码的通知）绝不捏造 completed/succeeded，保留未知 outcome */
    removeBgTask: (taskId: string, terminal?: { status?: string; outcome?: 'succeeded' | 'failed' | 'lost' }) => {
      const removed = state.bgTasks.get(taskId)
      state.bgTasks.delete(taskId)
      state.bgLogPaths.delete(taskId)
      for (const [step, mapped] of state.bgTasksByStep.entries()) {
        if (mapped === taskId) state.bgTasksByStep.delete(step)
      }
      if (removed) {
        state.emitBgSignal(removed, 'terminal', {
          ...(terminal?.status ? { status: terminal.status } : {}),
          ...(terminal?.outcome ? { outcome: terminal.outcome } : {})
        })
      }
    },
    /** 启发式出队最老任务（保留既有唤醒/收尾行为，M3 观测绝不把启发式弹出伪造成 succeeded） */
    popOldestBgTask: () => {
      const oldest = state.bgTasks.keys().next().value
      if (oldest !== undefined) state.removeBgTask(oldest)
    },
    clearBgTimers: (
      outcome: 'settled' | 'manual-complete' | 'released' = 'released',
      releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
    ) => {
      state.bgWaitProgress = undefined
      state.bgWaitTaskLiveness = undefined
      const ctrl = state.bgWaitController
      state.bgWaitController = undefined
      ctrl?.finish(outcome, releaseReason)
    },
    /** 退出等待态：清定时器并回传 null 快照；message 为唤醒状态行文案 */
    wakeBg: (
      message?: string,
      outcome: 'settled' | 'manual-complete' | 'released' = 'settled',
      releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
    ) => {
      if (!state.bgWaiting) return
      state.bgWaiting = false
      state.bgWaitGen++
      state.clearBgTimers(outcome, releaseReason)
      settlement.runner?.resumeIdle()
      if (message) settlement.emit({ kind: 'status', text: message })
      events.onBackgroundWait?.(null)
    },
    bgSnapshot: () =>
      buildBackgroundWaitSnapshot({
        since: state.bgWaitSince,
        tasks: [...state.bgTasks.values()].map((t) => {
          const liveness = state.bgWaitTaskLiveness?.[t.taskId]
          return liveness ? { ...t, liveness } : t
        }),
        canCompleteNow: steps.streamedSteps().length > 0,
        ...(state.bgWaitProgress ? { progress: state.bgWaitProgress } : {})
      }),
    /** 无 result 的后台等待期按最新已流出文本收尾（人工逃生舱用）：补发 usage + final 保持与正常收口一致 */
    finishWithStreamed: () => {
      const streamed = steps.streamedSteps()
      const response = streamed.length ? streamed[streamed.length - 1] : ''
      const durationMs = Math.max(0, Date.now() - settlement.turnStartedAt)
      const totalTokens = usage.emitStepUsageSums(durationMs)
      if (response) settlement.emit({ kind: 'final', text: response })
      settlement.finish(true, response, undefined, streamed.length ? streamed.join('\n') : undefined, totalTokens)
    },
    enterBgWait: () => {
      if (settlement.settled) return
      if (state.bgWaiting) {
        state.bgWaitController?.noteProgress(`agy:reenter:${[...state.bgTasks.keys()].sort().join(',')}:${Date.now()}`, 'target-status')
        events.onBackgroundWait?.(state.bgSnapshot())
        return
      }
      state.bgWaiting = true
      const myWaitGen = ++state.bgWaitGen
      state.bgWaitSince = Date.now()
      state.bgWaitProgress = undefined
      state.bgWaitTaskLiveness = undefined
      settlement.emit({ kind: 'status', text: `⏳ Antigravity 后台任务/子代理运行中（${state.bgTasks.size} 个：${[...state.bgTasks.values()].map((t) => t.label).join('、')}），跑完会自动继续` })
      if (!state.bgWaiting || settlement.settled) return
      events.onBackgroundWait?.(state.bgSnapshot())
      if (!state.bgWaiting || settlement.settled) return
      // M6（I05 / §2.2）：进入 post-turn 后台等待时冻结 CLI 进程空转监测（宿主同步冻结回合看门狗），
      // 撤除 bgHeartbeat 伪造心跳定时器，由 background-task 监测器唯一裁决。
      settlement.runner?.pauseIdle()
      const monitorReq: BackgroundWaitMonitorRequest = {
        since: state.bgWaitSince,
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
        onStateChange: (update) => {
          if (settlement.settled || !state.bgWaiting || state.bgWaitGen !== myWaitGen || state.bgTasks.size === 0) return
          const prevProgress = state.bgWaitProgress
          state.bgWaitProgress = update.progress
          state.bgWaitTaskLiveness = update.taskLiveness
          // 进入静默/停滞提醒时只读复查一次 transcript 与后台日志；按等待代次 myWaitGen 防重入覆盖新等待（I06）
          if (update.progress === 'quiet' || update.progress === 'stalled') {
            try { transcriptRef.current?.pollTranscript(true) } catch {}
            if (settlement.settled || !state.bgWaiting || state.bgWaitGen !== myWaitGen || state.bgTasks.size === 0) return
            if (state.bgWaitProgress !== update.progress) return
          }
          events.onBackgroundWait?.(state.bgSnapshot())
          if (update.progress === 'stalled' && prevProgress !== 'stalled') {
            const labels = [...state.bgTasks.values()].map((t) => t.label).join('、')
            settlement.emit({ kind: 'status', text: `⏳ Antigravity 后台任务持续 ${formatBgDuration(bgStaleCapMs())} 无新输出（存活状态未知，未自动取消：${labels}），继续等待或手动跳过` })
          }
        },
        onCapped: () => {
          if (settlement.settled || !state.bgWaiting || state.bgWaitGen !== myWaitGen) return
          // I06/I07：总上限到期绝不按 ok:true 伪造成功，绝不调用 runner.kill() 树杀后台子进程（改走 runner.detach() 释放逻辑回合与空闲看门狗），
          // 不把半截回复发成 final，保留已累加步骤用量，并经结构化 endReason 禁止自动重试
          const labels = [...state.bgTasks.values()].map((t) => t.label).join('、')
          const capError = `等待 Antigravity 后台任务达到总上限（${formatBgDuration(bgWaitCapMs())}），结果尚未确认（未取消后台任务：${labels}）`
          try {
            settlement.emit({ kind: 'status', text: `⚠ ${capError}` })
            const streamed = steps.streamedSteps()
            const response = streamed.length ? streamed[streamed.length - 1] : ''
            const durationMs = Math.max(0, Date.now() - settlement.turnStartedAt)
            const totalTokens = usage.emitStepUsageSums(durationMs)
            settlement.finish(false, response, capError, streamed.length ? streamed.join('\n') : undefined, totalTokens, 'background-wait-capped')
          } finally {
            settlement.runner?.detach()
          }
        },
        onReleased: (reason) => {
          if (settlement.settled || !state.bgWaiting || state.bgWaitGen !== myWaitGen) return
          const labels = [...state.bgTasks.values()].map((t) => t.label).join('、')
          const degradedError = reason === 'caller-inactive'
            ? `Antigravity 后台任务等待已随运行失活释放，结果尚未确认（未取消后台任务：${labels}）`
            : `Antigravity 后台任务监测已降级或释放，结果尚未确认（未取消后台任务：${labels}）`
          try {
            settlement.emit({ kind: 'status', text: `⚠ ${degradedError}` })
            const streamed = steps.streamedSteps()
            const response = streamed.length ? streamed[streamed.length - 1] : ''
            const durationMs = Math.max(0, Date.now() - settlement.turnStartedAt)
            const totalTokens = usage.emitStepUsageSums(durationMs)
            settlement.finish(false, response, degradedError, streamed.length ? streamed.join('\n') : undefined, totalTokens, 'background-wait-degraded')
          } finally {
            settlement.runner?.detach()
          }
        }
      }
      const nextCtrl = events.onBackgroundWaitStart
        ? events.onBackgroundWaitStart(monitorReq)
        : attachBackgroundWaitMonitor(monitorReq)
      if (!state.bgWaiting || settlement.settled || state.bgWaitGen !== myWaitGen) {
        nextCtrl?.finish('released', 'disposed')
        return
      }
      state.bgWaitController = nextCtrl
      if (transcriptRef.current?.holActive || state.bgLogPaths.size > 0) transcriptRef.current?.startHolPolling()
    },
    refreshBgLogActivity: (): boolean => {
      let anyProgress = false
      const progressedIds: string[] = []
      for (const [taskId, logPath] of state.bgLogPaths.entries()) {
        const rec = state.bgTasks.get(taskId)
        if (!rec) continue
        const st = statAgyBackgroundLog(logPath)
        if (!st) continue
        if (rec.outputSignature !== undefined && rec.outputSignature !== st.signature) {
          rec.outputBytes = st.size
          rec.outputSignature = st.signature
          rec.lastActivityAt = Math.max(Date.now(), st.mtimeMs)
          anyProgress = true
          progressedIds.push(taskId)
        } else if (rec.outputSignature === undefined) {
          rec.outputBytes = st.size
          rec.outputSignature = st.signature
          if (st.mtimeMs > rec.lastActivityAt) rec.lastActivityAt = st.mtimeMs
          progressedIds.push(taskId)
        }
      }
      // M3 观测：日志活性感知到真实输出的条目发 updated（首次补指纹也算可见变化）
      for (const taskId of progressedIds) {
        const rec = state.bgTasks.get(taskId)
        if (rec) state.emitBgSignal(rec, 'updated')
      }
      if (anyProgress && state.bgWaiting && !settlement.settled) {
        for (const taskId of progressedIds) {
          const rec = state.bgTasks.get(taskId)
          if (rec?.outputSignature) state.bgWaitController?.noteProgress(`agy:log:${taskId}:${rec.outputSignature}`, 'target-status', taskId)
        }
        events.onBackgroundWait?.(state.bgSnapshot())
      }
      return anyProgress
    },
    /** 逃生舱：跳过后台任务等待（显式人工裁决 manual-complete），按当前已流出回复正常完成本逻辑回合 */
    completeBackgroundWait: async (): Promise<{ ok: boolean; error?: string }> => {
      if (settlement.settled || !state.bgWaiting || steps.streamedSteps().length === 0) return { ok: false, error: '当前不在后台任务等待中' }
      settlement.emit({ kind: 'status', text: `✓ 已跳过后台任务等待（已等 ${formatBgDuration(Date.now() - state.bgWaitSince)}，仍有 ${state.bgTasks.size} 个后台任务在跑），按当前回复完成本回合` })
      state.wakeBg(undefined, 'manual-complete')
      state.finishWithStreamed()
      void settlement.runner?.kill().catch(() => {})
      return { ok: true }
    },
    clearOnFinish: (ok: boolean) => {
      state.bgTasks.clear()
      state.bgTasksByStep.clear()
      state.bgLogPaths.clear()
      state.wakeBg(undefined, ok ? 'settled' : 'released')
    }
  }
  return state
}
