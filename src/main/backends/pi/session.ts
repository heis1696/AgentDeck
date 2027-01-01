import type { ContextUsagePatch } from '../../../shared/types'
import { jsonNumber, jsonObject, jsonString } from '../cli-common'
import type { BackendSession, BackendTurnOptions, BackendTurnStamp } from '../types'
import { withdrawPiDialogs } from './settlement'
import { CLOSE_GRACE_MS } from './rpc'
import { COMPACT_TIMEOUT_MS } from './compact'
import { cleanupFiles } from './temp-files'
import { parseCompactionAfterTokens, piContextMetadata, querySessionContextStats, settleTurnNow, stopActiveOrProcess } from './settlement'
import type { PiSessionContext } from './types'
import type { PiExecuteTurn } from './run-turn'

/** 关闭会话：结算在途回合 → 拒未决请求 → 关 stdin → 宽限等待 → 树杀，任何路径都清临时文件（原 start 闭包提升） */
export async function closePiSession(ctx: PiSessionContext): Promise<void> {
  if (ctx.scope.closed) {
    cleanupFiles(ctx.tempFiles)
    return
  }
  ctx.scope.closed = true
  // 连接终结：在途提问卡全量撤销并关许可闸门（迟到回复停发），再结算在途回合
  withdrawPiDialogs(ctx)
  ctx.scope.permission.close('Pi 会话已关闭')
  const state = ctx.scope.activeTurn
  if (state && !state.settled && !state.settling) {
    await settleTurnNow(ctx, state, { forceOk: false, forceError: 'Pi 会话已关闭', queryStats: false })
  }
  ctx.conn.rejectAllPending(new Error('Pi 会话已关闭'))
  ctx.conn.closeStdin()
  const exitedGracefully = await Promise.race([
    ctx.conn.exited.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), CLOSE_GRACE_MS))
  ])
  if (!exitedGracefully) {
    const killRes = await ctx.conn.kill()
    if (!killRes.ok) {
      cleanupFiles(ctx.tempFiles)
      throw new Error(killRes.error || 'Pi process cleanup failed')
    }
  } else {
    ctx.conn.destroyStreams()
  }
  cleanupFiles(ctx.tempFiles)
}

/** 组装 BackendSession：turnScoped 常驻会话的 send / stop / compact / close（原 start 闭包提升） */
export function buildPiSession(ctx: PiSessionContext, executeTurn: PiExecuteTurn): BackendSession {
  const session: BackendSession = {
    sessionId: ctx.scope.resolvedSessionId,
    turnScoped: true,

    async send(content: string, turnStamp?: BackendTurnStamp, opts?: BackendTurnOptions) {
      const res = await executeTurn(content, turnStamp, opts, true)
      if (!res.ok) throw new Error(res.error || 'Pi 回合失败')
    },

    async stop() {
      await stopActiveOrProcess(ctx)
    },

    async compact(instructions?: string) {
      if (ctx.scope.closed || !ctx.conn.isAlive) return { ok: false, error: 'Pi 会话已关闭' }
      if (ctx.scope.activeTurn) return { ok: false, error: '当前回合仍在进行，请待回合结束后再压缩上下文' }
      if (ctx.scope.compactInFlight) return { ok: false, error: '正在压缩会话上下文，请稍候' }
      ctx.scope.compactInFlight = true
      const previousContextTokens = ctx.scope.lastContextTokens
      const compactEvents = ctx.scope.lastTurnEvents
      const turnChain = ctx.scope.turnChain
      const isStillIdle = () => !ctx.scope.activeTurn && ctx.scope.turnChain === turnChain && !ctx.scope.closed
      let eventPatch: ContextUsagePatch | undefined
      let eventError: string | undefined
      ctx.scope.compactObserver = (result) => {
        if ('error' in result) eventError = result.error
        else eventPatch = result
      }
      try {
        const trimmedInstructions = instructions?.trim()
        const res = await ctx.conn.request(
          'compact',
          trimmedInstructions ? { customInstructions: trimmedInstructions } : {},
          COMPACT_TIMEOUT_MS
        )
        if (eventError) return { ok: false, error: eventError }
        if (res.success === false) {
          return { ok: false, error: jsonString(res.error) || 'pi compact 失败' }
        }
        const resData = jsonObject(res.data)
        let afterTokens = parseCompactionAfterTokens(resData) ?? eventPatch?.usedTokens
        if (!afterTokens || !ctx.scope.knownContextWindow) {
          const stats = await querySessionContextStats(ctx.conn)
          if (eventError) return { ok: false, error: eventError }
          if (isStillIdle()) {
            if (!ctx.scope.knownContextWindow && stats.contextWindow) ctx.scope.knownContextWindow = stats.contextWindow
            const tokensBefore = jsonNumber(resData.tokensBefore)
            afterTokens ??= eventPatch?.usedTokens
            if (stats.tokens !== tokensBefore && stats.tokens !== previousContextTokens) afterTokens ??= stats.tokens
          }
        }
        const patch: ContextUsagePatch = {
          compactEvent: true,
          ...(afterTokens ? { usedTokens: afterTokens } : {}),
          ...piContextMetadata(ctx.scope)
        }
        if (isStillIdle()) {
          if (afterTokens) ctx.scope.lastContextTokens = afterTokens
          compactEvents.onContextUsage?.(patch)
        }
        return { ok: true, contextUsage: patch }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        if (error.startsWith('Pi RPC compact 超时') && ctx.conn.isAlive && ctx.conn.hasWritableStdin) {
          ctx.conn.write({ type: 'abort' })
        }
        return { ok: false, error: eventError || error }
      } finally {
        ctx.scope.compactObserver = undefined
        ctx.scope.compactInFlight = false
      }
    },

    async close() {
      await closePiSession(ctx)
    }
  }
  return session
}
