import type { RelayTarget } from './relay-live'

/** Inspecting a stage and leaving feedback are independent of execution. */
export interface RelayReviewStage {
  stageTaskId: string
  stage: number
  title: string
  sessions: number[]
}
export interface RelayReviewScope extends RelayTarget {
  stageTaskId: string
  workVersion: string | null
  requirementVersion: number
  planVersion: number
}
export interface RelayReviewModel {
  agentId: string
  label: string
  model: string
  /** Safe origin, without credentials or query. */
  origin: string
  /** Opaque identity, changes with recipient configuration. */
  revision: string
}
export interface RelayReviewOverview {
  taskId: string
  stages: RelayReviewStage[]
  currentStageTaskId: string
  workspace: string
  models: RelayReviewModel[]
  /** Workspace switch, initially disabled. Each request still requires confirmation. */
  outbound: boolean
  policyRevision: string
  unavailable?: string
}
export interface RelayReviewQuestion {
  taskId: string
  stageTaskId: string
  agentId: string
  revision: string
  question: string
  /** Continue one completed exchange for this recipient and stage. */
  previousId?: string
}
export interface RelayReviewPreview {
  id: string
  scope: RelayReviewScope
  recipient: RelayReviewModel
  messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
}

export type RelayArtifactKind = 'plan' | 'decision' | 'change' | 'delivery' | 'report' | 'diff' | 'test' | 'screenshot' | 'review'
export interface RelayArtifactRef {
  taskId: string
  stageTaskId: string
  artifactId: string
  version: string
}
export interface RelayArtifact {
  /** Stable within the stage across revisions. */
  artifactId: string
  version: string
  kind: RelayArtifactKind
  title: string
  summary: string
  sourceTaskId: string
  sessionIndex: number
  runId?: string
  seq?: number
  planVersion: number
  requirementVersion: number
  provenance: string
  /** Local image reference. Never load directly. */
  imagePath?: string
  /** Recorded tool result, independent of later changes in user requirements. */
  outcome?: 'passed' | 'failed' | 'unknown'
  review?: 'current' | 'recheck' | 'scope_unknown'
}
export interface RelayArtifactDetail {
  text: string
  imageDataUrl?: string
  gap?: string
}
export interface RelayArtifactNote extends RelayArtifactRef {
  id: string
  title: string
  text: string
  at: number
  stale: boolean
}
export interface RelayArtifactList {
  items: RelayArtifact[]
  notes: RelayArtifactNote[]
  gaps: string[]
}

export type RelayReviewResult<T = void> = { ok: true; value: T; warning?: string } | { ok: false; error: string }
export interface RelayReviewApi {
  overview(taskId: string): Promise<RelayReviewResult<RelayReviewOverview>>
  policy(input: { taskId: string; policyRevision: string; outbound: boolean }): Promise<RelayReviewResult<RelayReviewOverview>>
  preview(input: RelayReviewQuestion): Promise<RelayReviewResult<RelayReviewPreview>>
  ask(input: { id: string; confirmed: true }): Promise<RelayReviewResult<{ answer: string }>>
  close(id: string): Promise<RelayReviewResult>
  /** The only route from this view into task execution. */
  promote(input: { id: string; instruction: string; confirmed: true }): Promise<RelayReviewResult>
  artifacts(input: { taskId: string; stageTaskId: string }): Promise<RelayReviewResult<RelayArtifactList>>
  detail(input: RelayArtifactRef): Promise<RelayReviewResult<RelayArtifactDetail>>
  annotate(input: RelayArtifactRef & { id: string; text: string }): Promise<RelayReviewResult<RelayArtifactNote>>
}
