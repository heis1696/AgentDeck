// 段执行调度：drive 之下的循环——run 段循环、runSection 并发等待、runSeat/performSeat 派发、
// 段的开启与收尾（startSection/finalizeSection）、停下结算（stopAt/promoteLate/settleTrouble/finishPartial）。
// 无可变状态；运行登记、准入闸、在途发言等状态归各自分组文件。
import { afterSection, adoptsFlight, createSeats, isParallelSection, rotateOrder, stepOf } from '../meeting-room-flow'
import { bumpDisputeLaps } from '../meeting-room-doc'
import type { MeetingStore } from '../meeting-store'
import type { Meeting, MeetingUsageSummary } from '../../shared/meeting'
import type { MeetingDoc, MeetingRoom, MeetingRoomWaiting, MeetingSeat, MeetingSection } from '../../shared/meeting-room'
import { errorText, type ActiveClock, type ActiveMeetingRun, type Flight, type MeetingResult, type RunOptions } from './types'

export interface FlowDeps {
  readonly store: MeetingStore
  readonly now: () => number
  /** 运行登记（lifecycle 所有） */
  readonly runs: Pick<Map<string, ActiveMeetingRun>, 'get'>
  /** 活动计时记账点（usage 所有）：run 的登记与退出清理 */
  readonly activeClocks: Pick<Map<string, ActiveClock>, 'set' | 'delete'>
  /** 结束收尾表（stop 所有）：run 开头等上一场收尾 */
  readonly closing: Pick<Map<string, Promise<void>>, 'get'>
  /** 内存准入闸（lifecycle 所有） */
  readonly admissionClosed: Pick<Set<string>, 'has'>
  /** 暂停请求（lifecycle 所有）：停下结算时清掉 */
  readonly pauseRequested: Pick<Set<string>, 'delete'>
  /** 迟到发言暂挂（speech 所有） */
  readonly pendingLate: Map<string, Set<string>>
  readonly isRunActive: (id: string, epoch: number) => boolean
  readonly isPauseRequested: (id: string) => boolean
  readonly replayUnapplied: (id: string) => string | undefined
  readonly flightOf: (id: string, agentId: string) => Flight | undefined
  readonly startFlight: (id: string, agentId: string) => Flight
  readonly setSeat: (id: string, agentId: string, patch: Partial<MeetingSeat>) => void
  readonly armStuck: (flight: Flight, delay?: number) => void
  readonly patchRoom: (id: string, patch: Partial<MeetingRoom>) => void
  readonly save: (id: string, patch: Partial<Meeting>) => Meeting | null
  readonly notifyTurns: (id: string) => unknown
  readonly syncDoc: (id: string, doc: MeetingDoc) => void
  readonly agentName: (agentId: string) => string
  readonly computeUsage: (meeting: Meeting) => MeetingUsageSummary | undefined
  readonly flushActiveMs: (id: string, persist?: boolean) => number
  readonly refreshUsage: (id: string) => MeetingUsageSummary | undefined
}

export class Flow {
  constructor(private readonly deps: FlowDeps) {}

  /* ================================================================ 段执行 */

  async run(id: string, epoch: number, options: RunOptions): Promise<MeetingResult> {
    this.deps.activeClocks.set(id, { accountedAt: this.deps.now() })
    try {
      await this.deps.closing.get(id)
      for (;;) {
        const outcome = await this.runSection(id, epoch, options.only)
        const meeting = this.deps.store.get(id)
        if (outcome === 'aborted' || !meeting || !this.deps.isRunActive(id, epoch)) return { ok: true, meeting: meeting ?? undefined }
        const room = meeting.room!
        // 发言已落盘但当时没写进文档的，停下或换段之前补上
        const failure = this.deps.replayUnapplied(id)
        if (outcome === 'paused') return this.stopAt(id, 'paused', room.lapsLeft)
        if (options.returnTo) return this.finishPartial(id, options.returnTo, failure)
        if (this.deps.isPauseRequested(id)) return this.stopAt(id, 'paused', room.lapsLeft)
        const current = this.deps.store.get(id)!.room!
        const settled = !failure && this.sectionSettled(current)
        if (settled) this.finalizeSection(id, current.section)
        const move = afterSection(current.section, current.lapsLeft, settled)
        if (move.type === 'wait') return this.stopAt(id, move.waiting, move.lapsLeft, failure)
        this.startSection(id, move.section, move.lapsLeft)
      }
    } catch (error) {
      const current = this.deps.store.get(id)
      if (!current || current.status !== 'active' || current.deleting || !this.deps.isRunActive(id, epoch) || this.deps.admissionClosed.has(id)) {
        if (current?.status === 'waiting_user') console.error('[Meeting] post-commit error ignored to preserve settled meeting status', error)
        return { ok: true, meeting: current ?? undefined }
      }
      console.error('[Meeting] section run failed', error)
      this.stopAt(id, 'trouble', current.room?.lapsLeft ?? 0, errorText(error))
      return { ok: false, error: errorText(error), meeting: this.deps.store.get(id) ?? undefined }
    } finally {
      this.deps.flushActiveMs(id, true)
      this.deps.refreshUsage(id)
      this.deps.activeClocks.delete(id)
    }
  }

