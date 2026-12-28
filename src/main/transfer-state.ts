import { createHash } from 'node:crypto'
import type { Task } from '../shared/types'
import { collectTaskCascade } from './task-lifecycle'
import { deliveryVersion } from './delivery-handoff'

/** 只依据执行记录定位来源。Issue 投影可落后，不能只靠投影指针或列表顺序。 */
export function transferSource(all: readonly Task[], candidate: Task, issueId: string) {
  const roots = all.filter(t => (t.issueId === issueId || (!t.issueId && t.id === candidate.id))
    && !t.parentTaskId && !t.suppressIssue && !t.officeAgentId && !t.council && !t.meetingId)
  // 已取消的任务可以作为本次明确选择的来源，但不能抢占其他可用来源。
  // 追溯时保留已取消的中间棒（转接会先停下旧运行）。
  const byId = new Map(roots.map(t => [t.id, t]))
  const live = roots.filter(t => t.status !== 'cancelled' || t.id === candidate.id || t.relayControl === 'pause' || t.relayControl === 'stop')
  const ancestors = new Set<string>()
  for (const entry of live) {
    let id = entry.continuesFrom
    while (id && !ancestors.has(id)) {
      ancestors.add(id)
      id = byId.get(id)?.continuesFrom
    }
  }
  const tips = live.filter(t => !ancestors.has(t.id))
  if (tips.length === 1) return tips[0]
  return undefined
}

export function transferTeam(all: readonly Task[], sourceId: string): Task[] {
  const team = collectTaskCascade(all, [sourceId]).filter(t => t.id !== sourceId)
  const ids = new Set(team.map(t => t.id))
  return [...team, ...all.filter(t => t.deliveryHandoff?.ownerTaskId === sourceId && !ids.has(t.id))]
}

/** 绑定会影响用户决定的状态。心跳续租和流式日志不能让预览持续过期。 */
export function transferRevision(source: Task, children: readonly Task[]): string {
  const records = [source, ...children].map(t => [
    t.id, t.parentTaskId, t.issueId, t.runId, t.status, t.workVersion, t.agentId, t.backend,
    t.executionOwner?.instance, t.executionOwner?.pid, t.executionOwner?.token,
    t.parked, t.dispatchHold, t.gitOperation?.token, t.continuousRelay, t.relayControl, t.relayGuard, t.relayMessages, t.relayActions, t.relayPlans, t.relayProgress?.requirementVersion,
    t.pendingQuestion, t.pendingFollowUps, t.attempt, t.requestSpanId, t.delegateOwnerRunId, t.id !== source.id && t.status === 'done' ? deliveryVersion(t) : undefined,
    t.deliveryHandoff, t.deliveryReview, t.deliveryTransferToTaskId, t.deliveryIntegrationNeedsReview, t.worktree?.mergedIntoBranch, t.worktree?.mergedAt, t.integration,
    t.dispatchLedger?.records.map(r => [r.dispatchId, r.childTaskId, r.barrier, r.isolated])
  ]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  return createHash('sha256').update(JSON.stringify(records)).digest('hex')
}

export const staleTransfer = () => ({
  ok: false as const,
  stalePreview: true,
  error: '转接来源或队员状态已变化，请重新预览并确认。'
})
