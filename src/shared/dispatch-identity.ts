/**
 * P-1 协作调度身份与旁路派单账共享契约（main 与 renderer 共用）。
 *
 * 铁律：
 * - 纯 TypeScript：严禁 import node:*、electron 或 src/main/** 下任何文件；
 * - 归约与聚合均为纯函数：不调用 Date.now / 随机数，不原地修改入参，无变化返回原引用；
 * - P-1 仅记录事实，不替代既有去重、运行所有权、回灌与审核最终裁决语义。
 */
import type { RunTrigger, Task, TaskEvent, TaskStatus } from './types'
import { normalizeWriteScopeEntry, WRITE_SCOPE_MAX_ITEMS } from './write-scope'

// ---- 版本与裁剪上限常量 ----

export const DISPATCH_LEDGER_VERSION = 1 as const

/** 派单账保留跨度的目标上限（未关闭跨度不裁，超限时允许软超） */
export const DISPATCH_LEDGER_MAX_SPANS = 40
/** 派单账保留受理记录的目标上限（accepted 在途记录不裁，超限时允许软超） */
export const DISPATCH_LEDGER_MAX_RECORDS = 80
/** 派单账 JSON 序列化后的 UTF-8 字节上限（64 KiB） */
export const DISPATCH_LEDGER_MAX_BYTES = 64 * 1024

/** 每条受理记录在 attempts.recent 中保留的最近执行尝试上限 */
export const DISPATCH_ATTEMPT_RECENT_CAP = 4
/** 每条受理记录在 adoptions 中保留的最近跨 Run 收编历史上限（P-2） */
export const DISPATCH_ADOPTION_CAP = 4
/** 每条受理记录在 writeScope 中保留的归一路径上限（P-2 C v1） */
export const DISPATCH_WRITE_SCOPE_MAX_ITEMS = WRITE_SCOPE_MAX_ITEMS
/** 隔离原因最大字符数（P-2） */
export const DISPATCH_ISOLATED_REASON_MAX_CHARS = 120
/** 单行派单摘要最大字符数 */
export const DISPATCH_PROMPT_EXCERPT_MAX_CHARS = 40
/** 建单失败原因最大字符数 */
export const DISPATCH_FAIL_REASON_MAX_CHARS = 120
/** 受理前拒绝摘录最大字符数 */
export const DISPATCH_REJECT_REASON_MAX_CHARS = 80
/** 领队调度说明最大字符数 */
export const DISPATCH_DECISION_REASON_MAX_CHARS = 120

// ---- 标识前缀常量 ----

export const REQUEST_SPAN_ID_PREFIX = 'rsp_' as const
export const DISPATCH_BATCH_ID_PREFIX = 'bat_' as const
export const DISPATCH_ID_PREFIX = 'dsp_' as const
export const SEGMENT_ID_PREFIX = 'seg_' as const

export type DispatchIdentityPrefix =
  | typeof REQUEST_SPAN_ID_PREFIX
  | typeof DISPATCH_BATCH_ID_PREFIX
  | typeof DISPATCH_ID_PREFIX

// ---- 枚举常量与类型守卫 ----

export const DISPATCH_ATTEMPT_KINDS = ['initial', 'auto_retry', 'rerun', 'followup', 'user_followup'] as const
export type DispatchAttemptKind = (typeof DISPATCH_ATTEMPT_KINDS)[number]

export const DISPATCH_REJECT_CODES = ['awaiting_user', 'no_roster', 'budget', 'invalid_args', 'guard'] as const
export type DispatchRejectCode = (typeof DISPATCH_REJECT_CODES)[number]

export const DISPATCH_DECISIONS = ['delegate', 'self', 'defer'] as const
export type DispatchDecision = (typeof DISPATCH_DECISIONS)[number]

export const DISPATCH_TASK_TYPES = ['feature', 'bugfix', 'refactor', 'test', 'docs', 'research', 'other'] as const
export type DispatchTaskType = (typeof DISPATCH_TASK_TYPES)[number]

export const REQUEST_SPAN_ORIGINS = ['create', 'followup', 'inherited'] as const
export type RequestSpanOrigin = (typeof REQUEST_SPAN_ORIGINS)[number]

export const REQUEST_SPAN_CLOSE_STATES = ['settled', 'superseded', 'cancelled', 'incomplete'] as const
export type RequestSpanCloseState = (typeof REQUEST_SPAN_CLOSE_STATES)[number]

export const DISPATCH_RECORD_CHANNELS = ['mcp', 'prompt', 'borrow'] as const
export type DispatchRecordChannel = (typeof DISPATCH_RECORD_CHANNELS)[number]

export const DISPATCH_RECORD_STATES = ['accepted', 'linked', 'build_failed', 'abandoned'] as const
export type DispatchRecordState = (typeof DISPATCH_RECORD_STATES)[number]

/** P-2 B1 只读协作协议取值（'b1' = 派完可做只读工作，'legacy' = 现行派完结束回复） */
export const COLLAB_PROTOCOLS = ['b1', 'legacy'] as const
export type CollabProtocol = (typeof COLLAB_PROTOCOLS)[number]

/** P-2 恢复交接与跨 Run 收编触发原因 */
export const DISPATCH_ADOPTION_TRIGGERS = ['failure', 'superseded'] as const
export type DispatchAdoptionTrigger = (typeof DISPATCH_ADOPTION_TRIGGERS)[number]

/** P-2 跨 Run 恢复登记模式（R6-5）：full=同跨度可审可合；observe=新跨度仅等待/可读/可追问 */
export const DISPATCH_RECOVERY_MODES = ['full', 'observe'] as const
export type DispatchRecoveryMode = (typeof DISPATCH_RECOVERY_MODES)[number]

/** P-2 恢复交接票据三态生命周期（R6-3） */
export const RECOVERY_HANDOFF_TICKET_STATES = ['available', 'reserved', 'consumed'] as const
export type RecoveryHandoffTicketState = (typeof RECOVERY_HANDOFF_TICKET_STATES)[number]

/** P-2 迁移清洗遇到损坏恢复字段时的标准隔离原因（R6） */
export const DISPATCH_CORRUPTED_RECOVERY_REASON = '恢复字段损坏' as const

/** P-2 不可逆动作正向恢复屏障类型 */
export const DISPATCH_BARRIER_KINDS = ['review_started', 'integration_started'] as const
export type DispatchBarrierKind = (typeof DISPATCH_BARRIER_KINDS)[number]

export const DISPATCH_SUMMARY_VARIANTS = [
  'unavailable',
  'mixed',
  'created',
  'build_failed',
  'preparing',
  'aborted',
  'rejected',
  'investigate_only',
  'explained',
  'history',
  'none'
] as const
export type DispatchSummaryVariant = (typeof DISPATCH_SUMMARY_VARIANTS)[number]

const VALID_RUN_TRIGGERS: ReadonlySet<string> = new Set<RunTrigger>([
  'assignment', 'mention', 'autopilot', 'manual', 'handoff', 'meeting'
])

export function isDispatchAttemptKind(value: unknown): value is DispatchAttemptKind {
  return typeof value === 'string' && (DISPATCH_ATTEMPT_KINDS as readonly string[]).includes(value)
}

export function isDispatchRejectCode(value: unknown): value is DispatchRejectCode {
  return typeof value === 'string' && (DISPATCH_REJECT_CODES as readonly string[]).includes(value)
}

export function isDispatchDecision(value: unknown): value is DispatchDecision {
  return typeof value === 'string' && (DISPATCH_DECISIONS as readonly string[]).includes(value)
}

export function isDispatchTaskType(value: unknown): value is DispatchTaskType {
  return typeof value === 'string' && (DISPATCH_TASK_TYPES as readonly string[]).includes(value)
}

export function isRequestSpanOrigin(value: unknown): value is RequestSpanOrigin {
  return typeof value === 'string' && (REQUEST_SPAN_ORIGINS as readonly string[]).includes(value)
}

export function isRequestSpanCloseState(value: unknown): value is RequestSpanCloseState {
  return typeof value === 'string' && (REQUEST_SPAN_CLOSE_STATES as readonly string[]).includes(value)
}

export function isDispatchRecordChannel(value: unknown): value is DispatchRecordChannel {
  return typeof value === 'string' && (DISPATCH_RECORD_CHANNELS as readonly string[]).includes(value)
}

export function isDispatchRecordState(value: unknown): value is DispatchRecordState {
  return typeof value === 'string' && (DISPATCH_RECORD_STATES as readonly string[]).includes(value)
}

export function isCollabProtocol(value: unknown): value is CollabProtocol {
  return typeof value === 'string' && (COLLAB_PROTOCOLS as readonly string[]).includes(value)
}

export function isDispatchAdoptionTrigger(value: unknown): value is DispatchAdoptionTrigger {
  return typeof value === 'string' && (DISPATCH_ADOPTION_TRIGGERS as readonly string[]).includes(value)
}

export function isDispatchRecoveryMode(value: unknown): value is DispatchRecoveryMode {
  return typeof value === 'string' && (DISPATCH_RECOVERY_MODES as readonly string[]).includes(value)
}

export function isRecoveryHandoffTicketState(value: unknown): value is RecoveryHandoffTicketState {
  return typeof value === 'string' && (RECOVERY_HANDOFF_TICKET_STATES as readonly string[]).includes(value)
}

export function isDispatchBarrierKind(value: unknown): value is DispatchBarrierKind {
  return typeof value === 'string' && (DISPATCH_BARRIER_KINDS as readonly string[]).includes(value)
}

// ---- 集中文案表 ----

/** 受理前拒绝类别展示文案（单源定义，供聚合与渲染明细共用） */
export const DISPATCH_REJECT_CODE_LABELS: Readonly<Record<DispatchRejectCode, string>> = {
  budget: '额度不足',
  no_roster: '无可派队员',
  invalid_args: '参数缺失',
  awaiting_user: '等待用户答复',
  guard: '护栏拒绝'
}

/** 领队调度说明前缀文案 */
export const DISPATCH_DECISION_LABELS: Readonly<Record<DispatchDecision, string>> = {
  self: '自行处理',
  defer: '暂缓派单',
  delegate: '计划派单'
}

// ---- 核心持久化数据结构（对齐方案 §5.3.1） ----

export interface DispatchLedger {
  v: 1
  spans: RequestSpanRecord[]
  records: DispatchRecord[]
  pruned?: { spans: number; records: number }
}

export interface RequestSpanRejectionLast {
  code: DispatchRejectCode
  reason?: string
  at: number
}

export interface RequestSpanRejections {
  count: number
  byCode: Partial<Record<DispatchRejectCode, number>>
  last?: RequestSpanRejectionLast
}

export interface RequestSpanDecision {
  value: DispatchDecision
  reason?: string
  at: number
  runId?: string
}

export interface RequestSpanRecord {
  id: string
  segmentId: string
  origin: RequestSpanOrigin
  trigger?: RunTrigger
  openedAt: number
  openedRunId?: string
  /** 开跨度时本任务具备开发派单能力 */
  leaderCapable?: true
  closedAt?: number
  closeState?: RequestSpanCloseState
  /** 关闭时仍有未完成、未送达或失败未恢复的交付 */
  hasOutstanding?: true
  rejections?: RequestSpanRejections
  investigations?: number
  /** 领队调度说明（后写覆盖） */
  decision?: RequestSpanDecision
  /** 本跨度被裁掉的受理记录数 */
  recordsPruned?: number
  /** 本跨度有事实写入失败 */
  degraded?: true
  /** 开跨度时会话为 B1 开且是 MCP 领队时记录（用于 B1 指标分组；缺省按 legacy 统计） */
  collabProtocol?: 'b1'
}

export interface DispatchAttempt {
  childTaskId: string
  childRunId: string
  kind: DispatchAttemptKind
  startedAt: number
}

export interface DispatchRecordAttempts {
  first?: DispatchAttempt
  recent: DispatchAttempt[]
  counts: Partial<Record<DispatchAttemptKind, number>>
}

/** P-2 单次跨 Run 收编审计记录（每条受理记录最多保留最近 4 条） */
export interface DispatchAdoptionRecord {
  fromRunId: string
  toRunId: string
  at: number
  trigger: DispatchAdoptionTrigger
  /** 恢复登记模式：同跨度 full（可审可合），新跨度 observe（仅等待/可读/可追问） */
  mode: DispatchRecoveryMode
}

/** P-2 正向恢复屏障（审核或集成不可逆动作开始前写入；存在后禁止自动收编） */
export interface DispatchBarrierRecord {
  childRunId: string
  kind: DispatchBarrierKind
  at: number
}

/** P-2 显式隔离标记（一经标记，任何 Run 不再自动收编，保留现场待人工核对） */
export interface DispatchIsolatedRecord {
  reason: string
  at: number
}

/**
 * P-2 宿主内存一次性恢复交接票据（方案 §5.5.2 M2 / R6-3）：
 * - 置于 shared 契约中：零 Node/Electron 依赖，trigger 与 DispatchAdoptionRecord 同源，
 *   供 runner、child-spawner、测试及未来只读观测共享，不跨越主/渲染架构边界。
 * - 三态生命周期：available → reserved(reservedByRunId) → consumed。
 */
export interface RecoveryHandoffTicket {
  taskId: string
  fromRunId: string
  /** 连续失败时若更早跳仍有未结算 accepted 建单在途，保留其来源 runId 避免被新一跳覆盖 */
  additionalFromRunIds?: string[]
  trigger: DispatchAdoptionTrigger
  createdAt: number
  state: RecoveryHandoffTicketState
  reservedByRunId?: string
}

export interface DispatchRecord {
  dispatchId: string
  requestSpanId: string
  batchId: string
  originRunId: string
  originTurnId?: string
  /** 当前有效 owner Run（P-2 经恢复交接收编后更新；缺省等于 originRunId） */
  ownerRunId?: string
  /** P-2 受理时写入，表示具备恢复屏障能力；P-1 旧记录缺省，一律不自动收编 */
  protectable?: true
  /** 跨 Run 收编历史（最多 4 条，保留最近） */
  adoptions?: DispatchAdoptionRecord[]
  /** 不可逆动作正向恢复屏障（存在后禁止自动收编） */
  barrier?: DispatchBarrierRecord
  /** 显式隔离标记（一经标记，任何 Run 不再自动收编） */
  isolated?: DispatchIsolatedRecord
  /** 归一后的写入范围声明（精确文件或目录前缀，最多 32 项） */
  writeScope?: string[]
  /** 领队本 Run 是某次自动重试时，被重试的 Run（取得到才记） */
  retryOfRunId?: string
  /** 候选匹配键，P-1 只记录不参与去重 */
  requestKey: string
  requestKeyVersion: 1
  /** 最近一条同键既有记录的 dispatchId，纯观测证据 */
  shadowOf?: string
  /** 命中当时旧记录的状态 */
  shadowStateAtAccept?: string
  channel: DispatchRecordChannel
  borrowId?: string
  to: string
  /** 解析后的实际目标 agentId */
  agentId?: string
  /** sha256 前 16 位 hex */
  promptDigest: string
  /** 单行，40 字内 */
  promptExcerpt: string
  taskType?: DispatchTaskType
  acceptedAt: number
  state: DispatchRecordState
  /** 120 字内 */
  failReason?: string
  childTaskId?: string
  linkedAt?: number
  /** 仅统计落盘查重命中 */
  dedupHits?: number
  /** 执行尝试（recent 封顶 4） */
  attempts?: DispatchRecordAttempts
}

