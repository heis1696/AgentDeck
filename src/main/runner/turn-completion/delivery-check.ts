import { effectiveDelegateOwner } from '../../../shared/dispatch-identity'
import { pendingDeliveryBranches } from '../../../shared/workspace-delivery'
import { turnErrorWithReason } from '../../backends/types'
import { reconcileLeaderDeliveries } from '../../confirm-delivery'
import type { DelegationSession } from '../../delegate/types'
import type { TurnCoordinatorResult } from '../../execution/turn-coordinator'
import { inspectLeaderDelivery } from '../../git-ui/leader-delivery'
import { deliveryCheckPrompt, type PendingDelivery } from '../../prompts/delivery-check'
import { relayHold } from '../../relay-gate'
import { hasBoundaryMail } from '../mail-boundary'
import type { CompleteTurnPorts } from './ports'
import type { TurnFrame } from './turn-state'

/** Git 收尾已完成。补充回合只核对证据，不再进入委派或合入流程。 */
export async function checkClosingDeliveries(
  ports: CompleteTurnPorts, frame: TurnFrame, session: DelegationSession,
  outcome: TurnCoordinatorResult, maxFeedbackTurns: number
): Promise<string | undefined> {
  const { taskId, claim, expected, runState, isMcp } = frame
  const tracker = ports.runScopes.of(taskId, claim.runId).mergeTracker
  if (!tracker?.pendingBranches.size || (!tracker.finalDeliveries.size && !tracker.aggregate)) return
  const isActive = () => ports.isCurrentRun(claim) && ports.delegation.opts().autoMergeToBase === true
  const ctx = { tracker, expectedLeader: expected, ports: ports.delegation.autoMergePorts(), isActive, inspect: inspectLeaderDelivery }
  const inspect = async () => {
    const pending: PendingDelivery[] = []
    for (const result of await reconcileLeaderDeliveries(ctx, true)) {
      if (!result.ok) ports.note(taskId, `交付核对未完成，保留来源。原因为 ${result.error}`, expected)
      else if (result.status === 'pending') pending.push(result)
    }
    return pending
  }
  const pending = await inspect()
  if (!pending.length || !isMcp || !outcome.settled || outcome.parkedForUserQuestion || outcome.budgetCapped
    || frame.isRestrictedHost || frame.isInvestigation) return
  const canSend = () => {
    const task = ports.store.get(taskId)
    const { actions } = runState
    if (!task || !isActive() || tracker.deliveryCheckSent || runState.phase !== 'active'
      || runState.budget.feedbackTurns >= maxFeedbackTurns || runState.awaitingUserQuestion || runState.inFlightAsyncAccepts
      || actions.handoff || actions.relayConclusion || actions.investigates.length || actions.consults.length
      || actions.borrows.length || actions.councils.length || task.pendingQuestion?.status === 'pending'
      || task.pendingFollowUps?.length || task.parked || task.suspended || task.relayConclusion || task.gitOperation
      || task.relayControl === 'stop' || task.relayControl === 'pause' || hasBoundaryMail(ports.store, task)
      || ports.delegation.delegateLedger.hasPendingSpawns(taskId) || session.hasPendingChildren() || ports.relayBusy?.(taskId)) return false
    const tasks = ports.store.list()
    if (relayHold(tasks, taskId) || tasks.some(t => t.parentTaskId === taskId && effectiveDelegateOwner(t) === claim.runId
      && (t.status === 'running' || t.status === 'queued' || (t.status === 'failed' && ports.relayBusy?.(t.id))))) return false
    const open = new Set(pendingDeliveryBranches(task.integration))
    return pending.every(item => open.has(item.branch) && tracker.pendingConfirmationVersions.get(item.branch)?.version === item.version)
  }
  if (!canSend()) return
  const prompt = deliveryCheckPrompt(pending)
  runState.deliveryCheckActive = true
  try {
    const reply = await ports.sendTurn(taskId, frame.session, () => {
      if (!canSend()) return null
      tracker.deliveryCheckSent = true
      ports.note(taskId, `收尾核对发现 ${pending.length} 个来源仍有差异，已发起一次交付核对`, expected)
      return prompt
    }, claim)
    if (!isActive() || !tracker.deliveryCheckSent) return
    if (reply.ok) runState.budget.feedbackTurns++
    const remaining = await inspect()
    if (!isActive()) return
    if (remaining.length) ports.note(taskId, `仍待处理的交付已保留，不再回灌。涉及 ${remaining.map(r => r.branch).join('、')}`, expected)
    if (!reply.ok) {
      if (reply.endReason) throw turnErrorWithReason(reply.error || '交付核对回合失败', reply.endReason)
      ports.note(taskId, `交付核对回合失败，未重发。${reply.error ?? ''}`, expected)
      return
    }
    return reply.response.trim()
  } finally {
    runState.deliveryCheckActive = false
  }
}
