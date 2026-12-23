// 脑内会议 / 临时会诊（Inner Council）主进程协调器与持久存储（纯 Node，严禁 import electron）：
// - InnerCouncilStore：持久化 userData/councils.json（原子写入，上限 200 条）；
// - InnerCouncilService：校验议题与成员配置、按需继承领队或借用任意 Agent 的异构模型/预设、
//   创建隔离只读会话任务、编排 1–2 轮并发讨论与交叉质询，并生成转义后的回灌纪要。
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { isThinkingLevel, type Task, type TaskEvent, type ThinkingLevel, type ThinkingSource } from '../shared/types'
import { resolveFamilyId } from '../shared/family'
import {
  clampMaxCouncilMembers,
  DEFAULT_MAX_COUNCILS_PER_TASK,
  INNER_COUNCIL_CONTEXT_MAX_CHARS,
  INNER_COUNCIL_DEFAULT_ROUNDS,
  INNER_COUNCIL_MAX_ROUNDS,
  INNER_COUNCIL_MEMBER_NAME_MAX_CHARS,
  INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS,
  INNER_COUNCIL_MEMBER_RESPONSE_MAX_CHARS,
  INNER_COUNCIL_MIN_MEMBERS,
  INNER_COUNCIL_STORED_CAP,
  INNER_COUNCIL_TOPIC_MAX_CHARS,
  sanitizeCouncilText,
  type InnerCouncilMemberInput,
  type InnerCouncilMemberRecord,
  type InnerCouncilRecord,
  type InnerCouncilRequest,
  type TaskCouncilMeta
} from '../shared/inner-council'
import { escapeProtocolLiterals, type AgentLike } from './delegate'
import { atomicWriteJson, readJsonFile } from './persistence'
import { councilRound1Prompt, councilRound2Prompt, innerCouncilFeedback } from './prompts'
import { waitForChildPromise, waitForChildTasks } from './execution/child-wait'
import { waitTotalCapMs } from './execution/wait-policy'
import type { MonitorClock, MonitorManager, MonitorSnapshot } from './execution/monitor'
import { projectMonitorSnapshotToEvent } from './execution/monitor-events'

const COUNCIL_SCHEMA_VERSION = 1 as const
const DEFAULT_POLL_INTERVAL_MS = 250
const UI_STORED_RESPONSE_MAX_CHARS = 24_000

function formatCapLabel(capMs: number): string {
  return capMs < 120_000 ? `${Math.max(1, Math.round(capMs / 1000))} 秒` : `${Math.round(capMs / 60_000)} 分钟`
}

interface PersistedCouncilDoc {
  schemaVersion: number
  councils: InnerCouncilRecord[]
}

export interface CreateCouncilMemberTaskInput {
  title: string
  prompt: string
  workdir: string
  backend: string
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  parentTaskId: string
  /** 宿主任务家族 ID：参会成员任务与宿主同一家族（家族备注只读注入用） */
  familyId?: string
  suppressIssue: true
  trigger: 'meeting'
  unavailableReason: string
  council: TaskCouncilMeta
}

export interface InnerCouncilServicePorts {
  readonly store: InnerCouncilStore
  readonly taskStore: {
    get(taskId: string): Task | undefined
  }
  readonly getAgents: () => AgentLike[]
  readonly listBackends: () => string[]
  readonly createCouncilMemberTask: (input: CreateCouncilMemberTaskInput) => Task
  readonly enqueueTask: (task: Task) => void
  readonly followUpTask: (
    taskId: string,
    content: string,
    opts?: { collectFinal?: boolean }
  ) => Promise<{ ok: boolean; error?: string; finalText?: string }>
  readonly cancelTask: (taskId: string) => Promise<unknown>
  /** 子任务是否挂着自动重试退避（如 429 60s 退避）：重试期内的 failed 不算终局，防止误判参会者失败 */
  readonly hasPendingRetry?: (taskId: string) => boolean
  readonly supportsResume: (backendId: string) => boolean
  readonly supportsMemoryTools?: (backendId: string, workdir: string) => boolean
  /** 可选：在 clampForStore 之前落盘参会者每轮原始全文（R2 启动前先落 R1，沿用真实 member.taskId + __tN） */
  readonly persistReportCopy?: (input: {
    sourceTaskId: string
    workdir: string
    title: string
    worker: string
    status: string
    runId?: string
    councilId: string
    round: 1 | 2
    body: string
    finishedAt: number
  }) => Promise<{ copyPath?: string; copyAbsPath?: string; copyLocation?: 'repo' | 'userdata' } | null>
  readonly onUpdated?: (council: InnerCouncilRecord) => void
  readonly onDeleted?: (councilId: string) => void
  readonly pollIntervalMs?: number
  /** 可选显式总上限覆盖（测试/调参用）；缺省走统一等待总上限 waitTotalCapMs()，不再写死 10 分钟 */
  readonly roundTimeoutMs?: number
  readonly monitorManager?: MonitorManager
  readonly clock?: MonitorClock
  readonly emitMonitorEvent?: (taskId: string, event: Omit<TaskEvent, 'seq'>, expectedRunId?: string) => void
}

export type StartCouncilOutcome =
  | { ok: true; council: InnerCouncilRecord }
  | { ok: false; error: string; maxMembers?: number }

export interface CouncilMemberRawRound {
  status: string
  fullText: string
  runId?: string
  error?: string
  copyPath?: string
  copyAbsPath?: string
  copyLocation?: 'repo' | 'userdata'
}

export interface CouncilMemberRawOutput {
  memberId: string
  memberIdx: number
  taskId: string
  name: string
  backend: string
  status: InnerCouncilMemberRecord['status']
  error?: string
  round1?: CouncilMemberRawRound
  round2?: CouncilMemberRawRound
}

function newCouncilId(prefix: 'ccl' | 'cmem'): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
}

function clampForFeedback(text: string | undefined, max = INNER_COUNCIL_MEMBER_RESPONSE_MAX_CHARS): string | undefined {
  if (!text) return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const clipped = trimmed.length > max ? `${trimmed.slice(0, max)}…（已截断）` : trimmed
  return escapeProtocolLiterals(clipped)
}

function clampForStore(text: string | undefined): string | undefined {
  if (!text) return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  return trimmed.length > UI_STORED_RESPONSE_MAX_CHARS ? `${trimmed.slice(0, UI_STORED_RESPONSE_MAX_CHARS)}\n\n…（过长已截断）` : trimmed
}

function isValidRecordShape(raw: unknown): raw is InnerCouncilRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return typeof rec.id === 'string' && !!rec.id
    && typeof rec.parentTaskId === 'string' && !!rec.parentTaskId
    && typeof rec.topic === 'string'
    && Array.isArray(rec.members)
}

export class InnerCouncilStore {
  private readonly file: string
  private councils: InnerCouncilRecord[] = []

  constructor(userDataDir: string) {
    this.file = path.join(userDataDir, 'councils.json')
    this.councils = this.load()
  }

  private load(): InnerCouncilRecord[] {
    const raw: unknown = readJsonFile(this.file, { schemaVersion: COUNCIL_SCHEMA_VERSION, councils: [] })
    const items = Array.isArray(raw)
      ? raw
      : (raw && typeof raw === 'object' && Array.isArray((raw as Partial<PersistedCouncilDoc>).councils))
        ? (raw as Partial<PersistedCouncilDoc>).councils!
        : []
    return items.filter(isValidRecordShape)
  }

  private save(): void {
    const doc: PersistedCouncilDoc = {
      schemaVersion: COUNCIL_SCHEMA_VERSION,
      councils: this.councils
    }
    atomicWriteJson(this.file, doc)
  }

  list(parentTaskId?: string): InnerCouncilRecord[] {
    const base = parentTaskId ? this.councils.filter((c) => c.parentTaskId === parentTaskId) : this.councils
    return [...base].sort((a, b) => b.createdAt - a.createdAt)
  }

  get(councilId: string): InnerCouncilRecord | undefined {
    return this.councils.find((c) => c.id === councilId)
  }

  upsert(record: InnerCouncilRecord): InnerCouncilRecord {
    const idx = this.councils.findIndex((c) => c.id === record.id)
    if (idx >= 0) {
      this.councils[idx] = record
    } else {
      this.councils.push(record)
    }
    if (this.councils.length > INNER_COUNCIL_STORED_CAP) {
      const running = this.councils.filter((c) => c.status === 'running')
      const settled = this.councils
        .filter((c) => c.status !== 'running')
        .sort((a, b) => a.createdAt - b.createdAt)
      const keepSettledCount = Math.max(0, INNER_COUNCIL_STORED_CAP - running.length)
      const keptSettled = keepSettledCount > 0 ? settled.slice(-keepSettledCount) : []
      this.councils = [...keptSettled, ...running].sort((a, b) => a.createdAt - b.createdAt)
    }
    this.save()
    return record
  }

