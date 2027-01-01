// MCP 子单审核、报告副本线索、领队轮次评估与派单事实落账。
import {
  clampDispatchText,
  DISPATCH_DECISION_REASON_MAX_CHARS,
  isDispatchDecision,
  recordDispatchDecision,
  recordDispatchRejection,
  type DispatchLedger
} from '../../../shared/dispatch-identity'
import type { ProtocolActionData, Task } from '../../../shared/types'
import type { AutoMergeHostPorts, RunBaseMergeTracker } from '../../auto-merge'
import type { AgentBackend } from '../../backends/types'
import { decideChildReview, type ChildReviewPorts } from '../../child-review'
import { deliverySourceUnchanged } from '../../delivery-handoff'
import { confirmDelivery } from '../../confirm-delivery'
import { inspectLeaderDelivery } from '../../git-ui/leader-delivery'
import { countUnmergedApprovals, mergeApprovedDeliveries, readReviewSources, trackReview } from '../../delivery-merge'
import type { RunClaim } from '../../execution/identity'
import type { McpRunBinding } from '../../mcp-delegation-server'
import type { DispatchLedgerMutationResult, TaskExpectation, TaskStore } from '../../store'
import type { TeamEvolutionService } from '../../team-evolution'
import { mergeTeamCollabReviews } from '../../team-collab/integrate'
import { requiresTeamCollabReview, submitTeamCollabReview, type TeamCollabActor } from '../../team-collab/review'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { McpBindingContext } from './context'
import { resolveTaskReportCopyHint, type ReportCopyHintPorts } from './report-copy-hint'

export interface ReviewPorts extends ReportCopyHintPorts {
  readonly store: Pick<TaskStore, 'get' | 'list' | 'matches'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'ensureRecoveryAdoptedForRun'>
  isCurrentRun(claim: RunClaim): boolean
  opts(): { autoMergeToBase?: boolean }
  readonly teamEvolution: TeamEvolutionService | null
  childReviewPorts(taskId: string, runId: string, expected: TaskExpectation): ChildReviewPorts
  autoMergePorts(): AutoMergeHostPorts
  getOrCreateMergeTracker(taskId: string, runId: string): RunBaseMergeTracker
  isDispatchIdentityExempt(task: Task): boolean
  isLeaderCapable(task: Task, backend: AgentBackend | undefined): boolean
  ensureSpanProjectionIfCurrent(
    ledger: DispatchLedger | undefined,
    task: Task,
    spanId: string,
    opts: { runId?: string; leaderCapable?: boolean; exempt?: boolean }
  ): DispatchLedger | undefined
  mutateDispatchLedgerBestEffort(
    taskId: string,
    spanId: string | undefined,
    reducer: (ledger: DispatchLedger | undefined, task: Task) => DispatchLedger | undefined,
    opts?: { leaderCapable?: boolean; exempt?: boolean; runId?: string }
  ): DispatchLedgerMutationResult
  emitProtocolAction(taskId: string, action: ProtocolActionData, text: string, expected?: TaskExpectation): void
}

