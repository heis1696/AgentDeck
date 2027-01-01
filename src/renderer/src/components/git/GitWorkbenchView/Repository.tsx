// 单个仓库的工作台：按固定顺序组装各 hook（顺序决定 effect 执行次序），再排布界面区域。
import { useState } from 'react'
import type { GitOpLogEntry, GitOpenTarget, GitRepoSummaryItem, GitUiBridge } from '../../../../../shared/git-ui'
import type { Task } from '../../../../../shared/types'
import { sharedPathKey } from '../../../../../shared/path-key'
import { ui } from '../../../ui/interaction-center'
import { showError, type GitActions } from '../controls'
import { ConflictBanner } from '../ConflictBanner'
import { SmartGuideBar } from '../GitBanners'
import { useGitMenu } from '../GitContextMenu'
import { GitDismissDialog } from '../GitDismissDialog'
import { DeliveryHistoryDialog } from '../DeliveryHistoryDialog'
import { GitMultiRepoPane } from '../GitMultiRepoPane'
import { GitOutputDrawer } from '../GitOutputDrawer'
import { GitRestackDialog, useBaseBranch } from '../GitRestackDialog'
import { GitUndoDialog } from '../GitUndoDialog'
import { GitWorktreeDialog } from '../GitWorktreeDialog'
import { GitRepoSidebar, useRepoRefs } from '../GitRepoSidebar'
import type { GitErrorNotice } from '../useGitFeedback'
import { useRepoCommands } from '../useRepoCommands'
import { useSplitSize } from '../useSplitSizes'
import { CredentialDialogs, MergeDialog } from './Dialogs'
import { createGitRun } from './gitRun'
import { createGitSync } from './gitSync'
import { LowerPane } from './LowerPane'
import { Modebar } from './Modebar'
import { StatusBanners } from './StatusBanners'
import type { AuthPromptState } from './syncModel'
import { createToolbarMenus } from './toolbarMenus'
import { TopBar } from './TopBar'
import { UpperPane } from './UpperPane'
import { useBranchActions } from './useBranchActions'
import { useMaintenanceActions } from './useMaintenanceActions'
import { useOperationProgress, useOperationState, useOutput } from './useOperation'
import { useOpLog } from './useOpLog'
import { usePanelLayout } from './usePanelLayout'
import { usePullPreferences } from './usePullPreferences'
import { useRefreshSignals } from './useRefreshSignals'
import { useRepositoryRefresh, useRepositoryState } from './useRepositoryStatus'
import { useReviewSelection } from './useReviewSelection'
import { useStashPreview } from './useStashPreview'
import { useViewState } from './useViewState'
import { createViewNavigation } from './viewNavigation'

interface RepositoryProps {
  active: boolean
  tasks: Task[]
  onProbe: (dir: string, valid: boolean) => void
  failure?: GitErrorNotice
  dismiss: () => void
  addRepo: () => void
  api: GitUiBridge
  location: GitOpenTarget
  repos: GitRepoSummaryItem[]
  reposLoading?: boolean
  choice: GitActions['choice']
  onRepo: (dir: string, mode?: GitOpenTarget['mode']) => void
  onOpenTask: (id: string) => void
  refreshRepos: () => void
}

