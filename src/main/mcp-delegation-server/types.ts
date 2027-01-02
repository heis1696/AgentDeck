import type { TeamCollabActions, buildTeamCollabView } from '../team-collab/tools'
// 工具定义、运行绑定与宿主快照的类型。
import type { RelayMessage } from '../../shared/relay-live'
import type { UserQuestionRequest } from '../../shared/user-question'
import type { FamilyNoteMutationResult, RelayConclusionInput } from '../../shared/family'
import type { RelayPlanCall } from '../../shared/relay-progress'
import type { MemoryBudgetCall, MemoryBudgetResult } from '../../shared/memory-budget'
import type { BrowserAgentCall, BrowserAgentResult } from '../../shared/browser/agent'
import type { ThinkingLevel, TodoItem } from '../../shared/types'
import type { CollabProtocol, DispatchDeliveryIdentity, DispatchFactInput } from '../../shared/dispatch-identity'
import type { DispatchDeliveryFailure } from '../execution/child-delivery'
import type { CloneWorkerInput, WorkerReviewRecord, WorkerReviewSummary } from '../../shared/team-evolution'
import type {
  MemoryCategory,
  WorkspaceMemoryEntryView,
  WorkspaceMemoryIndexItem,
  WorkspaceMemoryMutationResult,
  WorkspaceMemoryUpsertInput
} from '../../shared/workspace-memory'
import type { InnerCouncilRecord, InnerCouncilRequest } from '../../shared/inner-council'
import type { BorrowCall, BorrowMode } from '../../shared/borrow'
import type { AgentLike, ConsultCall, ContinueCall, DelegateCall, InvestigateCall, ReviewCall, RoundNote } from '../collab-types'
import type { TaskExpectation } from '../store'
import type { ConfirmDeliveryInput, ConfirmDeliveryResult } from '../delivery-confirmation'
import type { DeliveryToolPorts } from '../delivery-tools'
import type { ReviewMergeOutcome } from '../auto-merge'
import type { LargeRepoHint } from '../git'
import type { HostRoleKind, HostWorkspaceKind } from '../prompts/host'
import type { ReportCopyHint, RunFeedbackState } from '../execution/feedback-store'
import { readTextPage } from './args'

export interface DispatchWorkerReceipt extends Partial<DispatchDeliveryIdentity> {
  dispatchId?: string
  requestSpanId?: string
  adopted?: true
  deduplicated?: boolean
  warnings?: string[]
  deliveryGuaranteed?: false
}

export type DispatchWorkerResult = DispatchWorkerReceipt & (
  | { ok: true; childId: string; worker: string; status: string; isolatedWorktree: boolean }
  | { ok: true; pending: true; accepted?: false; worker: string; status: 'preparing'; isolatedWorktree: boolean }
  | { ok: false; error: string; accepted?: true; deliveryState?: DispatchDeliveryFailure }
)

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpToolCallOutcome {
  payload: Record<string, unknown>
  isError: boolean
  /** MCP ImageContent 附件（如浏览器截图）：server 层剥离出 JSON 文本单独成块回传 */
  images?: Array<{ data: string; mimeType: string }>
}

export interface McpActiveReportEntry {
  seq: number
  childId: string
  worker: string
  title: string
  status: string
  fullText: string
  copyPath?: string
  reviewable: boolean
  /** MCP 追问面：该子单当前是否可被 agentdeck_followup_worker 追问（随报告逐单计算） */
  canFollowUp?: boolean
  followUpUnavailableReason?: string
  /** 内存级版本期望（零新增持久化字段）：供 readReport / submitReview 实时核验，防止发中换代后读旧全文或把旧审核写到新版子单 */
  expected?: TaskExpectation
}

/** 单个回合内经 MCP 通道收集的结构化动作台账（回合末由 runner 与委派会话消费） */
export interface McpTurnActionSnapshot {
  reviews: Array<ReviewCall & { childId: string; seq: number }>
  roundNotes: RoundNote[]
  consults: ConsultCall[]
  investigates: InvestigateCall[]
  handoff: ContinueCall | null
}