// ---- user 事件跨度戳 ----

/** 落在 TaskEvent(kind='user') 的 data.requestSpan 上 */
export interface RequestSpanStamp {
  id: string
  opened?: true
  leaderCapable?: true
}

// ---- 跨单端口入参类型（供第二轮 1B / 1C / 3 使用） ----

/** MCP 层受理前拒绝等旁路事实输入（McpRunBinding.recordDispatchFact） */
export type DispatchFactInput = {
  kind: 'dispatch_rejected'
  code: DispatchRejectCode
  reason?: string
  at?: number
}

/** 审核动作身份元数据（沿 runner issueOps.reviewStatus 透传至 WorkerReviewRecord.reviewActions） */
export interface ReviewActionMeta {
  dispatchId?: string
  requestSpanId?: string
  batchId?: string
  childRunId?: string
  deliveryVersion?: string
  reviewedHead?: string
  taskType?: DispatchTaskType
  followUpCount?: number
}

// ---- 内部基础工具 ----

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

/** 将文本压成单行并按码点钳制字数，避免截断代理对 */
export function clampDispatchText(raw: string | undefined, maxChars: number): string {
  if (typeof raw !== 'string' || maxChars <= 0) return ''
  const singleLine = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!singleLine) return ''
  const chars = Array.from(singleLine)
  if (chars.length <= maxChars) return singleLine
  return chars.slice(0, maxChars).join('').trim()
}

/** 生成单行、40 字内的派单正文摘录 */
export function makePromptExcerpt(prompt: string, maxChars = DISPATCH_PROMPT_EXCERPT_MAX_CHARS): string {
  return clampDispatchText(prompt, maxChars)
}

const sharedTextEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null

/** 计算字符串的 UTF-8 字节数（零 Node 依赖，main/renderer 共用） */
export function utf8ByteLength(text: string): number {
  if (sharedTextEncoder) return sharedTextEncoder.encode(text).byteLength
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else bytes += 3
  }
  return bytes
}

// ---- user 事件戳提取 ----

/** 从 TaskEvent(kind='user') 的 data.requestSpan 安全提取跨度戳；形状不合法返回 null */
export function extractRequestSpanStamp(event: Pick<TaskEvent, 'kind' | 'data'> | null | undefined): RequestSpanStamp | null {
  if (!event || event.kind !== 'user') return null
  if (!isPlainObject(event.data)) return null
  const raw = event.data.requestSpan
  if (!isPlainObject(raw)) return null
  const id = nonEmptyString(raw.id)
  if (!id) return null
  if (raw.opened !== undefined && typeof raw.opened !== 'boolean') return null
  if (raw.leaderCapable !== undefined && typeof raw.leaderCapable !== 'boolean') return null
  return {
    id,
    ...(raw.opened === true ? { opened: true as const } : {}),
    ...(raw.leaderCapable === true ? { leaderCapable: true as const } : {})
  }
}

// ---- renderer 安全的标识生成与 segmentId 派生 ----

export interface DispatchIdGeneratorOptions {
  /** 可选时间戳（ms）；用于确定性测试，缺省取 Date.now() */
  now?: number
  /** 可选随机字节源；缺省优先使用 globalThis.crypto.getRandomValues，最终回落 Math.random */
  randomBytes?: (length: number) => Uint8Array
}

/**
 * 生成带前缀的身份标识（`rsp_` / `bat_` / `dsp_`）。
 * 随机源选择：优先调用方注入的 `randomBytes`，其次使用 Web Crypto `globalThis.crypto.getRandomValues`
 * （浏览器渲染层与 Node 19+ 均原生可用、零 `node:crypto` 依赖），极端受限环境回落 `Math.random`。
 */
export function generateDispatchIdentityId(
  prefix: DispatchIdentityPrefix,
  options: DispatchIdGeneratorOptions = {}
): string {
  const tsNum = isNonNegativeFinite(options.now) ? Math.floor(options.now) : Date.now()
  const ts = tsNum.toString(36)
  const bytes = new Uint8Array(6)
  if (options.randomBytes) {
    const supplied = options.randomBytes(bytes.length)
    bytes.set(supplied.subarray(0, bytes.length))
  } else if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  let hex = ''
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0')
  return `${prefix}${ts}_${hex}`
}

export function createRequestSpanId(options?: DispatchIdGeneratorOptions): string {
  return generateDispatchIdentityId(REQUEST_SPAN_ID_PREFIX, options)
}

export function createDispatchBatchId(options?: DispatchIdGeneratorOptions): string {
  return generateDispatchIdentityId(DISPATCH_BATCH_ID_PREFIX, options)
}

export function createDispatchId(options?: DispatchIdGeneratorOptions): string {
  return generateDispatchIdentityId(DISPATCH_ID_PREFIX, options)
}

/** 确定性派生阶段标识：`seg_<本阶段顶层 Task id>` */
export function deriveSegmentId(stageTopTaskId: string): string {
  const trimmed = nonEmptyString(stageTopTaskId)
  if (!trimmed) throw new Error('stageTopTaskId must be a non-empty string')
  return `${SEGMENT_ID_PREFIX}${trimmed}`
}

// ---- 空账构造与裁剪 ----

export function createEmptyDispatchLedger(): DispatchLedger {
  return { v: DISPATCH_LEDGER_VERSION, spans: [], records: [] }
}

export interface DispatchLedgerPruneLimits {
  maxSpans?: number
  maxRecords?: number
  maxBytes?: number
}

function isSpanClosed(span: RequestSpanRecord): boolean {
  return span.closedAt !== undefined || span.closeState !== undefined
}

function buildLedgerWithPruned(
  base: DispatchLedger,
  spans: RequestSpanRecord[],
  records: DispatchRecord[],
  newlyPrunedSpans: number,
  newlyPrunedRecords: number
): DispatchLedger {
  const totalPrunedSpans = (base.pruned?.spans ?? 0) + newlyPrunedSpans
  const totalPrunedRecords = (base.pruned?.records ?? 0) + newlyPrunedRecords
  const hasPruned = base.pruned !== undefined || totalPrunedSpans > 0 || totalPrunedRecords > 0
  return {
    v: DISPATCH_LEDGER_VERSION,
    spans,
    records,
    ...(hasPruned ? { pruned: { spans: totalPrunedSpans, records: totalPrunedRecords } } : {})
  }
}

/**
 * 裁剪派单账至目标上限（默认 40 跨度 / 80 记录 / 64 KiB UTF-8 字节）。
 *
 * 规则：
 * - `state === 'accepted'` 的在途记录永不裁剪；
 * - 未关闭跨度永不裁剪；仍挂有 `accepted` 记录的已关闭跨度也不裁剪；
 * - 裁剪优先次序：
 *   1) 已关闭跨度（及孤儿跨度）中已结算（非 accepted）记录（按跨度最早、记录最早优先）；
 *   2) 最早的已关闭跨度（且不含 accepted 记录，随跨度连带清理其剩余已结算记录）；
 *   3) 若仍超记录数或字节上限，再裁未关闭跨度中最早的已结算记录（跨度本身保留并累计 recordsPruned）；
 *   4) 若仅剩未关闭跨度与 accepted 记录仍超限，允许软超。
 * - 无裁剪发生时返回原引用。
 */
export function pruneDispatchLedger(
  ledger: DispatchLedger,
  limits: DispatchLedgerPruneLimits = {}
): DispatchLedger {
  const maxSpans = limits.maxSpans ?? DISPATCH_LEDGER_MAX_SPANS
  const maxRecords = limits.maxRecords ?? DISPATCH_LEDGER_MAX_RECORDS
  const maxBytes = limits.maxBytes ?? DISPATCH_LEDGER_MAX_BYTES

  if (
    ledger.spans.length <= maxSpans
    && ledger.records.length <= maxRecords
    && utf8ByteLength(JSON.stringify(ledger)) <= maxBytes
  ) {
    return ledger
  }

  let spans = ledger.spans.slice()
  let records = ledger.records.slice()
  const clonedSpanIds = new Set<string>()
  let newlyPrunedSpans = 0
  let newlyPrunedRecords = 0

  const getSpanIndexMap = () => {
    const map = new Map<string, { span: RequestSpanRecord; idx: number }>()
    for (let i = 0; i < spans.length; i++) map.set(spans[i].id, { span: spans[i], idx: i })
    return map
  }

  const incrementSpanRecordsPruned = (spanId: string, delta: number) => {
    if (delta <= 0) return
    const idx = spans.findIndex((s) => s.id === spanId)
    if (idx < 0) return
    const target = spans[idx]
    if (!clonedSpanIds.has(spanId)) {
      spans[idx] = { ...target, recordsPruned: (target.recordsPruned ?? 0) + delta }
      clonedSpanIds.add(spanId)
    } else {
      spans[idx].recordsPruned = (spans[idx].recordsPruned ?? 0) + delta
    }
  }

  const findNextClosedSettledRecordIndex = (): number => {
    const spanMap = getSpanIndexMap()
    let bestIdx = -1
    let bestOrphan = false
    let bestSpanOpened = Infinity
    let bestSpanOrder = Infinity
    let bestAcceptedAt = Infinity
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      if (rec.state === 'accepted') continue
      const entry = spanMap.get(rec.requestSpanId)
      if (entry && !isSpanClosed(entry.span)) continue
      const isOrphan = !entry
      const spanOpened = entry ? entry.span.openedAt : -1
      const spanOrder = entry ? entry.idx : -1
      const better = bestIdx < 0
        || (isOrphan && !bestOrphan)
        || (isOrphan === bestOrphan && (
          spanOpened < bestSpanOpened
          || (spanOpened === bestSpanOpened && (
            spanOrder < bestSpanOrder
            || (spanOrder === bestSpanOrder && rec.acceptedAt < bestAcceptedAt)
          ))
        ))
      if (better) {
        bestIdx = i
        bestOrphan = isOrphan
        bestSpanOpened = spanOpened
        bestSpanOrder = spanOrder
        bestAcceptedAt = rec.acceptedAt
      }
    }
    return bestIdx
  }

  const findNextOpenSettledRecordIndex = (): number => {
    const spanMap = getSpanIndexMap()
    let bestIdx = -1
    let bestSpanOpened = Infinity
    let bestSpanOrder = Infinity
    let bestAcceptedAt = Infinity
    for (let i = 0; i < records.length; i++) {
      const rec = records[i]
      if (rec.state === 'accepted') continue
      const entry = spanMap.get(rec.requestSpanId)
      if (!entry || isSpanClosed(entry.span)) continue
      const better = bestIdx < 0
        || entry.span.openedAt < bestSpanOpened
        || (entry.span.openedAt === bestSpanOpened && (
          entry.idx < bestSpanOrder
          || (entry.idx === bestSpanOrder && rec.acceptedAt < bestAcceptedAt)
        ))
      if (better) {
        bestIdx = i
        bestSpanOpened = entry.span.openedAt
        bestSpanOrder = entry.idx
        bestAcceptedAt = rec.acceptedAt
      }
    }
    return bestIdx
  }

  const findNextPrunableClosedSpanIndex = (): number => {
    const spansWithAccepted = new Set<string>()
    for (let i = 0; i < records.length; i++) {
      if (records[i].state === 'accepted') spansWithAccepted.add(records[i].requestSpanId)
    }
    let bestIdx = -1
    let bestOpenedAt = Infinity
    let bestClosedAt = Infinity
    for (let i = 0; i < spans.length; i++) {
      const span = spans[i]
      if (!isSpanClosed(span)) continue
      if (spansWithAccepted.has(span.id)) continue
      const closedAt = span.closedAt ?? Infinity
      const better = bestIdx < 0
        || span.openedAt < bestOpenedAt
        || (span.openedAt === bestOpenedAt && closedAt < bestClosedAt)
      if (better) {
        bestIdx = i
        bestOpenedAt = span.openedAt
        bestClosedAt = closedAt
      }
    }
    return bestIdx
  }

  const pruneRecordAt = (recordIdx: number) => {
    const [removed] = records.splice(recordIdx, 1)
    newlyPrunedRecords += 1
    incrementSpanRecordsPruned(removed.requestSpanId, 1)
  }

  const pruneSpanAt = (spanIdx: number) => {
    const [removedSpan] = spans.splice(spanIdx, 1)
    clonedSpanIds.delete(removedSpan.id)
    newlyPrunedSpans += 1
    // 连带移除该已关闭跨度的全部已结算记录（该跨度已确认不含 accepted 记录）
    let removedRecs = 0
    records = records.filter((rec) => {
      if (rec.requestSpanId === removedSpan.id) {
        removedRecs += 1
        return false
      }
      return true
    })
    newlyPrunedRecords += removedRecs
  }

  // 阶段 1：记录数超限时，先裁已关闭跨度里的已结算记录
  while (records.length > maxRecords) {
    const idx = findNextClosedSettledRecordIndex()
    if (idx < 0) break
    pruneRecordAt(idx)
  }

  // 阶段 2：跨度数超限时，裁最早的已关闭跨度（不含 accepted 记录）
  while (spans.length > maxSpans) {
    const idx = findNextPrunableClosedSpanIndex()
    if (idx < 0) break
    pruneSpanAt(idx)
  }

  // 阶段 3：若记录数仍超限（单一或若干未关闭跨度内已结算记录超 80），再裁未关闭跨度内最早的已结算记录
  while (records.length > maxRecords) {
    const idx = findNextOpenSettledRecordIndex()
    if (idx < 0) break
    pruneRecordAt(idx)
  }

  // 阶段 4：整账 UTF-8 字节数仍超 64 KiB 时，按相同次序继续裁剪直至合规或无可裁项
  let candidate = buildLedgerWithPruned(ledger, spans, records, newlyPrunedSpans, newlyPrunedRecords)
  while (utf8ByteLength(JSON.stringify(candidate)) > maxBytes) {
    const closedRecIdx = findNextClosedSettledRecordIndex()
    if (closedRecIdx >= 0) {
      pruneRecordAt(closedRecIdx)
    } else {
      const closedSpanIdx = findNextPrunableClosedSpanIndex()
      if (closedSpanIdx >= 0) {
        pruneSpanAt(closedSpanIdx)
      } else {
        const openRecIdx = findNextOpenSettledRecordIndex()
        if (openRecIdx >= 0) {
          pruneRecordAt(openRecIdx)
        } else {
          break
        }
      }
    }
    candidate = buildLedgerWithPruned(ledger, spans, records, newlyPrunedSpans, newlyPrunedRecords)
  }

  if (newlyPrunedSpans === 0 && newlyPrunedRecords === 0) return ledger
  return candidate
}

