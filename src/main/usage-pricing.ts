import type { Task, TaskUsage } from '../shared/types'
import type { TokenBreakdown } from '../shared/usage-breakdown'
import type { UsagePricing } from '../shared/usage-pricing'

const categories = ['freshInput', 'cacheRead', 'cacheWrite', 'visibleOutput', 'reasoning'] as const
type Rates = Record<keyof TokenBreakdown, string>

interface Period {
  accountId: string
  since: number
  until: number
}

/** Supplied by a trusted caller. Each binding attests to the complete, exclusive
 * counters and exact model IDs for this task, including explicitly measured zeros. */
interface Attribution {
  backend: string
  pricingVersion: string
  models: readonly string[]
  period?: Period
}

export interface PricingInputs {
  catalog: {
    currency: 'USD'
    pricingVersion: string
    /** Integer pico per token, keyed by exact model ID within each backend. */
    rates: ReadonlyMap<string, ReadonlyMap<string, Rates>>
  }
  attributions: ReadonlyMap<string, Attribution>
  plan?: Period & { currency: 'USD'; pricePico: string }
}

/** Numbers retain only the decimal representation available after provider parsing.
 * A decimal string can preserve individual pico beyond Number's precision. */
export function usdToPico(value: unknown): bigint | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  const decimal = String(value)
  if (decimal.length > 96) return undefined
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(decimal)
  if (!match) return undefined
  const fraction = match[2] ?? ''
  const exponent = Number(match[3] ?? 0)
  if (Math.abs(exponent) > 96) return undefined
  const digits = BigInt(match[1] + fraction)
  const shift = 12 + exponent - fraction.length
  if (shift >= 0) return digits * 10n ** BigInt(shift)
  const divisor = 10n ** BigInt(-shift)
  return digits % divisor === 0n ? digits / divisor : undefined
}

function readPico(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || value.length > 224 || !/^\d+$/.test(value)) return undefined
  return BigInt(value)
}

function reported(usage?: TaskUsage): bigint | undefined {
  if (!usage || !Number.isFinite(usage.costUsd) || usage.costUsd < 0) return undefined
  if (!(usage.costReported ?? usage.costUsd > 0)) return undefined
  // Older snapshots have only a numeric total. Never infer a reported zero from a default.
  return usage.reportedCostPicoUsd === undefined ? usdToPico(usage.costUsd) : readPico(usage.reportedCostPicoUsd)
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function estimate(task: Task, binding: Attribution, catalog: PricingInputs['catalog']): bigint | undefined {
  const usage = task.usage
  if (!usage || usage.tokensReported === false || !validCount(usage.totalTokens)) return undefined
  if (binding.backend !== task.backend || binding.pricingVersion !== catalog.pricingVersion) return undefined
  const rates = catalog.rates?.get(task.backend)
  if (!rates || !Array.isArray(binding.models) || !binding.models.length) return undefined
  const models = new Set(binding.models)
  const rows = usage.modelUsage ?? [{ ...usage, model: binding.models[0] }]
  if (!Array.isArray(rows)) return undefined
  if (models.size !== rows.length || models.size !== binding.models.length) return undefined
  let amount = 0n
  let total = 0
  const counts: TokenBreakdown = { freshInput: 0, cacheRead: 0, cacheWrite: 0, visibleOutput: 0, reasoning: 0 }
  for (const row of rows) {
    if (!row || typeof row.model !== 'string' || !row.model.trim() || !models.delete(row.model)) return undefined
    const price = rates.get(row.model)
    if (!price) return undefined
    let tokens = 0
    for (const category of categories) {
      const count = row[category]
      const rate = readPico(price[category])
      if (!validCount(count) || rate === undefined) return undefined
      counts[category] += count
      tokens += count
      amount += BigInt(count) * rate
    }
    if (tokens !== row.totalTokens) return undefined
    total += tokens
  }
  if (total !== usage.totalTokens) return undefined
  for (const category of categories) {
    if (usage[category] !== undefined && counts[category] !== usage[category]) return undefined
  }
  return amount
}

function inPeriod(task: Task, period: Period | undefined, plan: Period): boolean {
  return period?.accountId === plan.accountId && period.since === plan.since && period.until === plan.until &&
    (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') &&
    validCount(task.startedAt) && validCount(task.endedAt) &&
    task.startedAt >= plan.since && task.startedAt <= task.endedAt && task.endedAt <= plan.until
}

export function summarizePricing(tasks: Task[], since: number | undefined, until: number, inputs?: PricingInputs): UsagePricing | undefined {
  const catalog = inputs?.catalog
  const version = catalog?.currency === 'USD' && typeof catalog.pricingVersion === 'string' && catalog.pricingVersion.trim()
  const plan = inputs?.plan
  const price = plan?.currency === 'USD' ? readPico(plan.pricePico) : undefined
  let matched = !!plan && typeof plan.accountId === 'string' && !!plan.accountId.trim() &&
    validCount(since) && validCount(until) && since < until && plan.since === since && plan.until === until
  let actual = 0n, estimated = 0n, reportedCount = 0, estimatedCount = 0
  for (const task of tasks) {
    const cost = reported(task.usage)
    if (cost !== undefined) {
      actual += cost
      reportedCount++
    }
    if (!catalog || !version) continue
    const binding = inputs?.attributions?.get(task.id)
    if (matched && plan) matched = inPeriod(task, binding?.period, plan)
    if (!binding) continue
    const value = estimate(task, binding, catalog)
    if (value !== undefined) {
      estimated += value
      estimatedCount++
    }
  }
  if (!reportedCount && !estimatedCount) return undefined
  const result: UsagePricing = {}
  if (reportedCount) result.reportedCost = {
    currency: 'USD', pico: String(actual), coverage: { covered: reportedCount, total: tasks.length }
  }
  if (estimatedCount && catalog) {
    result.estimatedApiEquivalent = {
      currency: 'USD', pricingVersion: catalog.pricingVersion, pico: String(estimated),
      coverage: { covered: estimatedCount, total: tasks.length }
    }
    if (matched && estimatedCount === tasks.length && price && price > 0n) result.boardReturnHundredths = String(estimated * 100n / price)
  }
  return result
}
