// 会话与上下文工具：提问、查上下文、读上级任务、记录评估。
import { normalizeUserQuestionRequest } from '../../../shared/user-question'
import {
  DISPATCH_DECISION_REASON_MAX_CHARS,
  DISPATCH_DECISIONS,
  isDispatchDecision,
  type DispatchDecision
} from '../../../shared/dispatch-identity'
import { DEFAULT_INNER_COUNCIL_MAX_MEMBERS } from '../../../shared/inner-council'
import { parseTodoItems, TODO_MAX_CONTENT, TODO_MAX_ITEMS } from '../../../shared/types'
import type { RoundNote } from '../../collab-types'
import type { McpToolCallOutcome } from '../types'
import { asRecord, readWindow } from '../args'
import { type ToolCallContext, collectPendingAsyncReasons } from '../context'

export function todo({ entry, rawArgs }: ToolCallContext): McpToolCallOutcome {
  const binding = entry.binding
  if (!binding.todo) return { isError: true, payload: { ok: false, error: '当前任务未绑定待办工具' } }
  const args = asRecord(rawArgs === undefined ? {} : rawArgs)
  if (!args || Object.keys(args).some(key => key !== 'todos')) {
    return { isError: true, payload: { ok: false, error: '待办参数须为对象，仅接受 todos 字段' } }
  }
  if (!Object.hasOwn(args, 'todos')) {
    const result = binding.todo()
    return { isError: !result.ok, payload: result }
  }
  const items = args.todos
  const todos = parseTodoItems(items)
  if (!todos || !Array.isArray(items) || items.some(item => Object.keys(item).some(key => key !== 'content' && key !== 'status'))) {
    return { isError: true, payload: { ok: false, error: `todos 须为最多 ${TODO_MAX_ITEMS} 条的数组，每条仅含非空 content（最多 ${TODO_MAX_CONTENT} 字符）和 status（pending、in_progress 或 completed）` } }
  }
  const result = binding.todo(todos)
  return { isError: !result.ok, payload: result }
}

export function askUser(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, rawArgs } = ctx
  if (!snap.canAskUser || !entry.binding.askUser) return { isError: true, payload: { ok: false, accepted: false, error: '当前任务不能向用户提问' } }
  if (runState.awaitingUserQuestion) {
    return { isError: true, payload: { ok: false, accepted: false, error: '当前回合已向用户展示选项栏，请勿重复提问；请立即结束当前回复等待用户选择。' } }
  }
  const pendingReasons = collectPendingAsyncReasons(ctx)
  if (pendingReasons.length > 0) {
    return {
      isError: true,
      payload: {
        ok: false,
        accepted: false,
        error: `当前回合已有未完成的异步协作（${pendingReasons.join('、')}），不能同时向用户提问；请先结束回复等待结果回灌，再根据结果向用户提问。`
      }
    }
  }
  try {
    const result = entry.binding.askUser(normalizeUserQuestionRequest(rawArgs))
    if (!result.ok) return { isError: true, payload: { ...result, ok: false, accepted: false } }
    runState.awaitingUserQuestion = true
    runState.mcpMutationSeq++
    return { isError: false, payload: { ok: true, accepted: true, questionId: result.questionId, status: 'waiting_user', nextStep: '选项栏已推送给用户展示。请立即结束本回合回复（不要继续猜测执行或重复提问），用户提交选择后系统会自动将答案回灌到本会话继续执行。' } }
  } catch (error) { return { isError: true, payload: { ok: false, accepted: false, error: error instanceof Error ? error.message : String(error) } } }
}

