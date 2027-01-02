import { isJsonObject, jsonNumber, jsonObject, jsonString, toolEvent, type JsonObject } from '../cli-common'
import { parseEditMeta, stringifyToolArgs } from '../edit-meta'
import { extractStepUsage } from './usage'
import type { AgyTurnContext } from './types'
import { attachRawArgsCompareKey, resolveBrowserResultToolName, resolveEffectiveBrowserToolName } from '../../execution/browser-tool-redact'
import { isAgentDeckBrowserToolName } from '../../mcp-delegation-server/tool-names'

function handleSystemMessageStep(ctx: AgyTurnContext, stepIndex: number | undefined): void {
  const { bg } = ctx
  // 后台回调通知到达：逐条出队保留其余仍在跑的后台任务（同 stepIndex 的 ACTIVE/DONE 及旁路已处理的步骤均去重），并唤醒继续执行
  if (stepIndex === undefined || !bg.handledSystemSteps.has(stepIndex)) {
    if (stepIndex !== undefined) bg.handledSystemSteps.add(stepIndex)
    bg.popOldestBgTask()
  }
  if (bg.bgWaiting) bg.wakeBg('▶ 后台回调已到达，继续执行')
}

function handleAgentResponseStep(ctx: AgyTurnContext, su: JsonObject, stepIndex: number | undefined, state: string): void {
  const { bg, steps, usage, settlement } = ctx
  const delta = jsonString(su.text_delta)
  const alreadyReplayedBySideChannel = stepIndex !== undefined && steps.sideChannelTextSteps.has(stepIndex)
  if (delta && !alreadyReplayedBySideChannel) {
    // 等待期出现新发言 = 回调回合已开始：逐条出队并退出等待态
    if (bg.bgWaiting) {
      bg.popOldestBgTask()
      bg.wakeBg()
    }
    const key = stepIndex ?? steps.anonymousStepSeq--
    if (stepIndex !== undefined) steps.stdoutTextSteps.add(stepIndex)
    steps.agentStepTexts.set(key, (steps.agentStepTexts.get(key) ?? '') + delta)
    settlement.emit({ kind: 'text', text: delta })
  }
  if (settlement.settled) return
  if (state === 'DONE' && isJsonObject(su.usage)) {
    const stepUsage = extractStepUsage(su.usage)
    if (stepUsage) usage.recordStepUsage(stepIndex, stepUsage)
  }
  // 有已登记后台活动、agent_response 完成（回合文本已交付）而 result 还没来：
  // agy 留在进程内等后台回调，进入等待态续命；无后台活动时发后端收口轻量提示
  if (state === 'DONE' && !settlement.settled) {
    if (bg.bgTasks.size > 0) bg.enterBgWait()
    else ctx.config.events.onRuntimeHint?.({
      phase: 'backend_settling',
      detail: 'agy 回复已输出，等待 CLI 返回 result 与退出',
      afterReply: true,
      replyEmittedAt: Date.now()
    })
  }
}

