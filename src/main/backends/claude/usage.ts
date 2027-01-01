import type { TaskEvent } from '../../../shared/types'
import { jsonNumber, jsonObject } from '../cli-common'
import type { ClaudeUsageState } from './types'

/**
 * Anthropic 协议的 usage 是**独占口径**：`input_tokens` 不含缓存读写，
 * 当步真实上下文占用 = input + cache_read + cache_creation + output。
 * 四项全缺或全 0 时返回 null（没有可上报的上下文占用）。
 */
export function anthropicContextUsage(rawUsage: unknown): {
  usedTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
} | null {
  const u = jsonObject(rawUsage)
  if (!Object.keys(u).length) return null
  const input = jsonNumber(u.input_tokens)
  const output = jsonNumber(u.output_tokens)
  const cacheRead = jsonNumber(u.cache_read_input_tokens)
  const cacheWrite = jsonNumber(u.cache_creation_input_tokens)
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return null
  const cacheReadTokens = cacheRead ?? 0
  const cacheWriteTokens = cacheWrite ?? 0
  const totalInput = (input ?? 0) + cacheReadTokens + cacheWriteTokens
  const outputTokens = output ?? 0
  const usedTokens = totalInput + outputTokens
  if (usedTokens <= 0) return null
  return { usedTokens, inputTokens: totalInput, cacheReadTokens, cacheWriteTokens, outputTokens }
}

/** 窗口后缀（如 `[1m]` / `[2m]`）：init 常报带后缀的显式窗口模型名，assistant/modelUsage 可能只报裸基名 */
export const MODEL_WINDOW_SUFFIX = /\[\d+[km]\]$/

/** 解析 `result.modelUsage`（`modelId -> { contextWindow, ... }`）：
 * 优先级 1：大小写不敏感精确命中 activeModel；
 * 优先级 2：剥离末尾窗口后缀（`[1m]`/`[2m]`）后大小写不敏感基名命中（`deepseek-flash` 与 `deepseek-flash[1m]` 双向）；
 * 优先级 3：仅当 activeModel 为空且有效条目唯一时取该条 —— activeModel 已知但不匹配时（即使只剩一条 subagent 模型）
 * 返回 null，绝不把其他模型的窗口错归属给当前模型。 */
export function modelContextWindow(rawModelUsage: unknown, activeModel: string): { maxTokens: number; model?: string } | null {
  const wanted = activeModel.trim().toLowerCase()
  const wantedBase = wanted.replace(MODEL_WINDOW_SUFFIX, '')
  const entries: { maxTokens: number; model: string }[] = []
  let exact: { maxTokens: number; model: string } | undefined
  let baseMatch: { maxTokens: number; model: string } | undefined
  for (const [modelId, rawEntry] of Object.entries(jsonObject(rawModelUsage))) {
    const window = jsonNumber(jsonObject(rawEntry).contextWindow)
    if (window === undefined || !Number.isFinite(window)) continue
    const maxTokens = Math.round(window)
    if (maxTokens <= 0) continue
    entries.push({ maxTokens, model: modelId })
    const id = modelId.trim().toLowerCase()
    if (wanted && id === wanted && !exact) exact = { maxTokens, model: modelId }
    if (wanted && id.replace(MODEL_WINDOW_SUFFIX, '') === wantedBase && !baseMatch) baseMatch = { maxTokens, model: modelId }
  }
  if (exact) return exact
  if (baseMatch) return baseMatch
  return !wanted && entries.length === 1 ? entries[0] : null
}

/** 创建单回合用量累计状态（total_cost_usd/num_turns/duration 取最新进程累计值，token 四项跨多段 result 累加） */
export function createClaudeUsageState(initialModel?: string): ClaudeUsageState {
  return {
    // 用量：total_cost_usd/num_turns/duration 取最新（进程累计值），token 四项跨多段 result 累加
    resultCount: 0,
    latestCostUsd: undefined,
    latestNumTurns: undefined,
    latestDurationMs: undefined,
    latestModelUsage: undefined,
    latestUsageRaw: {},
    tokenSums: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    latestResult: undefined,
    usagePending: false,
    activeModel: initialModel?.trim() || '',
    sawAssistantUsage: false,
    lastAssistantContext: undefined,
    segmentStepIds: new Set<string>(),
    segmentCompacted: false
  }
}

export function emitClaudeUsageAndFinal(
  usage: ClaudeUsageState,
  settlement: { sessionId: string; cliVersion: string; turnStartedAt: number; emit: (e: Omit<TaskEvent, 'seq' | 'ts'>) => void },
  suppressFinal = false
): void {
  if (!usage.latestResult || !usage.usagePending) return
  usage.usagePending = false
  settlement.emit({
    kind: 'usage',
    data: {
      costUsd: usage.latestCostUsd,
      numTurns: usage.latestNumTurns,
      durationMs: usage.latestDurationMs ?? Math.max(0, Date.now() - settlement.turnStartedAt),
      ...usage.latestUsageRaw,
      // 多段 result：token 四项累加（camelCase，消费方优先取）；单段 result 与旧行为逐字段一致、不多发键
      ...(usage.resultCount > 1
        ? { inputTokens: usage.tokenSums.input, outputTokens: usage.tokenSums.output, cacheReadInputTokens: usage.tokenSums.cacheRead, cacheCreationInputTokens: usage.tokenSums.cacheCreation }
        : {}),
      usageSessionId: settlement.sessionId, claudeVersion: settlement.cliVersion, modelUsage: usage.latestModelUsage
    }
  })
  if (!suppressFinal) settlement.emit({ kind: 'final', text: usage.latestResult.response })
}
