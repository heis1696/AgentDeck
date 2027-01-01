import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type CSSProperties } from 'react'
import { Cherry, Copy, ExternalLink, FileText, FolderSearch, GitBranchPlus, GitCommitHorizontal, GitCompareArrows, History, ListOrdered, RotateCcw, ScanSearch, Sparkles, Tag, Undo2, Wrench, X } from 'lucide-react'
import { computeCommitLanes, traceCommitLineage } from '../../../../shared/git-ui'
import type {
  CommitLaneEdge, CommitLaneRow, CommitLineage, GitBranchSummary, GitCommitDetail, GitCommitRef,
  GitLogCommit, GitUiDiffRequest, GitWorkbenchStatus
} from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { expectedRevision, type GitActions } from './controls'
import { useGitMenu, type GitMenuItem } from './GitContextMenu'
import { GitFileList } from './GitFileList'
import { defaultOptions, GitHistorySearchOptions, type HistorySearch } from './GitHistorySearchOptions'
import { useHistorySearch } from './GitWorkbenchView/useViewState'
import { GitTooltip } from './GitTooltip'
import { RebasePlanDialog } from './RebasePlanDialog'
import { absoluteGitFilePath, copyGitText, formatFileConfirmBody, gitFileName, revealGitFile } from './gitFileActions'
import { useSplitSize } from './useSplitSizes'

interface Props {
  active?: boolean
  status: GitWorkbenchStatus
  actions: GitActions
  branches: GitBranchSummary[]
  reload: number
  onSelect: () => void
  onPreview: (request?: GitUiDiffRequest) => void
  onFileHistory?: (path: string) => void
  onCompareRefs?: (baseRef: string, targetRef: string) => void
  onOpenBlame?: (file: string, ref?: string) => void
  onOpenWorkingTree?: () => void
  onRebaseInteractive?: (commit: GitLogCommit) => void
  focusCommitSha?: string
  pathFilter?: string
  onClearPathFilter?: () => void
}

interface LogState {
  commits: GitLogCommit[]
  snapshotTips?: string[]
  unpushed?: string[]
  nextSkip: number
  hasMore: boolean
  loading: boolean
  error?: string
}

const MERGE_HINT = '合并提交暂不支持直接拣选/还原'
const PAGE_SIZE = 200
const ROW_HEIGHT = 30
const OVERSCAN = 15
const FALLBACK_HEIGHT = ROW_HEIGHT * 15
const LANE_START = 16
const LANE_GAP = 14
/** 最多画这么多列，更靠右的并行分支并到最后一列，给提交说明留出宽度 */
const MAX_LANES = 8
const MAX_REFS = 2
const scopeKey = 'agentdeck:git-workbench:log-scope'
const laneX = (col: number) => LANE_START + Math.min(col, MAX_LANES - 1) * LANE_GAP

function readScope() {
  try {
    const saved = window.localStorage.getItem(scopeKey)
    if (saved === 'all' || saved === 'current') return saved
  } catch {}
  return 'primary'
}
const relativeTime = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' })

function formatRelativeTime(value: string) {
  const date = new Date(value).getTime()
  if (!Number.isFinite(date)) return value
  const seconds = (date - Date.now()) / 1000
  if (Math.abs(seconds) < 45) return '刚刚'
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 365 * 24 * 60 * 60], ['month', 30 * 24 * 60 * 60], ['week', 7 * 24 * 60 * 60],
    ['day', 24 * 60 * 60], ['hour', 60 * 60], ['minute', 60]
  ]
  for (const [unit, duration] of units) {
    if (Math.abs(seconds) >= duration) return relativeTime.format(Math.round(seconds / duration), unit)
  }
  return relativeTime.format(Math.round(seconds), 'second')
}

function formatFullTime(value: string) {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : value
}

function refClass(ref: GitCommitRef) {
  return ref.kind === 'integration' ? 'gw-ref-int' : `gw-ref-${ref.kind}`
}

function refLabel(ref: GitCommitRef) {
  return ref.kind === 'head' && ref.name !== 'HEAD' ? `HEAD → ${ref.name}` : ref.name
}

function authorTone(author: string) {
  let hash = 0
  for (const char of author) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  return `var(--git-lane-${hash % 8})`
}

function AuthorMark({ author }: { author: string }) {
  return <i className="gw-author-mark" style={{ '--gw-author': authorTone(author) } as CSSProperties} aria-hidden="true">{[...author.trim()][0]?.toUpperCase() || '?'}</i>
}

function edgeVisualState(highlighted: boolean, hasLineage: boolean) {
  if (!hasLineage) return { className: undefined, strokeWidth: 2, opacity: undefined }
  if (highlighted) return { className: 'gw-lane-hi', strokeWidth: 2.5, opacity: undefined }
  return { className: 'gw-lane-dm', strokeWidth: 2, opacity: 0.26 }
}

function LaneEdge({ edge, incoming, highlighted, hasLineage }: {
  edge: CommitLaneEdge
  incoming: boolean
  highlighted: boolean
  hasLineage: boolean
}) {
  const fromX = laneX(edge.fromCol)
  const toX = laneX(edge.toCol)
  const fromY = incoming ? 0 : ROW_HEIGHT / 2
  const toY = incoming ? ROW_HEIGHT / 2 : ROW_HEIGHT
  const folded = edge.fromCol >= MAX_LANES - 1 && edge.toCol >= MAX_LANES - 1
  const stroke = folded ? 'var(--border-strong)' : `var(--git-lane-${edge.colorIndex})`
  const { className, strokeWidth, opacity } = edgeVisualState(highlighted, hasLineage)
  if (fromX === toX) {
    return <line className={className} x1={fromX} y1={fromY} x2={toX} y2={toY}
      stroke={stroke} strokeWidth={strokeWidth} opacity={opacity} />
  }
  const middleY = (fromY + toY) / 2
  return <path className={className} d={`M ${fromX} ${fromY} C ${fromX} ${middleY}, ${toX} ${middleY}, ${toX} ${toY}`}
    fill="none" stroke={stroke} strokeWidth={strokeWidth} opacity={opacity} />
}

