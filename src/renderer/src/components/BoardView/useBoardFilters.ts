// 看板筛选与时间范围状态：搜索词/类型/仅看主单/同源高亮/多维组合/配色/旁路列与单日导航，含持久化。
import { useEffect, useRef, useState } from 'react'
import type { IssueStatus } from '../../../../shared/types'
import { EMPTY_ADV_FILTERS, isAdvFilterActive } from '../board/boardFilters'
import type { BoardAdvFilters, CardColorMode } from '../board/boardFilters'
import { boardDayFloor } from './boardDay'
import { BOARD_DAY_SESSION_KEY, BOARD_FILTERS_KEY, readBoardFilters, readSessionBoardDay } from './boardFiltersStorage'
import type { TimeScope } from './boardFiltersStorage'
import type { CardKind } from './boardTree'

/** 看板筛选与时间范围的全部状态与切换操作；持久化 effect 的相对顺序与依赖数组保持原样。 */
export function useBoardFilters(now: number) {
  const [savedFilters] = useState(readBoardFilters)
  const [sessionDay] = useState(readSessionBoardDay)
  // 搜索词绝不落盘：每次进入看板都是干净的搜索框
  const [query, setQuery] = useState('')
  const [rootOnly, setRootOnly] = useState(savedFilters.rootOnly)
  const [kindFilter, setKindFilter] = useState<CardKind | 'all'>(savedFilters.kindFilter)
  const [highlightRelated, setHighlightRelated] = useState(savedFilters.highlightRelated)
  const [expandedSideCols, setExpandedSideCols] = useState<Set<IssueStatus>>(() => savedFilters.expandedSideCols)
  // 多维组合筛选（优先级/队员/后端/工作区/标签/仅置顶）：会话内瞬态，与搜索词一样不落盘
  const [advFilters, setAdvFilters] = useState<BoardAdvFilters>(EMPTY_ADV_FILTERS)
  const [advOpen, setAdvOpen] = useState(!savedFilters.filtersCollapsed)
  const [cardColor, setCardColor] = useState<CardColorMode>(savedFilters.cardColor)
  // 时间范围唯一入口在左侧分段器；右侧只做纯单日导航（'day' 不落盘，仅同一会话内保鲜）
  const [timeScope, setTimeScope] = useState<TimeScope>(() => (sessionDay != null ? 'day' : savedFilters.timeScope))
  const [selectedDay, setSelectedDay] = useState<number | null>(() => sessionDay ?? boardDayFloor(Date.now()))
  /** localStorage 只记长期偏好：'day' 永不落盘，写入时回退到最近一次范围态 */
  const lastRangeScope = useRef<TimeScope>(savedFilters.timeScope === 'day' ? 'today' : savedFilters.timeScope)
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

  const dayNavPlaceholder = timeScope !== 'day' && timeScope !== 'today'
  const dayNavValue = timeScope === 'day' && selectedDay != null
    ? String(selectedDay)
    : timeScope === 'today' ? String(todayFloor) : ''
  const filtering = !!query.trim() || rootOnly || kindFilter !== 'all' || isAdvFilterActive(advFilters)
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
  const toggleSideColumn = (col: IssueStatus) => {
    setExpandedSideCols((prev) => {
      const next = new Set(prev)
      if (next.has(col)) next.delete(col)
      else next.add(col)
      return next
    })
  }
  return {
    query, setQuery, rootOnly, kindFilter, highlightRelated, setHighlightRelated, expandedSideCols,
    advFilters, advOpen, setAdvOpen, cardColor, setCardColor, timeScope, setTimeScope, selectedDay, setSelectedDay,
    todayFloor, dayNavPlaceholder, dayNavValue, filtering,
    goTimeScope, clearCardFilters, clearFilters, patchAdvFilters, clearAdvOnly, toggleKindFilter, toggleRootOnly, toggleSideColumn
  }
}
