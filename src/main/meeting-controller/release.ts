// 会话保活释放：自然进入 waiting_user 时对已返回成员 detach + parkRetiredSession，
// 释放失败转入后台有界复查；调度器退出后才返回的成员单独释放。
// releaseRechecks 状态归本文件所有，其他分组经注入的窄依赖取消或查询。
import type { MeetingStore } from '../meeting-store'
import type { Meeting } from '../../shared/meeting'
import type { Task } from '../../shared/types'
import { TERMINAL_TASK, type MeetingControllerOptions, type MeetingResult, type ReleaseRecheckEntry } from './types'

export interface ReleaseDeps {
  readonly store: MeetingStore
  readonly now: () => number
  readonly releaseSession?: MeetingControllerOptions['releaseSession']
  readonly releaseRecheckTimeoutMs: number
  readonly releaseRecheckIntervalMs: number
  readonly save: (id: string, patch: Partial<Meeting>) => Meeting | null
  /** 严格终止（stop 组）：迟到成员里仍非终态的那部分 */
  readonly stopExecutions: (meeting: Meeting, expectedEpoch: number, tasksOverride?: Task[]) => Promise<{ ok: boolean; error?: string; leftover: string[] }>
  readonly ownedTasks: (meeting: Meeting) => Task[]
  readonly currentEpoch: (id: string) => number
  readonly isEpochCurrent: (id: string, epoch: number) => boolean
  readonly admissionClosed: Pick<Set<string>, 'has'>
  readonly running: Pick<Set<string>, 'has'>
  readonly resuming: Pick<Set<string>, 'has'>
  /** 停止/删除进行中标记（stop 所有） */
  readonly stopping: Pick<Map<string, Promise<MeetingResult>>, 'has'>
  readonly deleting: Pick<Map<string, Promise<MeetingResult>>, 'has'>
}

export class Release {
  /** 自然进入 waiting_user 且全员已返回时，会话释放超时后的后台有界复查句柄（绑定代次，换代立即取消） */
  readonly releaseRechecks = new Map<string, ReleaseRecheckEntry>()

  constructor(private readonly deps: ReleaseDeps) {}

  cancelReleaseRecheck(id: string) {
    const active = this.releaseRechecks.get(id)
    if (!active) return
    this.releaseRechecks.delete(id)
    active.cancel()
  }

