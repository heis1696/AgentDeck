// 工作树归还与回收审计的共用流程：归属参数、结果回写、所有权转移判定、残留审计只在这里拼装。
import type { Task, TaskEvent, WorktreeInfo } from '../shared/types'
import type { TaskExpectation, TaskStore } from './store'
import type { MonitorManager } from './execution/monitor'
import {
  emitWorktreeCleanupVerificationEvent,
  type WorktreeBuildMonitorEventMeta,
  type WorktreeCleanupAuditCause
} from './execution/worktree-build-monitor'
import { branchHead, isForeignWorktree, reclaimWorktree } from './git'
import { releaseDeliveryTree } from './delivery-cleanup'
import type { WorktreeCleanupResult } from './git/types'

export interface WorktreeSessionHost {
  releaseWorktreeSessions?: (workdir: string) => Promise<boolean>
}

/** 归还工作树：优先回复用池，回不去则移除；分支由调用方处置。host 省略时不释放后端会话。 */
export function returnWorktree(
  tree: { path: string; ownerTaskId: string; generationId?: string; poolLeaseId?: string; branch?: string },
  host?: WorktreeSessionHost
): Promise<WorktreeCleanupResult> {
  return reclaimWorktree(tree.path, {
    repool: true,
    expectedOwnerTaskId: tree.ownerTaskId,
    expectedPoolLeaseId: tree.poolLeaseId,
    expectedBranch: tree.branch,
    beforeReclaim: host?.releaseWorktreeSessions ? (workdir) => host.releaseWorktreeSessions!(workdir) : undefined,
    ...(tree.generationId ? { expectedGenerationId: tree.generationId } : {})
  })
}

/** 树已归池并被后续派单复用：改动都在分支上，对本单已无可回收对象，登记也不该再改。 */
export function isWorktreeTransferred(result: WorktreeCleanupResult): boolean {
  return !result.ok && result.code === 'owner-changed'
}

/** 把回收结果写回任务上的工作树登记。 */
export function withCleanupResult(worktree: WorktreeInfo, result: WorktreeCleanupResult): WorktreeInfo {
  return {
    ...worktree,
    cleanupStatus: result.status,
    ...(result.reason ? { cleanupReason: result.reason } : {}),
    ...(result.ok ? { cleanedAt: Date.now() } : {})
  }
}

export type SettledChildReturn =
  | { state: 'skipped' | 'busy' | 'abandoned' }
  | { state: 'returned'; result: WorktreeCleanupResult; child?: Task }

/**
 * 子单终态后立即归还工作树，供下一轮派单换基线复用；集成仍按分支合并，不受影响。
 * 取消的单保留现场，挂着自动重试的失败单还要用树，都跳过。
 */
export async function returnSettledChildWorktree(
  deps: {
    store: Pick<TaskStore, 'get' | 'matches' | 'list' | 'transaction' | 'claimGitOperation' | 'releaseGitOperation'>
    host: WorktreeSessionHost & { hasPendingRetry?: (taskId: string) => boolean }
    active: () => boolean
  },
  child: Task | undefined
): Promise<SettledChildReturn> {
  const { store, host, active } = deps
  if (!child?.worktree || !child.workdir || (child.status !== 'done' && child.status !== 'failed')) return { state: 'skipped' }
  // 两级审核和返工还要复核实际检出、代际与工作树内容，不能提前把槽位转给其他任务。
  if (!child.parentTaskId || child.teamCollabRef || child.deliveryHandoff || child.deliveryTransferToTaskId
    || child.status === 'failed' || host.hasPendingRetry?.(child.id)) return { state: 'skipped' }
  const captured: TaskExpectation = {
    status: child.status, runId: child.runId, executionOwner: child.executionOwner,
    attempt: child.attempt, startedAt: child.startedAt, phaseIndex: child.phaseIndex,
    workdir: child.workdir, workVersion: child.workVersion
  }
  const operation = store.claimGitOperation([{ id: child.id, expected: captured }])
  if (!operation) return { state: 'busy' }
  let result: WorktreeCleanupResult
  try {
    const sourceSha = await branchHead(child.worktree.repoDir, 'refs/heads/' + child.worktree.branch)
    result = await releaseDeliveryTree({ store, host, owner: child, token: operation.token, active, leaderId: child.parentTaskId }, sourceSha)
    if (!active()) return { state: 'abandoned' }
  } finally {
    store.releaseGitOperation(operation)
  }
  const current = store.get(child.id)
  return { state: 'returned', result, ...(current && store.matches(child.id, captured) ? { child: current } : {}) }
}

/** 建树或重开之后没能交接出去：回收并留下残留审计。回收失败只进审计，不抛出。 */
export async function reclaimWithAudit(input: {
  path: string
  reclaim: () => Promise<WorktreeCleanupResult>
  audit: {
    manager?: MonitorManager
    onMonitorEvent?: (event: Omit<TaskEvent, 'seq'>, meta?: WorktreeBuildMonitorEventMeta) => void
    sourceMonitorId?: string
    targetId: string
    targetLabel: string
    runId?: string
    cause: WorktreeCleanupAuditCause
  }
  /** failure 为空串表示已干净回收 */
  summary: (failure: string) => string
}): Promise<void> {
  let failure = ''
  let result: WorktreeCleanupResult | undefined
  try {
    result = await input.reclaim()
    if (!result.ok) failure = `回收结果 ${result.status}：${result.reason ?? '未知原因'}`
  } catch (error) {
    failure = `回收异常：${error instanceof Error ? error.message : String(error)}`
  }
  emitWorktreeCleanupVerificationEvent({
    ...input.audit,
    report: {
      cleaned: !failure,
      ownership: isForeignWorktree(result) ? 'foreign' : 'owned',
      residue: result?.residue?.length ? result.residue : (failure ? [`目录 ${input.path}`] : []),
      summary: input.summary(failure)
    }
  })
}
