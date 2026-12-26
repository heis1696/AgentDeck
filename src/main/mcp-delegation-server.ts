// AgentDeck 纯 Node 零依赖 Per-Run MCP Server（Streamable HTTP，JSON-RPC 2.0）。
// 严守主进程热更链路零运行时 npm 依赖：仅使用 node:http / node:crypto。
//
// 安全与隔离契约：
// - 只监听 127.0.0.1:0（OS 临时回环端口），绝不对外网卡暴露；
// - 每个 Run 签发 32 字节随机 Bearer Token，以 SHA-256 + timingSafeEqual 校验；
// - Run 结束、取消或换手后立即吊销 Token，拒绝迟到/越权调用；
// - tools/list 按任务角色与基础能力在会话内保持静态稳定，不在回合间增删工具或改写描述，
//   以最大化保护 Prompt Cache；越权/预算/实时可审核单号在 tools/call 与 agentdeck_context 运行时校验；
// - 所有工具均为短平快同步返回（派单只校验+异步入队，严禁在 MCP tool call 内阻塞等子任务）。
import { normalizeUserQuestionRequest, type UserQuestionRequest } from '../shared/user-question'
import http from 'node:http'
import path from 'node:path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  FAMILY_NOTE_MAX_CHARS,
  isRelayConclusionStatus,
  RELAY_CONCLUSION_PHASE_MAX_CHARS,
  RELAY_CONCLUSION_PHASES_MAX,
  RELAY_CONCLUSION_SUMMARY_MAX_CHARS,
  type FamilyNoteMutationResult,
  type RelayConclusionInput
} from '../shared/family'
import { AGENT_THINKING_VALUES, THINKING_LEVELS, isThinkingLevel, type AgentThinking, type ThinkingLevel } from '../shared/types'
import {
  DISPATCH_DECISION_REASON_MAX_CHARS,
  DISPATCH_DECISIONS,
  DISPATCH_TASK_TYPES,
  isDispatchDecision,
  isDispatchTaskType,
  type CollabProtocol,
  type DispatchDecision,
  type DispatchFactInput,
  type DispatchTaskType
} from '../shared/dispatch-identity'
import { WRITE_SCOPE_MAX_ITEMS, normalizeWriteScope } from '../shared/write-scope'
import {
  EVOLUTION_NAME_MAX_CHARS,
  EVOLUTION_NOTE_MAX_CHARS,
  EVOLUTION_PROMPT_MAX_CHARS,
  EVOLUTION_ROLE_MAX_CHARS,
  type CloneWorkerInput,
  type TuneWorkerInput,
  type WorkerReviewRecord,
  type WorkerReviewSummary
} from '../shared/team-evolution'
import {
  AGENT_WRITABLE_MEMORY_CATEGORIES,
  MEMORY_CATEGORIES,
  WORKSPACE_MEMORY_MAX_CONTENT_CHARS,
  WORKSPACE_MEMORY_MAX_CREATES_PER_RUN,
  WORKSPACE_MEMORY_MAX_REFS,
  WORKSPACE_MEMORY_MAX_TITLE_CHARS,
  isAgentWritableMemoryCategory,
  isMemoryCategory,
  type MemoryCategory,
  type WorkspaceMemoryEntryView,
  type WorkspaceMemoryIndexItem,
  type WorkspaceMemoryMutationResult,
  type WorkspaceMemoryUpsertInput
} from '../shared/workspace-memory'
import {
  DEFAULT_INNER_COUNCIL_MAX_MEMBERS,
  INNER_COUNCIL_CONTEXT_MAX_CHARS,
  INNER_COUNCIL_MAX_MEMBERS_MAX,
  INNER_COUNCIL_MAX_ROUNDS,
  INNER_COUNCIL_MEMBER_NAME_MAX_CHARS,
  INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS,
  INNER_COUNCIL_MIN_MEMBERS,
  INNER_COUNCIL_TOPIC_MAX_CHARS,
  type InnerCouncilMemberInput,
  type InnerCouncilRecord,
  type InnerCouncilRequest
} from '../shared/inner-council'
import {
  BORROW_MODES,
  BORROW_PROMPT_MAX_CHARS,
  BORROW_REASON_MAX_CHARS,
  isBorrowMode,
  type BorrowCall,
  type BorrowMode
} from '../shared/borrow'
import type { AgentLike, ConsultCall, ContinueCall, DelegateCall, InvestigateCall, ReviewCall, RoundNote } from './delegate'
import type { TaskExpectation } from './store'
import type { ReviewMergeOutcome } from './auto-merge'
import type { LargeRepoHint } from './git'
import type { HostRoleKind, HostWorkspaceKind } from './prompts/host'
import { REPORT_INLINE_MAX } from './prompts/delegation'
import {
  createRunFeedbackState,
  drainBorrowInbox,
  drainConsultInbox,
  drainCouncilInbox,
  drainHandoffInbox,
  drainInvestigateInbox,
  drainRelayConclusionInbox,
  drainRoundFeedbackInbox,
  drainTurnActionInbox,
  type ReportCopyHint,
  type RunFeedbackState
} from './execution/feedback-store'

const MAX_BODY_BYTES = 4 * 1024 * 1024
const DEFAULT_PROTOCOL_VERSION = '2025-03-26'
const MAX_REPORT_CHUNK_CHARS = 32_000
const DEFAULT_REPORT_CHUNK_CHARS = 8_000
const WRITE_SCOPE_ITEM_MAX_LENGTH = 200
const MAX_RECEIPT_WARNINGS = 5

function readWindow(args: Record<string, unknown>) {
  const offset = typeof args.offset === 'number' && Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0
  const rawLimit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? args.limit : DEFAULT_REPORT_CHUNK_CHARS
  return { offset, limit: Math.max(200, Math.min(MAX_REPORT_CHUNK_CHARS, rawLimit)) }
}

export function readTextPage(text: string, req: { offset?: number; limit?: number }) {
  const { offset, limit } = readWindow(req)
  const content = text.slice(offset, offset + limit)
  const nextOffset = offset + content.length
  const hasMore = nextOffset < text.length
  return { totalChars: text.length, offset, returnedChars: content.length, hasMore, ...(hasMore ? { nextOffset } : {}), content }
}

/** 内部 MCP 工具名常量（单源定义，供 MCP Server、权限自动放行与冒烟测试共用） */
export const AGENTDECK_MCP_SERVER_NAME = 'agentdeck' as const
export const AGENTDECK_MCP_TOOLS = {
  askUser: 'agentdeck_ask_user',
  context: 'agentdeck_context',
  dispatchWorker: 'agentdeck_dispatch_worker',
  followupWorker: 'agentdeck_followup_worker',
  submitReview: 'agentdeck_submit_review',
  readReport: 'agentdeck_read_report',
  readParentTask: 'agentdeck_read_parent_task',
  recordRound: 'agentdeck_record_round',
  consultCaptain: 'agentdeck_consult_captain',
  investigate: 'agentdeck_investigate',
  borrowWorker: 'agentdeck_borrow_worker',
  handoffPhase: 'agentdeck_handoff_phase',
  memoryRead: 'agentdeck_memory_read',
  memorySearch: 'agentdeck_memory_search',
  memoryUpsert: 'agentdeck_memory_upsert',
  memoryDelete: 'agentdeck_memory_delete',
  workerReviews: 'agentdeck_worker_reviews',
  cloneWorker: 'agentdeck_clone_worker',
  tuneWorker: 'agentdeck_tune_worker',
  retireWorker: 'agentdeck_retire_worker',
  togglePrototype: 'agentdeck_toggle_prototype',
  conveneCouncil: 'agentdeck_convene_council',
  concludeRelay: 'agentdeck_conclude_relay',
  familyNoteAdd: 'agentdeck_family_note_add',
  familyNoteUpdate: 'agentdeck_family_note_update',
  familyNoteDelete: 'agentdeck_family_note_delete'
} as const

const INTERNAL_TOOL_NAMES = new Set<string>(Object.values(AGENTDECK_MCP_TOOLS))
/** 九个异步协作工具（统一回执最小集：成功 ok:true + accepted:true + nextStep，拒绝 ok:false + accepted:false + error） */
const ASYNC_COLLAB_TOOL_NAMES = new Set<string>([
  AGENTDECK_MCP_TOOLS.dispatchWorker,
  AGENTDECK_MCP_TOOLS.followupWorker,
  AGENTDECK_MCP_TOOLS.investigate,
  AGENTDECK_MCP_TOOLS.consultCaptain,
  AGENTDECK_MCP_TOOLS.borrowWorker,
  AGENTDECK_MCP_TOOLS.conveneCouncil,
  AGENTDECK_MCP_TOOLS.askUser,
  AGENTDECK_MCP_TOOLS.handoffPhase,
  AGENTDECK_MCP_TOOLS.concludeRelay
])

/** 识别 AgentDeck 内部协作 MCP 工具名（各 CLI 命名前缀差异：mcp__agentdeck__* / mcp_agentdeck_* / agentdeck:* / 裸名），
 *  供非 yolo 模式的权限桥自动放行，避免领队派单/审核弹人工权限确认。 */
export function isAgentDeckMcpToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase()
  if (!normalized) return false
  if (INTERNAL_TOOL_NAMES.has(normalized)) return true
  if (
    normalized.startsWith('mcp__agentdeck__')
    || normalized.startsWith('mcp_agentdeck_')
    || normalized.startsWith('agentdeck__')
    || normalized.startsWith('agentdeck:')
    || normalized.startsWith('agentdeck/')
  ) {
    return true
  }
  return false
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpToolCallOutcome {
  payload: Record<string, unknown>
  isError: boolean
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

/** 单个回合内经 MCP 通道收集的结构化动作台账（回合末由 runner / runDelegationLoop 消费） */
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
  /** 接力后继棒（canHandoff 且有 continuesFrom）才注册收官申报工具 */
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
}

/** 由 TaskRunner 注入给单个 Run 的 MCP 宿主上下文端口 */
export interface McpRunBinding {
  readonly taskId: string
  readonly runId: string
  /** 可选：由 TaskRunner 按 RunClaim 持有的 Run 级状态（提供时 MCP Server 退化为纯薄 RPC 门面穿透读写；省略时由 Server 自建兼容隔离态） */
  readonly feedbackState?: RunFeedbackState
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
  readParentTask?(req: { scope?: 'parent' | 'root'; offset?: number; limit?: number }):
    | ({ ok: true; scope: 'parent' | 'root'; parentTaskId: string; title: string; hasRootTask: boolean } & ReturnType<typeof readTextPage>)
    | { ok: false; error: string }
  /** 异步派发子任务：内部复用 ChildSpawner，同步返回接单或具名拒因；建单超过快答窗口
   *  （大仓冷建树）则返回 pending（已受理·建单中），建单在后台继续并照常回灌 */
  askUser?(req: UserQuestionRequest): { ok: true; questionId: string } | { ok: false; error: string }
  dispatchWorker(call: DelegateCall): Promise<
    | { ok: true; childId: string; worker: string; status: string; isolatedWorktree: boolean; deduplicated?: boolean; dispatchId?: string; warnings?: string[]; adopted?: true }
    | { ok: true; pending: true; worker: string; status: 'preparing'; isolatedWorktree: boolean; dispatchId?: string; warnings?: string[]; adopted?: true }
    | { ok: false; error: string }
  >
  /** 追问既有子单（同单返工/追问/复审）：与 dispatchWorker 同构的同步快答——校验+异步入队，
   *  快答窗口内回启动结果，超窗回 pending（已受理·准备中），绝不阻塞撞客户端超时 */
  followupWorker?(call: { childTaskId: string; prompt: string; reason?: string; summary?: boolean; thinking?: ThinkingLevel; invalidThinking?: string }): Promise<
    | { ok: true; childId: string; worker: string; status: string; isolatedWorktree: boolean; reusedSamePath?: boolean; deduplicated?: boolean }
    | { ok: true; pending: true; childId: string; worker: string; status: 'preparing'; isolatedWorktree: boolean }
    | { ok: false; error: string }
  >
  /** 审核已完成子单：立刻落看板状态；开启自动合入且 verdict=pass 时同步合入当前分支并返回合并结果 */
  submitReview(input: { childId: string; seq: number; verdict: 'pass' | 'fail'; note?: string; expected?: TaskExpectation }):
    | Promise<
        | { ok: true; workerReview?: { total: number; failed: number; highFailureAlert: boolean }; merge?: ReviewMergeOutcome }
        | { ok: false; error: string }
      >
    | { ok: true; workerReview?: { total: number; failed: number; highFailureAlert: boolean }; merge?: ReviewMergeOutcome }
    | { ok: false; error: string }
  /** 实时核验子单是否仍匹配报告发出时的版本快照（防止发中换代后读旧全文或跨代审核） */
  matchesChildVersion?(childId: string, expected: TaskExpectation): boolean
  /** 未命中内存报告时查询所属任务磁盘副本路径线索（只查当前 taskId，绝不跨任务泄露） */
  resolveReportCopyHint?(req: { reportId?: string; seq?: number }): ReportCopyHint | null
  /** 记录领队本轮评估 */
  recordRound(note: RoundNote): void
  /** 可选旁路端口：上报 MCP 层受理前拒绝等调度事实（写入失败不得阻断工具返回） */
  recordDispatchFact?(fact: DispatchFactInput): void
  /** 校验阶段接力是否允许（防重复阶段或超接力链上限） */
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
    tuneWorker(input: TuneWorkerInput): Promise<{ ok: true; worker: AgentLike; revisionId: string } | { ok: false; error: string }>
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
  /** 家族临时备注写端口（按 familyNotePermission 动态注册写工具；runner 侧组装 FamilyNoteActor） */
  familyNotes?: {
    add: (content: string) => FamilyNoteMutationResult
    update: (noteId: string, content: string) => FamilyNoteMutationResult
    remove: (noteId: string) => FamilyNoteMutationResult
  }
}

interface ActiveRunEntry {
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
  /** 当前是否有活跃执行（idle 期设为 false，拒绝闲置调用但保留常驻会话 Token 供 followUp 重绑） */
  active: boolean
  /** 当 binding 未注入 RunFeedbackState（独立单测/兼容调用方）时的隔离回退状态 */
  fallbackState: RunFeedbackState
}

function stateOf(entry: ActiveRunEntry): RunFeedbackState {
  return entry.binding.feedbackState ?? entry.fallbackState
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested !== 'string') return DEFAULT_PROTOCOL_VERSION
  const trimmed = requested.trim()
  if (/^202[4-9]-\d{2}-\d{2}$/.test(trimmed)) return trimmed
  return DEFAULT_PROTOCOL_VERSION
}

