// 阶段接力、显式收官、施工计划登记与家族备注。
import { isRelayConclusionStatus, type RelayConclusionInput } from '../../../shared/family'
import type { RelayMode } from '../../../shared/relay-progress'
import type { ContinueCall } from '../../collab-types'
import { sanitizeRelayPlanCall } from '../../relay-plan'
import type { McpToolCallOutcome } from '../types'
import { parseThinkingArg } from '../args'
import { type ToolCallContext, awaitingUserQuestionError } from '../context'

export function handoffPhase(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  if (runState.awaitingUserQuestion) return awaitingUserQuestionError('阶段接力')
  if (!snap.canHandoff) {
    return { isError: true, payload: { ok: false, accepted: false, error: '当前任务不支持阶段接力（子任务、办公室会话或无关联 Issue）。' } }
  }
  // A4：先到的待答/待发输入优先于新接力——受理即拒绝并告知原因（权威复核在 TaskService.resolveHandoffTask 事务内）
  if (snap.relayBlockedByPendingInput) {
    return { isError: true, payload: { ok: false, accepted: false, error: '本阶段仍有待答问题或待发送消息，先到的用户输入优先于新接力；请先等用户处置（回复选项栏或待发送消息派发完成），再重新发起阶段接力。' } }
  }
  const start = args.start === 'auto' || args.start === 'parked' ? args.start : null
  const brief = typeof args.brief === 'string' ? args.brief.trim() : ''
  if (!start || !brief) {
    return { isError: true, payload: { ok: false, accepted: false, error: 'start（"auto" 或 "parked"）与非空 brief 必填。' } }
  }
  // mode 可选：缺省（未传）不写字段 = 阶段接力旧行为；写了就必须是 phase|context，
  // 其他取值明确拒绝——绝不静默降级成阶段接力推进阶段（宁可拒绝重来，也不能把
  // 同阶段上下文接力误当阶段升级硬切）
  let mode: RelayMode | undefined
  if (args.mode !== undefined) {
    if (args.mode === 'phase' || args.mode === 'context') mode = args.mode
    else {
      return { isError: true, payload: { ok: false, accepted: false, error: 'mode 只接受 "phase"（可省略，阶段接力：当前阶段完成且下一阶段明确，升级到下一阶段）或 "context"（同阶段上下文接力：本阶段未完且上下文紧张，同一阶段换会话续做，不计完工）；其他取值一律拒绝，不按 phase 处理。' } }
    }
  }
  const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
  const call: ContinueCall = {
    start,
    brief,
    ...(mode ? { mode } : {}),
    ...(thinking ? { thinking } : {}),
    ...(invalidThinking ? { invalidThinking } : {})
  }
  const check = entry.binding.validateHandoff(call)
  if (!check.ok) {
    return { isError: true, payload: { ok: false, accepted: false, error: check.error } }
  }
  runState.actions.handoff = call
  runState.mcpMutationSeq++
  entry.binding.onHandoff?.(call)
  // 成功反馈区分同阶段（context：同一阶段换会话续做，不计完工）与升级（phase：进入下一阶段）
  const label = mode === 'context' ? '同阶段上下文接力已登记' : '阶段接力已登记'
  const destination = mode === 'context'
    ? '在同一阶段换新会话续做（不计完工）'
    : '自动创建并启动下一阶段新会话'
  const parkedDestination = mode === 'context'
    ? '停放同阶段续做会话等待用户手动启动（不计完工）'
    : '停放下一阶段等待用户手动启动'
  const note = start === 'auto'
    ? `${label}（auto）：本回合结束后将${destination}，请直接收尾当前回复。`
    : `${label}（parked）：本回合结束后将${parkedDestination}，请在回复中说明停在当前阶段。`
  return {
    isError: false,
    payload: {
      ok: true,
      accepted: true,
      start,
      mode: mode ?? 'phase',
      note,
      nextStep: note
    }
  }
}

