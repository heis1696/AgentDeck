import { isJsonObject, jsonNumber, jsonObject, jsonString, toolEvent, type JsonObject } from '../cli-common'
import { parseEditMeta, stringifyToolArgs } from '../edit-meta'
import { bgDrainGraceMs } from '../background-tasks'
import { anthropicContextUsage, MODEL_WINDOW_SUFFIX, modelContextWindow } from './usage'
import { handleClaudeSystemEvent } from './events-system'
import type { ClaudeTurnContext } from './types'
import { attachRawArgsCompareKey, resolveBrowserResultToolName, resolveEffectiveBrowserToolName } from '../../execution/browser-tool-redact'
import { isAgentDeckBrowserToolName } from '../../mcp-delegation-server/tool-names'

const MAX_PENDING_TOOL_NAMES = 1_000

function rememberPendingToolName(pendingToolNames: Map<string, string>, toolUseId: string, name: string): void {
  if (!toolUseId || !name) return
  if (pendingToolNames.has(toolUseId)) pendingToolNames.delete(toolUseId)
  pendingToolNames.set(toolUseId, name)
  while (pendingToolNames.size > MAX_PENDING_TOOL_NAMES) {
    const oldest = pendingToolNames.keys().next().value
    if (oldest === undefined) break
    pendingToolNames.delete(oldest)
  }
}

function handleAssistantEvent(ctx: ClaudeTurnContext, j: JsonObject, pendingToolNames: Map<string, string>): void {
  const { bg, settlement, usage, config, pendingEdits } = ctx
  // 子代理内部发言（parent_tool_use_id 指向主会话工具调用）不进主时间线/委派文本，
  // 其 usage 也属于子代理自身的请求，不能计入当前主会话上下文占用
  if (j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
  const message = jsonObject(j.message)
  const msgModel = jsonString(message.model).trim()
  // <synthetic> 是 CLI 本地合成帧的占位名，不代表活跃模型
  if (msgModel && msgModel !== '<synthetic>' && !(MODEL_WINDOW_SUFFIX.test(usage.activeModel) && msgModel.replace(MODEL_WINDOW_SUFFIX, '').toLowerCase() === usage.activeModel.replace(MODEL_WINDOW_SUFFIX, '').toLowerCase())) {
    // init 已报带窗口后缀的模型名（如 deepseek-flash[1m]）而 assistant 帧只报裸基名（deepseek-flash）时
    // 保留更具体的 activeModel，避免擦掉后缀导致 result.modelUsage 精确匹配失败；真正换了基名才更新
    usage.activeModel = msgModel
  }
  const contextUsage = anthropicContextUsage(message.usage)
  if (contextUsage) {
    usage.sawAssistantUsage = true
    usage.lastAssistantContext = contextUsage
    usage.segmentStepIds.add(jsonString(message.id) || `frame-${usage.segmentStepIds.size}`)
    config.events.onContextUsage?.({ ...contextUsage, ...(usage.activeModel ? { model: usage.activeModel } : {}) })
  }
  if (!Array.isArray(message.content)) return
  bg.clearDrainTimer()
  // 排水窗交权后未收到 init/task_notification 而直接迎来主助手发言：
  // 必须对称退出后台等待态，恢复 CLI 进程与宿主回合看门狗预算，杜绝永久冻结
  if (bg.bgWaiting && bg.bgTasks.size === 0) {
    settlement.emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })
    bg.exitBgWait('settled')
  }
  for (const value of message.content as unknown[]) {
    const part = jsonObject(value)
    if (part.type === 'text' && part.text) {
      settlement.emit({ kind: 'text', text: jsonString(part.text) })
      settlement.pushDelegation(jsonString(part.text))
    } else if (part.type === 'tool_use') {
      const name = resolveEffectiveBrowserToolName(jsonString(part.name), part.input)
      // 编辑元数据用**未截断**的原始入参算；args 字段仍只给 200 字预览
      const rawArgs = stringifyToolArgs(part.input)
      const edit = parseEditMeta(name, rawArgs)
      const toolUseId = jsonString(part.id)
      if (edit && toolUseId) pendingEdits.set(toolUseId, edit)
      if (toolUseId && name) rememberPendingToolName(pendingToolNames, toolUseId, name)
      let toolArgs = ''
      try {
        toolArgs = JSON.stringify(part.input).slice(0, 200)
      } catch {}
      const ev = toolEvent('started', name, { args: toolArgs, toolId: toolUseId }, edit)
      if (isAgentDeckBrowserToolName(name)) attachRawArgsCompareKey(ev, part.input)
      settlement.emit(ev)
    }
  }
}

