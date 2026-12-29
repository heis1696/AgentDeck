/**
 * 用量构成 UI 冒烟假桥（scripts/smoke-ui-usage-breakdown.mjs 专用）：
 * - window.agentdeck 最小实现：analytics.summary 可脚本化（成功/失败/乱序由用例接管），
 *   tasks.onUpdated / onDeleted 提供空监听表，满足 useUsageSummary 的订阅面；
 * - breakdownSummary(seed)：构造与 main/analytics.ts 同形状的 AnalyticsSummary，
 *   五类互斥分项 / cacheInputTokens / modelUsage / tasksWithCost 全部可脚本化；
 *   legacy=true 时产出阶段 4 之前的旧快照（不含任何新字段）。
 *
 * 本模块必须先于渲染层模块执行（smoke 的 stdin bundle 里排第一个 import）：
 * api.ts 的 bridge 常量在模块初始化时读 window.agentdeck。
 */
import type { AnalyticsSummary, UsageAggregate } from '../../../src/shared/types'
import type { ModelUsageRow } from '../../../src/shared/usage-breakdown'

type AnyRecord = Record<string, unknown>

const callLog: Array<{ since?: number }> = []
const updatedListeners = new Set<(task: unknown) => void>()
const deletedListeners = new Set<(id: string) => void>()
let scripted: Array<{ summary?: AnalyticsSummary; error?: string }> = []
let defaultSummary: AnalyticsSummary | null = null

function ensureAgentdeck(): AnyRecord {
  const w = window as unknown as { agentdeck?: AnyRecord }
  if (!w.agentdeck) w.agentdeck = {}
  const api = w.agentdeck
  if (!api.analytics) api.analytics = {}
  if (!api.tasks) api.tasks = {}
  return api
}

const api = ensureAgentdeck()

api.analytics.summary = async (input?: { since?: number }) => {
  callLog.push({ since: input?.since })
  const next = scripted.shift()
  if (next?.error) throw new Error(next.error)
  if (next?.summary) return next.summary
  if (defaultSummary) return defaultSummary
  throw new Error('usage-breakdown fixture: 未脚本化任何汇总')
}
api.tasks.onUpdated = (fn: (task: unknown) => void) => {
  updatedListeners.add(fn)
  return () => updatedListeners.delete(fn)
}
api.tasks.onDeleted = (fn: (id: string) => void) => {
  deletedListeners.add(fn)
  return () => deletedListeners.delete(fn)
}

export interface BreakdownSeed {
  runs?: number
  completed?: number
  /** 实报费用覆盖的任务数；显式传 0 表示「运行过但没有任何费用实报」 */
  tasksWithCost?: number
  costUsd?: number
  freshInput?: number
  cacheRead?: number
  cacheWrite?: number
  visibleOutput?: number
  reasoning?: number
  cacheInputTokens?: number
  modelUsage?: ModelUsageRow[]
  /** true = 阶段 4 之前的旧快照：不含任何新增字段 */
  legacy?: boolean
  until?: number
}

/** 构造一份与 analytics.ts buildAnalytics 同形状的汇总；新字段按 seed 显式携带（缺省不带） */
export function breakdownSummary(seed: BreakdownSeed = {}): AnalyticsSummary {
  const until = seed.until ?? Date.now()
  const runs = seed.runs ?? 10
  const totals: AnyRecord = {
    tasksWithTokens: runs,
    runs,
    completed: seed.completed ?? runs,
    failed: 0,
    cancelled: 0,
    inputTokens: seed.legacy ? 1500 : 105_000,
    outputTokens: seed.legacy ? 500 : 20_000,
    totalTokens: seed.legacy ? 2000 : 125_000,
    costUsd: seed.costUsd ?? 0,
    durationMs: runs * 60_000
  }
  if (!seed.legacy) {
    if (seed.tasksWithCost !== undefined) totals.tasksWithCost = seed.tasksWithCost
    for (const key of ['freshInput', 'cacheRead', 'cacheWrite', 'visibleOutput', 'reasoning'] as const) {
      if (seed[key] !== undefined) totals[key] = seed[key]
    }
    if (seed.cacheInputTokens !== undefined) totals.cacheInputTokens = seed.cacheInputTokens
    if (seed.modelUsage !== undefined) totals.modelUsage = seed.modelUsage
  }
  return {
    until,
    generatedAt: until,
    totals: totals as unknown as UsageAggregate,
    byBackend: [],
    byAgent: [],
    errors: [],
    byDay: []
  }
}

export interface UsageBreakdownBridge {
  calls: Array<{ since?: number }>
  /** 依次脚本化后续 analytics:summary 的结果（shift 消费；用尽回退 default） */
  script(...items: Array<{ summary?: AnalyticsSummary; error?: string }>): void
  setDefault(summary: AnalyticsSummary): void
  reset(): void
}

export function getUsageBreakdownBridge(): UsageBreakdownBridge {
  return {
    calls: callLog,
    script: (...items) => { scripted.push(...items) },
    setDefault: (summary) => { defaultSummary = summary },
    reset: () => {
      scripted = []
      defaultSummary = null
      callLog.length = 0
    }
  }
}
