// 在途发言的调度与发布：Flight 生命周期（登记、认领、中止）、自动重试的 runFlight、
// 发言落盘 publish、操作写进文档 applyTurn、补写与重建，以及结算回调 onFlightSettled。
// flights、pendingLate 状态归本文件所有，其他分组经注入的窄依赖访问。
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { publicVersion } from '../meeting-context'
import {
  isRepeatedSpeech,
  phaseOf,
  plainError,
  resolveReplyTo,
  sectionKindOfPhase,
  speechGist,
  upcomingSection
} from '../meeting-room-flow'
import { applyMemberOps, parseSpeechData } from '../meeting-room-doc'
import type { AgentSessionRegistry } from '../agent-sessions'
import type { MeetingStore } from '../meeting-store'
import type { AgentLike } from '../collab-types'
import type { Meeting, MeetingUsageSummary } from '../../shared/meeting'
import { splitMeetingSpeech, type MeetingDoc, type MeetingRoom, type MeetingSeat, type MeetingSection, type MeetingSpeechChange } from '../../shared/meeting-room'
import { DeferredDispatch, errorText, visibleSpeech, type ActiveMeetingRun, type Flight, type FlightResult, type MeetingControllerOptions, type PreparedSpeech, type RoomDelivery } from './types'
import { invoke, speechBuilder, type SpeechIoDeps } from './speech-io'

export interface SpeechDeps {
  readonly store: MeetingStore
  readonly offices: AgentSessionRegistry
  readonly getAgents: () => AgentLike[]
  readonly taskStore?: MeetingControllerOptions['taskStore']
  readonly cancelTask?: MeetingControllerOptions['cancelTask']
  readonly resolveTransport?: MeetingControllerOptions['resolveTransport']
  readonly now: () => number
  /** 内存准入闸（lifecycle 所有） */
  readonly admissionClosed: Pick<Set<string>, 'has'>
  readonly isPauseRequested: (id: string) => boolean
  /** 运行登记（lifecycle 所有）：结算回调里等调度器退出、唤醒等待 */
  readonly runs: Pick<Map<string, ActiveMeetingRun>, 'get' | 'has'>
  readonly setSeat: (id: string, agentId: string, patch: Partial<MeetingSeat>) => void
  readonly armStuck: (flight: Flight, delay?: number) => void
  readonly patchRoom: (id: string, patch: Partial<MeetingRoom>) => void
  readonly save: (id: string, patch: Partial<Meeting>) => Meeting | null
  readonly notifyTurns: (id: string) => Meeting | null
  readonly mirrorTurn: (meeting: Meeting, turnId: string) => void
  readonly refreshUsage: (id: string) => MeetingUsageSummary | undefined
  readonly flushActiveMs: (id: string, persist?: boolean) => number
  readonly agentName: (agentId: string) => string
  readonly memberNames: (meeting: Meeting) => { agentId: string; name: string }[]
  readonly syncDoc: (id: string, doc: MeetingDoc) => void
  readonly promoteLate: (id: string) => boolean
  readonly settleTrouble: (id: string) => void
  readonly lastSectionN: (id: string, kind: 'lap' | 'final', current: MeetingSection) => number
  /** 调度器退出后迟到的成员单独释放（release.ts 所有） */
  readonly releaseLate: (id: string, flight: Flight) => Promise<void>
}

export class Speech {
  /** 每场会议在途的成员发言 */
  readonly flights = new Map<string, Map<string, Flight>>()
  /** 归到「即将开始的那一段」的迟到发言，真正开段时改挂 */
  readonly pendingLate = new Map<string, Set<string>>()

  private readonly io: SpeechIoDeps

  constructor(private readonly deps: SpeechDeps) {
    this.io = {
      store: deps.store,
      offices: deps.offices,
      getAgents: deps.getAgents,
      // 可选回调在调用时读取，不在构造时定死
      get taskStore() { return deps.taskStore },
      get cancelTask() { return deps.cancelTask },
      get resolveTransport() { return deps.resolveTransport },
      now: deps.now,
      flightAlive: (flight) => this.flightAlive(flight),
      isPauseRequested: deps.isPauseRequested,
      agentName: deps.agentName,
      updateParticipantSessionTask: (meetingId, agentId, sessionTaskId) => this.updateParticipantSessionTask(meetingId, agentId, sessionTaskId),
      notifyTurns: (id) => deps.notifyTurns(id)
    }
  }

