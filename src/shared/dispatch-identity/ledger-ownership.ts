// 受理所有权与收编：effective*Owner、保护资格判定与收编/隔离/屏障归约（纯函数）。

import type { Task } from '../types'
import type {
  DispatchAdoptionTrigger,
  DispatchRecoveryMode,
  DispatchBarrierKind,
  DispatchLedger,
  DispatchAttempt,
  DispatchRecordAttempts,
  DispatchRecord,
} from './types'
import {
  DISPATCH_ADOPTION_CAP,
  DISPATCH_ISOLATED_REASON_MAX_CHARS,
  DISPATCH_ATTEMPT_KINDS,
  isDispatchAdoptionTrigger,
  isDispatchRecoveryMode,
  isDispatchBarrierKind,
} from './types'
import { isNonNegativeFinite, nonEmptyString, clampDispatchText } from './id-and-text'
import { pruneDispatchLedger } from './ledger-normalize'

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