export function Repository({ active, api, location, repos, reposLoading, choice, onRepo, onProbe, tasks, onOpenTask, refreshRepos, addRepo, failure, dismiss }: RepositoryProps) {
  const { dir } = location
  const dirKey = sharedPathKey(dir)
  const repository = useRepositoryState(active)
  const { status, reviews, error, reviewError, checking, checkingReviews, reload, latestStatus, activeRef, mounted, refreshing } = repository
  const layout = usePanelLayout()
  const { shell, compact, showNavigation, toggleSidebar, multiRepoOpen, setMultiRepoOpen } = layout
  const view = useViewState({ active, location, dirKey, multiRepoOpen })
  const {
    mode, setMode, reviewing, reviewingRef, reviewVisible, pathFilter, setPathFilter, focusCommitSha, setLogFile,
    compareState, setCompareState, setCompareFile, blameTarget, setBlameTarget, setSelected,
    reviewId, setReviewId, setReviewFile, deliveryDiffMode, setDeliveryDiffMode
  } = view
  const { stashDiff, setStashDiff, stashPreviewSeq, invalidateStash } = useStashPreview()
  const refs = useRepoRefs(api, status, reload)
  const sidebar = useSplitSize('sidebar')
  const upper = useSplitSize('upper')
  const { activeOp, setActiveOp, busy, running } = useOperationState()
  const { open, menu } = useGitMenu(busy)
  const { pullMode, updatePullMode, autoResolveConflict, updateAutoResolve } = usePullPreferences()
  const [output, setOutput] = useState(false)
  const [authPrompt, setAuthPrompt] = useState<AuthPromptState | null>(null)
  const [vaultOpen, setVaultOpen] = useState(false)
  const [undoTarget, setUndoTarget] = useState<GitOpLogEntry | null>(null)
  const [restackTarget, setRestackTarget] = useState<{ branch: string; chooseOnto?: boolean } | null>(null)
  const [worktreesOpen, setWorktreesOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [worktreeCount, setWorktreeCount] = useState<number | null>()
  const supportsWorktrees = typeof api.worktrees === 'function' && typeof api.worktreeOp === 'function' && worktreeCount !== null
  const repoDir = status?.repoDir || dir
  const baseBranch = useBaseBranch(repoDir, refs).effectiveBase
  const entries = useOutput(api, status?.repoDir ?? '')
  const opLog = useOpLog(api, status?.repoDir ?? '')
  useOperationProgress(api, activeOp, setActiveOp)

  const { refresh, queueRefresh, refreshAll } = useRepositoryRefresh({
    repository, api, dir, onProbe, active, busy, running, reviewingRef, reviewVisible, setMode, stashPreviewSeq, dismiss, refreshRepos
  })
  useRefreshSignals({ api, dir, repoDir, tasks, active, busy, status, queueRefresh, activeRef, latestStatus, running, refreshing })

  const { run, dispatch } = createGitRun({ repository, api, dir, running, setActiveOp, invalidateStash, refresh, choice, onOpenTask })
  const commands = useRepoCommands(status, api, run, latestStatus, invalidateStash, (id, data, error) => {
    if (!mounted.current || id !== stashPreviewSeq.current) return
    if (data?.diff) setStashDiff(data.diff)
    else if (data) ui.toast.info(data.summary || '暂无贮藏差异')
    else showError(error)
  })
  const actions: GitActions = { ...commands, api, busy, busyLabel: activeOp?.label, choice, run, dispatch, onOpenTask,
    openDeliveryHistory: api.previewDeliveryHistory ? () => setHistoryOpen(true) : undefined }

  const { showDeliveries, dropCleanedReviews, selectReview, fileHistory, openCompare, openBlame, jumpToCommit, workingTree } =
    createViewNavigation({ view, layout, status, refs, repoDir, invalidateStash, onRepo, refreshRepos })
  const { sync, smartSyncAll } = createGitSync({
    api, dir, status, latestStatus, mounted, run, commands, pullMode, autoResolveConflict, setAuthPrompt, workingTree, choice, onOpenTask, dismiss
  })
  const { items, pending, overviewRepos, review, working, file, request } = useReviewSelection({ view, reviews, status, repos, repoDir, dir, location })
  const overview = reviewing && !compareState && !review && !stashDiff && !blameTarget
  const disabled = busy || status?.ownership !== 'writable-main'
  const toggle = () => setOutput(value => !value)
  const pendingIntegrationCount = pending.length
  const { dismissTarget, setDismissTarget, openBackups, handleDismissConfirm, handleClearStaleLock } = useMaintenanceActions({
    api, run, latestStatus, repoDir, reviewId, setReviewId, setReviewFile, refreshRepos, dismiss
  })
  const openRestack = (branch: string, chooseOnto?: boolean) => setRestackTarget({ branch, ...(chooseOnto ? { chooseOnto } : {}) })
  const { mergeTarget, setMergeTarget, mergeDisabled, openMerge, openBranchQuickMenu } = useBranchActions({
    api, run, open, refs, commands, status, busy, disabled, openCompare, onRestack: openRestack
  })
  const { openSyncMenu, openStashMenu } = createToolbarMenus({
    open, refs, commands, status, busy, disabled, pullMode, autoResolveConflict, smartSyncAll, sync, updatePullMode, updateAutoResolve
  })

  return <div ref={shell} className="gw gw-shell" aria-label="Git 工作台" data-compact={compact}>
    <TopBar showNavigation={showNavigation} busy={busy} toggleSidebar={toggleSidebar} dir={dir} onRepo={onRepo} repos={overviewRepos} reposLoading={reposLoading} status={status}
      {...(supportsWorktrees && { openWorktrees: () => setWorktreesOpen(true), worktreeCount: worktreeCount ?? undefined })}
      openBranchQuickMenu={openBranchQuickMenu} pullMode={pullMode} autoResolveConflict={autoResolveConflict} disabled={disabled} sync={sync}
      openSyncMenu={openSyncMenu} mergeDisabled={mergeDisabled} openMerge={openMerge} commands={commands} refs={refs} openStashMenu={openStashMenu}
      pending={pending} showDeliveries={showDeliveries} multiRepoOpen={multiRepoOpen} setMultiRepoOpen={setMultiRepoOpen} addRepo={addRepo}
      setVaultOpen={setVaultOpen} refreshAll={refreshAll} output={output} toggle={toggle} entries={entries} />
    <StatusBanners activeOp={activeOp} setOutput={setOutput} api={api} status={status} busy={busy} handleClearStaleLock={handleClearStaleLock}
      refreshAll={refreshAll} failure={failure} dismiss={dismiss} disabled={disabled} commands={commands} setAuthPrompt={setAuthPrompt} />
    <div className="gw-body">
      {showNavigation && <>
        <GitRepoSidebar width={sidebar.size} status={status} items={items} active={reviewing && !compareState && !multiRepoOpen ? review : undefined}
          reviewing={reviewVisible}
          onReview={selectReview}
          onRequestDismiss={(item, defaultCleanup = false) => setDismissTarget({ item, defaultCleanup })}
          onBatchCleaned={dropCleanedReviews}
          onCompareWithCurrent={targetRef => openCompare(status?.branch || status?.headSha, targetRef)}
          onRestack={openRestack}
          actions={actions} commands={commands} refs={refs} />
        <div {...sidebar.splitter} />
      </>}
      <main className="gw-workspace">
        <Modebar status={status} reviews={reviews} pendingIntegrationCount={pendingIntegrationCount} multiRepoOpen={multiRepoOpen}
          compareState={compareState} mode={mode} showDeliveries={showDeliveries} invalidateStash={invalidateStash}
          setCompareState={setCompareState} setCompareFile={setCompareFile} setMultiRepoOpen={setMultiRepoOpen} setBlameTarget={setBlameTarget}
          setMode={setMode} busy={busy} openCompare={openCompare} checking={checking} dir={dir} />
        {reviewError && !multiRepoOpen && <div className="gw-notice" role="alert">{reviewError}<button disabled={busy} onClick={() => void refresh()}>重试审查</button></div>}
        {multiRepoOpen ? <GitMultiRepoPane
          repos={overviewRepos}
          currentDir={dir}
          api={api}
          busy={busy}
          onSelectRepo={targetDir => { setMultiRepoOpen(false); onRepo(targetDir) }}
          onReviewRepo={targetDir => {
            if (sharedPathKey(targetDir) !== sharedPathKey(dir)) { onRepo(targetDir, 'integrations'); return }
            showDeliveries()
            queueRefresh('index')
          }}
          onAddRepo={addRepo}
          onClose={() => setMultiRepoOpen(false)}
          onReposUpdated={() => { refreshRepos(); void refresh() }}
        /> : status ? <>
          <ConflictBanner status={status} actions={actions} onPreview={workingTree}
            autoResolveConflict={autoResolveConflict} onToggleAutoResolve={pullMode === 'manual-merge' ? undefined : updateAutoResolve} />
          {!compareState && mode !== 'integrations' && <SmartGuideBar
            status={status}
            mode={mode}
            pendingIntegrationCount={pendingIntegrationCount}
            busy={busy}
            onGoWorkingTree={() => workingTree()}
            onGoIntegrations={showDeliveries}
            onPush={() => void sync('push')}
            onPull={() => void sync('pull')}
          />}
          <div className="gw-content">
            <UpperPane overview={overview} upper={upper} compareState={compareState} status={status} refs={refs} actions={actions}
              setCompareState={setCompareState} setCompareFile={setCompareFile} setBlameTarget={setBlameTarget} invalidateStash={invalidateStash}
              openBlame={openBlame} mode={mode} active={active} pathFilter={pathFilter} focusCommitSha={focusCommitSha} fileHistory={fileHistory}
              openCompare={openCompare} setPathFilter={setPathFilter} reload={reload} setLogFile={setLogFile} working={working}
              setSelected={setSelected} reviewing={reviewing} review={review} reviews={reviews} file={file} deliveryDiffMode={deliveryDiffMode}
              setDeliveryDiffMode={setDeliveryDiffMode} items={items} checkingReviews={checkingReviews} reviewError={reviewError}
              selectReview={selectReview} setDismissTarget={setDismissTarget} dropCleanedReviews={dropCleanedReviews}
              showDeliveries={showDeliveries} setReviewFile={setReviewFile} workingTree={workingTree} />
            {!overview && <div {...upper.splitter} />}
            <LowerPane overview={overview} blameTarget={blameTarget} api={api} dir={dir} setBlameTarget={setBlameTarget} jumpToCommit={jumpToCommit}
              fileHistory={fileHistory} stashDiff={stashDiff} invalidateStash={invalidateStash} actions={actions} request={request}
              status={status} openBlame={openBlame} />
          </div>
        </> : <div className="gw-empty" role="status">{error || '正在读取仓库…'} {error && <button onClick={() => void refresh()}>重试</button>}</div>}
      </main>
    </div>
    <GitOutputDrawer entries={entries} ops={opLog.entries} onUndo={setUndoTarget} undoingId={opLog.undoingId} undoDisabled={disabled} open={output} onToggle={toggle} onBackups={() => void openBackups()} />
    <CredentialDialogs authPrompt={authPrompt} setAuthPrompt={setAuthPrompt} sync={sync} api={api} vaultOpen={vaultOpen}
      setVaultOpen={setVaultOpen} status={status} dir={dir} />
    {historyOpen && status && <DeliveryHistoryDialog key={status.repoDir} status={status} actions={actions} onClose={() => setHistoryOpen(false)} />}
    {supportsWorktrees && worktreesOpen && status && <GitWorktreeDialog key={status.repoDir} status={status} refs={refs}
      actions={actions} items={items} onRepo={onRepo} refreshRepos={refreshRepos} onCount={setWorktreeCount}
      onClose={() => setWorktreesOpen(false)} />}
    {undoTarget && <GitUndoDialog
      entry={undoTarget}
      status={status}
      onClose={() => setUndoTarget(null)}
      onConfirm={entry => opLog.undo(entry)}
    />}
    {dismissTarget && <GitDismissDialog
      item={dismissTarget.item}
      status={status}
      defaultCleanup={dismissTarget.defaultCleanup}
      onClose={() => setDismissTarget(null)}
      onConfirm={cleanup => void handleDismissConfirm(cleanup)}
    />}
    {menu}{commands.dialog}
    <MergeDialog mergeTarget={mergeTarget} setMergeTarget={setMergeTarget} run={run} api={api} />
    {restackTarget && status && <GitRestackDialog status={status} refs={refs} baseBranch={baseBranch} actions={actions}
      chooseOnto={restackTarget.chooseOnto} onClose={() => setRestackTarget(null)} onDone={() => setRestackTarget(null)} />}
  </div>
}
