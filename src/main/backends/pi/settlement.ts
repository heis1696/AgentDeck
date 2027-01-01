import { jsonNumber, jsonObject, jsonString } from '../cli-common'
import type { BackendTurnResult } from '../types'
import type { TaskEvent } from '../../../shared/types'
import { PI_PRESET_CONTEXT_WINDOW, PI_PRESET_PROVIDER } from './extension'
import { STATS_TIMEOUT_MS, type PiRpcConnection } from './rpc'
import { cleanupFiles } from './temp-files'
import type { ActiveTurnState, PiSessionContext, PiSessionScope } from './types'

const ABORT_TIMEOUT_MS = 3_000

export function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

export function clearTurnTimers(state: ActiveTurnState | null): void {
  if (!state) return
  clearTimeout(state.idleTimer)
  clearAgentEndFallback(state)
}

export function clearAgentEndFallback(state: ActiveTurnState): void {
  if (state.agentEndFallbackTimer) {
    clearTimeout(state.agentEndFallbackTimer)
    state.agentEndFallbackTimer = undefined
  }
}

/** 撤销全部在途 extension_ui 提问卡：回包槽 abort → 审批卡按 cancelled 收场，迟到回复停发 */
export function withdrawPiDialogs(ctx: PiSessionContext): void {
  if (ctx.scope.pendingDialogs.size === 0) return
  for (const id of ctx.scope.pendingDialogs.keys()) ctx.scope.permission.revoke(id)
  ctx.scope.pendingDialogs.clear()
}

export function emitTurn(state: ActiveTurnState, e: Omit<TaskEvent, 'seq' | 'ts'>): void {
  state.turnEvents.onEvent({ ...e, ts: Date.now() })
}

export function recordAssistantFailure(state: ActiveTurnState, message: Record<string, unknown>): void {
  if (message.stopReason === 'error') state.attemptError = jsonString(message.errorMessage) || 'Pi 回合失败'
  if (message.stopReason === 'aborted') state.turnError = jsonString(message.errorMessage) || 'Pi 回合已中止'
}

export function touchTurn(state: ActiveTurnState | null): void {
  if (!state || state.settled || state.settling) return
  state.idleTimer.refresh()
  state.turnEvents.onHeartbeat?.()
}

export function recordTurnUsage(state: ActiveTurnState, usage: Record<string, unknown>, summary = false) {
  const tokenCount = summary ? positiveInteger : jsonNumber
  const input = tokenCount(usage.input) ?? 0
  const output = tokenCount(usage.output) ?? 0
  const cacheRead = tokenCount(usage.cacheRead) ?? 0
  const cacheWrite = tokenCount(usage.cacheWrite) ?? 0
  const reasoning = tokenCount(usage.reasoning) ?? 0
  const totalInput = input + cacheRead + cacheWrite
  const usedTokens = totalInput + output
  const totalTokens = tokenCount(usage.totalTokens) ?? usedTokens
  if (summary && usedTokens === 0 && totalTokens === 0) return

  state.usage.hasUsage = true
  state.usage.inputTokens += totalInput
  state.usage.outputTokens += output
  state.usage.cacheReadTokens += cacheRead
  state.usage.cacheWriteTokens += cacheWrite
  state.usage.reasoningTokens += reasoning
  state.usage.totalTokens += totalTokens
  const costTotal = jsonNumber(jsonObject(usage.cost).total)
  if (costTotal !== undefined) {
    state.usage.hasCost = true
    state.usage.costUsd += costTotal
  }
  return {
    usedTokens,
    inputTokens: totalInput,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    ...(reasoning > 0 ? { reasoningTokens: reasoning } : {})
  }
}

export function parseCompactionAfterTokens(event: Record<string, unknown>): number | undefined {
  const result = jsonObject(event.result)
  const raw =
    jsonNumber(event.estimatedTokensAfter)
    ?? jsonNumber(event.tokensAfter)
    ?? jsonNumber(result.estimatedTokensAfter)
    ?? jsonNumber(result.tokensAfter)
  return raw !== undefined && raw > 0 ? Math.round(raw) : undefined
}

