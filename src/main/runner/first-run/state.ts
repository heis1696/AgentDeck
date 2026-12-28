// 单次首跑的数据：FirstRunFrame 在认领后定型，FirstRunProgress 是本次运行唯一的可变状态。
// 各步骤使用时从对象上读取，不解构成旧值。
import type { RecoveryHandoffTicket } from '../../../shared/dispatch-identity'
import type { Task, ThinkingLevel } from '../../../shared/types'
import type { AgentBackend, BackendSession, BackendSessionEvents, BackendTurnEndReason, BackendTurnResult } from '../../backends/types'
import type { RunClaim, TurnRecord } from '../../execution/identity'
import type { SessionTurnRouter } from '../../execution/session-turn-router'
import type { FlowNode, FlowState } from '../../pipeline/flow'
import type { TurnHostContext } from '../turn-host'

export type RunState = FlowState & { session?: BackendSession; result?: BackendTurnResult; errorEndReason?: BackendTurnEndReason; benign?: boolean; resolvedThinking?: ThinkingLevel; firstTurnPromise: Promise<BackendTurnResult> }

export interface FirstTurn {
  turnRecord: TurnRecord
  turnPromise: Promise<BackendTurnResult>
}

export class FirstRunProgress {
  router: SessionTurnRouter | undefined
  state!: RunState
  flowNodes!: FlowNode<RunState>[]
  firstTurnState!: FirstTurn
  sentinel!: { timeout: Promise<BackendTurnResult>; cancel: () => void }
  failReasonPrefix: string | null = null
}

/** 认领成功时定型 */
export interface ClaimedFirstRun {
  readonly taskId: string
  /** 认领前的任务快照 */
  readonly task: Task
  /** 认领提交后的记录 */
  readonly claimed: Task
  readonly backend: AgentBackend
  readonly runId: string
  readonly claim: RunClaim
}

/** 启动节点与分诊用到的运行坐标 */
export interface FirstRunFrame extends ClaimedFirstRun {
  readonly hostCtx: TurnHostContext
  readonly reservedTicket: RecoveryHandoffTicket | null
  readonly retryParentRunId: string | undefined
  readonly runGen: number
  readonly router: SessionTurnRouter
  readonly channel: BackendSessionEvents
  readonly nativeSystemPrompt: string | undefined
  openFirstTurn(): FirstTurn
}