// ---- 迁移清洗 ----

function normalizeDispatchAttempt(raw: unknown): DispatchAttempt | undefined {
  if (!isPlainObject(raw)) return undefined
  const childTaskId = nonEmptyString(raw.childTaskId)
  const childRunId = nonEmptyString(raw.childRunId)
  if (!childTaskId || !childRunId || !isDispatchAttemptKind(raw.kind) || !isNonNegativeFinite(raw.startedAt)) {
    return undefined
  }
  return {
    childTaskId,
    childRunId,
    kind: raw.kind,
    startedAt: raw.startedAt
  }
}

function normalizeSpanRecord(raw: unknown): { span?: RequestSpanRecord; sanitized: boolean } {
  if (!isPlainObject(raw)) return { sanitized: true }
  const id = nonEmptyString(raw.id)
  const segmentId = nonEmptyString(raw.segmentId)
  if (!id || !segmentId || !isRequestSpanOrigin(raw.origin) || !isNonNegativeFinite(raw.openedAt)) {
    return { sanitized: true }
  }

  let sanitized = false
  const span: RequestSpanRecord = {
    id,
    segmentId,
    origin: raw.origin,
    openedAt: raw.openedAt
  }

  if (raw.trigger !== undefined) {
    if (typeof raw.trigger === 'string' && VALID_RUN_TRIGGERS.has(raw.trigger)) {
      span.trigger = raw.trigger as RunTrigger
    } else {
      sanitized = true
    }
  }
  if (raw.openedRunId !== undefined) {
    const openedRunId = nonEmptyString(raw.openedRunId)
    if (openedRunId) span.openedRunId = openedRunId
    else sanitized = true
  }
  if (raw.leaderCapable !== undefined) {
    if (raw.leaderCapable === true) span.leaderCapable = true
    else if (raw.leaderCapable !== false) sanitized = true
  }
  if (raw.closedAt !== undefined) {
    if (isNonNegativeFinite(raw.closedAt)) span.closedAt = raw.closedAt
    else sanitized = true
  }
  if (raw.closeState !== undefined) {
    if (isRequestSpanCloseState(raw.closeState)) span.closeState = raw.closeState
    else sanitized = true
  }
  if (raw.hasOutstanding !== undefined) {
    if (raw.hasOutstanding === true) span.hasOutstanding = true
    else if (raw.hasOutstanding !== false) sanitized = true
  }
  if (raw.rejections !== undefined) {
    if (isPlainObject(raw.rejections) && isNonNegativeInt(raw.rejections.count) && isPlainObject(raw.rejections.byCode)) {
      const byCode: Partial<Record<DispatchRejectCode, number>> = {}
      for (const code of DISPATCH_REJECT_CODES) {
        const val = raw.rejections.byCode[code]
        if (val === undefined) continue
        if (isPositiveInt(val)) byCode[code] = val
        else sanitized = true
      }
      for (const key of Object.keys(raw.rejections.byCode)) {
        if (!isDispatchRejectCode(key)) sanitized = true
      }
      let last: RequestSpanRejectionLast | undefined
      if (raw.rejections.last !== undefined) {
        if (
          isPlainObject(raw.rejections.last)
          && isDispatchRejectCode(raw.rejections.last.code)
          && isNonNegativeFinite(raw.rejections.last.at)
        ) {
          const reason = raw.rejections.last.reason !== undefined
            ? clampDispatchText(typeof raw.rejections.last.reason === 'string' ? raw.rejections.last.reason : undefined, DISPATCH_REJECT_REASON_MAX_CHARS)
            : ''
          if (raw.rejections.last.reason !== undefined && typeof raw.rejections.last.reason !== 'string') sanitized = true
          last = {
            code: raw.rejections.last.code,
            ...(reason ? { reason } : {}),
            at: raw.rejections.last.at
          }
        } else {
          sanitized = true
        }
      }
      if (raw.rejections.count > 0) {
        span.rejections = {
          count: raw.rejections.count,
          byCode,
          ...(last ? { last } : {})
        }
      }
    } else {
      sanitized = true
    }
  }
  if (raw.investigations !== undefined) {
    if (isNonNegativeInt(raw.investigations)) {
      if (raw.investigations > 0) span.investigations = raw.investigations
    } else {
      sanitized = true
    }
  }
  if (raw.decision !== undefined) {
    if (isPlainObject(raw.decision) && isDispatchDecision(raw.decision.value) && isNonNegativeFinite(raw.decision.at)) {
      const reason = raw.decision.reason !== undefined
        ? clampDispatchText(typeof raw.decision.reason === 'string' ? raw.decision.reason : undefined, DISPATCH_DECISION_REASON_MAX_CHARS)
        : ''
      if (raw.decision.reason !== undefined && typeof raw.decision.reason !== 'string') sanitized = true
      const runId = raw.decision.runId !== undefined ? nonEmptyString(raw.decision.runId) : undefined
      if (raw.decision.runId !== undefined && !runId) sanitized = true
      span.decision = {
        value: raw.decision.value,
        ...(reason ? { reason } : {}),
        at: raw.decision.at,
        ...(runId ? { runId } : {})
      }
    } else {
      sanitized = true
    }
  }
  if (raw.recordsPruned !== undefined) {
    if (isNonNegativeInt(raw.recordsPruned)) {
      if (raw.recordsPruned > 0) span.recordsPruned = raw.recordsPruned
    } else {
      sanitized = true
    }
  }
  if (raw.degraded !== undefined) {
    if (raw.degraded === true) span.degraded = true
    else if (raw.degraded !== false) sanitized = true
  }
  if (raw.collabProtocol !== undefined) {
    if (raw.collabProtocol === 'b1') span.collabProtocol = 'b1'
    else sanitized = true
  }

  return { span, sanitized }
}

function normalizeDispatchRecord(raw: unknown): { record?: DispatchRecord; sanitized: boolean; requestSpanId?: string } {
  if (!isPlainObject(raw)) return { sanitized: true }
  const dispatchId = nonEmptyString(raw.dispatchId)
  const requestSpanId = nonEmptyString(raw.requestSpanId)
  const batchId = nonEmptyString(raw.batchId)
  const originRunId = nonEmptyString(raw.originRunId)
  const requestKey = nonEmptyString(raw.requestKey)
  const to = nonEmptyString(raw.to)
  const promptDigest = nonEmptyString(raw.promptDigest)
  if (
    !dispatchId
    || !requestSpanId
    || !batchId
    || !originRunId
    || !requestKey
    || raw.requestKeyVersion !== 1
    || !isDispatchRecordChannel(raw.channel)
    || !to
    || !promptDigest
    || typeof raw.promptExcerpt !== 'string'
    || !isNonNegativeFinite(raw.acceptedAt)
    || !isDispatchRecordState(raw.state)
  ) {
    return { sanitized: true, ...(requestSpanId ? { requestSpanId } : {}) }
  }

  let sanitized = false
  let recoveryFieldCorrupted = false
  const record: DispatchRecord = {
    dispatchId,
    requestSpanId,
    batchId,
    originRunId,
    requestKey,
    requestKeyVersion: 1,
    channel: raw.channel,
    to,
    promptDigest,
    promptExcerpt: makePromptExcerpt(raw.promptExcerpt),
    acceptedAt: raw.acceptedAt,
    state: raw.state
  }

  if (raw.originTurnId !== undefined) {
    const v = nonEmptyString(raw.originTurnId)
    if (v) record.originTurnId = v
    else sanitized = true
  }
  if (raw.ownerRunId !== undefined) {
    const v = nonEmptyString(raw.ownerRunId)
    if (v) record.ownerRunId = v
    else {
      sanitized = true
      recoveryFieldCorrupted = true
    }
  }
  if (raw.protectable !== undefined) {
    if (raw.protectable === true) record.protectable = true
    else if (raw.protectable !== false) sanitized = true
  }
  if (raw.adoptions !== undefined) {
    if (Array.isArray(raw.adoptions)) {
      const cleanedAdoptions: DispatchAdoptionRecord[] = []
      for (const item of raw.adoptions) {
        if (!isPlainObject(item)) {
          sanitized = true
          recoveryFieldCorrupted = true
          continue
        }
        const fromRunId = nonEmptyString(item.fromRunId)
        const toRunId = nonEmptyString(item.toRunId)
        if (
          !fromRunId
          || !toRunId
          || !isNonNegativeFinite(item.at)
          || !isDispatchAdoptionTrigger(item.trigger)
          || !isDispatchRecoveryMode(item.mode)
        ) {
          sanitized = true
          recoveryFieldCorrupted = true
          continue
        }
        cleanedAdoptions.push({ fromRunId, toRunId, at: item.at, trigger: item.trigger, mode: item.mode })
      }
      if (cleanedAdoptions.length > DISPATCH_ADOPTION_CAP) {
        sanitized = true
      }
      const capped = cleanedAdoptions.slice(-DISPATCH_ADOPTION_CAP)
      if (capped.length > 0) record.adoptions = capped
    } else {
      sanitized = true
      recoveryFieldCorrupted = true
    }
  }
  if (raw.barrier !== undefined) {
    if (
      isPlainObject(raw.barrier)
      && nonEmptyString(raw.barrier.childRunId)
      && isDispatchBarrierKind(raw.barrier.kind)
      && isNonNegativeFinite(raw.barrier.at)
    ) {
      record.barrier = {
        childRunId: nonEmptyString(raw.barrier.childRunId)!,
        kind: raw.barrier.kind,
        at: raw.barrier.at
      }
    } else {
      sanitized = true
      recoveryFieldCorrupted = true
    }
  }
  if (raw.isolated !== undefined) {
    if (
      isPlainObject(raw.isolated)
      && typeof raw.isolated.reason === 'string'
      && isNonNegativeFinite(raw.isolated.at)
    ) {
      const reason = clampDispatchText(raw.isolated.reason, DISPATCH_ISOLATED_REASON_MAX_CHARS)
      if (reason) {
        record.isolated = { reason, at: raw.isolated.at }
      } else {
        sanitized = true
        recoveryFieldCorrupted = true
      }
    } else {
      sanitized = true
      recoveryFieldCorrupted = true
    }
  }
  // R6 失败关闭：任一恢复字段（ownerRunId / adoptions / barrier / isolated）损坏时，
  // 绝不能删字段后保留可恢复性——撤销 protectable 并标记 isolated（原因「恢复字段损坏」）。
  if (recoveryFieldCorrupted) {
    delete record.protectable
    if (!record.isolated) {
      record.isolated = { reason: DISPATCH_CORRUPTED_RECOVERY_REASON, at: record.acceptedAt }
    }
  }
  if (raw.writeScope !== undefined) {
    if (Array.isArray(raw.writeScope)) {
      const normalizedEntries: string[] = []
      const seen = new Set<string>()
      for (const item of raw.writeScope) {
        if (typeof item !== 'string') {
          sanitized = true
          continue
        }
        // 落盘清洗采用大小写敏感精确归一，保证跨平台迁移确定性与幂等性
        const parsed = normalizeWriteScopeEntry(item, 'linux')
        if (!parsed.ok) {
          sanitized = true
          continue
        }
        if (parsed.entry.path !== item) sanitized = true
        if (seen.has(parsed.entry.path)) {
          sanitized = true
          continue
        }
        seen.add(parsed.entry.path)
        if (normalizedEntries.length >= DISPATCH_WRITE_SCOPE_MAX_ITEMS) {
          sanitized = true
          continue
        }
        normalizedEntries.push(parsed.entry.path)
      }
      if (normalizedEntries.length > 0) record.writeScope = normalizedEntries
    } else {
      sanitized = true
    }
  }
  if (raw.retryOfRunId !== undefined) {
    const v = nonEmptyString(raw.retryOfRunId)
    if (v) record.retryOfRunId = v
    else sanitized = true
  }
  if (raw.shadowOf !== undefined) {
    const v = nonEmptyString(raw.shadowOf)
    if (v) record.shadowOf = v
    else sanitized = true
  }
  if (raw.shadowStateAtAccept !== undefined) {
    const v = nonEmptyString(raw.shadowStateAtAccept)
    if (v) record.shadowStateAtAccept = v
    else sanitized = true
  }
  if (raw.borrowId !== undefined) {
    const v = nonEmptyString(raw.borrowId)
    if (v) record.borrowId = v
    else sanitized = true
  }
  if (raw.agentId !== undefined) {
    const v = nonEmptyString(raw.agentId)
    if (v) record.agentId = v
    else sanitized = true
  }
  if (raw.taskType !== undefined) {
    if (isDispatchTaskType(raw.taskType)) record.taskType = raw.taskType
    else sanitized = true
  }
  if (raw.failReason !== undefined) {
    if (typeof raw.failReason === 'string') {
      const cleaned = clampDispatchText(raw.failReason, DISPATCH_FAIL_REASON_MAX_CHARS)
      if (cleaned) record.failReason = cleaned
    } else {
      sanitized = true
    }
  }
  if (raw.childTaskId !== undefined) {
    const v = nonEmptyString(raw.childTaskId)
    if (v) record.childTaskId = v
    else sanitized = true
  }
  if (raw.linkedAt !== undefined) {
    if (isNonNegativeFinite(raw.linkedAt)) record.linkedAt = raw.linkedAt
    else sanitized = true
  }
  if (raw.dedupHits !== undefined) {
    if (isNonNegativeInt(raw.dedupHits)) {
      if (raw.dedupHits > 0) record.dedupHits = raw.dedupHits
    } else {
      sanitized = true
    }
  }
  if (raw.attempts !== undefined) {
    if (isPlainObject(raw.attempts) && Array.isArray(raw.attempts.recent) && isPlainObject(raw.attempts.counts)) {
      let first: DispatchAttempt | undefined
      if (raw.attempts.first !== undefined) {
        first = normalizeDispatchAttempt(raw.attempts.first)
        if (!first) sanitized = true
      }
      const recent: DispatchAttempt[] = []
      for (const item of raw.attempts.recent) {
        const normalized = normalizeDispatchAttempt(item)
        if (normalized) recent.push(normalized)
        else sanitized = true
      }
      const cappedRecent = recent.length > DISPATCH_ATTEMPT_RECENT_CAP
        ? (sanitized = true, recent.slice(-DISPATCH_ATTEMPT_RECENT_CAP))
        : recent
      const counts: Partial<Record<DispatchAttemptKind, number>> = {}
      for (const kind of DISPATCH_ATTEMPT_KINDS) {
        const val = raw.attempts.counts[kind]
        if (val === undefined) continue
        if (isPositiveInt(val)) counts[kind] = val
        else sanitized = true
      }
      for (const key of Object.keys(raw.attempts.counts)) {
        if (!isDispatchAttemptKind(key)) sanitized = true
      }
      if (first || cappedRecent.length > 0 || Object.keys(counts).length > 0) {
        record.attempts = {
          ...(first ? { first } : {}),
          recent: cappedRecent,
          counts
        }
      }
    } else {
      sanitized = true
    }
  }

  return { record, sanitized, requestSpanId }
}

