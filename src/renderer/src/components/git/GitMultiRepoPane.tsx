import { useEffect, useMemo, useRef, useState } from 'react'
import { FolderGit2, GitBranch, LoaderCircle, Plus, RefreshCw, X } from 'lucide-react'
import type {
  GitFetchAllItemResult, GitFetchAllProgressEvent, GitRepoSummaryItem, GitUiBridge
} from '../../../../shared/git-ui'
import { sharedPathKey } from '../../../../shared/path-key'
import { ui } from '../../ui/interaction-center'
import { cancel } from './controls'
import { GitTooltip } from './GitTooltip'
import { summarizeGitMessage } from './gitFileActions'

interface Props {
  repos: GitRepoSummaryItem[]
  currentDir: string
  api: GitUiBridge
  busy: boolean
  onSelectRepo: (dir: string) => void
  onAddRepo: () => void
  onClose: () => void
  onReposUpdated: () => void
}

type RepoFetchState =
  | { state: 'running' }
  | { state: 'done'; result: GitFetchAllItemResult }

export function GitMultiRepoPane({ repos, currentDir, api, busy, onSelectRepo, onAddRepo, onClose, onReposUpdated }: Props) {
  const [query, setQuery] = useState('')
  const [batchOpId, setBatchOpId] = useState('')
  const [progress, setProgress] = useState<{ completed: number; total: number }>({ completed: 0, total: 0 })
  const [itemStates, setItemStates] = useState<Record<string, RepoFetchState>>({})
  const [liveRepos, setLiveRepos] = useState<Record<string, GitRepoSummaryItem>>({})
  const [summary, setSummary] = useState<{ total: number; succeeded: number; failed: number; cancelled: number } | null>(null)
  const activeOpRef = useRef('')
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (activeOpRef.current) void api.cancelOp(activeOpRef.current).catch(() => {})
    }
  }, [api])

  useEffect(() => {
    if (typeof api.onFetchAllProgress !== 'function') return
    return api.onFetchAllProgress((event: GitFetchAllProgressEvent) => {
      if (!mounted.current || event.opId !== activeOpRef.current) return
      const key = sharedPathKey(event.repoDir)
      setProgress({ completed: event.completed, total: event.total })
      if (event.phase === 'started') {
        setItemStates(previous => ({ ...previous, [key]: { state: 'running' } }))
      } else if (event.result) {
        const res = event.result
        setItemStates(previous => ({ ...previous, [key]: { state: 'done', result: res } }))
        if (res.repo) setLiveRepos(previous => ({ ...previous, [key]: res.repo! }))
      }
    })
  }, [api])

  const mergedRepos = useMemo(() => repos.map(repo => liveRepos[sharedPathKey(repo.repoDir)] ?? repo), [repos, liveRepos])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return mergedRepos
    return mergedRepos.filter(repo =>
      repo.name.toLowerCase().includes(needle)
      || repo.repoDir.toLowerCase().includes(needle)
      || (repo.branch || '').toLowerCase().includes(needle)
    )
  }, [mergedRepos, query])

  const batchRunning = !!batchOpId

  async function runFetchAll() {
    if (batchRunning || busy || !repos.length || typeof api.fetchAll !== 'function') return
    const opId = crypto.randomUUID()
    activeOpRef.current = opId
    setBatchOpId(opId)
    setSummary(null)
    setItemStates({})
    setProgress({ completed: 0, total: repos.length })
    try {
      const result = await api.fetchAll({ dirs: repos.map(repo => repo.repoDir), concurrency: 3, opId })
      if (!mounted.current || activeOpRef.current !== opId) return
      if (result.ok) {
        const nextStates: Record<string, RepoFetchState> = {}
        const nextRepos: Record<string, GitRepoSummaryItem> = {}
        for (const item of result.data.results) {
          const key = sharedPathKey(item.repoDir)
          nextStates[key] = { state: 'done', result: item }
          if (item.repo) nextRepos[key] = item.repo
        }
        setItemStates(previous => ({ ...previous, ...nextStates }))
        setLiveRepos(previous => ({ ...previous, ...nextRepos }))
        setProgress({ completed: result.data.total, total: result.data.total })
        setSummary({
          total: result.data.total,
          succeeded: result.data.succeeded,
          failed: result.data.failed,
          cancelled: result.data.cancelled
        })
        if (result.data.cancelled > 0) {
          ui.toast.info(`批量检查已取消：成功 ${result.data.succeeded}，失败 ${result.data.failed}，已取消 ${result.data.cancelled}`)
        } else if (result.data.failed > 0) {
          ui.toast.info(`批量检查完成：成功 ${result.data.succeeded}，失败 ${result.data.failed}`)
        } else {
          ui.toast.success(`已全部检查更新（${result.data.succeeded}/${result.data.total} 个仓库）`)
        }
        onReposUpdated()
      } else if (result.code !== 'cancelled') {
        ui.toast.error(summarizeGitMessage(result.error))
      }
    } catch (error) {
      if (mounted.current && activeOpRef.current === opId) ui.toast.error(summarizeGitMessage(String(error)))
    } finally {
      if (mounted.current && activeOpRef.current === opId) {
        activeOpRef.current = ''
        setBatchOpId('')
      }
    }
  }

  const pct = progress.total > 0 ? Math.min(100, Math.round((progress.completed / progress.total) * 100)) : 0

  return <section className="gw-pane gw-multirepo-pane" aria-label="多仓库总览">
    <div className="gw-compare-bar">
      <FolderGit2 size={16} aria-hidden="true" />
      <strong>多仓库总览</strong>
      <span className="gw-badge">共 {repos.length} 个仓库</span>
      <input className="gw-input gw-multirepo-search" type="search" aria-label="筛选仓库" placeholder="按仓库名、路径或分支筛选…"
        value={query} onChange={event => setQuery(event.target.value)} />
      <div className="gw-spacer" />
      <GitTooltip title="添加本地仓库" desc="选择本机已有 Git 目录加入多仓总览">
        <button type="button" className="gw-btn gw-btn-sm" disabled={busy || batchRunning} onClick={onAddRepo}><Plus size={13} />添加仓库</button>
      </GitTooltip>
      <GitTooltip title="一键全部检查更新（批量 Fetch）" desc="限并发 3 安全检查全部仓库远端更新，自动使用已保存密码库；单仓失败不阻断其余仓库">
        <button type="button" className="gw-btn gw-btn-sm gw-btn-primary"
          disabled={busy || batchRunning || !repos.length || typeof api.fetchAll !== 'function'}
          onClick={() => void runFetchAll()}>
          <RefreshCw size={13} className={batchRunning ? 'gw-spin' : undefined} />
          {batchRunning ? `检查中 (${progress.completed}/${progress.total})` : '一键全部检查更新'}
        </button>
      </GitTooltip>
      <GitTooltip title="返回当前仓库" desc="关闭多仓库总览并回到当前仓库工作台">
        <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" aria-label="返回当前仓库" onClick={onClose}><X size={14} />返回</button>
      </GitTooltip>
    </div>

    {batchRunning && <div className="gw-batch-bar" role="status" aria-live="polite">
      <LoaderCircle size={14} className="gw-spin" aria-hidden="true" />
      <strong>正在批量检查远端更新（{progress.completed} / {progress.total} · 并发 3）</strong>
      <div className="gw-batch-track" aria-hidden="true"><div className="gw-batch-fill" style={{ width: `${pct}%` }} /></div>
      <div className="gw-spacer" />
      <button type="button" className="gw-btn gw-btn-sm gw-btn-danger" onClick={() => void cancel(api, batchOpId)}>取消批量检查</button>
    </div>}

    {!batchRunning && summary && <div className="gw-soft-banner" role="status">
      <span>批量检查结果：共 {summary.total} 个仓库 · 成功 {summary.succeeded} · 失败 {summary.failed}{summary.cancelled ? ` · 已取消 ${summary.cancelled}` : ''}</span>
    </div>}

    <div className="gw-scroll gw-multirepo-scroll">
      {!filtered.length ? <div className="gw-empty">{query.trim() ? '没有符合筛选条件的仓库' : '暂无已知 Git 仓库，请先点击「添加仓库」'}</div>
        : <div className="gw-repo-grid">
          {filtered.map(repo => {
            const key = sharedPathKey(repo.repoDir)
            const active = sharedPathKey(currentDir) === key
            const pendingCount = repo.unstaged + repo.untracked
            const clean = pendingCount === 0 && repo.staged === 0 && repo.conflicted === 0
            const fetchState = itemStates[key]
            return <button type="button" key={repo.repoDir} className={`gw-repo-card${active ? ' active' : ''}`}
              aria-current={active ? 'true' : undefined} data-repo-dir={repo.repoDir}
              onClick={() => { onSelectRepo(repo.repoDir); onClose() }}>
              <div className="gw-repo-card-head">
                <strong className="gw-repo-card-title">{repo.name}</strong>
                <span className="gw-ref-chip gw-ref-branch">
                  <GitBranch size={11} aria-hidden="true" />
                  {repo.detached ? '分离 HEAD' : (repo.branch || '空仓库')}
                </span>
                <div className="gw-spacer" />
                <span className="gw-sync-tag">
                  <span className="gw-sync-up">↑{repo.ahead}</span>
                  <span className="gw-sync-down">↓{repo.behind}</span>
                </span>
              </div>
              <div className="gw-repo-card-path" title={repo.repoDir}>{repo.repoDir}</div>
              <div className="gw-repo-badges">
                {repo.conflicted > 0 && <span className="gw-pill gw-pill-err">冲突 {repo.conflicted}</span>}
                {pendingCount > 0 && <span className="gw-pill gw-pill-warn">待暂存 {pendingCount}</span>}
                {repo.staged > 0 && <span className="gw-pill gw-pill-ok">已暂存 {repo.staged}</span>}
                {clean && <span className="gw-pill gw-pill-ok">工作区干净</span>}
                {repo.pendingIntegrationCount > 0 && <span className="gw-pill gw-ref-int">待合入 {repo.pendingIntegrationCount}</span>}
                {repo.activeTaskCount > 0 && <span className="gw-pill gw-pill-run">活跃任务 {repo.activeTaskCount}</span>}
                {fetchState?.state === 'running' && <span className="gw-pill gw-pill-run">检查更新中…</span>}
                {fetchState?.state === 'done' && fetchState.result.ok && (
                  <span className="gw-pill gw-pill-ok" title={fetchState.result.summary}>{summarizeGitMessage(fetchState.result.summary || '已最新', 32)}</span>
                )}
                {fetchState?.state === 'done' && !fetchState.result.ok && (
                  <span className={`gw-pill ${fetchState.result.cancelled ? 'gw-count' : 'gw-pill-err'}`} title={fetchState.result.error}>
                    {fetchState.result.cancelled ? '已取消' : fetchState.result.authRequired ? '需登录认证' : summarizeGitMessage(fetchState.result.error || '检查失败', 28)}
                  </span>
                )}
              </div>
            </button>
          })}
        </div>}
    </div>
  </section>
}
