/** Only user-reviewable fields can reach a tune proposal. Safety and ownership stay with the host. */
export type WorkerTuneField = 'name' | 'role' | 'systemPrompt' | 'note' | 'thinking'

export interface WorkerTuneProposal {
  id: string
  baseVersion: string
  createdAt: number
  leaderId: string
  leaderName: string
  workerId: string
  workerName: string
  taskId?: string
  reason?: string
  changes: Array<{ field: WorkerTuneField; before: string; after: string }>
}

export type WorkerTuneListResult =
  | { ok: true; proposals: WorkerTuneProposal[] }
  | { ok: false; error: string }

export type WorkerTuneSaveResult =
  | { ok: true; revisionId: string }
  | { ok: false; error: string; stale?: boolean }

export type WorkerTuneDiscardResult = { ok: true } | { ok: false; error: string }