/**
 * 迁移与落盘形状清洗：
 * - 整体不是对象、版本不为 1、或 `spans`/`records` 非数组时返回 `undefined`；
 * - 单条跨度或记录形状非法时剔除该条并保留其余合法条目；
 * - 清洗降级按跨度作用域标记（不在账上持久化整账级 `sanitized` 标记）：
 *   - 能确定所属跨度的（被保留跨度自身字段被修复，或被剔除/修复的记录带有可读 `requestSpanId` 且该跨度在账里）：
 *     仅把该跨度标 `degraded: true`；
 *   - 确定不了所属跨度的（记录不可解析或其跨度不在账里、跨度本身被剔除、重复 id、`pruned` 计数损坏、
 *     或读到旧数据中的 `sanitized: true`）：把清洗时在账的全部跨度标 `degraded: true`（并丢弃旧 `sanitized` 键）。
 * - 清洗之后新开的跨度不受影响；对已清洗结果重复执行幂等；重建为确定键序，保证重复迁移输出逐字节一致。
 */
export function normalizeDispatchLedger(raw: unknown): DispatchLedger | undefined {
  if (!isPlainObject(raw)) return undefined
  if (raw.v !== DISPATCH_LEDGER_VERSION) return undefined
  if (!Array.isArray(raw.spans) || !Array.isArray(raw.records)) return undefined

  let degradeAllSpans = raw.sanitized === true
  if (raw.sanitized !== undefined && typeof raw.sanitized !== 'boolean') degradeAllSpans = true
  const degradedSpanIds = new Set<string>()

  const spans: RequestSpanRecord[] = []
  const seenSpanIds = new Set<string>()
  for (const entry of raw.spans) {
    const res = normalizeSpanRecord(entry)
    if (!res.span) {
      degradeAllSpans = true
      continue
    }
    if (seenSpanIds.has(res.span.id)) {
      degradeAllSpans = true
      continue
    }
    seenSpanIds.add(res.span.id)
    if (res.sanitized) degradedSpanIds.add(res.span.id)
    spans.push(res.span)
  }

  const records: DispatchRecord[] = []
  const seenDispatchIds = new Set<string>()
  for (const entry of raw.records) {
    const res = normalizeDispatchRecord(entry)
    if (!res.record) {
      if (res.requestSpanId && seenSpanIds.has(res.requestSpanId)) {
        degradedSpanIds.add(res.requestSpanId)
      } else {
        degradeAllSpans = true
      }
      continue
    }
    if (seenDispatchIds.has(res.record.dispatchId)) {
      degradeAllSpans = true
      continue
    }
    seenDispatchIds.add(res.record.dispatchId)
    if (res.sanitized) {
      if (seenSpanIds.has(res.record.requestSpanId)) {
        degradedSpanIds.add(res.record.requestSpanId)
      } else {
        degradeAllSpans = true
      }
    }
    records.push(res.record)
  }

  let pruned: { spans: number; records: number } | undefined
  if (raw.pruned !== undefined) {
    if (isPlainObject(raw.pruned) && isNonNegativeInt(raw.pruned.spans) && isNonNegativeInt(raw.pruned.records)) {
      pruned = { spans: raw.pruned.spans, records: raw.pruned.records }
    } else {
      degradeAllSpans = true
    }
  }

  if (degradeAllSpans) {
    for (const span of spans) span.degraded = true
  } else if (degradedSpanIds.size > 0) {
    for (const span of spans) {
      if (degradedSpanIds.has(span.id)) span.degraded = true
    }
  }

  return {
    v: DISPATCH_LEDGER_VERSION,
    spans,
    records,
    ...(pruned ? { pruned } : {})
  }
}

// ---- 纯归约函数（无 Date.now / 无随机数 / 不可变 / 无变化返回原引用） ----

export interface OpenRequestSpanInput {
  id: string
  segmentId: string
  origin: RequestSpanOrigin
  openedAt: number
  trigger?: RunTrigger
  openedRunId?: string
  leaderCapable?: boolean
  /** 仅当显式传入 'b1' 时落账，'legacy' 或缺省时省略键保持兼容 */
  collabProtocol?: CollabProtocol
}

/** 开跨度（按 id 幂等；若 ledger 为 undefined 则新建 v1 账） */
export function openRequestSpan(
  ledger: DispatchLedger | undefined,
  input: OpenRequestSpanInput
): DispatchLedger {
  const base = ledger ?? createEmptyDispatchLedger()
  const id = nonEmptyString(input.id)
  const segmentId = nonEmptyString(input.segmentId)
  if (!id || !segmentId || !isRequestSpanOrigin(input.origin) || !isNonNegativeFinite(input.openedAt)) {
    return base
  }
  if (base.spans.some((span) => span.id === id)) return base

  const openedRunId = nonEmptyString(input.openedRunId)
  const nextSpan: RequestSpanRecord = {
    id,
    segmentId,
    origin: input.origin,
    ...(input.trigger && VALID_RUN_TRIGGERS.has(input.trigger) ? { trigger: input.trigger } : {}),
    openedAt: input.openedAt,
    ...(openedRunId ? { openedRunId } : {}),
    ...(input.leaderCapable ? { leaderCapable: true as const } : {}),
    ...(input.collabProtocol === 'b1' ? { collabProtocol: 'b1' as const } : {})
  }
  const next: DispatchLedger = {
    ...base,
    spans: [...base.spans, nextSpan]
  }
  return pruneDispatchLedger(next)
}

export interface CloseRequestSpanInput {
  requestSpanId: string
  closedAt: number
  closeState: RequestSpanCloseState
  hasOutstanding?: boolean
}

export function closeRequestSpan(ledger: DispatchLedger, input: CloseRequestSpanInput): DispatchLedger
export function closeRequestSpan(ledger: DispatchLedger | undefined, input: CloseRequestSpanInput): DispatchLedger | undefined
export function closeRequestSpan(
  ledger: DispatchLedger | undefined,
  input: CloseRequestSpanInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  if (!isRequestSpanCloseState(input.closeState) || !isNonNegativeFinite(input.closedAt)) return ledger
  const idx = ledger.spans.findIndex((span) => span.id === input.requestSpanId)
  if (idx < 0) return ledger
  const current = ledger.spans[idx]
  // 已关闭跨度保持首次终态，不重复改写
  if (isSpanClosed(current)) return ledger

  const updatedSpan: RequestSpanRecord = {
    ...current,
    closedAt: input.closedAt,
    closeState: input.closeState,
    ...(input.hasOutstanding === true ? { hasOutstanding: true as const } : {})
  }
  const spans = ledger.spans.slice()
  spans[idx] = updatedSpan
  return pruneDispatchLedger({ ...ledger, spans })
}

export interface RecordDispatchAcceptedInput {
  dispatchId: string
  requestSpanId: string
  batchId: string
  originRunId: string
  originTurnId?: string
  retryOfRunId?: string
  requestKey: string
  requestKeyVersion?: 1
  channel: DispatchRecordChannel
  borrowId?: string
  to: string
  agentId?: string
  promptDigest: string
  promptExcerpt: string
  taskType?: DispatchTaskType
  acceptedAt: number
  /** P-2：显式标明该记录具备恢复屏障能力（P-1 缺省为 undefined，一律不自动收编） */
  protectable?: boolean
  /** P-2 C v1：可选写入范围声明（自动归一去重并限 32 项，非法项丢弃） */
  writeScope?: readonly string[]
  /** 可选显式覆盖；缺省时自动检索账内最近一条同 requestKey 既有记录 */
  shadowOf?: string
  shadowStateAtAccept?: string
}

export function recordDispatchAccepted(ledger: DispatchLedger, input: RecordDispatchAcceptedInput): DispatchLedger
export function recordDispatchAccepted(ledger: DispatchLedger | undefined, input: RecordDispatchAcceptedInput): DispatchLedger | undefined
export function recordDispatchAccepted(
  ledger: DispatchLedger | undefined,
  input: RecordDispatchAcceptedInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const dispatchId = nonEmptyString(input.dispatchId)
  const requestSpanId = nonEmptyString(input.requestSpanId)
  const batchId = nonEmptyString(input.batchId)
  const originRunId = nonEmptyString(input.originRunId)
  const requestKey = nonEmptyString(input.requestKey)
  const to = nonEmptyString(input.to)
  const promptDigest = nonEmptyString(input.promptDigest)
  if (
    !dispatchId
    || !requestSpanId
    || !batchId
    || !originRunId
    || !requestKey
    || !isDispatchRecordChannel(input.channel)
    || !to
    || !promptDigest
    || !isNonNegativeFinite(input.acceptedAt)
  ) {
    return ledger
  }
  if (!ledger.spans.some((span) => span.id === requestSpanId)) return ledger
  if (ledger.records.some((record) => record.dispatchId === dispatchId)) return ledger

  let shadowOf = nonEmptyString(input.shadowOf)
  let shadowStateAtAccept = nonEmptyString(input.shadowStateAtAccept)
  if (!shadowOf) {
    for (let i = ledger.records.length - 1; i >= 0; i--) {
      const candidate = ledger.records[i]
      if (candidate.requestKey === requestKey) {
        shadowOf = candidate.dispatchId
        shadowStateAtAccept = candidate.state
        break
      }
    }
  }

  const originTurnId = nonEmptyString(input.originTurnId)
  const retryOfRunId = nonEmptyString(input.retryOfRunId)
  const borrowId = nonEmptyString(input.borrowId)
  const agentId = nonEmptyString(input.agentId)
  let cleanedWriteScope: string[] | undefined
  if (Array.isArray(input.writeScope) && input.writeScope.length > 0) {
    const out: string[] = []
    const seen = new Set<string>()
    for (const rawEntry of input.writeScope) {
      const parsed = normalizeWriteScopeEntry(rawEntry, 'linux')
      if (!parsed.ok || seen.has(parsed.entry.path)) continue
      seen.add(parsed.entry.path)
      out.push(parsed.entry.path)
      if (out.length >= DISPATCH_WRITE_SCOPE_MAX_ITEMS) break
    }
    if (out.length > 0) cleanedWriteScope = out
  }

  const record: DispatchRecord = {
    dispatchId,
    requestSpanId,
    batchId,
    originRunId,
    ...(originTurnId ? { originTurnId } : {}),
    ...(input.protectable === true ? { protectable: true as const } : {}),
    ...(cleanedWriteScope ? { writeScope: cleanedWriteScope } : {}),
    ...(retryOfRunId ? { retryOfRunId } : {}),
    requestKey,
    requestKeyVersion: 1,
    ...(shadowOf ? { shadowOf } : {}),
    ...(shadowOf && shadowStateAtAccept ? { shadowStateAtAccept } : {}),
    channel: input.channel,
    ...(borrowId ? { borrowId } : {}),
    to,
    ...(agentId ? { agentId } : {}),
    promptDigest,
    promptExcerpt: makePromptExcerpt(input.promptExcerpt),
    ...(isDispatchTaskType(input.taskType) ? { taskType: input.taskType } : {}),
    acceptedAt: input.acceptedAt,
    state: 'accepted'
  }

  return pruneDispatchLedger({
    ...ledger,
    records: [...ledger.records, record]
  })
}

export interface RecordDispatchLinkedInput {
  dispatchId: string
  childTaskId: string
  linkedAt: number
}

export function recordDispatchLinked(ledger: DispatchLedger, input: RecordDispatchLinkedInput): DispatchLedger
export function recordDispatchLinked(ledger: DispatchLedger | undefined, input: RecordDispatchLinkedInput): DispatchLedger | undefined
export function recordDispatchLinked(
  ledger: DispatchLedger | undefined,
  input: RecordDispatchLinkedInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const childTaskId = nonEmptyString(input.childTaskId)
  if (!childTaskId || !isNonNegativeFinite(input.linkedAt)) return ledger
  const idx = ledger.records.findIndex((record) => record.dispatchId === input.dispatchId)
  if (idx < 0) return ledger
  const current = ledger.records[idx]
  if (current.state === 'linked' && current.childTaskId === childTaskId) return ledger
  if (current.state === 'abandoned') return ledger
  // 不变量：不允许两条 linked 记录指向同一子单
  if (ledger.records.some((other, otherIdx) => otherIdx !== idx && other.state === 'linked' && other.childTaskId === childTaskId)) {
    return ledger
  }

  const nextRecord: DispatchRecord = {
    ...current,
    state: 'linked',
    childTaskId,
    linkedAt: current.linkedAt ?? input.linkedAt
  }
  delete nextRecord.failReason

  const records = ledger.records.slice()
  records[idx] = nextRecord
  return pruneDispatchLedger({ ...ledger, records })
}

export interface RecordDispatchBuildFailedInput {
  dispatchId: string
  failReason?: string
}

export function recordDispatchBuildFailed(ledger: DispatchLedger, input: RecordDispatchBuildFailedInput): DispatchLedger
export function recordDispatchBuildFailed(ledger: DispatchLedger | undefined, input: RecordDispatchBuildFailedInput): DispatchLedger | undefined
export function recordDispatchBuildFailed(
  ledger: DispatchLedger | undefined,
  input: RecordDispatchBuildFailedInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const idx = ledger.records.findIndex((record) => record.dispatchId === input.dispatchId)
  if (idx < 0) return ledger
  const current = ledger.records[idx]
  if (current.state === 'linked' || current.state === 'abandoned') return ledger

  const cleanedReason = clampDispatchText(input.failReason, DISPATCH_FAIL_REASON_MAX_CHARS)
  const nextReason = cleanedReason || undefined
  if (current.state === 'build_failed' && current.failReason === nextReason) return ledger

  const nextRecord: DispatchRecord = {
    ...current,
    state: 'build_failed',
    ...(nextReason ? { failReason: nextReason } : {})
  }
  if (!nextReason) delete nextRecord.failReason

  const records = ledger.records.slice()
  records[idx] = nextRecord
  return pruneDispatchLedger({ ...ledger, records })
}

