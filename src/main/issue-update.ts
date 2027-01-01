import type { IssueStore } from './issue-store'
import type { IssueUpdate } from '../shared/contracts'
import type { Run } from '../shared/types'

let revision = 0

/** Runner 投影与用户编辑共享一个顺序。投影文件暂不可读时仍能发出任务派生的 Issue。 */
export function issueUpdateMeta(store: IssueStore, id: string): Pick<IssueUpdate, 'revision' | 'commentsVersion'> {
  const order = ++revision
  try {
    return { revision: order, commentsVersion: store.commentsVersion?.(id) }
  } catch {
    return { revision: order }
  }
}

function sameUsage(a: Run['usage'] | undefined, b: Run['usage'] | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const recA = a as unknown as Record<string, unknown>
  const recB = b as unknown as Record<string, unknown>
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  let countA = 0
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]
    const valA = recA[key]
    if (valA === undefined) continue
    countA++
    if (recB[key] !== valA) return false
  }
  let countB = 0
  for (let i = 0; i < keysB.length; i++) {
    if (recB[keysB[i]] !== undefined) countB++
  }
  return countA === countB
}

export function sameRun(a: Run, b: Run): boolean {
  return a.id === b.id
    && a.issueId === b.issueId
    && a.taskId === b.taskId
    && a.agentId === b.agentId
    && a.trigger === b.trigger
    && a.prompt === b.prompt
    && a.status === b.status
    && a.startedAt === b.startedAt
    && a.finishedAt === b.finishedAt
    && a.durationMs === b.durationMs
    && a.transcriptEventCount === b.transcriptEventCount
    && a.goalId === b.goalId
    && a.phaseIndex === b.phaseIndex
    && sameUsage(a.usage, b.usage)
}

/** 崩溃后可重算的运行字段：事件数来自 JSONL，用量来自任务索引。 */
type RunCounters = Pick<Run, 'transcriptEventCount' | 'usage'>
/** run id → 投影前后的记录 */
export type RunCounterChanges = Map<string, { before: Run; after: Run }>

const countersOf = (run: Run): RunCounters => ({ transcriptEventCount: run.transcriptEventCount, usage: run.usage })

/** 两条记录是否只差可重算的计数。只认运行中的：已结束的运行在任务重跑后不再参与启动投影，
 *  延后期间崩溃就补不回来，必须立即落盘。 */
export function onlyCountersDiffer(before: Run, after: Run): boolean {
  if (before.status !== 'running' || after.status !== 'running') return false
  return sameRun({ ...before, transcriptEventCount: after.transcriptEventCount, usage: after.usage }, after)
}

/** 已更新到内存、尚未写进 issues/index.json 的运行计数。 */
export class DeferredRunCounters {
  /** disk 是延后开始时磁盘上的值，用来判断对端是否写过同一次运行 */
  private readonly entries = new Map<string, { status: Run['status']; disk: RunCounters; value: RunCounters }>()

  get size(): number { return this.entries.size }

  clear(): void { this.entries.clear() }

  add(changes: RunCounterChanges): void {
    for (const [id, { before, after }] of changes) {
      this.entries.set(id, { status: after.status, disk: this.entries.get(id)?.disk ?? countersOf(before), value: countersOf(after) })
    }
  }

  /** 对端换了索引后，把计数接到新读出的记录上。记录已删除或状态已变的作废；对端也更新过计数的以磁盘为准，
   *  只保留仍在增长的事件数。返回 true 表示有记录与对端冲突，需要从任务重算。 */
  reapply(runs: readonly Run[]): boolean {
    if (!this.entries.size) return false
    const byId = new Map<string, Run>()
    for (const run of runs) if (!byId.has(run.id)) byId.set(run.id, run)
    let conflicted = false
    for (const [id, entry] of this.entries) {
      const run = byId.get(id)
      if (run && run.status === entry.status) {
        const untouched = run.transcriptEventCount === entry.disk.transcriptEventCount && sameUsage(run.usage, entry.disk.usage)
        if (untouched) {
          Object.assign(run, entry.value)
          continue
        }
        if (entry.value.transcriptEventCount > Math.max(run.transcriptEventCount, entry.disk.transcriptEventCount)) {
          entry.disk = countersOf(run)
          entry.value = { ...entry.disk, transcriptEventCount: entry.value.transcriptEventCount }
          Object.assign(run, entry.value)
          conflicted = true
          continue
        }
      }
      conflicted = true
      this.entries.delete(id)
    }
    return conflicted
  }
}
