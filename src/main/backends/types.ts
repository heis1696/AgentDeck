// AgentBackend：执行后端适配器接口。
// 新增后端（claude / codex …）时实现此接口并在 registry 注册即可。
import type { BackgroundTaskKind, BackendRuntimeHint, ContextUsagePatch, TaskBackgroundWait, TaskEvent, ThinkingLevel } from '../../shared/types'
import type { PermissionDecision, PermissionRequest } from '../../shared/contracts'
import type { McpTransport } from '../../shared/extensions'
export type { PermissionRequest } from '../../shared/contracts'

/**
 * 一个回合（一次 prompt → 完整回复）的不可变身份。
 *
 * 适配器在 `start` / `send` 收到它之后，必须把它**原样回传**给它产生的每一个回调
 * （见 `bindTurn`）。运行器只按 `id` 严格关联，绝不把"最近开始的回合"当成回调的归属：
 * 携带未知 / 已回收 `id` 的回调一律丢弃。旧回合的迟到终态、事件、sessionId、权限
 * 与心跳因此无法裁决、污染或续命新回合。
 */
export interface BackendTurnStamp {
  /** 会话内单调递增的回合序号（从 1 开始），仅用于日志与断言。 */
  readonly seq: number
  /** 唯一且永不复用的关联 id：协议自带回合标识时由适配器据它生成，否则由运行器生成。 */
  readonly id: string
}

/**
 * 适配器侧后台任务观测信号（M3 可见性，§7/§13 M3）：适配器只描述「目标发生了什么」，
 * 不持有管理器实例、不做任何裁决。结构与 execution/monitor 解耦（此处绝不反向 import），
 * 由上层协调器（execution/background-observer）投影为 kind:'monitor' 事件与持久台账。
 */
export interface BackendBackgroundObservation {
  event: 'registered' | 'updated' | 'terminal'
  providerTaskId: string
  providerSessionId?: string
  providerInstanceId?: string
  toolCallId?: string
  kind: BackgroundTaskKind
  label: string
  command?: string
  outputPath?: string
  outputBytes?: number
  outputSignature?: string
  cancellable?: boolean
  startedAt: number
  lastActivityAt: number
  status?: string
  outcome?: 'succeeded' | 'failed' | 'lost'
  /** true=提供方回合仍在进行中（回合内）；false=回合已暂结进入回调等待（回合后） */
  inTurn: boolean
}

/** 适配器 → 宿主的结构化监测信号（当前仅后台任务一族；后续按 §7 扩展） */
export type BackendMonitorSignal =
  | { type: 'background-task'; observation: BackendBackgroundObservation }

/** 同实例后台任务主动查询结果（仅 enforce 模式采样器调用，shadow 禁止；§5.4 / §19.2） */
export interface BackgroundTaskQueryResult {
  kind: 'output' | 'unavailable' | 'unsupported' | 'read_failed'
  status?: string
  outputBytes?: number
  outputSignature?: string
  outputPath?: string
}

/** 后台等待监测状态更新（静默/停滞/存活变化，绝不触发取消或结束等待，I06） */
export interface BackgroundWaitStateUpdate {
  progress: 'advancing' | 'quiet' | 'stalled'
  liveness: 'alive' | 'dead' | 'unknown'
  evidenceKind: string
  elapsedMs: number
  /** 按任务隔离的存活态（绝不把单个任务的存活传染给同回合其他任务） */
  taskLiveness: Readonly<Record<string, 'alive' | 'dead' | 'unknown'>>
  runningTaskIds: readonly string[]
}

/** 总上限裁决通知（exit:'capped' / reasonCode:'total-cap'，目标结果保持 running 或 unknown，绝不伪造成功） */
export interface BackgroundWaitCappedDecision {
  exit: 'capped'
  reasonCode: 'total-cap'
  endedBy: 'manager'
  liveness: 'alive' | 'dead' | 'unknown'
  progress: 'advancing' | 'quiet' | 'stalled'
  targetOutcome: 'running' | 'unknown'
  evidenceKind: string
  elapsedMs: number
  runningTaskIds: readonly string[]
  taskLiveness: Readonly<Record<string, 'alive' | 'dead' | 'unknown'>>
  taskOutcomes: Readonly<Record<string, 'running' | 'unknown'>>
}

