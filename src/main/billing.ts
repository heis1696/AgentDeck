import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Task, TaskEvent, TaskUsage } from '../shared/types'
import { findSystemNode, findOnPath } from './backends/cli-locator'
import type { TaskStore } from './store'
import { aggregateUsage } from './usage'
import { usdToPico } from './usage-pricing'

type BillingTask = Task & { turnId?: string; turnIds?: string[] }
type SourceFile = { path: string; revision: string }
type Checked = { stamp: string; expires: number; sourceFile?: SourceFile }
type NativeUsage = Partial<TaskUsage> & { version?: string; hasModelTotals?: boolean; sourceFile?: SourceFile }

function ownerIdentity(task: Task) {
  const owner = task.executionOwner
  return owner && createHash('sha256').update(JSON.stringify([owner.pid, owner.instance, owner.token])).digest('hex')
}

export async function readNativeUsage(tasks: BillingTask[], readerFile = path.join(__dirname, 'billing-native.cjs'), userDataDir?: string): Promise<Record<string, NativeUsage>> {
  if (!tasks.length) return {}
  const node = findSystemNode() ?? (process.platform !== 'win32' ? findOnPath('node') : null) ?? process.execPath
  // Electron can read the packaged helper from inside asar. System Node cannot.
  const source = await fs.promises.readFile(readerFile, 'utf8')
  const scopes = tasks.map(task => {
    const { id, sessionId, backend, runId, turnId, turnIds, createdAt, startedAt, endedAt } = task
    return { id, sessionId, backend, runId, turnId, turnIds, createdAt, startedAt, endedAt, owner: ownerIdentity(task) }
  })
  return new Promise((resolve, reject) => {
    const child = execFile(node, ['-e', source], { windowsHide: true, timeout: 90_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', AGENTDECK_BILLING_USER_DATA_DIR: userDataDir ?? '' } }, (error, stdout) => {
      if (error) return reject(error)
      try { resolve(JSON.parse(stdout)) } catch (parseError) { reject(parseError) }
    })
    child.stdin?.on('error', () => {}) // execFile reports startup / pipe failures through its callback.
    child.stdin?.end(JSON.stringify(scopes))
  })
}

// A closed turn can still append a final record without changing the TaskStore.
function sourceChanged(file?: SourceFile) {
  if (!file) return false
  try {
    const stat = fs.statSync(file.path, { bigint: true })
    return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') !== file.revision
  } catch { return true }
}

const key = (task: Task) => JSON.stringify([task.backend, task.sessionId])
function sessionOwners(tasks: Task[]) {
  const owners = new Map<string, number>()
  for (const task of tasks) owners.set(key(task), (owners.get(key(task)) ?? 0) + 1)
  return owners
}

function stamp(task: BillingTask, owners: Map<string, number>) {
  return JSON.stringify([task.id, task.status, task.backend, task.runId, ownerIdentity(task), task.turnId, task.turnIds,
    task.sessionId, owners.get(key(task)), task.createdAt, task.startedAt, task.endedAt, task.eventCount, task.attempt, task.meetingTaskRole])
}

function readScope(store: TaskStore, task: BillingTask) {
  const start = Math.max(task.createdAt, task.startedAt ?? task.createdAt)
  const turns = new Set<string>()
  const events: TaskEvent[] = []
  for (const event of store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER)) {
    if (event.ts < start || event.ts > (task.endedAt ?? Infinity)) continue
    const execution = event.execution
    if (execution && execution.runId !== task.runId) continue
    if (event.kind === 'usage') {
      const data = event.data as { usageSessionId?: string; providerSessionId?: string } | undefined
      const session = data?.usageSessionId ?? data?.providerSessionId
      if (session && task.sessionId && session !== task.sessionId) continue
    }
    if (execution?.turnId) {
      if (task.turnId && task.turnId !== execution.turnId) continue
      if (task.turnIds && !task.turnIds.includes(execution.turnId)) continue
      turns.add(execution.turnId)
    }
    if (event.kind === 'usage' || event.kind === 'status') events.push(event)
  }
  return { events, turnIds: task.turnId ? [task.turnId] : task.turnIds ?? [...turns].sort() }
}

