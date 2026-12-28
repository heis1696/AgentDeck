// B1 协作指标汇总：分组统计、中位数/均值与 summarizeCollabMetrics（纯函数）。

import type { Task } from '../types'
import type { CollabProtocol, DispatchLedger, DispatchRecord } from './types'
import { COLLAB_PROTOCOLS } from './types'
import { isNonNegativeFinite, isPositiveInt, nonEmptyString } from './id-and-text'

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