export function concludeRelay(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  if (runState.awaitingUserQuestion) return awaitingUserQuestionError('收官申报')
  // 执行分支二次强校验（tools/list 动态裁剪之外的第二道闸）
  if (snap.canConcludeRelay !== true) {
    return { isError: true, payload: { ok: false, accepted: false, error: '只有阶段接力的后继任务和开启持续施工的任务可以申报收官；若全部完工请直接正常收尾。' } }
  }
  const status = typeof args.status === 'string' ? args.status.trim().toLowerCase() : ''
  const summary = typeof args.summary === 'string' ? args.summary.trim() : ''
  if (status === 'all_done' && snap.relayBlockedByPendingInput) {
    return { isError: true, payload: { ok: false, accepted: false, error: '有未决输入或操作，不能申报全部完成。' } }
  }
  if (!isRelayConclusionStatus(status)) {
    return { isError: true, payload: { ok: false, accepted: false, error: 'status 必须为 "all_done"、"paused" 或 "blocked"。' } }
  }
  if (!summary) {
    return { isError: true, payload: { ok: false, accepted: false, error: 'summary（跨阶段总交付摘要）必须为非空字符串。' } }
  }
  const completedPhases = Array.isArray(args.completedPhases)
    ? args.completedPhases.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : undefined
  const remainingPhases = Array.isArray(args.remainingPhases)
    ? args.remainingPhases.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : undefined
  const conclusion: RelayConclusionInput = {
    status,
    summary,
    ...(completedPhases?.length ? { completedPhases } : {}),
    ...(remainingPhases?.length ? { remainingPhases } : {})
  }
  runState.actions.relayConclusion = conclusion
  runState.mcpMutationSeq++
  entry.binding.onConcludeRelay?.(conclusion)
  const note = status === 'all_done'
    ? '收官申报已登记（全部施工完成）。请直接结束本回合回复，不要再调用 agentdeck_handoff_phase（接力优先于收官，同回合接力会使本申报被忽略）。'
    : status === 'paused'
      ? '收官申报已登记（暂止待确认）。请在回复里写清你在等什么，然后直接结束本回合回复；不要再调用 agentdeck_handoff_phase。'
      : '收官申报已登记（受阻未完）。请在回复里写清受阻点与已尝试的规避，然后直接结束本回合回复；不要再调用 agentdeck_handoff_phase。'
  return {
    isError: false,
    payload: {
      ok: true,
      accepted: true,
      status,
      note,
      nextStep: note
    }
  }
}

/**
 * 施工计划登记（agentdeck_register_relay_plan）：受理即经绑定端口 TaskStore.transaction 落盘
 * （{continuousRelay:true, relayPlans:[...]}），不等回合收尾或首棒完成；重复调用幂等。
 * 资格的权威复核在事务内（relay-plan.ts 守卫）；此处只做快照层预检与参数消毒，失败一律具名回执。
 */
export function registerRelayPlan(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  if (runState.awaitingUserQuestion) return awaitingUserQuestionError('施工计划登记')
  if (!snap.canHandoff) {
    return { isError: true, payload: { ok: false, accepted: false, error: '当前任务不能登记施工计划（委派子单、会议/脑内会议/专项咨询/办公室会话或未关联 Issue）。' } }
  }
  const sanitized = sanitizeRelayPlanCall(args)
  if (!sanitized.ok) {
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        code: 'invalid-input',
        error: sanitized.error,
        ...(sanitized.actualLength !== undefined ? { actualLength: sanitized.actualLength } : {}),
        ...(sanitized.maxLength !== undefined ? { maxLength: sanitized.maxLength } : {})
      }
    }
  }
  if (!entry.binding.registerRelayPlan) {
    return { isError: true, payload: { ok: false, accepted: false, error: '施工计划登记端口未接线（宿主未挂接 TaskStore 事务端口），未落盘。' } }
  }
  const result = entry.binding.registerRelayPlan(sanitized.call)
  if (!result.ok) {
    return { isError: true, payload: { ok: false, accepted: false, error: result.error } }
  }
  const note = result.deduped
    ? `施工计划与本运行最近一次登记内容相同，已幂等忽略（仍为第 ${result.version} 版，未新增版本）。`
    : `施工计划已登记（第 ${result.version} 版），宿主已开启持续施工并建档。请继续完成当前阶段的实际工作再收尾，不要登记后立即结束回复。`
  return {
    isError: false,
    payload: {
      ok: true,
      accepted: true,
      deduped: result.deduped === true,
      version: result.version,
      note,
      nextStep: note
    }
  }
}

