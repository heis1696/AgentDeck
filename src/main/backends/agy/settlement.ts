import type { BackendSessionEvents, BackendTurnEndReason, BackendTurnResult } from '../types'
import type { TaskEvent } from '../../../shared/types'
import { readAgyTranscriptMaxStep } from '../agy-transcript'
import type { AgySettlementState, AgyStepState, AgyUsageState } from './types'

export function createAgySettlementState(
  events: BackendSessionEvents,
  resumeSessionId: string | undefined,
  usage: AgyUsageState,
  steps: AgyStepState
): AgySettlementState {
  const turnStartedAt = Date.now()
  // 续聊前先读取既有 transcript.jsonl 最大 step_index，严防旁路探测误回放历史回合步骤
  const baseMaxStepIndex = resumeSessionId ? readAgyTranscriptMaxStep(resumeSessionId) : -1
  let settle!: (v: { sessionId: string } & BackendTurnResult) => void
  const done = new Promise<{ sessionId: string } & BackendTurnResult>((r) => (settle = r))

  const state: AgySettlementState = {
    turnStartedAt,
    baseMaxStepIndex,
    sessionId: resumeSessionId ?? '',
    emittedSessionId: '',
    settled: false,
    settle,
    done,
    runner: undefined,
    noteSessionId: (candidate: string) => {
      const next = candidate.trim()
      if (!next) return
      state.sessionId = next
      if (state.emittedSessionId !== next) {
        state.emittedSessionId = next
        events.onSessionId?.(next)
      }
    },
    emit: (e: Omit<TaskEvent, 'seq' | 'ts'>) => events.onEvent({ ...e, ts: Date.now() }),
    finish: (
      ok: boolean,
      response: string,
      error?: string,
      delegationText?: string,
      tokenCount?: number,
      endReason?: BackendTurnEndReason
    ) => {
      if (state.settled) return
      state.settled = true
      state.onSettling?.(ok)
      const durationMs = Math.max(0, Date.now() - state.turnStartedAt)
      const payload: BackendTurnResult = {
        response,
        ok,
        ...(error ? { error } : {}),
        ...(endReason ? { endReason } : {}),
        ...(tokenCount !== undefined ? { tokenCount } : {}),
        durationMs,
        ...(delegationText ? { delegationText } : {})
      }
      events.onTurnEnd(payload)
      state.settle({ sessionId: state.sessionId, ...payload })
    },
    detachDegraded: (reason?: string) => {
      if (state.settled) return
      const msg = reason || '回合监测已降级释放，Antigravity 后台任务结果尚未确认（未取消后台进程）'
      try {
        state.emit({ kind: 'status', text: `⚠ ${msg}` })
        const streamed = steps.streamedSteps()
        const response = streamed.length ? streamed[streamed.length - 1] : ''
        const durationMs = Math.max(0, Date.now() - state.turnStartedAt)
        const totalTokens = usage.emitStepUsageSums(durationMs)
        state.finish(false, response, msg, streamed.length ? streamed.join('\n') : undefined, totalTokens, 'background-wait-degraded')
      } finally {
        state.runner?.detach()
      }
    }
  }
  return state
}
