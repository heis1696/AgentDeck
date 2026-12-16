// 独立轻量后台任务持久化台账（零 Electron 依赖）：
// - 独立落盘文件 userData/background-tasks.json（复用 persistence 的锁、原子写与进程身份三态探测）
// - 区分运行中 / 终态 / 孤儿未知态，绝不存计时器/Promise/闭包/完整命令/原始大输出
// - 支持启动重启对账与文件尾线索采集（文件线索不等于进程存活）
import fs from 'node:fs'
import path from 'node:path'
import {
  MONITOR_EVENT_SCHEMA_VERSION,
  isBackgroundTaskKind,
  isMonitorEventLiveness,
  type BackgroundTaskItem,
  type BackgroundTaskKind,
  type ExecutionOwner,
  type MonitorEventData,
  type MonitorEventFileClue,
  type MonitorEventLiveness,
  type MonitorEventTargetOutcome,
  type Task,
  type TaskBackgroundWait,
  type TaskEvent
} from '../shared/types'
import {
  atomicWriteJson,
  isJsonObject,
  processOwnerState,
  readJsonFile,
  withFileLock,
  type OwnerState,
  type ProcessProbe,
  type SynchronousAction
} from './persistence'
import type { TaskStore } from './store'

export const BACKGROUND_TASK_LEDGER_SCHEMA_VERSION = 1 as const

export type BackgroundRecordStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'lost'
  | 'orphaned'

export type BackgroundNotificationState = 'pending' | 'delivered' | 'acknowledged' | 'dismissed'

export interface PersistedBackgroundTaskRecord {
  schema: typeof BACKGROUND_TASK_LEDGER_SCHEMA_VERSION
  backgroundRecordId: string
  backend: string
  taskId: string
  runId: string
  turnId?: string
  executionOwner?: ExecutionOwner
  providerSessionId?: string
  providerInstanceId?: string
  providerTaskId: string
  toolCallId?: string
  kind: BackgroundTaskKind
  label: string
  outputPath?: string
  lastOutputBytes?: number
  lastOutputMtimeMs?: number
  startedAt: number
  lastEvidenceAt?: number
  lastProgressAt?: number
  lastKnownStatus: BackgroundRecordStatus
  liveness: MonitorEventLiveness
  outcome?: MonitorEventTargetOutcome
  notificationState: BackgroundNotificationState
  reconciledAt?: number
  reconciledHost?: string
  fileClue?: MonitorEventFileClue
  revision: number
}

export interface RegisterBackgroundTaskInput {
  backgroundRecordId?: string
  backend: string
  taskId: string
  runId: string
  turnId?: string
  executionOwner?: ExecutionOwner
  providerSessionId?: string
  providerInstanceId?: string
  providerTaskId: string
  toolCallId?: string
  kind: BackgroundTaskKind
  label: string
  outputPath?: string
  lastOutputBytes?: number
  lastOutputMtimeMs?: number
  startedAt?: number
  lastEvidenceAt?: number
  lastProgressAt?: number
  liveness?: MonitorEventLiveness
  outcome?: MonitorEventTargetOutcome
}

export interface BackgroundProgressPatch {
  label?: string
  lastEvidenceAt?: number
  lastProgressAt?: number
  lastOutputBytes?: number
  lastOutputMtimeMs?: number
  outputPath?: string
  fileClue?: MonitorEventFileClue
  liveness?: MonitorEventLiveness
}

export interface MarkTerminalInput {
  status: Exclude<BackgroundRecordStatus, 'running' | 'orphaned'>
  outcome: MonitorEventTargetOutcome
  at?: number
  expectedRevision?: number
}

export interface MarkOrphanedInput {
  reconciledAt: number
  reconciledHost?: string
  fileClue?: MonitorEventFileClue
  expectedRevision?: number
}

export interface BackgroundReconcileDeps {
  store: Pick<TaskStore, 'list' | 'get' | 'transaction'>
  backgroundStore: BackgroundTaskStore
  deadRunIds?: ReadonlySet<string>
  pushEvent?: (taskId: string, event: TaskEvent) => void
  notifyTaskChanged?: (task: Task) => void
  hostInstanceId?: string
  now?: () => number
  probe?: ProcessProbe
}

export interface BackgroundReconcileResult {
  observedLive: PersistedBackgroundTaskRecord[]
  reconciledOrphaned: PersistedBackgroundTaskRecord[]
  skippedUnknown: PersistedBackgroundTaskRecord[]
}

interface BackgroundTaskLedgerDocument {
  schemaVersion: typeof BACKGROUND_TASK_LEDGER_SCHEMA_VERSION
  records: PersistedBackgroundTaskRecord[]
}

const DEFAULT_PROGRESS_FLUSH_MS = 3_000
const DEFAULT_MAX_RETAINED_RECORDS = 512
const OUTPUT_TAIL_READ_BYTES = 2_048
const MAX_TAIL_PREVIEW_CHARS = 240
const MAX_BACKGROUND_WAIT_ITEMS = 32

const VALID_RECORD_STATUSES = new Set<string>([
  'running', 'completed', 'failed', 'cancelled', 'timed_out', 'lost', 'orphaned'
])
const TERMINAL_RECORD_STATUSES = new Set<BackgroundRecordStatus>([
  'completed', 'failed', 'cancelled', 'timed_out', 'lost'
])
const VALID_NOTIFICATION_STATES = new Set<string>(['pending', 'delivered', 'acknowledged', 'dismissed'])
const VALID_TARGET_OUTCOMES = new Set<string>(['unknown', 'running', 'succeeded', 'failed', 'lost'])

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function nonEmptyString(raw: unknown, maxLen = 256): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, maxLen).trim()
  return trimmed || undefined
}

function sanitizeExecutionOwner(raw: unknown): ExecutionOwner | undefined {
  if (!isJsonObject(raw)) return undefined
  if (!Number.isSafeInteger(raw.pid) || Number(raw.pid) <= 0) return undefined
  if (typeof raw.instance !== 'string' || !raw.instance.trim()) return undefined
  if (typeof raw.token !== 'string' || !raw.token.trim()) return undefined
  return {
    pid: Number(raw.pid),
    instance: raw.instance.trim(),
    token: raw.token.trim(),
    ...(isPositiveFinite(raw.leaseExpiresAt) ? { leaseExpiresAt: raw.leaseExpiresAt } : {})
  }
}