export async function querySessionContextStats(conn: PiRpcConnection): Promise<{ contextWindow?: number; tokens?: number }> {
  if (!conn.isAlive || !conn.hasWritableStdin) return {}
  try {
    const res = await conn.request('get_session_stats', {}, STATS_TIMEOUT_MS)
    if (res.success === false) return {}
    const data = jsonObject(res.data)
    const ctxUsage = jsonObject(data.contextUsage)
    const contextWindow = positiveInteger(ctxUsage.contextWindow) ?? positiveInteger(data.contextWindow)
    const rawTokens = jsonNumber(ctxUsage.tokens)
    const tokens = rawTokens !== undefined && rawTokens > 0 ? Math.round(rawTokens) : undefined
    return { ...(contextWindow ? { contextWindow } : {}), ...(tokens ? { tokens } : {}) }
  } catch {
    return {}
  }
}

export function piContextWindowPatch(window: number | undefined, provider: string) {
  // 自定义预设注册时需要窗口，Pi 会在 RPC 中原样返回这项固定配置。
  if (!window || (provider === PI_PRESET_PROVIDER && window === PI_PRESET_CONTEXT_WINDOW)) return {}
  return { maxTokens: window, maxTokensSource: 'provider' as const }
}

export function piContextMetadata(scope: PiSessionScope) {
  return {
    ...piContextWindowPatch(scope.knownContextWindow, scope.activeProvider),
    ...(scope.activeModel ? { model: scope.activeModel } : {})
  }
}

function canSampleTurn(ctx: PiSessionContext, state: ActiveTurnState): boolean {
  return ctx.scope.activeTurn === state && !state.settled && !state.turnError && !state.attemptError
    && !state.stopRequested && !state.timedOut && !ctx.scope.closed && ctx.conn.isAlive
}

export async function settleTurnNow(
  ctx: PiSessionContext,
  state: ActiveTurnState,
  opts?: { forceOk?: boolean; forceError?: string; emptySuccess?: boolean; queryStats?: boolean }
): Promise<void> {
  if (state.settled || state.settling) return
  state.settling = true
  clearTurnTimers(state)

  if (opts?.queryStats && (!ctx.scope.knownContextWindow || !state.sawContextUsage) && canSampleTurn(ctx, state)) {
    const revision = ctx.scope.compactionRevision
    const stats = await querySessionContextStats(ctx.conn)
    if (canSampleTurn(ctx, state) && revision === ctx.scope.compactionRevision) {
      // 兼容仍返回上一笔占用的旧版本。压缩前的最后一笔也保留用于比较。
      const usedTokens = !state.sawContextUsage && stats.tokens !== state.previousContextTokens
        && stats.tokens !== ctx.scope.lastContextTokens ? stats.tokens : undefined
      const learnedWindow = !ctx.scope.knownContextWindow && stats.contextWindow !== undefined
      ctx.scope.knownContextWindow ??= stats.contextWindow
      if (usedTokens) ctx.scope.lastContextTokens = usedTokens
      const metadata = piContextMetadata(ctx.scope)
      if (usedTokens || (learnedWindow && metadata.maxTokens)) {
        state.turnEvents.onContextUsage?.({
          ...metadata,
          ...(usedTokens ? { usedTokens } : {})
        })
      }
    }
  }

  if (state.settled) return
  state.settled = true
  if (ctx.scope.activeTurn === state) ctx.scope.activeTurn = null
  // 回合收口即撤卡：在途提问卡随回合作废，迟到决定绝不写给下一回合
  withdrawPiDialogs(ctx)

  const durationMs = Math.max(0, Date.now() - state.startedAt)
  const response = opts?.emptySuccess ? '' : state.lastAssistantText
  const errorMsg = opts?.forceError ?? state.turnError ?? state.attemptError
  const ok = opts?.emptySuccess ? true : opts?.forceOk !== undefined ? opts.forceOk : (!errorMsg && !state.stopRequested && !state.timedOut)
  const error = ok ? undefined : (errorMsg || (state.stopRequested ? 'Pi 回合已中止' : 'Pi 回合失败'))
  const delegationText = opts?.emptySuccess
    ? ''
    : state.delegationSegments.map((s) => s.trim()).filter(Boolean).join('\n')

  if (!opts?.emptySuccess && state.usage.hasUsage) {
    emitTurn(state, {
      kind: 'usage',
      data: {
        inputTokens: state.usage.inputTokens,
        outputTokens: state.usage.outputTokens,
        cacheReadTokens: state.usage.cacheReadTokens,
        cacheWriteTokens: state.usage.cacheWriteTokens,
        reasoningTokens: state.usage.reasoningTokens,
        totalTokens: state.usage.totalTokens,
        ...(state.usage.hasCost ? { costUsd: state.usage.costUsd } : {}),
        durationMs,
        usageSessionId: ctx.scope.resolvedSessionId
      }
    })
  }
  if (ok && response) {
    emitTurn(state, { kind: 'final', text: response })
  }

  const result: BackendTurnResult = {
    response,
    ok,
    ...(error ? { error } : {}),
    durationMs,
    ...(delegationText ? { delegationText } : {})
  }
  state.turnEvents.onTurnEnd(result)
  state.resolve(result)
  for (const w of state.settledWaiters) w()
  state.settledWaiters.clear()
}

