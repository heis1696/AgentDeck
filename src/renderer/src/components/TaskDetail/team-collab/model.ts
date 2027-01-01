// 联合攻坚详情页的纯推导：手动应用资格。
import type { Task } from '../../../../../shared/types'

export function hasCurrentVerification(task: Task): boolean {
  const state = task.teamCollab
  const proof = state?.verification
  return Boolean(state && proof && task.runId && task.runId === proof.runId
    && state.planVersion === proof.planVersion && proof.sha.trim() && proof.evidence.trim())
}

/**
 * 与 main/team-collab/delivery.ts 的交付闸门对齐（仓库路径只能由主进程核对）。
 * 只决定是否展示入口，主进程仍会在锁内复查。
 */
export function canApplyTeamCollab(task: Task): boolean {
  const state = task.teamCollab
  const base = state?.baseline
  const branch = task.worktree?.branch
  const integration = task.integration
  return Boolean(
    !task.parentTaskId && !task.teamCollabRef && state && base && branch
    && task.status === 'done' && hasCurrentVerification(task)
    && state.status === 'ready' && !state.intents.length
    && !task.deliveryTransferToTaskId && !task.deliveryIntegrationNeedsReview && !task.gitOperation
    && integration?.mode === 'integration_branch' && integration.branch === branch
    && integration.targetBranch === base.targetBranch
    && !integration.pendingBranches?.some((name) => name !== branch)
  )
}
