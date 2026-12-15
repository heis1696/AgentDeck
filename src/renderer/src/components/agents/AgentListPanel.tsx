import { RefreshCw, Search, Users, X } from 'lucide-react'
import type { AgentInfo, ApiPresetInfo, WorkerReviewSummary } from '../../api'
import { EmptyState } from '../../ui/EmptyState'
import { isSystemAgent } from '../../../../shared/triage'
import { AgentCard } from './AgentCard'
import type { AgentMainTab, AgentRoleFilter, StudioRailTab } from './constants'

export interface AgentListPanelProps {
  activeTab: AgentMainTab
  onTabChange: (tab: AgentMainTab) => void
  roleFilter: AgentRoleFilter
  onRoleFilterChange: (filter: AgentRoleFilter) => void
  backendFilter: string
  onBackendFilterChange: (backend: string) => void
  agentQuery: string
  onAgentQueryChange: (query: string) => void
  agents: AgentInfo[]
  presets: ApiPresetInfo[]
  reviewSummaries: Record<string, WorkerReviewSummary>
  agentsLoadState: 'loading' | 'ready' | 'error'
  agentsError: string | null
  agentsRefreshing: boolean
  hasAgentsSnapshot: boolean
  presetsLoadState: 'loading' | 'ready' | 'error'
  canWriteAgents: boolean
  deletingAgentIds: ReadonlySet<string>
  onReloadAgents: () => void
  onOpenStudio: (agent: AgentInfo, initialRailTab?: StudioRailTab) => void
  onToggleLock: (agent: AgentInfo) => void
  onRestorePrototype: (leaderId: string, protoId: string) => void
  onExportMd: (agent: AgentInfo) => void
  onDeleteAgent: (id: string) => void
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
  agents,
  presets,
  reviewSummaries,
  agentsLoadState,
  agentsError,
  agentsRefreshing,
  hasAgentsSnapshot,
  presetsLoadState,
  canWriteAgents,
  deletingAgentIds,
  onReloadAgents,
  onOpenStudio,
  onToggleLock,
  onRestorePrototype,
  onExportMd,
  onDeleteAgent
}: AgentListPanelProps) {
  const allExecutionAgents = agents.filter((a) => !isSystemAgent(a))
  const allSystemAgents = agents.filter(isSystemAgent)

  // KPI 计数
  const leaderCount = allExecutionAgents.filter((a) => (a.subordinates?.length ?? 0) > 0).length
  const consultCount = allExecutionAgents.filter((a) => (a.consultants?.length ?? 0) > 0).length
  const readonlyCount = allExecutionAgents.filter((a) => Boolean(a.sharedWorkspace)).length
  const derivedCount = allExecutionAgents.filter((a) => Boolean(a.derivedFrom)).length
  const baseProtoCount = allExecutionAgents.filter((a) => !a.derivedFrom).length

  // 团队中实际使用的平台列表（用于按平台筛选下拉）
  const activeBackends = Array.from(new Set(allExecutionAgents.map((a) => a.backend))).sort()

  const normalizedQuery = agentQuery.trim().toLowerCase()
  const matchesQuery = (a: AgentInfo) => {
    if (!normalizedQuery) return true
    return [a.name, a.role, a.backend, a.model, a.note]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(normalizedQuery)
  }

  const filteredExecutionAgents = allExecutionAgents.filter((a) => {
    if (roleFilter === 'leader' && !(a.subordinates?.length)) return false
    if (roleFilter === 'consult' && !(a.consultants?.length)) return false
    if (roleFilter === 'readonly' && !a.sharedWorkspace) return false
    if (roleFilter === 'derived' && !a.derivedFrom) return false
    if (backendFilter && a.backend !== backendFilter) return false
    return matchesQuery(a)
  })

  const hasActiveFilters = Boolean(normalizedQuery) || roleFilter !== 'all' || Boolean(backendFilter)
  const resetFilters = () => {
    onAgentQueryChange('')
    onRoleFilterChange('all')
    onBackendFilterChange('')
  }

  const toggleKpiFilter = (target: AgentRoleFilter) => {
    onRoleFilterChange(roleFilter === target ? 'all' : target)
  }

  const presetById = new Map(presets.map((p) => [p.id, p]))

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
              <span className="tm-kpi-badge is-indigo">⚡ 编排核心</span>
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
              <span className="tm-kpi-badge is-consult">💬 专项讨论</span>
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
              ⚡ 领队 ({leaderCount})
            </button>
            <button
              type="button"
              className={`tm-filter-pill is-consult ${roleFilter === 'consult' ? 'is-active' : ''}`}
              onClick={() => onRoleFilterChange('consult')}
            >
              💬 已配咨询 ({consultCount})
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
          {filteredExecutionAgents.map((a) => (
            <AgentCard
              key={a.id}
              agent={a}
              allAgents={agents}
              preset={a.presetId ? presetById.get(a.presetId) : undefined}
              review={reviewSummaries[a.id]}
              canWrite={canWriteAgents}
              deleting={deletingAgentIds.has(a.id)}
              onOpenStudio={onOpenStudio}
              onToggleLock={onToggleLock}
              onRestorePrototype={onRestorePrototype}
              onExportMd={onExportMd}
              onDelete={onDeleteAgent}
            />
          ))}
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
