export type MonitorKind = 'child-task' | 'dispatch-ack' | 'background-task' | 'turn' | 'tool-call' | 'worktree-build' | 'external-process'
export type MonitorSignalKind = 'progress' | 'evidence' | 'transport' | 'heartbeat' | 'lease' | 'terminal' | 'verdict' | 'control'
export type MonitorEvidenceKind = 'target-status' | 'target-result' | 'target-query' | 'attributed-message' | 'tool-phase' | 'process-identity' | 'checkout-progress' | 'exit' | 'progress' | 'transport' | 'platform-heartbeat' | 'lease' | 'none'
export type MonitorLiveness = 'alive' | 'dead' | 'unknown'
export type MonitorProgress = 'advancing' | 'quiet' | 'stalled'
export type MonitorTargetOutcome = 'unknown' | 'running' | 'succeeded' | 'failed' | 'lost'
export type MonitorExit = 'settled' | 'woken' | 'capped' | 'inactive' | 'idle-expired' | 'released'
export type MonitorReasonCode = 'all-terminal' | 'target-lost' | 'target-dead' | 'wake-condition' | 'manual-complete' | 'total-cap' | 'idle-budget' | 'unknown-budget' | 'caller-inactive' | 'superseded' | 'user-stop' | 'shutdown' | 'disposed'

export interface MonitorIdentity { taskId: string; runId?: string; turnId?: string; generation?: number }
export interface MonitorTargetRef { type: MonitorKind; id: string; attempt?: number; runId?: string }
export interface MonitorSignal {
  kind: MonitorSignalKind
  identity: MonitorIdentity
  monitorId?: string
  target?: MonitorTargetRef
  ownerToken?: string
  at?: { monotonic: number; wall: number }
  evidence?: MonitorEvidenceKind
  fingerprint?: string
  outcome?: MonitorTargetOutcome
  /** 终态所属的目标运行身份（如子单 runId），与调用方 identity.runId 区分，供 H2 送达凭据核验 */
  targetRunId?: string
  control?: 'armed' | 'pause' | 'resume' | 'release' | 'owner-changed' | 'wake'
  releaseReason?: MonitorReasonCode
  verdict?: { exit: MonitorExit; reasonCode: MonitorReasonCode; detail?: string }
  detail?: string
}
export interface MonitorSignalPort { deliver(signal: MonitorSignal): void }
