import type { MeetingRoom, MeetingTurnRoom } from './meeting-room'

export const MEETING_FLOW_VERSION = 2 as const
export const MEETING_FOCUS_MAX_CHARS = 500

export type MeetingStatus = 'draft' | 'active' | 'waiting_user' | 'concluded' | 'cancelled' | 'failed'
export type MeetingActor = 'host' | 'user'
export type MeetingStage = 'opening' | 'triage' | 'rebuttal' | 'verdict'
// 旧值保留，仅供历史记录可读
export type MeetingRole = 'host' | 'member' | 'reporter' | 'critic' | 'designer'
export type MeetingTurnPhase = MeetingStage | 'report' | 'challenge' | 'defense' | 'synthesis'
  // v3：开场提问 / 确认审什么 / 第一轮 / 轮流聊 / 看一遍
  | 'question' | 'scope' | 'first' | 'lap' | 'final'
export type MeetingStopReason =
  | 'converged'
  | 'no_progress'
  | 'budget'
  | 'failed'
  | 'user_ruling'
  | 'needs_decision'
  | 'user_pause'
  | 'insufficient_speeches'

export interface MeetingParticipant {
  agentId: string
  role: MeetingRole
  /** 用户给这位成员写的关注点，最长 500 字 */
  focus?: string
  officeTaskId?: string
  sessionTaskId?: string
}

export interface MeetingRuling {
  choice: 'recommendation' | 'position' | 'custom'
  /** choice='position' 时必填，必须在 positions 内 */
  agentId?: string
  /** 宿主写入最终生效的文字；custom 时来自用户 */
  text: string
  at: number
}

export interface MeetingDispute {
  /** 宿主分配 D1、D2…，整场稳定 */
  id: string
  question: string
  positions: Array<{ agentId: string; stance: string; evidence?: string }>
  /** 主持人建议，不是裁决 */
  recommendation?: string
  /** 不决定的后果 */
  consequence?: string
  /** 是否需要主席拍板：取决于用户偏好、风险承受或外部事实，成员达成一致也替代不了 */
  needsChair?: boolean
  status: 'open' | 'resolved' | 'ruled'
  responses?: Array<{ agentId: string; verdict: 'accept' | 'hold'; reason: string; turnId?: string }>
  ruling?: MeetingRuling
}

export interface MeetingChairResponse {
  turnId: string
  verdict: 'adopted' | 'declined' | 'noted' | 'unanswered'
  reason: string
}

export interface MeetingUsageSummary {
  totalTokens: number
  costUsd: number
  /** 任一成员没上报即 false，界面显示「至少」 */
  tokensReported: boolean
  costReported: boolean
}

export interface MeetingObjection {
  id: string
  text: string
  ref: string
  raisedBy: string
  targetAgentId?: string
  priority: 'high' | 'normal'
  resolved: boolean
  resolution?: string
  sourceTurnId?: string
  replyTurnId?: string
  reviewTurnId?: string
  reviewVersion?: number
}

export interface MeetingActionItem {
  title: string
  ownerAgentId: string
  acceptance: string[]
  approval: 'pending' | 'approved' | 'rejected'
  taskId?: string
}

export interface MeetingConfirmation {
  agentId: string
  turnId: string
  minutesVersion: string
  contextVersion: number
  chairTurnIds: string[]
  verdict: 'agree' | 'disagree' | 'abstain' | 'invalid'
}

export interface MeetingBlockingResolution {
  id: string
  agentId: string
  text: string
  coveredBy: 'consensus' | 'dispute'
  ref: string
  confirmation?: 'accepted' | 'held' | 'self'
}

export interface MeetingMinutes {
  round: number
  summary?: string
  headline?: string
  outcome?: 'consensus' | 'user_ruling' | 'unresolved'
  decisions: string[]
  objections: MeetingObjection[]
  disputes?: MeetingDispute[]
  blocking?: MeetingBlockingResolution[]
  suggestions?: string[]
  actionItems: MeetingActionItem[]
  openQuestions: string[]
  chairResponses?: MeetingChairResponse[]
  absentees?: Array<{ agentId: string; reason: string }>
  provenance: 'consensus:advisory'
  version?: string
  confirmations?: MeetingConfirmation[]
}

