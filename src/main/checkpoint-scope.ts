import type { Task, TaskEvent } from '../shared/types'
import type { Checkpoint } from '../shared/checkpoints'

/** Main-process only. Never accept paths, snapshots or event bodies over IPC. */
export interface CheckpointScope {
  point: Checkpoint
  current: Task
  /** Text through the checkpoint, excluding later instructions and internal turns. */
  conversation: string
  /** Complete turns to undo, grouped by owning top-level session. */
  sessions: Array<{ task: Task; events: TaskEvent[] }>
  /** Only deliveries in this scope. Always target the current integration workspace. */
  workers: Task[]
  gaps: string[]
  /** Stable digest of the checkpoint and relevant source evidence. */
  digest: string
}