function cleanTailPreviewText(raw: string): string | undefined {
  const cleaned = raw
    .replace(/\r\n|\r/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
    .replace(/[^\S\n]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, MAX_TAIL_PREVIEW_CHARS)
    .trim()
  return cleaned || undefined
}

function sanitizeFileClue(raw: unknown): MonitorEventFileClue | undefined {
  if (!isJsonObject(raw)) return undefined
  const outputPath = sanitizeOutputPath(raw.outputPath)
  if (!outputPath || typeof raw.exists !== 'boolean') return undefined
  const clue: MonitorEventFileClue = {
    outputPath,
    exists: raw.exists
  }
  if (isNonNegativeFinite(raw.bytes)) clue.bytes = raw.bytes
  if (isNonNegativeFinite(raw.mtimeMs)) clue.mtimeMs = raw.mtimeMs
  if (typeof raw.tailPreview === 'string') {
    const preview = cleanTailPreviewText(raw.tailPreview)
    if (preview) clue.tailPreview = preview
  }
  if (typeof raw.hasNewOutput === 'boolean') clue.hasNewOutput = raw.hasNewOutput
  return clue
}

function cloneRecord(record: PersistedBackgroundTaskRecord): PersistedBackgroundTaskRecord {
  return {
    ...record,
    ...(record.executionOwner ? { executionOwner: { ...record.executionOwner } } : {}),
    ...(record.fileClue ? { fileClue: { ...record.fileClue } } : {})
  }
}

function sameExecutionOwnerValues(a: ExecutionOwner | undefined, b: ExecutionOwner | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.pid === b.pid && a.instance === b.instance && a.token === b.token && a.leaseExpiresAt === b.leaseExpiresAt
}

function sameFileClue(a: MonitorEventFileClue | undefined, b: MonitorEventFileClue | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.outputPath === b.outputPath
    && a.exists === b.exists
    && a.bytes === b.bytes
    && a.mtimeMs === b.mtimeMs
    && a.tailPreview === b.tailPreview
    && a.hasNewOutput === b.hasNewOutput
}

/** 清洗后台任务展示标签（去控制字符、压空白、截断 160） */
export function sanitizeBackgroundLabel(raw: string): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
    .trim()
}

/** 清洗输出文件路径（trim、去控制字符、截断 512） */
export function sanitizeOutputPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, 512).trim()
  return cleaned || undefined
}

/** 构造后台任务持久化复合键（不假设 providerTaskId 跨 app-server 实例全局唯一） */
export function backgroundRecordKey(backend: string, taskId: string, runId: string, providerTaskId: string): string {
  return `bg:${[backend, taskId, runId, providerTaskId].map((part) => encodeURIComponent(part.trim())).join(':')}`
}

/**
 * 安全采集后台任务输出文件尾线索（stat + 最多读尾部 2KB 提取末 1–3 行非空文本，截断 240 字符）。
 * 文件不存在或读取异常返回 `{ outputPath, exists: false }`，绝不抛错、绝不据此判断进程存活。
 */
export function readBackgroundOutputClue(
  outputPath: string,
  prev?: { bytes?: number; mtimeMs?: number }
): MonitorEventFileClue {
  const cleanedPath = sanitizeOutputPath(outputPath)
  if (!cleanedPath) {
    return {
      outputPath: typeof outputPath === 'string' ? outputPath.slice(0, 512) : '',
      exists: false
    }
  }
  try {
    const stat = fs.statSync(cleanedPath)
    if (!stat.isFile()) return { outputPath: cleanedPath, exists: false }
    const bytes = Number.isFinite(stat.size) && stat.size >= 0 ? stat.size : 0
    const mtimeMs = Number.isFinite(stat.mtimeMs) && stat.mtimeMs >= 0 ? stat.mtimeMs : undefined

    let tailPreview: string | undefined
    if (bytes > 0) {
      const length = Math.min(bytes, OUTPUT_TAIL_READ_BYTES)
      const offset = bytes - length
      const buffer = Buffer.alloc(length)
      let readTotal = 0
      const fd = fs.openSync(cleanedPath, 'r')
      try {
        while (readTotal < length) {
          const read = fs.readSync(fd, buffer, readTotal, length - readTotal, offset + readTotal)
          if (read <= 0) break
          readTotal += read
        }
      } finally {
        fs.closeSync(fd)
      }
      if (readTotal > 0) {
        let text = buffer.subarray(0, readTotal).toString('utf8')
        if (offset > 0) {
          text = text.replace(/^\uFFFD+/, '')
          const firstNewline = text.indexOf('\n')
          if (firstNewline >= 0 && text.slice(firstNewline + 1).trim().length > 0) {
            text = text.slice(firstNewline + 1)
          }
        }
        const lines = text
          .replace(/\r\n|\r/g, '\n')
          .split('\n')
          .map((line) => line.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
        const tailLines = lines.slice(-3)
        while (tailLines.length > 1 && tailLines.join('\n').length > MAX_TAIL_PREVIEW_CHARS) {
          tailLines.shift()
        }
        if (tailLines.length > 0) {
          const joined = tailLines.join('\n')
          const clipped = joined.length > MAX_TAIL_PREVIEW_CHARS
            ? joined.slice(-MAX_TAIL_PREVIEW_CHARS).trim()
            : joined
          if (clipped) tailPreview = clipped
        }
      }
    }

    let hasNewOutput: boolean | undefined
    if (prev && (prev.bytes !== undefined || prev.mtimeMs !== undefined)) {
      const bytesGrew = prev.bytes !== undefined && isNonNegativeFinite(prev.bytes) && bytes > prev.bytes
      const mtimeGrew = prev.mtimeMs !== undefined && isNonNegativeFinite(prev.mtimeMs)
        && mtimeMs !== undefined && mtimeMs > prev.mtimeMs && bytes > 0
      hasNewOutput = bytesGrew || mtimeGrew
    }

    return {
      outputPath: cleanedPath,
      exists: true,
      bytes,
      ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      ...(tailPreview ? { tailPreview } : {}),
      ...(hasNewOutput !== undefined ? { hasNewOutput } : {})
    }
  } catch {
    return { outputPath: cleanedPath, exists: false }
  }
}

function normalizePersistedRecord(raw: unknown): PersistedBackgroundTaskRecord | null {
  if (!isJsonObject(raw)) return null
  if (raw.schema !== BACKGROUND_TASK_LEDGER_SCHEMA_VERSION) return null
  const backgroundRecordId = nonEmptyString(raw.backgroundRecordId, 512)
  const backend = nonEmptyString(raw.backend, 64)
  const taskId = nonEmptyString(raw.taskId, 160)
  const runId = nonEmptyString(raw.runId, 160)
  const providerTaskId = nonEmptyString(raw.providerTaskId, 240)
  const label = typeof raw.label === 'string' ? sanitizeBackgroundLabel(raw.label) : ''
  if (!backgroundRecordId || !backend || !taskId || !runId || !providerTaskId || !label) return null
  if (!isPositiveFinite(raw.startedAt)) return null
  if (typeof raw.lastKnownStatus !== 'string' || !VALID_RECORD_STATUSES.has(raw.lastKnownStatus)) return null
  if (!isMonitorEventLiveness(raw.liveness)) return null
  if (typeof raw.notificationState !== 'string' || !VALID_NOTIFICATION_STATES.has(raw.notificationState)) return null
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 1) return null

  const status = raw.lastKnownStatus as BackgroundRecordStatus
  const turnId = nonEmptyString(raw.turnId, 160)
  const executionOwner = sanitizeExecutionOwner(raw.executionOwner)
  const providerSessionId = nonEmptyString(raw.providerSessionId, 240)
  const providerInstanceId = nonEmptyString(raw.providerInstanceId, 240)
  const toolCallId = nonEmptyString(raw.toolCallId, 240)
  const kind: BackgroundTaskKind = isBackgroundTaskKind(raw.kind) ? raw.kind : 'other'
  const outputPath = sanitizeOutputPath(raw.outputPath)
  const fileClue = sanitizeFileClue(raw.fileClue)
  const reconciledHost = nonEmptyString(raw.reconciledHost, 240)
  const outcome = typeof raw.outcome === 'string' && VALID_TARGET_OUTCOMES.has(raw.outcome)
    ? raw.outcome as MonitorEventTargetOutcome
    : undefined

  return {
    schema: BACKGROUND_TASK_LEDGER_SCHEMA_VERSION,
    backgroundRecordId,
    backend,
    taskId,
    runId,
    ...(turnId ? { turnId } : {}),
    ...(executionOwner ? { executionOwner } : {}),
    ...(providerSessionId ? { providerSessionId } : {}),
    ...(providerInstanceId ? { providerInstanceId } : {}),
    providerTaskId,
    ...(toolCallId ? { toolCallId } : {}),
    kind,
    label,
    ...(outputPath ? { outputPath } : {}),
    ...(isNonNegativeFinite(raw.lastOutputBytes) ? { lastOutputBytes: raw.lastOutputBytes } : {}),
    ...(isNonNegativeFinite(raw.lastOutputMtimeMs) ? { lastOutputMtimeMs: raw.lastOutputMtimeMs } : {}),
    startedAt: raw.startedAt,
    ...(isPositiveFinite(raw.lastEvidenceAt) ? { lastEvidenceAt: raw.lastEvidenceAt } : {}),
    ...(isPositiveFinite(raw.lastProgressAt) ? { lastProgressAt: raw.lastProgressAt } : {}),
    lastKnownStatus: status,
    liveness: status === 'orphaned' ? 'unknown' : raw.liveness,
    ...(status === 'orphaned' ? { outcome: 'unknown' as const } : outcome ? { outcome } : {}),
    notificationState: raw.notificationState as BackgroundNotificationState,
    ...(isPositiveFinite(raw.reconciledAt) ? { reconciledAt: raw.reconciledAt } : {}),
    ...(reconciledHost ? { reconciledHost } : {}),
    ...(fileClue ? { fileClue } : {}),
    revision: raw.revision
  }
}

