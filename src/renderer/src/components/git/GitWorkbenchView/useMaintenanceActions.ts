// 仓库善后操作：处理任务交付、清除陈旧 index.lock、打开备份目录。
import { useState, type MutableRefObject } from 'react'
import type { GitIntegrationWorktreeItem, GitUiBridge, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import { ui } from '../../../ui/interaction-center'
import { expectedRevision, showError, type GitActions } from '../controls'
import { reviewKey } from '../deliveryReview'
import { formatLockAgeLabel } from '../GitBanners'
import { summarizeGitMessage } from '../gitFileActions'
import { ALL_REVIEWS } from './model'

export function useMaintenanceActions({ api, run, latestStatus, repoDir, reviewId, setReviewId, setReviewFile, refreshRepos, dismiss }: {
  api: GitUiBridge
  run: GitActions['run']
  latestStatus: MutableRefObject<GitWorkbenchStatus | undefined>
  repoDir: string
  reviewId: string
  setReviewId: (id: string) => void
  setReviewFile: (file: string | undefined) => void
  refreshRepos: () => void
  dismiss: () => void
}) {
  const [dismissTarget, setDismissTarget] = useState<{ item: GitIntegrationWorktreeItem; defaultCleanup: boolean } | null>(null)

  async function openBackups() {
    try {
      const result = await api.openBackupsDir(repoDir)
      if (!result.ok) ui.toast.error(summarizeGitMessage(result.error))
    } catch (reason) { showError(reason) }
  }

  async function handleDismissConfirm(cleanup: boolean) {
    const target = dismissTarget
    const snapshot = latestStatus.current
    if (!target || !snapshot || typeof api.dismissIntegration !== 'function') {
      setDismissTarget(null)
      return
    }
    const { item } = target
    const dismissedKey = reviewKey(item)
    setDismissTarget(null)
    const data = await run(
      () => api.dismissIntegration!({
        dir: snapshot.dir,
        taskId: item.taskId,
        ...(item.branch ? { branch: item.branch } : {}),
        ...(item.worktreePath ? { worktreePath: item.worktreePath } : {}),
        cleanup,
        ...expectedRevision(snapshot)
      }),
      {
        expectedStatus: snapshot,
        label: cleanup ? '正在清理分支与工作树…' : '正在标记任务交付已处理…'
      }
    )
    if (!data) return
    if (data.warnings?.length) ui.toast.warn(data.message)
    else ui.toast.success(data.message)
    if (reviewId === dismissedKey) {
      setReviewId(ALL_REVIEWS)
      setReviewFile(undefined)
    }
    refreshRepos()
  }

  async function handleClearStaleLock() {
    const snapshot = latestStatus.current
    if (!snapshot?.indexLock?.likelyStale || snapshot.ownership !== 'writable-main' || typeof api.clearStaleLock !== 'function') return
    const ageText = formatLockAgeLabel(snapshot.indexLock.ageMs)
    const confirmed = await ui.confirm({
      title: '清除疑似陈旧的 .git/index.lock？',
      body: `检测到 ${snapshot.indexLock.path} 已残留约 ${ageText}（${snapshot.indexLock.size} 字节），且未发现活跃占用进程。\n清除前请再次确认没有其他终端、IDE 或 Git 客户端正在操作此仓库；确认安全删除该锁文件？`,
      confirmText: '确认清除死锁',
      danger: true
    })
    if (!confirmed) return
    const cleared = await run(
      () => api.clearStaleLock!({ dir: snapshot.dir, ...expectedRevision(snapshot) }),
      { label: '正在安全清除陈旧锁文件…', expectedStatus: snapshot }
    )
    if (cleared) {
      dismiss()
      ui.toast.success(cleared.summary)
    }
  }

  return { dismissTarget, setDismissTarget, openBackups, handleDismissConfirm, handleClearStaleLock }
}
