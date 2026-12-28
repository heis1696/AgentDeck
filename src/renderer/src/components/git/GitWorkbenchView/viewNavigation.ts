// 视图跳转：切换到任务交付、历史、对比、追溯或工作区时统一清理互斥的视图状态。
import type { GitCompareMode, GitIntegrationWorktreeItem, GitOpenTarget, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import { reviewKey } from '../deliveryReview'
import type { useRepoRefs } from '../GitRepoSidebar'
import { ALL_REVIEWS } from './model'
import type { usePanelLayout } from './usePanelLayout'
import type { useViewState } from './useViewState'

export function createViewNavigation({ view, layout, status, refs, repoDir, invalidateStash, onRepo, refreshRepos }: {
  view: ReturnType<typeof useViewState>
  layout: ReturnType<typeof usePanelLayout>
  status?: GitWorkbenchStatus
  refs: ReturnType<typeof useRepoRefs>
  repoDir: string
  invalidateStash: () => number
  onRepo: (dir: string, mode?: GitOpenTarget['mode']) => void
  refreshRepos: () => void
}) {
  const { compact, setNavigation, setMultiRepoOpen } = layout
  const {
    setMode, pathFilter, setPathFilter, setFocusCommitSha, setLogFile, setCompareState, setCompareFile, setBlameTarget,
    setSelected, reviewId, setReviewId, setReviewFile, setDeliveryDiffMode
  } = view
  /** 任务交付总览。ALL_REVIEWS 覆盖外部跳转指定的任务 */
  function showDeliveries() {
    if (compact) setNavigation(false)
    invalidateStash()
    setCompareState(null); setCompareFile(undefined); setBlameTarget(null); setMultiRepoOpen(false)
    setMode('integrations'); setReviewId(ALL_REVIEWS); setReviewFile(undefined)
  }
  function dropCleanedReviews(cleanedKeys: string[]) {
    if (cleanedKeys.includes(reviewId)) { setReviewId(ALL_REVIEWS); setReviewFile(undefined) }
    refreshRepos()
  }
  function selectReview(item: GitIntegrationWorktreeItem) {
    if (compact) setNavigation(false)
    invalidateStash()
    setCompareState(null); setCompareFile(undefined); setBlameTarget(null); setMultiRepoOpen(false)
    const nextKey = reviewKey(item)
    if (nextKey !== reviewId) setDeliveryDiffMode('task')
    setMode('integrations'); setReviewId(nextKey); setReviewFile(undefined)
  }
  function fileHistory(path: string) {
    invalidateStash()
    setCompareState(null); setCompareFile(undefined); setBlameTarget(null); setMultiRepoOpen(false); setFocusCommitSha(undefined)
    if (path !== pathFilter) setLogFile(undefined)
    setPathFilter(path)
    setMode('log')
  }
  function openCompare(base?: string, target?: string, comparison: GitCompareMode = 'three-dot') {
    invalidateStash()
    setBlameTarget(null)
    setMultiRepoOpen(false)
    const fallbackBase = status?.branch || status?.headSha || refs.localBranches[0]?.name || ''
    const fallbackTarget = refs.localBranches.find(branch => branch.name !== fallbackBase)?.name
      || refs.remoteBranches[0]?.name || status?.headSha || ''
    setCompareFile(undefined)
    setCompareState({ baseRef: base || fallbackBase, targetRef: target || fallbackTarget, mode: comparison })
  }
  function openBlame(filePath: string, refSha?: string, refLabel?: string) {
    invalidateStash()
    setMultiRepoOpen(false)
    setBlameTarget({ file: filePath, ...(refSha ? { refSha } : {}), ...(refLabel ? { refLabel } : {}) })
  }
  function jumpToCommit(sha: string) {
    invalidateStash()
    setBlameTarget(null)
    setCompareState(null)
    setCompareFile(undefined)
    setMultiRepoOpen(false)
    setPathFilter(undefined)
    setFocusCommitSha(sha)
    setMode('log')
  }
  function workingTree(file?: string) {
    invalidateStash()
    setCompareState(null); setCompareFile(undefined); setBlameTarget(null); setMultiRepoOpen(false)
    if (status?.ownership === 'readonly-managed' && !file) { onRepo(repoDir); return }
    setMode('working-tree'); setSelected(file ? { file, scope: 'unstaged' } : undefined)
  }
  return { showDeliveries, dropCleanedReviews, selectReview, fileHistory, openCompare, openBlame, jumpToCommit, workingTree }
}
