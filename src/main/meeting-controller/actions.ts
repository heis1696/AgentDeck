// 用户操作：act 分发的插话、不等了、重试、换人、结束、重新打开，以及需要派发发言的 advance。
// 无可变状态；结束的收尾登记（closing）写入 stop 组的表。
import { randomUUID } from 'node:crypto'
import { findMention, isRoomMeeting, phaseOf, speechGist } from '../meeting-room-flow'
import { addPremise, applyUserAction, type MeetingDocUserAction } from '../meeting-room-doc'
import type { MeetingStore } from '../meeting-store'
import type { AgentLike } from '../collab-types'
import { publicVersion } from '../meeting-context'
import type { Meeting, MeetingUsageSummary } from '../../shared/meeting'
import type { Task } from '../../shared/types'
import { MEETING_ROOM_MAX_LAPS_AHEAD, resolveEntry, type MeetingDoc, type MeetingRoom, type MeetingRoomWaiting, type MeetingSeat, type MeetingSection, type MeetingUserAction } from '../../shared/meeting-room'
import { fail, errorText, LEGACY_MEETING, MAX_SAY_CHARS, OTHER_ACTIVE, STOP_FIRST, type ActiveMeetingRun, type Flight, type MeetingResult, type MeetingControllerOptions } from './types'

export interface ActionsDeps {
  readonly store: MeetingStore
  readonly now: () => number
  readonly save: (id: string, patch: Partial<Meeting>) => Meeting | null
  readonly notifyTurns: (id: string) => unknown
  readonly mirrorTurn: (meeting: Meeting, turnId: string) => void
  readonly patchRoom: (id: string, patch: Partial<MeetingRoom>) => void
  readonly setSeat: (id: string, agentId: string, patch: Partial<MeetingSeat>) => void
  readonly armStuck: (flight: Flight, delay?: number) => void
  readonly flightOf: (id: string, agentId: string) => Flight | undefined
  readonly abortFlights: (id: string, agentId?: string) => void
  /** 迟到发言暂挂（speech 所有）：end 时改挂回本段 */
  readonly pendingLate: Pick<Map<string, Set<string>>, 'get'>
  readonly eligible: (meeting: Meeting, agentId: string, only?: ReadonlySet<string>) => boolean
  readonly settleTrouble: (id: string) => void
  readonly startSection: (id: string, section: MeetingSection, lapsLeft: number) => void
  readonly lastSectionN: (id: string, kind: 'lap' | 'final', current: MeetingSection) => number
  readonly launch: (id: string, options?: { only?: Set<string>; returnTo?: MeetingRoomWaiting }) => void
  readonly runs: Pick<Map<string, ActiveMeetingRun>, 'get'>
  /** 内存准入闸（lifecycle 所有） */
  readonly admissionClosed: Pick<Set<string>, 'has' | 'delete'>
  readonly isBusyStopping: (id: string, meeting: Meeting) => boolean
  readonly ensureSettled: (id: string) => Promise<MeetingResult | null>
  readonly locked: (id: string, body: () => Promise<MeetingResult>) => Promise<MeetingResult>
  readonly otherActive: (id: string) => boolean
  readonly bumpEpoch: (id: string) => number
  readonly isEpochCurrent: (id: string, epoch: number) => boolean
  readonly currentEpoch: (id: string) => number
  readonly stopExecutions: (meeting: Meeting, epoch: number, tasksOverride?: Task[]) => Promise<{ ok: boolean; error?: string; leftover: string[] }>
  /** 结束收尾表（stop 所有）：end 登记、清账 */
  readonly closing: Pick<Map<string, Promise<void>>, 'set' | 'delete'>
  readonly publishRecord: (meetingId: string) => void
  readonly assertMember: (agentId: string) => AgentLike
  readonly syncDoc: (id: string, doc: MeetingDoc) => void
  readonly computeUsage: (meeting: Meeting) => MeetingUsageSummary | undefined
  readonly ownedTasks: (meeting: Meeting) => Task[]
  readonly agentName: (agentId: string) => string
  readonly memberNames: (meeting: Meeting) => { agentId: string; name: string }[]
  readonly taskStore?: MeetingControllerOptions['taskStore']
}

export class Actions {
  constructor(private readonly deps: ActionsDeps) {}

  /* ================================================================ 用户操作 */

