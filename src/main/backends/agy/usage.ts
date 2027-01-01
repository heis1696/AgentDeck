import type { BackendSessionEvents } from '../types'
import type { TaskEvent } from '../../../shared/types'
import { jsonNumber } from '../cli-common'
import type { AgyUsageState, StepUsageTotals } from './types'

export function extractStepUsage(raw: Record<string, unknown>): StepUsageTotals | null {
  const inputTokens = jsonNumber(raw.input_tokens)
  const outputTokens = jsonNumber(raw.output_tokens)
  const thinkingTokens = jsonNumber(raw.thinking_tokens) ?? 0
  const cacheReadTokens = jsonNumber(raw.cache_read_tokens) ?? 0
  const totalTokens = jsonNumber(raw.total_tokens)
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return null
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    thinkingTokens,
    cacheReadTokens,
    totalTokens: totalTokens ?? ((inputTokens ?? 0) + (outputTokens ?? 0))
  }
}

export function createAgyUsageState(
  initialModel: string,
  events: BackendSessionEvents,
  emit: (e: Omit<TaskEvent, 'seq' | 'ts'>) => void
): AgyUsageState {
  const stepUsages = new Map<number | symbol, StepUsageTotals>()
  let latestContextStep = -Infinity
  const state: AgyUsageState = {
    activeModel: initialModel,
    stepUsages,
    /**
     * 实时上报单步上下文占用。实测 agy 的 `input_tokens` 是**未命中缓存的增量输入**
     * （不含 cache_read_tokens），因此当步真实上下文占用 = input + cache_read + output。
     */
    recordStepUsage: (stepIndex: number | undefined, usage: StepUsageTotals) => {
      const totalInput = usage.inputTokens + usage.cacheReadTokens
      const usedTokens = totalInput + usage.outputTokens
      const key = stepIndex ?? Symbol()
      const previous = stepUsages.get(key)
      // total_tokens 单独到达时先记账，等同一步的输入、缓存和输出到达再升级。
      if (previous && (previous.inputTokens + previous.cacheReadTokens + previous.outputTokens > 0 || usedTokens <= 0)) return
      stepUsages.set(key, usage)
      if (usedTokens <= 0 || (stepIndex !== undefined && stepIndex < latestContextStep)) return
      if (stepIndex !== undefined) latestContextStep = stepIndex
      events.onContextUsage?.({
        usedTokens,
        inputTokens: totalInput,
        cacheReadTokens: usage.cacheReadTokens,
        outputTokens: usage.outputTokens,
        ...(usage.thinkingTokens > 0 ? { reasoningTokens: usage.thinkingTokens } : {}),
        ...(state.activeModel ? { model: state.activeModel } : {})
      })
    },
    emitStepUsageSums: (durationMs: number): number | undefined => {
      if (!state.stepUsages.size) return undefined
      let inputTokens = 0
      let outputTokens = 0
      let thinkingTokens = 0
      let cacheReadTokens = 0
      let sumTotal = 0
      for (const u of state.stepUsages.values()) {
        inputTokens += u.inputTokens
        outputTokens += u.outputTokens
        thinkingTokens += u.thinkingTokens
        cacheReadTokens += u.cacheReadTokens
        sumTotal += u.totalTokens
      }
      emit({ kind: 'usage', data: { inputTokens, outputTokens, totalTokens: sumTotal, thinkingTokens, cacheReadTokens, durationMs } })
      return sumTotal
    }
  }
  return state
}