/** 适配器进入 post-turn 后台等待时向宿主申请唯一裁决监测器的请求 */
export interface BackgroundWaitMonitorRequest {
  since: number
  /** 可选覆盖总等待上限（ms）：同一逻辑等待在排水窗重入时传入剩余预算，避免反复清空→新任务无限续总预算 */
  totalMs?: number
  tasks: () => readonly {
    taskId: string
    label: string
    kind?: BackgroundTaskKind
    startedAt: number
    lastActivityAt: number
    outputPath?: string
    outputBytes?: number
    outputSignature?: string
  }[]
  /** 可选同实例主动查询（如 ZCode v4/conversation/backgroundBashOutput）：仅 enforce 下调用，shadow/off 禁止 */
  queryTask?: (taskId: string, signal?: AbortSignal) => Promise<BackgroundTaskQueryResult | null>
  onStateChange?: (update: BackgroundWaitStateUpdate) => void
  onCapped: (decision: BackgroundWaitCappedDecision) => void
  /** 在途被宿主降级（setMode enforce→shadow/off）、外部 dispose 或调用方失活释放时通知适配器干净退场（绝不泄漏运行槽，绝不取消后台任务） */
  onReleased?: (reason: 'disposed' | 'shutdown' | 'caller-inactive') => void
}

/** 后台等待监测句柄（适配器不持有 MonitorManager 实例，只经本窄句柄喂进展/收口） */
export interface BackgroundWaitController {
  /** 真实业务进展（新输出/指纹变化/新任务登记）：刷新 quiet/stalled 进展轴，绝不刷新 totalMs */
  noteProgress(fingerprint: string, evidenceKind?: 'target-status' | 'target-query', taskId?: string): void
  /** 目标存活证据（状态未变但确证存活）：刷新 liveness=alive 与 lastEvidenceAt，不刷新 lastProgressAt */
  noteEvidence(evidenceKind: 'target-status' | 'target-query', detail?: string, taskId?: string): void
  /** 退出等待态：settled=后台终态/回调唤醒；manual-complete=人工跳过；released=停止/取代/退出/关闭 */
  finish(outcome: 'settled' | 'manual-complete' | 'released', releaseReason?: 'superseded' | 'user-stop' | 'shutdown' | 'disposed'): void
  /** 返回当前监测在单调时钟与暂停冻结口径下剩余的总等待预算（ms）；供排水窗交权重挂扣减预算，绝不用墙钟 Date.now() */
  remainingTotalMs?: () => number
  /** 返回与当前监测器同源的单调时钟读数（ms），用于排水窗无活跃监测器期间扣减单调耗时 */
  monotonicNow?: () => number
}

/** M6 回合/进程静默监测请求：适配器经此向宿主申请唯一 MonitorManager('turn') 裁决，绝不保留手写定时器 */
export interface TurnMonitorRequest {
  scope: string
  idleMs: number | (() => number)
  totalMs?: number
  onTimeout: (end: { exit: 'idle-expired' | 'capped'; reasonCode: string; elapsedMs: number }) => void
  onReleased?: (reason: 'disposed' | 'shutdown' | 'caller-inactive') => void
}

/** M6 回合/进程静默监测窄句柄（适配器不持有 MonitorManager 实例，只喂有归属活动/心跳与收口） */
export interface TurnMonitorController {
  readonly monitorId: string
  noteActivity(evidenceKind?: 'attributed-message' | 'tool-phase', detail?: string): void
  noteHeartbeat(detail?: string): void
  pause(): void
  resume(): void
  finish(outcome: 'settled' | 'released', releaseReason?: 'superseded' | 'user-stop' | 'shutdown' | 'disposed'): void
}

