import { mergeContextUsage, sameContextUsage } from '../../shared/context-usage'
import type { ContextUsagePatch, Task, TaskContextUsage } from '../../shared/types'
import { isJsonObject } from '../persistence'

type ContextHistory = NonNullable<Task['contextHistory']>
const MAX_SAMPLED_TURNS = 24

function validCounts(value: Record<string, unknown>): boolean {
  return Number.isSafeInteger(value.usedTokens) && Number(value.usedTokens) >= 0 &&
    (value.maxTokens === undefined || (Number.isSafeInteger(value.maxTokens) && Number(value.maxTokens) > 0))
}

/** Index reload is not a new measurement. Preserve the provider's timestamp and window source. */
export function restoreContextFields(task: Record<string, unknown>): void {
  const usage = task.contextUsage
  if (usage !== undefined && (!isJsonObject(usage) || !validCounts(usage) || !Number.isFinite(usage.updatedAt)
    || (usage.model !== undefined && typeof usage.model !== 'string')
    || (usage.breakdown !== undefined && (!Array.isArray(usage.breakdown)
      || !usage.breakdown.every(item => isJsonObject(item) && typeof item.source === 'string'))))) {
    delete task.contextUsage
  }
  const history = task.contextHistory
  if (history === undefined) return
  if (!isJsonObject(history) || typeof history.runId !== 'string' || !Array.isArray(history.samples)
    || !history.samples.every(sample => isJsonObject(sample) && typeof sample.turnId === 'string' && validCounts(sample))) {
    delete task.contextHistory
  } else if (history.samples.length > MAX_SAMPLED_TURNS) {
    task.contextHistory = { ...history, samples: history.samples.slice(-MAX_SAMPLED_TURNS) }
  }
}

function recordSample(previous: ContextHistory | undefined, runId: string, turnId: string, usage: TaskContextUsage): ContextHistory {
  const history = previous?.runId === runId ? previous : { runId, samples: [] }
  const { samples } = history
  const sample = { turnId, usedTokens: usage.usedTokens, ...(usage.maxTokens ? { maxTokens: usage.maxTokens } : {}) }
  // Only the active turn can report. Its previous sample, if any, is at the end.
  const last = samples.at(-1)
  if (last?.turnId === turnId) {
    if (last.usedTokens === sample.usedTokens && last.maxTokens === sample.maxTokens) return history
    return { runId, samples: [...samples.slice(0, -1), sample] }
  }
  return { runId, samples: [...samples.slice(1 - MAX_SAMPLED_TURNS), sample] }
}

export function contextUsageUpdate(task: Task, runId: string, turnId: string, patch: ContextUsagePatch): Partial<Task> | undefined {
  const last = task.contextHistory?.samples.at(-1)
  const sameTurn = task.contextHistory?.runId === runId && last?.turnId === turnId
  let previous = task.contextUsage
  // modelUsage sometimes qualifies the preceding assistant model with a window size.
  // Only reconcile names on a measured step from this turn, never on a new model request.
  if (sameTurn && previous?.model && patch.model && patch.maxTokens && patch.usedTokens === undefined
    && (task.backend === 'claude' || task.backend === 'workbuddy')) {
    const suffix = /\[\d+[km]\]$/i
    const a = previous.model.toLowerCase()
    const b = patch.model.toLowerCase()
    if (a !== b && a.replace(suffix, '') === b.replace(suffix, '') && suffix.test(a) !== suffix.test(b)) {
      if (suffix.test(b)) previous = { ...previous, model: patch.model }
      else patch = { ...patch, model: previous.model }
    }
  }
  const next = mergeContextUsage(previous, patch, { backend: task.backend })
  const snapshotChanged = !sameContextUsage(task.contextUsage, next)
  // The merged snapshot can carry forward an earlier turn's usage on metadata-only patches.
  const measured = !patch.aggregateFallback && typeof patch.usedTokens === 'number' &&
    Number.isSafeInteger(patch.usedTokens) && patch.usedTokens >= 0
  // Late provider metadata can correct the denominator of this turn's sample only.
  const correctWindow = patch.usedTokens === undefined && !next.pendingMeasurement && !next.aggregateFallback
    && sameTurn
    && last.usedTokens === next.usedTokens && last.maxTokens !== next.maxTokens
  const history = measured || correctWindow ? recordSample(task.contextHistory, runId, turnId, next) : task.contextHistory
  const historyChanged = history !== task.contextHistory
  if (!snapshotChanged && !historyChanged) return undefined
  return {
    ...(snapshotChanged ? { contextUsage: next } : {}),
    ...(historyChanged ? { contextHistory: history } : {})
  }
}
