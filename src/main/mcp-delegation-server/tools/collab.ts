// 咨询、只读调查与脑内会议。
import { isThinkingLevel, type ThinkingLevel } from '../../../shared/types'
import {
  DEFAULT_INNER_COUNCIL_MAX_MEMBERS,
  INNER_COUNCIL_MAX_ROUNDS,
  INNER_COUNCIL_MIN_MEMBERS,
  type InnerCouncilMemberInput,
  type InnerCouncilRequest
} from '../../../shared/inner-council'
import type { ConsultCall, InvestigateCall } from '../../collab-types'
import { type McpToolCallOutcome, type McpRunBinding, stateOf } from '../types'
import { asRecord, parseThinkingArg } from '../args'
import { type ToolCallContext, awaitingUserQuestionError } from '../context'

export function consultCaptain(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  if (runState.awaitingUserQuestion) return awaitingUserQuestionError('专项咨询')
  if (!snap.canConsult || snap.consultPeers.length === 0) {
    return { isError: true, payload: { ok: false, accepted: false, error: '当前会话不允许发起跨队长咨询，或团队中没有其他可咨询队长。' } }
  }
  const to = typeof args.to === 'string' ? args.to.trim() : ''
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  if (!to || !prompt) {
    return { isError: true, payload: { ok: false, accepted: false, error: 'to 与 prompt 均必须为非空字符串。' } }
  }
  const peer = snap.consultPeers.find((p) => p.name.toLowerCase() === to.toLowerCase() || p.backend.toLowerCase() === to.toLowerCase())
  if (!peer) {
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        error: `"${to}" 不在可咨询队长名单里。`,
        validCaptains: snap.consultPeers.map((p) => ({ name: p.name, backend: p.backend, role: p.role ?? '' }))
      }
    }
  }
  const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
  const consultId = typeof args.consultId === 'string' && args.consultId.trim() ? args.consultId.trim() : undefined
  const thinking = typeof args.thinking === 'string' && isThinkingLevel(args.thinking) ? args.thinking : undefined
  const key = `${peer.name}\n${consultId ?? ''}\n${prompt}`
  const duplicate = runState.actions.consults.some((c) => `${c.to}\n${c.consultId ?? ''}\n${c.prompt}` === key)
  if (!duplicate) {
    const call: ConsultCall = {
      to: peer.name,
      prompt,
      ...(reason ? { reason } : {}),
      ...(consultId ? { consultId } : {}),
      ...(thinking ? { thinking } : {})
    }
    runState.actions.consults.push(call)
    runState.mcpMutationSeq++
    entry.binding.onConsult?.(call)
  }
  return {
    isError: false,
    payload: {
      ok: true,
      accepted: true,
      ...(duplicate ? { deduplicated: true } : {}),
      to: peer.name,
      ...(consultId ? { consultId } : {}),
      nextStep: '咨询请求已登记。请结束当前回复，等待平台按配置确认或直接执行，随后自动回灌意见。'
    }
  }
}

export function investigate(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  if (runState.awaitingUserQuestion) return awaitingUserQuestionError('只读调查')
  if (!snap.canInvestigate || snap.subordinates.length === 0) {
    return { isError: true, payload: { ok: false, accepted: false, error: '当前回合不允许发起只读调查，或名下无可用队员。' } }
  }
  const to = typeof args.to === 'string' ? args.to.trim() : ''
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  if (!to || !prompt) {
    return { isError: true, payload: { ok: false, accepted: false, error: 'to 与 prompt 均必须为非空字符串。' } }
  }
  const worker = snap.subordinates.find((s) => s.name.toLowerCase() === to.toLowerCase() || s.backend.toLowerCase() === to.toLowerCase())
  if (!worker) {
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        error: `"${to}" 不在你的队员名单里。`,
        validWorkers: snap.subordinates.map((s) => ({ name: s.name, backend: s.backend }))
      }
    }
  }
  const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
  const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
  const key = `${worker.name}\n${prompt}`
  const duplicate = runState.actions.investigates.some((c) => `${c.to}\n${c.prompt}` === key)
  if (!duplicate) {
    const call: InvestigateCall = {
      to: worker.name,
      prompt,
      ...(reason ? { reason } : {}),
      ...(thinking ? { thinking } : {}),
      ...(invalidThinking ? { invalidThinking } : {})
    }
    runState.actions.investigates.push(call)
    runState.mcpMutationSeq++
    entry.binding.onInvestigate?.(call)
  }
  return {
    isError: false,
    payload: {
      ok: true,
      accepted: true,
      ...(duplicate ? { deduplicated: true } : {}),
      to: worker.name,
      nextStep: '只读调查已登记。请结束当前回复，AgentDeck 会在调查完成后把结果回灌给你。'
    }
  }
}

