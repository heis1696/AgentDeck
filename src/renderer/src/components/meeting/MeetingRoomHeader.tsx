/** 会议页顶部（不随聊天滚动）：标题与用量、步骤条、发言顺序、一句现状和对应按钮 */
import { Fragment } from 'react'
import { Check, Clock, Gauge, Lightbulb, PanelRightOpen, Pause, Play, ScanSearch, SkipForward, Square, Trash2, TriangleAlert } from 'lucide-react'
import type { Meeting } from '../../../../shared/meeting'
import { formatMeetingTokens } from './meetingSpeech'
import { elapsedText, exitPending, type RoomAction, type RoomStatus, type SeatView, type StepView } from './meetingRoomModel'
import { MrButton, RoomAvatar, Wave, type RoomMember } from './roomAtoms'

export type HeaderControl = 'pause' | 'resume' | 'stop' | 'delete'

export function MeetingRoomHeader({ meeting, steps, seats, status, members, spares, busy, pane, dockOpen, onPane, onOpenDock, onControl, onAction, onOpenMember }: {
  meeting: Meeting
  steps: StepView[]
  seats: { members: SeatView[]; user: SeatView } | null
  status: RoomStatus
  members: ReadonlyMap<string, RoomMember>
  /** 可换上来的成员（够资格且不在本场） */
  spares: RoomMember[]
  busy: ReadonlySet<string>
  pane: 'chat' | 'doc'
  dockOpen: boolean
  onPane: (pane: 'chat' | 'doc') => void
  onOpenDock: () => void
  onControl: (control: HeaderControl) => void
  onAction: (action: RoomAction, withAgentId?: string) => void
  onOpenMember: (agentId: string) => void
}) {
  const room = meeting.room!
  const Medal = room.kind === 'review' ? ScanSearch : Lightbulb
  const elapsed = elapsedText(meeting.activeMs)
  const tokens = formatMeetingTokens(meeting.usage)
  const deletingLive = !!meeting.deleting && !meeting.deleteFailed
  const stopping = meeting.stopState === 'stopping'
  const stopFailed = meeting.stopState === 'failed' && !exitPending(meeting)
  const live = meeting.status === 'active' || meeting.status === 'waiting_user'
  const canPause = !stopping && !stopFailed && !deletingLive && meeting.status === 'active' && !meeting.pauseRequested
  // 正在暂停时「暂停」换成「继续」（撤回）；停在出故障时也要有出路
  const canResume = !stopping && !stopFailed && !deletingLive && (meeting.status === 'active'
    ? !!meeting.pauseRequested
    : meeting.status === 'waiting_user' && (room.waiting === 'paused' || room.waiting === 'restarted' || room.waiting === 'trouble'))
  const canStop = !deletingLive && !stopping && (live || stopFailed)
  const canDelete = !stopping && !stopFailed && !deletingLive && !live
  const nameOf = (id: string) => members.get(id)?.name ?? id
  const parallelSpeaking = (seats?.members.filter((seat) => seat.tone === 'now').length ?? 0) > 1

  const seatText = (seat: SeatView) => (
    <div className="mr-seat-text">
      <b>{seat.agentId === 'user' ? '你' : nameOf(seat.agentId)}</b>
      <small>{seat.icon === 'wave' ? <Wave /> : seat.icon === 'warn' ? <TriangleAlert aria-hidden="true" /> : seat.icon === 'check' ? <Check aria-hidden="true" /> : null}{seat.label}</small>
    </div>
  )

  const actionNode = (action: RoomAction) => {
    const key = `${action.key}:${action.agentId ?? ''}`
    const disabled = busy.has(key)
    if (action.key === 'replace') {
      return (
        <select
          key={key}
          className="mr-btn is-sm mr-replace"
          aria-label={`换掉${nameOf(action.agentId!)}`}
          value=""
          disabled={disabled || !spares.length}
          title={spares.length ? undefined : '没有其他可以参会的成员'}
          onChange={(event) => { if (event.target.value) onAction(action, event.target.value) }}
        >
          <option value="">换人</option>
          {spares.map((agent) => <option key={agent.id} value={agent.id}>换成{agent.name}</option>)}
        </select>
      )
    }
    const primary = action.key === 'skip' || action.key === 'start'
    const label = { keep: '再等等', skip: '不等他了', retry: '再试一次', drop: '不管他', start: '开始' }[action.key]
    return (
      <MrButton
        key={key}
        size="sm"
        tone={primary ? 'primary' : action.key === 'drop' ? 'ghost' : undefined}
        icon={action.key === 'skip' ? <SkipForward aria-hidden="true" /> : action.key === 'start' ? <Play aria-hidden="true" /> : undefined}
        disabled={disabled}
        data-room-action={action.key}
        onClick={() => onAction(action)}
      >
        {label}
      </MrButton>
    )
  }

  return (
    <div className="mr-top">
      <header className="mr-head">
        <span className="mr-medal" aria-hidden="true"><Medal /></span>
        <div className="mr-title">
          <h1 title={meeting.topic}>{meeting.topic}</h1>
          <div className="mr-meta">
            <span>{room.kind === 'review' ? '评审会' : '点子会'}</span>
            {elapsed && <span title="已用时间"><Clock aria-hidden="true" />{elapsed}</span>}
            {tokens && <span title="用量"><Gauge aria-hidden="true" />{tokens}</span>}
          </div>
        </div>
        <span className="mr-push" />
        <div className="mr-seg mr-panes" role="group" aria-label="切换聊天与文档">
          <button type="button" aria-pressed={pane === 'chat'} onClick={() => onPane('chat')}>聊天</button>
          <button type="button" aria-pressed={pane === 'doc'} onClick={() => onPane('doc')}>文档</button>
        </div>
        {!dockOpen && <MrButton className="mr-reopen" icon={<PanelRightOpen aria-hidden="true" />} onClick={onOpenDock}>共用文档</MrButton>}
        {canResume && <MrButton tone="primary" icon={<Play aria-hidden="true" />} data-control="resume" disabled={busy.has('resume')} onClick={() => onControl('resume')}>继续</MrButton>}
        {canPause && <MrButton icon={<Pause aria-hidden="true" />} data-control="pause" disabled={busy.has('pause')} onClick={() => onControl('pause')}>暂停</MrButton>}
        {canStop && <MrButton icon={<Square aria-hidden="true" />} data-control="stop" disabled={busy.has('stop')} onClick={() => onControl('stop')}>{stopFailed ? '重试停止' : '停止'}</MrButton>}
        {canDelete && <MrButton tone="ghost" icon={<Trash2 aria-hidden="true" />} data-control="delete" disabled={busy.has('delete')} onClick={() => onControl('delete')}>删除</MrButton>}
      </header>
      <ol className="mr-steps" aria-label="进度">
        {steps.map((step) => (
          <li key={step.label} className={`is-${step.state}`} aria-current={step.state === 'cur' ? 'step' : undefined}>
            {step.state === 'past' && <Check aria-label="已完成" />}
            {step.label}
            {step.sub && <em>{step.sub}</em>}
          </li>
        ))}
      </ol>
      {seats ? (
        <div className="mr-seats" aria-label="发言顺序">
          {seats.members.map((seat, index) => (
            <Fragment key={seat.agentId}>
              {index > 0 && <span className={parallelSpeaking ? 'mr-gap' : 'mr-link is-on'} aria-hidden="true" />}
              <button
                type="button"
                className={`mr-seat is-${seat.tone}`}
                data-who={seat.agentId}
                title={seat.title ? `${seat.title}（点开看${nameOf(seat.agentId)}的执行过程）` : `看${nameOf(seat.agentId)}的执行过程`}
                aria-label={`${nameOf(seat.agentId)}，${seat.label}。看执行过程`}
                onClick={() => onOpenMember(seat.agentId)}
              >
                <RoomAvatar member={members.get(seat.agentId)} title="" />
                {seatText(seat)}
              </button>
            </Fragment>
          ))}
          <span className={`mr-link ${seats.user.tone === 'turn' ? 'is-on' : ''}`} aria-hidden="true" />
          <div className={`mr-seat is-${seats.user.tone}`} data-seat="user">
            <RoomAvatar you />
            {seatText(seats.user)}
          </div>
          <p className="mr-say" role="status">{status.text}</p>
          {status.actions.length > 0 && <div className="mr-row mr-push">{status.actions.map(actionNode)}</div>}
        </div>
      ) : status.text ? (
        <div className="mr-seats">
          <p className="mr-say is-alone" role="status">{status.text}</p>
          {status.actions.length > 0 && <div className="mr-row mr-push">{status.actions.map(actionNode)}</div>}
        </div>
      ) : <div className="mr-top-spacer" />}
    </div>
  )
}
