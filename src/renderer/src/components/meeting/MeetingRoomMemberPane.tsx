/**
 * v3 会议的成员页签：某一圈里他查资料、动手的过程。
 * 只按该次发言的确切 Task / Run / Turn 读事件，关联缺失就写明缺失，绝不拿最新一次顶替；
 * 不显示发言原文与操作数据。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, FilePenLine, FileText, FolderSearch, Globe, PenLine, SquareTerminal, TriangleAlert, Wrench, type LucideIcon } from 'lucide-react'
import { MEETING_DATA_TAG, sectionTitle } from '../../../../shared/meeting-room'
import type { Meeting, MeetingMemberExecutions, MeetingTurnDetail } from '../../../../shared/meeting'
import type { Task, TaskEvent } from '../../../../shared/types'
import { bridge } from '../../api'
import { classifyTool } from '../../hooks/turnModel'
import { useTaskEvents } from '../../hooks/useTaskEvents'
import { ui } from '../../ui/interaction-center'
import { resolveWorkerExecution } from '../task/workerExecution'
import { meetingInvestigationItemId } from './MeetingMemberPane'
import { clockText, isUserTurn, speechView } from './meetingRoomModel'
import { RoomAvatar, Wave, type RoomMember } from './roomAtoms'
import { meetingRootId } from './meetingViewState'

interface LogRow { at?: number; icon: LucideIcon; title: string; detail?: string; go?: boolean }

const DETAIL_KEYS = ['query', 'url', 'pattern', 'file_path', 'filePath', 'path', 'command', 'cmd', 'description']

function clip(value: string): string {
  const safe = value.split(`<${MEETING_DATA_TAG}`)[0].replace(/\s+/g, ' ').trim()
  return safe.length > 90 ? `${safe.slice(0, 90)}…` : safe
}

function toolDetail(args: unknown): string {
  let value = args
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return clip(value as string) }
  }
  if (!value || typeof value !== 'object') return ''
  for (const key of DETAIL_KEYS) {
    const found = (value as Record<string, unknown>)[key]
    if (typeof found === 'string' && found.trim()) return clip(found)
  }
  return ''
}

function toolRow(event: TaskEvent): LogRow {
  const name = event.text || '工具'
  const detail = toolDetail((event.data as { args?: unknown } | undefined)?.args)
  if (/web|fetch|browse|http/i.test(name)) return { at: event.ts, icon: Globe, title: /search/i.test(name) ? '搜索网页' : '阅读网页', detail }
  const kind = classifyTool(name)
  if (kind === 'reads') return { at: event.ts, icon: FileText, title: /grep|glob|search|find/i.test(name) ? '查找内容' : '阅读资料', detail }
  if (kind === 'commands') return { at: event.ts, icon: SquareTerminal, title: '运行命令', detail }
  if (kind === 'edits') return { at: event.ts, icon: FilePenLine, title: `请求改动（只读参会，不会生效）`, detail }
  return { at: event.ts, icon: Wrench, title: clip(name), detail }
}

/** 这次发言开始前他读到了什么、结束时留下了什么 */
function frameRows(turn: MeetingTurnDetail, turns: readonly MeetingTurnDetail[]): { before: LogRow[]; after: LogRow[] } {
  const before: LogRow[] = []
  const after: LogRow[] = []
  const at = turns.findIndex((item) => item.id === turn.id)
  const earlier = turns.slice(0, Math.max(0, at))
  const section = turn.room?.section
  const peers = section && section.kind === 'lap'
    ? earlier.filter((item) => !isUserTurn(item) && item.status === 'done' && item.room?.section.kind === section.kind && item.room.section.n === section.n).length
    : 0
  if (turn.room?.replyTo === 'user') {
    const said = [...earlier].reverse().find(isUserTurn)
    if (said) before.push({ at: turn.startedAt, icon: FileText, title: '看了你的插话', detail: clip(speechView(said).parts.text) })
  }
  if (peers) before.push({ at: turn.startedAt, icon: FileText, title: `看完前 ${peers} 位的发言` })
  if (turn.status === 'speaking' || turn.status === 'pending') {
    after.push({ at: turn.startedAt, icon: PenLine, title: turn.status === 'pending' ? '准备中' : '正在写', go: true })
    return { before, after }
  }
  const changed = [...new Set((turn.room?.changes ?? []).filter((change) => change.ok && change.op !== 'agree' && change.op !== 'agree_rest' && change.op !== 'object').map((change) => change.title))]
  if (changed.length) after.push({ at: turn.endedAt, icon: FilePenLine, title: turn.room?.changes?.some((change) => change.ok && change.op === 'edit') ? '改了共用文档' : '写进共用文档', detail: changed.join('、') })
  if (turn.status === 'failed') after.push({ at: turn.endedAt, icon: TriangleAlert, title: '没说成', detail: clip(turn.error ?? '') })
  else if (turn.status === 'done') after.push({ at: turn.endedAt, icon: Check, title: '说完了', detail: speechView(turn).parts.report ? '附 1 份调研报告' : undefined })
  else after.push({ at: turn.endedAt, icon: TriangleAlert, title: turn.status === 'skipped' ? '没等他说完' : '已取消' })
  return { before, after }
}