  /* ================================================================ 在途发言 */

  flightOf(id: string, agentId: string): Flight | undefined {
    return this.flights.get(id)?.get(agentId)
  }

  /** 这个任务是否属于某位仍在途（多半已被「不等了」）的成员执行 */
  flightForTask(taskId: string): Flight | undefined {
    for (const members of this.flights.values()) {
      for (const flight of members.values()) if (flight.taskId === taskId) return flight
    }
    let task = this.deps.taskStore?.get(taskId)
    const members = task?.meetingId ? this.flights.get(task.meetingId) : undefined
    for (let depth = 0; members && task && depth < 16; depth++) {
      if (task.officeAgentId) return members.get(task.officeAgentId)
      task = task.parentTaskId ? this.deps.taskStore!.get(task.parentTaskId) : undefined
    }
    return undefined
  }

  abortFlights(id: string, agentId?: string) {
    for (const flight of this.flights.get(id)?.values() ?? []) {
      if (agentId && flight.agentId !== agentId) continue
      clearTimeout(flight.stuckTimer)
      flight.abort.abort()
      this.flights.get(id)!.delete(flight.agentId)
    }
    if (!agentId) this.pendingLate.delete(id)
  }

  flightAlive(flight: Flight): boolean {
    if (flight.abort.signal.aborted || this.deps.admissionClosed.has(flight.meetingId)) return false
    const meeting = this.deps.store.get(flight.meetingId)
    return !!meeting && !meeting.deleting && meeting.stopState !== 'stopping'
      && (meeting.status === 'active' || meeting.status === 'waiting_user')
  }

  startFlight(id: string, agentId: string): Flight {
    const meeting = this.deps.store.get(id)!
    const section = meeting.room!.section
    const flight: Flight = {
      meetingId: id,
      agentId,
      kind: section.kind,
      section,
      round: meeting.round,
      skipped: false,
      late: false,
      turnId: '',
      abort: new AbortController(),
      settled: Promise.resolve({ state: 'cancelled' }),
      lastActivityAt: this.deps.now()
    }
    let members = this.flights.get(id)
    if (!members) this.flights.set(id, members = new Map())
    members.set(agentId, flight)
    // 输入在派发的同一拍生成：同时说的几位看到同一份快照
    const build = speechBuilder(this.io, flight)
    flight.settled = this.runFlight(flight, build)
      .catch((error): FlightResult => ({ state: 'failed', error: errorText(error) }))
      .then((result) => {
        try { this.onFlightSettled(flight, result) } catch (error) { console.error('[Meeting] speech settlement failed', error) }
        return result
      })
    this.deps.armStuck(flight)
    return flight
  }