export interface RecordDispatchAbandonedInput {
  dispatchId: string
  reason?: string
}

export function recordDispatchAbandoned(ledger: DispatchLedger, input: RecordDispatchAbandonedInput): DispatchLedger
export function recordDispatchAbandoned(ledger: DispatchLedger | undefined, input: RecordDispatchAbandonedInput): DispatchLedger | undefined
export function recordDispatchAbandoned(
  ledger: DispatchLedger | undefined,
  input: RecordDispatchAbandonedInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const idx = ledger.records.findIndex((record) => record.dispatchId === input.dispatchId)
  if (idx < 0) return ledger
  const current = ledger.records[idx]
  if (current.state === 'linked') return ledger

  const cleanedReason = clampDispatchText(input.reason, DISPATCH_FAIL_REASON_MAX_CHARS)
  const nextReason = cleanedReason || current.failReason
  if (current.state === 'abandoned' && current.failReason === nextReason) return ledger

  const nextRecord: DispatchRecord = {
    ...current,
    state: 'abandoned',
    ...(nextReason ? { failReason: nextReason } : {})
  }
  const records = ledger.records.slice()
  records[idx] = nextRecord
  return pruneDispatchLedger({ ...ledger, records })
}

export interface RecordDispatchRejectionInput {
  requestSpanId: string
  code: DispatchRejectCode
  reason?: string
  at: number
}

export function recordDispatchRejection(ledger: DispatchLedger, input: RecordDispatchRejectionInput): DispatchLedger
export function recordDispatchRejection(ledger: DispatchLedger | undefined, input: RecordDispatchRejectionInput): DispatchLedger | undefined
export function recordDispatchRejection(
  ledger: DispatchLedger | undefined,
  input: RecordDispatchRejectionInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  if (!isDispatchRejectCode(input.code) || !isNonNegativeFinite(input.at)) return ledger
  const idx = ledger.spans.findIndex((span) => span.id === input.requestSpanId)
  if (idx < 0) return ledger

  const current = ledger.spans[idx]
  const prev = current.rejections
  const cleanedReason = clampDispatchText(input.reason, DISPATCH_REJECT_REASON_MAX_CHARS)
  const nextByCode: Partial<Record<DispatchRejectCode, number>> = {
    ...(prev?.byCode ?? {}),
    [input.code]: (prev?.byCode[input.code] ?? 0) + 1
  }
  const nextRejections: RequestSpanRejections = {
    count: (prev?.count ?? 0) + 1,
    byCode: nextByCode,
    last: {
      code: input.code,
      ...(cleanedReason ? { reason: cleanedReason } : {}),
      at: input.at
    }
  }
  const spans = ledger.spans.slice()
  spans[idx] = { ...current, rejections: nextRejections }
  return pruneDispatchLedger({ ...ledger, spans })
}

export interface RecordDispatchInvestigationInput {
  requestSpanId: string
  delta?: number
}

export function recordDispatchInvestigation(ledger: DispatchLedger, input: RecordDispatchInvestigationInput): DispatchLedger
export function recordDispatchInvestigation(ledger: DispatchLedger | undefined, input: RecordDispatchInvestigationInput): DispatchLedger | undefined
export function recordDispatchInvestigation(
  ledger: DispatchLedger | undefined,
  input: RecordDispatchInvestigationInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const step = input.delta === undefined ? 1 : input.delta
  if (!isPositiveInt(step)) return ledger
  const idx = ledger.spans.findIndex((span) => span.id === input.requestSpanId)
  if (idx < 0) return ledger

  const current = ledger.spans[idx]
  const spans = ledger.spans.slice()
  spans[idx] = {
    ...current,
    investigations: (current.investigations ?? 0) + step
  }
  return pruneDispatchLedger({ ...ledger, spans })
}

export interface RecordDispatchDecisionInput {
  requestSpanId: string
  value: DispatchDecision
  reason?: string
  at: number
  runId?: string
}

export function recordDispatchDecision(ledger: DispatchLedger, input: RecordDispatchDecisionInput): DispatchLedger
export function recordDispatchDecision(ledger: DispatchLedger | undefined, input: RecordDispatchDecisionInput): DispatchLedger | undefined
export function recordDispatchDecision(
  ledger: DispatchLedger | undefined,
  input: RecordDispatchDecisionInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  if (!isDispatchDecision(input.value) || !isNonNegativeFinite(input.at)) return ledger
  const idx = ledger.spans.findIndex((span) => span.id === input.requestSpanId)
  if (idx < 0) return ledger

  const current = ledger.spans[idx]
  const cleanedReason = clampDispatchText(input.reason, DISPATCH_DECISION_REASON_MAX_CHARS)
  const runId = nonEmptyString(input.runId)
  const nextDecision: RequestSpanDecision = {
    value: input.value,
    ...(cleanedReason ? { reason: cleanedReason } : {}),
    at: input.at,
    ...(runId ? { runId } : {})
  }
  const prev = current.decision
  if (
    prev
    && prev.value === nextDecision.value
    && prev.reason === nextDecision.reason
    && prev.at === nextDecision.at
    && prev.runId === nextDecision.runId
  ) {
    return ledger
  }

  const spans = ledger.spans.slice()
  spans[idx] = { ...current, decision: nextDecision }
  return pruneDispatchLedger({ ...ledger, spans })
}

export interface RecordDispatchAttemptInput {
  dispatchId: string
  childTaskId: string
  childRunId: string
  kind: DispatchAttemptKind
  startedAt: number
}

export function recordDispatchAttempt(ledger: DispatchLedger, input: RecordDispatchAttemptInput): DispatchLedger
export function recordDispatchAttempt(ledger: DispatchLedger | undefined, input: RecordDispatchAttemptInput): DispatchLedger | undefined
export function recordDispatchAttempt(
  ledger: DispatchLedger | undefined,
  input: RecordDispatchAttemptInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const childTaskId = nonEmptyString(input.childTaskId)
  const childRunId = nonEmptyString(input.childRunId)
  if (!childTaskId || !childRunId || !isDispatchAttemptKind(input.kind) || !isNonNegativeFinite(input.startedAt)) {
    return ledger
  }
  const idx = ledger.records.findIndex((record) => record.dispatchId === input.dispatchId)
  if (idx < 0) return ledger
  const current = ledger.records[idx]
  if (current.state === 'abandoned') return ledger
  // 已关联到其他子单时视为身份不匹配，不污染原记录
  if (current.state === 'linked' && current.childTaskId && current.childTaskId !== childTaskId) return ledger
  // 若尚未 linked，检查是否已有另一条 linked 记录占用了该 childTaskId
  const needsAutoLink = current.state !== 'linked'
  if (
    needsAutoLink
    && ledger.records.some((other, otherIdx) => otherIdx !== idx && other.state === 'linked' && other.childTaskId === childTaskId)
  ) {
    return ledger
  }

  const prev = current.attempts
  const sameAttempt = (a: DispatchAttempt | undefined) =>
    !!a && a.childTaskId === childTaskId && a.childRunId === childRunId
  if (sameAttempt(prev?.first) || (prev?.recent.some((item) => sameAttempt(item)) ?? false)) {
    // 尝试已记过：若父记录仍未 linked 则仅补关联，否则幂等返回原账
    if (!needsAutoLink) return ledger
    const linkedOnly: DispatchRecord = {
      ...current,
      state: 'linked',
      childTaskId,
      linkedAt: current.linkedAt ?? input.startedAt
    }
    delete linkedOnly.failReason
    const records = ledger.records.slice()
    records[idx] = linkedOnly
    return pruneDispatchLedger({ ...ledger, records })
  }

  const attempt: DispatchAttempt = {
    childTaskId,
    childRunId,
    kind: input.kind,
    startedAt: input.startedAt
  }
  const nextRecent = [...(prev?.recent ?? []), attempt].slice(-DISPATCH_ATTEMPT_RECENT_CAP)
  const nextCounts: Partial<Record<DispatchAttemptKind, number>> = {
    ...(prev?.counts ?? {}),
    [input.kind]: (prev?.counts[input.kind] ?? 0) + 1
  }
  const nextAttempts: DispatchRecordAttempts = {
    first: prev?.first ?? attempt,
    recent: nextRecent,
    counts: nextCounts
  }

  const nextRecord: DispatchRecord = {
    ...current,
    ...(needsAutoLink
      ? { state: 'linked' as const, childTaskId, linkedAt: current.linkedAt ?? input.startedAt }
      : {}),
    attempts: nextAttempts
  }
  if (needsAutoLink) delete nextRecord.failReason

  const records = ledger.records.slice()
  records[idx] = nextRecord
  return pruneDispatchLedger({ ...ledger, records })
}

export interface RecordDispatchDedupHitInput {
  dispatchId?: string
  childTaskId?: string
  delta?: number
}

export function recordDispatchDedupHit(ledger: DispatchLedger, input: RecordDispatchDedupHitInput): DispatchLedger
export function recordDispatchDedupHit(ledger: DispatchLedger | undefined, input: RecordDispatchDedupHitInput): DispatchLedger | undefined
export function recordDispatchDedupHit(
  ledger: DispatchLedger | undefined,
  input: RecordDispatchDedupHitInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const step = input.delta === undefined ? 1 : input.delta
  if (!isPositiveInt(step)) return ledger

  const dispatchId = nonEmptyString(input.dispatchId)
  const childTaskId = nonEmptyString(input.childTaskId)
  if (!dispatchId && !childTaskId) return ledger

  let idx = -1
  if (dispatchId) {
    idx = ledger.records.findIndex((record) => record.dispatchId === dispatchId)
    if (idx >= 0 && childTaskId && ledger.records[idx].childTaskId && ledger.records[idx].childTaskId !== childTaskId) {
      return ledger
    }
  } else if (childTaskId) {
    idx = ledger.records.findIndex((record) => record.state === 'linked' && record.childTaskId === childTaskId)
  }
  if (idx < 0) return ledger

  const current = ledger.records[idx]
  const records = ledger.records.slice()
  records[idx] = {
    ...current,
    dedupHits: (current.dedupHits ?? 0) + step
  }
  return pruneDispatchLedger({ ...ledger, records })
}

export function markSpanDegraded(ledger: DispatchLedger, requestSpanId: string): DispatchLedger
export function markSpanDegraded(ledger: DispatchLedger | undefined, requestSpanId: string): DispatchLedger | undefined
export function markSpanDegraded(
  ledger: DispatchLedger | undefined,
  requestSpanId: string
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const idx = ledger.spans.findIndex((span) => span.id === requestSpanId)
  if (idx < 0) return ledger
  const current = ledger.spans[idx]
  if (current.degraded === true) return ledger

  const spans = ledger.spans.slice()
  spans[idx] = { ...current, degraded: true }
  return pruneDispatchLedger({ ...ledger, spans })
}

// ---- P-2 受理所有权纯函数（owner 解析、保护资格、收编/隔离/屏障归约、协作指标汇总） ----

/**
 * 子单当前有效 owner Run：优先读 `delegateOwnerRunId`，缺省回落 `delegateSourceRunId`。
 * 所有归属判定与 CAS 匹配统一经此读取，避免未收编子单与已收编子单口径分裂。
 */
export function effectiveDelegateOwner(
  child: Pick<Task, 'delegateOwnerRunId' | 'delegateSourceRunId'> | null | undefined
): string | undefined {
  if (!child) return undefined
  return nonEmptyString(child.delegateOwnerRunId) ?? nonEmptyString(child.delegateSourceRunId)
}

/** 派单受理记录当前有效 owner Run：优先读 `ownerRunId`，缺省回落 `originRunId`。 */
export function effectiveDispatchRecordOwner(
  record: Pick<DispatchRecord, 'ownerRunId' | 'originRunId'> | null | undefined
): string | undefined {
  if (!record) return undefined
  return nonEmptyString(record.ownerRunId) ?? nonEmptyString(record.originRunId)
}

export interface DispatchExecutionProtectedOptions {
  /** 自动重试排队的 queued 或 failed 退避时，调用方显式传入的前驱执行 runId 证明 */
  autoRetryOfRunId?: string
  /** 记录与子单是否唯一关联（缺省 true；调用方反查发现未唯一关联时传 false） */
  uniquelyLinked?: boolean
  /** 宿主内存污点标记（如屏障或首跑尝试写账失败）；为 true 一律不受保护 */
  tainted?: boolean
}

function isPureInitialLineage(
  attempts: DispatchRecordAttempts | undefined,
  expectedChildId: string | undefined
): boolean {
  if (!attempts || !attempts.first) return false
  if (attempts.first.kind !== 'initial') return false
  if (expectedChildId && attempts.first.childTaskId !== expectedChildId) return false
  if ((attempts.counts.initial ?? 0) <= 0) return false
  if (
    (attempts.counts.followup ?? 0) > 0
    || (attempts.counts.user_followup ?? 0) > 0
    || (attempts.counts.rerun ?? 0) > 0
  ) {
    return false
  }
  for (const item of attempts.recent) {
    if (item.kind !== 'initial' && item.kind !== 'auto_retry') return false
    if (expectedChildId && item.childTaskId !== expectedChildId) return false
  }
  return true
}

function matchesProtectedAttempt(
  attempts: DispatchRecordAttempts | undefined,
  expectedChildId: string | undefined,
  targetRunId: string
): boolean {
  if (!isPureInitialLineage(attempts, expectedChildId)) return false
  let matched: DispatchAttempt | undefined
  for (let i = attempts!.recent.length - 1; i >= 0; i--) {
    const candidate = attempts!.recent[i]
    if (candidate.childRunId === targetRunId && (!expectedChildId || candidate.childTaskId === expectedChildId)) {
      matched = candidate
      break
    }
  }
  if (!matched && attempts!.first) {
    if (attempts!.first.childRunId === targetRunId && (!expectedChildId || attempts!.first.childTaskId === expectedChildId)) {
      matched = attempts!.first
    }
  }
  if (!matched) return false
  return matched.kind === 'initial' || matched.kind === 'auto_retry'
}