/** 当前角色快照（动态读取，支持同 Run 跨回合变化；会话级静态工具开关保持 tools/list 前缀稳定） */
export interface McpContextSnapshot {
  taskId: string
  title: string
  roleKind: HostRoleKind
  agent?: { id: string; name: string; backend: string; role?: string; systemPrompt?: string }
  workspaceKind: HostWorkspaceKind
  readOnlyWorkspace?: boolean
  workdir: string
  subordinates: AgentLike[]
  consultPeers: AgentLike[]
  remainingRounds: number
  currentDepth: number
  maxDepth: number
  spawnsSuspended: boolean
  canConsult: boolean
  /** 本任务已有可续聊咨询清单与剩余预算（新版 ConsultService 提供） */
  activeConsults?: Array<{ consultId: string; targetName: string; targetBackend: string; status: string; rounds: number; canContinue: boolean }>
  consultBudget?: { used: number; limit: number; remaining: number }
  canInvestigate: boolean
  /** 领队追问面：当前 Run 下归属本领队的子单及各自能否被 agentdeck_followup_worker 追问 */
  followableChildren?: Array<{ childTaskId: string; worker: string; backend: string; title: string; status: string; sharedWorkspace: boolean; canFollowUp: boolean; reason?: string }>
  /** 会话级静态工具开关：供 tools/list 保持前缀稳定，避免按回合增删工具破坏 Prompt Cache */
  hasInvestigateTool?: boolean
  canAskUser?: boolean
  canHandoff: boolean
  /** A4：本阶段仍有待答/待发输入且无有效后继——agentdeck_handoff_phase 受理即拒绝（用户输入优先于新接力） */
  relayBlockedByPendingInput?: boolean
  relay?: Pick<import('../../shared/relay-progress').RelayProgress,
    'stage' | 'stageTaskId' | 'sessionIndex' | 'handoffCount' | 'requirementVersion' | 'state'> & {
    contextAlert: import('../../shared/context-usage').ContextAlertTier
  }
  /** 接力后继与持续施工首阶段才注册收官申报工具 */
  canConcludeRelay?: boolean
  canReadParentTask?: boolean
  parentTask?: { taskId: string; title: string; totalChars: number; hasRootTask?: boolean }
  familyNotePermission?: 'manage' | 'readonly' | 'none'
  /** 统一家族 ID（家族备注读写与脑内会议归属用） */
  familyId?: string
  /** 接力链坐标标签（如「第 2 棒」；家族备注作者元信息用） */
  stageLabel?: string
  canConveneCouncil?: boolean
  innerCouncilBudget?: { used: number; limit: number; remaining: number }
  innerCouncilMaxMembers?: number
  canBorrow?: boolean
  borrowBudget?: { used: number; limit: number; remaining: number }
  borrowableAgents?: Array<{ name: string; backend: string; model?: string; role?: string; sharedWorkspace: boolean; note?: string; alreadyConsultant?: boolean; alreadyBorrowedMode?: BorrowMode }>
  userRules?: Array<{ id: string; scope: 'global' | 'workspace'; title: string; content: string }>
  largeRepoHint?: LargeRepoHint
  /** P-2 B1 只读协作协议会话级冻结快照（缺省按 'legacy' 处置） */
  collabProtocol?: CollabProtocol
  /** 联合攻坚实时计划、进度、依赖与阻塞；普通任务缺省 */
  teamCollab?: ReturnType<typeof buildTeamCollabView>
  /** 内置可见浏览器实时运行态（仅挂接浏览器服务时返回；enabled 为设置总开关实时值） */
  browser?: { enabled: boolean; readOnly: boolean; allowUserTabs: boolean }
}