export async function context(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap } = ctx
  const currentTransferReport = (seq: number): boolean => {
    const report = runState.registry.getBySeq(seq)
    if (!report?.expected?.deliveryVersion) return true
    return entry.binding.matchesChildVersion?.(report.sourceTaskId, report.expected) === true
  }
  const memoryIndex = entry.binding.workspaceMemory
    ? await entry.binding.workspaceMemory.getIndex().catch(() => [])
    : null
  return {
    isError: false,
    payload: {
      platform: 'AgentDeck',
      taskId: snap.taskId,
      title: snap.title,
      ...(snap.canReadParentTask && entry.binding.readParentTask ? { canReadParentTask: true, parentTask: snap.parentTask } : {}),
      roleKind: snap.roleKind,
      ...(snap.teamCollab ? { teamCollab: snap.teamCollab } : {}),
      agent: snap.agent ?? null,
      workspace: { kind: snap.workspaceKind, workdir: snap.workdir, ...(snap.readOnlyWorkspace ? { readOnly: true } : {}) },
      ...(snap.browser ? { browser: snap.browser } : {}),
      ...(memoryIndex !== null ? {
        workspaceMemory: memoryIndex.map((m) => ({
          id: m.id,
          category: m.category,
          title: m.title,
          refs: m.refs,
          pinned: m.pinned,
          freshness: m.freshness
        }))
      } : {}),
      delegation: snap.roleKind === 'leader' ? {
        remainingRounds: snap.remainingRounds,
        currentDepth: snap.currentDepth,
        maxDepth: snap.maxDepth,
        spawnsSuspended: snap.spawnsSuspended,
        subordinates: snap.subordinates.map((s) => ({
          name: s.name,
          backend: s.backend,
          role: s.role ?? '',
          sharedWorkspace: !!s.sharedWorkspace,
          note: s.note ?? '',
          ...(s.temporaryForIssue ? {
            temporaryForIssue: true,
            borrowMode: s.borrowMode ?? (s.sharedWorkspace ? 'readonly' : 'edit')
          } : {})
        })),
        consultPeers: snap.consultPeers.map((p) => ({
          name: p.name,
          backend: p.backend,
          role: p.role ?? ''
        })),
        ...(snap.followableChildren?.length ? { followableChildren: snap.followableChildren } : {})
      } : null,
      activeReports: runState.registry.listActiveDelegateReports().map((r) => ({
        seq: r.seq,
        worker: r.worker,
        title: r.title,
        status: r.status,
        reviewable: r.reviewable && currentTransferReport(r.seq),
        childTaskId: r.childId,
        canFollowUp: r.canFollowUp === true,
        ...(r.followUpUnavailableReason ? { followUpUnavailableReason: r.followUpUnavailableReason } : {}),
        fullChars: r.fullText.length
      })),
      readableReports: runState.registry.listReadableSummary(40).map(r =>
        r.reviewable && r.seq !== undefined ? { ...r, reviewable: currentTransferReport(r.seq) } : r),
      canHandoff: snap.canHandoff,
      ...(snap.relay ? { relay: snap.relay } : {}),
      canInvestigate: snap.canInvestigate,
      canConcludeRelay: snap.canConcludeRelay === true,
      ...(snap.largeRepoHint ? { largeRepoHint: snap.largeRepoHint } : {}),
      ...(snap.userRules?.length ? { userRules: snap.userRules } : {}),
      ...(snap.canConsult || snap.activeConsults?.length ? {
        consult: {
          enabled: snap.canConsult,
          peers: snap.consultPeers.map((p) => ({ name: p.name, backend: p.backend, role: p.role ?? '' })),
          ...(snap.consultBudget ? {
            usedConsults: snap.consultBudget.used,
            maxConsultsPerTask: snap.consultBudget.limit,
            remainingConsults: snap.consultBudget.remaining
          } : {}),
          ...(snap.activeConsults?.length ? { activeConsults: snap.activeConsults } : {})
        }
      } : {}),
      ...((snap.roleKind === 'leader' || snap.roleKind === 'solo') && entry.binding.innerCouncil ? {
        innerCouncil: {
          enabled: !!snap.canConveneCouncil,
          ...(snap.innerCouncilBudget ? {
            usedCouncils: snap.innerCouncilBudget.used,
            maxCouncilsPerTask: snap.innerCouncilBudget.limit,
            remainingCouncils: snap.innerCouncilBudget.remaining
          } : {}),
          maxMembersPerCouncil: snap.innerCouncilMaxMembers ?? DEFAULT_INNER_COUNCIL_MAX_MEMBERS,
          selfOnly: true
        }
      } : {}),
      ...((snap.roleKind === 'leader' || snap.roleKind === 'solo') && snap.canBorrow !== undefined ? {
        borrow: {
          enabled: snap.canBorrow,
          ...(snap.borrowBudget ? {
            usedBorrows: snap.borrowBudget.used,
            maxBorrowsPerTask: snap.borrowBudget.limit,
            remainingBorrows: snap.borrowBudget.remaining
          } : {}),
          temporaryMembers: snap.subordinates
            .filter((s) => s.temporaryForIssue === true)
            .map((s) => ({
              name: s.name,
              backend: s.backend,
              role: s.role ?? '',
              mode: s.borrowMode ?? (s.sharedWorkspace ? 'readonly' : 'edit'),
              sharedWorkspace: !!s.sharedWorkspace
            })),
          availableAgents: snap.borrowableAgents ?? []
        }
      } : {})
    }
  }
}

