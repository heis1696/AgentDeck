/**
 * P-1 协作调度身份与旁路派单账共享契约（main 与 renderer 共用）。
 *
 * 铁律：
 * - 纯 TypeScript：严禁 import node:*、electron 或 src/main/** 下任何文件；
 * - 归约与聚合均为纯函数：不调用 Date.now / 随机数，不原地修改入参，无变化返回原引用；
 * - P-1 仅记录事实，不替代既有去重、运行所有权、回灌与审核最终裁决语义。
 */
// 调度身份共享契约的类型层：常量、枚举、类型守卫与核心持久化数据结构。

import type { RunTrigger } from '../types'
import type { ArchivedDispatchDelivery, DispatchDeliveryIdentity } from './delivery'
import { WRITE_SCOPE_MAX_ITEMS } from '../write-scope'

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
export const VALID_RUN_TRIGGERS: ReadonlySet<string> = new Set<RunTrigger>([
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
  archivedDeliveries?: ArchivedDispatchDelivery[]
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
export interface DispatchRecord extends Partial<DispatchDeliveryIdentity> {
  dispatchId: string
  /** Omitted for IDs allocated by the platform and for records predating delivery receipts. */
  deliveryExplicit?: true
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
