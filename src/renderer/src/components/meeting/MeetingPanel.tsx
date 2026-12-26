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
interface ScopedMeetings { issueId: string; items: Meeting[]; readState: MeetingDataState; readError: string | null }
interface ScopedWorkdir { issueId: string; value: string }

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
  const [meetingsState, setMeetingsState] = useState<ScopedMeetings>(() => ({ issueId, items: [], readState: 'loading', readError: null }))
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [workdirState, setWorkdirState] = useState<ScopedWorkdir>(() => ({ issueId, value: '' }))
  const readSeq = useRef(0)

  const meetings = meetingsState.issueId === issueId ? meetingsState.items : []
  const readState: MeetingDataState = meetingsState.issueId === issueId ? meetingsState.readState : 'loading'
  const readError = meetingsState.issueId === issueId ? meetingsState.readError : null
  const workdir = workdirState.issueId === issueId ? workdirState.value : ''

  const refresh = useCallback(async () => {
    const seq = ++readSeq.current
    setMeetingsState((prev) => ({
      issueId,
      items: prev.issueId === issueId ? prev.items : [],
      readState: 'loading',
      readError: null
    }))
    try {
      const items = await bridge.meetings.list()
      if (seq !== readSeq.current) return
      setMeetingsState({
        issueId,
        items: items.filter((meeting) => meeting.issueId === issueId),
        readState: 'ready',
        readError: null
      })
    } catch (error) {
      if (seq !== readSeq.current) return
      const message = error instanceof Error ? error.message : String(error)
      setMeetingsState((prev) => ({
        issueId,
        items: prev.issueId === issueId ? prev.items : [],
        readState: 'error',
        readError: message
      }))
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
    setWorkdirState({ issueId, value: '' })
    void bridge.issues.get(issueId)
      .then((issue) => (issue?.taskId ? bridge.tasks.get(issue.taskId) : null))
      .then((task) => { if (alive) setWorkdirState({ issueId, value: task?.workdir ?? '' }) })
      .catch(() => { if (alive) setWorkdirState({ issueId, value: '' }) })
    return () => { alive = false }
  }, [issueId])

  useEffect(() => {
    void refresh()
    void refreshAgents()
    const off = bridge.meetings.onUpdated((meeting) => {
      if (meeting.issueId !== issueId) return
      readSeq.current++
      setMeetingsState((prev) => {
        const list = prev.issueId === issueId ? prev.items : []
        const items = list.some((current) => current.id === meeting.id)
          ? list.map((current) => current.id === meeting.id ? meeting : current)
          : [meeting, ...list]
        return { issueId, items, readState: 'ready', readError: null }
      })
    })
    const offDeleted = bridge.meetings.onDeleted((id) => {
      setMeetingsState((prev) => prev.issueId === issueId
        ? { ...prev, items: prev.items.filter((meeting) => meeting.id !== id) }
        : prev)
      void refresh()
    })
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
            key={issueId}
            scope={`issue:${issueId}`}
            issueId={issueId}
            workdir={workdir}
            compact
            onCreated={(meeting) => {
              readSeq.current++
              setMeetingsState((prev) => {
                const list = prev.issueId === issueId ? prev.items : []
                return { issueId, items: [meeting, ...list.filter((item) => item.id !== meeting.id)], readState: 'ready', readError: null }
              })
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
