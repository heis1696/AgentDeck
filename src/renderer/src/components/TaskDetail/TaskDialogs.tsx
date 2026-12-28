// 详情页挂载的弹窗：打断、转接、Fork、创建目标与团队会议。
import type { Task } from '../../../../shared/types'
import type { Meeting } from '../../../../shared/meeting'
import type { useIssueDetails } from '../../hooks/useIssueDetails'
import { ForkIssueModal } from '../ForkIssueModal'
import { TransferIssueModal } from '../TransferIssueModal'
import { GoalCreateDialog } from '../goal/GoalCreateDialog'
import { MeetingPanel } from '../meeting/MeetingPanel'
import { InterruptDialog } from '../task/InterruptDialog'

interface TaskDialogsProps {
  interruptOpen: boolean
  focusedTask: Task
  interruptBusy: boolean
  confirmInterrupt: (reason: string) => Promise<void>
  setInterruptOpen: (next: boolean) => void
  transferOpen: boolean
  rootTask: Task
  issue: ReturnType<typeof useIssueDetails>['issue']
  setTransferOpen: (next: boolean) => void
  onSelect: (id: string) => void
  forkOpen: boolean
  setForkOpen: (next: boolean) => void
  goalCreateOpen: boolean
  issueId: string
  setGoalCreateOpen: (next: boolean) => void
  meetingOpen: boolean
  setMeetingOpen: (next: boolean) => void
  handleMeetingReport: (meeting: Meeting | null) => void
}

export function TaskDialogs({
  interruptOpen, focusedTask, interruptBusy, confirmInterrupt, setInterruptOpen, transferOpen, rootTask, issue,
  setTransferOpen, onSelect, forkOpen, setForkOpen, goalCreateOpen, issueId, setGoalCreateOpen, meetingOpen,
  setMeetingOpen, handleMeetingReport
}: TaskDialogsProps) {
  return (
    <>
      {interruptOpen && (
        <InterruptDialog
          title={focusedTask.title}
          busy={interruptBusy}
          onConfirm={(reason) => { void confirmInterrupt(reason) }}
          onClose={() => setInterruptOpen(false)}
        />
      )}

      <TransferIssueModal open={transferOpen} sourceTask={rootTask} sourceIssue={issue} onClose={() => setTransferOpen(false)} onTransferred={(res) => { setTransferOpen(false); if (res.taskId) onSelect(res.taskId) }} />
      <ForkIssueModal
        open={forkOpen}
        sourceTask={rootTask}
        sourceIssue={issue}
        onClose={() => setForkOpen(false)}
        onCreated={(res) => {
          setForkOpen(false)
          if (res.taskId) onSelect(res.taskId)
        }}
      />

      {goalCreateOpen && (
        <GoalCreateDialog
          issueId={issueId}
          prefill={{ text: rootTask.prompt, workdir: rootTask.workdir, agentId: rootTask.agentId, backend: rootTask.backend }}
          onClose={() => setGoalCreateOpen(false)}
        />
      )}

      <MeetingPanel
        issueId={issueId}
        open={meetingOpen}
        onToggle={(next) => setMeetingOpen(typeof next === 'boolean' ? next : !meetingOpen)}
        onMeeting={handleMeetingReport}
      />
    </>
  )
}
