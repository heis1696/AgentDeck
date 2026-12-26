/** 底部：按会议所处状态给出输入区或收尾按钮。草稿按会议记着，切走再回来还在 */
import { useEffect, useRef, useState } from 'react'
import { ArrowUp, Check, Download, Flag, FolderInput, MessagesSquare, Play, ScanSearch, SkipForward } from 'lucide-react'
import type { Meeting } from '../../../../shared/meeting'
import { isComposingKey } from '../../ui/interaction-center'
import type { RoomAct } from './MeetingDocPane'
import { isDone, stopBlocked } from './meetingRoomModel'
import { MrButton, type RoomMember } from './roomAtoms'

const drafts = new Map<string, string>()

export function MeetingComposer({ meeting, members, busy, act, onReview, onExport }: {
  meeting: Meeting
  members: ReadonlyMap<string, RoomMember>
  busy: ReadonlySet<string>
  act: RoomAct
  onReview: () => void
  onExport: (target: 'file' | 'project') => void
}) {
  const room = meeting.room!
  const [text, setText] = useState(() => drafts.get(meeting.id) ?? '')
  const [laps, setLaps] = useState(1)
  const advanceLockRef = useRef(false)
  useEffect(() => { advanceLockRef.current = false }, [meeting.id])
  const textRef = useRef(text)
  textRef.current = text
  useEffect(() => {
    if (text) drafts.set(meeting.id, text)
    else drafts.delete(meeting.id)
  }, [meeting.id, text])

  const hasWorkspace = !!meeting.workdir && !room.scratchDir
  const trimmed = text.trim()

  if (meeting.deleting && !meeting.deleteFailed) return null

  const documentReview = room.kind === 'review' && room.target === 'document'
  const exportLabel = documentReview ? '导出新版' : '导出'

  // 停掉的会不能接着聊，文档还是要拿得走
  if (meeting.status === 'cancelled' || (isDone(meeting) && stopBlocked(meeting))) {
    return (
      <footer className="mr-fin">
        <MrButton tone="primary" icon={<Download aria-hidden="true" />} disabled={busy.has('export')} data-compose="export" onClick={() => onExport('file')}>{exportLabel}</MrButton>
        {hasWorkspace && <MrButton icon={<FolderInput aria-hidden="true" />} disabled={busy.has('export')} data-compose="project" onClick={() => onExport('project')}>存进项目</MrButton>}
        <span className="mr-cap mr-faint mr-push">会议已经停止，文档可以照常导出</span>
      </footer>
    )
  }
  if (stopBlocked(meeting)) return null

  if (isDone(meeting)) {
    const hasDoc = room.counts.total > 0
    const reopen = (
      <MrButton tone={room.kind === 'review' ? 'ghost' : hasDoc ? undefined : 'primary'} icon={<MessagesSquare aria-hidden="true" />} disabled={busy.has('reopen') || meeting.status !== 'concluded'} data-compose="reopen" onClick={() => void act({ type: 'reopen' })}>回来继续聊</MrButton>
    )
    const save = hasWorkspace && (
      <MrButton tone={room.kind === 'review' ? undefined : 'ghost'} icon={<FolderInput aria-hidden="true" />} disabled={busy.has('export')} data-compose="project" onClick={() => onExport('project')}>存进项目</MrButton>
    )
    return (
      <footer className="mr-fin">
        {room.kind === 'idea' ? (
          <>
            {hasDoc && <MrButton tone="primary" icon={<ScanSearch aria-hidden="true" />} data-compose="review" onClick={onReview}>拿这份开评审会</MrButton>}
            {reopen}
            <MrButton tone="ghost" icon={<Download aria-hidden="true" />} disabled={busy.has('export')} data-compose="export" onClick={() => onExport('file')}>{exportLabel}</MrButton>
            {save}
          </>
        ) : (
          <>
            <MrButton tone="primary" icon={<Download aria-hidden="true" />} disabled={busy.has('export')} data-compose="export" onClick={() => onExport('file')}>{exportLabel}</MrButton>
            {save}
            {reopen}
          </>
        )}
        <span className="mr-cap mr-faint mr-push">会议到这里为止，不会自动开工</span>
      </footer>
    )
  }

  const active = meeting.status === 'active'
  const waiting = meeting.status === 'waiting_user' ? room.waiting : undefined
  if (!active && meeting.status !== 'waiting_user') return null

  // 同时说的跳过所有没说完的人；轮流说只跳过正在说的那一位
  const speaking = room.seats.find((seat) => seat.state === 'speaking' || seat.state === 'stuck')
  const unfinished = room.seats.some((seat) => seat.state === 'speaking' || seat.state === 'stuck' || seat.state === 'waiting' || seat.state === 'next')
  const skipButton = (
    <MrButton tone="ghost" size="sm" icon={<SkipForward aria-hidden="true" />} disabled={busy.has('skip_waiting') || !(room.parallel ? unfinished : speaking)} data-compose="skip" onClick={() => void act({ type: 'skip_waiting', ...(room.parallel ? {} : { agentId: speaking!.agentId }) })}>不等了</MrButton>
  )

  if (room.step === 'questions') {
    return active ? (
      <footer className="mr-compose" data-compose-mode="asking">
        <div className="mr-tools">
          <span className="mr-cap">问题到齐后轮到你回答</span>
          {skipButton}
        </div>
      </footer>
    ) : null
  }
  if (waiting === 'answers' || waiting === 'scope') return null

  const mode = active ? 'running' : waiting === 'decide' ? 'decide' : waiting === 'paused' || waiting === 'restarted' || waiting === 'trouble' ? 'held' : 'talk'
  const canSend = mode === 'running' || mode === 'held'
  const stepping = busy.has('advance') || busy.has('wrap_up') || busy.has('continue') || busy.has('end')

  /** 发出去成功、且期间没再改字，才清空输入框 */
  const submit = async (run: () => Promise<boolean>) => {
    const sent = textRef.current
    if (await run() && textRef.current === sent) {
      drafts.delete(meeting.id)
      setText('')
    }
  }
  const runAdvance = async (action: Parameters<RoomAct>[0]) => {
    if (stepping || advanceLockRef.current) return false
    advanceLockRef.current = true
    try {
      return await act(action, 'advance')
    } finally {
      advanceLockRef.current = false
    }
  }
  const say = () => {
    if (!canSend || !trimmed || busy.has('say')) return
    void submit(() => act({ type: 'say', text: trimmed }))
  }
  const withText = trimmed ? { text: trimmed } : {}
  const sample = meeting.participants[room.kind === 'review' ? 0 : 1] ?? meeting.participants[0]
  const fullName = members.get(sample?.agentId ?? '')?.name ?? 'Astra'
  const shortMemberName = (name: string) => name.replace(/(大人|老师|大小姐|二小姐|三小姐|小姐|基米|先生|同学)$/, '').replace(/[·\s_-]+$/, '').trim()
  const shortName = shortMemberName(fullName)
  const shorts = [...members.values()].map((member) => shortMemberName(member.name).toLowerCase())
  // 短名撞了别人的名字就点不准（用全名）；缩短后只剩 1 个字时示例带 @，与主进程 findMention 一致
  const ambiguous = !shortName || shorts.filter((name) => name === shortName.toLowerCase()).length > 1
  const sampleName = ambiguous ? fullName : shortName.length === 1 && shortName !== fullName.trim() ? `@${shortName}` : shortName

  const placeholder = mode === 'talk' ? `说说你的想法，或点名：${sampleName}，你怎么看？`
    : mode === 'decide' ? '还想聊什么就写在这里' : '随时可以插话，下一个人先接你的话'
  const hint = mode === 'talk' ? '下一个人会先接你的话'
    : mode === 'decide' ? '没定的也可以留着，会标成“还没想清楚”'
      : mode === 'held' ? '会议停着，发出去的话继续后会有人接' : '这一圈聊完会停下来等你'
  const sendButton = (
    <MrButton size="sm" iconOnly icon={<ArrowUp aria-hidden="true" />} title="发送" aria-label="发送" data-compose="send" disabled={!trimmed || busy.has('say')} onClick={say} />
  )

  return (
    <footer className="mr-compose" data-compose-mode={mode}>
      <textarea
        aria-label="对大家说"
        placeholder={placeholder}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (!canSend || event.key !== 'Enter' || event.shiftKey || isComposingKey(event.nativeEvent)) return
          event.preventDefault()
          say()
        }}
      />
      <div className="mr-tools">
        <span className="mr-cap">{hint}</span>
        {mode === 'running' && (
          <>
            {room.step !== 'scope' && skipButton}
            {sendButton}
          </>
        )}
        {mode === 'held' && sendButton}
        {mode === 'talk' && (
          <>
            <span className="mr-cap is-inline">再聊</span>
            <div className="mr-seg" role="group" aria-label="再聊几圈">
              {[1, 2, 3].map((count) => <button key={count} type="button" aria-pressed={laps === count} data-laps={count} onClick={() => setLaps(count)}>{count} 圈</button>)}
            </div>
            <MrButton icon={<Flag aria-hidden="true" />} disabled={stepping} data-compose="wrap" onClick={() => void submit(() => runAdvance({ type: 'wrap_up', ...withText }))}>差不多了</MrButton>
            <MrButton tone="primary" icon={<Play aria-hidden="true" />} disabled={stepping} data-compose="continue" onClick={() => void submit(() => runAdvance({ type: 'continue', laps, ...withText }))}>继续聊</MrButton>
          </>
        )}
        {mode === 'decide' && (
          <>
            <MrButton disabled={stepping} data-compose="continue" onClick={() => void submit(() => runAdvance({ type: 'continue', laps: 1, ...withText }))}>回去继续聊</MrButton>
            <MrButton tone="primary" icon={<Check aria-hidden="true" />} disabled={stepping} data-compose="end" onClick={() => void runAdvance({ type: 'end' })}>就这样，结束</MrButton>
          </>
        )}
      </div>
    </footer>
  )
}
