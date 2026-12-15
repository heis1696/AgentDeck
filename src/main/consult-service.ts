// 新版 1v1 专项咨询（Consult 2.0）主进程协调器、倒计时确认 Broker 与持久存储（纯 Node，严禁 import electron）：
// - ConsultStore：持久化 userData/consults.json（原子写入，上限 200 条，崩溃/重启自动收口残留态）；
// - ConsultConfirmBroker：管理发起前倒计时默许确认批次（零偷跑；前端控制短倒计时与悬停暂停，主进程保底超时防失联）；
// - ConsultService：校验显式配置的 Agent.consultants、创建挂在主任务下的共享只读子单、支持同任务多轮续聊与单次中止。
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Task, ThinkingLevel, ThinkingSource } from '../shared/types'
import { resolveFamilyId } from '../shared/family'
import {
  CONSULT_PROMPT_MAX_CHARS,
  CONSULT_REASON_MAX_CHARS,
  CONSULT_RESPONSE_MAX_CHARS,
  CONSULT_STORED_CAP,
  CONSULT_STORED_RESPONSE_MAX_CHARS,
  DEFAULT_CONSULT_CONFIRM_SECONDS,
  DEFAULT_MAX_CONSULTS_PER_TASK,
  sanitizeConsultText,
  type ConsultConfirmResolution,
  type ConsultMode,
  type ConsultRecord,
  type ConsultRoundRecord,
  type PendingConsultBatch,
  type PendingConsultItem,
  type TaskConsultMeta
} from '../shared/consult'
import { escapeProtocolLiterals, type AgentLike, type ConsultCall } from './delegate'
import { waitForChildTasks } from './execution/child-wait'
import { waitTotalCapMs } from './execution/wait-policy'
import { atomicWriteJson, readJsonFile } from './persistence'
import { consultFollowUpPrompt, consultTaskPrompt, resolveConsultTargets } from './prompts/delegation'

const CONSULT_SCHEMA_VERSION = 1 as const
const DEFAULT_POLL_INTERVAL_MS = 200
const BROKER_MIN_FALLBACK_MS = 90_000
const BROKER_PAUSED_SAFETY_MS = 10 * 60 * 1000

interface PersistedConsultDoc {
  schemaVersion: number
  consults: ConsultRecord[]
}

export interface CreateConsultTaskInput {
  title: string
  prompt: string
  workdir: string
  backend: string
  agentId: string
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  parentTaskId: string
  familyId?: string
  suppressIssue: true
  trigger: 'meeting'
  unavailableReason: string
  consult: TaskConsultMeta
}

export interface ConsultServicePorts {
  readonly store: ConsultStore
  readonly taskStore: {
    get(taskId: string): Task | undefined
    list?: () => Task[]
  }
  readonly getAgents: () => AgentLike[]
  readonly createConsultTask: (input: CreateConsultTaskInput) => Task
  readonly enqueueTask: (task: Task) => void
  readonly followUpTask: (
    taskId: string,
    content: string,
    opts?: { collectFinal?: boolean; thinking?: ThinkingLevel }
  ) => Promise<{ ok: boolean; error?: string; finalText?: string }>
  readonly cancelTask: (taskId: string) => Promise<unknown>
  /** 子任务是否挂着自动重试退避（如 429 60s 退避）：重试期内的 failed 不算终局，防止误判咨询失败 */
  readonly hasPendingRetry?: (taskId: string) => boolean
  readonly supportsResume: (backendId: string) => boolean
  readonly hasUiClient?: () => boolean
  /** 可选：在 clampForStore 之前捕获并落盘咨询原始全文（沿用真实子单 Task.id + __tN，非 Git/只读兜底 userData） */
  readonly persistReportCopy?: (input: {
    sourceTaskId: string
    workdir: string
    title: string
    worker: string
    status: string
    runId?: string
    consultId: string
    round: number
    body: string
    finishedAt: number
  }) => Promise<{ copyPath?: string; copyAbsPath?: string; copyLocation?: 'repo' | 'userdata' } | null>
  readonly onUpdated?: (record: ConsultRecord) => void
  readonly onDeleted?: (consultId: string) => void
  readonly onConfirmRequest?: (batch: PendingConsultBatch) => void
  readonly onConfirmClosed?: (batchId: string) => void
  readonly onActionRecorded?: (input: {
    parentTaskId: string
    consultId: string
    childTaskId?: string
    targetAgentId: string
    to: string
    reason?: string
    prompt: string
    continueConsultId?: string
    round: number
  }) => void
  readonly pollIntervalMs?: number
  readonly roundTimeoutMs?: number
  readonly confirmFallbackMs?: number
}

export interface ConsultBatchInput {
  sourceTaskId: string
  sourceAgentId?: string
  calls: ConsultCall[]
  consultMode: ConsultMode
  confirmSeconds?: number
  maxConsultsPerTask?: number
  /** 调用方运行归属是否仍有效（确认等待或子单等待期间若父 Run 已失效，立即取消不启动新咨询） */
  isStillActive?: () => boolean
}

