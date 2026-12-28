// 停止与删除：成员执行的严格终止（stopExecutions）、运行退出等待（waitForRun）、
// 停下清理（releaseAfterStop）、在途停止收口（settleStop）与用户可见的 cancel/delete。
// closing、stopping、deleting 状态归本文件所有；后台释放复查在 release.ts。
import type { MeetingStore } from '../meeting-store'
import type { Meeting } from '../../shared/meeting'
import type { Task } from '../../shared/types'
import {
  TERMINAL_TASK,
  errorText,
  type ActiveMeetingRun,
  type Flight,
  type MeetingControllerOptions,
  type MeetingResult,
  type SeatFlushMap
} from './types'

export interface StopDeps {
  readonly store: MeetingStore
  readonly now: () => number
  readonly cancelTask?: MeetingControllerOptions['cancelTask']
  readonly releaseSession?: MeetingControllerOptions['releaseSession']
  readonly deleteTaskData?: MeetingControllerOptions['deleteTaskData']
  readonly deleteIssue?: MeetingControllerOptions['deleteIssue']
  readonly deleteMeetingComments?: MeetingControllerOptions['deleteMeetingComments']
  readonly stopTimeoutMs: number
  readonly save: (id: string, patch: Partial<Meeting>) => Meeting | null
  readonly ownedTasks: (meeting: Meeting) => Task[]
  readonly flightForTask: (taskId: string) => Flight | undefined
  readonly abortFlights: (id: string, agentId?: string) => void
  /** 后台释放复查（release 组） */
  readonly scheduleReleaseRecheck: (id: string, epoch: number, failedTasks: Task[], error: string | undefined, leftover: string[]) => void
  readonly releaseReturnedSessions: (tasks: Task[]) => Promise<{ ok: boolean; error?: string; leftover: string[]; failedTasks: Task[] }>
  readonly cancelReleaseRecheck: (id: string) => void
  /** 运行登记（lifecycle 所有）：waitForRun 等调度器退出 */
  readonly runs: Pick<Map<string, ActiveMeetingRun>, 'get'>
  /** 代次与登记（lifecycle 所有） */
  readonly bumpEpoch: (id: string) => number
  readonly currentEpoch: (id: string) => number
  readonly isEpochCurrent: (id: string, epoch: number) => boolean
  readonly releaseRun: (id: string) => void
  readonly admissionClosed: Pick<Set<string>, 'has' | 'add' | 'delete'>
  readonly pauseRequested: Pick<Set<string>, 'delete'>
  readonly epochs: Pick<Map<string, number>, 'delete'>
  /** 在途发言登记（speech 所有）：删除时一并清 */
  readonly flights: Pick<Map<string, Map<string, Flight>>, 'delete'>
  /** 座位广播节流（seat 所有）：删除时一并清 */
  readonly seatFlush: Pick<SeatFlushMap, 'delete'>
}

export class Stop {
  /** 结束会议后的执行收尾 */
  readonly closing = new Map<string, Promise<void>>()
  readonly stopping = new Map<string, Promise<MeetingResult>>()
  readonly deleting = new Map<string, Promise<MeetingResult>>()

  constructor(private readonly deps: StopDeps) {}

