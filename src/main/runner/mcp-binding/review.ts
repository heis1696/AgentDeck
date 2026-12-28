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
import { mergeChildToBase, type AutoMergeHostPorts, type ReviewMergeOutcome, type RunBaseMergeTracker } from '../../auto-merge'
import type { AgentBackend } from '../../backends/types'
import { decideChildReview, type ChildReviewPorts } from '../../child-review'
import { deliverySourceUnchanged } from '../../delivery-handoff'
import type { RunClaim } from '../../execution/identity'
import type { McpRunBinding } from '../../mcp-delegation-server'
import type { DispatchLedgerMutationResult, TaskExpectation, TaskStore } from '../../store'
import type { TeamEvolutionService } from '../../team-evolution'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { McpBindingContext } from './context'
import { resolveTaskReportCopyHint, type ReportCopyHintPorts } from './report-copy-hint'

export interface ReviewPorts extends ReportCopyHintPorts {
  readonly store: Pick<TaskStore, 'get' | 'list' | 'matches'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'ensureRecoveryAdoptedForRun' | 'recordProtectedBarrier'>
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
): Pick<McpRunBinding, 'submitReview' | 'matchesChildVersion' | 'resolveReportCopyHint' | 'recordRound' | 'recordDispatchFact'> {
  const { taskId, claim, backend, expected, getLiveContext } = ctx
  return {
    submitReview: async ({ childId, seq, verdict, note, expected: rawChildExpected }) => {
      if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      const decided = decideChildReview(ports.childReviewPorts(taskId, claim.runId, expected), {
        childId, seq, verdict, ...(note ? { note } : {}), ...(rawChildExpected ? { expected: rawChildExpected } : {})
      })
      if (!decided.ok) return decided
      const { child, expected: childExpected, childRunId: expectedChildRunId } = decided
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
      let merge: ReviewMergeOutcome | undefined
      if (verdict === 'pass' && ports.opts().autoMergeToBase === true) {
        if (childExpected && !ports.store.matches(childId, childExpected)) {
          return { ok: false, error: `子单 #${seq} 在审核合入前已进入新运行或归属已变化，取消自动合入` }
        }
        // P-2 正向恢复屏障：在即时合入之前写入 integration_started（共享合入函数内亦双保险覆盖）
        ports.dispatchRecovery.recordProtectedBarrier(taskId, ports.store.get(childId) ?? child, 'integration_started', expectedChildRunId)
        const tracker = ports.getOrCreateMergeTracker(taskId, claim.runId)
        merge = await mergeChildToBase(ports.autoMergePorts(), tracker, {
          leaderTaskId: taskId,
          childId,
          seq,
          expectedLeader: expected,
          ...(childExpected ? { expectedChild: childExpected } : {}),
          trigger: 'review_pass',
          isActive: () => ports.isCurrentRun(claim)
        })
      }
      return { ok: true, ...(workerReview ? { workerReview } : {}), ...(merge ? { merge } : {}) }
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
