import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowDownToLine, ArrowUpFromLine, CloudDownload, GitBranch, RefreshCw, Terminal } from 'lucide-react'
import type { GitIntegrationWorktreeItem, GitIntegrationsData, GitOpenTarget, GitOutputEntry, GitPullMode,
  GitRepoSummaryItem, GitSyncInput, GitUiBridge, GitUiDiffData, GitUiDiffRequest, GitWorkbenchStatus } from '../../../../shared/git-ui'
import type { Task } from '../../../../shared/types'
import { sharedPathKey } from '../../../../shared/path-key'
import { bridge, getGitUiBridge, gitUiUnsupported, subscribeAgentsUpdated, type AgentInfo } from '../../api'
import { ui } from '../../ui/interaction-center'
import { cancel, expectedRevision, Protection, sameRevision, showError, type GitActions } from './controls'
import { ConflictBanner } from './ConflictBanner'
import { GitDiffViewer } from './GitDiffViewer'
import { GitOutputDrawer } from './GitOutputDrawer'
import { GitRepoSidebar, reviewKey, useRepoRefs } from './GitRepoSidebar'
import { LogGraphPane } from './LogGraphPane'
import { useGitMenu } from './GitContextMenu'
import { useRepoCommands } from './useRepoCommands'
import { useGitFeedback, type GitErrorNotice } from './useGitFeedback'
import { copyGitText } from './gitFileActions'
import { useSplitSize } from './useSplitSizes'
import { IntegrationReviewPane } from './IntegrationReviewPane'
import { WorkingTreePane, type WorkingFile } from './WorkingTreePane'

interface Props {
  onAddWorkspace?: (dir: string) => void
  recentWorkspaces: string[]
  tasks: Task[]
  onOpenTask: (id: string) => void
}

const targetSequence = () => ui.getState().gitTargetSeq
const selectedRepoKey = 'agentdeck:git-workbench:selected-repo'
const addedReposKey = 'agentdeck:git-workbench:added-repos'
const repoModes = new Map<string, NonNullable<GitOpenTarget['mode']>>()
let lastConsumedTargetSeq = 0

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

