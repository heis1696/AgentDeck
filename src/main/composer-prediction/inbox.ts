import type { Task } from '../../shared/types'
import type { NativePredictionResult, NativePredictionSink } from '../backends/prompt-prediction'

type Opener = (task: Task, turnId: string) => NativePredictionSink | undefined
const openers = new WeakMap<object, Opener>()

// Only the desktop host with an active policy broker installs a receiver.
// No Electron dependency in the runner, and no lookup of "the current turn" after close.
export function registerPredictionReceiver(store: object, open: Opener) {
  openers.set(store, open)
  return () => { if (openers.get(store) === open) openers.delete(store) }
}

export function openPredictionReceiver(store: object | undefined, task: Task | undefined, turnId: string) {
  try {
    if (store && task?.backend === 'claude' && task.status === 'running' && task.runId && turnId) {
      return openers.get(store)?.(task, turnId)
    }
  } catch { /* Optional prediction must never interfere with a normal turn. */ }
}

type Entry = {
  runId: string
  turnId: string
  grant: string
  workspace: string
  finish: (result: NativePredictionResult, sessionId: string) => void
  result: Promise<{ result: NativePredictionResult; sessionId: string }>
  timer?: ReturnType<typeof setTimeout>
}
const failed = { status: 'failed' } as const

export class PredictionInbox {
  private entries = new Map<string, Entry>()
  private remove(id: string) {
    const old = this.entries.get(id)
    if (!old) return
    this.entries.delete(id)
    clearTimeout(old.timer)
    old.finish(failed, '')
  }

  clear(workspace?: string) {
    for (const [id, entry] of this.entries) if (!workspace || entry.workspace === workspace) this.remove(id)
  }

  open(task: Task, turnId: string, workspace: string, grant: string): NativePredictionSink {
    const id = task.id
    this.remove(id)
    if (this.entries.size >= 128) this.remove(this.entries.keys().next().value!)
    let finish!: Entry['finish']
    const result = new Promise<Awaited<Entry['result']>>(resolve => { finish = (result, sessionId) => resolve({ result, sessionId }) })
    const entry: Entry = { runId: task.runId!, turnId, workspace, grant, result, finish }
    this.entries.set(id, entry)
    const expire = (ms: number) => {
      clearTimeout(entry.timer)
      entry.timer = setTimeout(() => this.remove(id), ms)
      entry.timer.unref()
    }
    expire(60 * 60_000)
    return (sessionId, value) => {
      if (this.entries.get(id) !== entry) return
      finish(value, sessionId)
      expire(90_000)
    }
  }

  async take(task: Task, turnId: string | undefined, grant: string, signal: AbortSignal): Promise<NativePredictionResult> {
    const entry = this.entries.get(task.id)
    if (!entry || signal.aborted || !turnId || entry.runId !== task.runId ||
      entry.turnId !== turnId || entry.grant !== grant) return failed
    const cancel = () => { if (this.entries.get(task.id) === entry) this.remove(task.id) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const { result, sessionId } = await entry.result
      if (signal.aborted || this.entries.get(task.id) !== entry) return failed
      return result.status === 'unavailable' || (sessionId && task.sessionId === sessionId) ? result : failed
    } finally {
      signal.removeEventListener('abort', cancel)
      cancel()
    }
  }
}
