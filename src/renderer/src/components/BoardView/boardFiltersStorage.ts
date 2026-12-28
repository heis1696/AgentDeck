// 看板筛选偏好的读写：localStorage 长期偏好（含 v1 一次性迁移）与 sessionStorage 单日记忆。
import type { IssueStatus } from '../../../../shared/types'
import { isCardColorMode } from '../board/boardFilters'
import type { CardColorMode } from '../board/boardFilters'
import { SIDE_COLUMNS } from './boardCardMeta'
import { boardDayFloor } from './boardDay'
import type { CardKind } from './boardTree'

export type TimeScope = 'active' | 'today' | '7d' | 'all' | 'day'
/** 唯一时间范围分段器的四项（role=tablist）；'day' 只是右侧纯日期导航的会话内瞬态，不属于分段器 */
const RANGE_SCOPES = ['active', 'today', '7d', 'all'] as const
const KIND_FILTERS = ['all', 'normal', 'delegate', 'handoff', 'fork', 'goal', 'meeting'] as const
export const BOARD_FILTERS_KEY = 'agentdeck:board-filters:v2'
/** v1 旧键：只做一次性迁移，迁完不再回写（陈旧的 day / status / query 一律丢弃） */
const BOARD_FILTERS_LEGACY_KEY = 'agentdeck:board-filters:v1'
/** 会话内单日记忆：仅 timeScope==='day' 时写入，离开即删；重启应用自然回归干净默认 */
export const BOARD_DAY_SESSION_KEY = 'agentdeck:board-day-session:v1'

export interface BoardFilters {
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
export function readBoardFilters(): BoardFilters {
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
export function readSessionBoardDay(): number | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(BOARD_DAY_SESSION_KEY) ?? 'null')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const day = (value as Record<string, unknown>).selectedDay
    return typeof day === 'number' && Number.isFinite(day) && Number.isFinite(new Date(day).getTime()) ? boardDayFloor(day) : null
  } catch {
    return null
  }
}