function recordSortTimestamp(record: PersistedBackgroundTaskRecord): number {
  return record.lastProgressAt ?? record.lastEvidenceAt ?? record.reconciledAt ?? record.startedAt
}

function isProtectedRecord(record: PersistedBackgroundTaskRecord): boolean {
  return record.lastKnownStatus === 'running'
    || (record.lastKnownStatus === 'orphaned' && record.notificationState !== 'dismissed')
}

export class BackgroundTaskStore {
  private readonly userDataDir: string
  private readonly file: string
  private readonly lockFile: string
  private readonly progressFlushMs: number
  private readonly maxRetainedRecords: number
  private cachedDocument: BackgroundTaskLedgerDocument | undefined
  private cachedIdentity: string | undefined
  private cachedById = new Map<string, PersistedBackgroundTaskRecord>()
  private pendingProgress = new Map<string, PersistedBackgroundTaskRecord>()
  private flushTimer: NodeJS.Timeout | undefined
  private disposed = false

  constructor(userDataDir: string, options: { progressFlushMs?: number; maxRetainedRecords?: number } = {}) {
    this.userDataDir = userDataDir
    this.file = path.join(userDataDir, 'background-tasks.json')
    this.lockFile = path.join(userDataDir, '.background-tasks.lock')
    this.progressFlushMs = options.progressFlushMs !== undefined && Number.isFinite(options.progressFlushMs) && options.progressFlushMs >= 0
      ? options.progressFlushMs
      : DEFAULT_PROGRESS_FLUSH_MS
    this.maxRetainedRecords = options.maxRetainedRecords !== undefined && Number.isFinite(options.maxRetainedRecords) && options.maxRetainedRecords >= 0
      ? Math.floor(options.maxRetainedRecords)
      : DEFAULT_MAX_RETAINED_RECORDS
  }

  /** 独立台账文件锁（不与 TaskStore 的 .storage.lock 争用）；热路径使用短超时避免卡死适配器回调栈 */
  private withLedgerLock<T>(action: SynchronousAction<T>, timeoutMs?: number): T {
    return withFileLock<T>(this.lockFile, action, { kind: 'storage', ...(timeoutMs !== undefined ? { timeoutMs } : {}) })
  }

  private fileIdentity(): string | undefined {
    try {
      const stat = fs.statSync(this.file, { bigint: true })
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
    } catch {
      return undefined
    }
  }