export interface BackendSessionEvents {
  /** 首次 prompt 即将写入。供宿主看门狗先于 start 返回时阻止整单重放。 */
  onInitialPromptWrite?: () => void
  /** Captured at launch. No sink means native suggestions are disabled for this turn. */
  openPromptPrediction?: (turn?: BackendTurnStamp) => import('./prompt-prediction').NativePredictionSink | undefined
  onEvent: (e: Omit<TaskEvent, 'seq'>, turn?: BackendTurnStamp) => void
  /**
   * 平台/传输级心跳信号（如 process/resourceSample）：只计心跳次数，受 I03/I05 硬约束，
   * 绝不刷新回合空转预算或绝对总上限。不落日志、不推 UI。
   */
  onHeartbeat?: (turn?: BackendTurnStamp) => void
  /**
   * 有明确回合归属的静默协议活动（如未映射为 UI 事件的思考增量、tool_input_delta、有归属协议行、CLI stderr 进展）：
   * 属 §5.4 attributed-message 证据，可把回合空转截止往后推，绝不移动绝对总上限 totalMs。
   */
  onTurnActivity?: (detail?: string, turn?: BackendTurnStamp) => void
  /** M6 回合静默裁决挂接：经宿主唯一 MonitorManager('turn') 裁决，绝不保留第二套独立定时器 */
  onTurnMonitorStart?: (request: TurnMonitorRequest, turn?: BackendTurnStamp) => TurnMonitorController | undefined
  /** 回合结束（一轮 prompt → 完整回复） */
  onTurnEnd: (result: BackendTurnResult, turn?: BackendTurnStamp) => void
  /** 阻塞审批由适配器按原生选项及作用域处理，不支持的扩展决策不能转为普通放行。 */
  onPermission?: (req: PermissionRequest, turn?: BackendTurnStamp) => Promise<PermissionDecision>
  /** 进程/会话启动即回调（一次性 CLI 在 start resolve 前就要能被取消）；属于会话，不属于某个回合 */
  onLaunch?: (handle: {
    stop: () => void | Promise<unknown>
    /** 在途监测降级时无损释放逻辑回合（detach 而不树杀子/孙进程） */
    detach?: (reason?: string) => void | Promise<unknown>
    /** 处于后台任务等待态时，跳过等待（并尝试清理残留后台任务）按已有回复正常完成逻辑回合 */
    completeBackgroundWait?: () => Promise<{ ok: boolean; error?: string }>
  }) => void
  /** Persist a provider session id as soon as it is known, including failed turns. */
  onSessionId?: (sessionId: string, turn?: BackendTurnStamp) => void
  /** 后台任务等待态变更（非空 = 正等待 CLI 后台任务回调；null = 已退出等待态，如回调已开始或已收尾） */
  onBackgroundWait?: (wait: TaskBackgroundWait | null, turn?: BackendTurnStamp) => void
  /** 结构化监测信号（§7）：只增发观测，不改变任何裁决；调用方未提供时零开销 */
  onMonitorSignal?: (signal: BackendMonitorSignal, turn?: BackendTurnStamp) => void
  /** M4 后台等待裁决入口：进入 post-turn 等待时由宿主统一 MonitorManager(background-task) 接管，适配器绝不持有管理器或保留双定时器 */
  onBackgroundWaitStart?: (request: BackgroundWaitMonitorRequest, turn?: BackendTurnStamp) => BackgroundWaitController | undefined
  /** 会话上下文窗口实时占用快照更新（最新单步输入+缓存+输出、模型窗口上限、压缩事件等） */
  onContextUsage?: (usage: ContextUsagePatch, turn?: BackendTurnStamp) => void
  /** 适配器轻量运行态提示（如回复已出等待进程退出/回调宽限窗）；纯观测投影，严禁触发看门狗续命（I05） */
  onRuntimeHint?: (hint: BackendRuntimeHint, turn?: BackendTurnStamp) => void
}

/**
 * 把一个会话事件通道绑定到某一个回合：所有回调都补上同一个不可变身份。
 * 适配器只需在 `start` / `send` 入口调用一次；未提供 turn 时原样返回（旧后端零成本）。
 */
