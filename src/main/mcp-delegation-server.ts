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
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  isRelayConclusionStatus,
  type FamilyNoteMutationResult,
  type RelayConclusionInput
} from '../shared/family'
import { AGENT_THINKING_VALUES, THINKING_LEVELS, isThinkingLevel, type AgentThinking, type ThinkingLevel } from '../shared/types'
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
  INNER_COUNCIL_CONTEXT_MAX_CHARS,
  INNER_COUNCIL_MAX_MEMBERS,
  INNER_COUNCIL_MAX_ROUNDS,
  INNER_COUNCIL_MEMBER_NAME_MAX_CHARS,
  INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS,
  INNER_COUNCIL_MIN_MEMBERS,
  INNER_COUNCIL_TOPIC_MAX_CHARS,
  type InnerCouncilMemberInput,
  type InnerCouncilRecord,
  type InnerCouncilRequest
} from '../shared/inner-council'
import type { AgentLike, ConsultCall, ContinueCall, DelegateCall, InvestigateCall, ReviewCall, RoundNote } from './delegate'
import type { TaskExpectation } from './store'
import type { ReviewMergeOutcome } from './auto-merge'
import type { LargeRepoHint } from './git'
import type { HostRoleKind, HostWorkspaceKind } from './prompts/host'

const MAX_BODY_BYTES = 4 * 1024 * 1024
const DEFAULT_PROTOCOL_VERSION = '2025-03-26'
const MAX_REPORT_CHUNK_CHARS = 32_000
const DEFAULT_REPORT_CHUNK_CHARS = 8_000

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
  availableBackends?: string[]
  availableAgentRuntimes?: Array<{ name: string; backend: string; model?: string; role?: string }>
  userRules?: Array<{ id: string; scope: 'global' | 'workspace'; title: string; content: string }>
  largeRepoHint?: LargeRepoHint
}

