// 五类互斥 Token 投影（对标 docs/archive/teardown/AGENT-HUD-TEARDOWN.md §3.3 / §7.2）：
// freshInput / cacheRead / cacheWrite / visibleOutput / reasoning 互斥、非负、不会多算；
// cacheInputTokens 只纳入「明确报告缓存读」样本的总输入量（含读写），作缓存命中率分母，
// 没有分母时该字段缺省（UI 显未知），绝不拿总输入凑分母。
// 口径红线（各后端 reader 头注实测，严禁跨厂商一刀切）：
//   - codex：input_tokens 已含 cached_input_tokens（codex-session-reader.ts），output_tokens 含
//     reasoning → 输入扣缓存读、输出扣推理。
//   - dsh：inputTokens 不含 cacheReadTokens（dsh-session-reader.ts）→ 输入不扣；outputTokens
//     含 reasoning → 输出扣推理。
//   - claude：input_tokens 独占（不含缓存读写，claude/usage.ts），事件层标准化 inputTokens 已把
//     read/write 并入 → 原始 input 直接作 fresh；事件不单报 reasoning（thinking 计入 output）→
//     有单报才扣。
//   - opencode：归一化 inputTokens 已加 cacheRead/Write（opencode-server.ts usageData）→ 扣减；
//     reasoning 独立于 outputTokens 单报 → 输出不扣。
//   - 其余/历史未知厂商：按「已含」保守扣减已知缓存与推理，只少算、绝不多算。
import type { TaskUsage } from '../shared/types'
import type { ModelUsageRow, UsageBreakdown } from '../shared/usage-breakdown'

/** 任务级聚合可回填的五类投影分量（全部可选：未知就缺省，不伪造 0） */
export type UsageBreakdownParts = Pick<UsageBreakdown, 'freshInput' | 'cacheRead' | 'cacheWrite' | 'visibleOutput' | 'reasoning' | 'cacheInputTokens'>

/** 事件级单样本原始量：各键均已过非负有限数校验；cacheExclusive = 出现 Claude 系独占键（input 不含缓存） */
export interface UsageSample {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
  cacheExclusive?: boolean
}

export interface UsageSampleBreakdown {
  freshInput: number
  cacheRead: number
  cacheWrite: number
  visibleOutput: number
  reasoning: number
  /** 仅当明确报告缓存读：该样本总输入（含读写），作命中率分母 */
  cacheInput?: number
}

/** 单样本 → 五类互斥投影。dsh 输入不含缓存读、opencode 推理独立单报，其余保守按「已含」扣减。 */
export function projectUsageSample(sample: UsageSample, backend?: string): UsageSampleBreakdown {
  const read = sample.cacheRead ?? 0
  const write = sample.cacheWrite ?? 0
  const reasoning = sample.reasoning ?? 0
  const input = sample.input ?? 0
  const output = sample.output ?? 0
  const freshInput = sample.cacheExclusive || backend === 'dsh' ? input : Math.max(0, input - read - write)
  const visibleOutput = backend === 'opencode' ? output : Math.max(0, output - reasoning)
  return {
    freshInput,
    cacheRead: read,
    cacheWrite: write,
    visibleOutput,
    reasoning,
    ...(sample.cacheRead !== undefined ? { cacheInput: freshInput + read + write } : {})
  }
}

/** 历史/原生 TaskUsage 缺五类字段时按规范化字段回推（与事件级投影同口径，逐字段回退；纯总量不伪造）。 */
export function backfillUsageBreakdown(usage: TaskUsage, backend?: string): UsageBreakdownParts {
  const parts: UsageBreakdownParts = {}
  const hasRead = usage.cacheRead !== undefined || usage.cacheReadTokens !== undefined
  const hasWrite = usage.cacheWrite !== undefined || usage.cacheWriteTokens !== undefined
  const hasReasoning = usage.reasoning !== undefined || usage.reasoningTokens !== undefined
  const read = usage.cacheRead ?? usage.cacheReadTokens ?? 0
  const write = usage.cacheWrite ?? usage.cacheWriteTokens ?? 0
  const reasoning = usage.reasoning ?? usage.reasoningTokens ?? 0
  if (usage.freshInput !== undefined) parts.freshInput = usage.freshInput
  else if (usage.inputTokens > 0 || hasRead || hasWrite) {
    // 原生账本已把缓存读纳入总输入，旧 DSH 事件中也可能保留未经归一的输入。
    const rawDsh = backend === 'dsh' && usage.totalTokens === usage.inputTokens + read + write + usage.outputTokens
    parts.freshInput = rawDsh ? usage.inputTokens : Math.max(0, usage.inputTokens - read - write)
  }
  if (usage.visibleOutput !== undefined) parts.visibleOutput = usage.visibleOutput
  else if (usage.outputTokens > 0 || hasReasoning) {
    parts.visibleOutput = backend === 'opencode' ? usage.outputTokens : Math.max(0, usage.outputTokens - reasoning)
  }
  if (hasRead) parts.cacheRead = read
  if (hasWrite) parts.cacheWrite = write
  if (hasReasoning) parts.reasoning = reasoning
  if (usage.cacheInputTokens !== undefined) parts.cacheInputTokens = usage.cacheInputTokens
  else if (hasRead) parts.cacheInputTokens = (parts.freshInput ?? 0) + read + write
  return parts
}

const nonNeg = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

/** 合并模型分项行：Map 承载模型名键（含 __proto__ 等键也安全）；缺字段补 0；costUsd 实报 0 与未知分开保留。 */
export function mergeModelUsageRow(rows: Map<string, ModelUsageRow>, row: unknown): void {
  if (!row || typeof row !== 'object') return
  const r = row as Partial<ModelUsageRow>
  if (typeof r.model !== 'string' || !r.model) return
  const finiteCost = typeof r.costUsd === 'number' && Number.isFinite(r.costUsd) && r.costUsd >= 0 ? r.costUsd : undefined
  const existing = rows.get(r.model)
  if (!existing) {
    rows.set(r.model, {
      model: r.model,
      freshInput: nonNeg(r.freshInput),
      cacheRead: nonNeg(r.cacheRead),
      cacheWrite: nonNeg(r.cacheWrite),
      visibleOutput: nonNeg(r.visibleOutput),
      reasoning: nonNeg(r.reasoning),
      totalTokens: nonNeg(r.totalTokens),
      ...(finiteCost !== undefined ? { costUsd: finiteCost } : {})
    })
    return
  }
  existing.freshInput += nonNeg(r.freshInput)
  existing.cacheRead += nonNeg(r.cacheRead)
  existing.cacheWrite += nonNeg(r.cacheWrite)
  existing.visibleOutput += nonNeg(r.visibleOutput)
  existing.reasoning += nonNeg(r.reasoning)
  existing.totalTokens += nonNeg(r.totalTokens)
  if (finiteCost !== undefined || existing.costUsd !== undefined) existing.costUsd = (existing.costUsd ?? 0) + (finiteCost ?? 0)
}
