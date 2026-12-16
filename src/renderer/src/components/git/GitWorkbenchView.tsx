import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowDownToLine, ArrowUpFromLine, ChevronDown, ChevronRight, GitBranch, GitCompareArrows, GitMerge, KeyRound, LayoutGrid, LoaderCircle, PanelLeft, RefreshCw, Terminal } from 'lucide-react'
import type { GitCompareMode, GitConflictKind, GitIntegrationWorktreeItem, GitIntegrationsData, GitOpenTarget, GitOutputEntry, GitPullMode,
  GitRepoSummaryItem, GitSyncEphemeralCredential, GitSyncInput, GitUiBridge, GitUiDiffData, GitUiDiffRequest, GitWorkbenchStatus } from '../../../../shared/git-ui'
import type { Task } from '../../../../shared/types'
import { sharedPathKey } from '../../../../shared/path-key'
import { bridge, getGitUiBridge, gitUiUnsupported, subscribeAgentsUpdated, type AgentInfo } from '../../api'
import { ui } from '../../ui/interaction-center'
import { cancel, expectedRevision, Protection, sameRevision, showError, type GitActions } from './controls'
import { ConflictBanner } from './ConflictBanner'
import { GitBlameView } from './GitBlameView'
import { GitComparePane } from './GitComparePane'
import { GitCredentialLoginDialog, GitCredentialVaultDialog } from './GitCredentialDialog'
import { GitDiffViewer } from './GitDiffViewer'
import { GitMultiRepoPane } from './GitMultiRepoPane'
import { GitOutputDrawer } from './GitOutputDrawer'
import { GitRepoSidebar, reviewKey, useRepoRefs } from './GitRepoSidebar'
import { GitTooltip } from './GitTooltip'
import { LogGraphPane } from './LogGraphPane'
import { useGitMenu } from './GitContextMenu'
import { useRepoCommands } from './useRepoCommands'
import { useGitFeedback, type GitErrorNotice } from './useGitFeedback'
import { copyGitText, summarizeGitMessage } from './gitFileActions'
import { useSplitSize } from './useSplitSizes'
import { IntegrationReviewPane } from './IntegrationReviewPane'
import { WorkingTreePane, type WorkingFile } from './WorkingTreePane'

interface Props {
  onAddWorkspace?: (dir: string) => void
  recentWorkspaces: string[]
  tasks: Task[]
  onOpenTask: (id: string) => void
}

interface ActiveOperation {
  label: string
  opId?: string
  startedAt: number
}

interface AuthPromptState {
  retry: GitSyncInput
  host: string
}

const targetSequence = () => ui.getState().gitTargetSeq
const selectedRepoKey = 'agentdeck:git-workbench:selected-repo'
const addedReposKey = 'agentdeck:git-workbench:added-repos'
const pullModeKey = 'agentdeck:git-workbench:pull-mode'
const autoResolveKey = 'agentdeck:git-workbench:auto-resolve-conflict'
const repoModes = new Map<string, NonNullable<GitOpenTarget['mode']>>()
let lastConsumedTargetSeq = 0

const PULL_STRATEGY_LABEL: Record<GitPullMode, string> = {
  merge: '智能合并',
  rebase: '变基更新',
  'ff-only': '仅快进'
}

const PUSH_BEHIND_PATTERN = /non-fast-forward|fetch first|contains work that you do not have locally|tip of your current branch is behind|\[rejected\]/i

function readPullMode(): GitPullMode {
  try {
    const saved = window.localStorage.getItem(pullModeKey)
    if (saved === 'merge' || saved === 'rebase' || saved === 'ff-only') return saved
  } catch {}
  return 'merge'
}

