import { bindTurn } from '../types'
import type { BackendTurnOptions, BackendTurnResult, BackendTurnStamp } from '../types'
import { jsonString, jsonObject } from '../cli-common'
import { piThinkingLevel } from './thinking'
import { settleTurnNow } from './settlement'
import type { ActiveTurnState, PiSessionContext } from './types'

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000

export type PiExecuteTurn = (
  content: string,
  turnStamp?: BackendTurnStamp,
  turnOpts?: BackendTurnOptions,
  isFollowUp?: boolean
) => Promise<BackendTurnResult>

/** 组装 executeTurn：回合串行链（turnChain）+ 空转定时器 + prompt 竞速（原 start 闭包提升） */
export function createPiExecuteTurn(ctx: PiSessionContext): PiExecuteTurn {
  return async (content: string, turnStamp?: BackendTurnStamp, turnOpts?: BackendTurnOptions, isFollowUp = false): Promise<BackendTurnResult> => {
    const runTask = async (): Promise<BackendTurnResult> => {
      if (!isFollowUp) ctx.scope.firstTurnStarted = true
      if (ctx.scope.closed) throw Object.assign(new Error('Pi 会话已关闭'), { delivery: 'not_sent' })
      if (ctx.scope.stopRequestedBeforeTurn) throw new Error('Pi 回合已中止')
      if (!ctx.conn.isAlive) throw Object.assign(new Error('Pi 进程已退出'), { delivery: 'not_sent' })

      const turnEvents = bindTurn(ctx.rawEvents, turnStamp)
      ctx.scope.lastTurnEvents = turnEvents
      const idleMs = turnOpts?.idleTimeoutMs ?? ctx.input.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS

      let resolveTurn!: (r: BackendTurnResult) => void
      const turnDone = new Promise<BackendTurnResult>((r) => {
        resolveTurn = r
      })

      const state: ActiveTurnState = {
        turnEvents,
        startedAt: Date.now(),
        idleMs,
        idleTimer: setTimeout(() => {
          state.timedOut = true
          void ctx.conn.kill().catch(() => {})
          void settleTurnNow(ctx, state, {
            forceOk: false,
            forceError: `Pi 空闲超时 (${idleMs}ms)`,
            queryStats: false
          })
        }, idleMs),
        pendingEdits: new Map(),
        currentMessageStreamed: false,
        delegationSegments: [],
        lastAssistantText: '',
        sawAssistantMessageEnd: false,
        sawContextUsage: false,
        previousContextTokens: ctx.scope.lastContextTokens,
        sawAgentEnd: false,
        stopRequested: false,
        timedOut: false,
        settling: false,
        settled: false,
        usage: {
          hasUsage: false,
          hasCost: false,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          costUsd: 0
        },
        settledWaiters: new Set(),
        resolve: resolveTurn
      }
      ctx.scope.activeTurn = state

      if (isFollowUp && turnOpts?.thinking) {
        const level = piThinkingLevel(turnOpts.thinking, turnOpts.thinkingProtocol ?? ctx.input.thinkingProtocol)
        ctx.conn.write({ type: 'set_thinking_level', level })
      }

      try {
        const promptRes = await Promise.race([
          ctx.conn.request('prompt', { message: content }, idleMs),
          turnDone.then(() => null)
        ])
        if (promptRes === null) return turnDone
        if (promptRes.success === false) {
          await settleTurnNow(ctx, state, {
            forceOk: false,
            forceError: jsonString(promptRes.error) || 'pi prompt 失败',
            queryStats: false
          })
          return turnDone
        }
        const promptData = jsonObject(promptRes.data)
        if (promptData.disposition === 'handled') {
          await settleTurnNow(ctx, state, { emptySuccess: true, queryStats: false })
          return turnDone
        }
      } catch (err) {
        if (!state.settled && !state.settling) {
          await settleTurnNow(ctx, state, {
            forceOk: false,
            forceError: err instanceof Error ? err.message : String(err),
            queryStats: false
          })
        }
        return turnDone
      }

      return turnDone
    }

    const queued = ctx.scope.turnChain.then(runTask, runTask)
    ctx.scope.turnChain = queued.then(() => undefined, () => undefined)
    return queued
  }
}