/** 由 TaskRunner 注入给单个 Run 的 MCP 宿主上下文端口 */
export interface McpRunBinding extends DeliveryToolPorts {
  readonly taskId: string
  readonly runId: string
  /** 可选：由 TaskRunner 按 RunClaim 持有的 Run 级状态（提供时 MCP Server 退化为纯薄 RPC 门面穿透读写；省略时由 Server 自建兼容隔离态） */
  readonly feedbackState?: RunFeedbackState
  /** 联合攻坚动作端口：仅总协调与协作队长挂接 */
  readonly teamCollab?: TeamCollabActions
  /** 当前运行是否仍有效（防旧 Run 迟到调用） */
  isActive(): boolean
  /** 每次合法工具调用续命空闲看门狗 */
  onActivity?(): void
  /** 查询宿主侧是否存在待执行/在途异步协作（如尚未收编的派单建树），供 ask_user 受理期互斥使用 */
  describePendingAsyncWork?(): string[]
  /** 握手 initialize.instructions（宿主平台声明，免疫自动压缩） */
  getInstructions(): string
  /** 当前角色快照（动态读取，支持同 Run 跨回合变化） */
  getContextSnapshot(): McpContextSnapshot
  todo?(todos?: TodoItem[]): { ok: true; todos: TodoItem[] } | { ok: false; error: string }
  memoryBudget?(call: MemoryBudgetCall, connectionSignal?: AbortSignal): Promise<MemoryBudgetResult>
  readParentTask?(req: { scope?: 'parent' | 'root'; offset?: number; limit?: number }):
    | ({ ok: true; scope: 'parent' | 'root'; parentTaskId: string; title: string; hasRootTask: boolean } & ReturnType<typeof readTextPage>)
    | { ok: false; error: string }
  /** 异步派发子任务：内部复用 ChildSpawner，同步返回接单或具名拒因；建单超过快答窗口
   *  （大仓冷建树）则返回 pending（已受理·建单中），建单在后台继续并照常回灌 */
  askUser?(req: UserQuestionRequest): { ok: true; questionId: string } | { ok: false; error: string }
  dispatchWorker(call: DelegateCall): Promise<DispatchWorkerResult>
  /** 追问既有子单（同单返工/追问/复审）：与 dispatchWorker 同构的同步快答——校验+异步入队，
   *  快答窗口内回启动结果，超窗回 pending（已受理·准备中），绝不阻塞撞客户端超时 */
  followupWorker?(call: { childTaskId: string; prompt: string; reason?: string; summary?: boolean; thinking?: ThinkingLevel; invalidThinking?: string }): Promise<
    | { ok: true; childId: string; worker: string; status: string; isolatedWorktree: boolean; reusedSamePath?: boolean; deduplicated?: boolean }
    | { ok: true; pending: true; childId: string; worker: string; status: 'preparing'; isolatedWorktree: boolean }
    | { ok: false; error: string }
  >
  /** 审核已完成子单：只记录结论，不等合入。pendingMerge 表示有改动等待合入 */
  submitReview(input: { childId: string; seq: number; verdict: 'pass' | 'fail'; note?: string; expected?: TaskExpectation }):
    | Promise<
        | { ok: true; workerReview?: { total: number; failed: number; highFailureAlert: boolean }; pendingMerge?: boolean }
        | { ok: false; error: string }
      >
    | { ok: true; workerReview?: { total: number; failed: number; highFailureAlert: boolean }; pendingMerge?: boolean }
    | { ok: false; error: string }
  /** 把已审核通过的交付立刻合入当前工作区，逐份返回结果；remaining 为仍未合入的份数 */
  mergeReviewed?(): Promise<{ ok: true; results: Array<{ seq: number } & ReviewMergeOutcome>; remaining: number } | { ok: false; error: string }>
  /** 对单份交付按审核版本核对或记录人工处置，不执行合入或回收。 */
  confirmDelivery?(input: ConfirmDeliveryInput): Promise<ConfirmDeliveryResult>
  /** 实时核验子单是否仍匹配报告发出时的版本快照（防止发中换代后读旧全文或跨代审核） */
  matchesChildVersion?(childId: string, expected: TaskExpectation): boolean
  /** 未命中内存报告时查询所属任务磁盘副本路径线索（只查当前 taskId，绝不跨任务泄露） */
  resolveReportCopyHint?(req: { reportId?: string; seq?: number }): ReportCopyHint | null
  /** 记录领队本轮评估 */
  recordRound(note: RoundNote): void
  /** 可选旁路端口：上报 MCP 层受理前拒绝等调度事实（写入失败不得阻断工具返回） */
  recordDispatchFact?(fact: DispatchFactInput): void
  /** 校验阶段接力是否允许（重复阶段等准入复核；接力次数只用于展示与诊断，不再设累计上限） */
  validateHandoff(call: ContinueCall): { ok: true } | { ok: false; error: string }
  /** 阶段接力通过校验后的即时留痕钩子（供渲染层输出特殊接力卡片） */
  onHandoff?(call: ContinueCall): void
  /** 跨队长咨询登记后的即时留痕钩子（供渲染层输出咨询卡片） */
  onConsult?(call: ConsultCall): void
  /** 只读调查登记后的即时留痕钩子（供渲染层输出调查卡片） */
  onInvestigate?(call: InvestigateCall): void
  /** 编外借调申请登记后的即时留痕钩子（供渲染层输出借调申请卡片；reusedIssueGrant=true 时免审批复用） */
  onBorrow?(call: BorrowCall, meta?: { reusedIssueGrant?: boolean }): void
  /** 工作区避坑记忆读写端口（全员可读；仅 leader/solo/office 可写删） */
  readRelayMail?: (ackIds: string[]) => { ok: true; messages: RelayMessage[]; requirementVersion?: number } | { ok: false; error: string }
  workspaceMemory?: {
    getIndex(): Promise<WorkspaceMemoryIndexItem[]>
    read(ids: string[]): Promise<{ ok: boolean; error?: string; entries: WorkspaceMemoryEntryView[]; missingIds: string[] }>
    search(input: { query?: string; category?: MemoryCategory }): Promise<{ ok: boolean; error?: string; entries: WorkspaceMemoryEntryView[] }>
    upsert(input: WorkspaceMemoryUpsertInput): Promise<WorkspaceMemoryMutationResult>
    delete(id: string, reason?: string): Promise<WorkspaceMemoryMutationResult>
  }
  /** 领队自主建队与评价调优端口（仅 leader 可见） */
  teamEvolution?: {
    getReviews(workerQuery?: string, scope?: 'workspace' | 'all'): {
      ok: boolean
      error?: string
      workers?: Array<{ id: string; name: string; isPrototype: boolean; scope: 'prototype' | 'global' | 'workspace'; locked: boolean; summary: WorkerReviewSummary; recentRecords: WorkerReviewRecord[] }>
    }
    cloneWorker(input: CloneWorkerInput): Promise<{ ok: true; worker: AgentLike } | { ok: false; error: string }>
    tuneWorker(input: unknown): Promise<{ ok: true; proposalId: string; workerName: string } | { ok: false; error: string }>
    retireWorker(workerQuery: string, reason?: string): Promise<{ ok: true; retiredId: string; retiredName: string; restoredPrototypes: string[] } | { ok: false; error: string }>
    togglePrototype(prototypeQuery: string, active: boolean): Promise<{ ok: true; prototypeId: string; prototypeName: string; active: boolean } | { ok: false; error: string }>
  }
  /** 脑内会议（Inner Council）端口（仅根任务 leader / solo 可用，参数列表保持静态） */
  innerCouncil?: {
    convene(request: InnerCouncilRequest): Promise<
      | { ok: true; council: InnerCouncilRecord }
      | { ok: false; error: string; maxMembers?: number }
    >
  }
  /** 阶段接力收官申报即时留痕钩子（供渲染层输出收官卡片；接力优先，同回合 handoff 会被 runner 忽略） */
  onConcludeRelay?: (conclusion: RelayConclusionInput) => void
  /** 施工计划登记端口（受理即 TaskStore.transaction 落盘，主进程与 sidecar 共用 src/main/relay-plan.ts 实现；
   *  未挂接时工具调用返回具名错误，失败须明确） */
  registerRelayPlan?: (call: RelayPlanCall) => { ok: true; deduped?: boolean; version: number } | { ok: false; error: string }
  /** 家族临时备注写端口（按 familyNotePermission 动态注册写工具；runner 侧组装 FamilyNoteActor） */
  familyNotes?: {
    add: (content: string) => FamilyNoteMutationResult
    update: (noteId: string, content: string) => FamilyNoteMutationResult
    remove: (noteId: string) => FamilyNoteMutationResult
  }
  /** 内置可见浏览器动作端口（TaskRunner 按浏览器服务挂接；未挂接时工具不暴露） */
  browser?: (call: BrowserAgentCall, connectionSignal?: AbortSignal) => Promise<BrowserAgentResult>
  /** 批量响应发出前复验实时浏览器授权与目标标签访问权（撤权或失活时返回 false） */
  verifyBrowserAccess?: (tabId?: string) => boolean
  /** 浏览器单调递增授权代次（用于识别批内撤权后重授或无 tabId 响应的缓存失效） */
  getBrowserAccessEpoch?: () => number | undefined
}

