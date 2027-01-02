import type { BackendSessionEvents } from '../types'
import { isJsonObject, jsonString, toolEvent } from '../cli-common'
import { parseEditMeta, stringifyToolArgs } from '../edit-meta'
import { attachRawArgsCompareKey, resolveBrowserResultToolName, resolveEffectiveBrowserToolName } from '../../execution/browser-tool-redact'
import { isAgentDeckBrowserToolName } from '../../mcp-delegation-server/tool-names'
import {
  agyHolPollMs,
  agyHolProbeDelayMs,
  parseAgyBackgroundTaskFromContent,
  parseAgySystemMessageBgSignal,
  readAgyTranscriptRecordsAfter
} from '../agy-transcript'
import type { AgyBgState, AgySettlementState, AgyStepState, AgyTranscriptState, AgyUsageState } from './types'

export function createAgyTranscriptState(
  events: BackendSessionEvents,
  usage: AgyUsageState,
  steps: AgyStepState,
  settlement: AgySettlementState,
  bg: AgyBgState
): AgyTranscriptState {
  const boundTranscriptCalls = new Map<
    number,
    { name: string; rawArgs: string; label: string; killTaskId?: string; plannerStep?: number } | undefined
  >()

  function bindTranscriptCall(stepIndex: number) {
    if (boundTranscriptCalls.has(stepIndex)) return boundTranscriptCalls.get(stepIndex)
    const head = state.pendingTranscriptToolCalls[0]
    if (!head || (head.plannerStep !== undefined && stepIndex <= head.plannerStep)) return undefined
    const claimed = state.pendingTranscriptToolCalls.shift()
    boundTranscriptCalls.set(stepIndex, claimed)
    return claimed
  }

  const state: AgyTranscriptState = {
    holProbeTimer: undefined,
    holPollTimer: undefined,
    holActive: false,
    transcriptCache: undefined,
    transcriptCursorStep: settlement.baseMaxStepIndex,
    pendingTranscriptToolCalls: [],
    clearHolTimers: () => {
      if (state.holProbeTimer) { clearTimeout(state.holProbeTimer); state.holProbeTimer = undefined }
      if (state.holPollTimer) { clearInterval(state.holPollTimer); state.holPollTimer = undefined }
    },
    startHolPolling: () => {
      if (state.holPollTimer || settlement.settled) return
      if (state.holProbeTimer) { clearTimeout(state.holProbeTimer); state.holProbeTimer = undefined }
      state.holPollTimer = setInterval(() => {
        if (settlement.settled) { state.clearHolTimers(); return }
        state.pollTranscript(false)
      }, agyHolPollMs())
    },
    scheduleHolProbe: () => {
      if (settlement.settled || state.holActive || steps.openToolSteps.size === 0) return
      if (state.holProbeTimer) clearTimeout(state.holProbeTimer)
      state.holProbeTimer = setTimeout(() => {
        state.holProbeTimer = undefined
        if (settlement.settled || state.holActive || steps.openToolSteps.size === 0) return
        state.pollTranscript(false)
        if (!settlement.settled && !state.holActive && steps.openToolSteps.size > 0) state.scheduleHolProbe()
      }, agyHolProbeDelayMs())
    },
    pollTranscript: (recheckOnly: boolean) => {
      if (settlement.settled || !settlement.sessionId) return
      bg.refreshBgLogActivity()
      const minOpenStep = steps.openToolSteps.size > 0 ? Math.min(...steps.openToolSteps.keys()) : undefined
      if (!state.holActive && minOpenStep === undefined) return
      // 仅首次由未归还工具触发探测时，把游标前进到该阻塞 step 之前，确保不重扫此前已走过 stdout 的步骤
      if (!state.holActive && minOpenStep !== undefined && state.transcriptCursorStep < minOpenStep - 1) {
        state.transcriptCursorStep = minOpenStep - 1
      }
      const { records, changed, nextCache } = readAgyTranscriptRecordsAfter(settlement.sessionId, settlement.baseMaxStepIndex, state.transcriptCache)
      state.transcriptCache = nextCache
      if (!records.length) return
      if (!changed && !recheckOnly && state.holActive) return

      const fresh = records.filter((r) => r.stepIndex > state.transcriptCursorStep)
      if (!fresh.length) return

      // 判定是否真正处于队头阻塞：
      // 1) 未归还工具本身在 transcript 中已是 RUNNING 后台任务；或
      // 2) transcript 中已出现 stepIndex > minOpenStep 的后续步骤（明证 stdout 被卡在 minOpenStep）。
      if (!state.holActive) {
        const hasBgBlocker = fresh.some((r) =>
          r.type === 'GENERIC' && r.status === 'RUNNING' && !!parseAgyBackgroundTaskFromContent(r.content, settlement.sessionId)
        )
        const hasStepsBeyondBlocker = minOpenStep !== undefined && fresh.some((r) => r.stepIndex > minOpenStep)
        if (!hasBgBlocker && !hasStepsBeyondBlocker) return
        state.holActive = true
        state.startHolPolling()
      }

      let sawNewProgress = false
      for (const r of fresh) {
        if (settlement.settled) return
        if (r.type === 'CHECKPOINT') {
          if (r.status === 'DONE') {
            state.transcriptCursorStep = Math.max(state.transcriptCursorStep, r.stepIndex)
            if (!steps.completedCheckpoints.has(r.stepIndex)) {
              sawNewProgress = true
              steps.completedCheckpoints.add(r.stepIndex)
              settlement.emit({ kind: 'status', text: '✦ Agy 已压缩会话上下文' })
              events.onContextUsage?.({
                compactEvent: true,
                ...(usage.activeModel ? { model: usage.activeModel } : {})
              })
            }
            continue
          }
          const isTerminal = r.status === 'ERROR' || r.status === 'FAILED' || r.status === 'CANCELED' || r.status === 'CANCELLED'
          if (!isTerminal) {
            if (!steps.startedCheckpoints.has(r.stepIndex)) {
              sawNewProgress = true
              steps.startedCheckpoints.add(r.stepIndex)
              settlement.emit({ kind: 'status', text: '✦ Agy 正在压缩会话上下文…' })
            }
            if (!fresh.some((next) => next.stepIndex > r.stepIndex)) break
          }
          state.transcriptCursorStep = Math.max(state.transcriptCursorStep, r.stepIndex)
          continue
        }
        state.transcriptCursorStep = Math.max(state.transcriptCursorStep, r.stepIndex)

        if (r.type === 'GENERIC') {
          // 队列消费与事件去重解耦：无论 stdout 是否已先发出 started/openMeta/completed，
          // 每个 PLANNER_RESPONSE 之后的 GENERIC 工具步骤按 stepIndex 精确消费且仅消费一次对应占位。
          const queuedCall = bindTranscriptCall(r.stepIndex)

          if (r.status === 'RUNNING') {
            const parsedBg = parseAgyBackgroundTaskFromContent(r.content, settlement.sessionId)
            if (!parsedBg) continue
            if (steps.completedTools.has(r.stepIndex)) continue
            sawNewProgress = true
            const openMeta = steps.openToolSteps.get(r.stepIndex)
            const rawArgs = queuedCall?.rawArgs ?? ''
            const toolName = resolveEffectiveBrowserToolName(openMeta?.name || queuedCall?.name || 'run_command', rawArgs)
            const label = isAgentDeckBrowserToolName(toolName)
              ? toolName
              : (openMeta?.label || queuedCall?.label || parsedBg.labelHint || toolName)
            if (!steps.startedTools.has(r.stepIndex)) {
              const edit = parseEditMeta(toolName, rawArgs)
              steps.startedTools.set(r.stepIndex, { name: toolName, edit })
              const startEv = toolEvent('started', toolName, { args: rawArgs.slice(0, 200), toolId: String(r.stepIndex) }, edit)
              if (isAgentDeckBrowserToolName(toolName)) attachRawArgsCompareKey(startEv, rawArgs)
              settlement.emit(startEv)
            }
            bg.registerBg(r.stepIndex, 'bash', label, {
              taskId: parsedBg.taskId,
              startedAt: r.createdAtMs ?? openMeta?.startedAt,
              logPath: parsedBg.logPath
            })
            if (bg.bgWaiting) {
              bg.bgWaitController?.noteProgress(`agy:reg:${parsedBg.taskId}:${r.stepIndex}`, 'target-status', parsedBg.taskId)
              events.onBackgroundWait?.(bg.bgSnapshot())
            }
            continue
          }

          if (r.status === 'DONE' || r.status === 'ERROR' || r.status === 'FAILED') {
            if (!steps.completedTools.has(r.stepIndex)) {
              sawNewProgress = true
              const prev = steps.startedTools.get(r.stepIndex)
              const rawArgs = queuedCall?.rawArgs ?? ''
              const toolName = resolveBrowserResultToolName(
                resolveEffectiveBrowserToolName(prev?.name || queuedCall?.name || 'tool', rawArgs),
                r.content
              )
              const edit = prev?.edit ?? parseEditMeta(toolName, rawArgs)
              if (!steps.startedTools.has(r.stepIndex)) {
                steps.startedTools.set(r.stepIndex, { name: toolName, edit })
                const startEv = toolEvent('started', toolName, { args: rawArgs.slice(0, 200), toolId: String(r.stepIndex) }, edit)
                if (isAgentDeckBrowserToolName(toolName)) attachRawArgsCompareKey(startEv, rawArgs)
                settlement.emit(startEv)
              }
              steps.completedTools.add(r.stepIndex)
              steps.openToolSteps.delete(r.stepIndex)
              const ok = r.status === 'DONE' && (r.exitCode === undefined || r.exitCode === 0)
              settlement.emit(toolEvent('result', toolName, { ok, preview: r.content.slice(0, 300), toolId: String(r.stepIndex) }, edit))
              const mappedBg = bg.bgTasksByStep.get(r.stepIndex)
              if (mappedBg) {
                bg.removeBgTask(mappedBg, { status: ok ? 'completed' : 'failed', outcome: ok ? 'succeeded' : 'failed' })
              }
              if (queuedCall?.killTaskId) bg.removeBgTask(queuedCall.killTaskId, { status: 'cancelled', outcome: 'failed' })
            }
            continue
          }
          continue
        }

        if (r.type === 'SYSTEM_MESSAGE') {
          if (bg.handledSystemSteps.has(r.stepIndex)) continue
          bg.handledSystemSteps.add(r.stepIndex)
          const sig = parseAgySystemMessageBgSignal(r.content)
          if (!sig || sig.kind === 'restart_notice') continue
          sawNewProgress = true
          if (sig.kind === 'still_running' && sig.taskId) {
            const rec = bg.bgTasks.get(sig.taskId)
            if (rec) {
              rec.lastActivityAt = Date.now()
              if (bg.bgWaiting) {
                bg.bgWaitController?.noteProgress(`agy:still:${sig.taskId}:${r.stepIndex}`, 'target-status', sig.taskId)
                events.onBackgroundWait?.(bg.bgSnapshot())
              }
            }
          } else if (sig.kind === 'finished') {
            if (sig.taskId && bg.bgTasks.has(sig.taskId)) {
              const content = r.content ?? ''
              const explicitSucceeded = /\bexited with code 0\b/i.test(content)
              const explicitFailed = /\bexited with code [1-9]\d*\b|\b(?:failed|was cancelled|terminated)\b/i.test(content)
              bg.removeBgTask(
                sig.taskId,
                explicitSucceeded
                  ? { status: 'completed', outcome: 'succeeded' }
                  : explicitFailed
                    ? { status: 'failed', outcome: 'failed' }
                    : undefined
              )
            } else if (!sig.taskId) bg.popOldestBgTask()
            if (bg.bgWaiting) bg.wakeBg('▶ 后台回调已到达，继续执行')
          }
          continue
        }

        if (r.type === 'PLANNER_RESPONSE' && r.status === 'DONE') {
          sawNewProgress = true
          const recordModel = r.model?.trim()
          if (recordModel) usage.activeModel = recordModel
          if (r.usage) usage.recordStepUsage(r.stepIndex, r.usage)
          if (r.toolCalls.length > 0) {
            if (bg.bgWaiting) bg.wakeBg()
            for (const tc of r.toolCalls) {
              const rawArgs = stringifyToolArgs(tc.args)
              const effectiveName = resolveEffectiveBrowserToolName(tc.name || 'tool', tc.args)
              const params = isJsonObject(tc.args) ? tc.args : {}
              const label = isAgentDeckBrowserToolName(effectiveName)
                ? effectiveName
                : (jsonString(params.toolSummary) || jsonString(params.Description) || jsonString(params.Role) || jsonString(params.CommandLine).slice(0, 100) || effectiveName)
              const killTaskId = effectiveName === 'manage_task' && jsonString(params.Action).toLowerCase() === 'kill'
                ? jsonString(params.TaskId).trim() || undefined
                : undefined
              state.pendingTranscriptToolCalls.push({ name: effectiveName, rawArgs, label, plannerStep: r.stepIndex, ...(killTaskId ? { killTaskId } : {}) })
            }
          }
          if (r.content.trim() && !steps.stdoutTextSteps.has(r.stepIndex) && !steps.sideChannelTextSteps.has(r.stepIndex)) {
            if (bg.bgWaiting) bg.wakeBg()
            steps.sideChannelTextSteps.add(r.stepIndex)
            steps.agentStepTexts.set(r.stepIndex, r.content)
            settlement.emit({ kind: 'text', text: r.content })
          }
        }
      }

      if (sawNewProgress && !settlement.settled) {
        events.onTurnActivity?.('transcript')
        settlement.runner?.touchIdle()
      }

      // 若最新一条有效记录是无新 toolCalls 的 PLANNER_RESPONSE DONE 且仍挂着未结束后台任务：
      // 模型本体已交付文本并等待后台（或已被旧孤儿后台拖死）→ 立即进入等待态拉起横幅与逃生舱
      const latestEffective = [...records].reverse().find((r) => r.type !== 'CHECKPOINT')
      if (
        !settlement.settled &&
        bg.bgTasks.size > 0 &&
        latestEffective &&
        latestEffective.type === 'PLANNER_RESPONSE' &&
        latestEffective.status === 'DONE' &&
        latestEffective.toolCalls.length === 0
      ) {
        bg.enterBgWait()
      }
    }
  }
  return state
}
