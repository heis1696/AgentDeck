import { useMemo, useState, type DragEvent } from 'react'
import { ChevronDown, FolderPlus, MessageCircle, Pencil, Plus, RefreshCw, Search, UserPlus, Users, X, Zap } from 'lucide-react'
import type { AgentGroup, AgentInfo, ApiPresetInfo, WorkerReviewSummary } from '../../api'
import { EmptyState } from '../../ui/EmptyState'
import { isSystemAgent } from '../../../../shared/triage'
import { resolveSubordinateIds } from '../../../../shared/team-evolution'
import { AgentCard } from './AgentCard'
import {
  AGENT_DRAG_MIME,
  AgentGroupFilterBar,
  UNGROUPED_DROP_KEY,
  type AgentGroupFilterValue,
  type AgentViewMode
} from './AgentGroupFilterBar'
import { orderAgents, type AgentPreferences } from './agentPreferences'
import type { AgentMainTab, AgentRoleFilter, StudioRailTab } from './constants'

export const UNGROUPED_SECTION_KEY = UNGROUPED_DROP_KEY

export interface AgentListPanelProps {
  activeTab: AgentMainTab
  onTabChange: (tab: AgentMainTab) => void
  roleFilter: AgentRoleFilter
  onRoleFilterChange: (filter: AgentRoleFilter) => void
  backendFilter: string
  onBackendFilterChange: (backend: string) => void
  agentQuery: string
  onAgentQueryChange: (query: string) => void
  groups: AgentGroup[]
  preferences: AgentPreferences
  favoriteOnly: boolean
  onFavoriteOnlyChange: (value: boolean) => void
  onToggleFavorite: (id: string) => void
  onSortChange: (sort: 'manual' | 'name') => void
  onReorder: (source: string, target: string, after: boolean) => void
  onDuplicate: (agent: AgentInfo) => void
  onCreateGroup: () => void
  groupFilter: AgentGroupFilterValue
  onGroupFilterChange: (filter: AgentGroupFilterValue) => void
  viewMode: AgentViewMode
  onViewModeChange: (mode: AgentViewMode) => void
  collapsedGroupIds: ReadonlySet<string>
  onToggleGroupCollapsed: (sectionKey: string) => void
  onToggleCollapseAllGroups: (sectionKeys: string[]) => void
  agents: AgentInfo[]
  presets: ApiPresetInfo[]
  reviewSummaries: Record<string, WorkerReviewSummary>
  agentsLoadState: 'loading' | 'ready' | 'error'
  agentsError: string | null
  agentsRefreshing: boolean
  hasAgentsSnapshot: boolean
  presetsLoadState: 'loading' | 'ready' | 'error'
  /** 预置队员页签：bridge.agents.defaults / resetDefaults 可用（旧 preload 缺失时整组隐藏） */
  builtinSupported: boolean
  /** 预置队员待添加数（默认队伍里非系统引擎且 id 不在当前名单中的个数） */
  builtinPendingCount: number
  canWriteAgents: boolean
  canManageGroups: boolean
  deletingAgentIds: ReadonlySet<string>
  draggingAgentId?: string | null
  activeDropGroupId?: string | null
  onReloadAgents: () => void
  onOpenStudio: (agent: AgentInfo, initialRailTab?: StudioRailTab) => void
  onToggleLock: (agent: AgentInfo) => void
  onToggleEnabled: (agent: AgentInfo, disabled: boolean) => void
  onToggleFlag?: (agent: AgentInfo, key: 'isLeader' | 'sharedWorkspace') => void
  onRestorePrototype: (leaderId: string, protoId: string) => void
  onExportMd: (agent: AgentInfo) => void
  onDeleteAgent: (id: string) => void
  onOpenGroupManager: (editGroupId?: string) => void
  onOpenGroupMembers: (groupId: string) => void
  onAddAgentInGroup: (groupId?: string) => void
  onMoveAgentToGroup: (agentId: string, targetGroupId: string | undefined) => void
  onStartPointerDrag?: (agent: AgentInfo, clientX: number, clientY: number) => void
  shouldSuppressCardClick?: () => boolean
}

