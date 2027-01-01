// 看板派生管线：任务树 → 扁平卡 → 时间范围与筛选口径 → 类型计数、同源高亮、置顶条与分列。
import { useCallback, useMemo, useState } from 'react'
import type { AgentInfo } from '../../../../shared/contracts'
import type { Goal, Issue, IssueStatus, Task } from '../../../../shared/types'
import type { Meeting } from '../../../../shared/meeting'
import { buildTaskLookup, resolveFamilyId } from '../../../../shared/family'
import { activeAdvFilterCount, advFilterSummary, collectAgentOptions, collectBackendOptions, collectLabelOptions, collectWorkdirOptions, matchesAdvFilters } from '../board/boardFilters'
import type { BoardAdvFilters } from '../board/boardFilters'
import { DAY, boardDayFloor, boardDayOptions, onBoardDay } from './boardDay'
import { COLUMNS, SIDE_COLUMNS, nodeStatus, updatedAt } from './boardCardMeta'
import { boardCardKind, buildMeetingBoardTree } from './boardTree'
import type { BoardNode, CardKind, FlatBoardCard } from './boardTree'
import { meetingRootId } from '../meeting/meetingViewState'
import type { TimeScope } from './boardFiltersStorage'

/** 看板卡的派生管线：入参为外部数据与时钟、当前筛选口径（引用稳定性与原组件闭包一致，memo 依赖不变）。 */
export function useBoardCards({ tasks, issues, meetings, goals, agents, now, timeScope, selectedDay, todayFloor, query, rootOnly, kindFilter, highlightRelated, advFilters, expandedSideCols }: {
  tasks: Task[]
  issues: Issue[]
  meetings: Meeting[]
  goals: Goal[]
  agents: AgentInfo[]
  now: number
  timeScope: TimeScope
  selectedDay: number | null
  todayFloor: number
  query: string
  rootOnly: boolean
  kindFilter: CardKind | 'all'
  highlightRelated: boolean
  advFilters: BoardAdvFilters
  expandedSideCols: Set<IssueStatus>
}) {
  const [hoveredFamilyId, setHoveredFamilyId] = useState<string | null>(null)
  const byTask = useMemo(() => new Map(issues.map((issue) => [issue.taskId, issue])), [issues])
  const goalIssues = useMemo(() => new Set(goals.map((g) => g.issueId)), [goals])
  const meetingIssues = useMemo(() => new Set(meetings.filter((meeting) => meeting.ownsIssue !== false).map((meeting) => meeting.issueId)), [meetings])
  const meetingByRootId = useMemo(() => new Map(meetings.map((item) => [meetingRootId(item.id), item])), [meetings])
  const tree = useMemo(() => buildMeetingBoardTree(tasks, issues, meetings), [tasks, issues, meetings])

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

  const matchesCard = useCallback((entry: FlatBoardCard, applyKind: boolean): boolean => {
    const { task, issue } = entry.node
    // 「仅看主单」：隐藏委派子单（嵌套卡 / agent 建单 / 有母单的任务）
    if (rootOnly && (entry.depth > 0 || issue?.createdBy === 'agent' || !!task.parentTaskId)) return false
    // 多维组合筛选（优先级/队员/后端/工作区/标签/仅置顶/仅待关注）：与置顶条、列计数、子单列表共用同一口径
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

  // 同源高亮按统一 familyId 分组：多层子单、跨棒接力与转接后依然联动，不再只看树根
  const activeHighlightGroup = highlightRelated && hoveredFamilyId && (familyCounts.get(hoveredFamilyId) ?? 0) > 1 ? hoveredFamilyId : null

  /** 置顶 / 挂起的 Issue 跨时间范围常驻看板顶部 */
  const pinnedNodes = useMemo(
    () => flatCards
      .filter((entry) => entry.node.issue?.pinned === true && matchesCard(entry, true))
      .map((entry) => entry.node)
      .sort((a, b) => (b.issue?.pinnedAt ?? updatedAt(b)) - (a.issue?.pinnedAt ?? updatedAt(a))),
    [flatCards, matchesCard]
  )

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

  return {
    hoveredFamilyId, setHoveredFamilyId, byTask, meetingByRootId, flatCards, cardKindOf,
    dayTotal, dayCounts, selectableDays, visibleCount, visibleChildIds, kindCounts,
    agentLabelOf, backendOptions, workdirOptions, labelOptions, agentOptions, advCount, advSummary,
    activeHighlightGroup, pinnedNodes, visibleColumns, collapsedSideCols
  }
}
