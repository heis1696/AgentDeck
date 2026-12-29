import type { BackendSessionEvents, BackendTurnEndReason, BackendTurnResult } from '../types'
import type { TaskEvent } from '../../../shared/types'
import { readAgyTranscriptMaxStep } from '../agy-transcript'
import type { AgyLease } from './coordination'
import type { AgySettlementState, AgyStepState, AgyUsageState } from './types'

export function createAgySettlementState(
  events: BackendSessionEvents,
  resumeSessionId: string | undefined,
  usage: AgyUsageState,
  steps: AgyStepState,
  lease: AgyLease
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
    noteSessionId: (...candidates: string[]) => {
      if (state.settled) return false
      const ids = candidates.map((id) => id.trim()).filter(Boolean)
      if (!ids.length) return true
      // 恢复回合以 --resume 为准，新会话以首个有效声明为准。同一帧的所有声明须先通过校验。
      const expected = state.sessionId || ids[0]
      const actual = ids.find((id) => id !== expected)
      if (actual || (!state.sessionId && !lease.bindSession(expected))) {
        const error = actual
          ? `agy 会话 ID 不一致，已隔离本回合（预期 ${expected.slice(0, 128)}，实际 ${actual.slice(0, 128)}）`
          : 'agy 返回了其他进程正在使用的会话 ID，已隔离本回合'
        try {
          state.finish(false, '', error)
        } finally {
          void state.runner?.kill().catch(() => {})
        }
        return false
      }
      state.sessionId = expected
      if (state.emittedSessionId !== expected) {
        state.emittedSessionId = expected
        events.onSessionId?.(expected)
      }
      return !state.settled
    },
    emit: (e: Omit<TaskEvent, 'seq' | 'ts'>) => {
      if (!state.settled) events.onEvent({ ...e, ts: Date.now() })
    },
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
      try {
        state.onSettling?.(ok)
        events.onTurnEnd(payload)
      } finally {
        state.settle({ sessionId: state.sessionId, ...payload })
      }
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
