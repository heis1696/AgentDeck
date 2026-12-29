import { clampDispatchText, isPlainObject, nonEmptyString } from './id-and-text'
import { DISPATCH_FAIL_REASON_MAX_CHARS, isDispatchRecordState } from './types'
import type { DispatchRecord, DispatchRecordState } from './types'

export const DISPATCH_DELIVERY_ID_MAX_LENGTH = 128
export const DISPATCH_ATTACHMENT_MAX_ITEMS = 32

export interface DispatchAttachmentRef {
  id: string
  version: string
}

export interface DispatchDeliveryIdentity {
  deliveryId: string
  payloadFingerprint: string
  attemptId: string
}

/** Settled receipts outlive pruning of the span projection. */
export interface ArchivedDispatchDelivery extends Partial<DispatchDeliveryIdentity> {
  deliveryId: string
  dispatchId: string
  requestSpanId: string
  originRunId: string
  deliveryExplicit?: true
  to: string
  state: Exclude<DispatchRecordState, 'accepted'>
  childTaskId?: string
  failReason?: string
  isolated?: true
}

export function normalizeDispatchDeliveryId(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > DISPATCH_DELIVERY_ID_MAX_LENGTH || /[\x00-\x1f\x7f-\x9f]/.test(raw)) return undefined
  return raw.trim() || undefined
}

export function normalizeDispatchAttachments(raw: unknown): DispatchAttachmentRef[] | undefined {
  if (!Array.isArray(raw) || raw.length > DISPATCH_ATTACHMENT_MAX_ITEMS) return undefined
  const refs = new Map<string, DispatchAttachmentRef>()
  for (const entry of raw) {
    if (!isPlainObject(entry)) return undefined
    const id = normalizeDispatchDeliveryId(entry.id)
    const version = normalizeDispatchDeliveryId(entry.version)
    if (!id || !version) return undefined
    refs.set(JSON.stringify([id, version]), { id, version })
  }
  return [...refs.keys()].sort().map((key) => refs.get(key)!)
}

export function readDispatchDeliveryIdentity(raw: Partial<Record<keyof DispatchDeliveryIdentity, unknown>>): DispatchDeliveryIdentity | undefined {
  const deliveryId = normalizeDispatchDeliveryId(raw.deliveryId)
  const attemptId = normalizeDispatchDeliveryId(raw.attemptId)
  const payloadFingerprint = raw.payloadFingerprint
  if (!deliveryId || !attemptId || typeof payloadFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(payloadFingerprint)) return undefined
  return { deliveryId, payloadFingerprint, attemptId }
}

export function archiveDispatchDelivery(record: DispatchRecord): ArchivedDispatchDelivery | undefined {
  if (!record.deliveryId || record.state === 'accepted') return undefined
  return {
    deliveryId: record.deliveryId,
    ...readDispatchDeliveryIdentity(record),
    dispatchId: record.dispatchId,
    requestSpanId: record.requestSpanId,
    originRunId: record.originRunId,
    ...(record.deliveryExplicit ? { deliveryExplicit: true } : {}),
    to: record.to,
    state: record.state,
    ...(record.childTaskId ? { childTaskId: record.childTaskId } : {}),
    ...(record.failReason ? { failReason: record.failReason } : {}),
    ...(record.isolated ? { isolated: true } : {})
  }
}

export function normalizeArchivedDispatchDelivery(raw: unknown): ArchivedDispatchDelivery | undefined {
  if (!isPlainObject(raw)) return undefined
  const deliveryId = normalizeDispatchDeliveryId(raw.deliveryId)
  const dispatchId = nonEmptyString(raw.dispatchId)
  const requestSpanId = nonEmptyString(raw.requestSpanId)
  const originRunId = nonEmptyString(raw.originRunId)
  const to = nonEmptyString(raw.to)
  if (!deliveryId || !dispatchId || !requestSpanId || !originRunId || !to || !isDispatchRecordState(raw.state) || raw.state === 'accepted') return undefined
  const childTaskId = nonEmptyString(raw.childTaskId)
  const failReason = clampDispatchText(nonEmptyString(raw.failReason), DISPATCH_FAIL_REASON_MAX_CHARS)
  return {
    deliveryId, ...readDispatchDeliveryIdentity(raw), dispatchId, requestSpanId, originRunId,
    ...(raw.deliveryExplicit === true ? { deliveryExplicit: true } : {}),
    to, state: raw.state,
    ...(childTaskId ? { childTaskId } : {}),
    ...(failReason ? { failReason } : {}),
    ...(raw.isolated === true ? { isolated: true } : {})
  }
}
