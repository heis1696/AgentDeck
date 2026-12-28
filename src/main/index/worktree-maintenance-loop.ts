// 工作树定时清扫环（index.ts initMain 的 collectKnownWorktreeRepos / runWorktreeMaintenancePass 段落搬迁）：
// 启动对账完成后首扫遗留 worktree，之后每 30 分钟例行清扫一次。
// store / goalStore / automationStore / runner / quitting 是 index.ts 会重新赋值的模块级变量：
// 经取值函数在每次清扫时读取；计时器所有权仍在 index.ts（before-quit 清理）。
import { evictIdlePoolEntries, sweepReportCopies, sweepWorktrees, uniquePathsByKey } from '../git'
import { sweepFallbackReportCopies } from '../execution/feedback-store'
import { cleanRepoWorktrees } from '../worktree-maintenance'
import type { AutomationStore } from '../automation-store'
import type { GoalStore } from '../goal-store'
import type { TaskRunner } from '../runner'
import type { TaskStore } from '../store'

export function startWorktreeMaintenanceLoop(deps: {
  getQuitting: () => boolean
  getStore: () => TaskStore
  getGoalStore: () => GoalStore
  getAutomationStore: () => AutomationStore
  getRunner: () => Pick<TaskRunner, 'releaseWorktreeSessions'>
  fallbackReportsDir: string
}): NodeJS.Timeout {
  const collectKnownWorktreeRepos = () => uniquePathsByKey([
    ...deps.getStore().list().map((t) => t.worktree?.repoDir || t.workdir),
    ...deps.getGoalStore().list().map((g) => g.workdir),
    ...deps.getAutomationStore().list().map((a) => a.workdir)
  ])
  let worktreeMaintenanceBusy = false
  const INTEGRATED_WORKTREE_IDLE_TTL_MS = 24 * 60 * 60 * 1000
  const runWorktreeMaintenancePass = async ({ startup }: { startup: boolean }) => {
    if (deps.getQuitting() || worktreeMaintenanceBusy) return
    worktreeMaintenanceBusy = true
    try {
      if (!startup) {
        await evictIdlePoolEntries().catch(() => {})
      }
      for (const dir of collectKnownWorktreeRepos()) {
        if (deps.getQuitting()) break
        try {
          await cleanRepoWorktrees(
            { store: deps.getStore(), releaseWorktreeSessions: (workdir) => deps.getRunner().releaseWorktreeSessions(workdir) },
            dir, sweepWorktrees, { keep: { maxIntegratedIdleMs: INTEGRATED_WORKTREE_IDLE_TTL_MS } }
          )
        } catch {}
        if (startup) {
          void sweepReportCopies(dir, (id) => !!deps.getStore().get(id)).catch(() => {})
        }
      }
      if (startup) {
        try { sweepFallbackReportCopies(deps.fallbackReportsDir, (id) => !!deps.getStore().get(id)) } catch {}
      }
    } finally {
      worktreeMaintenanceBusy = false
    }
  }
  // 启动对账完成后再后台清扫遗留 worktree（避免早于启动对账误触孤儿状态）
  void runWorktreeMaintenancePass({ startup: true })
  const timer = setInterval(() => void runWorktreeMaintenancePass({ startup: false }), 30 * 60 * 1000)
  timer.unref?.()
  return timer
}
