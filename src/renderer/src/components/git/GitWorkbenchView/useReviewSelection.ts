// 由仓库状态和视图选择推导：当前任务交付、工作区文件、交付文件与差异请求。
import { useMemo } from 'react'
import type { GitIntegrationsData, GitOpenTarget, GitRepoSummaryItem, GitUiDiffRequest, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import { sharedPathKey } from '../../../../../shared/path-key'
import { getDeliveryDiffRequest, isPendingIntegration, reviewKey } from '../deliveryReview'
import type { WorkingFile } from '../WorkingTreePane'
import type { useViewState } from './useViewState'

export function useReviewSelection({ view, reviews, status, repos, repoDir, dir, location }: {
  view: ReturnType<typeof useViewState>
  reviews?: GitIntegrationsData
  status?: GitWorkbenchStatus
  repos: GitRepoSummaryItem[]
  repoDir: string
  dir: string
  location: GitOpenTarget
}) {
  const { mode, reviewing, logFile, compareState, compareFile, selected, reviewId, reviewFile, deliveryDiffMode } = view
  const items = reviews?.items ?? []
  const pending = items.filter(item => isPendingIntegration(item, status))
  const overviewRepos = useMemo(() => repos.map(repo => reviews && sharedPathKey(repo.repoDir) === sharedPathKey(repoDir)
    ? { ...repo, pendingIntegrationCount: pending.length, pendingIntegrationUnknown: false } : repo), [repos, reviews, repoDir, pending.length])
  const review = reviews?.summaryOnly ? undefined : reviewId ? items.find(item => reviewKey(item) === reviewId)
    : location.focusTaskId || location.focusBranch ? (
      items.find(item => (!location.focusTaskId || item.taskId === location.focusTaskId) && (!location.focusBranch || item.branch === location.focusBranch))
      || (location.focusTaskId ? items.find(item => item.taskId === location.focusTaskId) : undefined)
      || (location.focusBranch ? items.find(item => item.branch === location.focusBranch) : undefined)
    ) : undefined
  const preferredFile = selected?.file ?? location.focusFile
  const workingFiles: WorkingFile[] = status ? [
    ...status.unstaged.map(entry => ({ file: entry.path, scope: 'unstaged' as const })),
    ...status.untracked.map(entry => ({ file: entry.path, scope: 'untracked' as const })),
    ...status.staged.map(entry => ({ file: entry.path, scope: 'staged' as const }))
  ] : []
  const working = selected && status?.conflictFiles.includes(selected.file) ? selected
    : workingFiles.find(entry => entry.file === preferredFile && entry.scope === selected?.scope)
    || workingFiles.find(entry => entry.file === preferredFile) || workingFiles[0]
  const reviewFiles = useMemo(() => {
    if (!review) return []
    if (review.delivery && review.delivery.files.length > 0) {
      return review.delivery.files.map(entry => entry.path)
    }
    return review.changedFiles.map(entry => entry.path)
  }, [review])
  const file = reviewFiles.find(entry => entry === reviewFile) || reviewFiles[0]
  const request: GitUiDiffRequest | undefined = compareState
    ? compareFile
    : reviewing
      ? (review && file ? getDeliveryDiffRequest(repoDir, review, file, deliveryDiffMode, status?.headSha) : undefined)
      : mode === 'log' ? logFile : working && { dir, ...working }
  return { items, pending, overviewRepos, review, working, file, request }
}
