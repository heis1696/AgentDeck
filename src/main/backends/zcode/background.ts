import type { BackgroundTaskKind } from '../../../shared/types'
import type { BackendBackgroundObservation } from '../types'
import {
  backgroundTaskLabel,
  bgCallbackGraceMs,
  bgDrainGraceMs,
  bgWaitCapMs,
  createZcodeBackgroundLedger,
  extractBackgroundOutputPathFromToolResult,
  extractBackgroundTaskIdFromToolResult,
  toZcodeBackgroundWait,
  type ZcodeBackgroundEntry
} from '../zcode-background'
import type { ZcodeConnection } from '../zcode-transport'
import type { ZcodeBgState, ZcodeMonitorState, ZcodeTurnEndPayload, ZcodeTurnState } from './types'

/** 终态 status → 观测 outcome：仅对明确终态状态映射（completed/succeeded/ok → succeeded；
 *  lost → lost；显式失败态 → failed）；缺省（如无 status 的 phase:'stopped'）或未识别状态
 *  返回 undefined（保持 unknown，绝不把不确定终态捏造成成功或失败） */
const ZCODE_SUCCESS_STATUSES = new Set(['completed', 'succeeded', 'ok'])
const ZCODE_FAILED_STATUSES = new Set([
  'failed', 'error', 'killed', 'cancelled', 'canceled',
  'timed_out', 'timeout', 'expired', 'aborted', 'spawn_error'
])

