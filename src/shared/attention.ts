import type { PublishedPermission } from './permission-protocol'
import type { PendingUserQuestion } from './user-question'
import type { RuntimeStageId } from './runtime-status'

interface AttentionItem {
  /** Opaque per-occurrence key for presentation, never an approval credential. */
  key: string
  taskId: string
  title: string
  createdAt: number
  detailsInMain?: boolean
}

export type AttentionRequest = AttentionItem & (
  | { kind: 'permission' | 'plan' | 'provider-question'; request: PublishedPermission }
  | { kind: 'question'; question: PendingUserQuestion; disabled: boolean }
)

export interface AttentionState {
  running: number
  runningAgents?: AttentionRunningAgent[]
  pending: AttentionRequest[]
  failures: AttentionItem[]
  /** Hysteresis affects the highlighted item only. Stale requests leave the list immediately. */
  featuredKey?: string
}

export interface AttentionRunningAgent {
  key: number
  name: string
  phase?: RuntimeStageId
  action?: 'read' | 'search' | 'edit' | 'command'
  contextRatio: number | null
}

export interface AttentionSnapshot extends AttentionState {
  revision: number
  expanded: boolean
  visible?: boolean
}

export interface AttentionBridge {
  snapshot(): Promise<AttentionSnapshot>
  onSnapshot(cb: (snapshot: AttentionSnapshot) => void): () => void
  onVisibility?(cb: (visible: boolean) => void): () => void
  setVisible?(visible: boolean): Promise<void>
  setExpanded(expanded: boolean): Promise<void>
  openTask(taskId: string): Promise<void>
  markSeen(key: string): Promise<void>
}
