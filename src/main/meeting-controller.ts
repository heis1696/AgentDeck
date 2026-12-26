import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { assembleRoomHistory, publicVersion } from './meeting-context'
import {
  adoptsFlight,
  afterSection,
  createSeats,
  describeActivity,
  findMention,
  initialSection,
  isParallelSection,
  isRepeatedSpeech,
  isRoomMeeting,
  phaseOf,
  resolveReplyTo,
  rotateOrder,
  sectionKindOfPhase,
  plainError,
  speechGist,
  stepOf,
  upcomingSection,
  type MeetingMemberName
} from './meeting-room-flow'
import {
  addPremise,
  applyMemberOps,
  applyUserAction,
  bumpDisputeLaps,
  createDoc,
  exportMarkdown,
  parseSpeechData,
  removalLine,
  renderDocForMember,
  reviewVersions,
  userChangesSince,
  type MeetingDocUserAction
} from './meeting-room-doc'
import { describeMaterials, snapshotSources } from './meeting-room-materials'
import { roomSpeechPrompt } from './prompts/meeting'
import type { AgentLike } from './delegate'
import { AgentSessionRegistry } from './agent-sessions'
import { MeetingStore } from './meeting-store'
import { isSessionInvalidError } from './session-errors'
import type { TaskStore } from './store'
import type { Task } from '../shared/types'
import { isSystemAgent } from '../shared/triage'
import { isSubordinateActiveForLeader } from '../shared/team-evolution'
import {
  MEETING_FOCUS_MAX_CHARS,
  type Meeting,
  type MeetingParticipant,
  type MeetingTurn,
  type MeetingTurnDelivery,
  type MeetingTurnDetail,
  type MeetingTurnReadQuery,
  type MeetingUsageSummary
} from '../shared/meeting'
import {
  MEETING_ROOM_FLOW,
  MEETING_ROOM_MAX_LAPS_AHEAD,
  MEETING_ROOM_MAX_MEMBERS,
  MEETING_ROOM_MIN_MEMBERS,
  MEETING_ROOM_QUIET_MS,
  countEntries,
  resolveEntry,
  sectionTitle,
  splitMeetingSpeech,
  type MeetingDoc,
  type MeetingExportResult,
  type MeetingExportTarget,
  type MeetingRoom,
  type MeetingRoomCreateInput,
  type MeetingRoomWaiting,
  type MeetingSeat,
  type MeetingSection,
  type MeetingSpeechChange,
  type MeetingUserAction
} from '../shared/meeting-room'

export interface MeetingControllerOptions {
  store: MeetingStore
  offices: AgentSessionRegistry
  getAgents: () => AgentLike[]
  addIssueComment?: (issueId: string, content: string, authorId?: string, meetingId?: string, sourceTurnId?: string) => void
  cancelTask?: (taskId: string) => Promise<{ ok: boolean; error?: string }>
  /** 自然进入 waiting_user 时释放已返回成员的本地连接并保留远端会话（优先 detach + parkRetiredSession） */
  releaseSession?: (taskId: string) => Promise<{ ok: boolean; error?: string }>
  issueExists?: (issueId: string) => boolean
  taskStore?: Pick<TaskStore, 'get' | 'list' | 'update'>
  getIssueTask?: (issueId: string) => Task | undefined
  /** 可选兜底：容器任务缺失或无 prompt 时从 Issue description 补全 brief */
  getIssueDescription?: (issueId: string) => string | undefined
  isFreshIssue?: (issueId: string) => boolean
  onTaskUpdated?: (task: Task) => void
  deleteTaskData?: (meeting: Meeting, tasks: Task[]) => Promise<{ ok: boolean; error?: string }>
  deleteIssue?: (issueId: string) => void
  deleteMeetingComments?: (meetingId: string) => void
  /** 解析发言人后端对应的协议通道（mcp 时教 agentdeck_investigate，不再教旧版 <investigate> XML） */
  resolveTransport?: (backendId: string) => 'mcp' | 'prompt'
  /** 导出时弹系统保存框；返回 null = 用户取消 */
  showSaveDialog?: (defaultPath: string) => Promise<string | null>
  writeFile?: (file: string, content: string) => Promise<void>
  stopTimeoutMs?: number
  /** 自然进入 waiting_user 且全部发言已返回时，会话释放失败的后台有界复查总时长（默认 15s） */
  releaseRecheckTimeoutMs?: number
  /** 后台复查间隔（默认 1.5s） */
  releaseRecheckIntervalMs?: number
  /** 多久没有任何动静提示「好像卡住了」（只提示） */
  quietMs?: number
  /** 「正在做什么」的广播节流 */
  seatThrottleMs?: number
  now?: () => number
}

export interface MeetingResult {
  ok: boolean
  error?: string
  meeting?: Meeting
}

type RoomDelivery = MeetingTurnDelivery & { shown?: Record<string, number> }

interface PreparedSpeech {
  prompt: string
  delivery: RoomDelivery
  contextVersion: number
}

/** deferred = 该发的全量重发赶上暂停、不等了或会议已停下：这次按没说完收场，继续时再派 */
type FlightResult = { state: 'done' | 'failed' | 'cancelled' | 'deferred'; error?: string }

class DeferredDispatch extends Error {
  constructor() { super('远端会话失效时会议已经不再派发，这一次没有重新发送') }
}

/** 一位成员在途的一次发言。生命周期独立于调度器：用户「不等了」之后它照常跑完 */
interface Flight {
  meetingId: string
  agentId: string
  /** 派发时所在的段，决定能做哪些操作 */
  kind: MeetingSection['kind']
  /** 发言发布到哪一段 */
  section: MeetingSection
  /** 算作哪一段的发言（meeting.round） */
  round: number
  /** 当前没有人在等它 */
  skipped: boolean
  /** 被「不等了」过，发布时标 late */
  late: boolean
  turnId: string
  abort: AbortController
  settled: Promise<FlightResult>
  lastActivityAt: number
  doing?: string
  taskId?: string
  stuckTimer?: ReturnType<typeof setTimeout>
}

interface RunOptions {
  /** 只补这几位（重试、换人）；补的过程中还能往里加 */
  only?: Set<string>
  /** 补完回到哪个停下状态 */
  returnTo?: MeetingRoomWaiting
}

interface ActiveMeetingRun {
  epoch: number
  done: Promise<void>
  finish: () => void
  released: boolean
  releasePromise: Promise<void>
  release: () => void
  wake: () => void
  /** 本段里正在被等待的座位，调用即「不等了」 */
  skips: Map<string, () => void>
  only?: Set<string>
}

const MAX_SAY_CHARS = 20_000
const LEGACY_MEETING = '这是旧版会议，只能查看或散会'
const STOP_FIRST = '请先完成会议停止或删除'
const OTHER_ACTIVE = '已有会议正在进行'
const TERMINAL_TASK = new Set(['done', 'failed', 'cancelled'])
const OP_LABEL: Record<MeetingSpeechChange['op'], string> = {
  add: '新增', edit: '修改', remove: '删除', merge: '合并', agree: '同意', object: '反对', agree_rest: '其余同意'
}
const fail = (error: string): MeetingResult => ({ ok: false, error })

function attr(attrs: string, name: string): string | undefined {
  const match = attrs.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'))
  return match?.[2]?.trim() || undefined
}

/** 保留用于历史 v1 发言显示与 Issue 评论镜像 */
export function stripMeetingTags(text: string): string {
  return text
    .replace(/<stance\b[^>]*\/>/gi, '')
    .replace(/<objection\b([^>]*)>([\s\S]*?)<\/objection>/gi, (_match, attrs: string, body: string) => `反对[${attr(attrs, 'ref') ?? '未注明出处'}]：${body.trim()}`)
    .trim()
}

/** 给人看的发言内容：结论 + 长报告，不含操作数据 */
function visibleSpeech(raw: string): string {
  const parts = splitMeetingSpeech(raw)
  return parts.report ? `${parts.text}\n\n## ${parts.report.title}\n\n${parts.report.body}` : parts.text
}