export function bindTurn(events: BackendSessionEvents, turn?: BackendTurnStamp): BackendSessionEvents {
  if (!turn) return events
  return {
    onInitialPromptWrite: events.onInitialPromptWrite,
    openPromptPrediction: events.openPromptPrediction ? () => events.openPromptPrediction?.(turn) : undefined,
    onEvent: (e) => events.onEvent(e, turn),
    onHeartbeat: events.onHeartbeat ? () => events.onHeartbeat?.(turn) : undefined,
    onTurnActivity: events.onTurnActivity ? (detail) => events.onTurnActivity?.(detail, turn) : undefined,
    onTurnMonitorStart: events.onTurnMonitorStart ? (request) => events.onTurnMonitorStart?.(request, turn) : undefined,
    onTurnEnd: (r) => events.onTurnEnd(r, turn),
    onPermission: events.onPermission ? (req) => events.onPermission?.(req, turn) ?? Promise.resolve({ decision: 'deny' as const }) : undefined,
    onLaunch: events.onLaunch,
    onSessionId: events.onSessionId ? (sessionId) => events.onSessionId?.(sessionId, turn) : undefined,
    onBackgroundWait: events.onBackgroundWait ? (wait) => events.onBackgroundWait?.(wait, turn) : undefined,
    onMonitorSignal: events.onMonitorSignal ? (signal) => events.onMonitorSignal?.(signal, turn) : undefined,
    onBackgroundWaitStart: events.onBackgroundWaitStart ? (request) => events.onBackgroundWaitStart?.(request, turn) : undefined,
    onContextUsage: events.onContextUsage ? (usage) => events.onContextUsage?.(usage, turn) : undefined,
    onRuntimeHint: events.onRuntimeHint ? (hint) => events.onRuntimeHint?.(hint, turn) : undefined
  }
}

/** 结构化回合结束原因（供运行器按协议语义区分处置，绝不让展示文案参与故障分类或自动重试） */
export type BackendTurnEndReason = 'background-wait-capped' | 'background-wait-degraded'

export interface BackendTurnError extends Error {
  endReason?: BackendTurnEndReason
}

export function turnErrorWithReason(message: string, endReason?: BackendTurnEndReason): BackendTurnError {
  const err = new Error(message) as BackendTurnError
  if (endReason) err.endReason = endReason
  return err
}

export function readTurnEndReason(value: unknown): BackendTurnEndReason | undefined {
  if (!value || typeof value !== 'object') return undefined
  const reason = (value as { endReason?: unknown }).endReason
  return reason === 'background-wait-capped' || reason === 'background-wait-degraded' ? reason : undefined
}

/** 当前 prompt 的传输证据。rejected 仅限明确未受理，写出后失联按 uncertain 处理。 */
export type TurnDelivery = 'not_sent' | 'rejected' | 'accepted' | 'uncertain'

/** send 抛错与 onTurnEnd 共享同一字段，旧适配器缺少证据时禁止自动重放。 */
export function readTurnDelivery(value: unknown): TurnDelivery {
  const delivery = (value as { delivery?: unknown } | null)?.delivery
  return delivery === 'not_sent' || delivery === 'rejected' || delivery === 'accepted' ? delivery : 'uncertain'
}

export function canReplayTurn(value: unknown): boolean {
  const delivery = readTurnDelivery(value)
  return delivery === 'not_sent' || delivery === 'rejected'
}

/** One complete model turn. delegationText may contain assistant messages emitted before the final one. */
export interface BackendTurnResult {
  delivery?: TurnDelivery
  response: string
  ok: boolean
  error?: string
  endReason?: BackendTurnEndReason
  tokenCount?: number
  durationMs?: number
  delegationText?: string
}

/** 后端对动态思考强度的切换能力：per-turn=支持会话内逐回合热切；startup-only=仅启动期生效；none=暂不支持 */
export type ThinkingSwitchMode = 'per-turn' | 'startup-only' | 'none'

/** 后端如何承载宿主系统提示（AgentDeck Host Framing / 人设）：native=原生系统/开发者提示层（免疫自动压缩）；fallback=拼进首条用户消息 */
export type SystemPromptMode = 'native' | 'fallback'

/** 后端如何承载 AgentDeck 协作委派协议：mcp=按会话隔离注入本地 Streamable HTTP MCP；prompt=文本标记协议兜底 */
export type DelegationTransport = 'mcp' | 'prompt'