function handleUserEvent(ctx: ClaudeTurnContext, j: JsonObject, pendingToolNames: Map<string, string>): void {
  const { bg, settlement, pendingEdits } = ctx
  if (j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
  bg.clearDrainTimer()
  if (bg.bgWaiting && bg.bgTasks.size === 0) {
    settlement.emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })
    bg.exitBgWait('settled')
  }
  for (const value of jsonObject(j.message).content as unknown[]) {
    const part = jsonObject(value)
    if (part.type === 'tool_result') {
      const fullContent = typeof part.content === 'string'
        ? part.content
        : Array.isArray(part.content)
          ? part.content.map(jsonObject).filter((content) => content.type === 'text').map((content) => jsonString(content.text)).join('\n')
          : ''
      const preview = fullContent.slice(0, 300)
      const toolUseId = jsonString(part.tool_use_id)
      const edit = toolUseId ? pendingEdits.get(toolUseId) ?? null : null
      if (toolUseId) pendingEdits.delete(toolUseId)
      const toolName = resolveBrowserResultToolName(
        toolUseId ? pendingToolNames.get(toolUseId) ?? '' : '',
        part.content ?? fullContent
      )
      settlement.emit(toolEvent('result', toolName, { ok: !part.is_error, preview, toolId: toolUseId }, edit))
    }
  }
}

