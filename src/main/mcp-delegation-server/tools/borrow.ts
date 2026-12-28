// 编外借调。
import { BORROW_MODES, isBorrowMode, type BorrowCall, type BorrowMode } from '../../../shared/borrow'
import type { McpToolCallOutcome } from '../types'
import { parseSparseArg, parseThinkingArg } from '../args'
import { type ToolCallContext, awaitingUserQuestionError } from '../context'

export function borrowWorker(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  if (runState.awaitingUserQuestion) return awaitingUserQuestionError('编外借调')
  if ((snap.roleKind !== 'leader' && snap.roleKind !== 'solo') || snap.canBorrow !== true) {
    return { isError: true, payload: { ok: false, accepted: false, error: '当前任务未启用编外借调通道（子任务、办公室会话、会议/咨询会话或设置禁用时不可借调）。' } }
  }
  const to = typeof args.to === 'string' ? args.to.trim() : ''
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
  if (!to || !prompt) {
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        error: '参数缺失：to 与 prompt 均必须为非空字符串。',
        availableAgents: snap.borrowableAgents ?? []
      }
    }
  }
  let mode: BorrowMode = 'readonly'
  if (args.mode !== undefined) {
    if (!isBorrowMode(args.mode)) {
      return { isError: true, payload: { ok: false, accepted: false, error: `mode 无效：仅支持 ${BORROW_MODES.join(' / ')}。` } }
    }
    mode = args.mode
  }

  const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
  const background = typeof args.background === 'string' && args.background.trim() ? args.background.trim() : undefined
  const sparse = mode === 'edit' ? parseSparseArg(args.sparse) : undefined
  const summary = args.summary === true
  const { thinking, invalidThinking } = parseThinkingArg(args.thinking)

  // 检查是否已是本 Issue 获批的临时队员：已覆盖本次权限模式时免二次审批、不扣借调审批配额直接执行
  const tempSub = snap.subordinates.find((s) =>
    s.temporaryForIssue === true && (s.name.toLowerCase() === to.toLowerCase() || s.id === to)
  )
  const borrowPool = snap.borrowableAgents ?? []
  if (tempSub) {
    const grantedMode: BorrowMode = tempSub.borrowMode ?? (tempSub.sharedWorkspace ? 'readonly' : 'edit')
    if (grantedMode === 'edit' || mode === 'readonly') {
      const key = `${tempSub.name}\n${mode}\n${prompt}`
      const duplicate = runState.actions.borrows.some((b) => `${b.to}\n${b.mode}\n${b.prompt}` === key)
      if (!duplicate) {
        const call: BorrowCall = {
          to: tempSub.name,
          mode,
          prompt,
          ...(background ? { background } : {}),
          ...(reason ? { reason } : {}),
          ...(sparse ? { sparse } : {}),
          ...(summary ? { summary: true } : {}),
          ...(thinking ? { thinking } : {}),
          ...(invalidThinking ? { invalidThinking } : {})
        }
        runState.actions.borrows.push(call)
        runState.mcpMutationSeq++
        entry.binding.onBorrow?.(call, { reusedIssueGrant: true })
      }
      return {
        isError: false,
        payload: {
          ok: true,
          accepted: true,
          ...(duplicate ? { deduplicated: true } : {}),
          to: tempSub.name,
          mode,
          requiresApproval: false,
          reusedIssueMember: true,
          nextStep: snap.roleKind === 'leader'
            ? `「${tempSub.name}」已是本 Issue 临时队员，本次免审批直接执行；后续在本 Issue 内也可直接调用 agentdeck_dispatch_worker / agentdeck_investigate。请结束当前回复等待结果回灌。`
            : `「${tempSub.name}」已是本 Issue 临时队员，本次免审批直接执行。请结束当前回复等待结果回灌。`
        }
      }
    }
    // grantedMode === 'readonly' 且请求升级 mode === 'edit'：若对方本身只读共享则直接拒绝
    const upgradeCandidate = borrowPool.find((a) => a.name.toLowerCase() === tempSub.name.toLowerCase())
    if (!upgradeCandidate || upgradeCandidate.sharedWorkspace) {
      return {
        isError: true,
        payload: {
          ok: false,
          accepted: false,
          error: `「${tempSub.name}」被配置为只读共享协作，不允许升级为 edit（改代码）模式；请使用 mode: "readonly" 或直接调用 agentdeck_investigate / agentdeck_dispatch_worker。`
        }
      }
    }
  }

  if (snap.borrowBudget && snap.borrowBudget.remaining <= 0) {
    return { isError: true, payload: { ok: false, accepted: false, error: `本任务编外借调次数已达上限（${snap.borrowBudget.limit} 次），无法继续申请借调。` } }
  }
  const target = borrowPool.find((a) => a.name.toLowerCase() === to.toLowerCase())
  if (!target) {
    const isOwnSub = snap.subordinates.some((s) => !s.temporaryForIssue && (s.name.toLowerCase() === to.toLowerCase() || s.id === to))
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        error: isOwnSub
          ? `「${to}」已经是你的直属队员，无需借调，请直接调用 agentdeck_dispatch_worker 或 agentdeck_investigate。`
          : `「${to}」不在可借调编外名单中。`,
        availableAgents: borrowPool
      }
    }
  }
  if (mode === 'edit' && target.sharedWorkspace) {
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        error: `「${target.name}」被配置为只读共享协作，不允许以 edit（改代码）模式借调；请改为 mode: "readonly"。`
      }
    }
  }
  const key = `${target.name}\n${mode}\n${prompt}`
  const duplicate = runState.actions.borrows.some((b) => `${b.to}\n${b.mode}\n${b.prompt}` === key)
  if (!duplicate) {
    const call: BorrowCall = {
      to: target.name,
      mode,
      prompt,
      ...(background ? { background } : {}),
      ...(reason ? { reason } : {}),
      ...(sparse ? { sparse } : {}),
      ...(summary ? { summary: true } : {}),
      ...(thinking ? { thinking } : {}),
      ...(invalidThinking ? { invalidThinking } : {})
    }
    runState.actions.borrows.push(call)
    runState.mcpMutationSeq++
    entry.binding.onBorrow?.(call)
  }
  return {
    isError: false,
    payload: {
      ok: true,
      accepted: true,
      ...(duplicate ? { deduplicated: true } : {}),
      to: target.name,
      mode,
      requiresApproval: true,
      ...(target.alreadyBorrowedMode === 'readonly' && mode === 'edit' ? { upgradeFromReadonly: true } : {}),
      nextStep: '编外借调申请已登记，将向用户弹出人工审批条（绝不自动放行；批准后该成员将在整个本 Issue 内成为你的临时队员，无需重复审批）。请继续提交同回合其余借调（如有），然后立即结束当前回复等待用户审批与结果回灌。'
    }
  }
}