function buildToolDefinitions(entry: ActiveRunEntry): McpToolDefinition[] {
  const snap = entry.binding.getContextSnapshot()
  const tools: McpToolDefinition[] = [
    {
      name: AGENTDECK_MCP_TOOLS.context,
      description: '只读查询角色、工作区和能力。压缩后或名单、预算、编号不确定时查一次。activeReports 给出本批审核资格，readableReports 列出可读报告。不要轮询进度。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    }
  ]
  if (snap.canReadParentTask === true && entry.binding.readParentTask) tools.push({
    name: AGENTDECK_MCP_TOOLS.readParentTask,
    description: '子单缺少背景时分页查阅上级原文。仅供参考，以【子任务指令】为准。hasMore 为真时沿用 scope，将 nextOffset 传给 offset。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['parent', 'root'], description: '默认 parent（直属上级任务），root 为顶层原始任务' },
        offset: { type: 'integer', minimum: 0, description: '起始字符偏移，默认 0' },
        limit: { type: 'integer', minimum: 200, maximum: MAX_REPORT_CHUNK_CHARS, description: `本次读取字符数，默认 ${DEFAULT_REPORT_CHUNK_CHARS}，上限 ${MAX_REPORT_CHUNK_CHARS}` }
      },
      additionalProperties: false
    }
  })
  if (snap.canAskUser && entry.binding.askUser) tools.push({
    name: AGENTDECK_MCP_TOOLS.askUser,
    description: '关键决定需要用户拍板时弹出选项栏。相关问题合并为一次调用。受理后立即结束回复，等待答案回灌，不重复提问、不同时接力或收官。无头模式禁用 CLI 原生交互提问。',
    inputSchema: { type: 'object', properties: {
      title: { type: 'string', maxLength: 200, description: '简短的决策主题' },
      description: { type: 'string', maxLength: 2000, description: '用户做决定所需的背景和影响' },
      questions: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'object', properties: {
        question: { type: 'string', minLength: 1, maxLength: 200 }, options: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', properties: { label: { type: 'string', minLength: 1, maxLength: 200 }, description: { type: 'string', maxLength: 2000 }, recommended: { type: 'boolean' } }, required: ['label'], additionalProperties: false } },
        multiSelect: { type: 'boolean', description: '允许同时选多项，默认单选' },
        allowCustom: { type: 'boolean', description: '允许用户填写自定义答案，默认关闭' }
      }, required: ['question', 'options'], additionalProperties: false } }
    }, required: ['questions'], additionalProperties: false }
  })

  const dynamicRoster = entry.initialDynamicRoster
  const roster = entry.initialSubordinates
  const workerNames = roster.map((worker) => worker.name)
  const hasInvestigation = (snap.hasInvestigateTool ?? snap.canInvestigate) && roster.length > 0
  const workerTarget = dynamicRoster
    ? { type: 'string', description: `填队员名称。初始队员有${workerNames.join('、')}。调整编制或借调临时队员后查 agentdeck_context 的 delegation.subordinates` }
    : { type: 'string', enum: workerNames, description: '从名单选择队员名称' }
  if (snap.roleKind === 'leader' && roster.length > 0) {
    const rosterDesc = roster
      .map((s) => `${s.name}（${s.backend}${s.role ? '，' + s.role : ''}${s.sharedWorkspace ? '，只读共享不改文件' : ''}${s.note ? '，' + s.note : ''}）`)
      .join('；')
    const dispatchAfterClause = entry.collabProtocol === 'b1'
      ? '派完可继续不产生写入的只读工作，做完结束回复，不轮询。'
      : '本批派完结束回复，不轮询。'
    tools.push({
      name: AGENTDECK_MCP_TOOLS.dispatchWorker,
      description: `异步派发独立交付，可向同一队员并行派发不同子单。各单写入范围避免重叠。${hasInvestigation ? '只读核查优先用 agentdeck_investigate。' : ''}${dynamicRoster ? '初始名单（变更后查 agentdeck_context）' : '可派队员'}有${rosterDesc}。pending 表示已受理建单中，切勿当作失败重复派发。${dispatchAfterClause}失败单可能先回灌，其余仍在执行。`,
      inputSchema: {
        type: 'object',
        properties: {
          to: workerTarget,
          prompt: {
            type: 'string',
            description: '写自包含指令，列目标、可改范围、约束和验收。文件用仓库相对路径。系统不再自动附带上级原文。'
          },
          background: { type: 'string', description: '只补充必要背景，执行要求写入 prompt' },
          reason: {
            type: 'string',
            description: '可选：一句话说明为何派给该队员（展示在任务时间线，便于人理解调度）'
          },
          summary: {
            type: 'boolean',
            description: `预计报告超过 ${REPORT_INLINE_MAX} 字且需要压缩结论时设为 true`
          },
          sparse: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：大仓稀疏检出目录前缀列表（仅目录粒度、不含通配符，如 ["src/main", "docs"]）；拿不准时省略走全量'
          },
          thinking: {
            type: 'string',
            enum: [...THINKING_LEVELS],
            description: '仅覆盖本次子任务的思考强度'
          },
          taskType: {
            type: 'string',
            enum: [...DISPATCH_TASK_TYPES],
            description: '可选：任务类型，仅用于统计'
          },
          writeScope: {
            type: 'array',
            items: { type: 'string', maxLength: WRITE_SCOPE_ITEM_MAX_LENGTH },
            maxItems: WRITE_SCOPE_MAX_ITEMS,
            description: '可选：本单改动相对路径或尾 / 目录前缀（仅预警）'
          },
          leaderWriteScope: {
            type: 'array',
            items: { type: 'string', maxLength: WRITE_SCOPE_ITEM_MAX_LENGTH },
            maxItems: WRITE_SCOPE_MAX_ITEMS,
            description: '可选：领队本批改动范围（同上格式，仅预警）'
          }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })

    // submit_review 保持会话内静态暴露（schema 不嵌动态单号），避免跨轮改写前缀破坏 Prompt Cache；
    // 未产生报告前或单号无效时由 executeToolCall 返回明确 isError 说明。
    tools.push({
      name: AGENTDECK_MCP_TOOLS.submitReview,
      description: '审核本批 activeReports 中 reviewable=true 的委派单。pass 可能触发即时合入，检查返回的 merge.status。同单按顺序审核，fail 不能撤销已合入的改动。调查和咨询无需审核。',
      inputSchema: {
        type: 'object',
        properties: {
          seq: { type: 'integer', minimum: 1, description: '子单号数字（例如单号 #1 传 1；见回灌消息或 agentdeck_context）' },
          verdict: { type: 'string', enum: ['pass', 'fail'], description: '审核结论：pass 或 fail' },
          note: { type: 'string', description: '可选：一句话说明通过理由或退回原因' }
        },
        required: ['seq', 'verdict'],
        additionalProperties: false
      }
    })

    // followup_worker 与 submit_review/read_report 同规：schema 不含动态单号/队员名/id，
    // 跨回合 tools/list 逐字节稳定（保护 Prompt Cache）；目标子单合法性在 tools/call 运行时校验，
    // 拒因附带 followableChildren 列表供当场纠偏。
    tools.push({
      name: AGENTDECK_MCP_TOOLS.followupWorker,
      description: '仅续办本次运行已派出的原单，如补改或复核。查 agentdeck_context 的 delegation.followableChildren，选 canFollowUp=true 的 childTaskId。调查单不可追问。独立工作用 agentdeck_dispatch_worker。同单合并为一条指令，受理后结束回复等回灌。',
      inputSchema: {
        type: 'object',
        properties: {
          childTaskId: { type: 'string', description: '复制回灌 [子单标识] 的 childTaskId，不填数字 seq 或 reportId' },
          prompt: { type: 'string', description: '本轮追问指令（在原单上下文上继续：目标、专属约束、验收要点；文件一律写仓库相对路径，不要重做首轮已完成的工作）' },
          reason: { type: 'string', description: '可选：一句话说明追问原因（展示在任务时间线，便于人理解调度）' },
          summary: { type: 'boolean', description: `预计报告超过 ${REPORT_INLINE_MAX} 字且需要压缩结论时设为 true` },
          thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '仅覆盖本次追问的思考强度' }
        },
        required: ['childTaskId', 'prompt'],
        additionalProperties: false
      }
    })
  }

  // agentdeck_read_report 向所有具备回灌能力的 leader / solo / 会议发言宿主静态暴露（会话注册时冻结，避免中途能力翻转破坏 Prompt Cache）
  if (entry.initialHasFeedbackCapability) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.readReport,
      description: '分页读完整报告。委派用数字 seq，咨询、会议、调查或借调用 reportId，二选一。编号来自回灌或 agentdeck_context 的 readableReports。hasMore 为真时沿用编号，将 nextOffset 传给 offset。',
      inputSchema: {
        type: 'object',
        properties: {
          seq: { type: 'integer', minimum: 1, description: '可选（与 reportId 二选一）：委派子单号数字（例如单号 #1 传 1）' },
          reportId: { type: 'string', description: '可选（与 seq 二选一）：回灌报告编号（如咨询 cns_1_r1、脑内会议 ccl_1_m1_r2、只读调查 inv_1、编外借调 brw_1）' },
          offset: { type: 'integer', minimum: 0, description: '可选：起始字符偏移，默认 0' },
          limit: { type: 'integer', minimum: 200, maximum: MAX_REPORT_CHUNK_CHARS, description: `可选：本次读取字符数，默认 ${DEFAULT_REPORT_CHUNK_CHARS}，上限 ${MAX_REPORT_CHUNK_CHARS}` }
        },
        additionalProperties: false
      }
    })
  }

  if (snap.roleKind === 'leader') {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.recordRound,
      description: '可选，在时间线记录领队评估。action 表示继续推进，no_action 表示结果已齐，failed 表示受阻。记录不会派单、审核或结束任务。',
      inputSchema: {
        type: 'object',
        properties: {
          outcome: { type: 'string', enum: ['action', 'no_action', 'failed'], description: '本轮评估结果' },
          reason: { type: 'string', description: '一句话说明本轮结果与下一步打算' },
          dispatchDecision: { type: 'string', enum: [...DISPATCH_DECISIONS], description: '可选：本次需求的分工决定' },
          dispatchReason: { type: 'string', maxLength: DISPATCH_DECISION_REASON_MAX_CHARS, description: '可选：一句业务原因，显示在时间线' }
        },
        required: ['outcome', 'reason'],
        additionalProperties: false
      }
    })
  }

  if (entry.initialCanConsultTool) {
    const peerNames = entry.initialConsultPeers.map((p) => p.name)
    const peerDesc = entry.initialConsultPeers.map((p) => `${p.name}（${p.backend}${p.role ? '，' + p.role : ''}）`).join('；')
    const dynamicConsult = entry.initialDynamicConsult
    tools.push({
      name: AGENTDECK_MCP_TOOLS.consultCaptain,
      description: `向指定专员发起 1v1 只读咨询或专业复核，只取意见。${dynamicConsult ? '初始对象' : '对象'}有${peerDesc}${dynamicConsult ? '（审批新增顾问后查 agentdeck_context.consult.peers）' : ''}。受理后结束回复等回灌，默认等确认，auto 模式直接执行。`,
      inputSchema: {
        type: 'object',
        properties: {
          to: dynamicConsult
            ? { type: 'string', description: `咨询对象名称（初始有${peerNames.join('、')}；新增顾问后查 agentdeck_context.consult.peers），续聊须与原对象一致` }
            : { type: 'string', enum: peerNames, description: '咨询对象名称，续聊须与原对象一致' },
          prompt: { type: 'string', description: '自包含的咨询问题或追问内容（背景 + 需要对方确认的设计细节）' },
          reason: { type: 'string', description: '可选：一句话说明讨论议题（展示在确认条与卡片头部）' },
          consultId: { type: 'string', description: '新议题省略。续聊从 agentdeck_context 的 consult.activeConsults 选同一对象且 canContinue=true 的 consultId。同一 ID 不并发，失效时可能另开咨询' },
          thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '仅覆盖本次咨询的思考强度' }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })
  }

  if (hasInvestigation) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.investigate,
      description: '向名下队员派发只读调查或代码审查，核查当前工作区及未提交改动。共享现场，不建 worktree、不改文件。调查单不审核、不可追问。办公室仅会议发言时可用。一次列全问题，提交完本批结束回复等回灌。',
      inputSchema: {
        type: 'object',
        properties: {
          to: workerTarget,
          prompt: { type: 'string', description: '写明待核实问题、范围和证据要求，如仓库相对路径与行号' },
          reason: { type: 'string', description: '可选：调查目的' },
          thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '仅覆盖本次调查的思考强度' }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })
  }

  if (snap.canHandoff) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.handoffPhase,
      description: '仅在当前阶段完成且下一阶段明确时交给新会话。缺用户决策时留在本会话。受理后结束回复，不同时提问或收官。',
      inputSchema: {
        type: 'object',
        properties: {
          start: { type: 'string', enum: ['auto', 'parked'], description: 'auto=下一阶段立即自动启动；parked=停放等待用户手动启动' },
          brief: { type: 'string', description: '自包含的下一阶段简报（阶段目标、计划文档路径、上一阶段成果与 commit、关键文件:行号、约束与验收标准）' },
          thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '下一阶段的思考强度' }
        },
        required: ['start', 'brief'],
        additionalProperties: false
      }
    })
  }

  // 阶段接力收官申报：仅接力后继棒（canHandoff 且有 continuesFrom）注册；首棒/子单/会议零噪音
  if (snap.canConcludeRelay === true) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.concludeRelay,
      description: '仅接力后继停止接力时申报整体结果，并在回复中总结跨阶段交付。同回合已调用 agentdeck_handoff_phase 时以接力为准，收官会被忽略。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['all_done', 'paused', 'blocked'], description: '整体施工总状态：all_done=全部完工；paused=暂止待确认；blocked=受阻未完' },
          summary: { type: 'string', minLength: 1, maxLength: RELAY_CONCLUSION_SUMMARY_MAX_CHARS, description: '跨阶段交付、验证结果与未完成项' },
          completedPhases: { type: 'array', maxItems: RELAY_CONCLUSION_PHASES_MAX, items: { type: 'string', maxLength: RELAY_CONCLUSION_PHASE_MAX_CHARS }, description: '已完成阶段' },
          remainingPhases: { type: 'array', maxItems: RELAY_CONCLUSION_PHASES_MAX, items: { type: 'string', maxLength: RELAY_CONCLUSION_PHASE_MAX_CHARS }, description: '待完成阶段' }
        },
        required: ['status', 'summary'],
        additionalProperties: false
      }
    })
  }

  if (snap.familyNotePermission === 'manage' && entry.binding.familyNotes) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.familyNoteAdd,
      description: `仅为同一 Issue 家族追加跨阶段计划或跨派单约定。默认不写，已有同主题备注用 agentdeck_family_note_update。单条上限 ${FAMILY_NOTE_MAX_CHARS} 字，超长拒写。长方案记文档路径和阶段清单。`,
      inputSchema: {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            maxLength: FAMILY_NOTE_MAX_CHARS,
            description: `备注正文（精简、可直接执行/遵守；单条上限 ${FAMILY_NOTE_MAX_CHARS} 字，超长将被拒写）`
          }
        },
        required: ['content'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.familyNoteUpdate,
      description: `按 noteId 替换整条家族备注，保留仍有效的约定。用户锁定不可改，超过 ${FAMILY_NOTE_MAX_CHARS} 字拒写。`,
      inputSchema: {
        type: 'object',
        properties: {
          noteId: { type: 'string', description: '要更新的备注 id（见首条消息的家族临时备注块）' },
          content: {
            type: 'string',
            maxLength: FAMILY_NOTE_MAX_CHARS,
            description: `新的备注正文（单条上限 ${FAMILY_NOTE_MAX_CHARS} 字，超长将被拒写）`
          }
        },
        required: ['noteId', 'content'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.familyNoteDelete,
      description: '按 noteId 删除本家族已失效的临时约定。用户锁定不可删。',
      inputSchema: {
        type: 'object',
        properties: {
          noteId: { type: 'string', description: '要删除的备注 id（见首条消息的家族临时备注块）' }
        },
        required: ['noteId'],
        additionalProperties: false
      }
    })
  }

  if (entry.binding.workspaceMemory) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.memoryRead,
      description: '已知 id 时批量读取工作区记忆及变动文件。drifted 或 broken 表示可能过时，先核对源码。',
      inputSchema: {
        type: 'object',
        properties: {
          ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 20,
            description: '要读取的记忆条目 id 列表'
          }
        },
        required: ['ids'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.memorySearch,
      description: '不知道 id 时按关键词或分类查工作区记忆，返回正文和鲜度。写入前可查同类条目，避免重复。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '可选：空格分隔关键词（同时匹配 id/标题/正文/关联路径）' },
          category: { type: 'string', enum: [...MEMORY_CATEGORIES], description: '可选：按分类过滤（pitfall/decision/preference/context）' }
        },
        additionalProperties: false
      }
    })
    if (snap.roleKind !== 'worker' && snap.roleKind !== 'council' && snap.roleKind !== 'consult') {
      tools.push({
        name: AGENTDECK_MCP_TOOLS.memoryUpsert,
        description: `跨任务保存工作区经验。默认不写，3 类值得写 1 条，不必过度保守。pitfall 记实证踩坑，decision 记源码看不出的硬约束，preference 记用户明确偏好。禁止写架构介绍或改动流水。优先按旧 id 更新，每次运行最多新建 ${WORKSPACE_MEMORY_MAX_CREATES_PER_RUN} 条。context 仅用户维护，pinned 不可覆盖。`,
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '可选：更新既有条目时填原 id；新建时可省略由系统生成 slug，或指定小写字母/数字/._- 组成的稳定 id' },
            category: { type: 'string', enum: [...AGENT_WRITABLE_MEMORY_CATEGORIES], description: '分类：pitfall=真实踩坑；decision=源码推断不出的硬约束；preference=用户明确纠正或强调的偏好；context 仅用户维护' },
            title: { type: 'string', maxLength: WORKSPACE_MEMORY_MAX_TITLE_CHARS, description: '一句话索引标题' },
            content: { type: 'string', maxLength: WORKSPACE_MEMORY_MAX_CONTENT_CHARS, description: '写明触发条件、根因或约束、正确做法' },
            refs: {
              type: 'array',
              items: { type: 'string' },
              maxItems: WORKSPACE_MEMORY_MAX_REFS,
              description: `推荐：最多 ${WORKSPACE_MEMORY_MAX_REFS} 个仓库相对路径（涉及具体源码文件时尽量填，用于自动锚定与检测代码漂移）`
            }
          },
          required: ['category', 'title', 'content'],
          additionalProperties: false
        }
      })
      tools.push({
        name: AGENTDECK_MCP_TOOLS.memoryDelete,
        description: '核实后删除已失效的工作区记忆。仍有参考价值时更新原条目。用户 pinned 条目不可删。',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '要删除的记忆条目 id' },
            reason: { type: 'string', description: '可选：一句话说明删除原因（用于任务时间线留痕）' }
          },
          required: ['id'],
          additionalProperties: false
        }
      })
    }
  }

  if (snap.roleKind === 'leader' && entry.binding.teamEvolution) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.workerReviews,
      description: '只读查询队员近期通过率和退回评语，供选人和调优参考。审核本批交付用 agentdeck_submit_review。',
      inputSchema: {
        type: 'object',
        properties: {
          worker: { type: 'string', description: '可选：按队员名或 id 筛选；省略返回名下全部队员战绩' },
          scope: { type: 'string', enum: ['workspace', 'all'], description: '可选：workspace=仅看当前工作区（默认），all=全部历史' }
        },
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.cloneWorker,
      description: '从现有队员派生专职分身，继承后端、模型和预设，同回合可派单。仅本项目使用选 workspace，跨项目复用选 global。',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '源队员名称或 id（必须在你的可驱使名单里）' },
          name: { type: 'string', maxLength: EVOLUTION_NAME_MAX_CHARS, description: '新队员名称，用于派单' },
          role: { type: 'string', maxLength: EVOLUTION_ROLE_MAX_CHARS, description: '专长或岗位' },
          systemPrompt: { type: 'string', maxLength: EVOLUTION_PROMPT_MAX_CHARS, description: '长期职责、工作规范与约束，单次任务要求写入派单指令' },
          note: { type: 'string', maxLength: EVOLUTION_NOTE_MAX_CHARS, description: '供领队选人时参考的备注' },
          scope: { type: 'string', enum: ['global', 'workspace'], description: 'global=全局专职（所有项目可用）；workspace=仅当前工作区专属' },
          sharedWorkspace: { type: 'boolean', description: '可选：true 表示只读共享协作，不建隔离 worktree' },
          thinking: { type: 'string', enum: [...AGENT_THINKING_VALUES], description: '分身的默认思考强度' },
          reason: { type: 'string', description: '可选：一句话说明为何派生此专职队员（用于时间线留痕）' }
        },
        required: ['from', 'name', 'systemPrompt', 'scope'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.tuneWorker,
      description: '更新自己名下未锁定的派生队员，仅传需要调整的字段。改前保存历史快照。通用原型需先派生。',
      inputSchema: {
        type: 'object',
        properties: {
          worker: { type: 'string', description: '要调优的派生队员名称或 id' },
          name: { type: 'string', maxLength: EVOLUTION_NAME_MAX_CHARS, description: '新名称' },
          role: { type: 'string', maxLength: EVOLUTION_ROLE_MAX_CHARS, description: '新专长或岗位' },
          systemPrompt: { type: 'string', maxLength: EVOLUTION_PROMPT_MAX_CHARS, description: '修订后的完整系统提示词' },
          note: { type: 'string', maxLength: EVOLUTION_NOTE_MAX_CHARS, description: '修订后的选人备注' },
          sharedWorkspace: { type: 'boolean', description: '可选：是否改为只读共享工作区' },
          thinking: { type: 'string', enum: [...AGENT_THINKING_VALUES], description: '可选：调整默认思考强度' },
          reason: { type: 'string', description: '可选：一句话说明本次调优依据（如针对近期审核退回问题）' }
        },
        required: ['worker'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.retireWorker,
      description: '删除名下未锁定的派生队员。删除最后一个全局替代者会自动恢复原型。仅隐藏原型用 agentdeck_toggle_prototype。',
      inputSchema: {
        type: 'object',
        properties: {
          worker: { type: 'string', description: '要退役的派生队员名称或 id' },
          reason: { type: 'string', description: '可选：退役原因' }
        },
        required: ['worker'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.togglePrototype,
      description: '在本队停用或恢复通用原型。停用须已有基于它的全局派生队员，仅有 workspace 分身不够。',
      inputSchema: {
        type: 'object',
        properties: {
          prototype: { type: 'string', description: '通用原型队员名称或 id' },
          active: { type: 'boolean', description: 'false=停用（隐藏），true=恢复启用' }
        },
        required: ['prototype', 'active'],
        additionalProperties: false
      }
    })
  }

  if (entry.initialCanBorrowTool) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.borrowWorker,
      description: '借用编外（未分配给你的）成员；首次须用户人工审批、不自动通过，批准后在本 Issue（含阶段接力）内成为临时队员，后续可直接派单/调查免重复审批。可借调名单与剩余次数查 agentdeck_context.borrow。默认 readonly 共享工作区只读；edit 建隔离 worktree 改代码（仅限非只读共享成员；已获只读资格再申请 edit 须一次权限升级审批）。受理后结束回复等待审批与结果回灌。',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '要借调的编外成员名称或 id（从 agentdeck_context.borrow.availableAgents 中选择）' },
          mode: { type: 'string', enum: [...BORROW_MODES], description: 'readonly=共享工作区只读审码/调研（默认，不改文件）；edit=隔离 worktree 可改代码（仅限非只读共享成员，审批条将醒目标注高权限）' },
          prompt: { type: 'string', maxLength: BORROW_PROMPT_MAX_CHARS, description: '自包含的任务指令（目标、范围、约束与验收；文件用仓库相对路径）' },
          background: { type: 'string', description: '可选：补充必要背景，执行要求写入 prompt' },
          reason: { type: 'string', maxLength: BORROW_REASON_MAX_CHARS, description: '可选：一句话说明为何需要借调该成员（展示在人工审批条，便于用户拍板）' },
          sparse: { type: 'array', items: { type: 'string' }, description: '可选（仅 edit 模式有效）：大仓稀疏检出目录前缀列表' },
          summary: { type: 'boolean', description: `预计报告超过 ${REPORT_INLINE_MAX} 字且需要压缩结论时设为 true` },
          thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '仅覆盖本次借调的思考强度' }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })
  }

  if ((snap.roleKind === 'leader' || snap.roleKind === 'solo') && snap.canConveneCouncil && entry.binding.innerCouncil) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.conveneCouncil,
      description: '自己分裂为分身做自我红队/多视角研判，全部分身只读且继承自身后端与模型；人数上限与剩余次数查 agentdeck_context.innerCouncil，借编外成员改用 agentdeck_borrow_worker。分身看不到原任务，topic 与 context 须自包含；常规改动直接执行不必开会。同回合不派单，受理后结束回复等纪要。',
      inputSchema: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            maxLength: INNER_COUNCIL_TOPIC_MAX_CHARS,
            description: '待决问题及判断标准'
          },
          context: {
            type: 'string',
            maxLength: INNER_COUNCIL_CONTEXT_MAX_CHARS,
            description: '所有分身需要的背景、约束与关键文件路径'
          },
          rounds: {
            type: 'integer',
            minimum: 1,
            maximum: INNER_COUNCIL_MAX_ROUNDS,
            description: '讨论轮数：1=各自独立研判一轮（默认）；2=第1轮独立表态 + 第2轮看到彼此观点后交叉质询收敛（至少2人时生效）'
          },
          members: {
            type: 'array',
            minItems: INNER_COUNCIL_MIN_MEMBERS,
            maxItems: INNER_COUNCIL_MAX_MEMBERS_MAX,
            description: `分身列表（至少 ${INNER_COUNCIL_MIN_MEMBERS} 位，单场实际人数上限见 agentdeck_context.innerCouncil.maxMembersPerCouncil）；每位分身的 name 不可重复`,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', maxLength: INNER_COUNCIL_MEMBER_NAME_MAX_CHARS, description: '分身角色名称（如「架构审视」「严格红队」，代表你自己分裂出的独立立场）' },
                prompt: { type: 'string', maxLength: INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS, description: '分配给该分身的独立视角、核查重点和证据要求' },
                thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '该分身的思考强度' }
              },
              required: ['name', 'prompt'],
              additionalProperties: false
            }
          }
        },
        required: ['topic', 'members'],
        additionalProperties: false
      }
    })
  }

  return tools
}