export type MeetingTurnStatus = 'pending' | 'speaking' | 'done' | 'failed' | 'skipped' | 'cancelled'
/** purpose 区分发言性质：speech 正式发言、review 质疑/复核、confirmation 确认、minutes 纪要、chair 用户插话（保留为事实记录） */
export type MeetingTurnPurpose = 'speech' | 'review' | 'confirmation' | 'minutes' | 'chair'

/** 发言时的姓名/角色/平台快照：此后改名或卸载平台不抹掉旧发言者归属 */
export interface MeetingSpeakerSnapshot {
  name: string
  role: string
  platform: string
}

/** Issue 评论镜像状态：镜像失败可重试，不影响权威发言读取 */
export interface MeetingTurnMirror {
  state: 'pending' | 'published' | 'failed' | 'skipped'
  attempts?: number
  lastError?: string
  commentId?: string
}

export interface MeetingTurnDeliveryCompression {
  source: string
  originalLength: number
  keptLength: number
}

/** 投递元数据与正文独立持久化：保留完整来源ID和压缩账本，不进入整体索引或状态广播 */
export interface MeetingTurnDelivery {
  publicVersion?: number
  sourceTurnIds?: string[]
  chairTurnIds?: string[]
  /** 投递给模型的短标签（如「插话1」）到真实 chair turnId 的映射 */
  chairLabels?: Record<string, string>
  compression?: MeetingTurnDeliveryCompression
  compressions?: MeetingTurnDeliveryCompression[]
  protectedTurnIds?: string[]
  omittedTurnIds?: string[]
  /** 接收并完成本轮投递的底层 provider sessionId（用于判断同会话增量上下文边界） */
  providerSessionId?: string
  attempts?: Array<{ taskId: string; runId: string; turnId: string; dispatchedAt: number }>
}

export interface MeetingTurn {
  id: string
  meetingId: string
  round: number
  phase: MeetingTurnPhase
  agentId: string
  officeTaskId: string
  sessionTaskId?: string
  status: MeetingTurnStatus
  summary?: string
  startedAt?: number
  endedAt?: number
  /** 会议内稳定顺序号（存储分配、调用方不可指定）；旧记录缺省按 0 排在最前 */
  sequence?: number
  /** 会议级变更水位：记录保存最后一次成功变更的水位；旧记录缺省按 0 */
  version?: number
  purpose?: MeetingTurnPurpose
  speaker?: MeetingSpeakerSnapshot
  runId?: string
  executionTurnId?: string
  contextVersion?: number
  executionEpoch?: number
  error?: string
  mirror?: MeetingTurnMirror
  delivery?: MeetingTurnDelivery
  publicVersion?: number
  bodyVersion?: number
  deliveredAt?: number
  deliveryState?: 'prepared' | 'dispatched' | 'accepted' | 'failed'
  minutesVersion?: string
  /** v3 发言附加信息；旧会议没有 */
  room?: MeetingTurnRoom
}

/** 完整发言详情：正文独立存储，仅经 getTurn/readTurns 拉取，不进入整体索引或广播 */
export interface MeetingTurnDetail extends MeetingTurn {
  body?: string
  bodyError?: string
}

export interface MeetingMemberExecutions {
  agentId: string
  sessionTaskId?: string
  turns: MeetingTurn[]
  investigations: Array<{ taskId: string; parentTaskId?: string; runId?: string; status: string }>
}

export interface MeetingTurnReadQuery {
  afterSequence?: number
  afterVersion?: number
  limit?: number
  cursor?: string
}

export interface MeetingTurnPage {
  meetingId: string
  turns: MeetingTurnDetail[]
  latestVersion: number
  hasMore: boolean
  nextCursor?: string
}

export type MeetingTurnUpdatePatch = Partial<Omit<MeetingTurn, 'id' | 'meetingId' | 'sequence' | 'version'>>

export interface MeetingCurrentTurn {
  agentId: string
  role: MeetingRole
  phase: MeetingTurnPhase
  startedAt: number
}