export async function stopActiveOrProcess(ctx: PiSessionContext): Promise<void> {
  const turnState = ctx.scope.activeTurn
  if (turnState) turnState.stopRequested = true
  // 停止即撤卡：在途提问卡先撤，再走 abort/kill
  withdrawPiDialogs(ctx)
  if (!ctx.conn.isAlive) return
  if (!ctx.conn.hasWritableStdin) {
    await ctx.conn.kill()
    return
  }
  if (!ctx.scope.handshook || !ctx.scope.firstTurnStarted) {
    ctx.scope.stopRequestedBeforeTurn = true
    ctx.conn.write({ type: 'abort' })
    const exitedOnAbort = await Promise.race([
      ctx.conn.exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), ABORT_TIMEOUT_MS))
    ])
    if (!exitedOnAbort && ctx.conn.isAlive) {
      await ctx.conn.kill()
    }
    return
  }
  if (!turnState) {
    ctx.conn.write({ type: 'abort' })
    return
  }
  if (turnState.settled) return
  const waitTarget = new Promise<void>((resolve) => {
    turnState.settledWaiters.add(resolve)
  })
  ctx.conn.write({ type: 'abort' })
  const finished = await Promise.race([
    waitTarget.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), ABORT_TIMEOUT_MS))
  ])
  if (!finished && ctx.conn.isAlive) {
    await ctx.conn.kill()
  }
}

/** 进程退出兜底：撤提问卡并关许可闸门，清临时文件，未结算的回合按 sawAgentEnd/超时/中止/退出码结算（原 start 闭包提升） */
export function attachPiExitHandler(ctx: PiSessionContext): void {
  void ctx.conn.exited.then((exitInfo) => {
    withdrawPiDialogs(ctx)
    ctx.scope.permission.close('Pi 进程已退出')
    cleanupFiles(ctx.tempFiles)
    const state = ctx.scope.activeTurn
    if (state && !state.settled && !state.settling) {
      if (state.sawAgentEnd && exitInfo.code === 0 && !state.stopRequested && !state.timedOut) {
        void settleTurnNow(ctx, state, { queryStats: false })
        return
      }
      const reason = state.timedOut
        ? `Pi 空闲超时 (${state.idleMs}ms)`
        : state.stopRequested
          ? (state.turnError || 'Pi 回合已中止')
          : (state.turnError || state.attemptError || `Pi 进程退出 code=${exitInfo.code}${exitInfo.stderrTail ? `: ${exitInfo.stderrTail.slice(0, 200)}` : ''}`)
      void settleTurnNow(ctx, state, { forceOk: false, forceError: reason, queryStats: false })
    }
  })
}