  /** 失败自动重试一次；仍失败就如实报告，绝不换人 */
  private async runFlight(flight: Flight, build: (forceFull: boolean) => PreparedSpeech): Promise<FlightResult> {
    const id = flight.meetingId
    const prepared = build(false)
    let repeated = false
    for (let attempt = 0; ; attempt++) {
      if (!this.flightAlive(flight)) return { state: 'cancelled' }
      const turnId = `speech_${randomUUID()}`
      flight.turnId = turnId
      try {
        const meeting = this.deps.store.get(id)!
        const speaker = this.deps.getAgents().find((candidate) => candidate.id === flight.agentId)
        this.deps.store.appendTurn({
          id: turnId,
          meetingId: id,
          round: flight.round,
          phase: phaseOf(flight.kind),
          purpose: 'speech',
          agentId: flight.agentId,
          officeTaskId: '',
          sessionTaskId: this.deps.offices.get(flight.agentId, id)?.id,
          status: 'pending',
          startedAt: this.deps.now(),
          speaker: { name: speaker?.name ?? flight.agentId, role: 'member', platform: speaker?.backend ?? 'unknown' },
          executionEpoch: meeting.executionEpoch,
          mirror: { state: 'pending', attempts: 0 },
          room: { section: flight.section, attempt }
        })
        this.deps.store.updateTurn(id, turnId, { contextVersion: prepared.contextVersion, delivery: prepared.delivery, deliveryState: 'prepared' })
        if (!flight.skipped && flight.round === meeting.round) this.deps.setSeat(id, flight.agentId, { turnId })
        this.deps.notifyTurns(id)
        const input = repeated
          ? { ...prepared, prompt: `${prepared.prompt}\n\n【注意】你上一次返回的内容和你更早的一条发言一字不差。请针对本次要求重新发言。` }
          : prepared
        const text = await invoke(this.io, flight, turnId, input, build)
        if (!this.flightAlive(flight)) throw new Error('会议执行已终止')
        if (this.isEmptySpeech(flight.kind, text)) throw new Error('发言为空')
        repeated = this.repeatsOwnSpeech(id, flight.agentId, text)
        if (repeated) throw new Error('交上来的内容和他上一条发言一字不差，像是旧内容又交了一遍')
        this.publish(flight, turnId, text, attempt)
        return { state: 'done' }
      } catch (error) {
        const cancelled = !this.flightAlive(flight)
        const deferred = !cancelled && error instanceof DeferredDispatch
        const reason = errorText(error)
        try {
          const turn = this.deps.store.getTurn(id, turnId)
          // 发言已经落成 done：后面哪次写入出错都不算他没说成，更不能让他重说
          if (turn?.status === 'done') {
            console.error('[Meeting] speech follow-up write failed', error)
            return { state: 'done' }
          }
          if (turn) {
            this.deps.store.updateTurn(id, turnId, {
              status: cancelled || deferred ? 'cancelled' : 'failed',
              endedAt: this.deps.now(),
              error: plainError(reason),
              deliveryState: 'failed',
              mirror: { state: 'skipped' }
            })
            this.deps.notifyTurns(id)
          }
        } catch (storageError) {
          console.error('[Meeting] failed/cancelled turn persistence error', storageError)
        }
        this.deps.refreshUsage(id)
        if (cancelled) return { state: 'cancelled', error: reason }
        if (deferred) return { state: 'deferred' }
        const meeting = this.deps.store.get(id)!
        // 不等了、暂停或已停下时不再发起新的派发
        if (attempt === 0 && !flight.skipped && meeting.status === 'active' && !this.deps.isPauseRequested(id)) continue
        return { state: 'failed', error: plainError(reason) }
      }
    }
  }

  /** 只有操作数据、没有正文也算空（开场提问例外：问题本身就在数据里） */
  private isEmptySpeech(kind: MeetingSection['kind'], raw: string): boolean {
    const parts = splitMeetingSpeech(raw)
    if (parts.text || parts.report) return false
    const data = kind === 'questions' ? parseSpeechData(parts.data) : undefined
    return !(data?.ok && data.question)
  }

  private repeatsOwnSpeech(id: string, agentId: string, text: string): boolean {
    const previous = this.deps.store.turns(id)
      .filter((turn) => turn.agentId === agentId && turn.status === 'done' && turn.purpose === 'speech')
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
      .at(-1)
    const body = previous ? this.deps.store.getTurn(id, previous.id)?.body : undefined
    return body !== undefined && isRepeatedSpeech(visibleSpeech(body), visibleSpeech(text))
  }

