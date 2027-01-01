import type { Task } from '../../shared/types'
import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import type { TeamCollab, TeamCollabReview } from '../../shared/team-collab'

/** Only ordinary tasks may use the generic delegation finalizer. */
export function integrationPolicy(task: Pick<Task, 'teamCollab' | 'teamCollabRef'>, auto?: boolean) {
  if (task.teamCollab) return 'root'
  if (task.teamCollabRef) return task.teamCollabRef.role
  return auto === true ? 'ordinary-auto' : 'ordinary-branch'
}

export function currentReview(state: TeamCollab, parent: Task, child: Task): TeamCollabReview | undefined {
  const ref = child.teamCollabRef
  if (!ref || ref.planVersion !== state.planVersion || child.parentTaskId !== parent.id
    || ref.rootTaskId !== (parent.teamCollabRef?.rootTaskId ?? parent.id)
    || !parent.runId || effectiveDelegateOwner(child) !== parent.runId || !child.runId) return
  return state.reviews.find(review => review.planVersion === state.planVersion
    && review.parentTaskId === parent.id && review.parentRunId === parent.runId
    && review.childTaskId === child.id && review.childRunId === child.runId)
}

/** Failed/cancelled and explicitly discarded deliveries contribute no code. */
export function unresolvedChildren(state: TeamCollab, parent: Task, tasks: readonly Task[]): Task[] {
  return tasks.filter(child => {
    if (child.parentTaskId !== parent.id || child.teamCollabRef?.planVersion !== state.planVersion
      || child.status === 'failed' || child.status === 'cancelled') return false
    const review = currentReview(state, parent, child)
    return child.status !== 'done' || !review || (review.verdict === 'pass' && !review.integratedSha)
  })
}