  /** 受理即返回，不等发言结束 */
  async act(id: string, action: MeetingUserAction): Promise<MeetingResult> {
    const meeting = this.deps.store.get(id)
    if (!meeting) return fail('会议不存在')
    if (!isRoomMeeting(meeting)) return fail(LEGACY_MEETING)
    if (this.deps.isBusyStopping(id, meeting)) return fail(STOP_FIRST)
    switch (action.type) {
      case 'say': return this.interject(id, action.text)
      case 'keep_waiting': return this.keepWaiting(id, action.agentId)
      case 'skip_waiting': return this.skipWaiting(id, action.agentId)
      case 'add_entry':
      case 'edit_entry':
      case 'decide_entry':
      case 'shelve_entry':
      case 'restore_entry':
      case 'revert_entry': return this.editDoc(id, action)
      case 'retry_member':
        return meeting.status === 'active' ? this.retryRunning(id, action.agentId) : this.deps.locked(id, () => this.advance(id, action))
      case 'end': return this.deps.locked(id, () => this.end(id))
      case 'reopen': return this.deps.locked(id, () => this.reopen(id))
      default: return this.deps.locked(id, () => this.advance(id, action))
    }
  }

  private notStopped(meeting: Meeting, verb: string): string | undefined {
    if (meeting.status === 'active') return `正在聊，停下后才能${verb}`
    if (meeting.status === 'concluded') return '会议已结束，想继续请先重新打开'
    if (meeting.status === 'draft') return '会议还没开始'
    return meeting.status === 'waiting_user' ? undefined : '会议已经停止'
  }

  private wrongStop(waiting: MeetingRoomWaiting | undefined): string {
    if (waiting === 'answers') return '先回答开场问题，或者跳过'
    if (waiting === 'scope') return '先确认审的是什么'
    if (waiting === 'paused' || waiting === 'restarted') return '先点继续，把这一段说完'
    if (waiting === 'trouble') return '这一段没有人说成，先点继续或重试'
    return '现在不能这样做'
  }