  private readDiskDocument(): BackgroundTaskLedgerDocument {
    const raw = readJsonFile<unknown>(this.file, undefined)
    if (raw === undefined) {
      return { schemaVersion: BACKGROUND_TASK_LEDGER_SCHEMA_VERSION, records: [] }
    }
    if (!isJsonObject(raw)) {
      throw new Error('Invalid background task ledger: expected object')
    }
    const version = raw.schemaVersion
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      throw new Error('Invalid background task ledger schema version')
    }
    if (version > BACKGROUND_TASK_LEDGER_SCHEMA_VERSION) {
      throw new Error(`Unsupported background task ledger schema version: ${version}`)
    }
    if (!Array.isArray(raw.records)) {
      throw new Error('Invalid background task ledger: expected records array')
    }
    const seen = new Set<string>()
    const records: PersistedBackgroundTaskRecord[] = []
    for (const entry of raw.records) {
      const normalized = normalizePersistedRecord(entry)
      if (!normalized || seen.has(normalized.backgroundRecordId)) continue
      seen.add(normalized.backgroundRecordId)
      records.push(normalized)
    }
    return { schemaVersion: BACKGROUND_TASK_LEDGER_SCHEMA_VERSION, records }
  }

  private overlayPendingProgress(records: PersistedBackgroundTaskRecord[]): boolean {
    if (this.pendingProgress.size === 0) return false
    let applied = false
    for (let i = 0; i < records.length; i++) {
      const pending = this.pendingProgress.get(records[i].backgroundRecordId)
      if (!pending) continue
      if (records[i].lastKnownStatus !== 'running') {
        this.pendingProgress.delete(records[i].backgroundRecordId)
        continue
      }
      records[i] = {
        ...records[i],
        ...(pending.label ? { label: pending.label } : {}),
        ...(pending.lastEvidenceAt !== undefined ? { lastEvidenceAt: pending.lastEvidenceAt } : {}),
        ...(pending.lastProgressAt !== undefined ? { lastProgressAt: pending.lastProgressAt } : {}),
        ...(pending.lastOutputBytes !== undefined ? { lastOutputBytes: pending.lastOutputBytes } : {}),
        ...(pending.lastOutputMtimeMs !== undefined ? { lastOutputMtimeMs: pending.lastOutputMtimeMs } : {}),
        ...(pending.outputPath ? { outputPath: pending.outputPath } : {}),
        ...(pending.fileClue ? { fileClue: { ...pending.fileClue } } : {}),
        liveness: pending.liveness,
        revision: Math.max(records[i].revision + 1, pending.revision)
      }
      applied = true
    }
    return applied
  }

  private ensureFresh(): BackgroundTaskLedgerDocument {
    const identity = this.fileIdentity()
    if (this.cachedDocument && identity === this.cachedIdentity) {
      return this.cachedDocument
    }
    const doc = this.readDiskDocument()
    this.overlayPendingProgress(doc.records)
    this.cachedDocument = doc
    this.cachedById = new Map(doc.records.map((record) => [record.backgroundRecordId, record]))
    this.cachedIdentity = identity
    return doc
  }

  private pruneRecords(records: PersistedBackgroundTaskRecord[]): PersistedBackgroundTaskRecord[] {
    if (records.length <= this.maxRetainedRecords) return records
    const keptProtected: PersistedBackgroundTaskRecord[] = []
    const evictable: PersistedBackgroundTaskRecord[] = []
    for (const record of records) {
      if (isProtectedRecord(record)) keptProtected.push(record)
      else evictable.push(record)
    }
    const evictableBudget = Math.max(0, this.maxRetainedRecords - keptProtected.length)
    if (evictable.length <= evictableBudget) return records
    evictable.sort((a, b) => recordSortTimestamp(b) - recordSortTimestamp(a) || b.startedAt - a.startedAt)
    const keptEvictable = new Set(evictable.slice(0, evictableBudget).map((r) => r.backgroundRecordId))
    return records.filter((record) => isProtectedRecord(record) || keptEvictable.has(record.backgroundRecordId))
  }

  private writeDocumentLocked(document: BackgroundTaskLedgerDocument): void {
    document.records = this.pruneRecords(document.records)
    atomicWriteJson(this.file, document, { compact: true })
    this.pendingProgress.clear()
    this.cachedDocument = document
    this.cachedById = new Map(document.records.map((record) => [record.backgroundRecordId, record]))
    this.cachedIdentity = this.fileIdentity()
  }

  private scheduleProgressFlush(): void {
    if (this.disposed || this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined
      try {
        this.flush()
      } catch (error) {
        console.error('[BackgroundTaskStore] Progress flush failed', error)
      }
    }, this.progressFlushMs)
    this.flushTimer.unref?.()
  }

  list(filter?: {
    taskId?: string
    runId?: string
    statuses?: readonly BackgroundRecordStatus[]
  }): PersistedBackgroundTaskRecord[] {
    const doc = this.ensureFresh()
    const statusSet = filter?.statuses ? new Set(filter.statuses) : undefined
    return doc.records
      .filter((record) => (!filter?.taskId || record.taskId === filter.taskId)
        && (!filter?.runId || record.runId === filter.runId)
        && (!statusSet || statusSet.has(record.lastKnownStatus)))
      .map(cloneRecord)
  }

  get(backgroundRecordId: string): PersistedBackgroundTaskRecord | undefined {
    const doc = this.ensureFresh()
    const found = this.cachedById.get(backgroundRecordId) ?? doc.records.find((r) => r.backgroundRecordId === backgroundRecordId)
    return found ? cloneRecord(found) : undefined
  }

  findByProviderTask(
    backend: string,
    taskId: string,
    runId: string,
    providerTaskId: string
  ): PersistedBackgroundTaskRecord | undefined {
    const key = backgroundRecordKey(backend, taskId, runId, providerTaskId)
    const doc = this.ensureFresh()
    const byKey = this.cachedById.get(key)
    if (byKey) return cloneRecord(byKey)
    const found = doc.records.find((record) =>
      record.backend === backend.trim()
      && record.taskId === taskId.trim()
      && record.runId === runId.trim()
      && record.providerTaskId === providerTaskId.trim()
    )
    return found ? cloneRecord(found) : undefined
  }

  register(input: RegisterBackgroundTaskInput): { record: PersistedBackgroundTaskRecord; created: boolean } {
    const backend = nonEmptyString(input.backend, 64)
    const taskId = nonEmptyString(input.taskId, 160)
    const runId = nonEmptyString(input.runId, 160)
    const providerTaskId = nonEmptyString(input.providerTaskId, 240)
    if (!backend || !taskId || !runId || !providerTaskId) {
      throw new Error('BackgroundTaskStore.register requires non-empty backend, taskId, runId, and providerTaskId')
    }
    const backgroundRecordId = nonEmptyString(input.backgroundRecordId, 512)
      ?? backgroundRecordKey(backend, taskId, runId, providerTaskId)

    return this.withLedgerLock(() => {
      const doc = this.readDiskDocument()
      this.overlayPendingProgress(doc.records)
      const index = doc.records.findIndex((entry) =>
        entry.backgroundRecordId === backgroundRecordId
        || (entry.backend === backend && entry.taskId === taskId && entry.runId === runId && entry.providerTaskId === providerTaskId)
      )

      const sanitizedLabel = sanitizeBackgroundLabel(input.label)
      const turnId = nonEmptyString(input.turnId, 160)
      const executionOwner = sanitizeExecutionOwner(input.executionOwner)
      const providerSessionId = nonEmptyString(input.providerSessionId, 240)
      const providerInstanceId = nonEmptyString(input.providerInstanceId, 240)
      const toolCallId = nonEmptyString(input.toolCallId, 240)
      const outputPath = sanitizeOutputPath(input.outputPath)
      const kind: BackgroundTaskKind = isBackgroundTaskKind(input.kind) ? input.kind : 'other'

      if (index < 0) {
        const now = Date.now()
        const startedAt = isPositiveFinite(input.startedAt) ? input.startedAt : now
        const liveness: MonitorEventLiveness = isMonitorEventLiveness(input.liveness) ? input.liveness : 'alive'
        const outcome: MonitorEventTargetOutcome = input.outcome && VALID_TARGET_OUTCOMES.has(input.outcome)
          ? input.outcome
          : 'running'
        const record: PersistedBackgroundTaskRecord = {
          schema: BACKGROUND_TASK_LEDGER_SCHEMA_VERSION,
          backgroundRecordId,
          backend,
          taskId,
          runId,
          ...(turnId ? { turnId } : {}),
          ...(executionOwner ? { executionOwner } : {}),
          ...(providerSessionId ? { providerSessionId } : {}),
          ...(providerInstanceId ? { providerInstanceId } : {}),
          providerTaskId,
          ...(toolCallId ? { toolCallId } : {}),
          kind,
          label: sanitizedLabel || sanitizeBackgroundLabel(providerTaskId) || 'background-task',
          ...(outputPath ? { outputPath } : {}),
          ...(isNonNegativeFinite(input.lastOutputBytes) ? { lastOutputBytes: input.lastOutputBytes } : {}),
          ...(isNonNegativeFinite(input.lastOutputMtimeMs) ? { lastOutputMtimeMs: input.lastOutputMtimeMs } : {}),
          startedAt,
          ...(isPositiveFinite(input.lastEvidenceAt) ? { lastEvidenceAt: input.lastEvidenceAt } : {}),
          ...(isPositiveFinite(input.lastProgressAt) ? { lastProgressAt: input.lastProgressAt } : {}),
          lastKnownStatus: 'running',
          liveness,
          outcome,
          notificationState: 'pending',
          revision: 1
        }
        doc.records.push(record)
        this.writeDocumentLocked(doc)
        return { record: cloneRecord(record), created: true }
      }

      const existing = doc.records[index]
      const updated = cloneRecord(existing)
      let changed = false

      if (sanitizedLabel && sanitizedLabel !== existing.label) {
        const existingIsGeneric = !existing.label
          || existing.label === existing.providerTaskId
          || existing.label === 'background-task'
          || existing.label === existing.toolCallId
        if (existingIsGeneric || sanitizedLabel !== existing.providerTaskId) {
          updated.label = sanitizedLabel
          changed = true
        }
      }
      if (existing.kind === 'other' && kind !== 'other') {
        updated.kind = kind
        changed = true
      }
      if (turnId && !existing.turnId) {
        updated.turnId = turnId
        changed = true
      }
      if (outputPath && outputPath !== existing.outputPath && (!existing.outputPath || existing.lastKnownStatus === 'running')) {
        updated.outputPath = outputPath
        changed = true
      }
      if (toolCallId && toolCallId !== existing.toolCallId && (!existing.toolCallId || existing.lastKnownStatus === 'running')) {
        updated.toolCallId = toolCallId
        changed = true
      }
      if (providerSessionId && providerSessionId !== existing.providerSessionId && (!existing.providerSessionId || existing.lastKnownStatus === 'running')) {
        updated.providerSessionId = providerSessionId
        changed = true
      }
      if (providerInstanceId && providerInstanceId !== existing.providerInstanceId && (!existing.providerInstanceId || existing.lastKnownStatus === 'running')) {
        updated.providerInstanceId = providerInstanceId
        changed = true
      }
      if (executionOwner && !existing.executionOwner && !sameExecutionOwnerValues(executionOwner, existing.executionOwner)) {
        updated.executionOwner = executionOwner
        changed = true
      }
      if (isNonNegativeFinite(input.lastOutputBytes) && existing.lastOutputBytes === undefined) {
        updated.lastOutputBytes = input.lastOutputBytes
        changed = true
      }
      if (isNonNegativeFinite(input.lastOutputMtimeMs) && existing.lastOutputMtimeMs === undefined) {
        updated.lastOutputMtimeMs = input.lastOutputMtimeMs
        changed = true
      }

      if (changed) {
        updated.revision = existing.revision + 1
        doc.records[index] = updated
        this.writeDocumentLocked(doc)
      } else if (this.pendingProgress.size > 0) {
        this.writeDocumentLocked(doc)
      }
      return { record: cloneRecord(updated), created: false }
    }, 150)
  }

  recordProgress(backgroundRecordId: string, patch: BackgroundProgressPatch): PersistedBackgroundTaskRecord | undefined {
    const doc = this.ensureFresh()
    const index = doc.records.findIndex((entry) => entry.backgroundRecordId === backgroundRecordId)
    if (index < 0) return undefined
    const existing = doc.records[index]
    if (existing.lastKnownStatus !== 'running') return undefined

    let changed = false
    const next = cloneRecord(existing)

    if (patch.label !== undefined) {
      const sanitizedLabel = sanitizeBackgroundLabel(patch.label)
      if (sanitizedLabel && sanitizedLabel !== existing.label) {
        next.label = sanitizedLabel
        changed = true
      }
    }
    if (isPositiveFinite(patch.lastEvidenceAt) && patch.lastEvidenceAt > (existing.lastEvidenceAt ?? 0)) {
      next.lastEvidenceAt = patch.lastEvidenceAt
      changed = true
    }
    if (isPositiveFinite(patch.lastProgressAt) && patch.lastProgressAt > (existing.lastProgressAt ?? 0)) {
      next.lastProgressAt = patch.lastProgressAt
      changed = true
    }
    if (isNonNegativeFinite(patch.lastOutputBytes) && patch.lastOutputBytes !== existing.lastOutputBytes) {
      next.lastOutputBytes = patch.lastOutputBytes
      changed = true
    }
    if (isNonNegativeFinite(patch.lastOutputMtimeMs) && patch.lastOutputMtimeMs !== existing.lastOutputMtimeMs) {
      next.lastOutputMtimeMs = patch.lastOutputMtimeMs
      changed = true
    }
    const outputPath = sanitizeOutputPath(patch.outputPath)
    if (outputPath && outputPath !== existing.outputPath) {
      next.outputPath = outputPath
      changed = true
    }
    if (patch.fileClue !== undefined) {
      const clue = sanitizeFileClue(patch.fileClue)
      if (clue && !sameFileClue(clue, existing.fileClue)) {
        next.fileClue = clue
        changed = true
      }
    }
    if (isMonitorEventLiveness(patch.liveness) && patch.liveness !== existing.liveness) {
      next.liveness = patch.liveness
      changed = true
    }

    if (!changed) return cloneRecord(existing)

    next.revision = existing.revision + 1
    doc.records[index] = next
    this.cachedById.set(backgroundRecordId, next)
    this.pendingProgress.set(backgroundRecordId, cloneRecord(next))
    this.scheduleProgressFlush()
    return cloneRecord(next)
  }

  markTerminal(backgroundRecordId: string, input: MarkTerminalInput): PersistedBackgroundTaskRecord | undefined {
    if (!TERMINAL_RECORD_STATUSES.has(input.status)) return undefined
    if (!VALID_TARGET_OUTCOMES.has(input.outcome)) return undefined

    return this.withLedgerLock(() => {
      const doc = this.readDiskDocument()
      this.overlayPendingProgress(doc.records)
      const index = doc.records.findIndex((entry) => entry.backgroundRecordId === backgroundRecordId)
      if (index < 0) return undefined
      const existing = doc.records[index]
      if (TERMINAL_RECORD_STATUSES.has(existing.lastKnownStatus)) return undefined
      if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) return undefined

      const at = isPositiveFinite(input.at) ? input.at : Date.now()
      // §11.4：lost / unknown 严禁捏造成 dead；仅明确失败/中止才标 dead
      const liveness: MonitorEventLiveness =
        input.outcome === 'lost' || input.outcome === 'unknown' || input.status === 'lost'
          ? 'unknown'
          : input.outcome === 'failed' || input.status !== 'completed'
            ? 'dead'
            : existing.liveness === 'unknown' ? 'alive' : existing.liveness

      const updated: PersistedBackgroundTaskRecord = {
        ...cloneRecord(existing),
        lastKnownStatus: input.status,
        outcome: input.outcome,
        liveness,
        lastEvidenceAt: Math.max(existing.lastEvidenceAt ?? 0, at),
        revision: existing.revision + 1
      }
      this.pendingProgress.delete(backgroundRecordId)
      doc.records[index] = updated
      this.writeDocumentLocked(doc)
      return cloneRecord(updated)
    })
  }

  markOrphaned(backgroundRecordId: string, input: MarkOrphanedInput): PersistedBackgroundTaskRecord | undefined {
    if (!isPositiveFinite(input.reconciledAt)) return undefined

    return this.withLedgerLock(() => {
      const doc = this.readDiskDocument()
      this.overlayPendingProgress(doc.records)
      const index = doc.records.findIndex((entry) => entry.backgroundRecordId === backgroundRecordId)
      if (index < 0) return undefined
      const existing = doc.records[index]
      if (existing.lastKnownStatus !== 'running' && existing.lastKnownStatus !== 'orphaned') return undefined
      if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) return undefined

      const sanitizedHost = nonEmptyString(input.reconciledHost, 240)
      const sanitizedClue = input.fileClue !== undefined ? sanitizeFileClue(input.fileClue) : existing.fileClue
      const updated: PersistedBackgroundTaskRecord = {
        ...cloneRecord(existing),
        lastKnownStatus: 'orphaned',
        liveness: 'unknown',
        outcome: 'unknown',
        reconciledAt: input.reconciledAt,
        ...(sanitizedHost ? { reconciledHost: sanitizedHost } : {}),
        ...(sanitizedClue ? { fileClue: sanitizedClue } : {}),
        revision: existing.revision + 1
      }
      this.pendingProgress.delete(backgroundRecordId)
      doc.records[index] = updated
      this.writeDocumentLocked(doc)
      return cloneRecord(updated)
    })
  }

  markNotificationState(
    backgroundRecordId: string,
    state: BackgroundNotificationState,
    expectedRevision?: number
  ): PersistedBackgroundTaskRecord | undefined {
    if (!VALID_NOTIFICATION_STATES.has(state)) return undefined

    return this.withLedgerLock(() => {
      const doc = this.readDiskDocument()
      this.overlayPendingProgress(doc.records)
      const index = doc.records.findIndex((entry) => entry.backgroundRecordId === backgroundRecordId)
      if (index < 0) return undefined
      const existing = doc.records[index]
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) return undefined
      if (existing.notificationState === state) return cloneRecord(existing)

      const updated: PersistedBackgroundTaskRecord = {
        ...cloneRecord(existing),
        notificationState: state,
        revision: existing.revision + 1
      }
      this.pendingProgress.delete(backgroundRecordId)
      doc.records[index] = updated
      this.writeDocumentLocked(doc)
      return cloneRecord(updated)
    })
  }

  refreshOrphanedClues(
    taskId: string,
    options: { excludeRecordIds?: ReadonlySet<string> } = {}
  ): PersistedBackgroundTaskRecord[] {
    const candidates = this.list({ taskId, statuses: ['orphaned'] })
      .filter((record) => record.notificationState !== 'dismissed'
        && !!record.outputPath
        && !options.excludeRecordIds?.has(record.backgroundRecordId))
    if (candidates.length === 0) return []

    const collected = new Map<string, { clue: MonitorEventFileClue; expectedRevision: number }>()
    for (const record of candidates) {
      const clue = readBackgroundOutputClue(record.outputPath!, {
        bytes: record.fileClue?.bytes ?? record.lastOutputBytes,
        mtimeMs: record.fileClue?.mtimeMs ?? record.lastOutputMtimeMs
      })
      if (!sameFileClue(clue, record.fileClue)) {
        collected.set(record.backgroundRecordId, { clue, expectedRevision: record.revision })
      }
    }
    if (collected.size === 0) return []

    return this.withLedgerLock(() => {
      const doc = this.readDiskDocument()
      this.overlayPendingProgress(doc.records)
      const changed: PersistedBackgroundTaskRecord[] = []
      let mutated = false
      for (let i = 0; i < doc.records.length; i++) {
        const existing = doc.records[i]
        const next = collected.get(existing.backgroundRecordId)
        if (!next) continue
        if (existing.lastKnownStatus !== 'orphaned' || existing.notificationState === 'dismissed') continue
        if (existing.revision !== next.expectedRevision) continue
        const updated: PersistedBackgroundTaskRecord = {
          ...cloneRecord(existing),
          liveness: 'unknown',
          outcome: 'unknown',
          fileClue: next.clue,
          revision: existing.revision + 1
        }
        doc.records[i] = updated
        changed.push(cloneRecord(updated))
        mutated = true
      }
      if (mutated) this.writeDocumentLocked(doc)
      else if (this.pendingProgress.size > 0) this.writeDocumentLocked(doc)
      return changed
    })
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = undefined
    }
    if (this.pendingProgress.size === 0) return
    this.withLedgerLock(() => {
      const doc = this.readDiskDocument()
      const applied = this.overlayPendingProgress(doc.records)
      if (applied) this.writeDocumentLocked(doc)
      else this.pendingProgress.clear()
    }, 150)
  }

  dispose(): void {
    this.disposed = true
    this.flush()
  }
}

