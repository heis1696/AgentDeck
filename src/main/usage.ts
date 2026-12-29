// 用量聚合：把 events 里的 usage 事件（各后端键名不一）归一累计成 TaskUsage
// 五类互斥投影（freshInput/cacheRead/cacheWrite/visibleOutput/reasoning）与模型分项的口径见 ./usage-breakdown.ts
import type { TaskEvent, TaskUsage } from '../shared/types'
import type { ModelUsageRow } from '../shared/usage-breakdown'
import { projectUsageSample } from './usage-breakdown'
import { usdToPico } from './usage-pricing'

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

/** 多态键名取第一个命中的数值 */
function pick(d: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = num(d[k])
    if (v !== undefined) return v
  }
  return undefined
}

function pickCost(data: Record<string, unknown>) {
  for (const key of ['costUsd', 'cost_usd', 'costUSD', 'total_cost_usd']) {
    const raw = data[key]
    const value = num(raw)
    if (value !== undefined) return { value, pico: usdToPico(value) }
    if (typeof raw === 'string') {
      const pico = usdToPico(raw)
      if (pico !== undefined) return { value: Number(raw), pico }
    }
  }
  return undefined
}

export function claudeCostScope(version: unknown): 'session' | 'call' | undefined {
  const match = typeof version === 'string' && /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) return undefined
  const [major, minor, patch] = match.slice(1).map(Number)
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 277))) ? 'session' : 'call'
}

