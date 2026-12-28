// 统一动作收件箱的两端：Prompt 模式非派单标记的收编，以及 ask_user 停靠时的丢弃。
import { findUnmatchedConsultOpens, findUnmatchedInvestigateOpens, parseConsultsMerged, parseInvestigatesMerged, stripInvestigates, unmatchedConsultOpenReason, unmatchedInvestigateOpenReason } from '../../delegate'
import type { RunFeedbackState } from '../../execution/feedback-store'
import type { PromptActionPorts } from './ports'
import type { TurnFrame, TurnState } from './turn-state'

export function absorbPromptActions(
  ports: PromptActionPorts,
  frame: TurnFrame,
  state: TurnState,
  scanTexts: readonly string[],
  currentFinal: string
): { finalText: string; scanTexts: string[] } {
  const { taskId, claim, expected, runState, isMcp, canInvestigate, canConsult } = frame
  let nextFinal = currentFinal
  let nextScan = [...scanTexts]
  if (ports.hasInvestigate() && !canInvestigate) {
    // 办公室会话的非会议回合（咨询应答/自由追问）：标记只剥离展示、不发起调查并具名留痕
    if (isMcp) {
      ports.mcpServer.drainInvestigates(taskId, claim.runId)
    } else {
      const dropped = nextScan.flatMap((text) => parseInvestigatesMerged(text)).length
      if (dropped) {
        ports.note(taskId, `⚠ 办公室会话只在会议发言回合受理只读调查；本回合是咨询应答，已忽略 ${dropped} 个调查标记`, expected)
        nextFinal = stripInvestigates(nextFinal)
        nextScan = nextScan.map((text) => stripInvestigates(text))
      }
    }
  } else if (canInvestigate) {
    if (isMcp) {
      if (runState.actions.investigates.length === 0 && nextScan.some((text) => /<investigate\b/i.test(text))) {
        const litKey = nextScan.join('\u0000')
        if (!state.notedMcpInvestigateLiterals.has(litKey)) {
          state.notedMcpInvestigateLiterals.add(litKey)
          ports.note(taskId, '⚠ 检测到正文中的 <investigate> 文本：当前后端使用 MCP 通道，只读调查请调用 agentdeck_investigate 工具，未自动派发调查', expected)
        }
      }
    } else {
      for (const broken of nextScan.flatMap((text) => findUnmatchedInvestigateOpens(text))) {
        const key = `${broken.to}\n${broken.excerpt}`
        if (state.notedBrokenInvestigates.has(key)) continue
        state.notedBrokenInvestigates.add(key)
        ports.note(taskId, `⚠ ${unmatchedInvestigateOpenReason(broken)}`, expected)
      }
      for (const call of parseInvestigatesMerged(...nextScan)) {
        const key = `${call.to}\n${call.prompt}`
        if (state.seenInvestigates.has(key)) continue
        state.seenInvestigates.add(key)
        runState.actions.investigates.push(call)
      }
    }
  }
  if (canConsult && !isMcp) {
    for (const broken of nextScan.flatMap((text) => findUnmatchedConsultOpens(text))) {
      const key = `${broken.to}\n${broken.excerpt}`
      if (state.notedBrokenConsults.has(key)) continue
      state.notedBrokenConsults.add(key)
      ports.note(taskId, `⚠ ${unmatchedConsultOpenReason(broken)}`, expected)
    }
    for (const call of parseConsultsMerged(...nextScan)) {
      const key = `${call.to}\n${call.consultId ?? ''}\n${call.prompt}`
      if (state.seenConsults.has(key)) continue
      state.seenConsults.add(key)
      runState.actions.consults.push(call)
    }
  }
  return { finalText: nextFinal, scanTexts: nextScan }
}

export function dropDeferredActionsForAskUser(runState: RunFeedbackState): string[] {
  const dropped: string[] = []
  if (runState.actions.investigates.length > 0) {
    dropped.push(`只读调查(${runState.actions.investigates.length})`)
    runState.actions.investigates = []
  }
  if (runState.actions.borrows.length > 0) {
    dropped.push(`编外借调(${runState.actions.borrows.length})`)
    runState.actions.borrows = []
  }
  if (runState.actions.consults.length > 0) {
    dropped.push(`专项咨询(${runState.actions.consults.length})`)
    runState.actions.consults = []
  }
  if (runState.actions.councils.length > 0) {
    dropped.push(`脑内会议(${runState.actions.councils.length})`)
    runState.actions.councils = []
  }
  if (runState.actions.handoff) {
    dropped.push('阶段接力')
    runState.actions.handoff = null
  }
  if (runState.actions.relayConclusion) {
    dropped.push('收官申报')
    runState.actions.relayConclusion = null
  }
  return dropped
}