export interface ConsultAnswerItem {
  from: string
  text: string
  /** 未经 clampForStore/clampForFeedback 截断的完整原始答复（供统一回灌管线与 agentdeck_read_report 使用） */
  fullText?: string
  childTaskId?: string
  sourceRunId?: string
  consultId?: string
  round?: number
  skipped?: boolean
  copyPath?: string
  copyAbsPath?: string
  copyLocation?: 'repo' | 'userdata'
}

function newId(prefix: 'cns' | 'cbt' | 'cit'): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
}

function clampForFeedback(text: string | undefined, max = CONSULT_RESPONSE_MAX_CHARS): string | undefined {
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
  return trimmed.length > CONSULT_STORED_RESPONSE_MAX_CHARS
    ? `${trimmed.slice(0, CONSULT_STORED_RESPONSE_MAX_CHARS)}\n\n…（过长已截断）`
    : trimmed
}

function isValidConsultRecord(raw: unknown): raw is ConsultRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return typeof rec.id === 'string' && !!rec.id
    && typeof rec.parentTaskId === 'string' && !!rec.parentTaskId
    && typeof rec.targetAgentId === 'string' && !!rec.targetAgentId
    && typeof rec.targetAgentName === 'string'
    && Array.isArray(rec.rounds)
}

export class ConsultStore {
  private readonly file: string
  private consults: ConsultRecord[] = []

  constructor(userDataDir: string) {
    this.file = path.join(userDataDir, 'consults.json')
    this.consults = this.load()
  }

  private load(): ConsultRecord[] {
    const raw: unknown = readJsonFile(this.file, { schemaVersion: CONSULT_SCHEMA_VERSION, consults: [] })
    const items = Array.isArray(raw)
      ? raw
      : (raw && typeof raw === 'object' && Array.isArray((raw as Partial<PersistedConsultDoc>).consults))
        ? (raw as Partial<PersistedConsultDoc>).consults!
        : []
    return items.filter(isValidConsultRecord)
  }

  private save(): void {
    const doc: PersistedConsultDoc = {
      schemaVersion: CONSULT_SCHEMA_VERSION,
      consults: this.consults
    }
    atomicWriteJson(this.file, doc)
  }

  list(parentTaskId?: string): ConsultRecord[] {
    const base = parentTaskId
      ? this.consults.filter((c) => c.parentTaskId === parentTaskId)
      : this.consults
    return [...base].sort((a, b) => b.createdAt - a.createdAt)
  }

  get(consultId: string): ConsultRecord | undefined {
    return this.consults.find((c) => c.id === consultId)
  }

  upsert(record: ConsultRecord): ConsultRecord {
    const idx = this.consults.findIndex((c) => c.id === record.id)
    if (idx >= 0) this.consults[idx] = record
    else this.consults.push(record)
    if (this.consults.length > CONSULT_STORED_CAP) {
      const active = this.consults.filter((c) => c.status === 'running' || c.status === 'pending_confirm')
      const settled = this.consults
        .filter((c) => c.status !== 'running' && c.status !== 'pending_confirm')
        .sort((a, b) => a.createdAt - b.createdAt)
      const keepSettled = Math.max(0, CONSULT_STORED_CAP - active.length)
      this.consults = [...active, ...settled.slice(Math.max(0, settled.length - keepSettled))]
    }
    this.save()
    return record
  }

  deleteForTasks(taskIds: readonly string[]): string[] {
    if (!taskIds.length) return []
    const set = new Set(taskIds)
    const removed: string[] = []
    this.consults = this.consults.filter((c) => {
      if (set.has(c.parentTaskId) || (c.childTaskId && set.has(c.childTaskId))) {
        removed.push(c.id)
        return false
      }
      return true
    })
    if (removed.length) this.save()
    return removed
  }

  /** 应用重启恢复：将遗留的 pending_confirm / running 记录统一收口为 cancelled */
  recoverRunning(now = Date.now()): ConsultRecord[] {
    const touched: ConsultRecord[] = []
    for (let i = 0; i < this.consults.length; i++) {
      const rec = this.consults[i]
      if (rec.status !== 'running' && rec.status !== 'pending_confirm') continue
      const rounds = rec.rounds.map((r) => (
        r.status === 'running' || r.status === 'pending_confirm'
          ? { ...r, status: 'cancelled' as const, error: r.error ?? '应用重启导致咨询中断', endedAt: r.endedAt ?? now }
          : r
      ))
      const hasDoneRound = rounds.some((r) => r.status === 'done')
      const next: ConsultRecord = {
        ...rec,
        status: hasDoneRound ? 'done' : 'cancelled',
        error: hasDoneRound ? rec.error : (rec.error ?? '应用重启导致咨询中断'),
        rounds,
        updatedAt: now,
        endedAt: rec.endedAt ?? now
      }
      this.consults[i] = next
      touched.push(next)
    }
    if (touched.length) this.save()
    return touched
  }
}

interface PendingBatchEntry {
  batch: PendingConsultBatch
  resolve: (res: ConsultConfirmResolution) => void
  timer: ReturnType<typeof setTimeout> | null
  paused: boolean
  settled: boolean
  fallbackMs: number
}