/**
 * P-2 保护资格判定纯函数（方案 §5.5.2 R6-1 三类判定）：
 * - 前置：`record.channel === 'mcp'`、`record.protectable === true`、未受污点污染、记录与子单唯一关联、非 abandoned/build_failed；
 * - (a) 首跑待领取 queued：非 dispatchHold、无 runId、`record.attempts` 为空、子单从未被领取（无 startedAt、attempt 为初始值）、记录与子单唯一关联；
 * - (b) 自动重试排队的 queued 或 failed 退避：调用方显式传入前驱证明（`opts.autoRetryOfRunId`），且前驱执行本身处于纯 initial/auto_retry 谱系；
 * - (c) 已有执行身份（running 或终态）：当前 `child.runId` 匹配 `attempts` 中某条尝试，且整个执行谱系仅含 `initial` / `auto_retry`（`attempts.first.kind === 'initial'` 且 `counts` 中 `followup` / `user_followup` / `rerun` 均为 0）；
 * - 版本缺失、不匹配、谱系断裂或证据不足一律返回 `false`。
 */
export function isDispatchExecutionProtected(
  record: (Pick<DispatchRecord, 'channel' | 'protectable' | 'childTaskId' | 'attempts'> & Partial<Pick<DispatchRecord, 'state' | 'dispatchId'>>) | null | undefined,
  child: (Pick<Task, 'runId'> & Partial<Pick<Task, 'id' | 'status' | 'dispatchHold' | 'startedAt' | 'attempt' | 'dispatchId'>>) | null | undefined,
  opts: DispatchExecutionProtectedOptions = {}
): boolean {
  if (!record || !child) return false
  if (record.channel !== 'mcp' || record.protectable !== true) return false
  if (opts.tainted === true || opts.uniquelyLinked === false) return false
  if (record.state === 'abandoned' || record.state === 'build_failed') return false

  const childId = nonEmptyString(child.id)
  const recordChildId = nonEmptyString(record.childTaskId)
  if (childId && recordChildId && childId !== recordChildId) return false
  const recordDispatchId = nonEmptyString(record.dispatchId)
  const childDispatchId = nonEmptyString(child.dispatchId)
  if (recordDispatchId && childDispatchId && recordDispatchId !== childDispatchId) return false

  const childRunId = nonEmptyString(child.runId)
  // (c) 已有执行身份（含 running、终态及尚带 runId 的 failed 退避）
  if (childRunId) {
    if (opts.autoRetryOfRunId !== undefined && nonEmptyString(opts.autoRetryOfRunId) !== childRunId) {
      return false
    }
    return matchesProtectedAttempt(record.attempts, childId, childRunId)
  }

  // (b) 自动重试排队的 queued 或 failed 退避（调用方显式传入前驱证明）
  if (opts.autoRetryOfRunId !== undefined) {
    if (child.dispatchHold === true) return false
    if (child.status !== 'queued' && child.status !== 'failed') return false
    const prevRunId = nonEmptyString(opts.autoRetryOfRunId)
    if (!prevRunId) return false
    return matchesProtectedAttempt(record.attempts, childId, prevRunId)
  }

  // (a) 首跑待领取 queued：非 dispatchHold、无 runId、attempts 为空、从未被领取、记录与子单唯一关联
  if (child.status !== 'queued') return false
  if (child.dispatchHold === true) return false
  if (child.startedAt !== undefined) return false
  if (child.attempt !== undefined && child.attempt !== 0) return false
  if (!recordChildId) return false
  if (record.state !== undefined && record.state !== 'linked') return false
  const attempts = record.attempts
  const hasAnyAttempt = Boolean(
    attempts && (
      attempts.first
      || attempts.recent.length > 0
      || DISPATCH_ATTEMPT_KINDS.some((kind) => (attempts.counts[kind] ?? 0) > 0)
    )
  )
  if (hasAnyAttempt) return false
  return true
}

export interface AdoptDispatchRecordInput {
  dispatchId: string
  fromRunId: string
  toRunId: string
  at: number
  trigger: DispatchAdoptionTrigger
  /** 恢复登记模式（缺省 'full'；显式传入非法值时拒绝） */
  mode?: DispatchRecoveryMode
}

/**
 * P-2 跨 Run 收编纯归约：
 * - 将 `ownerRunId` 转移为 `toRunId`，并在 `adoptions` 追加本次记录（最多保留最近 4 条）；
 * - 拒绝条件（返回原账引用）：入参非法、记录不存在、无 `protectable`、已 `isolated`、已有 `barrier`、
 *   当前有效 owner 不等于 `fromRunId`、`fromRunId === toRunId`、或记录已为 `abandoned` / `build_failed`。
 */
export function adoptDispatchRecord(ledger: DispatchLedger, input: AdoptDispatchRecordInput): DispatchLedger
export function adoptDispatchRecord(ledger: DispatchLedger | undefined, input: AdoptDispatchRecordInput): DispatchLedger | undefined
export function adoptDispatchRecord(
  ledger: DispatchLedger | undefined,
  input: AdoptDispatchRecordInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const dispatchId = nonEmptyString(input.dispatchId)
  const fromRunId = nonEmptyString(input.fromRunId)
  const toRunId = nonEmptyString(input.toRunId)
  if (!dispatchId || !fromRunId || !toRunId || fromRunId === toRunId) return ledger
  if (!isNonNegativeFinite(input.at) || !isDispatchAdoptionTrigger(input.trigger)) return ledger
  const mode: DispatchRecoveryMode = input.mode === undefined ? 'full' : input.mode
  if (!isDispatchRecoveryMode(mode)) return ledger

  const idx = ledger.records.findIndex((record) => record.dispatchId === dispatchId)
  if (idx < 0) return ledger
  const current = ledger.records[idx]
  if (current.protectable !== true) return ledger
  if (current.isolated !== undefined) return ledger
  if (current.barrier !== undefined) return ledger
  if (current.state === 'abandoned' || current.state === 'build_failed') return ledger
  if (effectiveDispatchRecordOwner(current) !== fromRunId) return ledger

  const nextAdoptions = [
    ...(current.adoptions ?? []),
    { fromRunId, toRunId, at: input.at, trigger: input.trigger, mode }
  ].slice(-DISPATCH_ADOPTION_CAP)

  const nextRecord: DispatchRecord = {
    ...current,
    ownerRunId: toRunId,
    adoptions: nextAdoptions
  }
  const records = ledger.records.slice()
  records[idx] = nextRecord
  return pruneDispatchLedger({ ...ledger, records })
}

export interface IsolateDispatchRecordInput {
  dispatchId: string
  reason: string
  at: number
}

/**
 * P-2 显式隔离纯归约：
 * - 一经标记，任何 Run 不再自动收编；保持首次隔离现场不覆写（已隔离时幂等返回原账引用）；
 * - `reason` 钳制为单行 120 字，清洗后为空串则拒绝并返回原账引用。
 */
export function isolateDispatchRecord(ledger: DispatchLedger, input: IsolateDispatchRecordInput): DispatchLedger
export function isolateDispatchRecord(ledger: DispatchLedger | undefined, input: IsolateDispatchRecordInput): DispatchLedger | undefined
export function isolateDispatchRecord(
  ledger: DispatchLedger | undefined,
  input: IsolateDispatchRecordInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const dispatchId = nonEmptyString(input.dispatchId)
  const cleanedReason = clampDispatchText(input.reason, DISPATCH_ISOLATED_REASON_MAX_CHARS)
  if (!dispatchId || !cleanedReason || !isNonNegativeFinite(input.at)) return ledger

  const idx = ledger.records.findIndex((record) => record.dispatchId === dispatchId)
  if (idx < 0) return ledger
  const current = ledger.records[idx]
  if (current.isolated !== undefined) return ledger

  const nextRecord: DispatchRecord = {
    ...current,
    isolated: { reason: cleanedReason, at: input.at }
  }
  const records = ledger.records.slice()
  records[idx] = nextRecord
  return pruneDispatchLedger({ ...ledger, records })
}

export interface RecordDispatchBarrierInput {
  dispatchId: string
  childRunId: string
  kind: DispatchBarrierKind
  at: number
}

/**
 * P-2 正向恢复屏障纯归约：
 * - 审核或集成不可逆动作开始前按 `(dispatchId, childRunId)` 写入 `barrier`；
 * - 同 `childRunId` 下同 `kind` 幂等返回原账，从 `review_started` → `integration_started` 单调升级，
 *   已是 `integration_started` 时不再降级回 `review_started`；不同 `childRunId` 记为最新屏障。
 */
export function recordDispatchBarrier(ledger: DispatchLedger, input: RecordDispatchBarrierInput): DispatchLedger
export function recordDispatchBarrier(ledger: DispatchLedger | undefined, input: RecordDispatchBarrierInput): DispatchLedger | undefined
export function recordDispatchBarrier(
  ledger: DispatchLedger | undefined,
  input: RecordDispatchBarrierInput
): DispatchLedger | undefined {
  if (!ledger) return ledger
  const dispatchId = nonEmptyString(input.dispatchId)
  const childRunId = nonEmptyString(input.childRunId)
  if (!dispatchId || !childRunId || !isDispatchBarrierKind(input.kind) || !isNonNegativeFinite(input.at)) {
    return ledger
  }

  const idx = ledger.records.findIndex((record) => record.dispatchId === dispatchId)
  if (idx < 0) return ledger
  const current = ledger.records[idx]
  const prev = current.barrier
  if (prev && prev.childRunId === childRunId) {
    if (prev.kind === input.kind) return ledger
    if (prev.kind === 'integration_started' && input.kind === 'review_started') return ledger
  }

  const nextRecord: DispatchRecord = {
    ...current,
    barrier: { childRunId, kind: input.kind, at: input.at }
  }
  const records = ledger.records.slice()
  records[idx] = nextRecord
  return pruneDispatchLedger({ ...ledger, records })
}

// ---- P-2 B1 指标汇总纯函数（方案 §5.5.7） ----

export type CollabMetricsChildInput = Pick<
  Task,
  'id' | 'status' | 'endedAt' | 'delegateDeliveredAt' | 'delegateSourceRunId' | 'delegateOwnerRunId' | 'usage'
>

export type CollabUsageCompleteness = 'empty' | 'complete' | 'partial' | 'unknown'

export interface CollabMetricsGroup {
  protocol: CollabProtocol
  spans: {
    total: number
    closed: number
    /** 未关闭（或缺少有效 closedAt）的跨度数，不计入时长样本 */
    incomplete: number
    /** 已关闭跨度的归属时长样本（ms，openedAt → closedAt） */
    durationMsSamples: number[]
    avgDurationMs: number | null
    medianDurationMs: number | null
  }
  failureDiscovery: {
    /** 本组 linked 且 status === 'failed' 的子单数 */
    failedChildren: number
    /** 同时具备有效 endedAt 与 delegateDeliveredAt 且延迟 >= 0 的失败单样本数 */
    measuredCount: number
    /** 未送达或缺少时间戳的失败单数 */
    unmeasuredCount: number
    /** 失败发现延迟样本（ms，delegateDeliveredAt - endedAt） */
    latencyMsSamples: number[]
    avgLatencyMs: number | null
    maxLatencyMs: number | null
  }
  duplicates: {
    /** 候选重复：同跨度同 requestKey 多出的 linked 记录数（sum(count - 1) for count > 1） */
    candidateDuplicateDispatches: number
    /** 发生候选重复的 (requestSpanId, requestKey) 组数 */
    candidateDuplicateKeys: number
    /** 确认重复：同一所有权域内同跨度同 requestKey 多出的 linked 记录数（目标为 0） */
    confirmedDuplicateDispatches: number
    /** 发生确认重复的所有权域键组数 */
    confirmedDuplicateKeys: number
  }
  ownership: {
    /** 记录的收编事件数（账内 adoptions.length 之和） */
    adoptionEvents: number
    /** 至少经历过收编的记录数 */
    adoptedRecords: number
    /** 已标 isolated 的记录数 */
    isolatedRecords: number
    /** 落盘/收编去重命中累计（dedupHits 之和） */
    dedupHits: number
  }
  usage: {
    /** 关联到的子单数（按 childTaskId 去重） */
    totalLinkedChildren: number
    knownTokensChildren: number
    unknownTokensChildren: number
    tokensState: CollabUsageCompleteness
    /** 已知样本的 token 汇总；无任何已知样本时为 null，绝不把未知按 0 计 */
    knownInputTokens: number | null
    knownOutputTokens: number | null
    knownTotalTokens: number | null
    knownCostChildren: number
    unknownCostChildren: number
    costState: CollabUsageCompleteness
    /** 已知样本的费用汇总（USD）；无任何已知样本时为 null，绝不把未知按 0 计 */
    knownCostUsd: number | null
  }
}

export interface CollabMetricsSummary {
  byProtocol: Record<CollabProtocol, CollabMetricsGroup>
}

function medianOf(values: readonly number[]): number | null {
  if (!values.length) return null
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function averageOf(values: readonly number[]): number | null {
  if (!values.length) return null
  let sum = 0
  for (const v of values) sum += v
  return sum / values.length
}

function usageCompleteness(total: number, known: number, unknown: number): CollabUsageCompleteness {
  if (total === 0) return 'empty'
  if (known === 0) return 'unknown'
  if (unknown === 0) return 'complete'
  return 'partial'
}

/** 收集一条受理记录历史上属于过的所有 owner Run（用于识别同所有权域谱系内的重复建单） */
function recordOwnershipDomainRuns(record: DispatchRecord): Set<string> {
  const runs = new Set<string>()
  const origin = nonEmptyString(record.originRunId)
  if (origin) runs.add(origin)
  const owner = nonEmptyString(record.ownerRunId)
  if (owner) runs.add(owner)
  if (record.adoptions) {
    for (const step of record.adoptions) {
      const from = nonEmptyString(step.fromRunId)
      const to = nonEmptyString(step.toRunId)
      if (from) runs.add(from)
      if (to) runs.add(to)
    }
  }
  return runs
}

/**
 * 统计同一 (requestSpanId, requestKey) 下，按所有权域连通分量划分后的确认重复数：
 * - 同一 Run 内重复建单、或经收编进入同一 owner 谱系后又新建第二条 linked 记录，
 *   两条记录的 owner 集合相交 → 归为同一所有权域，计入确认重复；
 * - 上一 Run 正常结束后新 Run 无收编另派（如 20c），两条记录的 owner 集合不相交 →
 *   仅计候选重复，不计确认重复。
 */
function countConfirmedDuplicatesInKeyGroup(records: readonly DispatchRecord[]): {
  duplicateDispatches: number
  duplicateDomains: number
} {
  if (records.length <= 1) return { duplicateDispatches: 0, duplicateDomains: 0 }
  const n = records.length
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (x: number): number => {
    let root = x
    while (parent[root] !== root) root = parent[root]
    while (parent[x] !== root) {
      const next = parent[x]
      parent[x] = root
      x = next
    }
    return root
  }
  const union = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[ra] = rb
  }

  const runToFirstIdx = new Map<string, number>()
  for (let i = 0; i < n; i++) {
    const runs = recordOwnershipDomainRuns(records[i])
    for (const runId of runs) {
      const first = runToFirstIdx.get(runId)
      if (first === undefined) runToFirstIdx.set(runId, i)
      else union(first, i)
    }
  }

  const componentSizes = new Map<number, number>()
  for (let i = 0; i < n; i++) {
    const root = find(i)
    componentSizes.set(root, (componentSizes.get(root) ?? 0) + 1)
  }

  let duplicateDispatches = 0
  let duplicateDomains = 0
  for (const size of componentSizes.values()) {
    if (size > 1) {
      duplicateDomains += 1
      duplicateDispatches += size - 1
    }
  }
  return { duplicateDispatches, duplicateDomains }
}

