import { isJsonObject, jsonNumber, jsonObject, jsonString, toolEvent } from '../cli-common'
import { parseEditMeta, stringifyToolArgs } from '../edit-meta'
import type { ContextUsagePatch } from '../../../shared/types'
import { emitTurn, parseCompactionAfterTokens, recordAssistantFailure, settleTurnNow, touchTurn } from './settlement'
import type { PiSessionContext } from './types'

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    const block = jsonObject(item)
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

function extractToolPreview(result: unknown): string {
  if (typeof result === 'string') return result.slice(0, 300)
  if (!isJsonObject(result)) return ''
  if (typeof result.content === 'string') return result.content.slice(0, 300)
  if (Array.isArray(result.content)) {
    return result.content
      .map(jsonObject)
      .filter((c) => c.type === 'text')
      .map((c) => jsonString(c.text))
      .join('\n')
      .slice(0, 300)
  }
  return (jsonString(result.error) || jsonString(result.text) || stringifyToolArgs(result)).slice(0, 300)
}

// Pi 0.80.4 起支持 agent_settled；get_state 不暴露版本，按进程观察事件判定。
const configuredFallbackMs = Number(process.env.AGENTDECK_PI_AGENT_END_FALLBACK_MS)
const AGENT_END_FALLBACK_MS = Number.isFinite(configuredFallbackMs) && configuredFallbackMs > 0 ? configuredFallbackMs : 2_000