/** 将某任务下未处置的孤儿后台任务台账投影为 Task.backgroundWait（phase='orphaned', canCompleteNow=false） */
export function buildOrphanedBackgroundWait(
  records: readonly PersistedBackgroundTaskRecord[]
): TaskBackgroundWait | undefined {
  const orphans = records
    .filter((record) => record.lastKnownStatus === 'orphaned' && record.notificationState !== 'dismissed')
    .sort((a, b) => a.startedAt - b.startedAt || a.backgroundRecordId.localeCompare(b.backgroundRecordId))
  if (orphans.length === 0) return undefined

  const providerIdCounts = new Map<string, number>()
  for (const record of orphans) {
    providerIdCounts.set(record.providerTaskId, (providerIdCounts.get(record.providerTaskId) ?? 0) + 1)
  }

  const seenItemIds = new Set<string>()
  const items: BackgroundTaskItem[] = []
  for (const record of orphans) {
    if (items.length >= MAX_BACKGROUND_WAIT_ITEMS) break
    const hasCollision = (providerIdCounts.get(record.providerTaskId) ?? 0) > 1
    let itemId = hasCollision
      ? `${record.providerTaskId.slice(0, 120)}:${record.runId.slice(0, 39)}`
      : record.providerTaskId.slice(0, 160)
    if (seenItemIds.has(itemId)) {
      itemId = record.backgroundRecordId.slice(0, 160)
    }
    if (seenItemIds.has(itemId)) continue
    seenItemIds.add(itemId)

    const itemLastActivityAt = Math.max(
      record.startedAt,
      record.lastProgressAt ?? 0,
      record.lastEvidenceAt ?? 0
    )
    items.push({
      taskId: itemId,
      label: sanitizeBackgroundLabel(record.label) || sanitizeBackgroundLabel(record.providerTaskId) || 'background-task',
      kind: record.kind,
      startedAt: record.startedAt,
      lastActivityAt: itemLastActivityAt,
      ...(record.lastOutputBytes !== undefined ? { outputBytes: record.lastOutputBytes } : {}),
      liveness: 'unknown',
      orphaned: true,
      ...(record.outputPath ? { outputPath: record.outputPath } : {}),
      ...(record.fileClue ? { fileClue: { ...record.fileClue } } : {})
    })
  }
  if (items.length === 0) return undefined

  const since = Math.min(...items.map((item) => item.startedAt))
  const lastActivityAt = Math.max(since, ...items.map((item) => item.lastActivityAt))
  return {
    since,
    tasks: items,
    lastActivityAt,
    canCompleteNow: false,
    phase: 'orphaned'
  }
}