export async function conveneCouncil(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap, args } = ctx
  if (runState.awaitingUserQuestion) return awaitingUserQuestionError('脑内会议')
  if ((snap.roleKind !== 'leader' && snap.roleKind !== 'solo') || !snap.canConveneCouncil || !entry.binding.innerCouncil) {
    return { isError: true, payload: { ok: false, accepted: false, error: '当前任务角色未启用脑内会议通道（子任务、办公室会话与参会成员不可再发起会议）。' } }
  }
  const topic = typeof args.topic === 'string' ? args.topic.trim() : ''
  if (!topic) {
    return { isError: true, payload: { ok: false, accepted: false, error: 'topic（会议议题）必须为非空字符串。' } }
  }
  const maxMembers = snap.innerCouncilMaxMembers ?? DEFAULT_INNER_COUNCIL_MAX_MEMBERS
  if (!Array.isArray(args.members) || args.members.length === 0) {
    return { isError: true, payload: { ok: false, accepted: false, error: `members（分身列表）必须为非空数组（${INNER_COUNCIL_MIN_MEMBERS}–${maxMembers} 位）。`, maxMembers } }
  }
  const members: InnerCouncilMemberInput[] = []
  for (let i = 0; i < args.members.length; i++) {
    const raw = asRecord(args.members[i])
    if (!raw) {
      return { isError: true, payload: { ok: false, accepted: false, error: `members[${i}] 必须是对象。` } }
    }
    if ((typeof raw.from === 'string' && raw.from.trim()) || (typeof raw.backend === 'string' && raw.backend.trim())) {
      return {
        isError: true,
        payload: {
          ok: false,
          accepted: false,
          error: '脑内会议仅支持自己分裂分身（一律继承召集人自身的后端与模型，不支持指定 from 或 backend）。如需借用编外团队成员，请改用 agentdeck_borrow_worker 发起人工借调审批。'
        }
      }
    }
    const mName = typeof raw.name === 'string' ? raw.name.trim() : ''
    const mPrompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : ''
    if (!mName || !mPrompt) {
      return { isError: true, payload: { ok: false, accepted: false, error: `members[${i}] 的 name 与 prompt 均必须为非空字符串。` } }
    }
    let mThinking: ThinkingLevel | undefined
    if (raw.thinking !== undefined) {
      const parsed = parseThinkingArg(raw.thinking)
      if (!parsed.thinking) {
        return { isError: true, payload: { ok: false, accepted: false, error: `分身「${mName}」的 thinking 无效：${parsed.invalidThinking ?? String(raw.thinking)}` } }
      }
      mThinking = parsed.thinking
    }
    members.push({
      name: mName,
      prompt: mPrompt,
      ...(mThinking ? { thinking: mThinking } : {})
    })
  }
  if (args.rounds !== undefined && (typeof args.rounds !== 'number' || !Number.isInteger(args.rounds) || args.rounds < 1 || args.rounds > INNER_COUNCIL_MAX_ROUNDS)) {
    return { isError: true, payload: { ok: false, accepted: false, error: `rounds 必须为 1 或 ${INNER_COUNCIL_MAX_ROUNDS}。` } }
  }
  const req: InnerCouncilRequest = {
    topic,
    ...(typeof args.context === 'string' && args.context.trim() ? { context: args.context.trim() } : {}),
    ...(typeof args.rounds === 'number' ? { rounds: args.rounds } : {}),
    members
  }
  const boundRunId = entry.binding.runId
  const boundState = runState
  boundState.inFlightAsyncAccepts++
  let res: Awaited<ReturnType<NonNullable<McpRunBinding['innerCouncil']>['convene']>>
  try {
    res = await entry.binding.innerCouncil.convene(req)
  } finally {
    boundState.inFlightAsyncAccepts = Math.max(0, boundState.inFlightAsyncAccepts - 1)
  }
  if (!res.ok) {
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        error: res.error,
        ...(res.maxMembers !== undefined ? { maxMembers: res.maxMembers } : {})
      }
    }
  }
  if (!entry.active || entry.binding.runId !== boundRunId || stateOf(entry) !== boundState || boundState.phase !== 'active') {
    return { isError: true, payload: { ok: false, accepted: false, error: '当前运行已切换或已结束，脑内会议登记已丢弃' } }
  }
  boundState.actions.councils.push(res.council.id)
  boundState.mcpMutationSeq++
  return {
    isError: false,
    payload: {
      ok: true,
      accepted: true,
      councilId: res.council.id,
      topic: res.council.topic,
      plannedRounds: res.council.plannedRounds,
      members: res.council.members.map((m) => ({
        id: m.id,
        name: m.name,
        backend: m.backend,
        ...(m.model ? { model: m.model } : {}),
        taskId: m.taskId
      })),
      nextStep: '脑内会议已建立并开始并发只读研判。请勿在本回合同时调用 agentdeck_dispatch_worker 派单，也不要轮询等待；请直接结束当前回复，系统会在全部讨论轮次完成后自动把会诊纪要回灌给你。'
    }
  }
}
