import type { Agent } from './agents'
import type { AnalyticsSummary, ErrorAggregate, FailureInfo, Task, UsageAggregate } from '../shared/types'
import type { ModelUsageRow } from '../shared/usage-breakdown'
import { backfillUsageBreakdown, mergeModelUsageRow } from './usage-breakdown'
import { summarizePricing, type PricingInputs } from './usage-pricing'

const empty = (): UsageAggregate => ({ tasksWithTokens: 0, tasksWithCost: 0, runs: 0, completed: 0, failed: 0, cancelled: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, durationMs: 0 })

function add(target: UsageAggregate, task: Task) {
  target.runs++
  if (task.status === 'done') target.completed++
  if (task.status === 'failed') target.failed++
  if (task.status === 'cancelled') target.cancelled++
  const usage = task.usage
  if (usage) {
    const inp = usage.inputTokens || 0
    const out = usage.outputTokens || 0
    if (usage.tokensReported ?? !!(usage.totalTokens || inp || out)) target.tasksWithTokens = (target.tasksWithTokens ?? 0) + 1
    if (usage.costReported ?? usage.costUsd > 0) target.tasksWithCost = (target.tasksWithCost ?? 0) + 1
    target.inputTokens += inp
    target.outputTokens += out
    target.totalTokens += (usage.totalTokens || inp + out)
    target.costUsd += usage.costUsd || 0
    // 五类互斥投影：新任务直接取事件级结果；历史/原生 TaskUsage 按规范化字段回推（未知分量缺省不伪造）
    const parts = backfillUsageBreakdown(usage, task.backend)
    if (parts.freshInput !== undefined) target.freshInput = (target.freshInput ?? 0) + parts.freshInput
    if (parts.cacheRead !== undefined) target.cacheRead = (target.cacheRead ?? 0) + parts.cacheRead
    if (parts.cacheWrite !== undefined) target.cacheWrite = (target.cacheWrite ?? 0) + parts.cacheWrite
    if (parts.visibleOutput !== undefined) target.visibleOutput = (target.visibleOutput ?? 0) + parts.visibleOutput
    if (parts.reasoning !== undefined) target.reasoning = (target.reasoning ?? 0) + parts.reasoning
    if (parts.cacheInputTokens !== undefined) target.cacheInputTokens = (target.cacheInputTokens ?? 0) + parts.cacheInputTokens
    const usageDur = usage.durationMs || 0
    if (usageDur > 0) target.durationMs += usageDur
    else if (task.startedAt && task.endedAt) target.durationMs += Math.max(0, task.endedAt - task.startedAt)
  } else if (task.startedAt && task.endedAt) {
    target.durationMs += Math.max(0, task.endedAt - task.startedAt)
  }
}

/** 本地时区 YYYY-MM-DD，用作每日分桶键 */
function dayKey(timestamp: number): string {
  const d = new Date(timestamp)
  const month = `${d.getMonth() + 1}`.padStart(2, '0')
  const day = `${d.getDate()}`.padStart(2, '0')
  return `${d.getFullYear()}-${month}-${day}`
}

/** Build a stable usage/error report from durable task snapshots. */
export function buildAnalytics(tasks: Task[], agents: Agent[] = [], since?: number, until = Date.now(), inputs?: PricingInputs): AnalyticsSummary {
  const selected = tasks.filter((task) => {
    if (task.meetingTaskRole === 'container') return false
    const timestamp = task.endedAt ?? task.startedAt ?? task.createdAt
    return timestamp <= until && (since === undefined || timestamp >= since)
  })
  const totals = empty()
  const pricing = summarizePricing(selected, since, until, inputs)
  const backend = new Map<string, UsageAggregate>()
  const agent = new Map<string, UsageAggregate>()
  const days = new Map<string, UsageAggregate>()
  const hours = new Map<string, UsageAggregate>()
  const ended = new Map<number, number>()
  // 模型分项只在 totals 聚合一次，避免给每个日/时段/后端/队员桶都塞整份模型列表
  const modelRows = new Map<string, ModelUsageRow>()
  const agentNames = new Map<string, string>(agents.map((item) => [item.id, item.name]))
  agentNames.set('__unassigned', '未指派')
  const errors = new Map<string, ErrorAggregate>()
  for (const task of selected) {
    add(totals, task)
    if (task.endedAt != null && (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled')) {
      const end = new Date(task.endedAt)
      const key = end.getDay() * 24 + end.getHours()
      if (Number.isFinite(key)) ended.set(key, (ended.get(key) ?? 0) + 1)
    }
    for (const row of task.usage?.modelUsage ?? []) mergeModelUsageRow(modelRows, row)
    const timestamp = task.endedAt ?? task.startedAt ?? task.createdAt
    const day = dayKey(timestamp)
    if (!days.has(day)) days.set(day, empty())
    add(days.get(day)!, task)
    const hour = `${day} ${String(new Date(timestamp).getHours()).padStart(2, '0')}`
    if (!hours.has(hour)) hours.set(hour, empty())
    add(hours.get(hour)!, task)
    if (!backend.has(task.backend)) backend.set(task.backend, empty())
    add(backend.get(task.backend)!, task)
    const agentKey = task.agentId ?? '__unassigned'
    if (!agent.has(agentKey)) agent.set(agentKey, empty())
    add(agent.get(agentKey)!, task)
    if (task.status === 'failed') {
      const failure = task.failure
      const code = failure?.code ?? 'unknown'
      const title = failure?.title ?? task.error ?? 'Agent execution error'
      const existing = errors.get(code)
      if (existing) {
        existing.count++
        existing.lastSeenAt = Math.max(existing.lastSeenAt ?? 0, task.endedAt ?? task.startedAt ?? task.createdAt)
      } else {
        errors.set(code, { code, title, count: 1, retryable: failure?.retryable ?? false, lastSeenAt: task.endedAt ?? task.startedAt ?? task.createdAt })
      }
    }
  }
  const toRows = (map: Map<string, UsageAggregate>, labels: Map<string, string>) => [...map.entries()]
    .map(([key, value]) => ({ key, label: labels.get(key) ?? key, ...value }))
    .sort((a, b) => b.runs - a.runs || b.costUsd - a.costUsd)
  if (modelRows.size) totals.modelUsage = [...modelRows.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))
  return {
    ...(since === undefined ? {} : { since }),
    until,
    generatedAt: Date.now(),
    totals,
    ...(pricing ? { pricing } : {}),
    endedByHour: [...ended].sort(([a], [b]) => a - b)
      .map(([key, runs]) => ({ weekday: Math.floor(key / 24), hour: key % 24, runs })),
    byBackend: toRows(backend, new Map([...backend.keys()].map((key) => [key, key]))),
    byAgent: toRows(agent, agentNames),
    byDay: [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, value]) => ({ date, ...value })),
    byHour: [...hours.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([hour, value]) => ({ hour, ...value })),
    errors: [...errors.values()].sort((a, b) => b.count - a.count || (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))
  }
}

export type { FailureInfo }