function CommitGraph({ lane, rowIndex, width, head, lineage, topUncommitted }: {
  lane: CommitLaneRow
  rowIndex: number
  width: number
  head: boolean
  lineage?: CommitLineage
  topUncommitted?: boolean
}) {
  const cx = laneX(lane.col)
  const hasLineage = Boolean(lineage)
  const nodeActive = !hasLineage || lineage!.rows.has(rowIndex)
  const inHighlight = lineage?.incoming.get(rowIndex)
  const outHighlight = lineage?.outgoing.get(rowIndex)
  const topState = edgeVisualState(nodeActive, hasLineage)
  return <svg width={width} height={ROW_HEIGHT} viewBox={`0 0 ${width} ${ROW_HEIGHT}`} aria-hidden="true">
    {topUncommitted && <line className={topState.className} x1={laneX(0)} y1={0} x2={laneX(0)} y2={ROW_HEIGHT / 2}
      stroke="var(--git-lane-0)" strokeWidth={topState.strokeWidth} strokeDasharray="3 3" opacity={topState.opacity} />}
    {lane.incoming.map((edge, index) => (
      <LaneEdge key={`in-${index}`} edge={edge} incoming hasLineage={hasLineage} highlighted={Boolean(inHighlight?.has(index))} />
    ))}
    {lane.outgoing.map((edge, index) => (
      <LaneEdge key={`out-${index}`} edge={edge} incoming={false} hasLineage={hasLineage} highlighted={Boolean(outHighlight?.has(index))} />
    ))}
    {head && <circle className={nodeActive ? 'gw-head-ring' : 'gw-head-ring gw-lane-dm'} cx={cx} cy={ROW_HEIGHT / 2} r={7.5}
      fill="none" stroke={`var(--git-lane-${lane.colorIndex})`} strokeWidth="1.5" opacity={nodeActive ? 0.45 : 0.12} />}
    <circle className={nodeActive ? undefined : 'gw-lane-dm'} cx={cx} cy={ROW_HEIGHT / 2} r={head ? 4.5 : 4}
      fill={`var(--git-lane-${lane.colorIndex})`} stroke="var(--bg)" strokeWidth="1.5" opacity={nodeActive ? undefined : 0.26} />
  </svg>
}

function UncommittedGraph({ width, hasCommits, active, hasLineage }: {
  width: number
  hasCommits: boolean
  active: boolean
  hasLineage: boolean
}) {
  const cx = laneX(0)
  const edgeState = edgeVisualState(active, hasLineage)
  return <svg width={width} height={ROW_HEIGHT} viewBox={`0 0 ${width} ${ROW_HEIGHT}`} aria-hidden="true">
    {hasCommits && <line className={edgeState.className} x1={cx} y1={ROW_HEIGHT / 2 + 4.5} x2={cx} y2={ROW_HEIGHT}
      stroke="var(--git-lane-0)" strokeWidth={edgeState.strokeWidth} strokeDasharray="3 3" opacity={edgeState.opacity} />}
    <circle className={!hasLineage || active ? undefined : 'gw-lane-dm'} cx={cx} cy={ROW_HEIGHT / 2} r={4.5}
      fill="var(--bg)" stroke="var(--git-lane-0)" strokeWidth="1.5" strokeDasharray="2.5 2"
      opacity={!hasLineage || active ? undefined : 0.26} />
  </svg>
}

function SearchChip({ children, onRemove }: { children: string; onRemove: () => void }) {
  return <span className="gw-filter-chip gw-search-chip neutral" title={children}>
    <span>{children}</span>
    <button type="button" aria-label="移除" onClick={onRemove}>×</button>
  </span>
}