/** 组装 conn.onEvent：compaction / extension_ui / 回合事件的全部分发与状态落账（原 start 闭包提升） */
export function createPiEventHandler(ctx: PiSessionContext): (event: Record<string, unknown>) => void {
  return (j) => {
    const eventType = jsonString(j.type)

    if (eventType === 'extension_ui_request') {
      const id = typeof j.id === 'string' || typeof j.id === 'number' ? j.id : ''
      const method = jsonString(j.method)
      if (id !== '' && (method === 'select' || method === 'confirm' || method === 'input' || method === 'editor')) {
        ctx.conn.write({ type: 'extension_ui_response', id, cancelled: true })
      }
      return
    }

    if (eventType === 'compaction_start') {
      if (ctx.scope.activeTurn?.agentEndFallbackTimer) {
        clearTimeout(ctx.scope.activeTurn.agentEndFallbackTimer)
        ctx.scope.activeTurn.agentEndFallbackTimer = undefined
      }
      if (ctx.scope.activeTurn) emitTurn(ctx.scope.activeTurn, { kind: 'status', text: '✦ Pi 正在压缩会话上下文…' })
      else ctx.scope.lastTurnEvents.onEvent({ kind: 'status', text: '✦ Pi 正在压缩会话上下文…', ts: Date.now() })
      return
    }

    if (eventType === 'compaction_end') {
      const ok = j.aborted !== true && j.success !== false && !jsonString(j.errorMessage) && !jsonString(j.error)
      if (ok) {
        const after = parseCompactionAfterTokens(j)
        const patch: ContextUsagePatch = {
          compactEvent: true,
          ...(after ? { usedTokens: after } : {}),
          ...(ctx.scope.knownContextWindow ? { maxTokens: ctx.scope.knownContextWindow, maxTokensSource: 'provider' as const } : {}),
          ...(ctx.scope.activeModel ? { model: ctx.scope.activeModel } : {})
        }
        if (ctx.scope.activeTurn) {
          emitTurn(ctx.scope.activeTurn, { kind: 'status', text: '✦ Pi 已压缩会话上下文' })
          ctx.scope.activeTurn.turnEvents.onContextUsage?.(patch)
        } else {
          ctx.scope.lastTurnEvents.onEvent({ kind: 'status', text: '✦ Pi 已压缩会话上下文', ts: Date.now() })
          if (ctx.scope.compactObserver) ctx.scope.compactObserver(patch)
          else ctx.scope.lastTurnEvents.onContextUsage?.(patch)
        }
      }
      return
    }

    const state = ctx.scope.activeTurn
    if (!state || state.settled || state.settling) return

    if (eventType === 'agent_start') {
      if (state.agentEndFallbackTimer) {
        clearTimeout(state.agentEndFallbackTimer)
        state.agentEndFallbackTimer = undefined
      }
      return
    }

    if (eventType === 'message_start') {
      state.currentMessageStreamed = false
      return
    }

    if (eventType === 'message_update') {
      const ame = jsonObject(j.assistantMessageEvent)
      const subType = jsonString(ame.type)
      if (subType === 'text_delta') {
        const delta = jsonString(ame.delta)
        if (delta) {
          state.currentMessageStreamed = true
          emitTurn(state, { kind: 'text', text: delta })
        }
      }
      return
    }

    if (eventType === 'tool_execution_start') {
      const toolCallId = jsonString(j.toolCallId)
      const toolName = jsonString(j.toolName) || 'tool'
      const rawArgs = stringifyToolArgs(j.args)
      const edit = parseEditMeta(toolName, rawArgs)
      if (toolCallId) state.pendingEdits.set(toolCallId, { toolName, edit })
      emitTurn(state, toolEvent('started', toolName, { args: rawArgs.slice(0, 200), toolId: toolCallId }, edit))
      return
    }

    if (eventType === 'tool_execution_update') {
      const toolCallId = jsonString(j.toolCallId)
      if (toolCallId && state.pendingEdits.has(toolCallId)) {
        touchTurn(state)
        state.turnEvents.onTurnActivity?.()
      }
      return
    }

    if (eventType === 'tool_execution_end') {
      const toolCallId = jsonString(j.toolCallId)
      const cached = toolCallId ? state.pendingEdits.get(toolCallId) : undefined
      if (toolCallId) state.pendingEdits.delete(toolCallId)
      const toolName = jsonString(j.toolName) || cached?.toolName || 'tool'
      const edit = cached?.edit ?? null
      const isError = j.isError === true
      const preview = extractToolPreview(j.result)
      const durationMs = typeof j.durationMs === 'number' && Number.isFinite(j.durationMs) ? j.durationMs : undefined
      emitTurn(
        state,
        toolEvent(
          'result',
          toolName,
          { ok: !isError, preview, toolId: toolCallId, ...(typeof durationMs === 'number' ? { durationMs } : {}) },
          edit
        )
      )
      return
    }

    if (eventType === 'message_end') {
      const message = jsonObject(j.message)
      if (jsonString(message.role) !== 'assistant') return
      state.sawAssistantMessageEnd = true
      const msgText = extractMessageText(message.content)
      const wasStreamed = state.currentMessageStreamed
      state.currentMessageStreamed = false
      if (!wasStreamed && msgText) {
        emitTurn(state, { kind: 'text', text: msgText })
      }
      if (msgText.trim()) {
        state.delegationSegments.push(msgText)
        state.lastAssistantText = msgText
      }
      recordAssistantFailure(state, message)
      const msgModel = jsonString(message.model).trim()
      if (msgModel) ctx.scope.activeModel = msgModel

      const u = jsonObject(message.usage)
      if (Object.keys(u).length > 0) {
        const input = jsonNumber(u.input) ?? 0
        const output = jsonNumber(u.output) ?? 0
        const cacheRead = jsonNumber(u.cacheRead) ?? 0
        const cacheWrite = jsonNumber(u.cacheWrite) ?? 0
        const reasoning = jsonNumber(u.reasoning) ?? 0
        const totalRaw = jsonNumber(u.totalTokens)
        const costObj = jsonObject(u.cost)
        const costTotal = jsonNumber(costObj.total)
        const totalInput = input + cacheRead + cacheWrite
        const stepTotal = totalRaw ?? (totalInput + output)
        const usedTokens = totalInput + output

        state.usage.hasUsage = true
        state.usage.inputTokens += totalInput
        state.usage.outputTokens += output
        state.usage.cacheReadTokens += cacheRead
        state.usage.cacheWriteTokens += cacheWrite
        state.usage.reasoningTokens += reasoning
        state.usage.totalTokens += stepTotal
        if (costTotal !== undefined) {
          state.usage.hasCost = true
          state.usage.costUsd += costTotal
        }

        if (usedTokens > 0) {
          state.sawContextUsage = true
          state.turnEvents.onContextUsage?.({
            usedTokens,
            inputTokens: totalInput,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            outputTokens: output,
            ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
            ...(ctx.scope.knownContextWindow ? { maxTokens: ctx.scope.knownContextWindow, maxTokensSource: 'provider' as const } : {}),
            ...(ctx.scope.activeModel ? { model: ctx.scope.activeModel } : {})
          })
        }
      }
      return
    }

    if (eventType === 'auto_retry_start') {
      if (state.agentEndFallbackTimer) {
        clearTimeout(state.agentEndFallbackTimer)
        state.agentEndFallbackTimer = undefined
      }
      const attempt = jsonNumber(j.attempt)
      const maxAttempts = jsonNumber(j.maxAttempts)
      const suffix = attempt && maxAttempts ? ` (${attempt}/${maxAttempts})` : ''
      emitTurn(state, { kind: 'status', text: `Pi 正在自动重试${suffix}…` })
      return
    }

    if (eventType === 'auto_retry_end') {
      const finalError = jsonString(j.finalError)
      if (j.success === true) {
        if (state.turnError || state.stopRequested || state.timedOut) return
        state.attemptError = undefined
        emitTurn(state, { kind: 'status', text: 'Pi 自动重试成功，继续执行' })
      } else if (j.success === false || finalError) {
        state.turnError ||= finalError || state.attemptError || 'Pi 自动重试失败'
        emitTurn(state, { kind: 'status', text: `Pi 自动重试失败: ${state.turnError}` })
      }
      return
    }

    if (eventType === 'agent_settled') {
      ctx.scope.supportsAgentSettled = true
      if (j.aborted === true) state.turnError ||= 'Pi 回合已中止'
      void settleTurnNow(ctx, state, { queryStats: true })
      return
    }

    if (eventType === 'agent_end') {
      state.sawAgentEnd = true
      if (!state.sawAssistantMessageEnd && Array.isArray(j.messages)) {
        // 兼容只回传消息列表的版本。历史尝试的错误不能覆盖末条助手消息。
        let lastAssistant: Record<string, unknown> | undefined
        for (const rawMsg of j.messages) {
          const msg = jsonObject(rawMsg)
          if (jsonString(msg.role) !== 'assistant') continue
          lastAssistant = msg
          const msgText = extractMessageText(msg.content)
          if (msgText.trim()) {
            if (!state.currentMessageStreamed) emitTurn(state, { kind: 'text', text: msgText })
            state.delegationSegments.push(msgText)
            state.lastAssistantText = msgText
          }
        }
        if (lastAssistant) recordAssistantFailure(state, lastAssistant)
      }
      if (j.willRetry !== true && !ctx.scope.supportsAgentSettled) {
        if (state.agentEndFallbackTimer) clearTimeout(state.agentEndFallbackTimer)
        state.agentEndFallbackTimer = setTimeout(() => {
          state.agentEndFallbackTimer = undefined
          void settleTurnNow(ctx, state, { queryStats: true })
        }, AGENT_END_FALLBACK_MS)
      }
    }
  }
}
