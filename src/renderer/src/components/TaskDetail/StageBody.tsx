// 舞台主体：按聚焦节点切换目标模式、脑内会议、咨询、团队会议或回合时间线。
import type { RefObject } from 'react'
import type { Goal, Task } from '../../../../shared/types'
import type { AgentInfo } from '../../../../shared/contracts'
import type { ConsultRecord } from '../../../../shared/consult'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import type { Meeting } from '../../../../shared/meeting'
import type { useTurnTimeline } from '../../hooks/turnModel'
import { MeetingDetail } from '../meeting/MeetingDetail'
import { ConsultPane } from '../task/ConsultPane'
import { CouncilPane } from '../task/CouncilPane'
import { GoalStage } from '../task/GoalStage'
import { TurnTimeline } from '../task/TurnTimeline'

type TimelineModel = ReturnType<typeof useTurnTimeline>

interface StageBodyProps {
  focusedNodeId: string
  rootTask: Task
  issueId: string
  activeGoal: Goal | null
  handleFocusNode: (nodeId: string) => void
  rootId: string
  activeCouncil: InnerCouncilRecord | null
  tasks: Task[]
  onSelect: (id: string) => void
  dockRootId: string
  pinWorkerSplit: (workerTaskId: string, title: string) => void
  activeConsult: ConsultRecord | null
  activeMeeting: Meeting | null
  focusedTask: Task
  agents: AgentInfo[]
  turns: TimelineModel['turns']
  detachedMonitors: TimelineModel['detachedMonitors']
  activeNav: number
  following: boolean
  followLatest: () => void
  navigateToTurn: (index: number) => void
  handleRewind: (index: number) => Promise<void>
  logRef: RefObject<HTMLDivElement>
  handleLogScroll: () => void
  childTasksOfFocused: Task[]
  consults: ConsultRecord[]
  pinnedSplitId: string | null
  pinConsultSplit: (consultId: string, parentTaskId: string, title: string) => void
}

export function StageBody({
  focusedNodeId, rootTask, issueId, activeGoal, handleFocusNode, rootId, activeCouncil, tasks, onSelect, dockRootId, pinWorkerSplit, activeConsult, activeMeeting, focusedTask, agents, turns, detachedMonitors, activeNav, following, followLatest, navigateToTurn, handleRewind, logRef, handleLogScroll, childTasksOfFocused, consults, pinnedSplitId, pinConsultSplit
}: StageBodyProps) {
  return (
    <div className="wb-stage-body">
      {focusedNodeId === 'goal' ? (
        <GoalStage
          task={rootTask}
          issueId={issueId}
          goal={activeGoal}
          onGoalDeleted={() => handleFocusNode(rootId)}
        />
      ) : activeCouncil ? (
        <CouncilPane
          councilId={activeCouncil.id}
          taskId={rootId}
          tasks={tasks}
          onOpen={onSelect}
          dockRootId={dockRootId}
          variant="stage"
          onPinMember={pinWorkerSplit}
        />
      ) : activeConsult ? (
        <ConsultPane
          consultId={activeConsult.id}
          taskId={activeConsult.parentTaskId}
          tasks={tasks}
          onOpen={onSelect}
          dockRootId={dockRootId}
          variant="stage"
          onPinLive={pinWorkerSplit}
        />
      ) : activeMeeting ? (
        <MeetingDetail
          meeting={activeMeeting}
          tasks={tasks}
          embedded
          onDeleted={() => handleFocusNode(rootId)}
        />
      ) : (
        <TurnTimeline
          task={focusedTask}
          agentName={agents.find((agent) => agent.id === focusedTask.agentId)?.name}
          turns={turns}
          detachedMonitors={detachedMonitors}
          activeNav={activeNav}
          following={following}
          onFollowLatest={followLatest}
          onNavigate={navigateToTurn}
          onRewind={(idx) => { void handleRewind(idx) }}
          logRef={logRef as RefObject<HTMLDivElement>}
          onScroll={handleLogScroll}
          dockRootId={dockRootId}
          childTasks={childTasksOfFocused}
          consults={consults}
          pinnedSplitId={pinnedSplitId}
          onFocusNode={handleFocusNode}
          onPinSplit={pinWorkerSplit}
          onPinConsultSplit={pinConsultSplit}
        />
      )}
    </div>
  )
}
