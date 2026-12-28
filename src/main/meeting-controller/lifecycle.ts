// 启动、继续、暂停与调度生命周期：代次（epochs）、准入闸（admissionClosed）、运行登记（running/runs）、
// 用户操作串行化（resuming）与暂停请求（pauseRequested）都归本文件所有。
import { isRoomMeeting } from '../meeting-room-flow'
import type { MeetingStore } from '../meeting-store'
import type { Meeting } from '../../shared/meeting'
import type { Task } from '../../shared/types'
import type { MeetingRoomWaiting, MeetingSeat } from '../../shared/meeting-room'
import { fail, errorText, OTHER_ACTIVE, LEGACY_MEETING, STOP_FIRST, type ActiveClock, type ActiveMeetingRun, type Flight, type MeetingResult, type RunOptions } from './types'

export interface LifecycleDeps {
  readonly store: MeetingStore
  readonly now: () => number
  readonly save: (id: string, patch: Partial<Meeting>) => Meeting | null
  /** 后台释放复查的取消（release 所有） */
  readonly cancelReleaseRecheck: (id: string) => void
  /** 结束收尾表（stop 所有）：idle 等收尾完成 */
  readonly closing: Pick<Map<string, Promise<void>>, 'get'>
  /** 段执行（flow） */
  readonly run: (id: string, epoch: number, options: RunOptions) => Promise<MeetingResult>
  readonly stopAt: (id: string, waiting: MeetingRoomWaiting, lapsLeft: number, reason?: string) => MeetingResult
  readonly spokenThisSection: (meeting: Meeting) => Map<string, string>
  /** 停止收口（stop） */
  readonly settleStop: (id: string, meeting: Meeting, expectedEpoch: number, opts?: { skipClearWrite?: boolean; keepFlights?: boolean }) => Promise<MeetingResult & { leftover?: string[] }>
  /** 停下清理（stop）：drive 自然停在 waiting_user 时 */
  readonly releaseAfterStop: (meeting: Meeting, epoch: number) => Promise<string | undefined>
  /** 停止/删除进行中标记（stop 所有） */
  readonly stopping: Pick<Map<string, Promise<MeetingResult>>, 'has'>
  readonly deleting: Pick<Map<string, Promise<MeetingResult>>, 'has'>
  /** 活动计时记账点（usage 所有）：drive 退出时清理 */
  readonly activeClocks: Pick<Map<string, ActiveClock>, 'delete'>
  /** 在途发言（speech） */
  readonly flightOf: (id: string, agentId: string) => Flight | undefined
  readonly flightForTask: (taskId: string) => Flight | undefined
  /** 正在建会的 Issue（room 所有） */
  readonly creating: Pick<Set<string>, 'has'>
  /** 会议↔Issue 归属（queries） */
  readonly holdingIssue: (issueId: string) => Meeting | null
}

export class Lifecycle {
  readonly running = new Set<string>()
  readonly runs = new Map<string, ActiveMeetingRun>()
  /** 内存准入闸（P0-1）：停止/散会/删除一开始即同步关闸，不依赖落盘；仅确认退出且落盘或用户明确继续后才开闸 */
  readonly admissionClosed = new Set<string>()
  /** 内存权威执行代次（P1-4）：即便落盘失败也推进代次，保证旧回调与旧 pendingExits 绝不覆盖新停止账 */
  readonly epochs = new Map<string, number>()
  /** 串行化会改变调度的用户操作 */
  readonly resuming = new Set<string>()
  readonly pauseRequested = new Set<string>()

  constructor(private readonly deps: LifecycleDeps) {}

  currentEpoch(id: string): number {
    return Math.max(this.epochs.get(id) ?? 0, this.deps.store.get(id)?.executionEpoch ?? 0)
  }

  bumpEpoch(id: string): number {
    this.deps.cancelReleaseRecheck(id)
    const next = this.currentEpoch(id) + 1
    this.epochs.set(id, next)
    return next
  }

  isEpochCurrent(id: string, epoch: number): boolean {
    return this.currentEpoch(id) === epoch
  }

  releaseRun(id: string) {
    this.runs.get(id)?.release()
  }

  isRunActive(id: string, epoch: number): boolean {
    if (this.admissionClosed.has(id)) return false
    if (!this.isEpochCurrent(id, epoch)) return false
    const runState = this.runs.get(id)
    if (runState && (runState.released || runState.epoch !== epoch)) return false
    const meeting = this.deps.store.get(id)
    return !!meeting && meeting.status === 'active' && !meeting.stopState && !meeting.deleting
  }

  /* ================================================================ 启动、继续、暂停 */

  otherActive(id: string): boolean {
    return this.deps.store.list().some((item) => item.status === 'active' && item.id !== id)
  }

  isBusyStopping(id: string, meeting: Meeting): boolean {
    return !!meeting.deleting || meeting.stopState === 'stopping' || this.deps.stopping.has(id) || this.deps.deleting.has(id)
  }