function readAutoResolve(): boolean {
  try {
    return window.localStorage.getItem(autoResolveKey) === '1'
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

function OperationProgressBar({ activeOp, onCancel, onOutput }: {
  activeOp: ActiveOperation
  onCancel?: () => void
  onOutput: () => void
}) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    setElapsed(Math.max(0, Math.floor((Date.now() - activeOp.startedAt) / 1000)))
    const timer = window.setInterval(() => {
      setElapsed(Math.max(0, Math.floor((Date.now() - activeOp.startedAt) / 1000)))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [activeOp.startedAt])
  return (
    <div className="gw-progress-bar" role="status" aria-live="polite">
      <LoaderCircle size={14} className="gw-spin" aria-hidden="true" />
      <span className="gw-progress-title">{activeOp.label}</span>
      <span className="gw-progress-meta">已耗时 {elapsed} 秒</span>
      <span className="gw-progress-lock">执行中已锁定其他写入操作</span>
      <div className="gw-spacer" />
      <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={onOutput}>查看命令日志</button>
      {onCancel && <button type="button" className="gw-btn gw-btn-sm gw-btn-danger" onClick={onCancel}>取消操作</button>}
    </div>
  )
}

function ErrorBanner({ failure, dismiss, onOutput, onAuthLogin }: {
  failure: GitErrorNotice
  dismiss: () => void
  onOutput?: () => void
  onAuthLogin?: (input: GitSyncInput) => void
}) {
  const { operation, code, error, sync } = failure
  const auth = code === 'auth-required'
  const [expanded, setExpanded] = useState(false)
  useEffect(() => { setExpanded(false) }, [failure])
  const lines = useMemo(() => error.split(/\r?\n/).filter(line => line.trim()), [error])
  const canExpand = lines.length > 1 || error.length > 100
  const summary = useMemo(() => summarizeGitMessage(error, 120), [error])

  return <div className="gw-error-banner" role="alert">
    <div className="gw-error-banner-head">
      <span className="gw-error-pill">✕ {operation}失败</span>
      <span className="gw-error-banner-summary" title={summary}>{summary}</span>
      <div className="gw-error-banner-acts">
        {canExpand && <button type="button" className="gw-btn gw-btn-sm" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
          {expanded ? <><ChevronDown size={13} /> 收起详情</> : <><ChevronRight size={13} /> 展开详情 ({lines.length} 行)</>}
        </button>}
        {auth && sync && <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" disabled={!onAuthLogin} onClick={() => onAuthLogin?.(sync)}>🔑 凭据登录</button>}
        <button type="button" className="gw-btn gw-btn-sm" onClick={() => void copyGitText(`${code}\n${error}`, '报错')}>复制报错</button>
        {onOutput && <button type="button" className="gw-btn gw-btn-sm" onClick={onOutput}>命令日志</button>}
        <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="关闭错误" onClick={dismiss}>×</button>
      </div>
    </div>
    {expanded && <div className="gw-error-detail-box">
      <div className="gw-error-detail-meta">
        <span className="gw-error-code">{code}</span>
        {auth && <span className="gw-auth-hint">凭据缺失或已失效（SmartGit 密码库不共享），可点击「凭据登录」输入账号密码并加密保存</span>}
      </div>
      <pre className="gw-error-banner-text">{error}</pre>
    </div>}
  </div>
}

function Workbench({ recentWorkspaces, tasks, onOpenTask, onAddWorkspace, api: rawApi, target, sequence }: Props & { api: GitUiBridge; target: GitOpenTarget | null; sequence: number }) {
  const [added, setAdded] = useState(readAddedRepos)
  const [location, setLocation] = useState<GitOpenTarget | null>(() => target ?? restoreRepo())
  const { api, failure, dismiss } = useGitFeedback(rawApi, location?.dir)
  useLayoutEffect(() => {
    if (target) lastConsumedTargetSeq = sequence
  }, [target, sequence])
  useLayoutEffect(() => {
    if (!location) return
    try { window.localStorage.setItem(selectedRepoKey, location.dir) } catch {}
  }, [location])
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
      setLocation({ dir: picked })
    } catch (reason) { showError(reason) }
  }
  const [repos, setRepos] = useState<GitRepoSummaryItem[]>([])
  const [listHint, setListHint] = useState('正在查找仓库…')
  const [reload, setReload] = useState(0)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentId, setAgentId] = useState('')
  const candidates = useMemo(() => {
    const dirs = new Map<string, string>()
    for (const dir of [...added, ...recentWorkspaces, ...tasks.map(task => task.worktree?.repoDir || task.workdir)]) {
      if (dir) dirs.set(sharedPathKey(dir), dir)
      if (dirs.size >= 200) break
    }
    return JSON.stringify([...dirs.values()])
  }, [added, recentWorkspaces, tasks])

  useEffect(() => {
    let valid = true
    void api.repos(JSON.parse(candidates)).then(result => {
      if (!valid) return
      if (!result.ok) { setListHint(result.error); return }
      const list = result.data.filter(repo => repo.isRepo)
      setRepos(list)
      setListHint('暂无 Git 仓库，请先点击「添加仓库」或在工作区选择项目')
      if (list.length) setLocation(previous => previous || { dir: list[0].repoDir })
    }).catch(error => { if (valid) setListHint(String(error)) })
    return () => { valid = false }
  }, [api, candidates, reload])
  useEffect(() => {
    let valid = true
    void bridge.agents?.list().then(list => { if (valid) setAgents(list) }).catch(showError)
    const unsubscribe = subscribeAgentsUpdated(list => { valid = false; setAgents(list) })
    return () => { valid = false; unsubscribe() }
  }, [])

  const refreshRepos = () => setReload(value => value + 1)
  if (!location) return <div className="gw">
    {failure && <ErrorBanner failure={failure} dismiss={dismiss} />}
    <div className="gw-empty" role="status">{listHint} <button className="btn" onClick={addRepo}>+ 添加仓库</button> <button className="btn" onClick={refreshRepos}>刷新</button></div>
  </div>
  return <Repository key={location.dir} api={api} location={location} repos={repos} refreshRepos={refreshRepos} reload={reload} addRepo={addRepo}
    failure={failure} dismiss={dismiss}
    onRepo={(dir, mode) => setLocation({ dir, mode })} onOpenTask={onOpenTask}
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

function Preview({ actions, request, revision, onOpenBlame }: {
  actions: GitActions
  request?: GitUiDiffRequest
  revision: GitWorkbenchStatus
  onOpenBlame?: (file: string, refSha?: string, refLabel?: string) => void
}) {
  const { api } = actions
  const [result, setResult] = useState<{ key: string; revision?: GitWorkbenchStatus; data?: GitUiDiffData; hint?: string }>()
  const sequence = useRef(0)
  const key = JSON.stringify(request || null)
  useEffect(() => {
    const id = ++sequence.current
    const input: GitUiDiffRequest | null = JSON.parse(key)
    if (!input) return
    if (input.file.endsWith('/')) {
      setResult({ key, hint: '未跟踪目录无法直接预览，暂存后可逐文件查看差异。' })
      return
    }
    void api.diff(input).then(value => {
      if (id === sequence.current) setResult(value.ok ? { key, revision, data: value.data } : { key, hint: value.error })
    }).catch(error => { if (id === sequence.current) setResult({ key, hint: String(error) }) })
    return () => { sequence.current++ }
  }, [api, key, revision])
  const current = result?.key === key && (!result.revision || result.revision === revision) ? result : undefined
  const hunkActionLabel = { stage: '正在暂存差异块…', unstage: '正在取消暂存差异块…', discard: '正在丢弃差异块…' } as const
  const lineActionLabel = { stage: '正在暂存选中行…', unstage: '正在取消暂存选中行…', discard: '正在丢弃选中行…' } as const
  const canApplyHunk = !!request && revision.ownership === 'writable-main' && !revision.conflictFiles.includes(request.file) && typeof api.applyHunk === 'function'
  const canApplyLines = canApplyHunk && typeof api.applyLines === 'function'
  const canBlame = !!request && typeof api.blame === 'function' && !!onOpenBlame && request.scope !== 'untracked'
  return <GitDiffViewer data={current?.data} hint={current?.hint || (request && !current ? '正在读取差异…' : undefined)}
    canApplyHunk={canApplyHunk} canApplyLines={canApplyLines}
    hunkBusy={actions.busy || current?.revision !== revision}
    canBlame={canBlame}
    onOpenBlame={canBlame ? () => {
      if (!request) return
      const refSha = request.scope === 'commit' ? request.baseRef : request.scope === 'range' ? request.targetRef : undefined
      onOpenBlame?.(request.file, refSha, refSha ? refSha.slice(0, 7) : undefined)
    } : undefined}
    onApplyHunk={async (action, hunkIndex, expectedHunkHeader, expectedHunkHash) => {
      if (!request) return
      const { dir, file, scope } = request
      if (scope !== 'staged' && scope !== 'unstaged') return
      if (action === 'discard' && !await actions.confirm('丢弃此改动块？', `${file}\n${expectedHunkHeader}\n仅恢复此改动块，操作无法撤销。`, '丢弃此块')) return
      await actions.run(() => api.applyHunk({ dir, file, scope, action, hunkIndex, expectedHunkHeader, expectedHunkHash, ...expectedRevision(revision) }), {
        label: hunkActionLabel[action]
      })
    }}
    onApplyLines={async (action, hunkIndex, lineIndices, expectedHunkHeader, expectedHunkHash) => {
      if (!request || typeof api.applyLines !== 'function' || !expectedHunkHash || !lineIndices.length) return
      const { dir, file, scope } = request
      if (scope !== 'staged' && scope !== 'unstaged') return
      if (action === 'discard' && !await actions.confirm('丢弃选中行？', `${file}\n${expectedHunkHeader}\n已勾选 ${lineIndices.length} 行改动，仅恢复这些行，操作无法撤销。`, `丢弃 (${lineIndices.length} 行)`)) return
      await actions.run(() => api.applyLines!({ dir, file, scope, action, hunkIndex, lineIndices, expectedHunkHeader, expectedHunkHash, ...expectedRevision(revision) }), {
        label: lineActionLabel[action]
      })
    }} />
}

interface RepositoryProps {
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
  reload: number
}

function changeCount(status: GitWorkbenchStatus) {
  return status.staged.length + status.unstaged.length + status.untracked.length + status.conflictFiles.length
}

function Repository({ api, location, repos, choice, onRepo, onOpenTask, refreshRepos, reload, addRepo, failure, dismiss }: RepositoryProps) {
  const { dir } = location
  const [status, setStatus] = useState<GitWorkbenchStatus>()
  const [reviews, setReviews] = useState<GitIntegrationsData>()
  const [error, setError] = useState('')
  const [reviewError, setReviewError] = useState('')
  const [checking, setChecking] = useState(true)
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
  const [mode, setMode] = useState(() => location.mode ?? repoModes.get(sharedPathKey(dir)))
  useLayoutEffect(() => {
    if (mode) repoModes.set(sharedPathKey(dir), mode)
  }, [dir, mode])
  const [pathFilter, setPathFilter] = useState<string>()
  const [focusCommitSha, setFocusCommitSha] = useState<string>()
  const [logFile, setLogFile] = useState<GitUiDiffRequest>()
  const [compareState, setCompareState] = useState<{ baseRef: string; targetRef: string; mode?: GitCompareMode } | null>(null)
  const [compareFile, setCompareFile] = useState<GitUiDiffRequest>()
  const [blameTarget, setBlameTarget] = useState<{ file: string; refSha?: string; refLabel?: string } | null>(null)
  const [multiRepoOpen, setMultiRepoOpen] = useState(false)
  const showNavigation = (navigation ?? !compact) && !multiRepoOpen
  const [stashDiff, setStashDiff] = useState<GitUiDiffData>()
  const stashPreviewSeq = useRef(0)
  function invalidateStash() {
    setStashDiff(undefined)
    return ++stashPreviewSeq.current
  }
  const refs = useRepoRefs(api, status)
  const sidebar = useSplitSize('sidebar')
  const upper = useSplitSize('upper')
  const [activeOp, setActiveOp] = useState<ActiveOperation | null>(null)
  const busy = activeOp !== null
  const { open, menu } = useGitMenu(busy)
  const latestStatus = useRef(status)
  latestStatus.current = status
  const [selected, setSelected] = useState<WorkingFile>()
  const [reviewId, setReviewId] = useState('')
  const [reviewFile, setReviewFile] = useState(location.focusFile)
  const [pullMode, setPullMode] = useState<GitPullMode>(readPullMode)
  const [autoResolveConflict, setAutoResolveConflict] = useState<boolean>(readAutoResolve)
  const [output, setOutput] = useState(false)
  const [authPrompt, setAuthPrompt] = useState<AuthPromptState | null>(null)
  const [vaultOpen, setVaultOpen] = useState(false)
  const running = useRef(false)
  const mounted = useRef(false)
  const sequence = useRef(0)
  const lastRefresh = useRef(0)
  const repoDir = status?.repoDir || dir
  const entries = useOutput(api, repoDir)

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

  const refresh = useCallback(async () => {
    const id = ++sequence.current
    setChecking(true)
    setReviewError('')
    lastRefresh.current = Date.now()
    try {
      const snapshot = await api.status(dir)
      if (id !== sequence.current) return
      if (!snapshot.ok) { setStatus(undefined); setReviews(undefined); setError(snapshot.error); return }
      setError(''); setStatus(snapshot.data)
      setReviews(previous => previous && snapshot.data.ownership !== 'readonly-managed' &&
        (previous.currentHeadSha !== snapshot.data.headSha || previous.currentBranch !== snapshot.data.branch) ? undefined : previous)
      setMode(previous => previous ?? (changeCount(snapshot.data) ? 'working-tree' : 'log'))
      const list = await api.integrations(snapshot.data.repoDir).catch(reason => ({ ok: false as const, error: String(reason) }))
      if (id !== sequence.current) return
      if (list.ok && snapshot.data.ownership !== 'readonly-managed' &&
        ((list.data.currentHeadSha !== undefined && list.data.currentHeadSha !== snapshot.data.headSha) ||
        (list.data.currentBranch !== undefined && list.data.currentBranch !== snapshot.data.branch))) {
        setReviews(undefined)
        setReviewError('读取期间目标分支或提交已变化，请刷新后重新审查。')
        return false
      }
      setReviews(list.ok ? list.data : undefined)
      setReviewError(list.ok ? '' : list.error)
      return list.ok
    } catch (reason) {
      if (id === sequence.current) { setError(String(reason)); setStatus(undefined); setReviews(undefined) }
    } finally {
      if (id === sequence.current) setChecking(false)
    }
  }, [api, dir])

  useEffect(() => {
    mounted.current = true
    void refresh()
    const focus = () => { if (!running.current && Date.now() - lastRefresh.current >= 3000) void refresh() }
    window.addEventListener('focus', focus)
    return () => { mounted.current = false; sequence.current++; stashPreviewSeq.current++; window.removeEventListener('focus', focus) }
  }, [refresh])
  useEffect(() => api.onChanged(event => {
    if (!running.current && sharedPathKey(event.repoDir) === sharedPathKey(repoDir)) void refresh()
  }), [api, repoDir, refresh])

  const run: GitActions['run'] = async (call, { readOnly, label = '正在执行 Git 操作…', opId, expectedStatus, onFailure } = {}) => {
    const current = latestStatus.current
    const baseline = expectedStatus ?? status
    if (!mounted.current || running.current || !current || current.ownership === 'not-a-repo') return
    if (!readOnly && current.ownership !== 'writable-main') return
    if (!readOnly && (!baseline || !sameRevision(current, baseline))) { ui.toast.error('当前分支或提交已变化，请重新操作'); return }
    if (!readOnly) invalidateStash()
    running.current = true
    setActiveOp({ label, opId, startedAt: Date.now() })
    try {
      const result = await call()
      if (!mounted.current) return
      if (result.ok) return result.data
      onFailure?.(result)
      if (result.code === 'cancelled') ui.toast.info('操作已取消')
    } catch (reason) { if (mounted.current) showError(reason) }
    finally {
      running.current = false
      if (mounted.current) {
        setActiveOp(null)
        if (!readOnly) {
          void refresh()
        }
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

  async function pullAndMaybeResolve(
    options?: {
      retry?: GitSyncInput
      allowInteractiveAuth?: boolean
      ephemeralCredential?: GitSyncEphemeralCredential
      label?: string
      expectedStatus?: GitWorkbenchStatus
      skipConfirm?: boolean
    }
  ): Promise<'ok' | 'failed'> {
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
    const input: GitSyncInput = {
      ...baseInput,
      ...(options?.allowInteractiveAuth ? { allowInteractiveAuth: true } : {}),
      ...(options?.ephemeralCredential ? { ephemeralCredential: options.ephemeralCredential } : {})
    }
    let conflictFound: { files?: string[]; kind?: GitConflictKind } | undefined
    const result = await run(() => api.sync(input), {
      readOnly: false,
      label: options?.label ?? `正在拉取远端更新（${PULL_STRATEGY_LABEL[strategy]}）…`,
      opId,
      expectedStatus: options?.expectedStatus,
      onFailure: failed => {
        const targetHost = failed.authHost || latestStatus.current?.remoteOrigin || ''
        if (failed.code === 'auth-required' && targetHost && !options?.allowInteractiveAuth) {
          setAuthPrompt({ retry: baseInput, host: targetHost })
        } else if (failed.code === 'conflict') {
          conflictFound = { files: failed.conflictFiles, kind: failed.conflictKind }
        }
      }
    })
    if (result) {
      setAuthPrompt(null)
      ui.toast.success(summarizeGitMessage(result.summary, 140) || '拉取完成')
      return 'ok'
    }
    if (conflictFound && mounted.current) {
      setMode('working-tree')
      if (autoResolveConflict) {
        const files = conflictFound.files?.length ? conflictFound.files : undefined
        ui.toast.info(`检测到合并冲突${files ? `（${files.length} 个文件）` : ''}，正在自动派发 Agent 智能解决…`)
        const latest = await api.status(dir).catch(() => null)
        if (latest?.ok && mounted.current) {
          latestStatus.current = latest.data
          setStatus(latest.data)
          const task = await run(() => api.dispatchAgent({
            dir,
            action: 'resolve-conflict',
            agentId: choice.agentId || undefined,
            files,
            conflictKind: conflictFound?.kind || 'merge'
          }), { label: '正在自动派发 Agent 智能解冲突…', expectedStatus: latest.data })
          if (task) { ui.toast.success(`已自动派发解冲突任务：${task.title}`); onOpenTask(task.taskId) }
        }
      }
    }
    return 'failed'
  }

  async function readPushTarget() {
    const fresh = await api.status(dir).catch(() => null)
    if (!fresh?.ok || !mounted.current) return
    const next = fresh.data
    if (!status || next.branch !== status.branch || next.detached || next.unborn || next.conflictKind ||
      next.ownership !== 'writable-main' || next.upstream !== status.upstream || next.remoteOrigin !== status.remoteOrigin ||
      sharedPathKey(next.repoDir) !== sharedPathKey(status.repoDir)) {
      ui.toast.error('拉取后分支、远端或工作区状态已变化，已停止自动推送。请刷新后核对。')
      void refresh()
      return
    }
    latestStatus.current = next
    setStatus(next)
    return next
  }

  async function sync(
    op: GitSyncInput['op'],
    retry?: GitSyncInput,
    options?: { allowInteractiveAuth?: boolean; ephemeralCredential?: GitSyncEphemeralCredential; allowAutoPull?: boolean; expectedStatus?: GitWorkbenchStatus }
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
        ephemeralCredential: options?.ephemeralCredential,
        expectedStatus: options?.expectedStatus
      })
      return
    }
    const allowAutoPull = options?.allowAutoPull !== false
    // 傻瓜式推送：已知远端领先时直接先拉取合并再推送，无需用户手动点 Fetch / Pull
    if (op === 'push' && !retry && allowAutoPull && (latestStatus.current?.behind ?? 0) > 0) {
      ui.toast.info('检测到远端有新提交，先自动拉取合并后再推送…')
      const pulled = await pullAndMaybeResolve({ label: '远端有新提交，正在自动拉取合并…' })
      if (pulled !== 'ok' || !mounted.current) return
      const fresh = await readPushTarget()
      if (fresh) await sync('push', undefined, { ...options, allowAutoPull: false, expectedStatus: fresh })
      return
    }
    const opId = crypto.randomUUID()
    const snapshot = options?.expectedStatus ?? latestStatus.current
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
    const input: GitSyncInput = {
      ...baseInput,
      ...(options?.allowInteractiveAuth ? { allowInteractiveAuth: true } : {}),
      ...(options?.ephemeralCredential ? { ephemeralCredential: options.ephemeralCredential } : {})
    }
    const opLabel = op === 'fetch' ? '正在检查远端更新…' : '正在推送提交到远端…'
    let pushRejectedBehind = false
    const result = await run(() => api.sync(input), {
      readOnly: op === 'fetch',
      label: opLabel,
      opId,
      expectedStatus: options?.expectedStatus,
      onFailure: failed => {
        const targetHost = failed.authHost || latestStatus.current?.remoteOrigin || ''
        if (failed.code === 'auth-required' && targetHost && !options?.allowInteractiveAuth) {
          setAuthPrompt({ retry: baseInput, host: targetHost })
        } else if (op === 'push' && allowAutoPull && failed.code === 'git-failed' && PUSH_BEHIND_PATTERN.test(failed.error)) {
          pushRejectedBehind = true
        }
      }
    })
    if (op === 'fetch' && mounted.current) void refresh()
    if (result) {
      setAuthPrompt(null)
      ui.toast.success(summarizeGitMessage(result.summary, 140) || '同步完成')
      return
    }
    // 推送被远端拒绝（non-fast-forward / fetch first）时，自动拉取合并并重试推送一次
    if (pushRejectedBehind && mounted.current) {
      dismiss()
      ui.toast.info('远端有新提交，正在自动拉取合并并重新推送…')
      const pulled = await pullAndMaybeResolve({
        label: '远端有新提交，正在自动拉取合并…',
        allowInteractiveAuth: options?.allowInteractiveAuth,
        ephemeralCredential: options?.ephemeralCredential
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
  const pending = items.filter(item => item.needsMerge)
  const overviewRepos = useMemo(() => repos.map(repo => reviews && sharedPathKey(repo.repoDir) === sharedPathKey(repoDir)
    ? { ...repo, pendingIntegrationCount: pending.length, pendingIntegrationUnknown: false } : repo), [repos, reviews, repoDir, pending.length])
  const review = reviewId ? items.find(item => reviewKey(item) === reviewId)
    : location.focusTaskId || location.focusBranch ? items.find(item => (!location.focusTaskId || item.taskId === location.focusTaskId) &&
      (!location.focusBranch || item.branch === location.focusBranch)) || items.find(item => item.taskId === location.focusTaskId)
      : items.find(item => item.needsMerge) || items[0]
  function selectReview(item: GitIntegrationWorktreeItem) {
    if (compact) setNavigation(false)
    invalidateStash()
    setCompareState(null); setCompareFile(undefined); setBlameTarget(null); setMultiRepoOpen(false)
    setMode('integrations'); setReviewId(reviewKey(item)); setReviewFile(undefined)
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
  const reviewing = mode === 'integrations'
  const preferredFile = selected?.file ?? location.focusFile
  const workingFiles: WorkingFile[] = status ? [
    ...status.unstaged.map(entry => ({ file: entry.path, scope: 'unstaged' as const })),
    ...status.untracked.map(entry => ({ file: entry.path, scope: 'untracked' as const })),
    ...status.staged.map(entry => ({ file: entry.path, scope: 'staged' as const }))
  ] : []
  const working = selected && status?.conflictFiles.includes(selected.file) ? selected
    : workingFiles.find(entry => entry.file === preferredFile && entry.scope === selected?.scope)
    || workingFiles.find(entry => entry.file === preferredFile) || workingFiles[0]
  const file = review?.changedFiles.find(entry => entry.path === reviewFile)?.path || review?.changedFiles[0]?.path
  const request: GitUiDiffRequest | undefined = compareState
    ? compareFile
    : reviewing
      ? review?.sourceSha && review.targetSha && file ? { dir: repoDir, scope: 'range', file, baseRef: review.mergeBaseSha || review.targetSha, targetRef: review.sourceSha } : undefined
      : mode === 'log' ? logFile : working && { dir, ...working }
  const disabled = busy || status?.ownership !== 'writable-main'
  const toggle = () => setOutput(value => !value)
  const tabs = [
    ['log', '提交历史', undefined, '查看分支拓扑图、提交记录与历史文件差异'],
    ['working-tree', '工作区变更', status ? changeCount(status) : 0, '筛选待暂存与已暂存文件、编写说明并提交'],
    ['integrations', '集成分支审查', reviews ? pending.length : undefined, '数字仅统计提交历史尚未合入的任务分支。代码可能已通过其他提交同步。']
  ] as const

  return <div ref={shell} className="gw gw-shell" aria-label="Git 工作台" data-compact={compact}>
    <header className="gw-topbar">
      <div className="gw-group gw-repo-tools">
        <button className="gw-btn gw-btn-ghost" aria-label="仓库导航" title="显示或隐藏仓库导航" aria-expanded={showNavigation}
          onClick={() => { setMultiRepoOpen(false); setNavigation(!showNavigation) }}><PanelLeft size={16} /></button>
        <GitTooltip title="切换仓库" desc="选择要管理的本地 Git 项目目录">
          <select className="gw-select gw-repo-select" aria-label="选择仓库" title={dir} disabled={busy} value={dir} onChange={event => onRepo(event.target.value)}>
            {!repos.some(repo => repo.repoDir === dir) && <option value={dir}>{dir}</option>}
            {repos.map(repo => <option key={repo.repoDir} value={repo.repoDir} title={repo.repoDir}>{repo.name}{repos.some(other => other !== repo && other.name === repo.name) && ` · ${repo.repoDir}`}</option>)}
          </select>
        </GitTooltip>
        <GitTooltip title="添加本地仓库" desc="选择本机已有 Git 目录并常驻保存到列表">
          <button className="gw-btn gw-btn-ghost" aria-label="+ 添加仓库" disabled={busy} onClick={addRepo}>+<span className="gw-optional"> 添加仓库</span></button>
        </GitTooltip>
        <GitTooltip title="多仓库总览" desc="集中查看全部已知仓库的分支、改动、冲突与待合入状态，支持一键批量检查远端更新">
          <button type="button" className="gw-btn" aria-pressed={multiRepoOpen} disabled={busy} onClick={() => setMultiRepoOpen(value => !value)}>
            <LayoutGrid size={14} /><span>多仓总览</span>
          </button>
        </GitTooltip>
      </div>
      {status && <GitTooltip title={`当前分支：${status.branch || status.headSha.slice(0, 8)}`} desc={`提交 ${status.headSha.slice(0, 8)} · ↑ 表示本地待推送提交数，↓ 表示远端待拉取提交数`}>
        <span className="gw-branch-pill">
          <GitBranch size={14} />
          <span className="gw-clip">{status.branch || status.headSha.slice(0, 8)}</span>
          <span className="gw-sync-tag">
            <span className="gw-sync-up">↑{status.ahead}</span>
            <span className="gw-sync-down">↓{status.behind}</span>
          </span>
        </span>
      </GitTooltip>}
      {!!pending.length && <GitTooltip title={`${pending.length} 个任务分支待合入`} desc={`目标 ${pending[0].targetBranch} 尚未包含这些提交。代码可能已另行同步，点击核对任务、文件与冲突。`}>
        <button type="button" className="gw-btn gw-review-link" onClick={() => selectReview(pending[0])}>
          <GitMerge size={14} />{pending.length} 待合入<ChevronRight size={13} />
        </button>
      </GitTooltip>}
      <div className="gw-sep" />
      <div className="gw-segmented" role="group" aria-label="远端同步">
        <GitTooltip title="拉取最新代码" desc={`一步拉取远端更新并自动合并到本地（当前策略：${PULL_STRATEGY_LABEL[pullMode]}）${autoResolveConflict ? ' · 已开启冲突自动派 Agent 解决' : ''}`}>
          <button className="gw-btn" disabled={disabled || !!status?.conflictKind} onClick={() => void sync('pull')}><ArrowDownToLine size={14} />拉取</button>
        </GitTooltip>
        <GitTooltip title="推送到远端" desc="把本地提交上传到远端；若远端有新提交，会自动先拉取合并再推送">
          <button className="gw-btn" disabled={disabled || status?.detached || status?.unborn} onClick={() => void sync('push')}><ArrowUpFromLine size={14} />{status && !status.upstream ? '首次推送' : '推送'}</button>
        </GitTooltip>
        <GitTooltip title="更多同步与冲突选项" desc="一键同步、仅检查远端更新（不改本地）、开关「遇冲突自动派 Agent 解决」及切换拉取方式">
          <button className="gw-btn gw-sync-more" aria-label="同步选项" disabled={busy || !status || status.ownership === 'not-a-repo'} onClick={event => open(event, [
            { label: '一键同步（先拉取再推送）', title: '一步拉取远端更新并推送本地提交', disabled: disabled || !!status?.conflictKind || status?.detached || status?.unborn, action: () => void smartSyncAll() },
            { label: '仅检查远端更新（不改本地代码）', title: '仅查询服务器有没有新提交并刷新 ↑↓ 计数，不改动你本地任何文件 (Fetch)', disabled: busy || !status || status.ownership === 'not-a-repo', action: () => void sync('fetch') },
            { divider: true },
            { label: `${autoResolveConflict ? '✓ ' : ''}遇冲突时自动派 Agent 智能解决`, title: '开启后，拉取或推送合并发生冲突时会自动派发 Agent 智能处理', ai: true, action: () => updateAutoResolve(!autoResolveConflict) },
            { divider: true },
            { label: `${pullMode === 'merge' ? '● ' : '○ '}拉取方式：智能合并（推荐）`, title: '能快进就快进，有分叉时自动合并，避免误报无法快进', action: () => updatePullMode('merge') },
            { label: `${pullMode === 'rebase' ? '● ' : '○ '}拉取方式：变基更新（线性历史）`, title: '将本地提交重放到远端最新提交之后 (Rebase)', action: () => updatePullMode('rebase') },
            { label: `${pullMode === 'ff-only' ? '● ' : '○ '}拉取方式：仅快进（分叉时中止）`, title: '仅当本地未分叉时更新，分叉时报错中止 (ff-only)', action: () => updatePullMode('ff-only') }
          ])}>{autoResolveConflict && <span className="gw-auto-resolve-badge" aria-label="已开启自动解冲突" />}<ChevronDown size={14} /></button>
        </GitTooltip>
      </div>
      <div className="gw-sep" />
      <div className="gw-group gw-branch-tools">
        <GitTooltip title="新建分支" desc="基于当前提交创建一个新的本地分支">
          <button className="gw-btn" disabled={disabled} onClick={() => commands.createBranch()}>+ 新建分支</button>
        </GitTooltip>
        <GitTooltip title="贮藏 (Stash)" desc="把当前未提交的改动临时存起来，切分支或拉代码后再恢复">
          <button className="gw-btn" disabled={disabled} onClick={event => open(event, [
            { label: '保存贮藏…', title: '将当前工作区与暂存区改动保存到贮藏栈', action: () => commands.open('stash') }, { divider: true },
            { label: '应用最新贮藏', title: '将最近一条贮藏应用回工作区并保留记录', disabled: !refs.stashes.length, action: () => void commands.stash('apply', 'stash@{0}', refs.stashes[0]?.sha) },
            { label: '弹出最新贮藏', title: '将最近一条贮藏应用回工作区并删除该记录', disabled: !refs.stashes.length, action: () => void commands.stash('pop', 'stash@{0}', refs.stashes[0]?.sha) }
          ])}>贮藏 ▾</button>
        </GitTooltip>
      </div>
      <div className="gw-spacer" />
      <div className="gw-group gw-utility-tools">
        <GitTooltip title="凭据密码库" desc="使用系统加密管理各 Git 服务器的账号与访问令牌，拉取/推送免重复输入">
          <button className="gw-btn gw-btn-ghost" disabled={busy} onClick={() => setVaultOpen(true)}><KeyRound size={14} />凭据</button>
        </GitTooltip>
        <GitTooltip title="刷新仓库状态" desc="重新扫描工作区文件变更、分支列表与提交历史">
          <button className="gw-btn gw-btn-ghost" disabled={busy} onClick={() => { void refresh().then(ok => { if (ok) dismiss() }); refreshRepos() }}><RefreshCw size={14} />刷新</button>
        </GitTooltip>
        <GitTooltip title="命令日志 (Output)" desc="展开或收起后台执行过的 Git 命令与完整输出，便于排查问题">
          <button className="gw-btn gw-btn-ghost" aria-expanded={output} onClick={toggle}>
            {entries[0]?.ok === false && <span className="gw-dot-err" aria-label="最近命令失败" />}<Terminal size={14} />命令日志
          </button>
        </GitTooltip>
      </div>
    </header>
    {activeOp && <OperationProgressBar activeOp={activeOp} onOutput={() => setOutput(true)}
      onCancel={activeOp.opId ? () => void cancel(api, activeOp.opId!) : undefined} />}
    {failure && <ErrorBanner failure={failure} dismiss={dismiss} onOutput={() => setOutput(true)}
      onAuthLogin={busy || !status || !(failure.authHost || status.remoteOrigin) || (failure.sync?.op !== 'fetch' && disabled) ? undefined : input => {
        setAuthPrompt({ retry: input, host: failure.authHost || status.remoteOrigin || '' })
      }} />}
    {status && <Protection status={status} />}
    <div className="gw-body">
      {showNavigation && <GitRepoSidebar width={sidebar.size} status={status} items={items} active={reviewing && !compareState && !multiRepoOpen ? review : undefined}
        onReview={selectReview}
        onCompareWithCurrent={targetRef => openCompare(status?.branch || status?.headSha, targetRef)}
        actions={actions} commands={commands} refs={refs} />}
      {showNavigation && <div {...sidebar.splitter} />}
      <main className="gw-workspace">
        <div className="gw-modebar">
          <div className="gw-tabs">
            {tabs.map(([key, title, count, desc]) => <GitTooltip key={key} title={title} desc={desc}>
              <button className={`gw-tab${!multiRepoOpen && !compareState && mode === key ? ' active' : ''}`}
                aria-pressed={!multiRepoOpen && !compareState && mode === key}
                onClick={() => { invalidateStash(); setCompareState(null); setCompareFile(undefined); setMultiRepoOpen(false); setBlameTarget(null); setMode(key) }}>{title}{count !== undefined && <span className="badge">{count}</span>}</button>
            </GitTooltip>)}
          </div>
          <GitTooltip title="对比分支或提交" desc="任意对比两个分支、标签或提交哈希之间的全部文件改动，并可让 Agent 一键总结">
            <button type="button" className="gw-btn gw-btn-sm" aria-pressed={!!compareState && !multiRepoOpen}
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
            if (pending.length) selectReview(pending[0])
            else { setMultiRepoOpen(false); setCompareState(null); setBlameTarget(null); invalidateStash(); setReviewId(''); setMode('integrations') }
            void refresh()
          }}
          onAddRepo={addRepo}
          onClose={() => setMultiRepoOpen(false)}
          onReposUpdated={() => { refreshRepos(); void refresh() }}
        /> : status ? <>
          <ConflictBanner status={status} actions={actions} onPreview={workingTree}
            autoResolveConflict={autoResolveConflict} onToggleAutoResolve={updateAutoResolve} />
          <div className="gw-content">
            <section className="gw-upper" style={{ height: `${upper.size}%` }}>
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
                {mode === 'log' && <LogGraphPane status={status} actions={actions} branches={refs.localBranches}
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
                {reviewing && <IntegrationReviewPane key={review && `${reviewKey(review)}:${review.sourceSha}:${review.targetSha}:${reviews?.mainDirty}`}
                  status={status} actions={actions} item={review} mainDirty={!!reviews?.mainDirty} file={file}
                  items={items} checking={checking} failed={!!reviewError} onReview={selectReview}
                  onCompare={item => openCompare(item.targetSha, item.sourceSha, 'two-dot')}
                  onSelect={path => { invalidateStash(); setBlameTarget(null); setReviewFile(path) }} onWorkingTree={workingTree} />}
              </>}
            </section>
            <div {...upper.splitter} />
            {blameTarget ? <GitBlameView
              api={api}
              dir={dir}
              file={blameTarget.file}
              refSha={blameTarget.refSha}
              refLabel={blameTarget.refLabel}
              onClose={() => setBlameTarget(null)}
              onJumpCommit={jumpToCommit}
              onFileHistory={fileHistory}
            /> : stashDiff ? <GitDiffViewer data={stashDiff} /> : <Preview actions={actions} request={request} revision={status} onOpenBlame={openBlame} />}
          </div>
        </> : <div className="gw-empty" role="status">{error || '正在读取仓库…'} {error && <button onClick={() => void refresh()}>重试</button>}</div>}
      </main>
    </div>
    <GitOutputDrawer entries={entries} open={output} onToggle={toggle} onBackups={() => void openBackups()} />
    {authPrompt && <GitCredentialLoginDialog
      op={authPrompt.retry.op}
      initialHost={authPrompt.host}
      api={api}
      onClose={() => setAuthPrompt(null)}
      onRetrySaved={() => {
        const retry = authPrompt.retry
        setAuthPrompt(null)
        void sync(retry.op, retry)
      }}
      onRetryEphemeral={credential => {
        const retry = authPrompt.retry
        setAuthPrompt(null)
        void sync(retry.op, retry, { ephemeralCredential: credential })
      }}
      onFallbackSystemAuth={() => {
        const retry = authPrompt.retry
        setAuthPrompt(null)
        void sync(retry.op, retry, { allowInteractiveAuth: true })
      }}
    />}
    {vaultOpen && <GitCredentialVaultDialog defaultHost={status?.remoteOrigin || ''} api={api} onClose={() => setVaultOpen(false)} />}
    {menu}{commands.dialog}
  </div>
}