function handleResultEvent(ctx: ClaudeTurnContext, j: JsonObject): void {
  const { bg, settlement, usage, config } = ctx
  // 注意：后台任务场景进程会吐出多段 result（首段如 "STARTED"，末段才是真实交付），
  // 这里只落账不收口；收口时机由下方三分支决定。
  const response = jsonString(j.result)
  usage.resultCount++
  usage.latestResult = { response, ok: !j.is_error, error: j.is_error ? response : undefined }
  usage.latestCostUsd = jsonNumber(j.total_cost_usd) ?? usage.latestCostUsd
  usage.latestNumTurns = jsonNumber(j.num_turns) ?? usage.latestNumTurns
  usage.latestDurationMs = jsonNumber(j.duration_ms) ?? usage.latestDurationMs
  usage.latestModelUsage = j.modelUsage
  const rawUsage = jsonObject(j.usage)
  if (Object.keys(rawUsage).length) {
    usage.latestUsageRaw = rawUsage
    usage.tokenSums.input += jsonNumber(rawUsage.input_tokens) ?? 0
    usage.tokenSums.output += jsonNumber(rawUsage.output_tokens) ?? 0
    usage.tokenSums.cacheRead += jsonNumber(rawUsage.cache_read_input_tokens) ?? 0
    usage.tokenSums.cacheCreation += jsonNumber(rawUsage.cache_creation_input_tokens) ?? 0
  }
  settlement.pushDelegation(response)
  usage.usagePending = true
  // Claude 2.1.357 缺陷：assistant 帧 output_tokens 恒为 0，真实输出只在 result.usage 出现 →
  // 仅当本段确为单步（num_turns ≤1、只有一个主会话请求、其间无压缩）时回填终值快照；
  // 多步的 result.usage.output_tokens 是跨步求和，加到末步输入上会虚高。
  // 老版本 CLI assistant output 非零时不重复补发。
  const numTurns = jsonNumber(j.num_turns)
  const withinOneTurn = !usage.segmentCompacted && (numTurns === undefined || numTurns <= 1)
  const lastAssistant = usage.lastAssistantContext
  if (withinOneTurn && usage.segmentStepIds.size === 1 && lastAssistant && lastAssistant.outputTokens === 0) {
    const resultOutput = jsonNumber(rawUsage.output_tokens)
    if (resultOutput !== undefined && resultOutput > 0) {
      const thinking = jsonNumber(jsonObject(rawUsage.output_tokens_details).thinking_tokens)
      config.events.onContextUsage?.({
        inputTokens: lastAssistant.inputTokens,
        cacheReadTokens: lastAssistant.cacheReadTokens,
        cacheWriteTokens: lastAssistant.cacheWriteTokens,
        outputTokens: resultOutput,
        usedTokens: lastAssistant.inputTokens + resultOutput,
        ...(thinking !== undefined && thinking > 0 ? { reasoningTokens: thinking } : {}),
        ...(usage.activeModel ? { model: usage.activeModel } : {})
      })
    }
  }
  // 上下文窗口：result.modelUsage 是 provider 直报的真实上限（优先命中活跃模型，含去后缀基名匹配）；
  // 若本回合没收到主会话 assistant usage，用 result.usage 兜底补发一次占用快照
  // ——多步回合的 result.usage 是跨步求和（约 N 倍虚高），仅在单步（或缺失 num_turns）时兜底。
  const providerWindow = modelContextWindow(j.modelUsage, usage.activeModel)
  if (providerWindow) {
    config.events.onContextUsage?.({
      maxTokens: providerWindow.maxTokens,
      maxTokensSource: 'provider',
      ...(providerWindow.model ? { model: providerWindow.model } : {})
    })
  }
  if (!usage.sawAssistantUsage && withinOneTurn) {
    const fallbackUsage = anthropicContextUsage(rawUsage)
    if (fallbackUsage) {
      config.events.onContextUsage?.({ ...fallbackUsage, aggregateFallback: true, ...(usage.activeModel ? { model: usage.activeModel } : {}) })
    }
  }
  // 后台回调会产生下一段 result：快照与步数不跨段沿用
  usage.lastAssistantContext = undefined
  usage.segmentStepIds.clear()
  usage.segmentCompacted = false
  if (!bg.sawBackgroundTask && bg.bgTasks.size === 0) {
    // 普通无后台任务回合：与旧行为逐字段一致，0ms 立即收尾
    settlement.emitUsageAndFinal()
    settlement.finish(!j.is_error, response, j.is_error ? response : undefined)
  } else if (bg.bgTasks.size > 0) {
    // 仍有活跃后台任务：进入等待态（心跳续命 + 兜底定时器），等回调回合最终 result
    bg.enterBgWait()
  } else {
    // 观测过后台任务且台账已清空：
    // - resultCount===1 可能是「快速后台任务在首 result 前已完成、Claude 即将发回调 LLM 请求」的竞态，
    //   默认给 45s 宽限（一旦 init/assistant 到达立即取消；若无回调，真实进程在 <100ms 内退出并经 runner.exited 收口）；
    // - resultCount>1 或测试显式覆写 AGENTDECK_BG_DRAIN_GRACE_MS 时走短宽限兜底。
    config.events.onRuntimeHint?.({
      phase: 'backend_settling',
      detail: 'claude 回复已输出，等待回调宽限窗或进程退出',
      afterReply: true,
      replyEmittedAt: Date.now()
    })
    bg.armDrainGrace(usage.resultCount === 1 && !process.env.AGENTDECK_BG_DRAIN_GRACE_MS ? Math.max(bgDrainGraceMs(), 45_000) : bgDrainGraceMs())
  }
}

export function createClaudeLineHandler(ctx: ClaudeTurnContext): (obj: unknown) => void {
  /** tool_result 缺失工具名：started 时按 tool_use id 有界记录，result 时只读查询（重复投递仍命中） */
  const pendingToolNames = new Map<string, string>()
  return (obj: unknown) => {
    if (!isJsonObject(obj)) return
    const j = obj
    ctx.config.events.onTurnActivity?.() // 进程有真实协议行输出属有归属回合活动（attributed-message）
    if (j.type === 'system') handleClaudeSystemEvent(ctx, j)
    else if (j.type === 'assistant') handleAssistantEvent(ctx, j, pendingToolNames)
    else if (j.type === 'user' && Array.isArray(jsonObject(j.message).content)) handleUserEvent(ctx, j, pendingToolNames)
    else if (j.type === 'result') handleResultEvent(ctx, j)
  }
}
