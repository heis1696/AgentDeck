// Agent 管理主页视图：渲染页头统计与团队编制、API 预设、预置队员面板。

import type { RefObject } from 'react'
import { Users } from 'lucide-react'
import type {
  AgentGroup,
  AgentInfo as Agent,
  ApiPresetInfo as Preset,
  WorkerReviewSummary
} from '../../api'
import { PageHeader } from '../../ui/PageHeader'
import { isSystemAgent } from '../../../../shared/triage'
import type { AgentGroupFilterValue, AgentViewMode } from '../agents/AgentGroupFilterBar'
import { AgentListPanel } from '../agents/AgentListPanel'
import type { AgentPreferences } from '../agents/agentPreferences'
import { BuiltinPresetsPanel } from '../agents/BuiltinPresetsPanel'
import type { AgentMainTab, AgentRoleFilter, PresetProbeStatus, StudioRailTab } from '../agents/constants'
import { PresetsPanel } from '../agents/PresetsPanel'
import { AgentsHeaderActions } from './AgentsHeaderActions'
import type { ListLoadState } from './listHelpers'
import { WorkerTuneProposals, type useWorkerTuneProposals } from './WorkerTuneProposals'

export interface AgentsHomeContentProps {
  tune: ReturnType<typeof useWorkerTuneProposals>
  scrollBodyRef: RefObject<HTMLDivElement>
  agents: Agent[]
  groups: AgentGroup[]
  presets: Preset[]
  reviewSummaries: Record<string, WorkerReviewSummary>
  agentsLoadState: ListLoadState
  agentsError: string | null
  agentsRefreshing: boolean
  hasAgentsSnapshot: boolean
  presetsLoadState: ListLoadState
  presetsError: string | null
  presetsRefreshing: boolean
  hasPresetsSnapshot: boolean
  builtinDefaults: Agent[]
  builtinLoadState: ListLoadState
  builtinError: string | null
  builtinSupported: boolean
  builtinPendingCount: number
  canWriteAgents: boolean
  canManageGroups: boolean
  canWritePresets: boolean
  deletingAgentIds: Set<string>
  draggingAgentId: string | null
  activeDropGroupId: string | null
  activeTab: AgentMainTab
  onTabChange: (tab: AgentMainTab) => void
  roleFilter: AgentRoleFilter
  onRoleFilterChange: (role: AgentRoleFilter) => void
  backendFilter: string
  onBackendFilterChange: (backend: string) => void
  agentQuery: string
  onAgentQueryChange: (query: string) => void
  groupFilter: AgentGroupFilterValue
  onGroupFilterChange: (groupFilter: AgentGroupFilterValue) => void
  viewMode: AgentViewMode
  onViewModeChange: (mode: AgentViewMode) => void
  collapsedGroupIds: Set<string>
  onToggleGroupCollapsed: (sectionKey: string) => void
  onToggleCollapseAllGroups: (sectionKeys: string[]) => void
  preferences: AgentPreferences
  favoriteOnly: boolean
  onFavoriteOnlyChange: (favoriteOnly: boolean) => void
  onToggleFavorite: (id: string) => void
  onSortChange: (sort: AgentPreferences['sort']) => void
  onReorder: (source: string, target: string, after: boolean) => void
  onDuplicate: (source: Agent) => void
  onCreateGroup: () => void
  bundleBusy: boolean
  onExportAll: () => void
  onImportAll: () => void
  onImportMd: () => void
  onOpenDraft: () => void
  onAddAgent: (presetGroupId?: string) => void
  onReloadAgents: () => void
  onOpenStudio: (agent: Agent, initialTab?: StudioRailTab) => void
  onToggleLock: (agent: Agent) => void
  onToggleEnabled: (agent: Agent, disabled: boolean) => void
  onToggleFlag?: (agent: Agent, key: 'isLeader' | 'sharedWorkspace') => void
  onRestorePrototype: (leaderId: string, protoId: string) => void
  onExportMd: (agent: Agent) => void
  onDeleteAgent: (id: string) => void
  onOpenGroupManager: (editGroupId?: string) => void
  onOpenGroupMembers: (groupId: string) => void
  onMoveAgentToGroup: (agentId: string, targetGroupId: string | undefined) => void
  onStartPointerDrag: (agent: Agent, startX: number, startY: number) => void
  shouldSuppressCardClick: () => boolean
  creatingPreset: boolean
  testingPresetId: string | null
  presetProbeStats: Record<string, PresetProbeStatus>
  deletingPresetIds: Set<string>
  onReloadPresets: () => void
  onAddPreset: () => void
  onEditPreset: (preset: Preset) => void
  onTestPreset: (preset: Preset) => void
  onDeletePreset: (id: string) => void
  onReloadDefaults: () => void
  onAddBuiltinPreset: (preset: Agent) => void
  onResetToDefaultTeam: () => void
}

