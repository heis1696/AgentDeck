/** A command addresses a specific observation. null means no run/span yet. */
export interface RelayTarget {
  taskId: string
  runId: string | null
  requestSpanId: string | null
}

export interface RelayCommand extends RelayTarget {
  id: string
  requirementVersion: number
  action: 'guide' | 'pause' | 'resume' | 'end' | 'emergency' | 'withdraw' | 'verify'
  content?: string
  targets?: RelayTarget[]
  /** Additional preconditions for an explicitly promoted stage discussion. */
  review?: { stageTaskId: string; planVersion: number; workVersion: string | null }
  /** withdraw a pending correction or record a user's check of an unknown action. */
  referenceId?: string
  outcome?: 'confirmed' | 'not_executed'
}

export interface RelayReceipt extends RelayTarget {
  state: 'queued' | 'sending' | 'delivered' | 'failed' | 'stale' | 'withdrawn' | 'stopping' | 'stopped'
  detail?: string
  at: number
}

export interface RelayMessage extends RelayTarget {
  id: string
  requirementVersion: number
  commandKey?: string
  action: RelayCommand['action'] | 'blocker' | 'finding'
  content?: string
  at: number
  receipts: RelayReceipt[]
}

export interface RelayResources {
  models: Array<{ model: string; durationMs?: number; tokens?: number; idleMs?: number; idleTokens?: number }>
  archiveBytes?: number
  idleStages: number
}

export interface RelayGuard {
  decision: 'continue' | 'correct' | 'pause'
  reason: string
  /** Used to distinguish a repeated observation from a new attempt. */
  fingerprint: string
}

/** Persist before executing a write. Never persist credentials or raw arguments. */
export interface RelayAction {
  id: string
  kind: string
  target: string
  scope: string
  taskId: string
  runId: string
  at: number
  state: 'inflight' | 'unknown' | 'confirmed' | 'not_executed'
  receipt?: string
  toolId?: string
}