/** 咨询发起前倒计时确认 Broker（零偷跑）：
 *  前端持有短倒计时与悬停暂停体验；主进程仅保留长兜底计时器防止窗口失联导致永久挂起。 */
export class ConsultConfirmBroker {
  private readonly pending = new Map<string, PendingBatchEntry>()
  private readonly onRequest?: (batch: PendingConsultBatch) => void
  private readonly onClosed?: (batchId: string) => void
  private readonly hasUiClient: () => boolean
  private readonly fallbackMsOverride?: number

  constructor(opts: {
    hasUiClient?: () => boolean
    onRequest?: (batch: PendingConsultBatch) => void
    onClosed?: (batchId: string) => void
    fallbackMs?: number
  }) {
    this.hasUiClient = opts.hasUiClient ?? (() => false)
    this.onRequest = opts.onRequest
    this.onClosed = opts.onClosed
    this.fallbackMsOverride = opts.fallbackMs
  }

  listPending(): PendingConsultBatch[] {
    return [...this.pending.values()].map((e) => e.batch)
  }

  requestBatch(batch: PendingConsultBatch): Promise<ConsultConfirmResolution> {
    if (!this.hasUiClient() || !this.onRequest) {
      return Promise.resolve({
        batchId: batch.batchId,
        approvedItemIds: batch.items.map((i) => i.itemId),
        rejectedItemIds: [],
        reason: 'timeout'
      })
    }
    const fallbackMs = this.fallbackMsOverride ?? Math.max(batch.timeoutMs + 60_000, BROKER_MIN_FALLBACK_MS)
    return new Promise<ConsultConfirmResolution>((resolve) => {
      const entry: PendingBatchEntry = {
        batch,
        resolve,
        timer: null,
        paused: false,
        settled: false,
        fallbackMs
      }
      const arm = (ms: number) => {
        if (entry.timer) clearTimeout(entry.timer)
        entry.timer = setTimeout(() => {
          this.settle(batch.batchId, {
            batchId: batch.batchId,
            approvedItemIds: batch.items.map((i) => i.itemId),
            rejectedItemIds: [],
            reason: 'timeout'
          })
        }, ms)
      }
      this.pending.set(batch.batchId, entry)
      arm(fallbackMs)
      try {
        this.onRequest?.(batch)
      } catch {
        this.settle(batch.batchId, {
          batchId: batch.batchId,
          approvedItemIds: batch.items.map((i) => i.itemId),
          rejectedItemIds: [],
          reason: 'timeout'
        })
      }
    })
  }

  setPaused(batchId: string, paused: boolean): boolean {
    const entry = this.pending.get(batchId)
    if (!entry || entry.settled) return false
    entry.paused = paused
    if (entry.timer) clearTimeout(entry.timer)
    const nextMs = paused ? BROKER_PAUSED_SAFETY_MS : entry.fallbackMs
    entry.timer = setTimeout(() => {
      this.settle(batchId, {
        batchId,
        approvedItemIds: entry.batch.items.map((i) => i.itemId),
        rejectedItemIds: [],
        reason: 'timeout'
      })
    }, nextMs)
    return true
  }

  resolveBatch(resolution: ConsultConfirmResolution): boolean {
    const entry = this.pending.get(resolution.batchId)
    if (!entry || entry.settled) return false
    const validIds = new Set(entry.batch.items.map((i) => i.itemId))
    const approvedSet = new Set(resolution.approvedItemIds.filter((id) => validIds.has(id)))
    const approvedItemIds = entry.batch.items.map((i) => i.itemId).filter((id) => approvedSet.has(id))
    const rejectedItemIds = entry.batch.items.map((i) => i.itemId).filter((id) => !approvedSet.has(id))
    this.settle(resolution.batchId, {
      batchId: resolution.batchId,
      approvedItemIds,
      rejectedItemIds,
      reason: resolution.reason ?? (approvedItemIds.length === 0 ? 'reject_all' : 'manual')
    })
    return true
  }

  /** 取消某主任务下全部待确认批次（主任务被用户停止时调用） */
  cancelForParent(parentTaskId: string): void {
    for (const [batchId, entry] of [...this.pending.entries()]) {
      if (entry.batch.parentTaskId !== parentTaskId) continue
      this.settle(batchId, {
        batchId,
        approvedItemIds: [],
        rejectedItemIds: entry.batch.items.map((i) => i.itemId),
        reason: 'reject_all'
      })
    }
  }

  /** 在待确认阶段取消单条咨询项（若整批仅此一项则直接结束该批次） */
  cancelConsultItem(consultId: string): boolean {
    for (const [batchId, entry] of [...this.pending.entries()]) {
      const hit = entry.batch.items.find((i) => i.consultId === consultId)
      if (!hit) continue
      if (entry.batch.items.length === 1) {
        this.settle(batchId, {
          batchId,
          approvedItemIds: [],
          rejectedItemIds: [hit.itemId],
          reason: 'reject_all'
        })
        return true
      }
      // 多项批次内只移除该项并重新广播剩余项
      entry.batch = {
        ...entry.batch,
        items: entry.batch.items.filter((i) => i.consultId !== consultId)
      }
      this.onRequest?.(entry.batch)
      return true
    }
    return false
  }

