// 单次领队运行内的自动合入状态。
import type { TaskExpectation } from './store'

/** 单份交付的自动合入结果（回传领队，也用于时间线与最终汇总）。waiting 表示本次没轮到，尚未尝试 */
export interface ReviewMergeOutcome {
  status: 'merged' | 'already_merged' | 'no_changes' | 'fallback_dirty' | 'fallback_conflict' | 'failed' | 'waiting'
  targetBranch?: string
  fallbackBranch?: string
  sourceBranch?: string
  headSha?: string
  conflictFiles?: string[]
  message: string
}

/** 单次领队 Run 内的自动合入状态追踪器（审核登记、主动合入与收尾共用） */
export class RunBaseMergeTracker {
  readonly taskId: string
  readonly runId: string
  baseBranch = ''
  /** 本次 Run 首次合入前的目标分支 HEAD，用于结束时精确计算 branchDiffSummary */
  runBaseSha = ''
  deliverySha = ''
  /** 已成功合入目标分支（含已是祖先的零改动单）的子单 id */
  readonly mergedChildIds = new Set<string>()
  readonly advancedChildIds = new Set<string>()
  /** 因主工作区脏而降级合入集成分支的子单 id */
  readonly fallbackDirtyChildIds = new Set<string>()
  readonly aggregatedChildIds = new Set<string>()
  readonly needsReview = new Set<string>()
  /** 本次运行审核通过的交付及其版本。结论是否仍有效以子单的 deliveryReview 为准 */
  readonly approved = new Map<string, { seq: number; expected: TaskExpectation }>()
  /** 本次运行自己推进过的目标提交（托管集成树每次合入都会前进），之后的转接交付据此认得新基线 */
  readonly ownTargets = new Set<string>()
  targetHead = ''
  /** 审核或首次尝试时的来源提交，之后只合入这个提交 */
  readonly deferredHeads = new Map<string, string>()
  originalTarget?: string
  /** 尚未合入目标基线的待合并分支（集成分支或冲突保留的子单分支） */
  readonly pendingBranches = new Set<string>()
  /** 本次 Run 已落入目标分支或集成分支的来源，跨轮累计时据此销账 */
  readonly settledBranches = new Set<string>()
  /** 因工作区重叠或冲突暂缓的来源及其审核时的提交，供待合入队列重试 */
  readonly retryHeads = new Map<string, string>()
  /** 本次 Run 里没跑完的合入。同一来源再次合入直接返回上次结果，留给任务结束后的待合入队列重试 */
  readonly incomplete = new Map<string, { sourceSha: string; outcome: ReviewMergeOutcome }>()
  /** 各冲突分支对应的冲突文件清单 */
  readonly conflictByBranch = new Map<string, string[]>()
  /** 各来源没合入的原因（冲突与重叠除外），合入或退回后移除 */
  readonly deferReasons = new Map<string, string>()
  /** 各来源最近一次写进时间线的冲突说明，内容相同不重复写 */
  readonly notedConflicts = new Map<string, string>()
  private tail: Promise<unknown> = Promise.resolve()

  constructor(taskId: string, runId: string) {
    this.taskId = taskId
    this.runId = runId
  }

  /** 串行化同一领队 Run 内的并发合入调用 */
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  /** 重新审核、追问或退回时清掉旧结论留下的记录 */
  forget(branch: string): void {
    this.settledBranches.delete(branch)
    for (const map of [this.deferredHeads, this.retryHeads, this.incomplete]) map.delete(branch)
  }

  /** 来源已落入目标分支或集成分支，清掉它的全部暂缓记录 */
  settle(branch: string): void {
    this.settledBranches.add(branch)
    this.pendingBranches.delete(branch)
    for (const map of [this.deferredHeads, this.retryHeads, this.incomplete, this.conflictByBranch, this.deferReasons, this.notedConflicts]) map.delete(branch)
  }
}
