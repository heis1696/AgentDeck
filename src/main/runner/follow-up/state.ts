// 单次续聊的数据类型。
import type { RecoveryHandoffTicket } from '../../../shared/dispatch-identity'
import type { ExecutionOwner, PendingFollowUp, Task, TaskEvent, ThinkingLevel, ThinkingSource } from '../../../shared/types'
import type { IpcResultCode } from '../../../shared/contracts'
import type { AgentBackend, BackendTurnEndReason } from '../../backends/types'
import type { RunFeedbackState } from '../../execution/feedback-store'
import type { RunClaim } from '../../execution/identity'
import type { TurnHostContext } from '../turn-host'

export interface PendingAttempt {
  taskId: string
  item: PendingFollowUp & { attemptId: string; fingerprint: string; owner: ExecutionOwner }
  guard(task: Task, list: Task[]): boolean
}

export type FollowUpOptions = { pendingAttempt?: PendingAttempt; relay?: boolean; origin?: 'user'; collectFinal?: boolean; consultDepth?: number; wait?: boolean; meetingTurn?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string; skipTriage?: boolean; onExecution?: (identity: { taskId: string; runId: string; turnId: string }) => void }

export type FollowUpInternalOptions = { supersededPreviousRun?: boolean }

export type FollowUpResult = { ok: boolean; error?: string; code?: IpcResultCode; finalText?: string; sessionInvalid?: boolean }

export type FollowUpTurnResult = { ok: boolean; error?: string; finalText?: string; sessionInvalid?: boolean }

/** 准入通过后定型 */
export interface AdmittedFollowUp {
  readonly taskId: string
  readonly task: Task
  readonly message: string
  readonly opts: FollowUpOptions | undefined
  readonly backend: AgentBackend
  readonly hostCtx: TurnHostContext
  readonly wantsHandoff: boolean
  readonly baseFollowUpContent: string
}

/** 认领成功后定型 */
export interface ClaimedFollowUp extends AdmittedFollowUp {
  readonly claim: RunClaim
  readonly userEvent?: TaskEvent | null
  readonly runFeedbackState: RunFeedbackState
  readonly reservedTicket: RecoveryHandoffTicket | null
}

/** 归属已换手或会议已停止时返回失败结果，否则 null */
export type AbortIfInactive = () => Promise<{ ok: false; error: string } | null>

/** 回合失败的统一收口。返回是否保留了会话 */
export type FailFollowUp = (error: string, endReason: BackendTurnEndReason | undefined) => Promise<boolean>