  /** 需要派发发言的操作 */
  private async advance(id: string, action: Extract<MeetingUserAction, { type: 'answer' | 'skip_questions' | 'confirm_scope' | 'continue' | 'wrap_up' | 'discuss_entry' | 'retry_member' | 'replace_member' }>): Promise<MeetingResult> {
    const verbs = { answer: '回答', skip_questions: '跳过', confirm_scope: '确认', continue: '继续', wrap_up: '收尾', discuss_entry: '再聊这条', retry_member: '重试', replace_member: '换人' }
    const before = this.deps.store.get(id)!
    const early = this.notStopped(before, verbs[action.type])
    if (early) return fail(early)
    const blocked = await this.deps.ensureSettled(id)
    if (blocked) return blocked
    const meeting = this.deps.store.get(id)!
    const gone = this.notStopped(meeting, verbs[action.type])
    if (gone) return fail(gone)
    const room = meeting.room!
    const waiting = room.waiting
    if (this.deps.otherActive(id)) return fail(OTHER_ACTIVE)

    switch (action.type) {
      case 'answer':
      case 'skip_questions': {
        if (waiting !== 'answers') return fail('现在没有等着回答的问题')
        if (action.type === 'skip_questions') this.deps.patchRoom(id, { questionsSkipped: true, questions: room.questions.map((question) => ({ ...question, answer: '' })) })
        else {
          const answers = new Map(action.answers.map((answer) => [answer.id, answer.text.trim()]))
          if ([...answers.keys()].some((key) => !room.questions.some((question) => question.id === key))) return fail('有个问题已经不在了，请刷新')
          const questions = room.questions.map((question) => ({ ...question, answer: answers.get(question.id) ?? '' }))
          this.deps.patchRoom(id, { questions })
          const doc = this.deps.store.getDoc(id)
          if (doc) {
            const next = addPremise(doc, questions, this.deps.now())
            this.deps.store.saveDoc(next)
            this.deps.syncDoc(id, next)
          }
        }
        return this.go(id, { kind: 'first', n: 1 }, 0)
      }
      case 'confirm_scope': {
        if (waiting !== 'scope' || !room.scope) return fail('现在没有要确认的范围')
        this.deps.patchRoom(id, { scope: { ...room.scope, confirmed: true } })
        if (action.note?.trim()) this.interject(id, action.note)
        return this.go(id, { kind: 'first', n: 1 }, 0)
      }
      case 'continue': {
        if (waiting !== 'talk' && waiting !== 'decide') return fail(this.wrongStop(waiting))
        if (!Number.isInteger(action.laps) || action.laps < 1 || action.laps > MEETING_ROOM_MAX_LAPS_AHEAD) return fail(`一次可以连着聊 1 到 ${MEETING_ROOM_MAX_LAPS_AHEAD} 圈`)
        if (action.text?.trim()) this.interject(id, action.text)
        return this.go(id, this.nextLap(id, room.section), action.laps)
      }
      case 'wrap_up': {
        if (waiting !== 'talk') return fail(waiting === 'decide' ? '大家刚看完一遍，可以结束，或回去继续聊' : this.wrongStop(waiting))
        if (action.text?.trim()) this.interject(id, action.text)
        return this.go(id, { kind: 'final', n: this.deps.lastSectionN(id, 'final', room.section) + 1 }, 0)
      }
      case 'discuss_entry': {
        if (waiting !== 'talk' && waiting !== 'decide') return fail(this.wrongStop(waiting))
        const doc = this.deps.store.getDoc(id)
        const entry = doc?.entries.find((item) => item.id === action.entryId)
        if (!doc || !entry || resolveEntry(doc, entry, meeting.participants.map((item) => item.agentId)).status === 'removed') return fail('找不到这一条')
        this.interject(id, `请再聊聊「${entry.title}」`)
        return this.go(id, this.nextLap(id, room.section), 1)
      }
      case 'retry_member': {
        const seat = room.seats.find((item) => item.agentId === action.agentId)
        if (!seat || (seat.state !== 'failed' && seat.state !== 'skipped') || !this.deps.eligible(meeting, action.agentId)) return fail('只能重试这一段没说成或跳过的人')
        return this.runOne(id, action.agentId)
      }
      case 'replace_member': {
        const index = meeting.participants.findIndex((item) => item.agentId === action.agentId)
        if (index < 0) return fail('这位不在会上')
        if (meeting.participants.some((item) => item.agentId === action.withAgentId)) return fail('换上来的人已经在会上')
        try { this.deps.assertMember(action.withAgentId) } catch (error) { return fail(errorText(error)) }
        this.deps.abortFlights(id, action.agentId)
        const oldTasks = this.deps.ownedTasks(meeting).filter((task) => task.officeAgentId === action.agentId && task.meetingId === id)
        this.deps.save(id, {
          participants: meeting.participants.map((item, position) => position === index ? { agentId: action.withAgentId, role: 'member' } : item),
          room: { ...room, seats: room.seats.map((seat) => seat.agentId === action.agentId ? { agentId: action.withAgentId, state: 'waiting' } : seat) }
        })
        const doc = this.deps.store.getDoc(id)
        if (doc) this.deps.syncDoc(id, doc)
        if (oldTasks.length) await this.deps.stopExecutions(this.deps.store.get(id)!, this.deps.currentEpoch(id), oldTasks)
        const current = this.deps.store.get(id)!
        if (current.status !== 'waiting_user' || this.deps.isBusyStopping(id, current)) return fail('会议状态已变化')
        if (!this.deps.eligible(current, action.withAgentId)) return { ok: true, meeting: current }
        return this.runOne(id, action.withAgentId)
      }
    }
  }

  private nextLap(id: string, current: MeetingSection): MeetingSection {
    return { kind: 'lap', n: Math.max(this.deps.lastSectionN(id, 'lap', current), 1) + 1 }
  }

  private go(id: string, section: MeetingSection, lapsLeft: number): MeetingResult {
    this.deps.startSection(id, section, lapsLeft)
    this.deps.admissionClosed.delete(id)
    this.deps.launch(id)
    return { ok: true, meeting: this.deps.store.get(id) ?? undefined }
  }

  private runOne(id: string, agentId: string): MeetingResult {
    const meeting = this.deps.store.get(id)!
    const room = meeting.room!
    const returnTo = room.waiting!
    const seats = [...room.seats.filter((seat) => seat.agentId !== agentId), { agentId, state: 'waiting' as const }]
    const flight = this.deps.flightOf(id, agentId)
    if (flight) flight.skipped = false
    this.deps.save(id, {
      status: 'active',
      stopReason: undefined,
      blockedReason: undefined,
      pauseRequested: undefined,
      room: { ...room, waiting: undefined, seats }
    })
    this.deps.admissionClosed.delete(id)
    this.deps.launch(id, { only: new Set([agentId]), returnTo })
    return { ok: true, meeting: this.deps.store.get(id) ?? undefined }
  }

