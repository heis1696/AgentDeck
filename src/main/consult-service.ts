// 新版 1v1 专项咨询（Consult 2.0）主进程协调器、倒计时确认 Broker 与持久存储（纯 Node，严禁 import electron）：
// - ConsultStore：持久化 userData/consults.json（原子写入，上限 200 条，崩溃/重启自动收口残留态）；
// - ConsultConfirmBroker：管理发起前倒计时默许确认批次（零偷跑；前端控制短倒计时与悬停暂停，主进程保底超时防失联）；
// - ConsultService：校验显式配置的 Agent.consultants、创建挂在主任务下的共享只读子单、支持同任务多轮续聊与单次中止。
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Task, TaskEvent, ThinkingLevel, ThinkingSource } from '../shared/types'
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
import { atomicWriteJson, readJsonFile } from './persistence'
import { consultFollowUpPrompt, consultTaskPrompt, resolveConsultTargets } from './prompts/delegation'
import { waitForChildPromise, waitForChildTasks, type ChildWaitExit } from './execution/child-wait'
import { waitTotalCapMs } from './execution/wait-policy'
import type { MonitorClock, MonitorManager, MonitorSnapshot } from './execution/monitor'
import { projectMonitorSnapshotToEvent } from './execution/monitor-events'

const CONSULT_SCHEMA_VERSION = 1 as const
const DEFAULT_POLL_INTERVAL_MS = 200
// 用户确认交互倒计时与悬停暂停保底（docs/plan/unified-monitor.md §6：属用户交互时限，
// 与运行中咨询子单的统一等待总上限 waitTotalCapMs 分离，不套「活着就一直等」）。
const BROKER_MIN_FALLBACK_MS = 90_000
const BROKER_PAUSED_SAFETY_MS = 10 * 60 * 1000

function formatCapLabel(capMs: number): string {
  return capMs < 120_000 ? `${Math.max(1, Math.round(capMs / 1000))} 秒` : `${Math.round(capMs / 60_000)} 分钟`
}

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
  /** 可选显式总上限覆盖（测试/调参用）；缺省走统一等待总上限 waitTotalCapMs()，不再写死 10 分钟 */
  readonly roundTimeoutMs?: number
  readonly confirmFallbackMs?: number
  readonly monitorManager?: MonitorManager
  readonly clock?: MonitorClock
  readonly emitMonitorEvent?: (taskId: string, event: Omit<TaskEvent, 'seq'>, expectedRunId?: string) => void
}

export interface ConsultBatchInput {
  sourceTaskId: string
  sourceRunId?: string
  sourceOwnerToken?: string
  sourceAgentId?: string
  isCallerActive?: () => boolean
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
  parentRunId?: string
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