function peekTaskRunningStatus(
  task: Task,
  deadRunIds: ReadonlySet<string> | undefined,
  peekOwnerState: (owner: ExecutionOwner | undefined) => OwnerState | undefined,
  expectedRunId?: string
): { active: boolean; needProbeOwner?: ExecutionOwner } {
  if (task.status !== 'running') return { active: false }
  if (expectedRunId !== undefined && task.runId !== expectedRunId) return { active: true }
  if (task.runId && deadRunIds?.has(task.runId)) return { active: false }
  const cached = peekOwnerState(task.executionOwner)
  if (cached === undefined && task.executionOwner) {
    // 锁内遇到未预热的新 executionOwner：绝不在锁内同步探活，交由锁外探测后重试
    return { active: true, needProbeOwner: task.executionOwner }
  }
  return { active: cached !== 'dead' }
}

function buildOrphanMonitorData(record: PersistedBackgroundTaskRecord, at: number, fileClue?: MonitorEventFileClue): MonitorEventData {
  return {
    schema: MONITOR_EVENT_SCHEMA_VERSION,
    monitorId: `bg:${record.runId}:${record.providerTaskId}`,
    monitorKind: 'background-task',
    phase: 'changed',
    target: {
      type: 'background-task',
      id: record.providerTaskId,
      ...(record.runId ? { runId: record.runId } : {}),
      label: record.label,
      kind: record.kind
    },
    liveness: 'unknown',
    progress: 'quiet',
    evidenceKind: 'process-identity',
    elapsedMs: Math.max(0, at - record.startedAt),
    reconciled: true,
    orphaned: true,
    ...(fileClue ? { fileClue } : {})
  }
}