export function AgentsHomeContent({
  tune,
  scrollBodyRef,
  agents,
  groups,
  presets,
  reviewSummaries,
  agentsLoadState,
  agentsError,
  agentsRefreshing,
  hasAgentsSnapshot,
  presetsLoadState,
  presetsError,
  presetsRefreshing,
  hasPresetsSnapshot,
  builtinDefaults,
  builtinLoadState,
  builtinError,
  builtinSupported,
  builtinPendingCount,
  canWriteAgents,
  canManageGroups,
  canWritePresets,
  deletingAgentIds,
  draggingAgentId,
  activeDropGroupId,
  activeTab,
  onTabChange,
  roleFilter,
  onRoleFilterChange,
  backendFilter,
  onBackendFilterChange,
  agentQuery,
  onAgentQueryChange,
  groupFilter,
  onGroupFilterChange,
  viewMode,
  onViewModeChange,
  collapsedGroupIds,
  onToggleGroupCollapsed,
  onToggleCollapseAllGroups,
  preferences,
  favoriteOnly,
  onFavoriteOnlyChange,
  onToggleFavorite,
  onSortChange,
  onReorder,
  onDuplicate,
  onCreateGroup,
  bundleBusy,
  onExportAll,
  onImportAll,
  onImportMd,
  onOpenDraft,
  onAddAgent,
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
  onMoveAgentToGroup,
  onStartPointerDrag,
  shouldSuppressCardClick,
  creatingPreset,
  testingPresetId,
  presetProbeStats,
  deletingPresetIds,
  onReloadPresets,
  onAddPreset,
  onEditPreset,
  onTestPreset,
  onDeletePreset,
  onReloadDefaults,
  onAddBuiltinPreset,
  onResetToDefaultTeam
}: AgentsHomeContentProps) {
  return (
    <>
      <PageHeader
        title="Agent"
        icon={<Users size={16} />}
        count={agentsLoadState === 'ready' ? agents.length : undefined}
        actions={
          <AgentsHeaderActions
            canWriteAgents={canWriteAgents}
            agentsLoadState={agentsLoadState}
            bundleBusy={bundleBusy}
            onExportAll={onExportAll}
            onImportAll={onImportAll}
            onImportMd={onImportMd}
            onOpenDraft={onOpenDraft}
            onAddAgent={() => onAddAgent()}
          />
        }
        metadata={
          <span className="page-desc">
            执行 Agent {agents.filter((a) => !isSystemAgent(a)).length} · 系统内置 {agents.filter(isSystemAgent).length} · API 预设 {presets.length}
          </span>
        }
      />
      <div className="psh-body" ref={scrollBodyRef}>
        {activeTab === 'team' && (
          <WorkerTuneProposals tune={tune} canWriteAgents={canWriteAgents && !bundleBusy} />
        )}
        <AgentListPanel
          activeTab={activeTab}
          onTabChange={onTabChange}
          roleFilter={roleFilter}
          onRoleFilterChange={onRoleFilterChange}
          backendFilter={backendFilter}
          onBackendFilterChange={onBackendFilterChange}
          agentQuery={agentQuery}
          onAgentQueryChange={onAgentQueryChange}
          groups={groups}
          preferences={preferences}
          favoriteOnly={favoriteOnly}
          onFavoriteOnlyChange={onFavoriteOnlyChange}
          onToggleFavorite={onToggleFavorite}
          onSortChange={onSortChange}
          onReorder={onReorder}
          onDuplicate={onDuplicate}
          onCreateGroup={onCreateGroup}
          groupFilter={groupFilter}
          onGroupFilterChange={onGroupFilterChange}
          viewMode={viewMode}
          onViewModeChange={onViewModeChange}
          collapsedGroupIds={collapsedGroupIds}
          onToggleGroupCollapsed={onToggleGroupCollapsed}
          onToggleCollapseAllGroups={onToggleCollapseAllGroups}
          agents={agents}
          presets={presets}
          reviewSummaries={reviewSummaries}
          agentsLoadState={agentsLoadState}
          agentsError={agentsError}
          agentsRefreshing={agentsRefreshing}
          hasAgentsSnapshot={hasAgentsSnapshot}
          presetsLoadState={presetsLoadState}
          builtinSupported={builtinSupported}
          builtinPendingCount={builtinPendingCount}
          canWriteAgents={canWriteAgents}
          canManageGroups={canManageGroups}
          deletingAgentIds={deletingAgentIds}
          draggingAgentId={draggingAgentId}
          activeDropGroupId={activeDropGroupId}
          onReloadAgents={onReloadAgents}
          onOpenStudio={onOpenStudio}
          onToggleLock={onToggleLock}
          onToggleEnabled={onToggleEnabled}
          onToggleFlag={onToggleFlag}
          onRestorePrototype={onRestorePrototype}
          onExportMd={onExportMd}
          onDeleteAgent={onDeleteAgent}
          onOpenGroupManager={onOpenGroupManager}
          onOpenGroupMembers={onOpenGroupMembers}
          onAddAgentInGroup={(gid) => onAddAgent(gid)}
          onMoveAgentToGroup={onMoveAgentToGroup}
          onStartPointerDrag={onStartPointerDrag}
          shouldSuppressCardClick={shouldSuppressCardClick}
        />
        <PresetsPanel
          visible={activeTab === 'presets'}
          presets={presets}
          agents={agents}
          loadState={presetsLoadState}
          error={presetsError}
          refreshing={presetsRefreshing}
          hasSnapshot={hasPresetsSnapshot}
          canWritePresets={canWritePresets}
          canWriteAgents={canWriteAgents}
          creatingPreset={creatingPreset}
          testingPresetId={testingPresetId}
          probeStats={presetProbeStats}
          deletingPresetIds={deletingPresetIds}
          onReload={onReloadPresets}
          onAdd={onAddPreset}
          onEdit={onEditPreset}
          onTest={onTestPreset}
          onDelete={onDeletePreset}
        />
        {builtinSupported && (
          <BuiltinPresetsPanel
            visible={activeTab === 'builtin'}
            defaults={builtinDefaults}
            defaultsLoadState={builtinLoadState}
            defaultsError={builtinError}
            agents={agents}
            canWriteAgents={canWriteAgents}
            onReloadDefaults={onReloadDefaults}
            onAddPreset={onAddBuiltinPreset}
            onReset={onResetToDefaultTeam}
          />
        )}
      </div>
    </>
  )
}
