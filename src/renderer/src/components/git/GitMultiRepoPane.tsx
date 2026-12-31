import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  AlertCircle, ArrowRight, CheckCircle2, FolderGit2, GitBranch,
  LoaderCircle, Plus, RefreshCw, Search, X
} from 'lucide-react'
import type {
  GitConflictKind, GitFetchAllItemResult, GitFetchAllProgressEvent, GitRepoSummaryItem, GitUiBridge
} from '../../../../shared/git-ui'
import { sharedPathKey } from '../../../../shared/path-key'
import { ui } from '../../ui/interaction-center'
import { GitTooltip } from './GitTooltip'
import { summarizeGitMessage } from './gitFileActions'

interface Props {
  repos: GitRepoSummaryItem[]
  currentDir: string
  api: GitUiBridge
  busy: boolean
  onSelectRepo: (dir: string) => void
  onReviewRepo?: (dir: string) => void
  onAddRepo: () => void
  onClose: () => void
  onReposUpdated: () => void
}

type RepoFetchState =
  | { state: 'running'; opId: string }
  | { state: 'done'; opId: string; result: GitFetchAllItemResult }

interface LiveRepoEntry {
  repo: GitRepoSummaryItem
  reposRef: GitRepoSummaryItem[]
}

interface BatchProgress {
  completed: number
  total: number
}

interface BatchSummary {
  total: number
  succeeded: number
  failed: number
  cancelled: number
}

const CONFLICT_KIND_LABEL: Record<GitConflictKind, string> = {
  merge: '合并冲突',
  rebase: '变基冲突',
  'cherry-pick': '拣选冲突',
  revert: '还原冲突'
}

const PENDING_INTEGRATION_HINT = '任务交付中仍有尚未完整合入当前分支的改动'

type StatusFilter = 'all' | 'dirty' | 'pending' | 'conflict' | 'sync'

const STATUS_FILTERS: Array<{ id: StatusFilter; label: string; dot?: 'warn' | 'err' | 'sync' }> = [
  { id: 'all', label: '全部' },
  { id: 'dirty', label: '有改动', dot: 'warn' },
  { id: 'pending', label: '待合入', dot: 'warn' },
  { id: 'conflict', label: '冲突', dot: 'err' },
  { id: 'sync', label: '待同步', dot: 'sync' }
]

function hasLocalChanges(repo: GitRepoSummaryItem): boolean {
  return repo.staged + repo.unstaged + repo.untracked + repo.conflicted > 0
}

function hasPendingIntegration(repo: GitRepoSummaryItem): boolean {
  return repo.pendingIntegrationCount > 0 || !!repo.pendingIntegrationUnknown
}

function clampCount(value: number, fallback = 0): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback
}

function clampProgress(completed: number, total: number, previous?: BatchProgress): BatchProgress {
  const safeTotal = clampCount(total, previous?.total ?? 0)
  const rawCompleted = clampCount(completed, previous?.completed ?? 0)
  const monotonic = previous && previous.total === safeTotal
    ? Math.max(previous.completed, rawCompleted)
    : rawCompleted
  const safeCompleted = safeTotal > 0 ? Math.min(safeTotal, monotonic) : 0
  return { completed: safeCompleted, total: safeTotal }
}

function settleRunningItems(
  previous: Record<string, RepoFetchState>,
  opId: string,
  markCancelled: boolean
): Record<string, RepoFetchState> {
  const next: Record<string, RepoFetchState> = {}
  for (const [key, entry] of Object.entries(previous)) {
    if (entry.opId !== opId) continue
    if (entry.state === 'running') {
      if (markCancelled) {
        next[key] = {
          state: 'done',
          opId,
          result: {
            repoDir: key,
            name: key,
            ok: false,
            code: 'cancelled',
            error: '批量检查已取消',
            cancelled: true,
            durationMs: 0
          }
        }
      }
      continue
    }
    next[key] = entry
  }
  return next
}

