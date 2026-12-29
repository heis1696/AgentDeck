import { createHash } from 'node:crypto'
import { MAX_PENDING_FOLLOWUPS, MAX_PENDING_FOLLOWUP_CONTENT, type PendingFollowUp, type TaskEvent } from '../shared/types'
import { isJsonObject } from './persistence'

/** 判断条目是否携带过认领/发送/回执痕迹（用于区分干净排队态与不完整/未知态） */
export function hasPendingFollowUpAttemptEvidence(item: {
  attemptId?: unknown
  fingerprint?: unknown
  owner?: unknown
  runId?: unknown
  receipt?: unknown
  retryUncertain?: unknown
}): boolean {
  return item.attemptId !== undefined || item.fingerprint !== undefined ||
    item.owner !== undefined || item.runId !== undefined || item.receipt !== undefined || item.retryUncertain !== undefined
}

/** 仅当状态仍为 queued（或旧格式缺省）且无任何认领/发送/回执痕迹时，才可确认尚未认领 */
export function isUnclaimedPendingFollowUp(item: PendingFollowUp): boolean {
  return (item.state === undefined || item.state === 'queued') && !hasPendingFollowUpAttemptEvidence(item)
}

export function normalizePendingFollowUps(rawQueue: unknown): PendingFollowUp[] | undefined {
  if (!Array.isArray(rawQueue)) return undefined
  const seenIds = new Set<string>()
  const cleaned: PendingFollowUp[] = []
  for (const entry of rawQueue) {
    if (cleaned.length >= MAX_PENDING_FOLLOWUPS) break
    if (!isJsonObject(entry)) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const content = typeof entry.content === 'string' ? entry.content.trim().slice(0, MAX_PENDING_FOLLOWUP_CONTENT) : ''
    const createdAt = entry.createdAt
    if (!id || !content || typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt <= 0) continue
    if (seenIds.has(id)) continue
    seenIds.add(id)
    const state = entry.state
    const owner = entry.owner
    const receipt = entry.receipt
    const valid = typeof entry.attemptId === 'string' && !!entry.attemptId &&
      typeof entry.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(entry.fingerprint) &&
      isJsonObject(owner) && typeof owner.pid === 'number' && Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
      typeof owner.token === 'string' && !!owner.token && typeof owner.instance === 'string' && !!owner.instance
    const validRunId = typeof entry.runId === 'string' && !!entry.runId
    const validReceipt = isJsonObject(receipt) && typeof receipt.runId === 'string' && !!receipt.runId &&
      typeof receipt.eventId === 'string' && !!receipt.eventId &&
      Number.isSafeInteger(receipt.eventSeq) && Number(receipt.eventSeq) > 0
    const validAccepted = validRunId && validReceipt && receipt.runId === entry.runId
    const hasAttempt = hasPendingFollowUpAttemptEvidence(entry)
    const queued = state === undefined || state === 'queued'
    const uncertain = queued ? hasAttempt :
      !valid || (state !== 'claimed' && state !== 'sending' && (state !== 'accepted' || !validAccepted))
    cleaned.push({
      id,
      content,
      createdAt,
      ...(state === 'queued' ? { state } : {}),
      ...(valid ? {
        attemptId: entry.attemptId as string, fingerprint: entry.fingerprint as string,
        owner: { pid: owner.pid as number, instance: owner.instance as string, token: owner.token as string },
        ...(validRunId ? { runId: entry.runId as string } : {}),
        ...(entry.retryUncertain === true ? { retryUncertain: true } : {}),
        ...(validReceipt
          ? { receipt: { runId: receipt.runId as string, eventId: receipt.eventId as string, eventSeq: Number(receipt.eventSeq) } } : {})
      } : {}),
      ...(uncertain ? { state: 'uncertain' as const, lastError: '发送凭证不完整或结果未知，请核实状态后手动重试' }
        : state === 'claimed' || state === 'sending' || state === 'accepted' ? { state } : {}),
      ...(entry.relay === true ? { relay: true } : {}),
      ...(typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) && entry.updatedAt > 0 ? { updatedAt: entry.updatedAt } : {}),
      ...(typeof entry.lastError === 'string' && entry.lastError.trim() ? { lastError: entry.lastError.trim().slice(0, 240) } : {})
    })
  }
  return cleaned.length ? cleaned : undefined
}

export function followUpFingerprint(taskId: string, item: Pick<PendingFollowUp, 'content' | 'relay'>): string {
  return createHash('sha256').update(JSON.stringify([taskId, item.content, item.relay === true])).digest('hex')
}

export function followUpEventId(item: PendingFollowUp, runId: string): string {
  return 'pending-follow-up-' + createHash('sha256')
    .update(JSON.stringify([item.id, item.attemptId, item.fingerprint, item.owner?.token, runId])).digest('hex')
}

export function matchesFollowUpEvent(item: PendingFollowUp, event: TaskEvent | null | undefined): boolean {
  return !!item.runId && !!event && event.kind === 'user' && event.execution?.runId === item.runId &&
    event.eventId === followUpEventId(item, item.runId) && event.text === item.content
}