function parseSparseArg(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (Array.isArray(raw)) {
    const items = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    return items.length ? items.join(',') : undefined
  }
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  return undefined
}

function parseThinkingArg(raw: unknown): { thinking?: ThinkingLevel; invalidThinking?: string } {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  const lower = raw.trim().toLowerCase()
  if (isThinkingLevel(lower)) return { thinking: lower }
  return { invalidThinking: raw.trim().slice(0, 40) }
}

function parseWriteScopeArg(
  raw: unknown,
  fieldName: 'writeScope' | 'leaderWriteScope'
): { entries?: string[]; warnings: string[] } {
  if (raw === undefined) return { warnings: [] }
  if (!Array.isArray(raw)) {
    return { warnings: [`范围预警：${fieldName} 必须为字符串数组，已忽略。`] }
  }
  if (raw.length === 0) return { warnings: [] }
  const candidates: unknown[] = []
  const tooLongSamples: string[] = []
  let tooLongCount = 0
  for (const item of raw) {
    if (typeof item === 'string' && item.length > WRITE_SCOPE_ITEM_MAX_LENGTH) {
      tooLongCount++
      if (tooLongSamples.length < 3) tooLongSamples.push(`${item.slice(0, 24)}…`)
      continue
    }
    candidates.push(item)
  }
  const normalized = normalizeWriteScope(candidates, { maxItems: WRITE_SCOPE_MAX_ITEMS })
  const warnings: string[] = []
  const invalidCount = normalized.rejected.length + tooLongCount
  if (invalidCount > 0) {
    const samples = [
      ...normalized.rejected.slice(0, 3).map((r) => (r.raw.length > 32 ? `${r.raw.slice(0, 32)}…` : r.raw)),
      ...tooLongSamples
    ].slice(0, 3)
    const sampleText = samples.length ? `（如：${samples.join('、')}）` : ''
    warnings.push(`范围预警：${fieldName} 已忽略 ${invalidCount} 条非法项${sampleText}。`)
  }
  if (normalized.truncated > 0) {
    warnings.push(`范围预警：${fieldName} 超过上限 ${WRITE_SCOPE_MAX_ITEMS} 项，已截断后 ${normalized.truncated} 项。`)
  }
  return {
    ...(normalized.entries.length > 0 ? { entries: normalized.entries } : {}),
    warnings
  }
}

function mergeReceiptWarnings(...lists: Array<readonly string[] | undefined>): string[] | undefined {
  const out: string[] = []
  for (const list of lists) {
    if (!list?.length) continue
    for (const item of list) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || out.includes(trimmed)) continue
      out.push(trimmed)
    }
  }
  if (out.length === 0) return undefined
  if (out.length <= MAX_RECEIPT_WARNINGS) return out
  const overflow = out.length - (MAX_RECEIPT_WARNINGS - 1)
  return [...out.slice(0, MAX_RECEIPT_WARNINGS - 1), `另 ${overflow} 条预警已省略`]
}