/** 创建后台任务台账与等待态（台账纯函数面在 zcode-background.ts，本模块只管状态与定时器） */
export function createZcodeBgState(
  conn: ZcodeConnection,
  turn: ZcodeTurnState,
  monitor: ZcodeMonitorState,
  hooks: {
    finalizeLogicalTurn: (
      ended: ZcodeTurnEndPayload,
      opts?: { suppressFinal?: boolean; waitOutcome?: 'settled' | 'manual-complete' | 'released' }
    ) => void
    attachBgWaitController: () => void
  }
): ZcodeBgState {
  // ── 后台任务回调回合（子单 B）：CLI 自己挂后台任务（run_in_background / 后台子代理）
  //    后首回合终态不判完成，等 CLI 发起的回调回合（turn.started 带 backgroundSource）
  //    跑完才算。台账纯函数面在 zcode-background.ts，这里只做状态机接线。
  const bgLedger = createZcodeBackgroundLedger()
  const state: ZcodeBgState = {
    bgLedger,
    waitingBg: false,
    lastBgTerminalAt: 0,
    bgWaitSince: 0,
    bgGraceTimer: undefined,
    bgGraceEnded: null,
    bgGraceTurnId: '',
    bgLastToolStartAt: 0,
    bgGotResultSinceStart: true,
    bgSawStartText: false,
    bgDrainTimer: undefined,
    bgWaitController: undefined,
    bgWaitProgress: undefined,
    bgWaitTaskLiveness: undefined,
    bgWaitRemainingBudgetMs: undefined,
    bgWaitDrainStartedMono: undefined,
    bgWaitDrainClock: undefined,
    resetBgStartHints: () => {
      state.bgLastToolStartAt = 0
      state.bgGotResultSinceStart = true
      state.bgSawStartText = false
    },
    /** 清掉等待态全部定时器并收口唯一监测句柄（回调段监测、宽限/排水、后台等待监测） */
    clearBgWaitTimers: (
      outcome: 'settled' | 'manual-complete' | 'released' = 'released',
      releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
    ) => {
      state.waitingBg = false
      state.bgGraceEnded = null
      state.bgGraceTurnId = ''
      state.bgWaitProgress = undefined
      state.bgWaitTaskLiveness = undefined
      state.bgWaitRemainingBudgetMs = undefined
      state.bgWaitDrainStartedMono = undefined
      state.bgWaitDrainClock = undefined
      monitor.clearCallbackCap(outcome === 'settled' ? 'settled' : 'released', releaseReason)
      if (state.bgGraceTimer) { clearTimeout(state.bgGraceTimer); state.bgGraceTimer = undefined }
      if (state.bgDrainTimer) { clearTimeout(state.bgDrainTimer); state.bgDrainTimer = undefined }
      const ctrl = state.bgWaitController
      state.bgWaitController = undefined
      ctrl?.finish(outcome, releaseReason)
    },
    /** 尽最大努力取消残留后台任务（并发发出、1500ms 兜底，失败/超时不阻塞收尾） */
    cancelResidualBackgroundTasks: (taskIds: readonly string[]) => {
      if (!taskIds.length) return
      const sessionId = turn.sessionIdHolder.value
      try {
        void Promise.race([
          Promise.all(taskIds.map((taskId) =>
            conn.request('session/cancelBackgroundTask', { sessionId, taskId }).catch(() => {})
          )),
          new Promise((resolve) => setTimeout(resolve, 1500))
        ]).catch(() => {})
      } catch {}
    },
    /** 推送当前等待快照（空台账 → null，UI 清空等待栏） */
    pushBgWaitSnapshot: () => {
      turn.channel()?.onBackgroundWait?.(toZcodeBackgroundWait(state.bgWaitSince, state.bgLedger, true, {
        ...(state.bgWaitProgress ? { progress: state.bgWaitProgress } : {}),
        ...(state.bgWaitTaskLiveness ? { taskLiveness: state.bgWaitTaskLiveness } : {})
      }))
    },
    // ── M3 观测信号（只增发可选 onMonitorSignal，调用方未提供时零开销）：
    //    这里只描述「目标发生了什么」，不改变任何既有静默/上限/取消裁决。
    /** 台账条目 → 观测信号 kind（兜底登记条目无 kind 时按 toolName 归一，与 normalizeBackgroundKind 同映射） */
    bgKindOf: (entry: ZcodeBackgroundEntry): BackgroundTaskKind =>
      entry.kind
        ?? (entry.toolName === 'Agent' ? 'subagent'
          : entry.toolName === 'Workflow' ? 'workflow'
            : entry.toolName === 'Bash' ? 'bash'
              : entry.toolName === 'Timer' ? 'timer' : 'other'),
    bgOutcomeForStatus: (status: string | undefined): 'succeeded' | 'failed' | 'lost' | undefined => {
      const normalized = status?.trim().toLowerCase()
      if (!normalized) return undefined
      if (ZCODE_SUCCESS_STATUSES.has(normalized)) return 'succeeded'
      if (normalized === 'lost') return 'lost'
      if (ZCODE_FAILED_STATUSES.has(normalized)) return 'failed'
      return undefined
    },
    /** 台账条目 → 观测信号正文（缺省键不带） */
    bgObservation: (
      entry: ZcodeBackgroundEntry,
      event: BackendBackgroundObservation['event'],
      outcome?: BackendBackgroundObservation['outcome']
    ): BackendBackgroundObservation => ({
      event,
      providerTaskId: entry.taskId,
      providerSessionId: turn.sessionIdHolder.value || undefined,
      ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
      kind: state.bgKindOf(entry),
      label: backgroundTaskLabel(entry),
      ...(entry.command ? { command: entry.command } : {}),
      ...(entry.outputPath ? { outputPath: entry.outputPath } : {}),
      ...(entry.outputBytes !== undefined ? { outputBytes: entry.outputBytes } : {}),
      ...(entry.outputSignature !== undefined ? { outputSignature: entry.outputSignature } : {}),
      ...(entry.cancellable !== undefined ? { cancellable: entry.cancellable } : {}),
      startedAt: entry.startedAt ?? Date.now(),
      lastActivityAt: entry.lastActivityAt ?? Date.now(),
      ...(entry.status ? { status: entry.status } : {}),
      ...(outcome ? { outcome } : {}),
      inTurn: !state.waitingBg
    }),
    emitBgMonitorSignal: (observation: BackendBackgroundObservation) => {
      turn.channel()?.onMonitorSignal?.({ type: 'background-task', observation })
    },
    /** 竞态 2 排水窗：等待态中最后一个后台任务被移除，短等 CLI 回调回合；被取消/通知被抑制
     *  而回调永不到来的任务到点即按已有回复收尾，避免空等数小时 */
    startBgDrainTimer: () => {
      if (state.bgDrainTimer) { clearTimeout(state.bgDrainTimer); state.bgDrainTimer = undefined }
      state.bgDrainTimer = setTimeout(() => {
        state.bgDrainTimer = undefined
        if (!state.waitingBg || state.bgLedger.size() > 0 || turn.turnInFlight) return
        turn.emit({ kind: 'status', text: '后台任务已结束（无后续回调），本回合已完成' })
        hooks.finalizeLogicalTurn(turn.lastTurnEnd ?? { response: turn.currentText, ok: true }, { waitOutcome: 'settled' })
      }, bgDrainGraceMs())
    },
    /** 竞态 1 宽限窗：回合结束前瞬间有后台任务刚进终态（台账已空），CLI 的回调回合可能
     *  已在排队、几十到几百毫秒内触发 turn.started——短等片刻即可无缝接住。
     *  迟到登记窗口（成功终态先于后台登记、台账仍空但有「后台启动迹象」）共用同一窗：
     *  窗口内台账非空 → 到点转正式等待态，仍空 → 按原结果收尾，不伪造 ok。 */
    startBgGraceTimer: (ended: { response: string; ok: boolean; error?: string; delegationText?: string }, turnId = '') => {
      // 本回合段已结束：放宽 turnInFlight，迟到的 turn.started 才能被识别为回调回合开口
      // （enterBgWait 路径同样置 false，两条等待路径语义一致）
      turn.turnInFlight = false
      if (state.bgGraceTimer) { clearTimeout(state.bgGraceTimer); state.bgGraceTimer = undefined }
      state.bgGraceEnded = ended
      state.bgGraceTurnId = turnId
      state.bgGraceTimer = setTimeout(() => {
        state.bgGraceTimer = undefined
        state.bgGraceTurnId = ''
        const pending = state.bgGraceEnded
        state.bgGraceEnded = null
        if (!pending || !turn.logicalOpen || state.waitingBg || turn.turnInFlight) return
        // 宽限期内又有后台任务登记（回调里新起的任务/迟到推送）：转正式等待态，宁可多等
        if (state.bgLedger.size() > 0) { state.enterBgWait(); return }
        hooks.finalizeLogicalTurn(pending)
      }, bgCallbackGraceMs())
    },
    /** 统一处理等待态中台账重新登记/推进（session.updated 与 tool.updated/result 兜底共用）：
     *  撤销排水窗、若已交权给排水窗则按剩余总预算重新挂载唯一监测器、并推送进展与快照 */
    onWaitingBgLedgerPopulated: (taskId: string, fp: string, progressed: boolean) => {
      if (!state.waitingBg) return
      if (state.bgDrainTimer) { clearTimeout(state.bgDrainTimer); state.bgDrainTimer = undefined }
      if (!state.bgWaitController) {
        hooks.attachBgWaitController()
        if (state.waitingBg) state.pushBgWaitSnapshot()
        return
      }
      if (progressed) {
        state.bgWaitController.noteProgress(fp, 'target-status', taskId)
        if (state.waitingBg) state.pushBgWaitSnapshot()
      }
    },
    /** 工具结果宣告后台任务时的兜底登记（正文不回放为普通事件）：返回命中的后台任务 id，
     *  内容不命中返回 null。正常回合的 result 分支与迟到登记窗口的旧帧补登记共用。 */
    registerBackgroundFromToolResult: (toolCallId: string, toolName: string, content: unknown): string | null => {
      const bgId = typeof content === 'string' ? extractBackgroundTaskIdFromToolResult(content) : null
      if (!bgId || state.bgLedger.has(bgId)) return bgId
      // M3：顺手提取输出文件路径线索记入台账（文件线索不等于进程存活）
      const bgOutputPath = typeof content === 'string' ? extractBackgroundOutputPathFromToolResult(content) : null
      state.bgLedger.register({ taskId: bgId, toolCallId, toolName: toolName || 'Bash', ...(bgOutputPath ? { outputPath: bgOutputPath } : {}) })
      const registered = state.bgLedger.get(bgId)
      if (registered) state.emitBgMonitorSignal(state.bgObservation(registered, 'registered'))
      // 若正在 post-turn 排水窗中由工具结果兜底登记了新后台任务，同样立即撤排水窗并重挂唯一监测器（防失控永久占槽）
      state.onWaitingBgLedgerPopulated(bgId, `${bgId}:tool-result`, true)
      return bgId
    },
    /** 进入后台等待：不发 final、不调 onTurnEnd、不 resolve runner 的等待；唯一裁决权交 MonitorManager（M4）。 */
    enterBgWait: () => {
      monitor.clearCallbackCap()
      state.waitingBg = true
      turn.turnInFlight = false
      state.bgWaitSince = Date.now()
      state.bgWaitRemainingBudgetMs = bgWaitCapMs()
      state.bgWaitDrainStartedMono = undefined
      state.bgWaitDrainClock = undefined
      state.bgWaitProgress = undefined
      state.bgWaitTaskLiveness = undefined
      const names = state.bgLedger.list().map(backgroundTaskLabel)
      turn.emit({ kind: 'status', text: `⏳ 后台任务还在跑（${names.length} 个：${names.join('、')}），跑完会自动继续` })
      state.pushBgWaitSnapshot()
      // M6（I05）：撤除靠 bgKeepaliveTimer 伪造心跳续命看门狗的旧机制——
      // 宿主 BackgroundTaskObserver 在进入 post-turn 后台等待时同步 pauseWatchdog 冻结回合看门狗，
      // 把唯一裁决权交给 MonitorManager('background-task')，回调回合开始时恢复看门狗。
      hooks.attachBgWaitController()
    },
    /**
     * 逃生舱：跳过后台任务等待（onLaunch 句柄与 BackendSession 双挂载，runner 一键收口）。
     * 显式人工裁决（reasonCode:'manual-complete', endedBy:'caller'）：按当前已有回复完成本逻辑回合，并尝试取消残留后台任务。
     */
    completeBackgroundWait: async (): Promise<{ ok: boolean; error?: string }> => {
      if (!state.waitingBg && !state.bgGraceTimer) return { ok: false, error: '当前不在后台任务等待中' }
      const names = state.bgLedger.list().map(backgroundTaskLabel)
      const residual = state.bgLedger.list().map((entry) => entry.taskId)
      const ended = turn.lastTurnEnd ?? { response: turn.currentText, ok: true }
      state.clearBgWaitTimers('manual-complete')
      state.bgLedger.clear()
      turn.channel()?.onBackgroundWait?.(null)
      state.cancelResidualBackgroundTasks(residual)
      turn.emit({ kind: 'status', text: `✓ 已跳过后台任务等待${names.length ? `（${names.join('、')}）` : ''}，按当前回复完成本回合` })
      hooks.finalizeLogicalTurn(ended, { waitOutcome: 'manual-complete' })
      return { ok: true }
    },
    /** 竞态 2：最后一个任务已移除 → 原子释放后台等待裁决句柄并交权给回调排水窗（防止 totalMs 抢跑把已完成任务判成 capped） */
    handoverToDrain: () => {
      const ctrl = state.bgWaitController
      state.bgWaitController = undefined
      if (ctrl) {
        if (ctrl.remainingTotalMs) {
          state.bgWaitRemainingBudgetMs = ctrl.remainingTotalMs()
          state.bgWaitDrainClock = ctrl.monotonicNow
          state.bgWaitDrainStartedMono = state.bgWaitDrainClock ? state.bgWaitDrainClock() : performance.now()
        } else if (state.bgWaitRemainingBudgetMs !== undefined && state.bgWaitDrainStartedMono === undefined) {
          state.bgWaitDrainClock = ctrl.monotonicNow
          state.bgWaitDrainStartedMono = state.bgWaitDrainClock ? state.bgWaitDrainClock() : performance.now()
        }
        ctrl.finish('settled')
      } else if (state.bgWaitRemainingBudgetMs !== undefined && state.bgWaitDrainStartedMono === undefined) {
        state.bgWaitDrainStartedMono = state.bgWaitDrainClock ? state.bgWaitDrainClock() : performance.now()
      }
      state.bgWaitProgress = undefined
      state.bgWaitTaskLiveness = undefined
      state.startBgDrainTimer()
    }
  }
  return state
}
