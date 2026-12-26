import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Archive, ArchiveRestore, ArrowDownToLine, ArrowDownUp, ArrowUpFromLine, Bot, ChevronDown, CloudDownload, Copy, Eye, Files, FolderArchive, FolderPlus, GitBranch, GitBranchPlus, GitCompareArrows, GitGraph, GitMerge, KeyRound, LayoutGrid, Lock, PackageCheck, PackageOpen, PanelLeftClose, PanelLeftOpen, PencilLine, RefreshCw, SquareTerminal, Trash2, X } from 'lucide-react'
import { type GitAuthFailureHint, type GitCompareMode, type GitConflictKind, type GitCredentialProvider, type GitIntegrationWorktreeItem, type GitIntegrationsData, type GitOpenTarget, type GitOutputEntry, type GitPullMode,
  GitRepoSummaryItem, GitSyncData, GitSyncEphemeralCredential, GitSyncInput, GitUiBridge, GitUiDiffData, GitUiDiffRequest, GitWorkbenchStatus } from '../../../../shared/git-ui'
import type { Task } from '../../../../shared/types'
import { isManagedWorktreePath, sharedPathKey } from '../../../../shared/path-key'
import { bridge, getGitUiBridge, gitUiUnsupported, subscribeAgentsUpdated, type AgentInfo } from '../../api'
import { ui } from '../../ui/interaction-center'
import { cancel, expectedRevision, Protection, sameRevision, showError, type GitActions, type GitFailure } from './controls'
import { ConflictBanner } from './ConflictBanner'
import { ErrorBanner, formatLockAgeLabel, IndexLockBanner, OperationProgressBar, SmartGuideBar, type ActiveOperation } from './GitBanners'
import { GitBlameView } from './GitBlameView'
import { GitComparePane } from './GitComparePane'
import { GitCredentialLoginDialog, GitCredentialVaultDialog } from './GitCredentialDialog'
import { GitDiffViewer } from './GitDiffViewer'
import { GitDismissDialog } from './GitDismissDialog'
import { GitMultiRepoPane } from './GitMultiRepoPane'
import { GitOutputDrawer } from './GitOutputDrawer'
import { GitPreview } from './GitPreview'
import { GitToolButton } from './GitToolButton'
import { GitRepoSidebar, useRepoRefs } from './GitRepoSidebar'
import { GitInputDialog } from './GitInputDialog'
import { GitTooltip } from './GitTooltip'
import { LogGraphPane } from './LogGraphPane'
import { useGitMenu, type GitMenuItem } from './GitContextMenu'
import { useRepoCommands } from './useRepoCommands'
import { useGitFeedback, type GitErrorNotice } from './useGitFeedback'
import { copyGitText, summarizeGitMessage } from './gitFileActions'
import { useSplitSize } from './useSplitSizes'
import { IntegrationReviewPane } from './IntegrationReviewPane'
import { getDeliveryDiffRequest, isPendingIntegration, reviewKey, type DeliveryDiffMode } from './deliveryReview'
import { WorkingTreePane, type WorkingFile } from './WorkingTreePane'

interface Props {
  active?: boolean
  onAddWorkspace?: (dir: string) => void
  recentWorkspaces: string[]
  tasks: Task[]
  onOpenTask: (id: string) => void
}

interface AuthPromptState {
  retry: GitSyncInput
  host: string
  authHint?: GitAuthFailureHint
  authProviderHint?: GitCredentialProvider
  authError?: string
}

interface SyncAuthOptions {
  allowInteractiveAuth?: boolean
  resetSystemCredential?: boolean
  authProviderHint?: GitCredentialProvider
  ephemeralCredential?: GitSyncEphemeralCredential
  saveCredentialOnSuccess?: boolean
}

function buildSyncInput(base: GitSyncInput, options?: SyncAuthOptions): GitSyncInput {
  return {
    ...base,
    ...(options?.allowInteractiveAuth ? { allowInteractiveAuth: true } : {}),
    ...(options?.resetSystemCredential ? { resetSystemCredential: true } : {}),
    ...(options?.authProviderHint ? { authProviderHint: options.authProviderHint } : {}),
    ...(options?.ephemeralCredential ? { ephemeralCredential: options.ephemeralCredential } : {}),
    ...(options?.saveCredentialOnSuccess ? { saveCredentialOnSuccess: true } : {})
  }
}

function shouldOpenAuthPrompt(failed: GitFailure, allowInteractiveAuth?: boolean, targetHost?: string): boolean {
  if (failed.code !== 'auth-required' || !targetHost) return false
  if (!allowInteractiveAuth) return true
  return (
    failed.authHint === 'gcm-oauth-unconfigured'
    || failed.authHint === 'gcm-unavailable'
    || failed.authHint === 'two-factor-required'
  )
}

const targetSequence = () => ui.getState().gitTargetSeq
const selectedRepoKey = 'agentdeck:git-workbench:selected-repo'
const addedReposKey = 'agentdeck:git-workbench:added-repos'
const pullModeKey = 'agentdeck:git-workbench:pull-mode'
const autoResolveKey = 'agentdeck:git-workbench:auto-resolve-conflict'
const sidebarCollapsedKey = 'agentdeck:git-workbench:sidebar-collapsed'
const ALL_REVIEWS = '*'
const repoModes = new Map<string, NonNullable<GitOpenTarget['mode']>>()
let lastConsumedTargetSeq = 0

const PULL_STRATEGY_LABEL: Record<GitPullMode, string> = {
  merge: '智能合并',
  'manual-merge': '手动合并',
  rebase: '变基更新',
  'ff-only': '仅快进'
}

const PUSH_BEHIND_PATTERN = /non-fast-forward|fetch first|contains work that you do not have locally|tip of your current branch is behind|\[rejected\]/i

async function confirmPush(preview: GitSyncData, snapshot: GitWorkbenchStatus, current: () => GitWorkbenchStatus | undefined) {
  const key = preview.pushTargetKey && `agentdeck:git-workbench:push:${preview.pushTargetKey}`
  let previous: string | null = null
  try { if (key) previous = window.localStorage.getItem(key) } catch {}
  const risk = preview.pushWorkerKey
  const ask = !previous || (risk && previous !== risk)
  if (ask && !await ui.confirm({
    title: risk ? '检查 AgentDeck Worker 提交' : '首次推送到此目标？',
    body: `${preview.summary}\n确认后，向同一目标正常推送时不再询问。`,
    confirmText: risk ? '仍然推送' : '推送',
    danger: !!risk
  })) return false
  const latest = current()
  if (!latest || !sameRevision(snapshot, latest)) return false
  if (ask && key) {
    try { window.localStorage.setItem(key, risk || 'confirmed') } catch {}
  }
  return true
}

function readPullMode(): GitPullMode {
  try {
    const saved = window.localStorage.getItem(pullModeKey)
    if (saved === 'merge' || saved === 'manual-merge' || saved === 'rebase' || saved === 'ff-only') return saved
  } catch {}
  return 'merge'
}

function readAutoResolve(): boolean {
  try {
    return window.localStorage.getItem(autoResolveKey) === '1'
  } catch { return false }
}

function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(sidebarCollapsedKey) === '1'
  } catch { return false }
}

function readAddedRepos(): string[] {
  try {
    const dirs: unknown = JSON.parse(window.localStorage.getItem(addedReposKey) || '[]')
    return Array.isArray(dirs) ? dirs.filter(dir => typeof dir === 'string' && dir.trim()).slice(0, 200) : []
  } catch { return [] }
}

function restoreRepo(): GitOpenTarget | null {
  try {
    const dir = window.localStorage.getItem(selectedRepoKey)
    return dir?.trim() ? { dir } : null
  } catch { return null }
}

