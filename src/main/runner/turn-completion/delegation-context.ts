// 本回合委派会话：按角色判定能否派单，并组装 createDelegationSession 所需的 DelegationContext。
import { deriveWorkspaceKeySync, isSubordinateActiveForLeader } from '../../../shared/team-evolution'
import { mergeChildToBase } from '../../auto-merge'
import { mergeIssueBorrowedSubordinates } from '../../borrow-service'
import { decideChildReview } from '../../child-review'
import { transferableReviewEntries } from '../../delivery-handoff'
import type { AgentLike } from '../../collab-types'
import { createDelegationSession, parseDelegates } from '../../delegate'
import type { DelegationContext } from '../../delegate/types'
import { isOfficeTask } from '../../agent-sessions'
import { buildTurnAnchor } from '../../prompts'
import type { TaskExpectation } from '../../store'
import type { DelegationContextPorts } from './ports'
import type { TurnFrame, TurnState } from './turn-state'

export function canDelegateFor(ports: DelegationContextPorts, frame: TurnFrame, scanTexts: readonly string[]): boolean {
  const { taskId, task, isInvestigation, isRestrictedHost, isMcp } = frame
  if (isRestrictedHost || isInvestigation || task.backend === 'dsh') return false
  if (task.transfer && transferableReviewEntries(ports.store.list(), taskId, frame.claim.runId).length) return true
  const liveTeam = ports.team()
  const liveMe = liveTeam.find((a) => a.id === task.agentId)
  const liveSubs = (liveMe?.subordinates ?? [])
    .map((id) => liveTeam.find((a) => a.id === id))
    .filter((a): a is AgentLike => !!a && isSubordinateActiveForLeader(liveMe, a, deriveWorkspaceKeySync(task.workdir, task.worktree?.repoDir)))
  const hasIssueTempSubs = !!ports.borrowService() && !task.parentTaskId
    && ports.borrowService()!.listIssueMembers(ports.resolveTaskFamilyMeta(task).familyId, liveMe?.id).length > 0
  if (liveSubs.length > 0 || hasIssueTempSubs || ports.delegateLedger.seenKeyCount(taskId) > 0 || ports.delegateLedger.hasPendingSpawns(taskId)) return true
  if (!isMcp && task.agentId && (!liveMe || (liveMe.role && /队长|领队|captain|leader/i.test(liveMe.role)))
    && scanTexts.some((text) => text && parseDelegates(text).length > 0)) {
    return true
  }
  return false
}