  async stopExecutions(
    meeting: Meeting,
    expectedEpoch: number,
    tasksOverride?: Task[]
  ): Promise<{ ok: boolean; error?: string; leftover: string[] }> {
    const writePendingExits = (pending: string[] | undefined) => {
      if (!this.deps.isEpochCurrent(meeting.id, expectedEpoch)) return
      if (!this.deps.store.get(meeting.id)) return
      try {
        this.deps.save(meeting.id, { pendingExits: pending?.length ? pending : undefined })
      } catch (error) {
        // P0-1：pendingExits 等展示字段落盘失败只记日志，绝不挡住真实终止
        console.error('[Meeting] pendingExits persistence failed', error)
      }
    }

    const tasks = tasksOverride ?? this.deps.ownedTasks(meeting).filter((task) => task.meetingTaskRole !== 'container')
    if (!tasks.length) {
      if (this.deps.store.get(meeting.id)?.pendingExits) writePendingExits(undefined)
      return { ok: true, leftover: [] }
    }
    if (!this.deps.cancelTask) return { ok: false, error: '会议缺少执行终止接口', leftover: tasks.map((t) => t.agentId ?? t.officeAgentId ?? t.id) }

    const agentOf = (task: Task) => task.agentId ?? task.officeAgentId ?? task.id
    const remainingByAgent = new Map<string, number>()
    const pendingOrder: string[] = []
    for (const task of tasks) {
      const key = agentOf(task)
      if (!remainingByAgent.has(key)) pendingOrder.push(key)
      remainingByAgent.set(key, (remainingByAgent.get(key) ?? 0) + 1)
    }
    const failedAgents = new Set<string>()
    const currentPending = () => pendingOrder.filter((agentId) => (remainingByAgent.get(agentId) ?? 0) > 0 || failedAgents.has(agentId))
    writePendingExits(currentPending())

    const results = await Promise.all(tasks.map(async (task) => {
      const key = agentOf(task)
      let res: { ok: boolean; error?: string }
      try {
        res = await this.deps.cancelTask!(task.id)
      } catch (error) {
        res = { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      if (res.ok) {
        remainingByAgent.set(key, Math.max(0, (remainingByAgent.get(key) ?? 1) - 1))
        if ((remainingByAgent.get(key) ?? 0) === 0 && !failedAgents.has(key)) {
          const nextPending = currentPending()
          writePendingExits(nextPending.length ? nextPending : undefined)
        }
      } else {
        failedAgents.add(key)
      }
      return { task, res }
    }))

    const errors = results.flatMap(({ task, res }) => res.ok ? [] : [`${task.id}: ${res.error ?? '执行终止未确认'}`])
    const leftover = currentPending()
    writePendingExits(leftover.length ? leftover : undefined)
    return errors.length ? { ok: false, error: errors.join('；'), leftover } : { ok: true, leftover: [] }
  }

  private waitForRun(id: string): Promise<boolean> {
    const running = this.deps.runs.get(id)
    if (!running) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), this.deps.stopTimeoutMs)
      void running.done.then(() => { clearTimeout(timer); resolve(true) })
    })
  }

  /**
   * P1-1 + P0-2：停下等用户时，已返回成员走保活释放（detach + parkRetiredSession）；
   * 仍非终态的任务或未接线 releaseSession 的调用方走严格终止。「不等了」仍在途的执行两者都不碰。
   * 返回错误文案表示清理受阻。
   */
  async releaseAfterStop(meeting: Meeting, epoch: number): Promise<string | undefined> {
    const id = meeting.id
    const owned = this.deps.ownedTasks(meeting).filter((task) => task.meetingTaskRole !== 'container' && !this.deps.flightForTask(task.id))
    const unreturned: Task[] = []
    const returned: Task[] = []
    for (const task of owned) {
      const notReturned = !this.deps.releaseSession || !TERMINAL_TASK.has(task.status) || task.meetingTaskRole !== 'member'
      if (notReturned) unreturned.push(task)
      else returned.push(task)
    }
    const [stopped, released] = await Promise.all([
      this.stopExecutions(meeting, epoch, unreturned),
      this.deps.releaseReturnedSessions(returned)
    ])
    if (stopped.ok && released.ok) return undefined
    // 全部发言已经返回且仅会话保活释放失败时，不立刻判停止受阻，转入后台有界复查
    if (unreturned.length === 0 && stopped.ok && !released.ok && released.failedTasks.length > 0) {
      if (this.deps.isEpochCurrent(id, epoch)) this.deps.scheduleReleaseRecheck(id, epoch, released.failedTasks, released.error, released.leftover)
      return undefined
    }
    const combinedError = [stopped.error, released.error].filter(Boolean).join('；')
    const combinedLeftover = [...new Set([...stopped.leftover, ...released.leftover])]
    const current = this.deps.store.get(id)
    if (current && current.status !== 'cancelled' && this.deps.isEpochCurrent(id, epoch)) {
      try {
        this.deps.save(id, { stopState: 'failed', blockedReason: combinedError, pendingExits: combinedLeftover.length ? combinedLeftover : undefined })
      } catch (saveErr) {
        console.error('[Meeting] natural waiting_user cleanup failure persistence failed', saveErr)
      }
    }
    return combinedError
  }

  /* ================================================================ 停止、删除、恢复 */

  /**
   * 收口在途停止（P0-1 + P0-2 + P1-4）：
   * - 「调度器退出」（waitForRun）与「成员退出确认」（stopExecutions）并行推进并分开结算；
   * - 调度器退出后复查一次 ownedTasks，确保竞态窗口内新建的成员任务也被终止；
   * - 全部落盘均校验 expectedEpoch 且容错，绝不让旧回调覆盖新停止账。
   */
  async settleStop(
    id: string,
    meeting: Meeting,
    expectedEpoch: number,
    opts?: { skipClearWrite?: boolean; keepFlights?: boolean }
  ): Promise<MeetingResult & { leftover?: string[] }> {
    // keepFlights：继续前的收口不碰「不等了」之后仍在跑的那几位；停止和删除不带这个开关
    const doomed = (task: Task) => task.meetingTaskRole !== 'container' && !(opts?.keepFlights && this.deps.flightForTask(task.id))
    const firstBatchTasks = this.deps.ownedTasks(meeting).filter(doomed)
    const seenTaskIds = new Set(firstBatchTasks.map((t) => t.id))
    const [firstStopped, finished] = await Promise.all([
      this.stopExecutions(meeting, expectedEpoch, firstBatchTasks),
      this.waitForRun(id)
    ])
    let stopped = firstStopped
    const latestMeeting = this.deps.store.get(id) ?? meeting
    const lateTasks = this.deps.ownedTasks(latestMeeting).filter((task) => doomed(task) && !seenTaskIds.has(task.id))
    if (lateTasks.length > 0) {
      const lateStopped = await this.stopExecutions(latestMeeting, expectedEpoch, lateTasks)
      stopped = {
        ok: firstStopped.ok && lateStopped.ok,
        error: [firstStopped.error, lateStopped.error].filter(Boolean).join('；') || undefined,
        leftover: [...new Set([...firstStopped.leftover, ...lateStopped.leftover])]
      }
    }
    if (!this.deps.isEpochCurrent(id, expectedEpoch)) {
      return { ok: false, error: '会议状态已变化', meeting: this.deps.store.get(id) ?? undefined }
    }
    if (!stopped.ok || !finished) {
      const parts: string[] = []
      if (stopped.error) parts.push(stopped.error)
      if (!finished) parts.push('会议调度尚未退出，请重试停止')
      const error = parts.join('；') || '会议停止未确认'
      if (!opts?.skipClearWrite) {
        try {
          this.deps.save(id, {
            stopState: 'failed',
            blockedReason: error,
            pendingExits: stopped.leftover.length ? stopped.leftover : undefined
          })
        } catch (saveErr) {
          console.error('[Meeting] settleStop failed-state persistence error', saveErr)
        }
      }
      return { ok: false, error, leftover: stopped.leftover, meeting: this.deps.store.get(id) ?? undefined }
    }
    if (opts?.skipClearWrite) {
      return { ok: true, leftover: [], meeting: this.deps.store.get(id) ?? undefined }
    }
    try {
      // 收口成功即同步清残留停止意图并重开准入闸（非删除中）；落盘失败则保持闸关，可重试收口
      const updated = this.deps.save(id, { stopState: undefined, stopIntent: undefined, pendingExits: undefined, blockedReason: '会议执行已停止' })
      if (!this.deleting.has(id) && !updated?.deleting) this.deps.admissionClosed.delete(id)
      return { ok: true, leftover: [], meeting: updated ?? undefined }
    } catch (saveErr) {
      const msg = saveErr instanceof Error ? saveErr.message : String(saveErr)
      console.error('[Meeting] settleStop clear persistence error', saveErr)
      return { ok: false, error: `成员执行已终止，但停止状态落盘失败（请重试）：${msg}`, leftover: [], meeting: this.deps.store.get(id) ?? undefined }
    }
  }

  async cancel(id: string): Promise<MeetingResult> {
    const pending = this.stopping.get(id)
    if (pending) return pending
    const meeting = this.deps.store.get(id)
    if (!meeting) return { ok: false, error: '会议不存在' }

    // P0-1：不依赖任何落盘——先同步关内存准入闸、推进代次、触发释放信号
    this.deps.admissionClosed.add(id)
    const cancelEpoch = this.deps.bumpEpoch(id)
    this.deps.releaseRun(id)
    this.deps.abortFlights(id)
    this.deps.pauseRequested.delete(id)
    const targetStatus = meeting.status === 'concluded' ? 'concluded' : 'cancelled'
    const room = meeting.room && targetStatus === 'cancelled'
      ? {
          ...meeting.room,
          waiting: undefined,
          lapsLeft: 0,
          seats: meeting.room.seats.map((seat) => seat.state === 'speaking' || seat.state === 'stuck' || seat.state === 'next'
            ? { agentId: seat.agentId, state: 'waiting' as const }
            : seat)
        }
      : meeting.room
    const roomPatch = room ? { room } : {}

    try {
      this.deps.save(id, {
        status: targetStatus,
        executionEpoch: cancelEpoch,
        stopState: 'stopping',
        stopIntent: 'cancel',
        pauseRequested: undefined,
        stopReason: undefined,
        blockedReason: '正在停止会议执行',
        currentTurn: undefined,
        currentTurns: undefined,
        ...roomPatch
      })
    } catch (error) {
      console.error('[Meeting] initial cancel state persistence failed; proceeding with member termination', error)
    }

    const stopping = (async (): Promise<MeetingResult> => {
      const res = await this.settleStop(id, meeting, cancelEpoch, { skipClearWrite: true })
      if (!this.deps.isEpochCurrent(id, cancelEpoch)) {
        return { ok: false, error: '会议状态已变化', meeting: this.deps.store.get(id) ?? undefined }
      }
      if (!res.ok) {
        try {
          this.deps.save(id, {
            status: targetStatus,
            executionEpoch: cancelEpoch,
            stopState: 'failed',
            stopIntent: 'cancel',
            blockedReason: res.error,
            pendingExits: res.leftover?.length ? res.leftover : undefined,
            pauseRequested: undefined,
            currentTurn: undefined,
            currentTurns: undefined
          })
        } catch (saveErr) {
          console.error('[Meeting] failed cancel state persistence error', saveErr)
        }
        return { ok: false, error: res.error, meeting: this.deps.store.get(id) ?? undefined }
      }
      // 成员退出与调度器退出均已确认 → 落盘权威停止状态（初写失败时此处即为重试写入）
      try {
        const committed = this.deps.save(id, {
          status: targetStatus,
          executionEpoch: cancelEpoch,
          stopState: undefined,
          stopIntent: undefined,
          pendingExits: undefined,
          pauseRequested: undefined,
          stopReason: undefined,
          currentTurn: undefined,
          currentTurns: undefined,
          blockedReason: '会议执行已停止',
          ...roomPatch
        })
        if (!this.deleting.has(id) && !committed?.deleting) {
          this.deps.admissionClosed.delete(id)
        }
        return { ok: true, meeting: committed ?? undefined }
      } catch (saveErr) {
        const msg = errorText(saveErr)
        console.error('[Meeting] authoritative cancel state persistence failed; keeping admission closed', saveErr)
        // P0-1：绝不报成功，内存闸保持关闭，再次点击停止可继续收口
        return { ok: false, error: `成员执行已终止，但停止状态落盘失败（可重试停止）：${msg}`, meeting: this.deps.store.get(id) ?? undefined }
      }
    })()
    this.stopping.set(id, stopping)
    try { return await stopping }
    finally { if (this.stopping.get(id) === stopping) this.stopping.delete(id) }
  }

  async delete(id: string): Promise<MeetingResult> {
    const pending = this.deleting.get(id)
    if (pending) return pending
    const meeting = this.deps.store.get(id)
    if (!meeting) return { ok: true }

    // P0-1：删除一开始即同步关内存准入闸并释放调度器，不依赖落盘
    this.deps.admissionClosed.add(id)
    this.deps.releaseRun(id)
    this.deps.abortFlights(id)
    try {
      this.deps.save(id, { deleting: true, deleteFailed: undefined })
    } catch (error) {
      console.error('[Meeting] initial delete marker persistence failed; proceeding with member termination', error)
    }

    let runDelete!: () => Promise<MeetingResult>
    const deleting = new Promise<MeetingResult>((resolve) => {
      runDelete = async () => {
        const attempt = async (): Promise<MeetingResult> => {
          try {
            const stopped = await this.cancel(id)
            if (!stopped.ok) return stopped
            const liveMeeting = this.deps.store.get(id) ?? meeting
            const tasks = this.deps.ownedTasks(liveMeeting)
            if (tasks.length && !this.deps.deleteTaskData) return { ok: false, error: '会议缺少任务清理接口' }
            const cleaned = await this.deps.deleteTaskData?.(liveMeeting, tasks)
            if (cleaned && !cleaned.ok) return { ok: false, error: cleaned.error, meeting: this.deps.store.get(id) ?? undefined }
            this.deps.deleteMeetingComments?.(id)
            if (liveMeeting.ownsIssue) {
              if (!this.deps.deleteIssue) return { ok: false, error: '会议缺少 Issue 清理接口' }
              this.deps.deleteIssue(liveMeeting.issueId)
            }
            if (this.deps.store.delete(id)) {
              this.deps.cancelReleaseRecheck(id)
              this.deps.admissionClosed.delete(id)
              this.deps.epochs.delete(id)
              this.deps.flights.delete(id)
              this.deps.seatFlush.delete(id)
              return { ok: true }
            }
            return { ok: false, error: '会议删除失败' }
          } catch (error) {
            const message = errorText(error)
            try { this.deps.save(id, { blockedReason: `会议删除未完成：${message}` }) } catch {}
            return { ok: false, error: message, meeting: this.deps.store.get(id) ?? undefined }
          }
        }
        const result = await attempt()
        if (!result.ok && this.deps.store.get(id)) {
          // deleting 保留（它是重启恢复续删的依据），失败改标 deleteFailed：UI 据此放开
          // 停止/删除按钮——否则本会话内无重试入口，只能等重启（审码判官扫雷 P0）
          try { this.deps.save(id, { deleting: true, deleteFailed: true }) } catch { /* 连落盘都失败时交给重启恢复 */ }
        }
        resolve(result)
        return result
      }
    })
    this.deleting.set(id, deleting)
    void runDelete()
    try { return await deleting }
    finally { if (this.deleting.get(id) === deleting) this.deleting.delete(id) }
  }
}