  /** 等上一段调度与结束收尾彻底退出 */
  private async idle(id: string): Promise<void> {
    for (;;) {
      const pending = this.runs.get(id)?.done ?? this.deps.closing.get(id)
      if (!pending) return
      await pending
    }
  }

  async start(id: string): Promise<MeetingResult> {
    const meeting = this.deps.store.get(id)
    if (!meeting) return fail('会议不存在')
    if (!isRoomMeeting(meeting)) return fail(LEGACY_MEETING)
    if (this.admissionClosed.has(id) || meeting.stopState || this.isBusyStopping(id, meeting)) return fail(STOP_FIRST)
    if (this.running.has(id)) return { ok: true, meeting }
    if (meeting.status === 'draft' || meeting.status === 'failed') {
      if (this.otherActive(id)) return fail(OTHER_ACTIVE)
      this.deps.save(id, { status: 'active', stopReason: undefined, blockedReason: undefined, pauseRequested: undefined })
    } else if (meeting.status !== 'active') {
      return fail(`会议当前状态不可启动: ${meeting.status}`)
    }
    if (this.otherActive(id)) return fail(OTHER_ACTIVE)
    return this.drive(id)
  }

  launch(id: string, options?: RunOptions) {
    void this.drive(id, options).catch((error) => console.error('[Meeting] run failed', error))
  }

  private async drive(id: string, options: RunOptions = {}): Promise<MeetingResult> {
    const epoch = this.bumpEpoch(id)
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    let resolveRelease!: () => void
    const releasePromise = new Promise<void>((resolve) => { resolveRelease = resolve })
    const runState: ActiveMeetingRun = {
      epoch,
      done,
      finish,
      released: false,
      releasePromise,
      release: () => {
        runState.released = true
        resolveRelease()
      },
      wake: () => {},
      skips: new Map(),
      only: options.only
    }
    this.runs.set(id, runState)
    try {
      // epoch 提交也在清理边界内：登记了 runs 却没能真正启动时，finally 必须撤销登记，
      // 否则停止永远等不到 done——「会议调度尚未退出」永久拒停拒删（审码判官 P1 复现）
      try {
        this.deps.save(id, { executionEpoch: epoch })
      } catch (saveError) {
        // epoch 落盘失败时 active 已写盘却没有调度器——不回滚的话重启前没有任何按钮能救活这场会
        const current = this.deps.store.get(id)
        if (current && current.status === 'active' && !this.running.has(id)) {
          try {
            this.deps.save(id, {
              status: 'waiting_user',
              stopReason: 'failed',
              blockedReason: `启动落盘失败：${errorText(saveError)}`,
              ...(current.room ? { room: { ...current.room, waiting: 'trouble' } } : {})
            })
          } catch {}
        }
        throw saveError
      }
      this.running.add(id)
      const result = await this.deps.run(id, epoch, options)
      const latest = this.deps.store.get(id)
      const externallyStopping = this.deps.stopping.has(id) || this.deps.deleting.has(id) || this.admissionClosed.has(id)
      if (!externallyStopping && latest && this.isEpochCurrent(id, epoch) && latest.status === 'waiting_user') {
        const cleanup = await this.deps.releaseAfterStop(latest, epoch)
        if (cleanup) return { ok: false, error: cleanup, meeting: this.deps.store.get(id) ?? undefined }
      }
      return result
    } finally {
      this.running.delete(id)
      if (this.runs.get(id) === runState) this.runs.delete(id)
      this.deps.activeClocks.delete(id)
      // 暂停请求绑定调度代次：调度器退出后没人再消费它，跨代残留会让下一次「继续」
      // 秒退回 waiting_user（审码判官扫雷 P2：收束期间点暂停的泄漏路径）
      this.pauseRequested.delete(id)
      const after = this.deps.store.get(id)
      if (after?.pauseRequested && this.isEpochCurrent(id, epoch)) {
        try { this.deps.save(id, { pauseRequested: undefined }) } catch {}
      }
      finish()
    }
  }

  /** 停下时挂着失败确认：继续前先自动收口，收不了口才拦 */
  async ensureSettled(id: string): Promise<MeetingResult | null> {
    const meeting = this.deps.store.get(id)
    if (!meeting) return fail('会议不存在')
    if (meeting.stopState !== 'failed' && !this.admissionClosed.has(id)) return null
    if (this.otherActive(id)) return fail(OTHER_ACTIVE)
    const epoch = this.currentEpoch(id)
    const settled = await this.deps.settleStop(id, meeting, epoch, { keepFlights: true })
    if (!settled.ok) return settled
    // 收口期间用户可能已点了停止/删除：复核代次与状态后再继续，绝不把已取消/删除中的会议复活
    const after = this.deps.store.get(id)
    if (!after || after.status !== meeting.status || after.stopState || after.deleting
      || !this.isEpochCurrent(id, epoch) || this.deps.stopping.has(id) || this.deps.deleting.has(id)) {
      return { ok: false, error: '会议状态已变化，继续已让位', meeting: after ?? undefined }
    }
    return null
  }

