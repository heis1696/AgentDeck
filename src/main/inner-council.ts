// 脑内会议 / 临时会诊（Inner Council）主进程协调器与持久存储（纯 Node，严禁 import electron）：
// - InnerCouncilStore：持久化 userData/councils.json（原子写入，上限 200 条）；
// - InnerCouncilService：校验议题与成员配置、按需继承领队或借用任意 Agent 的异构模型/预设、
//   创建隔离只读会话任务、编排 1–2 轮并发讨论与交叉质询，并生成转义后的回灌纪要。
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { isThinkingLevel, type Task, type ThinkingLevel, type ThinkingSource } from '../shared/types'
import { resolveFamilyId } from '../shared/family'
import {
  DEFAULT_MAX_COUNCILS_PER_TASK,
  INNER_COUNCIL_CONTEXT_MAX_CHARS,
  INNER_COUNCIL_DEFAULT_ROUNDS,
  INNER_COUNCIL_MAX_MEMBERS,
  INNER_COUNCIL_MAX_ROUNDS,
  INNER_COUNCIL_MEMBER_NAME_MAX_CHARS,
  INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS,
  INNER_COUNCIL_MEMBER_RESPONSE_MAX_CHARS,
  INNER_COUNCIL_MIN_MEMBERS,
  INNER_COUNCIL_STORED_CAP,
  INNER_COUNCIL_TOPIC_MAX_CHARS,
  sanitizeCouncilText,
  type InnerCouncilMemberRecord,
  type InnerCouncilRecord,
  type InnerCouncilRequest,
  type TaskCouncilMeta
} from '../shared/inner-council'
import { escapeProtocolLiterals, type AgentLike } from './delegate'
import { atomicWriteJson, readJsonFile } from './persistence'
import { councilRound1Prompt, councilRound2Prompt, innerCouncilFeedback } from './prompts'

const COUNCIL_SCHEMA_VERSION = 1 as const
const DEFAULT_POLL_INTERVAL_MS = 250
const DEFAULT_ROUND_TIMEOUT_MS = 10 * 60 * 1000
const UI_STORED_RESPONSE_MAX_CHARS = 24_000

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
  readonly supportsResume: (backendId: string) => boolean
  readonly supportsMemoryTools?: (backendId: string, workdir: string) => boolean
  readonly onUpdated?: (council: InnerCouncilRecord) => void
  readonly onDeleted?: (councilId: string) => void
  readonly pollIntervalMs?: number
  readonly roundTimeoutMs?: number
}