function buildOrphanReconcileEventText(record: PersistedBackgroundTaskRecord, fileClue?: MonitorEventFileClue): string {
  const base = `启动对账：原宿主已退出，后台任务「${record.label}」失管，存活状态未知（不代表已死或已完成）`
  if (!fileClue) return base
  if (fileClue.exists) {
    const newOutputNote = fileClue.hasNewOutput === true ? '，检测到新输出' : ''
    return `${base}；已采集输出文件线索（${fileClue.bytes ?? 0} 字节${newOutputNote}，仅作文件线索参考，不代表进程存活）`
  }
  return `${base}；已检查输出文件线索（文件不存在或不可读，不代表进程状态）`
}

/**
 * 重启后对账后台任务持久化台账（§12 + §19.2）：
 * - 锁外按 (pid, instance) 去重探活原执行宿主，锁内零同步进程探测（遇到未捕获新 owner 时锁外探测后重试）；
 * - 原宿主仍存活（live）：只读观察不接管不写事件；
 * - 原宿主未知（unknown）且不在 deadRunIds：保守跳过不伪造；缺 executionOwner 时仅允许借用同 runId 任务的 owner；
 * - 原宿主已死（dead 或在 deadRunIds）：标 orphaned/unknown、采文件尾线索、写幂等 kind:'monitor' 事件并更新非活跃 running 任务的 backgroundWait 投影；
 * - 对先前已留存的未处置 orphaned 记录：刷新文件尾线索、按稳定 eventId 幂等补写缺失的对账审计事件（容忍 markOrphaned 与事件落盘之间的崩溃）并补全 backgroundWait 投影。
 */