  /** 串行化会改变调度的用户操作 */
  async locked(id: string, body: () => Promise<MeetingResult>): Promise<MeetingResult> {
    if (this.resuming.has(id)) return fail('上一个操作还在处理，稍等')
    this.resuming.add(id)
    try {
      if (this.deps.store.get(id)?.status !== 'active') await this.idle(id)
      return await body()
    } finally {
      this.resuming.delete(id)
    }
  }

  async resume(id: string): Promise<MeetingResult> {
    const meeting = this.deps.store.get(id)
    if (!meeting) return fail('会议不存在')
    if (!isRoomMeeting(meeting)) return fail(LEGACY_MEETING)
    if (meeting.status === 'active' && this.isPauseRequested(id)) return this.withdrawPause(id)
    if (meeting.status !== 'waiting_user') return fail('会议不在 waiting_user')
    if (this.isBusyStopping(id, meeting)) return fail(STOP_FIRST)
    let started = false
    const prepared = await this.locked(id, async () => {
      const blocked = await this.ensureSettled(id)
      if (blocked) return blocked
      const current = this.deps.store.get(id)
      if (!current || current.status !== 'waiting_user') return fail('会议状态已变化，继续已让位')
      const room = current.room!
      if (room.waiting !== 'paused' && room.waiting !== 'restarted' && room.waiting !== 'trouble') return fail('现在没有要接着做的事，请在会议里继续')
      if (this.otherActive(id)) return fail(OTHER_ACTIVE)
      // 这一段里已经说完的人（含不等了之后才到的）不重说
      const spoken = this.deps.spokenThisSection(current)
      const seats = room.seats.map((seat): MeetingSeat => {
        const turnId = spoken.get(seat.agentId)
        if (turnId && seat.state !== 'done') return { agentId: seat.agentId, state: 'done', turnId }
        const retry = seat.state === 'failed' || seat.state === 'stuck' || seat.state === 'speaking' || (room.waiting === 'trouble' && seat.state === 'skipped')
        if (!retry) return seat
        const flight = this.deps.flightOf(id, seat.agentId)
        if (flight) flight.skipped = false
        return { agentId: seat.agentId, state: 'waiting' as const }
      })
      this.deps.save(id, {
        status: 'active',
        stopReason: undefined,
        stopIntent: undefined,
        blockedReason: undefined,
        pauseRequested: undefined,
        room: { ...room, waiting: undefined, seats }
      })
      // 用户明确继续且 active 状态已落盘后开闸（P0-1）
      this.admissionClosed.delete(id)
      started = true
      return { ok: true }
    })
    return started ? this.drive(id) : prepared
  }

  pause(id: string): MeetingResult {
    const meeting = this.deps.store.get(id)
    if (!meeting || meeting.status !== 'active') return { ok: false, error: '会议不在 active' }
    if (this.admissionClosed.has(id) || meeting.stopState || this.isBusyStopping(id, meeting)) {
      return { ok: false, error: '会议正在停止或删除' }
    }
    this.pauseRequested.add(id)
    if (!this.running.has(id)) {
      this.deps.stopAt(id, 'paused', meeting.room?.lapsLeft ?? 0)
      this.pauseRequested.delete(id)
    } else {
      // 立即可见：在途成员继续说完当前这段，之后零新派发
      this.deps.save(id, { pauseRequested: true })
    }
    return { ok: true, meeting: this.deps.store.get(id) ?? meeting }
  }

  isPauseRequested(id: string): boolean {
    return this.pauseRequested.has(id) || !!this.deps.store.get(id)?.pauseRequested
  }

  /** 正在暂停时点继续：撤回暂停。在途的人照常说完，不重新派 */
  private withdrawPause(id: string): MeetingResult {
    const meeting = this.deps.store.get(id)!
    if (this.admissionClosed.has(id) || meeting.stopState || this.isBusyStopping(id, meeting)) return fail(STOP_FIRST)
    this.pauseRequested.delete(id)
    this.deps.save(id, { pauseRequested: undefined })
    this.runs.get(id)?.wake()
    return { ok: true, meeting: this.deps.store.get(id) ?? undefined }
  }

  /** 这个任务该不该按会议处理：会议内部任务永远是；Issue 原有任务只在会还管着它时是 */
  canRunTask(task: Task): boolean {
    if (task.meetingTaskRole === 'container') return false
    if (task.meetingId) {
      if (this.admissionClosed.has(task.meetingId)) return false
      const meeting = this.deps.store.get(task.meetingId)
      if (!meeting || meeting.deleting) return false
      if (meeting.status === 'active') return !meeting.stopState
      // 停下等用户时，只放行「不等了」之后仍在跑的那几位
      return meeting.status === 'waiting_user' && meeting.stopState !== 'stopping' && this.deps.flightForTask(task.id)?.meetingId === meeting.id
    }
    return !task.issueId || (!this.deps.holdingIssue(task.issueId) && !this.deps.creating.has(task.issueId))
  }
}