function buildDelegationContext(ports: DelegationContextPorts, frame: TurnFrame, liveMe: AgentLike | undefined): DelegationContext {
  const { taskId, claim, task, expected, runState, isMcp } = frame
  return {
    canManageFamilyNotes: ports.hasFamilyNotesPort() && ports.familyNotePermission(task) === 'manage',
    store: ports.store,
    runner: ports.runner,
    getTeam: () => ports.team(),
    getExtraSubordinates: (task, me, baseSubs) => {
      if (!ports.borrowService() || task.parentTaskId || task.council || task.consult || task.borrow?.mode === 'readonly' || isOfficeTask(task)) return []
      const familyId = ports.resolveTaskFamilyMeta(task).familyId
      const issueMembers = ports.borrowService()!.listIssueMembers(familyId, me?.id)
      if (!issueMembers.length) return []
      const merged = mergeIssueBorrowedSubordinates(baseSubs, ports.team(), issueMembers, {
        availableBackends: new Set(ports.backendIds())
      })
      const baseIds = new Set(baseSubs.map((s) => s.id))
      return merged.filter((s) => !baseIds.has(s.id))
    },
    opts: () => ({
      mode: ports.opts().mode,
      notify: ports.opts().notify,
      maxParallel: Math.max(1, ports.opts().workerConcurrency ?? ports.opts().concurrency),
      maxRounds: ports.opts().delegateMaxRounds,
      maxTotalRounds: ports.opts().delegateMaxTotalRounds,
      maxDepth: ports.opts().delegateMaxDepth,
      autoMergeToBase: ports.opts().autoMergeToBase === true
    }),
    ...(ports.opts().autoMergeToBase === true ? {
      mergeTracker: ports.getOrCreateMergeTracker(taskId, claim.runId),
      onReviewPassMerge: (childId: string, seq: number, expectedChild?: TaskExpectation) => {
        const tracker = ports.getOrCreateMergeTracker(taskId, claim.runId)
        return mergeChildToBase(ports.autoMergePorts(), tracker, {
          leaderTaskId: taskId,
          childId,
          seq,
          expectedLeader: expected,
          ...(expectedChild ? { expectedChild } : {}),
          trigger: 'review_pass',
          isActive: () => ports.isCurrentRun(claim)
        })
      }
    } : {}),
    pushTask: (id) => ports.pushTask(id),
    pushEvent: (id, e) => ports.pushEvent(id, e),
    onWaitStart: (info) => ports.suspendForWait(taskId, claim, info),
    onWaitEnd: () => ports.resumeFromWait(taskId, claim),
    onRuntimePhase: (phase, detail, blocker) => {
      if (ports.isCurrentRun(claim)) {
        ports.runtimeStatus?.setPhase(taskId, phase, { runId: claim.runId, detail, blocker })
      }
    },
    monitorManager: ports.monitorManager,
    emitHostMonitorEvent: (id, event, exp) => ports.emitHostMonitorEvent(id, event, exp),
    applyReview: (input) => decideChildReview(ports.childReviewPorts(taskId, claim.runId, expected), input),
    addIssueComment: (issueId, text) => ports.addIssueComment(issueId, text),
    sendChildSummaryTurn: (childId, content) => ports.sendChildSummaryTurn(childId, content),
    canFollowUpChild: (child) => ports.childFollowUpGate(child),
    transport: isMcp ? 'mcp' : 'prompt',
    collabProtocol: ports.resolveSessionCollabProtocol(taskId, 'reuse'),
    recordIntegrationBarrier: (child, childRunId, barrierLeaderTaskId) => {
      ports.dispatchRecovery.recordProtectedBarrier(barrierLeaderTaskId ?? child.parentTaskId ?? taskId, child, 'integration_started', childRunId)
    },
    persistReportCopy: (input) => ports.persistFeedbackCopy(input),
    peekFamilyNotesDelta: () => ports.peekFamilyNotesDelta(taskId),
    commitFamilyNotesVersion: (version) => ports.commitFamilyNotesVersion(taskId, version),
    manageRoundsExternally: true,
    onRoundChange: (round) => {
      // 仅更新内存预算，待闭环收尾（仍持有当前 Run 时）再单点落库 Task.roundsUsed，
      // 避免被取消/替换的旧 Run 在等待子单前提前发布 roundsUsed。
      runState.budget.delegateRounds = round
    },
    onFeedbackTurnSent: (count) => {
      runState.budget.feedbackTurns += count
    },
    onPendingChildrenChange: (ids) => {
      runState.pendingDelegateChildIds.clear()
      for (const id of ids) runState.pendingDelegateChildIds.add(id)
    },
    ...(isMcp ? {
      setMcpActiveReports: (reports) => {
        runState.registry.registerDelegateBatch(
          reports.map((entry) => ({ ...entry, ownerRunId: claim.runId })),
          { replaceReviewWindow: true }
        )
        ports.mcpServer.setActiveReports(taskId, claim.runId, reports)
      },
      drainMcpRoundActions: () => ports.mcpServer.drainRoundFeedbackActions(taskId, claim.runId)
    } : {}),
    buildTurnAnchor: ({ remainingRounds, activeReportSeqs }) => {
      const latestTask = ports.store.get(taskId) ?? task
      const curTeam = ports.team()
      const curMe = curTeam.find((a) => a.id === latestTask.agentId)
      const liveWsKey = ports.taskScopes.peek(taskId)?.workspaceKey ?? deriveWorkspaceKeySync(latestTask.workdir, latestTask.worktree?.repoDir)
      const liveSubs = (curMe?.subordinates ?? [])
        .map((id) => curTeam.find((a) => a.id === id))
        .filter((a): a is AgentLike => !!a && isSubordinateActiveForLeader(curMe, a, liveWsKey))
      return buildTurnAnchor({
        agentName: curMe?.name ?? liveMe?.name,
        roleLabel: curMe?.role || liveMe?.role || '领队',
        transport: isMcp ? 'mcp' : 'prompt',
        remainingRounds,
        subordinates: liveSubs,
        activeReportSeqs
      })
    }
  }
}

export async function ensureDelegation(ports: DelegationContextPorts, frame: TurnFrame, state: TurnState, scanTexts: readonly string[]): Promise<boolean> {
  if (state.delegationSession) return true
  if (!canDelegateFor(ports, frame, scanTexts)) return false
  const liveTeam = ports.team()
  const liveMe = liveTeam.find((a) => a.id === frame.task.agentId)
  state.delegationSession = await createDelegationSession(frame.taskId, frame.session, frame.expected, buildDelegationContext(ports, frame, liveMe))
  return state.delegationSession !== null
}
