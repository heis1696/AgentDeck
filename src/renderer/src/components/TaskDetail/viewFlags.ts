// 由聚焦节点与任务状态推导各界面区域是否显示。
import type { Task } from '../../../../shared/types'
import type { ConsultRecord } from '../../../../shared/consult'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import type { Meeting } from '../../../../shared/meeting'
import type { MissionTreeNode } from '../task/missionTreeModel'

interface ViewFlagsOptions {
  focusedNode: MissionTreeNode | null
  focusedNodeId: string
  focusedTask: Task
  rootTask: Task
  rootId: string
  activeCouncil: InnerCouncilRecord | null
  activeConsult: ConsultRecord | null
  activeMeeting: Meeting | null
  handoffSuccessor: Task | null
  currentIntegration: Task['integration']
  turns: { length: number }
}

export function deriveViewFlags({
  focusedNode, focusedNodeId, focusedTask, rootTask, rootId, activeCouncil, activeConsult, activeMeeting,
  handoffSuccessor, currentIntegration
}: ViewFlagsOptions) {
  const isChildView = focusedNode?.kind === 'task' && focusedTask.id !== rootId
  const isMemberView = focusedNode?.kind === 'council_member'
  const showTaskContext = focusedNodeId !== 'goal' && !activeCouncil && !activeConsult && !activeMeeting
  const canTransferRoot = showTaskContext && !isChildView && !isMemberView && !rootTask.parentTaskId && !rootTask.officeAgentId && !rootTask.council && !rootTask.meetingId
  const showFollowUpComposer = showTaskContext && !isChildView && !isMemberView
  const showRunRail = showTaskContext && (focusedTask.status === 'running' || focusedTask.status === 'queued')
  const showErrorBanner = showTaskContext && focusedTask.status === 'failed' && Boolean(focusedTask.error)
  const showHandoffSuccessorBanner = showTaskContext && !isChildView && !isMemberView && Boolean(handoffSuccessor)
  const showIntegrationBanner = showTaskContext && Boolean(currentIntegration?.note)
  // 后台任务等待态（仅任务视图上下文；running 且仍有后台任务，或重启对账后的 orphaned 孤儿未知态）：复用 BackgroundWaitBanner 三态呈现
  const bgWait = showTaskContext
    && focusedTask.backgroundWait?.tasks?.length
    && (focusedTask.status === 'running' || focusedTask.backgroundWait.phase === 'orphaned')
    ? focusedTask.backgroundWait
    : null
  // 普通多轮对话不再常驻「交接摘要」条（原始指令已在首轮与属性抽屉中）；
  // 持续施工任务的交接上下文已整合进右侧抽屉「施工」页签，仅子单/会诊成员或无施工档案的真实转接/交接保留。
  const showHandoffBrief = showTaskContext && (
    isChildView || isMemberView || (!focusedTask.relayProgress && (Boolean(focusedTask.handoff) || Boolean(focusedTask.transfer)))
  )

  return {
    isChildView, isMemberView, showTaskContext, canTransferRoot, showFollowUpComposer, showRunRail,
    showErrorBanner, showHandoffSuccessorBanner, showIntegrationBanner, bgWait, showHandoffBrief
  }
}
