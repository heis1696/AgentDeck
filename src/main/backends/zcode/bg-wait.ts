import { attachBackgroundWaitMonitor } from '../background-tasks'
import type { BackgroundWaitMonitorRequest } from '../types'
import { backgroundTaskLabel, bgStaleCapMs, bgWaitCapMs, formatBgDuration } from '../zcode-background'
import type { ZcodeTurnContext } from './types'

/** 挂载唯一后台等待监测句柄（首次进入等待或排水窗期间新增后台任务时复用） */
export function attachBgWaitController(ctx: ZcodeTurnContext): void {
  const { bg, turn } = ctx
  if (bg.bgWaitController) {
    const oldCtrl = bg.bgWaitController
    bg.bgWaitController = undefined
    if (oldCtrl.remainingTotalMs) bg.bgWaitRemainingBudgetMs = oldCtrl.remainingTotalMs()
    oldCtrl.finish('released', 'superseded')
  }
  // M4 后台静默/总上限裁决交权：绝不保留适配器静默杀进程与总上限定时器（I06/I07）；
  // 同一逻辑等待在排水窗重入时严格按单调时钟与 Monitor 暂停冻结后的剩余总预算扣减（§8，绝不用墙钟 Date.now()）
  let remainingTotalMs = bg.bgWaitRemainingBudgetMs ?? bgWaitCapMs()
  if (bg.bgWaitDrainStartedMono !== undefined) {
    const nowMono = bg.bgWaitDrainClock ? bg.bgWaitDrainClock() : performance.now()
    const drainElapsed = Math.max(0, nowMono - bg.bgWaitDrainStartedMono)
    remainingTotalMs = Math.max(0, remainingTotalMs - drainElapsed)
    bg.bgWaitRemainingBudgetMs = remainingTotalMs
    bg.bgWaitDrainStartedMono = undefined
    bg.bgWaitDrainClock = undefined
  }
  const monitorReq: BackgroundWaitMonitorRequest = {
    since: bg.bgWaitSince,
    totalMs: remainingTotalMs,
    tasks: () => bg.bgLedger.list().map((entry) => ({
      taskId: entry.taskId,
      label: backgroundTaskLabel(entry),
      kind: bg.bgKindOf(entry),
      startedAt: entry.startedAt ?? bg.bgWaitSince,
      lastActivityAt: entry.lastActivityAt ?? bg.bgWaitSince,
      ...(entry.outputPath ? { outputPath: entry.outputPath } : {}),
      ...(entry.outputBytes !== undefined ? { outputBytes: entry.outputBytes } : {}),
      ...(entry.outputSignature !== undefined ? { outputSignature: entry.outputSignature } : {})
    })),
    queryTask: ctx.queryZcodeBackgroundTask,
    onStateChange: (update) => {
      if (!bg.waitingBg || bg.bgLedger.size() === 0) return
      const prevProgress = bg.bgWaitProgress
      bg.bgWaitProgress = update.progress
      bg.bgWaitTaskLiveness = update.taskLiveness
      bg.pushBgWaitSnapshot()
      if (update.progress === 'stalled' && prevProgress !== 'stalled') {
        const currentNames = bg.bgLedger.list().map(backgroundTaskLabel)
        const aliveHint = update.runningTaskIds.length > 0 ? '经主动查询确认仍在运行' : '存活状态未知'
        turn.emit({ kind: 'status', text: `⏳ 后台任务持续 ${formatBgDuration(bgStaleCapMs())} 无新输出（${aliveHint}，未自动取消：${currentNames.join('、')}），继续等待或手动跳过` })
      }
    },
    onCapped: (decision) => {
      if (!bg.waitingBg) return
      const entries = bg.bgLedger.list()
      const currentNames = entries.map(backgroundTaskLabel)
      const capLabel = formatBgDuration(bgWaitCapMs())
      // §19.2 & I07：总上限到期绝不发 session/cancelBackgroundTask 取消任务，绝不按 ok:true 伪造成功，
      // 并经结构化 endReason 告知运行器不得 closeSession 树杀 app-server 下的在跑后台子进程、不得自动重试
      const capError = decision.targetOutcome === 'running'
        ? `等待后台任务达到总上限（${capLabel}），任务仍在运行、被预算截断，结果尚未确认（未取消后台任务：${currentNames.join('、')}）`
        : `等待后台任务达到总上限（${capLabel}），结果尚未确认（未取消后台任务：${currentNames.join('、')}）`
      turn.emit({ kind: 'status', text: `⚠ ${capError}` })
      const prev = turn.lastTurnEnd
      bg.bgLedger.clear()
      ctx.finalizeLogicalTurn({
        response: prev?.response ?? turn.currentText,
        ok: false,
        error: capError,
        endReason: 'background-wait-capped',
        delegationText: turn.delegationScanAccum || undefined
      }, { suppressFinal: true, waitOutcome: 'released' })
    },
    onReleased: (reason) => {
      if (!bg.waitingBg) return
      const entries = bg.bgLedger.list()
      const currentNames = entries.map(backgroundTaskLabel)
      const degradedError = reason === 'caller-inactive'
        ? `后台任务等待已随运行失活释放，结果尚未确认（未取消后台任务：${currentNames.join('、')}）`
        : `后台任务监测已降级或释放，结果尚未确认（未取消后台任务：${currentNames.join('、')}）`
      turn.emit({ kind: 'status', text: `⚠ ${degradedError}` })
      const prev = turn.lastTurnEnd
      bg.bgLedger.clear()
      ctx.finalizeLogicalTurn({
        response: prev?.response ?? turn.currentText,
        ok: false,
        error: degradedError,
        endReason: 'background-wait-degraded',
        delegationText: turn.delegationScanAccum || undefined
      }, { suppressFinal: true, waitOutcome: 'released' })
    }
  }
  const hostStart = turn.channel()?.onBackgroundWaitStart
  const nextCtrl = hostStart ? hostStart(monitorReq) : attachBackgroundWaitMonitor(monitorReq)
  // 若 remainingTotalMs===0 在 open() 内同步触发 capped 并收尾，绝不反写已终结句柄
  if (bg.waitingBg && turn.logicalOpen) bg.bgWaitController = nextCtrl
}
