// Durable transfer of delivery disposition, independent of the original execution tree.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import type { DeliveryHandoff, Task } from '../shared/types'
import type { TaskExpectation } from './store'
import type { DelegateBatchEntryInput } from './execution/feedback-store'

export const MANUAL_DELIVERY_REASON = '逐文件应用待核对余项'

/** Corrupt disposition never falls back to the original execution owner. */
export function normalizeDeliveryHandoff(raw: unknown, hasBranch: boolean, now: number): {
  handoff: DeliveryHandoff; ownerOverride?: string
} {
  const h: Record<string, unknown> = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown> : {}
  const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
  const validHead = typeof h.sourceHead === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(h.sourceHead)
  const requiresHead = hasBranch && (h.state === 'pending_review' || h.state === 'approved')
  if (!text(h.ownerTaskId) || !text(h.fromTaskId) || !text(h.childRunId)
    || typeof h.childVersion !== 'string' || !/^[a-f0-9]{64}$/.test(h.childVersion)
    || typeof h.transferredAt !== 'number' || !Number.isFinite(h.transferredAt) || h.transferredAt <= 0
    || !['pending_review', 'approved', 'accepted', 'rejected', 'merged', 'quarantined'].includes(String(h.state))
    || (h.state === 'approved' && !text(h.ownerRunId)) || (requiresHead && !validHead)) {
    const ownerTaskId = text(h.ownerTaskId) ? h.ownerTaskId : '__invalid_delivery_owner__'
    return { ownerOverride: `transfer:${ownerTaskId}`, handoff: {
      ownerTaskId, fromTaskId: text(h.fromTaskId) ? h.fromTaskId : 'unknown',
      childRunId: text(h.childRunId) ? h.childRunId : 'unknown', childVersion: '0'.repeat(64),
      transferredAt: now > 0 ? now : Date.now(), state: 'quarantined', reason: '交付处置记录损坏，需人工核对'
    } }
  }
  return { handoff: {
    ownerTaskId: h.ownerTaskId, fromTaskId: h.fromTaskId, childRunId: h.childRunId,
    childVersion: h.childVersion, transferredAt: h.transferredAt, state: h.state as DeliveryHandoff['state'],
    ...(text(h.ownerRunId) ? { ownerRunId: h.ownerRunId } : {}),
    ...(validHead ? { sourceHead: (h.sourceHead as string).toLowerCase() } : {}),
    ...(text(h.targetBranch) && typeof h.targetHead === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(h.targetHead)
      ? { targetBranch: h.targetBranch, targetHead: h.targetHead } : {}),
    ...(text(h.promptDigest) ? { promptDigest: h.promptDigest } : {}),
    ...(h.priorVerdict === 'pass' || h.priorVerdict === 'fail' ? { priorVerdict: h.priorVerdict } : {}),
    ...(text(h.reason) ? { reason: h.reason.slice(0, 500) } : {})
  } }
}

/** Stable report identity, independent of the transferable reviewer. */
export function deliveryVersion(task: Task): string {
  return createHash('sha256').update(JSON.stringify([task.id, task.runId, task.status, task.result,
    task.attempt, task.endedAt, task.workVersion, task.workdir, task.unavailableReason, task.dispatchId, task.worktree?.branch,
    task.worktree?.baseSha, task.worktree?.generationId, task.worktree?.replay?.commitSha, task.integration,
    task.gitDiff, task.gitStat, task.gitSnapshot])).digest('hex')
}

/** Read a branch identity without modifying its worktree; missing Git is not evidence of a commit. */
export function deliverySourceHead(task: Task): string | undefined {
  const branch = task.worktree?.branch
  const dir = task.worktree?.repoDir || task.workdir
  if (!branch || !dir) return undefined
  const result = spawnSync('git', ['-C', dir, 'rev-parse', '--verify', `refs/heads/${branch}`],
    { encoding: 'utf8', timeout: 5000, windowsHide: true })
  const sha = result.status === 0 ? result.stdout.trim() : ''
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha) ? sha.toLowerCase() : undefined
}

// Bind the review to the checked-out target before taking the store lock.
// Branch and commit come from one Git query. A detached HEAD cannot be approved for automatic integration.
export function reviewTarget(dir?: string) {
  if (!dir) return
  const result = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'],
    { encoding: 'utf8', timeout: 5000, windowsHide: true })
  const [head, branch] = result.status === 0 ? result.stdout.trim().split(/\r?\n/) : []
  if (head && branch && branch !== 'HEAD' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return { targetBranch: branch, targetHead: head }
}

export function deliverySourceUnchanged(task: Task): boolean {
  const handoff = task.deliveryHandoff
  if (!handoff) return true
  if (!task.worktree?.branch) return !handoff.sourceHead
  return !!handoff.sourceHead && deliverySourceHead(task) === handoff.sourceHead
}

/** Include quarantined items so preview and retention can keep them visible. */
export function listTransferredDeliveries(tasks: readonly Task[], ownerTaskId: string): Task[] {
  return tasks.filter(t => t.deliveryHandoff?.ownerTaskId === ownerTaskId)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

export function isUnresolvedTransferredDelivery(task: Task): boolean {
  const h = task.deliveryHandoff
  return !!h && (h.state === 'pending_review' || h.state === 'approved' || h.state === 'quarantined'
    || (h.state === 'accepted' && h.childVersion !== deliveryVersion(task)))
    && !task.worktree?.mergedIntoBranch && !task.worktree?.mergedAt
}

/** 本次运行已审核通过、还没合入的转接交付，收尾时要一并处理 */
export function approvedTransfers(tasks: readonly Task[], ownerTaskId: string, runId: string): Task[] {
  return listTransferredDeliveries(tasks, ownerTaskId)
    .filter(child => child.deliveryHandoff?.ownerRunId === runId && child.deliveryHandoff.state === 'approved' && !child.worktree?.mergedIntoBranch)
}

export function transferableReviewEntries(tasks: readonly Task[], ownerTaskId: string, runId: string): DelegateBatchEntryInput[] {
  return listTransferredDeliveries(tasks, ownerTaskId)
    .filter(child => child.deliveryHandoff?.ownerRunId === runId && child.deliveryHandoff.state === 'pending_review'
      && child.status === 'done' && child.runId === child.deliveryHandoff.childRunId
      && deliveryVersion(child) === child.deliveryHandoff.childVersion)
    .map((child, i) => {
      const expected: TaskExpectation = { status: 'done', runId: child.runId, executionOwner: child.executionOwner,
        attempt: child.attempt, endedAt: child.endedAt, delegateOwnerRunId: runId, deliveryVersion: child.deliveryHandoff!.childVersion }
      return { seq: i + 1, childId: child.id, worker: child.agentId || child.backend, title: child.title,
        status: child.status, fullText: child.result || '（无最终输出）', reviewable: true, expected, ownerRunId: runId,
        canFollowUp: false, followUpUnavailableReason: '原子单未移交执行权' }
    })
}
