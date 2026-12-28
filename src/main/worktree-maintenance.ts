// 工作树清扫的共用流程：启动与定时维护、设置页手动清理都从这里取租约并回写结果。
import path from 'node:path'
import type { Task } from '../shared/types'
import type { TaskStore } from './store'
import { listWorktreeMetadata, shouldKeepTaskWorktree, worktreePathKey, type sweepWorktrees, type WorktreePruneLease } from './git'

type CleanupStore = Pick<TaskStore, 'list' | 'update' | 'claimWorktreeCleanup' | 'releaseGitOperation' | 'noteWorktreeCleanupFailure'>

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
  const tasks = store.list()
  const report = await sweep(repoDir, (owner, worktree) => shouldKeepTaskWorktree(tasks, repoDir, owner, worktree, options.keep), {
    ...(options.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
    beforeReclaim: (workdir) => deps.releaseWorktreeSessions(workdir),
    claimWorktree: (owner, merge) => claimWorktreeLease(store, repoDir, owner, merge)
  })
  for (const failure of report.failed) store.noteWorktreeCleanupFailure(repoDir, failure)
  // 按折叠后的路径键配对：任务登记与磁盘元数据的大小写、盘符写法可能不同
  const taskByPath = new Map<string, Task>()
  for (const task of tasks) if (task.worktree) taskByPath.set(worktreePathKey(task.worktree.path), task)
  for (const metadata of listWorktreeMetadata(repoDir)) {
    const task = taskByPath.get(worktreePathKey(metadata.path))
    if (task?.worktree && (metadata.ownerTaskId === task.id || metadata.cleanupStatus !== 'pooled') && task.worktree.cleanupStatus !== metadata.cleanupStatus) {
      store.update(task.id, { worktree: metadata })
    }
  }
  return report
}