function createEmptyCollabMetricsGroup(protocol: CollabProtocol): CollabMetricsGroup {
  return {
    protocol,
    spans: { total: 0, closed: 0, incomplete: 0, durationMsSamples: [], avgDurationMs: null, medianDurationMs: null },
    failureDiscovery: { failedChildren: 0, measuredCount: 0, unmeasuredCount: 0, latencyMsSamples: [], avgLatencyMs: null, maxLatencyMs: null },
    duplicates: { candidateDuplicateDispatches: 0, candidateDuplicateKeys: 0, confirmedDuplicateDispatches: 0, confirmedDuplicateKeys: 0 },
    ownership: { adoptionEvents: 0, adoptedRecords: 0, isolatedRecords: 0, dedupHits: 0 },
    usage: {
      totalLinkedChildren: 0,
      knownTokensChildren: 0,
      unknownTokensChildren: 0,
      tokensState: 'empty',
      knownInputTokens: null,
      knownOutputTokens: null,
      knownTotalTokens: null,
      knownCostChildren: 0,
      unknownCostChildren: 0,
      costState: 'empty',
      knownCostUsd: null
    }
  }
}

/**
 * P-2 协作指标汇总纯函数（方案 §5.5.7）：
 * - 按 `span.collabProtocol`（`'b1'` vs `'legacy'`）分组；
 * - 跨度时长为归属跨度时长 `openedAt → closedAt`，未关闭记为 `incomplete`；
 * - 失败发现延迟为失败子单 `endedAt → delegateDeliveredAt`；
 * - 候选重复（同跨度同 `requestKey` 多条 `linked`）与确认重复（同一所有权域同键多条 `linked`）分开统计；
 * - 汇总收编数、隔离数、`dedupHits`；
 * - 子单用量缺失记为未知，绝不按零计入。
 */
export function summarizeCollabMetrics(
  ledger: DispatchLedger | undefined,
  children: ReadonlyArray<CollabMetricsChildInput> | ReadonlyMap<string, CollabMetricsChildInput> = []
): CollabMetricsSummary {
  const byProtocol: Record<CollabProtocol, CollabMetricsGroup> = {
    b1: createEmptyCollabMetricsGroup('b1'),
    legacy: createEmptyCollabMetricsGroup('legacy')
  }
  if (!ledger) return { byProtocol }

  const childMap = children instanceof Map
    ? children
    : new Map<string, CollabMetricsChildInput>((children as ReadonlyArray<CollabMetricsChildInput>).map((c) => [c.id, c]))

  const spanProtocol = new Map<string, CollabProtocol>()
  for (const span of ledger.spans) {
    const protocol: CollabProtocol = span.collabProtocol === 'b1' ? 'b1' : 'legacy'
    spanProtocol.set(span.id, protocol)
    const group = byProtocol[protocol]
    group.spans.total += 1
    if (isNonNegativeFinite(span.closedAt) && span.closedAt >= span.openedAt) {
      group.spans.closed += 1
      group.spans.durationMsSamples.push(span.closedAt - span.openedAt)
    } else {
      group.spans.incomplete += 1
    }
  }

  const linkedByProtocolAndSpanKey: Record<CollabProtocol, Map<string, DispatchRecord[]>> = {
    b1: new Map(),
    legacy: new Map()
  }
  const seenChildIdsByProtocol: Record<CollabProtocol, Set<string>> = {
    b1: new Set(),
    legacy: new Set()
  }

  for (const record of ledger.records) {
    const protocol: CollabProtocol = spanProtocol.get(record.requestSpanId) ?? 'legacy'
    const group = byProtocol[protocol]

    const adoptionCount = record.adoptions?.length ?? 0
    group.ownership.adoptionEvents += adoptionCount
    if (adoptionCount > 0 || (record.ownerRunId !== undefined && record.ownerRunId !== record.originRunId)) {
      group.ownership.adoptedRecords += 1
    }
    if (record.isolated !== undefined) {
      group.ownership.isolatedRecords += 1
    }
    if (isPositiveInt(record.dedupHits)) {
      group.ownership.dedupHits += record.dedupHits
    }

    if (record.state !== 'linked') continue

    const spanRequestKey = `${record.requestSpanId}\0${record.requestKey}`
    const bucket = linkedByProtocolAndSpanKey[protocol].get(spanRequestKey)
    if (bucket) bucket.push(record)
    else linkedByProtocolAndSpanKey[protocol].set(spanRequestKey, [record])

    const childId = nonEmptyString(record.childTaskId)
    if (!childId || seenChildIdsByProtocol[protocol].has(childId)) continue
    seenChildIdsByProtocol[protocol].add(childId)

    const child = childMap.get(childId)
    group.usage.totalLinkedChildren += 1

    if (child?.status === 'failed') {
      group.failureDiscovery.failedChildren += 1
      if (
        isNonNegativeFinite(child.endedAt)
        && isNonNegativeFinite(child.delegateDeliveredAt)
        && child.delegateDeliveredAt >= child.endedAt
      ) {
        group.failureDiscovery.measuredCount += 1
        group.failureDiscovery.latencyMsSamples.push(child.delegateDeliveredAt - child.endedAt)
      } else {
        group.failureDiscovery.unmeasuredCount += 1
      }
    }

    const usage = child?.usage
    if (!usage) {
      group.usage.unknownTokensChildren += 1
      group.usage.unknownCostChildren += 1
    } else {
      const inp = isNonNegativeFinite(usage.inputTokens) ? usage.inputTokens : 0
      const out = isNonNegativeFinite(usage.outputTokens) ? usage.outputTokens : 0
      const tot = isNonNegativeFinite(usage.totalTokens) ? usage.totalTokens : 0
      const hasTokens = usage.tokensReported ?? Boolean(tot || inp || out)
      if (hasTokens) {
        group.usage.knownTokensChildren += 1
        group.usage.knownInputTokens = (group.usage.knownInputTokens ?? 0) + inp
        group.usage.knownOutputTokens = (group.usage.knownOutputTokens ?? 0) + out
        group.usage.knownTotalTokens = (group.usage.knownTotalTokens ?? 0) + (tot || inp + out)
      } else {
        group.usage.unknownTokensChildren += 1
      }

      const cost = isNonNegativeFinite(usage.costUsd) ? usage.costUsd : 0
      const hasCost = usage.costReported ?? (cost > 0)
      if (hasCost) {
        group.usage.knownCostChildren += 1
        group.usage.knownCostUsd = (group.usage.knownCostUsd ?? 0) + cost
      } else {
        group.usage.unknownCostChildren += 1
      }
    }
  }

  for (const protocol of COLLAB_PROTOCOLS) {
    const group = byProtocol[protocol]
    group.spans.avgDurationMs = averageOf(group.spans.durationMsSamples)
    group.spans.medianDurationMs = medianOf(group.spans.durationMsSamples)

    group.failureDiscovery.avgLatencyMs = averageOf(group.failureDiscovery.latencyMsSamples)
    group.failureDiscovery.maxLatencyMs = group.failureDiscovery.latencyMsSamples.length
      ? Math.max(...group.failureDiscovery.latencyMsSamples)
      : null

    for (const recordsInKey of linkedByProtocolAndSpanKey[protocol].values()) {
      if (recordsInKey.length > 1) {
        group.duplicates.candidateDuplicateKeys += 1
        group.duplicates.candidateDuplicateDispatches += recordsInKey.length - 1
        const confirmed = countConfirmedDuplicatesInKeyGroup(recordsInKey)
        group.duplicates.confirmedDuplicateKeys += confirmed.duplicateDomains
        group.duplicates.confirmedDuplicateDispatches += confirmed.duplicateDispatches
      }
    }

    group.usage.tokensState = usageCompleteness(
      group.usage.totalLinkedChildren,
      group.usage.knownTokensChildren,
      group.usage.unknownTokensChildren
    )
    group.usage.costState = usageCompleteness(
      group.usage.totalLinkedChildren,
      group.usage.knownCostChildren,
      group.usage.unknownCostChildren
    )
  }

  return { byProtocol }
}

// ---- A3 聚合纯函数（对齐方案 §5.3.4 与原型 docs/plan/prototypes/a3-dispatch-fact-strip.html） ----

export type DispatchSummaryTone = 'ok' | 'progress' | 'warn' | 'fail' | 'neutral' | 'unknown'

export type DispatchUnavailableReason =
  | 'missing_span'
  | 'degraded'
  | 'all_records_pruned'
  | 'identity_conflict'

export interface DispatchChildTaskLookup {
  status?: TaskStatus
  dispatchId?: string
  /** 子单当前的跨度指针（用户直接追问子单后会更新；保留作可选信息，不再参与身份冲突判定） */
  requestSpanId?: string
  title?: string
}

export interface SummarizeDispatchSpanContext {
  /** 来自 user 事件戳上的 leaderCapable（跨度被裁或账缺失时仍可判断是否展示「不可查」） */
  leaderCapable?: boolean
  /** 该跨度当前是否活跃：应由调用方按 `task.requestSpanId === spanId && task.status === 'running'` 计算 */
  isActive: boolean
  /** 按 childTaskId 查询子单现行状态与身份（四轴不落副本，统一由此读取） */
  getChildTask?: (childTaskId: string) => DispatchChildTaskLookup | undefined
  /** 内存降级标记（持续写失败时连 span.degraded 也写不进磁盘） */
  degraded?: boolean
}

export interface DispatchSpanCounts {
  created: number
  buildFailed: number
  preparing: number
  abandoned: number
  rejected: number
  investigations: number
  recordsPruned: number
  historyCreated: number
}

export type DispatchRecordStatusTone = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

export interface DispatchSummaryRecordItem {
  dispatchId: string
  batchId: string
  channel: DispatchRecordChannel
  to: string
  agentId?: string
  promptExcerpt: string
  state: DispatchRecordState
  childTaskId?: string
  childStatus?: TaskStatus
  statusLabel: string
  statusTone: DispatchRecordStatusTone
  failReason?: string
  acceptedAt: number
  linkedAt?: number
  taskType?: DispatchTaskType
  dedupHits?: number
  attemptCount: number
  followUpCount: number
}

export interface DispatchSummaryRejectionItem {
  code: DispatchRejectCode
  label: string
  count: number
}

export interface DispatchSummaryHistoryRecordItem {
  dispatchId: string
  childTaskId: string
  to: string
  agentId?: string
  promptExcerpt: string
  acceptedAt: number
  childStatus?: TaskStatus
}

export interface DispatchSummaryHistoryInfo {
  totalCreated: number
  latestSpanId: string
  latestSpanOpenedAt: number
  latestRecords: DispatchSummaryHistoryRecordItem[]
}

export interface DispatchSpanSummaryDetail {
  records: DispatchSummaryRecordItem[]
  rejections?: {
    count: number
    items: DispatchSummaryRejectionItem[]
    last?: { code: DispatchRejectCode; label: string; reason?: string; at: number }
  }
  investigations: number
  decision?: {
    value: DispatchDecision
    label: string
    reason?: string
    at: number
    runId?: string
  }
  history?: DispatchSummaryHistoryInfo
  recordsPruned: number
  unavailableReason?: DispatchUnavailableReason
  unavailableNote?: string
}

export interface DispatchSpanSummary {
  spanId: string
  variant: DispatchSummaryVariant
  headline: string
  sub?: string
  tone: DispatchSummaryTone
  counts: DispatchSpanCounts
  detail: DispatchSpanSummaryDetail
}

const UNAVAILABLE_NOTE = '这一段的调度记录缺失或已归档，无法判断当时是否派过单。这不代表没有派单。'

function childStatusPresentation(status: TaskStatus | undefined): { label: string; tone: DispatchRecordStatusTone } {
  switch (status) {
    case 'queued':
      return { label: '排队中', tone: 'queued' }
    case 'running':
      return { label: '执行中', tone: 'running' }
    case 'done':
      return { label: '已完成', tone: 'done' }
    case 'failed':
      return { label: '已失败', tone: 'failed' }
    case 'cancelled':
      return { label: '已取消', tone: 'cancelled' }
    default:
      return { label: '已建单', tone: 'done' }
  }
}

function recordStatusPresentation(
  record: DispatchRecord,
  childStatus: TaskStatus | undefined
): { label: string; tone: DispatchRecordStatusTone } {
  switch (record.state) {
    case 'accepted':
      return { label: '建单中', tone: 'queued' }
    case 'build_failed':
      return { label: '建单失败', tone: 'failed' }
    case 'abandoned':
      return { label: '已中止', tone: 'cancelled' }
    case 'linked':
      return childStatusPresentation(childStatus)
  }
}

function totalAttemptCount(record: DispatchRecord): number {
  const counts = record.attempts?.counts
  if (!counts) return 0
  let total = 0
  for (const kind of DISPATCH_ATTEMPT_KINDS) total += counts[kind] ?? 0
  return total
}

function primaryRejectLabel(rejections: RequestSpanRejections | undefined): string {
  if (rejections?.last?.code) return DISPATCH_REJECT_CODE_LABELS[rejections.last.code]
  if (rejections?.byCode) {
    for (const code of DISPATCH_REJECT_CODES) {
      if ((rejections.byCode[code] ?? 0) > 0) return DISPATCH_REJECT_CODE_LABELS[code]
    }
  }
  return '护栏拒绝'
}

/**
 * 按单个 `requestSpanId` 聚合调度事实条展示模型（A3）。
 * 返回 `null` 表示当前跨度不该显示事实条（如未派单类仍处于活跃期，或无开发派单能力且无事实）。
 */
