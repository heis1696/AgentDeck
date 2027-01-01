// 单 Run 委派会话：组装运行时依赖 rt 与对外返回对象。
import { FEEDBACK_BOUNDARY_EVENT_TYPE, type FeedbackBoundaryChannel, type Task } from '../../shared/types'
import { RunBaseMergeTracker } from '../auto-merge'
import type { TaskExpectation } from '../store'
import { readTurnEndReason, type BackendSession } from '../backends/types'
import type { PendingChildSummary } from '../prompts'
import { branchHead, currentBranch, isGitRepo, sameWorktreePath } from '../git'
import { escapeProtocolLiterals } from '../execution/feedback-budget'
import { deriveWorkspaceKeySync, resolveActiveSubordinates } from '../../shared/team-evolution'
import { isSystemAgent } from '../../shared/triage'
import type { DelegateCall, AgentLike } from '../collab-types'
import { resolveTeamCollabRoster } from '../team-collab/roster'
import { integrationPolicy } from '../team-collab/policy'
import { stripDelegates, parseRoundNotes, stripRoundNotes, stripReviews } from './protocol'
import { MAX_TOTAL_ROUNDS, MAX_DEPTH } from './limits'
import type {
  DelegationContext,
  DelegationOutcome,
  DelegationLoopState,
  DelegationAdoptResult,
  DelegationWaitResult,
  DelegationSession
} from './types'
import type { DelegationSessionRuntime } from './runtime'
import { ancestorBudget } from './budget'
import { adoptDelegationTurn } from './adopt'
import { listTransferredDeliveries, approvedTransfers, transferableReviewEntries } from '../delivery-handoff'
import { feedbackRejections } from './rejections'
import { runDelegationWaitStep } from './wait-step'
import { finalizeDelegationSession } from './finalize'

const MAX_ROUNDS = 6

/**
 * 创建单 Run 级有状态委派会话（Batch 3 拆分）：
 * 将跨轮状态（reportedChildren / deliveredReportSeq / reviewVerdicts /
 * pendingChildren / Git 集成收尾态）显式持有于 DelegationSession，供外层 TurnCoordinator
 * 在「调查 → 咨询 → 脑内会议 → 派单」闭环中多次重入并在真正退出时执行唯一一次 Git 集成收尾。
 */
