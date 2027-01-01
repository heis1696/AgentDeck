import { createHash } from 'node:crypto'
import path from 'node:path'
import type { Task, WorkspaceDelivery } from '../shared/types'
import { workspaceDelivery } from '../shared/workspace-delivery'
import type { TaskMergeToBaseExtendedResult, TaskMergeToBaseOptions } from './auto-merge'
import { adoptInterruptedApprovals } from './delivery-merge'
import { reclaimVerifiedWorkspace, type CleanupContext } from './delivery-cleanup'
import { resolveRepositoryRoot, runGit, worktreePathKey } from './git'
import { reconcileIntegrationRecords } from './git-ui/integration'
import { withRepoWriteLock } from './git-ui/lock'
import type { TaskStore } from './store'

/** 同一仓库的任务归为一组；目录缺失时为空串 */
export function deliveryRepoKey(task: Task): string {
  const dir = deliveryRepoDir(task)
  return dir ? worktreePathKey(dir) : ''
}

export interface MergeQueueDeps {
  store: Pick<TaskStore, 'list' | 'get' | 'updateIf'>
  /** 关闭自动合入时只核对销账，不重试 */
  enabled: () => boolean
  merge: (taskId: string, options: TaskMergeToBaseOptions) => Promise<TaskMergeToBaseExtendedResult>
  pushTask?: (taskId: string) => void
  cleanup?: { store: TaskStore; host: CleanupContext['host'] }
  debounceMs?: number
}

const TERMINAL = new Set<Task['status']>(['done', 'failed', 'cancelled'])
const MANAGED = /[\\/]\.agentdeck-worktrees(?:[\\/]|$)/

export function hasOpenDelivery(task: Task): boolean {
  const record = task.integration
  return !!record && ((record.mode !== 'dismissed' && !!record.pendingBranches?.length) || !!record.heldBranches?.length)
}

/** 托管工作树可能已回收，按路径取回主仓库目录 */
export function deliveryRepoDir(task: Task): string {
  const dir = task.worktree?.repoDir || task.workdir || ''
  const at = dir.search(MANAGED)
  return at > 0 ? dir.slice(0, at) : dir
}

/** 仓库级待合入队列：任务结束、Git 操作或工作区变化后，核对销账并重试暂缓的来源。
 *  仓库状态与上次尝试相同就跳过，重试自身触发的通知不会形成循环。 */
export class MergeQueue {
  private readonly attempted = new Map<string, string>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> | undefined
  private again = false
  private disposed = false

  constructor(private readonly deps: MergeQueueDeps) {}

  schedule(): void {
    if (this.disposed || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.run()
    }, this.deps.debounceMs ?? 1500)
    this.timer.unref?.()
  }

  run(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = (async () => {
      do {
        this.again = false
        await this.pass()
      } while (this.again && !this.disposed)
    })().finally(() => { this.running = undefined })
    return this.running
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    await this.running
  }

  private async pass(): Promise<void> {
    adoptInterruptedApprovals(this.deps.store)
    const repos = new Map<string, { root: string; tasks: Task[] }>()
    for (const task of this.deps.store.list()) {
      if (!TERMINAL.has(task.status) || task.gitOperation || task.deliveryTransferToTaskId || task.deliveryIntegrationNeedsReview || !hasOpenDelivery(task)) continue
      const dir = deliveryRepoDir(task)
      const root = dir ? await resolveRepositoryRoot(path.resolve(dir)).catch(() => null) : null
      if (!root) continue
      const key = worktreePathKey(root)
      const repo = repos.get(key) ?? { root, tasks: [] }
      repo.tasks.push(task)
      repos.set(key, repo)
    }
    for (const [key, repo] of repos) {
      if (this.disposed) return
      try { await this.processRepo(key, repo.root, repo.tasks) } catch (error) {
        console.warn(`[merge-queue] ${repo.root} 核对失败，等待下次触发`, error)
      }
    }
  }

  private async processRepo(key: string, root: string, tasks: Task[]): Promise<void> {
    // 相同路径的 M→M 编辑不改变 status。每次只核对开放来源，签名仅用于去重写操作。
    const uncertain = await withRepoWriteLock(root, async () => {
      const cleanup = this.deps.cleanup
      const verified: Array<[Task, string, WorkspaceDelivery]> = []
      const enabled = () => !this.disposed && this.deps.enabled()
      const blocked = await reconcileIntegrationRecords(this.deps, root, tasks.map(task => task.id),
        cleanup && enabled() ? (...args) => { verified.push(args) } : undefined)
      if (cleanup) for (const [leader, branch, proof] of verified) {
        const released = await reclaimVerifiedWorkspace(cleanup.store, cleanup.host, root, leader, branch, proof, enabled)
        if (released) this.deps.pushTask?.(released.ownerId)
      }
      return blocked
    })
    if (this.disposed || !this.deps.enabled()) {
      this.attempted.delete(key)
      return
    }
    const currentTasks = tasks.map(task => this.deps.store.get(task.id) ?? task)
    const signature = await this.signature(root, currentTasks, uncertain)
    if (!signature || this.attempted.get(key) === signature) return
    this.attempted.set(key, signature)
    // 先完成的先合入
    const order = [...tasks].sort((a, b) => (a.endedAt ?? a.createdAt) - (b.endedAt ?? b.createdAt))
    for (const { id } of order) {
      if (this.disposed) return
      const current = this.deps.store.get(id)
      const record = current?.integration
      if (!record || current?.deliveryTransferToTaskId || current?.deliveryIntegrationNeedsReview || record.mode === 'dismissed') continue
      // 带有效落地证据的来源已在工作区，排除出自动重试；撤销后证据被剔除且 retryHeads 已清，同样不会重放
      const branches = (record.pendingBranches ?? []).filter(branch =>
        record.retryHeads?.[branch] && !uncertain.has(branch) && !workspaceDelivery(record, branch))
      if (branches.length) await this.deps.merge(id, { auto: { branches } })
    }
  }

  private async signature(root: string, tasks: Task[], uncertain: Set<string>): Promise<string | undefined> {
    const [state, refs] = await Promise.all([
      runGit(root, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=all', '-z'], 60_000),
      runGit(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/agentdeck/'], 15_000)
    ])
    if (!state.ok || !refs.ok) return undefined
    const records = tasks.map(task => [task.id, task.status, task.integration?.pendingBranches, task.integration?.heldBranches, task.integration?.retryHeads, task.integration?.workspaceApplied])
    return createHash('sha256').update(JSON.stringify([state.stdout, refs.stdout, records, [...uncertain].sort()])).digest('hex')
  }
}