export type StartCouncilOutcome =
  | { ok: true; council: InnerCouncilRecord }
  | { ok: false; error: string; validAgents?: string[]; validBackends?: string[] }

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
  private readonly pollIntervalMs: number
  private readonly roundTimeoutMs: number

  constructor(ports: InnerCouncilServicePorts) {
    this.ports = ports
    this.pollIntervalMs = Math.max(20, ports.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    this.roundTimeoutMs = Math.max(1000, ports.roundTimeoutMs ?? DEFAULT_ROUND_TIMEOUT_MS)
  }

  list(parentTaskId?: string): InnerCouncilRecord[] {
    return this.ports.store.list(parentTaskId)
  }

  get(councilId: string): InnerCouncilRecord | undefined {
    return this.ports.store.get(councilId)
  }

  recover(): InnerCouncilRecord[] {
    return this.ports.store.recoverRunning()
  }

  deleteForTasks(taskIds: readonly string[]): string[] {
    const deleted = this.ports.store.deleteByParentTasks(taskIds)
    for (const id of deleted) {
      this.cancelledIds.add(id)
      this.ports.onDeleted?.(id)
    }
    return deleted
  }

  startCouncil(input: {
    parentTaskId: string
    parentRunId?: string
    request: InnerCouncilRequest
    maxCouncilsPerTask?: number
  }): StartCouncilOutcome {
    const parent = this.ports.taskStore.get(input.parentTaskId)
    if (!parent) return { ok: false, error: '宿主任务不存在，无法召集脑内会议' }
    if (parent.parentTaskId) return { ok: false, error: '委派子任务不能再召集脑内会议' }
    if (parent.officeAgentId) return { ok: false, error: '办公室会话不支持发起脑内会议' }
    if (parent.council) return { ok: false, error: '脑内会议参会者禁止递归召集新会议' }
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

    const rawMembers = Array.isArray(input.request.members) ? input.request.members : []
    if (rawMembers.length < INNER_COUNCIL_MIN_MEMBERS || rawMembers.length > INNER_COUNCIL_MAX_MEMBERS) {
      return { ok: false, error: `参会成员数量须为 ${INNER_COUNCIL_MIN_MEMBERS}–${INNER_COUNCIL_MAX_MEMBERS} 位（当前 ${rawMembers.length} 位）` }
    }

    const team = this.ports.getAgents()
    const leader = parent.agentId ? team.find((a) => a.id === parent.agentId) : undefined
    const leaderName = leader?.name || parent.backend
    const isHostLeader = !!leader?.subordinates?.length && parent.backend.toLowerCase() !== 'dsh'
    const availableBackends = this.ports.listBackends().filter((b) => b.toLowerCase() !== 'dsh')
    const validAgents = team.filter((a) => a.backend.toLowerCase() !== 'dsh' && availableBackends.includes(a.backend)).map((a) => a.name)

    const seenNames = new Set<string>()
    const plans: ResolvedMemberPlan[] = []
    for (let i = 0; i < rawMembers.length; i++) {
      const m = rawMembers[i]
      const name = sanitizeCouncilText(String(m?.name ?? ''), INNER_COUNCIL_MEMBER_NAME_MAX_CHARS, true)
      if (!name) return { ok: false, error: `第 ${i + 1} 位成员名称不能为空` }
      const lower = name.toLowerCase()
      if (seenNames.has(lower)) return { ok: false, error: `参会成员名称重复：${name}（每位参会者必须有唯一名称）` }
      seenNames.add(lower)

      const rolePrompt = escapeProtocolLiterals(sanitizeCouncilText(String(m?.prompt ?? ''), INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS))
      if (!rolePrompt) return { ok: false, error: `成员「${name}」的提示词 prompt 不能为空` }

      let backend = ''
      let model: string | undefined
      let presetId: string | undefined
      let sourceAgentName: string | undefined
      let defaultThinking: ThinkingLevel | undefined

      const fromQuery = typeof m.from === 'string' ? m.from.trim() : ''
      const backendQuery = typeof m.backend === 'string' ? m.backend.trim() : ''
      if (fromQuery) {
        const src = team.find((a) => a.id === fromQuery)
          ?? team.find((a) => a.name.toLowerCase() === fromQuery.toLowerCase())
        if (!src) {
          return {
            ok: false,
            error: `未找到要借用模型的成员「${fromQuery}」；可用 Agent：${validAgents.join('、') || '无'}`,
            validAgents,
            validBackends: availableBackends
          }
        }
        if (src.backend.toLowerCase() === 'dsh' || !availableBackends.includes(src.backend)) {
          return {
            ok: false,
            error: `成员「${src.name}」的后端 ${src.backend} 不可用于脑内会议；可用后端：${availableBackends.join('、')}`,
            validAgents,
            validBackends: availableBackends
          }
        }
        backend = src.backend
        model = src.model
        presetId = src.presetId
        sourceAgentName = src.name
        if (isThinkingLevel(src.thinking)) defaultThinking = src.thinking
      } else if (backendQuery) {
        const matchedBackend = availableBackends.find((b) => b.toLowerCase() === backendQuery.toLowerCase())
        if (!matchedBackend) {
          return {
            ok: false,
            error: `指定的后端「${backendQuery}」不可用；可用后端：${availableBackends.join('、')}`,
            validAgents,
            validBackends: availableBackends
          }
        }
        backend = matchedBackend
        if (leader && leader.backend === matchedBackend) {
          model = leader.model
          presetId = leader.presetId
        }
      } else {
        const leaderBackend = leader?.backend || parent.backend
        if (!availableBackends.includes(leaderBackend)) {
          return {
            ok: false,
            error: `宿主默认后端「${leaderBackend}」当前不可用；可用后端：${availableBackends.join('、')}`,
            validAgents,
            validBackends: availableBackends
          }
        }
        backend = leaderBackend
        model = leader?.model
        presetId = leader?.presetId
        sourceAgentName = leader?.name
        if (isThinkingLevel(leader?.thinking)) defaultThinking = leader!.thinking
      }

      let thinking: ThinkingLevel | undefined = defaultThinking
      if (m.thinking !== undefined) {
        if (!isThinkingLevel(m.thinking)) {
          return { ok: false, error: `成员「${name}」的 thinking 无效（仅支持 off/low/medium/high/max）` }
        }
        thinking = m.thinking
      }

      plans.push({
        id: newCouncilId('cmem'),
        name,
        rolePrompt,
        backend,
        ...(model ? { model } : {}),
        ...(presetId ? { presetId } : {}),
        ...(sourceAgentName ? { sourceAgentName } : {}),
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

    const runPromise = this.orchestrate(councilId).finally(() => {
      this.inFlight.delete(councilId)
      this.cancelledIds.delete(councilId)
    })
    this.inFlight.set(councilId, runPromise)
    return { ok: true, council: record }
  }

  async awaitCouncil(councilId: string, isStillActive: () => boolean): Promise<InnerCouncilRecord | null> {
    const running = this.inFlight.get(councilId)
    if (!running) {
      return isStillActive() ? (this.ports.store.get(councilId) ?? null) : null
    }
    let settled = false
    const tracked = running.then((record) => { settled = true; return record })
    while (!settled) {
      if (!isStillActive()) {
        await this.cancelCouncil(councilId)
        return null
      }
      await Promise.race([
        tracked,
        new Promise<void>((resolve) => setTimeout(resolve, this.pollIntervalMs))
      ])
    }
    return isStillActive() ? (await tracked) : null
  }

  async cancelCouncil(councilId: string): Promise<{ ok: boolean; error?: string }> {
    const existing = this.ports.store.get(councilId)
    if (!existing) return { ok: false, error: '脑内会议记录不存在' }
    if (existing.status !== 'running') return { ok: true }
    this.cancelledIds.add(councilId)
    await Promise.allSettled(
      existing.members.map(async (member) => {
        const task = this.ports.taskStore.get(member.taskId)
        if (task && (task.status === 'queued' || task.status === 'running')) {
          await this.ports.cancelTask(member.taskId)
        }
      })
    )
    if (!this.inFlight.has(councilId)) {
      const now = Date.now()
      const next: InnerCouncilRecord = {
        ...existing,
        status: 'cancelled',
        updatedAt: now,
        endedAt: now,
        members: existing.members.map((m) => ({
          ...m,
          status: m.status === 'pending' || m.status === 'running' ? 'cancelled' : m.status,
          rounds: m.rounds.map((r) => (r.status === 'running' ? { ...r, status: 'cancelled', endedAt: now } : r))
        }))
      }
      this.ports.store.upsert(next)
      this.emitUpdate(next)
    }
    return { ok: true }
  }

  private emitUpdate(council: InnerCouncilRecord): void {
    this.ports.onUpdated?.(council)
  }

  private async orchestrate(councilId: string): Promise<InnerCouncilRecord> {
    let record = this.ports.store.get(councilId)!
    const round1Deadline = Date.now() + this.roundTimeoutMs
    let timedOut = false

    // ---- 第 1 轮：并行等待全部参会者产出独立观点 ----
    for (;;) {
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
        const mappedStatus: InnerCouncilMemberRecord['status'] = task.status === 'queued'
          ? 'pending'
          : task.status === 'running'
            ? 'running'
            : task.status
        if (mappedStatus !== member.status) {
          dirty = true
          const r1 = member.rounds[0]
          const nextR1 = (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled')
            ? {
                ...r1,
                status: task.status as InnerCouncilMemberRecord['rounds'][number]['status'],
                ...(task.status === 'done' ? { response: clampForStore(task.result) ?? '' } : {}),
                ...(task.error ? { error: task.error } : {}),
                endedAt: task.endedAt ?? now
              }
            : r1
          return {
            ...member,
            status: mappedStatus,
            ...(task.error ? { error: task.error } : {}),
            rounds: [nextR1, ...member.rounds.slice(1)]
          }
        }
        return member
      })
      if (dirty) {
        record = { ...record, members: updatedMembers, updatedAt: now }
        this.ports.store.upsert(record)
        this.emitUpdate(record)
      }

      const allTerminal = record.members.every((m) => m.status === 'done' || m.status === 'failed' || m.status === 'cancelled')
      if (allTerminal || this.cancelledIds.has(councilId)) break
      if (Date.now() >= round1Deadline) {
        timedOut = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs))
    }

    if (timedOut && !this.cancelledIds.has(councilId)) {
      const now = Date.now()
      await Promise.allSettled(
        record.members
          .filter((m) => m.status === 'pending' || m.status === 'running')
          .map((m) => this.ports.cancelTask(m.taskId))
      )
      record = {
        ...record,
        updatedAt: now,
        members: record.members.map((m) => {
          if (m.status !== 'pending' && m.status !== 'running') return m
          return {
            ...m,
            status: 'failed',
            error: '脑内会议第 1 轮执行超时',
            rounds: m.rounds.map((r) => (r.round === 1 ? { ...r, status: 'failed', error: '执行超时', endedAt: now } : r))
          }
        })
      }
      this.ports.store.upsert(record)
      this.emitUpdate(record)
    }

    if (this.cancelledIds.has(councilId)) {
      const now = Date.now()
      record = {
        ...record,
        status: 'cancelled',
        updatedAt: now,
        endedAt: now,
        members: record.members.map((m) => ({
          ...m,
          status: m.status === 'pending' || m.status === 'running' ? 'cancelled' : m.status,
          rounds: m.rounds.map((r) => (r.status === 'running' ? { ...r, status: 'cancelled', endedAt: now } : r))
        }))
      }
    } else if (record.plannedRounds === 2) {
      // ---- 第 2 轮：首轮产出 >= 2 位有效观点时发起并行交叉质询 ----
      const round1Peers = record.members
        .filter((m) => m.status === 'done' && (m.rounds[0]?.response?.trim() ?? '') !== '')
        .map((m) => ({
          id: m.id,
          name: m.name,
          text: clampForFeedback(m.rounds[0]?.response) ?? ''
        }))

      if (round1Peers.length >= 2) {
        const round2Start = Date.now()
        record = {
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
        }
        this.ports.store.upsert(record)
        this.emitUpdate(record)

        const targets = record.members.filter((m) => m.rounds[1]?.status === 'running')
        await Promise.all(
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
            const endAt = Date.now()
            const cancelled = this.cancelledIds.has(councilId)
            record = {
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
                    rounds: [r1, { ...m.rounds[1], status: 'done', response: clampForStore(outcome.finalText) ?? '', endedAt: endAt }]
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
            }
            this.ports.store.upsert(record)
            this.emitUpdate(record)
          })
        )
      }
    }

    const finalAt = Date.now()
    const hasCancelled = this.cancelledIds.has(councilId)
    const hasAnySuccess = record.members.some((m) => m.rounds.some((r) => r.status === 'done' && (r.response?.trim() ?? '') !== ''))
      || record.members.some((m) => m.status === 'done')
    const finalStatus: InnerCouncilRecord['status'] = hasCancelled ? 'cancelled' : hasAnySuccess ? 'done' : 'failed'

    const team = this.ports.getAgents()
    const parentTask = this.ports.taskStore.get(record.parentTaskId)
    const leaderAgent = record.leaderAgentId ? team.find((a) => a.id === record.leaderAgentId) : undefined
    const canDispatchWorker = !!leaderAgent?.subordinates?.length && (parentTask?.backend.toLowerCase() ?? '') !== 'dsh'

    const summaryText = innerCouncilFeedback({
      councilId: record.id,
      topic: record.topic,
      plannedRounds: record.plannedRounds,
      status: finalStatus,
      canDispatchWorker,
      members: record.members.map((m) => ({
        name: m.name,
        backend: m.backend,
        status: m.status,
        round1: clampForFeedback(m.rounds[0]?.response),
        round2: clampForFeedback(m.rounds[1]?.response),
        ...(m.error ? { error: escapeProtocolLiterals(m.error) } : {})
      }))
    })

    const finalized: InnerCouncilRecord = {
      ...record,
      status: finalStatus,
      summaryText,
      updatedAt: finalAt,
      endedAt: finalAt,
      ...(finalStatus === 'failed' && !record.error ? { error: '所有参会者均未产出有效意见' } : {})
    }
    this.ports.store.upsert(finalized)
    this.emitUpdate(finalized)
    return finalized
  }
}