export async function createDelegationSession(
  taskId: string,
  session: BackendSession,
  expected: TaskExpectation,
  ctx: DelegationContext
): Promise<DelegationSession | null> {
  const { store, runner, pushEvent } = ctx
  const runId = expected.runId
  const active = () => store.matches(taskId, expected)
  const abandonedOutcome = (): DelegationOutcome => ({ rounds: 0, children: [], finalText: '', scanTexts: [] })
  if (!active()) return null
  const task = store.get(taskId)
  if (!task) return null
  const team = ctx.getTeam()
  // 共享目录/子单树归属按别名折叠判定（与 git.ts 路径键同源）：共享工作区与自有树
  // 的等值判断大小写敏感时，别名写法的 child.workdir 会被误判「独占树」或漏判共享，
  // 回收归属随之出错（共享目录误回收/自有树漏回收）
  const sharesLeaderWorkspace = (child: Task) => {
    const agent = team.find((candidate) => candidate.id === child.agentId)
    return (agent?.sharedWorkspace === true || child.borrow?.mode === 'readonly') && !!task.workdir && !!child.workdir
      && sameWorktreePath(child.workdir, task.workdir)
  }
  const childOwnsWorktree = (child: Task) => !!child.worktree && !!child.workdir
    && !sharesLeaderWorkspace(child)
    && child.worktree.ownerTaskId === child.id
    && sameWorktreePath(child.worktree.path, child.workdir)
  const me = team.find((a) => a.id === task.agentId)
  const workspaceKey = deriveWorkspaceKeySync(task.workdir, task.worktree?.repoDir)
  // 联合攻坚统一名单：root=自有队员+有效受邀队长、captain=自有队员剔除其他队长、worker=空；普通任务走原解析
  const collab = resolveTeamCollabRoster({ task, team, workspaceKey, getRootTask: (id) => store.get(id) })
  const subs = collab.subs ?? resolveActiveSubordinates(me, team, workspaceKey, { excludeSystemAgents: true })
  const extraSubs = ctx.getExtraSubordinates?.(task, me, subs).filter((agent) => !isSystemAgent(agent)) ?? []
  if (extraSubs.length) subs.push(...extraSubs)

  const note = (text: string) => {
    if (!active()) return
    const e = { ts: Date.now(), kind: 'status' as const, text }
    // A refused conditional append means this loop no longer owns the Run:
    // only an accepted event may reach host-side consumers.
    const full = store.appendEvent(taskId, e, expected)
    if (full) pushEvent(taskId, full)
  }
  // 回灌异常兜底留痕：绝不让次生磁盘读写/评论 EIO 覆盖原始结构化退场原因（如 background-wait-capped/degraded）
  const safeNote = (text: string) => {
    try { note(text) } catch (err) { console.error('[Delegate] fallback note failed', err) }
  }
  const safeAddIssueComment = (issueId: string, body: string) => {
    try { return ctx.addIssueComment?.(issueId, body) ?? null }
    catch (err) { console.error('[Delegate] fallback addIssueComment failed', err); return null }
  }
  /** 验身（可能经 store.matches() 触发磁盘重读）：若已有结构化退场原因且验身遭遇瞬态读 EIO，绝不得用读异常覆盖原 endReason；正常换代返回 false 照旧让位 */
  const checkActive = (preserveError?: unknown): boolean => {
    try {
      return active()
    } catch (err) {
      if (preserveError && readTurnEndReason(preserveError)) {
        console.error('[Delegate] active check read failed while preserving structured endReason', err)
        throw preserveError
      }
      throw err
    }
  }
  const feedbackNote = (channel: FeedbackBoundaryChannel, text: string, feedbackId?: string) => {
    if (!active()) return
    const e = {
      ts: Date.now(),
      kind: 'status' as const,
      type: FEEDBACK_BOUNDARY_EVENT_TYPE,
      text,
      data: { ...(feedbackId ? { feedbackId } : {}), channel, boundary: 'turn-start' as const }
    }
    const full = store.appendEvent(taskId, e, expected)
    if (full) pushEvent(taskId, full)
  }

  const transferred = task.transfer && runId ? transferableReviewEntries(store.list(), taskId, runId) : []
  // 首回合就审核通过的转接交付不再回灌，但收尾仍要合入
  const approved = task.transfer && runId && ctx.opts().autoMergeToBase === true ? approvedTransfers(store.list(), taskId, runId) : []
  const hasRepo = (subs.length > 0 || transferred.length > 0 || approved.length > 0) && task.workdir ? await isGitRepo(task.workdir) : false
  if (!active()) return null
  const baseBranch = hasRepo && task.workdir ? await currentBranch(task.workdir) : ''
  if (!active()) return null
  const autoMergeToBase = integrationPolicy(task, ctx.opts().autoMergeToBase) === 'ordinary-auto'
  const mergeTracker = autoMergeToBase
    ? (ctx.mergeTracker ?? new RunBaseMergeTracker(taskId, runId ?? ''))
    : undefined
  if (mergeTracker && hasRepo && task.workdir && baseBranch) {
    if (!mergeTracker.baseBranch) mergeTracker.baseBranch = baseBranch
    if (!mergeTracker.runBaseSha) {
      const initialSha = await branchHead(task.workdir, baseBranch)
      if (!active()) return null
      if (initialSha) mergeTracker.runBaseSha = initialSha
    }
  }

  const isMcp = ctx.transport === 'mcp'
  const { inherited, depth } = ancestorBudget(store, taskId)
  const maxDepth = ctx.opts().maxDepth ?? MAX_DEPTH
  const maxRounds = ctx.opts().maxRounds ?? MAX_ROUNDS
  const maxTotalRounds = ctx.opts().maxTotalRounds ?? MAX_TOTAL_ROUNDS
  const budget = Math.min(maxRounds, maxTotalRounds - inherited)

  const state: DelegationLoopState = {
    taskId,
    runId,
    depth,
    maxDepth,
    budget,
    hasRepo,
    baseBranch,
    rounds: 0,
    deliveredReportSeq: task.transfer ? listTransferredDeliveries(store.list(), taskId).length
      : task.teamCollab || task.teamCollabRef ? ctx.feedbackState?.registry.listActiveDelegateReports().length ?? 0 : 0,
    rejectedFeedbacks: 0,
    bailed: false,
    budgetTailCollected: false,
    finalized: false,
    abandoned: false,
    allChildren: [],
    reportedChildren: new Map<string, Task>(),
    deliveredChildExpectations: new Map<string, TaskExpectation>(),
    reviewVerdicts: new Map<string, { verdict: 'pass' | 'fail'; note?: string }>(),
    pendingChildren: new Map<string, DelegateCall>(),
    observeOnlyChildIds: new Set<string>()
  }

  state.allChildren.push(...approved.map(child => child.id))
  // Deliver through the existing report/review path, without starting old workers.
  for (const entry of transferred) {
    const child = store.get(entry.childId)
    if (!child) continue
    state.allChildren.push(child.id)
    state.pendingChildren.set(child.id, { to: entry.worker, prompt: child.prompt })
  }

  const pendingRejections = () => runner.peekDelegateRejections(taskId, runId)
  const acknowledgeRejections = (count: number) => {
    if (typeof runner.acknowledgeDelegateRejections === 'function') runner.acknowledgeDelegateRejections(taskId, runId, count)
  }
  const isChildSettled = (id: string): boolean => {
    const s = store.get(id)?.status
    if (s === undefined || s === 'done' || s === 'cancelled') return true
    if (s === 'failed') return !runner.hasPendingRetry?.(id)
    return false
  }
  const isSettledFailure = (id: string): boolean => store.get(id)?.status === 'failed' && !runner.hasPendingRetry?.(id)
  const syncMcpRoundReviews = () => {
    if (!isMcp) return undefined
    const mcpActions = ctx.drainMcpRoundActions?.()
    for (const r of mcpActions?.reviews ?? []) {
      state.reviewVerdicts.set(r.childId, { verdict: r.verdict, ...(r.note ? { note: r.note } : {}) })
    }
    return mcpActions
  }
  const syncRound = (nextRound: number) => {
    state.rounds = nextRound
    ctx.onRoundChange?.(nextRound)
  }
  const notifyPendingChildren = () => {
    ctx.onPendingChildrenChange?.([...state.pendingChildren.keys()])
  }
  const rosterText = subs.map((a) => `${a.name}（${a.backend}）`).join('、') || '当前为空'
  const buildPendingSummaries = (): PendingChildSummary[] => [...state.pendingChildren.entries()].map(([id, call]) => {
    const c = store.get(id)
    const worker = call?.to ?? c?.agentId ?? c?.backend ?? ''
    // worker 与标题都过协议字面量转义（防 M4 注入面），标题折叠换行成单行
    const title = (c?.title ?? call?.prompt ?? '').replace(/\s+/g, ' ').trim()
    return { worker: escapeProtocolLiterals(worker), title: escapeProtocolLiterals(title), status: c?.status ?? 'queued' }
  })

  const rt: DelegationSessionRuntime = {
    taskId,
    session,
    expected,
    ctx,
    runId,
    task,
    team,
    subs,
    isMcp,
    hasRepo,
    baseBranch,
    autoMergeToBase,
    mergeTracker,
    rosterText,
    state,
    scanTexts: [],
    finalResponse: '',
    turnNotesAlreadyLogged: false,
    active,
    checkActive,
    abandonedOutcome,
    note,
    safeNote,
    safeAddIssueComment,
    feedbackNote,
    sharesLeaderWorkspace,
    childOwnsWorktree,
    isChildSettled,
    isSettledFailure,
    syncMcpRoundReviews,
    syncRound,
    notifyPendingChildren,
    pendingRejections,
    acknowledgeRejections,
    buildPendingSummaries
  }

  return {
    state,
    syncTurnFeedback(responseText: string) {
      if (isMcp) {
        syncMcpRoundReviews()
        return
      }
      if (rt.turnNotesAlreadyLogged) {
        rt.turnNotesAlreadyLogged = false
        return
      }
      for (const n of parseRoundNotes(responseText)) {
        note(`领队评估：${n.outcome}${n.reason ? ' — ' + n.reason : ''}`)
      }
    },
    adoptTurn(currentScanTexts: readonly string[], latestResponse: string): Promise<DelegationAdoptResult> {
      return adoptDelegationTurn(rt, currentScanTexts, latestResponse)
    },
    async deliverRejections(): Promise<DelegationWaitResult> {
      if (!active()) {
        state.abandoned = true
        return { handled: false, abandoned: true }
      }
      const handled = await feedbackRejections(rt, state.pendingChildren.size ? buildPendingSummaries() : undefined)
      if (!active()) {
        state.abandoned = true
        return { handled: false, abandoned: true }
      }
      if (!handled) return { handled: false }
      return { handled: true, response: rt.finalResponse, delegationText: rt.scanTexts[0] ?? '', scanTexts: [...rt.scanTexts] }
    },
    waitAndDeliver() {
      return runDelegationWaitStep(rt)
    },
    hasChildren() {
      return state.allChildren.length > 0
    },
    hasPendingChildren() {
      return state.pendingChildren.size > 0
    },
    hasSettledFailure() {
      for (const id of state.pendingChildren.keys()) if (isSettledFailure(id)) return true
      return false
    },
    suspendSpawns() {
      runner.suspendDelegateSpawns?.(taskId)
    },
    formatFinalText(rawFinal: string) {
      return isMcp ? rawFinal.trim() : stripReviews(stripRoundNotes(stripDelegates(rawFinal)))
    },
    finalize(finalResponse: string, scanTexts: readonly string[]) {
      return finalizeDelegationSession(rt, finalResponse, scanTexts)
    }
  }
}