export function GitWorkbenchView(props: Props) {
  const sequence = useSyncExternalStore(ui.subscribe, targetSequence, targetSequence)
  const api = getGitUiBridge()
  if (!api) {
    const result = gitUiUnsupported()
    return <div className="gw-empty" role="status">{!result.ok && result.error}</div>
  }
  const target = ui.getState().gitTarget
  const freshTarget = sequence > 0 && sequence !== lastConsumedTargetSeq && target ? target : null
  return <Workbench key={sequence} {...props} api={api} target={freshTarget} sequence={sequence} />
}
export default GitWorkbenchView

function Workbench({ active = true, recentWorkspaces, tasks, onOpenTask, onAddWorkspace, api: rawApi, target, sequence }: Props & { api: GitUiBridge; target: GitOpenTarget | null; sequence: number }) {
  const [added, setAdded] = useState(readAddedRepos)
  const [selected, setSelected] = useState<GitOpenTarget | null>(() => target ?? restoreRepo())
  const automatic = useRef(!target)
  const [invalid, setInvalid] = useState<string[]>([])
  const [repos, setRepos] = useState<GitRepoSummaryItem[]>([])
  const candidates = useMemo(() => {
    const dirs = new Map<string, string>()
    for (const dir of [...added, ...recentWorkspaces, ...tasks.map(task => task.worktree?.repoDir || task.workdir)]) {
      if (!dir || isManagedWorktreePath(dir)) continue
      const key = sharedPathKey(dir)
      if (!dirs.has(key)) dirs.set(key, dir)
      if (dirs.size >= 200) break
    }
    return [...dirs.values()]
  }, [added, recentWorkspaces, tasks])
  // 先直接读取最可能的目录。若无效，只再探一个候选，其余交给后台列表筛选。
  const eligible = (dir: string) => !invalid.includes(sharedPathKey(dir))
  const candidate = !invalid.length && candidates.length ? candidates[0]
    : repos.find(repo => eligible(repo.repoDir))?.repoDir ?? (invalid.length < 2 ? candidates.find(eligible) : undefined)
  const location = selected ?? (candidate ? { dir: candidate } : null)
  const choose = (next: GitOpenTarget) => {
    automatic.current = false
    setSelected(next)
  }
  const onProbe = useCallback((dir: string, valid: boolean) => {
    if (valid) {
      automatic.current = false
      setSelected(previous => previous ?? { dir })
      try { window.localStorage.setItem(selectedRepoKey, dir) } catch {}
    } else if (automatic.current) {
      setInvalid(previous => [...previous, sharedPathKey(dir)])
      setSelected(null)
    }
  }, [])
  const { api, failure, dismiss } = useGitFeedback(rawApi, location?.dir)
  useLayoutEffect(() => {
    if (target) lastConsumedTargetSeq = sequence
  }, [target, sequence])
  useLayoutEffect(() => {
    if (added.length) {
      try { window.localStorage.setItem(addedReposKey, JSON.stringify(added)) } catch {}
    }
  }, [added])
  async function addRepo() {
    try {
      const picked = await bridge.pickDir()
      if (!picked) return
      onAddWorkspace?.(picked)
      setAdded(previous => [picked, ...previous.filter(dir => sharedPathKey(dir) !== sharedPathKey(picked))].slice(0, 200))
      choose({ dir: picked })
    } catch (reason) { showError(reason) }
  }
  const [listHint, setListHint] = useState('正在查找仓库…')
  const [reload, setReload] = useState(0)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentId, setAgentId] = useState('')
  const listRequest = useRef<{ key: string; result: ReturnType<GitUiBridge['repos']>; applied?: boolean }>()
  const candidatesKey = JSON.stringify(candidates)

  useEffect(() => {
    if (!active) return
    const key = `${candidatesKey}::${reload}`
    if (listRequest.current?.key !== key) {
      listRequest.current = { key, result: Promise.resolve().then(() => api.repos(JSON.parse(candidatesKey))) }
    }
    const request = listRequest.current
    if (request.applied) return
    let valid = true
    void request.result.then(result => {
      if (!valid) return
      if (!result.ok) { listRequest.current = undefined; setListHint(result.error); return }
      request.applied = true
      const list = result.data.filter(repo => repo.isRepo)
      setRepos(list)
      setListHint('暂无 Git 仓库，请先点击「添加仓库」或在工作区选择项目')
    }).catch(error => { if (valid) { listRequest.current = undefined; setListHint(String(error)) } })
    return () => { valid = false }
  }, [active, api, candidatesKey, reload])
  useEffect(() => {
    let valid = true
    void bridge.agents?.list().then(list => { if (valid) setAgents(list) }).catch(showError)
    const unsubscribe = subscribeAgentsUpdated(list => { valid = false; setAgents(list) })
    return () => { valid = false; unsubscribe() }
  }, [])

  const refreshRepos = () => {
    setInvalid([])
    setReload(value => value + 1)
  }
  if (!location) return <div className="gw">
    {failure && <ErrorBanner failure={failure} dismiss={dismiss} />}
    <div className="gw-empty" role="status">{listHint} <button className="btn" onClick={addRepo}>添加仓库</button> <button className="btn" onClick={refreshRepos}>刷新</button></div>
  </div>
  return <Repository key={location.dir} active={active} api={api} location={location} repos={repos} refreshRepos={refreshRepos} addRepo={addRepo}
    failure={failure} dismiss={dismiss}
    onProbe={onProbe} tasks={tasks} onRepo={(dir, mode) => choose({ dir, mode })} onOpenTask={onOpenTask}
    choice={{ agents, agentId: agents.some(agent => agent.id === agentId) ? agentId : '', onAgent: setAgentId }} />
}

function useOutput(api: GitUiBridge, repoDir: string) {
  const [entries, setEntries] = useState<GitOutputEntry[]>([])
  useEffect(() => {
    if (!repoDir) return
    let valid = true
    const append = (incoming: GitOutputEntry[]) => setEntries(previous => {
      const combined = new Map([...previous, ...incoming].map(entry => [entry.id, entry]))
      return [...combined.values()].sort((a, b) => b.ts - a.ts).slice(0, 200)
    })
    const unsubscribe = api.onOutput(entry => {
      if (sharedPathKey(entry.repoDir) === sharedPathKey(repoDir)) append([entry])
    })
    void api.outputList(repoDir).then(result => { if (valid && result.ok) append(result.data) }).catch(showError)
    return () => { valid = false; unsubscribe() }
  }, [api, repoDir])
  return entries
}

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
  choice: GitActions['choice']
  onRepo: (dir: string, mode?: GitOpenTarget['mode']) => void
  onOpenTask: (id: string) => void
  refreshRepos: () => void
}

function changeCount(status: GitWorkbenchStatus) {
  return status.staged.length + status.unstaged.length + status.untracked.length + status.conflictFiles.length
}

function inRepo(dir: string, repoDir: string) {
  const root = sharedPathKey(repoDir)
  const key = sharedPathKey(dir)
  return !!root && (key === root || key.startsWith(root) && (/[\\/]$/.test(root) || /[\\/]/.test(key[root.length])))
}

