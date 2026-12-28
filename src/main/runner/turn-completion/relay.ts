// 回合收尾时的阶段接力与接力收官申报。
import { normalizeRelayConclusion } from '../../../shared/family'
import type { Task } from '../../../shared/types'
import { parseContinueMerged, stripContinue } from '../../delegate'
import { runCondition, type RunClaim } from '../../execution/identity'
import { findHandoffSuccessor, isContinuousRelayTask, repeatsHandoffPhase } from '../../handoff'
import { parseRelayConclusionMerged, relayConclusionTimelineText, stripRelayConclusion } from '../../relay-conclusion'
import type { TaskExpectation } from '../../store'
import type { HandoffOutcome, HandoffPorts, RelayConclusionPorts } from './ports'

/**
 * 阶段接力：回合文本里有 <continue>（或 MCP 模式调用了 agentdeck_handoff_phase）时在同一 Issue 创建后继执行（新会话硬切）。
 * 护栏：委派子任务不参与（生命周期归委派循环）；同 issue handoff 任务 ≥ 8 拒绝；
 * 剥掉标记防止外漏，并在结果末尾留指向。
 * 返回 handedOff：本回合是否以接力收场（true = 同回合残留的收官申报必须让位给接力）；
 * attempted：提出了接力但没有生效，持续施工据此不再追加核对。
 */
export function handleContinue(ports: HandoffPorts, taskId: string, task: Task, scanTexts: string[], finalText: string, claim?: RunClaim, relayRequested = false): HandoffOutcome {
  const issueId = task.issueId
  if (task.parentTaskId || !issueId) return { text: finalText, handedOff: false }
  // The caller normally passes the claim captured before the turn started.
  // Standalone harnesses may call this with the record they just read; that
  // record is the observation, never a freshly re-read newer Run.
  const expected: TaskExpectation = claim
    ? runCondition(claim)
    : { status: 'running', runId: task.runId, executionOwner: task.executionOwner }
  const isMcp = !!claim && ports.mcpServer.hasRun(taskId, claim.runId)
  const mcpCont = isMcp ? ports.mcpServer.drainHandoff(taskId, claim!.runId) : null
  const cont = mcpCont ?? (isMcp ? null : parseContinueMerged(...scanTexts))
  if (!cont) {
    // 可观测性：
    // 1) Prompt 模式下正文出现 <continue 字样但未构成有效接力（未闭合/示例复述/非末尾非 auto）→ 具名留痕；
    // 2) 用户显式点了「接力下一阶段」按钮（relayRequested）但本轮未触发接力（MCP 未调工具或误写 XML 文本、Prompt 未输出标记）→ 显式告警，不再静默落空。
    let warnText = ''
    if (!isMcp && scanTexts.some((text) => text.includes('<continue'))) {
      warnText = '⚠ 检测到 <continue> 字样但未构成有效接力（需完整闭合且位于回复末尾；不在末尾的标记必须显式 start="auto" 才走兜底），未触发'
    } else if (relayRequested) {
      if (isMcp) {
        warnText = scanTexts.some((text) => /<continue\b/i.test(text))
          ? '⚠ 本轮未触发阶段接力：当前后端使用 MCP 通道，模型仅在正文写了 <continue> 文本而未调用 agentdeck_handoff_phase 工具，未创建下一阶段任务'
          : '⚠ 本轮未触发阶段接力：模型未调用 agentdeck_handoff_phase 工具，未创建下一阶段任务'
      } else {
        warnText = '⚠ 本轮未触发阶段接力：模型未输出有效的阶段接力标记，未创建下一阶段任务'
      }
    }
    if (warnText) {
      const e = { ts: Date.now(), kind: 'status' as const, text: warnText }
      const full = ports.store.appendEvent(taskId, e, expected)
      if (full) ports.pushEvent(taskId, full)
    }
    return { text: finalText, handedOff: false }
  }
  const stripped = isMcp ? finalText.trim() : stripContinue(finalText)
  const note = (text: string) => {
    const e = { ts: Date.now(), kind: 'status' as const, text }
    const full = ports.store.appendEvent(taskId, e, expected)
    if (full) ports.pushEvent(taskId, full)
  }
  if (cont.loose) note('阶段接力标记不在回复末尾（其后仍有内容），已按显式 start="auto" 兜底解析')
  if (cont.invalidThinking) note(`⚠ 阶段接力 thinking 属性无效（${cont.invalidThinking}），仅接受 off/low/medium/high/xhigh/max，已忽略`)
  const existing = findHandoffSuccessor(ports.store.list(), task)
  if (!existing && repeatsHandoffPhase(task, cont.brief)) {
    note('阶段接力已阻止：简报仍指向当前阶段，请在当前会话继续处理或等待用户回复')
    return { text: `${stripped}\n\n已阻止重复交接当前阶段，保留当前会话。`, handedOff: false, attempted: true }
  }
  // Cancelled handoffs are abandoned attempts and must not consume the
  // finite relay chain budget. Failed, queued, running and completed
  // handoffs remain durable chain members for audit and loop prevention.
  const chainLimit = ports.opts().maxHandoffChain ?? ports.defaultMaxHandoffChain
  const handoffCount = new Set(ports.store.list().filter((t) =>
    t.issueId === task.issueId && t.trigger === 'handoff' && t.status !== 'cancelled'
  ).map((t) => t.continuesFrom ?? t.id)).size
  if (!existing && handoffCount >= chainLimit) {
    note(`⚠ 阶段接力已达上限（${chainLimit} 次），${isMcp ? '阶段接力请求' : '<continue>'} 被拒绝；请人工推进后续阶段`)
    return { text: stripped, handedOff: false, attempted: true }
  }
  let ok = false
  try {
    ok = !!ports.continueWith({
      sourceTaskId: taskId,
      issueId,
      brief: cont.brief,
      start: cont.start,
      ...(cont.thinking ? { thinking: cont.thinking, thinkingSource: 'leader' as const, thinkingReason: '阶段接力指定思考强度' } : {})
    })
  } catch (e) {
    note(`⚠ 阶段接力创建失败：${e instanceof Error ? e.message : String(e)}`)
    return { text: stripped, handedOff: false, attempted: true }
  }
  if (!ok) {
    // 接线回归可观测：处理器未挂接（attachContinue 缺失）或拒绝建单（如源任务已不存在）。
    // 此前这里静默吞掉标记，与"agent 没输出标记"无从区分——正是硬切"看起来失效"的盲区。
    note('⚠ 阶段接力未生效：处理器未挂接或拒绝创建后继，标记已剥除')
    return { text: stripped, handedOff: false, attempted: true }
  }
  // P-2：阶段接力后继生效后，原任务交接票据立即作废（后继不继承原任务票据）
  ports.invalidateRecoveryTicket(taskId)
  if (existing) {
    note(`阶段接力后继已存在（${existing.id}），已忽略重复交接`)
    // 接力链已在本回合表态继续：收官申报让位（handedOff=true）
    return { text: `${stripped}\n\n阶段接力后继已存在，未创建或启动新的执行。`, handedOff: true }
  }
  note(`阶段接力：下一阶段已${cont.start === 'auto' ? '排队（本阶段收尾后自动执行）' : '备好（等你启动）'}（同一 Issue 的新执行 #${handoffCount + 1}）`)
  return {
    text: `${stripped}\n\n→ 阶段接力：下一阶段已${cont.start === 'auto' ? '排队（本阶段收尾后自动执行）' : '备好（等你启动，见该 Issue 的「▶ 启动」）'}，见该 Issue 的最新执行。`,
    handedOff: true
  }
}

