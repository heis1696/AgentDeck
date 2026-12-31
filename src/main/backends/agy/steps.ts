import type { ToolEditMeta } from '../../../shared/types'
import type { AgyStepState } from './types'

export function createAgyStepState(): AgyStepState {
  const state: AgyStepState = {
    startedTools: new Map<number, { name: string; edit: ToolEditMeta | null }>(),
    completedTools: new Set<number>(),
    startedCheckpoints: new Set<number>(),
    completedCheckpoints: new Set<number>(),
    openToolSteps: new Map<number, { name: string; label: string; startedAt: number }>(),
    agentStepTexts: new Map<number, string>(),
    stdoutTextSteps: new Set<number>(),
    sideChannelTextSteps: new Set<number>(),
    anonymousStepSeq: -1,
    streamedSteps: () =>
      [...state.agentStepTexts.entries()]
        .sort(([a], [b]) => {
          if (a >= 0 && b >= 0) return a - b
          if (a < 0 && b < 0) return b - a
          return a >= 0 ? -1 : 1
        })
        .map(([, s]) => s.trim())
        .filter(Boolean)
  }
  return state
}