  deleteByParentTasks(parentTaskIds: readonly string[]): string[] {
    if (!parentTaskIds.length) return []
    const targets = new Set(parentTaskIds)
    const deleted: string[] = []
    this.councils = this.councils.filter((c) => {
      if (targets.has(c.parentTaskId)) {
        deleted.push(c.id)
        return false
      }
      return true
    })
    if (deleted.length) this.save()
    return deleted
  }

  recoverRunning(now = Date.now()): InnerCouncilRecord[] {
    const recovered: InnerCouncilRecord[] = []
    let changed = false
    this.councils = this.councils.map((c) => {
      if (c.status !== 'running') return c
      changed = true
      const members: InnerCouncilMemberRecord[] = c.members.map((m) => {
        const rounds = m.rounds.map((r) => (
          r.status === 'running'
            ? { ...r, status: 'failed' as const, error: r.error || '应用重启导致中断', endedAt: r.endedAt ?? now }
            : r
        ))
        const status = m.status === 'pending' || m.status === 'running' ? 'failed' as const : m.status
        const error = status === 'failed' ? (m.error || '应用重启导致中断') : m.error
        return { ...m, status, ...(error ? { error } : {}), rounds }
      })
      const next: InnerCouncilRecord = {
        ...c,
        status: 'failed',
        error: '应用重启导致脑内会议中断',
        updatedAt: now,
        endedAt: now,
        members
      }
      recovered.push(next)
      return next
    })
    if (changed) this.save()
    return recovered
  }
}

interface ResolvedMemberPlan {
  id: string
  name: string
  rolePrompt: string
  backend: string
  model?: string
  presetId?: string
  sourceAgentName?: string
  thinking?: ThinkingLevel
}

export class InnerCouncilService {
  private readonly ports: InnerCouncilServicePorts
  private readonly inFlight = new Map<string, Promise<InnerCouncilRecord>>()
  private readonly cancelledIds = new Set<string>()
  private readonly deletedIds = new Set<string>()
  private readonly parentActiveChecks = new Map<string, () => boolean>()
  private readonly activeWaitAborts = new Map<string, Set<AbortController>>()
  private readonly activeAwaitAborts = new Set<AbortController>()
  /** 在 clampForStore（24k UI 存储界限）之前捕获的各参会者 R1/R2 原始全文与无损副本信息 */
  private readonly rawMemberRounds = new Map<string, Map<string, {
    r1?: { fullText: string; runId?: string; copyPath?: string; copyAbsPath?: string; copyLocation?: 'repo' | 'userdata' }
    r2?: { fullText: string; runId?: string; copyPath?: string; copyAbsPath?: string; copyLocation?: 'repo' | 'userdata' }
  }>>()
  private readonly pollIntervalMs: number
  private readonly roundTimeoutMsOverride?: number
  private awaitSeq = 0
  private disposed = false

