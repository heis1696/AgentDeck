// 用量与计时：成员任务的用量汇总、会议活动时长的记账与落盘。
// activeClocks 状态归本文件所有，其他分组经注入的窄依赖调用。
import type { AgentSessionRegistry } from '../agent-sessions'
import type { MeetingStore } from '../meeting-store'
import type { Meeting, MeetingUsageSummary } from '../../shared/meeting'
import type { Task } from '../../shared/types'
import type { ActiveClock, MeetingControllerOptions } from './types'

export interface UsageDeps {
  readonly store: MeetingStore
  readonly offices: AgentSessionRegistry
  readonly taskStore?: MeetingControllerOptions['taskStore']
  readonly save: (id: string, patch: Partial<Meeting>) => Meeting | null
  readonly now: () => number
}

export class Usage {
  /** 会议活动计时的记账点：调度器在跑时存在，退出即清 */
  private readonly activeClocks = new Map<string, ActiveClock>()

  constructor(private readonly deps: UsageDeps) {}

  /** 本体仅供同目录分组经窄依赖读写（drive/run 的登记与清理），不外泄到目录之外 */
  get clocks(): Pick<Map<string, ActiveClock>, 'set' | 'delete' | 'has'> {
    return this.activeClocks
  }

  ownedTasks(meeting: Meeting): Task[] {
    const { taskStore, offices } = this.deps
    if (taskStore) return taskStore.list().filter((task) => task.meetingId === meeting.id)
    return meeting.participants.flatMap((participant) => {
      const task = offices.get(participant.agentId, meeting.id)
      return task?.meetingId === meeting.id ? [task] : []
    })
  }

  computeUsage(meeting: Meeting): MeetingUsageSummary | undefined {
    const tasks = this.ownedTasks(meeting).filter((task) => task.meetingTaskRole !== 'container')
    if (!tasks.length) return meeting.usage
    let totalTokens = 0
    let costUsd = 0
    let tokensReported = true
    let costReported = true
    for (const task of tasks) {
      const usage = task.usage
      if (!usage) {
        tokensReported = false
        costReported = false
        continue
      }
      totalTokens += usage.totalTokens ?? 0
      costUsd += usage.costUsd ?? 0
      const hasTokens = usage.tokensReported !== undefined ? usage.tokensReported : (usage.totalTokens ?? 0) > 0
      const hasCost = usage.costReported !== undefined ? usage.costReported : (usage.costUsd ?? 0) > 0
      if (!hasTokens) tokensReported = false
      if (!hasCost) costReported = false
    }
    return { totalTokens, costUsd, tokensReported, costReported }
  }

  refreshUsage(id: string): MeetingUsageSummary | undefined {
    const meeting = this.deps.store.get(id)
    if (!meeting) return undefined
    const usage = this.computeUsage(meeting)
    if (usage && JSON.stringify(usage) !== JSON.stringify(meeting.usage)) {
      try {
        this.deps.save(id, { usage })
      } catch (error) {
        console.error('[Meeting] usage persistence failed', error)
      }
    }
    return usage
  }

  /** 把走过的时间记上账，返回累计值；落不落盘由调用方决定 */
  accrueActiveMs(id: string): number {
    const base = this.deps.store.get(id)?.activeMs ?? 0
    const clock = this.activeClocks.get(id)
    if (!clock) return base
    const current = this.deps.now()
    const delta = Math.max(0, current - clock.accountedAt)
    clock.accountedAt = current
    return base + delta
  }

  flushActiveMs(id: string, persist = false): number {
    const meeting = this.deps.store.get(id)
    const base = meeting?.activeMs ?? 0
    if (!this.activeClocks.has(id)) return base
    const next = this.accrueActiveMs(id)
    if (meeting && (persist || next > base)) {
      try {
        this.deps.save(id, { activeMs: next })
      } catch (error) {
        console.error('[Meeting] activeMs persistence failed', error)
      }
    }
    return next
  }
}