  shutdown(): void {
    for (const [batchId, entry] of [...this.pending.entries()]) {
      this.settle(batchId, {
        batchId,
        approvedItemIds: [],
        rejectedItemIds: entry.batch.items.map((i) => i.itemId),
        reason: 'reject_all'
      })
    }
  }

  private settle(batchId: string, resolution: ConsultConfirmResolution): void {
    const entry = this.pending.get(batchId)
    if (!entry || entry.settled) return
    entry.settled = true
    if (entry.timer) clearTimeout(entry.timer)
    this.pending.delete(batchId)
    try {
      this.onClosed?.(batchId)
    } catch {}
    entry.resolve(resolution)
  }
}

export class ConsultService {
  private readonly ports: ConsultServicePorts
  private readonly broker: ConsultConfirmBroker
  private readonly cancelledConsults = new Set<string>()
  private readonly deletedConsults = new Set<string>()
  private readonly pollIntervalMs: number
  private readonly roundTimeoutMs?: number

  constructor(ports: ConsultServicePorts) {
    this.ports = ports
    this.pollIntervalMs = Math.max(10, ports.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    this.roundTimeoutMs = ports.roundTimeoutMs !== undefined ? Math.max(1000, ports.roundTimeoutMs) : undefined
    this.broker = new ConsultConfirmBroker({
      hasUiClient: ports.hasUiClient,
      onRequest: ports.onConfirmRequest,
      onClosed: ports.onConfirmClosed,
      fallbackMs: ports.confirmFallbackMs
    })
  }

  recover(): ConsultRecord[] {
    const touched = this.ports.store.recoverRunning()
    for (const rec of touched) this.ports.onUpdated?.(rec)
    return touched
  }

  list(parentTaskId?: string): ConsultRecord[] {
    return this.ports.store.list(parentTaskId)
  }

  get(consultId: string): ConsultRecord | undefined {
    return this.ports.store.get(consultId)
  }

  listPendingBatches(): PendingConsultBatch[] {
    return this.broker.listPending()
  }

  /** 统计本主任务已执行的咨询轮次（不含被跳过/确认取消的轮次，用于预算控制） */
  usedRoundsForParent(parentTaskId: string): number {
    let count = 0
    for (const rec of this.ports.store.list(parentTaskId)) {
      for (const r of rec.rounds) {
        if (r.status === 'running' || r.status === 'done' || r.status === 'failed') count++
      }
    }
    return count
  }

  /** 供 agentdeck_context 暴露本任务已有、可续聊的咨询清单 */
  listActiveForParent(parentTaskId: string): Array<{
    consultId: string
    targetName: string
    targetBackend: string
    status: ConsultRecord['status']
    rounds: number
    canContinue: boolean
  }> {
    return this.ports.store.list(parentTaskId)
      .filter((c) => c.status === 'done' || c.status === 'running')
      .map((c) => ({
        consultId: c.id,
        targetName: c.targetAgentName,
        targetBackend: c.targetBackend,
        status: c.status,
        rounds: c.rounds.length,
        canContinue: c.status === 'done'
      }))
  }

  resolveConfirmBatch(resolution: ConsultConfirmResolution): boolean {
    return this.broker.resolveBatch(resolution)
  }

  setConfirmPaused(batchId: string, paused: boolean): boolean {
    return this.broker.setPaused(batchId, paused)
  }

  async cancelConsult(consultId: string): Promise<{ ok: boolean; error?: string }> {
    const rec = this.ports.store.get(consultId)
    if (!rec) return { ok: false, error: '未找到对应的咨询记录' }
    if (rec.status !== 'running' && rec.status !== 'pending_confirm') {
      return { ok: true }
    }
    this.cancelledConsults.add(consultId)
    this.broker.cancelConsultItem(consultId)
    if (rec.childTaskId) {
      await this.ports.cancelTask(rec.childTaskId).catch(() => {})
    }
    const latest = this.ports.store.get(consultId) ?? rec
    const now = Date.now()
    const rounds = latest.rounds.map((r) => (
      r.status === 'running' || r.status === 'pending_confirm'
        ? { ...r, status: 'cancelled' as const, error: '用户中止了本次咨询', endedAt: now }
        : r
    ))
    const hasDone = rounds.some((r) => r.status === 'done')
    const updated: ConsultRecord = {
      ...latest,
      status: hasDone ? 'done' : 'cancelled',
      error: hasDone ? latest.error : '用户中止了本次咨询',
      rounds,
      updatedAt: now,
      endedAt: now
    }
    this.saveAndEmit(updated)
    return { ok: true }
  }

  async cancelForParent(parentTaskId: string): Promise<void> {
    this.broker.cancelForParent(parentTaskId)
    const active = this.ports.store
      .list(parentTaskId)
      .filter((c) => c.status === 'running' || c.status === 'pending_confirm')
    await Promise.allSettled(active.map((c) => this.cancelConsult(c.id)))
  }

  deleteForTasks(taskIds: readonly string[]): string[] {
    if (!taskIds.length) return []
    const set = new Set(taskIds)
    const matching = this.ports.store.list().filter((c) => set.has(c.parentTaskId) || (c.childTaskId && set.has(c.childTaskId)))
    for (const rec of matching) {
      this.deletedConsults.add(rec.id)
      this.cancelledConsults.add(rec.id)
      this.broker.cancelConsultItem(rec.id)
      if (rec.childTaskId) {
        const child = this.ports.taskStore.get(rec.childTaskId)
        if (child && (child.status === 'queued' || child.status === 'running')) {
          void this.ports.cancelTask(rec.childTaskId).catch(() => {})
        }
      }
    }
    const removed = this.ports.store.deleteForTasks(taskIds)
    for (const id of removed) {
      this.deletedConsults.add(id)
      this.cancelledConsults.add(id)
      this.ports.onDeleted?.(id)
    }
    if (this.deletedConsults.size > CONSULT_STORED_CAP * 4) {
      const keep = [...this.deletedConsults].slice(-CONSULT_STORED_CAP * 2)
      this.deletedConsults.clear()
      for (const id of keep) this.deletedConsults.add(id)
    }
    return removed
  }

  shutdown(): void {
    this.broker.shutdown()
  }

  /** 执行同回合的一个咨询批次（支持批量合并倒计时确认 + 并发执行 + 同任务续聊） */
  async executeBatch(input: ConsultBatchInput): Promise<ConsultAnswerItem[]> {
    const parent = this.ports.taskStore.get(input.sourceTaskId)
    if (!parent) return []
    const agents = this.ports.getAgents()
    const sourceAgent = input.sourceAgentId ? agents.find((a) => a.id === input.sourceAgentId) : undefined
    const sourceName = sourceAgent?.name ?? '领队'
    const allowedPeers = resolveConsultTargets(sourceAgent, agents, { explicitOnly: true })

    const maxLimit = Math.max(0, input.maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK)
    const usedRounds = this.usedRoundsForParent(input.sourceTaskId)
    let remainingBudget = Math.max(0, maxLimit - usedRounds)

    const immediateReplies: ConsultAnswerItem[] = []
    interface PlannedItem {
      itemId: string
      call: ConsultCall
      target: AgentLike
      record: ConsultRecord
      roundNumber: number
      isContinue: boolean
      sanitizedPrompt: string
      sanitizedReason?: string
    }
    const planned: PlannedItem[] = []

    const familyId = parent.familyId
      ?? (this.ports.taskStore.list ? resolveFamilyId(parent, new Map(this.ports.taskStore.list().map((t) => [t.id, t]))) : undefined)

    for (const call of input.calls) {
      const target = this.matchTarget(call.to, allowedPeers)
      if (!target) {
        immediateReplies.push({
          from: call.to,
          text: allowedPeers.length
            ? `未在当前 Agent 的「可咨询专员」配置中找到「${call.to}」（可选：${allowedPeers.map((p) => p.name).join('、')}）。`
            : `当前 Agent 未配置可咨询专员，无法向「${call.to}」发起咨询。`,
          skipped: true
        })
        continue
      }
      if (remainingBudget <= 0) {
        immediateReplies.push({
          from: target.name,
          text: `本任务咨询次数已达上限（${maxLimit} 次），请基于已有信息自行决策。`,
          skipped: true
        })
        continue
      }

      const sanitizedPrompt = sanitizeConsultText(call.prompt, CONSULT_PROMPT_MAX_CHARS)
      const sanitizedReason = call.reason ? sanitizeConsultText(call.reason, CONSULT_REASON_MAX_CHARS, true) : undefined
      if (!sanitizedPrompt) continue

      let existing: ConsultRecord | undefined
      if (call.consultId) {
        const found = this.ports.store.get(call.consultId)
        if (found && found.parentTaskId === parent.id && found.targetAgentId === target.id && found.status !== 'running' && found.status !== 'pending_confirm') {
          existing = found
        }
      }

      const now = Date.now()
      const initialRoundStatus = input.consultMode === 'confirm' ? 'pending_confirm' : 'running'
      let record: ConsultRecord
      let roundNumber: number
      if (existing) {
        roundNumber = existing.rounds.length + 1
        const newRound: ConsultRoundRecord = {
          round: roundNumber,
          question: sanitizedPrompt,
          ...(sanitizedReason ? { reason: sanitizedReason } : {}),
          status: initialRoundStatus,
          startedAt: now
        }
        record = {
          ...existing,
          ...(sanitizedReason ? { reason: sanitizedReason } : {}),
          status: initialRoundStatus,
          rounds: [...existing.rounds, newRound],
          updatedAt: now,
          endedAt: undefined,
          error: undefined
        }
      } else {
        roundNumber = 1
        const firstRound: ConsultRoundRecord = {
          round: 1,
          question: sanitizedPrompt,
          ...(sanitizedReason ? { reason: sanitizedReason } : {}),
          status: initialRoundStatus,
          startedAt: now
        }
        record = {
          id: newId('cns'),
          parentTaskId: parent.id,
          ...(familyId ? { familyId } : {}),
          ...(sourceAgent ? { sourceAgentId: sourceAgent.id } : {}),
          sourceAgentName: sourceName,
          targetAgentId: target.id,
          targetAgentName: target.name,
          targetBackend: target.backend,
          ...(target.model ? { targetModel: target.model } : {}),
          targetColor: (target as { color?: string }).color || '#0ea5e9',
          ...(sanitizedReason ? { reason: sanitizedReason } : {}),
          status: initialRoundStatus,
          rounds: [firstRound],
          createdAt: now,
          updatedAt: now
        }
      }

      this.cancelledConsults.delete(record.id)
      this.saveAndEmit(record)
      this.ports.onActionRecorded?.({
        parentTaskId: parent.id,
        consultId: record.id,
        childTaskId: record.childTaskId,
        targetAgentId: target.id,
        to: target.name,
        ...(sanitizedReason ? { reason: sanitizedReason } : {}),
        prompt: sanitizedPrompt,
        ...(existing ? { continueConsultId: existing.id } : {}),
        round: roundNumber
      })

      remainingBudget--
      planned.push({
        itemId: newId('cit'),
        call,
        target,
        record,
        roundNumber,
        isContinue: Boolean(existing),
        sanitizedPrompt,
        sanitizedReason
      })
    }

    if (!planned.length) return immediateReplies

    let approvedIds = new Set(planned.map((p) => p.itemId))
    if (input.consultMode === 'confirm') {
      const confirmMs = Math.max(2, input.confirmSeconds ?? DEFAULT_CONSULT_CONFIRM_SECONDS) * 1000
      const batch: PendingConsultBatch = {
        batchId: newId('cbt'),
        parentTaskId: parent.id,
        parentTaskTitle: parent.title,
        sourceAgentName: sourceName,
        timeoutMs: confirmMs,
        createdAt: Date.now(),
        items: planned.map((p): PendingConsultItem => ({
          itemId: p.itemId,
          consultId: p.record.id,
          targetAgentId: p.target.id,
          targetName: p.target.name,
          targetBackend: p.target.backend,
          ...(p.target.model ? { targetModel: p.target.model } : {}),
          targetColor: p.record.targetColor,
          ...(p.sanitizedReason ? { reason: p.sanitizedReason } : {}),
          prompt: p.sanitizedPrompt,
          ...(p.isContinue ? { continueConsultId: p.record.id } : {}),
          round: p.roundNumber
        }))
      }
      const resolution = await this.broker.requestBatch(batch)
      approvedIds = new Set(resolution.approvedItemIds)
      if (input.isStillActive && !input.isStillActive()) {
        const now = Date.now()
        for (const item of planned) {
          this.cancelledConsults.add(item.record.id)
          const latest = this.ports.store.get(item.record.id) ?? item.record
          const rounds = latest.rounds.map((r) => (
            r.round === item.roundNumber ? { ...r, status: 'cancelled' as const, endedAt: now } : r
          ))
          const hasDone = rounds.some((r) => r.status === 'done')
          this.saveAndEmit({
            ...latest,
            status: hasDone ? 'done' : 'cancelled',
            rounds,
            updatedAt: now,
            endedAt: now
          })
        }
        return []
      }
    }

    const rejectedAnswers: ConsultAnswerItem[] = []
    const toRun: PlannedItem[] = []
    for (const item of planned) {
      if (this.cancelledConsults.has(item.record.id) || this.deletedConsults.has(item.record.id) || !approvedIds.has(item.itemId)) {
        const skippedByCancel = this.cancelledConsults.has(item.record.id) || this.deletedConsults.has(item.record.id)
        const latest = this.ports.store.get(item.record.id) ?? item.record
        const now = Date.now()
        const rounds = latest.rounds.map((r) => (
          r.round === item.roundNumber
            ? { ...r, status: skippedByCancel ? ('cancelled' as const) : ('rejected' as const), endedAt: now }
            : r
        ))
        const hasDone = rounds.some((r) => r.status === 'done')
        this.saveAndEmit({
          ...latest,
          status: hasDone ? 'done' : (skippedByCancel ? 'cancelled' : 'rejected'),
          rounds,
          updatedAt: now,
          endedAt: now
        })
        rejectedAnswers.push({
          from: item.target.name,
          consultId: item.record.id,
          round: item.roundNumber,
          skipped: true,
          text: skippedByCancel
            ? '用户中止了本次咨询，请基于现有信息自行推进。'
            : '用户跳过了本次咨询，请基于现有信息自行推进。'
        })
      } else {
        toRun.push(item)
      }
    }

    const executedAnswers = await Promise.all(
      toRun.map((item) => this.runSingleConsult(parent, sourceName, item, input.isStillActive))
    )

    return [...immediateReplies, ...rejectedAnswers, ...executedAnswers]
  }

  private async runSingleConsult(
    parent: Task,
    sourceName: string,
    item: {
      call: ConsultCall
      target: AgentLike
      record: ConsultRecord
      roundNumber: number
      isContinue: boolean
      sanitizedPrompt: string
      sanitizedReason?: string
    },
    isStillActive?: () => boolean
  ): Promise<ConsultAnswerItem> {
    const consultId = item.record.id
    if (this.cancelledConsults.has(consultId) || this.deletedConsults.has(consultId) || (isStillActive && !isStillActive())) {
      return {
        from: item.target.name,
        consultId,
        round: item.roundNumber,
        skipped: true,
        text: '用户中止了本次咨询，请基于现有信息自行推进。'
      }
    }
    const now = Date.now()
    let rec = this.ports.store.get(consultId) ?? item.record
    rec = this.saveAndEmit({
      ...rec,
      status: 'running',
      rounds: rec.rounds.map((r) => (
        r.round === item.roundNumber ? { ...r, status: 'running', startedAt: now } : r
      )),
      updatedAt: now
    })

    const canFollowUpExisting = item.isContinue
      && Boolean(rec.childTaskId)
      && this.ports.supportsResume(item.target.backend)
      && Boolean(this.ports.taskStore.get(rec.childTaskId!)?.sessionId)

    try {
      let answerText: string | undefined
      let sourceRunId: string | undefined
      if (canFollowUpExisting && rec.childTaskId) {
        const res = await this.ports.followUpTask(
          rec.childTaskId,
          consultFollowUpPrompt(sourceName, item.sanitizedPrompt, item.roundNumber),
          { collectFinal: true, ...(item.call.thinking ? { thinking: item.call.thinking } : {}) }
        )
        if (this.cancelledConsults.has(consultId) || this.deletedConsults.has(consultId) || (isStillActive && !isStillActive())) {
          return {
            from: item.target.name,
            consultId,
            round: item.roundNumber,
            skipped: true,
            text: '用户中止了本次咨询，请基于现有信息自行推进。'
          }
        }
        if (!res.ok) throw new Error(res.error || '咨询续聊执行失败')
        sourceRunId = this.ports.taskStore.get(rec.childTaskId)?.runId
        answerText = res.finalText?.trim() || '（对方未返回文字意见）'
      } else {
        const prevSummary = item.isContinue ? this.buildPreviousSummary(rec) : undefined
        const childTask = this.ports.createConsultTask({
          title: `咨询 · ${item.target.name}${item.sanitizedReason ? `：${item.sanitizedReason.slice(0, 28)}` : ''}`,
          prompt: consultTaskPrompt(sourceName, item.sanitizedPrompt, {
            reason: item.sanitizedReason,
            previousSummary: prevSummary
          }),
          workdir: parent.workdir,
          backend: item.target.backend,
          agentId: item.target.id,
          ...(item.call.thinking ? {
            thinking: item.call.thinking,
            thinkingSource: 'delegate' as ThinkingSource,
            thinkingReason: `咨询「${item.target.name}」显式指定思考强度`
          } : {}),
          parentTaskId: parent.id,
          ...(rec.familyId ? { familyId: rec.familyId } : {}),
          suppressIssue: true,
          trigger: 'meeting',
          unavailableReason: '专项咨询只读共享主工作区，不建 worktree',
          consult: {
            consultId,
            targetAgentId: item.target.id,
            targetName: item.target.name,
            ...(item.sanitizedReason ? { reason: item.sanitizedReason } : {})
          }
        })
        rec = this.saveAndEmit({
          ...(this.ports.store.get(consultId) ?? rec),
          childTaskId: childTask.id,
          updatedAt: Date.now()
        })
        this.ports.enqueueTask(childTask)
        const terminal = await this.waitForChildTerminal(childTask.id, consultId, isStillActive)
        if (this.cancelledConsults.has(consultId) || this.deletedConsults.has(consultId) || terminal?.status === 'cancelled' || (isStillActive && !isStillActive())) {
          return {
            from: item.target.name,
            consultId,
            round: item.roundNumber,
            skipped: true,
            text: '用户中止了本次咨询，请基于现有信息自行推进。'
          }
        }
        if (!terminal) throw new Error('咨询子任务超时或已消失')
        if (terminal.status === 'failed') throw new Error(terminal.error || '咨询子任务执行失败')
        sourceRunId = terminal.runId
        answerText = terminal.result?.trim() || '（对方未返回文字意见）'
      }

      // 在 clampForStore（24k UI 存储界限）与 clampForFeedback 之前先捕获原始全文并无损落盘
      const rawFullText = answerText
      const finishedAt = Date.now()
      let copyInfo: { copyPath?: string; copyAbsPath?: string; copyLocation?: 'repo' | 'userdata' } | null = null
      if (this.ports.persistReportCopy && rec.childTaskId && rawFullText.trim()) {
        copyInfo = await this.ports.persistReportCopy({
          sourceTaskId: rec.childTaskId,
          workdir: parent.workdir,
          title: `咨询 · ${item.target.name}${item.sanitizedReason ? `：${item.sanitizedReason}` : ''}`,
          worker: item.target.name,
          status: 'done',
          ...(sourceRunId ? { runId: sourceRunId } : {}),
          consultId,
          round: item.roundNumber,
          body: rawFullText,
          finishedAt
        }).catch(() => null)
      }

      const storedAnswer = clampForStore(rawFullText)
      const latest = this.ports.store.get(consultId) ?? rec
      this.saveAndEmit({
        ...latest,
        status: 'done',
        rounds: latest.rounds.map((r) => (
          r.round === item.roundNumber
            ? { ...r, status: 'done', answer: storedAnswer, endedAt: finishedAt }
            : r
        )),
        updatedAt: finishedAt,
        endedAt: finishedAt,
        error: undefined
      })

      return {
        from: item.target.name,
        consultId,
        round: item.roundNumber,
        ...(rec.childTaskId ? { childTaskId: rec.childTaskId } : {}),
        ...(sourceRunId ? { sourceRunId } : {}),
        text: clampForFeedback(rawFullText) ?? '（对方未返回文字意见）',
        fullText: rawFullText,
        ...(copyInfo?.copyPath ? { copyPath: copyInfo.copyPath } : {}),
        ...(copyInfo?.copyAbsPath ? { copyAbsPath: copyInfo.copyAbsPath } : {}),
        ...(copyInfo?.copyLocation ? { copyLocation: copyInfo.copyLocation } : {})
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (this.cancelledConsults.has(consultId) || this.deletedConsults.has(consultId) || (isStillActive && !isStillActive())) {
        return {
          from: item.target.name,
          consultId,
          round: item.roundNumber,
          skipped: true,
          text: '用户中止了本次咨询，请基于现有信息自行推进。'
        }
      }
      const failedAt = Date.now()
      const latest = this.ports.store.get(consultId) ?? rec
      const hasDone = latest.rounds.some((r) => r.round !== item.roundNumber && r.status === 'done')
      this.saveAndEmit({
        ...latest,
        status: hasDone ? 'done' : 'failed',
        error: hasDone ? latest.error : msg,
        rounds: latest.rounds.map((r) => (
          r.round === item.roundNumber
            ? { ...r, status: 'failed', error: msg, endedAt: failedAt }
            : r
        )),
        updatedAt: failedAt,
        endedAt: failedAt
      })
      return {
        from: item.target.name,
        consultId,
        round: item.roundNumber,
        skipped: true,
        text: `咨询失败：${escapeProtocolLiterals(msg)}`
      }
    }
  }

  private isChildSettled(task: Task): boolean {
    if (task.status === 'done' || task.status === 'cancelled') return true
    if (task.status === 'failed') return !(this.ports.hasPendingRetry?.(task.id) ?? false)
    return false
  }

  private async waitForChildTerminal(childTaskId: string, consultId: string, isStillActive?: () => boolean): Promise<Task | null> {
    const exit = await waitForChildTasks({
      ids: () => [childTaskId],
      get: (id) => this.ports.taskStore.get(id),
      isSettled: (task) => this.isChildSettled(task),
      active: () => !this.cancelledConsults.has(consultId) && !this.deletedConsults.has(consultId) && (!isStillActive || isStillActive())
    }, {
      pollMs: this.pollIntervalMs,
      totalCapMs: this.roundTimeoutMs ?? waitTotalCapMs()
    })
    if (exit === 'capped') {
      await this.ports.cancelTask(childTaskId).catch(() => {})
      return null
    }
    if (exit === 'inactive' && isStillActive && !isStillActive()) {
      await this.ports.cancelTask(childTaskId).catch(() => {})
    }
    return this.ports.taskStore.get(childTaskId) ?? null
  }

  private buildPreviousSummary(rec: ConsultRecord): string | undefined {
    const doneRounds = rec.rounds.filter((r) => r.status === 'done')
    if (!doneRounds.length) return undefined
    return doneRounds.slice(-2).map((r) => {
      const q = r.question.length > 400 ? `${r.question.slice(0, 400)}…` : r.question
      const a = (r.answer ?? '').length > 900 ? `${(r.answer ?? '').slice(0, 900)}…` : (r.answer ?? '（无）')
      return `第 ${r.round} 轮提问：${q}\n第 ${r.round} 轮意见：${a}`
    }).join('\n\n')
  }

  private matchTarget(query: string, peers: AgentLike[]): AgentLike | undefined {
    const q = query.trim().toLowerCase()
    if (!q) return undefined
    const exactId = peers.find((p) => p.id.toLowerCase() === q)
    if (exactId) return exactId
    const exactName = peers.find((p) => p.name.toLowerCase() === q)
    if (exactName) return exactName
    const byBackend = peers.filter((p) => p.backend.toLowerCase() === q)
    if (byBackend.length === 1) return byBackend[0]
    return undefined
  }

  private saveAndEmit(record: ConsultRecord): ConsultRecord {
    if (this.deletedConsults.has(record.id)) return record
    const saved = this.ports.store.upsert(record)
    this.ports.onUpdated?.(saved)
    return saved
  }
}