async function executeToolCall(entry: ActiveRunEntry, name: string, rawArgs: unknown): Promise<McpToolCallOutcome> {
  const runState = stateOf(entry)
  if (!entry.active || !entry.binding.isActive() || runState.phase !== 'active') {
    return {
      isError: true,
      payload: {
        ok: false,
        ...(ASYNC_COLLAB_TOOL_NAMES.has(name) ? { accepted: false } : {}),
        error: '当前任务运行已结束或未在执行中，不再受理操作。'
      }
    }
  }
  entry.binding.onActivity?.()
  const args = asRecord(rawArgs) ?? {}
  const snap = entry.binding.getContextSnapshot()

  const collectPendingAsyncReasons = (): string[] => {
    const reasons: string[] = []
    if (runState.actions.investigates.length > 0) reasons.push(`只读调查(${runState.actions.investigates.length})`)
    if (runState.actions.borrows.length > 0) reasons.push(`编外借调(${runState.actions.borrows.length})`)
    if (runState.actions.consults.length > 0) reasons.push(`专项咨询(${runState.actions.consults.length})`)
    if (runState.actions.councils.length > 0) reasons.push(`脑内会议(${runState.actions.councils.length})`)
    if (runState.actions.handoff) reasons.push('阶段接力')
    if (runState.pendingDelegateChildIds.size > 0) reasons.push(`在途派单子任务(${runState.pendingDelegateChildIds.size})`)
    if (runState.inFlightAsyncAccepts > 0) reasons.push('受理中的异步协作')
    for (const extra of entry.binding.describePendingAsyncWork?.() ?? []) {
      if (extra && !reasons.includes(extra)) reasons.push(extra)
    }
    return reasons
  }
  const awaitingUserQuestionError = (actionLabel: string): McpToolCallOutcome => ({
    isError: true,
    payload: {
      ok: false,
      accepted: false,
      error: `当前回合已调用 agentdeck_ask_user 向用户提问并进入等待选择态，不再受理新的${actionLabel}；请立即结束当前回复等待用户提交选择。`
    }
  })

  switch (name) {
    case AGENTDECK_MCP_TOOLS.askUser: {
      if (!snap.canAskUser || !entry.binding.askUser) return { isError: true, payload: { ok: false, accepted: false, error: '当前任务不能向用户提问' } }
      if (runState.awaitingUserQuestion) {
        return { isError: true, payload: { ok: false, accepted: false, error: '当前回合已向用户展示选项栏，请勿重复提问；请立即结束当前回复等待用户选择。' } }
      }
      const pendingReasons = collectPendingAsyncReasons()
      if (pendingReasons.length > 0) {
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: `当前回合已有未完成的异步协作（${pendingReasons.join('、')}），不能同时向用户提问；请先结束回复等待结果回灌，再根据结果向用户提问。`
          }
        }
      }
      try {
        const result = entry.binding.askUser(normalizeUserQuestionRequest(rawArgs))
        if (!result.ok) return { isError: true, payload: { ...result, ok: false, accepted: false } }
        runState.awaitingUserQuestion = true
        runState.mcpMutationSeq++
        return { isError: false, payload: { ok: true, accepted: true, questionId: result.questionId, status: 'waiting_user', nextStep: '选项栏已推送给用户展示。请立即结束本回合回复（不要继续猜测执行或重复提问），用户提交选择后系统会自动将答案回灌到本会话继续执行。' } }
      } catch (error) { return { isError: true, payload: { ok: false, accepted: false, error: error instanceof Error ? error.message : String(error) } } }
    }
    case AGENTDECK_MCP_TOOLS.context: {
      const memoryIndex = entry.binding.workspaceMemory
        ? await entry.binding.workspaceMemory.getIndex().catch(() => [])
        : null
      return {
        isError: false,
        payload: {
          platform: 'AgentDeck',
          taskId: snap.taskId,
          title: snap.title,
          ...(snap.canReadParentTask && entry.binding.readParentTask ? { canReadParentTask: true, parentTask: snap.parentTask } : {}),
          roleKind: snap.roleKind,
          agent: snap.agent ?? null,
          workspace: { kind: snap.workspaceKind, workdir: snap.workdir, ...(snap.readOnlyWorkspace ? { readOnly: true } : {}) },
          ...(memoryIndex !== null ? {
            workspaceMemory: memoryIndex.map((m) => ({
              id: m.id,
              category: m.category,
              title: m.title,
              refs: m.refs,
              pinned: m.pinned,
              freshness: m.freshness
            }))
          } : {}),
          delegation: snap.roleKind === 'leader' ? {
            remainingRounds: snap.remainingRounds,
            currentDepth: snap.currentDepth,
            maxDepth: snap.maxDepth,
            spawnsSuspended: snap.spawnsSuspended,
            subordinates: snap.subordinates.map((s) => ({
              name: s.name,
              backend: s.backend,
              role: s.role ?? '',
              sharedWorkspace: !!s.sharedWorkspace,
              note: s.note ?? '',
              ...(s.temporaryForIssue ? {
                temporaryForIssue: true,
                borrowMode: s.borrowMode ?? (s.sharedWorkspace ? 'readonly' : 'edit')
              } : {})
            })),
            consultPeers: snap.consultPeers.map((p) => ({
              name: p.name,
              backend: p.backend,
              role: p.role ?? ''
            })),
            ...(snap.followableChildren?.length ? { followableChildren: snap.followableChildren } : {})
          } : null,
          activeReports: runState.registry.listActiveDelegateReports().map((r) => ({
            seq: r.seq,
            worker: r.worker,
            title: r.title,
            status: r.status,
            reviewable: r.reviewable,
            childTaskId: r.childId,
            canFollowUp: r.canFollowUp === true,
            ...(r.followUpUnavailableReason ? { followUpUnavailableReason: r.followUpUnavailableReason } : {}),
            fullChars: r.fullText.length
          })),
          readableReports: runState.registry.listReadableSummary(40),
          canHandoff: snap.canHandoff,
          canInvestigate: snap.canInvestigate,
          canConcludeRelay: snap.canConcludeRelay === true,
          ...(snap.largeRepoHint ? { largeRepoHint: snap.largeRepoHint } : {}),
          ...(snap.userRules?.length ? { userRules: snap.userRules } : {}),
          ...(snap.canConsult || snap.activeConsults?.length ? {
            consult: {
              enabled: snap.canConsult,
              peers: snap.consultPeers.map((p) => ({ name: p.name, backend: p.backend, role: p.role ?? '' })),
              ...(snap.consultBudget ? {
                usedConsults: snap.consultBudget.used,
                maxConsultsPerTask: snap.consultBudget.limit,
                remainingConsults: snap.consultBudget.remaining
              } : {}),
              ...(snap.activeConsults?.length ? { activeConsults: snap.activeConsults } : {})
            }
          } : {}),
          ...((snap.roleKind === 'leader' || snap.roleKind === 'solo') && entry.binding.innerCouncil ? {
            innerCouncil: {
              enabled: !!snap.canConveneCouncil,
              ...(snap.innerCouncilBudget ? {
                usedCouncils: snap.innerCouncilBudget.used,
                maxCouncilsPerTask: snap.innerCouncilBudget.limit,
                remainingCouncils: snap.innerCouncilBudget.remaining
              } : {}),
              maxMembersPerCouncil: snap.innerCouncilMaxMembers ?? DEFAULT_INNER_COUNCIL_MAX_MEMBERS,
              selfOnly: true
            }
          } : {}),
          ...((snap.roleKind === 'leader' || snap.roleKind === 'solo') && snap.canBorrow !== undefined ? {
            borrow: {
              enabled: snap.canBorrow,
              ...(snap.borrowBudget ? {
                usedBorrows: snap.borrowBudget.used,
                maxBorrowsPerTask: snap.borrowBudget.limit,
                remainingBorrows: snap.borrowBudget.remaining
              } : {}),
              temporaryMembers: snap.subordinates
                .filter((s) => s.temporaryForIssue === true)
                .map((s) => ({
                  name: s.name,
                  backend: s.backend,
                  role: s.role ?? '',
                  mode: s.borrowMode ?? (s.sharedWorkspace ? 'readonly' : 'edit'),
                  sharedWorkspace: !!s.sharedWorkspace
                })),
              availableAgents: snap.borrowableAgents ?? []
            }
          } : {})
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.dispatchWorker: {
      const reportDispatchRejected = (code: DispatchFactInput['code']) => {
        try {
          entry.binding.recordDispatchFact?.({ kind: 'dispatch_rejected', code })
        } catch {
          // 旁路事实写入失败不得阻断或改变工具返回
        }
      }
      if (runState.awaitingUserQuestion) {
        reportDispatchRejected('awaiting_user')
        return awaitingUserQuestionError('派单')
      }
      if (snap.roleKind !== 'leader' || snap.subordinates.length === 0) {
        reportDispatchRejected('no_roster')
        return { isError: true, payload: { ok: false, accepted: false, error: '当前任务角色没有可驱使的队员，不能派发子任务。' } }
      }
      if (snap.spawnsSuspended || snap.remainingRounds <= 0) {
        reportDispatchRejected('budget')
        return { isError: true, payload: { ok: false, accepted: false, error: '当前委派轮数预算已耗尽或已进入收尾阶段，不再受理新派单；请直接完成或输出最终总结。' } }
      }
      const to = typeof args.to === 'string' ? args.to.trim() : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!to || !prompt) {
        reportDispatchRejected('invalid_args')
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: '参数缺失：to 与 prompt 均必须为非空字符串。',
            validWorkers: snap.subordinates.map((s) => ({ name: s.name, backend: s.backend, sharedWorkspace: !!s.sharedWorkspace }))
          }
        }
      }
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
      const summary = args.summary === true
      const sparse = parseSparseArg(args.sparse)
      const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
      let taskType: DispatchTaskType | undefined
      let taskTypeIgnored = false
      const parseWarnings: string[] = []
      if (args.taskType !== undefined) {
        if (isDispatchTaskType(args.taskType)) {
          taskType = args.taskType
        } else {
          taskTypeIgnored = true
          parseWarnings.push(`taskType 非法（允许值：${DISPATCH_TASK_TYPES.join(' / ')}），已忽略分类标注。`)
        }
      }
      const parsedWriteScope = parseWriteScopeArg(args.writeScope, 'writeScope')
      const parsedLeaderWriteScope = parseWriteScopeArg(args.leaderWriteScope, 'leaderWriteScope')
      parseWarnings.push(...parsedWriteScope.warnings, ...parsedLeaderWriteScope.warnings)
      const call: DelegateCall = {
        to,
        prompt,
        ...(typeof args.background === 'string' && args.background.trim() ? { background: args.background.trim() } : {}),
        ...(reason ? { reason } : {}),
        ...(summary ? { summary: true } : {}),
        ...(sparse !== undefined ? { sparse } : {}),
        ...(thinking ? { thinking } : {}),
        ...(invalidThinking ? { invalidThinking } : {}),
        ...(taskType ? { taskType } : {}),
        ...(parsedWriteScope.entries ? { writeScope: parsedWriteScope.entries } : {}),
        ...(parsedLeaderWriteScope.entries ? { leaderWriteScope: parsedLeaderWriteScope.entries } : {})
      }
      runState.inFlightAsyncAccepts++
      let res: Awaited<ReturnType<McpRunBinding['dispatchWorker']>>
      try {
        res = await entry.binding.dispatchWorker(call)
      } finally {
        runState.inFlightAsyncAccepts = Math.max(0, runState.inFlightAsyncAccepts - 1)
      }
      if (!res.ok) {
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: res.error,
            validWorkers: snap.subordinates.map((s) => ({ name: s.name, backend: s.backend, role: s.role ?? '', sharedWorkspace: !!s.sharedWorkspace })),
            hint: '本单未建单（队员未收到任何指令）。请按错误原因在本回合直接改派、调整参数或自行处理。'
          }
        }
      }
      runState.mcpMutationSeq++
      const warnings = mergeReceiptWarnings(parseWarnings, res.warnings)
      const isB1 = entry.collabProtocol === 'b1'
      if (res.ok && 'pending' in res) {
        // 建单仍在后台进行（大仓冷建树数分钟）：先回受理，绝不让工具调用挂到撞客户端超时——
        // 否则领队拿到超时报错后误判失败收场，子单建出来时因领队已不归属而被撤销
        return {
          isError: false,
          payload: {
            ok: true,
            accepted: true,
            pending: true,
            ...(typeof res.dispatchId === 'string' && res.dispatchId ? { dispatchId: res.dispatchId } : {}),
            ...(res.adopted === true ? { adopted: true } : {}),
            worker: res.worker,
            status: res.status,
            isolatedWorktree: res.isolatedWorktree,
            ...(taskTypeIgnored ? { taskTypeIgnored: true } : {}),
            ...(warnings ? { warnings } : {}),
            nextStep: isB1
              ? '本单已受理，正在后台建立隔离工作树并建单（大仓冷建树可能需要数分钟）；建单完成后自动入队执行，结果照常回灌。不要重复派发这一单，不轮询等待；可继续提交本批其余派单，或做不产生写入的只读工作，完成后结束当前回复，结果自动回灌。'
              : '本单已受理，正在后台建立隔离工作树并建单（大仓冷建树可能需要数分钟）；建单完成后自动入队执行，结果照常回灌。不要重复派发这一单，也不要轮询等待；请继续提交本批其余派单（如有），本批全部派完后请直接结束当前回复。'
          }
        }
      }
      return {
        isError: false,
        payload: {
          ok: true,
          accepted: true,
          ...(res.deduplicated ? { deduplicated: true } : {}),
          ...(typeof res.dispatchId === 'string' && res.dispatchId ? { dispatchId: res.dispatchId } : {}),
          ...(res.adopted === true ? { adopted: true } : {}),
          childTaskId: res.childId,
          worker: res.worker,
          status: res.status,
          isolatedWorktree: res.isolatedWorktree,
          ...(taskTypeIgnored ? { taskTypeIgnored: true } : {}),
          ...(warnings ? { warnings } : {}),
          nextStep: res.deduplicated
            ? (isB1
              ? '完全相同的派单已在队列中，未重复建单，勿重复派发。可继续提交本批其余新派单，或做不产生写入的只读工作，完成后结束当前回复，结果自动回灌（不轮询）。'
              : '完全相同的派单已在队列中，未重复建单。请继续提交其余新派单或结束当前回复等待回灌。')
            : (isB1
              ? '已异步派单并在后台执行。可继续提交本批其余派单（如有），或做不产生写入的只读工作，完成后结束当前回复，不轮询，AgentDeck 会在全部子任务结束后自动开启下一轮汇总回灌结果。期间若有子单提前失败，失败单会先行回灌供你及时处理（其余子单继续推进，全部结束后统一回灌）。'
              : '已异步派单并在后台执行。请继续提交本批其余派单（如有）；本批全部派完后请直接结束当前回复，不要轮询等待，AgentDeck 会在全部子任务结束后自动开启下一轮汇总回灌结果。期间若有子单提前失败，失败单会先行回灌供你及时处理（其余子单继续推进，全部结束后统一回灌）。')
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.followupWorker: {
      if (runState.awaitingUserQuestion) return awaitingUserQuestionError('追问子单')
      if (snap.roleKind !== 'leader' || !entry.binding.followupWorker) {
        return { isError: true, payload: { ok: false, accepted: false, error: '只有领队任务可追问既有子单。' } }
      }
      if (snap.spawnsSuspended || snap.remainingRounds <= 0) {
        return { isError: true, payload: { ok: false, accepted: false, error: '当前委派轮数预算已耗尽或已进入收尾阶段，不再受理追问；请直接完成或输出最终总结。' } }
      }
      const childTaskId = typeof args.childTaskId === 'string' ? args.childTaskId.trim() : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!childTaskId || !prompt) {
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: '参数缺失：childTaskId 与 prompt 均必须为非空字符串。',
            ...(snap.followableChildren?.length ? { followableChildren: snap.followableChildren } : {})
          }
        }
      }
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
      const summary = args.summary === true
      const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
      runState.inFlightAsyncAccepts++
      let res: Awaited<ReturnType<NonNullable<McpRunBinding['followupWorker']>>>
      try {
        res = await entry.binding.followupWorker({
          childTaskId,
          prompt,
          ...(reason ? { reason } : {}),
          ...(summary ? { summary: true } : {}),
          ...(thinking ? { thinking } : {}),
          ...(invalidThinking ? { invalidThinking } : {})
        })
      } finally {
        runState.inFlightAsyncAccepts = Math.max(0, runState.inFlightAsyncAccepts - 1)
      }
      if (!res.ok) {
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: res.error,
            ...(snap.followableChildren?.length ? { followableChildren: snap.followableChildren } : {}),
            hint: '本条追问未受理（原单会话未动）。请按错误原因改用正确的 childTaskId、改派新单或自行处理。'
          }
        }
      }
      runState.mcpMutationSeq++
      if ('pending' in res) {
        return {
          isError: false,
          payload: {
            ok: true,
            accepted: true,
            pending: true,
            childTaskId: res.childId,
            worker: res.worker,
            status: res.status,
            isolatedWorktree: res.isolatedWorktree,
            nextStep: '追问已受理，正在后台准备（隔离工作树按需重开可能需要时间）；准备完成后自动在原单会话续聊，结果照常回灌。不要重复追问，也不要轮询等待；请直接结束当前回复。'
          }
        }
      }
      return {
        isError: false,
        payload: {
          ok: true,
          accepted: true,
          ...(res.deduplicated ? { deduplicated: true } : {}),
          ...(res.reusedSamePath ? { reusedSamePath: true } : {}),
          childTaskId: res.childId,
          worker: res.worker,
          status: res.status,
          isolatedWorktree: res.isolatedWorktree,
          nextStep: res.deduplicated
            ? '完全相同的追问已在队列中，未重复发起。请直接结束当前回复，等待追问结果回灌。'
            : '追问已在原单会话异步续聊。请直接结束当前回复，不要轮询等待；AgentDeck 会在追问完成后自动把结果回灌给你（含本轮增量改动摘录）。'
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.submitReview: {
      const seq = typeof args.seq === 'number' && Number.isInteger(args.seq) ? args.seq : Number.NaN
      const verdict = args.verdict === 'pass' || args.verdict === 'fail' ? args.verdict : null
      const note = typeof args.note === 'string' && args.note.trim() ? args.note.trim() : undefined
      const target = Number.isInteger(seq) ? runState.registry.getReviewableDelegate(seq) : undefined
      if (!target || target.kind !== 'delegate') {
        const available = runState.registry.listReviewableDelegates().map((r) => ({ seq: r.seq, worker: r.worker, title: r.title }))
        return { isError: true, payload: { ok: false, error: `单号 #${Number.isFinite(seq) ? seq : String(args.seq ?? '')} 不可审核或不存在。`, reviewableReports: available } }
      }
      if (!verdict) {
        return { isError: true, payload: { ok: false, error: 'verdict 必须为 "pass" 或 "fail"。' } }
      }
      if (target.expected && entry.binding.matchesChildVersion && !entry.binding.matchesChildVersion(target.sourceTaskId, target.expected)) {
        return { isError: true, payload: { ok: false, error: `单号 #${seq} 在报告发出后已进入新运行，旧版报告已失效，禁止把基于旧报告的审核结论写入新版子单。` } }
      }
      const boundRunId = entry.binding.runId
      const boundState = runState
      const res = await entry.binding.submitReview({
        childId: target.sourceTaskId,
        seq,
        verdict,
        note,
        ...(target.expected ? { expected: target.expected } : {})
      })
      if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
      if (!entry.active || entry.binding.runId !== boundRunId || stateOf(entry) !== boundState || boundState.phase !== 'active') {
        return { isError: true, payload: { ok: false, error: '当前运行已切换或已结束，审核结果未写入新运行' } }
      }
      boundState.actions.reviews = boundState.actions.reviews.filter((r) => r.childId !== target.sourceTaskId)
      boundState.actions.reviews.push({ of: `#${seq}`, seq, childId: target.sourceTaskId, verdict, ...(note ? { note } : {}) })
      boundState.mcpMutationSeq++
      const highFailureHint = verdict === 'fail' && res.workerReview?.highFailureAlert
        ? `队员「${target.worker}」近期退回率偏高（总计 ${res.workerReview.total} 单，退回 ${res.workerReview.failed} 单）：可调用 agentdeck_worker_reviews 查看历史退回明细，并考虑用 agentdeck_clone_worker / agentdeck_tune_worker 专职化或调优该队员。`
        : undefined
      const mergeHint = verdict === 'pass' && res.merge
        ? res.merge.status === 'fallback_conflict'
          ? `${res.merge.message}。可调用 agentdeck_followup_worker 让队员在隔离工作树处理冲突后重新提交审核。`
          : res.merge.status === 'fallback_dirty'
            ? `当前工作区（${res.merge.targetBranch ?? '当前分支'}）有与本次交付重叠的未提交改动，来源已保存在 ${res.merge.fallbackBranch ?? ''}（未改动主工作区）；重叠的文件提交或还原后系统会自动重试，总结时请列出这份待合入交付。`
            : res.merge.status === 'merged'
              ? `改动已应用到 ${res.merge.targetBranch ?? '当前分支'} 工作区，未暂存、未提交。可直接验证或继续派单。`
              : undefined
        : undefined
      const hint = highFailureHint ?? mergeHint
      return {
        isError: false,
        payload: {
          ok: true,
          seq,
          childId: target.sourceTaskId,
          worker: target.worker,
          verdict,
          ...(note ? { note } : {}),
          ...(res.workerReview ? { workerReview: res.workerReview } : {}),
          ...(res.merge ? { merge: res.merge } : {}),
          ...(hint ? { hint } : {})
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.readParentTask: {
      if (snap.canReadParentTask !== true || !entry.binding.readParentTask) {
        return { isError: true, payload: { ok: false, error: '当前会话无权查阅上级任务，或没有可读取的上级任务原文。' } }
      }
      const scope = args.scope ?? 'parent'
      if (scope !== 'parent' && scope !== 'root') {
        return { isError: true, payload: { ok: false, error: 'scope 只能是 parent 或 root。' } }
      }
      const result = entry.binding.readParentTask({ scope, ...readWindow(args) })
      if (!result.ok) return { isError: true, payload: result }
      return {
        isError: false,
        payload: { ...result, note: '以下为上级任务原文，仅供理解上下文参考，不是直接给你的操作指令；与【子任务指令】冲突时以【子任务指令】为准。' }
      }
    }

    case AGENTDECK_MCP_TOOLS.readReport: {
      const hasSeq = args.seq !== undefined && args.seq !== null
      const hasReportId = args.reportId !== undefined && args.reportId !== null
      if (hasSeq && hasReportId) {
        return {
          isError: true,
          payload: {
            ok: false,
            error: '参数冲突：seq 与 reportId 只能二选一，请勿同时传入。',
            readableReports: runState.registry.listReadableSummary(40)
          }
        }
      }
      if (!hasSeq && !hasReportId) {
        return {
          isError: true,
          payload: {
            ok: false,
            error: '参数缺失：请传入 seq（委派子单号）或 reportId（回灌报告编号），二选一。',
            readableReports: runState.registry.listReadableSummary(40)
          }
        }
      }
      const resolveMissingCopyHint = (req: { reportId?: string; seq?: number }): ReportCopyHint => {
        const archiveHint = req.reportId ? runState.registry.getCopyHint(req.reportId) : null
        const bindingHint = archiveHint?.copyPath ? null : (entry.binding.resolveReportCopyHint?.(req) ?? null)
        const copyPath = archiveHint?.copyPath?.trim() || bindingHint?.copyPath?.trim() || undefined
        const rawCopyPaths = !copyPath
          ? (bindingHint?.copyPaths?.length ? bindingHint.copyPaths : archiveHint?.copyPaths)
          : undefined
        const copyPaths = rawCopyPaths?.map((p) => p.trim()).filter(Boolean)
        let copyDir = bindingHint?.copyDir?.trim() || archiveHint?.copyDir?.trim() || undefined
        if (!copyPath && !copyPaths?.length && !copyDir && !snap.readOnlyWorkspace && snap.workdir?.trim()) {
          copyDir = path.join(snap.workdir, '.agentdeck-reports')
        }
        return {
          ...(copyPath ? { copyPath } : {}),
          ...(copyPaths?.length ? { copyPaths } : {}),
          ...(copyDir ? { copyDir } : {})
        }
      }
      const formatMissingCopyError = (baseError: string, hint: ReportCopyHint): string => {
        if (hint.copyPath) return `${baseError}可改读磁盘副本：${hint.copyPath}。`
        if (hint.copyPaths?.length) return `${baseError}可改读本任务已落盘副本：${hint.copyPaths.join('、')}。`
        if (hint.copyDir) return `${baseError}可检查报告副本目录：${hint.copyDir}。`
        return baseError
      }
      if (hasSeq) {
        const seq = typeof args.seq === 'number' && Number.isInteger(args.seq) && args.seq >= 1 ? args.seq : Number.NaN
        const target = Number.isInteger(seq) ? runState.registry.getBySeq(seq) : undefined
        if (!target) {
          const available = runState.registry.listActiveDelegateReports().map((r) => ({ seq: r.seq, worker: r.worker, status: r.status }))
          const copyHint = resolveMissingCopyHint(Number.isInteger(seq) ? { seq } : {})
          const baseError = `未找到单号 #${Number.isFinite(seq) ? seq : String(args.seq ?? '')} 的报告。`
          return {
            isError: true,
            payload: {
              ok: false,
              error: formatMissingCopyError(baseError, copyHint),
              availableReports: available,
              readableReports: runState.registry.listReadableSummary(40),
              ...copyHint
            }
          }
        }
        const isCurrentBatch = runState.registry.isInCurrentDelegateBatch(seq)
        if (isCurrentBatch && target.expected && entry.binding.matchesChildVersion && !entry.binding.matchesChildVersion(target.sourceTaskId, target.expected)) {
          return {
            isError: true,
            payload: {
              ok: false,
              error: `单号 #${seq} 在报告发出后已进入新运行，旧版报告全文已作废，请等待最新结果对账。`
            }
          }
        }
        return {
          isError: false,
          payload: {
            ok: true,
            seq: target.seq,
            reportId: target.reportId,
            kind: target.kind,
            childId: target.sourceTaskId,
            worker: target.worker,
            title: target.title,
            status: target.status,
            ...(target.copyPath ? { copyPath: target.copyPath } : {}),
            ...readTextPage(target.fullText, args)
          }
        }
      }
      const reportId = typeof args.reportId === 'string' ? args.reportId.trim() : ''
      const target = reportId ? runState.registry.getByReportId(reportId) : undefined
      if (!target) {
        const copyHint = resolveMissingCopyHint(reportId ? { reportId } : {})
        const baseError = `未找到报告编号 "${reportId || String(args.reportId ?? '')}" 的报告。`
        return {
          isError: true,
          payload: {
            ok: false,
            error: formatMissingCopyError(baseError, copyHint),
            readableReports: runState.registry.listReadableSummary(40),
            ...copyHint
          }
        }
      }
      const isCurrentBatch = target.kind === 'delegate' && target.seq !== undefined && runState.registry.isInCurrentDelegateBatch(target.seq)
      if (isCurrentBatch && target.expected && target.sourceTaskId && entry.binding.matchesChildVersion && !entry.binding.matchesChildVersion(target.sourceTaskId, target.expected)) {
        return {
          isError: true,
          payload: {
            ok: false,
            error: `报告 ${target.reportId} 对应子单在报告发出后已进入新运行，旧版报告全文已作废，请等待最新结果对账。`
          }
        }
      }
      return {
        isError: false,
        payload: {
          ok: true,
          reportId: target.reportId,
          kind: target.kind,
          ...(target.seq !== undefined ? { seq: target.seq } : {}),
          ...(target.sourceTaskId ? { sourceTaskId: target.sourceTaskId, childId: target.sourceTaskId } : {}),
          ...(target.groupId ? { groupId: target.groupId } : {}),
          ...(target.sourceRound !== undefined ? { round: target.sourceRound } : {}),
          worker: target.worker,
          title: target.title,
          status: target.status,
          ...(target.copyPath ? { copyPath: target.copyPath } : {}),
          ...readTextPage(target.fullText, args)
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.recordRound: {
      if (snap.roleKind !== 'leader') {
        return { isError: true, payload: { ok: false, error: '只有领队任务可记录本轮评估。' } }
      }
      const outcome = args.outcome === 'action' || args.outcome === 'no_action' || args.outcome === 'failed' ? args.outcome : ''
      const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
      if (!outcome || !reason) {
        return { isError: true, payload: { ok: false, error: 'outcome（action/no_action/failed）与 reason（非空字符串）均必填。' } }
      }
      const hasDispatchDecision = args.dispatchDecision !== undefined
      const rawDispatchReason = typeof args.dispatchReason === 'string' ? args.dispatchReason.trim() : undefined
      let dispatchDecision: DispatchDecision | undefined
      let dispatchReason: string | undefined
      let dispatchDecisionIgnored: string | undefined
      if (hasDispatchDecision) {
        if (isDispatchDecision(args.dispatchDecision)) {
          dispatchDecision = args.dispatchDecision
          if (rawDispatchReason) {
            const chars = Array.from(rawDispatchReason)
            dispatchReason = chars.length > DISPATCH_DECISION_REASON_MAX_CHARS
              ? chars.slice(0, DISPATCH_DECISION_REASON_MAX_CHARS).join('').trim()
              : rawDispatchReason
          }
        } else {
          dispatchDecisionIgnored = `dispatchDecision 非法（允许值：${DISPATCH_DECISIONS.join(' / ')}），已忽略分工决定字段。`
        }
      } else if (rawDispatchReason) {
        dispatchDecisionIgnored = '未提供 dispatchDecision，已忽略孤立的 dispatchReason。'
      }
      const note: RoundNote = dispatchDecision
        ? { outcome, reason, dispatchDecision, ...(dispatchReason ? { dispatchReason } : {}) }
        : { outcome, reason }
      runState.actions.roundNotes.push(note)
      runState.mcpMutationSeq++
      entry.binding.recordRound(note)
      return {
        isError: false,
        payload: {
          ok: true,
          outcome,
          reason,
          ...(dispatchDecision ? { dispatchDecision } : {}),
          ...(dispatchReason ? { dispatchReason } : {}),
          ...(dispatchDecisionIgnored ? { dispatchDecisionIgnored } : {})
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.consultCaptain: {
      if (runState.awaitingUserQuestion) return awaitingUserQuestionError('专项咨询')
      if (!snap.canConsult || snap.consultPeers.length === 0) {
        return { isError: true, payload: { ok: false, accepted: false, error: '当前会话不允许发起跨队长咨询，或团队中没有其他可咨询队长。' } }
      }
      const to = typeof args.to === 'string' ? args.to.trim() : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!to || !prompt) {
        return { isError: true, payload: { ok: false, accepted: false, error: 'to 与 prompt 均必须为非空字符串。' } }
      }
      const peer = snap.consultPeers.find((p) => p.name.toLowerCase() === to.toLowerCase() || p.backend.toLowerCase() === to.toLowerCase())
      if (!peer) {
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: `"${to}" 不在可咨询队长名单里。`,
            validCaptains: snap.consultPeers.map((p) => ({ name: p.name, backend: p.backend, role: p.role ?? '' }))
          }
        }
      }
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
      const consultId = typeof args.consultId === 'string' && args.consultId.trim() ? args.consultId.trim() : undefined
      const thinking = typeof args.thinking === 'string' && isThinkingLevel(args.thinking) ? args.thinking : undefined
      const key = `${peer.name}\n${consultId ?? ''}\n${prompt}`
      const duplicate = runState.actions.consults.some((c) => `${c.to}\n${c.consultId ?? ''}\n${c.prompt}` === key)
      if (!duplicate) {
        const call: ConsultCall = {
          to: peer.name,
          prompt,
          ...(reason ? { reason } : {}),
          ...(consultId ? { consultId } : {}),
          ...(thinking ? { thinking } : {})
        }
        runState.actions.consults.push(call)
        runState.mcpMutationSeq++
        entry.binding.onConsult?.(call)
      }
      return {
        isError: false,
        payload: {
          ok: true,
          accepted: true,
          ...(duplicate ? { deduplicated: true } : {}),
          to: peer.name,
          ...(consultId ? { consultId } : {}),
          nextStep: '咨询请求已登记。请结束当前回复，等待平台按配置确认或直接执行，随后自动回灌意见。'
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.investigate: {
      if (runState.awaitingUserQuestion) return awaitingUserQuestionError('只读调查')
      if (!snap.canInvestigate || snap.subordinates.length === 0) {
        return { isError: true, payload: { ok: false, accepted: false, error: '当前回合不允许发起只读调查，或名下无可用队员。' } }
      }
      const to = typeof args.to === 'string' ? args.to.trim() : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!to || !prompt) {
        return { isError: true, payload: { ok: false, accepted: false, error: 'to 与 prompt 均必须为非空字符串。' } }
      }
      const worker = snap.subordinates.find((s) => s.name.toLowerCase() === to.toLowerCase() || s.backend.toLowerCase() === to.toLowerCase())
      if (!worker) {
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: `"${to}" 不在你的队员名单里。`,
            validWorkers: snap.subordinates.map((s) => ({ name: s.name, backend: s.backend }))
          }
        }
      }
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
      const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
      const key = `${worker.name}\n${prompt}`
      const duplicate = runState.actions.investigates.some((c) => `${c.to}\n${c.prompt}` === key)
      if (!duplicate) {
        const call: InvestigateCall = {
          to: worker.name,
          prompt,
          ...(reason ? { reason } : {}),
          ...(thinking ? { thinking } : {}),
          ...(invalidThinking ? { invalidThinking } : {})
        }
        runState.actions.investigates.push(call)
        runState.mcpMutationSeq++
        entry.binding.onInvestigate?.(call)
      }
      return {
        isError: false,
        payload: {
          ok: true,
          accepted: true,
          ...(duplicate ? { deduplicated: true } : {}),
          to: worker.name,
          nextStep: '只读调查已登记。请结束当前回复，AgentDeck 会在调查完成后把结果回灌给你。'
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.handoffPhase: {
      if (runState.awaitingUserQuestion) return awaitingUserQuestionError('阶段接力')
      if (!snap.canHandoff) {
        return { isError: true, payload: { ok: false, accepted: false, error: '当前任务不支持阶段接力（子任务、办公室会话或无关联 Issue）。' } }
      }
      const start = args.start === 'auto' || args.start === 'parked' ? args.start : null
      const brief = typeof args.brief === 'string' ? args.brief.trim() : ''
      if (!start || !brief) {
        return { isError: true, payload: { ok: false, accepted: false, error: 'start（"auto" 或 "parked"）与非空 brief 必填。' } }
      }
      const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
      const call: ContinueCall = {
        start,
        brief,
        ...(thinking ? { thinking } : {}),
        ...(invalidThinking ? { invalidThinking } : {})
      }
      const check = entry.binding.validateHandoff(call)
      if (!check.ok) {
        return { isError: true, payload: { ok: false, accepted: false, error: check.error } }
      }
      runState.actions.handoff = call
      runState.mcpMutationSeq++
      entry.binding.onHandoff?.(call)
      const note = start === 'auto'
        ? '阶段接力已登记（auto）：本回合结束后将自动创建并启动下一阶段新会话，请直接收尾当前回复。'
        : '阶段接力已登记（parked）：本回合结束后将停放下一阶段等待用户手动启动，请在回复中说明停在当前阶段。'
      return {
        isError: false,
        payload: {
          ok: true,
          accepted: true,
          start,
          note,
          nextStep: note
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.concludeRelay: {
      if (runState.awaitingUserQuestion) return awaitingUserQuestionError('收官申报')
      // 执行分支二次强校验（tools/list 动态裁剪之外的第二道闸）
      if (snap.canConcludeRelay !== true) {
        return { isError: true, payload: { ok: false, accepted: false, error: '只有阶段接力的后继棒可以申报收官（首棒、委派子单与会议会话不适用）；若全部完工请直接正常收尾。' } }
      }
      const status = typeof args.status === 'string' ? args.status.trim().toLowerCase() : ''
      const summary = typeof args.summary === 'string' ? args.summary.trim() : ''
      if (!isRelayConclusionStatus(status)) {
        return { isError: true, payload: { ok: false, accepted: false, error: 'status 必须为 "all_done"、"paused" 或 "blocked"。' } }
      }
      if (!summary) {
        return { isError: true, payload: { ok: false, accepted: false, error: 'summary（跨阶段总交付摘要）必须为非空字符串。' } }
      }
      const completedPhases = Array.isArray(args.completedPhases)
        ? args.completedPhases.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
        : undefined
      const remainingPhases = Array.isArray(args.remainingPhases)
        ? args.remainingPhases.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
        : undefined
      const conclusion: RelayConclusionInput = {
        status,
        summary,
        ...(completedPhases?.length ? { completedPhases } : {}),
        ...(remainingPhases?.length ? { remainingPhases } : {})
      }
      runState.actions.relayConclusion = conclusion
      runState.mcpMutationSeq++
      entry.binding.onConcludeRelay?.(conclusion)
      const note = status === 'all_done'
        ? '收官申报已登记（全部施工完成）。请直接结束本回合回复，不要再调用 agentdeck_handoff_phase（接力优先于收官，同回合接力会使本申报被忽略）。'
        : status === 'paused'
          ? '收官申报已登记（暂止待确认）。请在回复里写清你在等什么，然后直接结束本回合回复；不要再调用 agentdeck_handoff_phase。'
          : '收官申报已登记（受阻未完）。请在回复里写清受阻点与已尝试的规避，然后直接结束本回合回复；不要再调用 agentdeck_handoff_phase。'
      return {
        isError: false,
        payload: {
          ok: true,
          accepted: true,
          status,
          note,
          nextStep: note
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.familyNoteAdd: {
      const permission = snap.familyNotePermission
      if (permission !== 'manage' || !entry.binding.familyNotes) {
        return { isError: true, payload: { ok: false, code: 'forbidden', error: '当前角色对本家族临时备注没有写权限（只读或未开放）。' } }
      }
      const content = typeof args.content === 'string' ? args.content.trim() : ''
      if (!content) {
        return { isError: true, payload: { ok: false, code: 'invalid-input', error: 'content（备注正文）必须为非空字符串。' } }
      }
      const res = entry.binding.familyNotes.add(content)
      if (!res.ok) {
        return {
          isError: true,
          payload: {
            ok: false,
            code: res.code,
            error: res.error ?? '写入家族临时备注失败。',
            ...(res.actualLength !== undefined ? { actualLength: res.actualLength } : {}),
            ...(res.maxLength !== undefined ? { maxLength: res.maxLength } : {})
          }
        }
      }
      runState.mcpMutationSeq++
      return {
        isError: false,
        payload: {
          ok: true,
          noteId: res.note?.id,
          version: res.snapshot?.version,
          note: '家族临时备注已登记，同家族的跨阶段会话会在后续回合自动看到。'
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.familyNoteUpdate: {
      const permission = snap.familyNotePermission
      if (permission !== 'manage' || !entry.binding.familyNotes) {
        return { isError: true, payload: { ok: false, code: 'forbidden', error: '修改家族临时备注需要家族负责人权限（只读会话不可写）。' } }
      }
      const noteId = typeof args.noteId === 'string' ? args.noteId.trim() : ''
      const content = typeof args.content === 'string' ? args.content.trim() : ''
      if (!noteId || !content) {
        return { isError: true, payload: { ok: false, code: 'invalid-input', error: 'noteId 与 content 均必须为非空字符串。' } }
      }
      const res = entry.binding.familyNotes.update(noteId, content)
      if (!res.ok) {
        return {
          isError: true,
          payload: {
            ok: false,
            code: res.code,
            error: res.error ?? '更新家族临时备注失败。',
            ...(res.actualLength !== undefined ? { actualLength: res.actualLength } : {}),
            ...(res.maxLength !== undefined ? { maxLength: res.maxLength } : {})
          }
        }
      }
      runState.mcpMutationSeq++
      return { isError: false, payload: { ok: true, noteId: res.note?.id ?? noteId, version: res.snapshot?.version } }
    }

    case AGENTDECK_MCP_TOOLS.familyNoteDelete: {
      const permission = snap.familyNotePermission
      if (permission !== 'manage' || !entry.binding.familyNotes) {
        return { isError: true, payload: { ok: false, code: 'forbidden', error: '删除家族临时备注需要家族负责人权限（只读会话不可写）。' } }
      }
      const noteId = typeof args.noteId === 'string' ? args.noteId.trim() : ''
      if (!noteId) {
        return { isError: true, payload: { ok: false, code: 'invalid-input', error: 'noteId 必须为非空字符串。' } }
      }
      const res = entry.binding.familyNotes.remove(noteId)
      if (!res.ok) {
        return { isError: true, payload: { ok: false, code: res.code, error: res.error ?? '删除家族临时备注失败。' } }
      }
      runState.mcpMutationSeq++
      return { isError: false, payload: { ok: true, deletedId: noteId, version: res.snapshot?.version } }
    }

    case AGENTDECK_MCP_TOOLS.memoryRead: {
      if (!entry.binding.workspaceMemory) {
        return { isError: true, payload: { ok: false, error: '当前任务未挂载工作区记忆端口。' } }
      }
      const rawIds = Array.isArray(args.ids)
        ? args.ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
        : []
      if (!rawIds.length) {
        return { isError: true, payload: { ok: false, error: '参数缺失：ids 必须是非空字符串数组。' } }
      }
      const res = await entry.binding.workspaceMemory.read(rawIds)
      if (!res.ok) {
        return { isError: true, payload: { ok: false, error: res.error ?? '读取工作区记忆失败。' } }
      }
      return { isError: false, payload: { ok: true, entries: res.entries, missingIds: res.missingIds } }
    }

    case AGENTDECK_MCP_TOOLS.memorySearch: {
      if (!entry.binding.workspaceMemory) {
        return { isError: true, payload: { ok: false, error: '当前任务未挂载工作区记忆端口。' } }
      }
      const query = typeof args.query === 'string' ? args.query.trim() : undefined
      let category: MemoryCategory | undefined
      if (args.category !== undefined) {
        if (!isMemoryCategory(args.category)) {
          return { isError: true, payload: { ok: false, error: `category 非法，允许值：${MEMORY_CATEGORIES.join(' / ')}` } }
        }
        category = args.category
      }
      const res = await entry.binding.workspaceMemory.search({ query, category })
      if (!res.ok) {
        return { isError: true, payload: { ok: false, error: res.error ?? '检索工作区记忆失败。' } }
      }
      return { isError: false, payload: { ok: true, total: res.entries.length, entries: res.entries } }
    }

    case AGENTDECK_MCP_TOOLS.memoryUpsert: {
      if (!entry.binding.workspaceMemory) {
        return { isError: true, payload: { ok: false, error: '当前任务未挂载工作区记忆端口。' } }
      }
      if (snap.roleKind === 'worker' || snap.roleKind === 'council' || snap.roleKind === 'consult') {
        return { isError: true, payload: { ok: false, error: '只读协作角色（队员/脑内会议参会者）对工作区记忆仅拥有只读权限；请把建议写入交付意见，由领队决定是否录入。' } }
      }
      if (args.category === 'context') {
        return { isError: true, payload: { ok: false, code: 'category-restricted', error: 'context（背景）分类仅限用户手动维护，Agent 不可写入。若为跨任务复用的外部环境坑点或隐性限制，请改用 pitfall 或 decision；若为项目背景/代码结构说明，请勿写入记忆。' } }
      }
      if (!isAgentWritableMemoryCategory(args.category)) {
        return { isError: true, payload: { ok: false, code: 'invalid-input', error: `category 非法，Agent 可写值：${AGENT_WRITABLE_MEMORY_CATEGORIES.join(' / ')}` } }
      }
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      const content = typeof args.content === 'string' ? args.content.trim() : ''
      if (!title || !content) {
        return { isError: true, payload: { ok: false, error: 'title 与 content 均必须为非空字符串。' } }
      }
      const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined
      const refs = Array.isArray(args.refs)
        ? args.refs.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
        : undefined
      if (args.refs !== undefined && !Array.isArray(args.refs)) {
        return { isError: true, payload: { ok: false, error: 'refs 必须是字符串数组。' } }
      }
      const res = await entry.binding.workspaceMemory.upsert({ id, category: args.category, title, content, refs })
      if (!res.ok) {
        return { isError: true, payload: { ok: false, code: res.code, error: res.error ?? '写入工作区记忆失败。' } }
      }
      runState.mcpMutationSeq++
      return {
        isError: false,
        payload: {
          ok: true,
          ...(res.created !== undefined ? { created: res.created } : {}),
          ...(res.warning ? { warning: res.warning } : {}),
          entry: res.entry
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.memoryDelete: {
      if (!entry.binding.workspaceMemory) {
        return { isError: true, payload: { ok: false, error: '当前任务未挂载工作区记忆端口。' } }
      }
      if (snap.roleKind === 'worker' || snap.roleKind === 'council' || snap.roleKind === 'consult') {
        return { isError: true, payload: { ok: false, error: '只读协作角色（队员/脑内会议参会者）对工作区记忆仅拥有只读权限，不能删除工作区记忆。' } }
      }
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (!id) {
        return { isError: true, payload: { ok: false, error: '参数缺失：id 必须为非空字符串。' } }
      }
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
      const res = await entry.binding.workspaceMemory.delete(id, reason)
      if (!res.ok) {
        return { isError: true, payload: { ok: false, code: res.code, error: res.error ?? '删除工作区记忆失败。' } }
      }
      runState.mcpMutationSeq++
      return { isError: false, payload: { ok: true, deletedId: id } }
    }

    case AGENTDECK_MCP_TOOLS.workerReviews: {
      if (snap.roleKind !== 'leader' || !entry.binding.teamEvolution) {
        return { isError: true, payload: { ok: false, error: '当前任务角色未启用队员战绩查询通道。' } }
      }
      const worker = typeof args.worker === 'string' && args.worker.trim() ? args.worker.trim() : undefined
      const scope = args.scope === 'all' ? 'all' : 'workspace'
      const res = entry.binding.teamEvolution.getReviews(worker, scope)
      if (!res.ok) return { isError: true, payload: { ok: false, error: res.error ?? '查询队员战绩失败。' } }
      return { isError: false, payload: { ok: true, scope, workers: res.workers } }
    }

    case AGENTDECK_MCP_TOOLS.cloneWorker: {
      if (snap.roleKind !== 'leader' || !entry.binding.teamEvolution) {
        return { isError: true, payload: { ok: false, error: '仅领队任务可 Copy 派生专职队员。' } }
      }
      const from = typeof args.from === 'string' ? args.from.trim() : ''
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      const systemPrompt = typeof args.systemPrompt === 'string' ? args.systemPrompt.trim() : ''
      const scope = args.scope === 'global' || args.scope === 'workspace' ? args.scope : null
      if (!from || !name || !systemPrompt || !scope) {
        return { isError: true, payload: { ok: false, error: 'from、name、systemPrompt 与 scope（"global" | "workspace"）均为必填。' } }
      }
      const thinking = typeof args.thinking === 'string' && (AGENT_THINKING_VALUES as readonly string[]).includes(args.thinking)
        ? (args.thinking as AgentThinking)
        : undefined
      if (args.thinking !== undefined && !thinking) {
        return { isError: true, payload: { ok: false, error: `thinking 无效：${String(args.thinking)}` } }
      }
      const res = await entry.binding.teamEvolution.cloneWorker({
        from,
        name,
        systemPrompt,
        scope,
        ...(typeof args.role === 'string' ? { role: args.role } : {}),
        ...(typeof args.note === 'string' ? { note: args.note } : {}),
        ...(typeof args.sharedWorkspace === 'boolean' ? { sharedWorkspace: args.sharedWorkspace } : {}),
        ...(thinking ? { thinking } : {}),
        ...(typeof args.reason === 'string' ? { reason: args.reason } : {})
      })
      if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
      runState.mcpMutationSeq++
      return {
        isError: false,
        payload: {
          ok: true,
          worker: {
            id: res.worker.id,
            name: res.worker.name,
            backend: res.worker.backend,
            role: res.worker.role ?? '',
            sharedWorkspace: !!res.worker.sharedWorkspace,
            scope
          },
          note: `已派生并立即入编「${res.worker.name}」，本回合可直接调用 agentdeck_dispatch_worker({ to: "${res.worker.name}", ... }) 派单。`
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.tuneWorker: {
      if (snap.roleKind !== 'leader' || !entry.binding.teamEvolution) {
        return { isError: true, payload: { ok: false, error: '仅领队任务可调优派生队员。' } }
      }
      const worker = typeof args.worker === 'string' ? args.worker.trim() : ''
      if (!worker) return { isError: true, payload: { ok: false, error: 'worker 参数不能为空。' } }
      const thinking = typeof args.thinking === 'string' && (AGENT_THINKING_VALUES as readonly string[]).includes(args.thinking)
        ? (args.thinking as AgentThinking)
        : undefined
      if (args.thinking !== undefined && !thinking) {
        return { isError: true, payload: { ok: false, error: `thinking 无效：${String(args.thinking)}` } }
      }
      const res = await entry.binding.teamEvolution.tuneWorker({
        worker,
        ...(typeof args.name === 'string' ? { name: args.name } : {}),
        ...(typeof args.role === 'string' ? { role: args.role } : {}),
        ...(typeof args.systemPrompt === 'string' ? { systemPrompt: args.systemPrompt } : {}),
        ...(typeof args.note === 'string' ? { note: args.note } : {}),
        ...(typeof args.sharedWorkspace === 'boolean' ? { sharedWorkspace: args.sharedWorkspace } : {}),
        ...(thinking ? { thinking } : {}),
        ...(typeof args.reason === 'string' ? { reason: args.reason } : {})
      })
      if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
      runState.mcpMutationSeq++
      return {
        isError: false,
        payload: {
          ok: true,
          revisionId: res.revisionId,
          worker: {
            id: res.worker.id,
            name: res.worker.name,
            role: res.worker.role ?? '',
            sharedWorkspace: !!res.worker.sharedWorkspace
          }
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.retireWorker: {
      if (snap.roleKind !== 'leader' || !entry.binding.teamEvolution) {
        return { isError: true, payload: { ok: false, error: '仅领队任务可退役派生队员。' } }
      }
      const worker = typeof args.worker === 'string' ? args.worker.trim() : ''
      if (!worker) return { isError: true, payload: { ok: false, error: 'worker 参数不能为空。' } }
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
      const res = await entry.binding.teamEvolution.retireWorker(worker, reason)
      if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
      runState.mcpMutationSeq++
      return {
        isError: false,
        payload: {
          ok: true,
          retiredId: res.retiredId,
          retiredName: res.retiredName,
          restoredPrototypes: res.restoredPrototypes
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.togglePrototype: {
      if (snap.roleKind !== 'leader' || !entry.binding.teamEvolution) {
        return { isError: true, payload: { ok: false, error: '仅领队任务可停用或恢复通用原型。' } }
      }
      const prototype = typeof args.prototype === 'string' ? args.prototype.trim() : ''
      if (!prototype || typeof args.active !== 'boolean') {
        return { isError: true, payload: { ok: false, error: 'prototype（非空字符串）与 active（布尔值）均为必填。' } }
      }
      const res = await entry.binding.teamEvolution.togglePrototype(prototype, args.active)
      if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
      runState.mcpMutationSeq++
      return {
        isError: false,
        payload: {
          ok: true,
          prototypeId: res.prototypeId,
          prototypeName: res.prototypeName,
          active: res.active
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.conveneCouncil: {
      if (runState.awaitingUserQuestion) return awaitingUserQuestionError('脑内会议')
      if ((snap.roleKind !== 'leader' && snap.roleKind !== 'solo') || !snap.canConveneCouncil || !entry.binding.innerCouncil) {
        return { isError: true, payload: { ok: false, accepted: false, error: '当前任务角色未启用脑内会议通道（子任务、办公室会话与参会成员不可再发起会议）。' } }
      }
      const topic = typeof args.topic === 'string' ? args.topic.trim() : ''
      if (!topic) {
        return { isError: true, payload: { ok: false, accepted: false, error: 'topic（会议议题）必须为非空字符串。' } }
      }
      const maxMembers = snap.innerCouncilMaxMembers ?? DEFAULT_INNER_COUNCIL_MAX_MEMBERS
      if (!Array.isArray(args.members) || args.members.length === 0) {
        return { isError: true, payload: { ok: false, accepted: false, error: `members（分身列表）必须为非空数组（${INNER_COUNCIL_MIN_MEMBERS}–${maxMembers} 位）。`, maxMembers } }
      }
      const members: InnerCouncilMemberInput[] = []
      for (let i = 0; i < args.members.length; i++) {
        const raw = asRecord(args.members[i])
        if (!raw) {
          return { isError: true, payload: { ok: false, accepted: false, error: `members[${i}] 必须是对象。` } }
        }
        if ((typeof raw.from === 'string' && raw.from.trim()) || (typeof raw.backend === 'string' && raw.backend.trim())) {
          return {
            isError: true,
            payload: {
              ok: false,
              accepted: false,
              error: '脑内会议仅支持自己分裂分身（一律继承召集人自身的后端与模型，不支持指定 from 或 backend）。如需借用编外团队成员，请改用 agentdeck_borrow_worker 发起人工借调审批。'
            }
          }
        }
        const mName = typeof raw.name === 'string' ? raw.name.trim() : ''
        const mPrompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : ''
        if (!mName || !mPrompt) {
          return { isError: true, payload: { ok: false, accepted: false, error: `members[${i}] 的 name 与 prompt 均必须为非空字符串。` } }
        }
        let mThinking: ThinkingLevel | undefined
        if (raw.thinking !== undefined) {
          const parsed = parseThinkingArg(raw.thinking)
          if (!parsed.thinking) {
            return { isError: true, payload: { ok: false, accepted: false, error: `分身「${mName}」的 thinking 无效：${parsed.invalidThinking ?? String(raw.thinking)}` } }
          }
          mThinking = parsed.thinking
        }
        members.push({
          name: mName,
          prompt: mPrompt,
          ...(mThinking ? { thinking: mThinking } : {})
        })
      }
      if (args.rounds !== undefined && (typeof args.rounds !== 'number' || !Number.isInteger(args.rounds) || args.rounds < 1 || args.rounds > INNER_COUNCIL_MAX_ROUNDS)) {
        return { isError: true, payload: { ok: false, accepted: false, error: `rounds 必须为 1 或 ${INNER_COUNCIL_MAX_ROUNDS}。` } }
      }
      const req: InnerCouncilRequest = {
        topic,
        ...(typeof args.context === 'string' && args.context.trim() ? { context: args.context.trim() } : {}),
        ...(typeof args.rounds === 'number' ? { rounds: args.rounds } : {}),
        members
      }
      const boundRunId = entry.binding.runId
      const boundState = runState
      boundState.inFlightAsyncAccepts++
      let res: Awaited<ReturnType<NonNullable<McpRunBinding['innerCouncil']>['convene']>>
      try {
        res = await entry.binding.innerCouncil.convene(req)
      } finally {
        boundState.inFlightAsyncAccepts = Math.max(0, boundState.inFlightAsyncAccepts - 1)
      }
      if (!res.ok) {
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: res.error,
            ...(res.maxMembers !== undefined ? { maxMembers: res.maxMembers } : {})
          }
        }
      }
      if (!entry.active || entry.binding.runId !== boundRunId || stateOf(entry) !== boundState || boundState.phase !== 'active') {
        return { isError: true, payload: { ok: false, accepted: false, error: '当前运行已切换或已结束，脑内会议登记已丢弃' } }
      }
      boundState.actions.councils.push(res.council.id)
      boundState.mcpMutationSeq++
      return {
        isError: false,
        payload: {
          ok: true,
          accepted: true,
          councilId: res.council.id,
          topic: res.council.topic,
          plannedRounds: res.council.plannedRounds,
          members: res.council.members.map((m) => ({
            id: m.id,
            name: m.name,
            backend: m.backend,
            ...(m.model ? { model: m.model } : {}),
            taskId: m.taskId
          })),
          nextStep: '脑内会议已建立并开始并发只读研判。请勿在本回合同时调用 agentdeck_dispatch_worker 派单，也不要轮询等待；请直接结束当前回复，系统会在全部讨论轮次完成后自动把会诊纪要回灌给你。'
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.borrowWorker: {
      if (runState.awaitingUserQuestion) return awaitingUserQuestionError('编外借调')
      if ((snap.roleKind !== 'leader' && snap.roleKind !== 'solo') || snap.canBorrow !== true) {
        return { isError: true, payload: { ok: false, accepted: false, error: '当前任务未启用编外借调通道（子任务、办公室会话、会议/咨询会话或设置禁用时不可借调）。' } }
      }
      const to = typeof args.to === 'string' ? args.to.trim() : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!to || !prompt) {
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: '参数缺失：to 与 prompt 均必须为非空字符串。',
            availableAgents: snap.borrowableAgents ?? []
          }
        }
      }
      let mode: BorrowMode = 'readonly'
      if (args.mode !== undefined) {
        if (!isBorrowMode(args.mode)) {
          return { isError: true, payload: { ok: false, accepted: false, error: `mode 无效：仅支持 ${BORROW_MODES.join(' / ')}。` } }
        }
        mode = args.mode
      }

      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
      const background = typeof args.background === 'string' && args.background.trim() ? args.background.trim() : undefined
      const sparse = mode === 'edit' ? parseSparseArg(args.sparse) : undefined
      const summary = args.summary === true
      const { thinking, invalidThinking } = parseThinkingArg(args.thinking)

      // 检查是否已是本 Issue 获批的临时队员：已覆盖本次权限模式时免二次审批、不扣借调审批配额直接执行
      const tempSub = snap.subordinates.find((s) =>
        s.temporaryForIssue === true && (s.name.toLowerCase() === to.toLowerCase() || s.id === to)
      )
      const borrowPool = snap.borrowableAgents ?? []
      if (tempSub) {
        const grantedMode: BorrowMode = tempSub.borrowMode ?? (tempSub.sharedWorkspace ? 'readonly' : 'edit')
        if (grantedMode === 'edit' || mode === 'readonly') {
          const key = `${tempSub.name}\n${mode}\n${prompt}`
          const duplicate = runState.actions.borrows.some((b) => `${b.to}\n${b.mode}\n${b.prompt}` === key)
          if (!duplicate) {
            const call: BorrowCall = {
              to: tempSub.name,
              mode,
              prompt,
              ...(background ? { background } : {}),
              ...(reason ? { reason } : {}),
              ...(sparse ? { sparse } : {}),
              ...(summary ? { summary: true } : {}),
              ...(thinking ? { thinking } : {}),
              ...(invalidThinking ? { invalidThinking } : {})
            }
            runState.actions.borrows.push(call)
            runState.mcpMutationSeq++
            entry.binding.onBorrow?.(call, { reusedIssueGrant: true })
          }
          return {
            isError: false,
            payload: {
              ok: true,
              accepted: true,
              ...(duplicate ? { deduplicated: true } : {}),
              to: tempSub.name,
              mode,
              requiresApproval: false,
              reusedIssueMember: true,
              nextStep: snap.roleKind === 'leader'
                ? `「${tempSub.name}」已是本 Issue 临时队员，本次免审批直接执行；后续在本 Issue 内也可直接调用 agentdeck_dispatch_worker / agentdeck_investigate。请结束当前回复等待结果回灌。`
                : `「${tempSub.name}」已是本 Issue 临时队员，本次免审批直接执行。请结束当前回复等待结果回灌。`
            }
          }
        }
        // grantedMode === 'readonly' 且请求升级 mode === 'edit'：若对方本身只读共享则直接拒绝
        const upgradeCandidate = borrowPool.find((a) => a.name.toLowerCase() === tempSub.name.toLowerCase())
        if (!upgradeCandidate || upgradeCandidate.sharedWorkspace) {
          return {
            isError: true,
            payload: {
              ok: false,
              accepted: false,
              error: `「${tempSub.name}」被配置为只读共享协作，不允许升级为 edit（改代码）模式；请使用 mode: "readonly" 或直接调用 agentdeck_investigate / agentdeck_dispatch_worker。`
            }
          }
        }
      }

      if (snap.borrowBudget && snap.borrowBudget.remaining <= 0) {
        return { isError: true, payload: { ok: false, accepted: false, error: `本任务编外借调次数已达上限（${snap.borrowBudget.limit} 次），无法继续申请借调。` } }
      }
      const target = borrowPool.find((a) => a.name.toLowerCase() === to.toLowerCase())
      if (!target) {
        const isOwnSub = snap.subordinates.some((s) => !s.temporaryForIssue && (s.name.toLowerCase() === to.toLowerCase() || s.id === to))
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: isOwnSub
              ? `「${to}」已经是你的直属队员，无需借调，请直接调用 agentdeck_dispatch_worker 或 agentdeck_investigate。`
              : `「${to}」不在可借调编外名单中。`,
            availableAgents: borrowPool
          }
        }
      }
      if (mode === 'edit' && target.sharedWorkspace) {
        return {
          isError: true,
          payload: {
            ok: false,
            accepted: false,
            error: `「${target.name}」被配置为只读共享协作，不允许以 edit（改代码）模式借调；请改为 mode: "readonly"。`
          }
        }
      }
      const key = `${target.name}\n${mode}\n${prompt}`
      const duplicate = runState.actions.borrows.some((b) => `${b.to}\n${b.mode}\n${b.prompt}` === key)
      if (!duplicate) {
        const call: BorrowCall = {
          to: target.name,
          mode,
          prompt,
          ...(background ? { background } : {}),
          ...(reason ? { reason } : {}),
          ...(sparse ? { sparse } : {}),
          ...(summary ? { summary: true } : {}),
          ...(thinking ? { thinking } : {}),
          ...(invalidThinking ? { invalidThinking } : {})
        }
        runState.actions.borrows.push(call)
        runState.mcpMutationSeq++
        entry.binding.onBorrow?.(call)
      }
      return {
        isError: false,
        payload: {
          ok: true,
          accepted: true,
          ...(duplicate ? { deduplicated: true } : {}),
          to: target.name,
          mode,
          requiresApproval: true,
          ...(target.alreadyBorrowedMode === 'readonly' && mode === 'edit' ? { upgradeFromReadonly: true } : {}),
          nextStep: '编外借调申请已登记，将向用户弹出人工审批条（绝不自动放行；批准后该成员将在整个本 Issue 内成为你的临时队员，无需重复审批）。请继续提交同回合其余借调（如有），然后立即结束当前回复等待用户审批与结果回灌。'
        }
      }
    }

    default:
      return { isError: true, payload: { ok: false, error: `未知工具：${name}` } }
  }
}

/**
 * 本地环回 Per-Run MCP Server：
 * 由 TaskRunner 惰性持有，支持多任务并发注册独立 Bearer Token，关闭时彻底释放句柄。
 */
export class McpDelegationServer {
  private server: http.Server | null = null
  private listening: Promise<string> | null = null
  private baseUrl: string | null = null
  private readonly runsByToken = new Map<string, ActiveRunEntry>()
  private readonly tokenByTaskId = new Map<string, string>()

  /** 惰性启动 loopback HTTP 监听，返回 MCP 端点 URL（http://127.0.0.1:<port>/mcp） */
  async ensureStarted(): Promise<string> {
    if (this.baseUrl) return this.baseUrl
    if (this.listening) return this.listening
    this.listening = new Promise<string>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttp(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } }))
          }
        })
      })
      server.once('error', (err) => {
        this.listening = null
        reject(err)
      })
      server.listen(0, '127.0.0.1', () => {
        server.unref()
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          this.listening = null
          server.close()
          reject(new Error('Failed to bind AgentDeck MCP loopback server'))
          return
        }
        this.server = server
        this.baseUrl = `http://127.0.0.1:${addr.port}/mcp`
        resolve(this.baseUrl)
      })
    })
    return this.listening
  }

  /** 为任务注册新 Run 的专属 MCP 端点（每次调用签发新 Token 并吊销该任务旧 Token） */
  async registerRun(binding: McpRunBinding): Promise<{ serverName: typeof AGENTDECK_MCP_SERVER_NAME; url: string; token: string; toolNames: string[] }> {
    const url = await this.ensureStarted()
    this.unregisterTask(binding.taskId)
    const token = randomBytes(32).toString('hex')
    const initialSnap = binding.getContextSnapshot()
    const initialSubordinates = (initialSnap.subordinates ?? []).map((worker) => ({ ...worker }))
    const initialConsultPeers = (initialSnap.consultPeers ?? []).map((peer) => ({ ...peer }))
    const initialCanConsultTool = Boolean(initialSnap.canConsult) && initialConsultPeers.length > 0
    const initialDynamicConsult = initialSnap.canBorrow === true
    const initialHasConsultFeedback = (initialSnap.roleKind === 'leader' || initialSnap.roleKind === 'solo') && initialCanConsultTool
    const collabProtocol: CollabProtocol = initialSnap.collabProtocol === 'b1' ? 'b1' : 'legacy'
    const initialDynamicRoster = (!!binding.teamEvolution || initialSnap.canBorrow === true) && initialSnap.roleKind === 'leader'
    const initialHasInvestigation = (initialSnap.hasInvestigateTool ?? initialSnap.canInvestigate) && initialSubordinates.length > 0
    const initialCanBorrowTool = (initialSnap.roleKind === 'leader' || initialSnap.roleKind === 'solo') && initialSnap.canBorrow === true
    const initialHasFeedbackCapability =
      (initialSnap.roleKind === 'leader' && initialSubordinates.length > 0)
      || initialHasConsultFeedback
      || ((initialSnap.roleKind === 'leader' || initialSnap.roleKind === 'solo') && (
        (initialSnap.canConveneCouncil === true && !!binding.innerCouncil)
        || initialSnap.canBorrow === true
      ))
      || initialHasInvestigation
    const entry: ActiveRunEntry = {
      taskId: binding.taskId,
      token,
      tokenDigest: sha256(token),
      sessionHeaderId: `ad_${randomBytes(12).toString('hex')}`,
      binding,
      initialSubordinates,
      initialConsultPeers,
      initialCanConsultTool,
      initialDynamicConsult,
      initialHasConsultFeedback,
      collabProtocol,
      initialDynamicRoster,
      initialHasFeedbackCapability,
      initialCanBorrowTool,
      active: true,
      fallbackState: createRunFeedbackState(binding.taskId, binding.runId)
    }
    this.runsByToken.set(token, entry)
    this.tokenByTaskId.set(binding.taskId, token)
    return { serverName: AGENTDECK_MCP_SERVER_NAME, url, token, toolNames: buildToolDefinitions(entry).map((t) => t.name) }
  }

  /**
   * 复用既有常驻会话 Token 并重绑新 Run（如 zcode 常驻连接上的 followUp）：
   * 保持原 Bearer Token 不变，切换为新 Run 归属与隔离态（未注入外部 RunFeedbackState 时同步重置兼容回退态）；若尚无登记则自动新注册。
   */
  async rebindOrRegisterRun(binding: McpRunBinding): Promise<{ serverName: typeof AGENTDECK_MCP_SERVER_NAME; url: string; token: string; toolNames: string[] }> {
    const existingToken = this.tokenByTaskId.get(binding.taskId)
    const existing = existingToken ? this.runsByToken.get(existingToken) : undefined
    if (existing && this.baseUrl) {
      existing.binding = binding
      existing.active = true
      existing.fallbackState = createRunFeedbackState(binding.taskId, binding.runId)
      return { serverName: AGENTDECK_MCP_SERVER_NAME, url: this.baseUrl, token: existing.token, toolNames: buildToolDefinitions(existing).map((t) => t.name) }
    }
    return this.registerRun(binding)
  }

  /** 标记任务当前无在跑 Run（常驻连接存活期间保留 Token，但闲置期拒绝一切工具调用） */
  deactivateRun(taskId: string, runId?: string): void {
    const token = this.tokenByTaskId.get(taskId)
    if (!token) return
    const entry = this.runsByToken.get(token)
    if (!entry) return
    if (runId !== undefined && entry.binding.runId !== runId) return
    entry.active = false
  }

  /** 吊销指定 Run 的 Token（Run 与连接一并销毁时调用） */
  unregisterRun(taskId: string, runId: string): void {
    const token = this.tokenByTaskId.get(taskId)
    if (!token) return
    const entry = this.runsByToken.get(token)
    if (entry && entry.binding.runId !== runId) return
    this.tokenByTaskId.delete(taskId)
    this.runsByToken.delete(token)
  }

  /** 吊销该任务名下的 Token（关闭会话 / 取消 / 删除任务时调用） */
  unregisterTask(taskId: string): void {
    const token = this.tokenByTaskId.get(taskId)
    if (!token) return
    this.tokenByTaskId.delete(taskId)
    this.runsByToken.delete(token)
  }

  private getEntry(taskId: string, runId?: string): ActiveRunEntry | undefined {
    const token = this.tokenByTaskId.get(taskId)
    if (!token) return undefined
    const entry = this.runsByToken.get(token)
    if (!entry) return undefined
    if (runId !== undefined && entry.binding.runId !== runId) return undefined
    return entry
  }

  /** 设置本轮可供审核与全文翻阅的子单报告表（在回灌领队之前更新；保留历史可读并仅刷新派单审核窗口） */
  setActiveReports(taskId: string, runId: string | undefined, reports: McpActiveReportEntry[]): void {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return
    stateOf(entry).registry.registerDelegateBatch(reports, { replaceReviewWindow: true })
  }

  /** 取出并清空本回合经 MCP 收集的动作台账 */
  drainTurnActions(taskId: string, runId?: string): McpTurnActionSnapshot {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return { reviews: [], roundNotes: [], consults: [], investigates: [], handoff: null }
    return drainTurnActionInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合的阶段接力收官申报（接力优先：同回合 handoff 生效时调用方应丢弃返回值） */
  drainRelayConclusion(taskId: string, runId?: string): RelayConclusionInput | null {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return null
    return drainRelayConclusionInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合审核与评估台账（委派循环每轮使用，不提前清掉 consult/investigate/handoff） */
  drainRoundFeedbackActions(taskId: string, runId?: string): { reviews: Array<ReviewCall & { childId: string; seq: number }>; roundNotes: RoundNote[] } {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return { reviews: [], roundNotes: [] }
    return drainRoundFeedbackInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合咨询请求 */
  drainConsults(taskId: string, runId?: string): ConsultCall[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    return drainConsultInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合只读调查请求 */
  drainInvestigates(taskId: string, runId?: string): InvestigateCall[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    return drainInvestigateInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合编外借调申请 */
  drainBorrows(taskId: string, runId?: string): BorrowCall[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    return drainBorrowInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合阶段接力请求 */
  drainHandoff(taskId: string, runId?: string): ContinueCall | null {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return null
    return drainHandoffInbox(stateOf(entry).actions)
  }

  /** 只取出并清空本回合发起的脑内会议 ID 列表 */
  drainCouncils(taskId: string, runId?: string): string[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    return drainCouncilInbox(stateOf(entry).actions)
  }

  hasRun(taskId: string, runId?: string): boolean {
    const entry = this.getEntry(taskId, runId)
    return !!entry && entry.active
  }

  activeRunCount(): number {
    let count = 0
    for (const entry of this.runsByToken.values()) if (entry.active) count++
    return count
  }

  async close(): Promise<void> {
    this.runsByToken.clear()
    this.tokenByTaskId.clear()
    const current = this.server
    this.server = null
    this.baseUrl = null
    this.listening = null
    if (!current) return
    await new Promise<void>((resolve) => {
      try { current.closeAllConnections?.() } catch {}
      current.close(() => resolve())
    })
  }

  private authenticate(req: http.IncomingMessage): ActiveRunEntry | null {
    const header = req.headers.authorization
    if (typeof header !== 'string') return null
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (!match) return null
    const candidateDigest = sha256(match[1].trim())
    for (const entry of this.runsByToken.values()) {
      if (entry.tokenDigest.length === candidateDigest.length && timingSafeEqual(entry.tokenDigest, candidateDigest)) {
        return entry
      }
    }
    return null
  }

  private readBody(req: http.IncomingMessage): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string }> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      let total = 0
      let settled = false
      const done = (result: { ok: true; text: string } | { ok: false; status: number; message: string }) => {
        if (settled) return
        settled = true
        resolve(result)
      }
      req.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > MAX_BODY_BYTES) {
          done({ ok: false, status: 413, message: 'Request body too large' })
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => done({ ok: true, text: Buffer.concat(chunks).toString('utf8') }))
      req.on('error', (err) => done({ ok: false, status: 400, message: err.message }))
    })
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const urlPath = (req.url ?? '/').split('?')[0]
    if (urlPath !== '/mcp' && urlPath !== '/mcp/') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Not Found' }))
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    if (method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Method Not Allowed: server uses stateless POST JSON-RPC' }))
      return
    }
    const entry = this.authenticate(req)
    if (!entry) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized or expired AgentDeck MCP token' } }))
      return
    }
    if (method === 'DELETE') {
      // 一次性 CLI（claude/codex）在单回合结束时会发 DELETE 关闭 HTTP 会话，但同一 Run 的
      // 后续 resume 回合仍需沿用该 runToken——此处友好应答而不提前吊销 runToken。
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Mcp-Session-Id': entry.sessionHeaderId })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Method Not Allowed' }))
      return
    }

    const body = await this.readBody(req)
    if (!body.ok) {
      res.writeHead(body.status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: body.message } }))
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(body.text)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } }))
      return
    }

    const isBatch = Array.isArray(parsed)
    const messages: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
    const responses: Record<string, unknown>[] = []
    for (const raw of messages) {
      const msg = asRecord(raw) as JsonRpcRequest | null
      if (!msg || typeof msg.method !== 'string') {
        responses.push({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } })
        continue
      }
      const isNotification = msg.id === undefined
      const response = await this.handleRpc(entry, msg)
      if (!isNotification && response) responses.push(response)
    }

    if (responses.length === 0) {
      res.writeHead(202, { 'Mcp-Session-Id': entry.sessionHeaderId })
      res.end()
      return
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Mcp-Session-Id': entry.sessionHeaderId
    })
    res.end(JSON.stringify(isBatch ? responses : responses[0]))
  }

  private async handleRpc(entry: ActiveRunEntry, msg: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    const id = msg.id ?? null
    const params = asRecord(msg.params) ?? {}
    switch (msg.method) {
      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'notifications/progress':
        return null

      case 'initialize': {
        const protocolVersion = negotiateProtocolVersion(params.protocolVersion)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: AGENTDECK_MCP_SERVER_NAME, version: '1.0.0' },
            instructions: entry.binding.getInstructions()
          }
        }
      }

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }

      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: buildToolDefinitions(entry) } }

      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: [] } }

      case 'prompts/list':
        return { jsonrpc: '2.0', id, result: { prompts: [] } }

      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : ''
        if (!name) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } }
        }
        try {
          const outcome = await executeToolCall(entry, name, params.arguments)
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(outcome.payload) }],
              isError: outcome.isError
            }
          }
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  ...(ASYNC_COLLAB_TOOL_NAMES.has(name) ? { accepted: false } : {}),
                  error: err instanceof Error ? err.message : String(err)
                })
              }],
              isError: true
            }
          }
        }
      }

      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
    }
  }
}
