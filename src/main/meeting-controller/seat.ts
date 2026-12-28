// 座位与动静：房间补丁、座位状态写入、卡住提示计时、运行事件只读观察口与广播节流。
// seatFlush 状态归本文件所有，其他分组经注入的窄依赖调用。
import type { MeetingStore } from '../meeting-store'
import { describeActivity } from '../meeting-room-flow'
import type { Meeting } from '../../shared/meeting'
import type { MeetingRoom, MeetingSeat } from '../../shared/meeting-room'
import type { Flight, SeatFlushMap } from './types'

export interface SeatDeps {
  readonly store: MeetingStore
  readonly now: () => number
  readonly quietMs: number
  readonly seatThrottleMs: number
  readonly save: (id: string, patch: Partial<Meeting>) => Meeting | null
  readonly accrueActiveMs: (id: string) => number
  readonly flightOf: (id: string, agentId: string) => Flight | undefined
  readonly flightForTask: (taskId: string) => Flight | undefined
  /** 在途发言的总数（原实现读 flights.size 做短路） */
  readonly flightCount: () => number
}

export class Seats {
  /** 「正在做什么」广播的节流登记 */
  private readonly seatFlush: SeatFlushMap = new Map()

  constructor(private readonly deps: SeatDeps) {}

  /** 本体仅供同目录分组经窄依赖清理（delete 时），不外泄到目录之外 */
  get flushes(): Pick<SeatFlushMap, 'delete'> {
    return this.seatFlush
  }

  /* ---------------- 座位与动静 ---------------- */

  patchRoom(id: string, patch: Partial<MeetingRoom>) {
    const room = this.deps.store.get(id)?.room
    if (!room) return
    try {
      this.deps.save(id, { room: { ...room, ...patch } })
    } catch (error) {
      console.error('[Meeting] room progress persistence failed', error)
    }
  }

  setSeat(id: string, agentId: string, patch: Partial<MeetingSeat>) {
    const room = this.deps.store.get(id)?.room
    if (!room) return
    const seats = room.seats.map((seat) => {
      if (seat.agentId !== agentId) return seat
      const next: Record<string, unknown> = { ...seat, ...patch }
      for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key]
      return next as unknown as MeetingSeat
    })
    this.patchRoom(id, { seats })
  }

  armStuck(flight: Flight, delay = this.deps.quietMs) {
    clearTimeout(flight.stuckTimer)
    if (delay === this.deps.quietMs) flight.lastActivityAt = this.deps.now()
    flight.stuckTimer = setTimeout(() => {
      if (flight.abort.signal.aborted || flight.skipped) return
      const idle = this.deps.now() - flight.lastActivityAt
      if (idle < this.deps.quietMs) {
        this.armStuck(flight, Math.max(1, this.deps.quietMs - idle))
        return
      }
      const seat = this.deps.store.get(flight.meetingId)?.room?.seats.find((item) => item.agentId === flight.agentId)
      if (seat?.state === 'speaking') this.setSeat(flight.meetingId, flight.agentId, { state: 'stuck' })
    }, Math.min(delay, 2_147_483_647))
    flight.stuckTimer.unref?.()
  }

  /** 运行事件的只读观察口：只更新「正在做什么」与动静时间，不影响任何执行 */
  observeTaskEvent(taskId: string, event: { kind: string; type?: string; data?: unknown }) {
    if (!this.deps.flightCount()) return
    const flight = this.deps.flightForTask(taskId)
    if (!flight) return
    flight.lastActivityAt = this.deps.now()
    flight.doing = describeActivity(event) ?? flight.doing
    if (flight.skipped) return
    const seat = this.deps.store.get(flight.meetingId)?.room?.seats.find((item) => item.agentId === flight.agentId)
    if (seat?.state === 'stuck') {
      this.setSeat(flight.meetingId, flight.agentId, { state: 'speaking', doing: flight.doing, lastActivityAt: flight.lastActivityAt })
      this.armStuck(flight)
    } else if (seat?.state === 'speaking') this.scheduleSeatFlush(flight.meetingId)
  }

  scheduleSeatFlush(id: string) {
    let entry = this.seatFlush.get(id)
    if (!entry) this.seatFlush.set(id, entry = { last: 0 })
    if (entry.timer) return
    const pending = entry
    pending.timer = setTimeout(() => {
      pending.timer = undefined
      pending.last = Date.now()
      // 用时跟着进展走：界面能看到在涨，应用被强杀也只丢最后一小段。和座位一起一次写完
      const activeMs = this.deps.accrueActiveMs(id)
      const meeting = this.deps.store.get(id)
      const room = meeting?.room
      if (!room) return
      let changed = false
      const seats = room.seats.map((seat) => {
        const flight = seat.state === 'speaking' ? this.deps.flightOf(id, seat.agentId) : undefined
        if (!flight) return seat
        changed = true
        return { ...seat, ...(flight.doing ? { doing: flight.doing } : {}), lastActivityAt: flight.lastActivityAt }
      })
      if (!changed && activeMs <= (meeting.activeMs ?? 0)) return
      try {
        this.deps.save(id, { activeMs, ...(changed ? { room: { ...room, seats } } : {}) })
      } catch (error) {
        console.error('[Meeting] room progress persistence failed', error)
      }
    }, Math.max(0, this.deps.seatThrottleMs - (Date.now() - pending.last)))
    pending.timer.unref?.()
  }
}