  requestBatch(batch: PendingConsultBatch, parentRunId?: string): Promise<ConsultConfirmResolution> {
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
        ...(parentRunId ? { parentRunId } : {}),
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

  /** 取消指定待确认批次（调用方运行失活 / 外部主动撤回时立即释放等待并关闭确认栏） */
  cancelBatch(batchId: string): boolean {
    const entry = this.pending.get(batchId)
    if (!entry || entry.settled) return false
    this.settle(batchId, {
      batchId,
      approvedItemIds: [],
      rejectedItemIds: entry.batch.items.map((i) => i.itemId),
      reason: 'reject_all'
    })
    return true
  }

  /** 取消某主任务下全部待确认批次（提供 parentRunId 时严格相等匹配，未绑定记录绝不误伤；省略时为显式全量取消） */
  cancelForParent(parentTaskId: string, parentRunId?: string): void {
    for (const [batchId, entry] of [...this.pending.entries()]) {
      if (entry.batch.parentTaskId !== parentTaskId) continue
      if (parentRunId !== undefined && entry.parentRunId !== parentRunId) continue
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
  private readonly consultSourceRun = new Map<string, string>()
  private readonly activeWaitAborts = new Map<string, Set<AbortController>>()
  private readonly pollIntervalMs: number
  private readonly roundTimeoutMsOverride?: number
  private disposed = false

  constructor(ports: ConsultServicePorts) {
    this.ports = ports
    this.pollIntervalMs = Math.max(10, ports.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    this.roundTimeoutMsOverride = ports.roundTimeoutMs !== undefined && Number.isFinite(ports.roundTimeoutMs) && ports.roundTimeoutMs > 0
      ? Math.max(1, ports.roundTimeoutMs)
      : undefined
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

  /** 供 agentdeck_context 暴露本任务已有、可续聊的咨询清单（触顶后仍在跑的子任务不标为可立即续聊） */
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
      .map((c) => {
        const childTask = c.childTaskId ? this.ports.taskStore.get(c.childTaskId) : undefined
        const childStillLive = !!childTask && !this.isConsultChildSettled(childTask)
        return {
          consultId: c.id,
          targetName: c.targetAgentName,
          targetBackend: c.targetBackend,
          status: c.status,
          rounds: c.rounds.length,
          canContinue: c.status === 'done' && !childStillLive
        }
      })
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
    this.abortConsultWaits(consultId)
    this.broker.cancelConsultItem(consultId)
    if (rec.childTaskId) {
      await this.ports.cancelTask(rec.childTaskId).catch(() => {})
    }
    const latest = this.ports.store.get(consultId)
    if (!latest || this.deletedConsults.has(consultId) || (latest.status !== 'running' && latest.status !== 'pending_confirm')) {
      return { ok: true }
    }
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

  async cancelForParent(parentTaskId: string, parentRunId?: string): Promise<void> {
    this.broker.cancelForParent(parentTaskId, parentRunId)
    const active = this.ports.store
      .list(parentTaskId)
      .filter((c) => {
        if (c.status !== 'running' && c.status !== 'pending_confirm') return false
        // I12：传入明确 parentRunId 时严格相等，查不到归属（未绑定）绝不视作属于当前运行
        if (parentRunId !== undefined && this.consultSourceRun.get(c.id) !== parentRunId) return false
        return true
      })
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
      this.consultSourceRun.delete(id)
      this.abortConsultWaits(id)
      this.broker.cancelConsultItem(id)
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
    this.disposed = true
    this.broker.shutdown()
    for (const controllers of this.activeWaitAborts.values()) {
      for (const controller of controllers) controller.abort()
    }
    this.activeWaitAborts.clear()
  }

  /** 执行同回合的一个咨询批次（支持批量合并倒计时确认 + 并发执行 + 同任务续聊） */
  async executeBatch(input: ConsultBatchInput): Promise<ConsultAnswerItem[]> {
    const checkCallerActive = input.isCallerActive || input.isStillActive
      ? () => (input.isCallerActive ? input.isCallerActive() : true) && (input.isStillActive ? input.isStillActive() : true)
      : undefined
    if (this.disposed || (checkCallerActive && !checkCallerActive())) return []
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
        if (found && found.parentTaskId === parent.id && found.targetAgentId === target.id) {
          const prevChild = found.childTaskId ? this.ports.taskStore.get(found.childTaskId) : undefined
          const childStillLive = !!prevChild && !this.isConsultChildSettled(prevChild)
          if (found.status === 'running' || found.status === 'pending_confirm' || childStillLive) {
            // M2 受理闸：子任务仍在途（含上轮触顶未取消）时直接拒接续聊，不追加轮次、不消耗预算、不覆盖来源运行绑定
            immediateReplies.push({
              from: target.name,
              consultId: found.id,
              text: childStillLive
                ? `咨询（${found.id}）的上一轮专员子任务（${found.childTaskId}）仍在运行中，暂不可续聊；请等待其结束或新开一条咨询。`
                : `咨询（${found.id}）正在进行中，暂不可并发续聊；请等待本轮结束。`,
              skipped: true
            })
            continue
          }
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
      if (input.sourceRunId) this.consultSourceRun.set(record.id, input.sourceRunId)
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
      // 确认等待期实时感知调用方运行失活（I14）：归属换代或失活时立刻撤回确认栏，不悬挂到交互兜底超时
      const stopConfirmWatch = this.watchConfirmCallerActive(batch.batchId, checkCallerActive)
      try {
        const resolution = await this.broker.requestBatch(batch, input.sourceRunId)
        approvedIds = new Set(resolution.approvedItemIds)
      } finally {
        stopConfirmWatch()
      }
    }

    const callerInactive = this.disposed || (checkCallerActive ? !checkCallerActive() : false)
    const rejectedAnswers: ConsultAnswerItem[] = []
    const toRun: PlannedItem[] = []
    for (const item of planned) {
      if (callerInactive || this.cancelledConsults.has(item.record.id) || this.deletedConsults.has(item.record.id) || !approvedIds.has(item.itemId)) {
        const skippedByCancel = callerInactive || this.cancelledConsults.has(item.record.id) || this.deletedConsults.has(item.record.id)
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
          text: callerInactive && !this.cancelledConsults.has(item.record.id)
            ? '调用方运行已失效，本次咨询已停止。'
            : skippedByCancel
              ? '用户中止了本次咨询，请基于现有信息自行推进。'
              : '用户跳过了本次咨询，请基于现有信息自行推进。'
        })
      } else {
        toRun.push(item)
      }
    }

    const callerCtx = {
      sourceRunId: input.sourceRunId,
      sourceOwnerToken: input.sourceOwnerToken,
      isCallerActive: checkCallerActive
    }
    const executedAnswers = await Promise.all(
      toRun.map((item) => this.runSingleConsult(parent, sourceName, item, callerCtx))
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
    caller: {
      sourceRunId?: string
      sourceOwnerToken?: string
      isCallerActive?: () => boolean
    }
  ): Promise<ConsultAnswerItem> {
    const consultId = item.record.id
    const isCallerActive = () => !this.disposed && !this.cancelledConsults.has(consultId) && !this.deletedConsults.has(consultId) && (caller.isCallerActive ? caller.isCallerActive() : true)
    const markRoundInactive = (reasonText: string, answerText: string): ConsultAnswerItem => {
      if (!this.cancelledConsults.has(consultId) && !this.deletedConsults.has(consultId)) {
        const now = Date.now()
        const latest = this.ports.store.get(consultId) ?? item.record
        const curRound = latest.rounds.find((r) => r.round === item.roundNumber)
        if (curRound && (curRound.status === 'running' || curRound.status === 'pending_confirm')) {
          const rounds = latest.rounds.map((r) => (
            r.round === item.roundNumber
              ? { ...r, status: 'cancelled' as const, error: reasonText, endedAt: now }
              : r
          ))
          const hasDone = rounds.some((r) => r.status === 'done')
          this.saveAndEmit({
            ...latest,
            status: hasDone ? 'done' : 'cancelled',
            error: hasDone ? latest.error : reasonText,
            rounds,
            updatedAt: now,
            endedAt: now
          })
        }
      }
      return {
        from: item.target.name,
        consultId,
        round: item.roundNumber,
        skipped: true,
        text: answerText
      }
    }
    const markRoundCapped = (childTaskId: string, capMs: number, snapshot: MonitorSnapshot | undefined, isFollowUp: boolean): ConsultAnswerItem => {
      const capLabel = formatCapLabel(capMs)
      const kindLabel = isFollowUp ? '咨询续聊' : '咨询回复'
      const errMsg = `等待${kindLabel}已达总上限（${capLabel}），子任务 ${childTaskId} 仍在运行、未被取消，结果尚未确认`
      if (isCallerActive()) {
        this.emitCappedMonitorEvent(parent.id, snapshot, item.target.name, childTaskId, capLabel, caller.sourceRunId)
      }
      const cappedAt = Date.now()
      const latest = this.ports.store.get(consultId) ?? item.record
      const hasDone = latest.rounds.some((r) => r.round !== item.roundNumber && r.status === 'done')
      this.saveAndEmit({
        ...latest,
        status: hasDone ? 'done' : 'failed',
        error: hasDone ? latest.error : errMsg,
        rounds: latest.rounds.map((r) => (
          r.round === item.roundNumber
            ? { ...r, status: 'failed' as const, error: errMsg, endedAt: cappedAt }
            : r
        )),
        updatedAt: cappedAt,
        endedAt: cappedAt
      })
      return {
        from: item.target.name,
        consultId,
        round: item.roundNumber,
        skipped: true,
        text: hasDone
          ? `等待${kindLabel}已达总上限（${capLabel}），专员子任务（${childTaskId}）仍在运行、未被取消；历史轮次有效观点保留，但本轮续聊结果尚未确认（待子任务结束后方可继续续聊），请基于已有信息自行判断。`
          : `等待${kindLabel}已达总上限（${capLabel}），专员子任务（${childTaskId}）仍在运行、未被取消，结果尚未确认，请基于已有信息自行判断。`
      }
    }

    if (!isCallerActive()) {
      const userCancelled = this.cancelledConsults.has(consultId) || this.deletedConsults.has(consultId)
      return markRoundInactive(
        userCancelled ? '用户中止了本次咨询' : this.disposed ? '咨询服务已关闭' : '调用方运行已失效',
        userCancelled ? '用户中止了本次咨询，请基于现有信息自行推进。' : '调用方运行已失效，本次咨询已停止。'
      )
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
        const childTaskId = rec.childTaskId
        const capMs = this.resolveTotalCapMs(false)
        const waitAbort = this.registerWaitAbort(consultId)
        let endSnapshot: MonitorSnapshot | undefined
        let waitRes: Awaited<ReturnType<typeof waitForChildPromise<{ ok: boolean; error?: string; finalText?: string }>>>
        try {
          const followUpPromise = this.ports.followUpTask(
            childTaskId,
            consultFollowUpPrompt(sourceName, item.sanitizedPrompt, item.roundNumber),
            { collectFinal: true, ...(item.call.thinking ? { thinking: item.call.thinking } : {}) }
          )
          waitRes = await waitForChildPromise(
            followUpPromise,
            {
              active: isCallerActive,
              outcomeOf: (res) => (res.ok ? 'succeeded' : 'failed')
            },
            {
              pollMs: this.pollIntervalMs,
              totalCapMs: capMs,
              clock: this.ports.clock,
              signal: waitAbort.controller.signal,
              onMonitorEnd: (snap) => { endSnapshot = snap },
              ...(this.ports.monitorManager ? {
                monitor: {
                  manager: this.ports.monitorManager,
                  identity: { taskId: parent.id, ...(caller.sourceRunId ? { runId: caller.sourceRunId } : {}) },
                  targetId: `consult:${consultId}:r${item.roundNumber}:${childTaskId}`,
                  ownerToken: caller.sourceOwnerToken
                }
              } : {})
            }
          )
        } finally {
          waitAbort.dispose()
        }
        if (this.cancelledConsults.has(consultId) || this.deletedConsults.has(consultId)) {
          return markRoundInactive('用户中止了本次咨询', '用户中止了本次咨询，请基于现有信息自行推进。')
        }
        if (waitRes.exit === 'inactive') {
          return markRoundInactive(
            this.disposed ? '咨询服务已关闭' : '调用方运行已失效',
            this.disposed ? '咨询服务已关闭，本次咨询已停止。' : '调用方运行已失效，本次咨询已停止。'
          )
        }
        if (waitRes.exit === 'capped') {
          // I07：触顶绝不取消仍在运行的咨询子单、绝不伪造成功结果
          return markRoundCapped(childTaskId, capMs, endSnapshot ?? waitRes.snapshot, true)
        }
        if (waitRes.hasError) throw waitRes.error
        const res = waitRes.value
        if (!res?.ok) throw new Error(res?.error || '咨询续聊执行失败')
        sourceRunId = this.ports.taskStore.get(childTaskId)?.runId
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
        const waited = await this.waitForChildTerminal(parent.id, childTask.id, consultId, item.roundNumber, caller)
        if (this.cancelledConsults.has(consultId) || this.deletedConsults.has(consultId) || waited.task?.status === 'cancelled') {
          return markRoundInactive('用户中止了本次咨询', '用户中止了本次咨询，请基于现有信息自行推进。')
        }
        if (waited.exit === 'inactive') {
          return markRoundInactive(
            this.disposed ? '咨询服务已关闭' : '调用方运行已失效',
            this.disposed ? '咨询服务已关闭，本次咨询已停止。' : '调用方运行已失效，本次咨询已停止。'
          )
        }
        if (waited.exit === 'capped') {
          // I07：等待触顶绝不取消仍在运行的咨询子单、绝不伪造成功结果
          return markRoundCapped(childTask.id, waited.capMs, waited.snapshot, false)
        }
        const terminal = waited.task
        if (!terminal) throw new Error('咨询子任务已消失')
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
      if (!isCallerActive()) {
        return {
          from: item.target.name,
          consultId,
          round: item.roundNumber,
          skipped: true,
          text: (this.cancelledConsults.has(consultId) || this.deletedConsults.has(consultId))
            ? '用户中止了本次咨询，请基于现有信息自行推进。'
            : '调用方运行已失效，本次咨询已停止。'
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

  private resolveTotalCapMs(clampToPoll = true): number {
    const raw = this.roundTimeoutMsOverride ?? waitTotalCapMs()
    return clampToPoll ? Math.max(this.pollIntervalMs, raw) : Math.max(0, raw)
  }

  private registerWaitAbort(consultId: string): { controller: AbortController; dispose: () => void } {
    const controller = new AbortController()
    let set = this.activeWaitAborts.get(consultId)
    if (!set) {
      set = new Set()
      this.activeWaitAborts.set(consultId, set)
    }
    set.add(controller)
    return {
      controller,
      dispose: () => {
        const cur = this.activeWaitAborts.get(consultId)
        if (!cur) return
        cur.delete(controller)
        if (cur.size === 0) this.activeWaitAborts.delete(consultId)
      }
    }
  }

  private abortConsultWaits(consultId: string): void {
    const set = this.activeWaitAborts.get(consultId)
    if (!set) return
    for (const controller of [...set]) controller.abort()
  }

  private watchConfirmCallerActive(batchId: string, isCallerActive?: () => boolean): () => void {
    if (!isCallerActive) return () => {}
    let stopped = false
    let clockHandle: { cancel(): void } | undefined
    let intervalTimer: ReturnType<typeof setInterval> | undefined
    const check = () => {
      if (stopped) return
      let alive = true
      try { alive = !this.disposed && isCallerActive() } catch { alive = false }
      if (!alive) {
        stopped = true
        if (clockHandle) { clockHandle.cancel(); clockHandle = undefined }
        if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = undefined }
        this.broker.cancelBatch(batchId)
        return
      }
      if (this.ports.clock) {
        clockHandle = this.ports.clock.schedule(this.pollIntervalMs, check)
      }
    }
    if (this.ports.clock) {
      clockHandle = this.ports.clock.schedule(this.pollIntervalMs, check)
    } else {
      intervalTimer = setInterval(check, this.pollIntervalMs)
      intervalTimer.unref?.()
    }
    return () => {
      stopped = true
      if (clockHandle) { clockHandle.cancel(); clockHandle = undefined }
      if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = undefined }
    }
  }

  private emitCappedMonitorEvent(
    parentTaskId: string,
    snapshot: MonitorSnapshot | undefined,
    targetName: string,
    childTaskId: string,
    capLabel: string,
    expectedRunId?: string
  ): void {
    if (!this.ports.emitMonitorEvent || !snapshot || snapshot.end?.exit !== 'capped') return
    if (this.ports.monitorManager && this.ports.monitorManager.modeFor('child-task') !== 'enforce') return
    try {
      const event = projectMonitorSnapshotToEvent(
        snapshot,
        'ended',
        `等待咨询（${targetName}）已达总上限（${capLabel}），子任务 ${childTaskId} 仍在运行、未被取消，结果尚未确认`,
        { label: `咨询 · ${targetName}` }
      )
      this.ports.emitMonitorEvent(parentTaskId, event, expectedRunId)
    } catch {}
  }

  private isConsultChildSettled(task: Task): boolean {
    return task.status === 'done' || task.status === 'cancelled'
      || (task.status === 'failed' && !this.ports.hasPendingRetry?.(task.id))
  }

  /** 统一子任务等待出口（M5）：走 child-wait / MonitorManager('child-task') / waitTotalCapMs()，
   *  不再设固定 10 分钟截止，触顶绝不取消仍在运行的咨询子单、绝不伪造成功。 */
  private async waitForChildTerminal(
    parentTaskId: string,
    childTaskId: string,
    consultId: string,
    roundNumber: number,
    caller: { sourceRunId?: string; sourceOwnerToken?: string; isCallerActive?: () => boolean }
  ): Promise<{ exit: ChildWaitExit; task: Task | null; snapshot?: MonitorSnapshot; capMs: number }> {
    const capMs = this.resolveTotalCapMs(true)
    const waitAbort = this.registerWaitAbort(consultId)
    let settledSnapshot: Task | undefined
    let endSnapshot: MonitorSnapshot | undefined
    try {
      const exit = await waitForChildTasks(
        {
          ids: () => [childTaskId],
          get: (id) => this.ports.taskStore.get(id),
          isSettled: (task) => {
            const settled = this.isConsultChildSettled(task)
            if (settled) settledSnapshot = { ...task }
            return settled
          },
          active: () => !this.disposed && !this.cancelledConsults.has(consultId) && !this.deletedConsults.has(consultId) && (caller.isCallerActive ? caller.isCallerActive() : true)
        },
        {
          pollMs: this.pollIntervalMs,
          totalCapMs: capMs,
          clock: this.ports.clock,
          signal: waitAbort.controller.signal,
          onMonitorEnd: (snap) => { endSnapshot = snap },
          ...(this.ports.monitorManager ? {
            monitor: {
              manager: this.ports.monitorManager,
              identity: { taskId: parentTaskId, ...(caller.sourceRunId ? { runId: caller.sourceRunId } : {}) },
              targetId: `consult:${consultId}:r${roundNumber}:${childTaskId}`,
              ownerToken: caller.sourceOwnerToken
            }
          } : {})
        }
      )
      if (exit === 'settled') {
        const latest = this.ports.taskStore.get(childTaskId)
        const task = settledSnapshot ?? (latest && this.isConsultChildSettled(latest) ? latest : null)
        return { exit, task, snapshot: endSnapshot, capMs }
      }
      return { exit, task: this.ports.taskStore.get(childTaskId) ?? null, snapshot: endSnapshot, capMs }
    } finally {
      waitAbort.dispose()
    }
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