function mergeNative(backend: string, row: NativeUsage, recorded?: TaskUsage): TaskUsage {
  // The native reader returns a Number. Its decimal spelling is the limit of available precision.
  const nativeCost = row.costUsd !== undefined && Number.isFinite(row.costUsd) && row.costUsd >= 0 ? row.costUsd : undefined
  const reportedCostPicoUsd = nativeCost === undefined ? recorded?.reportedCostPicoUsd : usdToPico(nativeCost)?.toString()
  const common = {
    durationMs: recorded?.durationMs ?? 0, turns: recorded?.turns ?? 0,
    costUsd: nativeCost ?? recorded?.costUsd ?? 0, costReported: nativeCost !== undefined || !!recorded?.costReported,
    ...(reportedCostPicoUsd !== undefined ? { reportedCostPicoUsd } : {}),
    source: 'native' as const
  }
  if (row.inputTokens === undefined && row.outputTokens === undefined && row.totalTokens === undefined) {
    const usage: TaskUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, tokensReported: false, ...recorded, ...common }
    if (reportedCostPicoUsd === undefined) delete usage.reportedCostPicoUsd
    return usage
  }

  // Older Claude CLIs can have a streaming placeholder in the transcript and definitive result.usage in events.
  const useEventOutput = backend === 'claude' && !row.hasModelTotals && !row.modelUsage?.length &&
    recorded?.tokensReported && recorded.outputTokens > (row.outputTokens ?? 0)
  const inputTokens = row.inputTokens ?? 0
  const outputTokens = useEventOutput ? recorded.outputTokens : row.outputTokens ?? 0
  const cacheRead = row.cacheReadTokens ?? row.cacheRead ?? 0
  const cacheWrite = row.cacheWriteTokens ?? row.cacheWrite ?? 0
  const reasoning = row.reasoningTokens ?? row.reasoning ?? (useEventOutput ? recorded.reasoningTokens : undefined) ?? 0
  const visibleOutput = backend === 'opencode' ? outputTokens : Math.max(0, outputTokens - reasoning)
  const totalTokens = useEventOutput ? inputTokens + outputTokens : row.totalTokens ?? inputTokens + visibleOutput + reasoning
  const usage: TaskUsage = { ...common, inputTokens, outputTokens, totalTokens, tokensReported: true }
  if (row.inputTokens !== undefined && row.outputTokens !== undefined) {
    // Build the breakdown from the selected counters, including explicit zero cache reads.
    Object.assign(usage, {
      cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, reasoningTokens: reasoning,
      freshInput: Math.max(0, inputTokens - cacheRead - cacheWrite), cacheRead, cacheWrite, visibleOutput, reasoning
    })
    const covered = row.cacheInputTokens ?? (row.cacheReadTokens !== undefined || row.cacheRead !== undefined ? inputTokens : undefined)
    if (covered !== undefined) usage.cacheInputTokens = covered
  }
  if (row.modelUsage?.length) usage.modelUsage = row.modelUsage
  return usage
}

/** Rebuild derived snapshots only. A follow-up claimed while the reader was running wins. */
export function createBillingReconciler(store: TaskStore, read = readNativeUsage, userDataDir?: string) {
  const checked = new Map<string, Checked>()
  let pending: Promise<void> | undefined
  async function refresh() {
    const all = store.list()
    const owners = sessionOwners(all)
    const now = Date.now()
    const tasks = all.filter(task => {
      if (!['done', 'failed', 'cancelled'].includes(task.status) || task.meetingTaskRole === 'container') return false
      const cached = checked.get(task.id)
      return !cached || cached.stamp !== stamp(task, owners) || cached.expires <= now || sourceChanged(cached.sourceFile)
    })
    if (!tasks.length) return

    // A reused provider thread or a retry with multiple sessions cannot be wholly assigned to a single card.
    const candidates = tasks.map(task => {
      const eligible = !!task.sessionId && task.endedAt !== undefined && !task.attempt && owners.get(key(task)) === 1
      const jsonl = task.backend === 'codex' || task.backend === 'claude'
      const scope = eligible && jsonl ? readScope(store, task) : undefined
      return { task: { ...task, usage: structuredClone(task.usage) }, stamp: stamp(task, owners), eligible, jsonl, scope }
    })
    const eligible = candidates.filter(item => item.eligible).map(({ task, scope }) => ({ ...task, turnIds: scope?.turnIds }))
    let native: Record<string, NativeUsage> = {}
    if (eligible.length) {
      try { native = await read(eligible, undefined, userDataDir) } catch { /* Keep the event fallback. */ }
    }
    const changes: Array<{ task: Task; stamp: string; usage?: TaskUsage; turnIds?: string[] }> = []
    const refreshed = new Map<string, Checked>()
    for (const { task, stamp, eligible, jsonl, scope } of candidates) {
      const row = eligible && Object.hasOwn(native, task.id) ? native[task.id] : undefined
      const recorded = !row || task.backend === 'claude'
        ? aggregateUsage((scope ?? readScope(store, task)).events, task.backend, row?.version)
        : task.usage
      // Prefer a previously reconciled native snapshot if its source temporarily disappears.
      let usage = recorded ?? task.usage
      if (task.usage?.source === 'native' && !row) usage = eligible ? task.usage : recorded
      if (row) usage = mergeNative(task.backend, row, recorded)
      if (!isDeepStrictEqual(usage, task.usage)) changes.push({ task, stamp, usage, turnIds: scope?.turnIds })
      const ttl = row ? 3600_000 : eligible && jsonl ? 0 : 60_000
      refreshed.set(task.id, { stamp, expires: Date.now() + ttl, sourceFile: row?.sourceFile })
    }
    if (changes.length) store.transaction(tx => {
      const currentOwners = sessionOwners(tx.list?.() ?? store.list())
      for (const change of changes) {
        const { task, usage, turnIds } = change
        const current = tx.get(task.id)
        if (!current || stamp(current, currentOwners) !== change.stamp ||
            !isDeepStrictEqual(current.usage, task.usage) ||
            (turnIds && !isDeepStrictEqual(turnIds, readScope(store, current).turnIds))) {
          refreshed.delete(task.id)
          continue
        }
        if (!tx.update(task.id, { usage })) refreshed.delete(task.id)
      }
    })
    for (const [id, entry] of refreshed) checked.set(id, entry)
  }
  return () => pending ??= refresh().finally(() => { pending = undefined })
}
