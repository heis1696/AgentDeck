// 顶栏状态胶囊与运行檐的文案和色调。
import type { Goal, Task } from '../../../../shared/types'
import type { ConsultRecord } from '../../../../shared/consult'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import type { Meeting } from '../../../../shared/meeting'
import { isSuspendedRunning, taskDisplayStatusLabel } from '../../labels'
import { meetingPresentation } from '../meeting/meetingViewState'
import { nodeStatusTone } from './helpers'

interface StageStatusOptions {
  activeCouncil: InnerCouncilRecord | null
  activeConsult: ConsultRecord | null
  activeMeeting: Meeting | null
  focusedNodeId: string
  activeGoal: Goal | null
  focusedTask: Task
}

export function deriveStageStatus({
  activeCouncil, activeConsult, activeMeeting, focusedNodeId, activeGoal, focusedTask
}: StageStatusOptions) {
  const statusLabel = activeCouncil
    ? (activeCouncil.status === 'running' ? '讨论中' : activeCouncil.status === 'done' ? '已收束' : activeCouncil.status === 'failed' ? '失败' : '已中止')
    : activeConsult
      ? (activeConsult.status === 'running' ? '讨论中' : activeConsult.status === 'pending_confirm' ? '待确认' : activeConsult.status === 'done' ? '已回复' : activeConsult.status === 'rejected' ? '已跳过' : activeConsult.status === 'failed' ? '失败' : '已中止')
      : activeMeeting
        ? meetingPresentation(activeMeeting).label
        : focusedNodeId === 'goal'
          ? (activeGoal ? '目标模式' : '未开启')
          : taskDisplayStatusLabel(focusedTask)
  const statusTone = activeCouncil
    ? nodeStatusTone(activeCouncil.status)
    : activeConsult
      ? nodeStatusTone(activeConsult.status === 'pending_confirm' ? 'queued' : activeConsult.status === 'rejected' ? 'cancelled' : activeConsult.status)
      : activeMeeting
        ? nodeStatusTone(meetingPresentation(activeMeeting).status)
        : focusedNodeId === 'goal'
          ? nodeStatusTone(activeGoal?.status ?? 'queued')
          : isSuspendedRunning(focusedTask)
            ? 'suspended'
            : focusedTask.status

  return { statusLabel, statusTone }
}
