import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowDownToLine, ArrowUpFromLine, CloudDownload, GitBranch, RefreshCw, Terminal } from 'lucide-react'
import type { GitIntegrationWorktreeItem, GitIntegrationsData, GitOpenTarget, GitOutputEntry, GitPullMode,
  GitRepoSummaryItem, GitSyncInput, GitUiBridge, GitUiDiffData, GitUiDiffRequest, GitWorkbenchStatus } from '../../../../shared/git-ui'
import type { Task } from '../../../../shared/types'
import { sharedPathKey } from '../../../../shared/path-key'
import { bridge, getGitUiBridge, gitUiUnsupported, subscribeAgentsUpdated, type AgentInfo } from '../../api'
import { ui } from '../../ui/interaction-center'
import { cancel, showError, type GitActions } from './controls'
import { ConflictBanner } from './ConflictBanner'
import { GitDiffViewer } from './GitDiffViewer'
import { GitOutputDrawer } from './GitOutputDrawer'
import { GitRepoSidebar, reviewKey } from './GitRepoSidebar'
import { IntegrationReviewPane } from './IntegrationReviewPane'
import { WorkingTreePane, type WorkingFile } from './WorkingTreePane'

interface Props {
  recentWorkspaces: string[]
  tasks: Task[]
  onOpenTask: (id: string) => void
}

const targetSequence = () => ui.getState().gitTargetSeq

export function GitWorkbenchView(props: Props) {
  const sequence = useSyncExternalStore(ui.subscribe, targetSequence, targetSequence)
  const api = getGitUiBridge()
  if (!api) {
    const result = gitUiUnsupported()
    return <div className="gw-empty" role="status">{!result.ok && result.error}</div>
  }
  return <Workbench key={sequence} {...props} api={api} target={ui.getState().gitTarget} />
}
export default GitWorkbenchView

function Workbench({ recentWorkspaces, tasks, onOpenTask, api, target }: Props & { api: GitUiBridge; target: GitOpenTarget | null }) {
  const [repos, setRepos] = useState<GitRepoSummaryItem[]>([])
  const [listHint, setListHint] = useState('正在查找仓库…')
  const [reload, setReload] = useState(0)
  const [location, setLocation] = useState<GitOpenTarget | null>(target)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentId, setAgentId] = useState('')
  const candidates = useMemo(() => {
    const dirs = new Map<string, string>()
    for (const dir of [...recentWorkspaces, ...tasks.map(task => task.worktree?.repoDir || task.workdir)]) {
      if (dir) dirs.set(sharedPathKey(dir), dir)
      if (dirs.size >= 200) break
    }
    return JSON.stringify([...dirs.values()])
  }, [recentWorkspaces, tasks])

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
  if (!location) return <div className="gw-empty" role="status">{listHint} <button className="btn" onClick={refreshRepos}>刷新</button></div>
  return <Repository key={location.dir} api={api} location={location} repos={repos} refreshRepos={refreshRepos}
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

function Preview({ api, request, revision }: { api: GitUiBridge; request?: GitUiDiffRequest; revision?: GitWorkbenchStatus }) {
  const [result, setResult] = useState<{ key: string; data?: GitUiDiffData; hint?: string }>()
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
      if (id === sequence.current) setResult(value.ok ? { key, data: value.data } : { key, hint: value.error })
    }).catch(error => { if (id === sequence.current) setResult({ key, hint: String(error) }) })
    return () => { sequence.current++ }
  }, [api, key, revision])
  const current = result?.key === key ? result : undefined
  return <GitDiffViewer data={current?.data} hint={current?.hint || (request && !current ? '正在读取差异…' : undefined)} />
}

interface RepositoryProps {
  api: GitUiBridge
  location: GitOpenTarget
  repos: GitRepoSummaryItem[]
  choice: GitActions['choice']
  onRepo: (dir: string) => void
  onOpenTask: (id: string) => void
  refreshRepos: () => void
}

