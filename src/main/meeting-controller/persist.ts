// 共享持久化底座：权威写盘 save 与它的下游（容器投影、监听器、发言镜像、公开版本推进）。
// listeners 状态归本文件所有，其他分组经注入的窄依赖调用。
import type { AgentLike } from '../collab-types'
import type { MeetingStore } from '../meeting-store'
import { publicVersion } from '../meeting-context'
import { sectionTitle } from '../../shared/meeting-room'
import type { Meeting } from '../../shared/meeting'
import { stripMeetingTags, visibleSpeech, errorText, type MeetingControllerOptions } from './types'

export interface PersistDeps {
  readonly store: MeetingStore
  readonly taskStore?: MeetingControllerOptions['taskStore']
  readonly onTaskUpdated?: MeetingControllerOptions['onTaskUpdated']
  readonly addIssueComment?: MeetingControllerOptions['addIssueComment']
  readonly getAgents: () => AgentLike[]
  readonly now: () => number
}

export class Persist {
  /** 保存与公开事件的订阅者（门面 subscribe 的登记处） */
  private readonly listeners = new Set<(meeting: Meeting) => void>()

  constructor(private readonly deps: PersistDeps) {}

  subscribe(listener: (meeting: Meeting) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  save(id: string, patch: Partial<Meeting>) {
    const updated = this.deps.store.update(id, patch)
    if (updated) {
      // 容器投影与监听器都是权威提交的下游：它们的异常绝不能回滚/阻断会议状态机——
      // 否则 cancel 的停止意图落盘后，一个容器投影写失败就跳过全部执行终止，
      // 留下无人收口的 stopState=stopping（审码判官扫雷 P0 复现）
      try { this.syncContainer(updated) } catch (error) { console.error('[Meeting] container projection failed', error) }
      for (const listener of this.listeners) {
        try { listener(updated) } catch (error) { console.error('[Meeting] save listener failed', error) }
      }
    }
    return updated
  }

  private syncContainer(meeting: Meeting) {
    const { taskStore, onTaskUpdated, now } = this.deps
    if (!meeting.ownsIssue || !meeting.containerTaskId || !taskStore) return
    const task = taskStore.get(meeting.containerTaskId)
    if (!task || task.meetingId !== meeting.id || task.meetingTaskRole !== 'container') return
    const status = meeting.status === 'active' ? 'running'
      : meeting.status === 'concluded' ? 'done'
        : meeting.status === 'failed' ? 'failed'
          : meeting.status === 'cancelled' ? 'cancelled' : 'queued'
    if (task.status === status) return
    const updated = taskStore.update(task.id, {
      status,
      parked: status === 'queued' ? true : undefined,
      startedAt: status === 'running' ? now() : task.startedAt,
      endedAt: status === 'done' || status === 'failed' || status === 'cancelled' ? now() : undefined,
      error: status === 'failed' ? meeting.blockedReason : undefined
    })
    if (updated) onTaskUpdated?.(updated)
  }

  notifyTurns(id: string) {
    const turns = this.deps.store.turns(id)
    return this.save(id, {
      turnVersion: turns.reduce((maximum, turn) => Math.max(maximum, turn.version ?? 0), 0),
      publicVersion: publicVersion(this.deps.store, id)
    })
  }

  mirrorTurn(meeting: Meeting, turnId: string) {
    const turn = this.deps.store.getTurn(meeting.id, turnId)
    if (!turn || turn.status !== 'done' || turn.body === undefined || turn.mirror?.state === 'published' || !this.deps.addIssueComment) return
    const attempts = (turn.mirror?.attempts ?? 0) + 1
    try {
      const chair = turn.purpose === 'chair'
      const label = turn.room && meeting.room
        ? `${sectionTitle(turn.room.section, meeting.room.kind)}${chair ? '/用户' : ''}`
        : `第 ${turn.round} 轮${chair ? '/用户插话' : ''}`
      const content = turn.room ? (chair ? turn.body : visibleSpeech(turn.body)) : stripMeetingTags(turn.body)
      this.deps.addIssueComment(
        meeting.issueId,
        `【会议·${label}】${turn.speaker?.name ?? turn.agentId}：\n\n${content.slice(0, 4000)}${content.length > 4000 ? '\n\n[兼容镜像摘要；完整正文请按来源发言ID读取]' : ''}`,
        turn.agentId,
        meeting.id,
        turn.id
      )
      this.deps.store.updateTurn(meeting.id, turn.id, { mirror: { state: 'published', attempts } })
    } catch (error) {
      try {
        this.deps.store.updateTurn(meeting.id, turn.id, { mirror: { state: 'failed', attempts, lastError: errorText(error) } })
      } catch (storageError) {
        console.error('[Meeting] mirror status persistence failed', storageError)
      }
    }
  }

  agentName(agentId: string): string {
    return this.deps.getAgents().find((agent) => agent.id === agentId)?.name ?? agentId
  }

  memberNames(meeting: Meeting): { agentId: string; name: string }[] {
    return meeting.participants.map((item) => ({ agentId: item.agentId, name: this.agentName(item.agentId) }))
  }
}