  /** 发言先以原始正文落 done，再把操作写进共用文档 */
  private publish(flight: Flight, turnId: string, raw: string, attempt: number) {
    const id = flight.meetingId
    const meeting = this.deps.store.get(id)!
    const room = meeting.room!
    let section = flight.section
    if (flight.skipped) {
      if (meeting.status === 'active' && meeting.round > flight.round) section = room.section
      else {
        section = upcomingSection(room.section, this.deps.lastSectionN(id, 'lap', room.section))
        let late = this.pendingLate.get(id)
        if (!late) this.pendingLate.set(id, late = new Set())
        late.add(turnId)
      }
    }
    const parts = splitMeetingSpeech(raw)
    const data = parseSpeechData(parts.data)
    const replyTo = data.ok ? resolveReplyTo(data.replyTo, this.deps.memberNames(meeting)) : undefined
    const gist = speechGist(parts.text || parts.report?.title || '')
    const current = this.deps.store.getTurn(id, turnId)!
    const session = this.deps.offices.get(flight.agentId, id)
    this.deps.store.updateTurn(id, turnId, {
      status: 'done',
      sessionTaskId: flight.taskId ?? session?.id,
      endedAt: this.deps.now(),
      summary: (parts.text || parts.report?.title || '').slice(0, 500),
      publicVersion: publicVersion(this.deps.store, id) + 1,
      deliveryState: 'accepted',
      deliveredAt: current.deliveredAt ?? this.deps.now(),
      ...(current.delivery ? { delivery: { ...current.delivery, ...(session?.sessionId ? { providerSessionId: session.sessionId } : {}) } } : {}),
      room: { section, attempt, ...(gist ? { gist } : {}), ...(replyTo ? { replyTo } : {}), ...(flight.late ? { late: true } : {}) }
    }, raw)
    if (parts.report) {
      try {
        const directory = path.join(this.deps.store.scratchDir(id), 'reports')
        fs.mkdirSync(directory, { recursive: true })
        fs.writeFileSync(path.join(directory, `${turnId}.md`), `# ${parts.report.title}\n\n${parts.report.body}\n`)
      } catch (error) {
        console.error('[Meeting] report snapshot failed', error)
      }
    }
    try {
      this.applyTurn(id, turnId)
    } catch (error) {
      // 发言已落盘；写文档失败留给重启补写
      console.error('[Meeting] applying speech to the document failed', error)
    }
    this.deps.mirrorTurn(this.deps.store.get(id)!, turnId)
    this.deps.notifyTurns(id)
    this.deps.refreshUsage(id)
  }

  /** 把一条已完成发言写进文档；按 appliedTurnIds 去重，可重复执行 */
  private applyTurn(id: string, turnId: string) {
    const meeting = this.deps.store.get(id)
    const turn = this.deps.store.getTurn(id, turnId)
    const doc = this.deps.store.getDoc(id)
    if (!meeting?.room || !doc || !turn || turn.status !== 'done' || turn.purpose !== 'speech' || !turn.room || turn.body === undefined) return
    if (doc.appliedTurnIds.includes(turnId)) return
    const kind = sectionKindOfPhase(turn.phase)
    if (!kind) return
    const room = meeting.room
    const parts = splitMeetingSpeech(turn.body)
    const data = parseSpeechData(parts.data)
    let next = doc
    let changes: MeetingSpeechChange[] = []
    let roomPatch: Partial<MeetingRoom> | undefined
    if (kind === 'questions' || kind === 'scope') {
      roomPatch = this.askPatch(meeting, turn.agentId, kind, turn.body)
    } else if (!data.ok) {
      changes = [{ op: 'add', title: '发言末尾的操作数据', ok: false, note: '没读出来，这次的改动和表态都没有生效' }]
    } else {
      const shown = (turn.delivery as RoomDelivery | undefined)?.shown
      const applied = applyMemberOps(doc, data.ops, {
        agentId: turn.agentId, turnId, at: this.deps.now(), section: kind, kind: room.kind, target: room.target, shown,
        memberIds: meeting.participants.map((item) => item.agentId)
      })
      next = applied.doc
      changes = applied.changes
    }
    if (changes.length) this.deps.store.updateTurn(id, turnId, { room: { ...turn.room, changes } })
    const saved = { ...next, appliedTurnIds: [...next.appliedTurnIds, turnId] }
    // 问题和范围先落盘再记「已写入」，写失败直接抛出：记号没落下，之后还能补
    if (roomPatch) this.deps.save(id, { room: { ...this.deps.store.get(id)!.room!, ...roomPatch } })
    this.deps.store.saveDoc(saved)
    this.deps.syncDoc(id, saved)
  }

  /** 开场提问 / 确认范围这类发言要写进会议进度的部分 */
  private askPatch(meeting: Meeting, agentId: string, kind: 'questions' | 'scope', body: string): Partial<MeetingRoom> | undefined {
    const room = meeting.room!
    const parts = splitMeetingSpeech(body)
    if (kind === 'scope') {
      const text = [parts.text, parts.report?.body].filter(Boolean).join('\n\n')
      return text && !room.scope?.confirmed ? { scope: { text, confirmed: false } } : undefined
    }
    const data = parseSpeechData(parts.data)
    const text = (data.ok ? data.question : undefined) ?? speechGist(parts.text)
    const existing = room.questions.find((question) => question.agentId === agentId)
    if (!text || room.step !== 'questions' || existing?.answer !== undefined) return undefined
    const order = meeting.participants.map((item) => item.agentId)
    const question = { id: existing?.id ?? `ask_${agentId}`, agentId, text }
    return { questions: [...room.questions.filter((item) => item.agentId !== agentId), question].sort((a, b) => order.indexOf(a.agentId) - order.indexOf(b.agentId)) }
  }

