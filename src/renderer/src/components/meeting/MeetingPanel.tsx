import { useCallback, useEffect, useRef, useState } from 'react'
import { MessageSquare, Plus, Users } from 'lucide-react'
import { bridge, type AgentInfo } from '../../api'
import { ui } from '../../ui/interaction-center'
import { FloatWindow } from '../../ui/FloatWindow'
import { isSystemAgent } from '../../../../shared/triage'
import { MeetingCard, MEETING_STATUS_LABEL } from './MeetingCard'
import { meetingRootId } from './meetingViewState'
import { MeetingCreate } from './MeetingCreate'
import type { Meeting } from '../../../../shared/meeting'

type MeetingDataState = 'loading' | 'ready' | 'error'

/**
 * 团队会议浮窗（Issue 详情头部 💬 芯片 / 追问框 /meeting 命令唤起）：
 * 会议数据始终加载并经 onMeeting 上报宿主（驱动头部芯片），
 * 浮窗本体仅 open 时渲染；无进行中会议时浮窗内直接给创建表单。
 */
export function MeetingPanel({ issueId, open, onToggle, onMeeting }: {
  issueId: string
  open: boolean
  onToggle: (open: boolean) => void
  onMeeting: (meeting: Meeting | null) => void
}) {
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const [readState, setReadState] = useState<MeetingDataState>('loading')
  const [readError, setReadError] = useState<string | null>(null)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [workdir, setWorkdir] = useState('')
  const readSeq = useRef(0)

  const refresh = useCallback(async () => {
    const seq = ++readSeq.current
    setReadState('loading')
    try {
      const items = await bridge.meetings.list()
      if (seq !== readSeq.current) return
      setMeetings(items.filter((meeting) => meeting.issueId === issueId))
      setReadError(null)
      setReadState('ready')
    } catch (error) {
      if (seq !== readSeq.current) return
      setReadError(error instanceof Error ? error.message : String(error))
      setReadState('error')
    }
  }, [issueId])

  const refreshAgents = useCallback(async () => {
    try {
      const items = await bridge.agents.list()
      setAgents(items.filter((agent) => !isSystemAgent(agent)))
    } catch { /* 名单读取失败时卡片退回显示 id，新建表单自带重试 */ }
  }, [])

  useEffect(() => {
    let alive = true
    void bridge.issues.get(issueId)
      .then((issue) => (issue?.taskId ? bridge.tasks.get(issue.taskId) : null))
      .then((task) => { if (alive) setWorkdir(task?.workdir ?? '') })
      .catch(() => {})
    return () => { alive = false }
  }, [issueId])

  useEffect(() => {
    void refresh()
    void refreshAgents()
    const off = bridge.meetings.onUpdated((meeting) => {
      if (meeting.issueId !== issueId) return
      readSeq.current++
      setReadState('ready')
      setReadError(null)
      setMeetings((currentMeetings) => currentMeetings.some((current) => current.id === meeting.id)
        ? currentMeetings.map((current) => current.id === meeting.id ? meeting : current)
        : [meeting, ...currentMeetings])
    })
    const offDeleted = bridge.meetings.onDeleted((id) => { setMeetings((items) => items.filter((meeting) => meeting.id !== id)); void refresh() })
    return () => { readSeq.current++; off(); offDeleted() }
  }, [issueId, refresh, refreshAgents])

  // 上报当前会议给宿主（头部 💬 芯片）：仅活跃（进行中/等你处理）才算
  const current = meetings.find((meeting) => meeting.status === 'active' || meeting.status === 'waiting_user')
  useEffect(() => { onMeeting(current ?? null) }, [current, onMeeting])

  const run = async (action: () => Promise<{ ok: boolean; error?: string }>) => {
    const result = await action()
    if (!result.ok) ui.toast.error(result.error ?? '会议操作失败')
    await refresh()
    return result
  }
  const active = current ?? meetings[0]
  const showCreate = readState === 'ready' && !active

  return <>
    {open && <FloatWindow title="团队会议" icon={<MessageSquare size={13} />} onClose={() => onToggle(false)}>
      <section className="meeting-panel float-panel">
        <div className="meeting-panel-head"><div><div className="meeting-kicker"><MessageSquare size={13} /> 点子会与评审会</div><strong>{active ? MEETING_STATUS_LABEL[active.status] : '围绕这个 Issue 开个会'}</strong></div><span className="meeting-head-actions"><Users size={16} className="meeting-head-icon" /></span></div>
        {readState === 'loading' && !meetings.length && <div className="meeting-empty" data-meeting-state="loading"><span className="hint">正在读取会议记录…</span></div>}
        {readState === 'error' && <div className="meeting-empty" data-meeting-state={meetings.length ? 'stale' : 'error'}>
          <strong>{meetings.length ? '会议读取失败，当前显示上次成功数据' : '会议记录读取失败'}</strong>
          <span className="hint">{readError || '请重试后再创建或操作会议。'}</span>
          <button className="btn" onClick={() => void refresh()}><Plus size={13} /> 重试读取</button>
        </div>}
        {showCreate && <div className="meeting-create" data-meeting-state="empty">
          <div className="hint">当前 Issue 还没有会议记录。</div>
          <MeetingCreate
            scope={`issue:${issueId}`}
            issueId={issueId}
            workdir={workdir}
            compact
            onCreated={(meeting) => {
              readSeq.current++
              setMeetings((items) => [meeting, ...items.filter((item) => item.id !== meeting.id)])
              onToggle(false)
              ui.openTask(meetingRootId(meeting.id))
            }}
          />
        </div>}
        {active && <MeetingCard
          key={active.id}
          meeting={active}
          agents={agents}
          run={run}
          onOpenMeeting={() => { onToggle(false); ui.openTask(meetingRootId(active.id)) }}
        />}
        {active && <p className="hint" data-meeting-once>这个 Issue 已经开过会，可以打开{active.status === 'cancelled' ? '查看' : '接着聊'}；想另开一场请从新建页开始</p>}
      </section>
    </FloatWindow>}
  </>
}
