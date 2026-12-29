// 派单台账写入操作：open/close span、record* 归约与 markSpanDegraded（纯函数）。

import type { RunTrigger } from '../types'
import { readDispatchDeliveryIdentity, type DispatchDeliveryIdentity } from './delivery'
import { normalizeWriteScopeEntry } from '../write-scope'
import type {
  DispatchAttemptKind,
  DispatchRejectCode,
  DispatchDecision,
  DispatchTaskType,
  RequestSpanOrigin,
  RequestSpanCloseState,
  DispatchRecordChannel,
  CollabProtocol,
  DispatchLedger,
  RequestSpanRejections,
  RequestSpanDecision,
  RequestSpanRecord,
  DispatchAttempt,
  DispatchRecordAttempts,
  DispatchRecord,
} from './types'
import {
  DISPATCH_ATTEMPT_RECENT_CAP,
  DISPATCH_WRITE_SCOPE_MAX_ITEMS,
  DISPATCH_FAIL_REASON_MAX_CHARS,
  DISPATCH_REJECT_REASON_MAX_CHARS,
  DISPATCH_DECISION_REASON_MAX_CHARS,
  VALID_RUN_TRIGGERS,
  isDispatchAttemptKind,
  isDispatchRejectCode,
  isDispatchDecision,
  isDispatchTaskType,
  isRequestSpanOrigin,
  isRequestSpanCloseState,
  isDispatchRecordChannel,
} from './types'
import {
  isNonNegativeFinite,
  isPositiveInt,
  nonEmptyString,
  clampDispatchText,
  makePromptExcerpt,
} from './id-and-text'
import { createEmptyDispatchLedger, isSpanClosed, pruneDispatchLedger } from './ledger-normalize'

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
export interface RecordDispatchAcceptedInput extends Partial<DispatchDeliveryIdentity> {
  dispatchId: string
  deliveryExplicit?: true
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
  const delivery = readDispatchDeliveryIdentity(input)
  if (input.deliveryId !== undefined && !delivery) return ledger
  if (ledger.records.some((record) => record.dispatchId === dispatchId
    || (delivery && record.deliveryId === delivery.deliveryId))) return ledger
  if (delivery && ledger.archivedDeliveries?.some((receipt) => receipt.deliveryId === delivery.deliveryId)) return ledger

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
    ...delivery,
    ...(delivery && input.deliveryExplicit ? { deliveryExplicit: true } : {}),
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
