// 跨度摘要展示：A3 聚合纯函数，把台账跨度聚合成面向界面的摘要与文案。

import type { TaskStatus } from '../types'
import type {
  DispatchRejectCode,
  DispatchDecision,
  DispatchTaskType,
  DispatchRecordChannel,
  DispatchRecordState,
  DispatchSummaryVariant,
  DispatchLedger,
  RequestSpanRejections,
  DispatchRecord,
} from './types'
import {
  DISPATCH_ATTEMPT_KINDS,
  DISPATCH_REJECT_CODES,
  DISPATCH_REJECT_CODE_LABELS,
  DISPATCH_DECISION_LABELS,
} from './types'
import { nonEmptyString } from './id-and-text'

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