export function reconcileBackgroundTasksOnStartup(deps: BackgroundReconcileDeps): BackgroundReconcileResult {
  const { store, backgroundStore, deadRunIds, pushEvent, notifyTaskChanged, hostInstanceId, probe } = deps
  const now = deps.now ?? (() => Date.now())

  const ownerStateCache = new Map<string, OwnerState>()
  const ownerKeyOf = (owner: ExecutionOwner | undefined): string | undefined => {
    if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || typeof owner.instance !== 'string' || !owner.instance) {
      return undefined
    }
    return `${owner.pid}:${owner.instance}`
  }
  const peekOwnerState = (owner: ExecutionOwner | undefined): OwnerState | undefined => {
    const key = ownerKeyOf(owner)
    if (!key) return 'unknown'
    return ownerStateCache.get(key)
  }
  const getOwnerState = (owner: ExecutionOwner | undefined): OwnerState => {
    const key = ownerKeyOf(owner)
    if (!key || !owner) return 'unknown'
    const cached = ownerStateCache.get(key)
    if (cached !== undefined) return cached
    const state = processOwnerState(owner, probe)
    ownerStateCache.set(key, state)
    return state
  }

  /** 带锁外探活重试的事务提交：确保 store.transaction 内绝不执行同步 processOwnerState */
  const commitOrphanAuditAndWait = (
    taskId: string,
    recordsToAudit: readonly PersistedBackgroundTaskRecord[],
    nextWait: TaskBackgroundWait | undefined,
    expectedRunId?: string
  ): { events: TaskEvent[]; task?: Task } => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let needProbe: ExecutionOwner | undefined
      const res = store.transaction((tx) => {
        const currentTask = tx.get(taskId)
        if (!currentTask) return undefined
        const addedEvents: TaskEvent[] = []
        for (const record of recordsToAudit) {
          const eventId = `monitor:reconcile:${record.backgroundRecordId}:orphaned`
          const at = record.reconciledAt ?? now()
          const prevCount = tx.get(taskId)?.eventCount ?? currentTask.eventCount
          const event = tx.appendEvent(taskId, {
            eventId,
            ts: at,
            kind: 'monitor',
            ...(record.runId ? { execution: { runId: record.runId } } : {}),
            text: buildOrphanReconcileEventText(record, record.fileClue),
            data: buildOrphanMonitorData(record, at, record.fileClue)
          })
          const postCount = tx.get(taskId)?.eventCount ?? prevCount
          if (event && postCount > prevCount) addedEvents.push(event)
        }
        const runningStatus = peekTaskRunningStatus(currentTask, deadRunIds, peekOwnerState, expectedRunId)
        if (runningStatus.needProbeOwner) {
          needProbe = runningStatus.needProbeOwner
          return { events: addedEvents, task: undefined }
        }
        let updatedTask: Task | undefined
        if (!runningStatus.active) {
          const latestTask = tx.get(taskId) ?? currentTask
          if (JSON.stringify(latestTask.backgroundWait ?? null) !== JSON.stringify(nextWait ?? null)) {
            updatedTask = tx.update(taskId, { backgroundWait: nextWait })
          }
        }
        return { events: addedEvents, task: updatedTask }
      })
      if (needProbe && attempt === 0) {
        // 先推本轮已落盘事件，再锁外探活并重试更新 backgroundWait
        if (res?.events.length) {
          for (const ev of res.events) pushEvent?.(taskId, ev)
        }
        getOwnerState(needProbe)
        continue
      }
      return res ?? { events: [] }
    }
    return { events: [] }
  }

  const tasksById = new Map(store.list().map((task) => [task.id, task]))
  // 在进入任何存储锁前预热所有 running 任务的 executionOwner 探活缓存，确保锁内零同步进程探测
  for (const task of tasksById.values()) {
    if (task.status === 'running' && task.executionOwner) getOwnerState(task.executionOwner)
  }
  const runningRecords = backgroundStore.list({ statuses: ['running'] })

  const observedLive: PersistedBackgroundTaskRecord[] = []
  const reconciledOrphaned: PersistedBackgroundTaskRecord[] = []
  const skippedUnknown: PersistedBackgroundTaskRecord[] = []

  for (const record of runningRecords) {
    const matchingTask = tasksById.get(record.taskId)
    // 严禁把新 run 的 executionOwner 借给缺 owner 的旧 run 记录：必须同 runId 才能回退
    const owner = record.executionOwner
      ?? (matchingTask && matchingTask.runId === record.runId ? matchingTask.executionOwner : undefined)
    const ownerState = getOwnerState(owner)
    if (ownerState === 'live') {
      observedLive.push(record)
      continue
    }
    const confirmedDead = ownerState === 'dead' || !!deadRunIds?.has(record.runId)
    if (!confirmedDead) {
      skippedUnknown.push(record)
      continue
    }

    const at = now()
    const fileClue = record.outputPath
      ? readBackgroundOutputClue(record.outputPath, {
          bytes: record.lastOutputBytes,
          mtimeMs: record.lastOutputMtimeMs
        })
      : undefined

    let orphanedRecord = backgroundStore.markOrphaned(record.backgroundRecordId, {
      reconciledAt: at,
      reconciledHost: hostInstanceId,
      ...(fileClue ? { fileClue } : {}),
      expectedRevision: record.revision
    })
    if (!orphanedRecord) {
      const latest = backgroundStore.get(record.backgroundRecordId)
      if (!latest || (latest.lastKnownStatus !== 'running' && latest.lastKnownStatus !== 'orphaned')) {
        continue
      }
      orphanedRecord = backgroundStore.markOrphaned(record.backgroundRecordId, {
        reconciledAt: at,
        reconciledHost: hostInstanceId,
        ...(fileClue ? { fileClue } : {}),
        expectedRevision: latest.revision
      })
      if (!orphanedRecord) continue
    }

    const allOrphanedForTask = backgroundStore.list({ taskId: orphanedRecord.taskId, statuses: ['orphaned'] })
    const nextWait = buildOrphanedBackgroundWait(allOrphanedForTask)
    const committed = commitOrphanAuditAndWait(orphanedRecord.taskId, [orphanedRecord], nextWait, orphanedRecord.runId)
    for (const ev of committed.events) pushEvent?.(orphanedRecord.taskId, ev)
    if (committed.task) notifyTaskChanged?.(committed.task)
    reconciledOrphaned.push(orphanedRecord)
  }

  // 对先前重启遗留的未处置 orphaned 记录：刷新输出文件尾线索、按稳定 eventId 幂等补写缺失审计事件
  // （容忍 markOrphaned 提交后、events.jsonl 落盘前崩溃）并补全缺失的 backgroundWait 投影
  const newlyOrphanedIds = new Set(reconciledOrphaned.map((record) => record.backgroundRecordId))
  const existingOrphanTaskIds = new Set<string>()
  for (const record of backgroundStore.list({ statuses: ['orphaned'] })) {
    if (record.notificationState !== 'dismissed' && !newlyOrphanedIds.has(record.backgroundRecordId)) {
      existingOrphanTaskIds.add(record.taskId)
    }
  }

  for (const taskId of existingOrphanTaskIds) {
    backgroundStore.refreshOrphanedClues(taskId, { excludeRecordIds: newlyOrphanedIds })
    const allOrphanedForTask = backgroundStore.list({ taskId, statuses: ['orphaned'] })
    const unDismissedExisting = allOrphanedForTask.filter(
      (record) => record.notificationState !== 'dismissed' && !newlyOrphanedIds.has(record.backgroundRecordId)
    )
    const expectedWait = buildOrphanedBackgroundWait(allOrphanedForTask)
    const committed = commitOrphanAuditAndWait(taskId, unDismissedExisting, expectedWait)
    for (const ev of committed.events) pushEvent?.(taskId, ev)
    if (committed.task) notifyTaskChanged?.(committed.task)
  }

  return {
    observedLive,
    reconciledOrphaned,
    skippedUnknown
  }
}
