import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { Task, TaskUsage } from '../shared/types'
import { findSystemNode, findOnPath } from './backends/cli-locator'
import type { TaskStore } from './store'
import { aggregateUsage } from './usage'

type NativeUsage = Partial<TaskUsage> & { version?: string; hasModelTotals?: boolean }
export async function readNativeUsage(tasks: Task[], readerFile = path.join(__dirname, 'billing-native.cjs')): Promise<Record<string, NativeUsage>> {
  if (!tasks.length) return {}
  const node = findSystemNode() ?? (process.platform !== 'win32' ? findOnPath('node') : null) ?? process.execPath
  // Electron can read the packaged helper from inside asar. System Node cannot.
  const source = await fs.promises.readFile(readerFile, 'utf8')
  return new Promise((resolve, reject) => {
    const child = execFile(node, ['-e', source], { windowsHide: true, timeout: 90_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }, (error, stdout) => {
      if (error) return reject(error)
      try { resolve(JSON.parse(stdout)) } catch (parseError) { reject(parseError) }
    })
    child.stdin?.on('error', () => {}) // execFile reports startup / pipe failures through its callback.
    child.stdin?.end(JSON.stringify(tasks.map(({ id, sessionId, backend, createdAt, endedAt }) => ({ id, sessionId, backend, createdAt, endedAt }))))
  })
}

function sameUsage(a?: TaskUsage, b?: TaskUsage) {
  if (!a || !b) return a === b
  return (Object.keys({ ...a, ...b }) as Array<keyof TaskUsage>).every(key => a[key] === b[key])
}

const stamp = (t: Task) => JSON.stringify([t.status,t.runId,t.sessionId,t.eventCount,t.createdAt,t.endedAt,t.attempt])
/** Rebuild derived snapshots only. A follow-up claimed while the reader was running wins. */
export function createBillingReconciler(store: TaskStore, read = readNativeUsage) {
  const checked = new Map<string, { stamp: string; expires: number }>()
  let pending: Promise<void> | undefined
  async function refresh() {
    const all = store.list().map(task => ({ ...task }))
    const owners = new Map<string, number>()
    const key = (t: Task) => `${t.backend}:${t.sessionId}`
    for (const t of all) owners.set(key(t), (owners.get(key(t)) ?? 0) + 1)
    const tasks = all.filter(t => ['done','failed','cancelled'].includes(t.status) && t.meetingTaskRole !== 'container'
      && (checked.get(t.id)?.stamp !== stamp(t) || (checked.get(t.id)?.expires ?? 0) <= Date.now()))
    if (!tasks.length) return
    // A reused provider thread or a retry with multiple sessions cannot be wholly assigned to a single card.
    const eligible = tasks.filter(t => t.sessionId && t.endedAt && !t.attempt && owners.get(key(t)) === 1)
    const native = await read(eligible).catch(() => ({} as Record<string, NativeUsage>))
    const changes: Array<{ task: Task; usage?: TaskUsage }> = []
    for (const task of tasks) {
      const row = native[task.id]
      const needsEvents = !row || task.backend === 'claude'
      const recorded = needsEvents
        ? aggregateUsage(store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER), task.backend, row?.version)
        : task.usage
      // Prefer a previously reconciled native snapshot if its source temporarily disappears.
      let usage = recorded ?? task.usage
      if (task.usage?.source === 'native' && !row) usage = task.usage
      if (row) {
        const { version: _version, hasModelTotals, ...metrics } = row
        // Claude per-message output can be a streaming placeholder. Older CLIs have definitive result.usage per call.
        if (task.backend === 'claude' && !hasModelTotals && recorded?.tokensReported) {
          metrics.outputTokens = recorded.outputTokens
          metrics.totalTokens = (metrics.inputTokens ?? recorded.inputTokens) + recorded.outputTokens
        }
        usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, durationMs: 0, turns: 0,
          ...recorded, ...metrics, source: 'native', tokensReported: row.totalTokens !== undefined || !!recorded?.tokensReported,
          costReported: row.costUsd !== undefined || !!recorded?.costReported }
      }
      if (!sameUsage(usage, task.usage)) changes.push({ task, usage })
      checked.set(task.id, { stamp: stamp(task), expires: Date.now() + (row ? 3600_000 : 60_000) })
    }
    if (changes.length) store.transaction(tx => {
      for (const {task,usage} of changes) {
        const current = tx.get(task.id)
        if (current && stamp(current) === stamp(task)) tx.update(task.id, { usage })
      }
    })
  }
  return () => pending ??= refresh().finally(() => { pending = undefined })
}
