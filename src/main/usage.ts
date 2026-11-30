// 用量聚合：把 events 里的 usage 事件（各后端键名不一）归一累计成 TaskUsage
import type { TaskEvent, TaskUsage } from '../shared/types'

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
  let legacySession = 'initial'
  for (const e of events) {
    if (backend === 'codex' && e.kind === 'status') {
      const id = /^codex ([0-9a-f]{8})…/i.exec(e.text ?? '')
      if (id) legacySession = id[1]
    }
    if (e.kind !== 'usage' || !e.data || typeof e.data !== 'object') continue
    let d = e.data as Record<string, unknown>
    const scope = backend === 'claude' ? claudeCostScope(d.claudeVersion || legacyClaudeVersion) : 'call'
    const models = d.modelUsage && typeof d.modelUsage === 'object' ? Object.values(d.modelUsage) : []
    const modelTotals = !!scope && backend === 'claude' && models.length > 0 && models.every(m => m && typeof m.inputTokens === 'number' && typeof m.outputTokens === 'number')
    if (modelTotals) {
      const sum = (key: string) => models.reduce((n, m) => n + (num(m[key]) ?? 0), 0)
      d = { ...d, inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cache_read_input_tokens: sum('cacheReadInputTokens'), cache_creation_input_tokens: sum('cacheCreationInputTokens') }
    }
    const fullSession = typeof d.usageSessionId === 'string' && d.usageSessionId
    const session = fullSession || legacySession
    // On upgrade, the earlier CLI status was persisted with just the 8-character thread prefix.
    if (backend === 'codex' && fullSession && fullSession !== legacySession && fullSession.startsWith(legacySession)) {
      for (const [key, value] of previous) if (key.startsWith(`${legacySession}:`)) {
        previous.set(`${fullSession}${key.slice(legacySession.length)}`, value)
        previous.delete(key)
      }
    }
    const cumulative = d.usageScope === 'session' || backend === 'codex' || (modelTotals && scope === 'session')
    function delta(key: string, value: number | undefined, snapshot: boolean) {
      if (value === undefined) return 0
      if (!snapshot) return value
      const id = `${session}:${key}`
      const prior = previous.get(id) ?? 0
      previous.set(id, Math.max(prior, value))
      return Math.max(0, value - prior)
    }
    const input = pick(d, ['inputTokens','input_tokens','inputTokenCount','promptTokens'])
    const output = pick(d, ['outputTokens','output_tokens','outputTokenCount','completionTokens'])
    const total = pick(d, ['totalTokens','total_tokens','tokenCount'])
    const read = pick(d, ['cache_read_input_tokens','cacheReadInputTokens','cached_input_tokens','cacheReadTokens'])
    const write = pick(d, ['cache_creation_input_tokens','cacheCreationInputTokens','cache_write_input_tokens','cacheWriteTokens'])
    const reasoning = pick(d, ['reasoningTokens','reasoning_output_tokens','thinkingTokens'])
    const exclusive = d.cache_read_input_tokens !== undefined || d.cache_creation_input_tokens !== undefined || d.cacheReadInputTokens !== undefined || d.cacheCreationInputTokens !== undefined
    const inp = (input ?? 0) + (exclusive ? (read ?? 0) + (write ?? 0) : 0)
    const cost = pick(d, ['costUsd','cost_usd','costUSD','total_cost_usd'])
    if (input !== undefined || output !== undefined || total !== undefined || exclusive) {
      out.tokensReported = true
      out.inputTokens += delta('input', inp, cumulative)
      out.outputTokens += delta('output', output, cumulative)
      out.totalTokens += delta('total', total ?? inp + (output ?? 0), cumulative)
      if (read !== undefined) out.cacheReadTokens = (out.cacheReadTokens ?? 0) + delta('read', read, cumulative)
      if (write !== undefined) out.cacheWriteTokens = (out.cacheWriteTokens ?? 0) + delta('write', write, cumulative)
      if (reasoning !== undefined) out.reasoningTokens = (out.reasoningTokens ?? 0) + delta('reasoning', reasoning, cumulative)
    }
    if (cost !== undefined && scope) {
      out.costReported = true
      out.costUsd += delta('cost', cost, scope === 'session')
    }
    const duration = pick(d, ['durationMs','duration_ms','elapsedMs'])
    if (duration !== undefined) out.durationMs += duration
    if (input !== undefined || output !== undefined || total !== undefined || cost !== undefined || duration !== undefined || exclusive) out.turns++
  }
  return out.turns ? out : undefined
}

/** 人类可读的 token 数（1234567 → 1.23M） */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}
