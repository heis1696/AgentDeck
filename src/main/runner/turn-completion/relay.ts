// 回合收尾时的阶段接力与接力收官申报。
import { normalizeRelayConclusion } from '../../../shared/family'
import type { Task } from '../../../shared/types'
import { parseContinueMerged, stripContinue } from '../../delegate'
import { runCondition, type RunClaim } from '../../execution/identity'
import { findHandoffSuccessor, isContinuousRelayTask, repeatsHandoffPhase } from '../../handoff'
import { relayHold } from '../../relay-gate'
import { checkRelayAdvance } from '../../relay-admission'
import { hasPendingRelayInput } from '../../relay-safety'
import { parseRelayConclusionMerged, relayConclusionTimelineText, stripRelayConclusion } from '../../relay-conclusion'
import type { TaskExpectation } from '../../store'
import type { HandoffOutcome, HandoffPorts, RelayConclusionPorts } from './ports'

/**
 * 阶段接力：回合文本里有 <continue>（或 MCP 模式调用了 agentdeck_handoff_phase）时在同一 Issue 创建后继执行（新会话硬切）。
 * 护栏：委派子任务不参与（生命周期归委派循环）；同阶段换会话要求上下文紧张且交接有实质增量；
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
  const intent = task.relayIntent
  if (!existing && mcpCont && intent && (intent.runId !== task.runId || intent.brief !== cont.brief || intent.start !== cont.start
    || intent.mode !== cont.mode || (intent.requirementVersion && intent.requirementVersion !== task.relayProgress?.requirementVersion))) {
    note('交接请求或需求版本已变化，请按最新要求重新确认')
    return { text: stripped, handedOff: false, attempted: true }
  }
  if (!existing && mcpCont && !task.relayIntent && task.relayMessages?.some(m => m.action === 'guide' && m.runId === task.runId)) {
    note('用户指导已使先前交接请求失效，请按最新要求重新确认')
    return { text: stripped, handedOff: false, attempted: true }
  }
  // A4：先到的待答/待发输入优先于新接力——无有效后继且本轮任务仍带未决用户输入时拒绝本次接力
  // 并具名留痕（权威复核在 TaskService.resolveHandoffTask 事务内）。attempted 让持续施工收尾
  // 核对不再追加补问；原任务正常完成后待发送队列按既有规则自动派发。
  if (!existing && hasPendingRelayInput(task)) {
    note('⚠ 阶段接力已阻止：本阶段仍有待答问题或待发送消息，先到的用户输入优先于新接力；待输入处置完成后再接力')
    return { text: stripped, handedOff: false, attempted: true }
  }
  const blocked = !existing && checkRelayAdvance(ports.store, task, cont.brief, expected, cont.mode, ports.relayBusy)
  if (blocked) {
    note('阶段接力已阻止：' + blocked)
    return { text: stripped + '\n\n' + blocked, handedOff: false, attempted: true }
  }
  if (!existing && cont.mode !== 'context' && repeatsHandoffPhase(task, cont.brief)) {
    note('阶段接力已阻止：简报仍指向当前阶段，请在当前会话继续处理或等待用户回复')
    return { text: `${stripped}\n\n已阻止重复交接当前阶段，保留当前会话。`, handedOff: false, attempted: true }
  }
  let ok = false
  try {
    ok = !!ports.continueWith({
      sourceTaskId: taskId,
      issueId,
      brief: cont.brief,
      start: cont.start,
      ...(cont.mode ? { mode: cont.mode } : {}),
      observed: { runId: expected.runId, executionOwner: expected.executionOwner, requestSpanId: task.requestSpanId,
        requirementVersion: task.relayProgress?.requirementVersion, workVersion: task.workVersion },
      ...(cont.thinking ? { thinking: cont.thinking, thinkingSource: 'leader' as const, thinkingReason: '阶段接力指定思考强度' } : {})
    })
  } catch (e) {
    note(`⚠ 阶段接力创建失败：${e instanceof Error ? e.message : String(e)}`)
    return { text: stripped, handedOff: false, attempted: true }
  }
  if (!ok) {
    // 接线回归可观测：处理器未挂接（attachContinue 缺失）或拒绝建单（如源任务已不存在、
    // 与上方快照核对之间恰好又来了待答/待发输入——事务内复核为准）。
    // 此前这里静默吞掉标记，与"agent 没输出标记"无从区分——正是硬切"看起来失效"的盲区。
    note('⚠ 阶段接力未生效：处理器未挂接或拒绝创建后继（如本阶段仍有待答/待发送输入），标记已剥除')
    return { text: stripped, handedOff: false, attempted: true }
  }
  // P-2：阶段接力后继生效后，原任务交接票据立即作废（后继不继承原任务票据）
  ports.invalidateRecoveryTicket(taskId)
  if (existing) {
    note(`阶段接力后继已存在（${existing.id}），已忽略重复交接`)
    // 接力链已在本回合表态继续：收官申报让位（handedOff=true）
    return { text: `${stripped}\n\n阶段接力后继已存在，未创建或启动新的执行。`, handedOff: true }
  }
  const target = cont.mode === 'context' ? '同阶段续做：新会话' : '阶段接力：下一阶段'
  const count = (task.relayProgress?.handoffCount ?? 0) + 1
  const state = cont.start === 'auto' ? '排队（本回合收尾后自动执行）' : '备好（等你启动，见该 Issue 的「▶ 启动」）'
  note(target + '已' + state + '（接力 #' + count + '）')
  return { text: stripped + '\n\n→ ' + target + '已' + state + '，见该 Issue 的最新执行。', handedOff: true }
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
  if (conclusion.status === 'all_done' && (!current || current.parked || hasPendingRelayInput(current)
    || current.deliveryIntegrationNeedsReview || ports.relayBusy?.(taskId) || relayHold(ports.store.list(), taskId))) {
    ports.note(taskId, '仍有未决事项，未接受完工申报', expected)
    return stripPromptTag()
  }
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
