import { isJsonObject, jsonObject, jsonString, type JsonObject } from '../cli-common'
import { extractStepUsage } from './usage'
import { handleAgyStepUpdate } from './events-step'
import type { AgyTurnContext } from './types'

function handleInitEvent(ctx: AgyTurnContext, j: JsonObject): void {
  const { settlement, usage } = ctx
  const init = jsonObject(j.init)
  const initModel = jsonString(init.model).trim()
  if (initModel) usage.activeModel = initModel
  settlement.emit({ kind: 'status', text: initModel ? `agy ${initModel}` : `agy ${settlement.sessionId.slice(0, 8)}…` })
}

function handleResultEvent(ctx: AgyTurnContext, j: JsonObject): void {
  const { config, settlement, steps, usage } = ctx
  const res = isJsonObject(j.result) ? j.result : j
  const status = jsonString(res.status).toUpperCase()
  const ok = status === 'SUCCESS' || status === 'OK'
  const streamed = steps.streamedSteps()
  const response = jsonString(res.response) || (streamed.length ? streamed[streamed.length - 1] : '')
  const delegationText = streamed.length ? streamed.join('\n') : (response || undefined)
  const durationMs = Math.max(0, Date.now() - settlement.turnStartedAt)

  let totalTokens = usage.emitStepUsageSums(durationMs)
  if (totalTokens === undefined && !config.resumeSessionId && isJsonObject(res.usage)) {
    const fallback = extractStepUsage(res.usage)
    if (fallback && (fallback.totalTokens > 0 || fallback.inputTokens > 0 || fallback.outputTokens > 0)) {
      totalTokens = fallback.totalTokens
      settlement.emit({ kind: 'usage', data: { ...fallback, durationMs } })
    }
  }
  if (settlement.settled) return
  // 整轮没有任何 step 上报上下文占用（如老版本/窄输出）时用 result.usage 兜底补发一次；
  // resume 会话的 result.usage 是跨回合全会话累计（虚高数倍），与第 25 行计费兜底同样加守卫跳过
  if (usage.stepUsages.size === 0 && !config.resumeSessionId && isJsonObject(res.usage)) {
    const fallback = extractStepUsage(res.usage)
    if (fallback) {
      const totalInput = fallback.inputTokens + fallback.cacheReadTokens
      const usedTokens = totalInput + fallback.outputTokens
      if (usedTokens > 0) {
        config.events.onContextUsage?.({
          aggregateFallback: true,
          usedTokens,
          inputTokens: totalInput,
          cacheReadTokens: fallback.cacheReadTokens,
          outputTokens: fallback.outputTokens,
          ...(fallback.thinkingTokens > 0 ? { reasoningTokens: fallback.thinkingTokens } : {}),
          ...(usage.activeModel ? { model: usage.activeModel } : {})
        })
      }
    }
  }

  if (ok && response) settlement.emit({ kind: 'final', text: response })
  const error = ok ? undefined : (jsonString(res.error) || response || `agy 回合失败 (${status || 'ERROR'})`)
  settlement.finish(ok, response, error, delegationText, totalTokens)
}

export function createAgyLineHandler(ctx: AgyTurnContext): (obj: unknown) => void {
  return (obj: unknown) => {
    if (ctx.settlement.settled || !isJsonObject(obj)) return
    const j = obj
    const eventType = jsonString(j.event)
    const body = jsonObject(j[eventType])
    if (!ctx.settlement.noteSessionId(jsonString(j.conversation_id), jsonString(body.conversation_id))) return
    ctx.config.events.onTurnActivity?.() // 进程有真实协议行输出属有归属回合活动（attributed-message）
    if (ctx.settlement.settled) return
    if (ctx.steps.openToolSteps.size > 0 && !ctx.transcript.holActive) ctx.transcript.scheduleHolProbe()

    if (eventType === 'init') {
      handleInitEvent(ctx, j)
      return
    }

    if (eventType === 'step_update') {
      handleAgyStepUpdate(ctx, j)
      return
    }

    if (eventType === 'result') {
      handleResultEvent(ctx, j)
    }
  }
}
