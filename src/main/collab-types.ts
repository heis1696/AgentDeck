// 协作协议的公共类型：队员身份与各类协作调用。只放类型，不依赖任何主进程模块，
// 供委派、咨询、会议、提示词、MCP 各层共用而不形成环。
import type { DispatchAttachmentRef, DispatchDecision, DispatchRecoveryMode, DispatchTaskType } from '../shared/dispatch-identity'
import type { AgentThinking, ThinkingLevel } from '../shared/types'

export interface DelegateCall {
  to: string
  prompt: string
  /** 幂等键，作用域为当前领队任务。缺省由平台分配。 */
  deliveryId?: string
  /** 指令引用的附件身份与版本，仅传元数据。 */
  attachments?: readonly DispatchAttachmentRef[]
  /** MCP 预算已关闭时，只允许查询已存在的显式投递。 */
  replayOnly?: true
  background?: string
  /** 派工理由（领队自述，留痕展示用） */
  reason?: string
  /** summary 属性（可选布尔）：领队自评该单回灌需要压缩结论时才加——
   *  结果超回灌界时向子单会话追加一轮总结，用总结（非全文）作回灌体 */
  summary?: boolean
  /** sparse 属性（可选，原文保真）：子任务 worktree 的稀疏检出目录前缀列表（逗号分隔）。
   *  缺省 = 全量检出，行为与无此属性时完全一致；值合法性（通配符/空值）由 parseSparseAttr
   *  统一判定，建树侧据此生效或回落全量（docs/WORKTREE-BIG-REPO-PERF.md §6.1/§7.3） */
  sparse?: string
  /** thinking 属性（可选）：领队为本子单显式指派的思考强度，无条件覆写队员自身配置 */
  thinking?: ThinkingLevel
  /** 非法 thinking 属性原文（仅留痕注记，绝不拒单） */
  invalidThinking?: string
  /** 可选任务类型标注（仅 MCP 通道透传用于统计，不改变派单与运行语义） */
  taskType?: DispatchTaskType
  /** P-2 C v1 可选写入范围声明（精确文件或尾 `/` 目录前缀，最多 32 项；仅预警不拒单） */
  writeScope?: string[]
  /** P-2 C v1 可选领队自有写入范围声明（首次非空声明绑定本批；仅预警不拒单） */
  leaderWriteScope?: string[]
  /** 追问轮标记（MCP agentdeck_followup_worker 专用）：本条 call 是对既有子单的追问而非新派单 */
  followUpChildId?: string
  /** 追问前子单工作分支的 HEAD（隔离 worktree 单）：回灌据此算本轮增量 stat（gitRangeStat） */
  preFollowUpSha?: string
  /** 追问轮次（首轮子单=1，追问从 2 起）：报告副本轮次后缀（__t2）与回灌标识行用 */
  followUpTurn?: number
  /** P-2 跨 Run 收编登记模式（full=同跨度可审可合；observe=新跨度仅等待/可读/可追问） */
  recoveryMode?: DispatchRecoveryMode
  /** P-2 跨 Run 收编对应的原始 dispatchId */
  recoveredDispatchId?: string
}

export interface ConsultCall {
  to: string
  prompt: string
  reason?: string
  /** 可选：同任务内续聊既有咨询 ID（由新版 ConsultService 支持） */
  consultId?: string
  /** 可选：显式覆盖被咨询专员本次思考强度 */
  thinking?: ThinkingLevel
}

export interface InvestigateCall {
  to: string
  prompt: string
  reason?: string
  thinking?: ThinkingLevel
  invalidThinking?: string
}

export interface ContinueCall {
  mode?: import('../shared/relay-progress').RelayMode
  /** 下一阶段简报（自包含：目标/方案文档路径/上阶段成果/关键文件:行号/约束） */
  brief: string
  /** auto = 用户已明确要求继续，立即执行；parked = agent 备好等用户启动 */
  start: 'auto' | 'parked'
  /** 可选：为下一阶段显式指定的思考强度 */
  thinking?: ThinkingLevel
  /** 非法 thinking 属性原文（仅留痕，绝不阻断接力） */
  invalidThinking?: string
  /**
   * 兜底通道命中：标记不在回复末尾（其后仍有正文/围栏），但显式写了 start="auto"。
   * 调用方据此在时间线留痕，让"为什么没走末尾锚定"可观测。
   */
  loose?: boolean
}

export interface AgentLike {
  maxConcurrentTasks?: number
  id: string
  name: string
  backend: string
  role?: string
  systemPrompt?: string
  subordinates?: string[]
  /** 可咨询的专员（agent id 列表）——1v1 专项讨论、共享只读查码给设计建议 */
  consultants?: string[]
  /** agent 钉死的模型覆盖（Agent.model 透传给 backend.start） */
  model?: string
  /** API 预设 id（连接覆盖，runner 解析为 connection 传入 backend.start） */
  presetId?: string
  /** 思考强度档位（Agent.thinking 透传给 backend.start） */
  thinking?: AgentThinking
  /** 思考协议（Agent.thinkingProtocol 透传给 backend.start，供通用换算器选实际下发值） */
  thinkingProtocol?: string
  /** 只读协作标记：true 时派单直接共享领队工作区、不建隔离 worktree（审码/咨询类零建树开销） */
  sharedWorkspace?: boolean
  /** 可选头像强调色（用于审批条/卡片展示） */
  color?: string
  note?: string
  derivedFrom?: string
  ownerLeaderId?: string
  workspaceKeys?: string[]
  locked?: boolean
  /** 用户停用标记：true 时领队看不到、派不到、借不到，也不可被咨询 */
  disabled?: boolean
  /** 运行期临时叠加：true 表示该成员经人工批准成为当前 Issue 内的临时借调队员（非全局永久编制） */
  temporaryForIssue?: boolean
  /** 运行期临时叠加：本 Issue 获批的临时借调权限上限（readonly / edit） */
  borrowMode?: 'readonly' | 'edit'
  /** 运行期临时叠加：首次批准该临时队员的借调记录 ID */
  sourceBorrowId?: string
  mutedPrototypes?: string[]
  /** 按需会话级挂载的外部 MCP 服务器名称清单 */
  attachedMcpServers?: string[]
  /** 公共队员标记：true 时自动进入每位队长的有效队员清单（见 shared/team-evolution.ts resolveSubordinateIds） */
  isPublic?: boolean
  isLeader?: boolean
}

/** 领队每轮评估标记（对齐 Multica squad activity：每轮回灌后留痕，outcome 三值） */
export interface RoundNote {
  outcome: string
  reason?: string
  /** 可选：本次需求的分工决定（与 outcome 正交） */
  dispatchDecision?: DispatchDecision
  /** 可选：一句业务原因（显示在时间线，限 120 字） */
  dispatchReason?: string
}

export interface ReviewCall {
  /** 单号（#1、#2）或队员名/标题子串（兜底匹配） */
  of: string
  verdict: 'pass' | 'fail'
  note?: string
}
