/** One group per invited captain. The stable group id is the captain's Agent id. */
export interface TeamCollabGroup {
  captainId: string
  responsibility: string
  acceptance: string[]
  dependsOn: string[]
  /** Exact repository paths or trailing-slash directories, as in write-scope.ts. */
  writeScope: string[]
}

export interface TeamCollabPlan {
  groups: TeamCollabGroup[]
  coordinatorScope: string[]
  /** Exact paths. Ownership is determined by the unique covering scope. */
  sharedFiles: string[]
}

/** Only this request can come from the create form. The root agentId is the coordinator. */
export type TeamCollabRequest =
  | { mode: 'manual'; captainIds: string[]; plan: TeamCollabPlan }
  | { mode: 'negotiated'; captainIds: string[] }

export interface TeamCollabRef {
  rootTaskId: string
  groupId: string
  planVersion: number
  role: 'captain' | 'worker'
  /** Frozen at admission, even when the parent dispatch ledger rolls over. */
  writeScope?: string[]
}

/** Immutable evidence for one delivery, including a captain's own changes. */
export interface TeamCollabReview {
  parentTaskId: string
  parentRunId: string
  childTaskId: string
  childRunId: string
  planVersion: number
  baseSha: string
  sourceSha: string
  verdict: 'pass' | 'fail'
  integratedSha?: string
}

export interface TeamCollabProgress {
  groupId: string
  status: 'pending' | 'running' | 'blocked' | 'review' | 'integrated' | 'failed'
  taskId?: string
  runId?: string
  blocker?: string
}

/** Persisted on the root before touching Git. An uncertain result needs reconciliation. */
export interface TeamCollabIntent {
  kind: 'integrate' | 'deliver'
  planVersion: number
  ownerTaskId: string
  ownerRunId: string
  sourceTaskId: string
  sourceSha: string
  targetSha: string
  baseSha: string
}

export interface TeamCollab {
  version: 1
  mode: TeamCollabRequest['mode']
  captainIds: string[]
  /** Zero until the first negotiated plan is accepted. */
  planVersion: number
  plan?: TeamCollabPlan
  groups: TeamCollabProgress[]
  reviews: TeamCollabReview[]
  status: 'planning' | 'active' | 'blocked' | 'verifying' | 'ready' | 'needs_check' | 'delivered'
  baseline?: { repoDir: string; targetBranch: string; targetSha: string; replayBaseSha: string }
  verification?: { planVersion: number; runId: string; sha: string; evidence: string }
  intents: TeamCollabIntent[]
  detail?: string
}