export function summarizeDispatchSpan(
  ledger: DispatchLedger | undefined,
  spanId: string,
  ctx: SummarizeDispatchSpanContext
): DispatchSpanSummary | null {
  const cleanSpanId = nonEmptyString(spanId)
  if (!cleanSpanId) return null

  const spanIdx = ledger ? ledger.spans.findIndex((s) => s.id === cleanSpanId) : -1
  const span = ledger && spanIdx >= 0 ? ledger.spans[spanIdx] : undefined
  const effectiveLeaderCapable = Boolean(ctx.leaderCapable || span?.leaderCapable)
  const isDegraded = ctx.degraded === true || span?.degraded === true

  const emptyCounts: DispatchSpanCounts = {
    created: 0,
    buildFailed: 0,
    preparing: 0,
    abandoned: 0,
    rejected: 0,
    investigations: 0,
    recordsPruned: span?.recordsPruned ?? 0,
    historyCreated: 0
  }

  const makeUnavailable = (
    reason: DispatchUnavailableReason,
    counts: DispatchSpanCounts,
    detail: DispatchSpanSummaryDetail
  ): DispatchSpanSummary => ({
    spanId: cleanSpanId,
    variant: 'unavailable',
    headline: '调度记录暂不可查',
    tone: 'unknown',
    counts,
    detail: {
      ...detail,
      unavailableReason: reason,
      unavailableNote: UNAVAILABLE_NOTE
    }
  })

  // 规则 1a：事件带跨度戳但账缺失或跨度已被裁/不存在
  if (!ledger || !span) {
    if (isDegraded) {
      return makeUnavailable('degraded', emptyCounts, { records: [], investigations: 0, recordsPruned: 0 })
    }
    if (!effectiveLeaderCapable) return null
    return makeUnavailable('missing_span', emptyCounts, { records: [], investigations: 0, recordsPruned: 0 })
  }

  const spanRecords = ledger.records.filter((r) => r.requestSpanId === cleanSpanId)

  // 检测身份冲突：两条 linked 记录指向同一子单，或子单回指的 dispatchId 与记录不符（不比对子单 requestSpanId）
  const linkedChildCounts = new Map<string, number>()
  for (const rec of ledger.records) {
    if (rec.state === 'linked' && rec.childTaskId) {
      linkedChildCounts.set(rec.childTaskId, (linkedChildCounts.get(rec.childTaskId) ?? 0) + 1)
    }
  }

  let hasIdentityConflict = false
  let created = 0
  let buildFailed = 0
  let preparing = 0
  let abandoned = 0
  const recordItems: DispatchSummaryRecordItem[] = []

  for (const rec of spanRecords) {
    if (rec.state === 'linked') created += 1
    else if (rec.state === 'build_failed') buildFailed += 1
    else if (rec.state === 'accepted') preparing += 1
    else if (rec.state === 'abandoned') abandoned += 1

    const childInfo = rec.childTaskId ? ctx.getChildTask?.(rec.childTaskId) : undefined
    if (rec.state === 'linked') {
      if (!rec.childTaskId) {
        hasIdentityConflict = true
      } else if ((linkedChildCounts.get(rec.childTaskId) ?? 0) > 1) {
        hasIdentityConflict = true
      } else if (childInfo && childInfo.dispatchId && childInfo.dispatchId !== rec.dispatchId) {
        hasIdentityConflict = true
      }
    }

    const pres = recordStatusPresentation(rec, childInfo?.status)
    recordItems.push({
      dispatchId: rec.dispatchId,
      batchId: rec.batchId,
      channel: rec.channel,
      to: rec.to,
      ...(rec.agentId ? { agentId: rec.agentId } : {}),
      promptExcerpt: rec.promptExcerpt,
      state: rec.state,
      ...(rec.childTaskId ? { childTaskId: rec.childTaskId } : {}),
      ...(childInfo?.status ? { childStatus: childInfo.status } : {}),
      statusLabel: pres.label,
      statusTone: pres.tone,
      ...(rec.failReason ? { failReason: rec.failReason } : {}),
      acceptedAt: rec.acceptedAt,
      ...(rec.linkedAt !== undefined ? { linkedAt: rec.linkedAt } : {}),
      ...(rec.taskType ? { taskType: rec.taskType } : {}),
      ...(rec.dedupHits !== undefined ? { dedupHits: rec.dedupHits } : {}),
      attemptCount: totalAttemptCount(rec),
      followUpCount: rec.attempts?.counts.followup ?? 0
    })
  }

  const rejected = span.rejections?.count ?? 0
  const investigations = span.investigations ?? 0
  const recordsPruned = span.recordsPruned ?? 0

  const rejectionDetail = rejected > 0 && span.rejections
    ? {
        count: rejected,
        items: DISPATCH_REJECT_CODES
          .filter((code) => (span.rejections!.byCode[code] ?? 0) > 0)
          .map((code) => ({
            code,
            label: DISPATCH_REJECT_CODE_LABELS[code],
            count: span.rejections!.byCode[code]!
          })),
        ...(span.rejections.last
          ? {
              last: {
                code: span.rejections.last.code,
                label: DISPATCH_REJECT_CODE_LABELS[span.rejections.last.code],
                ...(span.rejections.last.reason ? { reason: span.rejections.last.reason } : {}),
                at: span.rejections.last.at
              }
            }
          : {})
      }
    : undefined

  const decisionDetail = span.decision
    ? {
        value: span.decision.value,
        label: DISPATCH_DECISION_LABELS[span.decision.value],
        ...(span.decision.reason ? { reason: span.decision.reason } : {}),
        at: span.decision.at,
        ...(span.decision.runId ? { runId: span.decision.runId } : {})
      }
    : undefined

  // 历史已建出交付：只统计更早跨度中的 linked 记录（仅失败单不构成 history）
  const earlierSpans = new Map<string, { openedAt: number; idx: number }>()
  for (let i = 0; i < ledger.spans.length; i++) {
    const candidate = ledger.spans[i]
    if (candidate.id === cleanSpanId) continue
    if (candidate.openedAt < span.openedAt || (candidate.openedAt === span.openedAt && i < spanIdx)) {
      earlierSpans.set(candidate.id, { openedAt: candidate.openedAt, idx: i })
    }
  }
  const historyBySpan = new Map<string, DispatchRecord[]>()
  let historyCreated = 0
  for (const rec of ledger.records) {
    if (rec.state !== 'linked' || !rec.childTaskId) continue
    if (!earlierSpans.has(rec.requestSpanId)) continue
    historyCreated += 1
    const bucket = historyBySpan.get(rec.requestSpanId)
    if (bucket) bucket.push(rec)
    else historyBySpan.set(rec.requestSpanId, [rec])
  }

  let historyDetail: DispatchSummaryHistoryInfo | undefined
  if (historyCreated > 0) {
    let latestSpanId = ''
    let latestOpenedAt = -1
    let latestIdx = -1
    for (const candidateSpanId of historyBySpan.keys()) {
      const meta = earlierSpans.get(candidateSpanId)!
      if (meta.openedAt > latestOpenedAt || (meta.openedAt === latestOpenedAt && meta.idx > latestIdx)) {
        latestSpanId = candidateSpanId
        latestOpenedAt = meta.openedAt
        latestIdx = meta.idx
      }
    }
    const latestRecs = historyBySpan.get(latestSpanId) ?? []
    historyDetail = {
      totalCreated: historyCreated,
      latestSpanId,
      latestSpanOpenedAt: latestOpenedAt,
      latestRecords: latestRecs.map((rec) => {
        const childInfo = rec.childTaskId ? ctx.getChildTask?.(rec.childTaskId) : undefined
        return {
          dispatchId: rec.dispatchId,
          childTaskId: rec.childTaskId!,
          to: rec.to,
          ...(rec.agentId ? { agentId: rec.agentId } : {}),
          promptExcerpt: rec.promptExcerpt,
          acceptedAt: rec.acceptedAt,
          ...(childInfo?.status ? { childStatus: childInfo.status } : {})
        }
      })
    }
  }

  const counts: DispatchSpanCounts = {
    created,
    buildFailed,
    preparing,
    abandoned,
    rejected,
    investigations,
    recordsPruned,
    historyCreated
  }

  const baseDetail: DispatchSpanSummaryDetail = {
    records: recordItems,
    ...(rejectionDetail ? { rejections: rejectionDetail } : {}),
    investigations,
    ...(decisionDetail ? { decision: decisionDetail } : {}),
    ...(historyDetail ? { history: historyDetail } : {}),
    recordsPruned
  }

  // 规则 1：不可查（降级 / 身份冲突 / 该跨度记录全被裁掉）
  if (isDegraded) return makeUnavailable('degraded', counts, baseDetail)
  if (hasIdentityConflict) return makeUnavailable('identity_conflict', counts, baseDetail)
  if (recordsPruned > 0 && created === 0 && buildFailed === 0 && preparing === 0 && abandoned === 0) {
    return makeUnavailable('all_records_pruned', counts, baseDetail)
  }

  const formatSub = (parts: string[]): string | undefined => (parts.length ? parts.join(' · ') : undefined)
  const partialArchiveTag = recordsPruned > 0 ? ['部分记录已归档'] : []

  // 规则 2：已建单 >= 1 且建单失败 >= 1（有事实变体均不受 leaderCapable 与活跃状态限制）
  if (created >= 1 && buildFailed >= 1) {
    const subParts: string[] = []
    if (rejected > 0) subParts.push(`未受理 ${rejected}`)
    if (abandoned > 0) subParts.push(`已中止 ${abandoned}`)
    subParts.push(...partialArchiveTag)
    const sub = formatSub(subParts)
    return {
      spanId: cleanSpanId,
      variant: 'mixed',
      headline: `已建单 ${created} · 建单失败 ${buildFailed}`,
      ...(sub ? { sub } : {}),
      tone: 'warn',
      counts,
      detail: baseDetail
    }
  }

  // 规则 3：已建单 >= 1
  if (created >= 1) {
    const subParts: string[] = []
    if (rejected > 0) subParts.push(`未受理 ${rejected}`)
    if (abandoned > 0) subParts.push(`已中止 ${abandoned}`)
    subParts.push(...partialArchiveTag)
    const sub = formatSub(subParts)
    return {
      spanId: cleanSpanId,
      variant: 'created',
      headline: `已建单 ${created}`,
      ...(sub ? { sub } : {}),
      tone: 'ok',
      counts,
      detail: baseDetail
    }
  }

  // 规则 4：建单失败 >= 1
  if (buildFailed >= 1) {
    const subParts: string[] = ['查看原因']
    if (rejected > 0) subParts.push(`未受理 ${rejected}`)
    if (abandoned > 0) subParts.push(`已中止 ${abandoned}`)
    subParts.push(...partialArchiveTag)
    return {
      spanId: cleanSpanId,
      variant: 'build_failed',
      headline: '已受理，建单失败',
      sub: formatSub(subParts),
      tone: 'fail',
      counts,
      detail: baseDetail
    }
  }

  // 规则 5：仅有尚未结算的受理（accepted）
  if (preparing >= 1) {
    const subParts: string[] = ['建单中']
    if (rejected > 0) subParts.push(`未受理 ${rejected}`)
    if (abandoned > 0) subParts.push(`已中止 ${abandoned}`)
    subParts.push(...partialArchiveTag)
    return {
      spanId: cleanSpanId,
      variant: 'preparing',
      headline: `已受理 ${preparing}`,
      sub: formatSub(subParts),
      tone: 'progress',
      counts,
      detail: baseDetail
    }
  }

  // 规则 6：仅有已中止的受理（abandoned >= 1，且 created/buildFailed/preparing 均为 0）
  if (abandoned >= 1) {
    const subParts: string[] = ['已中止']
    if (rejected > 0) subParts.push(`未受理 ${rejected}`)
    subParts.push(...partialArchiveTag)
    return {
      spanId: cleanSpanId,
      variant: 'aborted',
      headline: `已受理 ${abandoned}`,
      sub: formatSub(subParts),
      tone: 'neutral',
      counts,
      detail: baseDetail
    }
  }

  // 规则 7：受理前被拒 >= 1
  if (rejected >= 1) {
    const subParts: string[] = [primaryRejectLabel(span.rejections), ...partialArchiveTag]
    return {
      spanId: cleanSpanId,
      variant: 'rejected',
      headline: '派单未受理',
      sub: formatSub(subParts),
      tone: 'warn',
      counts,
      detail: baseDetail
    }
  }

  // 规则 8：只读调查 >= 1
  if (investigations >= 1) {
    if (ctx.isActive) {
      const sub = formatSub(partialArchiveTag)
      return {
        spanId: cleanSpanId,
        variant: 'investigate_only',
        headline: `已发起只读调查 ${investigations} 单`,
        ...(sub ? { sub } : {}),
        tone: 'neutral',
        counts,
        detail: baseDetail
      }
    }
    const subParts = ['未派开发单', ...partialArchiveTag]
    return {
      spanId: cleanSpanId,
      variant: 'investigate_only',
      headline: `只读调查 ${investigations} 单`,
      sub: formatSub(subParts),
      tone: 'neutral',
      counts,
      detail: baseDetail
    }
  }

  // 规则 9–11（未派单类）：仅在开跨度时具备开发派单能力且跨度不再活跃后显示
  if (!effectiveLeaderCapable || ctx.isActive) return null

  // 规则 9：有调度说明
  if (span.decision) {
    const prefix = DISPATCH_DECISION_LABELS[span.decision.value]
    const subParts: string[] = []
    if (span.decision.value === 'delegate') {
      subParts.push('尚无受理记录')
    } else if (span.decision.reason) {
      subParts.push(span.decision.reason)
    }
    subParts.push(...partialArchiveTag)
    const sub = formatSub(subParts)
    return {
      spanId: cleanSpanId,
      variant: 'explained',
      headline: prefix,
      ...(sub ? { sub } : {}),
      tone: 'neutral',
      counts,
      detail: baseDetail
    }
  }

  // 规则 10：本任务更早的跨度有已建出的交付
  if (historyCreated >= 1) {
    return {
      spanId: cleanSpanId,
      variant: 'history',
      headline: '本次未派',
      sub: formatSub(['查看历史交付', ...partialArchiveTag]),
      tone: 'neutral',
      counts,
      detail: baseDetail
    }
  }

  // 规则 11：其余
  return {
    spanId: cleanSpanId,
    variant: 'none',
    headline: '本次未发起开发派单',
    sub: formatSub(['未记录原因', ...partialArchiveTag]),
    tone: 'neutral',
    counts,
    detail: baseDetail
  }
}