  /** 按顺序补写还没进文档的已完成发言；问题或范围写不进去时返回原因 */
  replayUnapplied(id: string): string | undefined {
    const doc = this.deps.store.getDoc(id)
    if (!doc) return undefined
    const applied = new Set(doc.appliedTurnIds)
    let failure: string | undefined
    for (const turn of this.deps.store.turns(id)
      .filter((item) => item.status === 'done' && item.purpose === 'speech' && !applied.has(item.id))
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))) {
      try {
        this.applyTurn(id, turn.id)
      } catch (error) {
        console.error('[Meeting] document replay failed', error)
        if (turn.phase === 'question' || turn.phase === 'scope') failure ??= `问题或范围没能写进会议记录：${errorText(error)}`
      }
    }
    return failure
  }

  /** 恢复时：发言记过「已写入」、问题或范围却没落进会议进度的，从发言里重建 */
  rebuildAsks(id: string) {
    for (const turn of this.deps.store.turns(id)
      .filter((item) => item.status === 'done' && item.purpose === 'speech' && (item.phase === 'question' || item.phase === 'scope'))
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))) {
      const meeting = this.deps.store.get(id)!
      const kind = turn.phase === 'scope' ? 'scope' as const : 'questions' as const
      if (kind === 'scope' ? meeting.room!.scope : meeting.room!.questions.some((question) => question.agentId === turn.agentId)) continue
      const body = this.deps.store.getTurn(id, turn.id)?.body
      const patch = body === undefined ? undefined : this.askPatch(meeting, turn.agentId, kind, body)
      if (patch) this.deps.patchRoom(id, patch)
    }
  }

  private onFlightSettled(flight: Flight, result: FlightResult) {
    const id = flight.meetingId
    clearTimeout(flight.stuckTimer)
    this.deps.flushActiveMs(id)
    const members = this.flights.get(id)
    if (members?.get(flight.agentId) === flight) members.delete(flight.agentId)
    const meeting = this.deps.store.get(id)
    if (!meeting?.room || result.state === 'cancelled') return
    const seat = meeting.room.seats.find((item) => item.agentId === flight.agentId)
    const current = flight.round === meeting.round
    if (result.state === 'deferred') {
      if (seat && current && !flight.skipped && seat.state !== 'skipped') {
        this.deps.setSeat(id, flight.agentId, { state: 'waiting', turnId: undefined, doing: undefined, error: undefined })
      }
    } else if (seat && !flight.skipped && current && seat.state !== 'skipped') {
      this.deps.setSeat(id, flight.agentId, { state: result.state, turnId: flight.turnId, doing: undefined, error: result.error })
    } else if (seat?.state === 'skipped' && result.state === 'failed') {
      this.deps.setSeat(id, flight.agentId, { state: 'failed', doing: undefined, error: `迟到的回复没拿到：${result.error}` })
    }
    // 停下后迟到的到了：本段的算他说完；出故障停着的可能就此走得下去
    this.deps.promoteLate(id)
    this.deps.settleTrouble(id)
    const stopped = this.deps.store.get(id)!
    // 上一段可能还在释放会话（那时已把在途成员排除在外），等它退出后再单独释放
    if (stopped.status === 'waiting_user') {
      void (this.deps.runs.get(id)?.done ?? Promise.resolve()).then(() => {
        if (this.deps.store.get(id)?.status === 'waiting_user' && !this.deps.runs.has(id)) return this.deps.releaseLate(id, flight)
      })
    }
    this.deps.runs.get(id)?.wake()
  }

  private updateParticipantSessionTask(meetingId: string, agentId: string, sessionTaskId: string) {
    const live = this.deps.store.get(meetingId)
    if (!live) return
    const target = live.participants.find((p) => p.agentId === agentId)
    if (!target || target.sessionTaskId === sessionTaskId) return
    try {
      this.deps.save(meetingId, {
        participants: live.participants.map((p) => p.agentId === agentId ? { ...p, sessionTaskId } : p)
      })
    } catch (error) {
      console.error('[Meeting] updateParticipantSessionTask failed', error)
    }
  }
}