export function aggregateUsage(events: TaskEvent[], backend?: string, legacyClaudeVersion?: string): TaskUsage | undefined {
  const out: TaskUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, durationMs: 0, turns: 0,
    source: 'events', tokensReported: false, costReported: false }
  const previous = new Map<string, number>()
  const previousCost = new Map<string, bigint>()
  let costPico: bigint | undefined = 0n
  const modelRows = new Map<string, ModelUsageRow>()
  let legacySession = 'initial'
  for (const e of events) {
    if (backend === 'codex' && e.kind === 'status') {
      const id = /^codex ([0-9a-f]{8})…/i.exec(e.text ?? '')
      if (id) legacySession = id[1]
    }
    if (e.kind !== 'usage' || !e.data || typeof e.data !== 'object') continue
    const d = e.data as Record<string, unknown>
    const scope = backend === 'claude' ? claudeCostScope(d.claudeVersion || legacyClaudeVersion) : 'call'
    const fullSession = typeof d.usageSessionId === 'string' && d.usageSessionId
    const session = fullSession || legacySession
    // On upgrade, the earlier CLI status was persisted with just the 8-character thread prefix.
    if (backend === 'codex' && fullSession && fullSession !== legacySession && fullSession.startsWith(legacySession)) {
      for (const [key, value] of previous) if (key.startsWith(`${legacySession}:`)) {
        previous.set(`${fullSession}${key.slice(legacySession.length)}`, value)
        previous.delete(key)
      }
    }
    const models = backend === 'claude' && scope && d.modelUsage && typeof d.modelUsage === 'object'
      ? Object.entries(d.modelUsage as Record<string, Record<string, unknown>>) : []
    const modelTotals = models.length > 0 && models.every(([, m]) => m && num(m.inputTokens) !== undefined && num(m.outputTokens) !== undefined)
    const cumulative = !modelTotals && (d.usageScope === 'session' || backend === 'codex')
    function delta(key: string, value: number | undefined, snapshot: boolean) {
      if (value === undefined) return 0
      if (!snapshot) return value
      const id = `${session}:${key}`
      const prior = previous.get(id) ?? 0
      previous.set(id, Math.max(prior, value))
      return Math.max(0, value - prior)
    }
    // Difference each model before summing. A session snapshot may omit inactive models.
    if (modelTotals) {
      const sessionTotals = d.usageScope === 'session' || scope === 'session'
      let input = 0, output = 0, read = 0, write = 0, thinking = 0, covered = 0
      let hasRead = false, hasWrite = false, hasThinking = false
      for (const [model, m] of models) {
        const diff = (key: string, value?: number) => delta(JSON.stringify([model, key]), value, sessionTotals)
        const fresh = diff('input', num(m.inputTokens))
        const generated = diff('output', num(m.outputTokens))
        const readValue = num(m.cacheReadInputTokens)
        const writeValue = num(m.cacheCreationInputTokens)
        const thinkingValue = num(m.thinkingTokens) ?? num(m.reasoningTokens)
        const hit = diff('read', readValue)
        const created = diff('write', writeValue)
        const reasoning = Math.min(generated, diff('thinking', thinkingValue))
        const cost = num(m.costUsd) ?? num(m.costUSD)
        const row: ModelUsageRow = modelRows.get(model) ?? { model, freshInput: 0, cacheRead: 0, cacheWrite: 0, visibleOutput: 0, reasoning: 0, totalTokens: 0 }
        row.freshInput += fresh
        row.cacheRead += hit
        row.cacheWrite += created
        row.visibleOutput += generated - reasoning
        row.reasoning += reasoning
        row.totalTokens += fresh + hit + created + generated
        if (cost !== undefined) row.costUsd = (row.costUsd ?? 0) + diff('cost', cost)
        modelRows.set(model, row)
        input += fresh + hit + created
        output += generated
        read += hit
        write += created
        thinking += reasoning
        if (readValue !== undefined) {
          hasRead = true
          covered += fresh + hit + created
        }
        hasWrite ||= writeValue !== undefined
        hasThinking ||= thinkingValue !== undefined
      }
      out.tokensReported = true
      out.inputTokens += input
      out.outputTokens += output
      out.totalTokens += input + output
      out.freshInput = (out.freshInput ?? 0) + input - read - write
      out.visibleOutput = (out.visibleOutput ?? 0) + output - thinking
      if (hasRead) {
        out.cacheReadTokens = out.cacheRead = (out.cacheRead ?? 0) + read
        out.cacheInputTokens = (out.cacheInputTokens ?? 0) + covered
      }
      if (hasWrite) out.cacheWriteTokens = out.cacheWrite = (out.cacheWrite ?? 0) + write
      if (hasThinking) out.reasoningTokens = out.reasoning = (out.reasoning ?? 0) + thinking
    }
    const input = pick(d, ['inputTokens','input_tokens','inputTokenCount','promptTokens'])
    const output = pick(d, ['outputTokens','output_tokens','outputTokenCount','completionTokens'])
    const total = pick(d, ['totalTokens','total_tokens','tokenCount'])
    const read = pick(d, ['cache_read_input_tokens','cacheReadInputTokens','cached_input_tokens','cacheReadTokens'])
    const write = pick(d, ['cache_creation_input_tokens','cacheCreationInputTokens','cache_write_input_tokens','cacheWriteTokens'])
    const reasoning = pick(d, ['reasoningTokens','reasoning_output_tokens','thinkingTokens'])
    const exclusive = backend === 'dsh' || backend === 'claude' || (backend !== 'codex' &&
      (d.cache_read_input_tokens !== undefined || d.cache_creation_input_tokens !== undefined || d.cacheReadInputTokens !== undefined || d.cacheCreationInputTokens !== undefined))
    const hasTokens = input !== undefined || output !== undefined || total !== undefined || read !== undefined || write !== undefined || reasoning !== undefined
    const inp = (input ?? 0) + (exclusive ? (read ?? 0) + (write ?? 0) : 0)
    const sample = projectUsageSample({ input, output, cacheRead: read, cacheWrite: write, reasoning, cacheExclusive: exclusive }, backend)
    const cost = pickCost(d)
    if (hasTokens && !modelTotals) {
      out.tokensReported = true
      out.inputTokens += delta('input', inp, cumulative)
      out.outputTokens += delta('output', output, cumulative)
      out.totalTokens += delta('total', total ?? inp + (output ?? 0) + (backend === 'opencode' ? reasoning ?? 0 : 0), cumulative)
      const readDelta = delta('read', read, cumulative)
      if (read !== undefined) {
        out.cacheReadTokens = (out.cacheReadTokens ?? 0) + readDelta
        out.cacheRead = (out.cacheRead ?? 0) + readDelta
        // 命中率分母：只有明确报告缓存读的样本才把总输入（含读写）计入
        out.cacheInputTokens = (out.cacheInputTokens ?? 0) + delta('cacheInput', sample.cacheInput ?? 0, cumulative)
      }
      const writeDelta = delta('write', write, cumulative)
      if (write !== undefined) {
        out.cacheWriteTokens = (out.cacheWriteTokens ?? 0) + writeDelta
        out.cacheWrite = (out.cacheWrite ?? 0) + writeDelta
      }
      const reasoningDelta = delta('reasoning', reasoning, cumulative)
      if (reasoning !== undefined) {
        out.reasoningTokens = (out.reasoningTokens ?? 0) + reasoningDelta
        out.reasoning = (out.reasoning ?? 0) + reasoningDelta
      }
      if (input !== undefined || read !== undefined || write !== undefined) out.freshInput = (out.freshInput ?? 0) + delta('freshInput', sample.freshInput, cumulative)
      if (output !== undefined || reasoning !== undefined) out.visibleOutput = (out.visibleOutput ?? 0) + delta('visibleOutput', sample.visibleOutput, cumulative)
    }
    if (cost !== undefined && scope) {
      out.costReported = true
      out.costUsd += delta('cost', cost.value, scope === 'session')
      // An unrepresentable sample makes the exact task total unknown, even if later samples fit.
      if (cost.pico === undefined) costPico = undefined
      else if (costPico !== undefined) {
        if (scope === 'call') costPico += cost.pico
        else {
          const prior = previousCost.get(session) ?? 0n
          if (cost.pico > prior) {
            costPico += cost.pico - prior
            previousCost.set(session, cost.pico)
          }
        }
      }
    }
    const duration = pick(d, ['durationMs','duration_ms','elapsedMs'])
    if (duration !== undefined) out.durationMs += duration
    if (hasTokens || modelTotals || cost !== undefined || duration !== undefined) out.turns++
  }
  if (out.costReported && costPico !== undefined) out.reportedCostPicoUsd = String(costPico)
  if (modelRows.size) out.modelUsage = [...modelRows.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))
  return out.turns ? out : undefined
}

/** 人类可读的 token 数（1234567 → 1.23M） */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}
