// 委派会话的对外类型。
import type { Task, TaskEvent } from '../../shared/types'
import type { CollabProtocol } from '../../shared/dispatch-identity'
import type { RunBaseMergeTracker } from '../auto-merge'
import type { ReviewSources } from '../delivery-merge'
import type { TaskExpectation, TaskStore } from '../store'
import type { TaskRunner } from '../runner'
import type { BackendTurnResult } from '../backends/types'
import type { PendingChildSummary } from '../prompts'
import type { ChildReviewInput, ChildReviewResult } from '../child-review'
import type { MonitorManager } from '../execution/monitor'
import type { PersistedReportCopyInfo, RunFeedbackState } from '../execution/feedback-store'
import type { McpActiveReportEntry } from '../mcp-delegation-server'
import type { DelegateCall, AgentLike, RoundNote, ReviewCall } from '../collab-types'

/** Issue 评论的最小形状：addComment 成功返回；null = Issue 不存在（调用方必须降级，不静默丢） */
export interface IssueCommentLike {
  id: string
}

export interface DelegationContext {
  canManageFamilyNotes?: boolean
  store: TaskStore
  runner: TaskRunner
  getTeam: () => AgentLike[]
  /** 可选：解析当前任务所属 Issue 家族下已获批的临时借调队员（含只读上限叠加） */
  getExtraSubordinates?: (task: Task, me: AgentLike | undefined, baseSubs: AgentLike[]) => AgentLike[]
  opts: () => {
    mode: string; notify: boolean; maxParallel: number
    /** 委派预算（缺省回落到模块常量）：单领队轮数 / 全链轮数 / 层级上限 */
    maxRounds?: number; maxTotalRounds?: number; maxDepth?: number
    /** 收尾时把未标 fail 的 done 子单合入当前工作分支 */
    autoMergeToBase?: boolean
  }
  pushTask: (taskId: string) => void
  pushEvent: (taskId: string, e: TaskEvent) => void
  /** 审核子任务：与 MCP submit_review 共用裁决（child-review.ts），被拒时返回原因 */
  applyReview?: (input: ChildReviewInput) => ChildReviewResult
  /** Issue 评论（队员全文报告与回灌失败兜底的落点）。返回 null = Issue 不存在，未送达——
   *  调用方必须降级到任务证据/事件通道，绝不静默丢弃。 */
  addIssueComment?: (issueId: string, text: string) => IssueCommentLike | null
  /** 总结轮通路（独立实现）：对已终态子单的存活会话追加一轮 prompt→reply。
   *  返回 null = 无存活会话/后端不支持续轮；回合 !ok = 总结轮失败——调用方一律按 C 行为回退。 */
  sendChildSummaryTurn?: (childId: string, content: string) => Promise<BackendTurnResult | null>
  /** 子单追问资格闸（MCP 模式回灌报告的「可追问」标注用；runner 注入，与追问工具同一判定） */
  canFollowUpChild?: (child: Task) => { ok: boolean; reason?: string }
  /** 协议通道：mcp 时使用 MCP 瘦身回灌并跳过正文 XML 解析；缺省为 'prompt'（兼容既有调用方与 smoke） */
  transport?: 'mcp' | 'prompt'
  /** 注册本轮可审核与可查阅全文的子单报告表到 MCP Run 上下文 */
  setMcpActiveReports?: (reports: McpActiveReportEntry[]) => void
  /** 取出本回合经 MCP 工具提交的审核与评估记录 */
  drainMcpRoundActions?: () => { reviews: Array<ReviewCall & { childId: string; seq: number }>; roundNotes: RoundNote[] }
  /** 生成防自动压缩状态锚点（附在回灌消息末尾，不破坏【下一步】之前的队员可控段） */
  buildTurnAnchor?: (input: { remainingRounds: number; activeReportSeqs?: number[] }) => string
  /** 轮次推进回调（供 MCP Run 上下文实时反映剩余委派预算） */
  onRoundChange?: (round: number) => void
  /** 本轮领队未发起新派单但存在脑内会议请求时：等会议完成后回灌纪要并继续下一回合 */
  resolvePendingCouncils?: () => Promise<{ handled: boolean; response?: string; delegationText?: string }>
  /** 本轮领队未发起新派单但存在专项咨询请求时：执行咨询并回灌意见后继续委派循环 */
  resolvePendingConsults?: () => Promise<{ handled: boolean; response?: string; delegationText?: string }>
  /** 本轮领队未发起新派单但存在只读调查请求时：执行调查并回灌报告后继续委派循环 */
  resolvePendingInvestigates?: () => Promise<{ handled: boolean; response?: string; delegationText?: string }>
  /** 自动合入模式：审核登记、主动合入与收尾共用的状态 */
  mergeTracker?: RunBaseMergeTracker
  /** 正文审核：通过前读来源提交，结论落盘后同步合入状态（MCP 审核在工具内完成这两步） */
  readReviewSources?: (input: { childId: string; seq: number }) => Promise<ReviewSources>
  trackReview?: (input: { childId: string; seq: number; verdict: 'pass' | 'fail'; expected?: TaskExpectation; read?: ReviewSources }) => unknown
  /** 正文审核没有合入工具可调，回合结束后把已通过的一次合入 */
  mergeApproved?: () => Promise<unknown>
  /** 领队等待委派子单终态开始/刷新：让出调度槽并同步 Task.suspended（纯状态字段，不发时间线事件） */
  onWaitStart?: (info: { reason: 'delegating'; waitingCount: number; targetId?: string }) => void
  /** 领队等待结束：唤回调度槽并清除 Task.suspended */
  onWaitEnd?: () => void | Promise<void>
  /** 运行期实时阶段推进回调（委派建单/报告采集/子单总结/回灌续轮/Git集成） */
  onRuntimePhase?: (
    phase: import('../../shared/runtime-status').RuntimeStageId,
    detail?: string,
    blocker?: import('../../shared/runtime-status').RuntimeBlocker | null
  ) => void
  /** 宿主统一监测器（M2/M7：委派子单等待与集成工作树构建交权，enforce 模式） */
  monitorManager?: MonitorManager
  /** 独立宿主监测事件写入口（I05：严禁经 onEvent，不续命看门狗、不触委派嗅探） */
  emitHostMonitorEvent?: (taskId: string, event: Omit<TaskEvent, 'seq'>, expected?: TaskExpectation) => void
  /** 统一无损报告副本落盘端口（Git 可写仓落 .agentdeck-reports/<taskId>[__tN].md，非 Git/只读兜底 userData） */
  persistReportCopy?: (input: {
    sourceTaskId: string
    workdir?: string
    readOnlyWorkspace?: boolean
    markdown: string
    turnSuffix?: string
  }) => Promise<PersistedReportCopyInfo | null>
  /** 运行中家族备注增量快照（不提前推进版本；由预算模块封顶 4000 字并在 sendTurn 成功后提交） */
  peekFamilyNotesDelta?: () => { version: number; deltaText: string } | null
  /** 仅在回灌 sendTurn 全部批次成功后提交家族备注已见版本 */
  commitFamilyNotesVersion?: (version: number) => void
  /** 与其他回灌通道共享当前 Run 的存活状态和 MCP 副作用序号。 */
  feedbackState?: RunFeedbackState
  /** 预算单写模式：由外层 RunFeedbackState 单点写入 Task.roundsUsed 时置 true，finalize 不再直接覆写 roundsUsed */
  manageRoundsExternally?: boolean
  /** 通知外层本次委派会话完成了 N 次回灌回合（计入全局 RunFeedbackBudget.feedbackTurns 保险上限） */
  onFeedbackTurnSent?: (count: number) => void
  /** 同步仍在途待汇报的子单 ID 集合（供 RunFeedbackState.pendingDelegateChildIds 做 ask_user 受理期互斥） */
  onPendingChildrenChange?: (pendingIds: readonly string[]) => void
  /** P-2 B1 只读协作协议会话级冻结快照（缺省按 'legacy' 处置，回灌与委派循环共用此单源快照） */
  collabProtocol?: CollabProtocol
  /** P-2 正向恢复屏障端口：不可逆集成动作前写入 integration_started；旁路非受保护通道、写失败绝不拒合入 */
  recordIntegrationBarrier?: (child: Task, childRunId?: string, leaderTaskId?: string) => void
}