function Repository({ active, api, location, repos, choice, onRepo, onProbe, tasks, onOpenTask, refreshRepos, addRepo, failure, dismiss }: RepositoryProps) {
  const { dir } = location
  const dirKey = sharedPathKey(dir)
  const [status, setStatus] = useState<GitWorkbenchStatus>()
  const [reviews, setReviews] = useState<GitIntegrationsData>()
  const [error, setError] = useState('')
  const [reviewError, setReviewError] = useState('')
  const [checking, setChecking] = useState(true)
  const [checkingReviews, setCheckingReviews] = useState(true)
  const summaryRequested = useRef(false)
  const shell = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  const [navigation, setNavigation] = useState<boolean>()
  useLayoutEffect(() => {
    const root = shell.current
    if (!root || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < 960))
    observer.observe(root)
    return () => observer.disconnect()
  }, [])
  useEffect(() => setNavigation(undefined), [compact])
  const [mode, setMode] = useState(() => location.mode ?? repoModes.get(dirKey))
  const reviewing = mode === 'integrations'
  const reviewingRef = useRef(reviewing)
  useLayoutEffect(() => {
    if (mode) repoModes.set(dirKey, mode)
  }, [dirKey, mode])
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readSidebarCollapsed)
  const [pathFilter, setPathFilter] = useState<string>()
  const [focusCommitSha, setFocusCommitSha] = useState<string>()
  const [logFile, setLogFile] = useState<GitUiDiffRequest>()
  const [compareState, setCompareState] = useState<{ baseRef: string; targetRef: string; mode?: GitCompareMode } | null>(null)
  const [compareFile, setCompareFile] = useState<GitUiDiffRequest>()
  const [blameTarget, setBlameTarget] = useState<{ file: string; refSha?: string; refLabel?: string } | null>(null)
  const [multiRepoOpen, setMultiRepoOpen] = useState(false)
  const reviewVisible = reviewing && !compareState && !multiRepoOpen
  reviewingRef.current = active && reviewVisible
  const showNavigation = (navigation ?? (!compact && !sidebarCollapsed)) && !multiRepoOpen
  const [stashDiff, setStashDiff] = useState<GitUiDiffData>()
  const stashPreviewSeq = useRef(0)
  function invalidateStash() {
    setStashDiff(undefined)
    return ++stashPreviewSeq.current
  }
  const [reload, setReload] = useState(0)
  const refs = useRepoRefs(api, status, reload)
  const [mergeTarget, setMergeTarget] = useState<{ status: GitWorkbenchStatus; sources: Map<string, string | undefined> }>()
  const sidebar = useSplitSize('sidebar')
  const upper = useSplitSize('upper')
  const [activeOp, setActiveOp] = useState<ActiveOperation | null>(null)
  const busy = activeOp !== null
  const { open, menu } = useGitMenu(busy)
  const latestStatus = useRef(status)
  const activeRef = useRef(active)
  activeRef.current = active
  const [selected, setSelected] = useState<WorkingFile>()
  const [reviewId, setReviewId] = useState('')
  const [reviewFile, setReviewFile] = useState(location.focusFile)
  const [deliveryDiffMode, setDeliveryDiffMode] = useState<DeliveryDiffMode>('task')
  const [pullMode, setPullMode] = useState<GitPullMode>(readPullMode)
  const [autoResolveConflict, setAutoResolveConflict] = useState<boolean>(readAutoResolve)
  const [output, setOutput] = useState(false)
  const [authPrompt, setAuthPrompt] = useState<AuthPromptState | null>(null)
  const [vaultOpen, setVaultOpen] = useState(false)
  const [dismissTarget, setDismissTarget] = useState<{ item: GitIntegrationWorktreeItem; defaultCleanup: boolean } | null>(null)
  const running = useRef(false)
  const mounted = useRef(false)
  const sequence = useRef(0)
  const refreshing = useRef(false)
  const refreshQueued = useRef<'index' | 'full' | undefined>(undefined)
  const lastRefresh = useRef(0)
  const repoDir = status?.repoDir || dir
  const entries = useOutput(api, status?.repoDir ?? '')
  useEffect(() => {
    const opId = activeOp?.opId
    if (!opId) return
    return api.onOutput(entry => {
      if (entry.opId !== opId || !entry.progress) return
      const incoming = entry.progress
      setActiveOp(previous => {
        if (!previous || previous.opId !== opId) return previous
        const prev = previous.progress
        const changed = !prev
          || prev.phase !== incoming.phase
          || prev.label !== incoming.label
          || prev.percent !== incoming.percent
          || prev.cancellable !== incoming.cancellable
          || prev.stage !== incoming.stage
        if (!changed) return previous
        return { ...previous, progress: incoming, lastProgressAt: Date.now() }
      })
    })
  }, [api, activeOp?.opId])

  function toggleSidebar() {
    setMultiRepoOpen(false)
    if (compact) {
      setNavigation(!showNavigation)
      return
    }
    const nextVisible = !showNavigation
    setNavigation(undefined)
    setSidebarCollapsed(!nextVisible)
    try { window.localStorage.setItem(sidebarCollapsedKey, nextVisible ? '0' : '1') } catch {}
  }

  function updatePullMode(next: GitPullMode) {
    setPullMode(next)
    try { window.localStorage.setItem(pullModeKey, next) } catch {}
    ui.toast.info(`拉取方式已切换为：${PULL_STRATEGY_LABEL[next]}`)
  }

  function updateAutoResolve(next: boolean) {
    setAutoResolveConflict(next)
    try { window.localStorage.setItem(autoResolveKey, next ? '1' : '0') } catch {}
    ui.toast.info(next ? '已开启：遇合并冲突时自动派 Agent 智能解决' : '已关闭：遇冲突时改由手动确认或一键派发')
  }

  // 状态决定写入是否可用。集成审查可慢得多，独立返回且只接纳同代结果。
  const refresh = useCallback(async function readRepository(scope: 'index' | 'full' = 'full', onSuccess?: () => void) {
    const id = ++sequence.current
    const full = scope === 'full' || refreshQueued.current === 'full'
    refreshing.current = true
    refreshQueued.current = undefined
    setChecking(true)
    setCheckingReviews(true)
    setReviewError('')
    lastRefresh.current = Date.now()
    try {
      const statusRequest = api.status(dir)
      const readReviews = () => api.integrations(dir, reviewingRef.current ? undefined : 'summary')
        .catch(reason => ({ ok: false as const, error: String(reason) }))
      // 首次探测、写后复核先让 status 独占前台。已知仓库的普通刷新仍复用并发读探针。
      const reviewsRequest = full && latestStatus.current && !running.current && activeRef.current ? readReviews() : undefined
      summaryRequested.current = !reviewingRef.current
      const snapshot = await statusRequest
      if (id !== sequence.current) return
      setChecking(false)
      if (!snapshot.ok || snapshot.data.ownership === 'not-a-repo') {
        latestStatus.current = undefined
        setStatus(undefined); setReviews(undefined); setCheckingReviews(false)
        setError(snapshot.ok ? '此目录不是 Git 仓库' : snapshot.error)
        if (snapshot.ok || snapshot.code === 'not-a-repo' || snapshot.code === 'dir-not-allowed') onProbe(dir, false)
        return
      }
      const previous = latestStatus.current
      const next = snapshot.data
      if (!previous) onProbe(dir, true)
      latestStatus.current = next
      setError(''); setStatus(next)
      if (full || !previous || !sameRevision(previous, next) || previous.repoDir !== next.repoDir ||
        JSON.stringify(previous.branches) !== JSON.stringify(next.branches)) {
        setReload(value => value + 1)
      }
      setReviews(previous => previous && next.ownership !== 'readonly-managed' &&
        (previous.currentHeadSha !== next.headSha || previous.currentBranch !== next.branch) ? undefined : previous)
      setMode(previous => previous ?? (changeCount(next) ? 'working-tree' : 'log'))
      onSuccess?.()
      if (!reviewsRequest) summaryRequested.current = !reviewingRef.current
      void (reviewsRequest ?? readReviews()).then(list => {
        if (id !== sequence.current) return
        setCheckingReviews(false)
        if (list.ok && ((list.data.repoDir && sharedPathKey(list.data.repoDir) !== sharedPathKey(next.repoDir)) ||
          (next.ownership !== 'readonly-managed' &&
            ((list.data.currentHeadSha !== undefined && list.data.currentHeadSha !== next.headSha) ||
            (list.data.currentBranch !== undefined && list.data.currentBranch !== next.branch))))) {
          setReviews(undefined)
          setReviewError('读取期间目标分支或提交已变化，请刷新后重新审查。')
          return
        }
        setReviews(list.ok ? list.data : undefined)
        setReviewError(list.ok ? '' : list.error)
      })
    } catch (reason) {
      if (id === sequence.current) {
        latestStatus.current = undefined
        setError(String(reason)); setStatus(undefined); setReviews(undefined); setChecking(false); setCheckingReviews(false)
      }
    } finally {
      if (id === sequence.current) {
        refreshing.current = false
        if (refreshQueued.current && activeRef.current && !running.current) void readRepository(refreshQueued.current)
      }
    }
  }, [api, dir, onProbe])

  const scheduled = useRef(false)
  const queueRefresh = useCallback((scope: 'index' | 'full') => {
    if (!refreshQueued.current || scope === 'full') refreshQueued.current = scope
    if (scheduled.current || !activeRef.current || running.current || refreshing.current) return
    scheduled.current = true
    queueMicrotask(() => {
      scheduled.current = false
      if (mounted.current && activeRef.current && !running.current && !refreshing.current && refreshQueued.current) {
        void refresh(refreshQueued.current)
      }
    })
  }, [refresh])

  useLayoutEffect(() => {
    mounted.current = true
    queueRefresh('full')
    const focus = () => {
      if (activeRef.current && Date.now() - lastRefresh.current >= 3000) queueRefresh('full')
    }
    window.addEventListener('focus', focus)
    return () => { mounted.current = false; sequence.current++; stashPreviewSeq.current++; window.removeEventListener('focus', focus) }
  }, [refresh, queueRefresh])

  useEffect(() => {
    if (!active || busy || refreshing.current) return
    if (refreshQueued.current) queueRefresh(refreshQueued.current)
    else if (reviewVisible && status && summaryRequested.current) queueRefresh('index')
  }, [active, busy, reviewVisible, status, checking, queueRefresh])

  useEffect(() => api.onChanged(event => {
    if (sharedPathKey(event.repoDir) !== sharedPathKey(repoDir) &&
      !(event.reason === 'task-terminal' && inRepo(event.repoDir, repoDir))) return
    queueRefresh(['stage', 'unstage', 'apply-hunk', 'apply-lines'].includes(event.reason) ? 'index' : 'full')
  }), [api, repoDir, queueRefresh])

  // 任务流只提供失效信号。终态仍可能持有 gitOperation，绝不能按任务状态自行解除写锁。
  const taskKey = useMemo(() => JSON.stringify(tasks
    .filter(task => (task.gitOperation || task.status === 'running') && inRepo(task.worktree?.repoDir || task.workdir, repoDir))
    .map(task => [task.id, task.status, task.gitOperation?.token ?? !!task.gitOperation]).sort()), [tasks, repoDir])
  const previousTasks = useRef(taskKey)
  const previousMismatch = useRef('')
  const wasActive = useRef(active)
  useEffect(() => {
    const returning = active && !wasActive.current
    wasActive.current = active
    const changed = previousTasks.current !== taskKey
    previousTasks.current = taskKey
    // 初次快照也可能来自任务完成之前。对同一矛盾只补读一次，避免持续真锁触发轮询。
    const mismatch = status?.activeTasks.filter(badge => {
      const task = tasks.find(candidate => candidate.id === badge.taskId)
      const state = task?.status ?? badge.status
      return !task?.gitOperation && (state === 'done' || state === 'failed' || state === 'cancelled')
    }).map(badge => badge.taskId).sort().join(',') ?? ''
    const stale = mismatch && previousMismatch.current !== mismatch
    previousMismatch.current = mismatch
    if (changed || stale || (returning && status?.ownership === 'locked-by-task' && !refreshing.current)) {
      queueRefresh('index')
    }
  }, [active, status, tasks, taskKey, queueRefresh])

  // 终态通知可能先于工作树清理释放写锁。部分释放路径没有第二次任务广播。
  // 只在此窗口短暂复核占用；锁仍存在时不重读集成历史，也不自行放开写入。
  useEffect(() => {
    if (!active || busy || status?.ownership !== 'locked-by-task') return
    if (!status.activeTasks.some(task => task.gitOperation && ['done', 'failed', 'cancelled'].includes(task.status))) return
    let stopped = false
    let timer: number
    const delays = [450, 1000, 2000, 4000, 8000]
    const check = async () => {
      if (stopped || !activeRef.current || latestStatus.current !== status) return
      if (!running.current && !refreshing.current) {
        try {
          const next = await api.status(dir)
          if (stopped || !activeRef.current || latestStatus.current !== status) return
          if (next.ok && next.data.ownership !== 'locked-by-task') {
            queueRefresh('index')
            return
          }
        } catch { /* 保留已确认的锁，仍可手动刷新 */ }
      }
      if (!stopped && delays.length) timer = window.setTimeout(check, delays.shift())
    }
    timer = window.setTimeout(check, delays.shift())
    return () => { stopped = true; window.clearTimeout(timer) }
  }, [active, api, busy, dir, queueRefresh, status])

  function refreshAll() {
    if (refreshing.current || running.current) return
    void refresh('full', dismiss)
    refreshRepos()
  }

  const run: GitActions['run'] = async (call, { readOnly, refreshScope, label = '正在执行 Git 操作…', opId, expectedStatus, onFailure } = {}) => {
    const current = latestStatus.current
    const baseline = expectedStatus ?? status
    if (!mounted.current || running.current || !current || current.ownership === 'not-a-repo') return
    if (!readOnly && current.ownership !== 'writable-main') return
    if (!readOnly && (!baseline || !sameRevision(current, baseline))) { ui.toast.error('当前分支或提交已变化，请重新操作'); return }
    if (!readOnly) invalidateStash()
    const refreshAfter = !readOnly || !!refreshScope
    if (refreshAfter) {
      // 写前在途的快照不能覆盖写后结果，被打断的完整刷新不能降级成索引刷新。
      sequence.current++
      if (refreshing.current) refreshQueued.current = 'full'
      refreshing.current = false
    }
    running.current = true
    const startedAt = Date.now()
    setActiveOp({ label, opId, startedAt, lastProgressAt: startedAt })
    try {
      const result = await call()
      if (!mounted.current) return
      if (result.ok) return result.data
      onFailure?.(result)
      if (result.code === 'cancelled') ui.toast.info(result.interruptedWrite ? '写盘阶段已中止，请核对工作区状态' : '操作已取消')
      else if (result.code === 'stale-ref') ui.toast.info('仓库状态刚发生更新，已自动刷新，请确认后再重试')
    } catch (reason) { if (mounted.current) showError(reason) }
    finally {
      if (mounted.current && refreshAfter) await refresh(refreshScope)
      running.current = false
      if (mounted.current) {
        setActiveOp(null)
        if (refreshQueued.current && activeRef.current && !refreshing.current) void refresh(refreshQueued.current)
      }
    }
  }
  const dispatch: GitActions['dispatch'] = async input => {
    const readOnly = input.action === 'review-changes' || input.action === 'explain-commit' || input.action === 'summarize-compare'
    const task = await run(() => api.dispatchAgent({ ...input, dir, agentId: choice.agentId || undefined }), {
      readOnly,
      label: '正在派发 Agent 任务…'
    })
    if (task) { ui.toast.success(`已派发：${task.title}`); onOpenTask(task.taskId) }
  }
  const commands = useRepoCommands(status, api, run, latestStatus, invalidateStash, (id, data, error) => {
    if (!mounted.current || id !== stashPreviewSeq.current) return
    if (data?.diff) setStashDiff(data.diff)
    else if (data) ui.toast.info(data.summary || '暂无贮藏差异')
    else showError(error)
  })
  const actions: GitActions = { ...commands, api, busy, busyLabel: activeOp?.label, choice, run, dispatch, onOpenTask }

  function notifySyncSuccess(fallbackLabel: string, result: GitSyncData) {
    setAuthPrompt(null)
    ui.toast.success(summarizeGitMessage(result.summary, 140) || fallbackLabel)
    if (result.credentialSaved) {
      ui.toast.success('远端凭据验证通过，已加密保存到 AgentDeck 密码库')
    } else if (result.systemCredentialAdopted) {
      ui.toast.success('已切换为系统凭据管理器托管（支持 2FA）')
    }
  }

  async function pullAndMaybeResolve(
    options?: SyncAuthOptions & {
      retry?: GitSyncInput
      label?: string
      pushToken?: string
      expectedStatus?: GitWorkbenchStatus
      skipConfirm?: boolean
    }
  ): Promise<'ok' | 'failed' | 'pending'> {
    const strategy = options?.retry?.pullMode ?? pullMode
    if (!options?.retry && !options?.skipConfirm && !await commands.confirmIfActive('拉取远端改动？', `拉取（${PULL_STRATEGY_LABEL[strategy]}）将更新当前分支和工作区。`, '拉取')) {
      return 'failed'
    }
    const opId = crypto.randomUUID()
    const snapshot = options?.expectedStatus ?? latestStatus.current
    const writeGuard = !snapshot ? {} : {
      expectedHeadSha: snapshot.headSha,
      expectedBranch: snapshot.detached ? '' : snapshot.branch
    }
    const baseInput: GitSyncInput = options?.retry
      ? {
        dir: options.retry.dir,
        op: 'pull',
        opId,
        ...writeGuard,
        pullMode: strategy
      }
      : { dir, op: 'pull', opId, ...writeGuard, pullMode: strategy }
    const pullToken = options?.retry?.pushToken ?? options?.pushToken
    if (pullToken) baseInput.pushToken = pullToken
    const input = buildSyncInput(baseInput, options)
    let conflictFound: { files?: string[]; kind?: GitConflictKind } | undefined
    const result = await run(() => api.sync(input), {
      readOnly: false,
      label: options?.label ?? `正在拉取远端更新（${PULL_STRATEGY_LABEL[strategy]}）…`,
      opId,
      expectedStatus: options?.expectedStatus,
      onFailure: failed => {
        const targetHost = failed.authHost || latestStatus.current?.remoteOrigin || ''
        if (shouldOpenAuthPrompt(failed, options?.allowInteractiveAuth, targetHost)) {
          setAuthPrompt({
            retry: baseInput,
            host: targetHost,
            authHint: failed.authHint,
            authProviderHint: failed.authProviderHint,
            authError: failed.error
          })
        } else if (failed.code === 'conflict') {
          conflictFound = { files: failed.conflictFiles, kind: failed.conflictKind }
        }
      }
    })
    if (result) {
      notifySyncSuccess('拉取完成', result)
      if (result.mergePending) {
        if (mounted.current) workingTree()
        return 'pending'
      }
      return 'ok'
    }
    if (conflictFound && mounted.current) {
      workingTree()
      if (autoResolveConflict && strategy !== 'manual-merge') {
        const files = conflictFound.files?.length ? conflictFound.files : undefined
        ui.toast.info(`检测到合并冲突${files ? `（${files.length} 个文件）` : ''}，正在自动派发 Agent 智能解决…`)
        const latest = latestStatus.current
        if (latest && mounted.current) {
          const task = await run(() => api.dispatchAgent({
            dir,
            action: 'resolve-conflict',
            agentId: choice.agentId || undefined,
            files,
            conflictKind: conflictFound?.kind || 'merge'
          }), { label: '正在自动派发 Agent 智能解冲突…', expectedStatus: latest })
          if (task) { ui.toast.success(`已自动派发解冲突任务：${task.title}`); onOpenTask(task.taskId) }
        }
      }
    }
    return 'failed'
  }

  function readPushTarget() {
    const next = latestStatus.current
    if (!next || !mounted.current) return
    if (!status || next.branch !== status.branch || next.detached || next.unborn || next.conflictKind ||
      next.ownership !== 'writable-main' || next.upstream !== status.upstream || next.remoteOrigin !== status.remoteOrigin ||
      sharedPathKey(next.repoDir) !== sharedPathKey(status.repoDir)) {
      ui.toast.error('拉取后分支、远端或工作区状态已变化，已停止自动推送。请刷新后核对。')
      return
    }
    return next
  }

  async function sync(
    op: GitSyncInput['op'],
    retry?: GitSyncInput,
    options?: SyncAuthOptions & { allowAutoPull?: boolean; expectedStatus?: GitWorkbenchStatus }
  ) {
    if (retry && op !== 'fetch' && (retry.expectedHeadSha !== latestStatus.current?.headSha ||
      retry.expectedBranch !== expectedRevision(latestStatus.current).expectedBranch)) {
      ui.toast.error('登录期间分支或提交已变化，请核对后重新同步。')
      return
    }
    if (op === 'pull') {
      await pullAndMaybeResolve({
        retry,
        allowInteractiveAuth: options?.allowInteractiveAuth,
        resetSystemCredential: options?.resetSystemCredential,
        authProviderHint: options?.authProviderHint,
        ephemeralCredential: options?.ephemeralCredential,
        saveCredentialOnSuccess: options?.saveCredentialOnSuccess,
        expectedStatus: options?.expectedStatus
      })
      return
    }
    let allowAutoPull = options?.allowAutoPull !== false && !retry
    const snapshot = options?.expectedStatus ?? latestStatus.current
    let pushToken = retry?.pushToken
    if (op === 'push' && !pushToken) {
      if (!snapshot) return
      try {
        const preview = await api.sync({ dir, op, previewPush: true, ...expectedRevision(snapshot) })
        if (!preview.ok) return ui.toast.error(preview.error)
        if (!mounted.current || !preview.data.pushToken) return
        allowAutoPull = allowAutoPull && preview.data.canAutoPull === true
        if (!await confirmPush(preview.data, snapshot, () => mounted.current ? latestStatus.current : undefined)) return
        pushToken = preview.data.pushToken
      } catch (reason) { showError(reason); return }
    }
    // 傻瓜式推送：已知远端领先时直接先拉取合并再推送，无需用户手动点 Fetch / Pull
    if (op === 'push' && !retry && allowAutoPull && (latestStatus.current?.behind ?? 0) > 0) {
      ui.toast.info('检测到远端有新提交，正在拉取…')
      const pulled = await pullAndMaybeResolve({ label: '远端有新提交，正在自动拉取合并…', pushToken, expectedStatus: snapshot })
      if (pulled !== 'ok' || !mounted.current) return
      const fresh = await readPushTarget()
      if (fresh) await sync('push', undefined, { ...options, allowAutoPull: false, expectedStatus: fresh })
      return
    }
    const opId = crypto.randomUUID()
    const writeGuard = op === 'fetch' || !snapshot ? {} : {
      expectedHeadSha: snapshot.headSha,
      expectedBranch: snapshot.detached ? '' : snapshot.branch
    }
    const baseInput: GitSyncInput = retry
      ? {
        dir: retry.dir,
        op: retry.op,
        opId,
        ...writeGuard,
        ...(retry.setUpstream !== undefined ? { setUpstream: retry.setUpstream } : {})
      }
      : {
        dir,
        op,
        opId,
        ...writeGuard,
        ...(op === 'push' ? { setUpstream: !snapshot?.upstream } : {})
      }
    if (pushToken) baseInput.pushToken = pushToken
    const input = buildSyncInput(baseInput, options)
    const opLabel = op === 'fetch' ? '正在检查远端更新…' : '正在推送提交到远端…'
    let pushRejectedBehind = false
    const result = await run(() => api.sync(input), {
      readOnly: op === 'fetch', refreshScope: 'full',
      label: opLabel,
      opId,
      expectedStatus: options?.expectedStatus,
      onFailure: failed => {
        const targetHost = failed.authHost || latestStatus.current?.remoteOrigin || ''
        if (shouldOpenAuthPrompt(failed, options?.allowInteractiveAuth, targetHost)) {
          setAuthPrompt({
            retry: baseInput,
            host: targetHost,
            authHint: failed.authHint,
            authProviderHint: failed.authProviderHint,
            authError: failed.error
          })
        } else if (op === 'push' && allowAutoPull && failed.code === 'git-failed' && PUSH_BEHIND_PATTERN.test(failed.error)) {
          pushRejectedBehind = true
        }
      }
    })
    if (result) {
      notifySyncSuccess('同步完成', result)
      return
    }
    // 推送被远端拒绝（non-fast-forward / fetch first）时，自动拉取合并并重试推送一次
    if (pushRejectedBehind && mounted.current) {
      dismiss()
      ui.toast.info('远端有新提交，正在拉取…')
      const pulled = await pullAndMaybeResolve({
        label: '远端有新提交，正在自动拉取合并…',
        pushToken,
        expectedStatus: snapshot,
        allowInteractiveAuth: options?.allowInteractiveAuth,
        resetSystemCredential: options?.resetSystemCredential,
        authProviderHint: options?.authProviderHint,
        ephemeralCredential: options?.ephemeralCredential,
        saveCredentialOnSuccess: options?.saveCredentialOnSuccess
      })
      if (pulled !== 'ok' || !mounted.current) return
      const fresh = await readPushTarget()
      if (fresh) await sync('push', undefined, { ...options, allowAutoPull: false, expectedStatus: fresh })
    }
  }

  async function smartSyncAll() {
    const pulled = await pullAndMaybeResolve({ label: `一键同步：正在拉取更新（${PULL_STRATEGY_LABEL[pullMode]}）…` })
    if (pulled !== 'ok' || !mounted.current) return
    const fresh = await readPushTarget()
    if (fresh) await sync('push', undefined, { allowAutoPull: false, expectedStatus: fresh })
  }

  async function openBackups() {
    try {
      const result = await api.openBackupsDir(repoDir)
      if (!result.ok) ui.toast.error(summarizeGitMessage(result.error))
    } catch (reason) { showError(reason) }
  }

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
  const overview = reviewing && !compareState && !review && !stashDiff && !blameTarget
  const disabled = busy || status?.ownership !== 'writable-main'
  const toggle = () => setOutput(value => !value)
  const pendingIntegrationCount = pending.length
  const tabs = [
    ['log', GitGraph, '提交历史', undefined, '查看分支拓扑图、提交记录与历史文件差异'],
    ['working-tree', Files, '工作区变更', status ? changeCount(status) : 0, '筛选待暂存与已暂存文件、编写说明并提交'],
    ['integrations', PackageCheck, '任务交付', reviews ? pendingIntegrationCount : undefined, '查看任务交付的核对结论，合入改动或清理分支与工作树']
  ] as const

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

  async function checkoutLocalBranch(name: string) {
    if (disabled || !status) return
    if (!await commands.confirm('切换分支？', `切换到本地分支 ${name}。`, '切换')) return
    await run(() => api.branchOp({ dir: status.dir, ...expectedRevision(status), op: 'checkout', name }), {
      label: `正在切换到分支 ${name}…`
    })
  }

  function openBranchQuickMenu(event: Parameters<typeof open>[0]) {
    if (!status) return
    const regular = refs.localBranches.filter(branch => !branch.name.startsWith('agentdeck/'))
    const autoCount = refs.localBranches.length - regular.length
    const list = regular.length ? regular : refs.localBranches.slice(0, 12)
    const branchItems: GitMenuItem[] = list.map(branch => {
      const current = !status.detached && status.branch === branch.name
      const occupied = !!branch.checkedOutWorktree
      return {
        label: branch.name,
        icon: occupied ? Lock : GitBranch,
        ...(current ? { checked: true } : {}),
        meta: [branch.ahead ? `↑${branch.ahead}` : '', branch.behind ? `↓${branch.behind}` : ''].filter(Boolean).join(' ') || undefined,
        title: current ? '当前所在分支' : occupied ? `正被其他工作树占用，暂不可切换：${branch.checkedOutWorktree}` : undefined,
        disabled: disabled || current || occupied,
        action: () => void checkoutLocalBranch(branch.name)
      }
    })
    open(event, [
      { heading: '切换本地分支' },
      ...branchItems,
      ...(autoCount > 0 ? [{ label: `另有 ${autoCount} 个 Agent 自动分支`, title: '在左侧「本地分支」里展开查看', icon: Bot, disabled: true, action: () => {} }] : []),
      { divider: true },
      { heading: '当前分支' },
      { label: '新建分支…', title: '从当前提交创建，可选择是否立即切换', icon: GitBranchPlus, disabled, action: () => commands.createBranch() },
      { label: '合并其他分支…', title: '把另一个本地或远端分支合并进来', icon: GitMerge, disabled: mergeDisabled, action: openMerge },
      { label: '重命名当前分支…', title: '只改本地名称，远端分支不受影响', icon: PencilLine, disabled: disabled || status.detached || !status.branch, action: () => commands.open('rename', status.branch) },
      { label: '与其他分支对比', title: '查看两个分支之间的全部文件差异', icon: GitCompareArrows, disabled: busy || status.unborn, action: () => openCompare() },
      { label: '复制分支名', icon: Copy, disabled: !status.branch, action: () => void copyGitText(status.branch, '分支名') }
    ], { describe: true })
  }

  const mergeDisabled = disabled || !status?.branch || status.detached || !!status.conflictKind
  function openMerge() {
    if (!status) return
    const sources = new Map<string, string | undefined>()
    for (const branch of refs.localBranches) if (branch.name !== status.branch && !/^agentdeck\//i.test(branch.name)) sources.set(`refs/heads/${branch.name}`, branch.sha)
    for (const branch of refs.remoteBranches) if (!/^agentdeck\//i.test(branch.shortName)) sources.set(`refs/remotes/${branch.name}`, branch.sha)
    setMergeTarget({ status, sources })
  }

  function openSyncMenu(event: Parameters<typeof open>[0]) {
    const pushBlocked = disabled || !!status?.conflictKind || status?.detached || status?.unborn
    const manual = pullMode === 'manual-merge'
    open(event, [
      { heading: '同步' },
      { label: '一键同步', title: '先拉取远端更新，再推送本地提交', icon: ArrowDownUp, disabled: pushBlocked, action: () => void smartSyncAll() },
      { label: '仅检查远端更新', title: '只刷新领先和落后的数量，不改动本地文件（Fetch）', icon: CloudDownload, disabled: busy || !status || status.ownership === 'not-a-repo', action: () => void sync('fetch') },
      { divider: true },
      { heading: '拉取方式' },
      { label: '智能合并', title: '能快进就快进，分叉时自动创建合并提交', checked: pullMode === 'merge', action: () => updatePullMode('merge') },
      { label: '手动合并', title: '分叉时先暂存合并结果，由你检查后提交', checked: manual, action: () => updatePullMode('manual-merge') },
      { label: '变基更新', title: '把本地提交接到远端最新提交之后，提交 ID 会改变', checked: pullMode === 'rebase', action: () => updatePullMode('rebase') },
      { label: '仅快进', title: '本地与远端分叉时停止，不做任何改动', checked: pullMode === 'ff-only', action: () => updatePullMode('ff-only') },
      { divider: true },
      { heading: '遇到冲突' },
      { label: '遇冲突时自动派 Agent 智能解决', title: manual ? '手动合并时不会自动派发，可在冲突区按需派 Agent' : '拉取或推送合并出现冲突时，自动派 Agent 处理', checked: autoResolveConflict && !manual, meta: autoResolveConflict && !manual ? '已开启' : '已关闭', disabled: manual, action: () => updateAutoResolve(!autoResolveConflict) }
    ], { describe: true })
  }

  function openStashMenu(event: Parameters<typeof open>[0]) {
    const latest = refs.stashes[0]
    open(event, [
      { heading: '保存' },
      { label: '保存贮藏…', title: '临时收起当前改动，让工作区恢复干净', icon: Archive, action: () => commands.open('stash') },
      { label: '保存贮藏，包含未跟踪文件…', title: '连同还没加入 Git 的新文件一起收起', icon: FolderArchive, disabled: !status?.untracked.length, action: () => commands.open('stash', undefined, { includeUntracked: true }) },
      { divider: true },
      { heading: latest ? `最新贮藏：${latest.message}` : '还没有贮藏' },
      { label: '查看贮藏差异', title: '在下方预览改动，不影响工作区', icon: Eye, disabled: !latest, action: () => void commands.stash('show-diff', 'stash@{0}', latest?.sha) },
      { label: '应用最新贮藏', title: '恢复改动，贮藏记录保留', icon: ArchiveRestore, disabled: !latest, action: () => void commands.stash('apply', 'stash@{0}', latest?.sha) },
      { label: '弹出最新贮藏', title: '恢复改动，成功后删除这条贮藏', icon: PackageOpen, disabled: !latest, action: () => void commands.stash('pop', 'stash@{0}', latest?.sha) },
      { label: '删除最新贮藏', title: '永久删除，无法撤销', icon: Trash2, danger: true, disabled: !latest, action: () => void commands.stash('drop', 'stash@{0}', latest?.sha) }
    ], { describe: true })
  }

  return <div ref={shell} className="gw gw-shell" aria-label="Git 工作台" data-compact={compact}>
    <header className="gw-topbar">
      <div className="gw-group gw-repo-tools">
        <GitTooltip title={showNavigation ? '收起仓库侧栏' : '展开仓库侧栏'} desc="隐藏或显示左侧分支、标签与任务联动导航树">
          <button type="button" className="gw-btn gw-btn-ghost gw-icon-only" aria-label={showNavigation ? '收起仓库侧栏' : '展开仓库侧栏'} aria-expanded={showNavigation} aria-pressed={showNavigation} disabled={busy} onClick={toggleSidebar}>
            {showNavigation ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
          </button>
        </GitTooltip>
        <GitTooltip title="切换仓库" desc="选择要管理的本地 Git 项目目录">
          <select className="gw-select gw-repo-select" aria-label="选择仓库" title={dir} disabled={busy} value={dir} onChange={event => onRepo(event.target.value)}>
            {!repos.some(repo => repo.repoDir === dir) && <option value={dir}>{dir}</option>}
            {repos.map(repo => <option key={repo.repoDir} value={repo.repoDir} title={repo.repoDir}>{repo.name}{repos.some(other => other !== repo && other.name === repo.name) && ` · ${repo.repoDir}`}</option>)}
          </select>
        </GitTooltip>
      </div>
      {status && <GitTooltip title={`当前分支：${status.branch || status.headSha.slice(0, 8)}（点击切换）`} desc={`点击快速切换本地分支或新建分支 · 提交 ${status.headSha.slice(0, 8)} · ↑ 本地待推送 · ↓ 远端待拉取`}>
        <button type="button" className="gw-branch-pill gw-branch-btn" disabled={busy} onClick={openBranchQuickMenu}>
          <GitBranch size={14} />
          <span className="gw-clip">{status.branch || status.headSha.slice(0, 8)}</span>
          <span className="gw-sync-tag">
            <span className="gw-sync-up">↑{status.ahead}</span>
            <span className="gw-sync-down">↓{status.behind}</span>
          </span>
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      </GitTooltip>}
      <div className="gw-sep" />
      <div className="gw-toolset" role="group" aria-label="远端同步">
        <GitToolButton icon={ArrowDownToLine} label="拉取" tone="in" tip="拉取最新代码"
          desc={pullMode === 'manual-merge' ? '手动合并 · 能快进时直接更新，分叉时由你处理冲突、检查并提交合并结果' : `一步拉取远端更新（当前策略：${PULL_STRATEGY_LABEL[pullMode]}）${autoResolveConflict ? ' · 已开启冲突自动派 Agent 解决' : ''}`}
          count={status && status.behind > 0 ? `↓${status.behind}` : undefined}
          disabled={disabled || !!status?.conflictKind} onClick={() => void sync('pull')} />
        <GitToolButton icon={ArrowUpFromLine} label={status && !status.upstream ? '首次推送' : '推送'} tone="out" tip="推送到远端"
          desc={pullMode === 'manual-merge' ? '如需合并，推送会暂停。请手动提交合并结果后再推送。' : '把本地提交上传到远端；若远端有新提交，会自动先拉取合并再推送'}
          count={status && status.ahead > 0 ? `↑${status.ahead}` : undefined}
          disabled={disabled || !!status?.conflictKind || status?.detached || status?.unborn} onClick={() => void sync('push')} />
        <GitToolButton icon={ArrowDownUp} label="同步" aria-label="同步选项" menu tip="同步选项" desc="一键同步、检查远端更新、拉取方式和冲突处理"
          disabled={busy || !status || status.ownership === 'not-a-repo'} onClick={openSyncMenu}>
          {autoResolveConflict && pullMode !== 'manual-merge' && <span className="gw-auto-resolve-badge" aria-label="已开启自动解冲突" />}
        </GitToolButton>
      </div>
      <div className="gw-sep" />
      <div className="gw-toolset" role="group" aria-label="分支与贮藏">
        <GitToolButton icon={GitMerge} label="合并" tone="branch" collapsible tip="合并分支" desc="选择本地或远端跟踪分支，合并到当前分支" disabled={mergeDisabled} onClick={openMerge} />
        <GitToolButton icon={GitBranchPlus} label="新建分支" tone="branch" collapsible tip="新建分支" desc="基于当前提交创建一个新的本地分支" disabled={disabled} onClick={() => commands.createBranch()} />
        <GitToolButton icon={Archive} label="贮藏" tone="stash" collapsible menu tip="贮藏 (Stash)" desc="把当前未提交的改动临时存起来，切分支或拉代码后再恢复"
          count={refs.stashes.length || undefined} disabled={disabled} onClick={openStashMenu} />
      </div>
      {!!pending.length && <>
        <div className="gw-sep" />
        <GitToolButton icon={PackageCheck} label="待合入" tone="task" className="gw-review-link" count={pending.length} tip={`${pending.length} 份任务交付待合入`}
          desc={`有改动还没进入 ${pending[0].targetBranch || '目标分支'}，点击查看清单。`} onClick={showDeliveries} />
      </>}
      <div className="gw-spacer" />
      <div className="gw-toolset gw-utility-tools" role="group" aria-label="仓库与工具">
        <GitToolButton icon={LayoutGrid} label="多仓总览" collapsible tip="多仓库总览" desc="集中查看全部已知仓库的分支、改动、冲突与待合入状态，支持一键批量检查远端更新"
          aria-pressed={multiRepoOpen} disabled={busy} onClick={() => setMultiRepoOpen(value => !value)} />
        <GitToolButton icon={FolderPlus} label="添加仓库" collapsible tip="添加本地仓库" desc="选择本机已有 Git 目录并常驻保存到列表" disabled={busy} onClick={addRepo} />
        <GitToolButton icon={KeyRound} label="凭据" collapsible tip="凭据密码库" desc="使用系统加密管理各 Git 服务器的账号与访问令牌，拉取/推送免重复输入" disabled={busy} onClick={() => setVaultOpen(true)} />
        <GitToolButton icon={RefreshCw} label="刷新" collapsible tip="刷新仓库状态" desc="重新扫描工作区文件变更、分支列表与提交历史" disabled={busy} onClick={refreshAll} />
        <GitToolButton icon={SquareTerminal} label="命令日志" collapsible tip="命令日志" desc="查看提交、拉取、推送等 Git 命令的执行记录与输出" aria-expanded={output} onClick={toggle}>
          {entries[0]?.ok === false && <span className="gw-dot-err" aria-label="最近命令失败" />}
        </GitToolButton>
      </div>
    </header>
    {activeOp && <OperationProgressBar activeOp={activeOp} onOutput={() => setOutput(true)}
      onCancel={activeOp.opId ? () => void cancel(api, activeOp.opId!) : undefined} />}
    {status?.indexLock && <IndexLockBanner
      lock={status.indexLock}
      canClear={status.ownership === 'writable-main' && typeof api.clearStaleLock === 'function'}
      busy={busy}
      onClear={() => void handleClearStaleLock()}
      onRefresh={refreshAll}
    />}
    {failure && <ErrorBanner failure={failure} dismiss={dismiss} onOutput={() => setOutput(true)}
      onRefresh={busy ? undefined : refreshAll}
      onStashUntracked={disabled || !status || !!status.conflictKind ? undefined : () => commands.open('stash', undefined, { includeUntracked: true })}
      onAuthLogin={busy || !status || !(failure.authHost || status.remoteOrigin) || (failure.sync?.op !== 'fetch' && disabled) ? undefined : input => {
        setAuthPrompt({
          retry: input,
          host: failure.authHost || status.remoteOrigin || '',
          authHint: failure.authHint,
          authProviderHint: failure.authProviderHint,
          authError: failure.error
        })
      }} />}
    {status && <Protection status={status} />}
    <div className="gw-body">
      {showNavigation && <>
        <GitRepoSidebar width={sidebar.size} status={status} items={items} active={reviewing && !compareState && !multiRepoOpen ? review : undefined}
          reviewing={reviewVisible}
          onReview={selectReview}
          onRequestDismiss={(item, defaultCleanup = false) => setDismissTarget({ item, defaultCleanup })}
          onBatchCleaned={dropCleanedReviews}
          onCompareWithCurrent={targetRef => openCompare(status?.branch || status?.headSha, targetRef)}
          actions={actions} commands={commands} refs={refs} />
        <div {...sidebar.splitter} />
      </>}
      <main className="gw-workspace">
        <div className="gw-modebar">
          <div className="gw-tabs">
            {tabs.map(([key, TabIcon, title, count, desc]) => <GitTooltip key={key} title={title} desc={desc}>
              <button className={`gw-tab${!multiRepoOpen && !compareState && mode === key ? ' active' : ''}`}
                aria-pressed={!multiRepoOpen && !compareState && mode === key}
                onClick={() => { if (key === 'integrations') { showDeliveries(); return } invalidateStash(); setCompareState(null); setCompareFile(undefined); setMultiRepoOpen(false); setBlameTarget(null); setMode(key) }}><TabIcon size={15} strokeWidth={1.75} aria-hidden="true" />{title}{count !== undefined && <span className={`badge${key === 'integrations' && count > 0 ? ' has-pending' : ''}`}>{count}</span>}</button>
            </GitTooltip>)}
          </div>
          <GitTooltip title="对比分支或提交" desc="任意对比两个分支、标签或提交哈希之间的全部文件改动，并可让 Agent 一键总结">
            <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-pressed={!!compareState && !multiRepoOpen}
              disabled={busy || !status || status.unborn}
              onClick={() => {
                if (compareState && !multiRepoOpen) { setCompareState(null); setCompareFile(undefined); return }
                openCompare()
              }}><GitCompareArrows size={14} />对比分支/提交</button>
          </GitTooltip>
          <span className="gw-spacer" />
          {checking && <span role="status" className="gw-faint gw-clip">正在检查仓库…</span>}
          {!checking && status && <code className="gw-head-id gw-clip" title={`${dir} · ${status.headSha}`}>{status.detached ? '分离 HEAD' : 'HEAD'} {status.headSha.slice(0, 8)}</code>}
        </div>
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
            {!overview && <div {...upper.splitter} />}
            {overview ? null : blameTarget ? <GitBlameView
              api={api}
              dir={dir}
              file={blameTarget.file}
              refSha={blameTarget.refSha}
              refLabel={blameTarget.refLabel}
              onClose={() => setBlameTarget(null)}
              onJumpCommit={jumpToCommit}
              onFileHistory={fileHistory}
            /> : stashDiff ? <div className="gw-stash-preview-wrap">
              <div className="gw-stash-preview-bar" role="status">
                <span>正在预览贮藏差异</span>
                <div className="gw-spacer" />
                <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={() => invalidateStash()}><X size={13} />退出贮藏预览</button>
              </div>
              <GitDiffViewer data={stashDiff} />
            </div> : <GitPreview actions={actions} request={request} revision={status} onOpenBlame={openBlame} />}
          </div>
        </> : <div className="gw-empty" role="status">{error || '正在读取仓库…'} {error && <button onClick={() => void refresh()}>重试</button>}</div>}
      </main>
    </div>
    <GitOutputDrawer entries={entries} open={output} onToggle={toggle} onBackups={() => void openBackups()} />
    {authPrompt && <GitCredentialLoginDialog
      op={authPrompt.retry.op}
      initialHost={authPrompt.host}
      authHint={authPrompt.authHint}
      authProviderHint={authPrompt.authProviderHint}
      authError={authPrompt.authError}
      api={api}
      onClose={() => setAuthPrompt(null)}
      onRetryCredential={({ credential, saveOnSuccess }) => {
        const retry = authPrompt.retry
        setAuthPrompt(null)
        void sync(retry.op, retry, {
          ephemeralCredential: credential,
          saveCredentialOnSuccess: saveOnSuccess
        })
      }}
      onFallbackSystemAuth={options => {
        const retry = authPrompt.retry
        setAuthPrompt(null)
        void sync(retry.op, retry, {
          allowInteractiveAuth: true,
          ...(options?.resetSystemCredential ? { resetSystemCredential: true } : {}),
          ...(options?.authProviderHint ? { authProviderHint: options.authProviderHint } : {})
        })
      }}
    />}
    {vaultOpen && <GitCredentialVaultDialog defaultHost={status?.remoteOrigin || ''} currentDir={dir} api={api} onClose={() => setVaultOpen(false)} />}
    {dismissTarget && <GitDismissDialog
      item={dismissTarget.item}
      status={status}
      defaultCleanup={dismissTarget.defaultCleanup}
      onClose={() => setDismissTarget(null)}
      onConfirm={cleanup => void handleDismissConfirm(cleanup)}
    />}
    {menu}{commands.dialog}
    {mergeTarget && <GitInputDialog kind="merge" destination={mergeTarget.status.branch} sources={[...mergeTarget.sources.keys()]} onClose={() => setMergeTarget(undefined)} onSubmit={({ name: source, message }) => {
      setMergeTarget(undefined)
      const refKind = source.startsWith('refs/heads/') ? 'local' : 'remote'
      const name = source.replace(/^refs\/(heads|remotes)\//, '')
      const target = mergeTarget.status
      void run(() => api.branchOp({ dir: target.dir, ...expectedRevision(target), op: 'merge', name, refKind, expectedSourceSha: mergeTarget.sources.get(source), noFf: message === 'no-ff', ffOnly: !message }), { label: `正在合并分支 ${name}…`, expectedStatus: target })
    }} />}
  </div>
}