/** 由 TaskRunner 注入给单个 Run 的 MCP 宿主上下文端口 */
export interface McpRunBinding {
  readonly taskId: string
  readonly runId: string
  /** 当前运行是否仍有效（防旧 Run 迟到调用） */
  isActive(): boolean
  /** 每次合法工具调用续命空闲看门狗 */
  onActivity?(): void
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
    | { ok: true; childId: string; worker: string; status: string; isolatedWorktree: boolean; deduplicated?: boolean }
    | { ok: true; pending: true; worker: string; status: 'preparing'; isolatedWorktree: boolean }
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
  /** 记录领队本轮评估 */
  recordRound(note: RoundNote): void
  /** 校验阶段接力是否允许（防重复阶段或超接力链上限） */
  validateHandoff(call: ContinueCall): { ok: true } | { ok: false; error: string }
  /** 阶段接力通过校验后的即时留痕钩子（供渲染层输出特殊接力卡片） */
  onHandoff?(call: ContinueCall): void
  /** 跨队长咨询登记后的即时留痕钩子（供渲染层输出咨询卡片） */
  onConsult?(call: ConsultCall): void
  /** 只读调查登记后的即时留痕钩子（供渲染层输出调查卡片） */
  onInvestigate?(call: InvestigateCall): void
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
      | { ok: false; error: string; validAgents?: string[]; validBackends?: string[] }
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
  /** 当前是否有活跃执行（idle 期设为 false，拒绝闲置调用但保留常驻会话 Token 供 followUp 重绑） */
  active: boolean
  activeReports: Map<number, McpActiveReportEntry>
  turnReviews: Array<ReviewCall & { childId: string; seq: number }>
  turnRoundNotes: RoundNote[]
  turnConsults: ConsultCall[]
  turnInvestigates: InvestigateCall[]
  turnHandoff: ContinueCall | null
  turnCouncils: string[]
  /** 本回合经 MCP 提交的阶段接力收官申报（回合末由 runner 消费；接力优先时被丢弃） */
  turnRelayConclusion: RelayConclusionInput | null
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
      description: '查询你在 AgentDeck 协作平台中的权威上下文（当前角色、人设、工作区契约、可派队员及专长、剩余委派轮数与本轮可审核单号）。长对话触发自动上下文压缩后可随时调用以重新对齐。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    }
  ]
  if (snap.canReadParentTask === true && entry.binding.readParentTask) tools.push({
    name: AGENTDECK_MCP_TOOLS.readParentTask,
    description: '分页只读查阅上级任务原文，仅供理解上下文；以【子任务指令】为准。',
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
    description: '向用户弹出 AgentDeck 可视化选项栏并立即返回；提交后必须立即结束当前回复，不要继续猜测执行或重复提问，用户选择提交后系统会自动将答案回灌本会话续跑；严禁在无头模式下调用 CLI 原生交互式提问工具（如 AskUserQuestion / request_user_input）。',
    inputSchema: { type: 'object', properties: {
      title: { type: 'string', maxLength: 200 }, description: { type: 'string', maxLength: 2000 },
      questions: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'object', properties: {
        question: { type: 'string', minLength: 1, maxLength: 200 }, options: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', properties: { label: { type: 'string', minLength: 1, maxLength: 200 }, description: { type: 'string', maxLength: 2000 }, recommended: { type: 'boolean' } }, required: ['label'], additionalProperties: false } },
        multiSelect: { type: 'boolean' }, allowCustom: { type: 'boolean' }
      }, required: ['question', 'options'], additionalProperties: false } }
    }, required: ['questions'], additionalProperties: false }
  })

  const roster = entry.binding.teamEvolution ? entry.initialSubordinates : snap.subordinates
  if (snap.roleKind === 'leader' && roster.length > 0) {
    const workerNames = roster.map((s) => s.name)
    const rosterDesc = roster
      .map((s) => `${s.name}（${s.backend}${s.role ? '，' + s.role : ''}${s.sharedWorkspace ? '，只读共享不改文件' : ''}${s.note ? '，' + s.note : ''}）`)
      .join('；')
    const dynamicRoster = !!entry.binding.teamEvolution
    tools.push({
      name: AGENTDECK_MCP_TOOLS.dispatchWorker,
      description: dynamicRoster
        ? `向 AgentDeck 名下队员异步派发独立子任务；适合并行或队员专长分工时优先派单，同回合可多次调用，包括向同一队员派发不同子单。当前初始可派队员：${rosterDesc}（若已通过 agentdeck_clone_worker 等调整编制，最新名单以 agentdeck_context 为准）。当场返回接单结果或拒因；超大仓库建树较慢时会先返回「已受理·建单中」（pending），该单已受理、建单完成后自动入队并照常回灌，切勿当作失败重复派发。本批派单完成后结束回复，系统将在全部子任务终态后回灌；期间若有子单提前失败，失败单会先行回灌供你及时处理（其余子单继续推进），全部子单终态后再统一回灌。`
        : `向 AgentDeck 名下队员异步派发独立子任务（同回合可多次调用实现真并行，也支持对同一队员同回合并行派发多张不同指令的子单；写代码队员各自拥有独立会话与独立隔离 worktree，互不阻塞也不踩文件）。可派队员：${rosterDesc}。当场校验并返回接单结果或具体拒因；超大仓库建树较慢时会先返回「已受理·建单中」（pending），该单已受理、建单完成后自动入队并照常回灌，切勿当作失败重复派发。提交完本批所有派单后请直接结束当前回复，不要轮询等待，系统会在全部子任务结束后自动开启下一轮汇总回灌；期间若有子单提前失败，失败单会先行回灌供你及时处理（其余子单继续推进），全部子单终态后再统一回灌。`,
      inputSchema: {
        type: 'object',
        properties: {
          to: {
            type: 'string',
            ...(dynamicRoster ? {} : { enum: workerNames }),
            description: dynamicRoster
              ? `目标队员名称（当前初始可用：${workerNames.join('、')}；动态派生新分身后可直接填新队员名，或调 agentdeck_context 查询）`
              : `目标队员名称，必须从以下名单中选择：${rosterDesc}`
          },
          prompt: {
            type: 'string',
            description: '给队员的自包含任务指令（目标、约束、验收要点；文件一律写仓库相对路径）。系统不再自动附带你的任务原文，MCP 队员可按需调用 agentdeck_read_parent_task 查阅。'
          },
          background: { type: 'string', description: '可选：队长提炼的精简任务背景（仅供队员理解上下文，与 prompt 分块展示；大多数情况留空即可，重点写在 prompt 中）' },
          reason: {
            type: 'string',
            description: '可选：一句话说明为何派给该队员（展示在任务时间线，便于人理解调度）'
          },
          summary: {
            type: 'boolean',
            description: '可选：预计结果超 2000 字且需要直接读压缩结论时设为 true'
          },
          sparse: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：大仓稀疏检出目录前缀列表（仅目录粒度、不含通配符，如 ["src/main", "docs"]）；拿不准时省略走全量'
          },
          thinking: {
            type: 'string',
            enum: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
            description: '可选：覆盖目标队员本次子任务的思考强度（off/low/medium/high/xhigh/max）'
          }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })

    // submit_review 与 read_report 保持会话内静态暴露（schema 不嵌动态单号），避免跨轮改写前缀破坏 Prompt Cache；
    // 未产生报告前或单号无效时由 executeToolCall 返回明确 isError 说明。
    tools.push({
      name: AGENTDECK_MCP_TOOLS.submitReview,
      description: '对本轮已完成的委派子任务提交审核结论（maker/checker：pass 归档已完成，开启自动合入时立即将子单改动合入当前工作分支；fail 标记受阻不合入）。具体可审核单号见回灌消息或调用 agentdeck_context 查询。',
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

    tools.push({
      name: AGENTDECK_MCP_TOOLS.readReport,
      description: '按单号分页读取队员报告的完整原文（用于结果超过回灌界未内联全文时按需翻阅）。具体可查阅单号见回灌消息或调用 agentdeck_context 查询。',
      inputSchema: {
        type: 'object',
        properties: {
          seq: { type: 'integer', minimum: 1, description: '子单号数字（见回灌消息或 agentdeck_context）' },
          offset: { type: 'integer', minimum: 0, description: '可选：起始字符偏移，默认 0' },
          limit: { type: 'integer', minimum: 200, maximum: MAX_REPORT_CHUNK_CHARS, description: `可选：本次读取字符数，默认 ${DEFAULT_REPORT_CHUNK_CHARS}，上限 ${MAX_REPORT_CHUNK_CHARS}` }
        },
        required: ['seq'],
        additionalProperties: false
      }
    })

    // followup_worker 与 submit_review/read_report 同规：schema 不含动态单号/队员名/id，
    // 跨回合 tools/list 逐字节稳定（保护 Prompt Cache）；目标子单合法性在 tools/call 运行时校验，
    // 拒因附带 followableChildren 列表供当场纠偏。
    tools.push({
      name: AGENTDECK_MCP_TOOLS.followupWorker,
      description: '追问（续聊）一个你自己已派出的既有子单：同单返工、审核 fail 后补改、追问报告细节或只读审码复核——复用原会话与原工作分支线性追加提交，结果照常回灌。仅用于同一子单的延续工作；独立新任务或可并行的新模块必须用 agentdeck_dispatch_worker 派新单（追问会把工作串行化并污染原单上下文）。childTaskId 见回灌报告的 [子单标识] 行或 agentdeck_context 的 followableChildren；是否可追问取决于后端续聊能力与会话存活，被拒时会返回可行动原因。审核 fail 且未翻盘为 pass 的废弃单，集成时自动跳过合入。',
      inputSchema: {
        type: 'object',
        properties: {
          childTaskId: { type: 'string', description: '目标子单任务 id（回灌报告 [子单标识] 行的 childTaskId，或 agentdeck_context.followableChildren）' },
          prompt: { type: 'string', description: '本轮追问指令（在原单上下文上继续：目标、专属约束、验收要点；文件一律写仓库相对路径，不要重做首轮已完成的工作）' },
          reason: { type: 'string', description: '可选：一句话说明追问原因（展示在任务时间线，便于人理解调度）' },
          summary: { type: 'boolean', description: '可选：预计结果超 2000 字且需要直接读压缩结论时设为 true' },
          thinking: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选：覆盖本次追问的思考强度' }
        },
        required: ['childTaskId', 'prompt'],
        additionalProperties: false
      }
    })
  }

  if (snap.roleKind === 'leader') {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.recordRound,
      description: '记录领队本轮执行评估（留痕展示于时间线，不影响流程）：action=本轮有新动作，no_action=结果已齐直接收尾，failed=受阻需部分完成或人工介入。',
      inputSchema: {
        type: 'object',
        properties: {
          outcome: { type: 'string', enum: ['action', 'no_action', 'failed'], description: '本轮评估结果' },
          reason: { type: 'string', description: '一句话说明本轮结果与下一步打算' }
        },
        required: ['outcome', 'reason'],
        additionalProperties: false
      }
    })
  }

  if (snap.canConsult && snap.consultPeers.length > 0) {
    const peerNames = snap.consultPeers.map((p) => p.name)
    const peerDesc = snap.consultPeers.map((p) => `${p.name}（${p.backend}${p.role ? '，' + p.role : ''}）`).join('；')
    tools.push({
      name: AGENTDECK_MCP_TOOLS.consultCaptain,
      description: `向已配置的可咨询专员/队长发起 1v1 只读专项讨论（共享当前工作区查码、只拿设计意见不派活改代码；若对本任务已有咨询需继续追问细节，可传 consultId 续聊；提交后请结束当前回复，系统会在确认后执行并回灌对方意见）。可咨询对象：${peerDesc}。`,
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', enum: peerNames, description: `目标专员/队长名称：${peerDesc}` },
          prompt: { type: 'string', description: '自包含的咨询问题或追问内容（背景 + 需要对方确认的设计细节）' },
          reason: { type: 'string', description: '可选：一句话说明讨论议题（展示在确认条与卡片头部）' },
          consultId: { type: 'string', description: '可选：传入本任务既有咨询 ID（见回灌回复或 agentdeck_context.consult.activeConsults）以复用原会话继续多轮讨论' },
          thinking: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选：覆盖本次咨询思考强度' }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })
  }

  if ((snap.hasInvestigateTool ?? snap.canInvestigate) && snap.subordinates.length > 0) {
    const workerNames = snap.subordinates.map((s) => s.name)
    tools.push({
      name: AGENTDECK_MCP_TOOLS.investigate,
      description: '派发只读调查/代码审查任务给名下队员（共享当前工作区只读检查，不创建 worktree、不修改文件；大仓纯只读审码/核查未提交改动优先用它零建树秒级启动；办公室会话仅在会议发言回合可用，非会议咨询回合调用将被拒绝；提交后结束回复等待结果回灌）。',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', enum: workerNames, description: `目标队员名称：${workerNames.join('、')}` },
          prompt: { type: 'string', description: '需要只读调查的问题与范围' },
          reason: { type: 'string', description: '可选：调查目的' },
          thinking: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选：覆盖本次调查思考强度' }
        },
        required: ['to', 'prompt'],
        additionalProperties: false
      }
    })
  }

  if (snap.canHandoff) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.handoffPhase,
      description: '阶段接力：当前阶段已完成且存在明确后续阶段时，把下一阶段交给同一 Issue 上的新会话。简报 brief 必须自包含；若无后续阶段或需要等用户确认，不要调用此工具。',
      inputSchema: {
        type: 'object',
        properties: {
          start: { type: 'string', enum: ['auto', 'parked'], description: 'auto=下一阶段立即自动启动；parked=停放等待用户手动启动' },
          brief: { type: 'string', description: '自包含的下一阶段简报（阶段目标、计划文档路径、上一阶段成果与 commit、关键文件:行号、约束与验收标准）' },
          thinking: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], description: '可选：为下一阶段指定的思考强度' }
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
      description: '阶段接力收官申报（接力后继棒专用）：完成当前阶段且决定不再接力时，必须调用此工具显式申报整体施工总状态与跨阶段总结，消除「做完即沉默」的歧义。status：all_done=全部施工完成 / paused=暂止待用户确认或补充凭据 / blocked=受阻未完。同回合已调用 agentdeck_handoff_phase 继续接力时不要调用本工具（以接力为准，收官申报会被忽略）。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['all_done', 'paused', 'blocked'], description: '整体施工总状态：all_done=全部完工；paused=暂止待确认；blocked=受阻未完' },
          summary: { type: 'string', description: '跨阶段总交付摘要（一句话到几句话，说明整条接力链最终交付了什么）' },
          completedPhases: { type: 'array', items: { type: 'string' }, description: '可选：已完成阶段清单' },
          remainingPhases: { type: 'array', items: { type: 'string' }, description: '可选：剩余/未完成阶段清单' }
        },
        required: ['status', 'summary'],
        additionalProperties: false
      }
    })
  }

  if (snap.familyNotePermission === 'manage' && entry.binding.familyNotes) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.familyNoteAdd,
      description: '向本 Issue 家族追加一条跨阶段/跨派单共享的临时备注。默认不写，不强制；常规任务细节直接留在汇报正文即可。仅按需锚定分阶段/接力任务已定的完整施工步骤、阶段边界与关键施工细节，或记录跨会话必须共同遵守的临时约定、关键契约与接口发现；严禁写执行流水账。用户锁定的既有条目不可改删。',
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '备注正文（精简、可直接执行/遵守；上限 500 字）' }
        },
        required: ['content'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.familyNoteUpdate,
      description: '更新本 Issue 家族的一条临时备注（仅限非用户锁定条目；锁定条目修改会被拒绝）。',
      inputSchema: {
        type: 'object',
        properties: {
          noteId: { type: 'string', description: '要更新的备注 id（见首条消息的家族临时备注块）' },
          content: { type: 'string', description: '新的备注正文（上限 500 字）' }
        },
        required: ['noteId', 'content'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.familyNoteDelete,
      description: '删除本 Issue 家族的一条临时备注（仅限非用户锁定条目；锁定条目删除会被拒绝）。',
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
      description: '按条目 id 批量读取当前工作区的避坑记忆正文与实时鲜度（fresh/drifted/broken 及变动文件清单）。',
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
      description: '按关键词或分类检索当前工作区的避坑记忆条目（包含正文与实时鲜度）。',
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
        description: `新建或更新工作区避坑记忆。默认不写：常规任务写 0 条，不作为收尾例行动作。命中以下 3 类值得写 1 条，不必过度保守：真实排查出的踩坑/报错/返工（pitfall）；源码推断不出的外部环境、联调或保留原因等硬约束（decision）；用户本次会话明确纠正或强调的偏好（preference）。严禁写架构介绍、模块职责、源码一眼可见的常规事实或改动流水；context 仅用户维护。单次最多新建 ${WORKSPACE_MEMORY_MAX_CREATES_PER_RUN} 条，同类优先传旧 id 更新；用户 pinned 条目不可覆盖。`,
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '可选：更新既有条目时填原 id；新建时可省略由系统生成 slug，或指定小写字母/数字/._- 组成的稳定 id' },
            category: { type: 'string', enum: [...AGENT_WRITABLE_MEMORY_CATEGORIES], description: '分类：pitfall=真实踩坑；decision=源码推断不出的硬约束；preference=用户明确纠正或强调的偏好；context 仅用户维护' },
            title: { type: 'string', description: `一句话索引标题（不超过 ${WORKSPACE_MEMORY_MAX_TITLE_CHARS} 字）` },
            content: { type: 'string', description: `精简正文（上限 ${WORKSPACE_MEMORY_MAX_CONTENT_CHARS} 字）：直写触发条件、根因/约束与正确做法，不写背景小作文` },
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
        description: '删除当前工作区中已作废或确认过时的记忆条目（用户 pinned 条目不可删除）。',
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
      description: '查询名下队员的近期审核通过率与退回评语（支持按当前工作区或全部工作区过滤），辅助选人与调优决策。',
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
      description: `从你名下现有队员（如通用原型）Copy 派生一个专职分身（继承其 backend/model/预设，派生后同回合即可直接派单）。通用原型不可直接修改，请通过派生创建你的专用队员。`,
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '源队员名称或 id（必须在你的可驱使名单里）' },
          name: { type: 'string', description: `新专职队员名称（不超过 ${EVOLUTION_NAME_MAX_CHARS} 字）` },
          role: { type: 'string', description: `可选：定位头衔（不超过 ${EVOLUTION_ROLE_MAX_CHARS} 字，如 测试专家 / 前端重构）` },
          systemPrompt: { type: 'string', description: `新队员的专属人设、工作规范与约束（不超过 ${EVOLUTION_PROMPT_MAX_CHARS} 字）` },
          note: { type: 'string', description: `可选：给领队自己看的用人备注（不超过 ${EVOLUTION_NOTE_MAX_CHARS} 字）` },
          scope: { type: 'string', enum: ['global', 'workspace'], description: 'global=全局专职（所有项目可用）；workspace=仅当前工作区专属' },
          sharedWorkspace: { type: 'boolean', description: '可选：true 表示只读共享协作，不建隔离 worktree' },
          thinking: { type: 'string', enum: [...AGENT_THINKING_VALUES], description: '可选：默认思考强度（off/low/medium/high/max/auto）' },
          reason: { type: 'string', description: '可选：一句话说明为何派生此专职队员（用于时间线留痕）' }
        },
        required: ['from', 'name', 'systemPrompt', 'scope'],
        additionalProperties: false
      }
    })
    tools.push({
      name: AGENTDECK_MCP_TOOLS.tuneWorker,
      description: '迭代调优自己名下未锁定的派生队员（改前自动存历史快照可回滚）。通用原型队员受保护不可改。',
      inputSchema: {
        type: 'object',
        properties: {
          worker: { type: 'string', description: '要调优的派生队员名称或 id' },
          name: { type: 'string', description: '可选：新名称' },
          role: { type: 'string', description: '可选：新定位头衔' },
          systemPrompt: { type: 'string', description: '可选：修订后的系统提示词' },
          note: { type: 'string', description: '可选：修订后的备注' },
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
      description: '退役（删除）自己名下不再需要且未锁定的派生分身以腾出名额；若删掉的是某通用原型的最后一个全局替代者，该通用原型将自动恢复启用。',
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
      description: '在本队名下停用（弃用）或恢复某个通用原型队员。停用限制：必须已拥有至少 1 个基于它派生的全局专职队员（scope="global"），仅工作区专属临时分身不可停用通用原型。',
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

  if ((snap.roleKind === 'leader' || snap.roleKind === 'solo') && snap.canConveneCouncil && entry.binding.innerCouncil) {
    tools.push({
      name: AGENTDECK_MCP_TOOLS.conveneCouncil,
      description: '召集一次公开透明、仅只读讨论的「脑内会议」（Inner Council）：适合高不确定性方案选型、并发/架构隐患研判或红队挑刺（常规确定改动请直接执行，避免空烧多会话成本）。由你现场组建 1–4 位正交视角成员并撰写各自提示词（可继承自身模型，或指定 backend / from 借用 Agent 模型）；参会者会在全新独立只读会话运行、看不到你的上下文与任务原文，故 topic/context 必须自包含关键约束与文件路径。召集回合请勿同时调用 agentdeck_dispatch_worker，提交后直接结束当前回复等待纪要回灌。可用 backend、Agent 与剩余次数可通过 agentdeck_context 查询。',
      inputSchema: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            description: `脑内会议的核心议题与待决问题（不超过 ${INNER_COUNCIL_TOPIC_MAX_CHARS} 字）`
          },
          context: {
            type: 'string',
            description: `可选：供全员研判的背景材料、约束与关键文件路径（不超过 ${INNER_COUNCIL_CONTEXT_MAX_CHARS} 字）`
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
            maxItems: INNER_COUNCIL_MAX_MEMBERS,
            description: `参会成员列表（${INNER_COUNCIL_MIN_MEMBERS}–${INNER_COUNCIL_MAX_MEMBERS} 位）；每位成员的 name 不可重复`,
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: `会内角色名称（不超过 ${INNER_COUNCIL_MEMBER_NAME_MAX_CHARS} 字，如「严格红队」「架构审查」）` },
                prompt: { type: 'string', description: `你为该成员设计的专属提示词（角色立场、审视维度、挑刺重点；不超过 ${INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS} 字）` },
                from: { type: 'string', description: '可选：借用团队里某个 Agent 的 backend/model/preset（传名称或 id）；只借模型配置，不继承其人设与派单权' },
                backend: { type: 'string', description: '可选：直接指定执行后端 id（如 claude / codex / zcode / agy）' },
                thinking: { type: 'string', enum: [...THINKING_LEVELS], description: '可选：覆盖思考强度（off/low/medium/high/xhigh/max）' }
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

async function executeToolCall(entry: ActiveRunEntry, name: string, rawArgs: unknown): Promise<McpToolCallOutcome> {
  if (!entry.active || !entry.binding.isActive()) {
    return { isError: true, payload: { ok: false, error: '当前任务运行已结束或未在执行中，不再受理操作。' } }
  }
  entry.binding.onActivity?.()
  const args = asRecord(rawArgs) ?? {}
  const snap = entry.binding.getContextSnapshot()

  switch (name) {
    case AGENTDECK_MCP_TOOLS.askUser: {
      if (!snap.canAskUser || !entry.binding.askUser) return { isError: true, payload: { ok: false, error: '当前任务不能向用户提问' } }
      try {
        const result = entry.binding.askUser(normalizeUserQuestionRequest(rawArgs))
        if (!result.ok) return { isError: true, payload: result }
        return { isError: false, payload: { ok: true, questionId: result.questionId, status: 'waiting_user', nextStep: '选项栏已推送给用户展示。请立即结束本回合回复（不要继续猜测执行或重复提问），用户提交选择后系统会自动将答案回灌到本会话继续执行。' } }
      } catch (error) { return { isError: true, payload: { ok: false, error: error instanceof Error ? error.message : String(error) } } }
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
          workspace: { kind: snap.workspaceKind, workdir: snap.workdir },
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
              note: s.note ?? ''
            })),
            consultPeers: snap.consultPeers.map((p) => ({
              name: p.name,
              backend: p.backend,
              role: p.role ?? ''
            })),
            ...(snap.followableChildren?.length ? { followableChildren: snap.followableChildren } : {})
          } : null,
          activeReports: [...entry.activeReports.values()].map((r) => ({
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
          canHandoff: snap.canHandoff,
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
              availableBackends: snap.availableBackends ?? [],
              availableAgentRuntimes: snap.availableAgentRuntimes ?? []
            }
          } : {})
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.dispatchWorker: {
      if (snap.roleKind !== 'leader' || snap.subordinates.length === 0) {
        return { isError: true, payload: { accepted: false, error: '当前任务角色没有可驱使的队员，不能派发子任务。' } }
      }
      if (snap.spawnsSuspended || snap.remainingRounds <= 0) {
        return { isError: true, payload: { accepted: false, error: '当前委派轮数预算已耗尽或已进入收尾阶段，不再受理新派单；请直接完成或输出最终总结。' } }
      }
      const to = typeof args.to === 'string' ? args.to.trim() : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!to || !prompt) {
        return {
          isError: true,
          payload: {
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
      const call: DelegateCall = {
        to,
        prompt,
        ...(typeof args.background === 'string' && args.background.trim() ? { background: args.background.trim() } : {}),
        ...(reason ? { reason } : {}),
        ...(summary ? { summary: true } : {}),
        ...(sparse !== undefined ? { sparse } : {}),
        ...(thinking ? { thinking } : {}),
        ...(invalidThinking ? { invalidThinking } : {})
      }
      const res = await entry.binding.dispatchWorker(call)
      if (!res.ok) {
        return {
          isError: true,
          payload: {
            accepted: false,
            error: res.error,
            validWorkers: snap.subordinates.map((s) => ({ name: s.name, backend: s.backend, role: s.role ?? '', sharedWorkspace: !!s.sharedWorkspace })),
            hint: '本单未建单（队员未收到任何指令）。请按错误原因在本回合直接改派、调整参数或自行处理。'
          }
        }
      }
      if (res.ok && 'pending' in res) {
        // 建单仍在后台进行（大仓冷建树数分钟）：先回受理，绝不让工具调用挂到撞客户端超时——
        // 否则领队拿到超时报错后误判失败收场，子单建出来时因领队已不归属而被撤销
        return {
          isError: false,
          payload: {
            accepted: true,
            pending: true,
            worker: res.worker,
            status: res.status,
            isolatedWorktree: res.isolatedWorktree,
            nextStep: '本单已受理，正在后台建立隔离工作树并建单（大仓冷建树可能需要数分钟）；建单完成后自动入队执行，结果照常回灌。不要重复派发这一单，也不要轮询等待；请继续提交本批其余派单（如有），本批全部派完后请直接结束当前回复。'
          }
        }
      }
      return {
        isError: false,
        payload: {
          accepted: true,
          ...(res.deduplicated ? { deduplicated: true } : {}),
          childTaskId: res.childId,
          worker: res.worker,
          status: res.status,
          isolatedWorktree: res.isolatedWorktree,
          nextStep: res.deduplicated
            ? '完全相同的派单已在队列中，未重复建单。请继续提交其余新派单或结束当前回复等待回灌。'
            : '已异步派单并在后台执行。请继续提交本批其余派单（如有）；本批全部派完后请直接结束当前回复，不要轮询等待，AgentDeck 会在全部子任务结束后自动开启下一轮汇总回灌结果。期间若有子单提前失败，失败单会先行回灌供你及时处理（其余子单继续推进，全部结束后统一回灌）。'
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.followupWorker: {
      if (snap.roleKind !== 'leader' || !entry.binding.followupWorker) {
        return { isError: true, payload: { accepted: false, error: '只有领队任务可追问既有子单。' } }
      }
      if (snap.spawnsSuspended || snap.remainingRounds <= 0) {
        return { isError: true, payload: { accepted: false, error: '当前委派轮数预算已耗尽或已进入收尾阶段，不再受理追问；请直接完成或输出最终总结。' } }
      }
      const childTaskId = typeof args.childTaskId === 'string' ? args.childTaskId.trim() : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!childTaskId || !prompt) {
        return {
          isError: true,
          payload: {
            accepted: false,
            error: '参数缺失：childTaskId 与 prompt 均必须为非空字符串。',
            ...(snap.followableChildren?.length ? { followableChildren: snap.followableChildren } : {})
          }
        }
      }
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
      const summary = args.summary === true
      const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
      const res = await entry.binding.followupWorker({
        childTaskId,
        prompt,
        ...(reason ? { reason } : {}),
        ...(summary ? { summary: true } : {}),
        ...(thinking ? { thinking } : {}),
        ...(invalidThinking ? { invalidThinking } : {})
      })
      if (!res.ok) {
        return {
          isError: true,
          payload: {
            accepted: false,
            error: res.error,
            ...(snap.followableChildren?.length ? { followableChildren: snap.followableChildren } : {}),
            hint: '本条追问未受理（原单会话未动）。请按错误原因改用正确的 childTaskId、改派新单或自行处理。'
          }
        }
      }
      if ('pending' in res) {
        return {
          isError: false,
          payload: {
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
      const target = Number.isInteger(seq) ? entry.activeReports.get(seq) : undefined
      if (!target || !target.reviewable) {
        const available = [...entry.activeReports.values()].filter((r) => r.reviewable).map((r) => ({ seq: r.seq, worker: r.worker, title: r.title }))
        return { isError: true, payload: { ok: false, error: `单号 #${Number.isFinite(seq) ? seq : String(args.seq ?? '')} 不可审核或不存在。`, reviewableReports: available } }
      }
      if (!verdict) {
        return { isError: true, payload: { ok: false, error: 'verdict 必须为 "pass" 或 "fail"。' } }
      }
      if (target.expected && entry.binding.matchesChildVersion && !entry.binding.matchesChildVersion(target.childId, target.expected)) {
        return { isError: true, payload: { ok: false, error: `单号 #${seq} 在报告发出后已进入新运行，旧版报告已失效，禁止把基于旧报告的审核结论写入新版子单。` } }
      }
      const res = await entry.binding.submitReview({ childId: target.childId, seq, verdict, note, ...(target.expected ? { expected: target.expected } : {}) })
      if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
      entry.turnReviews = entry.turnReviews.filter((r) => r.childId !== target.childId)
      entry.turnReviews.push({ of: `#${seq}`, seq, childId: target.childId, verdict, ...(note ? { note } : {}) })
      const highFailureHint = verdict === 'fail' && res.workerReview?.highFailureAlert
        ? `队员「${target.worker}」近期退回率偏高（总计 ${res.workerReview.total} 单，退回 ${res.workerReview.failed} 单）：可调用 agentdeck_worker_reviews 查看历史退回明细，并考虑用 agentdeck_clone_worker / agentdeck_tune_worker 专职化或调优该队员。`
        : undefined
      const mergeHint = verdict === 'pass' && res.merge
        ? res.merge.status === 'fallback_conflict'
          ? `该子单与 ${res.merge.targetBranch ?? '当前分支'} 存在合并冲突，目标分支保持干净未受影响，子单分支 ${res.merge.sourceBranch ?? ''} 已保留。建议调用 agentdeck_followup_worker 让队员基于最新 ${res.merge.targetBranch ?? '当前分支'} 解决冲突后重新提交审核。`
          : res.merge.status === 'fallback_dirty'
            ? `当前工作区（${res.merge.targetBranch ?? '当前分支'}）有未提交改动，已安全降级合入集成分支 ${res.merge.fallbackBranch ?? ''}（未改动主工作区）；提交或清理工作区后系统收尾或用户可一键合入。`
            : res.merge.status === 'merged'
              ? `改动已即时合入 ${res.merge.targetBranch ?? '当前分支'}，你现在可直接在当前工作区验证或基于最新代码继续派发下一轮子单。`
              : undefined
        : undefined
      const hint = highFailureHint ?? mergeHint
      return {
        isError: false,
        payload: {
          ok: true,
          seq,
          childId: target.childId,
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
      const seq = typeof args.seq === 'number' && Number.isInteger(args.seq) ? args.seq : Number.NaN
      const target = Number.isInteger(seq) ? entry.activeReports.get(seq) : undefined
      if (!target) {
        const available = [...entry.activeReports.values()].map((r) => ({ seq: r.seq, worker: r.worker, status: r.status }))
        return { isError: true, payload: { ok: false, error: `未找到单号 #${Number.isFinite(seq) ? seq : String(args.seq ?? '')} 的报告。`, availableReports: available } }
      }
      if (target.expected && entry.binding.matchesChildVersion && !entry.binding.matchesChildVersion(target.childId, target.expected)) {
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
          childId: target.childId,
          worker: target.worker,
          status: target.status,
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
      const note: RoundNote = { outcome, reason }
      entry.turnRoundNotes.push(note)
      entry.binding.recordRound(note)
      return { isError: false, payload: { ok: true, outcome, reason } }
    }

    case AGENTDECK_MCP_TOOLS.consultCaptain: {
      if (!snap.canConsult || snap.consultPeers.length === 0) {
        return { isError: true, payload: { accepted: false, error: '当前会话不允许发起跨队长咨询，或团队中没有其他可咨询队长。' } }
      }
      const to = typeof args.to === 'string' ? args.to.trim() : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!to || !prompt) {
        return { isError: true, payload: { accepted: false, error: 'to 与 prompt 均必须为非空字符串。' } }
      }
      const peer = snap.consultPeers.find((p) => p.name.toLowerCase() === to.toLowerCase() || p.backend.toLowerCase() === to.toLowerCase())
      if (!peer) {
        return {
          isError: true,
          payload: {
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
      const duplicate = entry.turnConsults.some((c) => `${c.to}\n${c.consultId ?? ''}\n${c.prompt}` === key)
      if (!duplicate) {
        const call: ConsultCall = {
          to: peer.name,
          prompt,
          ...(reason ? { reason } : {}),
          ...(consultId ? { consultId } : {}),
          ...(thinking ? { thinking } : {})
        }
        entry.turnConsults.push(call)
        entry.binding.onConsult?.(call)
      }
      return {
        isError: false,
        payload: {
          accepted: true,
          ...(duplicate ? { deduplicated: true } : {}),
          to: peer.name,
          ...(consultId ? { consultId } : {}),
          nextStep: '咨询请求已登记。请结束当前回复，AgentDeck 会在确认后拉起专员只读讨论并在下一回合回灌对方意见。'
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.investigate: {
      if (!snap.canInvestigate || snap.subordinates.length === 0) {
        return { isError: true, payload: { accepted: false, error: '当前回合不允许发起只读调查，或名下无可用队员。' } }
      }
      const to = typeof args.to === 'string' ? args.to.trim() : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!to || !prompt) {
        return { isError: true, payload: { accepted: false, error: 'to 与 prompt 均必须为非空字符串。' } }
      }
      const worker = snap.subordinates.find((s) => s.name.toLowerCase() === to.toLowerCase() || s.backend.toLowerCase() === to.toLowerCase())
      if (!worker) {
        return {
          isError: true,
          payload: {
            accepted: false,
            error: `"${to}" 不在你的队员名单里。`,
            validWorkers: snap.subordinates.map((s) => ({ name: s.name, backend: s.backend }))
          }
        }
      }
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
      const { thinking, invalidThinking } = parseThinkingArg(args.thinking)
      const key = `${worker.name}\n${prompt}`
      const duplicate = entry.turnInvestigates.some((c) => `${c.to}\n${c.prompt}` === key)
      if (!duplicate) {
        const call: InvestigateCall = {
          to: worker.name,
          prompt,
          ...(reason ? { reason } : {}),
          ...(thinking ? { thinking } : {}),
          ...(invalidThinking ? { invalidThinking } : {})
        }
        entry.turnInvestigates.push(call)
        entry.binding.onInvestigate?.(call)
      }
      return {
        isError: false,
        payload: {
          accepted: true,
          ...(duplicate ? { deduplicated: true } : {}),
          to: worker.name,
          nextStep: '只读调查已登记。请结束当前回复，AgentDeck 会在调查完成后把结果回灌给你。'
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.handoffPhase: {
      if (!snap.canHandoff) {
        return { isError: true, payload: { accepted: false, error: '当前任务不支持阶段接力（子任务、办公室会话或无关联 Issue）。' } }
      }
      const start = args.start === 'auto' || args.start === 'parked' ? args.start : null
      const brief = typeof args.brief === 'string' ? args.brief.trim() : ''
      if (!start || !brief) {
        return { isError: true, payload: { accepted: false, error: 'start（"auto" 或 "parked"）与非空 brief 必填。' } }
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
        return { isError: true, payload: { accepted: false, error: check.error } }
      }
      entry.turnHandoff = call
      entry.binding.onHandoff?.(call)
      return {
        isError: false,
        payload: {
          accepted: true,
          start,
          note: start === 'auto'
            ? '阶段接力已登记（auto）：本回合结束后将自动创建并启动下一阶段新会话，请直接收尾当前回复。'
            : '阶段接力已登记（parked）：本回合结束后将停放下一阶段等待用户手动启动，请在回复中说明停在当前阶段。'
        }
      }
    }

    case AGENTDECK_MCP_TOOLS.concludeRelay: {
      // 执行分支二次强校验（tools/list 动态裁剪之外的第二道闸）
      if (snap.canConcludeRelay !== true) {
        return { isError: true, payload: { accepted: false, error: '只有阶段接力的后继棒可以申报收官（首棒、委派子单与会议会话不适用）；若全部完工请直接正常收尾。' } }
      }
      const status = typeof args.status === 'string' ? args.status.trim().toLowerCase() : ''
      const summary = typeof args.summary === 'string' ? args.summary.trim() : ''
      if (!isRelayConclusionStatus(status)) {
        return { isError: true, payload: { accepted: false, error: 'status 必须为 "all_done"、"paused" 或 "blocked"。' } }
      }
      if (!summary) {
        return { isError: true, payload: { accepted: false, error: 'summary（跨阶段总交付摘要）必须为非空字符串。' } }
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
      entry.turnRelayConclusion = conclusion
      entry.binding.onConcludeRelay?.(conclusion)
      return {
        isError: false,
        payload: {
          accepted: true,
          status,
          note: status === 'all_done'
            ? '收官申报已登记（全部施工完成）。请直接结束本回合回复，不要再调用 agentdeck_handoff_phase（接力优先于收官，同回合接力会使本申报被忽略）。'
            : status === 'paused'
              ? '收官申报已登记（暂止待确认）。请在回复里写清你在等什么，然后直接结束本回合回复；不要再调用 agentdeck_handoff_phase。'
              : '收官申报已登记（受阻未完）。请在回复里写清受阻点与已尝试的规避，然后直接结束本回合回复；不要再调用 agentdeck_handoff_phase。'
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
        return { isError: true, payload: { ok: false, code: res.code, error: res.error ?? '写入家族临时备注失败。' } }
      }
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
        return { isError: true, payload: { ok: false, code: res.code, error: res.error ?? '更新家族临时备注失败。' } }
      }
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
      if ((snap.roleKind !== 'leader' && snap.roleKind !== 'solo') || !snap.canConveneCouncil || !entry.binding.innerCouncil) {
        return { isError: true, payload: { accepted: false, error: '当前任务角色未启用脑内会议通道（子任务、办公室会话与参会成员不可再发起会议）。' } }
      }
      const topic = typeof args.topic === 'string' ? args.topic.trim() : ''
      if (!topic) {
        return { isError: true, payload: { accepted: false, error: 'topic（会议议题）必须为非空字符串。' } }
      }
      if (!Array.isArray(args.members) || args.members.length === 0) {
        return { isError: true, payload: { accepted: false, error: 'members（参会成员列表）必须为非空数组（1–4 位）。' } }
      }
      const members: InnerCouncilMemberInput[] = []
      for (let i = 0; i < args.members.length; i++) {
        const raw = asRecord(args.members[i])
        if (!raw) {
          return { isError: true, payload: { accepted: false, error: `members[${i}] 必须是对象。` } }
        }
        const mName = typeof raw.name === 'string' ? raw.name.trim() : ''
        const mPrompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : ''
        if (!mName || !mPrompt) {
          return { isError: true, payload: { accepted: false, error: `members[${i}] 的 name 与 prompt 均必须为非空字符串。` } }
        }
        let mThinking: ThinkingLevel | undefined
        if (raw.thinking !== undefined) {
          const parsed = parseThinkingArg(raw.thinking)
          if (!parsed.thinking) {
            return { isError: true, payload: { accepted: false, error: `成员「${mName}」的 thinking 无效：${parsed.invalidThinking ?? String(raw.thinking)}` } }
          }
          mThinking = parsed.thinking
        }
        members.push({
          name: mName,
          prompt: mPrompt,
          ...(typeof raw.from === 'string' && raw.from.trim() ? { from: raw.from.trim() } : {}),
          ...(typeof raw.backend === 'string' && raw.backend.trim() ? { backend: raw.backend.trim() } : {}),
          ...(mThinking ? { thinking: mThinking } : {})
        })
      }
      if (args.rounds !== undefined && (typeof args.rounds !== 'number' || !Number.isInteger(args.rounds) || args.rounds < 1 || args.rounds > INNER_COUNCIL_MAX_ROUNDS)) {
        return { isError: true, payload: { accepted: false, error: `rounds 必须为 1 或 ${INNER_COUNCIL_MAX_ROUNDS}。` } }
      }
      const req: InnerCouncilRequest = {
        topic,
        ...(typeof args.context === 'string' && args.context.trim() ? { context: args.context.trim() } : {}),
        ...(typeof args.rounds === 'number' ? { rounds: args.rounds } : {}),
        members
      }
      const res = await entry.binding.innerCouncil.convene(req)
      if (!res.ok) {
        return {
          isError: true,
          payload: {
            accepted: false,
            error: res.error,
            ...(res.validAgents ? { validAgents: res.validAgents } : {}),
            ...(res.validBackends ? { validBackends: res.validBackends } : {})
          }
        }
      }
      entry.turnCouncils.push(res.council.id)
      return {
        isError: false,
        payload: {
          accepted: true,
          councilId: res.council.id,
          topic: res.council.topic,
          plannedRounds: res.council.plannedRounds,
          members: res.council.members.map((m) => ({
            id: m.id,
            name: m.name,
            backend: m.backend,
            ...(m.model ? { model: m.model } : {}),
            ...(m.sourceAgentName ? { sourceAgentName: m.sourceAgentName } : {}),
            taskId: m.taskId
          })),
          nextStep: '脑内会议已建立并开始并发只读研判。请勿在本回合同时调用 agentdeck_dispatch_worker 派单，也不要轮询等待；请直接结束当前回复，系统会在全部讨论轮次完成后自动把会诊纪要回灌给你。'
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
    const entry: ActiveRunEntry = {
      taskId: binding.taskId,
      token,
      tokenDigest: sha256(token),
      sessionHeaderId: `ad_${randomBytes(12).toString('hex')}`,
      binding,
      initialSubordinates: binding.getContextSnapshot().subordinates.map((worker) => ({ ...worker })),
      active: true,
      activeReports: new Map(),
      turnReviews: [],
      turnRoundNotes: [],
      turnConsults: [],
      turnInvestigates: [],
      turnHandoff: null,
      turnCouncils: [],
      turnRelayConclusion: null
    }
    this.runsByToken.set(token, entry)
    this.tokenByTaskId.set(binding.taskId, token)
    return { serverName: AGENTDECK_MCP_SERVER_NAME, url, token, toolNames: buildToolDefinitions(entry).map((t) => t.name) }
  }

  /**
   * 复用既有常驻会话 Token 并重绑新 Run（如 zcode 常驻连接上的 followUp）：
   * 保持原 Bearer Token 不变，清空上回合残留台账并激活新 Run 归属；若尚无登记则自动新注册。
   */
  async rebindOrRegisterRun(binding: McpRunBinding): Promise<{ serverName: typeof AGENTDECK_MCP_SERVER_NAME; url: string; token: string; toolNames: string[] }> {
    const existingToken = this.tokenByTaskId.get(binding.taskId)
    const existing = existingToken ? this.runsByToken.get(existingToken) : undefined
    if (existing && this.baseUrl) {
      existing.binding = binding
      existing.active = true
      existing.turnReviews = []
      existing.turnRoundNotes = []
      existing.turnConsults = []
      existing.turnInvestigates = []
      existing.turnHandoff = null
      existing.turnCouncils = []
      existing.turnRelayConclusion = null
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

  /** 设置本轮可供审核与全文翻阅的子单报告表（在回灌领队之前更新） */
  setActiveReports(taskId: string, runId: string | undefined, reports: McpActiveReportEntry[]): void {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return
    entry.activeReports = new Map(reports.map((report) => [report.seq, report]))
  }

  /** 取出并清空本回合经 MCP 收集的动作台账 */
  drainTurnActions(taskId: string, runId?: string): McpTurnActionSnapshot {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return { reviews: [], roundNotes: [], consults: [], investigates: [], handoff: null }
    const snapshot: McpTurnActionSnapshot = {
      reviews: [...entry.turnReviews],
      roundNotes: [...entry.turnRoundNotes],
      consults: [...entry.turnConsults],
      investigates: [...entry.turnInvestigates],
      handoff: entry.turnHandoff
    }
    entry.turnReviews = []
    entry.turnRoundNotes = []
    entry.turnConsults = []
    entry.turnInvestigates = []
    entry.turnHandoff = null
    entry.turnRelayConclusion = null
    return snapshot
  }

  /** 只取出并清空本回合的阶段接力收官申报（接力优先：同回合 handoff 生效时调用方应丢弃返回值） */
  drainRelayConclusion(taskId: string, runId?: string): RelayConclusionInput | null {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return null
    const out = entry.turnRelayConclusion
    entry.turnRelayConclusion = null
    return out
  }

  /** 只取出并清空本回合审核与评估台账（委派循环每轮使用，不提前清掉 consult/investigate/handoff） */
  drainRoundFeedbackActions(taskId: string, runId?: string): { reviews: Array<ReviewCall & { childId: string; seq: number }>; roundNotes: RoundNote[] } {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return { reviews: [], roundNotes: [] }
    const reviews = [...entry.turnReviews]
    const roundNotes = [...entry.turnRoundNotes]
    entry.turnReviews = []
    entry.turnRoundNotes = []
    return { reviews, roundNotes }
  }

  /** 只取出并清空本回合咨询请求 */
  drainConsults(taskId: string, runId?: string): ConsultCall[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    const out = [...entry.turnConsults]
    entry.turnConsults = []
    return out
  }

  /** 只取出并清空本回合只读调查请求 */
  drainInvestigates(taskId: string, runId?: string): InvestigateCall[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    const out = [...entry.turnInvestigates]
    entry.turnInvestigates = []
    return out
  }

  /** 只取出并清空本回合阶段接力请求 */
  drainHandoff(taskId: string, runId?: string): ContinueCall | null {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return null
    const out = entry.turnHandoff
    entry.turnHandoff = null
    return out
  }

  /** 只取出并清空本回合发起的脑内会议 ID 列表 */
  drainCouncils(taskId: string, runId?: string): string[] {
    const entry = this.getEntry(taskId, runId)
    if (!entry) return []
    const out = [...entry.turnCouncils]
    entry.turnCouncils = []
    return out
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
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) }],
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