function Repository({ api, location, repos, choice, onRepo, onOpenTask, refreshRepos }: RepositoryProps) {
  const { dir } = location
  const [status, setStatus] = useState<GitWorkbenchStatus>()
  const [reviews, setReviews] = useState<GitIntegrationsData>()
  const [error, setError] = useState('')
  const [reviewError, setReviewError] = useState('')
  const [mode, setMode] = useState(location.mode || 'working-tree')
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
      const list = await api.integrations(snapshot.data.repoDir).catch(reason => ({ ok: false as const, error: String(reason) }))
      if (id !== sequence.current) return
      setReviews(list.ok ? list.data : undefined)
      setReviewError(list.ok ? '' : list.error)
    } catch (reason) {
      if (id === sequence.current) { setError(String(reason)); setStatus(undefined); setReviews(undefined) }
    }
  }, [api, dir])

  useEffect(() => {
    mounted.current = true
    void refresh()
    const focus = () => { if (Date.now() - lastRefresh.current >= 3000) void refresh() }
    window.addEventListener('focus', focus)
    return () => { mounted.current = false; sequence.current++; window.removeEventListener('focus', focus) }
  }, [refresh])
  useEffect(() => api.onChanged(event => {
    if (!running.current && sharedPathKey(event.repoDir) === sharedPathKey(repoDir)) void refresh()
  }), [api, repoDir, refresh])

  const run: GitActions['run'] = async (call, onFailure) => {
    if (!mounted.current || running.current || status?.ownership !== 'writable-main') return
    running.current = true; setBusy(true)
    try {
      const result = await call()
      if (!mounted.current) return
      if (result.ok) return result.data
      onFailure?.(result)
      if (result.code === 'cancelled') ui.toast.info('操作已取消')
      else ui.toast.error(`${result.error}${result.backupPath ? ` · 补丁备份：${result.backupPath}` : ''}`)
    } catch (reason) { if (mounted.current) showError(reason) }
    finally {
      running.current = false
      if (mounted.current) { setBusy(false); void refresh() }
    }
  }
  const dispatch: GitActions['dispatch'] = async input => {
    const task = await run(() => api.dispatchAgent({ ...input, dir, agentId: choice.agentId || undefined }))
    if (task) { ui.toast.success(`已派发：${task.title}`); onOpenTask(task.taskId) }
  }
  const actions = { api, busy, choice, run, dispatch, onOpenTask }

  async function sync(op: GitSyncInput['op']) {
    const opId = crypto.randomUUID()
    setSyncId(opId)
    const result = await run(() => api.sync({ dir, op, opId, ...(op === 'pull' ? { pullMode } : {}),
      ...(op === 'push' ? { setUpstream: !status?.upstream } : {}) }))
    setSyncId('')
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
    setMode('integrations'); setReviewId(reviewKey(item)); setReviewFile(undefined)
  }
  function workingTree(file?: string) {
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
    : working && { dir, ...working }
  const disabled = busy || status?.ownership !== 'writable-main'
  const toggle = () => setOutput(value => !value)
  return <div className="gw" aria-label="Git 工作台">
    <header className="gw-toolbar gw-row gw-wrap">
      <select aria-label="选择仓库" title={dir} value={dir} onChange={event => onRepo(event.target.value)}>
        {!repos.some(repo => repo.repoDir === dir) && <option value={dir}>{dir}</option>}
        {repos.map(repo => <option key={repo.repoDir} value={repo.repoDir} title={repo.repoDir}>{repo.name}</option>)}
      </select>
      {status && <span className="gw-row gw-head" title={`${status.branch} · ${status.headSha}`}><GitBranch size={15} /><strong className="gw-clip">{status.branch || status.headSha.slice(0, 8)}</strong><span className="gw-badge">↑{status.ahead} ↓{status.behind}</span></span>}
      <button className="gw-end" disabled={disabled} onClick={() => void sync('fetch')}><CloudDownload size={14} />Fetch</button>
      <div className="gw-row"><button disabled={disabled || !!status?.conflictKind} onClick={() => void sync('pull')}><ArrowDownToLine size={14} />Pull</button>
        <select aria-label="Pull 策略" disabled={disabled} value={pullMode} onChange={event => setPullMode(event.target.value as GitPullMode)}>
          <option>ff-only</option><option>merge</option><option>rebase</option>
        </select>
      </div>
      <button disabled={disabled || status?.detached || status?.unborn} onClick={() => void sync('push')}><ArrowUpFromLine size={14} />Push{status && !status.upstream && ' -u'}</button>
      {syncId && <button onClick={() => void cancel(api, syncId)}>取消</button>}
      <button title="刷新" aria-label="刷新" onClick={() => { void refresh(); refreshRepos() }}><RefreshCw size={15} /></button>
      <button title="Output" aria-expanded={output} onClick={toggle}><Terminal size={15} /></button>
    </header>
    <div className="gw-body">
      <GitRepoSidebar repos={repos} status={status} items={items} active={reviewing ? review : undefined} onReview={selectReview} onRepo={onRepo} />
      <div className="gw-main">
        <div className="gw-row gw-tabs">
          <button aria-pressed={!reviewing} onClick={() => setMode('working-tree')}>工作区变更</button>
          <button aria-pressed={reviewing} onClick={() => setMode('integrations')}>集成分支审查 <span className="gw-count">{items.length}</span></button>
        </div>
        {reviewError && <div className="gw-notice">{reviewError}</div>}
        {status ? <>
          <ConflictBanner status={status} actions={actions} onPreview={workingTree} />
          <div className="gw-upper">
            <div className="gw-workspace" hidden={reviewing}>
              <WorkingTreePane status={status} actions={actions} selected={working} onSelect={setSelected} />
            </div>
            {reviewing && <IntegrationReviewPane key={review && `${reviewKey(review)}:${review.sourceSha}:${review.targetSha}:${reviews?.mainDirty}`}
              status={status} actions={actions} item={review} mainDirty={!!reviews?.mainDirty} file={file} onSelect={setReviewFile} onWorkingTree={workingTree} />
            }
          </div>
          <Preview api={api} request={request} revision={status} />
        </> : <div className="gw-empty" role="status">{error || '正在读取仓库…'}</div>}
      </div>
    </div>
    <GitOutputDrawer entries={entries} open={output} onToggle={toggle} onBackups={() => void openBackups()} />
  </div>
}