export interface Meeting {
  id: string
  issueId: string
  containerTaskId?: string
  ownsIssue?: boolean
  workdir?: string
  executionEpoch?: number
  stopState?: 'stopping' | 'failed'
  /** 持久化的停止意图：adopt 途中重启继续完成散会，cancel 才取消 */
  stopIntent?: 'adopt' | 'cancel'
  deleting?: boolean
  /** 删除尝试失败过（deleting 保留作重启续删依据；UI 据此放开停止/删除重试按钮） */
  deleteFailed?: boolean
  /** 缺省 = v1；2 = v2；3 = 点子会 / 评审会。v1、v2 只能查看，未结束的只能散会 */
  flow?: 2 | 3
  /** v3 进度，flow === 3 时必有 */
  room?: MeetingRoom
  /** v2 起始轮次：旧会议升级后仅采用该轮及之后的 v2 纪要，不得采用升级前旧纪要 */
  v2StartRound?: number
  /** 结案或等待态落盘后纪要发布失败时标记待补（recover 幂等补发） */
  pendingMinutesPublish?: string
  /** 完整议题；topic 只作标题 */
  brief?: string
  stage?: MeetingStage
  /** 明确落盘的阶段成功完成轮次标记，不再从 turn.status === 'done' 推断 */
  triageCompletedRound?: number
  verdictCompletedRound?: number
  topic: string
  participants: MeetingParticipant[]
  status: MeetingStatus
  round: number
  maxRounds: number
  maxInnerTurns: number
  maxDurationMs: number
  minutes: MeetingMinutes[]
  noProgress: number
  noProgressCap: number
  failures: number
  stopReason?: MeetingStopReason
  blockedReason?: string
  pendingChairNotes: string[]
  publicVersion?: number
  turnVersion?: number
  objections?: MeetingObjection[]
  disputes?: MeetingDispute[]
  /** 当前正在发言的与会者（兼容旧字段，取 currentTurns 第一项） */
  currentTurn?: MeetingCurrentTurn
  /** 在途发言（并行阶段可同时多人） */
  currentTurns?: MeetingCurrentTurn[]
  pauseRequested?: boolean
  /** 停止中尚未确认退出的 agentId */
  pendingExits?: string[]
  speechCount?: number
  maxSpeeches?: number
  maxTokens?: number
  /** 创建时设定的 token 预算步长，触顶后用户主动继续按此增量追加上限 */
  tokenBudgetStep?: number
  activeMs?: number
  usage?: MeetingUsageSummary
  createdAt: number
  updatedAt: number
  concludedAt?: number
}

export interface MeetingCreateInput {
  issueId: string
  topic: string
  brief?: string
  participants: MeetingParticipant[]
  maxRounds?: number
  maxInnerTurns?: number
  maxDurationMs?: number
  noProgressCap?: number
  maxSpeeches?: number
  maxTokens?: number
}

export const DEFAULT_MEETING_MAX_ROUNDS = 6
export const DEFAULT_MEETING_MAX_INNER_TURNS = 3
/** 真实三队长会议单轮（模型思考 + 只读调查）可达 10-15 分钟，30 分钟一场就爆（iss_t_mu3uprnm 实测）。 */
export const DEFAULT_MEETING_MAX_DURATION_MS = 60 * 60 * 1000
export const DEFAULT_MEETING_NO_PROGRESS_CAP = 2

const MEETING_TRANSITIONS: Record<MeetingActor, Record<MeetingStatus, readonly MeetingStatus[]>> = {
  host: {
    draft: ['active', 'cancelled', 'failed'],
    active: ['waiting_user', 'concluded', 'cancelled', 'failed'],
    waiting_user: ['active', 'concluded', 'cancelled', 'failed'],
    concluded: [],
    cancelled: [],
    failed: []
  },
  user: {
    draft: ['active', 'cancelled'],
    active: ['waiting_user', 'concluded', 'cancelled'],
    waiting_user: ['active', 'concluded', 'cancelled'],
    // 仅 v3：已结束的会可以回来继续聊
    concluded: ['waiting_user'],
    cancelled: [],
    failed: ['active', 'cancelled']
  }
}

export const TERMINAL_MEETING_STATUSES: readonly MeetingStatus[] = ['concluded', 'cancelled', 'failed']

export function canTransitionMeeting(from: MeetingStatus, to: MeetingStatus, actor: MeetingActor): boolean {
  if (from === to) return true
  return MEETING_TRANSITIONS[actor][from].includes(to)
}

export function validateMeetingTransition(from: MeetingStatus, to: MeetingStatus, actor: MeetingActor): { ok: true } | { ok: false; error: string } {
  if (!canTransitionMeeting(from, to, actor)) return { ok: false, error: `Invalid meeting transition: ${from} -> ${to}` }
  return { ok: true }
}

export function isTerminalMeetingStatus(status: MeetingStatus): boolean {
  return TERMINAL_MEETING_STATUSES.includes(status)
}
