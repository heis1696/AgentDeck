import type { ContextUsagePatch } from '../../../shared/types'
import { isJsonObject, jsonNumber, jsonObject, jsonString, resolveBackendCwd, runCliJsonl } from '../cli-common'
import { resolveCli } from '../cli-locator'
import { anthropicContextUsage, MODEL_WINDOW_SUFFIX, modelContextWindow } from './usage'

/** Claude Code 原生压缩的硬超时：120s 无结果即干净 kill 进程并按失败回执 */
const CLAUDE_COMPACT_TIMEOUT_MS = 120_000

/**
 * 原生压缩（离线/跨连接可用）：用 `claude --resume <sessionId>` 起一次一次性进程，
 * stdin 投 `/compact [instructions]`，实时解析 compact_boundary / assistant usage / result，
 * 把上下文用量经 onContextUsage 回传。120s 硬超时干净 kill 进程。
 */
export async function runClaudeCompact(opts: {
  sessionId: string
  workdir: string
  model?: string
  connection?: { name: string; baseURL: string; apiKey: string; protocol?: 'anthropic' | 'openai' }
  instructions?: string
  taskId?: string
  onContextUsage?: (usage: ContextUsagePatch) => void
}): Promise<{ ok: boolean; error?: string; contextUsage?: ContextUsagePatch }> {
  const resolved = resolveCli('claude')
  if (!resolved) return { ok: false, error: 'PATH 上找不到 claude' }
  const sessionId = opts.sessionId?.trim()
  if (!sessionId) return { ok: false, error: '缺少可恢复的会话 ID' }
  const compactModel = opts.model?.trim() || ''
  let activeModel = compactModel
  let sawAssistantUsage = false
  let lastAssistantContext: ReturnType<typeof anthropicContextUsage> = null
  let sawResult = false
  let compacted = false
  let compactFailed = false
  let turnError: string | undefined
  let latestUsage: ContextUsagePatch | undefined
  const report = (patch: ContextUsagePatch) => {
    latestUsage = { ...(latestUsage ?? {}), ...patch }
    opts.onContextUsage?.(patch)
  }
  const runner = runCliJsonl({
    idleTimeoutMs: CLAUDE_COMPACT_TIMEOUT_MS,
    command: resolved.command,
    prefixArgs: resolved.prefixArgs,
    args: [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
      '--resume', sessionId,
      ...(compactModel ? ['--model', compactModel] : [])
    ],
    cwd: resolveBackendCwd(opts.workdir),
    stdin: opts.instructions?.trim() ? `/compact ${opts.instructions.trim()}` : '/compact',
    taskId: opts.taskId,
    ...(opts.connection
      ? { env: { ANTHROPIC_BASE_URL: opts.connection.baseURL, ANTHROPIC_AUTH_TOKEN: opts.connection.apiKey } }
      : {}),
    onLine: (obj) => {
      if (!isJsonObject(obj)) return
      const j = obj
      if (j.type === 'system' && j.subtype === 'compact_boundary') {
        compacted = true
        report({ compactEvent: true, ...(activeModel ? { model: activeModel } : {}) })
        return
      }
      if (j.type === 'system' && j.subtype === 'status') {
        if (jsonString(j.compact_result).trim().toLowerCase() === 'failed') {
          compactFailed = true
          const err = jsonString(j.compact_error).trim()
          if (err) turnError = err
        }
        return
      }
      if (j.type === 'assistant') {
        if (j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
        const message = jsonObject(j.message)
        const msgModel = jsonString(message.model).trim()
        if (msgModel && !(MODEL_WINDOW_SUFFIX.test(activeModel) && msgModel.replace(MODEL_WINDOW_SUFFIX, '').toLowerCase() === activeModel.replace(MODEL_WINDOW_SUFFIX, '').toLowerCase())) {
          activeModel = msgModel
        }
        const usage = anthropicContextUsage(message.usage)
        if (usage) {
          sawAssistantUsage = true
          lastAssistantContext = usage
          report({ ...usage, ...(activeModel ? { model: activeModel } : {}) })
        }
        return
      }
      if (j.type === 'result') {
        sawResult = true
        const rawUsage = jsonObject(j.usage)
        const compactNumTurns = jsonNumber(j.num_turns)
        if (sawAssistantUsage && lastAssistantContext && lastAssistantContext.outputTokens === 0) {
          const resultOutput = jsonNumber(rawUsage.output_tokens)
          if (resultOutput !== undefined && resultOutput > 0) {
            report({
              inputTokens: lastAssistantContext.inputTokens,
              cacheReadTokens: lastAssistantContext.cacheReadTokens,
              cacheWriteTokens: lastAssistantContext.cacheWriteTokens,
              outputTokens: resultOutput,
              usedTokens: lastAssistantContext.inputTokens + resultOutput,
              ...(activeModel ? { model: activeModel } : {})
            })
          }
        }
        const window = modelContextWindow(j.modelUsage, activeModel)
        if (window) {
          if (!activeModel && window.model) activeModel = window.model
          report({ maxTokens: window.maxTokens, maxTokensSource: 'provider', ...(window.model ? { model: window.model } : {}) })
        }
        if (!sawAssistantUsage && (compactNumTurns === undefined || compactNumTurns <= 1)) {
          const fallback = anthropicContextUsage(j.usage)
          if (fallback) report({ ...fallback, aggregateFallback: true, ...(activeModel ? { model: activeModel } : {}) })
        }
        if (j.is_error && !turnError) turnError = jsonString(j.result).trim() || 'claude /compact 失败'
      }
    }
  })
  let timedOut = false
  const hardTimer = setTimeout(() => {
    timedOut = true
    void runner.kill().catch(() => {})
  }, CLAUDE_COMPACT_TIMEOUT_MS)
  try {
    const exitInfo = await runner.exited
    if (timedOut || exitInfo.timedOut) return { ok: false, error: '上下文压缩超时（120s 未完成）' }
    const effectiveError = turnError || (compactFailed ? 'claude 压缩失败' : undefined)
    if (exitInfo.code !== 0) {
      return {
        ok: false,
        error: effectiveError || `claude 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
      }
    }
    if (effectiveError) return { ok: false, error: effectiveError }
    if (!compacted) {
      return {
        ok: false,
        error: sawResult || latestUsage
          ? 'claude 未返回压缩边界（compact_boundary），压缩可能未执行'
          : 'claude 未返回压缩结果'
      }
    }
    return { ok: true, ...(latestUsage ? { contextUsage: latestUsage } : {}) }
  } finally {
    clearTimeout(hardTimer)
    void runner.kill().catch(() => {})
  }
}
