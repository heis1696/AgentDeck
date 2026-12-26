/** 开场问题（逐个列出、可空着）与评审会「审的是不是这些」确认 */
import { useEffect, useRef, useState } from 'react'
import type { Meeting } from '../../../../shared/meeting'
import { isComposingKey } from '../../ui/interaction-center'
import { Markdown } from '../Markdown'
import type { RoomAct } from './MeetingDocPane'
import { MrButton, RoomAvatar, Wave, type RoomMember } from './roomAtoms'

const answerDrafts = new Map<string, Record<string, string>>()
const noteDrafts = new Map<string, string>()

export function MeetingQuestions({ meeting, members, busy, act }: {
  meeting: Meeting
  members: ReadonlyMap<string, RoomMember>
  busy: ReadonlySet<string>
  act: RoomAct
}) {
  const room = meeting.room!
  const [answers, setAnswers] = useState<Record<string, string>>(() => answerDrafts.get(meeting.id) ?? {})
  useEffect(() => { answerDrafts.set(meeting.id, answers) }, [meeting.id, answers])
  const questionLockRef = useRef(false)
  useEffect(() => { questionLockRef.current = false }, [meeting.id])
  const active = meeting.status === 'active'
  const ready = meeting.status === 'waiting_user' && room.waiting === 'answers'
  const value = (id: string, fallback = '') => answers[id] ?? fallback
  const working = busy.has('questions') || busy.has('answer') || busy.has('skip_questions')
  const runQuestionAction = async (action: { type: 'answer'; answers: Array<{ id: string; text: string }> } | { type: 'skip_questions' }) => {
    if (!ready || working || questionLockRef.current) return
    questionLockRef.current = true
    try {
      await act(action, 'questions')
    } finally {
      questionLockRef.current = false
    }
  }
  const submit = () => {
    void runQuestionAction({ type: 'answer', answers: room.questions.map((question) => ({ id: question.id, text: value(question.id, question.answer).trim() })) })
  }

  return (
    <div className="mr-qs">
      {room.questions.map((question) => (
        <label className="mr-q" key={question.id}>
          <RoomAvatar member={members.get(question.agentId)} />
          <span><b>{question.text}</b> <span className="mr-cap mr-faint">{members.get(question.agentId)?.name ?? question.agentId}</span></span>
          <input
            data-question={question.id}
            disabled={!ready}
            value={value(question.id, question.answer)}
            placeholder="不想答可以空着"
            onChange={(event) => setAnswers({ ...answers, [question.id]: event.target.value })}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || isComposingKey(event.nativeEvent)) return
              event.preventDefault()
              submit()
            }}
          />
        </label>
      ))}
      {!ready && room.seats.filter((seat) => !room.questions.some((question) => question.agentId === seat.agentId) && seat.state !== 'done').map((seat) => {
        const failed = seat.state === 'failed'
        const thinking = active && !failed && seat.state !== 'skipped'
        const statusText = failed ? (seat.error || '没说成')
          : seat.state === 'skipped' ? '没等他'
            : active ? (seat.doing || '正在想问题')
              : meeting.status === 'cancelled' ? '已停止'
                : meeting.status === 'draft' ? '还没开始'
                  : '等着继续'
        return (
          <div className="mr-q is-pending" key={seat.agentId}>
            <RoomAvatar member={members.get(seat.agentId)} />
            <span><b>{members.get(seat.agentId)?.name ?? seat.agentId}</b> <span className={`mr-cap${thinking ? ' mr-st' : ' mr-faint'}`}>{thinking && <Wave />}{statusText}</span></span>
          </div>
        )
      })}
      {ready && (
        <div className="mr-row mr-qs-acts">
          <MrButton tone="primary" disabled={working} data-question-act="answer" onClick={submit}>答好了，开聊</MrButton>
          <MrButton tone="ghost" disabled={working} data-question-act="skip" onClick={() => void runQuestionAction({ type: 'skip_questions' })}>跳过，直接聊</MrButton>
          <span className="mr-cap mr-faint mr-push">跳过的话，他们的猜测会标明是假设</span>
        </div>
      )}
    </div>
  )
}

export function MeetingScope({ meeting, busy, act }: { meeting: Meeting; busy: ReadonlySet<string>; act: RoomAct }) {
  const room = meeting.room!
  const [note, setNote] = useState(() => noteDrafts.get(meeting.id) ?? '')
  useEffect(() => { noteDrafts.set(meeting.id, note) }, [meeting.id, note])
  const ready = meeting.status === 'waiting_user' && room.waiting === 'scope'
  const confirm = () => {
    if (!ready || busy.has('confirm_scope')) return
    void act({ type: 'confirm_scope', ...(note.trim() ? { note: note.trim() } : {}) })
  }
  return (
    <div className="mr-scope">
      <h3>成员找到的内容</h3>
      {room.scope?.text ? <Markdown text={room.scope.text} parseProtocolTags={false} /> : <p className="mr-dim">正在找要审的东西…</p>}
      {ready && (
        <>
          <input
            aria-label="补一句"
            placeholder="有漏掉或不用审的，补一句（可不填）"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || isComposingKey(event.nativeEvent)) return
              event.preventDefault()
              confirm()
            }}
          />
          <div className="mr-row">
            <MrButton tone="primary" disabled={busy.has('confirm_scope')} data-scope-act="confirm" onClick={confirm}>就审这些，开始</MrButton>
          </div>
        </>
      )}
    </div>
  )
}