export function LogGraphPane({
  status, actions, branches, reload, onSelect, onPreview, onFileHistory, onCompareRefs, onOpenBlame, onOpenWorkingTree, onRebaseInteractive, focusCommitSha, pathFilter, onClearPathFilter
}: Props) {
  const { api } = actions
  const { size, splitter } = useSplitSize('log')
  const { open, menu } = useGitMenu(actions.busy)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useHistorySearch(status.dir)
  const [draft, setDraft] = useState<typeof defaultOptions>()
  const filterButton = useRef<HTMLButtonElement>(null)
  const { searchMode, regex, since, until, committer } = search
  const content = searchMode === 'content'
  const caseSensitive = !content && search.caseSensitive
  const filterCount = [regex, caseSensitive, since, until, committer].filter(Boolean).length
  const [scope, setScope] = useState(readScope)
  const [revision, setRevision] = useState(0)
  const [log, setLog] = useState<LogState>({ commits: [], nextSkip: 0, hasMore: false, loading: true })
  const [selected, setSelected] = useState('')
  const [hovered, setHovered] = useState('')
  const [comparePick, setComparePick] = useState<string[]>([])
  const [detail, setDetail] = useState<GitCommitDetail>()
  const [detailError, setDetailError] = useState('')
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [localRebaseCommit, setLocalRebaseCommit] = useState<GitLogCommit | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef(onPreview)
  const selectedRef = useRef(selected)
  const logSequence = useRef(0)
  const detailSequence = useRef(0)
  const loadingRef = useRef(false)
  const lastSearchKey = useRef('')
  const currentSearchKey = useRef('')
  const knownDirRef = useRef(status.dir)
  const focusConsumed = useRef('')
  const focusScrollPending = useRef(false)
  previewRef.current = onPreview
  selectedRef.current = selected

  const searchKey = JSON.stringify([status.dir, scope, query.trim(), pathFilter || '', searchMode,
    regex, caseSensitive, since || '', until || '', committer || ''])
  const logRequest = {
    dir: status.dir, scope, limit: PAGE_SIZE, query: query.trim() || undefined,
    ...(pathFilter ? { path: pathFilter, follow: true } : {}),
    ...(content ? { searchMode } : {}),
    ...(regex ? { regex } : {}),
    ...(caseSensitive ? { caseSensitive } : {}),
    ...(since ? { since } : {}),
    ...(until ? { until } : {}),
    ...(committer ? { committer } : {})
  }
  currentSearchKey.current = searchKey
  const disabled = actions.busy || status.ownership !== 'writable-main'
  const hasConflict = Boolean(status.conflictKind || status.conflictFiles.length)

  function selectCommit(hash: string) {
    if (selectedRef.current === hash) return
    selectedRef.current = hash
    detailSequence.current++
    setSelected(hash)
    setDetail(undefined)
    setDetailError('')
    previewRef.current(undefined)
  }

  function chooseCommit(hash: string, multi = false) {
    onSelect()
    if (multi && onCompareRefs) {
      const prevSelected = selectedRef.current
      setComparePick(previous => {
        if (previous.includes(hash)) return previous.filter(item => item !== hash)
        const base = previous.length ? previous : (prevSelected && prevSelected !== hash ? [prevSelected] : [])
        return [...base, hash].slice(-2)
      })
      selectCommit(hash)
      return
    }
    setComparePick([])
    selectCommit(hash)
    if (pathFilter) {
      const target = log.commits.find(item => item.hash === hash)
      const fileAtCommit = target?.filePath || pathFilter
      previewRef.current({ dir: status.dir, scope: 'commit', baseRef: hash, file: fileAtCommit })
    }
  }

  const stagedCount = status.staged?.length ?? 0
  const unstagedCount = (status.unstaged?.length ?? 0) + (status.untracked?.length ?? 0)
  const showUncommitted = !pathFilter && (stagedCount > 0 || unstagedCount > 0)
  const pseudoOffset = showUncommitted ? 1 : 0

  function scrollCommitIntoView(index: number) {
    const element = listRef.current
    if (!element) return
    const top = (index + pseudoOffset) * ROW_HEIGHT
    if (top < element.scrollTop) element.scrollTop = top
    else if (top + ROW_HEIGHT > element.scrollTop + element.clientHeight) element.scrollTop = top + ROW_HEIGHT - element.clientHeight
  }

  function focusCommitRow(hash: string) {
    // rAF 等待虚拟列表按新滚动位置重渲染后再查找目标行；行被虚拟化裁剪时找不到属正常。
    window.requestAnimationFrame(() => {
      listRef.current?.querySelector<HTMLElement>(`[data-sha="${hash}"]`)?.focus()
    })
  }

  // 键盘导航：↑/↓ 移动选中提交，Home/End 跳到首/尾；事件绑在列表容器上，
  // 焦点行被虚拟化卸载后仍可继续导航。
  function handleListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const commits = log.commits
    if (!commits.length) return
    const currentIdx = commits.findIndex(item => item.hash === selectedRef.current)
    let nextIdx = -1
    if (event.key === 'ArrowDown') nextIdx = Math.min(commits.length - 1, currentIdx + 1)
    else if (event.key === 'ArrowUp') nextIdx = Math.max(0, currentIdx < 0 ? 0 : currentIdx - 1)
    else if (event.key === 'Home') nextIdx = 0
    else if (event.key === 'End') nextIdx = commits.length - 1
    else return
    event.preventDefault()
    const target = commits[nextIdx]
    if (!target) return
    if (target.hash !== selectedRef.current) {
      chooseCommit(target.hash)
      scrollCommitIntoView(nextIdx)
    }
    focusCommitRow(target.hash)
  }

  // 定位提交：每个 focusCommitSha 只消费一次（选中 + 滚动定位），
  // 避免分页追加等 commits 变化把用户后续的手动选择反复拉回定位提交。
  useEffect(() => {
    if (!focusCommitSha) {
      focusConsumed.current = ''
      focusScrollPending.current = false
      return
    }
    if (focusConsumed.current === focusCommitSha) return
    focusConsumed.current = focusCommitSha
    focusScrollPending.current = true
    selectCommit(focusCommitSha)
  }, [focusCommitSha])

  useEffect(() => {
    if (!focusCommitSha || !focusScrollPending.current) return
    const idx = log.commits.findIndex(item => item.hash === focusCommitSha)
    if (idx < 0) return
    focusScrollPending.current = false
    if (listRef.current) listRef.current.scrollTop = Math.max(0, (idx + pseudoOffset) * ROW_HEIGHT - ROW_HEIGHT * 3)
  }, [focusCommitSha, log.commits, pseudoOffset])

  // 切换仓库后，旧仓库的预览请求、双提交对比选择与文件筛选都已过期，立即清理，
  // 防止旧 diff 预览残留到新仓库视图上（logFile 由父组件持有，只能经 onPreview 清除）。
  useEffect(() => {
    if (knownDirRef.current === status.dir) return
    knownDirRef.current = status.dir
    setDraft(undefined)
    setHovered('')
    setComparePick([])
    setLocalRebaseCommit(null)
    previewRef.current(undefined)
    if (pathFilter && onClearPathFilter) onClearPathFilter()
  }, [status.dir, pathFilter, onClearPathFilter])

  function changeSearch(changes: Partial<HistorySearch>) {
    setDraft(undefined)
    if (draft) filterButton.current?.focus()
    const next = { ...search, ...changes }
    next.committer = next.committer.trim()
    if (searchMode === next.searchMode && regex === next.regex && search.caseSensitive === next.caseSensitive &&
      since === next.since && until === next.until && committer === next.committer) return
    invalidateSearch()
    setSearch(next)
  }

  function invalidateSearch() {
    onSelect()
    logSequence.current++
    loadingRef.current = true
    setHovered('')
    selectCommit('')
    setLog({ commits: [], nextSkip: 0, hasMore: false, loading: true })
  }

  useEffect(() => {
    const element = listRef.current
    if (!element) return
    const measure = () => setViewportHeight(element.clientHeight)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(element)
    window.addEventListener('resize', measure)
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
  }, [])

  useEffect(() => {
    if (scope.startsWith('refs/heads/') && !branches.some(branch => `refs/heads/${branch.name}` === scope)) {
      invalidateSearch()
      setScope('primary')
    }
  }, [branches, scope])

  function chooseScope(next: string) {
    setScope(next)
    try { window.localStorage.setItem(scopeKey, next.startsWith('refs/') ? 'primary' : next) } catch {}
  }

  useEffect(() => {
    const sequence = ++logSequence.current
    const sameSearch = lastSearchKey.current === searchKey
    const previous = sameSearch ? selectedRef.current : ''
    lastSearchKey.current = searchKey
    loadingRef.current = true
    setLog({ commits: [], nextSkip: 0, hasMore: false, loading: true })
    if (listRef.current) listRef.current.scrollTop = 0
    setScrollTop(0)
    if (!sameSearch) {
      if (!selectedRef.current) previewRef.current(undefined)
      selectCommit('')
    }

    const load = async () => {
      try {
        if (typeof api.log !== 'function') throw new Error('当前版本不支持查看提交历史')
        const result = await api.log({ ...logRequest, skip: 0 })
        if (sequence !== logSequence.current || searchKey !== currentSearchKey.current) return
        if (!result.ok) {
          // 旧主进程不认识 primary，会当成分支名查找
          if (scope === 'primary' && result.code === 'not-found') { setScope('all'); return }
          setLog({ commits: [], nextSkip: 0, hasMore: false, loading: false, error: result.error })
          selectCommit('')
          return
        }
        const { commits, nextSkip, hasMore, snapshotTips, unpushed } = result.data
        setLog({ commits, snapshotTips, unpushed, nextSkip, hasMore: hasMore && nextSkip > 0, loading: false })
        const nextSelected = focusCommitSha && commits.some(commit => commit.hash === focusCommitSha)
          ? focusCommitSha
          : commits.some(commit => commit.hash === previous) ? previous : commits[0]?.hash || ''
        selectCommit(nextSelected)
        if (pathFilter && nextSelected) {
          const picked = commits.find(commit => commit.hash === nextSelected)
          previewRef.current({ dir: status.dir, scope: 'commit', baseRef: nextSelected, file: picked?.filePath || pathFilter })
        }
      } catch (error) {
        if (sequence !== logSequence.current || searchKey !== currentSearchKey.current) return
        setLog({ commits: [], nextSkip: 0, hasMore: false, loading: false, error: String(error) })
        selectCommit('')
      } finally {
        if (sequence === logSequence.current && searchKey === currentSearchKey.current) loadingRef.current = false
      }
    }
    const timer = window.setTimeout(() => { void load() }, query.trim() ? 250 : 0)
    return () => { window.clearTimeout(timer); logSequence.current++ }
  }, [api, status.dir, status.headSha, status.branch, status.detached, scope, query, pathFilter, searchKey, revision, reload])

  useEffect(() => {
    const sequence = ++detailSequence.current
    setDetail(undefined)
    setDetailError('')
    if (!selected) return
    const load = async () => {
      try {
        if (typeof api.commitDetail !== 'function') throw new Error('当前版本不支持查看提交详情')
        const result = await api.commitDetail({ dir: status.dir, commitSha: selected })
        if (sequence !== detailSequence.current) return
        if (result.ok) setDetail(result.data)
        else setDetailError(result.error)
      } catch (error) {
        if (sequence === detailSequence.current) setDetailError(String(error))
      }
    }
    void load()
    return () => { detailSequence.current++ }
  }, [api, status.dir, selected])

  async function loadMore() {
    if (loadingRef.current || !log.hasMore || typeof api.log !== 'function') return
    loadingRef.current = true
    const sequence = logSequence.current
    const skip = log.nextSkip
    setLog(previous => ({ ...previous, loading: true, error: undefined }))
    try {
      const result = await api.log({ ...logRequest, skip, snapshotTips: log.snapshotTips })
      if (sequence !== logSequence.current || searchKey !== currentSearchKey.current) return
      if (!result.ok) {
        setLog(previous => ({ ...previous, loading: false, error: result.error }))
        return
      }
      if (!selectedRef.current && result.data.commits.length) selectCommit(result.data.commits[0].hash)
      setLog(previous => {
        const seen = new Set(previous.commits.map(commit => commit.hash))
        const appended = result.data.commits.filter(commit => {
          if (seen.has(commit.hash)) return false
          seen.add(commit.hash)
          return true
        })
        return {
          snapshotTips: previous.snapshotTips,
          commits: [...previous.commits, ...appended],
          nextSkip: result.data.nextSkip,
          hasMore: result.data.hasMore && result.data.nextSkip > skip,
          loading: false
        }
      })
    } catch (error) {
      if (sequence === logSequence.current && searchKey === currentSearchKey.current) setLog(previous => ({ ...previous, loading: false, error: String(error) }))
    } finally {
      if (sequence === logSequence.current && searchKey === currentSearchKey.current) loadingRef.current = false
    }
  }

  const lanes = useMemo(() => computeCommitLanes(log.commits), [log.commits])
  const unpushedSet = useMemo(() => new Set(log.unpushed ?? []), [log.unpushed])
  const headAncestors = useMemo(() => {
    const set = new Set<string>()
    if (!status.headSha || status.unborn || !log.commits.length) return set
    if (scope === 'current' || (!status.detached && status.branch && scope === `refs/heads/${status.branch}`)) {
      for (const item of log.commits) set.add(item.hash)
      return set
    }
    const byHash = new Map(log.commits.map(item => [item.hash, item]))
    if (!byHash.has(status.headSha)) return set
    const queue = [status.headSha]
    while (queue.length) {
      const sha = queue.pop()!
      if (set.has(sha)) continue
      set.add(sha)
      const item = byHash.get(sha)
      if (item) {
        for (const parent of item.parents) {
          if (!set.has(parent)) queue.push(parent)
        }
      }
    }
    return set
  }, [log.commits, status.headSha, status.unborn, status.detached, status.branch, scope])
  const activeHighlightSha = useMemo(() => {
    if (hovered && log.commits.some(commit => commit.hash === hovered)) return hovered
    if (selected && log.commits.some(commit => commit.hash === selected)) return selected
    return ''
  }, [hovered, selected, log.commits])
  const lineage = useMemo(
    () => (activeHighlightSha ? traceCommitLineage(lanes, activeHighlightSha) : undefined),
    [lanes, activeHighlightSha]
  )
  const vStart = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN)
  const vEnd = Math.min(pseudoOffset + log.commits.length, Math.ceil((scrollTop + (viewportHeight || FALLBACK_HEIGHT)) / ROW_HEIGHT) + OVERSCAN)
  const start = Math.max(0, vStart - pseudoOffset)
  const end = Math.max(0, vEnd - pseudoOffset)
  const pseudoGraphWidth = laneX(0) + LANE_START + 4

  const copy = copyGitText

  async function commitOp(op: 'checkout' | 'cherry-pick' | 'revert', commit: GitLogCommit) {
    if (op !== 'checkout' && commit.parents.length > 1) return
    const shortHash = commit.shortHash || commit.hash.slice(0, 7)
    const prompts = {
      checkout: ['检出此提交？', `将检出 ${shortHash} 并进入分离 HEAD 状态。`, '检出'],
      'cherry-pick': ['拣选此提交？', `将 ${shortHash} 拣选到当前分支，可能产生冲突。`, '拣选'],
      revert: ['还原此提交？', `将创建还原 ${shortHash} 的新提交，可能产生冲突。`, '还原']
    }
    const opLabels = {
      checkout: `正在检出提交 ${shortHash}…`,
      'cherry-pick': `正在拣选提交 ${shortHash}…`,
      revert: `正在撤销提交 ${shortHash}…`
    } as const
    const [title, body, confirmText] = prompts[op]
    if (!await actions.confirm(title, body, confirmText)) return
    const result = await actions.run(() => api.commitOp({
      dir: status.dir, op, commitSha: commit.hash, ...expectedRevision(status)
    }), { label: opLabels[op] })
    if (result) ui.toast.success(result.summary)
  }

  function explain(commit: GitLogCommit) {
    void actions.dispatch({ action: 'explain-commit', commitSha: commit.hash })
  }

  async function createFixup(commit: GitLogCommit) {
    if (disabled || stagedCount === 0 || !headAncestors.has(commit.hash)) return
    const shortHash = commit.shortHash || commit.hash.slice(0, 7)
    if (!await actions.confirm(
      '创建修补提交？',
      `将当前已暂存的 ${stagedCount} 个文件改动记为 fixup! 提交（目标 ${shortHash} · ${commit.subject}），变基时会自动并入该提交。`,
      '创建修补提交'
    )) return
    const result = await actions.run(() => api.commitOp({
      dir: status.dir, op: 'fixup', commitSha: commit.hash, ...expectedRevision(status)
    }), { label: `正在为 ${shortHash} 创建修补提交…` })
    if (result) ui.toast.success(result.summary)
  }

  async function checkoutFile(commitSha: string, file: string) {
    if (disabled) return
    if (!await actions.confirm('还原此文件到此提交版本？', formatFileConfirmBody(`将使用 ${commitSha.slice(0, 7)} 中的版本覆盖工作区和暂存区文件，当前改动可能丢失：`, [file]), '还原文件')) return
    const result = await actions.run(() => api.commitOp({
      dir: status.dir, op: 'checkout-file', commitSha, file, ...expectedRevision(status)
    }), { label: '正在还原历史文件版本…' })
    if (result) ui.toast.success(result.summary)
  }

  function commitMenu(commit: GitLogCommit): GitMenuItem[] {
    const mergeHint = commit.parents.length > 1 ? MERGE_HINT : undefined
    const onCurrentBranch = headAncestors.has(commit.hash)
    const rebaseDisabled = disabled || !onCurrentBranch || status.detached || status.unborn || hasConflict
    const fixupDisabled = disabled || stagedCount === 0 || !onCurrentBranch
    const hasTwoPicked = comparePick.length === 2 && comparePick.includes(commit.hash)
    const compareItems: GitMenuItem[] = onCompareRefs ? [
      ...(hasTwoPicked ? [{
        icon: GitCompareArrows, label: '对比这两次提交',
        title: `对比 ${comparePick[0].slice(0, 7)} 与 ${comparePick[1].slice(0, 7)} 的全部改动`,
        action: () => onCompareRefs(comparePick[0], comparePick[1])
      }] : []),
      ...(status.headSha && commit.hash !== status.headSha ? [{
        icon: GitCompareArrows, label: '与当前 HEAD 对比',
        title: `对比此提交 (${commit.shortHash || commit.hash.slice(0, 7)}) 与当前 HEAD 的差异`,
        action: () => onCompareRefs(commit.hash, status.branch || status.headSha)
      }] : []),
      { divider: true as const }
    ] : []
    return [
      ...compareItems,
      { icon: GitCommitHorizontal, label: `检出提交 ${commit.shortHash || commit.hash.slice(0, 7)}`, title: '检出此提交到工作区（分离 HEAD 状态，Checkout）', disabled, action: () => void commitOp('checkout', commit) },
      { icon: GitBranchPlus, label: '在此提交新建分支…', disabled, action: () => actions.createBranch(commit.hash) },
      { icon: Tag, label: '在此提交打标签…', title: '为此提交创建版本标签 (Tag)', disabled, action: () => actions.createTag(commit.hash) },
      { divider: true },
      {
        icon: ListOrdered,
        label: '从此提交开始交互式变基…',
        title: '重排、合并、改写这之后的提交（Rebase -i）',
        disabled: rebaseDisabled,
        action: () => {
          if (onRebaseInteractive) onRebaseInteractive(commit)
          else setLocalRebaseCommit(commit)
        }
      },
      {
        icon: Wrench,
        label: '为此提交创建修补提交',
        title: '把当前暂存的改动记为 fixup! 提交，变基时自动并进去',
        disabled: fixupDisabled,
        action: () => void createFixup(commit)
      },
      { divider: true },
      { icon: Cherry, label: '拣选到当前分支', title: mergeHint || '把此提交的改动复制到当前分支 (Cherry-Pick)', disabled: disabled || !!mergeHint, action: () => void commitOp('cherry-pick', commit) },
      { icon: Undo2, label: '撤销此提交（新建还原提交）', title: mergeHint || '生成一条反向提交来抵消此提交改动 (Revert)', disabled: disabled || !!mergeHint, action: () => void commitOp('revert', commit) },
      { icon: RotateCcw, label: '重置当前分支到此提交…', title: '将当前分支指针回退到此提交，支持软/混合/硬重置 (Reset)', disabled, danger: true, action: () => actions.reset(commit.hash) },
      { divider: true },
      { icon: Copy, label: '复制完整提交哈希 (Hash)', action: () => void copy(commit.hash, 'Hash') },
      { label: '让 Agent 解释此次提交', ai: true, disabled: actions.busy, action: () => explain(commit) }
    ]
  }

  function fileMenu(paths: string[], path: string): GitMenuItem[] {
    const commit = detail?.hash === selected ? detail : undefined
    const files = paths.length ? paths : [path]
    return [
      { icon: RotateCcw, label: '还原此文件到此提交版本', title: '用当前历史提交中的文件内容覆盖工作区', danger: true, disabled: disabled || !commit, action: () => { if (commit) void checkoutFile(commit.hash, path) } },
      { divider: true },
      { icon: History, label: '查看此文件提交历史', title: '在提交历史中筛选仅修改过此文件的提交（追踪重命名 --follow）', disabled: !onFileHistory, action: () => onFileHistory?.(path) },
      { icon: ScanSearch, label: '查看此版本逐行追溯 (Blame)', title: '追溯此提交版本下该文件每一行的来源提交与作者', disabled: !onOpenBlame || !commit, action: () => { if (commit) onOpenBlame?.(path, commit.hash) } },
      { icon: ExternalLink, label: '打开文件（默认程序）', disabled: typeof api.revealFile !== 'function', action: () => void revealGitFile(api, status.dir, path, true) },
      { icon: FolderSearch, label: '在资源管理器中定位', disabled: typeof api.revealFile !== 'function', action: () => void revealGitFile(api, status.dir, path) },
      { divider: true },
      { icon: Copy, label: '复制相对路径', kbd: 'Ctrl+C', action: () => void copy(files.join('\n'), '路径') },
      { icon: Copy, label: '复制绝对路径', action: () => void copy(files.map(file => absoluteGitFilePath(status.dir, file)).join('\n'), '绝对路径') },
      { icon: Copy, label: '复制文件名', action: () => void copy(files.map(gitFileName).join('\n'), '文件名') },
      { divider: true },
      { label: '让 Agent 解释此次提交', ai: true, disabled: actions.busy || !commit, action: () => { if (commit) void actions.dispatch({ action: 'explain-commit', commitSha: commit.hash, files }) } }
    ]
  }

  const currentCommit = detail?.hash === selected ? detail : undefined
  const mergeHint = currentCommit && currentCommit.parents.length > 1 ? MERGE_HINT : undefined

  return <div className="gw-log-wrap" id="viewLog">
    <div className="gw-log-left">
      <div className="gw-log-filter" role="search" aria-label="提交历史筛选">
        {pathFilter && <button type="button" className="gw-filter-chip" title={`${pathFilter}（已开启 --follow 追踪重命名）`} aria-label={`清除文件筛选 ${pathFilter}`}
          disabled={!onClearPathFilter} onClick={() => { invalidateSearch(); onClearPathFilter?.() }}><FileText size={13} aria-hidden="true" /><span>{pathFilter}</span><X size={12} aria-hidden="true" /></button>}
        {pathFilter && onOpenBlame && <GitTooltip title="追溯此文件 (Blame)" desc="打开此文件的逐行修改追溯视图">
          <button type="button" className="gw-btn gw-btn-sm" onClick={() => onOpenBlame(pathFilter)}>追溯</button>
        </GitTooltip>}
        <input type="search" aria-label={content ? '搜索改动内容' : '搜索提交'}
          placeholder={content ? '搜索增删了该内容的提交…' : '搜索提交信息 / 作者 / Hash…'}
          value={query} onChange={event => { invalidateSearch(); setQuery(event.target.value) }} />
        <div className="gw-seg gw-search-modes" role="radiogroup" aria-label="搜索模式">
          <button type="button" aria-pressed={!content} onClick={() => changeSearch({ searchMode: 'message' })}>提交信息</button>
          <button type="button" aria-pressed={content} onClick={() => changeSearch({ searchMode: 'content' })}>改动内容</button>
        </div>
        <button ref={filterButton} type="button" aria-expanded={Boolean(draft)} aria-haspopup="dialog"
          className={`gw-btn gw-btn-sm${filterCount ? ' gw-btn-primary' : ''}`}
          onClick={() => setDraft(draft ? undefined : search)}>筛选{filterCount ? ` · ${filterCount}` : ''}</button>
        {draft && <GitHistorySearchOptions value={draft} mode={searchMode} trigger={filterButton}
          onChange={setDraft} onApply={() => changeSearch(draft)} onReset={() => changeSearch(defaultOptions)}
          onClose={() => setDraft(undefined)} />}
        <select className="gw-select" aria-label="提交范围" value={scope}
          onChange={event => { invalidateSearch(); chooseScope(event.target.value) }}>
          <option value="primary">常用分支</option>
          <option value="all">全部，含任务分支和标签</option>
          <option value="current">仅当前分支{status.branch ? ` (${status.branch})` : ''}</option>
          {branches.map(branch => <option key={branch.name} value={`refs/heads/${branch.name}`}>{branch.name}</option>)}
        </select>
        {regex && <SearchChip onRemove={() => changeSearch({ regex: false })}>正则</SearchChip>}
        {caseSensitive && <SearchChip onRemove={() => changeSearch({ caseSensitive: false })}>区分大小写</SearchChip>}
        {(since || until) && <SearchChip onRemove={() => changeSearch({ since: '', until: '' })}>
          {since && until ? `${since} → ${until}` : since || until}
        </SearchChip>}
        {committer && <SearchChip onRemove={() => changeSearch({ committer: '' })}>{`提交者: ${committer}`}</SearchChip>}
        {/^[0-9a-f]{7,64}$/i.test(query.trim()) && <span className="gw-search-hint">按 Hash 前缀精确匹配</span>}
        {onCompareRefs && <span className="gw-log-hint">Ctrl 选择两条对比</span>}
      </div>
      {comparePick.length === 2 && onCompareRefs && <div className="gw-compare-pick-bar" role="status">
        <span>已选 2 个提交：<code className="gw-mono">{comparePick[0].slice(0, 7)}</code> ↔ <code className="gw-mono">{comparePick[1].slice(0, 7)}</code></span>
        <div className="gw-spacer" />
        <button type="button" className="gw-btn gw-btn-sm gw-btn-primary" onClick={() => onCompareRefs(comparePick[0], comparePick[1])}>对比这两次提交</button>
        <button type="button" className="gw-btn gw-btn-sm gw-btn-ghost" onClick={() => setComparePick([])}>取消</button>
      </div>}
      <div className="gw-graph-list" ref={listRef} tabIndex={-1} onKeyDown={handleListKeyDown} onMouseLeave={() => setHovered('')} onScroll={event => {
        const element = event.currentTarget
        setScrollTop(element.scrollTop)
        if (element.clientHeight > 0 && element.scrollHeight - element.scrollTop - element.clientHeight <= ROW_HEIGHT * OVERSCAN) void loadMore()
      }}>
        <div aria-hidden="true" style={{ height: vStart * ROW_HEIGHT }} />
        {showUncommitted && vStart === 0 && vEnd > 0 && (
          <div
            className="gw-commit-row is-pseudo"
            role="button"
            tabIndex={0}
            title="点击切到工作区变更"
            style={{ height: ROW_HEIGHT, gridTemplateColumns: `${pseudoGraphWidth}px minmax(180px, 1fr) var(--gw-log-meta, 112px 72px 86px)` }}
            onClick={() => onOpenWorkingTree?.()}
            onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onOpenWorkingTree?.()
              }
            }}
          >
            <UncommittedGraph
              width={pseudoGraphWidth - 4}
              hasCommits={log.commits.length > 0}
              active={!lineage || (lanes.length > 0 && lineage.rows.has(0))}
              hasLineage={Boolean(lineage)}
            />
            <div className="gw-commit-msg">
              {stagedCount > 0 && <span className="gw-ref-chip gw-chip-staged">已暂存 {stagedCount}</span>}
              {unstagedCount > 0 && <span className="gw-ref-chip gw-chip-unstaged">未暂存 {unstagedCount}</span>}
              <span className="gw-clip" title="未提交改动">未提交改动</span>
            </div>
            <span className="gw-faint gw-clip">工作区</span>
            <span className="gw-mono gw-faint">—</span>
            <span className="gw-faint">现在</span>
          </div>
        )}
        {log.commits.slice(start, end).map((commit, offset) => {
          const rowIndex = start + offset
          const lane = lanes[rowIndex]
          // 每行只占自己需要的宽度，提交说明紧跟在分支线后面
          const graphWidth = laneX(lane.laneCount - 1) + LANE_START + 4
          const isSelected = commit.hash === selected
          const isComparePicked = comparePick.includes(commit.hash)
          const isHead = commit.refs.some(ref => ref.isHead || ref.kind === 'head') || commit.hash === status.headSha
          const isUnpushed = unpushedSet.has(commit.hash)
          return <div key={commit.hash} data-sha={commit.hash} className={`gw-commit-row${isSelected ? ' selected' : ''}${isComparePicked ? ' compare-picked' : ''}${isUnpushed ? ' is-unpushed' : ''}`}
            role="button" tabIndex={0} aria-pressed={isSelected || isComparePicked}
            style={{ height: ROW_HEIGHT, gridTemplateColumns: `${graphWidth}px minmax(180px, 1fr) var(--gw-log-meta, 112px 72px 86px)` }}
            onMouseEnter={() => setHovered(commit.hash)}
            onMouseLeave={() => setHovered(current => (current === commit.hash ? '' : current))}
            onClick={event => chooseCommit(commit.hash, event.ctrlKey || event.metaKey)} onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); chooseCommit(commit.hash, event.ctrlKey || event.metaKey) }
            }} onContextMenu={event => {
              if (!isComparePicked) chooseCommit(commit.hash)
              open(event, commitMenu(commit), { describe: true })
            }}>
            <CommitGraph lane={lane} rowIndex={rowIndex} width={graphWidth - 4} head={isHead} lineage={lineage} topUncommitted={showUncommitted && rowIndex === 0} />
            <div className="gw-commit-msg">
              {isUnpushed && <span className="gw-ref-chip gw-chip-unpushed" title="尚未推送到任何远端">待推送</span>}
              {commit.refs.slice(0, MAX_REFS).map((ref, index) => <span key={`${ref.kind}-${ref.name}-${index}`} className={`gw-ref-chip ${refClass(ref)}`} title={refLabel(ref)}>{refLabel(ref)}</span>)}
              {commit.refs.length > MAX_REFS && <span className="gw-ref-chip gw-ref-remote" title={commit.refs.slice(MAX_REFS).map(refLabel).join('\n')}>+{commit.refs.length - MAX_REFS}</span>}
              {pathFilter && commit.fileOrigPath && <span className="gw-ref-chip gw-ref-remote" title={`重命名：${commit.fileOrigPath} → ${commit.filePath || pathFilter}`}>原名：{commit.fileOrigPath}</span>}
              {pathFilter && !commit.fileOrigPath && commit.filePath && commit.filePath !== pathFilter && <span className="gw-ref-chip gw-ref-remote" title={`当时路径：${commit.filePath}`}>{commit.filePath}</span>}
              <span className="gw-clip" title={commit.subject}>{commit.subject}</span>
            </div>
            <span className="gw-dim gw-author" title={commit.authorEmail ? `${commit.author} <${commit.authorEmail}>` : commit.author}><AuthorMark author={commit.author} /><span className="gw-clip">{commit.author}</span></span>
            <span className="gw-mono gw-faint" title={commit.hash}>{commit.shortHash || commit.hash.slice(0, 7)}</span>
            <span className="gw-faint" title={commit.authorDate}>{formatRelativeTime(commit.authorDate)}</span>
          </div>
        })}
        <div aria-hidden="true" style={{ height: Math.max(0, log.commits.length - end) * ROW_HEIGHT }} />
        {log.error && <div className="gw-log-state is-error">
          <div className="gw-empty" role="alert">{log.error}</div>
          <button className="gw-btn gw-btn-sm" onClick={() => setRevision(value => value + 1)}>重试</button>
        </div>}
        {!log.commits.length && !log.loading && !log.error && <div className="gw-log-state gw-empty">没有符合条件的提交</div>}
        {log.loading && <div className="gw-log-state gw-empty" role="status"><span className="gw-log-spin" aria-hidden="true" />正在读取提交…</div>}
        {log.hasMore && !log.error && <button className="gw-btn gw-btn-sm" disabled={log.loading} onClick={() => void loadMore()}>加载更多</button>}
      </div>
    </div>
    <div {...splitter} className={['gw-splitter-v', splitter.className].filter(Boolean).join(' ')} title="拖动调整详情栏宽度（双击复位）" />
    <div className="gw-log-right" style={{ width: size }}>
      {currentCommit ? <>
        <div className="gw-commit-meta">
          <div className="gw-commit-title">{currentCommit.subject}</div>
          {!!currentCommit.refs.length && <div className="gw-commit-refs">
            {currentCommit.refs.map((ref, index) => <span key={`${ref.kind}-${ref.name}-${index}`} className={`gw-ref-chip ${refClass(ref)}`} title={refLabel(ref)}>{refLabel(ref)}</span>)}
          </div>}
          {currentCommit.body && <div className="gw-commit-body gw-dim" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{currentCommit.body}</div>}
          <div className="gw-dim gw-author" title={currentCommit.authorEmail}><AuthorMark author={currentCommit.author} />{currentCommit.author} <span className="gw-faint" title={currentCommit.authorDate}>{formatFullTime(currentCommit.authorDate)}（{formatRelativeTime(currentCommit.authorDate)}）</span>
            <button type="button" className="gw-btn gw-btn-sm gw-copy-sha" title={`复制完整提交哈希：${currentCommit.hash}`} aria-label="复制哈希"
              onClick={() => void copy(currentCommit.hash, 'Hash')}><Copy size={12} aria-hidden="true" />{currentCommit.shortHash || currentCommit.hash.slice(0, 7)}</button>
          </div>
          <div className="gw-commit-actions">
            <GitTooltip title="Agent 解释提交" desc="派发 Agent 结合改动内容通俗总结本次提交的目的与影响">
              <button className="gw-btn gw-btn-sm gw-btn-ai" disabled={actions.busy} onClick={() => explain(currentCommit)}><Sparkles size={13} aria-hidden="true" />让 Agent 解释提交</button>
            </GitTooltip>
            <GitTooltip title="拣选 (Cherry-Pick)" desc={mergeHint || '把这条提交的改动单独复制到当前分支'}>
              <button className="gw-btn gw-btn-sm" disabled={disabled || !!mergeHint} onClick={() => void commitOp('cherry-pick', currentCommit)}><Cherry size={13} aria-hidden="true" />拣选</button>
            </GitTooltip>
            <GitTooltip title="撤销提交 (Revert)" desc={mergeHint || '创建一条新的反向提交来抵消本次改动'}>
              <button className="gw-btn gw-btn-sm" disabled={disabled || !!mergeHint} onClick={() => void commitOp('revert', currentCommit)}><Undo2 size={13} aria-hidden="true" />还原提交</button>
            </GitTooltip>
            <GitTooltip title="新建分支" desc="以此提交为起点创建一个新分支">
              <button className="gw-btn gw-btn-sm" disabled={disabled} onClick={() => actions.createBranch(currentCommit.hash)}><GitBranchPlus size={13} aria-hidden="true" />新建分支</button>
            </GitTooltip>
            <GitTooltip title="创建标签 (Tag)" desc="为这条提交打上版本标记">
              <button className="gw-btn gw-btn-sm" disabled={disabled} onClick={() => actions.createTag(currentCommit.hash)}><Tag size={13} aria-hidden="true" />打标签</button>
            </GitTooltip>
            <GitTooltip title="重置分支 (Reset)" desc="把当前分支回退到此提交（可选软/混合/硬重置）">
              <button className="gw-btn gw-btn-sm" disabled={disabled} onClick={() => actions.reset(currentCommit.hash)}><RotateCcw size={13} aria-hidden="true" />重置</button>
            </GitTooltip>
          </div>
        </div>
        <div className="gw-sec-bar"><span>提交改动文件</span><span className="gw-spacer" />
          <span>{currentCommit.files.length} 个文件{currentCommit.truncatedFiles ? '（已截断）' : ''}</span></div>
        <GitFileList key={currentCommit.hash} files={currentCommit.files} busy={actions.busy}
          onPreview={path => {
            onSelect()
            onPreview({ dir: status.dir, scope: 'commit', baseRef: currentCommit.hash, file: path })
          }}
          menuItems={fileMenu} onCopy={paths => void copy(paths.join('\n'), '路径')} />
      </> : <div className="gw-log-state gw-empty" role={detailError ? 'alert' : 'status'}>
        {selected && !detailError && <span className="gw-log-spin" aria-hidden="true" />}
        {detailError || (selected ? '正在读取提交详情…' : '选择提交以查看详情')}
      </div>}
    </div>
    {menu}
    {!onRebaseInteractive && localRebaseCommit && (
      <RebasePlanDialog status={status} ontoCommit={localRebaseCommit} actions={actions} onClose={() => setLocalRebaseCommit(null)} />
    )}
  </div>
}
