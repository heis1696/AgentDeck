import { jsonString, jsonObject } from '../cli-common'
import { HANDSHAKE_TIMEOUT_MS } from './rpc'
import { positiveInteger } from './settlement'
import type { PiSessionContext } from './types'

/** 启动握手：get_state 解析 sessionId / 模型 / 上下文窗口并落账（原 start 闭包提升，try/catch 由调用点负责） */
export async function performPiHandshake(ctx: PiSessionContext, isForkStart: boolean): Promise<void> {
  const stateRes = await Promise.race([
    ctx.conn.request('get_state', {}, HANDSHAKE_TIMEOUT_MS),
    ctx.conn.exited.then((info) => {
      throw new Error(`pi 进程启动后退出 code=${info.code}${info.stderrTail ? `: ${info.stderrTail.slice(0, 200)}` : ''}`)
    })
  ])
  if (stateRes.success === false) {
    throw new Error(jsonString(stateRes.error) || 'pi get_state 失败')
  }
  const stateData = jsonObject(stateRes.data)
  const stateSessionId = jsonString(stateData.sessionId).trim()
  if (isForkStart && (!stateSessionId || stateSessionId === ctx.input.forkFromSessionId)) {
    throw new Error('pi --fork 未返回新会话 ID')
  }
  ctx.scope.resolvedSessionId = stateSessionId || (!isForkStart ? (ctx.input.resumeSessionId?.trim() || '') : '')
  if (!ctx.scope.resolvedSessionId) {
    throw new Error('pi get_state 未返回 sessionId')
  }

  const stateModel = jsonObject(stateData.model)
  const stateProvider = jsonString(stateModel.provider).trim()
  const stateModelId = jsonString(stateModel.id).trim()
  const modelLabel = stateProvider && stateModelId
    ? (stateModelId.startsWith(`${stateProvider}/`) ? stateModelId : `${stateProvider}/${stateModelId}`)
    : (stateModelId || ctx.input.model?.trim() || '')
  if (modelLabel) ctx.scope.activeModel = modelLabel
  if (stateProvider) ctx.scope.activeProvider = stateProvider
  const stateWindow = positiveInteger(stateModel.contextWindow)
  if (stateWindow) ctx.scope.knownContextWindow = stateWindow

  ctx.scope.handshook = true
  ctx.scope.lastTurnEvents.onSessionId?.(ctx.scope.resolvedSessionId)
  ctx.scope.lastTurnEvents.onEvent({
    kind: 'status',
    text: modelLabel ? `pi ${modelLabel}` : `pi ${ctx.scope.resolvedSessionId.slice(0, 8)}…`,
    ts: Date.now()
  })
}
