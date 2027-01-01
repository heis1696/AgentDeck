import type { ContextBreakdownItem, ContextUsagePatch, ThinkingLevel } from '../../../shared/types'
import { isJsonObject } from '../cli-common'
import type { BackendSessionEvents } from '../types'
import { resolveZcodeModelContextWindow } from '../zcode-config'
import { zcodeRecord } from '../zcode-protocol'
import type { ZcodeContextState } from './types'

/** 非负有限数取整（上下文/缓存 token 计数用） */
function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

/** 正有限数取整（窗口上限/阈值用） */
function positiveCountOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

/** cache 载荷（两种结构共用）：读/写/总输入/命中率；总输入不超过 usedTokens */
function contextCacheFields(rawCache: unknown, usedTokens: number | undefined): Pick<ContextUsagePatch, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'cacheHitRate'> {
  const cache = zcodeRecord(rawCache)
  if (!Object.keys(cache).length) return {}
  const cacheReadTokens = countOf(cache.cacheReadTokens ?? cache.readTokens ?? cache.read)
  const cacheWriteTokens = countOf(cache.cacheWriteTokens ?? cache.writeTokens ?? cache.cacheCreationTokens ?? cache.write)
  const reportedInput = countOf(cache.inputTokens ?? cache.input ?? cache.totalInputTokens)
  const derivedInput = cacheReadTokens !== undefined || cacheWriteTokens !== undefined
    ? (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
    : undefined
  let inputTokens = reportedInput ?? derivedInput
  // 契约：inputTokens 为当步总输入，绝不超过当步完整上下文占用
  if (inputTokens !== undefined && usedTokens !== undefined && inputTokens > usedTokens) inputTokens = usedTokens
  const reportedHit = typeof cache.latestHitRate === 'number' && Number.isFinite(cache.latestHitRate)
    ? cache.latestHitRate
    : typeof cache.hitRate === 'number' && Number.isFinite(cache.hitRate) ? cache.hitRate : undefined
  const cacheHitRate = reportedHit !== undefined && reportedHit >= 0 && reportedHit <= 1 ? reportedHit : undefined
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {})
  }
}

/** breakdown 载荷：只保留有来源且有内容量的分项 */
function contextBreakdown(raw: unknown): ContextBreakdownItem[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const items: ContextBreakdownItem[] = []
  for (const entry of raw) {
    if (!isJsonObject(entry) || typeof entry.source !== 'string' || !entry.source.trim()) continue
    const chars = countOf(entry.chars)
    const tokens = countOf(entry.tokens)
    if (chars !== undefined && chars > 0) items.push({ source: entry.source, chars })
    else if (tokens !== undefined && tokens > 0) items.push({ source: entry.source, tokens })
  }
  return items.length ? items : undefined
}

/**
 * 解析 ZCode 上下文占用（smoke 直连固化）。兼容两种实际结构：
 * a) `state.updated` 的 `patch.contextUsage`：`{ used, size, cache?, breakdown? }`；
 * b) 嵌套形 `{ contextWindow: { usedTokens, maxTokens, autoCompactThresholdTokens?, cache?, breakdown? } }`
 *   （也接受整条 patch 直接传入，内部会取 `contextUsage`）。
 * 映射：usedTokens=used、maxTokens=size、maxTokensSource='provider'；无有效 usedTokens 时返回 null。
 */
export function parseZcodeContextUsage(raw: unknown, model?: string): ContextUsagePatch | null {
  const root = zcodeRecord(raw)
  if (!Object.keys(root).length) return null
  // 允许传整条 patch：取其中的 contextUsage 再解析
  if (isJsonObject(root.contextUsage)) return parseZcodeContextUsage(root.contextUsage, model)
  const nested = zcodeRecord(root.contextWindow)
  const isNested = Object.keys(nested).length > 0
  const usedTokens = isNested ? countOf(nested.usedTokens ?? nested.used) : countOf(root.used ?? root.usedTokens)
  if (usedTokens === undefined) return null
  const maxTokens = isNested ? positiveCountOf(nested.maxTokens ?? nested.size) : positiveCountOf(root.size ?? root.maxTokens)
  const autoCompactThresholdTokens = isNested
    ? positiveCountOf(nested.autoCompactThresholdTokens ?? nested.autoCompactThreshold)
    : positiveCountOf(root.autoCompactThresholdTokens)
  const cache = contextCacheFields(isNested ? nested.cache : root.cache, usedTokens)
  const breakdown = contextBreakdown(isNested ? nested.breakdown : root.breakdown)
  const rawModel = typeof (isNested ? nested.model : root.model) === 'string' ? String((isNested ? nested.model : root.model)).trim() : ''
  const label = rawModel || (model?.trim() ? model.trim().slice(model.trim().lastIndexOf('/') + 1) : '')
  return {
    usedTokens,
    ...(maxTokens !== undefined ? { maxTokens, maxTokensSource: 'provider' as const } : {}),
    ...(autoCompactThresholdTokens !== undefined ? { autoCompactThresholdTokens } : {}),
    ...(label ? { model: label } : {}),
    ...cache,
    ...(breakdown ? { breakdown } : {})
  }
}

