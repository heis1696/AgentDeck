// 工作区上半区：分支对比，或提交历史、工作区变更、任务交付审查。
import { useEffect, useState } from 'react'
import type { GitIntegrationsData, GitIntegrationWorktreeItem, GitLogCommit, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import type { GitActions } from '../controls'
import { reviewKey } from '../deliveryReview'
import { GitComparePane } from '../GitComparePane'
import type { useRepoRefs } from '../GitRepoSidebar'
import { IntegrationReviewPane } from '../IntegrationReviewPane'
import { LogGraphPane } from '../LogGraphPane'
import { RebasePlanDialog } from '../RebasePlanDialog'
import type { useSplitSize } from '../useSplitSizes'
import { WorkingTreePane, type WorkingFile } from '../WorkingTreePane'
import type { useViewState } from './useViewState'
import type { createViewNavigation } from './viewNavigation'

type ViewState = ReturnType<typeof useViewState>
type Navigation = ReturnType<typeof createViewNavigation>

export function UpperPane({ overview, upper, compareState, status, refs, actions, setCompareState, setCompareFile, setBlameTarget, invalidateStash, openBlame, mode, active, pathFilter, focusCommitSha, fileHistory, openCompare, setPathFilter, reload, setLogFile, working, setSelected, reviewing, review, reviews, file, deliveryDiffMode, setDeliveryDiffMode, items, checkingReviews, reviewError, selectReview, setDismissTarget, dropCleanedReviews, showDeliveries, setReviewFile, workingTree }:
  Pick<ViewState, 'compareState' | 'setCompareState' | 'setCompareFile' | 'setBlameTarget' | 'mode' | 'pathFilter' | 'focusCommitSha' | 'setPathFilter' | 'setLogFile' | 'setSelected' | 'reviewing' | 'deliveryDiffMode' | 'setDeliveryDiffMode' | 'setReviewFile'>
  & Pick<Navigation, 'openBlame' | 'fileHistory' | 'openCompare' | 'selectReview' | 'dropCleanedReviews' | 'showDeliveries' | 'workingTree'>
  & {
    overview: boolean
    upper: Pick<ReturnType<typeof useSplitSize>, 'size'>
    status: GitWorkbenchStatus
    refs: ReturnType<typeof useRepoRefs>
    actions: GitActions
    invalidateStash: () => number
    active: boolean
    reload: number
    working?: WorkingFile
    review?: GitIntegrationWorktreeItem
    reviews?: GitIntegrationsData
    file?: string
    items: GitIntegrationWorktreeItem[]
    checkingReviews: boolean
    reviewError: string
    setDismissTarget: (target: { item: GitIntegrationWorktreeItem; defaultCleanup: boolean }) => void
  }) {
  const [rebaseCommit, setRebaseCommit] = useState<GitLogCommit | null>(null)
  useEffect(() => { setRebaseCommit(null) }, [status.dir])

  return <>
    <section className="gw-upper" style={overview ? { flex: 1 } : { height: `${upper.size}%` }}>
      {compareState ? <GitComparePane
        status={status}
        refs={refs}
        actions={actions}
        initialBaseRef={compareState.baseRef}
        initialTargetRef={compareState.targetRef}
        initialMode={compareState.mode}
        onClose={() => { setCompareState(null); setCompareFile(undefined); setBlameTarget(null) }}
        onPreview={next => { invalidateStash(); setBlameTarget(null); setCompareFile(next) }}
        onOpenBlame={(filePath, refSha) => openBlame(filePath, refSha, refSha ? refSha.slice(0, 7) : undefined)}
      /> : <>
        {mode === 'log' && <LogGraphPane active={active} status={status} actions={actions} branches={refs.localBranches}
          pathFilter={pathFilter} focusCommitSha={focusCommitSha}
          onFileHistory={fileHistory}
          onCompareRefs={(base, target) => openCompare(base, target)}
          onOpenBlame={(filePath, refSha) => openBlame(filePath, refSha, refSha ? refSha.slice(0, 7) : undefined)}
          onClearPathFilter={() => { invalidateStash(); setPathFilter(undefined) }}
          onOpenWorkingTree={workingTree}
          onRebaseInteractive={setRebaseCommit}
          reload={reload} onSelect={() => { invalidateStash(); setBlameTarget(null) }}
          onPreview={next => { setBlameTarget(null); setLogFile(next) }} />}
        <div className="gw-working" hidden={mode !== 'working-tree'}>
          <WorkingTreePane status={status} actions={actions} selected={working}
            onFileHistory={fileHistory}
            onOpenBlame={filePath => openBlame(filePath)}
            onSelect={input => { invalidateStash(); setBlameTarget(null); setSelected(input) }} />
        </div>
        {reviewing && <IntegrationReviewPane key={review && `${reviewKey(review)}:${review.delivery?.snapshotSha ?? review.sourceSha}:${review.targetSha}`}
          status={status} actions={actions} item={review} mainDirty={!!reviews?.mainDirty} file={file}
          diffMode={deliveryDiffMode} onChangeDiffMode={setDeliveryDiffMode}
          items={items} checking={checkingReviews || !!reviews?.summaryOnly} failed={!!reviewError} onReview={selectReview}
          onRequestDismiss={(item, defaultCleanup = false) => setDismissTarget({ item, defaultCleanup })}
          onBatchCleaned={dropCleanedReviews} onShowAll={showDeliveries}
          onCompare={item => openCompare(item.targetSha, item.delivery?.snapshotSha || item.sourceSha, 'two-dot')}
          onSelect={path => { invalidateStash(); setBlameTarget(null); setReviewFile(path) }} onWorkingTree={workingTree} />}
      </>}
    </section>
    {rebaseCommit && <RebasePlanDialog status={status} ontoCommit={rebaseCommit} actions={actions} onClose={() => setRebaseCommit(null)} />}
  </>
}
