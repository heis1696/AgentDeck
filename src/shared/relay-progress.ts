/** Omitted on historical handoffs. Transfers are tracked separately. */
export type RelayMode = 'phase' | 'context'

export interface RelayTaskFields {
  continuousRelay?: boolean
  /** Incoming edge. Changing context keeps the same stage and opens a new session. */
  relayMode?: RelayMode
  /** Persist before sending the one automatic end-of-stage check. */
  relayRechecked?: boolean
  relayIntent?: { runId: string; at: number; brief: string; start: 'auto' | 'parked'; mode?: RelayMode; requirementVersion?: number }
  relayControl?: 'pause' | 'stop' | 'enable' | 'resume'
  relayPlans?: RelayPlanEntry[]
  relayProgress?: RelayProgress
  relayMessages?: import('./relay-live').RelayMessage[]
  relayActions?: import('./relay-live').RelayAction[]
  relayGuard?: import('./relay-live').RelayGuard
  relayResources?: import('./relay-live').RelayResources
}

/** 显式协议登记施工计划的入参（MCP 工具 agentdeck_register_relay_plan 与 Prompt 模式
 *  <relay-plan> 文本协议共用同一结构；消毒与上限见 src/main/relay-plan.ts） */
export interface RelayPlanCall {
  plan: string
  reason: string
  nextStep?: string
}

/** Immutable plan entries belong to their source Task. Follow-ups can open new
 * dispatch spans without changing the identity of the construction project. */
export interface RelayPlanEntry {
  version?: number
  at: number
  runId: string
  plan: string
  reason: string
  nextStep?: string
}

export interface RelayProgress {
  rootTaskId: string
  source: 'user' | 'leader' | 'handoff'
  startedAt: number
  reason: string
  stage: number
  stageTaskId: string
  /** One-based execution session in this lineage, including transfers. */
  sessionIndex?: number
  /** Diagnostic count of phase and context handoffs, excluding transfers. */
  handoffCount?: number
  planVersion: number
  requirementVersion: number
  state: 'active' | 'paused' | 'blocked' | 'finished' | 'stopped'
  latestEvidence?: string
  nextStep?: string
}

/** Only host-recorded inputs carry this discriminator. Older logs require
 * separate provenance checks before a user bubble counts as a revision. */
export type RelayInputOrigin = 'initial' | 'user' | 'system'

/** Disposition belongs to the successor; the original child and dispatch identities remain unchanged. */
export interface DeliveryHandoff {
  ownerTaskId: string
  ownerRunId?: string
  fromTaskId: string
  childRunId: string
  childVersion: string
  sourceHead?: string
  targetHead?: string
  targetBranch?: string
  transferredAt: number
  state: 'pending_review' | 'approved' | 'accepted' | 'rejected' | 'merged' | 'quarantined'
  promptDigest?: string
  priorVerdict?: 'pass' | 'fail'
  reason?: string
}

