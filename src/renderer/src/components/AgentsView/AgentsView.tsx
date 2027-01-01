// Agent 管理页主协调组件：串联数据加载、分组筛选、拖拽排序、工作台草稿、锻造向导与预设管理。

import { useState } from 'react'
import { AgentStudio } from '../agents/AgentStudio'
import { AgentDragGhost } from './AgentDragGhost'
import { AgentsHomeContent } from './AgentsHomeContent'
import { AgentsModals } from './AgentsModals'
import { useWorkerTuneProposals } from './WorkerTuneProposals'
import { useAgentGroupsAndFilters } from './useAgentGroupsAndFilters'
import { useAgentPointerDrag } from './useAgentPointerDrag'
import { useAgentsData } from './useAgentsData'
import { useAgentStudioDraft } from './useAgentStudioDraft'
import { useDraftWizardAndBundle } from './useDraftWizardAndBundle'
import { usePresetsManager } from './usePresetsManager'

/** Agent 管理页（顶级 tab）：分段导航主页（团队编制 / 系统引擎 / API 预设）+ 全页双栏 AgentStudio 设计工作台。 */
export function AgentsView() {
  const data = useAgentsData({
    onGroupFilterPrune: (validIds) => filters.pruneGroupFilter(validIds),
    onGroupsSaved: (validIds) => studio.pruneEditingGroupId(validIds),
    onAgentDeleted: (id) => studio.clearEditingIfDeleted(id)
  })

  const [tuneBusy, setTuneBusy] = useState(false)
  const canWriteAgents = data.canWriteAgents && !tuneBusy
  const filters = useAgentGroupsAndFilters({
    agents: data.agents,
    groups: data.groups,
    canWriteAgents,
    agentsSnapshotRef: data.agentsSnapshotRef,
    saveAgents_: data.saveAgents_
  })

  const studio = useAgentStudioDraft({
    agents: data.agents,
    agentsSaving: data.agentsSaving || tuneBusy,
    canWriteAgents,
    saveAgents_: data.saveAgents_,
    applyAgentsSnapshot: data.applyAgentsSnapshot,
    loadMcpServers: data.loadMcpServers
  })

  const drag = useAgentPointerDrag({
    agents: data.agents,
    groups: data.groups,
    preferencesSort: filters.preferences.sort,
    viewMode: filters.viewMode,
    handleMoveAgentToGroup: filters.handleMoveAgentToGroup,
    reorderAgent: filters.reorderAgent
  })

  const wizard = useDraftWizardAndBundle({
    canWriteAgents,
    onApplyDraftToStudio: studio.openDraftInStudio,
    onReloadAfterImport: async () => {
      await Promise.all([data.loadAgents(), data.loadGroups()])
    }
  })

  const tune = useWorkerTuneProposals({
    canReview: data.canWriteAgents && !studio.editing && filters.activeTab === 'team' && !wizard.bundleBusy,
    setBusy: setTuneBusy,
    reloadAgents: data.loadAgents
  })

  const presetsMgr = usePresetsManager({
    agents: data.agents,
    presets: data.presets,
    canWriteAgents,
    canWritePresets: data.canWritePresets,
    saveAgents_: data.saveAgents_,
    savePresets_: data.savePresets_
  })

  return (
    <div className={`psh-page ${drag.pointerDrag ? 'is-agent-dragging' : ''}`}>
      {studio.editing ? (
        <AgentStudio
          draft={studio.editing}
          original={studio.editingOriginal}
          isNew={!data.agents.some((a) => a.id === studio.editing!.id)}
          allAgents={data.agents}
          groups={data.groups}
          presets={data.presets}
          mcpServers={data.mcpServers}
          catalog={studio.catalog}
          fetchingCatalog={studio.fetching}
          review={data.reviewSummaries[studio.editing.id]}
          activeWorkspaceDir={studio.activeWorkspaceDir}
          canWriteAgents={canWriteAgents}
          canManageGroups={data.canManageGroups && !tuneBusy}
          saving={data.agentsSaving || tuneBusy}
          railTab={studio.studioRailTab}
          revisionsVersion={studio.revisionsVersion}
          onRailTabChange={studio.setStudioRailTab}
          onChange={studio.patchEditing}
          onOpenGroupManager={() => filters.openGroupManager()}
          onRefetchCatalog={studio.refetchCatalog}
          onBack={() => void studio.handleBackFromStudio()}
          onReset={studio.resetEditing}
          onSave={() => void studio.commitEditing()}
          onExportMd={(a) => void wizard.exportMd(a)}
          onToggleLock={(a) => void studio.handleToggleLock(a)}
          onToggleEnabled={(a, disabled) => void studio.handleToggleEnabled(a, disabled)}
          onRestorePrototype={(lid, pid) => void studio.handleRestorePrototype(lid, pid)}
          onApplyPatchAndSave={studio.handleApplyPatchAndSave}
          onConvertFailureToMemory={studio.convertFailureToMemory}
          onRollbackRevision={studio.handleRollbackRevision}
        />
      ) : (
        <AgentsHomeContent
          tune={tune}
          scrollBodyRef={drag.scrollBodyRef}
          agents={data.agents}
          groups={data.groups}
          presets={data.presets}
          reviewSummaries={data.reviewSummaries}
          agentsLoadState={data.agentsLoadState}
          agentsError={data.agentsError}
          agentsRefreshing={data.agentsRefreshing}
          hasAgentsSnapshot={data.hasAgentsSnapshot}
          presetsLoadState={data.presetsLoadState}
          presetsError={data.presetsError}
          presetsRefreshing={data.presetsRefreshing}
          hasPresetsSnapshot={data.hasPresetsSnapshot}
          builtinDefaults={data.builtinDefaults}
          builtinLoadState={data.builtinLoadState}
          builtinError={data.builtinError}
          builtinSupported={data.builtinSupported}
          builtinPendingCount={data.builtinPendingCount}
          canWriteAgents={canWriteAgents}
          canManageGroups={data.canManageGroups && !tuneBusy}
          canWritePresets={data.canWritePresets}
          deletingAgentIds={data.deletingAgentIds}
          draggingAgentId={drag.pointerDrag?.agent.id ?? null}
          activeDropGroupId={drag.pointerDrag?.targetKey ?? null}
          activeTab={filters.activeTab}
          onTabChange={filters.setActiveTab}
          roleFilter={filters.roleFilter}
          onRoleFilterChange={filters.setRoleFilter}
          backendFilter={filters.backendFilter}
          onBackendFilterChange={filters.setBackendFilter}
          agentQuery={filters.agentQuery}
          onAgentQueryChange={filters.setAgentQuery}
          groupFilter={filters.groupFilter}
          onGroupFilterChange={filters.setGroupFilter}
          viewMode={filters.viewMode}
          onViewModeChange={filters.handleViewModeChange}
          collapsedGroupIds={filters.collapsedGroupIds}
          onToggleGroupCollapsed={filters.handleToggleGroupCollapsed}
          onToggleCollapseAllGroups={filters.handleToggleCollapseAllGroups}
          preferences={filters.preferences}
          favoriteOnly={filters.favoriteOnly}
          onFavoriteOnlyChange={filters.setFavoriteOnly}
          onToggleFavorite={filters.toggleFavorite}
          onSortChange={filters.setSort}
          onReorder={filters.reorderAgent}
          onDuplicate={studio.duplicateAgent}
          onCreateGroup={filters.openCreateGroup}
          bundleBusy={wizard.bundleBusy}
          onExportAll={() => void wizard.exportAll()}
          onImportAll={() => void wizard.importAll()}
          onImportMd={() => void wizard.importMd()}
          onOpenDraft={wizard.openDraft}
          onAddAgent={studio.addAgent}
          onReloadAgents={() => void data.loadAgents()}
          onOpenStudio={studio.openStudio}
          onToggleLock={(a) => void studio.handleToggleLock(a)}
          onToggleEnabled={(a, disabled) => void studio.handleToggleEnabled(a, disabled)}
          onToggleFlag={(a, key) => void studio.handleToggleFlag(a, key)}
          onRestorePrototype={(lid, pid) => void studio.handleRestorePrototype(lid, pid)}
          onExportMd={(a) => void wizard.exportMd(a)}
          onDeleteAgent={(id) => void data.removeAgent(id)}
          onOpenGroupManager={filters.openGroupManager}
          onOpenGroupMembers={filters.openGroupMembers}
          onMoveAgentToGroup={(aid, gid) => void filters.handleMoveAgentToGroup(aid, gid)}
          onStartPointerDrag={drag.startPointerDrag}
          shouldSuppressCardClick={drag.shouldSuppressCardClick}
          creatingPreset={presetsMgr.creatingPreset}
          testingPresetId={presetsMgr.testingPresetId}
          presetProbeStats={presetsMgr.presetProbeStats}
          deletingPresetIds={presetsMgr.deletingPresetIds}
          onReloadPresets={() => void data.loadPresets()}
          onAddPreset={() => void presetsMgr.addPreset()}
          onEditPreset={presetsMgr.setEditingPreset}
          onTestPreset={presetsMgr.testPreset}
          onDeletePreset={(id) => void presetsMgr.removePreset(id)}
          onReloadDefaults={() => void data.loadBuiltinDefaults()}
          onAddBuiltinPreset={data.addBuiltinPreset}
          onResetToDefaultTeam={() => void data.resetToDefaultTeam()}
        />
      )}

      <AgentDragGhost pointerDrag={drag.pointerDrag} targetLabel={drag.pointerDragTargetLabel} />

      <AgentsModals
        groupManagerOpen={filters.groupManagerOpen}
        groups={data.groups}
        groupMemberCounts={filters.groupMemberCounts}
        groupsSaving={data.groupsSaving}
        canWriteGroups={data.canWriteGroups}
        groupManagerEditId={filters.groupManagerEditId}
        createGroupMode={filters.createGroupMode}
        onCloseGroupManager={filters.closeGroupManager}
        onSaveGroups={data.saveGroups_}
        onManageMembers={filters.openMembersFromManager}
        membersModalGroup={filters.membersModalGroup}
        agents={data.agents}
        agentsSaving={data.agentsSaving || tuneBusy}
        canWriteAgents={canWriteAgents}
        onCloseMembersModal={filters.closeGroupMembers}
        onSaveGroupMembers={filters.handleSaveGroupMembers}
        editingPreset={presetsMgr.editingPreset}
        presets={data.presets}
        canWritePresets={data.canWritePresets}
        onChangeEditingPreset={presetsMgr.setEditingPreset}
        onClosePresetEditor={() => presetsMgr.setEditingPreset(null)}
        onCommitPreset={() => void presetsMgr.commitPreset()}
        draftOpen={wizard.draftOpen}
        draftStage={wizard.draftStage}
        draftText={wizard.draftText}
        draftQuestions={wizard.draftQuestions}
        draftAnswers={wizard.draftAnswers}
        draftResult={wizard.draftResult}
        draftPicked={wizard.draftPicked}
        drafting={wizard.drafting}
        draftFromImport={wizard.draftFromImport}
        evaluating={wizard.evaluating}
        evaluation={wizard.evaluation}
        onCloseDraft={wizard.closeDraft}
        onDraftStageChange={wizard.setDraftStage}
        onDraftTextChange={wizard.setDraftText}
        onDraftAnswersChange={wizard.setDraftAnswers}
        onToggleDraftPick={wizard.toggleDraftPick}
        onRunDraft={(answers) => void wizard.runDraft(answers)}
        onRunEvaluate={() => void wizard.runEvaluate()}
        onApplyDraft={wizard.applyDraft}
      />
    </div>
  )
}