/**
 * 阶段接力显式收官（后继棒，以及持续施工的首阶段）：MCP 工具 agentdeck_conclude_relay / Prompt 模式
 * <relay-conclusion> 标签 → Task.relayConclusion 条件落盘 + 时间线状态事件。
 * 接力优先：本回合 handoff 生效（handedOff）时丢弃残留收官申报并剥离冲突标签，不落盘。
 * Prompt 路径同源剥离（parse/strip 同一匹配器）防止标签残渣外漏，并补发结构化协议动作。
 */
export function settleRelayConclusion(ports: RelayConclusionPorts, taskId: string, task: Task, handedOff: boolean, scanTexts: string[], finalText: string, claim: RunClaim): string {
  const isMcp = ports.mcpServer.hasRun(taskId, claim.runId)
  const expected = runCondition(claim)
  const promptTagSeen = !isMcp && scanTexts.some((text) => text.includes('<relay-conclusion'))
  const stripPromptTag = () => (promptTagSeen && !isMcp ? stripRelayConclusion(finalText) : finalText)
  if (handedOff) {
    const discarded = isMcp ? ports.mcpServer.drainRelayConclusion(taskId, claim.runId) : null
    if (discarded || promptTagSeen) {
      ports.note(taskId, '同回合已登记阶段接力，收官申报以接力为准忽略', expected)
    }
    // 本回合已通过阶段接力延续链路：若此前保留着已完工收官（如 all_done 后追问又扩出新阶段），同步清除旧收官
    const current = ports.store.get(taskId)
    if (current?.relayConclusion) {
      ports.store.updateIf(taskId, expected, { relayConclusion: undefined })
    }
    return stripPromptTag()
  }
  // 委派子单生命周期归委派循环；普通首棒没有「整单收官」可言
  if (task.parentTaskId || (!task.continuesFrom && !isContinuousRelayTask(task))) return stripPromptTag()
  const raw = isMcp ? ports.mcpServer.drainRelayConclusion(taskId, claim.runId) : parseRelayConclusionMerged(...scanTexts)
  const conclusion = normalizeRelayConclusion(raw ? { ...raw, source: isMcp ? 'mcp' : 'prompt' } : null)
  if (!conclusion) return stripPromptTag()
  const current = ports.store.get(taskId)
  if (!current || !ports.store.updateIf(taskId, expected, { relayConclusion: conclusion })) return stripPromptTag()
  const timeline = relayConclusionTimelineText(conclusion)
  ports.note(taskId, timeline, expected)
  // Prompt 路径没有 MCP 工具回调，这里补发结构化收官动作（MCP 路径已在 onConcludeRelay 回调发过）
  if (!isMcp) {
    ports.emitProtocolAction(
      taskId,
      {
        kind: 'conclude_relay',
        status: conclusion.status,
        summary: conclusion.summary,
        ...(conclusion.completedPhases?.length ? { completedPhases: conclusion.completedPhases } : {}),
        ...(conclusion.remainingPhases?.length ? { remainingPhases: conclusion.remainingPhases } : {})
      },
      timeline,
      expected
    )
  }
  return stripPromptTag()
}
