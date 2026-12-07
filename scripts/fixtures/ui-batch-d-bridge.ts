/**
 * Batch D 冒烟假桥（UsageView）：在 ui-draft-bridge 的最小桥之上，
 * 按主进程真实行为补齐「用量汇总」：
 *
 * - analytics:summary —— 可脚本化的成功/失败结果；延迟与乱序由用例直接接管 promise。
 */
import { getDraftBridge } from './ui-draft-bridge'
import type { AnalyticsSummary, ErrorAggregate, UsageAggregate } from '../../shared/types'

const api = window.agentdeck
void getDraftBridge()

/* ------------------------------------------------------------ 用量汇总 */

const pad2 = (n: number) => `${n}`.padStart(2, '0')
const dayKeyAt = (ts: number) => {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export interface UsageSeed {
  runs: number
  completed?: number
  failed?: number
  cancelled?: number
  days?: number
  until?: number
  inputTokens?: number
  outputTokens?: number
  costUsd?: number
  errors?: ErrorAggregate[]
}

/** 构造一份与 analytics.ts buildAnalytics 同形状的汇总：runs 含完成/失败/取消/进行中的全部记录 */
export function usageSummary(seed: UsageSeed): AnalyticsSummary {
  const until = seed.until ?? Date.now()
  const inputTokens = seed.inputTokens ?? seed.runs * 1_000
  const outputTokens = seed.outputTokens ?? seed.runs * 400
  const totals: UsageAggregate = {
    runs: seed.runs,
    completed: seed.completed ?? seed.runs,
    failed: seed.failed ?? 0,
    cancelled: seed.cancelled ?? 0,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd: seed.costUsd ?? 0,
    durationMs: seed.runs * 60_000
  }
  const days = seed.days ?? 0
  const byDay = Array.from({ length: days }, (_, i) => {
    const ts = until - (days - 1 - i) * 86_400_000
    const dayInput = 500 + i * 100
    const dayOutput = 200 + i * 20
    return {
      runs: 1,
      completed: 1,
      failed: i === days - 1 && seed.failed ? Math.min(seed.failed, 1) : 0,
      cancelled: 0,
      inputTokens: dayInput,
      outputTokens: dayOutput,
      totalTokens: dayInput + dayOutput,
      costUsd: 0,
      durationMs: 1_000,
      date: dayKeyAt(ts)
    }
  })
  const row = (key: string, label: string, runs: number): UsageAggregate & { key: string; label: string } => ({
    key, label, runs, completed: runs, failed: 0, cancelled: 0,
    inputTokens: runs * 500, outputTokens: runs * 200, totalTokens: runs * 700, costUsd: 0, durationMs: runs * 1_000
  })
  return {
    since: undefined,
    until,
    generatedAt: until,
    totals,
    byBackend: [row('zcode', 'zcode', Math.max(1, Math.ceil(seed.runs / 2))), row('codex', 'codex', Math.max(1, Math.floor(seed.runs / 2)))],
    byAgent: [row('lead', '工程领队', Math.max(1, Math.ceil(seed.runs / 2)))],
    errors: seed.errors ?? [],
    byDay
  }
}

interface SummaryScript {
  summary?: AnalyticsSummary
  error?: string
}

const analyticsCalls: Array<{ since?: number }> = []
let summaryScript: SummaryScript[] = []
let defaultSummary = usageSummary({ runs: 12, days: 7 })

api.analytics.summary = async (input) => {
  analyticsCalls.push({ since: input?.since })
  const scripted = summaryScript.shift()
  if (scripted?.error) throw new Error(scripted.error)
  return scripted?.summary ?? defaultSummary
}

export interface BatchDBridge {
  analyticsCalls: Array<{ since?: number }>
  /** 下一次 analytics:summary 的脚本（shift 消费；用尽回退 defaultSummary） */
  scriptSummary(...items: SummaryScript[]): void
  setDefaultSummary(summary: AnalyticsSummary): void
  reset(): void
}

export function getBatchDBridge(): BatchDBridge {
  return {
    analyticsCalls,
    scriptSummary: (...items) => { summaryScript = [...summaryScript, ...items] },
    setDefaultSummary: (summary) => { defaultSummary = summary },
    reset: () => {
      summaryScript = []
      defaultSummary = usageSummary({ runs: 12, days: 7 })
      analyticsCalls.length = 0
    }
  }
}
