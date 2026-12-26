import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Goal, Issue, IssuePriority, IssueStatus, Task } from '../../../shared/types'
import type { Meeting } from '../../../shared/meeting'
import type { AgentInfo } from '../../../shared/contracts'
import { buildTaskLookup, resolveFamilyId } from '../../../shared/family'
import { publicTasksOf } from '../../../shared/task-visibility'
import { canTransitionIssue, validateIssueMove } from '../../../shared/taskflow'
import { useMeetings } from '../hooks/useMeetings'
import { useDeltaCatalog, type DeltaCatalogLifecycle, type DeltaCatalogSources } from '../hooks/useDeltaCatalog'
import { meetingForNavigation, meetingNavigationTasks, meetingPresentation, meetingRootId } from './meeting/meetingViewState'
import { bridge, fmtDuration, subscribeAgentsUpdated } from '../api'
import { ISSUE_STATUS_LABELS, TASK_STATUS_LABELS, isParkedQueued, isSuspendedRunning, PARKED_QUEUED_LABEL, SUSPENDED_RUNNING_LABEL, suspendedDetailLabel } from '../labels'
import {
  activeAdvFilterCount,
  advFilterSummary,
  CARD_COLOR_LABELS,
  collectAgentOptions,
  collectBackendOptions,
  collectLabelOptions,
  collectWorkdirOptions,
  EMPTY_ADV_FILTERS,
  isAdvFilterActive,
  isCardColorMode,
  matchesAdvFilters,
  nextCardColorMode,
  PRIORITY_LABELS,
  PRIORITY_ORDER
} from './board/boardFilters'
import type { BoardAdvFilters, CardColorMode } from './board/boardFilters'
import { taskService } from '../task-service'
import { ui } from '../ui/interaction-center'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { IssueIdChip } from '../ui/IssueIdChip'
import { EmptyState } from '../ui/EmptyState'
import { ForkIssueModal } from './ForkIssueModal'
import { TransferIssueModal } from './TransferIssueModal'
import { Ban, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, CircleDot, Clock3, Eye, GitFork, ListTodo, LoaderCircle, Pause, Pin, PinOff, Play, Plus, RefreshCw, RotateCw, Search, X } from 'lucide-react'
import { currentGitChanges } from '../../../shared/git-snapshot'

type CardKind = 'normal' | 'delegate' | 'handoff' | 'fork' | 'goal' | 'meeting'
export type BoardNode = { task: Task; issue?: Issue; children: BoardNode[] }
const KIND_LABELS: Record<CardKind, string> = { normal: '普通', delegate: '委派', handoff: '接力', fork: 'Fork', goal: '目标', meeting: '会议' }
const SIDE_COLUMNS = new Set<IssueStatus>(['backlog', 'blocked', 'cancelled'])
const DAY = 86_400_000
const EXPIRING_TITLE = '超过 30 天且全部执行终结的 Issue 会被自动清理；未完成工作始终保留'
/** 选中日期没有任何卡片时，列空态的统一提示 */
export const BOARD_EMPTY_DAY_HINT = '这一天没有 Issue'
export const BOARD_EMPTY_ALL_HINT = '还没有 Issue'
const COLUMNS: { key: IssueStatus; label: string; icon: typeof Clock3 }[] = [
  { key: 'backlog', label: ISSUE_STATUS_LABELS.backlog, icon: ListTodo },
  { key: 'todo', label: ISSUE_STATUS_LABELS.todo, icon: Clock3 },
  { key: 'in_progress', label: ISSUE_STATUS_LABELS.in_progress, icon: CircleDot },
  { key: 'in_review', label: ISSUE_STATUS_LABELS.in_review, icon: Eye },
  { key: 'done', label: ISSUE_STATUS_LABELS.done, icon: CheckCircle2 },
  { key: 'blocked', label: ISSUE_STATUS_LABELS.blocked, icon: CircleAlert },
  { key: 'cancelled', label: ISSUE_STATUS_LABELS.cancelled, icon: Ban }
]

/** 本地时区当日 0 点：单日视图跨天归属的唯一基准 */
export function boardDayFloor(ts: number): number {
  return new Date(ts).setHours(0, 0, 0, 0)
}

/** 本地日期键 YYYY-MM-DD（日节头 DOM 标记 / 下拉选项展示） */
export function boardDayKey(floor: number): string {
  const day = new Date(floor)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`
}

/** 顶栏日期文案：今天·9月18日 / 9月15日，跨年补年份 */
export function formatBoardDay(floor: number, todayFloor: number): string {
  const day = new Date(floor)
  const monthDay = `${day.getMonth() + 1}月${day.getDate()}日`
  if (floor === todayFloor) return `今天·${monthDay}`
  return day.getFullYear() === new Date(todayFloor).getFullYear() ? monthDay : `${day.getFullYear()}年${monthDay}`
}

/** 单步日期导航：+1 向未来但钳在今天，-1 向过去不设上限（受 30 天保留窗自然约束） */
export function shiftBoardDay(floor: number, delta: number, todayFloor: number): number {
  return delta > 0 ? Math.min(floor + DAY, todayFloor) : floor - DAY
}

/** 时间戳是否归属选中日期（本地 0 点至次日 0 点） */
export function onBoardDay(ts: number, floor: number): boolean {
  return boardDayFloor(ts) === floor
}

/** 日期下拉选项：只列有卡片的日期（去重降序），空日期不列；超龄受保护日期自然保留 */
export function boardDayOptions(timestamps: number[]): number[] {
  return [...new Set(timestamps.map(boardDayFloor))].sort((a, b) => b - a)
}

/** 选中日期是否已越过 30 天保留窗（这一天还可见的卡都是受保护卡，节头出现「将自动清理」角标） */
export function isOverAgeDay(floor: number, todayFloor: number): boolean {
  return todayFloor - floor >= 30 * DAY
}

/** gitStat（git diff --stat 文本）→ 迷你卡改动徽标数据；无数据返回 undefined（次行跳过徽标） */
export function boardDiffStat(gitStat: string | undefined): { files: number; plus?: number; minus?: number } | undefined {
  if (!gitStat) return undefined
  const lines = gitStat.split('\n')
  const files = lines.filter((line) => line.includes('|')).length
  const summary = lines.find((line) => /files? changed/.test(line)) ?? ''
  const plus = summary.match(/(\d+) insertions?/)
  const minus = summary.match(/(\d+) deletions?/)
  if (!files && !plus && !minus) return undefined
  return { files, plus: plus ? Number(plus[1]) : undefined, minus: minus ? Number(minus[1]) : undefined }
}

export function relativeBoardTime(ts: number, now: number): string {
  const diff = Math.max(0, now - ts)
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < DAY) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / DAY)} 天前`
}

export function boardCardKind(task: Task, issue: Issue | undefined, goalIssues: Set<string>, meetingIssues: Set<string>): CardKind {
  if (task.id.startsWith('meeting:') && task.backend === 'meeting') return 'meeting'
  if (issue && meetingIssues.has(issue.id)) return 'meeting'
  if (task.goalId || (issue && goalIssues.has(issue.id))) return 'goal'
  if (task.trigger === 'handoff') return 'handoff'
  if (task.forkedFromTaskId || issue?.forkedFromIssueId) return 'fork'
  if (task.parentTaskId || issue?.createdBy === 'agent') return 'delegate'
  return 'normal'
}

/** Historical leader runs resolve to the current card of the same Issue. */
export function buildBoardTree(tasks: Task[], issues: Issue[]): { roots: BoardNode[]; orphans: BoardNode[] } {
  const byIssue = new Map(issues.map((issue) => [issue.id, issue]))
  const byTask = new Map(issues.map((issue) => [issue.taskId, issue]))
  const issueOf = (task: Task) => byIssue.get(task.issueId ?? `iss_${task.id}`) ?? byTask.get(task.id)
  const visibleTasks = publicTasksOf(tasks)
  const taskById = new Map(tasks.map((task) => [task.id, task]))
  const nodes = new Map<string, BoardNode>()
  for (const task of visibleTasks) {
    const issue = issueOf(task)
    if (issue && issue.taskId !== task.id) continue
    if (!issue && !task.parentTaskId) continue
    nodes.set(task.id, { task, issue, children: [] })
  }
  const aliases = new Map(visibleTasks.map((task) => [task.id, nodes.get(issueOf(task)?.taskId ?? task.id)]))
  const roots: BoardNode[] = []
  const orphans: BoardNode[] = []
  for (const node of nodes.values()) {
    let parentId = node.task.parentTaskId
    if (!parentId) { roots.push(node); continue }
    const parentPath = new Set([node.task.id])
    let parent: BoardNode | undefined
    while (parentId && !parentPath.has(parentId)) {
      parentPath.add(parentId)
      parent = aliases.get(parentId)
      if (parent) break
      parentId = taskById.get(parentId)?.parentTaskId
    }
    const seen = new Set([node.task.id])
    let ancestor = parent
    while (ancestor && !seen.has(ancestor.task.id)) {
      seen.add(ancestor.task.id)
      ancestor = ancestor.task.parentTaskId ? aliases.get(ancestor.task.parentTaskId) : undefined
    }
    if (parent && !ancestor) parent.children.push(node)
    else orphans.push(node)
  }
  return { roots, orphans }
}