function handleToolStep(ctx: AgyTurnContext, su: JsonObject, stepIndex: number | undefined, stepType: string, state: string): void {
  const { bg, steps, settlement, transcript } = ctx
  const info = jsonObject(su.tool_info)
  const rawParams = info.parameters ?? info.arguments
  const name = resolveEffectiveBrowserToolName(jsonString(su.tool_name) || jsonString(info.name) || 'tool', rawParams)
  const isTerminal = state === 'DONE' || state === 'ERROR' || state === 'FAILED' || state === 'CANCELED' || state === 'CANCELLED'

  // 等待期出现新工具活动 = 回调回合已开始：逐条出队并唤醒（同一行若命中后台登记模式会在下方重新登记）
  if (bg.bgWaiting && (stepIndex === undefined || !steps.startedTools.has(stepIndex))) {
    bg.popOldestBgTask()
    bg.wakeBg()
  }

  if (stepIndex === undefined || !steps.startedTools.has(stepIndex)) {
    const rawArgs = stringifyToolArgs(rawParams)
    const edit = parseEditMeta(name, rawArgs)
    if (stepIndex !== undefined) steps.startedTools.set(stepIndex, { name, edit })
    const ev = toolEvent('started', name, { args: rawArgs.slice(0, 200), toolId: stepIndex === undefined ? '' : String(stepIndex) }, edit)
    if (isAgentDeckBrowserToolName(name)) attachRawArgsCompareKey(ev, rawParams)
    settlement.emit(ev)
    if (settlement.settled) return
  }

  if (!isTerminal && stepIndex !== undefined && !steps.completedTools.has(stepIndex)) {
    const params = isJsonObject(rawParams) ? rawParams : {}
    const toolLabel = jsonString(params.toolSummary) || jsonString(params.Description) || jsonString(params.Role) || jsonString(params.CommandLine).slice(0, 100) || name
    if (!steps.openToolSteps.has(stepIndex)) {
      steps.openToolSteps.set(stepIndex, { name, label: toolLabel, startedAt: Date.now() })
    }
    transcript.scheduleHolProbe()
  }

  if (isTerminal && stepIndex !== undefined) {
    steps.openToolSteps.delete(stepIndex)
    const mappedBg = bg.bgTasksByStep.get(stepIndex)
    if (mappedBg) {
      bg.removeBgTask(mappedBg, { status: state === 'DONE' ? 'completed' : 'failed', outcome: state === 'DONE' ? 'succeeded' : 'failed' })
      if (bg.bgWaiting && bg.bgTasks.size === 0) bg.wakeBg('▶ 后台任务已完成，继续执行')
    }
  }

  if (isTerminal && (stepIndex === undefined || !steps.completedTools.has(stepIndex))) {
    if (stepIndex !== undefined) steps.completedTools.add(stepIndex)
    const prev = stepIndex !== undefined ? steps.startedTools.get(stepIndex) : undefined
    const edit = prev?.edit ?? parseEditMeta(name, stringifyToolArgs(rawParams))
    const errText = jsonString(info.error) || jsonString(su.error)
    const outText = typeof info.output === 'string' ? info.output : stringifyToolArgs(info.output)
    const ok = state === 'DONE' && !errText && info.is_error !== true
    const preview = (errText || outText).slice(0, 300)
    const durationSec = jsonNumber(su.duration_seconds)
    const resultName = resolveBrowserResultToolName(prev?.name || name, info.output ?? (errText || outText))
    settlement.emit(toolEvent(
      'result',
      resultName,
      { ok, preview, toolId: stepIndex === undefined ? '' : String(stepIndex), ...(durationSec !== undefined ? { durationMs: Math.round(durationSec * 1000) } : {}) },
      edit
    ))
    if (settlement.settled) return
    // 后台启动信号登记（agy 对这些工具会在进程内等回调完成才发 result）：
    // invoke_subagent 子代理 / schedule 定时器 / run_workflow 工作流 /
    // run_command 异步后台命令（若流式协议直接返回后台提示文案亦兼容登记）
    if (ok) {
      const params = isJsonObject(rawParams) ? rawParams : {}
      if (stepType === 'subagent') {
        bg.registerBg(stepIndex, 'subagent', jsonString(params.Role) || jsonString(params.TypeName) || name)
      } else if (name === 'schedule') {
        bg.registerBg(stepIndex, 'timer', jsonString(params.name) || jsonString(params.label) || jsonString(params.CronExpression) || jsonString(params.Prompt).slice(0, 60) || name)
      } else if (name === 'run_workflow') {
        bg.registerBg(stepIndex, 'workflow', jsonString(params.Description) || jsonString(params.name) || jsonString(params.workflow) || name)
      } else if (name === 'run_command' && /running (?:in|as a) background task|background task with task id/i.test(outText)) {
        bg.registerBg(stepIndex, 'bash', jsonString(params.toolSummary) || jsonString(params.CommandLine) || jsonString(params.command) || name)
      }
    }
    if (steps.openToolSteps.size === 0 && bg.bgTasks.size === 0) {
      transcript.holActive = false
      transcript.clearHolTimers()
    }
  }
}

function handleCheckpointStep(ctx: AgyTurnContext, stepIndex: number | undefined, state: string): void {
  const { config, settlement, steps, usage } = ctx
  const isTerminal = state === 'DONE' || state === 'ERROR' || state === 'FAILED' || state === 'CANCELED' || state === 'CANCELLED'
  if (!isTerminal) {
    if (stepIndex === undefined || !steps.startedCheckpoints.has(stepIndex)) {
      if (stepIndex !== undefined) steps.startedCheckpoints.add(stepIndex)
      settlement.emit({ kind: 'status', text: '✦ Agy 正在压缩会话上下文…' })
    }
    return
  }
  if (state !== 'DONE') return
  if (stepIndex === undefined || !steps.completedCheckpoints.has(stepIndex)) {
    if (stepIndex !== undefined) steps.completedCheckpoints.add(stepIndex)
    settlement.emit({ kind: 'status', text: '✦ Agy 已压缩会话上下文' })
    if (!settlement.settled) {
      config.events.onContextUsage?.({
        compactEvent: true,
        ...(usage.activeModel ? { model: usage.activeModel } : {})
      })
    }
  }
}

export function handleAgyStepUpdate(ctx: AgyTurnContext, j: JsonObject): void {
  const su = jsonObject(j.step_update)
  const stepIndex = jsonNumber(su.step_index)
  const stepType = jsonString(su.step_type)
  const state = jsonString(su.state).toUpperCase()

  if (stepType === 'system_message') {
    handleSystemMessageStep(ctx, stepIndex)
    return
  }

  if (stepType === 'checkpoint' || stepType === 'CHECKPOINT') {
    handleCheckpointStep(ctx, stepIndex, state)
    return
  }

  if (stepType === 'agent_response') {
    handleAgentResponseStep(ctx, su, stepIndex, state)
    return
  }

  if (stepType === 'tool' || stepType === 'tool_call' || stepType === 'subagent') {
    handleToolStep(ctx, su, stepIndex, stepType, state)
  }
}