  constructor(ports: InnerCouncilServicePorts) {
    this.ports = ports
    this.pollIntervalMs = Math.max(20, ports.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    this.roundTimeoutMsOverride = ports.roundTimeoutMs !== undefined && Number.isFinite(ports.roundTimeoutMs) && ports.roundTimeoutMs > 0
      ? Math.max(1, ports.roundTimeoutMs)
      : undefined
  }

  list(parentTaskId?: string): InnerCouncilRecord[] {
    return this.ports.store.list(parentTaskId)
  }

  get(councilId: string): InnerCouncilRecord | undefined {
    return this.ports.store.get(councilId)
  }

  /** 获取指定脑内会议各位参会者 R1/R2 的无损原始全文（在 clampForStore 之前捕获；缓存淘汰后平滑回退至存储值） */
  getRawMemberOutputs(councilId: string): CouncilMemberRawOutput[] {
    const rec = this.ports.store.get(councilId)
    if (!rec) return []
    const cache = this.rawMemberRounds.get(councilId)
    return rec.members.map((m, idx): CouncilMemberRawOutput => {
      const cached = cache?.get(m.id)
      const r1Rec = m.rounds[0]
      const r2Rec = m.rounds[1]
      const r1Text = cached?.r1?.fullText ?? r1Rec?.response?.trim() ?? ''
      const r2Text = cached?.r2?.fullText ?? r2Rec?.response?.trim() ?? ''
      return {
        memberId: m.id,
        memberIdx: idx + 1,
        taskId: m.taskId,
        name: m.name,
        backend: m.backend,
        status: m.status,
        ...(m.error ? { error: m.error } : {}),
        ...(r1Rec ? {
          round1: {
            status: r1Rec.status,
            fullText: r1Text,
            ...(cached?.r1?.runId ? { runId: cached.r1.runId } : {}),
            ...(r1Rec.error ? { error: r1Rec.error } : {}),
            ...(cached?.r1?.copyPath ? { copyPath: cached.r1.copyPath } : {}),
            ...(cached?.r1?.copyAbsPath ? { copyAbsPath: cached.r1.copyAbsPath } : {}),
            ...(cached?.r1?.copyLocation ? { copyLocation: cached.r1.copyLocation } : {})
          }
        } : {}),
        ...(r2Rec ? {
          round2: {
            status: r2Rec.status,
            fullText: r2Text,
            ...(cached?.r2?.runId ? { runId: cached.r2.runId } : {}),
            ...(r2Rec.error ? { error: r2Rec.error } : {}),
            ...(cached?.r2?.copyPath ? { copyPath: cached.r2.copyPath } : {}),
            ...(cached?.r2?.copyAbsPath ? { copyAbsPath: cached.r2.copyAbsPath } : {}),
            ...(cached?.r2?.copyLocation ? { copyLocation: cached.r2.copyLocation } : {})
          }
        } : {})
      }
    })
  }

  private rememberRawRound(
    councilId: string,
    memberId: string,
    round: 1 | 2,
    entry: { fullText: string; runId?: string; copyPath?: string; copyAbsPath?: string; copyLocation?: 'repo' | 'userdata' }
  ): void {
    let byMember = this.rawMemberRounds.get(councilId)
    if (!byMember) {
      byMember = new Map()
      this.rawMemberRounds.set(councilId, byMember)
      if (this.rawMemberRounds.size > INNER_COUNCIL_STORED_CAP) {
        const oldestKey = this.rawMemberRounds.keys().next().value
        if (oldestKey && oldestKey !== councilId) this.rawMemberRounds.delete(oldestKey)
      }
    }
    const existing = byMember.get(memberId) ?? {}
    if (round === 1) existing.r1 = { ...(existing.r1 ?? {}), ...entry }
    else existing.r2 = { ...(existing.r2 ?? {}), ...entry }
    byMember.set(memberId, existing)
  }

  recover(): InnerCouncilRecord[] {
    return this.ports.store.recoverRunning()
  }

  deleteForTasks(taskIds: readonly string[]): string[] {
    if (!taskIds.length) return []
    const targets = new Set(taskIds)
    const matching = this.ports.store.list().filter((c) => targets.has(c.parentTaskId))
    for (const c of matching) {
      this.deletedIds.add(c.id)
      this.cancelledIds.add(c.id)
      for (const m of c.members) {
        const t = this.ports.taskStore.get(m.taskId)
        if (t && (t.status === 'queued' || t.status === 'running')) {
          void this.ports.cancelTask(m.taskId).catch(() => {})
        }
      }
    }
    const deleted = this.ports.store.deleteByParentTasks(taskIds)
    for (const id of deleted) {
      this.deletedIds.add(id)
      this.cancelledIds.add(id)
      this.parentActiveChecks.delete(id)
      this.abortCouncilWaits(id)
      this.rawMemberRounds.delete(id)
      this.ports.onDeleted?.(id)
    }
    if (this.deletedIds.size > INNER_COUNCIL_STORED_CAP * 4) {
      const keep = [...this.deletedIds].slice(-INNER_COUNCIL_STORED_CAP * 2)
      this.deletedIds.clear()
      for (const id of keep) this.deletedIds.add(id)
    }
    return deleted
  }

  shutdown(): void {
    this.disposed = true
    for (const controllers of this.activeWaitAborts.values()) {
      for (const controller of controllers) controller.abort()
    }
    this.activeWaitAborts.clear()
    for (const controller of this.activeAwaitAborts) controller.abort()
    this.activeAwaitAborts.clear()
  }

  /** 联动中止指定父任务（及可选指定 Run）名下全部在途脑内会议，防止父任务取消后会议继续推进第 2 轮 */
  async cancelForParent(parentTaskId: string, parentRunId?: string): Promise<void> {
    // I12：传入明确 parentRunId 时严格相等，未绑定 parentRunId 的记录绝不放行误杀；省略时为显式全量取消
    const active = this.ports.store.list(parentTaskId).filter((c) =>
      c.status === 'running' && (parentRunId === undefined || c.parentRunId === parentRunId)
    )
    if (!active.length) return
    await Promise.allSettled(active.map((c) => this.cancelCouncil(c.id)))
  }

  startCouncil(input: {
    parentTaskId: string
    parentRunId?: string
    isParentActive?: () => boolean
    request: InnerCouncilRequest
    maxCouncilsPerTask?: number
    maxMembersPerCouncil?: number
  }): StartCouncilOutcome {
    const parent = this.ports.taskStore.get(input.parentTaskId)
    if (!parent) return { ok: false, error: '宿主任务不存在，无法召集脑内会议' }
    if (parent.parentTaskId) return { ok: false, error: '委派子任务不能再召集脑内会议' }
    if (parent.officeAgentId) return { ok: false, error: '办公室会话不支持发起脑内会议' }
    if (parent.council) return { ok: false, error: '脑内会议参会者禁止递归召集新会议' }
    if (parent.consult) return { ok: false, error: '专项咨询会话禁止发起脑内会议' }
    if (parent.borrow) return { ok: false, error: '借调子任务禁止发起脑内会议' }
    if (parent.backend.toLowerCase() === 'dsh') {
      return { ok: false, error: '当前后端不支持脑内会议' }
    }

    const limit = input.maxCouncilsPerTask ?? DEFAULT_MAX_COUNCILS_PER_TASK
    if (limit <= 0) {
      return { ok: false, error: '脑内会议已在设置中禁用（单任务次数上限为 0）' }
    }
    const existingCount = this.ports.store.list(parent.id).length
    if (existingCount >= limit) {
      return { ok: false, error: `本任务脑内会议已达上限（${limit} 场），请基于已有结论直接决策或执行` }
    }

    const topic = escapeProtocolLiterals(sanitizeCouncilText(String(input.request.topic ?? ''), INNER_COUNCIL_TOPIC_MAX_CHARS, true))
    if (!topic) {
      return { ok: false, error: '会议议题 topic 不能为空' }
    }
    const rawContext = typeof input.request.context === 'string'
      ? escapeProtocolLiterals(sanitizeCouncilText(input.request.context, INNER_COUNCIL_CONTEXT_MAX_CHARS))
      : ''
    const context = rawContext || undefined

    const maxMembers = clampMaxCouncilMembers(input.maxMembersPerCouncil)
    const rawMembers = Array.isArray(input.request.members) ? input.request.members : []
    if (rawMembers.length < INNER_COUNCIL_MIN_MEMBERS || rawMembers.length > maxMembers) {
      return {
        ok: false,
        error: `参会分身数量须为 ${INNER_COUNCIL_MIN_MEMBERS}–${maxMembers} 位（当前 ${rawMembers.length} 位）`,
        maxMembers
      }
    }

    const team = this.ports.getAgents()
    const leader = parent.agentId ? team.find((a) => a.id === parent.agentId) : undefined
    const leaderName = leader?.name || parent.backend
    const isHostLeader = !!leader?.subordinates?.length && parent.backend.toLowerCase() !== 'dsh'
    const availableBackends = this.ports.listBackends().filter((b) => b.toLowerCase() !== 'dsh')
    const leaderBackend = leader?.backend || parent.backend
    if (leaderBackend.toLowerCase() === 'dsh' || !availableBackends.includes(leaderBackend)) {
      return {
        ok: false,
        error: `宿主默认后端「${leaderBackend}」当前不可用于脑内会议`
      }
    }
    const defaultThinking: ThinkingLevel | undefined = isThinkingLevel(leader?.thinking) ? leader!.thinking : undefined

    const seenNames = new Set<string>()
    const plans: ResolvedMemberPlan[] = []
    for (let i = 0; i < rawMembers.length; i++) {
      const m = rawMembers[i] as InnerCouncilMemberInput & { from?: unknown; backend?: unknown }
      if ((typeof m?.from === 'string' && m.from.trim()) || (typeof m?.backend === 'string' && m.backend.trim())) {
        return {
          ok: false,
          error: '脑内会议仅支持自己分裂分身（一律继承召集人自身的后端与模型，不支持指定 from 或 backend 借用其他成员）。如需借用编外队员，请调用 agentdeck_borrow_worker 发起人工借调审批。'
        }
      }
      const name = sanitizeCouncilText(String(m?.name ?? ''), INNER_COUNCIL_MEMBER_NAME_MAX_CHARS, true)
      if (!name) return { ok: false, error: `第 ${i + 1} 位分身名称不能为空` }
      const lower = name.toLowerCase()
      if (seenNames.has(lower)) return { ok: false, error: `分身名称重复：${name}（每位分身必须有唯一名称）` }
      seenNames.add(lower)

      const rolePrompt = escapeProtocolLiterals(sanitizeCouncilText(String(m?.prompt ?? ''), INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS))
      if (!rolePrompt) return { ok: false, error: `分身「${name}」的提示词 prompt 不能为空` }

      let thinking: ThinkingLevel | undefined = defaultThinking
      if (m.thinking !== undefined) {
        if (!isThinkingLevel(m.thinking)) {
          return { ok: false, error: `分身「${name}」的 thinking 无效（仅支持 off/low/medium/high/xhigh/max）` }
        }
        thinking = m.thinking
      }

      plans.push({
        id: newCouncilId('cmem'),
        name,
        rolePrompt,
        backend: leaderBackend,
        ...(leader?.model ? { model: leader.model } : {}),
        ...(leader?.presetId ? { presetId: leader.presetId } : {}),
        ...(thinking ? { thinking } : {})
      })
    }

    const requestedRounds = input.request.rounds
    const plannedRounds: 1 | 2 = (requestedRounds !== undefined && Number(requestedRounds) >= INNER_COUNCIL_MAX_ROUNDS && plans.length >= 2)
      ? 2
      : INNER_COUNCIL_DEFAULT_ROUNDS

    const councilId = newCouncilId('ccl')
    const now = Date.now()
    const peerRefs = plans.map((p) => ({ name: p.name }))
    const members: InnerCouncilMemberRecord[] = []
    const createdTasks: Task[] = []

    // 家族身份：成员任务随宿主任务落盘同一 familyId（历史宿主沿 parentTaskId 链回溯）
    const chainById = new Map<string, Task>()
    let familyCursor: Task | undefined = parent
    while (familyCursor && !chainById.has(familyCursor.id)) {
      chainById.set(familyCursor.id, familyCursor)
      familyCursor = familyCursor.parentTaskId ? this.ports.taskStore.get(familyCursor.parentTaskId) : undefined
    }
    const familyId = resolveFamilyId(parent, chainById)

    for (const plan of plans) {
      const councilMeta: TaskCouncilMeta = {
        councilId,
        memberId: plan.id,
        memberName: plan.name,
        rolePrompt: plan.rolePrompt,
        ...(plan.model ? { model: plan.model } : {}),
        ...(plan.presetId ? { presetId: plan.presetId } : {}),
        ...(plan.sourceAgentName ? { sourceAgentName: plan.sourceAgentName } : {})
      }
      const prompt = councilRound1Prompt({
        topic,
        context,
        leaderName,
        memberName: plan.name,
        peers: peerRefs,
        plannedRounds,
        hostRoleLabel: isHostLeader ? '领队' : '执行者',
        hasMemoryTools: this.ports.supportsMemoryTools ? this.ports.supportsMemoryTools(plan.backend, parent.workdir) : true
      })
      const memberTask = this.ports.createCouncilMemberTask({
        title: `脑内会议(${plan.name}): ${topic.slice(0, 32)}`,
        prompt,
        workdir: parent.workdir,
        backend: plan.backend,
        ...(plan.thinking ? {
          thinking: plan.thinking,
          thinkingSource: 'leader' as const,
          thinkingReason: `脑内会议「${plan.name}」指定思考强度`
        } : {}),
        parentTaskId: parent.id,
        ...(familyId.trim() ? { familyId: familyId.trim() } : {}),
        suppressIssue: true,
        trigger: 'meeting',
        unavailableReason: '脑内会议：共享工作区只读，不创建 worktree',
        council: councilMeta
      })
      createdTasks.push(memberTask)
      members.push({
        id: plan.id,
        name: plan.name,
        rolePrompt: plan.rolePrompt,
        backend: plan.backend,
        ...(plan.model ? { model: plan.model } : {}),
        ...(plan.presetId ? { presetId: plan.presetId } : {}),
        ...(plan.sourceAgentName ? { sourceAgentName: plan.sourceAgentName } : {}),
        ...(plan.thinking ? { thinking: plan.thinking } : {}),
        taskId: memberTask.id,
        status: 'pending',
        rounds: [{ round: 1, status: 'running', startedAt: now }]
      })
    }

    const record: InnerCouncilRecord = {
      id: councilId,
      parentTaskId: parent.id,
      ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
      ...(parent.agentId ? { leaderAgentId: parent.agentId } : {}),
      leaderName,
      workdir: parent.workdir,
      topic,
      ...(context ? { context } : {}),
      plannedRounds,
      currentRound: 1,
      status: 'running',
      members,
      createdAt: now,
      updatedAt: now
    }

    this.ports.store.upsert(record)
    this.emitUpdate(record)
    for (const task of createdTasks) {
      this.ports.enqueueTask(task)
    }

    if (input.isParentActive) this.parentActiveChecks.set(councilId, input.isParentActive)
    const runPromise = this.orchestrate(councilId).finally(() => {
      this.inFlight.delete(councilId)
      this.cancelledIds.delete(councilId)
      this.parentActiveChecks.delete(councilId)
    })
    this.inFlight.set(councilId, runPromise)
    return { ok: true, council: record }
  }

  async awaitCouncil(councilId: string, isStillActive: () => boolean): Promise<InnerCouncilRecord | null> {
    const running = this.inFlight.get(councilId)
    if (!running) {
      return !this.disposed && isStillActive() ? (this.ports.store.get(councilId) ?? null) : null
    }
    if (this.disposed || !isStillActive()) {
      // I12：调用方失活/换代仅释放等待，绝不越权破坏性取消仍在运行的参会成员；
      // 显式取消统一走 runner.cancel → cancelForParent(taskId, runId) 或用户 cancelCouncil。
      return null
    }
    const existing = this.ports.store.get(councilId)
    const roundCapMs = this.resolveTotalCapMs(true)
    const outerCapMs = roundCapMs * Math.max(2, (existing?.plannedRounds ?? 2) + 1)
    // awaitCouncil 自己的中止句柄只响应 shutdown()，不随 cancelCouncil 提前掐断——
    // 这样用户手动中止会议时 orchestrate 立即结算并返回含「已中止 + 已有观点」纪要的记录给仍活跃的父任务。
    const awaitController = new AbortController()
    this.activeAwaitAborts.add(awaitController)
    const awaitSeq = ++this.awaitSeq
    let endSnapshot: MonitorSnapshot | undefined
    const buildUnconfirmedView = (reasonText: string): InnerCouncilRecord | null => {
      const base = this.ports.store.get(councilId) ?? existing
      if (!base) return null
      const now = Date.now()
      const members = base.members.map((m) => {
        if (m.status !== 'pending' && m.status !== 'running') return m
        return {
          ...m,
          status: 'failed' as const,
          error: reasonText,
          rounds: m.rounds.map((r) => (r.status === 'running' ? { ...r, status: 'failed' as const, error: reasonText, endedAt: now } : r))
        }
      })
      const view: InnerCouncilRecord = {
        ...base,
        status: 'failed',
        error: reasonText,
        members,
        updatedAt: now,
        endedAt: now
      }
      return {
        ...view,
        summaryText: `【系统·脑内会议未确认】${reasonText}\n\n${this.buildSummaryText(view, 'failed')}`
      }
    }
    try {
      const waited = await waitForChildPromise(
        running,
        {
          active: () => !this.disposed && isStillActive(),
          outcomeOf: (rec) => (rec.status === 'done' ? 'succeeded' : 'failed')
        },
        {
          pollMs: this.pollIntervalMs,
          totalCapMs: outerCapMs,
          clock: this.ports.clock,
          signal: awaitController.signal,
          onMonitorEnd: (snap) => { endSnapshot = snap },
          ...(this.ports.monitorManager && existing ? {
            monitor: {
              manager: this.ports.monitorManager,
              identity: { taskId: existing.parentTaskId, ...(existing.parentRunId ? { runId: existing.parentRunId } : {}) },
              targetId: `council-await:${councilId}:${awaitSeq}`
            }
          } : {})
        }
      )
      if (waited.exit === 'settled') {
        if (this.disposed || !isStillActive()) return null
        if (waited.hasError) {
          const errMsg = waited.error instanceof Error ? waited.error.message : String(waited.error ?? '未知错误')
          return buildUnconfirmedView(`脑内会议编排异常（${errMsg}），仍在运行的参会任务未被取消，结果尚未确认`)
        }
        return waited.value ?? null
      }
      if (waited.exit === 'capped') {
        // I07：等待触顶绝不取消仍在运行的脑内会议成员、绝不伪造成功结果；向仍活跃的父任务如实反馈未确认状态
        const capLabel = formatCapLabel(outerCapMs)
        if (existing && !this.disposed && isStillActive()) {
          this.emitCappedMonitorEvent(existing.parentTaskId, endSnapshot ?? waited.snapshot, existing.topic, capLabel, 0, existing.parentRunId)
          return buildUnconfirmedView(`等待脑内会议已达总上限（${capLabel}），参会任务仍在运行、未被取消，结果尚未确认`)
        }
        return null
      }
      // inactive / released（I12）：仅释放等待，绝不因调用方失活/模式降级越权取消成员
      return null
    } finally {
      this.activeAwaitAborts.delete(awaitController)
    }
  }

  async cancelCouncil(councilId: string): Promise<{ ok: boolean; error?: string }> {
    const existing = this.ports.store.get(councilId)
    if (!existing) return { ok: false, error: '脑内会议记录不存在' }
    if (existing.status !== 'running') return { ok: true }
    // 单一终结者（H2）：先于任何 await 判定编排是否仍在运行；若 orchestrate 在途，
    // 取消只负责设标志、唤醒等待与取消全部活跃/退避成员，由 orchestrate 单方收口并保留已产出观点，
    // 绝不在慢取消返回后用旧快照覆写最终纪要，亦绝不复活已删记录。
    const ownedByOrchestrate = this.inFlight.has(councilId)
    this.cancelledIds.add(councilId)
    this.abortCouncilWaits(councilId)
    await Promise.allSettled(
      existing.members.map(async (member) => {
        const task = this.ports.taskStore.get(member.taskId)
        const shouldCancel = !!task && (
          task.status === 'queued'
          || task.status === 'running'
          || (task.status === 'failed' && this.ports.hasPendingRetry?.(member.taskId) === true)
        )
        if (shouldCancel) {
          await this.ports.cancelTask(member.taskId)
        }
      })
    )
    if (!ownedByOrchestrate) {
      const latest = this.ports.store.get(councilId)
      if (latest && latest.status === 'running' && !this.deletedIds.has(councilId)) {
        const now = Date.now()
        const next: InnerCouncilRecord = {
          ...latest,
          status: 'cancelled',
          updatedAt: now,
          endedAt: now,
          members: latest.members.map((m) => ({
            ...m,
            status: m.status === 'pending' || m.status === 'running' ? 'cancelled' : m.status,
            rounds: m.rounds.map((r) => (r.status === 'running' ? { ...r, status: 'cancelled', endedAt: now } : r))
          }))
        }
        this.persistExisting(next)
      }
    }
    return { ok: true }
  }

  private emitUpdate(council: InnerCouncilRecord): void {
    this.ports.onUpdated?.(council)
  }

  /** 仅当记录仍存在且未被删除时落盘并推送更新，彻底阻断迟到回调复活已删会议记录。 */
  private persistExisting(record: InnerCouncilRecord): boolean {
    if (this.deletedIds.has(record.id) || !this.ports.store.get(record.id)) return false
    this.ports.store.upsert(record)
    this.emitUpdate(record)
    return true
  }

  private buildSummaryText(record: InnerCouncilRecord, finalStatus: 'done' | 'failed' | 'cancelled'): string {
    const team = this.ports.getAgents()
    const parentTask = this.ports.taskStore.get(record.parentTaskId)
    const leaderAgent = record.leaderAgentId ? team.find((a) => a.id === record.leaderAgentId) : undefined
    const canDispatchWorker = !!leaderAgent?.subordinates?.length && (parentTask?.backend.toLowerCase() ?? '') !== 'dsh'
    return innerCouncilFeedback({
      councilId: record.id,
      topic: record.topic,
      plannedRounds: record.plannedRounds,
      status: finalStatus,
      currentRound: record.currentRound,
      canDispatchWorker,
      members: record.members.map((m) => ({
        name: m.name,
        backend: m.backend,
        status: m.status,
        round1: clampForFeedback(m.rounds[0]?.response),
        round2: clampForFeedback(m.rounds[1]?.response),
        round1Status: m.rounds[0]?.status,
        round2Status: m.rounds[1]?.status,
        ...(m.error ? { error: escapeProtocolLiterals(m.error) } : {})
      }))
    })
  }

  private resolveTotalCapMs(clampToPoll = true): number {
    const raw = this.roundTimeoutMsOverride ?? waitTotalCapMs()
    return clampToPoll ? Math.max(this.pollIntervalMs, raw) : Math.max(0, raw)
  }

  private registerWaitAbort(councilId: string): { controller: AbortController; dispose: () => void } {
    const controller = new AbortController()
    let set = this.activeWaitAborts.get(councilId)
    if (!set) {
      set = new Set()
      this.activeWaitAborts.set(councilId, set)
    }
    set.add(controller)
    return {
      controller,
      dispose: () => {
        const cur = this.activeWaitAborts.get(councilId)
        if (!cur) return
        cur.delete(controller)
        if (cur.size === 0) this.activeWaitAborts.delete(councilId)
      }
    }
  }

  private abortCouncilWaits(councilId: string): void {
    const set = this.activeWaitAborts.get(councilId)
    if (!set) return
    for (const controller of [...set]) controller.abort()
  }

  private isMemberTaskSettled(task: Task): boolean {
    return task.status === 'done' || task.status === 'cancelled'
      || (task.status === 'failed' && !this.ports.hasPendingRetry?.(task.id))
  }

  private emitCappedMonitorEvent(
    parentTaskId: string,
    snapshot: MonitorSnapshot | undefined,
    topic: string,
    capLabel: string,
    round: 0 | 1 | 2,
    expectedRunId?: string
  ): void {
    if (!this.ports.emitMonitorEvent || !snapshot || snapshot.end?.exit !== 'capped') return
    if (this.ports.monitorManager && this.ports.monitorManager.modeFor('child-task') !== 'enforce') return
    try {
      const roundLabel = round === 1 ? '第 1 轮' : round === 2 ? '第 2 轮' : ''
      const event = projectMonitorSnapshotToEvent(
        snapshot,
        'ended',
        `等待脑内会议${roundLabel}已达总上限（${capLabel}），仍有参会任务在运行且未被取消，结果尚未确认`,
        { label: `脑内会议 · ${topic.slice(0, 32)}` }
      )
      this.ports.emitMonitorEvent(parentTaskId, event, expectedRunId)
    } catch {}
  }

  private async orchestrate(councilId: string): Promise<InnerCouncilRecord> {
    const state = { record: this.ports.store.get(councilId)! }
    try {
      return await this.runOrchestrate(councilId, state)
    } catch (err) {
      // 编排过程任何未预期异常（如读库/同步/更新回调抛错）必收口记录，绝不把 running 永久悬在库中，亦不取消参会任务
      const now = Date.now()
      const errMsg = err instanceof Error ? err.message : String(err)
      const errText = `脑内会议编排异常（${errMsg}），仍在运行的参会任务未被取消，结果尚未确认`
      const sealed: InnerCouncilRecord = {
        ...state.record,
        error: errText,
        updatedAt: now,
        members: state.record.members.map((m) => {
          const unresolvedMember = m.status === 'pending' || m.status === 'running'
          const hasRunningRound = m.rounds.some((r) => r.status === 'running')
          if (!unresolvedMember && !hasRunningRound) return m
          return {
            ...m,
            status: 'failed' as const,
            error: errText,
            rounds: m.rounds.map((r) => (r.status === 'running' ? { ...r, status: 'failed' as const, error: errText, endedAt: now } : r))
          }
        })
      }
      const finalStatus: 'done' | 'failed' | 'cancelled' = this.cancelledIds.has(councilId) || this.disposed ? 'cancelled' : 'failed'
      const finalized: InnerCouncilRecord = {
        ...sealed,
        status: finalStatus,
        summaryText: this.buildSummaryText(sealed, finalStatus),
        updatedAt: now,
        endedAt: now
      }
      try { this.persistExisting(finalized) } catch {}
      return finalized
    }
  }

  private async runOrchestrate(councilId: string, state: { record: InnerCouncilRecord }): Promise<InnerCouncilRecord> {
    let record = state.record
    const setRecord = (next: InnerCouncilRecord) => {
      record = next
      state.record = next
    }
    let round1Capped = false
    let round2Capped = false
    let waitInterrupted = false
    const isParentAlive = () => !this.disposed && !(this.parentActiveChecks.get(councilId)?.() === false)

    const syncRound1Members = () => {
      let dirty = false
      const now = Date.now()
      const updatedMembers = record.members.map((member) => {
        const task = this.ports.taskStore.get(member.taskId)
        if (!task) {
          if (member.status === 'pending' || member.status === 'running') {
            dirty = true
            return {
              ...member,
              status: 'failed' as const,
              error: '参会者任务已不存在',
              rounds: member.rounds.map((r) => (r.round === 1 ? { ...r, status: 'failed' as const, error: '任务已删除', endedAt: now } : r))
            }
          }
          return member
        }
        const retrying = task.status === 'failed' && this.ports.hasPendingRetry?.(task.id) === true
        const mappedStatus: InnerCouncilMemberRecord['status'] = task.status === 'queued'
          ? 'pending'
          : (task.status === 'running' || retrying)
            ? 'running'
            : task.status
        if (mappedStatus !== member.status) {
          dirty = true
          const r1 = member.rounds[0]
          const rawR1 = task.status === 'done' ? (task.result?.trim() ?? '') : ''
          if (!retrying && task.status === 'done') {
            this.rememberRawRound(councilId, member.id, 1, {
              fullText: rawR1,
              ...(task.runId ? { runId: task.runId } : {})
            })
          }
          const nextR1 = (!retrying && (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled'))
            ? {
                ...r1,
                status: task.status as InnerCouncilMemberRecord['rounds'][number]['status'],
                ...(task.status === 'done' ? { response: clampForStore(rawR1) ?? '' } : {}),
                ...(task.error ? { error: task.error } : {}),
                endedAt: task.endedAt ?? now
              }
            : r1
          return {
            ...member,
            status: mappedStatus,
            ...(!retrying && task.error ? { error: task.error } : {}),
            rounds: [nextR1, ...member.rounds.slice(1)]
          }
        }
        return member
      })
      if (dirty) {
        setRecord({ ...record, members: updatedMembers, updatedAt: now })
        this.persistExisting(record)
      }
    }

    // ---- 第 1 轮：经统一等待出口并行等待全部参会者产出独立观点（无 10 分钟硬截止） ----
    const round1CapMs = this.resolveTotalCapMs(true)
    const round1Abort = this.registerWaitAbort(councilId)
    let round1Snapshot: MonitorSnapshot | undefined
    let round1Exit: 'settled' | 'woken' | 'capped' | 'inactive'
    try {
      round1Exit = await waitForChildTasks(
        {
          ids: () => {
            syncRound1Members()
            return record.members.map((m) => m.taskId)
          },
          get: (id) => this.ports.taskStore.get(id),
          isSettled: (task) => this.isMemberTaskSettled(task),
          active: () => isParentAlive() && !this.cancelledIds.has(councilId) && !this.deletedIds.has(councilId)
        },
        {
          pollMs: this.pollIntervalMs,
          totalCapMs: round1CapMs,
          clock: this.ports.clock,
          signal: round1Abort.controller.signal,
          onMonitorEnd: (snap) => { round1Snapshot = snap },
          ...(this.ports.monitorManager ? {
            monitor: {
              manager: this.ports.monitorManager,
              identity: { taskId: record.parentTaskId, ...(record.parentRunId ? { runId: record.parentRunId } : {}) },
              targetId: `council:${councilId}:r1`
            }
          } : {})
        }
      )
    } finally {
      round1Abort.dispose()
    }
    syncRound1Members()

    if (round1Exit === 'capped' && !this.cancelledIds.has(councilId) && !this.disposed) {
      // I07：触顶绝不取消仍在运行的参会任务，亦绝不伪造成功结果
      round1Capped = true
      const capLabel = formatCapLabel(round1CapMs)
      if (isParentAlive() && !this.deletedIds.has(councilId)) {
        this.emitCappedMonitorEvent(record.parentTaskId, round1Snapshot, record.topic, capLabel, 1, record.parentRunId)
      }
      const now = Date.now()
      const capError = `脑内会议第 1 轮等待已达总上限（${capLabel}），参会任务仍在运行、未被取消，结果尚未确认`
      setRecord({
        ...record,
        error: `脑内会议第 1 轮等待已达总上限（${capLabel}），仍有参会任务在运行且未被取消，结果尚未确认`,
        updatedAt: now,
        members: record.members.map((m) => {
          const r1 = m.status === 'pending' || m.status === 'running'
            ? { ...m.rounds[0], status: 'failed' as const, error: `等待已达总上限（${capLabel}，仍在运行、未被取消）`, endedAt: now }
            : m.rounds[0]
          const nextRounds = record.plannedRounds === 2
            ? [r1, { round: 2 as const, status: 'skipped' as const, error: '首轮等待触顶，跳过次轮', startedAt: now, endedAt: now }]
            : [r1]
          if (m.status !== 'pending' && m.status !== 'running') {
            return { ...m, rounds: nextRounds }
          }
          return {
            ...m,
            status: 'failed' as const,
            error: capError,
            rounds: nextRounds
          }
        })
      })
      this.persistExisting(record)
    } else if (round1Exit === 'inactive' && !this.cancelledIds.has(councilId) && !this.disposed) {
      waitInterrupted = true
      const now = Date.now()
      const errText = !isParentAlive()
        ? '父任务运行已切换，脑内会议第 1 轮停止等待（仍在运行的参会任务未被取消）'
        : '脑内会议第 1 轮等待被外部监测释放，仍有参会任务未确认终态（未被取消）'
      setRecord({
        ...record,
        error: errText,
        updatedAt: now,
        members: record.members.map((m) => {
          if (m.status !== 'pending' && m.status !== 'running') return m
          return {
            ...m,
            status: 'failed' as const,
            error: errText,
            rounds: m.rounds.map((r) => (r.round === 1 ? { ...r, status: 'failed' as const, error: errText, endedAt: now } : r))
          }
        })
      })
      this.persistExisting(record)
    }

    // 关键时序：在任何成员启动第 2 轮 followUpTask（会覆盖 member.taskId 的 Task.result）之前，
    // 先把第 1 轮已产出的完整原始全文无损落盘（<member.taskId>.md），避免被第 2 轮或 24k 存储界限截断丢失。
    if (this.ports.persistReportCopy && !this.deletedIds.has(councilId)) {
      await Promise.all(record.members.map(async (member) => {
        const cachedR1 = this.rawMemberRounds.get(councilId)?.get(member.id)?.r1
        const rawR1 = cachedR1?.fullText || member.rounds[0]?.response?.trim() || ''
        if (!rawR1 || cachedR1?.copyAbsPath) return
        const copy = await this.ports.persistReportCopy!({
          sourceTaskId: member.taskId,
          workdir: record.workdir,
          title: `脑内会议(${member.name}) · 第 1 轮：${record.topic}`,
          worker: member.name,
          status: member.rounds[0]?.status ?? member.status,
          ...(cachedR1?.runId ? { runId: cachedR1.runId } : {}),
          councilId,
          round: 1,
          body: rawR1,
          finishedAt: member.rounds[0]?.endedAt ?? Date.now()
        }).catch(() => null)
        if (copy) {
          this.rememberRawRound(councilId, member.id, 1, {
            fullText: rawR1,
            ...(cachedR1?.runId ? { runId: cachedR1.runId } : {}),
            ...(copy.copyPath ? { copyPath: copy.copyPath } : {}),
            ...(copy.copyAbsPath ? { copyAbsPath: copy.copyAbsPath } : {}),
            ...(copy.copyLocation ? { copyLocation: copy.copyLocation } : {})
          })
        }
      }))
    }

    if (this.cancelledIds.has(councilId) || this.disposed) {
      const now = Date.now()
      setRecord({
        ...record,
        status: 'cancelled',
        updatedAt: now,
        endedAt: now,
        ...(this.disposed && !this.cancelledIds.has(councilId) ? { error: '应用关闭导致脑内会议停止等待' } : {}),
        members: record.members.map((m) => ({
          ...m,
          status: m.status === 'pending' || m.status === 'running' ? 'cancelled' : m.status,
          rounds: m.rounds.map((r) => (r.status === 'running' ? { ...r, status: 'cancelled', endedAt: now } : r))
        }))
      })
    } else if (!round1Capped && !waitInterrupted && isParentAlive() && !this.deletedIds.has(councilId) && record.plannedRounds === 2) {
      // ---- 第 2 轮：首轮产出 >= 2 位有效观点时发起并行交叉质询（推进前复验父运行有效） ----
      const round1Peers = record.members
        .filter((m) => m.status === 'done' && (m.rounds[0]?.response?.trim() ?? '') !== '')
        .map((m) => ({
          id: m.id,
          name: m.name,
          text: clampForFeedback(m.rounds[0]?.response) ?? ''
        }))

      if (round1Peers.length >= 2) {
        const round2Start = Date.now()
        setRecord({
          ...record,
          currentRound: 2,
          updatedAt: round2Start,
          members: record.members.map((m) => {
            if (m.status !== 'done') {
              return {
                ...m,
                rounds: [m.rounds[0], { round: 2, status: 'skipped', error: '首轮未完成，跳过次轮', startedAt: round2Start, endedAt: round2Start }]
              }
            }
            const task = this.ports.taskStore.get(m.taskId)
            if (!this.ports.supportsResume(m.backend) || !task?.sessionId) {
              return {
                ...m,
                rounds: [m.rounds[0], { round: 2, status: 'skipped', error: '该后端不支持续聊或缺少会话 ID，保留首轮观点', startedAt: round2Start, endedAt: round2Start }]
              }
            }
            return {
              ...m,
              status: 'running',
              rounds: [m.rounds[0], { round: 2, status: 'running', startedAt: round2Start }]
            }
          })
        })
        if (!this.persistExisting(record)) return record

        const targets = record.members.filter((m) => m.rounds[1]?.status === 'running')
        if (targets.length) {
          let round2Closed = false
          const round2CapMs = this.resolveTotalCapMs(false)
          const monoNow = () => this.ports.clock ? this.ports.clock.monotonicNow() : Date.now()
          const round2StartedMono = monoNow()
          const round2Abort = this.registerWaitAbort(councilId)
          let round2Snapshot: MonitorSnapshot | undefined
          const round2Promise = Promise.all(
            targets.map(async (member) => {
              const peers = round1Peers
                .filter((p) => p.id !== member.id)
                .map((p) => ({ name: p.name, text: p.text }))
              const prompt2 = councilRound2Prompt({
                topic: record.topic,
                memberName: member.name,
                peerStatements: peers
              })
              let outcome: { ok: boolean; error?: string; finalText?: string }
              try {
                outcome = await this.ports.followUpTask(member.taskId, prompt2, { collectFinal: true })
              } catch (err) {
                outcome = { ok: false, error: err instanceof Error ? err.message : String(err) }
              }
              if (round2Closed || this.deletedIds.has(councilId) || !isParentAlive()) return
              const endAt = Date.now()
              const cancelled = this.cancelledIds.has(councilId) || this.disposed
              const rawR2 = !cancelled && outcome.ok ? (outcome.finalText?.trim() ?? '') : ''
              if (!cancelled && outcome.ok) {
                const memberTaskNow = this.ports.taskStore.get(member.taskId)
                let r2Copy: { copyPath?: string; copyAbsPath?: string; copyLocation?: 'repo' | 'userdata' } | null = null
                if (this.ports.persistReportCopy && rawR2) {
                  r2Copy = await this.ports.persistReportCopy({
                    sourceTaskId: member.taskId,
                    workdir: record.workdir,
                    title: `脑内会议(${member.name}) · 第 2 轮：${record.topic}`,
                    worker: member.name,
                    status: 'done',
                    ...(memberTaskNow?.runId ? { runId: memberTaskNow.runId } : {}),
                    councilId,
                    round: 2,
                    body: rawR2,
                    finishedAt: endAt
                  }).catch(() => null)
                  if (this.deletedIds.has(councilId) || round2Closed || !isParentAlive()) return
                }
                this.rememberRawRound(councilId, member.id, 2, {
                  fullText: rawR2,
                  ...(memberTaskNow?.runId ? { runId: memberTaskNow.runId } : {}),
                  ...(r2Copy?.copyPath ? { copyPath: r2Copy.copyPath } : {}),
                  ...(r2Copy?.copyAbsPath ? { copyAbsPath: r2Copy.copyAbsPath } : {}),
                  ...(r2Copy?.copyLocation ? { copyLocation: r2Copy.copyLocation } : {})
                })
              }
              setRecord({
                ...record,
                updatedAt: endAt,
                members: record.members.map((m) => {
                  if (m.id !== member.id) return m
                  const r1 = m.rounds[0]
                  if (cancelled) {
                    return {
                      ...m,
                      status: 'cancelled',
                      rounds: [r1, { ...m.rounds[1], status: 'cancelled', endedAt: endAt }]
                    }
                  }
                  if (outcome.ok) {
                    return {
                      ...m,
                      status: 'done',
                      rounds: [r1, { ...m.rounds[1], status: 'done', response: clampForStore(rawR2) ?? '', endedAt: endAt }]
                    }
                  }
                  // 第 1 轮已经完成时，第 2 轮失败只标记第 2 轮失败，不丢弃第 1 轮已有观点
                  return {
                    ...m,
                    status: 'done',
                    error: outcome.error || '第 2 轮交叉质询失败',
                    rounds: [r1, { ...m.rounds[1], status: 'failed', error: outcome.error || '第 2 轮交叉质询失败', endedAt: endAt }]
                  }
                })
              })
              this.persistExisting(record)
            })
          )
          let round2Wait: Awaited<ReturnType<typeof waitForChildPromise<void[]>>>
          try {
            round2Wait = await waitForChildPromise(
              round2Promise,
              {
                active: () => isParentAlive() && !this.cancelledIds.has(councilId) && !this.deletedIds.has(councilId)
              },
              {
                pollMs: this.pollIntervalMs,
                totalCapMs: round2CapMs,
                clock: this.ports.clock,
                signal: round2Abort.controller.signal,
                onMonitorEnd: (snap) => { round2Snapshot = snap },
                ...(this.ports.monitorManager ? {
                  monitor: {
                    manager: this.ports.monitorManager,
                    identity: { taskId: record.parentTaskId, ...(record.parentRunId ? { runId: record.parentRunId } : {}) },
                    targetId: `council:${councilId}:r2`
                  }
                } : {})
              }
            )
          } finally {
            round2Closed = true
            round2Abort.dispose()
          }
          if (round2Wait.exit === 'settled' && round2Wait.hasError) {
            // 第 2 轮聚合异常（如某成员更新回调抛错导致 Promise.all 拒绝）：
            // 保留已有观点、把所有尚未完结的第 2 轮收口为 failed（绝不标 done、绝不遗留 running、绝不取消成员）。
            waitInterrupted = true
            const now = Date.now()
            const errMsg = round2Wait.error instanceof Error ? round2Wait.error.message : String(round2Wait.error ?? '未知错误')
            const errText = `脑内会议第 2 轮执行异常（${errMsg}），未完成成员结果尚未确认（未被取消）`
            setRecord({
              ...record,
              error: errText,
              updatedAt: now,
              members: record.members.map((m) => {
                if (m.rounds[1]?.status !== 'running') return m
                return {
                  ...m,
                  status: 'failed' as const,
                  error: errText,
                  rounds: [m.rounds[0], { ...m.rounds[1], status: 'failed' as const, error: errText, endedAt: now }]
                }
              })
            })
            try { this.persistExisting(record) } catch {}
          } else if (round2Wait.exit === 'capped' && !this.cancelledIds.has(councilId) && !this.disposed) {
            // I07：第 2 轮等待触顶绝不取消仍在运行的参会任务，亦绝不伪造成功结果
            round2Capped = true
            const capLabel = formatCapLabel(round2CapMs)
            if (isParentAlive() && !this.deletedIds.has(councilId)) {
              this.emitCappedMonitorEvent(record.parentTaskId, round2Snapshot ?? round2Wait.snapshot, record.topic, capLabel, 2, record.parentRunId)
            }
            const now = Date.now()
            const capError = `脑内会议第 2 轮等待已达总上限（${capLabel}），参会任务仍在运行、未被取消，结果尚未确认`
            setRecord({
              ...record,
              error: capError,
              updatedAt: now,
              members: record.members.map((m) => {
                if (m.rounds[1]?.status !== 'running') return m
                return {
                  ...m,
                  status: 'failed' as const,
                  error: capError,
                  rounds: [m.rounds[0], { ...m.rounds[1], status: 'failed' as const, error: `等待已达总上限（${capLabel}，仍在运行、未被取消）`, endedAt: now }]
                }
              })
            })
            this.persistExisting(record)
          } else if (round2Wait.exit === 'inactive') {
            const now = Date.now()
            if (this.cancelledIds.has(councilId) || this.disposed) {
              setRecord({
                ...record,
                status: 'cancelled',
                updatedAt: now,
                endedAt: now,
                ...(this.disposed && !this.cancelledIds.has(councilId) ? { error: '应用关闭导致脑内会议停止等待' } : {}),
                members: record.members.map((m) => ({
                  ...m,
                  status: m.status === 'pending' || m.status === 'running' ? 'cancelled' : m.status,
                  rounds: m.rounds.map((r) => (r.status === 'running' ? { ...r, status: 'cancelled', endedAt: now } : r))
                }))
              })
            } else {
              waitInterrupted = true
              const errText = !isParentAlive()
                ? '父任务运行已切换，脑内会议第 2 轮停止等待（仍在运行的参会任务未被取消）'
                : '脑内会议第 2 轮等待被外部监测释放，仍有参会任务未确认终态（未被取消）'
              setRecord({
                ...record,
                error: errText,
                updatedAt: now,
                members: record.members.map((m) => {
                  if (m.rounds[1]?.status !== 'running') return m
                  return {
                    ...m,
                    status: 'failed' as const,
                    error: errText,
                    rounds: [m.rounds[0], { ...m.rounds[1], status: 'failed' as const, error: errText, endedAt: now }]
                  }
                })
              })
            }
          } else if (
            round2Wait.exit === 'settled'
            && !round2Wait.hasError
            && !this.cancelledIds.has(councilId)
            && !this.disposed
            && !this.deletedIds.has(councilId)
            && isParentAlive()
          ) {
            // ---- 第 2 轮并行结算后：对仍失败的成员严格串行自动重试一次（保留第 1 轮观点，绝不伪造 done） ----
            const retryTargets = record.members.filter((m) => m.rounds[1]?.status === 'failed')
            for (const member of retryTargets) {
              if (this.cancelledIds.has(councilId) || this.disposed) break
              if (this.deletedIds.has(councilId) || !this.ports.store.get(councilId)) return record
              if (!isParentAlive()) break
              const remainingCapMs = round2CapMs - Math.max(0, monoNow() - round2StartedMono)
              if (remainingCapMs <= 0) break
              const retryTask = this.ports.taskStore.get(member.taskId)
              if (!retryTask || !this.ports.supportsResume(member.backend) || !retryTask.sessionId) continue

              const retryStart = Date.now()
              setRecord({
                ...record,
                updatedAt: retryStart,
                members: record.members.map((m) => {
                  if (m.id !== member.id) return m
                  const r1 = m.rounds[0]
                  const r2Prev = m.rounds[1]
                  return {
                    ...m,
                    status: 'running' as const,
                    rounds: [r1, { ...r2Prev, round: 2 as const, status: 'running' as const, startedAt: retryStart, response: undefined, error: undefined, endedAt: undefined }]
                  }
                })
              })
              if (!this.persistExisting(record)) return record

              const peers = round1Peers
                .filter((p) => p.id !== member.id)
                .map((p) => ({ name: p.name, text: p.text }))
              const prompt2 = councilRound2Prompt({
                topic: record.topic,
                memberName: member.name,
                peerStatements: peers
              })
              let retryClosed = false
              const retryAbort = this.registerWaitAbort(councilId)
              let retrySnapshot: MonitorSnapshot | undefined
              const retryPromise: Promise<{ ok: boolean; error?: string; finalText?: string }> = (async () => {
                let outcome: { ok: boolean; error?: string; finalText?: string }
                try {
                  outcome = await this.ports.followUpTask(member.taskId, prompt2, { collectFinal: true })
                } catch (err) {
                  outcome = { ok: false, error: err instanceof Error ? err.message : String(err) }
                }
                if (retryClosed || this.deletedIds.has(councilId) || !isParentAlive()) return outcome
                const rawR2 = outcome.ok ? (outcome.finalText?.trim() ?? '') : ''
                if (outcome.ok && rawR2) {
                  const memberTaskNow = this.ports.taskStore.get(member.taskId)
                  let r2Copy: { copyPath?: string; copyAbsPath?: string; copyLocation?: 'repo' | 'userdata' } | null = null
                  if (this.ports.persistReportCopy) {
                    r2Copy = await this.ports.persistReportCopy({
                      sourceTaskId: member.taskId,
                      workdir: record.workdir,
                      title: `脑内会议(${member.name}) · 第 2 轮：${record.topic}`,
                      worker: member.name,
                      status: 'done',
                      ...(memberTaskNow?.runId ? { runId: memberTaskNow.runId } : {}),
                      councilId,
                      round: 2,
                      body: rawR2,
                      finishedAt: Date.now()
                    }).catch(() => null)
                    if (this.deletedIds.has(councilId) || retryClosed || !isParentAlive()) return outcome
                  }
                  this.rememberRawRound(councilId, member.id, 2, {
                    fullText: rawR2,
                    ...(memberTaskNow?.runId ? { runId: memberTaskNow.runId } : {}),
                    ...(r2Copy?.copyPath ? { copyPath: r2Copy.copyPath } : {}),
                    ...(r2Copy?.copyAbsPath ? { copyAbsPath: r2Copy.copyAbsPath } : {}),
                    ...(r2Copy?.copyLocation ? { copyLocation: r2Copy.copyLocation } : {})
                  })
                }
                return outcome
              })()
              let retryWait: Awaited<ReturnType<typeof waitForChildPromise<{ ok: boolean; error?: string; finalText?: string }>>>
              try {
                retryWait = await waitForChildPromise(
                  retryPromise,
                  { active: () => isParentAlive() && !this.cancelledIds.has(councilId) && !this.deletedIds.has(councilId) },
                  {
                    pollMs: this.pollIntervalMs,
                    totalCapMs: remainingCapMs,
                    clock: this.ports.clock,
                    signal: retryAbort.controller.signal,
                    onMonitorEnd: (snap) => { retrySnapshot = snap },
                    ...(this.ports.monitorManager ? {
                      monitor: {
                        manager: this.ports.monitorManager,
                        identity: { taskId: record.parentTaskId, ...(record.parentRunId ? { runId: record.parentRunId } : {}) },
                        targetId: `council:${councilId}:r2:retry:${member.id}`
                      }
                    } : {})
                  }
                )
              } finally {
                retryClosed = true
                retryAbort.dispose()
              }

              if (retryWait.exit === 'capped') {
                // I07：重试等待触顶绝不取消仍在运行的成员任务，把当前重试成员如实标 failed 并停止后续重试
                round2Capped = true
                const capLabel = formatCapLabel(round2CapMs)
                if (isParentAlive() && !this.deletedIds.has(councilId)) {
                  this.emitCappedMonitorEvent(record.parentTaskId, retrySnapshot ?? retryWait.snapshot, record.topic, capLabel, 2, record.parentRunId)
                }
                const now = Date.now()
                const capError = `脑内会议第 2 轮自动重试等待已达总上限（${capLabel}），参会任务仍在运行、未被取消，结果尚未确认`
                setRecord({
                  ...record,
                  error: capError,
                  updatedAt: now,
                  members: record.members.map((m) => {
                    if (m.id !== member.id || m.rounds[1]?.status !== 'running') return m
                    return {
                      ...m,
                      status: 'failed' as const,
                      error: capError,
                      rounds: [m.rounds[0], { ...m.rounds[1], status: 'failed' as const, error: `第 2 轮自动重试等待已达总上限（${capLabel}，仍在运行、未被取消）`, endedAt: now }]
                    }
                  })
                })
                this.persistExisting(record)
                break
              }
              if (retryWait.exit === 'inactive') {
                const now = Date.now()
                if (this.cancelledIds.has(councilId) || this.disposed) {
                  const activeRetryTask = this.ports.taskStore.get(member.taskId)
                  if (activeRetryTask
                    && (activeRetryTask.status === 'queued'
                      || activeRetryTask.status === 'running'
                      || (activeRetryTask.status === 'failed' && this.ports.hasPendingRetry?.(member.taskId) === true))) {
                    void this.ports.cancelTask(member.taskId).catch(() => {})
                  }
                  setRecord({
                    ...record,
                    updatedAt: now,
                    members: record.members.map((m) => ({
                      ...m,
                      status: m.status === 'pending' || m.status === 'running' ? 'cancelled' as const : m.status,
                      rounds: m.rounds.map((r) => (r.status === 'running' ? { ...r, status: 'cancelled' as const, endedAt: now } : r))
                    }))
                  })
                  this.persistExisting(record)
                  break
                }
                waitInterrupted = true
                const errText = !isParentAlive()
                  ? '父任务运行已切换，脑内会议第 2 轮自动重试停止等待（仍在运行的参会任务未被取消）'
                  : '脑内会议第 2 轮自动重试等待被外部监测释放，仍有参会任务未确认终态（未被取消）'
                setRecord({
                  ...record,
                  error: errText,
                  updatedAt: now,
                  members: record.members.map((m) => {
                    if (m.rounds[1]?.status !== 'running') return m
                    return {
                      ...m,
                      status: 'failed' as const,
                      error: errText,
                      rounds: [m.rounds[0], { ...m.rounds[1], status: 'failed' as const, error: errText, endedAt: now }]
                    }
                  })
                })
                this.persistExisting(record)
                break
              }
              if (retryWait.hasError) {
                // 重试聚合异常：同并行 R2 处理——保留已有观点、running 第 2 轮收口为 failed（绝不伪造 done、绝不取消成员）
                waitInterrupted = true
                const now = Date.now()
                const errMsg = retryWait.error instanceof Error ? retryWait.error.message : String(retryWait.error ?? '未知错误')
                const errText = `脑内会议第 2 轮自动重试执行异常（${errMsg}），未完成成员结果尚未确认（未被取消）`
                setRecord({
                  ...record,
                  error: errText,
                  updatedAt: now,
                  members: record.members.map((m) => {
                    if (m.rounds[1]?.status !== 'running') return m
                    return {
                      ...m,
                      status: 'failed' as const,
                      error: errText,
                      rounds: [m.rounds[0], { ...m.rounds[1], status: 'failed' as const, error: errText, endedAt: now }]
                    }
                  })
                })
                try { this.persistExisting(record) } catch {}
                break
              }
              if (this.cancelledIds.has(councilId) || this.disposed) {
                const now = Date.now()
                setRecord({
                  ...record,
                  updatedAt: now,
                  members: record.members.map((m) => ({
                    ...m,
                    status: m.status === 'pending' || m.status === 'running' ? 'cancelled' as const : m.status,
                    rounds: m.rounds.map((r) => (r.status === 'running' ? { ...r, status: 'cancelled' as const, endedAt: now } : r))
                  }))
                })
                this.persistExisting(record)
                break
              }
              if (this.deletedIds.has(councilId) || !this.ports.store.get(councilId)) return record
              if (!isParentAlive()) {
                waitInterrupted = true
                const now = Date.now()
                const errText = '父任务运行已切换，脑内会议第 2 轮自动重试停止等待（仍在运行的参会任务未被取消）'
                setRecord({
                  ...record,
                  error: errText,
                  updatedAt: now,
                  members: record.members.map((m) => {
                    if (m.rounds[1]?.status !== 'running') return m
                    return {
                      ...m,
                      status: 'failed' as const,
                      error: errText,
                      rounds: [m.rounds[0], { ...m.rounds[1], status: 'failed' as const, error: errText, endedAt: now }]
                    }
                  })
                })
                this.persistExisting(record)
                break
              }
              const outcome = retryWait.value ?? { ok: false, error: '第 2 轮自动重试未返回结果' }
              const now = Date.now()
              if (outcome.ok) {
                const rawR2 = outcome.finalText?.trim() ?? ''
                setRecord({
                  ...record,
                  updatedAt: now,
                  members: record.members.map((m) => {
                    if (m.id !== member.id) return m
                    const r1 = m.rounds[0]
                    const memberNext: InnerCouncilMemberRecord = {
                      ...m,
                      status: 'done',
                      rounds: [r1, { ...m.rounds[1], round: 2, status: 'done', error: undefined, response: clampForStore(rawR2) ?? '', endedAt: now }]
                    }
                    delete memberNext.error
                    return memberNext
                  })
                })
                this.persistExisting(record)
                continue
              }
              // 重试仍失败：保留第 1 轮观点，成员保持 done，错误注明「自动重试 1 次仍失败」（避免重复拼接）
              const baseError = outcome.error || '第 2 轮交叉质询失败'
              const retryError = baseError.includes('自动重试 1 次仍失败') ? baseError : `${baseError}（自动重试 1 次仍失败）`
              setRecord({
                ...record,
                updatedAt: now,
                members: record.members.map((m) => {
                  if (m.id !== member.id) return m
                  const r1 = m.rounds[0]
                  return {
                    ...m,
                    status: 'done' as const,
                    error: retryError,
                    rounds: [r1, { ...m.rounds[1], round: 2, status: 'failed' as const, error: retryError, endedAt: now }]
                  }
                })
              })
              this.persistExisting(record)
            }
          }
        }
      }
    }

    const finalAt = Date.now()
    const hasCancelled = this.cancelledIds.has(councilId) || this.disposed
    const cappedOrInterrupted = round1Capped || round2Capped || waitInterrupted
    const hasAnySuccess = record.members.some((m) => m.rounds.some((r) => r.status === 'done' && (r.response?.trim() ?? '') !== ''))
      || record.members.some((m) => m.status === 'done')
    // I07：等待触顶或被外部释放时绝不标为 done（保留已产出观点于纪要，但整体状态如实落 failed）
    const finalStatus: 'done' | 'failed' | 'cancelled' = hasCancelled ? 'cancelled' : cappedOrInterrupted ? 'failed' : hasAnySuccess ? 'done' : 'failed'

    const summaryText = this.buildSummaryText(record, finalStatus)
    const finalized: InnerCouncilRecord = {
      ...record,
      status: finalStatus,
      summaryText,
      updatedAt: finalAt,
      endedAt: finalAt,
      ...(finalStatus === 'failed' && !record.error ? { error: '所有参会者均未产出有效意见' } : {})
    }
    this.persistExisting(finalized)
    return finalized
  }
}