export function createReviewHandlers(
  ctx: McpBindingContext,
  ports: ReviewPorts
): Pick<McpRunBinding, 'submitReview' | 'mergeReviewed' | 'confirmDelivery' | 'matchesChildVersion' | 'resolveReportCopyHint' | 'recordRound' | 'recordDispatchFact'> {
  const { taskId, claim, backend, expected, getLiveContext } = ctx
  const actor: TeamCollabActor = { taskId, runId: claim.runId, expected, isActive: () => ports.isCurrentRun(claim) }
  const collabReviewSeqs = new Map<string, number>()
  return {
    submitReview: async ({ childId, seq, verdict, note, expected: rawChildExpected }) => {
      if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      const collab = requiresTeamCollabReview(ports.store.get(taskId), ports.store.get(childId))
      const tracker = !collab && ports.opts().autoMergeToBase === true ? ports.getOrCreateMergeTracker(taskId, claim.runId) : undefined
      const before = ports.store.get(childId)?.deliveryReview?.at
      const read = tracker && verdict === 'pass' ? await readReviewSources(ports.store, tracker, { leaderTaskId: taskId, childId, seq }) : undefined
      const latest = ports.store.get(childId)?.deliveryReview
      if (read && latest?.verdict === 'fail' && latest.at !== before) return { ok: false, error: `子单 #${seq} 刚被另一次审核退回，本次通过未记录` }
      const childPorts = ports.childReviewPorts(taskId, claim.runId, expected)
      const input = {
        childId, seq, verdict, ...(note ? { note } : {}), ...(rawChildExpected ? { expected: rawChildExpected } : {}),
        ...(read ? { sources: read.sources, targetBranch: read.targetBranch } : {})
      }
      const decided = collab
        ? await submitTeamCollabReview(ports.autoMergePorts(), actor, childPorts, input)
        : decideChildReview(childPorts, input)
      if (!decided.ok) return decided
      const { child, expected: childExpected } = decided
      if (collab) collabReviewSeqs.set(childId, seq)
      let workerReview: { total: number; failed: number; highFailureAlert: boolean } | undefined
      if (verdict === 'fail' && ports.teamEvolution && child.agentId) {
        const live = getLiveContext()
        const leaderId = live?.host.me?.id
        if (leaderId) {
          const reviews = ports.teamEvolution.getReviews(leaderId, child.agentId, live.host.workspaceKey || undefined)
          const matched = reviews.ok ? reviews.workers?.find((w) => w.id === child.agentId) : undefined
          if (matched) {
            workerReview = {
              total: matched.summary.total,
              failed: matched.summary.failed,
              highFailureAlert: matched.summary.highFailureAlert
            }
          }
        }
      }
      const pendingMerge = ('pendingMerge' in decided && decided.pendingMerge === true) || (!!tracker && trackReview(ports.store, tracker, {
        leaderTaskId: taskId, childId, seq, verdict, ...(childExpected ? { expected: childExpected } : {}), ...(read ? { read } : {})
      }))
      return { ok: true, ...(workerReview ? { workerReview } : {}), ...(pendingMerge ? { pendingMerge } : {}) }
    },
    mergeReviewed: async () => {
      if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
      if (requiresTeamCollabReview(ports.store.get(taskId))) {
        ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
        return mergeTeamCollabReviews(ports.autoMergePorts(), actor, childId => collabReviewSeqs.get(childId))
      }
      if (ports.opts().autoMergeToBase !== true) {
        return { ok: false, error: '用户已关闭自动合入，已通过的交付会在收尾时保存到集成分支' }
      }
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      const tracker = ports.getOrCreateMergeTracker(taskId, claim.runId)
      const results = await mergeApprovedDeliveries(ports.autoMergePorts(), tracker, {
        leaderTaskId: taskId, expectedLeader: expected, isActive: () => ports.isCurrentRun(claim)
      })
      if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效，未完成的合入会在任务结束后重试' }
      return { ok: true, results: results.map(({ seq, outcome }) => ({ seq, ...outcome })), remaining: countUnmergedApprovals(ports.autoMergePorts().store, tracker) }
    },
    confirmDelivery: async input => {
      if (requiresTeamCollabReview(ports.store.get(taskId))) return { ok: false, error: '联合攻坚交付只能按计划审核并显式合入' }
      const isActive = () => ports.isCurrentRun(claim) && ports.opts().autoMergeToBase === true
      if (!isActive()) return { ok: false, error: '运行已失效或自动合入已关闭' }
      return confirmDelivery({
        ports: ports.autoMergePorts(), tracker: ports.getOrCreateMergeTracker(taskId, claim.runId),
        expectedLeader: expected, isActive, inspect: inspectLeaderDelivery
      }, input)
    },
    matchesChildVersion: (childId, childExpected) => {
      if (!ports.store.matches(childId, childExpected)) return false
      const child = ports.store.get(childId)
      return !!child && deliverySourceUnchanged(child)
    },
    resolveReportCopyHint: (req) => resolveTaskReportCopyHint(ports, taskId, req),
    recordRound: (roundNote) => {
      if (!ports.isCurrentRun(claim)) return
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      const outcome: 'action' | 'no_action' | 'failed' =
        roundNote.outcome === 'action' || roundNote.outcome === 'no_action' || roundNote.outcome === 'failed'
          ? roundNote.outcome
          : 'action'
      const validDecision = isDispatchDecision(roundNote.dispatchDecision) ? roundNote.dispatchDecision : undefined
      const cleanDispatchReason = validDecision && typeof roundNote.dispatchReason === 'string'
        ? clampDispatchText(roundNote.dispatchReason, DISPATCH_DECISION_REASON_MAX_CHARS)
        : ''
      if (validDecision) {
        const current = ports.store.get(taskId)
        if (current && !ports.isDispatchIdentityExempt(current)) {
          const spanId = current.requestSpanId?.trim()
          if (spanId) {
            const leaderCapable = ports.isLeaderCapable(current, backend)
            ports.mutateDispatchLedgerBestEffort(
              taskId,
              spanId,
              (ledger, latestTask) => {
                const base = ports.ensureSpanProjectionIfCurrent(ledger, latestTask, spanId, {
                  runId: claim.runId,
                  leaderCapable,
                  exempt: false
                })
                return recordDispatchDecision(base, {
                  requestSpanId: spanId,
                  value: validDecision,
                  ...(cleanDispatchReason ? { reason: cleanDispatchReason } : {}),
                  at: Date.now(),
                  runId: claim.runId
                })
              },
              { leaderCapable, exempt: false, runId: claim.runId }
            )
          }
        }
      }
      ports.emitProtocolAction(
        taskId,
        {
          kind: 'round',
          outcome,
          ...(roundNote.reason ? { reason: roundNote.reason } : {}),
          ...(validDecision ? { dispatchDecision: validDecision } : {}),
          ...(cleanDispatchReason ? { dispatchReason: cleanDispatchReason } : {})
        },
        `领队评估：${roundNote.outcome}${roundNote.reason ? ' — ' + roundNote.reason : ''}`,
        expected
      )
    },
    recordDispatchFact: (fact) => {
      if (!ports.isCurrentRun(claim)) return
      if (fact.kind !== 'dispatch_rejected') return
      const current = ports.store.get(taskId)
      if (!current || ports.isDispatchIdentityExempt(current)) return
      const spanId = current.requestSpanId?.trim()
      if (!spanId) return
      const leaderCapable = ports.isLeaderCapable(current, backend)
      const at = typeof fact.at === 'number' && Number.isFinite(fact.at) && fact.at >= 0 ? fact.at : Date.now()
      ports.mutateDispatchLedgerBestEffort(
        taskId,
        spanId,
        (ledger, latestTask) => {
          const base = ports.ensureSpanProjectionIfCurrent(ledger, latestTask, spanId, {
            runId: claim.runId,
            leaderCapable,
            exempt: false
          })
          return recordDispatchRejection(base, {
            requestSpanId: spanId,
            code: fact.code,
            ...(fact.reason ? { reason: fact.reason } : {}),
            at
          })
        },
        { leaderCapable, exempt: false, runId: claim.runId }
      )
    }
  }
}