  /**
   * 这一段算不算正常说完：有人说成，或者没有人失败（都是用户自己「不等了」的）。
   * 确认范围那一段必须真的拿到内容。
   */
  private sectionSettled(room: MeetingRoom): boolean {
    if (room.section.kind === 'scope') return !!room.scope
    return room.seats.some((seat) => seat.state === 'done') || !room.seats.some((seat) => seat.state === 'failed')
  }

  /** 当前这一段已经说完的人：agentId → 发言 */
  spokenThisSection(meeting: Meeting): Map<string, string> {
    return new Map(this.deps.store.turns(meeting.id)
      .filter((turn) => turn.purpose === 'speech' && turn.status === 'done' && turn.round === meeting.round)
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
      .map((turn) => [turn.agentId, turn.id]))
  }

  eligible(meeting: Meeting, agentId: string, only?: ReadonlySet<string>): boolean {
    if (only) return only.has(agentId)
    // 确认审什么：只由第一位成员去找
    return meeting.room!.section.kind !== 'scope' || agentId === meeting.participants[0].agentId
  }

  private async runSection(id: string, epoch: number, only?: Set<string>): Promise<'complete' | 'paused' | 'aborted'> {
    const run = this.deps.runs.get(id)!
    const waits = new Map<string, Promise<void>>()
    for (;;) {
      if (!this.deps.isRunActive(id, epoch)) return 'aborted'
      const meeting = this.deps.store.get(id)!
      const room = meeting.room!
      const pending = room.seats
        .filter((seat) => (seat.state === 'waiting' || seat.state === 'next') && !waits.has(seat.agentId) && this.eligible(meeting, seat.agentId, only))
        .map((seat) => seat.agentId)
      const paused = this.deps.isPauseRequested(id)
      if (!paused) {
        for (const agentId of pending) {
          if (!room.parallel && waits.size) break
          waits.set(agentId, this.runSeat(id, epoch, agentId).finally(() => { waits.delete(agentId) }))
        }
      }
      if (!waits.size) return paused && pending.length ? 'paused' : 'complete'
      if (!room.parallel) this.markNext(id, only)
      const woken = new Promise<void>((resolve) => { run.wake = resolve })
      await Promise.race([...waits.values(), woken, run.releasePromise])
    }
  }

  private markNext(id: string, only?: ReadonlySet<string>) {
    const meeting = this.deps.store.get(id)
    if (!meeting?.room) return
    let found = false
    let changed = false
    const seats = meeting.room.seats.map((seat) => {
      if (seat.state !== 'waiting' && seat.state !== 'next') return seat
      const state = !found && this.eligible(meeting, seat.agentId, only) ? 'next' as const : 'waiting' as const
      found ||= state === 'next'
      changed ||= state !== seat.state
      return { ...seat, state }
    })
    if (changed) this.deps.patchRoom(id, { seats })
  }

  private runSeat(id: string, epoch: number, agentId: string): Promise<void> {
    const run = this.deps.runs.get(id)!
    const token = { skipped: false }
    let resolveSkip!: () => void
    const skipped = new Promise<void>((resolve) => { resolveSkip = resolve })
    run.skips.set(agentId, () => { token.skipped = true; resolveSkip() })
    this.deps.setSeat(id, agentId, { state: 'speaking', turnId: undefined, error: undefined, doing: '正在想', lastActivityAt: this.deps.now() })
    const work = this.performSeat(id, epoch, agentId, token).catch((error) => {
      console.error('[Meeting] speech dispatch failed', error)
      if (!token.skipped && this.deps.isRunActive(id, epoch)) this.deps.setSeat(id, agentId, { state: 'failed', doing: undefined, error: errorText(error) })
    })
    return Promise.race([work, skipped, run.releasePromise])
  }