export interface DelegationOutcome {
  rounds: number
  children: string[]
  finalText: string
  /** 各回合标记解析文本（终态全文/流式累计），供 <continue> 接力解析（delegate 与 continue 同源） */
  scanTexts: string[]
}

/** 单 Run 委派会话跨轮共享状态（由外层 TurnCoordinator 与兼容包装 runDelegationLoop 共同驱动） */
export interface DelegationLoopState {
  readonly taskId: string
  readonly runId?: string
  readonly depth: number
  readonly maxDepth: number
  readonly budget: number
  readonly hasRepo: boolean
  readonly baseBranch: string
  rounds: number
  deliveredReportSeq: number
  rejectedFeedbacks: number
  bailed: boolean
  budgetTailCollected: boolean
  finalized: boolean
  abandoned: boolean
  readonly allChildren: string[]
  readonly reportedChildren: Map<string, Task>
  /** 已实际送出并确认送达的子单版本期望（供循环收尾兜底自动合入端到端同版复验，绝不合入未送达/发中换代的新版本） */
  readonly deliveredChildExpectations: Map<string, TaskExpectation>
  readonly reviewVerdicts: Map<string, { verdict: 'pass' | 'fail'; note?: string }>
  readonly pendingChildren: Map<string, DelegateCall>
  /** P-2 以 observe 模式收编的跨跨度子单 ID 集合（不进审核窗口，不进任何收尾直合或集成分支聚合候选；追问翻新后移除） */
  readonly observeOnlyChildIds: Set<string>
}

