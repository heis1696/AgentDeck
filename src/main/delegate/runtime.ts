// 委派会话内部共用件：运行时依赖包 rt、回灌渲染规格、子单版本期望。
import type { FeedbackBoundaryChannel, Task } from '../../shared/types'
import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import { deliveryVersion } from '../delivery-handoff'
import { taskReportVersion } from '../execution/feedback-journal'
import { RunBaseMergeTracker } from '../auto-merge'
import type { TaskExpectation } from '../store'
import type { BackendSession } from '../backends/types'
import type { PendingChildSummary } from '../prompts'
import type { AgentLike } from '../collab-types'
import type { ChildReportBodyInput } from './report'
import type { IssueCommentLike, DelegationContext, DelegationOutcome, DelegationLoopState } from './types'

export interface DelegateRenderSpec {
  seq: number
  childId: string
  workerLabel: string
  title: string
  status: string
  expected?: TaskExpectation
  bodyInput: ChildReportBodyInput
  overrideBody?: string
  followMeta?: { childId?: string; canFollowUp?: boolean; followUpUnavailableReason?: string; followUpTurn?: number }
}

export const childVersionExpectation = (c: Task): TaskExpectation => {
  const owner = effectiveDelegateOwner(c)
  return {
    status: c.status,
    runId: c.runId,
    executionOwner: c.executionOwner,
    attempt: c.attempt,
    endedAt: c.endedAt,
    reportVersionDigest: taskReportVersion(c),
    ...(owner ? { delegateOwnerRunId: owner } : {}),
    ...(c.deliveryHandoff ? { deliveryVersion: deliveryVersion(c) } : {})
  }
}

export const sameChildVersion = (a: TaskExpectation, b: TaskExpectation): boolean =>
  a.status === b.status
  && a.runId === b.runId
  && a.executionOwner === b.executionOwner
  && a.attempt === b.attempt
  && a.endedAt === b.endedAt
  && a.delegateOwnerRunId === b.delegateOwnerRunId
  && a.deliveryVersion === b.deliveryVersion
  && a.reportVersionDigest === b.reportVersionDigest

export interface DelegationSessionRuntime {
  readonly taskId: string
  readonly session: BackendSession
  readonly expected: TaskExpectation
  readonly ctx: DelegationContext
  readonly runId?: string
  readonly task: Task
  readonly team: AgentLike[]
  readonly subs: AgentLike[]
  readonly isMcp: boolean
  readonly hasRepo: boolean
  readonly baseBranch: string
  readonly autoMergeToBase: boolean
  readonly mergeTracker?: RunBaseMergeTracker
  readonly rosterText: string
  readonly state: DelegationLoopState
  scanTexts: string[]
  finalResponse: string
  turnNotesAlreadyLogged: boolean
  readonly active: () => boolean
  readonly checkActive: (preserveError?: unknown) => boolean
  readonly abandonedOutcome: () => DelegationOutcome
  readonly note: (text: string) => void
  readonly safeNote: (text: string) => void
  readonly safeAddIssueComment: (issueId: string, body: string) => IssueCommentLike | null
  readonly feedbackNote: (channel: FeedbackBoundaryChannel, text: string, feedbackId?: string) => void
  readonly sharesLeaderWorkspace: (child: Task) => boolean
  readonly childOwnsWorktree: (child: Task) => boolean
  readonly isChildSettled: (id: string) => boolean
  readonly isSettledFailure: (id: string) => boolean
  readonly syncMcpRoundReviews: () => ReturnType<NonNullable<DelegationContext['drainMcpRoundActions']>> | undefined
  readonly syncRound: (nextRound: number) => void
  readonly notifyPendingChildren: () => void
  readonly pendingRejections: () => string[]
  readonly acknowledgeRejections: (count: number) => void
  readonly buildPendingSummaries: () => PendingChildSummary[]
}