  /** P1-1：自然进入 waiting_user 时，对已返回成员走保活释放（detach + parkRetiredSession），不销毁远端会话 */
  async releaseReturnedSessions(tasks: Task[]): Promise<{ ok: boolean; error?: string; leftover: string[]; failedTasks: Task[] }> {
    if (!tasks.length || !this.deps.releaseSession) return { ok: true, leftover: [], failedTasks: [] }
    const results = await Promise.all(tasks.map(async (task) => {
      let res: { ok: boolean; error?: string }
      try {
        res = await this.deps.releaseSession!(task.id)
      } catch (error) {
        res = { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      return { task, res }
    }))
    const errors: string[] = []
    const leftover: string[] = []
    const failedTasks: Task[] = []
    for (const { task, res } of results) {
      if (!res.ok) {
        errors.push(`${task.id}: ${res.error ?? '会话断开未确认'}`)
        leftover.push(task.agentId ?? task.officeAgentId ?? task.id)
        failedTasks.push(task)
      }
    }
    return errors.length
      ? { ok: false, error: errors.join('；'), leftover, failedTasks }
      : { ok: true, leftover: [], failedTasks: [] }
  }

  /**
   * 自然进入 waiting_user 且全部发言已返回时，释放失败（如 Windows 上 ZCode taskkill /T 较慢触发 2s 超时）
   * 不立刻判为停止受阻：在后台有界复查（默认总计约 15 秒），确认进程退出就安静收尾，到期仍未退出再标 stopState='failed'。
   * 复查全程校验执行代次与状态，用户点继续/散会/停止/裁定结案时由 bumpEpoch 立即取消，绝不互相覆盖。
   */
  scheduleReleaseRecheck(
    id: string,
    epoch: number,
    initialFailedTasks: Task[],
    initialError: string | undefined,
    initialLeftover: string[]
  ) {
    this.cancelReleaseRecheck(id)
    if (!initialFailedTasks.length || !this.deps.releaseSession) return
    let cancelled = false
    let wakeTimer: ReturnType<typeof setTimeout> | undefined
    let wakeResolve: (() => void) | undefined
    const cancel = () => {
      cancelled = true
      if (wakeTimer !== undefined) {
        clearTimeout(wakeTimer)
        wakeTimer = undefined
      }
      const r = wakeResolve
      wakeResolve = undefined
      r?.()
    }
    const entry = { epoch, cancel }
    this.releaseRechecks.set(id, entry)

    const waitBounded = (ms: number): Promise<void> => new Promise((resolve) => {
      if (cancelled || ms <= 0) {
        resolve()
        return
      }
      wakeResolve = resolve
      wakeTimer = setTimeout(() => {
        wakeTimer = undefined
        const r = wakeResolve
        wakeResolve = undefined
        r?.()
      }, ms)
      wakeTimer.unref?.()
    })

    const isStillValid = (): boolean => {
      if (cancelled) return false
      if (this.releaseRechecks.get(id) !== entry) return false
      if (!this.deps.isEpochCurrent(id, epoch)) return false
      if (this.deps.admissionClosed.has(id) || this.deps.running.has(id) || this.deps.stopping.has(id)
        || this.deps.deleting.has(id) || this.deps.resuming.has(id)) {
        return false
      }
      const cur = this.deps.store.get(id)
      return !!cur && cur.status === 'waiting_user' && !cur.stopState && !cur.deleting
    }

    void (async () => {
      try {
        // 让 start() 的 finally 先完成 running.delete(id)，保证复查首拍与边界超时判断均看到准确运行态
        await Promise.resolve()
        const deadline = this.deps.now() + Math.max(0, this.deps.releaseRecheckTimeoutMs)
        let pendingTasks = [...initialFailedTasks]
        let lastError = initialError ?? '会话断开未确认'
        let lastLeftover = [...initialLeftover]

        while (pendingTasks.length > 0) {
          const remaining = deadline - this.deps.now()
          if (remaining <= 0) break
          const delay = Math.min(Math.max(1, this.deps.releaseRecheckIntervalMs), remaining)
          await waitBounded(delay)
          if (!isStillValid()) return

          const res = await this.releaseReturnedSessions(pendingTasks)
          if (!isStillValid()) return
          if (res.ok || res.failedTasks.length === 0) return

          pendingTasks = res.failedTasks
          lastError = res.error ?? lastError
          lastLeftover = res.leftover
        }

        if (pendingTasks.length > 0 && isStillValid()) {
          try {
            this.deps.save(id, {
              stopState: 'failed',
              blockedReason: lastError,
              pendingExits: lastLeftover.length ? lastLeftover : undefined
            })
          } catch (saveErr) {
            console.error('[Meeting] background release recheck failure persistence failed', saveErr)
          }
        }
      } catch (err) {
        console.error('[Meeting] background release recheck error', err)
      } finally {
        if (this.releaseRechecks.get(id) === entry) {
          this.releaseRechecks.delete(id)
        }
      }
    })()
  }

  /** 调度器已退出后才返回的成员：单独释放他的会话 */
  async releaseLate(id: string, flight: { taskId?: string }): Promise<void> {
    const meeting = this.deps.store.get(id)
    if (!meeting) return
    const epoch = this.deps.currentEpoch(id)
    const tasks = this.deps.ownedTasks(meeting).filter((task) => task.id === flight.taskId || (task.meetingTaskRole === 'investigation' && task.parentTaskId === flight.taskId))
    if (!tasks.length) return
    try {
      const returned = tasks.filter((task) => this.deps.releaseSession && task.meetingTaskRole === 'member' && TERMINAL_TASK.has(task.status))
      const others = tasks.filter((task) => !returned.includes(task))
      if (others.length) await this.deps.stopExecutions(meeting, epoch, others)
      const released = await this.releaseReturnedSessions(returned)
      if (!released.ok && this.deps.isEpochCurrent(id, epoch) && !this.deps.running.has(id)) {
        this.scheduleReleaseRecheck(id, epoch, released.failedTasks, released.error, released.leftover)
      }
    } catch (error) {
      console.error('[Meeting] late session release failed', error)
    }
  }
}
