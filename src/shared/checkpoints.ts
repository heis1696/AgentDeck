import type { RelayAction } from './relay-live'

export interface Checkpoint {
  id: string
  kind: 'turn' | 'stage' | 'worker'
  label: string
  sourceTaskId: string
  stageTaskId: string
  stage: number
  sessionIndex: number
  /** Last included event of the source session. Worker entries identify the delivery separately. */
  throughSeq: number
  workerTaskId?: string
  runId?: string
}
export interface CheckpointFile {
  id: string
  path: string
  restorable: boolean
  reason: string
  diff?: string
}
export interface CheckpointRef {
  taskId: string
  checkpointId: string
}
export interface CheckpointPreview {
  point: Checkpoint
  revision: string
  conversation: string
  files: CheckpointFile[]
  actions: RelayAction[]
  gaps: string[]
  /** Unavailable operations include an explanation. */
  sessionBlocked?: string
  codeBlocked?: string
  forkBlocked?: string
}
export type CheckpointApply = CheckpointRef & { revision: string } & (
  | { mode: 'session' | 'fork' }
  | { mode: 'code'; fileIds: string[] }
)
export interface CheckpointApi {
  list(input: { taskId: string }): Promise<{ points: Checkpoint[]; gaps: string[] }>
  preview(input: CheckpointRef): Promise<CheckpointPreview>
  apply(input: CheckpointApply): Promise<{ ok: boolean; error?: string; taskId?: string; restored?: string[] }>
}