function bareModelLabel(model: unknown): string | undefined {
  if (typeof model !== 'string') return undefined
  const label = model.trim()
  return label.slice(label.lastIndexOf('/') + 1).trim() || undefined
}

export function isZcodeMainUsage(rawPayload: unknown): boolean {
  const payload = zcodeRecord(rawPayload)
  return (payload.querySource === undefined || payload.querySource === 'main_turn')
    && (payload.modelRequestSessionType === undefined || payload.modelRequestSessionType === 'main')
    && payload.stopReason !== 'tool_internal'
}

/** 真实 session.updated 的 model_complete 单步快照。 */
export function parseZcodeModelCompleteContextUsage(rawPayload: unknown, model?: string): ContextUsagePatch | null {
  const payload = zcodeRecord(rawPayload)
  if (payload.type === 'model_request_started' || payload.type === 'model_request_completed') return null
  if (!isZcodeMainUsage(payload)) return null

  const usage = zcodeRecord(payload.usage)
  const reportedInput = countOf(usage.inputTokens)
  const outputTokens = countOf(usage.outputTokens)
  const reportedTotal = countOf(usage.totalTokens)
  const usedTokens = reportedInput !== undefined ? reportedInput + (outputTokens ?? 0) : reportedTotal
  if (!usedTokens) return null
  const inputTokens = reportedInput ?? (outputTokens !== undefined && outputTokens <= usedTokens ? usedTokens - outputTokens : undefined)

  const cache = contextCacheFields(payload.cacheHit, usedTokens)
  const cacheReadTokens = countOf(usage.cacheReadTokens)
  const cacheWriteTokens = countOf(usage.cacheWriteTokens)
  const reasoningTokens = countOf(usage.reasoningTokens)
  const maxTokens = payload.contextWindow
  const breakdown = contextBreakdown(payload.contextUsageBreakdown)
  const label = bareModelLabel(payload.modelId) ?? bareModelLabel(model)
  return {
    usedTokens,
    ...(typeof maxTokens === 'number' && Number.isInteger(maxTokens) && maxTokens > 0 ? { maxTokens, maxTokensSource: 'provider' as const } : {}),
    ...(label ? { model: label } : {}),
    ...cache,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(breakdown ? { breakdown } : {})
  }
}

/** 回合终态 usage 的宽松取数（ZCode 各版本字段名不一），用于无实时推送时的兜底快照 */
function zcodeUsageAmounts(raw: unknown): (Pick<ContextUsagePatch, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'outputTokens' | 'reasoningTokens'> & { usedTokens: number }) | null {
  const usage = zcodeRecord(raw)
  const requestCount = usage.modelRequestCount
  if (requestCount !== undefined && requestCount !== 1) return null
  const cache = zcodeRecord(usage.cache)
  const input = countOf(usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.prompt_tokens)
  const cacheReadTokens = countOf(usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? usage.cached_input_tokens ?? cache.cacheReadTokens ?? cache.read)
  const cacheWriteTokens = countOf(usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? cache.cacheWriteTokens ?? cache.write)
  const outputTokens = countOf(usage.outputTokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.completion_tokens)
  const reasoningTokens = countOf(usage.reasoningTokens ?? usage.reasoning_tokens ?? usage.reasoning_output_tokens)
  const reportedTotal = countOf(usage.totalTokens ?? usage.total_tokens)
  const cacheTotal = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
  let totalInput = input
  // ZCode inputTokens 默认已含缓存。仅当总数明确证明缓存单列时才追加。
  if (input !== undefined && reportedTotal !== undefined && cacheTotal > 0) {
    const inputAndOutput = input + (outputTokens ?? 0)
    if (inputAndOutput + cacheTotal === reportedTotal && inputAndOutput !== reportedTotal) totalInput = input + cacheTotal
  }
  const usedTokens = totalInput !== undefined ? totalInput + (outputTokens ?? 0) : reportedTotal
  if (!usedTokens) return null
  if (totalInput === undefined && outputTokens !== undefined && outputTokens <= usedTokens) totalInput = usedTokens - outputTokens
  return {
    usedTokens,
    ...(totalInput !== undefined ? { inputTokens: totalInput } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {})
  }
}

