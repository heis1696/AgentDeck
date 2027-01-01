import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import type { Task } from '../../shared/types'
import { childVersionExpectation } from '../delegate/runtime'
import { transferableReviewEntries } from '../delivery-handoff'
import type { DelegateBatchEntryInput } from '../execution/feedback-store'
import type { RunClaim } from '../execution/identity'
import type { TaskStore } from '../store'
import { currentReview } from './policy'

type Reader = Pick<TaskStore, 'list' | 'get'>

/** Only the claim transaction can change owner. Never infer ownership from a plan or a shared Issue. */
export function resumedCollabChildren(store: Reader, parent: Task): Task[] {
  const ref = parent.teamCollabRef
  if (!parent.runId || (!parent.teamCollab && ref?.role !== 'captain')) return []
  const root = ref ? store.get(ref.rootTaskId) : parent
  const state = root?.teamCollab
  if (!root || !state || (ref && ref.planVersion !== state.planVersion)) return []
  return store.list().filter(child => {
    const link = child.teamCollabRef
    return child.parentTaskId === parent.id && link?.rootTaskId === root.id
      && link.planVersion === state.planVersion && effectiveDelegateOwner(child) === parent.runId
      && child.delegateSourceRunId !== parent.runId && !child.deliveryHandoff && !child.deliveryTransferToTaskId
      && !currentReview(state, parent, child)?.integratedSha
  }).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

/** Already delivered results regain the review window without another sendTurn or delivery receipt. */
export function initialReviewEntries(
  store: Reader, claim: RunClaim, gate: (child: Task) => { ok: boolean; reason?: string }
): DelegateBatchEntryInput[] {
  const parent = store.get(claim.taskId)
  if (!parent || parent.runId !== claim.runId) return []
  if (parent.transfer) return transferableReviewEntries(store.list(), parent.id, claim.runId)
  return resumedCollabChildren(store, parent)
    .filter(child => child.delegateDeliveredAt && child.status === 'done' && child.runId)
    .map((child, i) => {
      const follow = gate(child)
      return {
        seq: i + 1, childId: child.id, worker: child.agentId || child.backend, title: child.title,
        status: child.status, fullText: child.result || '（无最终输出）', reviewable: true,
        expected: childVersionExpectation(child), sourceRunId: child.runId, ownerRunId: claim.runId,
        canFollowUp: follow.ok, followUpUnavailableReason: follow.reason
      }
    })
}