export function buildMeetingBoardTree(tasks: Task[], issues: Issue[], meetings: Meeting[]) {
  const tree = buildBoardTree(tasks, issues)
  const retained = (node: BoardNode) => !meetingForNavigation(node.task.id, tasks, meetings)
  const meetingNodes = meetingNavigationTasks([], meetings, issues).map((task): BoardNode => {
    const meeting = meetings.find((item) => meetingRootId(item.id) === task.id)!
    const issue = meeting.ownsIssue === false ? undefined : issues.find((item) => item.id === meeting.issueId)
    return { task, issue, children: [] }
  })
  return { roots: [...tree.roots.filter(retained), ...meetingNodes], orphans: tree.orphans.filter(retained) }
}

function nodeStatus(node: BoardNode): IssueStatus {
  if (node.task.id.startsWith('meeting:')) return ({ queued: 'todo', running: 'in_progress', done: 'done', failed: 'blocked', cancelled: 'cancelled' } as const)[node.task.status]
  return node.issue?.status ?? ({ queued: 'todo', running: 'in_progress', done: 'done', failed: 'blocked', cancelled: 'cancelled' } as const)[node.task.status]
}
function updatedAt(node: BoardNode) { return node.issue?.updatedAt ?? node.task.endedAt ?? node.task.createdAt }
function elapsed(task: Task, now: number) {
  // 排队中/未启动/已停止但缺终止时间的任务不拿残留 startedAt 算假耗时
  if (task.status === 'queued' || !task.startedAt || (task.status !== 'running' && task.endedAt == null)) return '未开始'
  return fmtDuration(Math.max(0, (task.endedAt ?? now) - task.startedAt)) || '0s'
}
/** 后代子单扁平列表（带相对层级，供母单卡折叠项展示 L 标记） */
function descendantsFlat(node: BoardNode, level = 1): { node: BoardNode; level: number }[] {
  return node.children.flatMap((child) => [{ node: child, level }, ...descendantsFlat(child, level + 1)])
}

type TimeScope = 'active' | 'today' | '7d' | 'all' | 'day'
/** 唯一时间范围分段器的四项（role=tablist）；'day' 只是右侧纯日期导航的会话内瞬态，不属于分段器 */
const RANGE_SCOPES = ['active', 'today', '7d', 'all'] as const
const KIND_FILTERS = ['all', 'normal', 'delegate', 'handoff', 'fork', 'goal', 'meeting'] as const
const BOARD_FILTERS_KEY = 'agentdeck:board-filters:v2'
/** v1 旧键：只做一次性迁移，迁完不再回写（陈旧的 day / status / query 一律丢弃） */
const BOARD_FILTERS_LEGACY_KEY = 'agentdeck:board-filters:v1'
/** 会话内单日记忆：仅 timeScope==='day' 时写入，离开即删；重启应用自然回归干净默认 */
const BOARD_DAY_SESSION_KEY = 'agentdeck:board-day-session:v1'

interface BoardFilters {
  timeScope: TimeScope
  rootOnly: boolean
  kindFilter: CardKind | 'all'
  highlightRelated: boolean
  expandedSideCols: Set<IssueStatus>
  /** 卡片配色模式（按类型/按优先级/素色）——纯显示偏好 */
  cardColor: CardColorMode
  /** 多维筛选区是否收起 */
  filtersCollapsed: boolean
}

function readStorageRecord(key: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    return value as Record<string, unknown>
  } catch {
    return null
  }
}

/** 只读长期偏好：时间范围（永不含 'day'）、仅看主单、类型胶囊、同源高亮、已展开的旁路列、卡片配色、筛选区收起态 */
function readBoardFilters(): BoardFilters {
  const defaults: BoardFilters = {
    timeScope: 'today',
    rootOnly: false,
    kindFilter: 'all',
    highlightRelated: true,
    expandedSideCols: new Set<IssueStatus>(),
    cardColor: 'type',
    filtersCollapsed: false
  }
  const saved = readStorageRecord(BOARD_FILTERS_KEY)
  const legacy = saved ? null : readStorageRecord(BOARD_FILTERS_LEGACY_KEY)
  const source = saved ?? legacy
  if (!source) return defaults
  const timeScope = typeof source.timeScope === 'string' && (RANGE_SCOPES as readonly string[]).includes(source.timeScope)
    ? source.timeScope as TimeScope : defaults.timeScope
  const kindFilter = typeof source.kindFilter === 'string' && (KIND_FILTERS as readonly string[]).includes(source.kindFilter)
    ? source.kindFilter as CardKind | 'all' : defaults.kindFilter
  // v1 的「我发起的」来源范围等价于今天的主单视角：迁为 rootOnly；其余来源/状态/搜索词全部丢弃
  const rootOnly = typeof source.rootOnly === 'boolean' ? source.rootOnly : legacy?.scope === 'mine'
  const expanded = Array.isArray(source.expandedSideCols) ? source.expandedSideCols : []
  return {
    timeScope,
    rootOnly,
    kindFilter: rootOnly && kindFilter === 'delegate' ? 'all' : kindFilter,
    highlightRelated: typeof source.highlightRelated === 'boolean' ? source.highlightRelated : defaults.highlightRelated,
    expandedSideCols: new Set<IssueStatus>(expanded.filter((item): item is IssueStatus => SIDE_COLUMNS.has(item as IssueStatus))),
    cardColor: isCardColorMode(source.cardColor) ? source.cardColor : defaults.cardColor,
    filtersCollapsed: source.filtersCollapsed === true
  }
}

/** 会话内单日记忆（仅 'day' 态存在） */
function readSessionBoardDay(): number | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(BOARD_DAY_SESSION_KEY) ?? 'null')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const day = (value as Record<string, unknown>).selectedDay
    return typeof day === 'number' && Number.isFinite(day) && Number.isFinite(new Date(day).getTime()) ? boardDayFloor(day) : null
  } catch {
    return null
  }
}

interface FlatBoardCard {
  node: BoardNode
  rootId: string
  /** 统一家族身份：接力/转接/多层子单/会议归同族，看板同源高亮按它分组（rootId 仅保留兼容旧选择器） */
  familyId: string
  rootTitle: string
  parentTitle?: string
  depth: number
  isOrphan: boolean
  lineage: string
}

