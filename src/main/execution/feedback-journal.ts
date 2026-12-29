// 回灌账本只用 TaskStore 的同步事务。Run 和进程身份约束写入，用户需求与原始报告约束重试。
import { createHash, randomBytes } from 'node:crypto'
import {
  MAX_FEEDBACK_BATCHES, MAX_FEEDBACK_DELIVERIES, MAX_FEEDBACK_REPORTS,
  type FeedbackBatchReceipt, type FeedbackBatchState, type FeedbackDelivery, type FeedbackDeliveryEntry
} from '../../shared/feedback-delivery'
import type { ExecutionOwner, Task } from '../../shared/types'
import type { TaskExpectation, TaskStore, TaskTransaction } from '../store'

export const feedbackDigest = (parts: readonly unknown[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/** 使用权威终态快照。领队收编时会改变 delegateOwnerRunId，子单自身的版本保持稳定。 */
export function taskReportVersion(task: Task): string {
  return feedbackDigest([task.id, task.parentTaskId, task.dispatchId, task.runId, task.attempt,
    task.endedAt, task.executionOwner?.pid, task.executionOwner?.instance, task.executionOwner?.token,
    task.status, task.workVersion, task.title, task.result, task.error, task.worktree?.branch,
    task.worktree?.baseSha, task.deliveryHandoff?.childVersion, task.gitDiff, task.gitStat, task.gitSnapshot])
}

export function feedbackRequestDigest(taskId: string, task?: Task): string {
  return feedbackDigest([taskId, task?.requestSpanId, task?.segmentId,
    task?.requestSpanId ? undefined : task?.workVersion, task?.requestSpanId ? undefined : task?.prompt])
}

function runDigest(taskId: string, runId?: string, owner?: ExecutionOwner): string {
  return feedbackDigest([taskId, runId, owner?.pid, owner?.instance, owner?.token])
}

const mayHaveSent = (batch: FeedbackBatchReceipt) =>
  batch.state === 'sending' || batch.state === 'uncertain' || batch.state === 'confirmed'

/** 供迟到补送、历史派单对账与恢复收编共用。已发批次的凭据不能因新的分组或短别名而失效。 */
export function hasFeedbackReceipt(task: Task, child: Task): boolean {
  const journal = task.feedbackDelivery
  if (!journal) return false
  if (journal.blocked) return true
  const version = taskReportVersion(child)
  // 迟到补送是隐式附加，即使续聊已打开新需求也不能重发旧版本。
  return journal.entries.some(entry =>
    entry.batches.some(batch => mayHaveSent(batch) && batch.reportVersions.includes(version)))
}

export interface FeedbackOwner {
  readonly taskId: string
  readonly runId?: string
  readonly expected?: TaskExpectation
  /** 异步备份或报告采集前冻结的需求。 */
  readonly requestDigest?: string
  readonly store?: Pick<TaskStore, 'get' | 'transaction'> & Partial<Pick<TaskStore, 'readEvents'>>
  /** 无存储的独立单测共用同一 Run 上下文。 */
  readonly memory: object
}

export type FeedbackBatchVersion = Pick<FeedbackBatchReceipt, 'batchIndex' | 'reportVersionDigest' | 'reportVersions'>
type Settlement = Exclude<FeedbackBatchState, 'ready' | 'sending'>

const transient = new WeakMap<object, FeedbackDelivery>()
const empty: FeedbackDelivery = { version: 1, entries: [] }

export class FeedbackJournalError extends Error {}

function appendEntry(journal: FeedbackDelivery, entry: FeedbackDeliveryEntry): FeedbackDelivery {
  const entries = journal.entries.filter(item => item.feedbackId !== entry.feedbackId)
  if (entries.length >= MAX_FEEDBACK_DELIVERIES) {
    // 未决回执永远保留。同一需求内即使总确认也保留，防止重试重新送出。
    const removable = entries.findIndex(item => item.acknowledged && item.requestDigest !== entry.requestDigest)
    if (removable === -1) throw new FeedbackJournalError('回灌凭据已满，需核对历史送达记录')
    entries.splice(removable, 1)
  }
  return { version: 1, entries: [...entries, entry] }
}

export class FeedbackJournal {
  readonly feedbackId: string
  private readonly requestDigest: string
  private readonly ownerDigest: string
  private readonly expected: TaskExpectation
  private readonly store: FeedbackOwner['store']

  constructor(private readonly owner: FeedbackOwner, identity: string, private readonly plan: readonly FeedbackBatchVersion[]) {
    this.store = typeof owner.store?.transaction === 'function' ? owner.store : undefined
    const task = this.store?.get(owner.taskId)
    const executionOwner = owner.expected ? owner.expected.executionOwner : task?.executionOwner
    this.expected = { ...owner.expected, status: 'running', runId: owner.runId, executionOwner }
    this.ownerDigest = runDigest(owner.taskId, owner.runId, executionOwner)
    this.requestDigest = owner.requestDigest ?? feedbackRequestDigest(owner.taskId, task)
    this.feedbackId = 'fb_' + feedbackDigest([this.requestDigest, identity])
    if (!plan.length || plan.length > MAX_FEEDBACK_BATCHES ||
      plan.reduce((n, batch) => n + batch.reportVersions.length, 0) > MAX_FEEDBACK_REPORTS) {
      throw new FeedbackJournalError('回灌批次或报告数超出凭据容量')
    }
  }

  private current(tx?: TaskTransaction): FeedbackDelivery {
    const { taskId, memory } = this.owner
    if (!this.store) return transient.get(memory) ?? empty
    const task = tx ? tx.get(taskId) : this.store.get(taskId)
    if (!task || task.status !== 'running' || runDigest(taskId, task.runId, task.executionOwner) !== this.ownerDigest
      || feedbackRequestDigest(taskId, task) !== this.requestDigest) {
      throw new FeedbackJournalError('回灌已失去当前任务或需求归属')
    }
    if (task.feedbackDelivery?.blocked) throw new FeedbackJournalError('回灌凭据损坏，需人工核对')
    return task.feedbackDelivery ?? empty
  }

  read(): FeedbackDeliveryEntry | undefined {
    return this.current().entries.find(item => item.feedbackId === this.feedbackId)
  }

  private change(reduce: (entry: FeedbackDeliveryEntry | undefined, journal: FeedbackDelivery, tx?: TaskTransaction) => FeedbackDeliveryEntry): FeedbackDeliveryEntry {
    const change = (tx?: TaskTransaction) => {
      const journal = this.current(tx)
      const existing = journal.entries.find(item => item.feedbackId === this.feedbackId)
      const next = reduce(existing, journal, tx)
      if (next === existing) return next
      const feedbackDelivery = appendEntry(journal, next)
      if (!tx) transient.set(this.owner.memory, feedbackDelivery)
      else if (!tx.update(this.owner.taskId, { feedbackDelivery }, this.expected)) {
        throw new FeedbackJournalError('回灌凭据条件写入失败')
      }
      return next
    }
    return this.store ? this.store.transaction(change) : change()
  }

  /** 仅相同的业务版本可续传。重排、拆批或合批时，不能绕过旧批次的确认或不确定状态。 */
  claim(index: number, familyNotesVersion?: number): FeedbackBatchReceipt | undefined {
    const result = this.change((existing, journal) => {
      if (existing?.acknowledged || existing?.batches.every(batch => batch.state === 'confirmed')) return existing
      if (existing?.batches.some(batch => batch.state === 'sending' || batch.state === 'uncertain')) {
        throw new FeedbackJournalError('回灌批次送达状态不确定，需核对后再处理')
      }
      const hasConfirmed = existing && existing.batches.some(batch => batch.state === 'confirmed')
      if (hasConfirmed && (existing.batches.length !== this.plan.length ||
        existing.batches.some((batch, i) => batch.reportVersionDigest !== this.plan[i].reportVersionDigest))) {
        throw new FeedbackJournalError('已确认的回灌批次与当前分组不一致')
      }
      const planned = this.plan[index]
      if (existing?.batches[index]?.state === 'confirmed') return existing
      const versions = new Set(this.plan.flatMap(batch => batch.reportVersions))
      if (versions.size && journal.entries.some(entry => entry.feedbackId !== this.feedbackId
        && entry.requestDigest === this.requestDigest && entry.batches.some(mayHaveSent)
        && entry.batches.some(batch => batch.reportVersions.some(version => versions.has(version))))) {
        throw new FeedbackJournalError('报告已有其他批次的送达凭据，需先核对原批次')
      }
      const batches: FeedbackBatchReceipt[] = hasConfirmed
        ? [...existing.batches] : this.plan.map(batch => ({ ...batch, state: 'ready' }))
      if (index > 0 && batches[index - 1]?.state !== 'confirmed') {
        throw new FeedbackJournalError('前一批回灌尚未确认')
      }
      batches[index] = { ...planned, state: 'sending', ownerDigest: this.ownerDigest, attemptId: randomBytes(16).toString('hex') }
      const version = index === 0 ? familyNotesVersion : existing?.familyNotesVersion
      return {
        feedbackId: this.feedbackId, requestDigest: this.requestDigest, batches,
        ...(version !== undefined ? { familyNotesVersion: version } : {})
      }
    })
    const batch = result.batches[index]
    return batch?.state === 'sending' ? batch : undefined
  }

  /** 发包前的同步版本复验可能将旧报告替换为状态提示，必须先更新实际送出的摘要。 */
  revise(claim: FeedbackBatchReceipt, version: FeedbackBatchVersion): FeedbackBatchReceipt {
    return this.replace(claim, { ...claim, ...version })
  }

  settle(claim: FeedbackBatchReceipt, state: Settlement): void {
    this.replace(claim, { ...claim, state })
  }

  private replace(claim: FeedbackBatchReceipt, replacement: FeedbackBatchReceipt): FeedbackBatchReceipt {
    this.change(entry => {
      const current = entry?.batches[claim.batchIndex]
      if (!entry || !current || current.state !== 'sending' || current.attemptId !== claim.attemptId ||
        current.ownerDigest !== this.ownerDigest || current.reportVersionDigest !== claim.reportVersionDigest) {
        throw new FeedbackJournalError('回灌尝试已失效')
      }
      const batches = [...entry.batches]
      batches[claim.batchIndex] = replacement
      return { ...entry, batches }
    })
    return replacement
  }

  /** 总确认独立于最后一批回执，重启时可重新执行。子单盖戳与总确认在同一事务提交。 */
  acknowledge(commit?: (tx: TaskTransaction) => void): boolean {
    let first = false
    this.change((entry, _journal, tx) => {
      if (!entry || entry.batches.some(batch => batch.state !== 'confirmed')) {
        throw new FeedbackJournalError('回灌批次尚未全部确认')
      }
      if (entry.acknowledged) return entry
      if (tx) commit?.(tx)
      first = true
      return { ...entry, acknowledged: true }
    })
    return first
  }
}