export interface ActiveRunEntry {
  readonly taskId: string
  readonly token: string
  readonly tokenDigest: Buffer
  readonly sessionHeaderId: string
  binding: McpRunBinding
  /** 固定初始名册以保持动态编制变化时工具定义稳定。 */
  initialSubordinates: AgentLike[]
  /** 固定初始顾问名单与咨询工具形态，避免会话内顾问/能力变化改写 tools/list（保护 Prompt Cache）。 */
  initialConsultPeers: AgentLike[]
  /** 会话注册时的咨询工具暴露资格（canConsult && consultPeers.length > 0） */
  initialCanConsultTool: boolean
  /** 会话注册时影响 consult_captain schema 形状的动态名单模式（即当时的 canBorrow） */
  initialDynamicConsult: boolean
  /** 会话注册时 hasFeedbackCapability 里对应的咨询资格（leader/solo 且满足咨询暴露资格） */
  initialHasConsultFeedback: boolean
  /** P-2 B1 只读协作协议会话级冻结快照（缺省 'legacy'；rebindOrRegisterRun 复用会话标记时不刷新） */
  collabProtocol: CollabProtocol
  /** 会话注册时的动态名单形态（(!!teamEvolution || canBorrow===true) && roleKind==='leader'），避免 canBorrow 翻转改写 schema/description */
  initialDynamicRoster: boolean
  /** 会话注册时的回灌读取能力（控制 agentdeck_read_report 静态暴露），避免 canBorrow 翻转导致工具增删 */
  initialHasFeedbackCapability: boolean
  /** 会话注册时的借调工具暴露资格（(leader || solo) && canBorrow===true），避免 canBorrow 翻转导致工具增删 */
  initialCanBorrowTool: boolean
  /** 会话注册时的浏览器工具暴露资格（挂接端口 && 快照 enabled && 角色支持），rebind 复用会话时不刷新（保护 Prompt Cache） */
  initialHasBrowserTool: boolean
  /** 会话注册时的浏览器只读形态（决定 tools/list 中 browser 的 schema 形态；rebind 不刷新） */
  initialBrowserReadOnly: boolean
  /** 当前是否有活跃执行（idle 期设为 false，拒绝闲置调用但保留常驻会话 Token 供 followUp 重绑） */
  active: boolean
  /** 当 binding 未注入 RunFeedbackState（独立单测/兼容调用方）时的隔离回退状态 */
  fallbackState: RunFeedbackState
}

export function stateOf(entry: ActiveRunEntry): RunFeedbackState {
  return entry.binding.feedbackState ?? entry.fallbackState
}
