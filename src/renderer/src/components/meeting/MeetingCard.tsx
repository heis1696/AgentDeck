import { useEffect, useRef, useState } from 'react'
import { Check, Pause, Play, Send, Square, X } from 'lucide-react'
import { bridge } from '../../api'
import { isComposingKey, ui } from '../../ui/interaction-center'
import type { AgentInfo } from '../../../../shared/contracts'
import type { Meeting, MeetingRole } from '../../../../shared/meeting'
import { meetingPresentation, meetingResultTag, meetingRootId } from './meetingViewState'
import '../../polish/meeting-detail.css'

export const MEETING_STATUS_LABEL: Record<Meeting['status'], string> = {
  draft: '草稿', active: '进行中', waiting_user: '等你决定', concluded: '已结束', cancelled: '已取消', failed: '失败'
}
// 旧角色（汇报/质疑/答辩）保留可读，新会议只有主持/成员
const ROLE_LABEL: Record<MeetingRole, string> = { host: '主持', member: '成员', reporter: '汇报', critic: '质疑', designer: '答辩' }

type MeetingRun = (action: () => Promise<{ ok: boolean; error?: string }>) => Promise<{ ok: boolean; error?: string }>
type PendingAction = string | null

/** 单场会议的浮窗精简卡片：状态与发言计数、在途发言、参与者、结论摘要、散会/插话与行动项审批（详情页裁定走「打开会议」） */
export function MeetingCard({ meeting, agents, run, onOpenMeeting }: {
  meeting: Meeting
  agents: AgentInfo[]
  run: MeetingRun
  onOpenMeeting?: () => void
}) {
  const [note, setNote] = useState('')
  const noteRevision = useRef(0)
  const actionSequence = useRef(0)
  const [noteError, setNoteError] = useState<string | null>(null)
  const [pendingAction, setPendingActionState] = useState<PendingAction>(null)
  const [pendingApproval, setPendingApproval] = useState<number | null>(null)
  const pendingActionRef = useRef<PendingAction>(null)
  const pendingCancelConfirmRef = useRef(false)
  const pendingAdoptConfirmRef = useRef(false)
  const pendingApprovalRef = useRef<number | null>(null)

  const setPendingAction = (value: PendingAction) => {
    pendingActionRef.current = value
    setPendingActionState(value)
  }

  useEffect(() => {
    // start/resume 的 IPC 要等整场会议结束才返回；转入 active 后只释放启动/继续按钮，
    // 让暂停、取消和插话仍能在会议进行中使用。
    return bridge.meetings.onUpdated((next) => {
      if (next.id !== meeting.id) return
      if (next.status === 'active' && (pendingActionRef.current === 'start' || pendingActionRef.current === 'resume')) setPendingAction(null)
      if (['concluded', 'cancelled', 'failed'].includes(next.status)) setPendingAction(null)
    })
  }, [meeting.id])

  const guard = async (name: string, action: () => Promise<{ ok: boolean; error?: string }>) => {
    if (pendingActionRef.current) return null
    const sequence = ++actionSequence.current
    setPendingAction(name)
    try {
      return await run(action)
    } catch (error) {
      ui.toast.error(error instanceof Error ? error.message : String(error))
      return null
    } finally {
      if (sequence === actionSequence.current && pendingActionRef.current === name) setPendingAction(null)
    }
  }
  const selectedName = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id
  const latest = meeting.minutes[meeting.minutes.length - 1]
  const presentation = meetingPresentation(meeting)
  const resultTag = meetingResultTag(meeting)
  const deletingLive = !!meeting.deleting && !meeting.deleteFailed
  const stoppingOrDeleting = deletingLive || meeting.stopState === 'stopping'
  const stopFailed = meeting.stopState === 'failed'
  const retryAdopt = meeting.status === 'waiting_user' && stopFailed && meeting.stopIntent === 'adopt'
  const halted = stoppingOrDeleting || stopFailed
  const interjectAllowed = (meeting.status === 'active' || meeting.status === 'waiting_user') && !halted
  // v2 显示发言计数；旧会议没有这些字段就不显示
  const speechInfo = (() => {
    if (meeting.flow !== 2) return null
    const count = meeting.speechCount
    if (meeting.status === 'concluded') return count ? `共 ${count} 次发言` : null
    if (meeting.maxSpeeches != null) return `已用 ${count ?? 0}/${meeting.maxSpeeches} 次发言`
    return count ? `共 ${count} 次发言` : null
  })()
  // 在途发言：并行阶段可同时多人；旧字段 currentTurn 兜底为单人（进行中/等你处理时展示）
  const liveTurns = meeting.status === 'active' || meeting.status === 'waiting_user'
    ? (meeting.currentTurns?.length ? meeting.currentTurns : meeting.currentTurn ? [meeting.currentTurn] : [])
    : []
  const openDisputes = (latest?.disputes ?? meeting.disputes ?? []).filter((dispute) => dispute.status === 'open').length
  const openMeeting = onOpenMeeting ?? (() => { ui.openTask(meetingRootId(meeting.id)) })
  const sendNote = () => {
    if (!interjectAllowed || pendingActionRef.current) return
    const text = note.trim()
    if (!text) return
    const submittedRevision = noteRevision.current
    void (async () => {
      const result = await guard(`interject:${meeting.id}`, () => bridge.meetings.interject(meeting.id, text))
      if (!result?.ok) {
        setNoteError(result?.error ?? '插话发送失败')
        return
      }
      if (submittedRevision === noteRevision.current) { noteRevision.current++; setNote('') }
      setNoteError(null)
    })()
  }
  const cancelMeeting = async () => {
    const canStopHere = meeting.status === 'active'
      || meeting.status === 'waiting_user'
      || (meeting.status === 'cancelled' && stopFailed)
    if (pendingActionRef.current || pendingCancelConfirmRef.current || !canStopHere) return
    pendingCancelConfirmRef.current = true
    try {
      const yes = await ui.confirm({
        title: meeting.status === 'cancelled' ? '重试停止整场会议？' : '取消会议？',
        body: meeting.status === 'active'
          ? '会停止当前会议及正在运行的与会任务；会议会标为已取消，行动项将不能再批准。已产生的发言和纪要会保留，取消后不能继续。'
          : meeting.status === 'waiting_user'
            ? '会停止当前会议及等待中的与会任务；会议会标为已取消，行动项将不能再批准。已产生的发言和纪要会保留，取消后不能继续。'
            : '会继续停止仍未确认退出的会议任务；会议会标为已取消，行动项将不能再批准。已产生的发言和纪要会保留。',
        danger: true,
        confirmText: meeting.status === 'cancelled' ? '重试停止' : '取消会议'
      })
      if (yes) await guard('cancel', () => bridge.meetings.cancel(meeting.id))
    } finally {
      pendingCancelConfirmRef.current = false
    }
  }
  const adoptMeeting = async () => {
    if (pendingActionRef.current || pendingAdoptConfirmRef.current || !['active', 'waiting_user'].includes(meeting.status)) return
    pendingAdoptConfirmRef.current = true
    try {
      const yes = await ui.confirm({
        title: '按现在的结论散会？',
        body: openDisputes > 0
          ? `会议将按当前结论结束：${openDisputes} 个未决分歧会原样保留，在途任务会被停止。`
          : '会议将按当前结论结束，在途任务会被停止；已有发言和纪要保留。',
        confirmText: '按现在的结论散会'
      })
      if (!yes) return
      // 旧 preload/测试夹具可能没有 adopt：给出友好提示而不是 TypeError
      const adopt = bridge.meetings.adopt
      if (typeof adopt !== 'function') {
        ui.toast.error('当前版本不支持按现在的结论散会，请更新应用后再试')
        return
      }
      await guard('adopt', () => adopt(meeting.id))
    } finally {
      pendingAdoptConfirmRef.current = false
    }
  }
  const approveAction = async (index: number, title: string, owner: string, acceptance: string[]) => {
    if (pendingActionRef.current || pendingApprovalRef.current !== null || meeting.status !== 'concluded') return
    pendingApprovalRef.current = index
    setPendingApproval(index)
    try {
      const yes = await ui.confirm({
        title: '批准并开始执行？',
        body: `将批准行动项“${title}”，负责人：${owner}。批准后会释放已停放的任务并立即开始执行；验收条件：${acceptance.length ? acceptance.join('；') : '未提供'}。`,
        confirmText: '批准并开始执行'
      })
      if (yes) await guard(`approve:${index}`, () => bridge.meetings.approveAction(meeting.id, index, 'approved'))
    } finally {
      pendingApprovalRef.current = null
      setPendingApproval(null)
    }
  }

  return <>
    <div className={`meeting-status-line status-${meeting.status}`}>
      <span className="meeting-status-dot" />
      <span>{presentation.label}</span>
      {speechInfo && <span className="meeting-speeches">{speechInfo}</span>}
      {meeting.pauseRequested && <span className="meeting-pausing">正在暂停</span>}
      <span className="meeting-stop-reason">{presentation.detail}</span>
    </div>
    {liveTurns.length > 0 && <div className="meeting-live">
      {liveTurns.length === 1
        ? `${selectedName(liveTurns[0].agentId)} 发言中`
        : `${liveTurns.length} 人发言中：${liveTurns.map((turn) => selectedName(turn.agentId)).join('、')}`}
    </div>}
    <div className="meeting-participants">{meeting.participants.map((participant) => <div className="meeting-participant" key={participant.agentId}><span className="meeting-role">{ROLE_LABEL[participant.role]}</span><span>{selectedName(participant.agentId)}</span><span className={`meeting-mini-status ${meeting.status}`} /></div>)}</div>
    {latest && <div className="meeting-minutes">
      <span className="prop-label">最新纪要</span>
      <span className={`mtd-tag${resultTag.tone !== 'done' ? ` is-${resultTag.tone}` : ''}`} data-result-tag>{resultTag.label}</span>
      <p>{latest.headline || latest.summary || '主持人尚未归纳结论'}</p>
      <div className="meeting-minutes-meta">{latest.decisions.length} 项决定{latest.actionItems.length ? ` · ${latest.actionItems.length} 项行动项` : ''}</div>
      {openDisputes > 0 && <div className="meeting-disputes">{openDisputes} 个分歧等你决定</div>}
    </div>}
    <div className="meeting-actions">
      <button type="button" className="btn primary meeting-open-btn" onClick={openMeeting}>打开会议</button>
      {meeting.status === 'draft' && <button className="icon-btn" title="启动会议" disabled={pendingAction === 'start' || halted} onClick={() => void guard('start', () => bridge.meetings.start(meeting.id))}><Play size={14} /></button>}
      {meeting.status === 'active' && !meeting.pauseRequested && <button className="icon-btn" title="暂停会议" disabled={pendingAction === 'pause' || halted} onClick={() => void guard('pause', () => bridge.meetings.pause(meeting.id))}><Pause size={14} /></button>}
      {meeting.status === 'waiting_user' && <button className="icon-btn" title="继续会议" disabled={pendingAction === 'resume' || stoppingOrDeleting} onClick={() => void guard('resume', () => bridge.meetings.resume(meeting.id))}><Play size={14} /></button>}
      {(meeting.status === 'active' || meeting.status === 'waiting_user') && <button type="button" className={retryAdopt ? 'btn primary meeting-adopt' : 'btn meeting-adopt'} disabled={pendingAction === 'adopt' || stoppingOrDeleting || (stopFailed && meeting.status !== 'waiting_user')} onClick={() => void adoptMeeting()}>{retryAdopt ? '重试散会' : '按现在的结论散会'}</button>}
      {(meeting.status === 'active' || meeting.status === 'waiting_user') && <button className="icon-btn danger-icon" title="取消会议：停止任务并保留会议记录" disabled={pendingAction === 'cancel' || stoppingOrDeleting} onClick={() => void cancelMeeting()}><Square size={14} /></button>}
      {meeting.status === 'cancelled' && stopFailed && <button type="button" className="btn danger" title="上一次停止未取得退出确认，可重试" disabled={pendingAction === 'cancel' || stoppingOrDeleting} onClick={() => void cancelMeeting()}><Square size={12} /> 重试停止</button>}
    </div>
    <div className="meeting-actions">
      <div className="meeting-interject">
        <input value={note} placeholder="主席插话" aria-label="主席插话" disabled={!interjectAllowed} onChange={(event) => { noteRevision.current++; setNote(event.target.value); setNoteError(null) }} onKeyDown={(event) => { if (isComposingKey(event.nativeEvent)) return; if (event.key === 'Enter' && interjectAllowed && !pendingActionRef.current && note.trim()) { event.preventDefault(); sendNote() } }} />
        <button className="icon-btn" title={pendingAction === `interject:${meeting.id}` ? '插话发送中' : '发送插话'} disabled={!interjectAllowed || pendingAction === `interject:${meeting.id}` || !note.trim()} onClick={sendNote}><Send size={13} /></button>
      </div>
    </div>
    {pendingAction === `interject:${meeting.id}` && <div className="meeting-interject-state" data-interject-state="pending">插话发送中…</div>}
    {noteError && <div className="meeting-interject-state error" data-interject-state="error">{noteError}，草稿已保留</div>}
    {meeting.status === 'concluded' && meeting.minutes.at(-1)?.actionItems.map((item, index) => {
      const owner = selectedName(item.ownerAgentId)
      return <div className="meeting-action-item" key={`${item.title}-${index}`}>
        <div className="meeting-action-copy"><strong className="meeting-action-title">{item.title}</strong><span className="meeting-action-meta">负责人：{owner}</span><span className="meeting-action-meta">验收条件：{item.acceptance.length ? item.acceptance.join('；') : '未提供'}</span></div>
        {item.approval === 'pending' ? <span className="meeting-approval">
          <button className="btn primary" disabled={pendingAction !== null || pendingApproval !== null} title="批准后立即释放停放任务并开始执行" onClick={() => void approveAction(index, item.title, owner, item.acceptance)}><Check size={13} /> 批准并开始执行</button>
          <button className="btn ghost danger-icon" disabled={pendingAction !== null || pendingApproval !== null} title="拒绝行动项，不会启动任务" onClick={() => void guard(`reject:${index}`, () => bridge.meetings.approveAction(meeting.id, index, 'rejected'))}><X size={13} /> 拒绝</button>
        </span> : <span className="badge">{item.approval === 'approved' ? '已批准并已启动' : '已拒绝（未启动）'}</span>}
      </div>
    })}
  </>
}