function safeFileName(title: string): string {
  const cleaned = title.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 80)
  return cleaned || '会议文档'
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class MeetingController {
  private readonly store: MeetingStore
  private readonly offices: AgentSessionRegistry
  private readonly getAgents: () => AgentLike[]
  private readonly addIssueComment?: MeetingControllerOptions['addIssueComment']
  private readonly cancelTask?: MeetingControllerOptions['cancelTask']
  private readonly releaseSession?: MeetingControllerOptions['releaseSession']
  private readonly issueExists?: (issueId: string) => boolean
  private readonly taskStore?: MeetingControllerOptions['taskStore']
  private readonly getIssueTask?: MeetingControllerOptions['getIssueTask']
  private readonly getIssueDescription?: MeetingControllerOptions['getIssueDescription']
  private readonly isFreshIssue?: MeetingControllerOptions['isFreshIssue']
  private readonly onTaskUpdated?: MeetingControllerOptions['onTaskUpdated']
  private readonly deleteTaskData?: MeetingControllerOptions['deleteTaskData']
  private readonly deleteIssue?: MeetingControllerOptions['deleteIssue']
  private readonly deleteMeetingComments?: MeetingControllerOptions['deleteMeetingComments']
  private readonly resolveTransport?: (backendId: string) => 'mcp' | 'prompt'
  private readonly showSaveDialog?: MeetingControllerOptions['showSaveDialog']
  private readonly writeFile: NonNullable<MeetingControllerOptions['writeFile']>
  private readonly stopTimeoutMs: number
  private readonly releaseRecheckTimeoutMs: number
  private readonly releaseRecheckIntervalMs: number
  private readonly quietMs: number
  private readonly seatThrottleMs: number
  private readonly now: () => number
  private readonly running = new Set<string>()
  private readonly runs = new Map<string, ActiveMeetingRun>()
  /** 内存准入闸（P0-1）：停止/散会/删除一开始即同步关闸，不依赖落盘；仅确认退出且落盘或用户明确继续后才开闸 */
  private readonly admissionClosed = new Set<string>()
  /** 内存权威执行代次（P1-4）：即便落盘失败也推进代次，保证旧回调与旧 pendingExits 绝不覆盖新停止账 */
  private readonly epochs = new Map<string, number>()
  /** 自然进入 waiting_user 且全员已返回时，会话释放超时后的后台有界复查句柄（绑定代次，换代立即取消） */
  private readonly releaseRechecks = new Map<string, { epoch: number; cancel: () => void }>()
  private readonly flights = new Map<string, Map<string, Flight>>()
  /** 归到「即将开始的那一段」的迟到发言，真正开段时改挂 */
  private readonly pendingLate = new Map<string, Set<string>>()
  /** 结束会议后的执行收尾 */
  private readonly closing = new Map<string, Promise<void>>()
  private readonly seatFlush = new Map<string, { last: number; timer?: ReturnType<typeof setTimeout> }>()
  private readonly activeClocks = new Map<string, { accountedAt: number }>()
  private readonly stopping = new Map<string, Promise<MeetingResult>>()
  private readonly deleting = new Map<string, Promise<MeetingResult>>()
  private readonly resuming = new Set<string>()
  /** 正在建会（材料快照还没落完）的 Issue */
  private readonly creating = new Set<string>()
  private readonly pauseRequested = new Set<string>()
  private readonly listeners = new Set<(meeting: Meeting) => void>()

  constructor(options: MeetingControllerOptions) {
    this.store = options.store
    this.offices = options.offices
    this.getAgents = options.getAgents
    this.addIssueComment = options.addIssueComment
    this.cancelTask = options.cancelTask
    this.releaseSession = options.releaseSession
    this.issueExists = options.issueExists
    this.taskStore = options.taskStore
    this.getIssueTask = options.getIssueTask
    this.getIssueDescription = options.getIssueDescription
    this.isFreshIssue = options.isFreshIssue
    this.onTaskUpdated = options.onTaskUpdated
    this.deleteTaskData = options.deleteTaskData
    this.deleteIssue = options.deleteIssue
    this.deleteMeetingComments = options.deleteMeetingComments
    this.resolveTransport = options.resolveTransport
    this.showSaveDialog = options.showSaveDialog
    this.writeFile = options.writeFile ?? ((file, content) => fs.promises.writeFile(file, content, 'utf8'))
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000
    this.releaseRecheckTimeoutMs = options.releaseRecheckTimeoutMs ?? 15_000
    this.releaseRecheckIntervalMs = options.releaseRecheckIntervalMs ?? 1_500
    this.quietMs = options.quietMs ?? MEETING_ROOM_QUIET_MS
    this.seatThrottleMs = options.seatThrottleMs ?? 1_000
    this.now = options.now ?? Date.now
  }

  list() { return this.store.list() }
  get(id: string) { return this.store.get(id) }
  getDoc(id: string): MeetingDoc | null { return this.store.get(id) ? this.store.getDoc(id) : null }
  readTurns(id: string, query: MeetingTurnReadQuery = {}) { return this.store.readTurns(id, query) }
  getTurn(id: string, turnId: string) { return this.store.getTurn(id, turnId) }

  memberExecutions(id: string, agentId: string) {
    const meeting = this.get(id)
    if (!meeting?.participants.some((participant) => participant.agentId === agentId)) return null
    const sessionTaskId = this.offices.get(agentId, id)?.id
    const tasks = this.ownedTasks(meeting)
    const descendants = new Set(sessionTaskId ? [sessionTaskId] : [])
    for (let pass = 0; pass < tasks.length; pass++) {
      for (const task of tasks) if (task.parentTaskId && descendants.has(task.parentTaskId)) descendants.add(task.id)
    }
    return {
      agentId,
      sessionTaskId,
      turns: this.store.turns(id).filter((turn) => turn.agentId === agentId),
      investigations: tasks
        .filter((task) => task.id !== sessionTaskId && descendants.has(task.id))
        .map((task) => ({ taskId: task.id, parentTaskId: task.parentTaskId, runId: task.runId, status: task.status }))
    }
  }

  retryMirrors(id: string): MeetingResult {
    const meeting = this.get(id)
    if (!meeting || meeting.stopState || meeting.deleting || meeting.status === 'cancelled') {
      return { ok: false, error: '会议不存在或已停止/删除' }
    }
    for (const turn of this.store.turns(id).filter((item) => item.status === 'done' && item.mirror?.state !== 'published')) {
      this.mirrorTurn(meeting, turn.id)
    }
    this.notifyTurns(id)
    return { ok: true, meeting }
  }

  private notifyTurns(id: string) {
    const turns = this.store.turns(id)
    return this.save(id, {
      turnVersion: turns.reduce((maximum, turn) => Math.max(maximum, turn.version ?? 0), 0),
      publicVersion: publicVersion(this.store, id)
    })
  }

  private mirrorTurn(meeting: Meeting, turnId: string) {
    const turn = this.store.getTurn(meeting.id, turnId)
    if (!turn || turn.status !== 'done' || turn.body === undefined || turn.mirror?.state === 'published' || !this.addIssueComment) return
    const attempts = (turn.mirror?.attempts ?? 0) + 1
    try {
      const chair = turn.purpose === 'chair'
      const label = turn.room && meeting.room
        ? `${sectionTitle(turn.room.section, meeting.room.kind)}${chair ? '/用户' : ''}`
        : `第 ${turn.round} 轮${chair ? '/用户插话' : ''}`
      const content = turn.room ? (chair ? turn.body : visibleSpeech(turn.body)) : stripMeetingTags(turn.body)
      this.addIssueComment(
        meeting.issueId,
        `【会议·${label}】${turn.speaker?.name ?? turn.agentId}：\n\n${content.slice(0, 4000)}${content.length > 4000 ? '\n\n[兼容镜像摘要；完整正文请按来源发言ID读取]' : ''}`,
        turn.agentId,
        meeting.id,
        turn.id
      )
      this.store.updateTurn(meeting.id, turn.id, { mirror: { state: 'published', attempts } })
    } catch (error) {
      try {
        this.store.updateTurn(meeting.id, turn.id, { mirror: { state: 'failed', attempts, lastError: errorText(error) } })
      } catch (storageError) {
        console.error('[Meeting] mirror status persistence failed', storageError)
      }
    }
  }

  /** 结束时把导出稿作为一条会议记录镜像到 Issue 评论；失败标待补，绝不回退结束状态 */
  private publishRecord(meetingId: string) {
    const meeting = this.store.get(meetingId)
    if (!meeting || !isRoomMeeting(meeting) || !this.addIssueComment) return
    try {
      const doc = this.store.getDoc(meetingId)
      if (!doc) return
      const markdown = this.exportText(meeting, doc)
      const recordId = `record_${meetingId}_${createHash('sha256').update(markdown).digest('hex').slice(0, 16)}`
      this.addIssueComment(meeting.issueId, `【会议记录】\n\n${markdown.slice(0, 40_000)}`, 'meeting', meetingId, recordId)
      if (meeting.pendingMinutesPublish) this.save(meetingId, { pendingMinutesPublish: undefined })
    } catch (error) {
      console.error('[Meeting] record publication failed; deferred to recovery', error)
      try {
        this.save(meetingId, { pendingMinutesPublish: '会议记录' })
      } catch (markError) {
        console.error('[Meeting] could not persist pendingMinutesPublish marker', markError)
      }
    }
  }

  forIssue(issueId: string) { return this.store.list().find((meeting) => meeting.issueId === issueId) ?? null }

  /** 普通 Issue 上开的会一旦结束或取消，就不再管这个 Issue 原有任务的启动、追问和删除 */
  private released(meeting: Meeting): boolean {
    return meeting.ownsIssue === false && (meeting.status === 'concluded' || meeting.status === 'cancelled')
  }

  /** 还管着这个 Issue 执行的那场会 */
  holdingIssue(issueId: string) {
    return this.store.list().find((meeting) => meeting.issueId === issueId && !this.released(meeting)) ?? null
  }

  /** 这个任务该不该按会议处理：会议内部任务永远是；Issue 原有任务只在会还管着它时是 */
  forTask(taskId: string) {
    const task = this.taskStore?.get(taskId)
    return (task?.meetingId ? this.get(task.meetingId) : null)
      ?? (task?.issueId ? this.holdingIssue(task.issueId) : null)
      ?? this.store.list().find((meeting) => meeting.containerTaskId === taskId && !this.released(meeting))
      ?? null
  }

  /** 删掉这些任务后 Issue 就没有原任务了：返回要跟着一起删的会，免得文档和临时目录没人认领 */
  strandedByDeleting(taskIds: readonly string[]): Meeting[] {
    const doomed = new Set(taskIds)
    const tasks = this.taskStore?.list() ?? []
    return this.store.list().filter((meeting) => {
      if (!this.released(meeting)) return false
      const originals = tasks.filter((task) => !task.meetingId && (task.issueId === meeting.issueId || task.id === meeting.containerTaskId))
      return originals.some((task) => doomed.has(task.id)) && originals.every((task) => doomed.has(task.id))
    })
  }

  /** 保留期清理要跳过的 Issue：会还没完，或共用文档里有内容（文档只存在会议里） */
  retainedIssueIds(): Set<string> {
    return new Set(this.store.list()
      .filter((meeting) => meeting.status === 'active' || meeting.status === 'waiting_user'
        || (isRoomMeeting(meeting) && (meeting.room!.counts.total > 0 || !!this.store.getDoc(meeting.id)?.entries.length)))
      .map((meeting) => meeting.issueId))
  }

  private currentEpoch(id: string): number {
    return Math.max(this.epochs.get(id) ?? 0, this.store.get(id)?.executionEpoch ?? 0)
  }

  private bumpEpoch(id: string): number {
    this.cancelReleaseRecheck(id)
    const next = this.currentEpoch(id) + 1
    this.epochs.set(id, next)
    return next
  }

  private cancelReleaseRecheck(id: string) {
    const active = this.releaseRechecks.get(id)
    if (!active) return
    this.releaseRechecks.delete(id)
    active.cancel()
  }

  private isEpochCurrent(id: string, epoch: number): boolean {
    return this.currentEpoch(id) === epoch
  }

  private releaseRun(id: string) {
    this.runs.get(id)?.release()
  }

  /** 这个任务是否属于某位仍在途（多半已被「不等了」）的成员执行 */
  private flightForTask(taskId: string): Flight | undefined {
    for (const members of this.flights.values()) {
      for (const flight of members.values()) if (flight.taskId === taskId) return flight
    }
    let task = this.taskStore?.get(taskId)
    const members = task?.meetingId ? this.flights.get(task.meetingId) : undefined
    for (let depth = 0; members && task && depth < 16; depth++) {
      if (task.officeAgentId) return members.get(task.officeAgentId)
      task = task.parentTaskId ? this.taskStore!.get(task.parentTaskId) : undefined
    }
    return undefined
  }

  canRunTask(task: Task): boolean {
    if (task.meetingTaskRole === 'container') return false
    if (task.meetingId) {
      if (this.admissionClosed.has(task.meetingId)) return false
      const meeting = this.get(task.meetingId)
      if (!meeting || meeting.deleting) return false
      if (meeting.status === 'active') return !meeting.stopState
      // 停下等用户时，只放行「不等了」之后仍在跑的那几位
      return meeting.status === 'waiting_user' && meeting.stopState !== 'stopping' && this.flightForTask(task.id)?.meetingId === meeting.id
    }
    return !task.issueId || (!this.holdingIssue(task.issueId) && !this.creating.has(task.issueId))
  }

  subscribe(listener: (meeting: Meeting) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private save(id: string, patch: Partial<Meeting>) {
    const updated = this.store.update(id, patch)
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
    if (!meeting.ownsIssue || !meeting.containerTaskId || !this.taskStore) return
    const task = this.taskStore.get(meeting.containerTaskId)
    if (!task || task.meetingId !== meeting.id || task.meetingTaskRole !== 'container') return
    const status = meeting.status === 'active' ? 'running'
      : meeting.status === 'concluded' ? 'done'
        : meeting.status === 'failed' ? 'failed'
          : meeting.status === 'cancelled' ? 'cancelled' : 'queued'
    if (task.status === status) return
    const updated = this.taskStore.update(task.id, {
      status,
      parked: status === 'queued' ? true : undefined,
      startedAt: status === 'running' ? this.now() : task.startedAt,
      endedAt: status === 'done' || status === 'failed' || status === 'cancelled' ? this.now() : undefined,
      error: status === 'failed' ? meeting.blockedReason : undefined
    })
    if (updated) this.onTaskUpdated?.(updated)
  }

  private isRunActive(id: string, epoch: number): boolean {
    if (this.admissionClosed.has(id)) return false
    if (!this.isEpochCurrent(id, epoch)) return false
    const runState = this.runs.get(id)
    if (runState && (runState.released || runState.epoch !== epoch)) return false
    const meeting = this.store.get(id)
    return !!meeting && meeting.status === 'active' && !meeting.stopState && !meeting.deleting
  }

  private ownedTasks(meeting: Meeting): Task[] {
    if (this.taskStore) return this.taskStore.list().filter((task) => task.meetingId === meeting.id)
    return meeting.participants.flatMap((participant) => {
      const task = this.offices.get(participant.agentId, meeting.id)
      return task?.meetingId === meeting.id ? [task] : []
    })
  }

  private computeUsage(meeting: Meeting): MeetingUsageSummary | undefined {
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

  private refreshUsage(id: string): MeetingUsageSummary | undefined {
    const meeting = this.store.get(id)
    if (!meeting) return undefined
    const usage = this.computeUsage(meeting)
    if (usage && JSON.stringify(usage) !== JSON.stringify(meeting.usage)) {
      try {
        this.save(id, { usage })
      } catch (error) {
        console.error('[Meeting] usage persistence failed', error)
      }
    }
    return usage
  }

  /** 把走过的时间记上账，返回累计值；落不落盘由调用方决定 */
  private accrueActiveMs(id: string): number {
    const base = this.store.get(id)?.activeMs ?? 0
    const clock = this.activeClocks.get(id)
    if (!clock) return base
    const current = this.now()
    const delta = Math.max(0, current - clock.accountedAt)
    clock.accountedAt = current
    return base + delta
  }

  private flushActiveMs(id: string, persist = false): number {
    const meeting = this.store.get(id)
    const base = meeting?.activeMs ?? 0
    if (!this.activeClocks.has(id)) return base
    const next = this.accrueActiveMs(id)
    if (meeting && (persist || next > base)) {
      try {
        this.save(id, { activeMs: next })
      } catch (error) {
        console.error('[Meeting] activeMs persistence failed', error)
      }
    }
    return next
  }

  private async stopExecutions(
    meeting: Meeting,
    expectedEpoch: number,
    tasksOverride?: Task[]
  ): Promise<{ ok: boolean; error?: string; leftover: string[] }> {
    const writePendingExits = (pending: string[] | undefined) => {
      if (!this.isEpochCurrent(meeting.id, expectedEpoch)) return
      if (!this.store.get(meeting.id)) return
      try {
        this.save(meeting.id, { pendingExits: pending?.length ? pending : undefined })
      } catch (error) {
        // P0-1：pendingExits 等展示字段落盘失败只记日志，绝不挡住真实终止
        console.error('[Meeting] pendingExits persistence failed', error)
      }
    }

    const tasks = tasksOverride ?? this.ownedTasks(meeting).filter((task) => task.meetingTaskRole !== 'container')
    if (!tasks.length) {
      if (this.store.get(meeting.id)?.pendingExits) writePendingExits(undefined)
      return { ok: true, leftover: [] }
    }
    if (!this.cancelTask) return { ok: false, error: '会议缺少执行终止接口', leftover: tasks.map((t) => t.agentId ?? t.officeAgentId ?? t.id) }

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
        res = await this.cancelTask!(task.id)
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

  /** P1-1：自然进入 waiting_user 时，对已返回成员走保活释放（detach + parkRetiredSession），不销毁远端会话 */
  private async releaseReturnedSessions(tasks: Task[]): Promise<{ ok: boolean; error?: string; leftover: string[]; failedTasks: Task[] }> {
    if (!tasks.length || !this.releaseSession) return { ok: true, leftover: [], failedTasks: [] }
    const results = await Promise.all(tasks.map(async (task) => {
      let res: { ok: boolean; error?: string }
      try {
        res = await this.releaseSession!(task.id)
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
  private scheduleReleaseRecheck(
    id: string,
    epoch: number,
    initialFailedTasks: Task[],
    initialError: string | undefined,
    initialLeftover: string[]
  ) {
    this.cancelReleaseRecheck(id)
    if (!initialFailedTasks.length || !this.releaseSession) return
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
      if (!this.isEpochCurrent(id, epoch)) return false
      if (this.admissionClosed.has(id) || this.running.has(id) || this.stopping.has(id)
        || this.deleting.has(id) || this.resuming.has(id)) {
        return false
      }
      const cur = this.store.get(id)
      return !!cur && cur.status === 'waiting_user' && !cur.stopState && !cur.deleting
    }

    void (async () => {
      try {
        // 让 start() 的 finally 先完成 running.delete(id)，保证复查首拍与边界超时判断均看到准确运行态
        await Promise.resolve()
        const deadline = this.now() + Math.max(0, this.releaseRecheckTimeoutMs)
        let pendingTasks = [...initialFailedTasks]
        let lastError = initialError ?? '会话断开未确认'
        let lastLeftover = [...initialLeftover]

        while (pendingTasks.length > 0) {
          const remaining = deadline - this.now()
          if (remaining <= 0) break
          const delay = Math.min(Math.max(1, this.releaseRecheckIntervalMs), remaining)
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
            this.save(id, {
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

  private waitForRun(id: string): Promise<boolean> {
    const running = this.runs.get(id)
    if (!running) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), this.stopTimeoutMs)
      void running.done.then(() => { clearTimeout(timer); resolve(true) })
    })
  }

  /* ================================================================ 创建 */

  async createRoom(input: MeetingRoomCreateInput): Promise<Meeting> {
    if (this.issueExists && !this.issueExists(input.issueId)) throw new Error(`Issue 不存在: ${input.issueId}`)
    if (this.forIssue(input.issueId) || this.creating.has(input.issueId)) throw new Error('该 Issue 已有关联会议')
    const container = this.getIssueTask?.(input.issueId)
    if (container?.status === 'running') throw new Error('请先停止该 Issue 的普通执行')
    if (input.kind !== 'idea' && input.kind !== 'review') throw new Error('会议类型无效')
    const topic = input.topic.trim()
    if (!topic) throw new Error('议题不能为空')
    if (input.participants.length < MEETING_ROOM_MIN_MEMBERS || input.participants.length > MEETING_ROOM_MAX_MEMBERS) {
      throw new Error(`参会人数需要 ${MEETING_ROOM_MIN_MEMBERS} 到 ${MEETING_ROOM_MAX_MEMBERS} 位`)
    }
    const seen = new Set<string>()
    const participants: MeetingParticipant[] = input.participants.map((item) => {
      const focus = item.focus?.trim()
      if (focus && focus.length > MEETING_FOCUS_MAX_CHARS) throw new Error(`关注点不能超过 ${MEETING_FOCUS_MAX_CHARS} 字`)
      if (seen.has(item.agentId)) throw new Error('参会成员不能重复')
      seen.add(item.agentId)
      this.assertMember(item.agentId)
      return { agentId: item.agentId, role: 'member', ...(focus ? { focus } : {}) }
    })
    const requested = input.kind === 'review' ? input.sources ?? [] : []
    if (input.kind === 'review' && !requested.length) throw new Error('评审会需要选定要审的东西')

    const brief = input.brief?.trim()
      || container?.prompt?.trim()
      || this.getIssueDescription?.(input.issueId)?.trim()
      || topic
    const workdir = container?.workdir ?? ''
    // 材料与文档先落到会议自己的目录，索引里第一次出现这场会就是完整的：中途被强杀只留下下次启动回收的孤儿文件
    const id = this.store.newMeetingId()
    const memberIds = participants.map((item) => item.agentId)
    this.creating.add(input.issueId)
    try {
      const scratch = this.store.scratchDir(id)
      fs.mkdirSync(scratch, { recursive: true })
      const material = input.kind === 'review'
        ? await snapshotSources({ scratchDir: scratch, workdir, sources: requested, loadMeeting: (otherId) => this.meetingExport(otherId) })
        : undefined
      const doc = createDoc(id, topic, this.now(), material?.original)
      this.store.saveDoc(doc)
      const section = initialSection(input.kind, material?.sources ?? [])
      const room: MeetingRoom = {
        kind: input.kind,
        step: stepOf(section),
        section,
        lapsLeft: 0,
        seats: createSeats(memberIds),
        parallel: isParallelSection(section),
        questions: [],
        sources: material?.sources ?? [],
        ...(input.kind === 'review' && input.worry?.trim() ? { worry: input.worry.trim() } : {}),
        ...(material ? { target: material.target } : {}),
        docRevision: doc.revision,
        docTitle: doc.title,
        counts: countEntries(doc, memberIds, this.countArea(input.kind, material?.target)),
        ...(workdir ? {} : { scratchDir: scratch })
      }
      const ownsIssue = !!container && !!this.isFreshIssue?.(input.issueId)
      const meeting = this.store.create({ issueId: input.issueId, topic, brief, participants }, {
        id,
        flow: MEETING_ROOM_FLOW,
        room,
        round: 1,
        workdir,
        containerTaskId: container?.id,
        ownsIssue,
        activeMs: 0,
        executionEpoch: 0
      })
      if (ownsIssue && container && this.taskStore) {
        const updated = this.taskStore.update(container.id, { meetingId: meeting.id, meetingTaskRole: 'container', parked: true, trigger: 'meeting' })
        if (updated) this.onTaskUpdated?.(updated)
      }
      return this.save(meeting.id, {})!
    } catch (error) {
      try {
        if (!this.store.delete(id)) this.store.discardRoom(id)
      } catch (cleanup) { console.error('[Meeting] failed creation cleanup', cleanup) }
      throw error
    } finally {
      this.creating.delete(input.issueId)
    }
  }

  private assertMember(agentId: string): AgentLike {
    const agent = this.getAgents().find((candidate) => candidate.id === agentId)
    if (!agent) throw new Error(`会议成员不存在: ${agentId}`)
    if (isSystemAgent(agent)) throw new Error(`系统内置 Agent 不能参加会议: ${agent.name}`)
    if (agent.backend.toLowerCase() === 'dsh') throw new Error('DeepSeek Harness 不支持会议续聊')
    return agent
  }

  private countArea(kind: MeetingRoom['kind'], target: MeetingRoom['target']) {
    return kind === 'idea' ? undefined : target === 'document' ? 'doc' as const : 'issue' as const
  }

  private meetingExport(meetingId: string): { title: string; markdown: string } | null {
    const meeting = this.store.get(meetingId)
    const doc = meeting && isRoomMeeting(meeting) ? this.store.getDoc(meetingId) : null
    const memberIds = meeting?.participants.map((item) => item.agentId) ?? []
    if (!meeting || !doc || !doc.entries.some((entry) => resolveEntry(doc, entry, memberIds).status !== 'removed')) return null
    return { title: doc.title, markdown: this.exportText(meeting, doc) }
  }

  private exportText(meeting: Meeting, doc: MeetingDoc): string {
    return exportMarkdown({
      doc,
      kind: meeting.room!.kind,
      target: meeting.room!.target,
      topic: meeting.topic,
      memberIds: meeting.participants.map((item) => item.agentId),
      nameOf: (agentId) => this.agentName(agentId)
    })
  }

  async exportDoc(id: string, target: MeetingExportTarget): Promise<MeetingExportResult> {
    const meeting = this.store.get(id)
    const doc = meeting && isRoomMeeting(meeting) ? this.store.getDoc(id) : null
    if (!meeting || !doc) return { ok: false, error: '这场会没有共用文档' }
    if (target === 'project' && !meeting.workdir) return { ok: false, error: '这场会没有工作区，请另存为文件' }
    if (!this.showSaveDialog) return { ok: false, error: '当前环境无法弹出保存框' }
    try {
      const fileName = `${safeFileName(doc.title)}.md`
      const chosen = await this.showSaveDialog(target === 'project' ? path.join(meeting.workdir!, fileName) : fileName)
      if (!chosen) return { ok: false, cancelled: true }
      await this.writeFile(chosen, this.exportText(meeting, doc))
      return { ok: true, path: chosen }
    } catch (error) {
      return { ok: false, error: `导出失败：${errorText(error)}` }
    }
  }

  /* ================================================================ 启动、继续、暂停 */

  private otherActive(id: string): boolean {
    return this.store.list().some((item) => item.status === 'active' && item.id !== id)
  }

  private isBusyStopping(id: string, meeting: Meeting): boolean {
    return !!meeting.deleting || meeting.stopState === 'stopping' || this.stopping.has(id) || this.deleting.has(id)
  }

  /** 等上一段调度与结束收尾彻底退出 */
  private async idle(id: string): Promise<void> {
    for (;;) {
      const pending = this.runs.get(id)?.done ?? this.closing.get(id)
      if (!pending) return
      await pending
    }
  }

  async start(id: string): Promise<MeetingResult> {
    const meeting = this.store.get(id)
    if (!meeting) return fail('会议不存在')
    if (!isRoomMeeting(meeting)) return fail(LEGACY_MEETING)
    if (this.admissionClosed.has(id) || meeting.stopState || this.isBusyStopping(id, meeting)) return fail(STOP_FIRST)
    if (this.running.has(id)) return { ok: true, meeting }
    if (meeting.status === 'draft' || meeting.status === 'failed') {
      if (this.otherActive(id)) return fail(OTHER_ACTIVE)
      this.save(id, { status: 'active', stopReason: undefined, blockedReason: undefined, pauseRequested: undefined })
    } else if (meeting.status !== 'active') {
      return fail(`会议当前状态不可启动: ${meeting.status}`)
    }
    if (this.otherActive(id)) return fail(OTHER_ACTIVE)
    return this.drive(id)
  }

  private launch(id: string, options?: RunOptions) {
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
        this.save(id, { executionEpoch: epoch })
      } catch (saveError) {
        // epoch 落盘失败时 active 已写盘却没有调度器——不回滚的话重启前没有任何按钮能救活这场会
        const current = this.store.get(id)
        if (current && current.status === 'active' && !this.running.has(id)) {
          try {
            this.save(id, {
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
      const result = await this.run(id, epoch, options)
      const latest = this.store.get(id)
      const externallyStopping = this.stopping.has(id) || this.deleting.has(id) || this.admissionClosed.has(id)
      if (!externallyStopping && latest && this.isEpochCurrent(id, epoch) && latest.status === 'waiting_user') {
        const cleanup = await this.releaseAfterStop(latest, epoch)
        if (cleanup) return { ok: false, error: cleanup, meeting: this.store.get(id) ?? undefined }
      }
      return result
    } finally {
      this.running.delete(id)
      if (this.runs.get(id) === runState) this.runs.delete(id)
      this.activeClocks.delete(id)
      // 暂停请求绑定调度代次：调度器退出后没人再消费它，跨代残留会让下一次「继续」
      // 秒退回 waiting_user（审码判官扫雷 P2：收束期间点暂停的泄漏路径）
      this.pauseRequested.delete(id)
      const after = this.store.get(id)
      if (after?.pauseRequested && this.isEpochCurrent(id, epoch)) {
        try { this.save(id, { pauseRequested: undefined }) } catch {}
      }
      finish()
    }
  }

  /**
   * P1-1 + P0-2：停下等用户时，已返回成员走保活释放（detach + parkRetiredSession）；
   * 仍非终态的任务或未接线 releaseSession 的调用方走严格终止。「不等了」仍在途的执行两者都不碰。
   * 返回错误文案表示清理受阻。
   */
  private async releaseAfterStop(meeting: Meeting, epoch: number): Promise<string | undefined> {
    const id = meeting.id
    const owned = this.ownedTasks(meeting).filter((task) => task.meetingTaskRole !== 'container' && !this.flightForTask(task.id))
    const unreturned: Task[] = []
    const returned: Task[] = []
    for (const task of owned) {
      const notReturned = !this.releaseSession || !TERMINAL_TASK.has(task.status) || task.meetingTaskRole !== 'member'
      if (notReturned) unreturned.push(task)
      else returned.push(task)
    }
    const [stopped, released] = await Promise.all([
      this.stopExecutions(meeting, epoch, unreturned),
      this.releaseReturnedSessions(returned)
    ])
    if (stopped.ok && released.ok) return undefined
    // 全部发言已经返回且仅会话保活释放失败时，不立刻判停止受阻，转入后台有界复查
    if (unreturned.length === 0 && stopped.ok && !released.ok && released.failedTasks.length > 0) {
      if (this.isEpochCurrent(id, epoch)) this.scheduleReleaseRecheck(id, epoch, released.failedTasks, released.error, released.leftover)
      return undefined
    }
    const combinedError = [stopped.error, released.error].filter(Boolean).join('；')
    const combinedLeftover = [...new Set([...stopped.leftover, ...released.leftover])]
    const current = this.store.get(id)
    if (current && current.status !== 'cancelled' && this.isEpochCurrent(id, epoch)) {
      try {
        this.save(id, { stopState: 'failed', blockedReason: combinedError, pendingExits: combinedLeftover.length ? combinedLeftover : undefined })
      } catch (saveErr) {
        console.error('[Meeting] natural waiting_user cleanup failure persistence failed', saveErr)
      }
    }
    return combinedError
  }

  /** 停下时挂着失败确认：继续前先自动收口，收不了口才拦 */
  private async ensureSettled(id: string): Promise<MeetingResult | null> {
    const meeting = this.store.get(id)
    if (!meeting) return fail('会议不存在')
    if (meeting.stopState !== 'failed' && !this.admissionClosed.has(id)) return null
    if (this.otherActive(id)) return fail(OTHER_ACTIVE)
    const epoch = this.currentEpoch(id)
    const settled = await this.settleStop(id, meeting, epoch, { keepFlights: true })
    if (!settled.ok) return settled
    // 收口期间用户可能已点了停止/删除：复核代次与状态后再继续，绝不把已取消/删除中的会议复活
    const after = this.store.get(id)
    if (!after || after.status !== meeting.status || after.stopState || after.deleting
      || !this.isEpochCurrent(id, epoch) || this.stopping.has(id) || this.deleting.has(id)) {
      return { ok: false, error: '会议状态已变化，继续已让位', meeting: after ?? undefined }
    }
    return null
  }

  /** 串行化会改变调度的用户操作 */
  private async locked(id: string, body: () => Promise<MeetingResult>): Promise<MeetingResult> {
    if (this.resuming.has(id)) return fail('上一个操作还在处理，稍等')
    this.resuming.add(id)
    try {
      if (this.store.get(id)?.status !== 'active') await this.idle(id)
      return await body()
    } finally {
      this.resuming.delete(id)
    }
  }

  async resume(id: string): Promise<MeetingResult> {
    const meeting = this.store.get(id)
    if (!meeting) return fail('会议不存在')
    if (!isRoomMeeting(meeting)) return fail(LEGACY_MEETING)
    if (meeting.status === 'active' && this.isPauseRequested(id)) return this.withdrawPause(id)
    if (meeting.status !== 'waiting_user') return fail('会议不在 waiting_user')
    if (this.isBusyStopping(id, meeting)) return fail(STOP_FIRST)
    let started = false
    const prepared = await this.locked(id, async () => {
      const blocked = await this.ensureSettled(id)
      if (blocked) return blocked
      const current = this.store.get(id)
      if (!current || current.status !== 'waiting_user') return fail('会议状态已变化，继续已让位')
      const room = current.room!
      if (room.waiting !== 'paused' && room.waiting !== 'restarted' && room.waiting !== 'trouble') return fail('现在没有要接着做的事，请在会议里继续')
      if (this.otherActive(id)) return fail(OTHER_ACTIVE)
      // 这一段里已经说完的人（含不等了之后才到的）不重说
      const spoken = this.spokenThisSection(current)
      const seats = room.seats.map((seat): MeetingSeat => {
        const turnId = spoken.get(seat.agentId)
        if (turnId && seat.state !== 'done') return { agentId: seat.agentId, state: 'done', turnId }
        const retry = seat.state === 'failed' || seat.state === 'stuck' || seat.state === 'speaking' || (room.waiting === 'trouble' && seat.state === 'skipped')
        if (!retry) return seat
        const flight = this.flightOf(id, seat.agentId)
        if (flight) flight.skipped = false
        return { agentId: seat.agentId, state: 'waiting' as const }
      })
      this.save(id, {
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
    const meeting = this.store.get(id)
    if (!meeting || meeting.status !== 'active') return { ok: false, error: '会议不在 active' }
    if (this.admissionClosed.has(id) || meeting.stopState || this.isBusyStopping(id, meeting)) {
      return { ok: false, error: '会议正在停止或删除' }
    }
    this.pauseRequested.add(id)
    if (!this.running.has(id)) {
      this.stopAt(id, 'paused', meeting.room?.lapsLeft ?? 0)
      this.pauseRequested.delete(id)
    } else {
      // 立即可见：在途成员继续说完当前这段，之后零新派发
      this.save(id, { pauseRequested: true })
    }
    return { ok: true, meeting: this.store.get(id) ?? meeting }
  }

  private isPauseRequested(id: string): boolean {
    return this.pauseRequested.has(id) || !!this.store.get(id)?.pauseRequested
  }

  /** 正在暂停时点继续：撤回暂停。在途的人照常说完，不重新派 */
  private withdrawPause(id: string): MeetingResult {
    const meeting = this.store.get(id)!
    if (this.admissionClosed.has(id) || meeting.stopState || this.isBusyStopping(id, meeting)) return fail(STOP_FIRST)
    this.pauseRequested.delete(id)
    this.save(id, { pauseRequested: undefined })
    this.runs.get(id)?.wake()
    return { ok: true, meeting: this.store.get(id) ?? undefined }
  }

  /* ================================================================ 段执行 */

  private async run(id: string, epoch: number, options: RunOptions): Promise<MeetingResult> {
    this.activeClocks.set(id, { accountedAt: this.now() })
    try {
      await this.closing.get(id)
      for (;;) {
        const outcome = await this.runSection(id, epoch, options.only)
        const meeting = this.store.get(id)
        if (outcome === 'aborted' || !meeting || !this.isRunActive(id, epoch)) return { ok: true, meeting: meeting ?? undefined }
        const room = meeting.room!
        // 发言已落盘但当时没写进文档的，停下或换段之前补上
        const failure = this.replayUnapplied(id)
        if (outcome === 'paused') return this.stopAt(id, 'paused', room.lapsLeft)
        if (options.returnTo) return this.finishPartial(id, options.returnTo, failure)
        if (this.isPauseRequested(id)) return this.stopAt(id, 'paused', room.lapsLeft)
        const current = this.store.get(id)!.room!
        const settled = !failure && this.sectionSettled(current)
        if (settled) this.finalizeSection(id, current.section)
        const move = afterSection(current.section, current.lapsLeft, settled)
        if (move.type === 'wait') return this.stopAt(id, move.waiting, move.lapsLeft, failure)
        this.startSection(id, move.section, move.lapsLeft)
      }
    } catch (error) {
      const current = this.store.get(id)
      if (!current || current.status !== 'active' || current.deleting || !this.isEpochCurrent(id, epoch) || this.admissionClosed.has(id)) {
        if (current?.status === 'waiting_user') console.error('[Meeting] post-commit error ignored to preserve settled meeting status', error)
        return { ok: true, meeting: current ?? undefined }
      }
      console.error('[Meeting] section run failed', error)
      this.stopAt(id, 'trouble', current.room?.lapsLeft ?? 0, errorText(error))
      return { ok: false, error: errorText(error), meeting: this.store.get(id) ?? undefined }
    } finally {
      this.flushActiveMs(id, true)
      this.refreshUsage(id)
      this.activeClocks.delete(id)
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
  private spokenThisSection(meeting: Meeting): Map<string, string> {
    return new Map(this.store.turns(meeting.id)
      .filter((turn) => turn.purpose === 'speech' && turn.status === 'done' && turn.round === meeting.round)
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
      .map((turn) => [turn.agentId, turn.id]))
  }

  private eligible(meeting: Meeting, agentId: string, only?: ReadonlySet<string>): boolean {
    if (only) return only.has(agentId)
    // 确认审什么：只由第一位成员去找
    return meeting.room!.section.kind !== 'scope' || agentId === meeting.participants[0].agentId
  }

  private async runSection(id: string, epoch: number, only?: Set<string>): Promise<'complete' | 'paused' | 'aborted'> {
    const run = this.runs.get(id)!
    const waits = new Map<string, Promise<void>>()
    for (;;) {
      if (!this.isRunActive(id, epoch)) return 'aborted'
      const meeting = this.store.get(id)!
      const room = meeting.room!
      const pending = room.seats
        .filter((seat) => (seat.state === 'waiting' || seat.state === 'next') && !waits.has(seat.agentId) && this.eligible(meeting, seat.agentId, only))
        .map((seat) => seat.agentId)
      const paused = this.isPauseRequested(id)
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
    const meeting = this.store.get(id)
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
    if (changed) this.patchRoom(id, { seats })
  }

  private runSeat(id: string, epoch: number, agentId: string): Promise<void> {
    const run = this.runs.get(id)!
    const token = { skipped: false }
    let resolveSkip!: () => void
    const skipped = new Promise<void>((resolve) => { resolveSkip = resolve })
    run.skips.set(agentId, () => { token.skipped = true; resolveSkip() })
    this.setSeat(id, agentId, { state: 'speaking', turnId: undefined, error: undefined, doing: '正在想', lastActivityAt: this.now() })
    const work = this.performSeat(id, epoch, agentId, token).catch((error) => {
      console.error('[Meeting] speech dispatch failed', error)
      if (!token.skipped && this.isRunActive(id, epoch)) this.setSeat(id, agentId, { state: 'failed', doing: undefined, error: errorText(error) })
    })
    return Promise.race([work, skipped, run.releasePromise])
  }

  private async performSeat(id: string, epoch: number, agentId: string, token: { skipped: boolean }): Promise<void> {
    const previous = this.flightOf(id, agentId)
    if (previous) {
      const meeting = this.store.get(id)!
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
      this.setSeat(id, agentId, { turnId: previous.turnId, doing: previous.doing ?? '正在把上一段说完' })
      this.armStuck(previous)
      await previous.settled
      if (token.skipped || !this.isRunActive(id, epoch)) return
      if (this.isPauseRequested(id)) {
        this.setSeat(id, agentId, { state: 'waiting', turnId: undefined, doing: undefined })
        return
      }
      this.setSeat(id, agentId, { state: 'speaking', turnId: undefined, doing: '正在想', lastActivityAt: this.now() })
    }
    if (!this.isRunActive(id, epoch)) return
    await this.startFlight(id, agentId).settled
  }

  private adopt(meeting: Meeting, flight: Flight) {
    flight.skipped = false
    flight.round = meeting.round
    flight.section = meeting.room!.section
    const turn = this.store.getTurn(meeting.id, flight.turnId)
    if (turn?.room) this.store.updateTurn(meeting.id, turn.id, { round: meeting.round, room: { ...turn.room, section: flight.section, late: true } })
    this.setSeat(meeting.id, flight.agentId, { turnId: flight.turnId, doing: flight.doing ?? '正在想' })
    this.armStuck(flight)
    this.notifyTurns(meeting.id)
  }

  private lastSectionN(id: string, kind: 'lap' | 'final', current: MeetingSection): number {
    return this.store.turns(id).reduce(
      (max, turn) => turn.room && !turn.room.late && turn.room.section.kind === kind ? Math.max(max, turn.room.section.n) : max,
      current.kind === kind ? current.n : 0
    )
  }

  private startSection(id: string, section: MeetingSection, lapsLeft: number) {
    const meeting = this.store.get(id)!
    const room = meeting.room!
    let order = meeting.participants.map((item) => item.agentId)
    if (section.kind === 'lap') order = rotateOrder(order, this.pendingAddressee(meeting))
    const round = meeting.round + 1
    this.save(id, {
      status: 'active',
      round,
      stopReason: undefined,
      blockedReason: undefined,
      pauseRequested: undefined,
      room: { ...room, section, step: stepOf(section), waiting: undefined, lapsLeft, seats: createSeats(order), parallel: isParallelSection(section) }
    })
    const late = this.pendingLate.get(id)
    if (late?.size) {
      for (const turnId of late) {
        const turn = this.store.getTurn(id, turnId)
        if (turn?.room) this.store.updateTurn(id, turnId, { room: { ...turn.room, section } })
      }
      this.pendingLate.delete(id)
      this.notifyTurns(id)
    }
  }

  /** 用户最近一次点名（上一段开始之后说的） */
  private pendingAddressee(meeting: Meeting): string | undefined {
    const turns = this.store.turns(meeting.id)
    const speeches = turns.filter((turn) => turn.purpose === 'speech' && turn.round === meeting.round)
    const since = speeches.length ? Math.min(...speeches.map((turn) => turn.sequence ?? 0)) : 0
    return turns
      .filter((turn) => turn.purpose === 'chair' && turn.room?.addressedTo && (turn.sequence ?? 0) > since)
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
      .at(-1)?.room?.addressedTo
  }

  private finalizeSection(id: string, section: MeetingSection) {
    if (section.kind !== 'first' && section.kind !== 'lap') return
    const meeting = this.store.get(id)
    const doc = this.store.getDoc(id)
    if (!meeting || !doc) return
    const next = bumpDisputeLaps(doc, meeting.participants.map((item) => item.agentId), `section:${meeting.round}`)
    if (next === doc) return
    this.store.saveDoc(next)
    this.syncDoc(id, next)
  }

  private stopAt(id: string, waiting: MeetingRoomWaiting, lapsLeft: number, reason?: string): MeetingResult {
    const current = this.store.get(id)!
    const room = current.room!
    this.pauseRequested.delete(id)
    const failures = room.seats.filter((seat) => seat.state === 'failed' && seat.error).map((seat) => `${this.agentName(seat.agentId)}：${seat.error}`)
    const updated = this.save(id, {
      status: 'waiting_user',
      stopReason: waiting === 'paused' ? 'user_pause' : waiting === 'trouble' ? 'failed' : undefined,
      blockedReason: waiting === 'paused' ? '用户请求暂停'
        : waiting === 'trouble' ? reason ?? (failures.join('；') || '这一段没有人说成')
          : undefined,
      pauseRequested: undefined,
      activeMs: this.flushActiveMs(id, false),
      usage: this.computeUsage(current),
      currentTurn: undefined,
      currentTurns: undefined,
      room: { ...room, waiting, lapsLeft, seats: room.seats.map((seat) => seat.state === 'next' ? { ...seat, state: 'waiting' } : seat) }
    })!
    // 停下之前迟到的已经到了
    if (this.promoteLate(id)) this.settleTrouble(id)
    return { ok: true, meeting: this.store.get(id) ?? updated }
  }

  /**
   * 停下时，不等了的人如果本段的发言已经到了，座位改成说完。
   * 这一段还没走完（暂停、重启、出故障、等回答或确认）时，那条发言也归回这一段。
   */
  private promoteLate(id: string): boolean {
    const meeting = this.store.get(id)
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
      const turn = unfinished ? this.store.getTurn(id, turnId) : null
      if (turn?.room?.late && (turn.room.section.kind !== room.section.kind || turn.room.section.n !== room.section.n)) {
        this.store.updateTurn(id, turnId, { room: { ...turn.room, section: room.section } })
        this.pendingLate.get(id)?.delete(turnId)
        relabeled = true
      }
      return { agentId: seat.agentId, state: 'done', turnId }
    })
    if (promoted) this.patchRoom(id, { seats })
    if (relabeled) this.notifyTurns(id)
    return promoted
  }

  /** 停在出故障时，已经没有要处理的失败（或有人说成了）且拿到了该拿的内容：转到这一段的正常停点 */
  private settleTrouble(id: string) {
    const meeting = this.store.get(id)
    const room = meeting?.room
    if (!meeting || !room || meeting.status !== 'waiting_user' || room.waiting !== 'trouble') return
    const open = room.seats.some((seat) => (seat.state === 'waiting' || seat.state === 'next' || seat.state === 'speaking' || seat.state === 'stuck')
      && this.eligible(meeting, seat.agentId))
    if (open || !this.sectionSettled(room)) return
    const move = afterSection(room.section, 1, true)
    if (move.type !== 'wait') return
    this.finalizeSection(id, room.section)
    this.save(id, { stopReason: undefined, blockedReason: undefined, room: { ...this.store.get(id)!.room!, waiting: move.waiting, lapsLeft: 0 } })
  }

  /** 停下时只补了一位：回到原来的停下状态 */
  private finishPartial(id: string, returnTo: MeetingRoomWaiting, failure?: string): MeetingResult {
    const meeting = this.store.get(id)!
    const room = meeting.room!
    if (this.isPauseRequested(id) || returnTo === 'paused' || returnTo === 'restarted') {
      return this.stopAt(id, this.isPauseRequested(id) ? 'paused' : returnTo, room.lapsLeft)
    }
    if (failure || !this.sectionSettled(room)) return this.stopAt(id, 'trouble', room.lapsLeft, failure)
    if (returnTo !== 'trouble') return this.stopAt(id, returnTo, 0)
    this.finalizeSection(id, room.section)
    const move = afterSection(room.section, 1, true)
    return this.stopAt(id, move.type === 'wait' ? move.waiting : 'talk', 0)
  }

  /* ================================================================ 在途发言 */

  private flightOf(id: string, agentId: string): Flight | undefined {
    return this.flights.get(id)?.get(agentId)
  }

  private abortFlights(id: string, agentId?: string) {
    for (const flight of this.flights.get(id)?.values() ?? []) {
      if (agentId && flight.agentId !== agentId) continue
      clearTimeout(flight.stuckTimer)
      flight.abort.abort()
      this.flights.get(id)!.delete(flight.agentId)
    }
    if (!agentId) this.pendingLate.delete(id)
  }

  private flightAlive(flight: Flight): boolean {
    if (flight.abort.signal.aborted || this.admissionClosed.has(flight.meetingId)) return false
    const meeting = this.store.get(flight.meetingId)
    return !!meeting && !meeting.deleting && meeting.stopState !== 'stopping'
      && (meeting.status === 'active' || meeting.status === 'waiting_user')
  }

  private startFlight(id: string, agentId: string): Flight {
    const meeting = this.store.get(id)!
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
      lastActivityAt: this.now()
    }
    let members = this.flights.get(id)
    if (!members) this.flights.set(id, members = new Map())
    members.set(agentId, flight)
    // 输入在派发的同一拍生成：同时说的几位看到同一份快照
    const build = this.speechBuilder(flight)
    flight.settled = this.runFlight(flight, build)
      .catch((error): FlightResult => ({ state: 'failed', error: errorText(error) }))
      .then((result) => {
        try { this.onFlightSettled(flight, result) } catch (error) { console.error('[Meeting] speech settlement failed', error) }
        return result
      })
    this.armStuck(flight)
    return flight
  }

  private speechBuilder(flight: Flight): (forceFull: boolean) => PreparedSpeech {
    const meeting = structuredClone(this.store.get(flight.meetingId)!)
    const room = meeting.room!
    const id = meeting.id
    const participant = meeting.participants.find((item) => item.agentId === flight.agentId)!
    const memberIds = meeting.participants.map((item) => item.agentId)
    const nameOf = (agentId: string) => this.agentName(agentId)
    const doc = this.store.getDoc(id) ?? createDoc(id, meeting.topic, this.now())
    const scratch = this.store.scratchDir(id)
    const own = this.store.turns(id).filter((turn) => turn.agentId === flight.agentId && turn.status === 'done' && turn.purpose === 'speech')
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
    const last = own.at(-1)
    const lastSequence = last?.sequence ?? 0
    const userMessages = this.store.turns(id)
      .filter((turn) => turn.purpose === 'chair' && turn.status === 'done' && (turn.sequence ?? 0) > lastSequence)
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
      .map((turn) => this.store.getTurn(id, turn.id)?.body ?? turn.summary ?? '')
    const failedOps = (last?.room?.changes ?? [])
      // 「其余都同意」跳过了本人仍有效的反对时，也要让他本人知道
      .filter((change) => !change.ok || (change.op === 'agree_rest' && change.note))
      .map((change) => `${OP_LABEL[change.op]}「${change.title}」：${change.note ?? '没有生效'}`)
    const userChanges = userChangesSince(doc, last?.startedAt ?? 0)
    const shown = flight.kind === 'final' ? reviewVersions(doc, memberIds) : undefined
    const rendered = renderDocForMember(doc, memberIds, nameOf)
    const excludeRound = room.parallel ? meeting.round : undefined
    const nameList = memberIds.filter((agentId) => agentId !== flight.agentId).map(nameOf)
    const scopeText = room.scope?.confirmed ? room.scope.text : undefined
    return (forceFull) => {
      const history = assembleRoomHistory(this.store, id, {
        kind: room.kind,
        nameOf,
        excludeRound,
        deliveredTurnIds: forceFull ? undefined : this.priorDeliveredTurnIds(id, participant),
        reportPath: (turnId) => path.join(scratch, 'reports', `${turnId}.md`)
      })
      const prompt = roomSpeechPrompt({
        kind: room.kind,
        section: flight.kind,
        sectionTitle: sectionTitle(flight.section, room.kind),
        target: room.target,
        memberName: nameOf(flight.agentId),
        others: nameList,
        topic: meeting.topic,
        brief: meeting.brief,
        focus: participant.focus,
        worry: room.worry,
        materials: describeMaterials(scratch, room.sources),
        questions: room.questions.map((question) => ({ name: nameOf(question.agentId), text: question.text, answer: question.answer })),
        questionsSkipped: room.questionsSkipped,
        scopeText,
        history: history.text,
        historyIncremental: history.incremental,
        doc: rendered,
        review: shown ? Object.entries(shown).map(([entryId, version]) => {
          const entry = doc.entries.find((item) => item.id === entryId)!
          return { id: entryId, version, title: entry.title, ...(entry.removed ? { removal: removalLine(doc, entry, false, nameOf) } : {}) }
        }) : undefined,
        userChanges,
        failedOps,
        userMessages,
        investigators: this.investigatorNames(flight.agentId),
        transport: this.transportFor(flight.agentId)
      })
      return { prompt, delivery: { ...history.delivery, ...(shown ? { shown } : {}) }, contextVersion: history.delivery.publicVersion ?? 0 }
    }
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
        const meeting = this.store.get(id)!
        const speaker = this.getAgents().find((candidate) => candidate.id === flight.agentId)
        this.store.appendTurn({
          id: turnId,
          meetingId: id,
          round: flight.round,
          phase: phaseOf(flight.kind),
          purpose: 'speech',
          agentId: flight.agentId,
          officeTaskId: '',
          sessionTaskId: this.offices.get(flight.agentId, id)?.id,
          status: 'pending',
          startedAt: this.now(),
          speaker: { name: speaker?.name ?? flight.agentId, role: 'member', platform: speaker?.backend ?? 'unknown' },
          executionEpoch: meeting.executionEpoch,
          mirror: { state: 'pending', attempts: 0 },
          room: { section: flight.section, attempt }
        })
        this.store.updateTurn(id, turnId, { contextVersion: prepared.contextVersion, delivery: prepared.delivery, deliveryState: 'prepared' })
        if (!flight.skipped && flight.round === meeting.round) this.setSeat(id, flight.agentId, { turnId })
        this.notifyTurns(id)
        const input = repeated
          ? { ...prepared, prompt: `${prepared.prompt}\n\n【注意】你上一次返回的内容和你更早的一条发言一字不差。请针对本次要求重新发言。` }
          : prepared
        const text = await this.invoke(flight, turnId, input, build)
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
          const turn = this.store.getTurn(id, turnId)
          // 发言已经落成 done：后面哪次写入出错都不算他没说成，更不能让他重说
          if (turn?.status === 'done') {
            console.error('[Meeting] speech follow-up write failed', error)
            return { state: 'done' }
          }
          if (turn) {
            this.store.updateTurn(id, turnId, {
              status: cancelled || deferred ? 'cancelled' : 'failed',
              endedAt: this.now(),
              error: plainError(reason),
              deliveryState: 'failed',
              mirror: { state: 'skipped' }
            })
            this.notifyTurns(id)
          }
        } catch (storageError) {
          console.error('[Meeting] failed/cancelled turn persistence error', storageError)
        }
        this.refreshUsage(id)
        if (cancelled) return { state: 'cancelled', error: reason }
        if (deferred) return { state: 'deferred' }
        const meeting = this.store.get(id)!
        // 不等了、暂停或已停下时不再发起新的派发
        if (attempt === 0 && !flight.skipped && meeting.status === 'active' && !this.isPauseRequested(id)) continue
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
    const previous = this.store.turns(id)
      .filter((turn) => turn.agentId === agentId && turn.status === 'done' && turn.purpose === 'speech')
      .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
      .at(-1)
    const body = previous ? this.store.getTurn(id, previous.id)?.body : undefined
    return body !== undefined && isRepeatedSpeech(visibleSpeech(body), visibleSpeech(text))
  }

  /** 一次派发（含远端会话失效后的一次全量重建） */
  private async invoke(flight: Flight, turnId: string, prepared: PreparedSpeech, build: (forceFull: boolean) => PreparedSpeech): Promise<string> {
    const id = flight.meetingId
    const meeting = this.store.get(id)!
    const workdir = meeting.workdir || this.store.scratchDir(id)
    const signal = flight.abort.signal
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('会议执行已终止'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    void aborted.catch(() => {})
    const send = async (prompt: string) => {
      const call = this.offices.followUp(flight.agentId, prompt, {
        collectFinal: true,
        meetingTurn: true,
        meetingId: id,
        workdir,
        signal,
        onExecution: (identity) => {
          // 晚到或已释放回调直接丢弃，不改状态、不抛异常污染底层 runner
          if (!this.flightAlive(flight) || flight.turnId !== turnId) return
          flight.taskId = identity.taskId
          this.updateParticipantSessionTask(id, flight.agentId, identity.taskId)
          const detail = this.store.getTurn(id, turnId)
          if (!detail) return
          const dispatchedAt = this.now()
          this.store.updateTurn(id, turnId, {
            status: 'speaking',
            sessionTaskId: identity.taskId,
            runId: identity.runId,
            executionTurnId: identity.turnId,
            deliveredAt: dispatchedAt,
            deliveryState: 'dispatched',
            delivery: { ...detail.delivery, attempts: [...(detail.delivery?.attempts ?? []), { ...identity, dispatchedAt }] }
          })
          this.notifyTurns(id)
        }
      })
      // 提前挂无害兜底消费，防止终止信号先胜出后底层 promise 晚到 reject 引发 unhandledRejection
      void call.then(() => {}, () => {})
      return Promise.race([call, aborted])
    }
    try {
      let result = await send(prepared.prompt)
      // P1-1：远端会话已销毁或恢复失败 → 清掉失效 sessionId，重新引导，并投递全量上下文（只重建一次）
      if (!result.ok && (result.sessionInvalid === true || isSessionInvalidError(result.error ?? '')) && this.flightAlive(flight)) {
        const staleTaskId = result.taskId ?? this.offices.get(flight.agentId, id)?.id
        if (staleTaskId && this.cancelTask) {
          try { await this.cancelTask(staleTaskId) } catch {}
        }
        if (typeof this.offices.invalidateSession === 'function') this.offices.invalidateSession(flight.agentId, id)
        else if (staleTaskId && this.taskStore) {
          try { this.taskStore.update(staleTaskId, { sessionId: undefined, terminatedRunId: undefined }) } catch {}
        }
        if (!this.flightAlive(flight)) throw new Error('会议执行已终止')
        // 暂停后零新派发：不等了、正在暂停或会议已停下时不重发
        if (flight.skipped || this.isPauseRequested(id) || this.store.get(id)?.status !== 'active') throw new DeferredDispatch()
        const full = build(true)
        this.store.updateTurn(id, turnId, { contextVersion: full.contextVersion, delivery: full.delivery, deliveryState: 'prepared' })
        result = await send(full.prompt)
      }
      const sessionTaskId = result.taskId ?? this.offices.get(flight.agentId, id)?.id
      if (sessionTaskId && this.flightAlive(flight)) {
        flight.taskId = sessionTaskId
        this.updateParticipantSessionTask(id, flight.agentId, sessionTaskId)
      }
      if (!result.ok) throw new Error(result.error || `${this.agentName(flight.agentId)} 发言失败`)
      return result.finalText?.trim() ?? ''
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  /** 发言先以原始正文落 done，再把操作写进共用文档 */
  private publish(flight: Flight, turnId: string, raw: string, attempt: number) {
    const id = flight.meetingId
    const meeting = this.store.get(id)!
    const room = meeting.room!
    let section = flight.section
    if (flight.skipped) {
      if (meeting.status === 'active' && meeting.round > flight.round) section = room.section
      else {
        section = upcomingSection(room.section, this.lastSectionN(id, 'lap', room.section))
        let late = this.pendingLate.get(id)
        if (!late) this.pendingLate.set(id, late = new Set())
        late.add(turnId)
      }
    }
    const parts = splitMeetingSpeech(raw)
    const data = parseSpeechData(parts.data)
    const replyTo = data.ok ? resolveReplyTo(data.replyTo, this.memberNames(meeting)) : undefined
    const gist = speechGist(parts.text || parts.report?.title || '')
    const current = this.store.getTurn(id, turnId)!
    const session = this.offices.get(flight.agentId, id)
    this.store.updateTurn(id, turnId, {
      status: 'done',
      sessionTaskId: flight.taskId ?? session?.id,
      endedAt: this.now(),
      summary: (parts.text || parts.report?.title || '').slice(0, 500),
      publicVersion: publicVersion(this.store, id) + 1,
      deliveryState: 'accepted',
      deliveredAt: current.deliveredAt ?? this.now(),
      ...(current.delivery ? { delivery: { ...current.delivery, ...(session?.sessionId ? { providerSessionId: session.sessionId } : {}) } } : {}),
      room: { section, attempt, ...(gist ? { gist } : {}), ...(replyTo ? { replyTo } : {}), ...(flight.late ? { late: true } : {}) }
    }, raw)
    if (parts.report) {
      try {
        const directory = path.join(this.store.scratchDir(id), 'reports')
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
    this.mirrorTurn(this.store.get(id)!, turnId)
    this.notifyTurns(id)
    this.refreshUsage(id)
  }

  /** 把一条已完成发言写进文档；按 appliedTurnIds 去重，可重复执行 */
  private applyTurn(id: string, turnId: string) {
    const meeting = this.store.get(id)
    const turn = this.store.getTurn(id, turnId)
    const doc = this.store.getDoc(id)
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
        agentId: turn.agentId, turnId, at: this.now(), section: kind, kind: room.kind, target: room.target, shown,
        memberIds: meeting.participants.map((item) => item.agentId)
      })
      next = applied.doc
      changes = applied.changes
    }
    if (changes.length) this.store.updateTurn(id, turnId, { room: { ...turn.room, changes } })
    const saved = { ...next, appliedTurnIds: [...next.appliedTurnIds, turnId] }
    // 问题和范围先落盘再记「已写入」，写失败直接抛出：记号没落下，之后还能补
    if (roomPatch) this.save(id, { room: { ...this.store.get(id)!.room!, ...roomPatch } })
    this.store.saveDoc(saved)
    this.syncDoc(id, saved)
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
  private replayUnapplied(id: string): string | undefined {
    const doc = this.store.getDoc(id)
    if (!doc) return undefined
    const applied = new Set(doc.appliedTurnIds)
    let failure: string | undefined
    for (const turn of this.store.turns(id)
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
  private rebuildAsks(id: string) {
    for (const turn of this.store.turns(id)
      .filter((item) => item.status === 'done' && item.purpose === 'speech' && (item.phase === 'question' || item.phase === 'scope'))
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))) {
      const meeting = this.store.get(id)!
      const kind = turn.phase === 'scope' ? 'scope' as const : 'questions' as const
      if (kind === 'scope' ? meeting.room!.scope : meeting.room!.questions.some((question) => question.agentId === turn.agentId)) continue
      const body = this.store.getTurn(id, turn.id)?.body
      const patch = body === undefined ? undefined : this.askPatch(meeting, turn.agentId, kind, body)
      if (patch) this.patchRoom(id, patch)
    }
  }

  /** 进度统计跟着文档走：只在对不上时写一次 */
  private syncStats(id: string) {
    const meeting = this.store.get(id)
    const doc = this.store.getDoc(id)
    if (!meeting?.room || !doc) return
    const counts = countEntries(doc, meeting.participants.map((item) => item.agentId), this.countArea(meeting.room.kind, meeting.room.target))
    if (doc.revision !== meeting.room.docRevision || doc.title !== meeting.room.docTitle || JSON.stringify(counts) !== JSON.stringify(meeting.room.counts)) this.syncDoc(id, doc)
  }

  private syncDoc(id: string, doc: MeetingDoc) {
    const meeting = this.store.get(id)
    if (!meeting?.room) return
    const memberIds = meeting.participants.map((item) => item.agentId)
    this.patchRoom(id, {
      docRevision: doc.revision,
      docTitle: doc.title,
      counts: countEntries(doc, memberIds, this.countArea(meeting.room.kind, meeting.room.target))
    })
  }

  private onFlightSettled(flight: Flight, result: FlightResult) {
    const id = flight.meetingId
    clearTimeout(flight.stuckTimer)
    this.flushActiveMs(id)
    const members = this.flights.get(id)
    if (members?.get(flight.agentId) === flight) members.delete(flight.agentId)
    const meeting = this.store.get(id)
    if (!meeting?.room || result.state === 'cancelled') return
    const seat = meeting.room.seats.find((item) => item.agentId === flight.agentId)
    const current = flight.round === meeting.round
    if (result.state === 'deferred') {
      if (seat && current && !flight.skipped && seat.state !== 'skipped') {
        this.setSeat(id, flight.agentId, { state: 'waiting', turnId: undefined, doing: undefined, error: undefined })
      }
    } else if (seat && !flight.skipped && current && seat.state !== 'skipped') {
      this.setSeat(id, flight.agentId, { state: result.state, turnId: flight.turnId, doing: undefined, error: result.error })
    } else if (seat?.state === 'skipped' && result.state === 'failed') {
      this.setSeat(id, flight.agentId, { state: 'failed', doing: undefined, error: `迟到的回复没拿到：${result.error}` })
    }
    // 停下后迟到的到了：本段的算他说完；出故障停着的可能就此走得下去
    this.promoteLate(id)
    this.settleTrouble(id)
    const stopped = this.store.get(id)!
    // 上一段可能还在释放会话（那时已把在途成员排除在外），等它退出后再单独释放
    if (stopped.status === 'waiting_user') {
      void (this.runs.get(id)?.done ?? Promise.resolve()).then(() => {
        if (this.store.get(id)?.status === 'waiting_user' && !this.runs.has(id)) return this.releaseLate(id, flight)
      })
    }
    this.runs.get(id)?.wake()
  }

  /** 调度器已退出后才返回的成员：单独释放他的会话 */
  private async releaseLate(id: string, flight: Flight) {
    const meeting = this.store.get(id)
    if (!meeting) return
    const epoch = this.currentEpoch(id)
    const tasks = this.ownedTasks(meeting).filter((task) => task.id === flight.taskId || (task.meetingTaskRole === 'investigation' && task.parentTaskId === flight.taskId))
    if (!tasks.length) return
    try {
      const returned = tasks.filter((task) => this.releaseSession && task.meetingTaskRole === 'member' && TERMINAL_TASK.has(task.status))
      const others = tasks.filter((task) => !returned.includes(task))
      if (others.length) await this.stopExecutions(meeting, epoch, others)
      const released = await this.releaseReturnedSessions(returned)
      if (!released.ok && this.isEpochCurrent(id, epoch) && !this.running.has(id)) {
        this.scheduleReleaseRecheck(id, epoch, released.failedTasks, released.error, released.leftover)
      }
    } catch (error) {
      console.error('[Meeting] late session release failed', error)
    }
  }

  /* ---------------- 座位与动静 ---------------- */

  private patchRoom(id: string, patch: Partial<MeetingRoom>) {
    const room = this.store.get(id)?.room
    if (!room) return
    try {
      this.save(id, { room: { ...room, ...patch } })
    } catch (error) {
      console.error('[Meeting] room progress persistence failed', error)
    }
  }

  private setSeat(id: string, agentId: string, patch: Partial<MeetingSeat>) {
    const room = this.store.get(id)?.room
    if (!room) return
    const seats = room.seats.map((seat) => {
      if (seat.agentId !== agentId) return seat
      const next: Record<string, unknown> = { ...seat, ...patch }
      for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key]
      return next as unknown as MeetingSeat
    })
    this.patchRoom(id, { seats })
  }

  private armStuck(flight: Flight, delay = this.quietMs) {
    clearTimeout(flight.stuckTimer)
    if (delay === this.quietMs) flight.lastActivityAt = this.now()
    flight.stuckTimer = setTimeout(() => {
      if (flight.abort.signal.aborted || flight.skipped) return
      const idle = this.now() - flight.lastActivityAt
      if (idle < this.quietMs) {
        this.armStuck(flight, Math.max(1, this.quietMs - idle))
        return
      }
      const seat = this.store.get(flight.meetingId)?.room?.seats.find((item) => item.agentId === flight.agentId)
      if (seat?.state === 'speaking') this.setSeat(flight.meetingId, flight.agentId, { state: 'stuck' })
    }, Math.min(delay, 2_147_483_647))
    flight.stuckTimer.unref?.()
  }

  /** 运行事件的只读观察口：只更新「正在做什么」与动静时间，不影响任何执行 */
  observeTaskEvent(taskId: string, event: { kind: string; type?: string; data?: unknown }) {
    if (!this.flights.size) return
    const flight = this.flightForTask(taskId)
    if (!flight) return
    flight.lastActivityAt = this.now()
    flight.doing = describeActivity(event) ?? flight.doing
    if (flight.skipped) return
    const seat = this.store.get(flight.meetingId)?.room?.seats.find((item) => item.agentId === flight.agentId)
    if (seat?.state === 'stuck') {
      this.setSeat(flight.meetingId, flight.agentId, { state: 'speaking', doing: flight.doing, lastActivityAt: flight.lastActivityAt })
      this.armStuck(flight)
    } else if (seat?.state === 'speaking') this.scheduleSeatFlush(flight.meetingId)
  }

  private scheduleSeatFlush(id: string) {
    let entry = this.seatFlush.get(id)
    if (!entry) this.seatFlush.set(id, entry = { last: 0 })
    if (entry.timer) return
    const pending = entry
    pending.timer = setTimeout(() => {
      pending.timer = undefined
      pending.last = Date.now()
      // 用时跟着进展走：界面能看到在涨，应用被强杀也只丢最后一小段。和座位一起一次写完
      const activeMs = this.accrueActiveMs(id)
      const meeting = this.store.get(id)
      const room = meeting?.room
      if (!room) return
      let changed = false
      const seats = room.seats.map((seat) => {
        const flight = seat.state === 'speaking' ? this.flightOf(id, seat.agentId) : undefined
        if (!flight) return seat
        changed = true
        return { ...seat, ...(flight.doing ? { doing: flight.doing } : {}), lastActivityAt: flight.lastActivityAt }
      })
      if (!changed && activeMs <= (meeting.activeMs ?? 0)) return
      try {
        this.save(id, { activeMs, ...(changed ? { room: { ...room, seats } } : {}) })
      } catch (error) {
        console.error('[Meeting] room progress persistence failed', error)
      }
    }, Math.max(0, this.seatThrottleMs - (Date.now() - pending.last)))
    pending.timer.unref?.()
  }

  private updateParticipantSessionTask(meetingId: string, agentId: string, sessionTaskId: string) {
    const live = this.store.get(meetingId)
    if (!live) return
    const target = live.participants.find((p) => p.agentId === agentId)
    if (!target || target.sessionTaskId === sessionTaskId) return
    try {
      this.save(meetingId, {
        participants: live.participants.map((p) => p.agentId === agentId ? { ...p, sessionTaskId } : p)
      })
    } catch (error) {
      console.error('[Meeting] updateParticipantSessionTask failed', error)
    }
  }

  /** 同会话增量上下文：只排除已在同一个 provider sessionId 内成功投递过的公开记录（会话重建或变更自动回退全量）。 */
  private priorDeliveredTurnIds(meetingId: string, participant: MeetingParticipant): Set<string> | undefined {
    const sessionTask = this.offices.get(participant.agentId, meetingId)
    if (!sessionTask?.id || !sessionTask.sessionId) return undefined
    const acceptedTurns = this.store.turns(meetingId)
      .filter((t) => t.status === 'done' && t.agentId === participant.agentId && t.sessionTaskId === sessionTask.id && t.deliveryState === 'accepted')
      .sort((a, b) => (b.sequence ?? 0) - (a.sequence ?? 0))
    for (const candidate of acceptedTurns) {
      const detail = this.store.getTurn(meetingId, candidate.id)
      if (!detail || detail.delivery?.providerSessionId !== sessionTask.sessionId) continue
      return new Set<string>([...(detail.delivery.sourceTurnIds ?? []), detail.id])
    }
    return undefined
  }

  private agentName(agentId: string): string {
    return this.getAgents().find((agent) => agent.id === agentId)?.name ?? agentId
  }

  private memberNames(meeting: Meeting): MeetingMemberName[] {
    return meeting.participants.map((item) => ({ agentId: item.agentId, name: this.agentName(item.agentId) }))
  }

  private investigatorNames(agentId: string): string[] {
    const agents = this.getAgents()
    const me = agents.find((agent) => agent.id === agentId)
    return (me?.subordinates ?? [])
      .map((id) => agents.find((agent) => agent.id === id))
      .filter((sub): sub is typeof sub & { name: string } => !!sub && isSubordinateActiveForLeader(me, sub))
      .map((sub) => sub.name)
  }

  private transportFor(agentId: string): 'mcp' | 'prompt' {
    if (!this.resolveTransport) return 'prompt'
    const speaker = this.getAgents().find((agent) => agent.id === agentId)
    return speaker?.backend ? this.resolveTransport(speaker.backend) : 'prompt'
  }

  /* ================================================================ 用户操作 */

  /** 受理即返回，不等发言结束 */
  async act(id: string, action: MeetingUserAction): Promise<MeetingResult> {
    const meeting = this.store.get(id)
    if (!meeting) return fail('会议不存在')
    if (!isRoomMeeting(meeting)) return fail(LEGACY_MEETING)
    if (this.isBusyStopping(id, meeting)) return fail(STOP_FIRST)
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
        return meeting.status === 'active' ? this.retryRunning(id, action.agentId) : this.locked(id, () => this.advance(id, action))
      case 'end': return this.locked(id, () => this.end(id))
      case 'reopen': return this.locked(id, () => this.reopen(id))
      default: return this.locked(id, () => this.advance(id, action))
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
    const before = this.store.get(id)!
    const early = this.notStopped(before, verbs[action.type])
    if (early) return fail(early)
    const blocked = await this.ensureSettled(id)
    if (blocked) return blocked
    const meeting = this.store.get(id)!
    const gone = this.notStopped(meeting, verbs[action.type])
    if (gone) return fail(gone)
    const room = meeting.room!
    const waiting = room.waiting
    if (this.otherActive(id)) return fail(OTHER_ACTIVE)

    switch (action.type) {
      case 'answer':
      case 'skip_questions': {
        if (waiting !== 'answers') return fail('现在没有等着回答的问题')
        if (action.type === 'skip_questions') this.patchRoom(id, { questionsSkipped: true, questions: room.questions.map((question) => ({ ...question, answer: '' })) })
        else {
          const answers = new Map(action.answers.map((answer) => [answer.id, answer.text.trim()]))
          if ([...answers.keys()].some((key) => !room.questions.some((question) => question.id === key))) return fail('有个问题已经不在了，请刷新')
          const questions = room.questions.map((question) => ({ ...question, answer: answers.get(question.id) ?? '' }))
          this.patchRoom(id, { questions })
          const doc = this.store.getDoc(id)
          if (doc) {
            const next = addPremise(doc, questions, this.now())
            this.store.saveDoc(next)
            this.syncDoc(id, next)
          }
        }
        return this.go(id, { kind: 'first', n: 1 }, 0)
      }
      case 'confirm_scope': {
        if (waiting !== 'scope' || !room.scope) return fail('现在没有要确认的范围')
        this.patchRoom(id, { scope: { ...room.scope, confirmed: true } })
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
        return this.go(id, { kind: 'final', n: this.lastSectionN(id, 'final', room.section) + 1 }, 0)
      }
      case 'discuss_entry': {
        if (waiting !== 'talk' && waiting !== 'decide') return fail(this.wrongStop(waiting))
        const doc = this.store.getDoc(id)
        const entry = doc?.entries.find((item) => item.id === action.entryId)
        if (!doc || !entry || resolveEntry(doc, entry, meeting.participants.map((item) => item.agentId)).status === 'removed') return fail('找不到这一条')
        this.interject(id, `请再聊聊「${entry.title}」`)
        return this.go(id, this.nextLap(id, room.section), 1)
      }
      case 'retry_member': {
        const seat = room.seats.find((item) => item.agentId === action.agentId)
        if (!seat || (seat.state !== 'failed' && seat.state !== 'skipped') || !this.eligible(meeting, action.agentId)) return fail('只能重试这一段没说成或跳过的人')
        return this.runOne(id, action.agentId)
      }
      case 'replace_member': {
        const index = meeting.participants.findIndex((item) => item.agentId === action.agentId)
        if (index < 0) return fail('这位不在会上')
        if (meeting.participants.some((item) => item.agentId === action.withAgentId)) return fail('换上来的人已经在会上')
        try { this.assertMember(action.withAgentId) } catch (error) { return fail(errorText(error)) }
        this.abortFlights(id, action.agentId)
        const oldTasks = this.ownedTasks(meeting).filter((task) => task.officeAgentId === action.agentId && task.meetingId === id)
        this.save(id, {
          participants: meeting.participants.map((item, position) => position === index ? { agentId: action.withAgentId, role: 'member' } : item),
          room: { ...room, seats: room.seats.map((seat) => seat.agentId === action.agentId ? { agentId: action.withAgentId, state: 'waiting' } : seat) }
        })
        const doc = this.store.getDoc(id)
        if (doc) this.syncDoc(id, doc)
        if (oldTasks.length) await this.stopExecutions(this.store.get(id)!, this.currentEpoch(id), oldTasks)
        const current = this.store.get(id)!
        if (current.status !== 'waiting_user' || this.isBusyStopping(id, current)) return fail('会议状态已变化')
        if (!this.eligible(current, action.withAgentId)) return { ok: true, meeting: current }
        return this.runOne(id, action.withAgentId)
      }
    }
  }

  private nextLap(id: string, current: MeetingSection): MeetingSection {
    return { kind: 'lap', n: Math.max(this.lastSectionN(id, 'lap', current), 1) + 1 }
  }

  private go(id: string, section: MeetingSection, lapsLeft: number): MeetingResult {
    this.startSection(id, section, lapsLeft)
    this.admissionClosed.delete(id)
    this.launch(id)
    return { ok: true, meeting: this.store.get(id) ?? undefined }
  }

  private runOne(id: string, agentId: string): MeetingResult {
    const meeting = this.store.get(id)!
    const room = meeting.room!
    const returnTo = room.waiting!
    const seats = [...room.seats.filter((seat) => seat.agentId !== agentId), { agentId, state: 'waiting' as const }]
    const flight = this.flightOf(id, agentId)
    if (flight) flight.skipped = false
    this.save(id, {
      status: 'active',
      stopReason: undefined,
      blockedReason: undefined,
      pauseRequested: undefined,
      room: { ...room, waiting: undefined, seats }
    })
    this.admissionClosed.delete(id)
    this.launch(id, { only: new Set([agentId]), returnTo })
    return { ok: true, meeting: this.store.get(id) ?? undefined }
  }

  private retryRunning(id: string, agentId: string): MeetingResult {
    const room = this.store.get(id)!.room!
    const seat = room.seats.find((item) => item.agentId === agentId)
    if (!seat || (seat.state !== 'failed' && seat.state !== 'skipped')) return fail('只能重试没说成或跳过的人')
    const flight = this.flightOf(id, agentId)
    if (flight) {
      flight.skipped = false
      this.armStuck(flight)
    }
    this.patchRoom(id, { seats: [...room.seats.filter((item) => item.agentId !== agentId), { agentId, state: 'waiting' }] })
    // 正在补人时再点一个：加进同一批，别被吞掉
    this.runs.get(id)?.only?.add(agentId)
    this.runs.get(id)?.wake()
    return { ok: true, meeting: this.store.get(id) ?? undefined }
  }

  private keepWaiting(id: string, agentId: string): MeetingResult {
    const meeting = this.store.get(id)!
    const seat = meeting.room!.seats.find((item) => item.agentId === agentId)
    const flight = this.flightOf(id, agentId)
    if (meeting.status !== 'active' || !flight || !seat || (seat.state !== 'stuck' && seat.state !== 'speaking')) return fail('他现在不在说')
    this.setSeat(id, agentId, { state: 'speaking', lastActivityAt: this.now() })
    this.armStuck(flight)
    return { ok: true, meeting: this.store.get(id) ?? undefined }
  }

  /** 不等了：本段继续，但不终止他的执行 */
  private skipWaiting(id: string, agentId?: string): MeetingResult {
    const meeting = this.store.get(id)!
    // 失败的人点「不管他」：没有在途执行可等，只是不再提示
    const failed = agentId ? meeting.room!.seats.find((seat) => seat.agentId === agentId && seat.state === 'failed') : undefined
    if (failed && (meeting.status === 'active' || meeting.status === 'waiting_user')) {
      this.setSeat(id, failed.agentId, { state: 'skipped', doing: undefined, error: undefined })
      this.settleTrouble(id)
      return { ok: true, meeting: this.store.get(id) ?? undefined }
    }
    if (meeting.status !== 'active') return fail('现在没有在等谁')
    const run = this.runs.get(id)
    const targets = meeting.room!.seats.filter((seat) => (!agentId || seat.agentId === agentId)
      && (seat.state === 'speaking' || seat.state === 'stuck' || seat.state === 'next' || seat.state === 'waiting')
      && (seat.state === 'speaking' || seat.state === 'stuck' || this.eligible(meeting, seat.agentId)))
    if (!targets.length) return fail('现在没有在等谁')
    for (const seat of targets) {
      const flight = this.flightOf(id, seat.agentId)
      if (flight) {
        flight.skipped = true
        flight.late = true
        clearTimeout(flight.stuckTimer)
      }
      this.setSeat(id, seat.agentId, { state: 'skipped', doing: undefined, error: undefined })
      run?.skips.get(seat.agentId)?.()
    }
    run?.wake()
    return { ok: true, meeting: this.store.get(id) ?? undefined }
  }

  private editDoc(id: string, action: MeetingDocUserAction): MeetingResult {
    const meeting = this.store.get(id)!
    if (meeting.status === 'concluded') return fail('会议已结束，重新打开后才能改')
    if (meeting.status !== 'active' && meeting.status !== 'waiting_user') return fail(meeting.status === 'draft' ? '会议还没开始' : '会议已经停止')
    const doc = this.store.getDoc(id)
    if (!doc) return fail('这场会没有共用文档')
    const result = applyUserAction(doc, action, {
      at: this.now(),
      kind: meeting.room!.kind,
      target: meeting.room!.target,
      memberIds: meeting.participants.map((item) => item.agentId),
      nameOf: (agentId) => this.agentName(agentId)
    })
    if (!result.ok) return fail(result.error)
    this.store.saveDoc(result.doc)
    this.syncDoc(id, result.doc)
    return { ok: true, meeting: this.store.get(id) ?? undefined }
  }

  /** 用户说话。停下时只记录，不自动派发 */
  interject(id: string, note: string, opts?: { mirrorCommentId?: string }): MeetingResult {
    const meeting = this.store.get(id)
    if (!meeting) return fail('会议不存在')
    if (!isRoomMeeting(meeting)) return fail(LEGACY_MEETING)
    if (meeting.status !== 'active' && meeting.status !== 'waiting_user') {
      return fail(meeting.status === 'concluded' ? '会议已结束，想继续聊请先重新打开' : '会议不在 active 或 waiting_user')
    }
    const value = note.trim().slice(0, MAX_SAY_CHARS)
    if (!value) return fail('插话不能为空')
    if (this.admissionClosed.has(id) && meeting.status === 'active' || meeting.stopState === 'stopping' || this.isBusyStopping(id, meeting)) {
      return fail('会议正在停止或删除')
    }
    const turnId = `chair_${randomUUID()}`
    const section = meeting.room!.section
    const addressedTo = findMention(value, this.memberNames(meeting))
    this.store.appendTurn({
      id: turnId,
      meetingId: id,
      round: Math.max(1, meeting.round),
      phase: phaseOf(section.kind),
      purpose: 'chair',
      agentId: 'user',
      officeTaskId: '',
      status: 'pending',
      speaker: { name: '用户', role: '主席', platform: 'user' },
      startedAt: this.now(),
      executionEpoch: meeting.executionEpoch,
      room: { section, gist: speechGist(value), ...(addressedTo ? { addressedTo } : {}) }
    })
    const alreadyMirrored = !!opts?.mirrorCommentId
    this.store.updateTurn(id, turnId, {
      status: 'done',
      endedAt: this.now(),
      summary: value.slice(0, 500),
      publicVersion: publicVersion(this.store, id) + 1,
      mirror: alreadyMirrored
        ? { state: 'published', attempts: 1, commentId: opts.mirrorCommentId }
        : { state: 'pending', attempts: 0 }
    }, value)
    if (!alreadyMirrored) this.mirrorTurn(meeting, turnId)
    this.notifyTurns(id)
    return { ok: true, meeting: this.store.get(id) ?? meeting }
  }

  /** 结束：不产生任何开工动作 */
  private async end(id: string): Promise<MeetingResult> {
    const before = this.store.get(id)!
    const early = this.notStopped(before, '结束')
    if (early) return fail(early)
    const blocked = await this.ensureSettled(id)
    if (blocked) return blocked
    const meeting = this.store.get(id)!
    const room = meeting.room!
    if (meeting.status !== 'waiting_user') return fail('会议状态已变化')
    if (room.waiting !== 'talk' && room.waiting !== 'decide') return fail(this.wrongStop(room.waiting))
    for (const turnId of this.pendingLate.get(id) ?? []) {
      const turn = this.store.getTurn(id, turnId)
      if (turn?.room) this.store.updateTurn(id, turnId, { room: { ...turn.room, section: room.section } })
    }
    this.abortFlights(id)
    const epoch = this.bumpEpoch(id)
    const updated = this.save(id, {
      status: 'concluded',
      executionEpoch: epoch,
      stopReason: undefined,
      blockedReason: undefined,
      concludedAt: this.now(),
      usage: this.computeUsage(meeting),
      room: { ...room, step: 'done', waiting: undefined, lapsLeft: 0 }
    })!
    this.notifyTurns(id)
    this.publishRecord(id)
    const closing = this.stopExecutions(updated, epoch)
      .then((stopped) => {
        if (!stopped.ok && this.isEpochCurrent(id, epoch)) {
          this.save(id, { stopState: 'failed', blockedReason: stopped.error, pendingExits: stopped.leftover.length ? stopped.leftover : undefined })
        }
      })
      .catch((error) => console.error('[Meeting] post-conclusion session cleanup failed', error))
      .finally(() => { this.closing.delete(id) })
    this.closing.set(id, closing)
    return { ok: true, meeting: this.store.get(id) ?? updated }
  }

  private async reopen(id: string): Promise<MeetingResult> {
    if (this.store.get(id)!.status !== 'concluded') return fail('会议还没结束')
    const blocked = await this.ensureSettled(id)
    if (blocked) return blocked
    const meeting = this.store.get(id)!
    if (meeting.status !== 'concluded') return fail('会议状态已变化')
    // 重新打开会重新占住这个 Issue，原任务还在跑就不能打开
    if (meeting.ownsIssue === false && this.taskStore?.list().some((task) => !task.meetingId
      && (task.issueId === meeting.issueId || task.id === meeting.containerTaskId)
      && (task.status === 'running' || (task.status === 'queued' && !task.parked)))) {
      return fail('这个 Issue 的原任务正在运行，等它做完或先停掉，再重新打开会议')
    }
    const updated = this.save(id, {
      status: 'waiting_user',
      concludedAt: undefined,
      blockedReason: undefined,
      room: { ...meeting.room!, step: 'laps', waiting: 'talk', lapsLeft: 0 }
    })!
    return { ok: true, meeting: updated }
  }

  /* ================================================================ 停止、删除、恢复 */

  /**
   * 收口在途停止（P0-1 + P0-2 + P1-4）：
   * - 「调度器退出」（waitForRun）与「成员退出确认」（stopExecutions）并行推进并分开结算；
   * - 调度器退出后复查一次 ownedTasks，确保竞态窗口内新建的成员任务也被终止；
   * - 全部落盘均校验 expectedEpoch 且容错，绝不让旧回调覆盖新停止账。
   */
  private async settleStop(
    id: string,
    meeting: Meeting,
    expectedEpoch: number,
    opts?: { skipClearWrite?: boolean; keepFlights?: boolean }
  ): Promise<MeetingResult & { leftover?: string[] }> {
    // keepFlights：继续前的收口不碰「不等了」之后仍在跑的那几位；停止和删除不带这个开关
    const doomed = (task: Task) => task.meetingTaskRole !== 'container' && !(opts?.keepFlights && this.flightForTask(task.id))
    const firstBatchTasks = this.ownedTasks(meeting).filter(doomed)
    const seenTaskIds = new Set(firstBatchTasks.map((t) => t.id))
    const [firstStopped, finished] = await Promise.all([
      this.stopExecutions(meeting, expectedEpoch, firstBatchTasks),
      this.waitForRun(id)
    ])
    let stopped = firstStopped
    const latestMeeting = this.store.get(id) ?? meeting
    const lateTasks = this.ownedTasks(latestMeeting).filter((task) => doomed(task) && !seenTaskIds.has(task.id))
    if (lateTasks.length > 0) {
      const lateStopped = await this.stopExecutions(latestMeeting, expectedEpoch, lateTasks)
      stopped = {
        ok: firstStopped.ok && lateStopped.ok,
        error: [firstStopped.error, lateStopped.error].filter(Boolean).join('；') || undefined,
        leftover: [...new Set([...firstStopped.leftover, ...lateStopped.leftover])]
      }
    }
    if (!this.isEpochCurrent(id, expectedEpoch)) {
      return { ok: false, error: '会议状态已变化', meeting: this.store.get(id) ?? undefined }
    }
    if (!stopped.ok || !finished) {
      const parts: string[] = []
      if (stopped.error) parts.push(stopped.error)
      if (!finished) parts.push('会议调度尚未退出，请重试停止')
      const error = parts.join('；') || '会议停止未确认'
      if (!opts?.skipClearWrite) {
        try {
          this.save(id, {
            stopState: 'failed',
            blockedReason: error,
            pendingExits: stopped.leftover.length ? stopped.leftover : undefined
          })
        } catch (saveErr) {
          console.error('[Meeting] settleStop failed-state persistence error', saveErr)
        }
      }
      return { ok: false, error, leftover: stopped.leftover, meeting: this.store.get(id) ?? undefined }
    }
    if (opts?.skipClearWrite) {
      return { ok: true, leftover: [], meeting: this.store.get(id) ?? undefined }
    }
    try {
      // 收口成功即同步清残留停止意图并重开准入闸（非删除中）；落盘失败则保持闸关，可重试收口
      const updated = this.save(id, { stopState: undefined, stopIntent: undefined, pendingExits: undefined, blockedReason: '会议执行已停止' })
      if (!this.deleting.has(id) && !updated?.deleting) this.admissionClosed.delete(id)
      return { ok: true, leftover: [], meeting: updated ?? undefined }
    } catch (saveErr) {
      const msg = saveErr instanceof Error ? saveErr.message : String(saveErr)
      console.error('[Meeting] settleStop clear persistence error', saveErr)
      return { ok: false, error: `成员执行已终止，但停止状态落盘失败（请重试）：${msg}`, leftover: [], meeting: this.store.get(id) ?? undefined }
    }
  }

  async cancel(id: string): Promise<MeetingResult> {
    const pending = this.stopping.get(id)
    if (pending) return pending
    const meeting = this.store.get(id)
    if (!meeting) return { ok: false, error: '会议不存在' }

    // P0-1：不依赖任何落盘——先同步关内存准入闸、推进代次、触发释放信号
    this.admissionClosed.add(id)
    const cancelEpoch = this.bumpEpoch(id)
    this.releaseRun(id)
    this.abortFlights(id)
    this.pauseRequested.delete(id)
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
      this.save(id, {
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
      if (!this.isEpochCurrent(id, cancelEpoch)) {
        return { ok: false, error: '会议状态已变化', meeting: this.store.get(id) ?? undefined }
      }
      if (!res.ok) {
        try {
          this.save(id, {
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
        return { ok: false, error: res.error, meeting: this.store.get(id) ?? undefined }
      }
      // 成员退出与调度器退出均已确认 → 落盘权威停止状态（初写失败时此处即为重试写入）
      try {
        const committed = this.save(id, {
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
          this.admissionClosed.delete(id)
        }
        return { ok: true, meeting: committed ?? undefined }
      } catch (saveErr) {
        const msg = errorText(saveErr)
        console.error('[Meeting] authoritative cancel state persistence failed; keeping admission closed', saveErr)
        // P0-1：绝不报成功，内存闸保持关闭，再次点击停止可继续收口
        return { ok: false, error: `成员执行已终止，但停止状态落盘失败（可重试停止）：${msg}`, meeting: this.store.get(id) ?? undefined }
      }
    })()
    this.stopping.set(id, stopping)
    try { return await stopping }
    finally { if (this.stopping.get(id) === stopping) this.stopping.delete(id) }
  }

  async delete(id: string): Promise<MeetingResult> {
    const pending = this.deleting.get(id)
    if (pending) return pending
    const meeting = this.store.get(id)
    if (!meeting) return { ok: true }

    // P0-1：删除一开始即同步关内存准入闸并释放调度器，不依赖落盘
    this.admissionClosed.add(id)
    this.releaseRun(id)
    this.abortFlights(id)
    try {
      this.save(id, { deleting: true, deleteFailed: undefined })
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
            const liveMeeting = this.store.get(id) ?? meeting
            const tasks = this.ownedTasks(liveMeeting)
            if (tasks.length && !this.deleteTaskData) return { ok: false, error: '会议缺少任务清理接口' }
            const cleaned = await this.deleteTaskData?.(liveMeeting, tasks)
            if (cleaned && !cleaned.ok) return { ok: false, error: cleaned.error, meeting: this.get(id) ?? undefined }
            this.deleteMeetingComments?.(id)
            if (liveMeeting.ownsIssue) {
              if (!this.deleteIssue) return { ok: false, error: '会议缺少 Issue 清理接口' }
              this.deleteIssue(liveMeeting.issueId)
            }
            if (this.store.delete(id)) {
              this.cancelReleaseRecheck(id)
              this.admissionClosed.delete(id)
              this.epochs.delete(id)
              this.flights.delete(id)
              this.seatFlush.delete(id)
              return { ok: true }
            }
            return { ok: false, error: '会议删除失败' }
          } catch (error) {
            const message = errorText(error)
            try { this.save(id, { blockedReason: `会议删除未完成：${message}` }) } catch {}
            return { ok: false, error: message, meeting: this.get(id) ?? undefined }
          }
        }
        const result = await attempt()
        if (!result.ok && this.get(id)) {
          // deleting 保留（它是重启恢复续删的依据），失败改标 deleteFailed：UI 据此放开
          // 停止/删除按钮——否则本会话内无重试入口，只能等重启（审码判官扫雷 P0）
          try { this.save(id, { deleting: true, deleteFailed: true }) } catch { /* 连落盘都失败时交给重启恢复 */ }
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

  recover(): Meeting[] {
    const recovered: Meeting[] = []
    for (const meeting of this.store.list()) {
      const room = isRoomMeeting(meeting) ? meeting.room! : undefined
      // 已 done 但还没写进文档的发言先补写，重复执行结果不变
      if (room && !meeting.deleting) {
        try {
          this.replayUnapplied(meeting.id)
          this.rebuildAsks(meeting.id)
          this.syncStats(meeting.id)
        } catch (error) {
          console.error('[Meeting] room progress recovery failed', error)
        }
      }
      // 只有这一次恢复里改成失败的发言才算「迟到的回复丢了」
      const lost = new Set<string>()
      for (const turn of this.store.turns(meeting.id).filter((item) => item.status === 'pending' || item.status === 'speaking')) {
        this.store.updateTurn(meeting.id, turn.id, {
          status: meeting.stopState || meeting.deleting || meeting.status === 'cancelled' ? 'cancelled' : 'failed',
          endedAt: this.now(),
          error: '应用重启，没有收到这次回复',
          mirror: { state: 'skipped' }
        })
        lost.add(turn.id)
      }
      if (room) {
        this.recoverSeats(meeting.id, lost)
        // 重启前就停着的会：迟到已到的补成说完，缺的范围补回来后按正常停点处理
        if (!meeting.deleting) {
          this.promoteLate(meeting.id)
          this.settleTrouble(meeting.id)
        }
      }
      if (meeting.deleting) {
        void this.delete(meeting.id).catch((error) => console.error('[Meeting] delete recovery failed', error))
        continue
      }
      // 旧版「散会途中」残留按停止收口
      if (meeting.stopIntent === 'adopt' && meeting.status !== 'concluded' && meeting.status !== 'cancelled') {
        void this.cancel(meeting.id).catch((error) => console.error('[Meeting] adopt recovery failed', error))
        continue
      }
      if (meeting.stopState === 'failed' && (meeting.status === 'waiting_user' || (meeting.status === 'concluded' && meeting.stopIntent !== 'cancel'))) {
        // 结束时进程没确认退出的，重启后同样只收口，不能当成用户点了停止
        if (meeting.pendingMinutesPublish) this.publishRecord(meeting.id)
        // 暂停态挂着失败确认：只收口停止账，绝不能翻成取消——用户要求的是暂停/继续，
        // 恢复路径替他取消等于吞掉整场会议（预算暂停 + taskkill 余波实战）
        const recoverEpoch = this.currentEpoch(meeting.id)
        void this.settleStop(meeting.id, meeting, recoverEpoch).catch((error) => console.error('[Meeting] stop settle recovery failed', error))
        continue
      }
      if (meeting.stopState) {
        void this.cancel(meeting.id).catch((error) => console.error('[Meeting] stop recovery failed', error))
        continue
      }
      if (meeting.pendingMinutesPublish) this.publishRecord(meeting.id)
      if (meeting.status !== 'active') continue
      // 重启恢复：active → waiting_user，不重做已完成的发言
      const nextEpoch = this.bumpEpoch(meeting.id)
      const current = this.store.get(meeting.id)!
      const updated = this.save(meeting.id, {
        status: 'waiting_user',
        executionEpoch: nextEpoch,
        stopReason: 'failed',
        blockedReason: '应用重启导致会议中断，请确认继续',
        currentTurn: undefined,
        currentTurns: undefined,
        pauseRequested: undefined,
        ...(current.room && isRoomMeeting(current) ? { room: { ...current.room, waiting: 'restarted' } } : {})
      })
      if (updated) {
        this.promoteLate(meeting.id)
        recovered.push(this.store.get(meeting.id) ?? updated)
      }
    }
    return recovered
  }

  private recoverSeats(id: string, lost: ReadonlySet<string>) {
    const meeting = this.store.get(id)
    if (!meeting?.room) return
    let changed = false
    const seats = meeting.room.seats.map((seat): MeetingSeat => {
      if (seat.state === 'next') { changed = true; return { ...seat, state: 'waiting' } }
      const turn = seat.turnId ? this.store.getTurn(id, seat.turnId) : null
      // 不等了的座位：他派发过、结果没回来，就是丢了
      const lostLate = seat.state === 'skipped' && this.store.turns(id).some((item) => lost.has(item.id) && item.agentId === seat.agentId && item.round === meeting.round && item.purpose === 'speech')
      if (seat.state !== 'speaking' && seat.state !== 'stuck' && !lostLate) return seat
      changed = true
      if (turn?.status === 'done' && turn.round === meeting.round) return { agentId: seat.agentId, state: 'done', turnId: turn.id }
      return { agentId: seat.agentId, state: 'failed', error: lostLate ? '应用重启，他迟到的回复丢失了' : '应用重启，没有收到他的回复' }
    })
    if (changed) this.patchRoom(id, { seats })
  }
}
