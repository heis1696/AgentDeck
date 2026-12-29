// 持续施工的收尾核对：阶段结束时既没接力也没收官，补问一次。
// 此时委派收尾和交付合入已经做完，核对回合只受理接力、收官和向用户提问，不再派单或发起其他协作。
import { effectiveDelegateOwner } from '../../../shared/dispatch-identity'
import { relayHold } from '../../relay-gate'
import { turnErrorWithReason } from '../../backends/types'
import { stripDelegates } from '../../delegate'
import { findHandoffSuccessor, isContinuousRelayTask } from '../../handoff'
import { continuousRelayCheckCue } from '../../prompts'
import { settleRelayPlanFromText } from '../../relay-plan'
import type { CompleteTurnPorts } from './ports'
import { dropDeferredActionsForAskUser } from './prompt-actions'
import type { TurnFrame } from './turn-state'

/** 同一阶段最多核对一次，换会话、转接及重启沿用已核对标记。返回最终展示文本：核对回复接在阶段汇报之后，不覆盖它 */
export async function recheckContinuousRelay(ports: CompleteTurnPorts, frame: TurnFrame, stageText: string, formatFinalText: (text: string) => string): Promise<string> {
  const { taskId, session, claim, expected, runState, isMcp } = frame
  const scope = ports.runScopes.of(taskId, claim.runId)
  const guard = ports.store.get(taskId)?.relayGuard
  const correcting = guard?.decision === 'correct'
  const needed = (): boolean => {
    const current = ports.store.get(taskId)
    return !!current && ports.isCurrentRun(claim) && (isContinuousRelayTask(current) || correcting)
      && !current.relayRechecked && !current.suspended && !ports.relayBusy?.(taskId)
      && current.relayControl !== 'pause' && current.relayControl !== 'stop'
      && !relayHold(ports.store.list(), taskId) && !current.parked && !current.relayConclusion && !current.pendingFollowUps?.length
      && current.pendingQuestion?.status !== 'pending' && !runState.awaitingUserQuestion
      && (!scope.relayRejected || correcting) && !findHandoffSuccessor(ports.store.list(), current)
  }
  if (scope.relayRechecked || !needed()) return stageText
  // 等待触顶等情况会带着在途派单收尾。此时阶段结论还不成立，核对只会让领队误报，还会用掉仅有的一次核对
  const live = ports.store.list().filter(t => t.parentTaskId === taskId && effectiveDelegateOwner(t) === claim.runId
    && (t.status === 'queued' || t.status === 'running' || (t.status === 'failed' && ports.relayBusy?.(t.id))))
  if (live.length) {
    ports.note(taskId, `⚠ 仍有 ${live.length} 个派单未完成，本次不做阶段核对，也不自动推进。派单完成后请继续追问，届时会对账结果`, expected)
    return stageText
  }
  scope.relayRechecked = true
  ports.suspendDelegateSpawns(taskId)
  ports.note(taskId, correcting ? guard.reason : '本阶段没有接力也没有收官申报，正在核对剩余阶段', expected)
  ports.runtimeStatus?.setPhase(taskId, 'rechecking_relay', {
    runId: claim.runId,
    detail: '持续施工收尾核对，确认继续接力或收官',
    afterReply: true
  })
  let sent = false
  const check = await ports.sendTurn(taskId, session, () => {
    if (!needed()) return null
    const claimed = ports.store.transaction(tx => {
      const current = tx.get(taskId)
      if (!current || current.relayRechecked || current.relayConclusion || current.parked || current.suspended
        || current.pendingQuestion?.status === 'pending' || current.pendingFollowUps?.length
        || findHandoffSuccessor(tx.list(), current) || relayHold(tx.list(), taskId)) return false
      return !!tx.update(taskId, { relayRechecked: true }, expected)
    })
    if (!claimed) return null
    sent = true
    const cue = continuousRelayCheckCue(isMcp ? 'mcp' : 'prompt')
    return correcting ? '【施工纠偏】' + guard.reason + '。先重新评估方案，核对新证据，仍无进展则暂停。\n' + cue : cue
  }, claim)
  if (!ports.isCurrentRun(claim)) return stageText
  if (!sent && check.ok) return stageText
  if (!check.ok) {
    // 后台等待触顶要按原因保留会话，照常上抛；其他失败不推翻已完成的阶段
    if (check.endReason) throw turnErrorWithReason(check.error || '阶段状态核对回合失败', check.endReason)
    ports.note(taskId, `⚠ 阶段状态核对失败，已停止自动推进：${check.error || '回合失败'}`, expected)
    return stageText
  }

  const latest = ports.store.get(taskId) ?? frame.task
  const scanTexts = [check.delegationText ?? '', check.response]
  let text = formatFinalText(isMcp ? check.response : stripDelegates(check.response))
  let settled = false
  if (runState.awaitingUserQuestion || latest.pendingQuestion?.status === 'pending') {
    ports.note(taskId, '📋 已向用户展示选项栏，等待选择提交后继续', expected)
    settled = true
  } else {
    text = settleRelayPlanFromText({ store: ports.store, note: ports.note }, taskId, latest, scanTexts, text, claim, { isMcp })
    const handoff = ports.handleContinue(taskId, ports.store.get(taskId) ?? latest, scanTexts, text, claim)
    text = ports.settleRelayConclusion(taskId, latest, handoff.handedOff, scanTexts, handoff.text, claim)
    settled = handoff.handedOff || !!handoff.attempted || !!ports.store.get(taskId)?.relayConclusion
  }
  const dropped = dropDeferredActionsForAskUser(runState)
  if (dropped.length) ports.note(taskId, `⚠ 核对回合不再受理新的协作，以下动作未执行：${dropped.join('、')}`, expected)
  if (correcting && !runState.awaitingUserQuestion) {
    ports.store.transaction(tx => {
      const current = tx.get(taskId)
      if (!current || current.relayGuard?.decision !== 'correct' || current.relayConclusion || current.pendingQuestion?.status === 'pending'
        || current.pendingFollowUps?.length || findHandoffSuccessor(tx.list(), current) || relayHold(tx.list(), taskId)) return
      tx.update(taskId, { relayControl: 'pause', relayGuard: { ...current.relayGuard, decision: 'pause', reason: '纠偏后仍无可验证进展，已暂停。请核实方案后恢复。' } }, expected)
    })
  }
  if (!settled) ports.note(taskId, '⚠ 核对后仍没有接力或收官申报，已停止自动推进，可手动接力或继续追问', expected)
  return [stageText, text].map((part) => part.trim()).filter(Boolean).join('\n\n')
}
