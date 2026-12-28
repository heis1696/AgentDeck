// 单次 completeTurn 的回合内数据：TurnFrame 在回合开头定型，TurnState 是本回合唯一的可变状态。
// 两者只随本次调用创建；各步骤使用时从对象上读取，不解构成旧值。
import type { Task } from '../../../shared/types'
import type { BackendSession } from '../../backends/types'
import type { InvestigateCall } from '../../collab-types'
import type { DelegationSession } from '../../delegate'
import type { RunFeedbackState } from '../../execution/feedback-store'
import type { RunClaim } from '../../execution/identity'
import type { TaskExpectation } from '../../store'

export interface TurnFrame {
  readonly taskId: string
  readonly session: BackendSession
  readonly claim: RunClaim
  readonly task: Task
  readonly expected: TaskExpectation
  readonly runState: RunFeedbackState
  readonly consultDepth: number
  readonly isInvestigation: boolean
  readonly isRestrictedHost: boolean
  readonly isMcp: boolean
  readonly canCouncil: boolean
  readonly canBorrow: boolean
  readonly canInvestigate: boolean
  readonly canConsult: boolean
}

export interface TurnState {
  investigateTurns: number
  // 被在途派单终局失败唤醒而让位的调查：保留原调用与已建子单，下一轮续等（绝不重复建单）
  parkedInvestigate: { calls: InvestigateCall[]; spawned: Map<number, string> } | null
  borrowTurns: number
  councilTurns: number
  consultRounds: number
  delegationSession: DelegationSession | null

  readonly seenInvestigates: Set<string>
  readonly notedBrokenInvestigates: Set<string>
  readonly notedMcpInvestigateLiterals: Set<string>
  readonly seenConsults: Set<string>
  readonly notedBrokenConsults: Set<string>
}

export function createTurnState(): TurnState {
  return {
    investigateTurns: 0,
    parkedInvestigate: null,
    borrowTurns: 0,
    councilTurns: 0,
    consultRounds: 0,
    delegationSession: null,
    seenInvestigates: new Set<string>(),
    notedBrokenInvestigates: new Set<string>(),
    notedMcpInvestigateLiterals: new Set<string>(),
    seenConsults: new Set<string>(),
    notedBrokenConsults: new Set<string>()
  }
}
