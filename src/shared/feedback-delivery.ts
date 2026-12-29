// 任务内的回灌凭据只含摘要、批次、尝试号和状态。sending 跨重启保留，缺少回执时禁止重放。
export const MAX_FEEDBACK_DELIVERIES = 64
export const MAX_FEEDBACK_BATCHES = 128
export const MAX_FEEDBACK_REPORTS = 256

export type FeedbackBatchState = 'ready' | 'sending' | 'not_sent' | 'rejected' | 'uncertain' | 'confirmed'

export interface FeedbackBatchReceipt {
  readonly batchIndex: number
  readonly reportVersionDigest: string
  /** 每项原始报告的版本摘要，供跨批重组与迟到回灌核对。 */
  readonly reportVersions: readonly string[]
  readonly state: FeedbackBatchState
  readonly attemptId?: string
  readonly ownerDigest?: string
}

export interface FeedbackDeliveryEntry {
  readonly feedbackId: string
  readonly requestDigest: string
  readonly batches: readonly FeedbackBatchReceipt[]
  readonly familyNotesVersion?: number
  /** 全部批次确认后，另一次事务完成总确认。 */
  readonly acknowledged?: true
}

export interface FeedbackDelivery {
  readonly version: 1
  readonly entries: readonly FeedbackDeliveryEntry[]
  readonly blocked?: true
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

function normalizeBatch(raw: unknown, index: number): FeedbackBatchReceipt | undefined {
  if (!isObject(raw) || raw.batchIndex !== index || !isDigest(raw.reportVersionDigest)
    || !Array.isArray(raw.reportVersions) || raw.reportVersions.length > MAX_FEEDBACK_REPORTS
    || !raw.reportVersions.every(isDigest)) return
  const batch = { batchIndex: index, reportVersionDigest: raw.reportVersionDigest, reportVersions: raw.reportVersions }
  const state = raw.state
  if (state === 'ready') return { ...batch, state }
  if (state !== 'sending' && state !== 'not_sent' && state !== 'rejected' && state !== 'uncertain' && state !== 'confirmed') return
  if (!isDigest(raw.ownerDigest) || typeof raw.attemptId !== 'string' || !/^[a-f0-9]{32}$/.test(raw.attemptId)) return
  return { ...batch, state, ownerDigest: raw.ownerDigest, attemptId: raw.attemptId }
}

function normalizeEntry(raw: unknown): FeedbackDeliveryEntry | undefined {
  if (!isObject(raw) || typeof raw.feedbackId !== 'string' || !/^fb_[a-f0-9]{64}$/.test(raw.feedbackId)
    || !isDigest(raw.requestDigest) || !Array.isArray(raw.batches)
    || !raw.batches.length || raw.batches.length > MAX_FEEDBACK_BATCHES) return
  const batches: FeedbackBatchReceipt[] = []
  let reportCount = 0
  for (const value of raw.batches) {
    const batch = normalizeBatch(value, batches.length)
    if (!batch || (batches.at(-1)?.state !== 'confirmed' && batches.length > 0 && batch.state !== 'ready')) return
    reportCount += batch.reportVersions.length
    if (reportCount > MAX_FEEDBACK_REPORTS) return
    batches.push(batch)
  }
  if (raw.acknowledged !== undefined && (raw.acknowledged !== true || batches.some(b => b.state !== 'confirmed'))) return
  const version = raw.familyNotesVersion
  if (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)) return
  return {
    feedbackId: raw.feedbackId, requestDigest: raw.requestDigest, batches,
    ...(version !== undefined ? { familyNotesVersion: version } : {}),
    ...(raw.acknowledged ? { acknowledged: true } : {})
  }
}

/** 旧任务没有此字段。损坏或越界的账本保守封存，避免丢掉正在发送的批次后误判为首次发送。 */
export function normalizeFeedbackDelivery(raw: unknown): FeedbackDelivery | undefined {
  if (raw === undefined) return
  const blocked: FeedbackDelivery = { version: 1, entries: [], blocked: true }
  if (!isObject(raw) || raw.version !== 1 || raw.blocked !== undefined
    || !Array.isArray(raw.entries) || raw.entries.length > MAX_FEEDBACK_DELIVERIES) return blocked
  const entries: FeedbackDeliveryEntry[] = []
  const seen = new Set<string>()
  for (const value of raw.entries) {
    const entry = normalizeEntry(value)
    if (!entry || seen.has(entry.feedbackId)) return blocked
    seen.add(entry.feedbackId)
    entries.push(entry)
  }
  return { version: 1, entries }
}