function createBatchOpId(seq: number): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `batch-${Date.now()}-${seq}`
}

export function GitMultiRepoPane({
  repos, currentDir, api, busy, onSelectRepo, onReviewRepo, onAddRepo, onClose, onReposUpdated
}: Props) {
  const [query, setQuery] = useState('')
  const [batchOpId, setBatchOpId] = useState('')
  const [cancellingOpId, setCancellingOpId] = useState('')
  const [progress, setProgress] = useState<BatchProgress>({ completed: 0, total: 0 })
  const [itemStates, setItemStates] = useState<Record<string, RepoFetchState>>({})
  const [liveRepos, setLiveRepos] = useState<Record<string, LiveRepoEntry>>({})
  const [summary, setSummary] = useState<BatchSummary | null>(null)
  const [batchError, setBatchError] = useState('')
  const [prune, setPrune] = useState(false)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const activeOpRef = useRef('')
  const cancellingOpRef = useRef('')
  const mountedRef = useRef(true)
  const opSeqRef = useRef(0)
  const reposRef = useRef(repos)
  reposRef.current = repos
  const searchInputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    mountedRef.current = true
    if (!activeOpRef.current) {
      setBatchOpId('')
      setCancellingOpId('')
    }
    return () => {
      mountedRef.current = false
      const opToCancel = activeOpRef.current
      activeOpRef.current = ''
      cancellingOpRef.current = ''
      if (opToCancel && typeof api.cancelOp === 'function') {
        void api.cancelOp(opToCancel).catch(() => {})
      }
    }
  }, [api])

  useEffect(() => {
    if (typeof api.onFetchAllProgress !== 'function') return
    return api.onFetchAllProgress((event: GitFetchAllProgressEvent) => {
      if (!mountedRef.current) return
      const currentOp = activeOpRef.current
      if (!currentOp || !event?.opId || event.opId !== currentOp) return
      setProgress(previous => clampProgress(event.completed, event.total, previous))
      if (!event.repoDir) return
      const key = sharedPathKey(event.repoDir)
      if (event.phase === 'started') {
        if (cancellingOpRef.current === currentOp) return
        setItemStates(previous => {
          const existing = previous[key]
          if (existing && existing.opId === currentOp && existing.state === 'done') return previous
          return { ...previous, [key]: { state: 'running', opId: currentOp } }
        })
      } else if (event.phase === 'done' && event.result) {
        const res = event.result
        setItemStates(previous => ({ ...previous, [key]: { state: 'done', opId: currentOp, result: res } }))
        if (res.repo) {
          const snapshotRepos = reposRef.current
          setLiveRepos(previous => ({ ...previous, [key]: { repo: res.repo!, reposRef: snapshotRepos } }))
        }
      }
    })
  }, [api])

  const mergedRepos = useMemo(() => repos.map(repo => {
    const entry = liveRepos[sharedPathKey(repo.repoDir)]
    return entry && entry.reposRef === repos ? entry.repo : repo
  }), [repos, liveRepos])

  const trimmedQuery = query.trim()
  const filterCounts = useMemo(() => {
    let dirty = 0
    let pending = 0
    let conflict = 0
    let sync = 0
    for (const repo of mergedRepos) {
      if (hasLocalChanges(repo)) dirty++
      if (hasPendingIntegration(repo)) pending++
      if (repo.conflicted > 0) conflict++
      if (repo.ahead > 0 || repo.behind > 0) sync++
    }
    return { dirty, pending, conflict, sync }
  }, [mergedRepos])

  const filtered = useMemo(() => mergedRepos.filter(repo => {
    if (statusFilter === 'dirty' && !hasLocalChanges(repo)) return false
    if (statusFilter === 'pending' && !hasPendingIntegration(repo)) return false
    if (statusFilter === 'conflict' && repo.conflicted <= 0) return false
    if (statusFilter === 'sync' && !(repo.ahead > 0 || repo.behind > 0)) return false
    const needle = trimmedQuery.toLowerCase()
    if (!needle) return true
    return repo.name.toLowerCase().includes(needle)
      || repo.repoDir.toLowerCase().includes(needle)
      || (repo.branch || '').toLowerCase().includes(needle)
      || (repo.detached && '分离 head detached'.includes(needle))
  }), [mergedRepos, trimmedQuery, statusFilter])

  const filterActive = trimmedQuery !== '' || statusFilter !== 'all'


  const batchRunning = !!batchOpId
  const isCancelling = batchRunning && cancellingOpId === batchOpId
  const canFetchAll = !busy && !batchRunning && repos.length > 0 && typeof api.fetchAll === 'function'

  function selectRepo(repoDir: string) {
    onSelectRepo(repoDir)
    onClose()
  }

  function clearSearch(focusInput = true) {
    setQuery('')
    if (focusInput) searchInputRef.current?.focus()
  }

  function toggleStatusFilter(next: StatusFilter) {
    setStatusFilter(current => (current === next && next !== 'all' ? 'all' : next))
  }

  function resetFilters(focusInput = false) {
    setQuery('')
    setStatusFilter('all')
    if (focusInput) searchInputRef.current?.focus()
  }

  async function runFetchAll() {
    if (activeOpRef.current || batchRunning || busy || !repos.length || typeof api.fetchAll !== 'function') return
    const dirs = repos.map(repo => repo.repoDir)
    const opId = createBatchOpId(++opSeqRef.current)
    activeOpRef.current = opId
    cancellingOpRef.current = ''
    setBatchOpId(opId)
    setCancellingOpId('')
    setBatchError('')
    setSummary(null)
    setItemStates({})
    setProgress({ completed: 0, total: dirs.length })
    try {
      const result = await api.fetchAll({ dirs, concurrency: 3, opId, prune })
      if (!mountedRef.current || activeOpRef.current !== opId) return
      if (result.ok) {
        const nextStates: Record<string, RepoFetchState> = {}
        const nextRepos: Record<string, LiveRepoEntry> = {}
        const snapshotRepos = reposRef.current
        const list = Array.isArray(result.data.results) ? result.data.results : []
        for (const item of list) {
          if (!item?.repoDir) continue
          const key = sharedPathKey(item.repoDir)
          nextStates[key] = { state: 'done', opId, result: item }
          if (item.repo) nextRepos[key] = { repo: item.repo, reposRef: snapshotRepos }
        }
        const total = clampCount(result.data.total, dirs.length)
        const succeeded = clampCount(result.data.succeeded)
        const failed = clampCount(result.data.failed)
        const cancelled = clampCount(result.data.cancelled)
        const wasCancelled = cancelled > 0 || cancellingOpRef.current === opId
        setItemStates(previous => ({ ...settleRunningItems(previous, opId, wasCancelled), ...nextStates }))
        if (Object.keys(nextRepos).length) {
          setLiveRepos(previous => ({ ...previous, ...nextRepos }))
        }
        setProgress(clampProgress(succeeded + failed + cancelled, total))
        setSummary({ total, succeeded, failed, cancelled })
        if (cancelled > 0) {
          ui.toast.info(`批量检查已取消：成功 ${succeeded}，失败 ${failed}，已取消 ${cancelled}`)
        } else if (failed > 0) {
          ui.toast.info(`批量检查完成：成功 ${succeeded}，失败 ${failed}`)
        } else {
          ui.toast.success(`已全部检查更新（${succeeded}/${total} 个仓库）`)
        }
        onReposUpdated()
      } else if (result.code === 'cancelled') {
        setItemStates(previous => settleRunningItems(previous, opId, true))
        ui.toast.info('批量检查已取消')
      } else {
        const message = summarizeGitMessage(result.error || '批量检查失败')
        setItemStates(previous => settleRunningItems(previous, opId, false))
        setBatchError(message)
        ui.toast.error(message)
      }
    } catch (error) {
      if (mountedRef.current && activeOpRef.current === opId) {
        const message = summarizeGitMessage(error instanceof Error ? error.message : String(error))
        setItemStates(previous => settleRunningItems(previous, opId, false))
        setBatchError(message)
        ui.toast.error(message)
      }
    } finally {
      if (mountedRef.current && activeOpRef.current === opId) {
        activeOpRef.current = ''
        cancellingOpRef.current = ''
        setBatchOpId('')
        setCancellingOpId('')
      }
    }
  }

  async function handleCancelBatch() {
    const opId = activeOpRef.current
    if (!opId || cancellingOpRef.current === opId || typeof api.cancelOp !== 'function') return
    cancellingOpRef.current = opId
    setCancellingOpId(opId)
    try {
      const response = await api.cancelOp(opId)
      if (!mountedRef.current || activeOpRef.current !== opId) return
      if (!response?.ok) {
        cancellingOpRef.current = ''
        setCancellingOpId('')
        ui.toast.info('操作已结束或无法取消')
      }
    } catch (error) {
      if (!mountedRef.current || activeOpRef.current !== opId) return
      cancellingOpRef.current = ''
      setCancellingOpId('')
      ui.toast.error(summarizeGitMessage(error instanceof Error ? error.message : String(error)))
    }
  }

  function focusRepoRow(index: number) {
    const rows = listRef.current?.querySelectorAll<HTMLButtonElement>('.gw-repo-main')
    if (!rows?.length) return
    const clamped = Math.max(0, Math.min(rows.length - 1, index))
    rows[clamped]?.focus()
  }

  function handlePaneKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    const target = event.target as HTMLElement | null
    const inField = !!target?.closest('input, textarea, select')
    if (event.key === '/' && !inField && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
      return
    }
    if (event.key === 'Escape' && !inField && !batchRunning) {
      event.preventDefault()
      onClose()
    }
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      if (query) {
        clearSearch(true)
      } else if (!batchRunning) {
        onClose()
      }
    } else if (event.key === 'ArrowDown' && filtered.length > 0) {
      event.preventDefault()
      focusRepoRow(0)
    }
  }

  function handleListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    const target = event.target as HTMLElement | null
    const card = target?.closest<HTMLElement>('.gw-repo-card')
    if (!card || !listRef.current) return
    const cards = [...listRef.current.querySelectorAll<HTMLElement>('.gw-repo-card')]
    const currentIndex = cards.indexOf(card)
    if (currentIndex < 0) return

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusRepoRow(currentIndex + 1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (currentIndex === 0) searchInputRef.current?.focus()
      else focusRepoRow(currentIndex - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      focusRepoRow(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      focusRepoRow(cards.length - 1)
    } else if (event.key === 'ArrowRight' && target?.closest('.gw-repo-main')) {
      const reviewBtn = card.querySelector<HTMLButtonElement>('.gw-repo-review-btn:not(:disabled)')
      if (reviewBtn) {
        event.preventDefault()
        reviewBtn.focus()
      }
    } else if (event.key === 'ArrowLeft' && target?.closest('.gw-repo-review-btn')) {
      const mainBtn = card.querySelector<HTMLButtonElement>('.gw-repo-main')
      if (mainBtn) {
        event.preventDefault()
        mainBtn.focus()
      }
    }
  }

  const safeTotal = clampCount(progress.total)
  const safeCompleted = safeTotal > 0 ? Math.min(safeTotal, clampCount(progress.completed)) : 0
  const pct = safeTotal > 0 ? Math.min(100, Math.max(0, Math.round((safeCompleted / safeTotal) * 100))) : 0

  return (
    <section
      className="gw-pane gw-multirepo-pane"
      aria-label="多仓库总览"
      onKeyDown={handlePaneKeyDown}
    >
      <header className="gw-repos-header">
        <div className="gw-repos-title-group">
          <span className="gw-repos-medallion" aria-hidden="true">
            <FolderGit2 size={18} />
          </span>
          <div className="gw-repos-heading">
            <div className="gw-repos-title-row">
              <h2 className="gw-repos-title">多仓库总览</h2>
              <span className="gw-repos-count">
                {filterActive ? `${filtered.length} / 共 ${repos.length} 个仓库` : `共 ${repos.length} 个仓库`}
              </span>
            </div>
            <p className="gw-repos-subtitle">集中巡检本地仓库分支、工作区改动与任务交付状态</p>
          </div>
        </div>

        <div className="gw-repos-actions">
          <GitTooltip
            title="清理已删远端分支"
            desc="批量检查更新时对每个仓库追加 --prune，同时清理远端已删除的跟踪分支"
          >
            <label className={`gw-repos-prune${prune ? ' is-checked' : ''}`}>
              <input
                type="checkbox"
                checked={prune}
                disabled={!canFetchAll}
                onChange={event => setPrune(event.target.checked)}
              />
              <span>清理已删远端分支</span>
            </label>
          </GitTooltip>
          <GitTooltip title="添加本地仓库" desc="选择本机已有 Git 目录加入多仓总览">
            <button
              type="button"
              className="gw-btn gw-btn-sm"
              disabled={busy || batchRunning}
              onClick={onAddRepo}
            >
              <Plus size={13} aria-hidden="true" />
              添加仓库
            </button>
          </GitTooltip>
          <GitTooltip
            title="一键全部检查更新（批量 Fetch）"
            desc={typeof api.fetchAll === 'function'
              ? '限并发 3 安全检查全部仓库远端更新，自动使用已保存密码库；单仓失败不阻断其余仓库'
              : '当前环境不支持批量检查远端更新'}
          >
            <button
              type="button"
              className="gw-btn gw-btn-sm gw-btn-primary"
              disabled={!canFetchAll}
              onClick={() => void runFetchAll()}
            >
              <RefreshCw size={13} className={batchRunning ? 'gw-spin' : undefined} aria-hidden="true" />
              {batchRunning ? `检查中 (${safeCompleted}/${safeTotal})` : '一键全部检查更新'}
            </button>
          </GitTooltip>
          <GitTooltip title="返回当前仓库" desc="关闭多仓库总览并回到当前仓库工作台（Esc）">
            <button
              type="button"
              className="gw-btn gw-btn-sm gw-btn-ghost"
              aria-label="返回当前仓库"
              onClick={onClose}
            >
              <X size={14} aria-hidden="true" />
              返回
            </button>
          </GitTooltip>
        </div>
      </header>

      <div className="gw-repos-toolbar">
        <div className="gw-repos-filters" role="group" aria-label="按状态筛选仓库">
          {STATUS_FILTERS.map(f => {
            const active = statusFilter === f.id
            const count = f.id === 'all' ? mergedRepos.length : filterCounts[f.id]
            const idle = f.id === 'conflict' && filterCounts.conflict === 0
            return (
              <button
                key={f.id}
                type="button"
                className={`gw-repos-filter-chip${active ? ' is-active' : ''}${idle ? ' is-idle' : ''}`}
                aria-pressed={active}
                title={f.id === 'conflict' && idle ? '当前没有冲突仓库' : undefined}
                onClick={() => toggleStatusFilter(f.id)}
              >
                {f.dot && <span className={`gw-filter-dot is-${f.dot}`} aria-hidden="true" />}
                {f.label}
                <span className="gw-filter-cnt">{count}</span>
              </button>
            )
          })}
        </div>

        <div className="gw-repos-search-wrap">
          <Search size={13} className="gw-repos-search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            className="gw-input gw-multirepo-search"
            type="search"
            aria-label="筛选仓库"
            placeholder="按仓库名、路径或分支筛选…"
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {query ? (
            <button
              type="button"
              className="gw-repos-search-clear"
              aria-label="清除筛选"
              onClick={() => clearSearch(true)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          ) : (
            <span className="gw-repos-search-kbd" aria-hidden="true">/</span>
          )}
        </div>
      </div>

      {batchRunning && (
        <div className="gw-batch-bar" role="status" aria-live="polite">
          <LoaderCircle size={14} className="gw-spin" aria-hidden="true" />
          <strong className="gw-batch-label">
            {isCancelling
              ? `正在取消批量检查（已完成 ${safeCompleted} / ${safeTotal}）…`
              : `正在批量检查远端更新（${safeCompleted} / ${safeTotal} · 并发 3）`}
          </strong>
          <div
            className="gw-batch-track"
            role="progressbar"
            aria-label="批量检查进度"
            aria-valuemin={0}
            aria-valuemax={safeTotal}
            aria-valuenow={safeCompleted}
          >
            <div className="gw-batch-fill" style={{ width: `${pct}%` }} />
          </div>
          <span className="gw-batch-pct">{pct}%</span>
          <div className="gw-spacer" />
          <button
            type="button"
            className="gw-btn gw-btn-sm gw-btn-danger"
            disabled={isCancelling || typeof api.cancelOp !== 'function'}
            onClick={() => void handleCancelBatch()}
          >
            {isCancelling ? '正在取消…' : '取消批量检查'}
          </button>
        </div>
      )}

      {!batchRunning && batchError && (
        <div className="gw-repos-banner gw-repos-banner-err" role="alert">
          <AlertCircle size={14} aria-hidden="true" />
          <span className="gw-repos-banner-text" title={batchError}>批量检查异常：{batchError}</span>
          <div className="gw-repos-banner-acts">
            <button
              type="button"
              className="gw-btn gw-btn-sm"
              disabled={!canFetchAll}
              onClick={() => void runFetchAll()}
            >
              重试
            </button>
            <button
              type="button"
              className="gw-btn gw-btn-sm gw-btn-ghost"
              aria-label="关闭批量检查错误提示"
              onClick={() => setBatchError('')}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {!batchRunning && summary && (
        <div
          className={`gw-repos-banner ${summary.failed > 0 ? 'gw-repos-banner-warn' : summary.cancelled > 0 ? 'gw-repos-banner-muted' : 'gw-repos-banner-ok'}`}
          role="status"
        >
          {summary.failed > 0
            ? <AlertCircle size={14} aria-hidden="true" />
            : <CheckCircle2 size={14} aria-hidden="true" />}
          <span className="gw-repos-banner-text">
            批量检查结果：共 {summary.total} 个仓库 · 成功 {summary.succeeded} · 失败 {summary.failed}
            {summary.cancelled ? ` · 已取消 ${summary.cancelled}` : ''}
          </span>
          <button
            type="button"
            className="gw-btn gw-btn-sm gw-btn-ghost gw-repos-banner-close"
            aria-label="关闭批量检查结果提示"
            onClick={() => setSummary(null)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="gw-scroll gw-multirepo-scroll">
        {!filtered.length ? (
          repos.length === 0 ? (
            <div className="gw-empty gw-repos-empty" role="status">
              <FolderGit2 size={24} className="gw-repos-empty-icon" aria-hidden="true" />
              <p className="gw-repos-empty-title">暂无已知 Git 仓库，请先点击「添加仓库」</p>
              <button
                type="button"
                className="gw-btn gw-btn-sm gw-btn-primary"
                disabled={busy || batchRunning}
                onClick={onAddRepo}
              >
                <Plus size={13} aria-hidden="true" />
                添加仓库
              </button>
            </div>
          ) : (
            <div className="gw-empty gw-repos-empty" role="status">
              <Search size={24} className="gw-repos-empty-icon" aria-hidden="true" />
              <p className="gw-repos-empty-title">没有符合筛选条件的仓库</p>
              <p className="gw-repos-empty-desc">
                {[trimmedQuery ? `关键字「${summarizeGitMessage(trimmedQuery, 48)}」` : '',
                  statusFilter !== 'all' ? `状态快筛「${STATUS_FILTERS.find(f => f.id === statusFilter)?.label}」` : '']
                  .filter(Boolean).join(' + ') || '当前筛选'} 未匹配到任何仓库，可调整条件或重置筛选
              </p>
              <button
                type="button"
                className="gw-btn gw-btn-sm"
                onClick={() => resetFilters(true)}
              >
                重置筛选
              </button>
            </div>
          )
        ) : (
          <div
            ref={listRef}
            className="gw-repo-grid gw-repos-list"
            role="list"
            aria-label="仓库列表"
            onKeyDown={handleListKeyDown}
          >
            {filtered.map(repo => {
              const key = sharedPathKey(repo.repoDir)
              const active = sharedPathKey(currentDir) === key
              const pendingCount = repo.unstaged + repo.untracked
              const totalChanges = pendingCount + repo.staged + repo.conflicted
              const clean = totalChanges === 0
              const fetchState = itemStates[key]
              const fetchFailed = fetchState?.state === 'done' && !fetchState.result.ok && !fetchState.result.cancelled
              const branchLabel = repo.detached ? '分离 HEAD' : (repo.branch || '空仓库')
              const conflictTitle = repo.conflictKind ? CONFLICT_KIND_LABEL[repo.conflictKind] : '存在冲突'
              const hasRemoteDelta = repo.ahead > 0 || repo.behind > 0
              const authHint = fetchState?.state === 'done' && fetchState.result.authHost
                ? `${fetchState.result.authHost}：${fetchState.result.error || '需登录认证'}`
                : fetchState?.state === 'done' ? fetchState.result.error : undefined

              return (
                <div
                  key={repo.repoDir}
                  role="listitem"
                  className={`gw-repo-card${active ? ' active' : ''}${repo.conflicted > 0 ? ' has-conflict' : ''}${clean ? ' is-clean' : ''}${fetchFailed ? ' has-error' : ''}`}
                  aria-current={active ? 'true' : undefined}
                  data-repo-dir={repo.repoDir}
                  onClick={event => {
                    const target = event.target as HTMLElement | null
                    if (
                      target
                      && target !== event.currentTarget
                      && target.closest('button, a, input, select, textarea, [data-repo-action="true"]')
                    ) {
                      return
                    }
                    selectRepo(repo.repoDir)
                  }}
                >
                  <button
                    type="button"
                    className="gw-repo-main"
                    onClick={event => {
                      event.stopPropagation()
                      selectRepo(repo.repoDir)
                    }}
                  >
                    <div className="gw-repo-card-head">
                      <span className="gw-repo-card-avatar" aria-hidden="true">
                        <FolderGit2 size={16} />
                      </span>
                      <div className="gw-repo-card-title-wrap">
                        <div className="gw-repo-card-title-line">
                          <strong className="gw-repo-card-title" title={repo.name}>{repo.name}</strong>
                          {active && <span className="gw-repo-current-tag">当前</span>}
                        </div>
                      </div>
                      <span className="gw-repo-card-enter" aria-hidden="true">
                        <ArrowRight size={15} />
                      </span>
                    </div>

                    <div className="gw-repo-card-branch-row">
                      <code
                        className={`gw-repo-branch${repo.detached ? ' is-detached' : ''}`}
                        title={branchLabel}
                      >
                        <GitBranch size={11} aria-hidden="true" />
                        <span className="gw-repo-branch-name">{branchLabel}</span>
                      </code>
                      <span
                        className={`gw-repo-sync${hasRemoteDelta ? ' has-delta' : ''}`}
                        title={`本地待推送 ${repo.ahead} 个提交，远端待拉取 ${repo.behind} 个提交`}
                      >
                        <span className={`gw-sync-up${repo.ahead > 0 ? ' is-active' : ''}`}>↑{repo.ahead}</span>
                        <span className={`gw-sync-down${repo.behind > 0 ? ' is-active' : ''}`}>↓{repo.behind}</span>
                      </span>
                    </div>

                    <div className="gw-repo-status-line">
                      {repo.conflicted > 0 && (
                        <span className="gw-repo-chip gw-repo-chip-err" title={conflictTitle}>
                          冲突 {repo.conflicted}
                        </span>
                      )}
                      {pendingCount > 0 && (
                        <span className="gw-repo-chip gw-repo-chip-warn">待暂存 {pendingCount}</span>
                      )}
                      {repo.staged > 0 && (
                        <span className="gw-repo-chip gw-repo-chip-ok">已暂存 {repo.staged}</span>
                      )}
                      {clean && (
                        <span className="gw-repo-clean">工作区干净</span>
                      )}
                      {repo.activeTaskCount > 0 && (
                        <span className="gw-repo-chip gw-repo-chip-run">活跃任务 {repo.activeTaskCount}</span>
                      )}
                    </div>

                    <div className="gw-repo-row-sub">
                      <span className="gw-repo-card-path" title={repo.repoDir}>{repo.repoDir}</span>
                      {fetchState?.state === 'running' && (
                        <span className="gw-repo-fetch gw-repo-fetch-run">
                          <LoaderCircle size={11} className="gw-spin" aria-hidden="true" />
                          检查更新中…
                        </span>
                      )}
                      {fetchState?.state === 'done' && fetchState.result.ok && (
                        <span
                          className="gw-repo-fetch gw-repo-fetch-ok"
                          title={fetchState.result.summary}
                        >
                          {summarizeGitMessage(fetchState.result.summary || '已最新', 36)}
                        </span>
                      )}
                      {fetchState?.state === 'done' && !fetchState.result.ok && (
                        <span
                          className={`gw-repo-fetch ${fetchState.result.cancelled ? 'gw-repo-fetch-muted' : 'gw-repo-fetch-err'}`}
                          title={authHint}
                        >
                          {fetchState.result.cancelled
                            ? '已取消'
                            : fetchState.result.authRequired
                              ? '需登录认证'
                              : summarizeGitMessage(fetchState.result.error || '检查失败', 32)}
                        </span>
                      )}
                    </div>
                  </button>

                  {(repo.pendingIntegrationCount > 0 || repo.pendingIntegrationUnknown) && (
                    <div className="gw-repo-row-aside" data-repo-action="true">
                      <span className="gw-repo-aside-hint">
                        {repo.pendingIntegrationUnknown ? '待核对任务交付状态' : '有尚未合入当前分支的任务交付'}
                      </span>
                      <GitTooltip
                        title={repo.pendingIntegrationUnknown ? '无法统计待合入交付，点击重新核对' : `${repo.pendingIntegrationCount} 份待合入任务交付`}
                        desc={onReviewRepo
                          ? `${PENDING_INTEGRATION_HINT}。点击直接进入该仓库的任务交付。`
                          : `${PENDING_INTEGRATION_HINT}。`}
                      >
                        <button
                          type="button"
                          className="gw-repo-review-btn"
                          data-repo-action="true"
                          disabled={busy || !onReviewRepo}
                          aria-label={repo.pendingIntegrationUnknown ? `进入 ${repo.name} 核对任务交付` : `进入 ${repo.name} 查看 ${repo.pendingIntegrationCount} 份待合入任务交付`}
                          onClick={event => {
                            event.stopPropagation()
                            if (!busy && onReviewRepo) onReviewRepo(repo.repoDir)
                          }}
                        >
                          <span>{repo.pendingIntegrationUnknown ? '待核对' : `${repo.pendingIntegrationCount} 待合入`}</span>
                          <ArrowRight size={13} aria-hidden="true" />
                        </button>
                      </GitTooltip>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}
