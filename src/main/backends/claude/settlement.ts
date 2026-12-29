import type { BackendTurnEndReason, BackendTurnResult } from '../types'
import type { TaskEvent } from '../../../shared/types'
import { emitClaudeUsageAndFinal } from './usage'
import type { ClaudeSettlementState, ClaudeTurnConfig, ClaudeUsageState } from './types'

/** 创建单回合结算状态（sessionId、settled、delegationSegments、finish、detachDegraded） */
export function createClaudeSettlementState(
  config: Pick<ClaudeTurnConfig, 'events' | 'resumeSessionId' | 'forkSession'>,
  usage: ClaudeUsageState
): ClaudeSettlementState {
  const turnStartedAt = Date.now()
  let sessionIdResolve: (sid: string) => void = () => {}
  const sessionIdReady = new Promise<string>((r) => (sessionIdResolve = r))
  let settle!: (v: { sessionId: string } & BackendTurnResult) => void
  const done = new Promise<{ sessionId: string } & BackendTurnResult>((r) => (settle = r))

  const state: ClaudeSettlementState = {
    sessionId: config.forkSession ? '' : (config.resumeSessionId ?? ''),
    cliVersion: '',
    turnStartedAt,
    sessionIdResolve,
    sessionIdReady,
    settled: false,
    settle,
    done,
    delegationSegments: [],
    runner: undefined,
    processPid: undefined,
    emit: (e: Omit<TaskEvent, 'seq' | 'ts'>) => config.events.onEvent({ ...e, ts: Date.now() }),
    pushDelegation: (text: string) => {
      const trimmed = text.trim()
      if (trimmed && trimmed !== (state.delegationSegments[state.delegationSegments.length - 1] ?? '').trim()) state.delegationSegments.push(text)
    },
    emitUsageAndFinal: (suppressFinal = false) => emitClaudeUsageAndFinal(usage, state, suppressFinal),
    finish: (
      ok: boolean,
      response: string,
      error?: string,
      opts?: { suppressFinal?: boolean; waitOutcome?: 'settled' | 'manual-complete' | 'released'; endReason?: BackendTurnEndReason }
    ) => {
      if (state.settled) return
      state.settled = true
      state.processPid = undefined
      state.onBeforeFinish?.(opts?.waitOutcome ?? (ok ? 'settled' : 'released'))
      if (usage.usagePending) state.emitUsageAndFinal(opts?.suppressFinal)
      const delegationText = state.delegationSegments.map((s) => s.trim()).filter(Boolean).join('\n')
      const durationMs = Math.max(0, Date.now() - state.turnStartedAt)
      if (config.forkSession && ok && (!state.sessionId || state.sessionId === config.resumeSessionId)) {
        state.sessionId = ''
        state.sessionIdResolve('')
        const forkErr = 'claude --fork-session 未返回新会话 ID'
        config.events.onTurnEnd({ response, ok: false, error: forkErr, durationMs, ...(delegationText ? { delegationText } : {}) })
        state.settle({ sessionId: '', response, ok: false, error: forkErr, durationMs, ...(delegationText ? { delegationText } : {}) })
        return
      }
      const payload: BackendTurnResult = {
        response,
        ok,
        ...(error ? { error } : {}),
        ...(opts?.endReason ? { endReason: opts.endReason } : {}),
        durationMs,
        ...(delegationText ? { delegationText } : {})
      }
      config.events.onTurnEnd(payload)
      state.settle({ sessionId: state.sessionId, ...payload })
    },
    /** 按「当前最新一段 result」收口（收口宽限用） */
    finishWithLatest: (_ok: boolean, force = false, note?: string) => {
      const r = usage.latestResult
      if (note) state.emit({ kind: 'status', text: note })
      if (r) state.finish(force || r.ok, r.response, force ? undefined : r.error)
      else state.finish(false, '', '后台任务已收尾但无可用回复')
    },
    detachDegraded: (reason?: string) => {
      if (state.settled) return
      state.processPid = undefined
      const msg = reason || '回合监测已降级释放，后台任务结果尚未确认（未取消后台进程）'
      try {
        state.emit({ kind: 'status', text: `⚠ ${msg}` })
        state.finish(false, usage.latestResult?.response ?? '', msg, { suppressFinal: true, waitOutcome: 'released', endReason: 'background-wait-degraded' })
      } finally {
        state.runner?.detach()
      }
    }
  }
  return state
}