export function AgentListPanel({
  activeTab,
  onTabChange,
  roleFilter,
  onRoleFilterChange,
  backendFilter,
  onBackendFilterChange,
  agentQuery,
  onAgentQueryChange,
  groups,
  preferences, favoriteOnly, onFavoriteOnlyChange, onToggleFavorite, onSortChange, onReorder, onDuplicate, onCreateGroup,
  groupFilter,
  onGroupFilterChange,
  viewMode,
  onViewModeChange,
  collapsedGroupIds,
  onToggleGroupCollapsed,
  onToggleCollapseAllGroups,
  agents,
  presets,
  reviewSummaries,
  agentsLoadState,
  agentsError,
  agentsRefreshing,
  hasAgentsSnapshot,
  presetsLoadState,
  builtinSupported,
  builtinPendingCount,
  canWriteAgents,
  canManageGroups,
  deletingAgentIds,
  draggingAgentId = null,
  activeDropGroupId = null,
  onReloadAgents,
  onOpenStudio,
  onToggleLock,
  onToggleEnabled,
  onToggleFlag,
  onRestorePrototype,
  onExportMd,
  onDeleteAgent,
  onOpenGroupManager,
  onOpenGroupMembers,
  onAddAgentInGroup,
  onMoveAgentToGroup,
  onStartPointerDrag,
  shouldSuppressCardClick
}: AgentListPanelProps) {
  const [dropSectionKey, setDropSectionKey] = useState<string | null>(null)

  const allExecutionAgents = agents.filter((a) => !isSystemAgent(a))
  const allSystemAgents = agents.filter(isSystemAgent)

  const sortedGroups = useMemo(
    () => [...groups].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt),
    [groups]
  )
  const groupById = useMemo(
    () => new Map(sortedGroups.map((g) => [g.id, g])),
    [sortedGroups]
  )
  const resolveGroup = (a: AgentInfo): AgentGroup | undefined =>
    a.groupId ? groupById.get(a.groupId) : undefined

  // 按自定义分组统计执行 Agent 数量
  const { countsByGroupId, ungroupedCount } = useMemo(() => {
    const counts: Record<string, number> = {}
    let ungrouped = 0
    for (const g of sortedGroups) counts[g.id] = 0
    for (const a of allExecutionAgents) {
      if (a.groupId && groupById.has(a.groupId)) {
        counts[a.groupId] = (counts[a.groupId] ?? 0) + 1
      } else {
        ungrouped++
      }
    }
    return { countsByGroupId: counts, ungroupedCount: ungrouped }
  }, [allExecutionAgents, sortedGroups, groupById])

  // KPI 计数
  // 领队与 AgentCard 同口径：显式 isLeader，或按有效名单（显式 ∪ 公共，去重）计——只靠公共成员获得派单能力的队长也计入；解析用完整名册 agents
  const isLeaderCard = (a: AgentInfo) => a.isLeader === true || resolveSubordinateIds(a, agents).length > 0
  const leaderCount = allExecutionAgents.filter(isLeaderCard).length
  const consultCount = allExecutionAgents.filter((a) => (a.consultants?.length ?? 0) > 0).length
  const readonlyCount = allExecutionAgents.filter((a) => Boolean(a.sharedWorkspace)).length
  const derivedCount = allExecutionAgents.filter((a) => Boolean(a.derivedFrom)).length
  const baseProtoCount = allExecutionAgents.filter((a) => !a.derivedFrom).length

  // 团队中实际使用的平台列表（用于按平台筛选下拉）
  const activeBackends = Array.from(new Set(allExecutionAgents.map((a) => a.backend))).sort()

  const normalizedQuery = agentQuery.trim().toLowerCase()
  const matchesQuery = (a: AgentInfo) => {
    if (!normalizedQuery) return true
    const grp = resolveGroup(a)
    return [a.name, a.role, a.backend, a.model, a.note, grp?.name]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(normalizedQuery)
  }

  const baseFilteredExecutionAgents = allExecutionAgents.filter((a) => {
    if (favoriteOnly && !preferences.favorites.includes(a.id)) return false
    if (roleFilter === 'leader' && !isLeaderCard(a)) return false
    if (roleFilter === 'consult' && !(a.consultants?.length)) return false
    if (roleFilter === 'readonly' && !a.sharedWorkspace) return false
    if (roleFilter === 'derived' && !a.derivedFrom) return false
    if (backendFilter && a.backend !== backendFilter) return false
    return matchesQuery(a)
  })

  const effectiveGroupFilter: AgentGroupFilterValue =
    groupFilter === 'all' || groupFilter === 'ungrouped' || groupById.has(groupFilter)
      ? groupFilter
      : 'all'

  const filteredExecutionAgents = orderAgents(baseFilteredExecutionAgents.filter((a) => {
    if (effectiveGroupFilter === 'all') return true
    const grp = resolveGroup(a)
    if (effectiveGroupFilter === 'ungrouped') return !grp
    return grp?.id === effectiveGroupFilter
  }), preferences)

  const hasNonGroupFilters = favoriteOnly || Boolean(normalizedQuery) || roleFilter !== 'all' || Boolean(backendFilter)
  const hasActiveFilters = hasNonGroupFilters || effectiveGroupFilter !== 'all'
  const resetFilters = () => {
    onFavoriteOnlyChange(false)
    onAgentQueryChange('')
    onRoleFilterChange('all')
    onBackendFilterChange('')
    onGroupFilterChange('all')
  }

  const toggleKpiFilter = (target: AgentRoleFilter) => {
    onRoleFilterChange(roleFilter === target ? 'all' : target)
  }

  const presetById = new Map(presets.map((p) => [p.id, p]))
  const showGroupedSections =
    sortedGroups.length > 0 &&
    viewMode === 'grouped' &&
    effectiveGroupFilter === 'all' &&
    agentsLoadState === 'ready'

  // 分组视图下组装展示区块：先按 order 放自定义分组，再放未分组（有成员时展示）
  const groupedSections = useMemo(() => {
    if (!showGroupedSections) return []
    const byGroup = new Map<string, AgentInfo[]>()
    for (const g of sortedGroups) byGroup.set(g.id, [])
    const ungroupedAgents: AgentInfo[] = []
    for (const a of filteredExecutionAgents) {
      const grp = resolveGroup(a)
      if (grp) byGroup.get(grp.id)!.push(a)
      else ungroupedAgents.push(a)
    }
    const sections: Array<{
      key: string
      group?: AgentGroup
      title: string
      description?: string
      agents: AgentInfo[]
    }> = []
    for (const g of sortedGroups) {
      const members = byGroup.get(g.id) ?? []
      if (hasNonGroupFilters && members.length === 0) continue
      sections.push({
        key: g.id,
        group: g,
        title: g.name,
        description: g.description,
        agents: members
      })
    }
    if (ungroupedAgents.length > 0) {
      sections.push({
        key: UNGROUPED_SECTION_KEY,
        title: '未分组',
        description: '尚未归入自定义分组的执行 Agent',
        agents: ungroupedAgents
      })
    }
    return sections
  }, [showGroupedSections, sortedGroups, filteredExecutionAgents, hasNonGroupFilters, groupById])

  const visibleSectionKeys = groupedSections.map((s) => s.key)
  const allCollapsed =
    visibleSectionKeys.length > 0 && visibleSectionKeys.every((k) => collapsedGroupIds.has(k))

  const makeSectionDropHandlers = (sectionKey: string, targetGroupId: string | undefined) => {
    if (!canWriteAgents) return {}
    return {
      onDragEnter: (e: DragEvent<HTMLDivElement>) => {
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
        setDropSectionKey(sectionKey)
      },
      onDragOver: (e: DragEvent<HTMLDivElement>) => {
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
        if (dropSectionKey !== sectionKey) setDropSectionKey(sectionKey)
      },
      onDragLeave: (e: DragEvent<HTMLDivElement>) => {
        const related = e.relatedTarget as Node | null
        if (related && e.currentTarget.contains(related)) return
        setDropSectionKey((prev) => (prev === sectionKey ? null : prev))
      },
      onDrop: (e: DragEvent<HTMLDivElement>) => {
        e.preventDefault()
        setDropSectionKey(null)
        const agentId =
          e.dataTransfer?.getData(AGENT_DRAG_MIME) || e.dataTransfer?.getData('text/plain')
        if (agentId) onMoveAgentToGroup(agentId, targetGroupId)
      }
    }
  }

  // 相邻位置以当前可见分组为准，首尾按钮与实际可操作范围一致。
  const neighbors = new Map<string, { before?: string; after?: string }>()
  const tails = new Map<string, string>()
  for (const agent of filteredExecutionAgents) {
    const key = showGroupedSections ? resolveGroup(agent)?.id ?? '' : ''
    const before = tails.get(key)
    if (before) neighbors.get(before)!.after = agent.id
    neighbors.set(agent.id, { before })
    tails.set(key, agent.id)
  }
  const renderExecutionCard = (a: AgentInfo, showGroupBadge: boolean) => {
    const before = neighbors.get(a.id)?.before
    const after = neighbors.get(a.id)?.after
    return (
      <AgentCard
        key={a.id}
        favorite={preferences.favorites.includes(a.id)}
        onToggleFavorite={() => onToggleFavorite(a.id)}
        onDuplicate={() => onDuplicate(a)}
        onMoveUp={before ? () => onReorder(a.id, before, false) : undefined}
        onMoveDown={after ? () => onReorder(a.id, after, true) : undefined}
        sortManual={preferences.sort === 'manual'}
        dropPosition={activeDropGroupId === `__card__before:${encodeURIComponent(a.id)}` ? 'before' : activeDropGroupId === `__card__after:${encodeURIComponent(a.id)}` ? 'after' : undefined}
        agent={a}
        allAgents={agents}
        preset={a.presetId ? presetById.get(a.presetId) : undefined}
        review={reviewSummaries[a.id]}
        group={resolveGroup(a)}
        groups={sortedGroups}
        showGroupBadge={showGroupBadge}
        draggableEnabled={true}
        isDragging={draggingAgentId === a.id}
        canWrite={canWriteAgents}
        deleting={deletingAgentIds.has(a.id)}
        onOpenStudio={onOpenStudio}
        onToggleLock={onToggleLock}
        onToggleEnabled={onToggleEnabled}
        onToggleFlag={onToggleFlag}
        onRestorePrototype={onRestorePrototype}
        onExportMd={onExportMd}
        onDelete={onDeleteAgent}
        onMoveToGroup={onMoveAgentToGroup}
        onOpenGroupManager={() => onOpenGroupManager()}
        onPointerDragStart={onStartPointerDrag}
        shouldSuppressClick={shouldSuppressCardClick}
      />
    )
  }

  return (
    <>
      {/* 顶部分段主导航栏（保留 tm-section-head 锚点供视觉基线测量与内容间距校验） */}
      <div className="tm-nav-bar tm-section-head">
        <div className="tm-seg-tabs" role="tablist" aria-label="Agent 管理分区">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'team'}
            className={`tm-seg-tab ${activeTab === 'team' ? 'is-active' : ''}`}
            onClick={() => onTabChange('team')}
          >
            团队编制
            <span className="tm-seg-count">{allExecutionAgents.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'system'}
            className={`tm-seg-tab ${activeTab === 'system' ? 'is-active' : ''}`}
            onClick={() => onTabChange('system')}
          >
            系统引擎
            <span className="tm-seg-count">{allSystemAgents.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'presets'}
            className={`tm-seg-tab ${activeTab === 'presets' ? 'is-active' : ''}`}
            onClick={() => onTabChange('presets')}
          >
            API 预设
            <span className="tm-seg-count">{presets.length}</span>
            {presetsLoadState === 'error' && <span className="tm-tab-err-dot" title="预设加载失败" />}
          </button>
          {builtinSupported && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'builtin'}
              className={`tm-seg-tab ${activeTab === 'builtin' ? 'is-active' : ''}`}
              onClick={() => onTabChange('builtin')}
            >
              预置队员
              <span className={`tm-seg-count ${builtinPendingCount > 0 ? 'has-pending' : ''}`}>
                {builtinPendingCount}
              </span>
            </button>
          )}
        </div>
        <span className="tm-nav-hint">点击任意卡片进入全页「Agent 设计工作台」编辑</span>
      </div>

      {/* Tab 1：团队编制（首张 tm-section，非当前 Tab 时仅 CSS 隐藏以保持既有 DOM/筛选测试契约） */}
      <section className={`tm-section ${activeTab !== 'team' ? 'tm-tab-hidden' : ''}`}>
        {/* 4 格精简指标概览条 */}
        {agentsLoadState === 'ready' && (
          <div className="tm-kpi-strip">
            <button
              type="button"
              className={`tm-kpi-card ${roleFilter === 'leader' ? 'is-active' : ''}`}
              onClick={() => toggleKpiFilter('leader')}
              title="点击按领队筛选"
            >
              <div>
                <div className="tm-kpi-label">领队（可派单）</div>
                <div className="tm-kpi-val">{leaderCount}</div>
              </div>
              <span className="tm-kpi-badge is-indigo"><Zap size={11} aria-hidden="true" />编排核心</span>
            </button>
            <button
              type="button"
              className={`tm-kpi-card ${roleFilter === 'consult' ? 'is-active' : ''}`}
              onClick={() => toggleKpiFilter('consult')}
              title="点击按已配置咨询关系筛选"
            >
              <div>
                <div className="tm-kpi-label">已配置咨询关系</div>
                <div className="tm-kpi-val">{consultCount}</div>
              </div>
              <span className="tm-kpi-badge is-consult"><MessageCircle size={11} aria-hidden="true" />专项讨论</span>
            </button>
            <button
              type="button"
              className={`tm-kpi-card ${roleFilter === 'readonly' ? 'is-active' : ''}`}
              onClick={() => toggleKpiFilter('readonly')}
              title="点击按只读专员筛选"
            >
              <div>
                <div className="tm-kpi-label">通用原型 / 专员</div>
                <div className="tm-kpi-val">{baseProtoCount}</div>
              </div>
              <span className="tm-kpi-badge is-teal">可复用底座</span>
            </button>
            <button
              type="button"
              className={`tm-kpi-card ${roleFilter === 'derived' ? 'is-active' : ''}`}
              onClick={() => toggleKpiFilter('derived')}
              title="点击按派生分身筛选"
            >
              <div>
                <div className="tm-kpi-label">工作区 / 全局派生分身</div>
                <div className="tm-kpi-val">{derivedCount}</div>
              </div>
              <span className="tm-kpi-badge is-violet">自进化专职</span>
            </button>
          </div>
        )}

        {/* 多维筛选条 */}
        <div className="tm-filter-bar">
          <div className="tm-filter-pills" role="group" aria-label="按角色与能力筛选">
            <button
              type="button"
              className={`tm-filter-pill ${roleFilter === 'all' ? 'is-active' : ''}`}
              onClick={() => onRoleFilterChange('all')}
            >
              全部 ({allExecutionAgents.length})
            </button>
            <button
              type="button"
              className={`tm-filter-pill ${roleFilter === 'leader' ? 'is-active' : ''}`}
              onClick={() => onRoleFilterChange('leader')}
            >
              <Zap size={12} aria-hidden="true" />
              领队 ({leaderCount})
            </button>
            <button
              type="button"
              className={`tm-filter-pill is-consult ${roleFilter === 'consult' ? 'is-active' : ''}`}
              onClick={() => onRoleFilterChange('consult')}
            >
              <MessageCircle size={12} aria-hidden="true" />
              已配咨询 ({consultCount})
            </button>
            <button
              type="button"
              className={`tm-filter-pill ${roleFilter === 'readonly' ? 'is-active' : ''}`}
              onClick={() => onRoleFilterChange('readonly')}
            >
              只读专员 ({readonlyCount})
            </button>
            <button
              type="button"
              className={`tm-filter-pill ${roleFilter === 'derived' ? 'is-active' : ''}`}
              onClick={() => onRoleFilterChange('derived')}
            >
              派生分身 ({derivedCount})
            </button>
          </div>

          <div className="tm-filter-right">
            {activeBackends.length > 1 && (
              <select
                className="tm-backend-select"
                aria-label="按平台筛选"
                value={backendFilter}
                onChange={(e) => onBackendFilterChange(e.target.value)}
              >
                <option value="">全部平台</option>
                {activeBackends.map((b) => (
                  <option key={b} value={b}>{b}</option>
                ))}
              </select>
            )}
            <label className="tm-filter">
              <Search size={13} aria-hidden="true" />
              <input
                aria-label="筛选 Agent"
                value={agentQuery}
                onChange={(e) => onAgentQueryChange(e.target.value)}
                placeholder="搜索名称、角色、模型、后端…"
              />
              {agentQuery && (
                <button
                  type="button"
                  className="tm-filter-clear"
                  aria-label="清空搜索"
                  onClick={() => onAgentQueryChange('')}
                >
                  <X size={12} />
                </button>
              )}
            </label>
          </div>
        </div>

        {/* 自定义分组快捷栏（创建至少 1 个分组后展开） */}
        <AgentGroupFilterBar
          groups={sortedGroups}
          favoriteOnly={favoriteOnly}
          onFavoriteOnlyChange={onFavoriteOnlyChange}
          sort={preferences.sort}
          onSortChange={onSortChange}
          onCreateGroup={onCreateGroup}
          selectedGroup={effectiveGroupFilter}
          onSelectGroup={onGroupFilterChange}
          totalExecutionCount={allExecutionAgents.length}
          countsByGroupId={countsByGroupId}
          ungroupedCount={ungroupedCount}
          viewMode={viewMode}
          onViewModeChange={onViewModeChange}
          allCollapsed={allCollapsed}
          onToggleCollapseAll={() => onToggleCollapseAllGroups(visibleSectionKeys)}
          canManage={canManageGroups}
          canDropAgents={canWriteAgents}
          isDraggingAgent={Boolean(draggingAgentId)}
          activeDropGroupId={activeDropGroupId}
          onOpenManager={() => onOpenGroupManager()}
          onDropAgentToGroup={onMoveAgentToGroup}
        />

        {showGroupedSections ? (
          <div className="tm-group-stack">
            {agentsError && hasAgentsSnapshot && (
              <div className="data-state-banner data-state-stale" role="status">
                <RefreshCw size={13} />
                <span>Agent 列表显示上次成功快照：{agentsError}</span>
                <button className="btn" type="button" onClick={onReloadAgents} disabled={agentsRefreshing}>
                  <RefreshCw size={12} className={agentsRefreshing ? 'spin' : ''} /> 重试
                </button>
              </div>
            )}

            {groupedSections.map((sec) => {
              const collapsed = collapsedGroupIds.has(sec.key)
              const isDropTarget =
                canWriteAgents && (dropSectionKey === sec.key || activeDropGroupId === sec.key)
              const targetGroupId = sec.group?.id
              return (
                <div
                  key={sec.key}
                  data-group-id={sec.group ? sec.group.id : 'ungrouped'}
                  data-drop-group-id={sec.key}
                  className={`tm-group-section ${collapsed ? 'is-collapsed' : ''} ${isDropTarget ? 'is-drop-target' : ''}`}
                  {...makeSectionDropHandlers(sec.key, targetGroupId)}
                >
                  <div className="tm-group-head">
                    <button
                      type="button"
                      className="tm-group-toggle"
                      aria-expanded={!collapsed}
                      onClick={() => onToggleGroupCollapsed(sec.key)}
                    >
                      <span className="tm-group-chevron" aria-hidden="true">
                        <ChevronDown size={14} />
                      </span>
                      {sec.group ? (
                        <span
                          className="tm-group-accent-bar"
                          style={{ background: sec.group.color }}
                          aria-hidden="true"
                        />
                      ) : (
                        <span className="tm-group-accent-bar is-ungrouped" aria-hidden="true" />
                      )}
                      <span className="tm-group-title">{sec.title}</span>
                      <span className="tm-group-count">{sec.agents.length}</span>
                      {sec.description && (
                        <span className="tm-group-desc" title={sec.description}>
                          {sec.description}
                        </span>
                      )}
                    </button>

                    {sec.group && (
                      <div className="tm-group-head-acts">
                        <button
                          type="button"
                          className="btn sm"
                          disabled={!canWriteAgents}
                          onClick={() => onOpenGroupMembers(sec.group!.id)}
                          title={`选择已有 Agent 添加到「${sec.group.name}」`}
                        >
                          <UserPlus size={12} aria-hidden="true" />
                          添加成员
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          disabled={!canWriteAgents}
                          onClick={() => onAddAgentInGroup(sec.group!.id)}
                          title={`在「${sec.group.name}」中新建一个全新 Agent`}
                        >
                          <Plus size={12} aria-hidden="true" />
                          新建 Agent
                        </button>
                        <button
                          type="button"
                          className="tm-act"
                          disabled={!canManageGroups}
                          onClick={() => onOpenGroupManager(sec.group!.id)}
                          title={`编辑分组「${sec.group.name}」`}
                          aria-label={`编辑分组 ${sec.group.name}`}
                        >
                          <Pencil size={13} aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="tm-group-body">
                    {sec.agents.length > 0 ? (
                      <div className="tm-grid">
                        {sec.agents.map((a) => renderExecutionCard(a, false))}
                      </div>
                    ) : (
                      <div className="tm-group-empty">
                        <span>暂无 Agent — 点击「添加成员」勾选已有 Agent，或将卡片拖入此处。</span>
                        {sec.group && (
                          <div className="tm-group-empty-acts">
                            <button
                              type="button"
                              className="btn primary sm"
                              disabled={!canWriteAgents}
                              onClick={() => onOpenGroupMembers(sec.group!.id)}
                            >
                              <UserPlus size={12} aria-hidden="true" />
                              添加成员
                            </button>
                            <button
                              type="button"
                              className="btn sm"
                              disabled={!canWriteAgents}
                              onClick={() => onAddAgentInGroup(sec.group!.id)}
                            >
                              <Plus size={12} aria-hidden="true" />
                              新建 Agent
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}

            {hasNonGroupFilters && groupedSections.length === 0 && (
              <div className="tm-empty tm-empty-filtered">
                <Users size={20} />
                <span>没有匹配的执行 Agent。</span>
                <button className="btn" type="button" onClick={resetFilters}>清除筛选</button>
              </div>
            )}
          </div>
        ) : (
          <div className="tm-grid">
            {agentsLoadState === 'loading' && (
              <EmptyState compact icon={Users} title="Agent 加载中" description="正在读取队伍列表。" />
            )}
            {agentsLoadState === 'error' && !hasAgentsSnapshot && (
              <EmptyState
                compact
                icon={Users}
                title="Agent 加载失败"
                description={agentsError ?? '无法读取 Agent 列表。'}
                action={
                  <button className="btn" type="button" onClick={onReloadAgents}>
                    <RefreshCw size={13} /> 重试
                  </button>
                }
              />
            )}
            {agentsError && hasAgentsSnapshot && (
              <div className="data-state-banner data-state-stale tm-full-span" role="status">
                <RefreshCw size={13} />
                <span>Agent 列表显示上次成功快照：{agentsError}</span>
                <button className="btn" type="button" onClick={onReloadAgents} disabled={agentsRefreshing}>
                  <RefreshCw size={12} className={agentsRefreshing ? 'spin' : ''} /> 重试
                </button>
              </div>
            )}
            {filteredExecutionAgents.map((a) => renderExecutionCard(a, sortedGroups.length > 0))}
            {agentsLoadState === 'ready' && hasActiveFilters && filteredExecutionAgents.length === 0 && (
              <div className="tm-empty tm-empty-filtered">
                <Users size={20} />
                <span>没有匹配的执行 Agent。</span>
                <button className="btn" type="button" onClick={resetFilters}>清除筛选</button>
              </div>
            )}
            {agentsLoadState === 'ready' && !hasActiveFilters && allExecutionAgents.length === 0 && (
              <div className="tm-empty">
                <Users size={20} />
                <span>还没有 Agent——从描述生成一个，或手动新建。</span>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Tab 2：系统引擎 */}
      <section className={`tm-section tm-system-section ${activeTab !== 'system' ? 'tm-tab-hidden' : ''}`}>
        <div className="tm-subhead">
          <div className="tm-section-title">
            <h3>系统内置引擎</h3>
            <span className="tm-section-desc">平台内置辅助引擎，负责 Agent 锻造、动态思考定档与 Git 提交起草，不参与日常任务派发。</span>
          </div>
        </div>
        <div className="tm-grid">
          {allSystemAgents.map((a) => (
            <AgentCard
              key={a.id}
              agent={a}
              allAgents={agents}
              preset={a.presetId ? presetById.get(a.presetId) : undefined}
              canWrite={canWriteAgents}
              deleting={false}
              onOpenStudio={onOpenStudio}
              onToggleLock={onToggleLock}
              onToggleEnabled={onToggleEnabled}
              onRestorePrototype={onRestorePrototype}
              onExportMd={onExportMd}
              onDelete={onDeleteAgent}
            />
          ))}
          {agentsLoadState === 'ready' && allSystemAgents.length === 0 && (
            <div className="tm-empty">暂无系统内置引擎。</div>
          )}
        </div>
      </section>
    </>
  )
}