export function BoardView({ tasks, onOpen, onCreate }: { tasks: Task[]; onOpen: (id: string) => void; onCreate?: () => void }) {
  const [loading, setLoading] = useState(true)
  const [issuesLoaded, setIssuesLoaded] = useState(false)
  const [issuesError, setIssuesError] = useState<string | null>(null)
  const [savedFilters] = useState(readBoardFilters)
  const [sessionDay] = useState(readSessionBoardDay)
  // 搜索词绝不落盘：每次进入看板都是干净的搜索框
  const [query, setQuery] = useState('')
  const [rootOnly, setRootOnly] = useState(savedFilters.rootOnly)
  const [kindFilter, setKindFilter] = useState<CardKind | 'all'>(savedFilters.kindFilter)
  const [highlightRelated, setHighlightRelated] = useState(savedFilters.highlightRelated)
  const [hoveredFamilyId, setHoveredFamilyId] = useState<string | null>(null)
  const [expandedSideCols, setExpandedSideCols] = useState<Set<IssueStatus>>(() => savedFilters.expandedSideCols)
  // 多维组合筛选（优先级/队员/后端/工作区/标签/仅置顶）：会话内瞬态，与搜索词一样不落盘
  const [advFilters, setAdvFilters] = useState<BoardAdvFilters>(EMPTY_ADV_FILTERS)
  const [advOpen, setAdvOpen] = useState(!savedFilters.filtersCollapsed)
  const [cardColor, setCardColor] = useState<CardColorMode>(savedFilters.cardColor)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [goals, setGoals] = useState<Goal[]>([])
  const { meetings, error: meetingsError, refresh: refreshMeetings } = useMeetings()
  const [now, setNow] = useState(Date.now)
  // 时间范围唯一入口在左侧分段器；右侧只做纯单日导航（'day' 不落盘，仅同一会话内保鲜）
  const [timeScope, setTimeScope] = useState<TimeScope>(() => (sessionDay != null ? 'day' : savedFilters.timeScope))
  const [selectedDay, setSelectedDay] = useState<number | null>(() => sessionDay ?? boardDayFloor(Date.now()))
  /** localStorage 只记长期偏好：'day' 永不落盘，写入时回退到最近一次范围态 */
  const lastRangeScope = useRef<TimeScope>(savedFilters.timeScope === 'day' ? 'today' : savedFilters.timeScope)
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [dropTarget, setDropTarget] = useState<IssueStatus | null>(null)
  const [draggingTask, setDraggingTask] = useState<string | null>(null)
  const [expandedChildLists, setExpandedChildLists] = useState<Set<string>>(() => new Set())
  // 拖拽期间最后悬停的落点（列/药丸 + 是否非法）：非法列 dragover 不 preventDefault，drop 不触发，只能拖拽结束补 toast
  const lastHoverRef = useRef<{ column: IssueStatus; illegal: boolean } | null>(null)
  const [starting, setStarting] = useState<string | null>(null)
  const [transferTarget, setTransferTarget] = useState<{ task: Task; issue?: Issue } | null>(null)
  const [forkTarget, setForkTarget] = useState<{ task: Task; issue?: Issue } | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const issuesRequestRef = useRef(0)
  const issueSources = useMemo<DeltaCatalogSources<Issue>>(() => ({
    list: () => bridge.issues.list(),
    onChanged: (listener) => bridge.issues.onUpdated((payload) => {
      if (payload.issue) listener({ kind: 'upsert', item: payload.issue })
      else listener({ kind: 'remove', id: payload.issueId })
    })
  }), [])
  const issueLifecycle = useMemo<DeltaCatalogLifecycle>(() => ({
    onReadSuccess: () => { setIssuesLoaded(true); setIssuesError(null); setLoading(false) },
    onReadFailure: (cause) => { setIssuesError(cause instanceof Error ? cause.message : String(cause)); setLoading(false) }
  }), [])
  const { items: issues, refresh: reloadIssues, upsert: upsertIssue } = useDeltaCatalog<Issue>(
    (issue) => issue.id,
    (left, right) => right.updatedAt - left.updatedAt,
    issueSources,
    issueLifecycle
  )
  useInteractionLayer<HTMLDivElement>({ open: menu !== null, onClose: () => setMenu(null), kind: 'popover', name: 'board-card-menu', closeOnOutside: true, autoFocus: false, layerRef: menuRef })
  const refreshIssues = useCallback(async () => {
    const request = ++issuesRequestRef.current
    setLoading(true)
    await reloadIssues()
    if (request === issuesRequestRef.current) setLoading(false)
  }, [reloadIssues])
  useEffect(() => {
    const offTasks = bridge.tasks.onDeleted(() => { void refreshIssues() })
    const offGoals = bridge.goals.onUpdated((goal) => setGoals((cur) => cur.some((g) => g.id === goal.id) ? cur.map((g) => g.id === goal.id ? goal : g) : [...cur, goal]))
    const offGoalDeleted = bridge.goals.onDeleted((id) => setGoals((cur) => cur.filter((g) => g.id !== id)))
    void bridge.goals.list().then(setGoals).catch(() => {})
    // 队员花名册：筛选下拉与卡片署名用（拉一次 + 订阅增量，失败静默降级为按原始 id 展示）
    let acceptInitialRoster = true
    const offAgents = subscribeAgentsUpdated((list) => {
      acceptInitialRoster = false
      setAgents([...list])
    })
    void bridge.agents?.list?.().then((list) => {
      if (acceptInitialRoster) setAgents(list)
    }).catch(() => {})
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => {
      acceptInitialRoster = false
      offTasks(); offGoals(); offGoalDeleted(); offAgents(); window.clearInterval(timer)
      ++issuesRequestRef.current
    }
  }, [refreshIssues])
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    window.addEventListener('blur', close)
    return () => window.removeEventListener('blur', close)
  }, [menu])

  const byTask = useMemo(() => new Map(issues.map((issue) => [issue.taskId, issue])), [issues])
  const goalIssues = useMemo(() => new Set(goals.map((g) => g.issueId)), [goals])
  const meetingIssues = useMemo(() => new Set(meetings.filter((meeting) => meeting.ownsIssue !== false).map((meeting) => meeting.issueId)), [meetings])
  const meetingByRootId = useMemo(() => new Map(meetings.map((item) => [meetingRootId(item.id), item])), [meetings])
  const tree = useMemo(() => buildMeetingBoardTree(tasks, issues, meetings), [tasks, issues, meetings])
  const todayFloor = boardDayFloor(now)
  // 今天态与 todayFloor 严格绑定（跨零点自动跟上），绝不出现「选中今天」却停在昨天的分裂态
  useEffect(() => {
    if (timeScope === 'today') setSelectedDay(todayFloor)
  }, [timeScope, todayFloor])
  useEffect(() => {
    if (timeScope !== 'day') lastRangeScope.current = timeScope
    try {
      localStorage.setItem(BOARD_FILTERS_KEY, JSON.stringify({
        timeScope: lastRangeScope.current,
        rootOnly,
        kindFilter,
        highlightRelated,
        expandedSideCols: [...expandedSideCols],
        cardColor,
        filtersCollapsed: !advOpen
      }))
    } catch { /* Storage may be unavailable. */ }
  }, [timeScope, rootOnly, kindFilter, highlightRelated, expandedSideCols, cardColor, advOpen])
  // 单日记忆只在会话内保鲜：看历史日 → 点开详情 → 返回看板仍停在原日，重启应用自动回到默认
  useEffect(() => {
    try {
      if (timeScope === 'day' && selectedDay != null) sessionStorage.setItem(BOARD_DAY_SESSION_KEY, JSON.stringify({ selectedDay }))
      else sessionStorage.removeItem(BOARD_DAY_SESSION_KEY)
    } catch { /* Storage may be unavailable. */ }
  }, [selectedDay, timeScope])

  // 将委派子单/嵌套子单拆成独立类型卡片平铺上板，保留 rootId/depth/血缘来源供类型筛选与同源高亮；
  // familyId 按 resolveFamilyId 统一推导（meeting: 导航虚拟卡回退其 Issue 家族），接力/转接后仍同族联动
  const flatCards = useMemo<FlatBoardCard[]>(() => {
    const taskById = buildTaskLookup(tasks)
    const familyIdOf = (node: BoardNode, rootId: string): string =>
      node.task.id.startsWith('meeting:')
        ? node.issue?.familyId?.trim() || node.issue?.id || rootId
        : resolveFamilyId(node.task, taskById)
    const out: FlatBoardCard[] = []
    const walk = (node: BoardNode, rootId: string, rootTitle: string, parentTitle: string | undefined, depth: number, isOrphan: boolean) => {
      const title = node.issue?.title ?? node.task.title
      const lineage = depth === 0 ? '' : depth === 1 ? `来自 ${rootTitle}` : `L${depth} · ${parentTitle ?? rootTitle}`
      out.push({ node, rootId, familyId: familyIdOf(node, rootId), rootTitle, parentTitle, depth, isOrphan, lineage })
      for (const child of node.children) walk(child, rootId, rootTitle, title, depth + 1, isOrphan)
    }
    for (const root of tree.roots) walk(root, root.task.id, root.issue?.title ?? root.task.title, undefined, 0, false)
    for (const orphan of tree.orphans) walk(orphan, orphan.task.id, orphan.issue?.title ?? orphan.task.title, undefined, 0, true)
    return out
  }, [tree, tasks])

  const cardKindOf = useCallback(
    (entry: FlatBoardCard): CardKind => boardCardKind(entry.node.task, entry.node.issue, goalIssues, meetingIssues),
    [goalIssues, meetingIssues]
  )

  /**
   * 时间范围口径（用户已拍板）：
   * - active：所有未终态 + 今日已完成（不含已取消与历史已完成）；
   * - today：今天有更新；7d：最近 7 天有更新；all：全部保留窗口；day：指定单日。
   */
  const timeFilteredCards = useMemo(() => {
    return flatCards.filter((entry) => {
      const st = nodeStatus(entry.node)
      const ts = updatedAt(entry.node)
      if (timeScope === 'active') return (st !== 'done' && st !== 'cancelled') || (st === 'done' && onBoardDay(ts, todayFloor))
      if (timeScope === 'today') return onBoardDay(ts, todayFloor)
      if (timeScope === '7d') return now - ts <= 7 * DAY
      if (timeScope === 'day') return selectedDay == null ? true : onBoardDay(ts, selectedDay)
      return true
    })
  }, [flatCards, now, selectedDay, timeScope, todayFloor])

  const dayTotal = timeFilteredCards.length
  const overAgeDay = timeScope === 'day' && selectedDay != null && isOverAgeDay(selectedDay, todayFloor) && dayTotal > 0
  const dayCounts = useMemo(() => {
    const counts = new Map<number, number>()
    for (const entry of flatCards) {
      const floor = boardDayFloor(updatedAt(entry.node))
      counts.set(floor, (counts.get(floor) ?? 0) + 1)
    }
    return counts
  }, [flatCards])
  const dayOptions = useMemo(() => boardDayOptions(flatCards.map((entry) => updatedAt(entry.node))), [flatCards])
  /** 今天永远可选 + 有卡的日期；单日态把当前日也钉进去——哪怕这天 0 张卡，下拉也绝不回落第 0 项 */
  const selectableDays = useMemo(() => {
    const days = new Set<number>([todayFloor, ...dayOptions])
    if (timeScope === 'day' && selectedDay != null) days.add(selectedDay)
    return [...days].sort((a, b) => b - a)
  }, [dayOptions, selectedDay, timeScope, todayFloor])
  const dayNavPlaceholder = timeScope !== 'day' && timeScope !== 'today'
  const dayNavValue = timeScope === 'day' && selectedDay != null
    ? String(selectedDay)
    : timeScope === 'today' ? String(todayFloor) : ''
  const filtering = !!query.trim() || rootOnly || kindFilter !== 'all' || isAdvFilterActive(advFilters)

  const matchesCard = useCallback((entry: FlatBoardCard, applyKind: boolean): boolean => {
    const { task, issue } = entry.node
    // 「仅看主单」：隐藏委派子单（嵌套卡 / agent 建单 / 有母单的任务）
    if (rootOnly && (entry.depth > 0 || issue?.createdBy === 'agent' || !!task.parentTaskId)) return false
    // 多维组合筛选（优先级/队员/后端/工作区/标签/仅置顶）：与置顶条、列计数、子单列表共用同一口径
    if (!matchesAdvFilters(task, issue, advFilters)) return false
    if (applyKind && kindFilter !== 'all' && cardKindOf(entry) !== kindFilter) return false
    const q = query.trim().toLowerCase()
    if (!q) return true
    return `${issue?.identifier ?? ''} ${task.title} ${task.prompt} ${issue?.labels.join(' ') ?? ''} ${task.backend} ${entry.lineage}`.toLowerCase().includes(q)
  }, [advFilters, cardKindOf, kindFilter, query, rootOnly])

  const baseMatchedCards = useMemo(() => timeFilteredCards.filter((entry) => matchesCard(entry, false)), [matchesCard, timeFilteredCards])
  const visibleCards = useMemo(
    () => (kindFilter === 'all' ? baseMatchedCards : baseMatchedCards.filter((entry) => cardKindOf(entry) === kindFilter)),
    [baseMatchedCards, cardKindOf, kindFilter]
  )
  const visibleCount = visibleCards.length

  /** 当前筛选下可见卡的 id 集：母单折叠子单列表按同一口径过滤，子列表不再泄露被筛掉的卡 */
  const visibleChildIds = useMemo(() => new Set(visibleCards.map((entry) => entry.node.task.id)), [visibleCards])

  const kindCounts = useMemo(() => {
    const counts: Record<CardKind | 'all', number> = { all: baseMatchedCards.length, normal: 0, delegate: 0, handoff: 0, fork: 0, goal: 0, meeting: 0 }
    for (const entry of baseMatchedCards) counts[cardKindOf(entry)] += 1
    return counts
  }, [baseMatchedCards, cardKindOf])

  // 多维筛选下拉的候选：全部从当前卡面集合推导（队员并入已注册花名册，已删队员的历史卡仍可筛）
  const agentLabelOf = useCallback((id: string) => agents.find((agent) => agent.id === id)?.name ?? id, [agents])
  const cardNodes = useMemo(() => flatCards.map((entry) => entry.node), [flatCards])
  const backendOptions = useMemo(() => collectBackendOptions(cardNodes), [cardNodes])
  const workdirOptions = useMemo(() => collectWorkdirOptions(cardNodes), [cardNodes])
  const labelOptions = useMemo(() => collectLabelOptions(cardNodes), [cardNodes])
  const agentOptions = useMemo(() => collectAgentOptions(cardNodes, agents), [cardNodes, agents])
  const advCount = activeAdvFilterCount(advFilters)
  const advSummary = useMemo(() => advFilterSummary(advFilters, agentLabelOf), [advFilters, agentLabelOf])

  const familyCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const entry of visibleCards) counts.set(entry.familyId, (counts.get(entry.familyId) ?? 0) + 1)
    return counts
  }, [visibleCards])

  /** 置顶 / 挂起的 Issue 跨时间范围常驻看板顶部 */
  const pinnedNodes = useMemo(
    () => flatCards
      .filter((entry) => entry.node.issue?.pinned === true && matchesCard(entry, true))
      .map((entry) => entry.node)
      .sort((a, b) => (b.issue?.pinnedAt ?? updatedAt(b)) - (a.issue?.pinnedAt ?? updatedAt(a))),
    [flatCards, matchesCard]
  )

  const togglePin = async (issue: Issue) => {
    setMenu(null)
    const nextPinned = !issue.pinned
    try {
      const result = await bridge.issues.update(issue.id, { pinned: nextPinned })
      if (!result) ui.toast.error('更新置顶状态失败')
      else {
        upsertIssue(result)
        ui.toast.success(nextPinned ? `已置顶「${result.identifier}」到看板顶部` : `已取消「${result.identifier}」的置顶`)
      }
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '更新置顶状态失败')
    }
  }
  const move = async (taskId: string, next: IssueStatus) => {
    setMenu(null)
    const issue = byTask.get(taskId)
    if (!issue) return
    const verdict = validateIssueMove(issue.status, next)
    if (!verdict.ok) { ui.toast.error(verdict.error); return }
    try {
      const result = await bridge.issues.update(issue.id, { status: next })
      if (!result) ui.toast.error('更新 Issue 失败')
      else { upsertIssue(result); ui.toast.success(`已移到「${ISSUE_STATUS_LABELS[next]}」`) }
    } catch (cause) { ui.toast.error(cause instanceof Error ? cause.message : '更新 Issue 失败') }
  }
  const illegalDropFor = (column: IssueStatus): boolean => {
    if (!draggingTask) return false
    const issue = byTask.get(draggingTask)
    return !!issue && !canTransitionIssue(issue.status, column)
  }
  const startTask = async (taskId: string) => {
    if (!tasks.some((task) => task.id === taskId && !task.meetingId)) return
    setStarting(taskId)
    try {
      const result = await taskService.start(taskId)
      if (!result.ok) ui.toast.error(result.error ?? '启动失败')
    } catch { ui.toast.error('启动失败') } finally { setStarting(null) }
  }
  const retryTask = async (taskId: string) => {
    setStarting(taskId)
    try {
      const result = await taskService.retry(taskId)
      if (!result.ok) ui.toast.error(result.error ?? '重新运行失败')
    } catch { ui.toast.error('重新运行失败') } finally { setStarting(null) }
  }
  const continueMeeting = async (meetingId: string, cardId: string) => {
    setStarting(cardId)
    try {
      const result = await bridge.meetings.start(meetingId)
      if (!result.ok && result.error) ui.toast.error(result.error)
    } catch { ui.toast.error('从失败处继续失败') } finally { setStarting(null) }
  }
  const diffBadge = (task: Task) => {
    const stat = boardDiffStat(currentGitChanges(task)?.stat)
    if (!stat) return null
    return <span className="badge board-child-diff" title="完成时抓取的 git 改动统计">{stat.files > 0 && <span>{stat.files}文件</span>}{stat.plus !== undefined && <span className="diff-add">+{stat.plus}</span>}{stat.minus !== undefined && <span className="diff-del">−{stat.minus}</span>}</span>
  }

  // 同源高亮按统一 familyId 分组：多层子单、跨棒接力与转接后依然联动，不再只看树根
  const activeHighlightGroup = highlightRelated && hoveredFamilyId && (familyCounts.get(hoveredFamilyId) ?? 0) > 1 ? hoveredFamilyId : null

  const renderCard = (entry: FlatBoardCard) => {
    const { node } = entry
    const { task, issue } = node
    const navigationOnly = task.id.startsWith('meeting:')
    const meeting = navigationOnly ? meetingByRootId.get(task.id) : undefined
    const parked = !navigationOnly && isParkedQueued(task)
    const suspended = !navigationOnly && isSuspendedRunning(task)
    const isPinned = !!issue?.pinned
    const kind = cardKindOf(entry)
    const statusKey = nodeStatus(node)
    // 子单列表与列计数同一口径：被筛掉的子单不再出现在母单折叠列表里（含「仅看主单」下的全部隐藏）
    const allWorkers = descendantsFlat(node)
    const workers = allWorkers.filter((child) => visibleChildIds.has(child.node.task.id))
    const done = workers.filter((child) => child.node.task.status === 'done').length
    const childListOpen = expandedChildLists.has(task.id)
    const isRelated = activeHighlightGroup === entry.familyId
    const isDimmed = activeHighlightGroup !== null && activeHighlightGroup !== entry.familyId
    return (
      <article
        key={task.id}
        className={`board-card issue-card${task.status === 'running' && !suspended ? ' fx-running' : ''} kind-${kind} prio-${issue?.priority ?? 'none'} status-${task.status} iss-${statusKey}${parked ? ' is-parked' : ''}${suspended ? ' is-suspended' : ''}${isPinned ? ' is-pinned' : ''}${draggingTask === task.id ? ' is-dragging' : ''}${entry.depth > 0 ? ' is-subcard' : ''}${isRelated ? ' is-related' : ''}${isDimmed ? ' is-dimmed' : ''}`}
        data-card-kind={kind}
        data-task-id={task.id}
        data-root-id={entry.rootId}
        data-family-id={entry.familyId}
        data-depth={entry.depth}
        data-issue-status={statusKey}
        onMouseEnter={() => setHoveredFamilyId(entry.familyId)}
        onMouseLeave={() => setHoveredFamilyId((cur) => (cur === entry.familyId ? null : cur))}
        onClick={(event) => { if (!(event.target as HTMLElement).closest('button, a, input, select')) onOpen(task.id) }}
        onContextMenu={(event) => { if (!issue || navigationOnly) return; event.preventDefault(); event.stopPropagation(); setMenu({ id: task.id, x: Math.min(event.clientX, window.innerWidth - 196), y: Math.min(event.clientY, window.innerHeight - 360) }) }}
        draggable={!!issue && !navigationOnly}
        onDragStart={(event) => { if (navigationOnly) { event.preventDefault(); return } setDraggingTask(task.id); event.dataTransfer.setData('text/task-id', task.id); event.dataTransfer.effectAllowed = 'move' }}
        onDragEnd={() => {
          const hover = lastHoverRef.current
          lastHoverRef.current = null
          const id = draggingTask
          setDraggingTask(null)
          setDropTarget(null)
          // 非法落点松手：drop 不会触发（dragover 未 preventDefault），在此补报原因
          if (id && hover?.illegal) {
            const draggedIssue = byTask.get(id)
            const verdict = draggedIssue ? validateIssueMove(draggedIssue.status, hover.column) : null
            if (verdict && !verdict.ok) ui.toast.error(verdict.error)
          }
        }}
      >
        <div className="board-card-head">
          <span className="issue-identifier">{issue?.identifier ?? (entry.depth > 0 ? `L${entry.depth}` : task.id)}</span>
          {issue && <IssueIdChip id={issue.id} />}
          {isPinned && <span className="badge board-pin-badge" title={issue?.pinNote || '已置顶 / 挂起'}><Pin size={10} aria-hidden="true" /> 置顶</span>}
          {issue && issue.priority !== 'none' && <span className={`badge board-priority priority-${issue.priority}`}>{PRIORITY_LABELS[issue.priority]}</span>}
        </div>
        {entry.lineage && (
          <div className="board-card-lineage" title={entry.lineage}>
            <span className="board-lineage-tier">L{entry.depth}</span>
            <span className="board-lineage-text">{entry.lineage}</span>
          </div>
        )}
        <button type="button" className="board-card-open" onClick={() => onOpen(task.id)} title={task.prompt.slice(0, 120)}>
          <span className="board-card-title">{issue?.title ?? task.title}</span>
        </button>
        {isPinned && issue?.pinNote && <p className="board-card-pin-note" title={issue.pinNote}><Pin size={11} aria-hidden="true" /><span>{issue.pinNote}</span></p>}
        <div className="board-card-tags">
          <span className="board-status-badge"><span className="dot" aria-hidden="true" />{ISSUE_STATUS_LABELS[statusKey]}</span>
          <span className="board-kind-badge">{KIND_LABELS[kind]}</span>
          {task.investigation && <span className="badge badge-meta" title="共享工作区只读调查，不改文件">只读调查</span>}
          {meeting && <span className="badge badge-meta" title={meetingPresentation(meeting).detail}>{meetingPresentation(meeting).label}</span>}
          {parked && <span className="badge badge-parked"><Pause size={10} aria-hidden="true" /> {PARKED_QUEUED_LABEL}</span>}
          {!meeting && task.status === 'running' && (suspended
            ? <span className="badge badge-suspended" title={suspendedDetailLabel(task)}>{SUSPENDED_RUNNING_LABEL}</span>
            : <span className="board-running-label">运行中</span>)}
          {workers.length > 0 && <span className="badge badge-meta" title="下属独立子单完成情况">子单 {done}/{workers.length}</span>}
          {!navigationOnly && task.integration?.mode !== 'dismissed' && !!task.integration?.pendingBranches?.length && <span className="badge badge-parked" title={task.integration.note || '重叠的文件提交或还原后会自动重试'}>待合入 {task.integration.pendingBranches.length}</span>}
          {!navigationOnly && !!task.integration?.heldBranches?.length && <span className="badge badge-meta" title="执行失败或审核退回的分支，需在 Git 任务交付中决定合入或清理">待处理分支 {task.integration.heldBranches.length}</span>}
          {issue?.labels.filter((label) => label !== '委派').slice(0, 2).map((label) => <span className="badge badge-meta" key={label}>{label}</span>)}
        </div>
        <div className="board-card-meta">
          {task.agentId && <span className="board-agent-name" title={`队员：${agentLabelOf(task.agentId)}`}>{agentLabelOf(task.agentId)}</span>}
          <span className="badge board-backend">{task.backend}</span>
          {diffBadge(task)}
          <span className="board-elapsed" title="执行耗时">{elapsed(task, now)}</span>
          <time className="board-updated" dateTime={new Date(updatedAt(node)).toISOString()} title={new Date(updatedAt(node)).toLocaleString()}>{relativeBoardTime(updatedAt(node), now)}</time>
        </div>
        {parked && <button type="button" className="btn board-card-start" disabled={starting === task.id} onClick={() => void startTask(task.id)}><Play size={11} aria-hidden="true" /> 启动</button>}
        {entry.depth === 0 && (meeting ? meeting.flow === 3 && meeting.status === 'failed' : !navigationOnly && (task.status === 'failed' || task.status === 'cancelled')) && (
          <button
            type="button"
            className="btn board-card-start"
            disabled={starting === task.id}
            title={meeting ? '从会议中断处继续：保留已有发言、上下文与成员会话，从未完成阶段继续（不是从头开始）' : '重新运行本执行'}
            onClick={() => void (meeting ? continueMeeting(meeting.id, task.id) : retryTask(task.id))}
          >
            <RotateCw size={11} aria-hidden="true" />
            {meeting ? '从失败处继续' : '重新运行'}
          </button>
        )}
        {entry.depth > 0 && (node.task.status === 'failed' || node.task.status === 'cancelled') && (
          <button
            type="button"
            className="btn board-card-start"
            disabled={starting === node.task.id}
            title="重新运行本子单（领队在环时结果照常回灌）"
            onClick={() => void retryTask(node.task.id)}
          >
            <RotateCw size={11} aria-hidden="true" /> 重新运行
          </button>
        )}
        {workers.length > 0 && (
          <div
            className="board-workers"
            data-child-root={task.id}
            draggable
            // 折叠项自身成为拖拽源并被取消：按住子单行拖动不得拖起整张母单卡
            onDragStart={(event) => { event.preventDefault(); event.stopPropagation() }}
          >
            <button type="button" className="board-workers-toggle" aria-expanded={childListOpen} onClick={(event) => { event.stopPropagation(); toggleChildList(task.id) }}>
              <ChevronDown size={11} aria-hidden="true" className={childListOpen ? '' : 'is-flipped'} />
              <span>{workers.length !== allWorkers.length ? `子单 ${workers.length} / ${allWorkers.length}` : `子单 ${workers.length}`} · 已完成 {done}</span>
            </button>
            {childListOpen && (
              <div className="board-child-list">
                {workers.map(({ node: child, level }) => {
                  const childStatus = nodeStatus(child)
                  return (
                    <button
                      type="button"
                      key={child.task.id}
                      className="board-child-row"
                      data-child-task-id={child.task.id}
                      title={child.issue?.title ?? child.task.title}
                      onClick={(event) => { event.stopPropagation(); onOpen(child.task.id) }}
                    >
                      <span className={`dot board-col-dot-${childStatus}`} aria-hidden="true" />
                      {level > 1 && <span className="board-child-tier">L{level}</span>}
                      {child.task.investigation && <span className="board-child-tier" title="共享工作区只读调查">只读</span>}
                      <span className="board-child-title">{child.issue?.title ?? child.task.title}</span>
                      <span className="board-child-backend">{child.task.backend}</span>
                      <span className={`board-child-run run-${child.task.status}`}>{TASK_STATUS_LABELS[child.task.status]}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </article>
    )
  }

  const menuEntry = menu ? flatCards.find((entry) => entry.node.task.id === menu.id) : undefined
  const menuIssue = menuEntry?.node.issue ?? (menu ? byTask.get(menu.id) : undefined)
  const menuTask = menuEntry?.node.task ?? (menu ? tasks.find((t) => t.id === menu.id) : undefined)
  const canForkMenuTask = !!menuTask && menuTask.status !== 'running' && !menuTask.officeAgentId && !menuTask.council && !menuTask.meetingId
  const goTimeScope = (next: Exclude<TimeScope, 'day'>) => {
    setTimeScope(next)
    if (next === 'today') setSelectedDay(todayFloor)
  }
  /** 只清卡片筛选（保留当前时间范围）：搜索词、类型、仅看主单与多维组合条件一并归零；空态横幅的「清除筛选」用 */
  const clearCardFilters = () => { setQuery(''); setRootOnly(false); setKindFilter('all'); setAdvFilters(EMPTY_ADV_FILTERS) }
  /** 「× 重置」：筛选与时间范围一起归零，回到默认的今天 */
  const clearFilters = () => { clearCardFilters(); goTimeScope('today') }
  const patchAdvFilters = (patch: Partial<BoardAdvFilters>) => setAdvFilters((cur) => ({ ...cur, ...patch }))
  /** 筛选行的「清空」：只归零多维组合条件（保留搜索词 / 类型 / 时间范围） */
  const clearAdvOnly = () => setAdvFilters(EMPTY_ADV_FILTERS)
  const toggleKindFilter = (key: CardKind | 'all') => {
    // 再次点击已选中的具体类型 → 自动切回「全部」，不再需要额外操作解除单类型视角
    if (key !== 'all' && kindFilter === key) { setKindFilter('all'); return }
    setKindFilter(key)
    // 委派卡全是子单，「仅看主单 + 委派」是不可能命中的死锁组合：选委派即自动关闭仅看主单
    if (key === 'delegate' && rootOnly) setRootOnly(false)
  }
  const toggleRootOnly = () => {
    const next = !rootOnly
    setRootOnly(next)
    // 反向死锁同理：开「仅看主单」时若还锁着委派类型，自动回到「全部」
    if (next && kindFilter === 'delegate') setKindFilter('all')
  }
  const compareCards = (a: FlatBoardCard, b: FlatBoardCard) =>
    (Number(!!b.node.issue?.pinned) - Number(!!a.node.issue?.pinned)) || (updatedAt(b.node) - updatedAt(a.node))

  const columnGroups = useMemo(() => {
    return COLUMNS.map((column) => {
      const colCards = visibleCards.filter((entry) => nodeStatus(entry.node) === column.key).sort(compareCards)
      // 拖拽期间列布局保持不动：draggingTask 不影响列可见性，空旁路列保持药丸态接收拖放
      const isEmptySide = SIDE_COLUMNS.has(column.key) && colCards.length === 0 && !expandedSideCols.has(column.key)
      return { column, colCards, isEmptySide }
    })
  }, [expandedSideCols, visibleCards])

  const collapsedSideCols = columnGroups.filter((g) => g.isEmptySide)
  const visibleColumns = columnGroups.filter((g) => !g.isEmptySide)
  const toggleSideColumn = (col: IssueStatus) => {
    setExpandedSideCols((prev) => {
      const next = new Set(prev)
      if (next.has(col)) next.delete(col)
      else next.add(col)
      return next
    })
  }
  const toggleChildList = (id: string) => {
    setExpandedChildLists((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const emptyAction = (label: string, onClick: () => void, primary = false) => (
    <button key={label} type="button" className={`board-empty-action${primary ? ' is-primary' : ''}`} onClick={onClick}>{label}</button>
  )
  // 上下文空态引导：库里有卡但当前范围/筛选下 0 张时给出一键去处，杜绝「数据丢了」的错觉
  const emptyBanner = (() => {
    if (loading || visibleCount > 0 || !flatCards.length) return null
    const total = flatCards.length
    if (dayTotal === 0 && timeScope === 'day' && selectedDay != null) {
      return (
        <div className="board-empty-banner" role="status">
          <span><strong>{formatBoardDay(selectedDay, todayFloor)}</strong> 没有 Issue（工作区共有 {total} 张卡片）</span>
          <div className="board-empty-actions">
            {emptyAction('回到今天', () => goTimeScope('today'), true)}
            {emptyAction('查看活跃', () => goTimeScope('active'))}
            {emptyAction('查看全部', () => goTimeScope('all'))}
          </div>
        </div>
      )
    }
    if (dayTotal === 0 && timeScope === 'today') {
      return (
        <div className="board-empty-banner" role="status">
          <span><strong>今天</strong> 还没有新动态（工作区共有 {total} 张卡片）</span>
          <div className="board-empty-actions">
            {emptyAction('查看活跃', () => goTimeScope('active'), true)}
            {emptyAction('近 7 天', () => goTimeScope('7d'))}
            {emptyAction('查看全部', () => goTimeScope('all'))}
          </div>
        </div>
      )
    }
    if (dayTotal === 0 && timeScope === 'active') {
      return (
        <div className="board-empty-banner" role="status">
          <span>当前没有未完成或今日完成的 Issue（工作区共有 {total} 张卡片）</span>
          <div className="board-empty-actions">
            {emptyAction('近 7 天', () => goTimeScope('7d'), true)}
            {emptyAction('查看全部', () => goTimeScope('all'))}
          </div>
        </div>
      )
    }
    if (dayTotal === 0 && timeScope === '7d') {
      return (
        <div className="board-empty-banner" role="status">
          <span>近 7 天没有更新的 Issue（工作区共有 {total} 张卡片）</span>
          <div className="board-empty-actions">
            {emptyAction('查看活跃', () => goTimeScope('active'), true)}
            {emptyAction('查看全部', () => goTimeScope('all'))}
          </div>
        </div>
      )
    }
    return (
      <div className="board-empty-banner" role="status">
        <span>当前筛选条件下没有匹配的卡片（本范围共 {dayTotal} 张）</span>
        <div className="board-empty-actions">
          {emptyAction('清除筛选', clearCardFilters, true)}
        </div>
      </div>
    )
  })()
  // 列内空态只说真话：库空 / 该范围无卡 / 筛选无匹配 / 单纯空列，四种语义分开
  const columnEmptyTitle = !flatCards.length
    ? BOARD_EMPTY_ALL_HINT
    : !dayTotal
      ? (timeScope === 'today' || timeScope === 'day' ? BOARD_EMPTY_DAY_HINT : timeScope === 'active' ? '暂无活跃 Issue' : '该范围没有 Issue')
      : filtering ? '没有匹配的卡片' : '空'

  return (
    <div className="board-page">
      <div className="issues-toolbar board-toolbar">
        <div className="board-toolbar-row1">
          <div className="board-toolbar-count" aria-live="polite">
            <span>{loading ? '同步中…' : visibleCount === dayTotal ? `${dayTotal} 卡片` : `${visibleCount} / ${dayTotal} 卡片`}</span>
          </div>

          {/* 时间范围的唯一入口：切换入口只此一处，右侧日期导航不再重复列出范围 */}
          <div className="issues-scopes" role="tablist" aria-label="看板时间范围">
            {([
              ['active', '活跃', '所有未完成 + 今日已完成'],
              ['today', '今天', '今天有更新的 Issue'],
              ['7d', '近 7 天', '最近 7 天有更新的 Issue'],
              ['all', '全部', '全部保留窗口内的 Issue（30 天内及受保护项）']
            ] as const).map(([key, label, hint]) => (
              <button
                key={key}
                type="button"
                className={timeScope === key ? 'active' : ''}
                role="tab"
                aria-selected={timeScope === key}
                data-scope={key}
                title={hint}
                onClick={() => goTimeScope(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="issues-search">
            <Search size={14} />
            <input aria-label="搜索 Issue" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索 Issue 或子单…" />
            {query.length > 0 && (
              <button type="button" className="board-search-clear" aria-label="清空搜索" title="清空搜索" onClick={() => setQuery('')}>
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </label>

          <div className="board-row1-right">
            {/* 纯单日导航：只列具体日期，绝不重复范围；任意日期翻动后下拉里永远有匹配项 */}
            <div className={`board-day-nav${timeScope === 'day' ? ' is-active' : ''}`} role="group" aria-label="按指定日期查看">
              <button
                type="button"
                className="board-day-nav-btn"
                aria-label="前一天"
                title="前一天"
                onClick={() => {
                  const base = timeScope === 'day' && selectedDay != null ? selectedDay : todayFloor
                  setSelectedDay(shiftBoardDay(base, -1, todayFloor))
                  setTimeScope('day')
                }}
              >
                <ChevronLeft size={14} />
              </button>
              <select
                className={`board-day-nav-select${dayNavPlaceholder ? ' is-placeholder' : ''}`}
                aria-label="按最后更新时间跳转日期"
                value={dayNavValue}
                onChange={(event) => {
                  const floor = Number(event.target.value)
                  if (!Number.isFinite(floor)) return
                  setSelectedDay(floor)
                  // 选中今天不额外造一个「单日态」：直接归位今天，绝不出现两个「今天」
                  setTimeScope(floor === todayFloor ? 'today' : 'day')
                }}
              >
                {dayNavPlaceholder && <option value="" disabled>按日查看…</option>}
                {selectableDays.map((floor) => (
                  <option key={floor} value={String(floor)}>{`${formatBoardDay(floor, todayFloor)} · ${dayCounts.get(floor) ?? 0}张`}</option>
                ))}
              </select>
              <button
                type="button"
                className="board-day-nav-btn"
                aria-label="后一天"
                title="后一天"
                disabled={!(timeScope === 'day' && selectedDay != null && selectedDay < todayFloor)}
                onClick={() => {
                  if (!(timeScope === 'day' && selectedDay != null)) return
                  const next = shiftBoardDay(selectedDay, 1, todayFloor)
                  setSelectedDay(next)
                  // 越过今天自动归位「今天」范围态，日期导航随之收起到占位
                  setTimeScope(next >= todayFloor ? 'today' : 'day')
                }}
              >
                <ChevronRight size={14} />
              </button>
            </div>

            {collapsedSideCols.length > 0 && (
              <div className="board-side-pills" aria-label="已折叠空列">
                {collapsedSideCols.map(({ column }) => {
                  const pillIllegal = illegalDropFor(column.key)
                  return (
                    <button
                      key={column.key}
                      type="button"
                      className={`board-side-pill${dropTarget === column.key && !pillIllegal ? ' is-drag-target' : ''}${pillIllegal ? ' is-illegal-target' : ''}`}
                      data-pill-status={column.key}
                      onClick={() => toggleSideColumn(column.key)}
                      title={`展开「${column.label}」空列（也可直接把卡片拖进来）`}
                      onDragEnter={() => setDropTarget(column.key)}
                      onDragOver={(event) => {
                        lastHoverRef.current = { column: column.key, illegal: pillIllegal }
                        if (pillIllegal) { event.dataTransfer.dropEffect = 'none'; return }
                        event.preventDefault()
                        event.dataTransfer.dropEffect = 'move'
                      }}
                      onDragLeave={(event) => { if (event.currentTarget === event.target) setDropTarget(null) }}
                      onDrop={(event) => {
                        event.preventDefault()
                        const id = event.dataTransfer.getData('text/task-id')
                        if (id) void move(id, column.key)
                        setDropTarget(null)
                      }}
                    >
                      + {column.label}
                    </button>
                  )
                })}
              </div>
            )}

            {onCreate && (
              <button type="button" className="btn primary board-create-btn" onClick={onCreate}>
                <Plus size={13} aria-hidden="true" /> 新建任务
              </button>
            )}
          </div>
        </div>

        <div className="board-type-bar">
          <div className="board-type-pills" role="group" aria-label="按任务类型筛选">
            {([
              ['all', '全部'],
              ['normal', '普通'],
              ['delegate', '委派'],
              ['handoff', '接力'],
              ['fork', 'Fork'],
              ['goal', '目标'],
              ['meeting', '会议']
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`board-type-pill kind-${key}${kindFilter === key ? ' active' : ''}${kindCounts[key] === 0 && kindFilter !== key && key !== 'all' ? ' is-empty' : ''}`}
                aria-pressed={kindFilter === key}
                onClick={() => toggleKindFilter(key)}
              >
                <span>{label}</span>
                <span className="board-type-count">{kindCounts[key]}</span>
              </button>
            ))}
          </div>

          {/* 第 2 行右簇：直白开关 + 筛选区折叠 + 配色模式，重置永远在末尾 */}
          <div className="board-type-right">
            <button
              type="button"
              className={`board-toggle-chip board-adv-toggle${advCount > 0 ? ' is-on' : ''}`}
              aria-expanded={advOpen}
              data-filter-toggle="true"
              title={advCount > 0 ? `收起 / 展开筛选区（生效：${advSummary}）` : '展开更多筛选：优先级 / 队员 / CLI 后端 / 工作区 / 标签 / 仅置顶'}
              onClick={() => setAdvOpen((open) => !open)}
            >
              <span>筛选</span>
              {advCount > 0 && <span className="board-filter-count" aria-label={`${advCount} 个生效条件`}>{advCount}</span>}
              <ChevronDown size={12} aria-hidden="true" className={advOpen ? '' : 'is-flipped'} />
            </button>
            <button
              type="button"
              className={`board-toggle-chip${rootOnly ? ' is-on' : ''}`}
              aria-pressed={rootOnly}
              data-filter-root-only="true"
              title="隐藏委派子单，只看顶层主 Issue"
              onClick={toggleRootOnly}
            >
              <span className="board-toggle-dot" aria-hidden="true" />
              <span>仅看主单</span>
            </button>
            <button
              type="button"
              className={`board-toggle-chip board-related-toggle${highlightRelated ? ' is-on' : ''}`}
              aria-pressed={highlightRelated}
              title="鼠标悬停任一卡片时高亮同源 Issue 家族"
              onClick={() => setHighlightRelated((value) => !value)}
            >
              <span className="board-toggle-dot" aria-hidden="true" />
              <span>同源高亮</span>
            </button>
            <button
              type="button"
              className="board-toggle-chip board-color-cycle"
              data-color-cycle="true"
              title={`切换卡片配色：${CARD_COLOR_LABELS[cardColor]} → ${CARD_COLOR_LABELS[nextCardColorMode(cardColor)]}（偏好自动记忆）`}
              onClick={() => setCardColor(nextCardColorMode)}
            >
              <span className="board-toggle-dot" aria-hidden="true" />
              <span>{CARD_COLOR_LABELS[cardColor]}</span>
            </button>
            {(filtering || timeScope !== 'today') && (
              <button type="button" className="board-filter-reset" aria-label="重置看板筛选" onClick={clearFilters}>
                <X size={13} /> 重置
              </button>
            )}
          </div>
        </div>

        {/* 第 3 行（可折叠）：多维组合筛选。全部走稳定标识（priority / agentId / backend / workdir / labels / pinned） */}
        {advOpen && (
          <div className="board-adv-filters" data-adv-filters="true" role="group" aria-label="多维组合筛选">
            <label className="board-adv-field">
              <span>优先级</span>
              <select
                data-filter-dim="priority"
                aria-label="按优先级筛选"
                className={advFilters.priority !== 'all' ? 'is-set' : ''}
                value={advFilters.priority}
                onChange={(event) => patchAdvFilters({ priority: event.target.value as IssuePriority | 'all' })}
              >
                <option value="all">全部</option>
                {PRIORITY_ORDER.map((priority) => <option key={priority} value={priority}>{PRIORITY_LABELS[priority]}</option>)}
              </select>
            </label>
            {agentOptions.length > 0 && (
              <label className="board-adv-field">
                <span>队员</span>
                <select
                  data-filter-dim="agentId"
                  aria-label="按队员筛选"
                  className={advFilters.agentId !== 'all' ? 'is-set' : ''}
                  value={advFilters.agentId}
                  onChange={(event) => patchAdvFilters({ agentId: event.target.value })}
                >
                  <option value="all">全部</option>
                  <option value="">（未指定队员）</option>
                  {agentOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
            )}
            {backendOptions.length > 1 && (
              <label className="board-adv-field">
                <span>后端</span>
                <select
                  data-filter-dim="backend"
                  aria-label="按 CLI 后端筛选"
                  className={advFilters.backend !== 'all' ? 'is-set' : ''}
                  value={advFilters.backend}
                  onChange={(event) => patchAdvFilters({ backend: event.target.value })}
                >
                  <option value="all">全部</option>
                  {backendOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
            )}
            {workdirOptions.length > 1 && (
              <label className="board-adv-field">
                <span>工作区</span>
                <select
                  data-filter-dim="workdir"
                  aria-label="按工作区筛选"
                  className={advFilters.workdir !== 'all' ? 'is-set' : ''}
                  value={advFilters.workdir}
                  onChange={(event) => patchAdvFilters({ workdir: event.target.value })}
                >
                  <option value="all">全部</option>
                  {workdirOptions.map((option) => <option key={option.value} value={option.value} title={option.value || undefined}>{option.label}</option>)}
                </select>
              </label>
            )}
            {labelOptions.length > 0 && (
              <label className="board-adv-field">
                <span>标签</span>
                <select
                  data-filter-dim="label"
                  aria-label="按标签筛选"
                  className={advFilters.label !== 'all' ? 'is-set' : ''}
                  value={advFilters.label}
                  onChange={(event) => patchAdvFilters({ label: event.target.value })}
                >
                  <option value="all">全部</option>
                  {labelOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>
            )}
            <button
              type="button"
              className={`board-toggle-chip${advFilters.pinnedOnly ? ' is-on' : ''}`}
              aria-pressed={advFilters.pinnedOnly}
              data-filter-pinned-only="true"
              title="只看置顶 / 挂起的 Issue"
              onClick={() => patchAdvFilters({ pinnedOnly: !advFilters.pinnedOnly })}
            >
              <span className="board-toggle-dot" aria-hidden="true" />
              <span>仅置顶</span>
            </button>
            {isAdvFilterActive(advFilters) && (
              <button type="button" className="board-filter-reset" data-filter-clear="true" title={`清空本行筛选（生效：${advSummary}）；保留时间范围与搜索词`} onClick={clearAdvOnly}>
                <X size={12} /> 清空
              </button>
            )}
          </div>
        )}
      </div>

      {issuesError && (
        <div className="data-state-banner data-state-stale" role="status">
          <CircleAlert size={14} />
          <span>{issuesLoaded ? '显示上次成功的 Issue 快照：' : '看板加载失败：'}{issuesError}</span>
          <button className="btn" type="button" onClick={() => void refreshIssues()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'spin' : ''} /> 重试
          </button>
        </div>
      )}
      {meetingsError && (
        <div className="data-state-banner" role="status">
          <span>会议目录读取失败：{meetingsError}</span>
          <button className="btn" onClick={() => void refreshMeetings()}>重试会议</button>
        </div>
      )}
      {overAgeDay && (
        <div className="board-day-head" data-day-key={selectedDay == null ? 'all' : boardDayKey(selectedDay)}>
          <span className="board-expiring-badge" title={EXPIRING_TITLE}>超出 30 天终态将自动清理</span>
        </div>
      )}

      {pinnedNodes.length > 0 && (
        <section className="board-pinned-strip" aria-label="置顶与挂起的 Issue">
          <div className="board-pinned-head">
            <Pin size={13} aria-hidden="true" />
            <strong>置顶 / 挂起</strong>
            <span className="board-pinned-count">{pinnedNodes.length}</span>
            <span className="board-pinned-hint">跨时间范围常驻顶部并豁免 30 天清理</span>
          </div>
          <div className="board-pinned-list" role="list">
            {pinnedNodes.map((node) => {
              const { task, issue } = node
              if (!issue) return null
              const statusKey = nodeStatus(node)
              const forkable = task.status !== 'running' && !task.officeAgentId && !task.council && !task.meetingId
              return (
                <div key={issue.id} className="board-pin-item" role="listitem">
                  <div className="board-pin-item-main">
                    <span className={`dot board-col-dot-${statusKey}`} aria-hidden="true" />
                    <span className="board-pin-id">{issue.identifier}</span>
                    <span className="badge board-pin-status">{ISSUE_STATUS_LABELS[statusKey]}</span>
                    <button type="button" className="board-pin-open" onClick={() => onOpen(task.id)} title={issue.title}>
                      {issue.title}
                    </button>
                  </div>
                  {issue.pinNote && <p className="board-pin-note" title={issue.pinNote}>等：{issue.pinNote}</p>}
                  <div className="board-pin-actions">
                    {forkable && (
                      <button type="button" className="board-pin-btn" onClick={() => setForkTarget({ task, issue })} title="基于当前上下文 Fork 新 Issue">
                        <GitFork size={11} aria-hidden="true" /> Fork
                      </button>
                    )}
                    <button type="button" className="board-pin-btn" onClick={() => void togglePin(issue)} title="取消置顶" aria-label={`取消置顶 ${issue.identifier}`}>
                      <PinOff size={11} aria-hidden="true" /> 取消置顶
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      )}

      {emptyBanner}

      <div className="board issue-board" data-card-color={cardColor}>
        {visibleColumns.map(({ column, colCards }) => {
          const items = colCards.filter((entry) => !entry.isOrphan)
          const orphans = colCards.filter((entry) => entry.isOrphan)
          const illegal = illegalDropFor(column.key)
          return (
            <section
              key={column.key}
              className={`board-col${dropTarget === column.key && !illegal ? ' is-drag-target' : ''}${illegal ? ' is-illegal-target' : ''}`}
              aria-label={column.label}
              data-col-status={column.key}
              onDragEnter={() => setDropTarget(column.key)}
              onDragOver={(event) => {
                lastHoverRef.current = { column: column.key, illegal }
                if (illegal) { event.dataTransfer.dropEffect = 'none'; return }
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
              }}
              onDragLeave={(event) => { if (event.currentTarget === event.target) setDropTarget(null) }}
              onDrop={(event) => {
                event.preventDefault()
                const id = event.dataTransfer.getData('text/task-id')
                if (id) void move(id, column.key)
                setDropTarget(null)
              }}
            >
              <div className="board-col-head">
                <span className={`dot board-col-dot board-col-dot-${column.key}`} />
                <column.icon size={14} aria-hidden="true" />
                <span className="board-col-title">{column.label}</span>
                <span className="board-col-count">{colCards.length}</span>
                {SIDE_COLUMNS.has(column.key) && expandedSideCols.has(column.key) && colCards.length === 0 && (
                  <button type="button" className="board-col-hide" onClick={() => toggleSideColumn(column.key)} title="收起此空列">
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className="board-col-body">
                {loading && !issues.length ? (
                  <div className="board-loading-state" aria-live="polite"><LoaderCircle size={17} className="spin" /><span>正在加载</span></div>
                ) : (
                  <>
                    {items.map(renderCard)}
                    {orphans.length > 0 && (
                      <section className="board-orphans">
                        <h3 className="board-orphans-head">（无领队）<span>{orphans.length}</span></h3>
                        {orphans.map(renderCard)}
                      </section>
                    )}
                    {!items.length && !orphans.length && <EmptyState compact title={columnEmptyTitle} />}
                  </>
                )}
              </div>
              {draggingTask && dropTarget === column.key && <div className="board-drop-hint"><span>放置到</span><strong>{column.label}</strong></div>}
            </section>
          )
        })}
      </div>

      {menu && menuIssue && (
        <div className="board-context-menu" ref={menuRef} role="menu" style={{ left: menu.x, top: menu.y }} onClick={(event) => event.stopPropagation()}>
          <button role="menuitem" onClick={() => { setMenu(null); onOpen(menu.id) }}>打开 Issue</button>
          <button role="menuitem" onClick={() => void togglePin(menuIssue)}>{menuIssue.pinned ? '取消置顶 / 取消挂起' : '置顶 / 挂起到看板顶部'}</button>
          {menuTask && <button role="menuitem" disabled={!canForkMenuTask} onClick={() => { const t = menuTask; const i = menuIssue; setMenu(null); if (canForkMenuTask) setForkTarget({ task: t, issue: i }) }}>Fork 为新 Issue…</button>}
          {menuTask && !menuTask.parentTaskId && !menuTask.officeAgentId && !menuTask.council && !menuTask.meetingId && <button role="menuitem" onClick={() => { setTransferTarget({ task: menuTask, issue: menuIssue }); setMenu(null) }}>转接指定队长…</button>}
          <div className="board-context-separator" />
          {COLUMNS.filter((column) => column.key !== menuIssue.status && canTransitionIssue(menuIssue.status, column.key)).map((column) => (
            <button key={column.key} role="menuitem" onClick={() => void move(menu.id, column.key)}>移到「{column.label}」</button>
          ))}
        </div>
      )}

      <TransferIssueModal open={transferTarget !== null} sourceTask={transferTarget?.task ?? null} sourceIssue={transferTarget?.issue ?? null} onClose={() => setTransferTarget(null)} onTransferred={(res) => { setTransferTarget(null); if (res.issue) upsertIssue(res.issue); if (res.taskId) onOpen(res.taskId) }} />
      <ForkIssueModal
        open={forkTarget !== null}
        sourceTask={forkTarget?.task ?? null}
        sourceIssue={forkTarget?.issue ?? null}
        onClose={() => setForkTarget(null)}
        onCreated={(res) => {
          setForkTarget(null)
          if (res.sourceIssue) upsertIssue(res.sourceIssue)
          if (res.issue) upsertIssue(res.issue)
          if (res.taskId) onOpen(res.taskId)
        }}
      />
    </div>
  )
}
