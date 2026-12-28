// 只读查询与会议↔Issue 归属判断：给 IPC、runner、删除清理等外部调用方用的稳定读口。
// 无可变状态；镜像重试经注入的 core 能力写回。
import type { AgentSessionRegistry } from '../agent-sessions'
import type { MeetingStore } from '../meeting-store'
import type { Meeting, MeetingTurnReadQuery } from '../../shared/meeting'
import type { MeetingDoc } from '../../shared/meeting-room'
import type { Task } from '../../shared/types'
import { isRoomMeeting } from '../meeting-room-flow'
import type { MeetingControllerOptions } from './types'

export interface QueriesDeps {
  readonly store: MeetingStore
  readonly offices: AgentSessionRegistry
  readonly taskStore?: MeetingControllerOptions['taskStore']
  readonly notifyTurns: (id: string) => Meeting | null
  readonly mirrorTurn: (meeting: Meeting, turnId: string) => void
  readonly ownedTasks: (meeting: Meeting) => Task[]
}

export class Queries {
  constructor(private readonly deps: QueriesDeps) {}

  list() { return this.deps.store.list() }
  get(id: string) { return this.deps.store.get(id) }
  getDoc(id: string): MeetingDoc | null { return this.deps.store.get(id) ? this.deps.store.getDoc(id) : null }
  readTurns(id: string, query: MeetingTurnReadQuery = {}) { return this.deps.store.readTurns(id, query) }
  getTurn(id: string, turnId: string) { return this.deps.store.getTurn(id, turnId) }

  memberExecutions(id: string, agentId: string) {
    const meeting = this.get(id)
    if (!meeting?.participants.some((participant) => participant.agentId === agentId)) return null
    const sessionTaskId = this.deps.offices.get(agentId, id)?.id
    const tasks = this.deps.ownedTasks(meeting)
    const descendants = new Set(sessionTaskId ? [sessionTaskId] : [])
    for (let pass = 0; pass < tasks.length; pass++) {
      for (const task of tasks) if (task.parentTaskId && descendants.has(task.parentTaskId)) descendants.add(task.id)
    }
    return {
      agentId,
      sessionTaskId,
      turns: this.deps.store.turns(id).filter((turn) => turn.agentId === agentId),
      investigations: tasks
        .filter((task) => task.id !== sessionTaskId && descendants.has(task.id))
        .map((task) => ({ taskId: task.id, parentTaskId: task.parentTaskId, runId: task.runId, status: task.status }))
    }
  }

  retryMirrors(id: string) {
    const meeting = this.get(id)
    if (!meeting || meeting.stopState || meeting.deleting || meeting.status === 'cancelled') {
      return { ok: false, error: '会议不存在或已停止/删除' }
    }
    for (const turn of this.deps.store.turns(id).filter((item) => item.status === 'done' && item.mirror?.state !== 'published')) {
      this.deps.mirrorTurn(meeting, turn.id)
    }
    this.deps.notifyTurns(id)
    return { ok: true, meeting }
  }

  forIssue(issueId: string) { return this.deps.store.list().find((meeting) => meeting.issueId === issueId) ?? null }

  /** 普通 Issue 上开的会一旦结束或取消，就不再管这个 Issue 原有任务的启动、追问和删除 */
  private released(meeting: Meeting): boolean {
    return meeting.ownsIssue === false && (meeting.status === 'concluded' || meeting.status === 'cancelled')
  }

  /** 还管着这个 Issue 执行的那场会 */
  holdingIssue(issueId: string) {
    return this.deps.store.list().find((meeting) => meeting.issueId === issueId && !this.released(meeting)) ?? null
  }

  /** 这个任务该不该按会议处理：会议内部任务永远是；Issue 原有任务只在会还管着它时是 */
  forTask(taskId: string) {
    const task = this.deps.taskStore?.get(taskId)
    return (task?.meetingId ? this.get(task.meetingId) : null)
      ?? (task?.issueId ? this.holdingIssue(task.issueId) : null)
      ?? this.deps.store.list().find((meeting) => meeting.containerTaskId === taskId && !this.released(meeting))
      ?? null
  }

  /** 删掉这些任务后 Issue 就没有原任务了：返回要跟着一起删的会，免得文档和临时目录没人认领 */
  strandedByDeleting(taskIds: readonly string[]): Meeting[] {
    const doomed = new Set(taskIds)
    const tasks = this.deps.taskStore?.list() ?? []
    return this.deps.store.list().filter((meeting) => {
      if (!this.released(meeting)) return false
      const originals = tasks.filter((task) => !task.meetingId && (task.issueId === meeting.issueId || task.id === meeting.containerTaskId))
      return originals.some((task) => doomed.has(task.id)) && originals.every((task) => doomed.has(task.id))
    })
  }

  /** 保留期清理要跳过的 Issue：会还没完，或共用文档里有内容（文档只存在会议里） */
  retainedIssueIds(): Set<string> {
    return new Set(this.deps.store.list()
      .filter((meeting) => meeting.status === 'active' || meeting.status === 'waiting_user'
        || (isRoomMeeting(meeting) && (meeting.room!.counts.total > 0 || !!this.deps.store.getDoc(meeting.id)?.entries.length)))
      .map((meeting) => meeting.issueId))
  }
}
