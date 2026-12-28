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

/**
 * 解析 `result.modelUsage`（`modelId -> { contextWindow, ... }`）：
 * 优先精确命中当前活跃模型（大小写不敏感），否则取首条含正整数 contextWindow 的条目。
 * 返回真实 provider 上报的窗口上限；无命中返回 null（交给上层推断/目录兜底）。
 */
export function modelContextWindow(rawModelUsage: unknown, activeModel: string): { maxTokens: number; model?: string } | null {
  const wanted = activeModel.trim().toLowerCase()
  let fallback: { maxTokens: number; model: string } | undefined
  for (const [modelId, rawEntry] of Object.entries(jsonObject(rawModelUsage))) {
    const window = jsonNumber(jsonObject(rawEntry).contextWindow)
    if (window === undefined || !Number.isFinite(window)) continue
    const maxTokens = Math.round(window)
    if (maxTokens <= 0) continue
    if (wanted && modelId.trim().toLowerCase() === wanted) return { maxTokens, model: modelId }
    if (!fallback) fallback = { maxTokens, model: modelId }
  }
  return fallback ?? null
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
    sawAssistantUsage: false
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
