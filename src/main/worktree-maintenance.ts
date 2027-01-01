// 工作树清扫的共用流程：启动与定时维护、设置页手动清理都从这里取租约并回写结果。
import path from 'node:path'
import type { TaskStore } from './store'
import { listWorktreeMetadata, sameWorktreePath, shouldKeepTaskWorktree, WORKTREE_POOL_OWNER, worktreePathKey, type sweepWorktrees, type WorktreePruneLease } from './git'

type CleanupStore = Pick<TaskStore, 'list' | 'transaction' | 'claimWorktreeCleanup' | 'releaseGitOperation' | 'noteWorktreeCleanupFailure'>

function repoHasTasks(store: Pick<TaskStore, 'list'>, repoDir: string): boolean {
  const rootKey = worktreePathKey(repoDir)
  const rootPrefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`
  return store.list().some((task) => [task.worktree?.repoDir, task.workdir].some((candidate) => {
    if (!candidate) return false
    const key = worktreePathKey(candidate)
    return key === rootKey || key.startsWith(rootPrefix)
  }))
}

/** 清扫前占住相关任务。合并用的临时树在仓库已无任务时没有可占对象，直接放行。 */
export function claimWorktreeLease(store: CleanupStore, repoDir: string, owner: string, merge: boolean): WorktreePruneLease | undefined {
  const claim = store.claimWorktreeCleanup(repoDir, owner, merge)
  if (claim) return { release: () => { try { store.releaseGitOperation(claim) } catch {} } }
  return merge && !repoHasTasks(store, repoDir) ? { release: () => {} } : undefined
}

/** 清扫一个仓库，把失败记到所属任务的时间线，并把磁盘上的清理状态同步回任务登记。 */
export async function cleanRepoWorktrees(
  deps: { store: CleanupStore; releaseWorktreeSessions: (workdir: string) => Promise<boolean> },
  repoDir: string,
  /** sweepWorktrees 额外清退已交付快照，用于后台维护；手动清理用 pruneWorktrees */
  sweep: typeof sweepWorktrees,
  options: { keep?: Parameters<typeof shouldKeepTaskWorktree>[4]; maxAgeMs?: number } = {}
): ReturnType<typeof sweepWorktrees> {
  const { store } = deps
  // 保留判定重读最新任务：清扫是逐树推进的异步窗口，早先快照会漏掉窗口内新增的
  // 交付保护信号（改绑、归档登记、转接、攻坚收口状态变化）。
  const report = await sweep(repoDir, (owner, worktree) => shouldKeepTaskWorktree(store.list(), repoDir, owner, worktree, options.keep), {
    ...(options.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
    beforeReclaim: (workdir) => deps.releaseWorktreeSessions(workdir),
    claimWorktree: (owner, merge) => claimWorktreeLease(store, repoDir, owner, merge)
  })
  for (const failure of report.failed) store.noteWorktreeCleanupFailure(repoDir, failure)
  // 维护回写在事务内重读最新任务：清扫期间任务可能被并发改写、删除，或其旧槽位已
  // 归池并被另一任务出池复用（同世代不同租约，owner/分支/租约都换人）。严格核对
  // owner（磁盘与登记双向）、仓库、路径、分支、非空世代、poolLeaseId 全部一致，才把
  // 清理状态和同一路径的磁盘写法合并回任务登记，保留任务的业务元数据。
  // 池条目（owner=池标记）不属于任何单，一律跳过。
  store.transaction((tx) => {
    for (const metadata of listWorktreeMetadata(repoDir)) {
      if (metadata.ownerTaskId === WORKTREE_POOL_OWNER) continue
      const task = tx.get(metadata.ownerTaskId)
      if (!task?.worktree || task.worktree.ownerTaskId !== task.id || metadata.ownerTaskId !== task.id) continue
      if (!sameWorktreePath(task.worktree.repoDir, metadata.repoDir) || !sameWorktreePath(task.worktree.path, metadata.path)) continue
      if (task.worktree.branch !== metadata.branch) continue
      if (!task.worktree.generationId || !metadata.generationId || task.worktree.generationId !== metadata.generationId) continue
      if ((task.worktree.poolLeaseId ?? undefined) !== (metadata.poolLeaseId ?? undefined)) continue
      if (task.worktree.cleanupStatus === metadata.cleanupStatus
        && task.worktree.cleanupReason === metadata.cleanupReason
        && task.worktree.cleanedAt === metadata.cleanedAt) continue
      tx.update(task.id, { worktree: { ...task.worktree, path: metadata.path,
        cleanupStatus: metadata.cleanupStatus, cleanupReason: metadata.cleanupReason, cleanedAt: metadata.cleanedAt } })
    }
  })
  return report
}