export function familyNoteAdd(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  const permission = snap.familyNotePermission
  if (permission !== 'manage' || !entry.binding.familyNotes) {
    return { isError: true, payload: { ok: false, code: 'forbidden', error: '当前角色对本家族临时备注没有写权限（只读或未开放）。' } }
  }
  const content = typeof args.content === 'string' ? args.content.trim() : ''
  if (!content) {
    return { isError: true, payload: { ok: false, code: 'invalid-input', error: 'content（备注正文）必须为非空字符串。' } }
  }
  const res = entry.binding.familyNotes.add(content)
  if (!res.ok) {
    return {
      isError: true,
      payload: {
        ok: false,
        code: res.code,
        error: res.error ?? '写入家族临时备注失败。',
        ...(res.actualLength !== undefined ? { actualLength: res.actualLength } : {}),
        ...(res.maxLength !== undefined ? { maxLength: res.maxLength } : {})
      }
    }
  }
  runState.mcpMutationSeq++
  return {
    isError: false,
    payload: {
      ok: true,
      noteId: res.note?.id,
      version: res.snapshot?.version,
      note: '家族临时备注已登记，同家族的跨阶段会话会在后续回合自动看到。'
    }
  }
}

export function familyNoteUpdate(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  const permission = snap.familyNotePermission
  if (permission !== 'manage' || !entry.binding.familyNotes) {
    return { isError: true, payload: { ok: false, code: 'forbidden', error: '修改家族临时备注需要家族负责人权限（只读会话不可写）。' } }
  }
  const noteId = typeof args.noteId === 'string' ? args.noteId.trim() : ''
  const content = typeof args.content === 'string' ? args.content.trim() : ''
  if (!noteId || !content) {
    return { isError: true, payload: { ok: false, code: 'invalid-input', error: 'noteId 与 content 均必须为非空字符串。' } }
  }
  const res = entry.binding.familyNotes.update(noteId, content)
  if (!res.ok) {
    return {
      isError: true,
      payload: {
        ok: false,
        code: res.code,
        error: res.error ?? '更新家族临时备注失败。',
        ...(res.actualLength !== undefined ? { actualLength: res.actualLength } : {}),
        ...(res.maxLength !== undefined ? { maxLength: res.maxLength } : {})
      }
    }
  }
  runState.mcpMutationSeq++
  return { isError: false, payload: { ok: true, noteId: res.note?.id ?? noteId, version: res.snapshot?.version } }
}

export function familyNoteDelete(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  const permission = snap.familyNotePermission
  if (permission !== 'manage' || !entry.binding.familyNotes) {
    return { isError: true, payload: { ok: false, code: 'forbidden', error: '删除家族临时备注需要家族负责人权限（只读会话不可写）。' } }
  }
  const noteId = typeof args.noteId === 'string' ? args.noteId.trim() : ''
  if (!noteId) {
    return { isError: true, payload: { ok: false, code: 'invalid-input', error: 'noteId 必须为非空字符串。' } }
  }
  const res = entry.binding.familyNotes.remove(noteId)
  if (!res.ok) {
    return { isError: true, payload: { ok: false, code: res.code, error: res.error ?? '删除家族临时备注失败。' } }
  }
  runState.mcpMutationSeq++
  return { isError: false, payload: { ok: true, deletedId: noteId, version: res.snapshot?.version } }
}