function ErrorBanner({ failure, dismiss, onOutput, retry }: {
  failure: GitErrorNotice; dismiss: () => void; onOutput?: () => void; retry?: (input: GitSyncInput) => void
}) {
  const { operation, code, error, sync } = failure
  const auth = code === 'auth-required'
  return <div className="gw-error-banner" role="alert">
    <div className="gw-error-banner-body">
      <div className="gw-error-banner-head">
        <span>✕ {operation} 失败</span><span className="gw-error-code">{code}</span>
        {auth && <span className="gw-auth-hint">Git 凭据管理器中尚未保存该远端凭据（SmartGit 密码库不共享），或当前未连接内网</span>}
      </div>
      <div className="gw-error-banner-text">{error}</div>
    </div>
    <div className="gw-error-banner-acts">
      {auth && sync && <button className="gw-btn gw-btn-sm gw-btn-primary" disabled={!retry} onClick={() => retry?.(sync)}>🔑 凭据弹窗登录并重试</button>}
      <button className="gw-btn gw-btn-sm" onClick={() => void copyGitText(`${code}\n${error}`, '错误')}>复制错误</button>
      {onOutput && <button className="gw-btn gw-btn-sm" onClick={onOutput}>查看 Output</button>}
      <button className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="关闭错误" onClick={dismiss}>×</button>
    </div>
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
      if (!result.ok) { setListHint(result.error); ui.toast.error(result.error); return }
      const list = result.data.filter(repo => repo.isRepo)
      setRepos(list)
      setListHint('暂无 Git 仓库，请先在工作区选择项目')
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
    <div className="gw-empty" role="status">{listHint} <button className="btn" onClick={addRepo}>+ 添加</button> <button className="btn" onClick={refreshRepos}>刷新</button></div>
  </div>
  return <Repository key={location.dir} api={api} location={location} repos={repos} refreshRepos={refreshRepos} reload={reload} addRepo={addRepo}
    failure={failure} dismiss={dismiss}
    onRepo={dir => setLocation({ dir })} onOpenTask={onOpenTask}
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

function Preview({ actions, request, revision }: { actions: GitActions; request?: GitUiDiffRequest; revision: GitWorkbenchStatus }) {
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
  const current = result?.key === key ? result : undefined
  return <GitDiffViewer data={current?.data} hint={current?.hint || (request && !current ? '正在读取差异…' : undefined)}
    canApplyHunk={!!request && revision.ownership === 'writable-main' && !revision.conflictFiles.includes(request.file) && typeof api.applyHunk === 'function'}
    hunkBusy={actions.busy || current?.revision !== revision} onApplyHunk={async (action, hunkIndex, expectedHunkHeader, expectedHunkHash) => {
      if (!request) return
      const { dir, file, scope } = request
      if (scope !== 'staged' && scope !== 'unstaged') return
      if (action === 'discard' && !await actions.confirm('丢弃此块？', `${file}\n${expectedHunkHeader}\n仅恢复此改动块，操作无法撤销。`, '丢弃')) return
      await actions.run(() => api.applyHunk({ dir, file, scope, action, hunkIndex, expectedHunkHeader, expectedHunkHash, ...expectedRevision(revision) }))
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
  onRepo: (dir: string) => void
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
  const [mode, setMode] = useState(() => location.mode ?? repoModes.get(sharedPathKey(dir)))
  useLayoutEffect(() => {
    if (mode) repoModes.set(sharedPathKey(dir), mode)
  }, [dir, mode])
  const [pathFilter, setPathFilter] = useState<string>()
  const [logFile, setLogFile] = useState<GitUiDiffRequest>()
  const [stashDiff, setStashDiff] = useState<GitUiDiffData>()
  const stashPreviewSeq = useRef(0)
  function invalidateStash() {
    setStashDiff(undefined)
    return ++stashPreviewSeq.current
  }
  const refs = useRepoRefs(api, status)
  const sidebar = useSplitSize('sidebar')
  const upper = useSplitSize('upper')
  const { open, menu } = useGitMenu()
  const latestStatus = useRef(status)
  latestStatus.current = status
  const [selected, setSelected] = useState<WorkingFile>()
  const [reviewId, setReviewId] = useState('')
  const [reviewFile, setReviewFile] = useState(location.focusFile)
  const [pullMode, setPullMode] = useState<GitPullMode>('ff-only')
  const [output, setOutput] = useState(false)
  const [syncId, setSyncId] = useState('')
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const mounted = useRef(false)
  const sequence = useRef(0)
  const lastRefresh = useRef(0)
  const repoDir = status?.repoDir || dir
  const entries = useOutput(api, repoDir)

  const refresh = useCallback(async () => {
    const id = ++sequence.current
    lastRefresh.current = Date.now()
    try {
      const snapshot = await api.status(dir)
      if (id !== sequence.current) return
      if (!snapshot.ok) { setStatus(undefined); setReviews(undefined); setError(snapshot.error); return }
      setError(''); setStatus(snapshot.data)
      setMode(previous => previous ?? (changeCount(snapshot.data) ? 'working-tree' : 'log'))
      const list = await api.integrations(snapshot.data.repoDir).catch(reason => ({ ok: false as const, error: String(reason) }))
      if (id !== sequence.current) return
      setReviews(list.ok ? list.data : undefined)
      setReviewError(list.ok ? '' : list.error)
      return list.ok
    } catch (reason) {
      if (id === sequence.current) { setError(String(reason)); setStatus(undefined); setReviews(undefined) }
    }
  }, [api, dir])

  useEffect(() => {
    mounted.current = true
    void refresh()
    const focus = () => { if (Date.now() - lastRefresh.current >= 3000) void refresh() }
    window.addEventListener('focus', focus)
    return () => { mounted.current = false; sequence.current++; stashPreviewSeq.current++; window.removeEventListener('focus', focus) }
  }, [refresh])
  useEffect(() => api.onChanged(event => {
    if (!running.current && sharedPathKey(event.repoDir) === sharedPathKey(repoDir)) void refresh()
  }), [api, repoDir, refresh])

  const run: GitActions['run'] = async (call, { readOnly, onFailure } = {}) => {
    const current = latestStatus.current
    if (!mounted.current || running.current || !current || current.ownership === 'not-a-repo') return
    if (!readOnly && current.ownership !== 'writable-main') return
    if (!readOnly && (!status || !sameRevision(current, status))) { ui.toast.error('当前分支或提交已变化，请重新操作'); return }
    if (!readOnly) invalidateStash()
    running.current = true; setBusy(true)
    try {
      const result = await call()
      if (!mounted.current) return
      if (result.ok) return result.data
      onFailure?.(result)
      if (result.code === 'cancelled') ui.toast.info('操作已取消')
      else ui.toast.error(result.error)
    } catch (reason) { if (mounted.current) showError(reason) }
    finally {
      running.current = false
      if (mounted.current) { setBusy(false); if (!readOnly) void refresh() }
    }
  }
  const dispatch: GitActions['dispatch'] = async input => {
    const readOnly = input.action === 'review-changes' || input.action === 'explain-commit'
    const task = await run(() => api.dispatchAgent({ ...input, dir, agentId: choice.agentId || undefined }), { readOnly })
    if (task) { ui.toast.success(`已派发：${task.title}`); onOpenTask(task.taskId) }
  }
  const commands = useRepoCommands(status, api, run, latestStatus, invalidateStash, (id, data, error) => {
    if (!mounted.current || id !== stashPreviewSeq.current) return
    if (data?.diff) setStashDiff(data.diff)
    else if (data) ui.toast.info(data.summary || '暂无贮藏差异')
    else showError(error)
  })
  const actions: GitActions = { ...commands, api, busy, choice, run, dispatch, onOpenTask }

  async function sync(op: GitSyncInput['op'], retry?: GitSyncInput) {
    const strategy = retry?.pullMode ?? pullMode
    if (op === 'pull' && !await commands.confirmIfActive('拉取远端改动？', `Pull (${strategy}) 将更新当前分支和工作区。`, '拉取')) return
    const opId = crypto.randomUUID()
    setSyncId(opId)
    const snapshot = latestStatus.current
    const writeGuard = op === 'fetch' || !snapshot ? {} : {
      expectedHeadSha: snapshot.headSha,
      expectedBranch: snapshot.detached ? '' : snapshot.branch
    }
    const input: GitSyncInput = retry ? { ...retry, opId, allowInteractiveAuth: true }
      : { dir, op, opId, ...writeGuard, ...(op === 'pull' ? { pullMode } : {}), ...(op === 'push' ? { setUpstream: !snapshot?.upstream } : {}) }
    const result = await run(() => api.sync(input), { readOnly: op === 'fetch' })
    setSyncId('')
    if (op === 'fetch' && mounted.current) void refresh()
    if (result) ui.toast.success(result.summary)
  }
  async function openBackups() {
    try {
      const result = await api.openBackupsDir(repoDir)
      if (!result.ok) ui.toast.error(result.error)
    } catch (reason) { showError(reason) }
  }

  const items = reviews?.items ?? []
  const review = reviewId ? items.find(item => reviewKey(item) === reviewId)
    : location.focusTaskId || location.focusBranch ? items.find(item => (!location.focusTaskId || item.taskId === location.focusTaskId) &&
      (!location.focusBranch || item.branch === location.focusBranch)) || items.find(item => item.taskId === location.focusTaskId)
      : items.find(item => item.needsMerge) || items[0]
  function selectReview(item: GitIntegrationWorktreeItem) {
    invalidateStash()
    setMode('integrations'); setReviewId(reviewKey(item)); setReviewFile(undefined)
  }
  function fileHistory(path: string) {
    invalidateStash()
    if (path !== pathFilter) setLogFile(undefined)
    setPathFilter(path)
    setMode('log')
  }
  function workingTree(file?: string) {
    invalidateStash()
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
  const request: GitUiDiffRequest | undefined = reviewing
    ? review?.sourceSha && review.targetSha && file ? { dir: repoDir, scope: 'range', file, baseRef: review.targetSha, targetRef: review.sourceSha } : undefined
    : mode === 'log' ? logFile : working && { dir, ...working }
  const disabled = busy || status?.ownership !== 'writable-main'
  const toggle = () => setOutput(value => !value)
  const tabs = [
    ['log', '提交图谱 (Log Graph)', undefined],
    ['working-tree', '工作区变更', status ? changeCount(status) : 0],
    ['integrations', '集成分支审查', items.length]
  ] as const
  return <div className="gw gw-shell" aria-label="Git 工作台">
    <header className="gw-topbar">
      <div className="gw-group">
        <select className="gw-select gw-repo-select" aria-label="选择仓库" title={dir} value={dir} onChange={event => onRepo(event.target.value)}>
          {!repos.some(repo => repo.repoDir === dir) && <option value={dir}>{dir}</option>}
          {repos.map(repo => <option key={repo.repoDir} value={repo.repoDir} title={repo.repoDir}>{repo.name}{repo.branch && ` (${repo.branch})`}</option>)}
        </select>
        <button className="gw-btn" title="添加本地 Git 仓库" onClick={addRepo}>+ 添加</button>
      </div>
      {status && <span className="gw-branch-pill" title={`${status.branch} · ${status.headSha}`}><GitBranch size={14} /><span className="gw-clip">{status.branch || status.headSha.slice(0, 8)}</span><span className="gw-sync-tag">↑{status.ahead} ↓{status.behind}</span></span>}
      <div className="gw-sep" />
      <div className="gw-segmented" role="group" aria-label="远端同步">
        <button className="gw-btn" disabled={busy || !status || status.ownership === 'not-a-repo'} onClick={() => void sync('fetch')}><CloudDownload size={14} />Fetch</button>
        <button className="gw-btn" disabled={disabled || !!status?.conflictKind} onClick={() => void sync('pull')}><ArrowDownToLine size={14} />Pull</button>
        <select className="gw-select" aria-label="Pull 策略" disabled={disabled} value={pullMode} onChange={event => setPullMode(event.target.value as GitPullMode)}>
          <option>ff-only</option><option>merge</option><option>rebase</option>
        </select>
        <button className="gw-btn" disabled={disabled || status?.detached || status?.unborn} onClick={() => void sync('push')}><ArrowUpFromLine size={14} />Push{status && !status.upstream && ' -u'}</button>
        {syncId && <button className="gw-btn" onClick={() => void cancel(api, syncId)}>取消</button>}
      </div>
      <div className="gw-sep" />
      <div className="gw-group">
        <button className="gw-btn" disabled={disabled} onClick={() => commands.createBranch()}>+ 分支</button>
        <button className="gw-btn" disabled={disabled} onClick={event => open(event, [
          { label: '保存贮藏…', action: () => commands.open('stash') }, { divider: true },
          { label: '应用最新贮藏 (Apply)', disabled: !refs.stashes.length, action: () => void commands.stash('apply', 'stash@{0}', refs.stashes[0]?.sha) },
          { label: '弹出最新贮藏 (Pop)', disabled: !refs.stashes.length, action: () => void commands.stash('pop', 'stash@{0}', refs.stashes[0]?.sha) }
        ])}>📦 Stash ▾</button>
      </div>
      <div className="gw-spacer" />
      <div className="gw-group">
        <button className="gw-btn gw-btn-ghost" title="刷新" onClick={() => { void refresh().then(ok => { if (ok) dismiss() }); refreshRepos() }}><RefreshCw size={14} />刷新</button>
        <button className="gw-btn gw-btn-ghost" title="Output" aria-expanded={output} onClick={toggle}>
          {entries[0]?.ok === false && <span className="gw-dot-err" aria-label="最近命令失败" />}<Terminal size={14} />Output
        </button>
      </div>
    </header>
    {failure && <ErrorBanner failure={failure} dismiss={dismiss} onOutput={() => setOutput(true)}
      retry={busy || !status || (failure.sync?.op !== 'fetch' && disabled) ? undefined : input => void sync(input.op, input)} />}
    {status && <Protection status={status} />}
    <div className="gw-body">
      <GitRepoSidebar width={sidebar.size} status={status} items={items} active={reviewing ? review : undefined}
        onReview={selectReview} actions={actions} commands={commands} refs={refs} />
      <div {...sidebar.splitter} />
      <main className="gw-workspace">
        <div className="gw-modebar">
          <div className="gw-tabs">
            {tabs.map(([key, title, count]) => <button key={key} className={`gw-tab${mode === key ? ' active' : ''}`} aria-pressed={mode === key}
              onClick={() => { invalidateStash(); setMode(key) }}>{title}{count !== undefined && <span className="badge">{count}</span>}</button>)}
          </div>
          <span className="gw-spacer" /><span className="gw-faint gw-clip">提示：支持 Ctrl/Shift 多选文件 · 右键快捷菜单 · 拖动分割线调大小</span>
        </div>
        {reviewError && <div className="gw-notice">{reviewError}</div>}
        {status ? <>
          <ConflictBanner status={status} actions={actions} onPreview={workingTree} />
          <div className="gw-content">
            <section className="gw-upper" style={{ height: `${upper.size}%` }}>
              {mode === 'log' && <LogGraphPane status={status} actions={actions} branches={refs.localBranches}
                pathFilter={pathFilter} onFileHistory={fileHistory} onClearPathFilter={() => { invalidateStash(); setPathFilter(undefined) }}
                reload={reload} onSelect={invalidateStash} onPreview={setLogFile} />}
              <div className="gw-working" hidden={mode !== 'working-tree'}>
                <WorkingTreePane status={status} actions={actions} selected={working} onFileHistory={fileHistory} onSelect={input => { invalidateStash(); setSelected(input) }} />
              </div>
              {reviewing && <IntegrationReviewPane key={review && `${reviewKey(review)}:${review.sourceSha}:${review.targetSha}:${reviews?.mainDirty}`}
                status={status} actions={actions} item={review} mainDirty={!!reviews?.mainDirty} file={file}
                onSelect={path => { invalidateStash(); setReviewFile(path) }} onWorkingTree={workingTree} />}
            </section>
            <div {...upper.splitter} />
            {stashDiff ? <GitDiffViewer data={stashDiff} /> : <Preview actions={actions} request={request} revision={status} />}
          </div>
        </> : <div className="gw-empty" role="status">{error || '正在读取仓库…'}</div>}
      </main>
    </div>
    <GitOutputDrawer entries={entries} open={output} onToggle={toggle} onBackups={() => void openBackups()} />
    {menu}{commands.dialog}
  </div>
}