/** 创建会话上下文窗口监测与手动压缩等待状态 */
export function createZcodeContextState(opts: {
  model?: string
  bundle: string
  initialThinking?: ThinkingLevel
  getChannel: () => BackendSessionEvents
}): ZcodeContextState {
  let usageFingerprint = ''
  let lastMeasuredWindow: { model?: string; maxTokens: number } | undefined
  let sawConfirmedFallback = false
  // ── 会话上下文窗口监测（ZCode 原生直报）───────────────────────────────
  const state: ZcodeContextState = {
    latestContextUsage: null,
    sawProviderContextUsage: false,
    compactWaiter: null,
    selection: null,
    appliedThinking: opts.initialThinking,
    /** 当前生效模型名，用于目录窗口查询与快照标注 */
    currentModelLabel: () => bareModelLabel(state.selection?.modelId ?? state.observedModel ?? opts.model),
    /** 回合开口复位监测状态：兜底按"本回合无直报"判断，不跨回合锁死 */
    resetContextTurnState: () => {
      state.sawProviderContextUsage = false
      sawConfirmedFallback = false
      usageFingerprint = ''
    },
    wakeCompactWaiter: (result) => {
      const waiter = state.compactWaiter
      if (!waiter) return
      state.compactWaiter = null
      clearTimeout(waiter.timer)
      waiter.resolve(result)
    },
    waitCompactTerminal: (timeoutMs: number) => new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.compactWaiter = null
        resolve({ ok: false, error: `上下文压缩超时（${Math.round(timeoutMs / 1000)}s 未收到压缩终态）` })
      }, timeoutMs)
      timer.unref?.()
      state.compactWaiter = { resolve, timer }
    }),
    /** 上报一条实时上下文快照（provider=CLI 直报） */
    reportContextUsage: (patch: ContextUsagePatch, reportOpts?: { provider?: boolean }) => {
      if (reportOpts?.provider !== false && patch.usedTokens !== undefined) {
        state.sawProviderContextUsage = true
        if (patch.maxTokens !== undefined) lastMeasuredWindow = { model: patch.model, maxTokens: patch.maxTokens }
      }
      const fingerprint = JSON.stringify(patch)
      if (!patch.compactEvent && usageFingerprint === fingerprint) return
      usageFingerprint = fingerprint
      state.latestContextUsage = patch
      opts.getChannel()?.onContextUsage?.(patch)
    },
    /** 显式压缩事件（只标记，不覆盖最近快照） */
    emitCompactEvent: () => {
      usageFingerprint = ''
      opts.getChannel()?.onContextUsage?.({ compactEvent: true })
    },
    /** 回合终态兜底：本回合尚无 CLI 直报时，用终态 usage + 本地 provider 目录窗口补快照。
     *  按快照值去重（同一 usage 可能以多个终态帧到达，甚至晚于 onTurnEnd），不按"每回合一次"锁死。 */
    maybeEmitUsageFallback: (rawUsage: unknown) => {
      if (state.sawProviderContextUsage) return
      const amounts = zcodeUsageAmounts(rawUsage)
      if (!amounts) return
      const label = state.currentModelLabel()
      const maxTokens = resolveZcodeModelContextWindow(label, opts.bundle)
      const measuredMax = lastMeasuredWindow && lastMeasuredWindow.model?.toLowerCase() === label?.toLowerCase() ? lastMeasuredWindow.maxTokens : undefined
      const aggregateFallback = zcodeRecord(rawUsage).modelRequestCount === undefined
      const window = measuredMax ?? maxTokens
      // 旧版未记录步数。保留正常兜底，但丢弃已超过已知窗口的累计总数。
      if (aggregateFallback && (sawConfirmedFallback || (window !== undefined && amounts.usedTokens > window))) return
      if (!aggregateFallback) sawConfirmedFallback = true
      state.reportContextUsage({
        ...amounts,
        ...(aggregateFallback ? { aggregateFallback: true } : {}),
        ...(maxTokens !== undefined ? { maxTokens, maxTokensSource: 'catalog' as const } : {}),
        ...(label ? { model: label } : {})
      }, { provider: false })
    }
  }
  return state
}
