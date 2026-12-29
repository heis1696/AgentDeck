import { mergeContextUsage, sameContextUsage } from '../../shared/context-usage'
import type { ContextUsagePatch, Task, TaskContextUsage } from '../../shared/types'

type ContextHistory = NonNullable<Task['contextHistory']>
const MAX_SAMPLED_TURNS = 24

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
  const next = mergeContextUsage(task.contextUsage, patch, { backend: task.backend })
  const snapshotChanged = !sameContextUsage(task.contextUsage, next)
  // The merged snapshot can carry forward an earlier turn's usage on metadata-only patches.
  const measured = !patch.aggregateFallback && typeof patch.usedTokens === 'number' &&
    Number.isSafeInteger(patch.usedTokens) && patch.usedTokens >= 0
  const history = measured ? recordSample(task.contextHistory, runId, turnId, next) : task.contextHistory
  const historyChanged = history !== task.contextHistory
  if (!snapshotChanged && !historyChanged) return undefined
  return {
    ...(snapshotChanged ? { contextUsage: next } : {}),
    ...(historyChanged ? { contextHistory: history } : {})
  }
}
