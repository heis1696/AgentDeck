// 阶段接力、显式收官与家族备注。
import { isRelayConclusionStatus, type RelayConclusionInput } from '../../../shared/family'
import type { ContinueCall } from '../../collab-types'
import type { McpToolCallOutcome } from '../types'
import { parseThinkingArg } from '../args'
import { type ToolCallContext, awaitingUserQuestionError } from '../context'

export function handoffPhase(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  if (runState.awaitingUserQuestion) return awaitingUserQuestionError('阶段接力')
  if (!snap.canHandoff) {
    return { isError: true, payload: { ok: false, accepted: false, error: '当前任务不支持阶段接力（子任务、办公室会话或无关联 Issue）。' } }
  }
  const start = args.start === 'auto' || args.start === 'parked' ? args.start : null
  const brief = typeof args.brief === 'string' ? args.brief.trim() : ''
  if (!start || !brief) {
    return { isError: true, payload: { ok: false, accepted: false, error: 'start（"auto" 或 "parked"）与非空 brief 必填。' } }
  }
  const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
  const call: ContinueCall = {
    start,
    brief,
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
  const note = start === 'auto'
    ? '阶段接力已登记（auto）：本回合结束后将自动创建并启动下一阶段新会话，请直接收尾当前回复。'
    : '阶段接力已登记（parked）：本回合结束后将停放下一阶段等待用户手动启动，请在回复中说明停在当前阶段。'
  return {
    isError: false,
    payload: {
      ok: true,
      accepted: true,
      start,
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
