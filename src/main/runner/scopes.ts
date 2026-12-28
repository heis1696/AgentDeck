// 运行级与任务级内存状态。每次运行一个 RunScope，每个任务一个 TaskScope，整体释放。
// 新增状态时加成这里的字段，不要在 runner 上另开以任务或运行为键的 Map：
// 那样要在删除、取代、重试、关停几处各记一次清理，漏一处就泄漏或误删。
import type { CollabProtocol } from '../../shared/dispatch-identity'
import type { EffectiveWorkspaceRule } from '../../shared/workspace-rules'
import type { RunBaseMergeTracker } from '../auto-merge'
import type { TaskFeedbackArchive } from '../execution/feedback-store'
import type { LargeRepoHint } from '../git'
import type { TaskExpectation } from '../store'

/** 一次运行的状态。按 runId 存放，旧运行收尾不会碰到已经接手的新运行。 */
export class RunScope {
  /** 当前逻辑回合（openTurn 签发） */
  logicalTurnId?: string
  /** 当前逻辑回合的派单批次；换回合后轮换 */
  dispatchBatch?: { turnId?: string; batchId: string }
  /** 本次运行是对哪次失败运行的自动重试 */
  retryOfRunId?: string
  /** 自动合入到当前分支的追踪器（审核即时合入与委派收尾共用） */
  mergeTracker?: RunBaseMergeTracker
  /** 本次运行新建的工作区记忆条数；更新已有条目不计 */
  memoryCreates = 0
  /** 当前回合是否为会议发言（办公室会话据此放行只读调查） */
  meetingTurn = false
  /** 持续施工：本次运行已做过收尾核对，每次运行最多一次 */
  relayRechecked = false
  /** 持续施工：本次运行的接力请求已被拒绝（重复阶段或未通过进展核验），不再催促接力 */
  relayRejected = false

  constructor(readonly taskId: string, readonly runId: string) {}
}

export class RunScopes {
  private readonly scopes = new Map<string, RunScope>()

  constructor(private readonly isLive: (taskId: string, runId: string) => boolean) {}

  /** 取本次运行的状态，没有则建。运行已结束时给一个不登记的空对象，迟到回调写入即丢弃，不会泄漏。 */
  of(taskId: string, runId: string): RunScope {
    const existing = this.scopes.get(runId)
    if (existing) return existing
    const created = new RunScope(taskId, runId)
    if (this.isLive(taskId, runId)) this.scopes.set(runId, created)
    return created
  }

  peek(runId: string): RunScope | undefined {
    return this.scopes.get(runId)
  }

  release(runId: string): void {
    this.scopes.delete(runId)
  }

  releaseTask(taskId: string): void {
    for (const [runId, scope] of this.scopes) if (scope.taskId === taskId) this.scopes.delete(runId)
  }

  clear(): void {
    this.scopes.clear()
  }
}

/** 一个任务的状态，跨运行保留，任务删除或关停时释放。 */
export class TaskScope {
  /** 会话级：只读协作协议快照。随会话关闭重置，重绑同一会话不刷新 */
  collabProtocol?: CollabProtocol
  /** 会话级：已注入会话的家族备注版本。随会话关闭重置 */
  familyNoteVersion?: number

  /** 已排队自动重试的来源运行。下次启动时消费；只有自动重试能凭它接管原调查监测 */
  autoRetryFromRunId?: string
  /** 调查子单从未启动过。首次启动时消费，防止人工重跑冒领原监测 */
  awaitingFirstInvestigationRun = false
  /** 自动重试排队中被取消的调查（监测 id → 原运行与取消时的版本），父调查据此收到如实的取消回执 */
  readonly cancelledRetries = new Map<string, { originRunId: string; expected: TaskExpectation }>()
  /** 重复调用经人工放行后待生效的升档，下一回合消费 */
  doomEscalated = false
  /** 派单账写入失败、等待补标降级的跨度 */
  readonly degradedSpans = new Set<string>()

  /** 工作区归属键、生效的开发规则、大仓提示：每次运行开始时刷新 */
  workspaceKey?: string
  workspaceRules?: EffectiveWorkspaceRule[]
  largeRepoHint?: LargeRepoHint
  /** 只读回灌报告全文索引 */
  feedbackArchive?: TaskFeedbackArchive

  /** 在途守卫：待发送队列派发、立即发送、上下文压缩 */
  drainingFollowUps = false
  sendingNow = false
  compacting = false
}

export class TaskScopes {
  private readonly scopes = new Map<string, TaskScope>()

  constructor(private readonly exists: (taskId: string) => boolean) {}

  /** 取任务的状态，没有则建。任务已删除时给一个不登记的空对象。 */
  of(taskId: string): TaskScope {
    const existing = this.scopes.get(taskId)
    if (existing) return existing
    const created = new TaskScope()
    if (this.exists(taskId)) this.scopes.set(taskId, created)
    return created
  }

  peek(taskId: string): TaskScope | undefined {
    return this.scopes.get(taskId)
  }

  release(taskId: string): void {
    this.scopes.delete(taskId)
  }

  clear(): void {
    this.scopes.clear()
  }
}
