/**
 * 团队会议 v3 会议页：顶部进度、左聊天右共用文档（SideDock 固定页签 + 成员页签）、底部操作区。
 * 数据面：Meeting.room 给进度；共用文档按 room.docRevision 重读；发言沿用 useMeetingTurns。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { FilePenLine } from 'lucide-react'
import type { AgentInfo, IpcResult } from '../../../../shared/contracts'
import type { MeetingDoc, MeetingUserAction } from '../../../../shared/meeting-room'
import type { Meeting } from '../../../../shared/meeting'
import type { Task } from '../../../../shared/types'
import { bridge } from '../../api'
import { useInteractionSelector } from '../../hooks/useInteraction'
import { useMeetingTurns } from '../../hooks/useMeetingTurns'
import { ui, type DockEntry } from '../../ui/interaction-center'
import { SideDock } from '../../ui/SideDock'
import { MeetingChat, type JumpRequest } from './MeetingChat'
import { ChatResources } from '../ChatResources'
import { MeetingComposer } from './MeetingComposer'
import { MeetingDocPane, type LocateRequest } from './MeetingDocPane'
import { MeetingInvestigationPane, meetingMemberItemId } from './MeetingMemberPane'
import { MeetingQuestions, MeetingScope } from './MeetingQuestions'
import { MeetingRoomHeader, type HeaderControl } from './MeetingRoomHeader'
import { MeetingRoomMemberPane } from './MeetingRoomMemberPane'
import { hasMeetingDraft, requestMeetingReview } from './meetingCreateDraft'
import { eligibleMeetingAgents } from './meetingParticipants'
import { chatBlocks, roomStatus, seatViews, stepViews, type DocTab, type RoomAction } from './meetingRoomModel'
import { meetingRootId } from './meetingViewState'
import { platformLabel, type RoomMember } from './roomAtoms'
import '../../polish/meeting-room.css'

const INVESTIGATION_PREFIX = 'meeting-investigation:'
export const MEETING_DOCK_WIDTH_KEY = 'agentdeck:meeting-dock-width'

/** 每场会议的分栏摆法：切走再回来保持原样 */
interface Layout { dockOpen: boolean; docActive: boolean; pane: 'chat' | 'doc'; docTab: DocTab; follow: boolean; runs: Record<string, string | null> }
const layouts = new Map<string, Layout>()

