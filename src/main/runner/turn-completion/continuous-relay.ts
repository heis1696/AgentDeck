// 持续施工的收尾核对：阶段结束时既没接力也没收官，补问一次。
// 此时委派收尾和交付合入已经做完，核对回合只受理接力、收官和向用户提问，不再派单或发起其他协作。
import { turnErrorWithReason } from '../../backends/types'
import { stripDelegates } from '../../delegate'
import { findHandoffSuccessor, isContinuousRelayTask } from '../../handoff'
import { continuousRelayCheckCue } from '../../prompts'
import type { CompleteTurnPorts } from './ports'
import { dropDeferredActionsForAskUser } from './prompt-actions'
import type { TurnFrame } from './turn-state'

/** 每次运行最多核对一次。返回最终展示文本：核对回复接在阶段汇报之后，不覆盖它 */
export async function recheckContinuousRelay(ports: CompleteTurnPorts, frame: TurnFrame, stageText: string, formatFinalText: (text: string) => string): Promise<string> {
  const { taskId, session, claim, expected, runState, isMcp } = frame
  const scope = ports.runScopes.of(taskId, claim.runId)
  const needed = (): boolean => {
    const current = ports.store.get(taskId)
    return !!current && ports.isCurrentRun(claim) && isContinuousRelayTask(current)
      && !current.parked && !current.relayConclusion && !current.pendingFollowUps?.length
      && current.pendingQuestion?.status !== 'pending' && !runState.awaitingUserQuestion
      && !scope.relayRejected && !findHandoffSuccessor(ports.store.list(), current)
  }
  if (scope.relayRechecked || !needed()) return stageText
  scope.relayRechecked = true
  ports.suspendDelegateSpawns(taskId)
  ports.note(taskId, '本阶段没有接力也没有收官申报，正在核对剩余阶段', expected)
  ports.runtimeStatus?.setPhase(taskId, 'rechecking_relay', {
    runId: claim.runId,
    detail: '持续施工收尾核对，确认继续接力或收官',
    afterReply: true
  })
  let sent = false
  const check = await ports.sendTurn(taskId, session, () => {
    if (!needed()) return null
    sent = true
    return continuousRelayCheckCue(isMcp ? 'mcp' : 'prompt')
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
    const handoff = ports.handleContinue(taskId, latest, scanTexts, text, claim)
    text = ports.settleRelayConclusion(taskId, latest, handoff.handedOff, scanTexts, handoff.text, claim)
    settled = handoff.handedOff || !!handoff.attempted || !!ports.store.get(taskId)?.relayConclusion
  }
  const dropped = dropDeferredActionsForAskUser(runState)
  if (dropped.length) ports.note(taskId, `⚠ 核对回合不再受理新的协作，以下动作未执行：${dropped.join('、')}`, expected)
  if (!settled) ports.note(taskId, '⚠ 核对后仍没有接力或收官申报，已停止自动推进，可手动接力或继续追问', expected)
  return [stageText, text].map((part) => part.trim()).filter(Boolean).join('\n\n')
}
