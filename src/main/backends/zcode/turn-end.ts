import { bgCallbackGraceMs, hasBackgroundStartHints } from '../zcode-background'
import { mergeTurnTexts as mergeTexts } from '../zcode-protocol'
import { mergeTurnTexts } from './turn-state'
import type { ZcodeTurnContext, ZcodeTurnEndPayload } from './types'

/** 压平空白后比较，容忍服务端拼接消息时的换行差异 */
const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

/** 逻辑回合唯一收尾出口：发 final + onTurnEnd（正常终态/等待上限/回调超时/进程退出都汇到这里） */
export function finalizeLogicalTurn(
  ctx: ZcodeTurnContext,
  ended: ZcodeTurnEndPayload,
  opts?: { suppressFinal?: boolean; waitOutcome?: 'settled' | 'manual-complete' | 'released' }
): void {
  const { bg, turn } = ctx
  bg.clearBgWaitTimers(opts?.waitOutcome ?? (ended.ok ? 'settled' : 'released'))
  turn.logicalOpen = false
  turn.turnInFlight = false
  turn.turnActive = false
  turn.delegationScanAccum = ''
  // 逻辑回合收尾即撤卡（含 detachDegraded 直入本出口的路径）：在途审批不再可答
  ctx.revokeOpenPermissions?.('logical turn finalized')
  // 先清 UI 等待栏，再发终态（onTurnEnd）
  turn.channel()?.onBackgroundWait?.(null)
  if (turn.swallowingStaleTurnEnd) return
  if (!opts?.suppressFinal) {
    turn.emit({ kind: 'final', text: ended.response || ended.error || '' })
  }
  turn.channel()?.onTurnEnd(ended)
}

export function handleTurnEnd(
  ctx: ZcodeTurnContext,
  r: { response: string; ok: boolean; error?: string },
  opts?: { force?: boolean },
  turnId = ''
): void {
  const { bg, turn } = ctx
  // 协议每回合会发两种终态（完整回合回复 + 最后一条消息），只取首个完整版（每回合段去重）
  if (turn.lastTurnEnd) return
  // 首个终态的 response 是完整回合回复：包含本回合所有中间回复（已随 text 事件
  // 流式展示过）。只保留最后一条 assistant 消息，避免 UI 终段全量回显、
  // result 与委派回灌把中间回复再吃一遍上下文
  const full = r.response
  const lastMsg = squash(turn.lastSegment)
  const response = lastMsg && (full === turn.currentText || squash(full).endsWith(lastMsg)) ? turn.lastSegment : full
  // 委派标记可能只出现在终态全文或流式累计的其中一个里：合并两源（mergeTurnTexts）；
  // 且要跨回合段累加（原回合 + 各回调回合），否则原回合里的 <delegate> 标记会丢
  const scan = mergeTurnTexts(full, turn.currentText)
  turn.delegationScanAccum = turn.delegationScanAccum ? mergeTexts(turn.delegationScanAccum, scan) : scan
  const ended = { ...r, response, delegationText: turn.delegationScanAccum || undefined }
  turn.lastTurnEnd = ended
  turn.turnActive = false
  // 回合段收尾即在途审批撤卡：权限挂着时回合不可能正常完成，收尾时刻还开着的卡
  // 只可能是孤儿（CLI 已放弃等待），撤销后迟到决策不再回包、UI 卡片随信号关闭
  ctx.revokeOpenPermissions?.('turn segment ended')
  if (turn.turnResolver) {
    const res = turn.turnResolver
    turn.turnResolver = null
    res(ended)
  }
  turn.flushTurnEndWaiters()
  if (turn.swallowingStaleTurnEnd) return
  // 后台等待：回合段正常结束但台账里还有 CLI 自挂的后台任务 → 不判完成，等回调续跑。
  // 失败/被取消、输出超限强制停止、进程退出（force）一律直接收尾，不挂等待态
  if (!opts?.force && ended.ok && turn.logicalOpen) {
    if (bg.bgLedger.size() > 0) {
      bg.enterBgWait()
      return
    }
    // 竞态 1：回合结束前瞬间有后台任务刚进终态（台账已清空），CLI 的回调回合可能
    // 已在排队——挂短宽限窗接住 turn.started，而不是立刻判完成
    if (bg.lastBgTerminalAt > 0 && Date.now() - bg.lastBgTerminalAt <= bgCallbackGraceMs()) {
      turn.channel()?.onRuntimeHint?.({
        phase: 'backend_settling',
        detail: 'zcode 回复已输出，等待后台回调宽限窗收口',
        afterReply: true,
        replyEmittedAt: Date.now()
      })
      bg.startBgGraceTimer(ended, turnId)
      return
    }
    // 迟到登记窗口：成功终态先于后台登记到达（CLI 事件乱序），此刻台账为空但存在
    // 「后台启动迹象」——立刻收尾会让迟到的登记与回调全被旧帧过滤丢弃。挂同一宽限
    // 窗等补登记：窗口内台账非空 → 到点转正式等待态；仍空 → 按原结果收尾，不伪造 ok。
    // 失败/中止/强制收口（上方守卫）与逻辑回合已关闭（logicalOpen）不开窗
    if (hasBackgroundStartHints(
      { lastToolStartAt: bg.bgLastToolStartAt, gotResultSinceLastStart: bg.bgGotResultSinceStart, sawBackgroundStartText: bg.bgSawStartText },
      Date.now(),
      bgCallbackGraceMs()
    )) {
      turn.channel()?.onRuntimeHint?.({
        phase: 'backend_settling',
        detail: 'zcode 回复已输出，等待后台回调宽限窗收口',
        afterReply: true,
        replyEmittedAt: Date.now()
      })
      bg.startBgGraceTimer(ended, turnId)
      return
    }
  }
  ctx.finalizeLogicalTurn(ended)
}

export function detachDegraded(ctx: ZcodeTurnContext, reason?: string): void {
  const { bg, turn } = ctx
  if (!turn.logicalOpen) return
  const msg = reason || '回合监测已降级释放，后台任务结果尚未确认（未取消后台进程）'
  turn.emit({ kind: 'status', text: `⚠ ${msg}` })
  const prev = turn.lastTurnEnd
  bg.bgLedger.clear()
  turn.releaseSendSettleCap?.('released', 'disposed')
  const ended = {
    response: prev?.response ?? turn.currentText,
    ok: false,
    error: msg,
    endReason: 'background-wait-degraded' as const,
    delegationText: turn.delegationScanAccum || undefined
  }
  ctx.finalizeLogicalTurn(ended, { suppressFinal: true, waitOutcome: 'released' })
  if (turn.turnResolver) {
    const resolveSend = turn.turnResolver
    turn.turnResolver = null
    resolveSend(ended)
  }
}