/** 按会话动态注入的 AgentDeck 内部 MCP 端点（per-run Bearer Token 隔离，永不修改用户全局配置） */
export interface BackendMcpEndpoint {
  serverName: 'agentdeck'
  url: string
  token: string
  /** 本会话实际暴露给模型的 MCP 工具名清单（供支持 tool eager 配置的后端精确按需标注，避免 solo/worker 过度挂载） */
  toolNames?: string[]
}

/** 按会话动态注入的外部 MCP 服务器（来源于共享目录 mcp/<name>.mcp.json，不改写用户全局配置） */
export interface BackendExtraMcpServer {
  name: string
  transport: McpTransport
}

export interface BackendTurnOptions {
  idleTimeoutMs?: number
  /** 本回合覆盖的思考强度（缺省沿用会话建立时的档位） */
  thinking?: ThinkingLevel
  /** 思考协议覆盖（缺省沿用会话建立时的协议）；协议来自 agent 配置，一般只在会话建立时给 */
  thinkingProtocol?: string
}

export interface AgentBackend {
  readonly promptPrediction?: 'push' | 'request'
  id: string
  label: string
  /** 动态思考强度切换能力（缺省按 'none' 保守处理，兼容旧测试桩） */
  thinkingSwitchMode?: ThinkingSwitchMode
  /** 宿主系统提示注入能力（缺省按 'fallback' 处理，兼容旧测试桩） */
  systemPromptMode?: SystemPromptMode
  /** 委派协作协议通道能力（缺省按 'prompt' 处理，兼容旧测试桩） */
  delegationTransport?: DelegationTransport
  /** 声明本后端支持按会话动态注入外部 MCP 服务器（不改写用户全局配置） */
  supportsSessionMcp?: boolean
  /**
   * 声明 `start` 的 resumeSessionId 通路会真实恢复该 provider 会话（跨进程续聊）。
   *
   * false = 没有恢复通路（提供 resumeSessionId 也只会开新会话）：runner 的追问重建
   * 路径（startIsolatedTurn / followUp 的 resume 段）遇 false 必须按回合失败收场并
   * 给出可行动报错，绝不静默新会话冒充恢复成功。逐适配器依据：
   * zcode=session/resume、claude=--resume、codex=exec resume、opencode=run -s、
   * opencode-server=会话 id 复用；dsh=false（ACP 固定 session/new，headless 无续聊）。
   */
  supportsResume: boolean
  /**
   * 声明 `resumeSessionId` 强绑定原工作目录（如 Claude Code 按编码后的 cwd 定位会话目录）。
   * 为 true 时，领队追问既有隔离 worktree 子单必须复用原目录路径；若原目录已被同轮他单占用，
   * 必须诚实拒单而非切换到不同路径尝试恢复。
   */
  resumeRequiresSameCwd?: boolean
  /** 声明本后端支持无损原会话的原生分叉（start 接收 forkFromSessionId，产出全新 sessionId）。 */
  supportsFork?: boolean
  /** 声明本后端支持会话内原生上下文压缩（BackendSession.compact 与/或 AgentBackend.compactSession）。 */
  supportsCompact?: boolean
  /**
   * 对既有可恢复会话执行一次离线/跨连接原生上下文压缩（重启或断开本地连接后仍可用）。
   * 实时存活会话优先调用 `BackendSession.compact`；无活会话时由 runner 调用此入口。
   */
  compactSession?: (opts: {
    sessionId: string
    workdir: string
    model?: string
    connection?: { name: string; baseURL: string; apiKey: string; protocol?: 'anthropic' | 'openai' }
    instructions?: string
    onContextUsage?: (usage: ContextUsagePatch) => void
  }) => Promise<{ ok: boolean; error?: string; contextUsage?: ContextUsagePatch }>
  /** 探测本机是否可用（找二进制/配置） */
  probe: () => Promise<{ ok: boolean; detail: string }>
  /**
   * 启动一个执行会话并派发首条提示词。
   * resumeSessionId 提供时走 session/resume（重启后续聊），否则新建会话。
   * 返回一个控制器；resolve 前会话已创建完成（或失败）。
   */
  start: (opts: {
    prompt: string
    idleTimeoutMs?: number
    workdir: string
    mode: string
    /** 只有显式启用并经平台能力核验的 Codex 会话才用受控审批。失败不得回落到跳过审批的 exec。 */
    codexControlled?: boolean
    autoCompact?: import('../../shared/auto-compact').AutoCompactRule
    /** agent 钉死的模型覆盖（形如 glm-5.2 或 providerId/modelId）；空 = 平台默认 */
    model?: string
    /** 思考强度档位（空 = 平台默认）：zcode 选 variant/预设档，claude 注入 effort+预算 env，codex 拼 model_reasoning_effort，dsh 走 ACP env；opencode 不支持 */
    thinking?: ThinkingLevel
    /** 思考协议（档位词表）：'auto'/空 = 按后端与模型名自动判断；协议表 id（shared/thinking.ts）或 'custom:low,high' 自定义；换算器据此选实际下发值 */
    thinkingProtocol?: string
    /** API 预设连接覆盖（与 model 同时提供时生效）：baseURL/apiKey 注册进会话配置，不写死全局 */
    connection?: { name: string; baseURL: string; apiKey: string; protocol?: 'anthropic' | 'openai' }
    /** 宿主级系统提示（AgentDeck Host Framing + 人设）：仅 systemPromptMode='native' 的后端经系统/开发者提示层注入 */
    systemPrompt?: string
    /** 按会话隔离注入的 AgentDeck MCP 端点：仅 delegationTransport='mcp' 的后端挂入本会话 */
    mcpEndpoint?: BackendMcpEndpoint
    /** 按会话动态注入的外部 MCP 服务器（仅 supportsSessionMcp=true 的后端生效） */
    extraMcpServers?: BackendExtraMcpServer[]
    /** 宿主任务标识：供 CLI overlay 等需要跨回合/跨恢复保持确定性目录路径的后端生成稳定前缀 */
    taskId?: string
    resumeSessionId?: string
    /** 从既有会话分叉创建独立新会话（仅新建任务首回合且无自身 sessionId 时传入，与 resumeSessionId 互斥） */
    forkFromSessionId?: string
    /** 首回合身份：适配器必须把它回传给该回合产生的每个回调 */
    turn?: BackendTurnStamp
    events: BackendSessionEvents
  }) => Promise<BackendSession>
}

