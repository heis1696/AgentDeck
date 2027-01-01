import { isJsonObject, jsonNumber, jsonObject, jsonString, toolEvent } from '../cli-common'
import { parseEditMeta, stringifyToolArgs } from '../edit-meta'
import type { ContextUsagePatch } from '../../../shared/types'
import { handlePiExtensionUi } from './extension-ui'
import {
  clearAgentEndFallback, emitTurn, parseCompactionAfterTokens, piContextMetadata, recordAssistantFailure, recordTurnUsage, settleTurnNow, touchTurn
} from './settlement'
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
      // select/confirm/input 进提问卡，editor/未知对话自动取消，notify 族免应答（详见 extension-ui.ts）
      handlePiExtensionUi(ctx, j)
      return
    }

    const state = ctx.scope.activeTurn
    const events = state?.turnEvents ?? ctx.scope.lastTurnEvents
    if (state && (
      eventType === 'compaction_start' || eventType === 'compaction_end' ||
      eventType === 'summarization_retry_scheduled' || eventType === 'summarization_retry_attempt_start' ||
      eventType === 'summarization_retry_finished'
    )) {
      touchTurn(state)
      state.turnEvents.onTurnActivity?.()
    }

    if (eventType === 'compaction_start') {
      ctx.scope.compactionRevision++
      if (state) {
        clearAgentEndFallback(state)
        state.compactionCompleted = false
      }
      const reason = j.reason === 'overflow' ? '上下文溢出，'
        : j.reason === 'threshold' ? '达到压缩阈值，'
        : j.reason === 'manual' ? '手动触发，' : ''
      events.onEvent({ kind: 'status', text: `✦ Pi ${reason}正在压缩会话上下文…`, ts: Date.now() })
      return
    }

    if (eventType === 'compaction_end') {
      const err = jsonString(j.errorMessage) || jsonString(j.error)
      if (j.aborted === true || j.success === false || err) {
        const error = j.aborted === true ? 'Pi 上下文压缩已中止' : `Pi 上下文压缩失败${err ? `：${err}` : ''}`
        events.onEvent({ kind: 'status', text: `✦ ${error}`, ts: Date.now() })
        ctx.scope.compactObserver?.({ error })
        return
      }
      const willRetry = j.willRetry === true
      const after = parseCompactionAfterTokens(j)
      if (state) {
        // 同一次压缩的重复结束事件只发布一次补丁，避免重复计数和入账。
        if (state.compactionCompleted) return
        state.compactionCompleted = true
        if (willRetry) {
          clearAgentEndFallback(state)
          if (!state.turnError && !state.stopRequested && !state.timedOut) state.attemptError = undefined
        }
        recordTurnUsage(state, jsonObject(jsonObject(j.result).usage), true)
        state.sawContextUsage = after !== undefined
      }
      ctx.scope.compactionRevision++
      if (after) ctx.scope.lastContextTokens = after
      const patch: ContextUsagePatch = {
        compactEvent: true,
        ...(after ? { usedTokens: after } : {}),
        ...piContextMetadata(ctx.scope)
      }
      const text = willRetry ? '✦ Pi 已压缩会话上下文，正在重试…' : '✦ Pi 已压缩会话上下文'
      events.onEvent({ kind: 'status', text, ts: Date.now() })
      if (!state && ctx.scope.compactObserver) ctx.scope.compactObserver(patch)
      else events.onContextUsage?.(patch)
      return
    }

    if (eventType === 'summarization_retry_scheduled' || eventType === 'summarization_retry_attempt_start') {
      const text = eventType === 'summarization_retry_scheduled' ? '✦ Pi 正在等待重试上下文摘要…' : '✦ Pi 正在重试生成上下文摘要…'
      events.onEvent({ kind: 'status', text, ts: Date.now() })
      return
    }

    if (!state || state.settled || state.settling) return

    if (eventType === 'agent_start') {
      clearAgentEndFallback(state)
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
      if (msgModel) {
        const previousModel = ctx.scope.activeModel.split('/').at(-1)?.toLowerCase()
        const nextModel = msgModel.split('/').at(-1)?.toLowerCase()
        const provider = jsonString(message.provider).trim()
        const providerChanged = provider && provider !== ctx.scope.activeProvider
        if (ctx.scope.activeModel && (previousModel !== nextModel || providerChanged)) ctx.scope.knownContextWindow = undefined
        if (provider) ctx.scope.activeProvider = provider
        ctx.scope.activeModel = msgModel
      }

      const u = jsonObject(message.usage)
      if (Object.keys(u).length > 0) {
        const usage = recordTurnUsage(state, u)
        if (usage && usage.usedTokens > 0) {
          state.sawContextUsage = true
          ctx.scope.lastContextTokens = usage.usedTokens
          state.turnEvents.onContextUsage?.({
            ...usage,
            ...piContextMetadata(ctx.scope)
          })
        }
      }
      return
    }

    if (eventType === 'auto_retry_start') {
      clearAgentEndFallback(state)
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
