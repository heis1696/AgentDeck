import type { Task } from './types'

/** 恢复凭据与工作区落地证据独立。引用不随普通回收站轮换。 */
export interface DeliveryArchive {
  /** refs/agentdeck/deliveries/ 下的唯一恢复引用，指向 snapshotSha。 */
  ref: string
  branch: string
  baseSha: string
  sourceSha: string
  snapshotSha: string
  /** 暂存区和磁盘可能不同，恢复时分别核验。 */
  indexTreeSha: string
  rawTreeSha?: string
  dirty: boolean
  createdAt: number
}

/** 在释放目录前持久化 pinned，清理失败不改变交付结论。 */
export interface DeliveryCleanup {
  branch: string
  repoDir: string
  generationId?: string
  poolLeaseId?: string
  runId?: string
  archive?: DeliveryArchive
  status: 'pinned' | 'pooled' | 'removed' | 'retained' | 'failed' | 'archived'
  reason?: string
  updatedAt: number
}

/** 只取当前运行和当前槽位的凭据，旧记录仅供显式恢复。 */
export function deliveryCleanupFor(task: Task | undefined, branch: string): DeliveryCleanup | undefined {
  if (!task || !Array.isArray(task.deliveryCleanup)) return
  const tree = task.worktree?.branch === branch ? task.worktree : undefined
  for (let i = task.deliveryCleanup.length - 1; i >= 0; i--) {
    const row = task.deliveryCleanup[i]
    if (row?.branch === branch && row.runId === task.runId
      && (!tree || (tree.generationId === row.generationId && tree.poolLeaseId === row.poolLeaseId))) return row
  }
}

/** 脏树的分支顶端不能代表整份交付。pinned 也可能是目录已移除后中断。 */
export function needsArchivedSnapshot(task: Task | undefined, branch: string): boolean {
  return deliveryCleanupFor(task, branch)?.archive?.dirty === true
}
