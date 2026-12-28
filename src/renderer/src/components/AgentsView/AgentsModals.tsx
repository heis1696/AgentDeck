// Agent 管理页弹窗层：集中渲染分组管理、批量成员、预设编辑与锻造向导弹窗。

import {
  newAgentGroupIdApi,
  type AgentDraft,
  type AgentGroup,
  type AgentInfo as Agent,
  type ApiPresetInfo as Preset,
  type EvaluateOutcome
} from '../../api'
import { AgentGroupManagerModal } from '../agents/AgentGroupManagerModal'
import { AgentGroupMembersModal } from '../agents/AgentGroupMembersModal'
import { DraftWizardModal } from '../agents/DraftWizardModal'
import { PresetEditorModal } from '../agents/PresetsPanel'

export interface AgentsModalsProps {
  groupManagerOpen: boolean
  groups: AgentGroup[]
  groupMemberCounts: Record<string, number>
  groupsSaving: boolean
  canWriteGroups: boolean
  groupManagerEditId: string | null
  createGroupMode: boolean
  onCloseGroupManager: () => void
  onSaveGroups: (nextGroups: AgentGroup[]) => Promise<boolean>
  onManageMembers: (groupId: string) => void
  membersModalGroup: AgentGroup | null
  agents: Agent[]
  agentsSaving: boolean
  canWriteAgents: boolean
  onCloseMembersModal: () => void
  onSaveGroupMembers: (groupId: string, selectedAgentIds: Set<string>) => Promise<boolean>
  editingPreset: Preset | null
  presets: Preset[]
  canWritePresets: boolean
  onChangeEditingPreset: (preset: Preset | null) => void
  onClosePresetEditor: () => void
  onCommitPreset: () => void
  draftOpen: boolean
  draftStage: 'input' | 'clarify' | 'confirm'
  draftText: string
  draftQuestions: string[]
  draftAnswers: string[]
  draftResult: AgentDraft | null
  draftPicked: Record<string, boolean>
  drafting: boolean
  draftFromImport: boolean
  evaluating: boolean
  evaluation: EvaluateOutcome | null
  onCloseDraft: () => void
  onDraftStageChange: (stage: 'input' | 'clarify' | 'confirm') => void
  onDraftTextChange: (text: string) => void
  onDraftAnswersChange: (answers: string[]) => void
  onToggleDraftPick: (key: string) => void
  onRunDraft: (answers?: string[]) => void
  onRunEvaluate: () => void
  onApplyDraft: () => void
}

export function AgentsModals({
  groupManagerOpen,
  groups,
  groupMemberCounts,
  groupsSaving,
  canWriteGroups,
  groupManagerEditId,
  createGroupMode,
  onCloseGroupManager,
  onSaveGroups,
  onManageMembers,
  membersModalGroup,
  agents,
  agentsSaving,
  canWriteAgents,
  onCloseMembersModal,
  onSaveGroupMembers,
  editingPreset,
  presets,
  canWritePresets,
  onChangeEditingPreset,
  onClosePresetEditor,
  onCommitPreset,
  draftOpen,
  draftStage,
  draftText,
  draftQuestions,
  draftAnswers,
  draftResult,
  draftPicked,
  drafting,
  draftFromImport,
  evaluating,
  evaluation,
  onCloseDraft,
  onDraftStageChange,
  onDraftTextChange,
  onDraftAnswersChange,
  onToggleDraftPick,
  onRunDraft,
  onRunEvaluate,
  onApplyDraft
}: AgentsModalsProps) {
  return (
    <>
      {/* 弹窗层：挂在 .psh-body 之外、.psh-page 直下，防止 container containment 裁切 position:fixed 遮罩 */}
      <AgentGroupManagerModal
        open={groupManagerOpen}
        groups={groups}
        memberCounts={groupMemberCounts}
        saving={groupsSaving}
        canWrite={canWriteGroups}
        initialEditGroupId={groupManagerEditId}
        createMode={createGroupMode}
        onClose={onCloseGroupManager}
        onSaveGroups={onSaveGroups}
        onCreateGroupId={newAgentGroupIdApi}
        onManageMembers={onManageMembers}
      />

      <AgentGroupMembersModal
        group={membersModalGroup}
        allGroups={groups}
        agents={agents}
        saving={agentsSaving}
        canWrite={canWriteAgents}
        onClose={onCloseMembersModal}
        onSaveMembers={onSaveGroupMembers}
      />

      <PresetEditorModal
        preset={editingPreset}
        isExisting={Boolean(editingPreset && presets.some((p) => p.id === editingPreset.id))}
        canWrite={canWritePresets}
        onChange={onChangeEditingPreset}
        onClose={onClosePresetEditor}
        onCommit={onCommitPreset}
      />

      <DraftWizardModal
        open={draftOpen}
        stage={draftStage}
        draftText={draftText}
        draftQuestions={draftQuestions}
        draftAnswers={draftAnswers}
        draftResult={draftResult}
        draftPicked={draftPicked}
        drafting={drafting}
        draftFromImport={draftFromImport}
        evaluating={evaluating}
        evaluation={evaluation}
        canWriteAgents={canWriteAgents}
        onClose={onCloseDraft}
        onStageChange={onDraftStageChange}
        onDraftTextChange={onDraftTextChange}
        onDraftAnswersChange={onDraftAnswersChange}
        onTogglePick={onToggleDraftPick}
        onRunDraft={onRunDraft}
        onRunEvaluate={onRunEvaluate}
        onApplyDraft={onApplyDraft}
      />
    </>
  )
}