export interface BackendSession {
  sessionId: string
  /**
   * 声明本会话会把 `start` / `send` 收到的回合身份回传到每个回调。
   *
   * 只有声明的会话才允许在同一连接上连续跑多个回合。未声明的会话只承载
   * 一个隔离回合；后续关掉本地传输并按 sessionId 重建——没有可靠标识就不复用。
   */
  turnScoped?: boolean
  /** 发送后续消息（续聊）；回合结束经由 onTurnEnd 通知；opts.thinking 用于支持热切的后端逐回合覆写思考档位 */
  send: (content: string, turn?: BackendTurnStamp, opts?: BackendTurnOptions) => Promise<void>
  /** 中止当前回合 */
  stop: () => Promise<void>
  /** 处于后台任务等待态时，跳过等待（并尝试清理残留后台任务）按已有回复正常完成当前逻辑回合 */
  completeBackgroundWait?: () => Promise<{ ok: boolean; error?: string }>
  /** 空闲态会话触发原生上下文压缩（如 ZCode session/compact、OpenCode summarize） */
  compact?: (instructions?: string) => Promise<{ ok: boolean; error?: string; contextUsage?: ContextUsagePatch }>
  /** Disconnect local transport while preserving a resumable provider session. */
  detach?: () => Promise<void>
  /**
   * M6 监测降级时的逻辑回合无损释放：仅结束当前逻辑回合等待（以 endReason:'background-wait-degraded' 收口），
   * 绝不调用 conn.kill()/runner.kill() 树杀子进程或后台孙进程，也不拆毁会话传输连接。
   */
  detachDegradedTurn?: (reason?: string) => void | Promise<unknown>
  /** 关闭会话并释放进程 */
  close: () => Promise<void>
}