  private async performSeat(id: string, epoch: number, agentId: string, token: { skipped: boolean }): Promise<void> {
    const previous = this.deps.flightOf(id, agentId)
    if (previous) {
      const meeting = this.deps.store.get(id)!
      const section = meeting.room!.section
      // 同一段里的在途发言（不等了之后又要他说）直接认领，任何一种段都一样
      if ((previous.round === meeting.round && previous.kind === section.kind) || adoptsFlight(previous.kind, section.kind)) {
        // 轮到他时上一段还没返回：就等这一个结果，算作他这一段的发言
        this.adopt(meeting, previous)
        await previous.settled
        return
      }
      previous.skipped = false
      previous.section = section
      this.deps.setSeat(id, agentId, { turnId: previous.turnId, doing: previous.doing ?? '正在把上一段说完' })
      this.deps.armStuck(previous)
      await previous.settled
      if (token.skipped || !this.deps.isRunActive(id, epoch)) return
      if (this.deps.isPauseRequested(id)) {
        this.deps.setSeat(id, agentId, { state: 'waiting', turnId: undefined, doing: undefined })
        return
      }
      this.deps.setSeat(id, agentId, { state: 'speaking', turnId: undefined, doing: '正在想', lastActivityAt: this.deps.now() })
    }
    if (!this.deps.isRunActive(id, epoch)) return
    await this.deps.startFlight(id, agentId).settled
  }

  private adopt(meeting: Meeting, flight: Flight) {
    flight.skipped = false
    flight.round = meeting.round
    flight.section = meeting.room!.section
    const turn = this.deps.store.getTurn(meeting.id, flight.turnId)
    if (turn?.room) this.deps.store.updateTurn(meeting.id, turn.id, { round: meeting.round, room: { ...turn.room, section: flight.section, late: true } })
    this.deps.setSeat(meeting.id, flight.agentId, { turnId: flight.turnId, doing: flight.doing ?? '正在想' })
    this.deps.armStuck(flight)
    this.deps.notifyTurns(meeting.id)
  }

  lastSectionN(id: string, kind: 'lap' | 'final', current: MeetingSection): number {
    return this.deps.store.turns(id).reduce(
      (max, turn) => turn.room && !turn.room.late && turn.room.section.kind === kind ? Math.max(max, turn.room.section.n) : max,
      current.kind === kind ? current.n : 0
    )
  }

  startSection(id: string, section: MeetingSection, lapsLeft: number) {
    const meeting = this.deps.store.get(id)!
    const room = meeting.room!
    let order = meeting.participants.map((item) => item.agentId)
    if (section.kind === 'lap') order = rotateOrder(order, this.pendingAddressee(meeting))
    const round = meeting.round + 1
    this.deps.save(id, {
      status: 'active',
      round,
      stopReason: undefined,
      blockedReason: undefined,
      pauseRequested: undefined,
      room: { ...room, section, step: stepOf(section), waiting: undefined, lapsLeft, seats: createSeats(order), parallel: isParallelSection(section) }
    })
    const late = this.deps.pendingLate.get(id)
    if (late?.size) {
      for (const turnId of late) {
        const turn = this.deps.store.getTurn(id, turnId)
        if (turn?.room) this.deps.store.updateTurn(id, turnId, { room: { ...turn.room, section } })
      }
      this.deps.pendingLate.delete(id)
      this.deps.notifyTurns(id)
    }
  }

  /** 用户最近一次点名（上一段开始之后说的） */
  private pendingAddressee(meeting: Meeting): string | undefined {
    const turns = this.deps.store.turns(meeting.id)
    const speeches = turns.filter((turn) => turn.purpose === 'speech' && turn.round === meeting.round)
    const since = speeches.length ? Math.min(...speeches.map((turn) => turn.sequence ?? 0)) : 0
    return turns
      .filter((turn) => turn.purpose === 'chair' && turn.room?.addressedTo && (turn.sequence ?? 0) > since)
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
      .at(-1)?.room?.addressedTo
  }

  private finalizeSection(id: string, section: MeetingSection) {
    if (section.kind !== 'first' && section.kind !== 'lap') return
    const meeting = this.deps.store.get(id)
    const doc = this.deps.store.getDoc(id)
    if (!meeting || !doc) return
    const next = bumpDisputeLaps(doc, meeting.participants.map((item) => item.agentId), `section:${meeting.round}`)
    if (next === doc) return
    this.deps.store.saveDoc(next)
    this.deps.syncDoc(id, next)
  }

