import { createHash, randomUUID } from 'node:crypto'
import {
  assembleV2MeetingContext,
  captureMeetingSnapshot,
  publicVersion,
  type MeetingContextSnapshot
} from './meeting-context'
import {
  buildRuledHeadline,
  collectOpeningLedger,
  mergeRuledDecisions,
  mergeUniqueStrings,
  normalizeMeetingParticipants,
  parseOpeningOutput,
  parseRebuttalOutput,
  parseTriageOutput,
  parseVerdictOutput,
  reconcileBlockingConfirmations,
  reconcileChairResponses,
  reconcileRebuttalResponses,
  reconcileTriageResult,
  sanitizeDisputeForUser,
  sanitizeMinutesForUser,
  selectHostSuggestions,
  type OpeningOutput,
  type RebuttalTurnResult,
  type TriageOutput,
  type VerdictOutput
} from './meeting-protocol'
import type { AgentLike } from './delegate'
import { AgentSessionRegistry } from './agent-sessions'
import { MeetingStore } from './meeting-store'
import { isSessionInvalidError } from './session-errors'
import type { TaskService } from './task-service'
import type { TaskStore } from './store'
import type { Task } from '../shared/types'
import { isSystemAgent } from '../shared/triage'
import {
  actionItemTaskPrompt,
  openingPrompt,
  rebuttalPrompt,
  triagePrompt,
  triageRetryPrompt,
  verdictPrompt,
  verdictRetryPrompt
} from './prompts/meeting'
import {
  DEFAULT_MEETING_MAX_DURATION_MS,
  MEETING_DURATION_EXTENSION_MS,
  MEETING_FLOW_VERSION,
  type Meeting,
  type MeetingBlockingResolution,
  type MeetingChairResponse,
  type MeetingCreateInput,
  type MeetingCurrentTurn,
  type MeetingDispute,
  type MeetingMinutes,
  type MeetingParticipant,
  type MeetingRole,
  type MeetingRulingInput,
  type MeetingStage,
  type MeetingStopReason,
  type MeetingTurn,
  type MeetingTurnDelivery,
  type MeetingTurnDetail,
  type MeetingTurnPhase,
  type MeetingTurnPurpose,
  type MeetingTurnReadQuery,
  type MeetingUsageSummary
} from '../shared/meeting'

export interface MeetingControllerOptions {
  store: MeetingStore
  offices: AgentSessionRegistry
  getAgents: () => AgentLike[]
  taskService?: Pick<TaskService, 'createTask'>
  startTask?: (taskId: string) => void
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
  stopTimeoutMs?: number
  /** 自然进入 waiting_user 且全部发言已返回时，会话释放失败的后台有界复查总时长（默认 15s） */
  releaseRecheckTimeoutMs?: number
  /** 后台复查间隔（默认 1.5s） */
  releaseRecheckIntervalMs?: number
  now?: () => number
}

export interface MeetingResult {
  ok: boolean
  error?: string
  meeting?: Meeting
}

interface PreparedSpeech {
  prompt: string
  delivery: MeetingTurnDelivery
  contextVersion: number
  unansweredChairTurnIds: string[]
  chairLabelToTurnId: Record<string, string>
}

interface SpeakResult {
  turn: MeetingTurnDetail
  text: string
}

type GateResult =
  | { ok: true; meeting: Meeting }
  | { ok: false; kind: 'aborted' | 'paused' | 'budget'; reason: string }

interface ActiveMeetingRun {
  epoch: number
  abort: AbortController
  done: Promise<void>
  finish: () => void
  released: { kind: 'aborted' | 'budget'; reason: string } | null
  releasePromise: Promise<{ kind: 'aborted' | 'budget'; reason: string }>
  release: (kind: 'aborted' | 'budget', reason: string) => void
  unreturnedAgents: Set<string>
}

class MeetingReleasedError extends Error {
  constructor(readonly kind: 'aborted' | 'budget', message: string) {
    super(message)
    this.name = 'MeetingReleasedError'
  }
}

// 远端会话失效判定共用 session-errors.isSessionInvalidError（404 需明确会话语境；临时错误绝不判失效）
const MAX_TIMEOUT_MS = 2_147_483_647
const TERMINAL = new Set(['done', 'failed', 'cancelled'])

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

const PHASE_LABEL: Record<MeetingTurnPhase, string> = {
  opening: '独立发言',
  triage: '主持人归纳',
  rebuttal: '分歧回应',
  verdict: '最终定稿',
  report: '汇报',
  challenge: '质疑',
  defense: '答辩',
  synthesis: '综合'
}

export class MeetingController {
  private readonly store: MeetingStore
  private readonly offices: AgentSessionRegistry
  private readonly getAgents: () => AgentLike[]
  private readonly taskService?: Pick<TaskService, 'createTask'>
  private readonly startTask?: (taskId: string) => void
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
  private readonly stopTimeoutMs: number
  private readonly releaseRecheckTimeoutMs: number
  private readonly releaseRecheckIntervalMs: number
  private readonly now: () => number
  private readonly running = new Set<string>()
  private readonly runs = new Map<string, ActiveMeetingRun>()
  /** 内存准入闸（P0-1）：停止/散会/删除一开始即同步关闸，不依赖落盘；仅确认退出且落盘或用户明确继续后才开闸 */
  private readonly admissionClosed = new Set<string>()
  /** 内存权威执行代次（P1-4）：即便落盘失败也推进代次，保证旧回调与旧 pendingExits 绝不覆盖新停止账 */
  private readonly epochs = new Map<string, number>()
  /** 自然进入 waiting_user 且全员已返回时，会话释放超时后的后台有界复查句柄（绑定代次，换代立即取消） */
  private readonly releaseRechecks = new Map<string, { epoch: number; cancel: () => void }>()
  private readonly activeTurns = new Map<string, Map<string, MeetingCurrentTurn>>()
  private readonly activeClocks = new Map<string, { accountedAt: number }>()
  private readonly stopping = new Map<string, Promise<MeetingResult>>()
  private readonly adopting = new Map<string, Promise<MeetingResult>>()
  private readonly deleting = new Map<string, Promise<MeetingResult>>()
  private readonly resuming = new Set<string>()
  private readonly pauseRequested = new Set<string>()
  private readonly listeners = new Set<(meeting: Meeting) => void>()

  constructor(options: MeetingControllerOptions) {
    this.store = options.store
    this.offices = options.offices
    this.getAgents = options.getAgents
    this.taskService = options.taskService
    this.startTask = options.startTask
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
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5_000
    this.releaseRecheckTimeoutMs = options.releaseRecheckTimeoutMs ?? 15_000
    this.releaseRecheckIntervalMs = options.releaseRecheckIntervalMs ?? 1_500
    this.now = options.now ?? Date.now
  }

