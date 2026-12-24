import { useRef, useState } from 'react'
import { Square } from 'lucide-react'
import { ui } from '../../ui/interaction-center'
import { bridge } from '../../api'
import type { AgentInfo } from '../../../../shared/contracts'
import type { Meeting } from '../../../../shared/meeting'
import { meetingPresentation, meetingRootId } from './meetingViewState'
import { isDone, roomStatus, seatViews, stepViews } from './meetingRoomModel'
import { MrButton, RoomAvatar } from './roomAtoms'
import '../../polish/meeting-room.css'
import '../../polish/meeting-create.css'

export const MEETING_STATUS_LABEL: Record<Meeting['status'], string> = {
  draft: '草稿', active: '进行中', waiting_user: '等你决定', concluded: '已结束', cancelled: '已取消', failed: '失败'
}

type MeetingRun = (action: () => Promise<{ ok: boolean; error?: string }>) => Promise<{ ok: boolean; error?: string }>

/** 浮窗里的单场会议：看进度、打开会议页；旧版会议另给一个散会 */
export function MeetingCard({ meeting, agents, run, onOpenMeeting }: {
  meeting: Meeting
  agents: AgentInfo[]
  run: MeetingRun
  onOpenMeeting?: () => void
}) {
  const nameOf = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id
  const openMeeting = onOpenMeeting ?? (() => { ui.openTask(meetingRootId(meeting.id)) })
  const openButton = <MrButton tone="primary" size="sm" data-meeting-open onClick={openMeeting}>打开会议</MrButton>

  if (meeting.flow !== 3 || !meeting.room) return <LegacyCard meeting={meeting} run={run} openButton={openButton} />

  const room = meeting.room
  const seats = seatViews(meeting)
  const sentence = isDone(meeting) ? '会议已结束' : roomStatus(meeting, null, [], nameOf).text
  return (
    <div className="mc-card" data-meeting-card={meeting.id}>
      <div className="mc-card-head">
        <b title={meeting.topic}>{meeting.topic}</b>
        <span className="mc-cap">{room.kind === 'review' ? '评审会' : '点子会'}</span>
      </div>
      <ol className="mr-steps is-mini" aria-label="进度">
        {stepViews(meeting).map((step) => (
          <li key={step.label} className={`is-${step.state}`} aria-current={step.state === 'cur' ? 'step' : undefined} title={step.label}>
            {step.state === 'cur' ? <>{step.label}{step.sub && <em>{step.sub}</em>}</> : <span className="mr-sr">{step.label}{step.state === 'past' ? '，已完成' : ''}</span>}
          </li>
        ))}
      </ol>
      <div className="mc-card-seats" aria-label="发言顺序">
        {meeting.participants.map((participant) => {
          const seat = seats?.members.find((item) => item.agentId === participant.agentId)
          const agent = agents.find((item) => item.id === participant.agentId)
          return (
            <span key={participant.agentId} className={`mr-seat is-${seat?.tone ?? 'done'}`}>
              <RoomAvatar member={{ id: participant.agentId, name: nameOf(participant.agentId), color: agent?.color || 'var(--accent)', platform: '' }} />
              <span className="mc-cap">{nameOf(participant.agentId)}{seat ? `，${seat.label}` : ''}</span>
            </span>
          )
        })}
      </div>
      <p className="mc-card-say" role="status">{sentence}</p>
      <p className="mc-cap">文档 {room.counts.total} 条，{room.counts.user + room.counts.agreed} 条有结论{room.counts.objected ? `，${room.counts.objected} 条有分歧` : ''}</p>
      <div className="mc-card-acts">{openButton}</div>
    </div>
  )
}

function LegacyCard({ meeting, run, openButton }: { meeting: Meeting; run: MeetingRun; openButton: JSX.Element }) {
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const presentation = meetingPresentation(meeting)
  const stopFailed = meeting.stopState === 'failed'
  const stopping = meeting.stopState === 'stopping' || (!!meeting.deleting && !meeting.deleteFailed)
  const canStop = !stopping && (meeting.status === 'draft' || meeting.status === 'active' || meeting.status === 'waiting_user' || stopFailed)
  const dissolve = async () => {
    if (pending.current) return
    pending.current = true
    try {
      const yes = await ui.confirm({
        title: stopFailed ? '重试停止整场会议？' : '散会？',
        body: '会停止当前会议及正在运行的与会任务并标为已取消；已产生的发言和纪要保留，取消后不能继续。',
        danger: true,
        confirmText: stopFailed ? '重试停止' : '散会'
      })
      if (!yes) return
      setBusy(true)
      await run(() => bridge.meetings.cancel(meeting.id))
    } catch (error) {
      ui.toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return (
    <div className="mc-card" data-meeting-card={meeting.id} data-legacy-meeting>
      <div className="mc-card-head"><b title={meeting.topic}>{meeting.topic}</b><span className="mc-cap">{presentation.label}</span></div>
      <p className="mc-card-say" role="status">{presentation.detail}</p>
      <p className="mc-cap">旧版会议，只能查看或散会</p>
      <div className="mc-card-acts">
        {openButton}
        {canStop && <MrButton size="sm" icon={<Square aria-hidden="true" />} disabled={busy} data-meeting-dissolve onClick={() => void dissolve()}>{stopFailed ? '重试停止' : '散会'}</MrButton>}
      </div>
    </div>
  )
}