  stopAt(id: string, waiting: MeetingRoomWaiting, lapsLeft: number, reason?: string): MeetingResult {
    const current = this.deps.store.get(id)!
    const room = current.room!
    this.deps.pauseRequested.delete(id)
    const failures = room.seats.filter((seat) => seat.state === 'failed' && seat.error).map((seat) => `${this.deps.agentName(seat.agentId)}：${seat.error}`)
    const updated = this.deps.save(id, {
      status: 'waiting_user',
      stopReason: waiting === 'paused' ? 'user_pause' : waiting === 'trouble' ? 'failed' : undefined,
      blockedReason: waiting === 'paused' ? '用户请求暂停'
        : waiting === 'trouble' ? reason ?? (failures.join('；') || '这一段没有人说成')
          : undefined,
      pauseRequested: undefined,
      activeMs: this.deps.flushActiveMs(id, false),
      usage: this.deps.computeUsage(current),
      currentTurn: undefined,
      currentTurns: undefined,
      room: { ...room, waiting, lapsLeft, seats: room.seats.map((seat) => seat.state === 'next' ? { ...seat, state: 'waiting' } : seat) }
    })!
    // 停下之前迟到的已经到了
    if (this.promoteLate(id)) this.settleTrouble(id)
    return { ok: true, meeting: this.deps.store.get(id) ?? updated }
  }

  /**
   * 停下时，不等了的人如果本段的发言已经到了，座位改成说完。
   * 这一段还没走完（暂停、重启、出故障、等回答或确认）时，那条发言也归回这一段。
   */
  promoteLate(id: string): boolean {
    const meeting = this.deps.store.get(id)
    const room = meeting?.room
    if (!meeting || !room || meeting.status !== 'waiting_user') return false
    const spoken = this.spokenThisSection(meeting)
    const unfinished = room.waiting !== 'talk' && room.waiting !== 'decide'
    let promoted = false
    let relabeled = false
    const seats = room.seats.map((seat): MeetingSeat => {
      const turnId = spoken.get(seat.agentId)
      if (seat.state !== 'skipped' || !turnId) return seat
      promoted = true
      const turn = unfinished ? this.deps.store.getTurn(id, turnId) : null
      if (turn?.room?.late && (turn.room.section.kind !== room.section.kind || turn.room.section.n !== room.section.n)) {
        this.deps.store.updateTurn(id, turnId, { room: { ...turn.room, section: room.section } })
        this.deps.pendingLate.get(id)?.delete(turnId)
        relabeled = true
      }
      return { agentId: seat.agentId, state: 'done', turnId }
    })
    if (promoted) this.deps.patchRoom(id, { seats })
    if (relabeled) this.deps.notifyTurns(id)
    return promoted
  }

  /** 停在出故障时，已经没有要处理的失败（或有人说成了）且拿到了该拿的内容：转到这一段的正常停点 */
  settleTrouble(id: string) {
    const meeting = this.deps.store.get(id)
    const room = meeting?.room
    if (!meeting || !room || meeting.status !== 'waiting_user' || room.waiting !== 'trouble') return
    const open = room.seats.some((seat) => (seat.state === 'waiting' || seat.state === 'next' || seat.state === 'speaking' || seat.state === 'stuck')
      && this.eligible(meeting, seat.agentId))
    if (open || !this.sectionSettled(room)) return
    const move = afterSection(room.section, 1, true)
    if (move.type !== 'wait') return
    this.finalizeSection(id, room.section)
    this.deps.save(id, { stopReason: undefined, blockedReason: undefined, room: { ...this.deps.store.get(id)!.room!, waiting: move.waiting, lapsLeft: 0 } })
  }

  /** 停下时只补了一位：回到原来的停下状态 */
  private finishPartial(id: string, returnTo: MeetingRoomWaiting, failure?: string): MeetingResult {
    const meeting = this.deps.store.get(id)!
    const room = meeting.room!
    if (this.deps.isPauseRequested(id) || returnTo === 'paused' || returnTo === 'restarted') {
      return this.stopAt(id, this.deps.isPauseRequested(id) ? 'paused' : returnTo, room.lapsLeft)
    }
    if (failure || !this.sectionSettled(room)) return this.stopAt(id, 'trouble', room.lapsLeft, failure)
    if (returnTo !== 'trouble') return this.stopAt(id, returnTo, 0)
    this.finalizeSection(id, room.section)
    const move = afterSection(room.section, 1, true)
    return this.stopAt(id, move.type === 'wait' ? move.waiting : 'talk', 0)
  }
}