export interface DelegationAdoptResult {
  abandoned: boolean
  bailed: boolean
  budgetTailHandled: boolean
  adoptedCount: number
  hadDelegateIntent: boolean
  hasPendingChildren: boolean
  hasRejections: boolean
  turnOutput?: { response: string; delegationText?: string; scanTexts: string[] }
}

export interface DelegationWaitResult {
  handled: boolean
  abandoned?: boolean
  halted?: boolean
  response?: string
  delegationText?: string
  scanTexts?: string[]
}

/** Run 级有状态委派会话：拆出单步收编/拒单回灌/等待回灌/幂等收尾，支持外层统一动作闭环多次重入 */
export interface DelegationSession {
  readonly state: DelegationLoopState
  /** P1：同步本回合产出的 MCP 审核结论与 Prompt 评估注记 */
  syncTurnFeedback(responseText: string): void
  /** P2：收编本回合已受理派单/追问（含首次护栏 bail 与预算收尾） */
  adoptTurn(scanTexts: readonly string[], latestResponse: string): Promise<DelegationAdoptResult>
  /** P4：零新单/全被拒时的拒单回灌（带在途单摘要） */
  deliverRejections(): Promise<DelegationWaitResult>
  /** P5：等待 pendingChildren 并回灌（支持提前失败返回与全部终态汇总） */
  waitAndDeliver(): Promise<DelegationWaitResult>
  /** 本 Run 是否已有建出/收编的子任务 */
  hasChildren(): boolean
  /** 本 Run 是否仍有尚未最终汇报的在途子任务 */
  hasPendingChildren(): boolean
  /** 在途子单里是否已有终局失败的单（供回合协调器让派单等待插队，失败单先行回灌） */
  hasSettledFailure(): boolean
  /** 返回当前在途子单摘要（转义后供拒单/停靠提示复用） */
  peekPendingSummaries(): PendingChildSummary[]
  /** 关闭后续流式/MCP 新建派单 */
  suspendSpawns(): void
  /** 将最终展示文本按当前通道规则剥离派单/审核/评估标记 */
  formatFinalText(rawFinal: string): string
  /** P6：幂等执行唯一一次残余审核同步、遗留拒单落盘与 Git 集成收尾 */
  finalize(finalResponse: string, scanTexts: readonly string[]): Promise<DelegationOutcome>
}