  private retryRunning(id: string, agentId: string): MeetingResult {
    const room = this.deps.store.get(id)!.room!
    const seat = room.seats.find((item) => item.agentId === agentId)
    if (!seat || (seat.state !== 'failed' && seat.state !== 'skipped')) return fail('只能重试没说成或跳过的人')
    const flight = this.deps.flightOf(id, agentId)
    if (flight) {
      flight.skipped = false
      this.deps.armStuck(flight)
    }
    this.deps.patchRoom(id, { seats: [...room.seats.filter((item) => item.agentId !== agentId), { agentId, state: 'waiting' }] })
    // 正在补人时再点一个：加进同一批，别被吞掉
    this.deps.runs.get(id)?.only?.add(agentId)
    this.deps.runs.get(id)?.wake()
    return { ok: true, meeting: this.deps.store.get(id) ?? undefined }
  }

  private keepWaiting(id: string, agentId: string): MeetingResult {
    const meeting = this.deps.store.get(id)!
    const seat = meeting.room!.seats.find((item) => item.agentId === agentId)
    const flight = this.deps.flightOf(id, agentId)
    if (meeting.status !== 'active' || !flight || !seat || (seat.state !== 'stuck' && seat.state !== 'speaking')) return fail('他现在不在说')
    this.deps.setSeat(id, agentId, { state: 'speaking', lastActivityAt: this.deps.now() })
    this.deps.armStuck(flight)
    return { ok: true, meeting: this.deps.store.get(id) ?? undefined }
  }

  /** 不等了：本段继续，但不终止他的执行 */
  private skipWaiting(id: string, agentId?: string): MeetingResult {
    const meeting = this.deps.store.get(id)!
    // 失败的人点「不管他」：没有在途执行可等，只是不再提示
    const failed = agentId ? meeting.room!.seats.find((seat) => seat.agentId === agentId && seat.state === 'failed') : undefined
    if (failed && (meeting.status === 'active' || meeting.status === 'waiting_user')) {
      this.deps.setSeat(id, failed.agentId, { state: 'skipped', doing: undefined, error: undefined })
      this.deps.settleTrouble(id)
      return { ok: true, meeting: this.deps.store.get(id) ?? undefined }
    }
    if (meeting.status !== 'active') return fail('现在没有在等谁')
    const run = this.deps.runs.get(id)
    const targets = meeting.room!.seats.filter((seat) => (!agentId || seat.agentId === agentId)
      && (seat.state === 'speaking' || seat.state === 'stuck' || seat.state === 'next' || seat.state === 'waiting')
      && (seat.state === 'speaking' || seat.state === 'stuck' || this.deps.eligible(meeting, seat.agentId)))
    if (!targets.length) return fail('现在没有在等谁')
    for (const seat of targets) {
      const flight = this.deps.flightOf(id, seat.agentId)
      if (flight) {
        flight.skipped = true
        flight.late = true
        clearTimeout(flight.stuckTimer)
      }
      this.deps.setSeat(id, seat.agentId, { state: 'skipped', doing: undefined, error: undefined })
      run?.skips.get(seat.agentId)?.()
    }
    run?.wake()
    return { ok: true, meeting: this.deps.store.get(id) ?? undefined }
  }

  private editDoc(id: string, action: MeetingDocUserAction): MeetingResult {
    const meeting = this.deps.store.get(id)!
    if (meeting.status === 'concluded') return fail('会议已结束，重新打开后才能改')
    if (meeting.status !== 'active' && meeting.status !== 'waiting_user') return fail(meeting.status === 'draft' ? '会议还没开始' : '会议已经停止')
    const doc = this.deps.store.getDoc(id)
    if (!doc) return fail('这场会没有共用文档')
    const result = applyUserAction(doc, action, {
      at: this.deps.now(),
      kind: meeting.room!.kind,
      target: meeting.room!.target,
      memberIds: meeting.participants.map((item) => item.agentId),
      nameOf: (agentId) => this.deps.agentName(agentId)
    })
    if (!result.ok) return fail(result.error)
    this.deps.store.saveDoc(result.doc)
    this.deps.syncDoc(id, result.doc)
    return { ok: true, meeting: this.deps.store.get(id) ?? undefined }
  }