  list() { return this.store.list() }
  get(id: string) { return this.store.get(id) }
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
      const label = turn.purpose === 'chair' ? '用户插话' : (PHASE_LABEL[turn.phase] ?? turn.phase)
      this.addIssueComment(
        meeting.issueId,
        `【会议·第 ${turn.round} 轮/${label}】${turn.speaker?.name ?? turn.agentId}：\n\n${stripMeetingTags(turn.body).slice(0, 4000)}${turn.body.length > 4000 ? '\n\n[兼容镜像摘要；完整正文请按来源发言ID读取]' : ''}`,
        turn.agentId,
        meeting.id,
        turn.id
      )
      this.store.updateTurn(meeting.id, turn.id, { mirror: { state: 'published', attempts } })
    } catch (error) {
      try {
        this.store.updateTurn(meeting.id, turn.id, { mirror: { state: 'failed', attempts, lastError: error instanceof Error ? error.message : String(error) } })
      } catch (storageError) {
        console.error('[Meeting] mirror status persistence failed', storageError)
      }
    }
  }

  private minutesTurnId(meetingId: string, minutes: MeetingMinutes): string {
    return `minutes_${meetingId}_${createHash('sha256').update(JSON.stringify(minutes)).digest('hex').slice(0, 16)}`
  }

  /**
   * 幂等发布纪要记录（P1-2）：
   * - 权威状态（concluded / waiting_user）已落盘后再调用；任何写盘/镜像/通知失败只记日志并标待补，绝不抛错回退会议结论；
   * - 同一份 minutes 生成稳定 turnId，已存在且状态为 done 时只补未成功的镜像与清待补标记，绝不重复发布。
   */
  private publishMinutesSafe(meeting: Meeting, minutes: MeetingMinutes, label: string) {
    const id = this.minutesTurnId(meeting.id, minutes)
    try {
      const existing = this.store.getTurn(meeting.id, id)
      if (existing && existing.status === 'done' && existing.body !== undefined) {
        if (existing.mirror?.state !== 'published') this.mirrorTurn(meeting, id)
        if (this.store.get(meeting.id)?.pendingMinutesPublish) {
          try { this.save(meeting.id, { pendingMinutesPublish: undefined }) } catch {}
        }
        return
      }
      this.store.appendTurn({
        id,
        meetingId: meeting.id,
        round: meeting.round,
        phase: meeting.stage ?? 'verdict',
        purpose: 'minutes',
        agentId: 'meeting',
        officeTaskId: '',
        speaker: { name: label, role: 'host', platform: 'host' },
        status: 'pending',
        executionEpoch: meeting.executionEpoch
      })
      this.store.updateTurn(meeting.id, id, {
        status: 'done',
        summary: label,
        endedAt: this.now(),
        publicVersion: publicVersion(this.store, meeting.id) + 1,
        mirror: { state: 'pending', attempts: 0 }
      }, JSON.stringify(minutes, null, 2))
      this.mirrorTurn(meeting, id)
      try {
        this.notifyTurns(meeting.id)
      } catch (notifyErr) {
        console.error('[Meeting] notifyTurns after publishMinutes failed', notifyErr)
      }
      if (this.store.get(meeting.id)?.pendingMinutesPublish) {
        try { this.save(meeting.id, { pendingMinutesPublish: undefined }) } catch {}
      }
    } catch (error) {
      console.error('[Meeting] publishMinutes failed after authoritative commit; deferred to recovery', error)
      try {
        this.save(meeting.id, { pendingMinutesPublish: label })
      } catch (markError) {
        console.error('[Meeting] could not persist pendingMinutesPublish marker', markError)
      }
    }
  }

  forIssue(issueId: string) { return this.store.list().find((meeting) => meeting.issueId === issueId) ?? null }

  forTask(taskId: string) {
    const task = this.taskStore?.get(taskId)
    return (task?.meetingId ? this.get(task.meetingId) : null)
      ?? (task?.issueId ? this.forIssue(task.issueId) : null)
      ?? this.store.list().find((meeting) => meeting.containerTaskId === taskId)
      ?? null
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

  private releaseRun(id: string, kind: 'aborted' | 'budget', reason: string) {
    this.runs.get(id)?.release(kind, reason)
  }

  canRunTask(task: Task): boolean {
    if (task.meetingTaskRole === 'container') return false
    if (task.meetingId) {
      if (this.admissionClosed.has(task.meetingId)) return false
      const meeting = this.get(task.meetingId)
      return !!meeting && meeting.status === 'active' && !meeting.stopState && !meeting.deleting
    }
    return !task.issueId || !this.forIssue(task.issueId)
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
    if (runState && (runState.released !== null || runState.abort.signal.aborted || runState.epoch !== epoch)) return false
    const meeting = this.store.get(id)
    return !!meeting && meeting.status === 'active' && !meeting.stopState && !meeting.deleting
  }

  private assertActive(id: string, epoch: number) {
    const runState = this.runs.get(id)
    if (runState?.released) {
      throw new MeetingReleasedError(runState.released.kind, runState.released.reason)
    }
    if (!this.isRunActive(id, epoch)) {
      throw new MeetingReleasedError('aborted', '会议执行已终止')
    }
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

  private flushActiveMs(id: string, persist = false): number {
    const meeting = this.store.get(id)
    const base = meeting?.activeMs ?? 0
    const clock = this.activeClocks.get(id)
    if (!clock) return base
    const current = this.now()
    const delta = Math.max(0, current - clock.accountedAt)
    clock.accountedAt = current
    const next = base + delta
    if (meeting && (persist || delta > 0)) {
      try {
        this.save(id, { activeMs: next })
      } catch (error) {
        console.error('[Meeting] activeMs persistence failed', error)
      }
    }
    return next
  }

  /** 为每批派发按剩余时长武装预算定时器（P0-2）：到点立即触发 budget 释放信号，暂停期间等在途发言同样受约束 */
  private async withDurationTimer<T>(id: string, epoch: number, body: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const clear = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    const arm = () => {
      clear()
      if (!this.isRunActive(id, epoch)) return
      const meeting = this.store.get(id)
      if (!meeting || !Number.isFinite(meeting.maxDurationMs)) return
      const elapsed = this.flushActiveMs(id, false)
      const remaining = meeting.maxDurationMs - elapsed
      if (remaining <= 0) {
        this.releaseRun(id, 'budget', '会议时长预算耗尽')
        return
      }
      const delay = Math.min(Math.max(1, Math.ceil(remaining)), MAX_TIMEOUT_MS)
      timer = setTimeout(() => {
        timer = undefined
        if (!this.isRunActive(id, epoch)) return
        const live = this.store.get(id)
        if (!live) return
        const nowElapsed = this.flushActiveMs(id, false)
        const left = live.maxDurationMs - nowElapsed
        // Windows 定时器分辨率抖动可能提前 1~15ms 触发；仅真实时钟短余量补足，避免过早判超时
        if (this.now === Date.now && left > 0 && left <= 50) {
          arm()
          return
        }
        if (remaining > MAX_TIMEOUT_MS && left > 0) {
          arm()
          return
        }
        try {
          this.save(id, { activeMs: Math.max(nowElapsed, live.maxDurationMs) })
        } catch (error) {
          console.error('[Meeting] budget expiry activeMs persistence failed', error)
        }
        this.releaseRun(id, 'budget', '会议时长预算耗尽')
      }, delay)
    }
    arm()
    try {
      return await body()
    } finally {
      clear()
    }
  }

  private addCurrentTurn(id: string, turnId: string, entry: MeetingCurrentTurn) {
    let map = this.activeTurns.get(id)
    if (!map) {
      map = new Map()
      this.activeTurns.set(id, map)
    }
    map.set(turnId, entry)
    const list = [...map.values()]
    try {
      this.save(id, { currentTurns: list, currentTurn: list[0] })
    } catch (error) {
      console.error('[Meeting] addCurrentTurn persistence failed', error)
    }
  }

  private removeCurrentTurn(id: string, turnId: string) {
    const map = this.activeTurns.get(id)
    if (!map || !map.delete(turnId)) return
    const list = [...map.values()]
    if (!list.length) this.activeTurns.delete(id)
    const current = this.store.get(id)
    if (current && !current.stopState && !current.deleting && current.status === 'active' && !this.admissionClosed.has(id)) {
      try {
        this.save(id, { currentTurns: list.length ? list : undefined, currentTurn: list[0] })
      } catch (error) {
        console.error('[Meeting] removeCurrentTurn persistence failed', error)
      }
    }
  }

  private clearCurrentTurns(id: string) {
    this.activeTurns.delete(id)
  }

  /**
   * 统一派发闸（方案 §2/§3 & 约束 #4）：
   * 每次派发（含自动重试、候补换人）前统一检查：
   * 1. 内存准入闸未关、未中止、active、无停止/删除意图、epoch 一致；
   * 2. 未请求暂停（暂停后零新派发）；
   * 3. 累计活跃时长未超 maxDurationMs（继续不清零）；
   * 4. 累计用量未超 maxTokens（若设置）；
   * 5. 正式发言计数未超 maxSpeeches（自动重试不计入发言数，但计入用量）。
   */
  private checkDispatchGate(id: string, epoch: number, opts?: { countAsSpeech?: boolean }): GateResult {
    const runState = this.runs.get(id)
    if (runState?.released) {
      return { ok: false, kind: runState.released.kind, reason: runState.released.reason }
    }
    const meeting = this.store.get(id)
    if (this.admissionClosed.has(id) || !meeting || meeting.status !== 'active' || meeting.stopState || meeting.deleting
      || !this.isEpochCurrent(id, epoch) || runState?.abort.signal.aborted) {
      return { ok: false, kind: 'aborted', reason: '会议执行已终止' }
    }
    if (this.pauseRequested.has(id) || meeting.pauseRequested) {
      return { ok: false, kind: 'paused', reason: '用户请求暂停' }
    }
    const activeMs = this.flushActiveMs(id, true)
    if (activeMs >= meeting.maxDurationMs) {
      return { ok: false, kind: 'budget', reason: '会议时长预算耗尽' }
    }
    const usage = this.refreshUsage(id)
    if (meeting.maxTokens !== undefined && (usage?.totalTokens ?? 0) >= meeting.maxTokens) {
      return { ok: false, kind: 'budget', reason: '会议 Token 预算耗尽' }
    }
    const countAsSpeech = opts?.countAsSpeech !== false
    if (countAsSpeech) {
      const maxSpeeches = meeting.maxSpeeches ?? (2 * meeting.participants.length + 2)
      const speechCount = meeting.speechCount ?? 0
      if (speechCount >= maxSpeeches) {
        return { ok: false, kind: 'budget', reason: '会议发言次数预算耗尽' }
      }
      const updated = this.save(id, { speechCount: speechCount + 1 })!
      return { ok: true, meeting: updated }
    }
    return { ok: true, meeting: this.store.get(id) ?? meeting }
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
        || this.adopting.has(id) || this.deleting.has(id) || this.resuming.has(id)) {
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

  create(input: MeetingCreateInput): Meeting {
    if (this.issueExists && !this.issueExists(input.issueId)) throw new Error(`Issue 不存在: ${input.issueId}`)
    if (this.forIssue(input.issueId)) throw new Error('该 Issue 已有关联会议')
    const container = this.getIssueTask?.(input.issueId)
    if (container?.status === 'running') throw new Error('请先停止该 Issue 的普通执行')

    const normalized = normalizeMeetingParticipants(input.participants)
    if (!normalized.ok) throw new Error(normalized.error)

    const agents = this.getAgents()
    for (const participant of normalized.participants) {
      const agent = agents.find((candidate) => candidate.id === participant.agentId)
      if (!agent) throw new Error(`会议成员不存在: ${participant.agentId}`)
      if (isSystemAgent(agent)) throw new Error(`系统内置 Agent 不能参加会议: ${agent.name}`)
      if (agent.backend.toLowerCase() === 'dsh') throw new Error('DeepSeek Harness 不支持会议续聊')
    }

    const resolvedBrief = input.brief?.trim()
      || container?.prompt?.trim()
      || this.getIssueDescription?.(input.issueId)?.trim()
      || input.topic.trim()
    const maxSpeeches = input.maxSpeeches ?? (2 * normalized.participants.length + 2)
    const meeting = this.store.create({
      ...input,
      brief: resolvedBrief,
      participants: normalized.participants,
      maxSpeeches,
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {})
    })
    const ownsIssue = !!container && !!this.isFreshIssue?.(input.issueId)
    if (ownsIssue && container && this.taskStore) {
      const updated = this.taskStore.update(container.id, { meetingId: meeting.id, meetingTaskRole: 'container', parked: true, trigger: 'meeting' })
      if (updated) this.onTaskUpdated?.(updated)
    }
    return this.save(meeting.id, {
      flow: MEETING_FLOW_VERSION,
      v2StartRound: 1,
      brief: resolvedBrief,
      disputes: [],
      speechCount: 0,
      maxSpeeches,
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens, tokenBudgetStep: input.maxTokens } : {}),
      activeMs: 0,
      containerTaskId: container?.id,
      ownsIssue,
      workdir: container?.workdir ?? '',
      executionEpoch: 0
    })!
  }

  /** 旧会议（无 flow）在启动或继续时就地升级为 v2：角色映射，从 opening 开始，保留旧发言作历史材料 */
  private upgradeLegacyMeeting(meeting: Meeting): Partial<Meeting> {
    const normalized = normalizeMeetingParticipants(meeting.participants, { allowDemoteExtraHosts: true })
    const participants = normalized.ok ? normalized.participants : meeting.participants.map((p, index) => ({
      ...p,
      role: (index === 0 ? 'host' : 'member') as MeetingRole
    }))
    const container = this.getIssueTask?.(meeting.issueId)
    const brief = meeting.brief?.trim()
      || container?.prompt?.trim()
      || this.getIssueDescription?.(meeting.issueId)?.trim()
      || meeting.topic
    const nextRound = meeting.round > 0 ? meeting.round + 1 : 1
    return {
      flow: MEETING_FLOW_VERSION,
      v2StartRound: nextRound,
      participants,
      brief,
      stage: 'opening',
      round: nextRound,
      disputes: meeting.disputes ?? [],
      speechCount: meeting.speechCount ?? 0,
      maxSpeeches: meeting.maxSpeeches ?? (2 * participants.length + 2),
      activeMs: meeting.activeMs ?? 0,
      maxDurationMs: meeting.maxDurationMs || DEFAULT_MEETING_MAX_DURATION_MS
    }
  }

  async start(id: string): Promise<MeetingResult> {
    const meeting = this.store.get(id)
    if (!meeting) return { ok: false, error: '会议不存在' }
    if (this.admissionClosed.has(id) || meeting.stopState || meeting.deleting || this.adopting.has(id) || this.stopping.has(id) || this.deleting.has(id)) {
      return { ok: false, error: '请先完成会议停止或删除' }
    }
    if (this.running.has(id)) return { ok: true, meeting }
    if (meeting.status === 'draft' || meeting.status === 'failed') {
      if (this.store.list().some((item) => item.status === 'active' && item.id !== id)) {
        return { ok: false, error: '已有会议正在进行' }
      }
      const upgradePatch = meeting.flow !== MEETING_FLOW_VERSION ? this.upgradeLegacyMeeting(meeting) : {}
      this.save(id, {
        ...upgradePatch,
        status: 'active',
        round: upgradePatch.round ?? Math.max(1, meeting.round),
        stage: upgradePatch.stage ?? meeting.stage ?? 'opening',
        stopReason: undefined,
        blockedReason: undefined,
        pauseRequested: undefined
      })
    } else if (meeting.status !== 'active') {
      return { ok: false, error: `会议当前状态不可启动: ${meeting.status}` }
    }
    if (this.store.list().some((item) => item.status === 'active' && item.id !== id)) {
      return { ok: false, error: '已有会议正在进行' }
    }

    const epoch = this.bumpEpoch(id)
    const abort = new AbortController()
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    let resolveRelease!: (value: { kind: 'aborted' | 'budget'; reason: string }) => void
    const releasePromise = new Promise<{ kind: 'aborted' | 'budget'; reason: string }>((resolve) => { resolveRelease = resolve })
    const runState: ActiveMeetingRun = {
      epoch,
      abort,
      done,
      finish,
      released: null,
      releasePromise,
      release: (kind, reason) => {
        if (runState.released) return
        runState.released = { kind, reason }
        abort.abort()
        resolveRelease({ kind, reason })
      },
      unreturnedAgents: new Set<string>()
    }
    this.runs.set(id, runState)
    try {
      // epoch 提交也在清理边界内：登记了 runs 却没能真正启动时，finally 必须撤销登记，
      // 否则停止永远等不到 done——「会议调度尚未退出」永久拒停拒删（审码判官 P1 复现）
      try {
        this.save(id, { executionEpoch: epoch })
      } catch (saveError) {
        // epoch 落盘失败时 active 已写盘却没有调度器，而 canStart 只认 draft、canResume
        // 只认 waiting_user——不回滚的话重启前没有任何按钮能救活这场会
        const current = this.store.get(id)
        if (current && current.status === 'active' && !this.running.has(id)) {
          try {
            this.save(id, {
              status: 'waiting_user',
              stopReason: 'failed',
              blockedReason: `启动落盘失败：${saveError instanceof Error ? saveError.message : String(saveError)}`
            })
          } catch {}
        }
        throw saveError
      }
      this.running.add(id)
      const result = await this.run(id, epoch)
      const latest = this.store.get(id)
      const externallyStopping = this.stopping.has(id) || this.adopting.has(id) || this.deleting.has(id) || this.admissionClosed.has(id)
      if (!externallyStopping && latest && this.isEpochCurrent(id, epoch)
        && ['concluded', 'failed', 'waiting_user'].includes(latest.status)) {
        abort.abort()
        if (latest.status === 'waiting_user') {
          // P1-1 + P0-2：自然进入 waiting_user 时，已返回成员走保活释放（detach + parkRetiredSession）；
          // 未返回/仍非终态的任务，或未接线 releaseSession 的调用方，走严格终止避免泄漏。
          const owned = this.ownedTasks(latest).filter((t) => t.meetingTaskRole !== 'container')
          const unreturned: Task[] = []
          const returned: Task[] = []
          for (const task of owned) {
            const agentKey = task.agentId ?? task.officeAgentId ?? task.id
            const notReturned = !this.releaseSession
              || runState.unreturnedAgents.has(agentKey)
              || task.status === 'running'
              || task.status === 'queued'
              || task.meetingTaskRole !== 'member'
            if (notReturned) unreturned.push(task)
            else returned.push(task)
          }
          const [stopped, released] = await Promise.all([
            this.stopExecutions(latest, epoch, unreturned),
            this.releaseReturnedSessions(returned)
          ])
          if (!stopped.ok || !released.ok) {
            // 全部发言已经返回（unreturned 为空）且仅会话保活释放失败时，不立刻判停止受阻，
            // 转入后台有界复查（默认约 15 秒），确认退出就安静清理、仍未退出再标 stopState='failed'。
            if (unreturned.length === 0 && stopped.ok && !released.ok && released.failedTasks.length > 0) {
              if (this.isEpochCurrent(id, epoch)) {
                this.scheduleReleaseRecheck(id, epoch, released.failedTasks, released.error, released.leftover)
              }
              return result
            }
            const combinedError = [stopped.error, released.error].filter(Boolean).join('；')
            const combinedLeftover = mergeUniqueStrings(stopped.leftover, released.leftover)
            const current = this.store.get(id)
            if (current && current.status !== 'cancelled' && this.isEpochCurrent(id, epoch)) {
              try {
                this.save(id, {
                  stopState: 'failed',
                  blockedReason: combinedError,
                  pendingExits: combinedLeftover.length ? combinedLeftover : undefined
                })
              } catch (saveErr) {
                console.error('[Meeting] natural waiting_user cleanup failure persistence failed', saveErr)
              }
            }
            return { ok: false, error: combinedError, meeting: this.store.get(id) ?? undefined }
          }
        } else {
          // concluded / failed：走严格终止，关闭全部活会话与此前 detach 保留的远端会话
          const stopped = await this.stopExecutions(latest, epoch)
          if (!stopped.ok) {
            const current = this.store.get(id)
            if (current && current.status !== 'cancelled' && this.isEpochCurrent(id, epoch)) {
              try {
                this.save(id, { stopState: 'failed', blockedReason: stopped.error })
              } catch (saveErr) {
                console.error('[Meeting] natural terminal stopState persistence failed', saveErr)
              }
            }
            return { ok: false, error: stopped.error, meeting: this.store.get(id) ?? undefined }
          }
        }
      }
      return result
    } finally {
      this.running.delete(id)
      if (this.runs.get(id) === runState) this.runs.delete(id)
      this.clearCurrentTurns(id)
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

  async resume(id: string): Promise<MeetingResult> {
    const meeting = this.store.get(id)
    if (!meeting || meeting.status !== 'waiting_user') return { ok: false, error: '会议不在 waiting_user' }
    if (meeting.deleting || this.running.has(id) || this.resuming.has(id) || this.adopting.has(id) || this.stopping.has(id) || this.deleting.has(id) || meeting.stopState === 'stopping') {
      return { ok: false, error: '请先完成会议停止或删除' }
    }
    this.resuming.add(id)
    try {
      const beforeEpoch = this.currentEpoch(id)
      if (meeting.stopState === 'failed' || this.admissionClosed.has(id)) {
        // 暂停时挂了失败确认（预算暂停 + 终止余波失败实战）：继续前先自动收口，
        // 收不了口才拦——否则「继续会议」按钮看得见按不动，用户被逼去手动补停止
        if (this.store.list().some((item) => item.status === 'active' && item.id !== id)) {
          return { ok: false, error: '已有会议正在进行' }
        }
        const settled = await this.settleStop(id, meeting, beforeEpoch)
        if (!settled.ok) return settled
        // 收口期间用户可能已点了停止/删除/采纳/裁定：复核代次与状态后再继续，绝不把已取消/删除中的会议复活
        const after = this.store.get(id)
        if (!after || after.status !== 'waiting_user' || after.stopState || after.deleting
          || !this.isEpochCurrent(id, beforeEpoch) || this.adopting.has(id) || this.stopping.has(id) || this.deleting.has(id)) {
          return { ok: false, error: '会议状态已变化，继续已让位', meeting: after ?? undefined }
        }
      }
      if (this.store.list().some((item) => item.status === 'active' && item.id !== id)) {
        return { ok: false, error: '已有会议正在进行' }
      }
      const current = this.store.get(id)!
      if (current.flow === MEETING_FLOW_VERSION) {
        const stage = current.stage ?? 'opening'
        const unansweredChairs = this.unansweredChairTurns(current)
        const openDisputes = (current.disputes ?? []).filter((d) => d.status === 'open')
        const hasPendingConfirmations = this.pendingBlockingConfirmations(current).length > 0
        const triageDoneChairOnly = stage === 'triage'
          && current.triageCompletedRound === current.round
          && openDisputes.length > 0
          && openDisputes.every((d) => d.needsChair === true)
          && !hasPendingConfirmations
        if (unansweredChairs.length === 0 && (
          (stage === 'verdict' && current.verdictCompletedRound === current.round)
          || triageDoneChairOnly
        )) {
          return { ok: false, error: '没有新的补充，请直接裁定分歧或按现在的结论散会', meeting: current }
        }
      }

      const patch: Partial<Meeting> = {
        status: 'active',
        stopReason: undefined,
        stopIntent: undefined,
        blockedReason: undefined,
        pauseRequested: undefined
      }
      if (current.flow !== MEETING_FLOW_VERSION) {
        Object.assign(patch, this.upgradeLegacyMeeting(current))
      } else {
        const stage = current.stage ?? 'opening'
        const unansweredChairs = this.unansweredChairTurns(current)
        const hasNonChairOpenDisputes = (current.disputes ?? []).some((d) => d.status === 'open' && !d.needsChair)
        const hasPendingConfirmations = this.pendingBlockingConfirmations(current).length > 0
        let neededSpeeches = 0

        if (stage === 'verdict' && current.verdictCompletedRound === current.round && unansweredChairs.length > 0) {
          // 上次定稿已成功且收到新插话：只补跑一次 verdict（round + 1）
          patch.round = current.round + 1
          patch.stage = 'verdict'
          neededSpeeches = 1
        } else if (stage === 'triage' && current.triageCompletedRound === current.round
          && unansweredChairs.length > 0 && !hasNonChairOpenDisputes && !hasPendingConfirmations) {
          patch.round = current.round + 1
          patch.stage = 'verdict'
          neededSpeeches = 1
        } else if (stage === 'opening') {
          const doneOpeningIds = new Set(
            this.store.turns(current.id)
              .filter((t) => t.round === current.round && t.phase === 'opening' && t.status === 'done' && t.purpose === 'speech')
              .map((t) => t.agentId)
          )
          const missingOpenings = current.participants.filter((p) => !doneOpeningIds.has(p.agentId)).length
          neededSpeeches = Math.max(1, missingOpenings)
        } else if (stage === 'triage') {
          if (current.triageCompletedRound !== current.round) {
            neededSpeeches = this.findReusableStageTurn(current.id, current.round, 'triage', parseTriageOutput) ? 0 : 1
          } else if (hasNonChairOpenDisputes || hasPendingConfirmations) {
            neededSpeeches = Math.max(1, this.pendingRebuttalCount(current))
          }
        } else if (stage === 'rebuttal') {
          neededSpeeches = this.pendingRebuttalCount(current)
        } else {
          // verdict 失败或中途中断：可复用已完成正文则 0 次，否则重跑 1 次 verdict
          neededSpeeches = this.findReusableStageTurn(current.id, current.round, 'verdict', parseVerdictOutput) ? 0 : 1
        }

        // 发言额度：因发言上限停下仍按方案追加 N+2；否则保证本次要做的事有足够额度
        const currentMax = current.maxSpeeches ?? (2 * current.participants.length + 2)
        const usedSpeeches = current.speechCount ?? 0
        if (current.stopReason === 'budget' && usedSpeeches >= currentMax) {
          patch.maxSpeeches = Math.max(currentMax + current.participants.length + 2, usedSpeeches + neededSpeeches)
        } else if (neededSpeeches > 0 && usedSpeeches + neededSpeeches > currentMax) {
          patch.maxSpeeches = usedSpeeches + neededSpeeches
        }
      }

      // 时长与 token 触顶后，用户主动继续视为同意追加；累计值绝不清零
      const usedActiveMs = current.activeMs ?? 0
      const effectiveMaxDuration = patch.maxDurationMs ?? current.maxDurationMs
      if (usedActiveMs >= effectiveMaxDuration) {
        patch.maxDurationMs = usedActiveMs + MEETING_DURATION_EXTENSION_MS
      }
      const liveUsage = this.computeUsage(current) ?? current.usage
      const usedTokens = liveUsage?.totalTokens ?? 0
      if (current.maxTokens !== undefined && usedTokens >= current.maxTokens) {
        const step = current.tokenBudgetStep ?? current.maxTokens
        patch.maxTokens = usedTokens + step
        if (current.tokenBudgetStep === undefined) patch.tokenBudgetStep = step
      }

      this.save(id, patch)
      // 用户明确继续且 active 状态已落盘后开闸（P0-1）
      this.admissionClosed.delete(id)
    } finally {
      this.resuming.delete(id)
    }
    return this.start(id)
  }

  pause(id: string): MeetingResult {
    const meeting = this.store.get(id)
    if (!meeting || meeting.status !== 'active') return { ok: false, error: '会议不在 active' }
    if (this.admissionClosed.has(id) || meeting.stopState || meeting.deleting || this.adopting.has(id) || this.stopping.has(id) || this.deleting.has(id)) {
      return { ok: false, error: '会议正在停止、采纳或删除' }
    }
    this.pauseRequested.add(id)
    if (!this.running.has(id)) {
      this.save(id, {
        status: 'waiting_user',
        stopReason: 'user_pause',
        blockedReason: '用户请求暂停',
        pauseRequested: undefined,
        currentTurn: undefined,
        currentTurns: undefined
      })
    } else {
      // 立即可见：在途成员继续说完当前这段，之后零新派发
      this.save(id, { pauseRequested: true })
    }
    return { ok: true, meeting: this.store.get(id) ?? meeting }
  }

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
    opts?: { skipClearWrite?: boolean }
  ): Promise<MeetingResult & { leftover?: string[] }> {
    const firstBatchTasks = this.ownedTasks(meeting).filter((task) => task.meetingTaskRole !== 'container')
    const seenTaskIds = new Set(firstBatchTasks.map((t) => t.id))
    const [firstStopped, finished] = await Promise.all([
      this.stopExecutions(meeting, expectedEpoch, firstBatchTasks),
      this.waitForRun(id)
    ])
    let stopped = firstStopped
    const latestMeeting = this.store.get(id) ?? meeting
    const lateTasks = this.ownedTasks(latestMeeting).filter((task) => task.meetingTaskRole !== 'container' && !seenTaskIds.has(task.id))
    if (lateTasks.length > 0) {
      const lateStopped = await this.stopExecutions(latestMeeting, expectedEpoch, lateTasks)
      stopped = {
        ok: firstStopped.ok && lateStopped.ok,
        error: [firstStopped.error, lateStopped.error].filter(Boolean).join('；') || undefined,
        leftover: mergeUniqueStrings(firstStopped.leftover, lateStopped.leftover)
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
      // 收口成功即同步清残留停止意图并重开准入闸（非删除中）：否则 resume 经此收口后命中提前返回
      //（如「没有新的补充，请直接裁定分歧或按现在的结论散会」）时，rule/interject 仍被
      // 「会议正在停止、采纳或删除」拦死，重启 recover 还会看到残留 stopIntent='adopt' 误触发自动散会。
      // 落盘失败则保持闸关（下方 catch），可重试收口。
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
    this.releaseRun(id, 'aborted', '会议执行已终止')
    this.pauseRequested.delete(id)
    this.clearCurrentTurns(id)
    const targetStatus = meeting.status === 'concluded' ? 'concluded' : 'cancelled'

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
        currentTurns: undefined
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
          blockedReason: '会议执行已停止'
        })
        if (!this.deleting.has(id) && !committed?.deleting) {
          this.admissionClosed.delete(id)
        }
        return { ok: true, meeting: committed ?? undefined }
      } catch (saveErr) {
        const msg = saveErr instanceof Error ? saveErr.message : String(saveErr)
        console.error('[Meeting] authoritative cancel state persistence failed; keeping admission closed', saveErr)
        // P0-1：绝不报成功，内存闸保持关闭，再次点击停止可继续收口
        return { ok: false, error: `成员执行已终止，但停止状态落盘失败（可重试停止）：${msg}`, meeting: this.store.get(id) ?? undefined }
      }
    })()
    this.stopping.set(id, stopping)
    try { return await stopping }
    finally { if (this.stopping.get(id) === stopping) this.stopping.delete(id) }
  }

  /**
   * 主席按当前结论提前散会：
   * - 仅允许 active 或 waiting_user；
   * - 先同步关内存准入闸、推进代次、触发释放信号，尽力持久化 stopIntent='adopt'，再严格确认全部执行退出，确认前绝不写 concluded；
   * - 停止或落盘失败绝不报成功，内存闸保持关闭，可重试；
   * - 尚无当前 v2 归纳时用已完成的 opening 生成纪要，headline 写明「主席提前散会，尚未归纳」，不编造决定。
   */
  async adopt(id: string, opts?: { recover?: boolean }): Promise<MeetingResult> {
    const pending = this.adopting.get(id)
    if (pending) return pending
    const meeting = this.store.get(id)
    if (!meeting) return { ok: false, error: '会议不存在' }
    if (meeting.deleting || this.deleting.has(id) || this.stopping.has(id)
      || (!opts?.recover && meeting.stopState === 'stopping' && meeting.stopIntent !== 'adopt')) {
      return { ok: false, error: '请先完成会议停止或删除' }
    }
    if (meeting.status !== 'active' && meeting.status !== 'waiting_user') {
      return { ok: false, error: `会议当前状态不可提前散会: ${meeting.status}` }
    }

    // P0-1：先同步关闸、推进代次、释放调度器
    this.admissionClosed.add(id)
    const adoptEpoch = this.bumpEpoch(id)
    this.releaseRun(id, 'aborted', '主席提前散会')
    this.pauseRequested.delete(id)
    this.clearCurrentTurns(id)
    const activeMs = this.flushActiveMs(id, false)
    // 尽力先持久化停止意图（adopt）与新 epoch，绝不在此处写 concluded；写失败只记日志，绝不挡住真实终止
    try {
      this.save(id, {
        executionEpoch: adoptEpoch,
        activeMs,
        stopState: 'stopping',
        stopIntent: 'adopt',
        pauseRequested: undefined,
        blockedReason: '正在停止在途执行以按当前结论散会',
        currentTurn: undefined,
        currentTurns: undefined
      })
    } catch (error) {
      console.error('[Meeting] initial adopt state persistence failed; proceeding with member termination', error)
    }

    const adopting = (async (): Promise<MeetingResult> => {
      const settled = await this.settleStop(id, meeting, adoptEpoch, { skipClearWrite: true })
      if (!this.isEpochCurrent(id, adoptEpoch)) {
        return { ok: false, error: '会议状态已变化，提前散会已让位', meeting: this.store.get(id) ?? undefined }
      }
      if (!settled.ok) {
        const failedState = this.store.get(id)
        if (failedState && !failedState.deleting && failedState.status !== 'cancelled' && this.isEpochCurrent(id, adoptEpoch)) {
          try {
            this.save(id, {
              status: 'waiting_user',
              executionEpoch: adoptEpoch,
              stopState: 'failed',
              stopIntent: 'adopt',
              pendingExits: settled.leftover?.length ? settled.leftover : undefined,
              blockedReason: settled.error
            })
          } catch (saveErr) {
            console.error('[Meeting] failed adopt state persistence error', saveErr)
          }
        }
        return { ok: false, error: settled.error, meeting: this.store.get(id) ?? undefined }
      }
      const after = this.store.get(id)
      if (!after || after.deleting || after.status === 'cancelled' || after.status === 'concluded'
        || !this.isEpochCurrent(id, adoptEpoch)) {
        return { ok: false, error: '会议状态已变化，提前散会已让位', meeting: after ?? undefined }
      }

      const usage = this.computeUsage(after)
      const { minutesList, finalMinutes, disputes } = this.buildAdoptedMinutes(after)
      let updated: Meeting | null
      try {
        updated = this.save(id, {
          status: 'concluded',
          executionEpoch: adoptEpoch,
          stopReason: 'user_ruling',
          stopState: undefined,
          stopIntent: undefined,
          pendingExits: undefined,
          pauseRequested: undefined,
          blockedReason: undefined,
          currentTurn: undefined,
          currentTurns: undefined,
          concludedAt: this.now(),
          disputes,
          minutes: minutesList,
          ...(usage ? { usage } : {})
        })
      } catch (saveErr) {
        const msg = saveErr instanceof Error ? saveErr.message : String(saveErr)
        console.error('[Meeting] authoritative adopt conclude persistence failed; keeping admission closed', saveErr)
        return { ok: false, error: `成员执行已终止，但散会结案落盘失败（可重试散会）：${msg}`, meeting: this.store.get(id) ?? undefined }
      }
      if (!updated) return { ok: false, error: '会议不存在' }
      this.admissionClosed.delete(id)
      // P1-2：concluded 已落盘，后续纪要发布失败只记日志并标待补，绝不回退
      if (this.isEpochCurrent(id, adoptEpoch) && !updated.stopState && !updated.deleting) {
        this.publishMinutesSafe(updated, finalMinutes, '会议纪要·主席采纳')
      }
      return { ok: true, meeting: this.store.get(id) ?? updated }
    })()

    this.adopting.set(id, adopting)
    try { return await adopting }
    finally { if (this.adopting.get(id) === adopting) this.adopting.delete(id) }
  }

  /**
   * 主席对单个未决分歧做出裁定（仅 waiting_user，且无停止/删除/采纳/继续在途）：
   * - 原样保留未决分歧立场与少数意见；
   * - 最后一条 open 分歧裁定后自动结案为 concluded（stopReason/outcome='user_ruling'），并关闭此前保留的平台会话。
   */
  rule(id: string, disputeId: string, input: MeetingRulingInput): MeetingResult {
    const meeting = this.store.get(id)
    if (!meeting) return { ok: false, error: '会议不存在' }
    if (meeting.status !== 'waiting_user') return { ok: false, error: '仅在 waiting_user 状态可裁定分歧' }
    if (this.admissionClosed.has(id) || meeting.stopState || meeting.deleting || this.running.has(id) || this.resuming.has(id)
      || this.adopting.has(id) || this.stopping.has(id) || this.deleting.has(id)) {
      return { ok: false, error: '请先完成会议停止、采纳或删除' }
    }
    const disputes = (meeting.disputes ?? []).map((item) => structuredClone(item))
    const target = disputes.find((item) => item.id === disputeId)
    if (!target) return { ok: false, error: `分歧不存在: ${disputeId}` }
    if (target.status !== 'open') return { ok: false, error: `分歧 ${disputeId} 无需再次裁定` }

    let rulingText = ''
    let ruledAgentId: string | undefined
    if (input.choice === 'recommendation') {
      if (!target.recommendation?.trim()) return { ok: false, error: '该分歧没有主持人建议，请改选成员立场或自定义决定' }
      rulingText = target.recommendation.trim()
    } else if (input.choice === 'position') {
      const agentId = input.agentId?.trim()
      if (!agentId) return { ok: false, error: '按成员立场裁定时必须指定 agentId' }
      const matched = target.positions.find((pos) => pos.agentId === agentId)
      if (!matched) return { ok: false, error: `成员 ${agentId} 不在该分歧的立场名单内` }
      ruledAgentId = agentId
      const name = this.agentName(agentId)
      rulingText = input.text?.trim() || `采纳 ${name} 立场：${matched.stance}`
    } else if (input.choice === 'custom') {
      const custom = input.text?.trim()
      if (!custom) return { ok: false, error: '自定义裁定内容不能为空' }
      rulingText = custom
    } else {
      return { ok: false, error: '无效的裁定选项' }
    }

    target.status = 'ruled'
    target.ruling = {
      choice: input.choice,
      ...(ruledAgentId ? { agentId: ruledAgentId } : {}),
      text: rulingText,
      at: this.now()
    }

    const minutesList = meeting.minutes.map((entry) => structuredClone(entry))
    const latest: MeetingMinutes = minutesList.length
      ? minutesList[minutesList.length - 1]
      : {
          round: Math.max(1, meeting.round),
          headline: `主席裁定：${target.question}`,
          summary: `主席裁定：${target.question}`,
          decisions: [],
          objections: [],
          disputes: [],
          suggestions: [],
          actionItems: [],
          openQuestions: [],
          provenance: 'consensus:advisory'
        }
    if (!minutesList.length) minutesList.push(latest)
    latest.decisions = mergeRuledDecisions(latest.decisions, disputes)
    latest.disputes = disputes.map((item) => structuredClone(item))

    const remainingOpen = disputes.filter((item) => item.status === 'open').length
    if (remainingOpen === 0) {
      latest.outcome = 'user_ruling'
      const ruledHeadline = buildRuledHeadline(disputes)
      if (ruledHeadline) {
        const prevHeadline = latest.headline?.trim()
        if (prevHeadline && prevHeadline !== ruledHeadline) {
          latest.summary = prevHeadline
        }
        latest.headline = ruledHeadline
      }
      this.appendUnansweredChairs(meeting, latest, '主席裁定散会，该插话尚未由讨论回应')
      const cleanedLatest = sanitizeMinutesForUser(latest)
      minutesList[minutesList.length - 1] = cleanedLatest
      const cleanedDisputes = disputes.map((item) => sanitizeDisputeForUser(item))
      const ruleEpoch = this.bumpEpoch(id)
      const updated = this.save(id, {
        executionEpoch: ruleEpoch,
        disputes: cleanedDisputes,
        minutes: minutesList,
        status: 'concluded',
        stopReason: 'user_ruling',
        blockedReason: undefined,
        concludedAt: this.now()
      })!
      this.publishMinutesSafe(updated, cleanedLatest, '会议纪要·主席裁定')
      // P1-1：裁定结案时回收 waiting_user 期间 detach 保留的平台会话，防止泄漏
      if (this.cancelTask) {
        void this.stopExecutions(updated, ruleEpoch).then((stopped) => {
          if (!stopped.ok && this.isEpochCurrent(id, ruleEpoch)) {
            try {
              this.save(id, {
                stopState: 'failed',
                blockedReason: stopped.error,
                pendingExits: stopped.leftover.length ? stopped.leftover : undefined
              })
            } catch {}
          }
        }).catch((error) => console.error('[Meeting] post-ruling session cleanup failed', error))
      }
      return { ok: true, meeting: this.store.get(id) ?? updated }
    }

    latest.outcome = 'unresolved'
    const updated = this.save(id, {
      disputes,
      minutes: minutesList,
      blockedReason: `还有 ${remainingOpen} 个分歧等你决定`
    })!
    return { ok: true, meeting: updated }
  }

  interject(id: string, note: string, opts?: { mirrorCommentId?: string }): MeetingResult {
    const meeting = this.store.get(id)
    if (!meeting || (meeting.status !== 'active' && meeting.status !== 'waiting_user')) {
      return { ok: false, error: '会议不在 active 或 waiting_user' }
    }
    const value = note.trim()
    if (!value) return { ok: false, error: '插话不能为空' }
    if (this.admissionClosed.has(id) || meeting.stopState || meeting.deleting || this.adopting.has(id) || this.stopping.has(id) || this.deleting.has(id)) {
      return { ok: false, error: '会议正在停止、采纳或删除' }
    }
    const idOfTurn = `chair_${randomUUID()}`
    const phase: MeetingTurnPhase = meeting.flow === MEETING_FLOW_VERSION ? (meeting.stage ?? 'opening') : 'challenge'
    this.store.appendTurn({
      id: idOfTurn,
      meetingId: id,
      round: Math.max(1, meeting.round),
      phase,
      purpose: 'chair',
      agentId: 'user',
      officeTaskId: '',
      status: 'pending',
      speaker: { name: '用户', role: '主席', platform: 'user' },
      startedAt: this.now(),
      executionEpoch: meeting.executionEpoch
    })
    const alreadyMirrored = !!opts?.mirrorCommentId
    this.store.updateTurn(id, idOfTurn, {
      status: 'done',
      endedAt: this.now(),
      summary: value.slice(0, 500),
      publicVersion: publicVersion(this.store, id) + 1,
      mirror: alreadyMirrored
        ? { state: 'published', attempts: 1, commentId: opts.mirrorCommentId }
        : { state: 'pending', attempts: 0 }
    }, value)
    if (!alreadyMirrored) this.mirrorTurn(meeting, idOfTurn)
    this.notifyTurns(id)
    return { ok: true, meeting: this.store.get(id) ?? meeting }
  }

  async delete(id: string): Promise<MeetingResult> {
    const pending = this.deleting.get(id)
    if (pending) return pending
    const meeting = this.store.get(id)
    if (!meeting) return { ok: true }

    // P0-1：删除一开始即同步关内存准入闸并释放调度器，不依赖落盘
    this.admissionClosed.add(id)
    this.releaseRun(id, 'aborted', '会议正在删除')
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
              return { ok: true }
            }
            return { ok: false, error: '会议删除失败' }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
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

  approveAction(meetingId: string, itemIndex: number, verdict: 'approved' | 'rejected'): MeetingResult {
    const meeting = this.store.get(meetingId)
    if (!meeting || meeting.status !== 'concluded') return { ok: false, error: '只有已结束会议可以审批行动项' }
    const minutes = meeting.minutes[meeting.minutes.length - 1]
    const item = minutes?.actionItems[itemIndex]
    if (!item) return { ok: false, error: '行动项不存在' }
    item.approval = verdict
    if (verdict === 'approved') {
      if (!item.taskId && this.taskService) {
        const task = this.taskService.createTask({
          title: item.title,
          prompt: actionItemTaskPrompt(item.title, item.acceptance, {
            meetingId: meeting.id,
            topic: meeting.topic,
            brief: meeting.brief,
            headline: minutes.headline ?? minutes.summary,
            decisions: minutes.decisions
          }),
          workdir: meeting.workdir,
          agentId: item.ownerAgentId,
          parked: true,
          startNow: false,
          trigger: 'meeting'
        })
        item.taskId = task.id
      }
      this.save(meetingId, { minutes: meeting.minutes })
      if (item.taskId) this.startTask?.(item.taskId)
    }
    this.save(meetingId, { minutes: meeting.minutes })
    return { ok: true, meeting: this.store.get(meetingId) ?? meeting }
  }

  recover(): Meeting[] {
    const recovered: Meeting[] = []
    for (const meeting of this.store.list()) {
      for (const turn of this.store.turns(meeting.id).filter((item) => item.status === 'pending' || item.status === 'speaking')) {
        this.store.updateTurn(meeting.id, turn.id, {
          status: meeting.stopState || meeting.deleting || meeting.status === 'cancelled' ? 'cancelled' : 'failed',
          endedAt: this.now(),
          error: '应用重启，未收到本次公开发言结果',
          mirror: { state: 'skipped' }
        })
      }
      if (meeting.deleting) {
        void this.delete(meeting.id).catch((error) => console.error('[Meeting] delete recovery failed', error))
        continue
      }
      if (meeting.stopIntent === 'adopt' && meeting.status !== 'concluded' && meeting.status !== 'cancelled') {
        // 散会途中重启：继续完成散会，绝不翻成已取消；退出无法确认时停在 waiting_user + stopState='failed'
        void this.adopt(meeting.id, { recover: true }).catch((error) => console.error('[Meeting] adopt recovery failed', error))
        continue
      }
      if (meeting.stopState === 'failed' && meeting.status === 'waiting_user') {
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
      // P1-2：补发缺失的纪要记录（幂等，已存在且 done 则不重复发布）
      const latestMinutes = meeting.minutes.at(-1)
      const shouldEnsureMinutes = Boolean(latestMinutes) && (
        Boolean(meeting.pendingMinutesPublish)
        || (meeting.flow === MEETING_FLOW_VERSION && (
          meeting.status === 'concluded'
          || (meeting.status === 'waiting_user' && meeting.stopReason === 'needs_decision')
        ))
      )
      if (shouldEnsureMinutes && latestMinutes) {
        const label = meeting.pendingMinutesPublish
          || (meeting.status === 'concluded'
            ? (meeting.stopReason === 'user_ruling' ? '会议纪要·主席采纳' : '会议纪要')
            : '会议暂停·等你决定')
        this.publishMinutesSafe(meeting, latestMinutes, label)
      }
      if (meeting.status !== 'active') continue
      // 重启恢复：active → waiting_user，保留 stage，清空 currentTurn/currentTurns/pauseRequested
      const nextEpoch = this.bumpEpoch(meeting.id)
      const updated = this.save(meeting.id, {
        status: 'waiting_user',
        executionEpoch: nextEpoch,
        stopReason: 'failed',
        blockedReason: '应用重启导致会议中断，请确认继续',
        currentTurn: undefined,
        currentTurns: undefined,
        pauseRequested: undefined
      })
      if (updated) recovered.push(updated)
    }
    return recovered
  }

  // ==================== v2 主流程状态机 ====================

  private async run(id: string, epoch: number): Promise<MeetingResult> {
    this.activeClocks.set(id, { accountedAt: this.now() })
    try {
      while (true) {
        const meeting = this.store.get(id)
        if (this.admissionClosed.has(id) || !meeting || meeting.status !== 'active' || !this.isEpochCurrent(id, epoch) || meeting.stopState || meeting.deleting) {
          return { ok: true, meeting: meeting ?? undefined }
        }
        const stage: MeetingStage = meeting.stage ?? 'opening'
        let next: { done: true; result: MeetingResult } | { done: false }
        if (stage === 'opening') next = await this.runOpeningStage(meeting, epoch)
        else if (stage === 'triage') next = await this.runTriageStage(meeting, epoch)
        else if (stage === 'rebuttal') next = await this.runRebuttalStage(meeting, epoch)
        else next = await this.runVerdictStage(meeting, epoch)
        if (next.done) return next.result
      }
    } catch (error) {
      const current = this.store.get(id)
      // P1-2：concluded / waiting_user 已落盘后，绝不得因下游写入或收尾异常回退成 failed
      if (!current || current.status === 'cancelled' || current.status === 'concluded' || current.status === 'waiting_user'
        || current.deleting || !this.isEpochCurrent(id, epoch) || this.admissionClosed.has(id)) {
        if (current && (current.status === 'concluded' || current.status === 'waiting_user')) {
          console.error('[Meeting] post-commit error ignored to preserve settled meeting status', error)
        }
        return { ok: true, meeting: current ?? undefined }
      }
      if (error instanceof MeetingReleasedError) {
        if (error.kind === 'budget') {
          return this.pauseOrBudgetExit(id, epoch, { ok: false, kind: 'budget', reason: error.message }).result
        }
        return { ok: true, meeting: current ?? undefined }
      }
      const reason = error instanceof Error ? error.message : String(error)
      const updated = this.save(id, {
        status: 'failed',
        stopReason: 'failed',
        blockedReason: reason,
        activeMs: this.flushActiveMs(id, false),
        currentTurn: undefined,
        currentTurns: undefined,
        pauseRequested: undefined
      })!
      return { ok: false, error: reason, meeting: updated }
    } finally {
      this.flushActiveMs(id, true)
      this.refreshUsage(id)
      this.activeClocks.delete(id)
    }
  }

  private pauseOrBudgetExit(id: string, epoch: number, gate: Extract<GateResult, { ok: false }>, stage?: MeetingStage): { done: true; result: MeetingResult } {
    const current = this.store.get(id)
    if (gate.kind === 'aborted' || this.admissionClosed.has(id) || !current || current.status === 'cancelled' || current.deleting || !this.isEpochCurrent(id, epoch)) {
      return { done: true, result: { ok: true, meeting: current ?? undefined } }
    }
    this.pauseRequested.delete(id)
    const stopReason: MeetingStopReason = gate.kind === 'paused' ? 'user_pause' : 'budget'
    const updated = this.save(id, {
      status: 'waiting_user',
      stopReason,
      blockedReason: gate.reason,
      ...(stage ? { stage } : {}),
      activeMs: this.flushActiveMs(id, false),
      usage: this.computeUsage(current),
      pauseRequested: undefined,
      currentTurn: undefined,
      currentTurns: undefined
    })!
    return { done: true, result: { ok: true, meeting: updated } }
  }

  /** opening：全员并行，输入在派发任何一份之前基于同一份快照一次性生成；失败成员串行重试一次 */
  private async runOpeningStage(meeting: Meeting, epoch: number): Promise<{ done: true; result: MeetingResult } | { done: false }> {
    const id = meeting.id
    const round = meeting.round
    const doneAgentIds = new Set(
      this.store.turns(id)
        .filter((t) => t.round === round && t.phase === 'opening' && t.status === 'done' && t.purpose === 'speech')
        .map((t) => t.agentId)
    )
    const pending = meeting.participants.filter((p) => !doneAgentIds.has(p.agentId))

    if (pending.length > 0) {
      // 约束 #3：opening 的几份输入必须在派发任何一份之前一次性基于同一份快照生成好
      const snapshot = captureMeetingSnapshot(this.store, id, { excludeRoundOpening: round })
      const answeredChairs = this.answeredChairTurnIds(meeting)
      const buildOpeningFor = (participant: MeetingParticipant, forceFull = false): PreparedSpeech => {
        const ctx = assembleV2MeetingContext(snapshot, meeting, {
          stage: 'opening',
          participant,
          deliveredTurnIds: forceFull ? undefined : this.priorDeliveredTurnIds(id, participant),
          answeredChairTurnIds: answeredChairs
        })
        const prompt = openingPrompt({
          round,
          chairRequirements: ctx.chairRequirements,
          contextData: ctx.contextData,
          investigators: this.investigatorNames(participant.agentId),
          transport: this.transportFor(participant.agentId)
        })
        return {
          prompt,
          delivery: ctx.delivery,
          contextVersion: snapshot.version,
          unansweredChairTurnIds: ctx.unansweredChairTurnIds,
          chairLabelToTurnId: ctx.chairLabelToTurnId
        }
      }
      const preparedByAgent = new Map<string, PreparedSpeech>()
      for (const participant of pending) {
        preparedByAgent.set(participant.agentId, buildOpeningFor(participant, false))
      }

      const gateStop = await this.withDurationTimer(id, epoch, async (): Promise<Extract<GateResult, { ok: false }> | null> => {
        // 逐个过统一派发闸，通过的立即并行启动，全部用 Promise.allSettled 等待
        let stop: Extract<GateResult, { ok: false }> | null = null
        const launched: Array<{ participant: MeetingParticipant; promise: Promise<SpeakResult> }> = []
        for (const participant of pending) {
          const gate = this.checkDispatchGate(id, epoch, { countAsSpeech: true })
          if (!gate.ok) {
            stop = gate
            break
          }
          const initialPrepared = preparedByAgent.get(participant.agentId)!
          launched.push({
            participant,
            promise: this.speak(
              gate.meeting,
              participant,
              'opening',
              (forceFull) => forceFull ? buildOpeningFor(participant, true) : initialPrepared,
              { epoch }
            )
          })
        }

        const settled = await Promise.allSettled(launched.map((entry) => entry.promise))
        this.flushActiveMs(id, true)
        this.refreshUsage(id)

        const failedFirstPass: Array<{ participant: MeetingParticipant; error: string }> = []
        for (let i = 0; i < settled.length; i++) {
          const outcome = settled[i]
          const participant = launched[i].participant
          if (outcome.status === 'fulfilled') {
            doneAgentIds.add(participant.agentId)
          } else {
            failedFirstPass.push({
              participant,
              error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
            })
          }
        }

        const released = this.runs.get(id)?.released
        if (released) {
          return { ok: false, kind: released.kind, reason: released.reason }
        }

        // 检查执行期间是否被中止/取消
        const afterBatch = this.store.get(id)
        if (!afterBatch || afterBatch.status !== 'active' || !this.isEpochCurrent(id, epoch) || afterBatch.stopState || afterBatch.deleting || this.admissionClosed.has(id)) {
          return { ok: false, kind: 'aborted', reason: '会议执行已终止' }
        }

        // 并发失败兜底：失败成员在本批全部落定后串行自动重试一次（不计入 maxSpeeches，计入用量）
        if (!stop && failedFirstPass.length > 0) {
          for (const failed of failedFirstPass) {
            const retryGate = this.checkDispatchGate(id, epoch, { countAsSpeech: false })
            if (!retryGate.ok) {
              stop = retryGate
              break
            }
            const initialPrepared = preparedByAgent.get(failed.participant.agentId)!
            try {
              await this.speak(
                retryGate.meeting,
                failed.participant,
                'opening',
                (forceFull) => forceFull ? buildOpeningFor(failed.participant, true) : initialPrepared,
                { epoch }
              )
              doneAgentIds.add(failed.participant.agentId)
            } catch (err) {
              if (err instanceof MeetingReleasedError) {
                stop = { ok: false, kind: err.kind, reason: err.message }
                break
              }
              // 仍失败：记入缺席者（由后续汇总读取失败 turn 的 error）
            }
            this.flushActiveMs(id, true)
            this.refreshUsage(id)
          }
        }

        return stop
      })

      if (gateStop) {
        const nextStage: MeetingStage = doneAgentIds.size === meeting.participants.length ? 'triage' : 'opening'
        return this.pauseOrBudgetExit(id, epoch, gateStop, nextStage)
      }
    }

    // 检查期间是否被暂停（确保暂停后零新派发）
    if (this.pauseRequested.has(id) || this.store.get(id)?.pauseRequested) {
      const nextStage: MeetingStage = doneAgentIds.size >= 2 ? 'triage' : 'opening'
      return this.pauseOrBudgetExit(id, epoch, { ok: false, kind: 'paused', reason: '用户请求暂停' }, nextStage)
    }

    const latest = this.store.get(id)
    if (!latest || latest.status !== 'active' || !this.isEpochCurrent(id, epoch) || this.admissionClosed.has(id)) {
      return { done: true, result: { ok: true, meeting: latest ?? undefined } }
    }

    // 有效 opening 至少 2 份才继续；不足 2 份进 waiting_user (insufficient_speeches)，继续时只补跑缺席者
    if (doneAgentIds.size < 2) {
      const absentees = this.collectOpeningAbsentees(latest, round)
      const updated = this.save(id, {
        status: 'waiting_user',
        stage: 'opening',
        stopReason: 'insufficient_speeches',
        blockedReason: `仅收到 ${doneAgentIds.size} 份有效独立发言（至少需要 2 份），继续时将只补跑缺席成员`,
        activeMs: this.flushActiveMs(id, false),
        usage: this.computeUsage(latest),
        pauseRequested: undefined,
        currentTurn: undefined,
        currentTurns: undefined,
        ...(absentees.length && latest.minutes.length === 0 ? {} : {})
      })!
      return { done: true, result: { ok: true, meeting: updated } }
    }

    this.save(id, { stage: 'triage' })
    return { done: false }
  }

  /** triage：主持人归纳（坏 JSON 同会话重发一次；失败重试一次，仍失败换下一位有有效 opening 的成员并记录换人） */
  private async runTriageStage(meeting: Meeting, epoch: number): Promise<{ done: true; result: MeetingResult } | { done: false }> {
    const id = meeting.id
    const round = meeting.round
    // 仅当持久化标记明确记录本轮归纳已成功时才按已有归纳分流（坏 JSON 失败绝不跳过重跑）
    if (meeting.triageCompletedRound === round && meeting.minutes.some((m) => m.round === round)) {
      const existingDisputes = meeting.disputes ?? []
      const openDisputes = existingDisputes.filter((d) => d.status === 'open')
      const rebuttableOpen = openDisputes.filter((d) => !d.needsChair)
      const hasPendingConfirmations = this.pendingBlockingConfirmations(meeting).length > 0
      const unanswered = this.unansweredChairTurns(meeting)
      if (rebuttableOpen.length > 0 || hasPendingConfirmations) {
        this.save(id, { stage: 'rebuttal' })
        return { done: false }
      }
      if (unanswered.length > 0) {
        this.save(id, { stage: 'verdict' })
        return { done: false }
      }
      const existingMinutes = meeting.minutes[meeting.minutes.length - 1]
      if (openDisputes.length > 0) {
        const updated = this.save(id, {
          status: 'waiting_user',
          stage: 'triage',
          stopReason: 'needs_decision',
          blockedReason: `有 ${openDisputes.length} 个分歧等你决定`,
          activeMs: this.flushActiveMs(id, false),
          usage: this.computeUsage(meeting),
          pauseRequested: undefined,
          currentTurn: undefined,
          currentTurns: undefined
        })!
        if (this.isEpochCurrent(id, epoch) && !updated.stopState && !updated.deleting) {
          this.publishMinutesSafe(updated, existingMinutes, '会议暂停·等你决定')
        }
        return { done: true, result: { ok: true, meeting: updated } }
      }
      const updated = this.save(id, {
        status: 'concluded',
        stage: 'triage',
        stopReason: 'converged',
        blockedReason: undefined,
        concludedAt: this.now(),
        activeMs: this.flushActiveMs(id, false),
        usage: this.computeUsage(meeting),
        currentTurn: undefined,
        currentTurns: undefined
      })!
      if (this.isEpochCurrent(id, epoch) && !updated.stopState && !updated.deleting) {
        this.publishMinutesSafe(updated, existingMinutes, '会议纪要')
      }
      return { done: true, result: { ok: true, meeting: updated } }
    }
    const openingInfo = this.loadRoundOpenings(meeting, round)
    const { blockingItems, suggestions: openingSuggestions } = collectOpeningLedger(openingInfo.ledgerInputs)
    const absentees = this.collectOpeningAbsentees(meeting, round)
    const validOpeningIds = new Set(openingInfo.doneTurns.map((t) => t.agentId))

    // 确定主持人与唯一候补主持人（下一位有有效 opening 的成员）
    const designatedHost = meeting.participants.find((p) => p.role === 'host') ?? meeting.participants[0]
    const fallbackHost = meeting.participants.find((p) => p.agentId !== designatedHost.agentId && validOpeningIds.has(p.agentId)) ?? null

    const buildTriagePrepared = (speaker: MeetingParticipant, snapshot: MeetingContextSnapshot, hostSwapNotice?: string, forceFull = false): PreparedSpeech => {
      const ctx = assembleV2MeetingContext(snapshot, meeting, {
        stage: 'triage',
        participant: speaker,
        deliveredTurnIds: forceFull ? undefined : this.priorDeliveredTurnIds(id, speaker),
        answeredChairTurnIds: this.answeredChairTurnIds(meeting),
        blockingItems,
        absentees
      })
      const prompt = triagePrompt({
        round,
        chairRequirements: ctx.chairRequirements,
        contextData: ctx.contextData,
        blockingItems: blockingItems.map((b) => ({ id: b.id, agentName: b.agentName, text: b.text })),
        participants: meeting.participants.map((p) => ({ agentId: p.agentId, name: this.agentName(p.agentId), role: p.role })),
        owners: this.ownerNames(meeting),
        investigators: this.investigatorNames(speaker.agentId),
        transport: this.transportFor(speaker.agentId),
        hostSwapNotice
      })
      return {
        prompt,
        delivery: ctx.delivery,
        contextVersion: snapshot.version,
        unansweredChairTurnIds: ctx.unansweredChairTurnIds,
        chairLabelToTurnId: ctx.chairLabelToTurnId
      }
    }

    const attemptTriageWith = async (
      speaker: MeetingParticipant,
      firstCountsAsSpeech: boolean,
      hostSwapNotice?: string
    ): Promise<{ kind: 'ok'; output: TriageOutput; servedChairIds: string[]; chairLabelToTurnId: Record<string, string>; turn: MeetingTurnDetail } | { kind: 'gate'; gate: Extract<GateResult, { ok: false }> } | { kind: 'failed'; rawText?: string; error: string }> => {
      const gate1 = this.checkDispatchGate(id, epoch, { countAsSpeech: firstCountsAsSpeech })
      if (!gate1.ok) return { kind: 'gate', gate: gate1 }
      const snapshot = captureMeetingSnapshot(this.store, id)
      const prepared = buildTriagePrepared(speaker, snapshot, hostSwapNotice, false)

      let lastRaw: string | undefined
      let lastError = '主持人归纳失败'
      try {
        const res1 = await this.speak(
          gate1.meeting,
          speaker,
          'triage',
          (forceFull) => forceFull ? buildTriagePrepared(speaker, snapshot, hostSwapNotice, true) : prepared,
          { epoch, roleOverride: 'host' }
        )
        lastRaw = res1.text
        const parsed1 = parseTriageOutput(res1.text)
        if (parsed1) return { kind: 'ok', output: parsed1, servedChairIds: prepared.unansweredChairTurnIds, chairLabelToTurnId: prepared.chairLabelToTurnId, turn: res1.turn }
        // 坏 JSON：同会话重发一次（计入自动重试）
        const retryGate = this.checkDispatchGate(id, epoch, { countAsSpeech: false })
        if (!retryGate.ok) return { kind: 'gate', gate: retryGate }
        const retrySnapshot = captureMeetingSnapshot(this.store, id)
        const retryPrepared: PreparedSpeech = {
          prompt: triageRetryPrompt(this.transportFor(speaker.agentId)),
          delivery: { ...prepared.delivery, publicVersion: retrySnapshot.version },
          contextVersion: retrySnapshot.version,
          unansweredChairTurnIds: prepared.unansweredChairTurnIds,
          chairLabelToTurnId: prepared.chairLabelToTurnId
        }
        try {
          const res2 = await this.speak(
            retryGate.meeting,
            speaker,
            'triage',
            (forceFull) => forceFull ? buildTriagePrepared(speaker, retrySnapshot, hostSwapNotice, true) : retryPrepared,
            { epoch, investigate: false, roleOverride: 'host' }
          )
          lastRaw = res2.text
          const parsed2 = parseTriageOutput(res2.text)
          if (parsed2) return { kind: 'ok', output: parsed2, servedChairIds: prepared.unansweredChairTurnIds, chairLabelToTurnId: prepared.chairLabelToTurnId, turn: res2.turn }
          lastError = '主持人归纳输出无法解析为合法 JSON'
        } catch (err2) {
          if (err2 instanceof MeetingReleasedError) {
            return { kind: 'gate', gate: { ok: false, kind: err2.kind, reason: err2.message } }
          }
          lastError = err2 instanceof Error ? err2.message : String(err2)
        }
        return { kind: 'failed', rawText: lastRaw, error: lastError }
      } catch (err1) {
        if (err1 instanceof MeetingReleasedError) {
          return { kind: 'gate', gate: { ok: false, kind: err1.kind, reason: err1.message } }
        }
        lastError = err1 instanceof Error ? err1.message : String(err1)
        const current = this.store.get(id)
        if (!current || current.status !== 'active' || !this.isEpochCurrent(id, epoch) || this.admissionClosed.has(id)) {
          return { kind: 'gate', gate: { ok: false, kind: 'aborted', reason: '会议执行已终止' } }
        }
        // 执行失败：自动重试一次
        const retryGate = this.checkDispatchGate(id, epoch, { countAsSpeech: false })
        if (!retryGate.ok) return { kind: 'gate', gate: retryGate }
        try {
          const res2 = await this.speak(
            retryGate.meeting,
            speaker,
            'triage',
            (forceFull) => forceFull ? buildTriagePrepared(speaker, snapshot, hostSwapNotice, true) : prepared,
            { epoch, roleOverride: 'host' }
          )
          lastRaw = res2.text
          const parsed2 = parseTriageOutput(res2.text)
          if (parsed2) return { kind: 'ok', output: parsed2, servedChairIds: prepared.unansweredChairTurnIds, chairLabelToTurnId: prepared.chairLabelToTurnId, turn: res2.turn }
          lastError = '主持人重试归纳输出无法解析为合法 JSON'
        } catch (err2) {
          if (err2 instanceof MeetingReleasedError) {
            return { kind: 'gate', gate: { ok: false, kind: err2.kind, reason: err2.message } }
          }
          lastError = err2 instanceof Error ? err2.message : String(err2)
        }
        return { kind: 'failed', rawText: lastRaw, error: lastError }
      }
    }

    let triageOutcome: { kind: 'ok'; output: TriageOutput; servedChairIds: string[]; chairLabelToTurnId: Record<string, string>; turn: MeetingTurnDetail } | { kind: 'gate'; gate: Extract<GateResult, { ok: false }> } | { kind: 'failed'; rawText?: string; error: string }
    let swappedNotice: string | undefined

    // P1-2：主持人归纳已 done 但阶段标记尚未写入时重启，先尝试解析已有正文，能解析直接复用不重跑
    const reusableTriage = this.findReusableStageTurn(id, round, 'triage', parseTriageOutput)
    if (reusableTriage) {
      const priorAnswered = this.answeredChairTurnIds(meeting)
      const servedChairIds = this.orderChairTurnIds(id, (reusableTriage.turn.delivery?.chairTurnIds ?? []).filter((cid) => !priorAnswered.has(cid)))
      const chairLabelToTurnId = reusableTriage.turn.delivery?.chairLabels ?? this.buildChairLabelMap(servedChairIds)
      if (reusableTriage.turn.agentId !== designatedHost.agentId) {
        const live = this.store.get(id)!
        this.save(id, {
          participants: live.participants.map((p) => ({
            ...p,
            role: (p.agentId === reusableTriage.turn.agentId ? 'host' : 'member') as MeetingRole
          }))
        })
      }
      triageOutcome = { kind: 'ok', output: reusableTriage.parsed, servedChairIds, chairLabelToTurnId, turn: reusableTriage.turn }
    } else {
      triageOutcome = await this.withDurationTimer(id, epoch, async () => {
        let outcome = await attemptTriageWith(designatedHost, true)
        if (outcome.kind === 'gate') return outcome
        if (outcome.kind === 'failed' && fallbackHost) {
          const fromName = this.agentName(designatedHost.agentId)
          const toName = this.agentName(fallbackHost.agentId)
          swappedNotice = `原主持人 ${fromName} 归纳失败，现改由 ${toName} 代为主持归纳。`
          const fallbackOutcome = await attemptTriageWith(fallbackHost, false, swappedNotice)
          if (fallbackOutcome.kind === 'gate') return fallbackOutcome
          if (fallbackOutcome.kind === 'ok') {
            // 持久化换人：把 host 角色转交给候补成员，后续 verdict 与续跑沿用新主持人
            const live = this.store.get(id)!
            const updatedParticipants = live.participants.map((p) => ({
              ...p,
              role: (p.agentId === fallbackHost.agentId ? 'host' : 'member') as MeetingRole
            }))
            this.save(id, { participants: updatedParticipants })
          }
          outcome = fallbackOutcome
        }
        return outcome
      })
      if (triageOutcome.kind === 'gate') return this.pauseOrBudgetExit(id, epoch, triageOutcome.gate, 'triage')
    }

    const latest = this.store.get(id)
    if (!latest || latest.status !== 'active' || !this.isEpochCurrent(id, epoch) || this.admissionClosed.has(id)) {
      return { done: true, result: { ok: true, meeting: latest ?? undefined } }
    }

    // 主持人与候补均失败：保守处理——展示各方原文交用户，绝不伪造共识
    if (triageOutcome.kind === 'failed') {
      const fallbackDisputes = blockingItems.map((b, idx) => ({
        id: `D${idx + 1}`,
        question: b.text,
        positions: latest.participants.some((p) => p.agentId === b.agentId)
          ? [{ agentId: b.agentId, stance: b.text }]
          : [],
        consequence: '主持人归纳失败，原阻塞意见保留交主席处理。',
        status: 'open' as const
      }))
      const rawHighlights = openingInfo.doneTurns.map((turn) => {
        const name = turn.speaker?.name ?? this.agentName(turn.agentId)
        const snippet = stripMeetingTags(turn.body ?? turn.summary ?? '').slice(0, 300)
        return `${name}：${snippet}`
      })
      const priorChairs = latest.minutes.at(-1)?.chairResponses ?? []
      const unansweredIds = this.unansweredChairTurns(latest).map((t) => t.id)
      const chairResponses = reconcileChairResponses(unansweredIds, [], priorChairs)
      const fallbackBlocking: MeetingBlockingResolution[] = blockingItems.map((b, idx) => ({
        id: b.id,
        agentId: b.agentId,
        text: b.text,
        coveredBy: 'dispute',
        ref: `D${idx + 1}`
      }))
      const fallbackMinutes: MeetingMinutes = sanitizeMinutesForUser({
        round,
        headline: '主持人归纳失败，已保留各方独立发言原文等待主席处理',
        summary: '主持人归纳失败，已保留各方独立发言原文等待主席处理',
        outcome: 'unresolved',
        decisions: [],
        objections: [],
        disputes: fallbackDisputes,
        ...(fallbackBlocking.length ? { blocking: fallbackBlocking } : {}),
        suggestions: openingSuggestions,
        actionItems: [],
        openQuestions: rawHighlights,
        ...(chairResponses.length ? { chairResponses } : {}),
        ...(absentees.length ? { absentees } : {}),
        provenance: 'consensus:advisory'
      })
      const nextMinutes = this.upsertRoundMinutes(latest.minutes, fallbackMinutes)
      const updated = this.save(id, {
        status: 'waiting_user',
        stage: 'triage',
        stopReason: 'needs_decision',
        blockedReason: `主持人归纳失败（${triageOutcome.error}），已保留各方原文交主席决定`,
        disputes: fallbackDisputes,
        minutes: nextMinutes,
        activeMs: this.flushActiveMs(id, false),
        usage: this.computeUsage(latest),
        pauseRequested: undefined,
        currentTurn: undefined,
        currentTurns: undefined
      })!
      if (this.isEpochCurrent(id, epoch) && !updated.stopState && !updated.deleting) {
        this.publishMinutesSafe(updated, fallbackMinutes, '会议暂停·归纳失败')
      }
      return { done: true, result: { ok: true, meeting: updated } }
    }

    // 归纳成功：宿主校验并补登漏报的阻塞意见、补齐分歧提出者立场、标记主持人自确认与待提出者确认的阻塞项
    const participantIds = new Set(latest.participants.map((p) => p.agentId))
    const activeHostId = triageOutcome.turn.agentId
    const { disputes: rawDisputes, blocking } = reconcileTriageResult(triageOutcome.output, blockingItems, participantIds, [], activeHostId)
    const disputes = rawDisputes.map((d) => sanitizeDisputeForUser(d))
    const pendingConfirmations = blocking.filter((b) => b.coveredBy === 'consensus' && !b.confirmation && participantIds.has(b.agentId))
    const priorChairs = latest.minutes.at(-1)?.chairResponses ?? []
    const allChairIdsNow = this.allDoneChairTurnIds(id)
    const lateChairs = allChairIdsNow.filter((cid) => !triageOutcome.servedChairIds.includes(cid) && !this.answeredChairTurnIds(latest).has(cid))
    const chairResponses = reconcileChairResponses(
      triageOutcome.servedChairIds,
      triageOutcome.output.chairResponses,
      priorChairs,
      lateChairs,
      triageOutcome.chairLabelToTurnId
    )
    const unansweredAfterTriage = chairResponses.filter((row) => row.verdict === 'unanswered')
    // 小建议以主持人合并后的为准：非空替换 opening 汇总，空数组才回退到 opening 避免丢失
    const mergedSuggestions = selectHostSuggestions(triageOutcome.output.suggestions, openingSuggestions)
    const headline = triageOutcome.output.headline || '主持人已完成归纳'
    const openDisputes = disputes.filter((d) => d.status === 'open')
    const rebuttableOpenDisputes = openDisputes.filter((d) => !d.needsChair)
    const chairOnlyDisputes = openDisputes.length > 0 && rebuttableOpenDisputes.length === 0
    const needsRebuttal = rebuttableOpenDisputes.length > 0 || pendingConfirmations.length > 0

    const triageMinutes: MeetingMinutes = sanitizeMinutesForUser({
      round,
      headline,
      summary: headline,
      outcome: openDisputes.length === 0 && pendingConfirmations.length === 0 && unansweredAfterTriage.length === 0 ? 'consensus' : 'unresolved',
      decisions: triageOutcome.output.consensus.map((item) => item.text).filter(Boolean),
      objections: [],
      disputes,
      ...(blocking.length ? { blocking } : {}),
      suggestions: mergedSuggestions,
      actionItems: triageOutcome.output.actionItems.map((item) => ({
        title: item.title,
        ownerAgentId: this.resolveOwner(item.owner),
        acceptance: item.acceptance,
        approval: 'pending' as const
      })),
      openQuestions: triageOutcome.output.openQuestions,
      ...(chairResponses.length ? { chairResponses } : {}),
      ...(absentees.length ? { absentees } : {}),
      provenance: 'consensus:advisory'
    })
    const nextMinutes = this.upsertRoundMinutes(latest.minutes, triageMinutes)

    // 暂停请求优先：在途 triage 结束后零新派发
    if (this.pauseRequested.has(id) || this.store.get(id)?.pauseRequested) {
      const nextStage: MeetingStage = needsRebuttal ? 'rebuttal' : unansweredAfterTriage.length > 0 ? 'verdict' : 'triage'
      this.save(id, { disputes, minutes: nextMinutes, triageCompletedRound: round })
      return this.pauseOrBudgetExit(id, epoch, { ok: false, kind: 'paused', reason: '用户请求暂停' }, nextStage)
    }

    // 路径 1：无分歧、无待确认阻塞意见且无未回应插话 → 直接结案（3 人无阻塞仍恰好 4 次发言）
    if (openDisputes.length === 0 && pendingConfirmations.length === 0 && unansweredAfterTriage.length === 0) {
      const updated = this.save(id, {
        status: 'concluded',
        stage: 'triage',
        triageCompletedRound: round,
        stopReason: 'converged',
        blockedReason: undefined,
        disputes,
        minutes: nextMinutes,
        concludedAt: this.now(),
        activeMs: this.flushActiveMs(id, false),
        usage: this.computeUsage(latest),
        currentTurn: undefined,
        currentTurns: undefined
      })!
      if (this.isEpochCurrent(id, epoch) && !updated.stopState && !updated.deleting) {
        this.publishMinutesSafe(updated, triageMinutes, swappedNotice ? `会议纪要（${swappedNotice}）` : '会议纪要')
      }
      return { done: true, result: { ok: true, meeting: updated } }
    }

    // 路径 2：只剩需要主席拍板（needsChair）的分歧，且无待确认阻塞意见与未回应插话 → 直接进 waiting_user，不再花 rebuttal 和 verdict 发言
    if (chairOnlyDisputes && pendingConfirmations.length === 0 && unansweredAfterTriage.length === 0) {
      const updated = this.save(id, {
        status: 'waiting_user',
        stage: 'triage',
        triageCompletedRound: round,
        stopReason: 'needs_decision',
        blockedReason: `有 ${openDisputes.length} 个分歧等你决定`,
        disputes,
        minutes: nextMinutes,
        activeMs: this.flushActiveMs(id, false),
        usage: this.computeUsage(latest),
        pauseRequested: undefined,
        currentTurn: undefined,
        currentTurns: undefined
      })!
      if (this.isEpochCurrent(id, epoch) && !updated.stopState && !updated.deleting) {
        this.publishMinutesSafe(updated, triageMinutes, '会议暂停·等你决定')
      }
      return { done: true, result: { ok: true, meeting: updated } }
    }

    // 路径 3：无待进 rebuttal 的分歧且无待确认阻塞意见，但有未回应插话 → 跳过 rebuttal，直接走一次 verdict
    if (!needsRebuttal && unansweredAfterTriage.length > 0) {
      this.save(id, { disputes, minutes: nextMinutes, stage: 'verdict', triageCompletedRound: round })
      return { done: false }
    }

    // 路径 4：有非 needsChair 的未决分歧或待提出者确认的共识覆盖阻塞意见 → 进入 rebuttal（同批并行，每人至多一次）
    this.save(id, { disputes, minutes: nextMinutes, stage: 'rebuttal', triageCompletedRound: round })
    return { done: false }
  }

  /** rebuttal：分歧涉及方与被共识覆盖阻塞意见的提出者同批并行回应（每人仍只发言一次）；失败串行重试一次；宿主计算状态 */
  private async runRebuttalStage(meeting: Meeting, epoch: number): Promise<{ done: true; result: MeetingResult } | { done: false }> {
    const id = meeting.id
    const round = meeting.round
    const participantIds = new Set(meeting.participants.map((p) => p.agentId))
    const disputes = (meeting.disputes ?? []).map((item) => structuredClone(item))
    const hadAnyDisputesBefore = disputes.length > 0
    const actionableDisputes = disputes.filter((d) => d.status === 'open' && !d.needsChair && d.positions.length >= 2)
    const pendingConfirmations = this.pendingBlockingConfirmations(meeting)
    const involvedIds = new Set<string>()
    for (const d of actionableDisputes) {
      for (const pos of d.positions) involvedIds.add(pos.agentId)
    }
    for (const c of pendingConfirmations) {
      if (participantIds.has(c.agentId)) involvedIds.add(c.agentId)
    }

    const doneRebuttalTurns = this.store.turns(id).filter((t) => t.round === round && t.phase === 'rebuttal' && t.status === 'done' && t.purpose === 'speech')
    const doneAgentIds = new Set(doneRebuttalTurns.map((t) => t.agentId))
    const pending = meeting.participants.filter((p) => involvedIds.has(p.agentId) && !doneAgentIds.has(p.agentId))

    if (pending.length > 0) {
      const snapshot = captureMeetingSnapshot(this.store, id, { excludeRoundRebuttal: round })
      const answeredChairs = this.answeredChairTurnIds(meeting)
      const buildRebuttalFor = (participant: MeetingParticipant, forceFull = false): PreparedSpeech => {
        const myDisputes = actionableDisputes.filter((d) => d.positions.some((pos) => pos.agentId === participant.agentId))
        const myConfirmations = pendingConfirmations
          .filter((c) => c.agentId === participant.agentId)
          .map((c) => ({ id: c.id, text: c.text, consensusText: c.ref }))
        const ctx = assembleV2MeetingContext(snapshot, meeting, {
          stage: 'rebuttal',
          participant,
          deliveredTurnIds: forceFull ? undefined : this.priorDeliveredTurnIds(id, participant),
          answeredChairTurnIds: answeredChairs,
          disputes: myDisputes,
          ...(myConfirmations.length ? { blockingConfirmations: myConfirmations } : {})
        })
        const prompt = rebuttalPrompt({
          round,
          chairRequirements: ctx.chairRequirements,
          contextData: ctx.contextData,
          disputes: myDisputes.map((d) => ({
            id: d.id,
            question: d.question,
            recommendation: d.recommendation,
            consequence: d.consequence,
            positions: d.positions
          })),
          ...(myConfirmations.length ? { confirmations: myConfirmations } : {}),
          investigators: this.investigatorNames(participant.agentId),
          transport: this.transportFor(participant.agentId)
        })
        return {
          prompt,
          delivery: ctx.delivery,
          contextVersion: snapshot.version,
          unansweredChairTurnIds: ctx.unansweredChairTurnIds,
          chairLabelToTurnId: ctx.chairLabelToTurnId
        }
      }
      const preparedByAgent = new Map<string, PreparedSpeech>()
      for (const participant of pending) {
        preparedByAgent.set(participant.agentId, buildRebuttalFor(participant, false))
      }

      const gateStop = await this.withDurationTimer(id, epoch, async (): Promise<Extract<GateResult, { ok: false }> | null> => {
        let stop: Extract<GateResult, { ok: false }> | null = null
        const launched: Array<{ participant: MeetingParticipant; promise: Promise<SpeakResult> }> = []
        for (const participant of pending) {
          const gate = this.checkDispatchGate(id, epoch, { countAsSpeech: true })
          if (!gate.ok) {
            stop = gate
            break
          }
          const initialPrepared = preparedByAgent.get(participant.agentId)!
          launched.push({
            participant,
            promise: this.speak(
              gate.meeting,
              participant,
              'rebuttal',
              (forceFull) => forceFull ? buildRebuttalFor(participant, true) : initialPrepared,
              { epoch }
            )
          })
        }

        const settled = await Promise.allSettled(launched.map((entry) => entry.promise))
        this.flushActiveMs(id, true)
        this.refreshUsage(id)

        const failedFirstPass: MeetingParticipant[] = []
        for (let i = 0; i < settled.length; i++) {
          if (settled[i].status === 'fulfilled') {
            doneAgentIds.add(launched[i].participant.agentId)
          } else {
            failedFirstPass.push(launched[i].participant)
          }
        }

        const released = this.runs.get(id)?.released
        if (released) {
          return { ok: false, kind: released.kind, reason: released.reason }
        }

        const afterBatch = this.store.get(id)
        if (!afterBatch || afterBatch.status !== 'active' || !this.isEpochCurrent(id, epoch) || afterBatch.stopState || afterBatch.deleting || this.admissionClosed.has(id)) {
          return { ok: false, kind: 'aborted', reason: '会议执行已终止' }
        }

        if (!stop && failedFirstPass.length > 0) {
          for (const participant of failedFirstPass) {
            const retryGate = this.checkDispatchGate(id, epoch, { countAsSpeech: false })
            if (!retryGate.ok) {
              stop = retryGate
              break
            }
            const initialPrepared = preparedByAgent.get(participant.agentId)!
            try {
              await this.speak(
                retryGate.meeting,
                participant,
                'rebuttal',
                (forceFull) => forceFull ? buildRebuttalFor(participant, true) : initialPrepared,
                { epoch }
              )
              doneAgentIds.add(participant.agentId)
            } catch (err) {
              if (err instanceof MeetingReleasedError) {
                stop = { ok: false, kind: err.kind, reason: err.message }
                break
              }
              // 仍失败：由宿主按保守原则视为 hold
            }
            this.flushActiveMs(id, true)
            this.refreshUsage(id)
          }
        }
        return stop
      })

      if (gateStop) {
        const allInvolvedDone = [...involvedIds].every((agentId) => doneAgentIds.has(agentId))
        if (allInvolvedDone) {
          const liveNow = this.store.get(id)
          const priorBlocking = liveNow?.minutes.at(-1)?.blocking ?? []
          const settled = this.computeRebuttalSettlement(id, round, disputes, priorBlocking, participantIds)
          const minutesList = (liveNow?.minutes ?? []).map((entry) => structuredClone(entry))
          if (minutesList.length) {
            minutesList[minutesList.length - 1].disputes = settled.disputes.map((d) => structuredClone(d))
            if (settled.blocking.length) minutesList[minutesList.length - 1].blocking = settled.blocking
          }
          this.save(id, { disputes: settled.disputes, minutes: minutesList })
        }
        return this.pauseOrBudgetExit(id, epoch, gateStop, allInvolvedDone ? 'verdict' : 'rebuttal')
      }
    }

    const latest = this.store.get(id)
    if (!latest || latest.status !== 'active' || !this.isEpochCurrent(id, epoch) || this.admissionClosed.has(id)) {
      return { done: true, result: { ok: true, meeting: latest ?? undefined } }
    }

    // 宿主唯一权威计算分歧状态与共识覆盖阻塞意见的确认结果（主持人 verdict 无权更改）
    const priorBlocking = latest.minutes.at(-1)?.blocking ?? []
    const settled = this.computeRebuttalSettlement(id, round, disputes, priorBlocking, participantIds)
    const minutesList = latest.minutes.map((entry) => structuredClone(entry))
    const latestMinutes = minutesList.at(-1)
    if (latestMinutes) {
      latestMinutes.disputes = settled.disputes.map((d) => structuredClone(d))
      if (settled.blocking.length) latestMinutes.blocking = settled.blocking
    }

    const unansweredAfterRebuttal = this.unansweredChairTurns(latest)
    // P1-3：只有确认项、全部 accept、没有分歧、没有未回应插话时，直接结案，不再跑 verdict
    const confirmationOnlyAccepted = !hadAnyDisputesBefore
      && settled.disputes.length === 0
      && settled.convertedCount === 0
      && unansweredAfterRebuttal.length === 0
      && (pendingConfirmations.length > 0 || settled.blocking.some((b) => b.confirmation === 'accepted'))

    if (this.pauseRequested.has(id) || this.store.get(id)?.pauseRequested) {
      this.save(id, { disputes: settled.disputes, minutes: minutesList })
      return this.pauseOrBudgetExit(id, epoch, { ok: false, kind: 'paused', reason: '用户请求暂停' }, confirmationOnlyAccepted ? 'rebuttal' : 'verdict')
    }

    if (confirmationOnlyAccepted && latestMinutes) {
      latestMinutes.outcome = 'consensus'
      const updated = this.save(id, {
        status: 'concluded',
        stage: 'rebuttal',
        stopReason: 'converged',
        blockedReason: undefined,
        disputes: settled.disputes,
        minutes: minutesList,
        concludedAt: this.now(),
        activeMs: this.flushActiveMs(id, false),
        usage: this.computeUsage(latest),
        pauseRequested: undefined,
        currentTurn: undefined,
        currentTurns: undefined
      })!
      if (this.isEpochCurrent(id, epoch) && !updated.stopState && !updated.deleting) {
        this.publishMinutesSafe(updated, latestMinutes, '会议纪要')
      }
      return { done: true, result: { ok: true, meeting: updated } }
    }

    this.save(id, { disputes: settled.disputes, minutes: minutesList, stage: 'verdict' })
    return { done: false }
  }

  /** verdict：主持人定稿（不可改写分歧状态；期间新来插话不自动再跑，进 waiting_user 标明未回应数） */
  private async runVerdictStage(meeting: Meeting, epoch: number): Promise<{ done: true; result: MeetingResult } | { done: false }> {
    const id = meeting.id
    const round = meeting.round
    const disputes = (meeting.disputes ?? []).map((item) => structuredClone(item))
    const designatedHost = meeting.participants.find((p) => p.role === 'host') ?? meeting.participants[0]
    const openingInfo = this.loadRoundOpenings(meeting, round)
    const validOpeningIds = new Set(openingInfo.doneTurns.map((t) => t.agentId))
    const fallbackHost = meeting.participants.find((p) => p.agentId !== designatedHost.agentId && validOpeningIds.has(p.agentId))
      ?? meeting.participants.find((p) => p.agentId !== designatedHost.agentId)
      ?? null

    const buildVerdictPrepared = (speaker: MeetingParticipant, snapshot: MeetingContextSnapshot, hostSwapNotice?: string, forceFull = false): PreparedSpeech => {
      const ctx = assembleV2MeetingContext(snapshot, meeting, {
        stage: 'verdict',
        participant: speaker,
        deliveredTurnIds: forceFull ? undefined : this.priorDeliveredTurnIds(id, speaker),
        answeredChairTurnIds: this.answeredChairTurnIds(meeting),
        disputes
      })
      const prompt = verdictPrompt({
        round,
        chairRequirements: ctx.chairRequirements,
        contextData: ctx.contextData,
        disputes: disputes.map((d) => ({
          id: d.id,
          question: d.question,
          status: d.status,
          recommendation: d.recommendation
        })),
        owners: this.ownerNames(meeting),
        investigators: this.investigatorNames(speaker.agentId),
        transport: this.transportFor(speaker.agentId),
        hostSwapNotice
      })
      return {
        prompt,
        delivery: ctx.delivery,
        contextVersion: snapshot.version,
        unansweredChairTurnIds: ctx.unansweredChairTurnIds,
        chairLabelToTurnId: ctx.chairLabelToTurnId
      }
    }

    let chairIdsBeforeVerdict = new Set<string>(this.allDoneChairTurnIds(id))

    const attemptVerdictWith = async (
      speaker: MeetingParticipant,
      firstCountsAsSpeech: boolean,
      hostSwapNotice?: string
    ): Promise<{ kind: 'ok'; output: VerdictOutput; servedChairIds: string[]; chairLabelToTurnId: Record<string, string> } | { kind: 'gate'; gate: Extract<GateResult, { ok: false }> } | { kind: 'failed'; error: string }> => {
      const gate1 = this.checkDispatchGate(id, epoch, { countAsSpeech: firstCountsAsSpeech })
      if (!gate1.ok) return { kind: 'gate', gate: gate1 }
      const snapshot = captureMeetingSnapshot(this.store, id)
      chairIdsBeforeVerdict = new Set<string>(snapshot.chairIds)
      const prepared = buildVerdictPrepared(speaker, snapshot, hostSwapNotice, false)

      let lastError = '主持人定稿失败'
      try {
        const res1 = await this.speak(
          gate1.meeting,
          speaker,
          'verdict',
          (forceFull) => forceFull ? buildVerdictPrepared(speaker, snapshot, hostSwapNotice, true) : prepared,
          { epoch, roleOverride: 'host' }
        )
        const parsed1 = parseVerdictOutput(res1.text)
        if (parsed1) return { kind: 'ok', output: parsed1, servedChairIds: prepared.unansweredChairTurnIds, chairLabelToTurnId: prepared.chairLabelToTurnId }
        const retryGate = this.checkDispatchGate(id, epoch, { countAsSpeech: false })
        if (!retryGate.ok) return { kind: 'gate', gate: retryGate }
        const retrySnapshot = captureMeetingSnapshot(this.store, id)
        const retryPrepared: PreparedSpeech = {
          prompt: verdictRetryPrompt(this.transportFor(speaker.agentId)),
          delivery: { ...prepared.delivery, publicVersion: retrySnapshot.version },
          contextVersion: retrySnapshot.version,
          unansweredChairTurnIds: prepared.unansweredChairTurnIds,
          chairLabelToTurnId: prepared.chairLabelToTurnId
        }
        try {
          const res2 = await this.speak(
            retryGate.meeting,
            speaker,
            'verdict',
            (forceFull) => forceFull ? buildVerdictPrepared(speaker, retrySnapshot, hostSwapNotice, true) : retryPrepared,
            { epoch, investigate: false, roleOverride: 'host' }
          )
          const parsed2 = parseVerdictOutput(res2.text)
          if (parsed2) return { kind: 'ok', output: parsed2, servedChairIds: prepared.unansweredChairTurnIds, chairLabelToTurnId: prepared.chairLabelToTurnId }
          lastError = '主持人定稿输出无法解析为合法 JSON'
        } catch (err2) {
          if (err2 instanceof MeetingReleasedError) {
            return { kind: 'gate', gate: { ok: false, kind: err2.kind, reason: err2.message } }
          }
          lastError = err2 instanceof Error ? err2.message : String(err2)
        }
        return { kind: 'failed', error: lastError }
      } catch (err1) {
        if (err1 instanceof MeetingReleasedError) {
          return { kind: 'gate', gate: { ok: false, kind: err1.kind, reason: err1.message } }
        }
        lastError = err1 instanceof Error ? err1.message : String(err1)
        const current = this.store.get(id)
        if (!current || current.status !== 'active' || !this.isEpochCurrent(id, epoch) || this.admissionClosed.has(id)) {
          return { kind: 'gate', gate: { ok: false, kind: 'aborted', reason: '会议执行已终止' } }
        }
        const retryGate = this.checkDispatchGate(id, epoch, { countAsSpeech: false })
        if (!retryGate.ok) return { kind: 'gate', gate: retryGate }
        try {
          const res2 = await this.speak(
            retryGate.meeting,
            speaker,
            'verdict',
            (forceFull) => forceFull ? buildVerdictPrepared(speaker, snapshot, hostSwapNotice, true) : prepared,
            { epoch, roleOverride: 'host' }
          )
          const parsed2 = parseVerdictOutput(res2.text)
          if (parsed2) return { kind: 'ok', output: parsed2, servedChairIds: prepared.unansweredChairTurnIds, chairLabelToTurnId: prepared.chairLabelToTurnId }
          lastError = '主持人重试定稿输出无法解析为合法 JSON'
        } catch (err2) {
          if (err2 instanceof MeetingReleasedError) {
            return { kind: 'gate', gate: { ok: false, kind: err2.kind, reason: err2.message } }
          }
          lastError = err2 instanceof Error ? err2.message : String(err2)
        }
        return { kind: 'failed', error: lastError }
      }
    }

    let verdictOutcome: { kind: 'ok'; output: VerdictOutput; servedChairIds: string[]; chairLabelToTurnId: Record<string, string> } | { kind: 'gate'; gate: Extract<GateResult, { ok: false }> } | { kind: 'failed'; error: string }

    // P1-2：主持人定稿已 done 但阶段标记尚未写入时重启，先尝试解析已有正文，能解析直接复用不重跑
    const reusableVerdict = this.findReusableStageTurn(id, round, 'verdict', parseVerdictOutput)
    if (reusableVerdict) {
      const priorAnswered = this.answeredChairTurnIds(meeting)
      const recordedChairIds = reusableVerdict.turn.delivery?.chairTurnIds ?? []
      chairIdsBeforeVerdict = new Set(recordedChairIds)
      const servedChairIds = this.orderChairTurnIds(id, recordedChairIds.filter((cid) => !priorAnswered.has(cid)))
      const chairLabelToTurnId = reusableVerdict.turn.delivery?.chairLabels ?? this.buildChairLabelMap(servedChairIds)
      if (reusableVerdict.turn.agentId !== designatedHost.agentId) {
        const live = this.store.get(id)!
        this.save(id, {
          participants: live.participants.map((p) => ({
            ...p,
            role: (p.agentId === reusableVerdict.turn.agentId ? 'host' : 'member') as MeetingRole
          }))
        })
      }
      verdictOutcome = { kind: 'ok', output: reusableVerdict.parsed, servedChairIds, chairLabelToTurnId }
    } else {
      verdictOutcome = await this.withDurationTimer(id, epoch, async () => {
        let outcome = await attemptVerdictWith(designatedHost, true)
        if (outcome.kind === 'gate') return outcome
        if (outcome.kind === 'failed' && fallbackHost) {
          const swapNotice = `原主持人 ${this.agentName(designatedHost.agentId)} 定稿失败，现改由 ${this.agentName(fallbackHost.agentId)} 代为定稿。`
          const fallbackOutcome = await attemptVerdictWith(fallbackHost, false, swapNotice)
          if (fallbackOutcome.kind === 'gate') return fallbackOutcome
          if (fallbackOutcome.kind === 'ok') {
            const live = this.store.get(id)!
            this.save(id, {
              participants: live.participants.map((p) => ({
                ...p,
                role: (p.agentId === fallbackHost.agentId ? 'host' : 'member') as MeetingRole
              }))
            })
          }
          outcome = fallbackOutcome
        }
        return outcome
      })
      if (verdictOutcome.kind === 'gate') return this.pauseOrBudgetExit(id, epoch, verdictOutcome.gate, 'verdict')
    }

    const latest = this.store.get(id)
    if (!latest || latest.status !== 'active' || !this.isEpochCurrent(id, epoch) || this.admissionClosed.has(id)) {
      return { done: true, result: { ok: true, meeting: latest ?? undefined } }
    }

    const allChairIdsNow = this.allDoneChairTurnIds(id)
    const newDuringVerdict = allChairIdsNow.filter((cid) => !chairIdsBeforeVerdict.has(cid))
    const priorMinutes = latest.minutes.at(-1)
    const priorChairs = priorMinutes?.chairResponses ?? []
    const absentees = priorMinutes?.absentees ?? this.collectOpeningAbsentees(latest, round)
    const hasOpenDisputes = disputes.some((d) => d.status === 'open')

    const priorBlocking = priorMinutes?.blocking?.map((item) => ({ ...item }))

    if (verdictOutcome.kind === 'failed') {
      const unansweredIds = this.unansweredChairTurns(latest).map((t) => t.id)
      const chairResponses = reconcileChairResponses(unansweredIds, [], priorChairs, newDuringVerdict)
      const fallbackMinutes: MeetingMinutes = {
        round,
        headline: priorMinutes?.headline || '主持人定稿失败，已保留各方意见等待主席决定',
        summary: priorMinutes?.headline || '主持人定稿失败，已保留各方意见等待主席决定',
        outcome: 'unresolved',
        decisions: mergeRuledDecisions(priorMinutes?.decisions ?? [], disputes),
        objections: [],
        disputes,
        ...(priorBlocking?.length ? { blocking: priorBlocking } : {}),
        suggestions: priorMinutes?.suggestions ?? [],
        actionItems: priorMinutes?.actionItems ?? [],
        openQuestions: priorMinutes?.openQuestions ?? [],
        ...(chairResponses.length ? { chairResponses } : {}),
        ...(absentees.length ? { absentees } : {}),
        provenance: 'consensus:advisory'
      }
      const nextMinutes = this.upsertRoundMinutes(latest.minutes, fallbackMinutes)
      const updated = this.save(id, {
        status: 'waiting_user',
        stage: 'verdict',
        stopReason: 'needs_decision',
        blockedReason: `主持人定稿失败（${verdictOutcome.error}），等待主席处理`,
        disputes,
        minutes: nextMinutes,
        activeMs: this.flushActiveMs(id, false),
        usage: this.computeUsage(latest),
        pauseRequested: undefined,
        currentTurn: undefined,
        currentTurns: undefined
      })!
      if (this.isEpochCurrent(id, epoch) && !updated.stopState && !updated.deleting) {
        this.publishMinutesSafe(updated, fallbackMinutes, '会议暂停·定稿失败')
      }
      return { done: true, result: { ok: true, meeting: updated } }
    }

    const chairResponses = reconcileChairResponses(
      verdictOutcome.servedChairIds,
      verdictOutcome.output.chairResponses,
      priorChairs,
      newDuringVerdict,
      verdictOutcome.chairLabelToTurnId
    )
    // 小建议以主持人合并后的为准：非空替换 triage 建议，空数组才回退到上一份避免丢失
    const mergedSuggestions = selectHostSuggestions(verdictOutcome.output.suggestions, priorMinutes?.suggestions)
    const hasRuledDisputes = disputes.some((d) => d.status === 'ruled')
    const canConclude = !hasOpenDisputes && newDuringVerdict.length === 0
    const outcome = canConclude
      ? (hasRuledDisputes ? 'user_ruling' : 'consensus')
      : 'unresolved'
    const headline = verdictOutcome.output.headline || priorMinutes?.headline || '会议定稿完成'

    const finalMinutes: MeetingMinutes = sanitizeMinutesForUser({
      round,
      headline,
      summary: headline,
      outcome,
      decisions: mergeRuledDecisions(verdictOutcome.output.consensus, disputes),
      objections: [],
      // 宿主锁定的分歧状态：verdict 输出绝不能关闭或改写任何分歧
      disputes,
      ...(priorBlocking?.length ? { blocking: priorBlocking } : {}),
      suggestions: mergedSuggestions,
      actionItems: verdictOutcome.output.actionItems.map((item) => ({
        title: item.title,
        ownerAgentId: this.resolveOwner(item.owner),
        acceptance: item.acceptance,
        approval: 'pending' as const
      })),
      openQuestions: verdictOutcome.output.openQuestions,
      ...(chairResponses.length ? { chairResponses } : {}),
      ...(absentees.length ? { absentees } : {}),
      provenance: 'consensus:advisory'
    })
    const sanitizedDisputes = finalMinutes.disputes ?? disputes.map((d) => sanitizeDisputeForUser(d))
    const nextMinutes = this.upsertRoundMinutes(latest.minutes, finalMinutes)

    if (canConclude) {
      const updated = this.save(id, {
        status: 'concluded',
        stage: 'verdict',
        verdictCompletedRound: round,
        stopReason: hasRuledDisputes ? 'user_ruling' : 'converged',
        blockedReason: undefined,
        disputes: sanitizedDisputes,
        minutes: nextMinutes,
        concludedAt: this.now(),
        activeMs: this.flushActiveMs(id, false),
        usage: this.computeUsage(latest),
        pauseRequested: undefined,
        currentTurn: undefined,
        currentTurns: undefined
      })!
      if (this.isEpochCurrent(id, epoch) && !updated.stopState && !updated.deleting) {
        this.publishMinutesSafe(updated, finalMinutes, '会议纪要')
      }
      return { done: true, result: { ok: true, meeting: updated } }
    }

    const openCount = sanitizedDisputes.filter((d) => d.status === 'open').length
    const reasonParts: string[] = []
    if (openCount > 0) reasonParts.push(`有 ${openCount} 个分歧等你决定`)
    if (newDuringVerdict.length > 0) reasonParts.push(`定稿期间收到 ${newDuringVerdict.length} 条新插话尚未回应`)
    const blockedReason = reasonParts.join('；') || '等待主席处理'
    const updated = this.save(id, {
      status: 'waiting_user',
      stage: 'verdict',
      verdictCompletedRound: round,
      stopReason: 'needs_decision',
      blockedReason,
      disputes: sanitizedDisputes,
      minutes: nextMinutes,
      activeMs: this.flushActiveMs(id, false),
      usage: this.computeUsage(latest),
      pauseRequested: undefined,
      currentTurn: undefined,
      currentTurns: undefined
    })!
    if (this.isEpochCurrent(id, epoch) && !updated.stopState && !updated.deleting) {
      this.publishMinutesSafe(updated, finalMinutes, '会议暂停·等你决定')
    }
    return { done: true, result: { ok: true, meeting: updated } }
  }

  // ==================== 发言执行与辅助方法 ====================

  /**
   * 单次成员发言（支持并行）：
   * - 直接返回本次发言自身的 `{ turn, text }`，绝不依赖 `turns.at(-1)`；
   * - P0-2：等待与「会议释放信号」竞争，停止/散会/删除/时长到期立即放弃等待，晚到结果丢弃且零 unhandledRejection；
   * - P1-1：若底层远端会话已销毁或恢复失败，清除失效 sessionId、重新引导并以全量上下文重试一次；
   * - 保留完整的占位、onExecution 身份回写、delivery 审计、Issue 镜像与取消/失败隔离。
   */
  private async speak(
    meeting: Meeting,
    participant: MeetingParticipant,
    phase: MeetingTurnPhase,
    prepare: PreparedSpeech | ((forceFull?: boolean) => PreparedSpeech),
    opts: { epoch: number; investigate?: boolean; purpose?: MeetingTurnPurpose; roleOverride?: MeetingRole }
  ): Promise<SpeakResult> {
    const epoch = opts.epoch
    this.assertActive(meeting.id, epoch)
    const resolvePrepared = (forceFull = false): PreparedSpeech => (typeof prepare === 'function' ? prepare(forceFull) : prepare)
    let currentPrepared = resolvePrepared(false)
    const speaker = this.getAgents().find((candidate) => candidate.id === participant.agentId)
    const role = opts.roleOverride ?? participant.role
    const startedAt = this.now()
    const turnId = `speech_${randomUUID()}`

    this.store.appendTurn({
      id: turnId,
      meetingId: meeting.id,
      round: meeting.round,
      phase,
      purpose: opts.purpose ?? 'speech',
      agentId: participant.agentId,
      officeTaskId: '',
      sessionTaskId: this.offices.get(participant.agentId, meeting.id)?.id,
      status: 'pending',
      startedAt,
      speaker: { name: speaker?.name ?? participant.agentId, role, platform: speaker?.backend ?? 'unknown' },
      executionEpoch: epoch,
      mirror: { state: 'pending', attempts: 0 }
    })
    this.addCurrentTurn(meeting.id, turnId, { agentId: participant.agentId, role, phase, startedAt })
    this.notifyTurns(meeting.id)

    const invokeWithReleaseRace = async (promptText: string) => {
      const runState = this.runs.get(meeting.id)
      const followUpPromise = this.offices.followUp(participant.agentId, promptText, {
        collectFinal: true,
        meetingTurn: opts.investigate !== false,
        meetingId: meeting.id,
        workdir: meeting.workdir,
        signal: runState?.abort.signal,
        onExecution: (identity) => {
          // 晚到或已释放回调直接丢弃，不改状态、不抛异常污染底层 runner
          if (!this.isRunActive(meeting.id, epoch)) return
          this.updateParticipantSessionTask(meeting.id, participant.agentId, identity.taskId)
          const detail = this.store.getTurn(meeting.id, turnId)
          if (!detail) return
          const dispatchedAt = this.now()
          const delivery = { ...detail.delivery, attempts: [...(detail.delivery?.attempts ?? []), { ...identity, dispatchedAt }] }
          this.store.updateTurn(meeting.id, turnId, {
            status: 'speaking',
            sessionTaskId: identity.taskId,
            runId: identity.runId,
            executionTurnId: identity.turnId,
            deliveredAt: dispatchedAt,
            deliveryState: 'dispatched',
            delivery
          })
          this.notifyTurns(meeting.id)
        }
      })
      // 提前挂无害兜底消费，防止释放信号先胜出后底层 promise 晚到 reject 引发 unhandledRejection
      void followUpPromise.then(() => {}, () => {})
      if (!runState) return followUpPromise

      const raced = await Promise.race([
        followUpPromise.then(
          (value) => ({ kind: 'result' as const, value }),
          (error) => ({ kind: 'error' as const, error })
        ),
        runState.releasePromise.then((released) => ({ kind: 'released' as const, released }))
      ])
      if (raced.kind === 'released') {
        runState.unreturnedAgents.add(participant.agentId)
        throw new MeetingReleasedError(raced.released.kind, raced.released.reason)
      }
      if (raced.kind === 'error') throw raced.error
      return raced.value
    }

    try {
      this.store.updateTurn(meeting.id, turnId, {
        contextVersion: currentPrepared.contextVersion,
        delivery: currentPrepared.delivery,
        deliveryState: 'prepared'
      })
      this.notifyTurns(meeting.id)
      this.assertActive(meeting.id, epoch)

      let result = await invokeWithReleaseRace(currentPrepared.prompt)

      // P1-1：远端会话已销毁或恢复失败 → 清掉失效 sessionId，重新引导，并投递全量上下文（只重建一次）
      const shouldRebuildSession = !result.ok
        && (result.sessionInvalid === true || isSessionInvalidError(result.error ?? ''))
        && this.isRunActive(meeting.id, epoch)
      if (shouldRebuildSession) {
        const staleTask = this.offices.get(participant.agentId, meeting.id)
        const staleTaskId = result.taskId ?? staleTask?.id
        if (staleTaskId && this.cancelTask) {
          try { await this.cancelTask(staleTaskId) } catch {}
        }
        if (typeof this.offices.invalidateSession === 'function') {
          this.offices.invalidateSession(participant.agentId, meeting.id)
        } else if (staleTaskId && this.taskStore) {
          try { this.taskStore.update(staleTaskId, { sessionId: undefined, terminatedRunId: undefined }) } catch {}
        }
        this.assertActive(meeting.id, epoch)
        currentPrepared = resolvePrepared(true)
        this.store.updateTurn(meeting.id, turnId, {
          contextVersion: currentPrepared.contextVersion,
          delivery: currentPrepared.delivery,
          deliveryState: 'prepared'
        })
        this.notifyTurns(meeting.id)
        result = await invokeWithReleaseRace(currentPrepared.prompt)
      }

      this.assertActive(meeting.id, epoch)
      const session = this.offices.get(participant.agentId, meeting.id)
      const sessionTaskId = result.taskId ?? session?.id
      if (sessionTaskId) this.updateParticipantSessionTask(meeting.id, participant.agentId, sessionTaskId)
      if (!result.ok) throw new Error(result.error || `${participant.agentId} 发言失败`)
      const text = result.finalText?.trim() ?? ''
      if (!text) throw new Error(`${participant.agentId} 发言为空`)

      const currentDetail = this.store.getTurn(meeting.id, turnId)
      const acceptedDelivery = currentDetail?.delivery
        ? { ...currentDetail.delivery, ...(session?.sessionId ? { providerSessionId: session.sessionId } : {}) }
        : undefined
      const updated = this.store.updateTurn(meeting.id, turnId, {
        status: 'done',
        sessionTaskId,
        endedAt: this.now(),
        summary: stripMeetingTags(text).slice(0, 500),
        publicVersion: publicVersion(this.store, meeting.id) + 1,
        deliveryState: 'accepted',
        deliveredAt: currentDetail?.deliveredAt ?? this.now(),
        ...(acceptedDelivery ? { delivery: acceptedDelivery } : {})
      }, text)!

      this.assertActive(meeting.id, epoch)
      this.mirrorTurn(meeting, turnId)
      try { this.notifyTurns(meeting.id) } catch (err) { console.error('[Meeting] notifyTurns after speak failed', err) }
      this.refreshUsage(meeting.id)
      return { turn: updated, text }
    } catch (error) {
      const current = this.get(meeting.id)
      const budgetReleased = error instanceof MeetingReleasedError && error.kind === 'budget'
      const cancelled = !budgetReleased && (
        (error instanceof MeetingReleasedError && error.kind === 'aborted')
        || this.admissionClosed.has(meeting.id)
        || !current
        || current.status === 'cancelled'
        || !!current.stopState
        || !!current.deleting
        || !this.isEpochCurrent(meeting.id, epoch)
      )
      if (current) {
        try {
          this.store.updateTurn(meeting.id, turnId, {
            status: cancelled ? 'cancelled' : 'failed',
            endedAt: this.now(),
            error: error instanceof Error ? error.message : String(error),
            deliveryState: 'failed',
            mirror: { state: 'skipped' }
          })
          this.notifyTurns(meeting.id)
        } catch (storageErr) {
          console.error('[Meeting] failed/cancelled turn persistence error', storageErr)
        }
        this.refreshUsage(meeting.id)
      }
      throw error
    } finally {
      this.removeCurrentTurn(meeting.id, turnId)
    }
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

  /** P1-2：阶段标记尚未落盘前重启时，检查当前轮次是否存在已完成且可解析的 triage/verdict 正文 */
  private findReusableStageTurn<T>(
    meetingId: string,
    round: number,
    phase: 'triage' | 'verdict',
    parse: (body: string) => T | null
  ): { turn: MeetingTurnDetail; parsed: T } | null {
    const candidates = this.store.turns(meetingId)
      .filter((t) => t.round === round && t.phase === phase && t.status === 'done' && t.purpose === 'speech')
      .sort((a, b) => (b.sequence ?? 0) - (a.sequence ?? 0))
    for (const candidate of candidates) {
      const detail = this.store.getTurn(meetingId, candidate.id)
      if (!detail?.body) continue
      const parsed = parse(detail.body)
      if (parsed) return { turn: detail, parsed }
    }
    return null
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

  private loadRoundOpenings(meeting: Meeting, round: number) {
    const doneByAgent = new Map<string, MeetingTurnDetail>()
    const ordered = this.store.turns(meeting.id)
      .filter((turn) => turn.round === round && turn.phase === 'opening' && turn.status === 'done' && turn.purpose === 'speech')
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
    for (const turn of ordered) {
      const detail = this.store.getTurn(meeting.id, turn.id)
      if (detail) doneByAgent.set(turn.agentId, detail)
    }
    const doneTurns: MeetingTurnDetail[] = []
    const ledgerInputs: Array<{ agentId: string; agentName: string; turnId?: string; parsed: OpeningOutput | null }> = []
    for (const participant of meeting.participants) {
      const detail = doneByAgent.get(participant.agentId)
      if (!detail) continue
      doneTurns.push(detail)
      ledgerInputs.push({
        agentId: participant.agentId,
        agentName: detail.speaker?.name ?? this.agentName(participant.agentId),
        turnId: detail.id,
        parsed: parseOpeningOutput(detail.body ?? '')
      })
    }
    return { doneTurns, ledgerInputs }
  }

  private collectOpeningAbsentees(meeting: Meeting, round: number): Array<{ agentId: string; reason: string }> {
    const turns = this.store.turns(meeting.id)
      .filter((t) => t.round === round && t.phase === 'opening' && t.purpose === 'speech')
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
    const doneAgents = new Set(turns.filter((t) => t.status === 'done').map((t) => t.agentId))
    const absentees: Array<{ agentId: string; reason: string }> = []
    for (const participant of meeting.participants) {
      if (doneAgents.has(participant.agentId)) continue
      const latestFailed = turns.filter((t) => t.agentId === participant.agentId && t.status !== 'done').at(-1)
      absentees.push({
        agentId: participant.agentId,
        reason: latestFailed?.error || '未能完成独立发言'
      })
    }
    return absentees
  }

  private collectRebuttalByAgent(meetingId: string, round: number): Map<string, RebuttalTurnResult> {
    const byAgent = new Map<string, RebuttalTurnResult>()
    const roundTurns = this.store.turns(meetingId)
      .filter((t) => t.round === round && t.phase === 'rebuttal' && t.purpose === 'speech')
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
    for (const turn of roundTurns) {
      if (turn.status === 'done') {
        const detail = this.store.getTurn(meetingId, turn.id)
        byAgent.set(turn.agentId, { turnId: turn.id, parsed: parseRebuttalOutput(detail?.body ?? ''), failed: false })
      } else if (!byAgent.has(turn.agentId) || byAgent.get(turn.agentId)?.failed) {
        byAgent.set(turn.agentId, { turnId: turn.id, parsed: null, failed: true })
      }
    }
    return byAgent
  }

  private computeRebuttalSettlement(
    meetingId: string,
    round: number,
    disputes: MeetingDispute[],
    priorBlocking: readonly MeetingBlockingResolution[],
    participantIds: ReadonlySet<string>
  ): { disputes: MeetingDispute[]; blocking: MeetingBlockingResolution[]; convertedCount: number } {
    const byAgent = this.collectRebuttalByAgent(meetingId, round)
    const afterDisputes = reconcileRebuttalResponses(disputes, byAgent)
    const settled = reconcileBlockingConfirmations(priorBlocking, afterDisputes, byAgent, participantIds)
    return {
      ...settled,
      disputes: settled.disputes.map((d) => sanitizeDisputeForUser(d))
    }
  }

  private pendingBlockingConfirmations(meeting: Meeting): MeetingBlockingResolution[] {
    const participantIds = new Set(meeting.participants.map((p) => p.agentId))
    const blocking = meeting.minutes.at(-1)?.blocking ?? []
    return blocking.filter((b) => b.coveredBy === 'consensus' && !b.confirmation && participantIds.has(b.agentId))
  }

  private buildAdoptedMinutes(meeting: Meeting): {
    minutesList: MeetingMinutes[]
    finalMinutes: MeetingMinutes
    disputes: MeetingDispute[]
  } {
    const minutesList = meeting.minutes.map((entry) => structuredClone(entry))
    const currentDisputes = (meeting.disputes ?? []).map((d) => structuredClone(d))
    // P1-4：旧会议升级后仅采用 v2StartRound 及之后的 v2 纪要，绝不把升级前的旧纪要当作当前结论；
    // 纯 v2 会议（v2StartRound=1）或升级后已产过 v2 纪要的会议在 round+1 定稿途中散会仍可采用上一轮 v2 纪要。
    const minV2Round = meeting.flow === MEETING_FLOW_VERSION ? (meeting.v2StartRound ?? 1) : 0
    const latestReusable = minutesList.length > 0 && minutesList[minutesList.length - 1].round >= minV2Round
      ? minutesList[minutesList.length - 1]
      : null
    if (latestReusable) {
      latestReusable.decisions = mergeRuledDecisions(latestReusable.decisions, currentDisputes)
      latestReusable.disputes = currentDisputes
      latestReusable.outcome = 'user_ruling'
      this.appendUnansweredChairs(meeting, latestReusable, '主席提前散会，该插话尚未回应')
      return { minutesList, finalMinutes: latestReusable, disputes: currentDisputes }
    }

    // 尚无当前 v2 归纳：用已完成的 opening 生成纪要，不编造决定
    const round = Math.max(1, meeting.round)
    const openingInfo = this.loadRoundOpenings(meeting, round)
    const { blockingItems, suggestions } = collectOpeningLedger(openingInfo.ledgerInputs)
    const absentees = this.collectOpeningAbsentees(meeting, round)
    const disputes: MeetingDispute[] = currentDisputes.length
      ? currentDisputes
      : blockingItems.map((b, idx) => ({
          id: `D${idx + 1}`,
          question: b.text,
          positions: meeting.participants.some((p) => p.agentId === b.agentId)
            ? [{ agentId: b.agentId, stance: b.text }]
            : [],
          status: 'open' as const
        }))
    const blocking: MeetingBlockingResolution[] = blockingItems.map((b, idx) => ({
      id: b.id,
      agentId: b.agentId,
      text: b.text,
      coveredBy: 'dispute',
      ref: disputes[idx]?.id ?? `D${idx + 1}`
    }))
    const openQuestions = openingInfo.ledgerInputs.map((entry, idx) => {
      const turn = openingInfo.doneTurns[idx]
      const summary = entry.parsed?.position || stripMeetingTags(turn?.body ?? turn?.summary ?? '').slice(0, 200)
      return `${entry.agentName}：${summary}`
    })
    const adopted: MeetingMinutes = sanitizeMinutesForUser({
      round,
      headline: '主席提前散会，尚未归纳',
      summary: '主席提前散会，尚未归纳',
      outcome: 'user_ruling',
      decisions: [],
      objections: [],
      disputes,
      ...(blocking.length ? { blocking } : {}),
      suggestions,
      actionItems: [],
      openQuestions,
      ...(absentees.length ? { absentees } : {}),
      provenance: 'consensus:advisory'
    })
    this.appendUnansweredChairs(meeting, adopted, '主席提前散会，尚未归纳回应')
    minutesList.push(adopted)
    return { minutesList, finalMinutes: adopted, disputes }
  }

  private appendUnansweredChairs(meeting: Meeting, minutes: MeetingMinutes, reason: string) {
    const unanswered = this.unansweredChairTurns(meeting)
    if (!unanswered.length) return
    const list = (minutes.chairResponses ?? []).map((row) => ({ ...row }))
    const byTurn = new Map(list.map((row) => [row.turnId, row]))
    for (const turn of unanswered) {
      const existing = byTurn.get(turn.id)
      if (!existing) {
        const entry: MeetingChairResponse = { turnId: turn.id, verdict: 'unanswered', reason }
        list.push(entry)
        byTurn.set(turn.id, entry)
      }
    }
    minutes.chairResponses = list
  }

  private pendingRebuttalCount(meeting: Meeting): number {
    const actionable = (meeting.disputes ?? []).filter((d) => d.status === 'open' && !d.needsChair && d.positions.length >= 2)
    const involved = new Set<string>()
    for (const d of actionable) {
      for (const pos of d.positions) involved.add(pos.agentId)
    }
    for (const c of this.pendingBlockingConfirmations(meeting)) {
      involved.add(c.agentId)
    }
    const done = new Set(
      this.store.turns(meeting.id)
        .filter((t) => t.round === meeting.round && t.phase === 'rebuttal' && t.status === 'done' && t.purpose === 'speech')
        .map((t) => t.agentId)
    )
    return meeting.participants.filter((p) => involved.has(p.agentId) && !done.has(p.agentId)).length
  }

  private orderChairTurnIds(meetingId: string, ids: readonly string[]): string[] {
    if (ids.length <= 1) return [...ids]
    const set = new Set(ids)
    const ordered = this.store.turns(meetingId)
      .filter((t) => t.purpose === 'chair' && set.has(t.id))
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id))
      .map((t) => t.id)
    for (const id of ids) {
      if (!ordered.includes(id)) ordered.push(id)
    }
    return ordered
  }

  private buildChairLabelMap(orderedChairTurnIds: readonly string[]): Record<string, string> {
    const map: Record<string, string> = {}
    orderedChairTurnIds.forEach((turnId, idx) => {
      map[`插话${idx + 1}`] = turnId
    })
    return map
  }

  private answeredChairTurnIds(meeting: Meeting): Set<string> {
    const answered = new Set<string>()
    for (const entry of meeting.minutes) {
      for (const row of entry.chairResponses ?? []) {
        if (row.verdict !== 'unanswered') answered.add(row.turnId)
      }
    }
    return answered
  }

  private allDoneChairTurnIds(meetingId: string): string[] {
    return this.store.turns(meetingId)
      .filter((t) => t.purpose === 'chair' && t.status === 'done')
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id))
      .map((t) => t.id)
  }

  private unansweredChairTurns(meeting: Meeting): MeetingTurn[] {
    const answered = this.answeredChairTurnIds(meeting)
    return this.store.turns(meeting.id)
      .filter((t) => t.purpose === 'chair' && t.status === 'done' && !answered.has(t.id))
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id))
  }

  private upsertRoundMinutes(list: readonly MeetingMinutes[], next: MeetingMinutes): MeetingMinutes[] {
    const copy = list.map((entry) => structuredClone(entry))
    if (copy.length > 0 && copy[copy.length - 1].round === next.round) {
      copy[copy.length - 1] = next
    } else {
      copy.push(next)
    }
    return copy
  }

  private agentName(agentId: string): string {
    return this.getAgents().find((agent) => agent.id === agentId)?.name ?? agentId
  }

  private investigatorNames(agentId: string): string[] {
    const agents = this.getAgents()
    const me = agents.find((agent) => agent.id === agentId)
    return (me?.subordinates ?? []).map((id) => agents.find((agent) => agent.id === id)?.name).filter((name): name is string => !!name)
  }

  private transportFor(agentId: string): 'mcp' | 'prompt' {
    if (!this.resolveTransport) return 'prompt'
    const speaker = this.getAgents().find((agent) => agent.id === agentId)
    return speaker?.backend ? this.resolveTransport(speaker.backend) : 'prompt'
  }

  private ownerNames(meeting: Meeting): string[] {
    return meeting.participants.map((participant) => this.agentName(participant.agentId))
  }

  private resolveOwner(owner: string): string {
    const normalized = owner.trim().toLowerCase()
    return this.getAgents().find((agent) => agent.id.toLowerCase() === normalized || agent.name.toLowerCase() === normalized)?.id ?? owner
  }
}

export { TERMINAL }