function Rows({ rows }: { rows: LogRow[] }) {
  return (
    <ol className="mr-log">
      {rows.map((row, index) => {
        const Icon = row.icon
        return (
          <li key={index} className={row.go ? 'is-go' : undefined}>
            <time>{clockText(row.at)}</time>
            <Icon aria-hidden="true" />
            <div>{row.title} {row.go && <Wave />}{row.detail && <p>{row.detail}</p>}</div>
          </li>
        )
      })}
    </ol>
  )
}

function ExecutionLog({ turn, turns, taskId }: { turn: MeetingTurnDetail; turns: readonly MeetingTurnDetail[]; taskId: string }) {
  const { events } = useTaskEvents(taskId)
  const frame = frameRows(turn, turns)
  const tools = useMemo(() => resolveWorkerExecution(events, { runId: turn.runId!, turnId: turn.executionTurnId! }).events
    .filter((event) => (event.kind === 'tool' && (event.data as { phase?: string } | undefined)?.phase !== 'result') || event.kind === 'error')
    .map((event) => (event.kind === 'error' ? { at: event.ts, icon: TriangleAlert, title: '出错', detail: clip(event.text ?? '') } : toolRow(event))), [events, turn.runId, turn.executionTurnId])
  return <Rows rows={[...frame.before, ...tools, ...frame.after]} />
}

export function MeetingRoomMemberPane({ meeting, tasks, turns, agentId, member, turnId, follow, onSelectTurn, onFollow }: {
  meeting: Meeting
  tasks: Task[]
  turns: readonly MeetingTurnDetail[]
  agentId: string
  member?: RoomMember
  /** null = 跟着他最新一次 */
  turnId: string | null
  follow: boolean
  onSelectTurn: (turnId: string | null) => void
  onFollow: (follow: boolean) => void
}) {
  const own = turns.filter((turn) => turn.agentId === agentId && !isUserTurn(turn) && turn.purpose !== 'minutes')
  const selected = own.find((turn) => turn.id === turnId) ?? own[own.length - 1] ?? null
  const taskId = selected ? selected.sessionTaskId ?? selected.officeTaskId ?? '' : ''
  const exact = !!(taskId && selected?.runId && selected.executionTurnId)

  const [executions, setExecutions] = useState<MeetingMemberExecutions | null>(null)
  const request = useRef(0)
  const executionRevision = useMemo(
    () => tasks.filter((task) => task.meetingId === meeting.id && task.meetingTaskRole !== 'container')
      .map((task) => `${task.id}:${task.runId ?? ''}:${task.status}`).sort().join('|'),
    [tasks, meeting.id]
  )
  useEffect(() => {
    const token = ++request.current
    bridge.meetings.memberExecutions(meeting.id, agentId)
      .then((data) => { if (token === request.current) setExecutions(data) })
      .catch(() => { if (token === request.current) setExecutions(null) })
    return () => { ++request.current }
  }, [meeting.id, agentId, meeting.turnVersion, executionRevision])
  const investigations = executions?.agentId === agentId ? executions.investigations : []

  const name = member?.name ?? agentId
  const labels = own.map((turn) => (turn.room ? sectionTitle(turn.room.section, meeting.room!.kind) : '发言'))

  return (
    <div className="mr-member" data-member-pane={agentId}>
      <div className="mr-who">
        <RoomAvatar member={member} />
        <div>
          <b>{name}</b>
          <span className="mr-cap mr-dim">{member?.platform ? `${member.platform}，只读参会` : '只读参会'}</span>
        </div>
        <label>
          <input type="checkbox" checked={follow} onChange={(event) => onFollow(event.target.checked)} />
          跟着正在说的人走
        </label>
      </div>
      {own.length > 0 && (
        <div className="mr-runs" role="group" aria-label="看哪一圈">
          {own.map((turn, index) => (
            <button key={turn.id} type="button" aria-pressed={selected?.id === turn.id} data-run={turn.id} onClick={() => onSelectTurn(index === own.length - 1 ? null : turn.id)}>
              {labels[index]}{labels.indexOf(labels[index]) !== index ? '（重试）' : ''}
            </button>
          ))}
        </div>
      )}
      {!selected && <p className="mr-note">他还没有开始说话。</p>}
      {selected && exact && <ExecutionLog key={`${taskId}:${selected.runId}:${selected.executionTurnId}`} turn={selected} turns={turns} taskId={taskId} />}
      {selected && !exact && (
        <>
          <Rows rows={[...frameRows(selected, turns).before, ...frameRows(selected, turns).after]} />
          <p className="mr-note" data-execution-missing>这次的执行记录关联缺失，不用别的记录顶替。</p>
        </>
      )}
      {investigations.length > 0 && (
        <div className="mr-investigations">
          <span className="mr-cap mr-faint">内部调查 {investigations.length} 条</span>
          {investigations.map((item) => (
            <button
              key={item.taskId}
              type="button"
              data-investigation={item.taskId}
              onClick={() => ui.dock.open({
                id: meetingInvestigationItemId(item.taskId),
                kind: 'task',
                title: tasks.find((task) => task.id === item.taskId)?.title ?? '内部调查',
                payload: { taskId: item.taskId, ...(item.runId ? { execution: { runId: item.runId } } : {}) }
              }, { rootId: meetingRootId(meeting.id) })}
            >
              <FolderSearch aria-hidden="true" />{tasks.find((task) => task.id === item.taskId)?.title ?? item.taskId}
            </button>
          ))}
        </div>
      )}
      <p className="mr-note">这里是他私下查资料、思考的过程，不会出现在聊天里。</p>
    </div>
  )
}
