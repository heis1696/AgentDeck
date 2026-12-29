// 派单台账的规范化与裁剪：空账构造、按上限裁剪与迁移清洗 normalize*。

import type { RunTrigger } from '../types'
import { normalizeWriteScopeEntry } from '../write-scope'
import { archiveDispatchDelivery, normalizeArchivedDispatchDelivery, normalizeDispatchDeliveryId, readDispatchDeliveryIdentity } from './delivery'
import type {
  DispatchAttemptKind,
  DispatchRejectCode,
  DispatchLedger,
  RequestSpanRejectionLast,
  RequestSpanRecord,
  DispatchAttempt,
  DispatchAdoptionRecord,
  DispatchRecord,
} from './types'
import {
  DISPATCH_LEDGER_VERSION,
  DISPATCH_LEDGER_MAX_SPANS,
  DISPATCH_LEDGER_MAX_RECORDS,
  DISPATCH_LEDGER_MAX_BYTES,
  DISPATCH_ATTEMPT_RECENT_CAP,
  DISPATCH_ADOPTION_CAP,
  DISPATCH_WRITE_SCOPE_MAX_ITEMS,
  DISPATCH_ISOLATED_REASON_MAX_CHARS,
  DISPATCH_FAIL_REASON_MAX_CHARS,
  DISPATCH_REJECT_REASON_MAX_CHARS,
  DISPATCH_DECISION_REASON_MAX_CHARS,
  DISPATCH_ATTEMPT_KINDS,
  DISPATCH_REJECT_CODES,
  DISPATCH_CORRUPTED_RECOVERY_REASON,
  VALID_RUN_TRIGGERS,
  isDispatchAttemptKind,
  isDispatchRejectCode,
  isDispatchDecision,
  isDispatchTaskType,
  isRequestSpanOrigin,
  isRequestSpanCloseState,
  isDispatchRecordChannel,
  isDispatchRecordState,
  isDispatchAdoptionTrigger,
  isDispatchRecoveryMode,
  isDispatchBarrierKind,
} from './types'
import {
  isPlainObject,
  isNonNegativeFinite,
  isNonNegativeInt,
  isPositiveInt,
  nonEmptyString,
  clampDispatchText,
  makePromptExcerpt,
  utf8ByteLength,
} from './id-and-text'

// ---- 空账构造与裁剪 ----

export function createEmptyDispatchLedger(): DispatchLedger {
  return { v: DISPATCH_LEDGER_VERSION, spans: [], records: [] }
}
export interface DispatchLedgerPruneLimits {
  maxSpans?: number
  maxRecords?: number
  maxBytes?: number
}
export function isSpanClosed(span: RequestSpanRecord): boolean {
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
  // The size budget applies to the span projection. Delivery receipts must survive its pruning.
  const { archivedDeliveries, ...projection } = ledger

  if (
    ledger.spans.length <= maxSpans
    && ledger.records.length <= maxRecords
    && utf8ByteLength(JSON.stringify(projection)) <= maxBytes
  ) {
    return ledger
  }

  let spans = ledger.spans.slice()
  let records = ledger.records.slice()
  const clonedSpanIds = new Set<string>()
  let newlyPrunedSpans = 0
  let newlyPrunedRecords = 0
  const archived = [...(archivedDeliveries ?? [])]
  const archive = (record: DispatchRecord) => {
    const receipt = archiveDispatchDelivery(record)
    if (receipt) archived.push(receipt)
  }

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
    archive(removed)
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
        archive(rec)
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
  let candidate = buildLedgerWithPruned(projection, spans, records, newlyPrunedSpans, newlyPrunedRecords)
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
    candidate = buildLedgerWithPruned(projection, spans, records, newlyPrunedSpans, newlyPrunedRecords)
  }

  if (newlyPrunedSpans === 0 && newlyPrunedRecords === 0) return ledger
  return archived.length ? { ...candidate, archivedDeliveries: archived } : candidate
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
  const delivery = readDispatchDeliveryIdentity(raw)
  if (delivery) Object.assign(record, delivery)
  else if (raw.deliveryId !== undefined || raw.payloadFingerprint !== undefined || raw.attemptId !== undefined) {
    record.deliveryId = normalizeDispatchDeliveryId(raw.deliveryId)
    recoveryFieldCorrupted = true
    sanitized = true
  }
  if (record.deliveryId && raw.deliveryExplicit === true) record.deliveryExplicit = true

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

  const archivedDeliveries = Array.isArray(raw.archivedDeliveries)
    ? raw.archivedDeliveries.flatMap((entry) => normalizeArchivedDispatchDelivery(entry) ?? [])
    : []
  if (raw.archivedDeliveries !== undefined && (!Array.isArray(raw.archivedDeliveries)
    || raw.archivedDeliveries.length !== archivedDeliveries.length)) degradeAllSpans = true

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
    ...(pruned ? { pruned } : {}),
    ...(archivedDeliveries.length ? { archivedDeliveries } : {})
  }
}
