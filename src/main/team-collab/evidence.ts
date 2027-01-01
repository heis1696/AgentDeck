import type { Task } from '../../shared/types'
import { findOutOfScopePaths, normalizeWriteScopeEntry } from '../../shared/write-scope'
import { branchHead, diffNameOnlyBetween, isBranchAncestor, sameWorktreePath, verifyManagedIntegrationWorktreeSync } from '../git'
import { worktreeDirty } from '../git/worktree-remove'
import { currentReview, unresolvedChildren } from './policy'

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** Use Git's actual filenames. Normalizing a filename must never turn it into another allowed file. */
export async function checkedPaths(dir: string, base: string, head: string, scope: readonly string[]): Promise<string[]> {
  if (!oid.test(base) || !oid.test(head) || !await isBranchAncestor(dir, base, head)) {
    throw new Error('交付提交不属于登记基线')
  }
  const diff = await diffNameOnlyBetween(dir, base, head)
  if (!diff.ok) throw new Error(`无法核对实际改动：${diff.reason}`)
  for (const path of diff.paths) {
    const parsed = normalizeWriteScopeEntry(path)
    if (!parsed.ok || parsed.entry.path !== path) throw new Error(`无法安全核对路径：${path}`)
  }
  const outside = findOutOfScopePaths(diff.paths, scope)
  if (outside.length) throw new Error(`交付越界：${outside.slice(0, 5).join('、')}`)
  return diff.paths
}

export async function cleanManagedHead(task: Task): Promise<string> {
  const tree = task.worktree
  if (!tree || tree.ownerTaskId !== task.id || !sameWorktreePath(tree.path, task.workdir)
    || !verifyManagedIntegrationWorktreeSync(tree)) throw new Error('联合攻坚工作树归属、代际或检出分支已变化')
  const head = await branchHead(tree.path, 'HEAD')
  const status = await worktreeDirty(tree.path)
  if (!oid.test(head) || !status.ok || status.dirty || !verifyManagedIntegrationWorktreeSync(tree)
    || head !== await branchHead(tree.repoDir, `refs/heads/${tree.branch}`)) {
    throw new Error('工作树有未提交改动或无法核实当前 HEAD')
  }
  return head
}

/** Same gate for recording verification and for host delivery. Call again under the delivery lock. */
export async function checkTeamCollabHead(root: Task, tasks: readonly Task[], expectedSha: string): Promise<void> {
  const state = root.teamCollab
  const base = state?.baseline
  const plan = state?.plan
  if (!state || !base || !plan || !root.runId || root.parentTaskId || !root.worktree
    || !sameWorktreePath(base.repoDir, root.worktree.repoDir)
    || root.worktree.branch !== `agentdeck/task-${root.id}`
    || state.intents.length || !['active', 'verifying', 'ready'].includes(state.status)
    || unresolvedChildren(state, root, tasks).length) throw new Error('计划、集成树或子单尚未就绪，不能确认验证')
  if (!oid.test(expectedSha) || expectedSha !== await cleanManagedHead(root)) throw new Error('验证的 HEAD 与当前提交不一致')
  const dir = root.workdir
  await checkedPaths(dir, base.replayBaseSha, expectedSha, [
    ...plan.coordinatorScope, ...plan.groups.flatMap(group => group.writeScope)
  ])
  for (const group of plan.groups) {
    const progress = state.groups.find(item => item.groupId === group.captainId)
    const child = tasks.find(task => task.id === progress?.taskId)
    const review = child && currentReview(state, root, child)
    if (progress?.status !== 'integrated' || !child || child.agentId !== group.captainId
      || child.teamCollabRef?.role !== 'captain' || child.teamCollabRef.groupId !== group.captainId
      || child.status !== 'done' || progress.runId !== child.runId || unresolvedChildren(state, child, tasks).length
      || review?.verdict !== 'pass' || !review.integratedSha || !oid.test(review.integratedSha)
      || !oid.test(review.sourceSha) || !await isBranchAncestor(dir, review.sourceSha, review.integratedSha)
      || !await isBranchAncestor(dir, review.integratedSha, expectedSha)) {
      throw new Error(`组 ${group.captainId} 缺少当前运行的合入凭证`)
    }
    // A coordinator may edit its own files after merging, but cannot replace or revert a group's content.
    const delta = await diffNameOnlyBetween(dir, review.sourceSha, expectedSha)
    if (!delta.ok || delta.paths.some(path => !findOutOfScopePaths([path], group.writeScope).length)) {
      throw new Error(`组 ${group.captainId} 的交付内容与已审核提交不一致`)
    }
  }
  if (expectedSha !== await cleanManagedHead(root)) throw new Error('核验期间集成树已变化')
}