export function MeetingRoomView({ meeting, tasks, onDeleted, embedded = false }: {
  meeting: Meeting
  tasks: Task[]
  onDeleted?: (meetingId: string) => void
  embedded?: boolean
}) {
  const room = meeting.room!
  const rootId = meetingRootId(meeting.id)
  const memberPrefix = `${meetingMemberItemId(meeting.id)}:`
  const { turns, error: turnsError, refresh: refreshTurns } = useMeetingTurns(meeting)

  const [agents, setAgents] = useState<AgentInfo[]>([])
  useEffect(() => {
    let alive = true
    void bridge.agents.list().then((list) => { if (alive && Array.isArray(list)) setAgents(list) }).catch(() => {})
    return () => { alive = false }
  }, [])
  const members = useMemo(() => {
    const map = new Map<string, RoomMember>()
    const add = (id: string, name?: string, platform?: string) => {
      const agent = agents.find((item) => item.id === id)
      const resolved = agent?.name ?? name ?? id
      map.set(id, { id, name: resolved, color: agent?.color || 'var(--accent)', platform: platformLabel(agent?.backend ?? platform) })
    }
    for (const turn of turns) if (turn.speaker && turn.agentId !== 'user') add(turn.agentId, turn.speaker.name, turn.speaker.platform)
    for (const participant of meeting.participants) {
      const spoken = map.get(participant.agentId)
      add(participant.agentId, spoken?.name, undefined)
      if (spoken && !agents.some((item) => item.id === participant.agentId)) map.set(participant.agentId, spoken)
    }
    return map
  }, [agents, turns, meeting.participants])
  const spares = useMemo(() => eligibleMeetingAgents(agents)
    .filter((agent) => !meeting.participants.some((item) => item.agentId === agent.id))
    .map((agent) => ({ id: agent.id, name: agent.name, color: agent.color, platform: platformLabel(agent.backend) })), [agents, meeting.participants])
  const nameOf = useCallback((id: string) => (id === 'user' ? '你' : members.get(id)?.name ?? agents.find((agent) => agent.id === id)?.name ?? id), [members, agents])

  /* ---- 共用文档：版本变了才重读，过期响应丢弃 ---- */
  const [doc, setDoc] = useState<MeetingDoc | null>(null)
  const [docError, setDocError] = useState<string | null>(null)
  const [docAttempt, setDocAttempt] = useState(0)
  const docRequest = useRef(0)
  useEffect(() => {
    const token = ++docRequest.current
    bridge.meetings.getDoc(meeting.id).then((next) => {
      if (token !== docRequest.current) return
      setDocError(null)
      setDoc((current) => (next && current && next.revision < current.revision ? current : next))
    }).catch((cause) => {
      if (token === docRequest.current) setDocError(cause instanceof Error ? cause.message : String(cause))
    })
    return () => { ++docRequest.current }
  }, [meeting.id, room.docRevision, docAttempt])

  /* ---- 操作：受理前不重复发 ---- */
  const busyRef = useRef(new Set<string>())
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const aliveRef = useRef(true)
  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false } }, [])
  const hold = (key: string, held: boolean) => {
    if (held) busyRef.current.add(key)
    else busyRef.current.delete(key)
    if (aliveRef.current) setBusy(new Set(busyRef.current))
  }
  const run = useCallback(async (key: string, call: () => Promise<IpcResult>, failure: string): Promise<boolean> => {
    if (busyRef.current.has(key)) return false
    hold(key, true)
    try {
      const result = await call()
      if (!result.ok) ui.toast.error(result.error ?? failure)
      return result.ok
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : failure)
      return false
    } finally {
      hold(key, false)
    }
  }, [])
  const act = useCallback((action: MeetingUserAction, key: string = action.type) => run(key, () => bridge.meetings.act(meeting.id, action), '操作没有成功'), [meeting.id, run])
  // start / resume 的调用要等整场会议跑完才返回：状态一变就放开按钮
  useEffect(() => {
    if (meeting.status === 'active') { hold('start', false); hold('resume', false) }
  }, [meeting.status])

  /* ---- 分栏 ---- */
  const [layout, setLayoutState] = useState<Layout>(() => layouts.get(meeting.id) ?? { dockOpen: true, docActive: true, pane: 'chat', docTab: 'doc', follow: false, runs: {} })
  const setLayout = useCallback((patch: Partial<Layout>) => {
    setLayoutState((current) => {
      const next = { ...current, ...patch }
      layouts.set(meeting.id, next)
      return next
    })
  }, [meeting.id])
  const bucket = useInteractionSelector((state) => state.docks[rootId])
  // 别处（调查按钮等）往本场分栏里开了新分页：切过去
  const newest = bucket?.items.reduce((max, item) => Math.max(max, item.token), 0) ?? 0
  const newestRef = useRef(newest)
  useEffect(() => {
    if (newest > newestRef.current) setLayout({ docActive: false, dockOpen: true, pane: 'doc' })
    newestRef.current = newest
  }, [newest, setLayout])

  const [fresh, setFresh] = useState(false)
  const seenRevision = useRef(room.docRevision)
  useEffect(() => {
    if (room.docRevision !== seenRevision.current && !layout.docActive) setFresh(true)
    seenRevision.current = room.docRevision
  }, [room.docRevision, layout.docActive])
  useEffect(() => { if (layout.docActive) setFresh(false) }, [layout.docActive])

  const [locate, setLocate] = useState<LocateRequest | null>(null)
  const [jump, setJump] = useState<JumpRequest | null>(null)
  const [exitFullscreen, setExitFullscreen] = useState(0)
  const nonce = useRef(0)

  const locateEntry = (entryId: string) => {
    const entry = doc?.entries.find((item) => item.id === entryId)
    const tab: DocTab = room.kind === 'review' && room.target === 'document' && entry?.area === 'issue' ? 'issues' : 'doc'
    setLayout({ docActive: true, dockOpen: true, pane: 'doc', docTab: tab })
    setLocate({ entryId, nonce: ++nonce.current })
  }
  const showSource = (turnId: string) => {
    setLayout({ pane: 'chat' })
    setExitFullscreen((value) => value + 1)
    setJump({ turnId, nonce: ++nonce.current })
  }
  const followTabRef = useRef<string | null>(null)
  const openMember = useCallback((agentId: string, turnId: string | null = null) => {
    const id = `${memberPrefix}${agentId}`
    if (followTabRef.current === id) followTabRef.current = null
    setLayoutState((current) => {
      const next = { ...current, follow: false, docActive: false, dockOpen: true, pane: 'doc' as const, runs: { ...current.runs, [agentId]: turnId } }
      layouts.set(meeting.id, next)
      return next
    })
    ui.dock.open({ id, kind: 'task', title: nameOf(agentId), payload: { taskId: rootId } }, { rootId })
  }, [meeting.id, memberPrefix, nameOf, rootId])
  const followMember = useCallback((agentId: string) => {
    setLayoutState((current) => {
      const next = { ...current, docActive: false, dockOpen: true, runs: { ...current.runs, [agentId]: null } }
      layouts.set(meeting.id, next)
      return next
    })
    ui.dock.open({ id: `${memberPrefix}${agentId}`, kind: 'task', title: nameOf(agentId), payload: { taskId: rootId } }, { rootId })
  }, [meeting.id, memberPrefix, nameOf, rootId])

  // 名字读到之后补正页签标题
  useEffect(() => {
    for (const item of bucket?.items ?? []) {
      if (!item.id.startsWith(memberPrefix)) continue
      const title = nameOf(item.id.slice(memberPrefix.length))
      if (item.title !== title) ui.dock.update({ id: item.id, token: item.token, rootId }, { title })
    }
  }, [bucket, memberPrefix, nameOf, rootId])

  const speaking = room.seats.find((seat) => seat.state === 'speaking' || seat.state === 'stuck')?.agentId
  useEffect(() => {
    if (!layout.follow || !layout.dockOpen || layout.docActive || !speaking) return
    const id = `${memberPrefix}${speaking}`
    const previous = followTabRef.current
    if (previous === id && bucket?.activeId === id) return
    const existed = bucket?.items.some((item) => item.id === id)
    // 只收掉跟随自己新开的上一张页签，绝不关闭用户手动打开的成员页签
    if (previous && previous !== id) {
      ui.dock.close(previous, { rootId })
      followTabRef.current = null
    }
    if (!existed) followTabRef.current = id
    followMember(speaking)
  }, [layout.follow, layout.dockOpen, layout.docActive, speaking])

  const renderDockTask = useCallback((entry: Extract<DockEntry, { kind: 'task' }>) => {
    if (entry.id.startsWith(INVESTIGATION_PREFIX)) {
      return <MeetingInvestigationPane key={`${entry.id}:${entry.token}`} meeting={meeting} tasks={tasks} taskId={entry.id.slice(INVESTIGATION_PREFIX.length)} runId={entry.payload.execution?.runId} />
    }
    const agentId = entry.id.startsWith(memberPrefix) ? entry.id.slice(memberPrefix.length) : ''
    if (!agentId) return <div className="mr-member" role="note">未知的会议分页。</div>
    return (
      <MeetingRoomMemberPane
        key={agentId}
        meeting={meeting}
        tasks={tasks}
        turns={turns}
        agentId={agentId}
        member={members.get(agentId)}
        turnId={layout.runs[agentId] ?? null}
        follow={layout.follow}
        onSelectTurn={(turnId) => setLayout({ follow: false, runs: { ...layout.runs, [agentId]: turnId } })}
        onFollow={(follow) => {
          followTabRef.current = follow && agentId === speaking ? entry.id : null
          setLayout({ follow })
        }}
      />
    )
  }, [meeting, tasks, turns, members, memberPrefix, layout.runs, layout.follow, setLayout, speaking])

  /* ---- 顶部按钮 ---- */
  const control = async (name: HeaderControl) => {
    if (name === 'pause') void run('pause', () => bridge.meetings.pause(meeting.id), '暂停没有成功')
    else if (name === 'resume') void run('resume', () => bridge.meetings.resume(meeting.id), '继续没有成功')
    else if (name === 'stop') {
      const yes = await ui.confirm({ title: '停止这场会？', body: '正在说的人会被停掉，会议不能再继续。已经说过的话和共用文档保留。', danger: true, confirmText: '停止会议' })
      if (yes) void run('stop', () => bridge.meetings.cancel(meeting.id), '停止失败：还没确认成员都已退出，可以再试')
    } else {
      const yes = await ui.confirm({ title: '删除这场会？', body: '发言、共用文档和成员的执行记录一起删除；你的项目文件和已经导出的文件不受影响。', danger: true, confirmText: '删除' })
      if (!yes) return
      const ok = await run('delete', () => bridge.meetings.delete(meeting.id), '删除失败，会议记录还在，可以再试')
      if (!ok) return
      ui.dock.clear(rootId)
      layouts.delete(meeting.id)
      onDeleted?.(meeting.id)
    }
  }
  const roomAction = (action: RoomAction, withAgentId?: string) => {
    const key = `${action.key}:${action.agentId ?? ''}`
    if (action.key === 'start') void run('start', () => bridge.meetings.start(meeting.id), '会议启动失败')
    else if (action.key === 'keep') void act({ type: 'keep_waiting', agentId: action.agentId! }, key)
    else if (action.key === 'skip' || action.key === 'drop') void act({ type: 'skip_waiting', agentId: action.agentId }, key)
    else if (action.key === 'retry') void act({ type: 'retry_member', agentId: action.agentId! }, key)
    else if (withAgentId) void act({ type: 'replace_member', agentId: action.agentId!, withAgentId }, key)
  }

  const exportDoc = async (target: 'file' | 'project') => {
    if (busyRef.current.has('export')) return
    hold('export', true)
    try {
      const result = await bridge.meetings.exportDoc(meeting.id, target)
      if (result.ok) ui.toast.success(result.path ? `已导出到 ${result.path}` : '已导出')
      else if (!result.cancelled) ui.toast.error(result.error ?? '导出失败')
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '导出失败')
    } finally {
      hold('export', false)
    }
  }
  const openReview = async () => {
    if (!room.counts.total) return
    if (hasMeetingDraft('new')) {
      const yes = await ui.confirm({ title: '换掉没提交的草稿？', body: '新建页里还有一份没开始的会议草稿，用这份开评审会会把它覆盖掉。', danger: true, confirmText: '覆盖' })
      if (!yes) return
    }
    const title = doc?.title || room.docTitle || meeting.topic
    requestMeetingReview({
      source: { type: 'meeting', meetingId: meeting.id, title: room.kind === 'idea' ? `${title}方案` : title },
      note: `来自${room.kind === 'idea' ? '点子会' : '评审会'}，${room.counts.total} 条内容`,
      participants: meeting.participants.map((item) => item.agentId),
      workdir: meeting.workdir && !room.scratchDir ? meeting.workdir : ''
    })
    ui.navigate('issues')
  }

  const blocks = useMemo(() => chatBlocks(turns, meeting), [turns, meeting])
  const status = roomStatus(meeting, doc, turns, nameOf)
  const seats = seatViews(meeting)

  const chat = room.step === 'questions' && !blocks.length ? (
    <div className="mr-pane"><section className="mr-chat" aria-label="开场问题"><MeetingQuestions meeting={meeting} members={members} busy={busy} act={act} /></section></div>
  ) : room.step === 'scope' && room.waiting === 'scope' ? (
    <div className="mr-pane"><section className="mr-chat" aria-label="确认审的是什么"><MeetingScope meeting={meeting} busy={busy} act={act} /></section></div>
  ) : (
    <MeetingChat meeting={meeting} blocks={blocks} doc={doc} members={members} jump={jump} onLocate={locateEntry} onOpenMember={openMember} />
  )

  return (
    <ChatResources taskId={rootId} dockRootId={rootId} workdir={meeting.workdir || undefined} revision={`${meeting.status}:${meeting.turnVersion ?? turns.length}:${room.docRevision}`}>
    <div className={`mr${embedded ? ' is-embedded' : ''}`} data-meeting-detail={meeting.id} data-meeting-room={meeting.id}>
      <MeetingRoomHeader
        meeting={meeting}
        steps={stepViews(meeting)}
        seats={seats}
        status={status}
        members={members}
        spares={spares}
        busy={busy}
        pane={layout.pane}
        dockOpen={layout.dockOpen}
        onPane={(pane) => setLayout({ pane, ...(pane === 'doc' ? { dockOpen: true } : {}) })}
        onOpenDock={() => setLayout({ dockOpen: true, docActive: true, pane: 'doc' })}
        onControl={(name) => void control(name)}
        onAction={roomAction}
        onOpenMember={(agentId) => openMember(agentId)}
      />
      {(turnsError || docError) && (
        <div className="mr-read-error" role="alert">
          {turnsError ? `发言读取失败：${turnsError}` : `共用文档读取失败：${docError}`}
          <button type="button" className="mr-btn is-sm" onClick={() => { void refreshTurns(); setDocAttempt((value) => value + 1) }}>重试</button>
        </div>
      )}
      <div className={`mr-split${layout.dockOpen ? '' : ' is-shut'}`} data-pane={layout.pane} style={{ '--mr-dock': '48%' } as CSSProperties}>
        {chat}
        <SideDock
          taskId={rootId}
          tasks={tasks}
          onOpen={() => {}}
          renderTask={renderDockTask}
          widthKey={MEETING_DOCK_WIDTH_KEY}
          exitFullscreenSignal={exitFullscreen}
          onCollapse={() => setLayout({ dockOpen: false, pane: 'chat' })}
          renderTabIcon={(entry) => (entry.id.startsWith(memberPrefix)
            ? <span className="mr-av is-tab" aria-hidden="true" style={{ '--c': members.get(entry.id.slice(memberPrefix.length))?.color } as CSSProperties}>{entry.title.slice(0, 1)}</span>
            : undefined)}
          pinned={{
            title: '共用文档',
            icon: <FilePenLine size={14} aria-hidden="true" />,
            badge: fresh ? '有新改动' : undefined,
            active: layout.docActive,
            onSelect: (selected) => setLayout({ docActive: selected }),
            content: (
              <MeetingDocPane
                meeting={meeting}
                doc={doc}
                members={members}
                tab={layout.docTab}
                onTab={(docTab) => setLayout({ docTab })}
                locate={locate}
                busy={busy}
                act={act}
                onSource={showSource}
                onExport={() => void exportDoc('file')}
              />
            )
          }}
        />
      </div>
      <MeetingComposer meeting={meeting} members={members} busy={busy} act={act} onReview={() => void openReview()} onExport={(target) => void exportDoc(target)} />
    </div>
    </ChatResources>
  )
}