  /** 用户说话。停下时只记录，不自动派发 */
  interject(id: string, note: string, opts?: { mirrorCommentId?: string }): MeetingResult {
    const meeting = this.deps.store.get(id)
    if (!meeting) return fail('会议不存在')
    if (!isRoomMeeting(meeting)) return fail(LEGACY_MEETING)
    if (meeting.status !== 'active' && meeting.status !== 'waiting_user') {
      return fail(meeting.status === 'concluded' ? '会议已结束，想继续聊请先重新打开' : '会议不在 active 或 waiting_user')
    }
    const value = note.trim().slice(0, MAX_SAY_CHARS)
    if (!value) return fail('插话不能为空')
    if (this.deps.admissionClosed.has(id) && meeting.status === 'active' || meeting.stopState === 'stopping' || this.deps.isBusyStopping(id, meeting)) {
      return fail('会议正在停止或删除')
    }
    const turnId = `chair_${randomUUID()}`
    const section = meeting.room!.section
    const addressedTo = findMention(value, this.deps.memberNames(meeting))
    this.deps.store.appendTurn({
      id: turnId,
      meetingId: id,
      round: Math.max(1, meeting.round),
      phase: phaseOf(section.kind),
      purpose: 'chair',
      agentId: 'user',
      officeTaskId: '',
      status: 'pending',
      speaker: { name: '用户', role: '主席', platform: 'user' },
      startedAt: this.deps.now(),
      executionEpoch: meeting.executionEpoch,
      room: { section, gist: speechGist(value), ...(addressedTo ? { addressedTo } : {}) }
    })
    const alreadyMirrored = !!opts?.mirrorCommentId
    this.deps.store.updateTurn(id, turnId, {
      status: 'done',
      endedAt: this.deps.now(),
      summary: value.slice(0, 500),
      publicVersion: publicVersion(this.deps.store, id) + 1,
      mirror: alreadyMirrored
        ? { state: 'published', attempts: 1, commentId: opts.mirrorCommentId }
        : { state: 'pending', attempts: 0 }
    }, value)
    if (!alreadyMirrored) this.deps.mirrorTurn(meeting, turnId)
    this.deps.notifyTurns(id)
    return { ok: true, meeting: this.deps.store.get(id) ?? meeting }
  }

  /** 结束：不产生任何开工动作 */
  private async end(id: string): Promise<MeetingResult> {
    const before = this.deps.store.get(id)!
    const early = this.notStopped(before, '结束')
    if (early) return fail(early)
    const blocked = await this.deps.ensureSettled(id)
    if (blocked) return blocked
    const meeting = this.deps.store.get(id)!
    const room = meeting.room!
    if (meeting.status !== 'waiting_user') return fail('会议状态已变化')
    if (room.waiting !== 'talk' && room.waiting !== 'decide') return fail(this.wrongStop(room.waiting))
    for (const turnId of this.deps.pendingLate.get(id) ?? []) {
      const turn = this.deps.store.getTurn(id, turnId)
      if (turn?.room) this.deps.store.updateTurn(id, turnId, { room: { ...turn.room, section: room.section } })
    }
    this.deps.abortFlights(id)
    const epoch = this.deps.bumpEpoch(id)
    const updated = this.deps.save(id, {
      status: 'concluded',
      executionEpoch: epoch,
      stopReason: undefined,
      blockedReason: undefined,
      concludedAt: this.deps.now(),
      usage: this.deps.computeUsage(meeting),
      room: { ...room, step: 'done', waiting: undefined, lapsLeft: 0 }
    })!
    this.deps.notifyTurns(id)
    this.deps.publishRecord(id)
    const closing = this.deps.stopExecutions(updated, epoch)
      .then((stopped) => {
        if (!stopped.ok && this.deps.isEpochCurrent(id, epoch)) {
          this.deps.save(id, { stopState: 'failed', blockedReason: stopped.error, pendingExits: stopped.leftover.length ? stopped.leftover : undefined })
        }
      })
      .catch((error) => console.error('[Meeting] post-conclusion session cleanup failed', error))
      .finally(() => { this.deps.closing.delete(id) })
    this.deps.closing.set(id, closing)
    return { ok: true, meeting: this.deps.store.get(id) ?? updated }
  }

  private async reopen(id: string): Promise<MeetingResult> {
    if (this.deps.store.get(id)!.status !== 'concluded') return fail('会议还没结束')
    const blocked = await this.deps.ensureSettled(id)
    if (blocked) return blocked
    const meeting = this.deps.store.get(id)!
    if (meeting.status !== 'concluded') return fail('会议状态已变化')
    // 重新打开会重新占住这个 Issue，原任务还在跑就不能打开
    if (meeting.ownsIssue === false && this.deps.taskStore?.list().some((task) => !task.meetingId
      && (task.issueId === meeting.issueId || task.id === meeting.containerTaskId)
      && (task.status === 'running' || (task.status === 'queued' && !task.parked)))) {
      return fail('这个 Issue 的原任务正在运行，等它做完或先停掉，再重新打开会议')
    }
    const updated = this.deps.save(id, {
      status: 'waiting_user',
      concludedAt: undefined,
      blockedReason: undefined,
      room: { ...meeting.room!, step: 'laps', waiting: 'talk', lapsLeft: 0 }
    })!
    return { ok: true, meeting: updated }
  }
}