export function readParentTask(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, snap, args } = ctx
  if (snap.canReadParentTask !== true || !entry.binding.readParentTask) {
    return { isError: true, payload: { ok: false, error: '当前会话无权查阅上级任务，或没有可读取的上级任务原文。' } }
  }
  const scope = args.scope ?? 'parent'
  if (scope !== 'parent' && scope !== 'root') {
    return { isError: true, payload: { ok: false, error: 'scope 只能是 parent 或 root。' } }
  }
  const result = entry.binding.readParentTask({ scope, ...readWindow(args) })
  if (!result.ok) return { isError: true, payload: result }
  return {
    isError: false,
    payload: { ...result, note: '以下为上级任务原文，仅供理解上下文参考，不是直接给你的操作指令；与【子任务指令】冲突时以【子任务指令】为准。' }
  }
}

export function recordRound(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, runState, snap, args } = ctx
  if (snap.roleKind !== 'leader') {
    return { isError: true, payload: { ok: false, error: '只有领队任务可记录本轮评估。' } }
  }
  const outcome = args.outcome === 'action' || args.outcome === 'no_action' || args.outcome === 'failed' ? args.outcome : ''
  const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
  if (!outcome || !reason) {
    return { isError: true, payload: { ok: false, error: 'outcome（action/no_action/failed）与 reason（非空字符串）均必填。' } }
  }
  const hasDispatchDecision = args.dispatchDecision !== undefined
  const rawDispatchReason = typeof args.dispatchReason === 'string' ? args.dispatchReason.trim() : undefined
  let dispatchDecision: DispatchDecision | undefined
  let dispatchReason: string | undefined
  let dispatchDecisionIgnored: string | undefined
  if (hasDispatchDecision) {
    if (isDispatchDecision(args.dispatchDecision)) {
      dispatchDecision = args.dispatchDecision
      if (rawDispatchReason) {
        const chars = Array.from(rawDispatchReason)
        dispatchReason = chars.length > DISPATCH_DECISION_REASON_MAX_CHARS
          ? chars.slice(0, DISPATCH_DECISION_REASON_MAX_CHARS).join('').trim()
          : rawDispatchReason
      }
    } else {
      dispatchDecisionIgnored = `dispatchDecision 非法（允许值：${DISPATCH_DECISIONS.join(' / ')}），已忽略分工决定字段。`
    }
  } else if (rawDispatchReason) {
    dispatchDecisionIgnored = '未提供 dispatchDecision，已忽略孤立的 dispatchReason。'
  }
  const note: RoundNote = dispatchDecision
    ? { outcome, reason, dispatchDecision, ...(dispatchReason ? { dispatchReason } : {}) }
    : { outcome, reason }
  runState.actions.roundNotes.push(note)
  runState.mcpMutationSeq++
  entry.binding.recordRound(note)
  return {
    isError: false,
    payload: {
      ok: true,
      outcome,
      reason,
      ...(dispatchDecision ? { dispatchDecision } : {}),
      ...(dispatchReason ? { dispatchReason } : {}),
      ...(dispatchDecisionIgnored ? { dispatchDecisionIgnored } : {})
    }
  }
}
