import type { ContextUsagePatch, ThinkingLevel, ToolEditMeta } from '../../../shared/types'
import type {
  BackendExtraMcpServer,
  BackendMcpEndpoint,
  BackendSessionEvents,
  BackendTurnResult,
  BackendTurnStamp
} from '../types'
import type { PermissionConnectionBinding, PermissionReplySlot } from '../permission-connection'
import type { PiConnectionPreset } from './extension'
import type { PiRpcConnection } from './rpc'

/** start() 的入参（workdir 与 events 由 startPiSession 直接持有，不随状态对象传递） */
export interface PiStartInput {
  prompt: string
  resumeSessionId: string | undefined
  forkFromSessionId: string | undefined
  model?: string
  connection?: PiConnectionPreset
  thinking?: ThinkingLevel
  thinkingProtocol?: string
  systemPrompt?: string
  mcpEndpoint?: BackendMcpEndpoint
  extraMcpServers?: readonly BackendExtraMcpServer[]
  taskId?: string
  turn?: BackendTurnStamp
  idleTimeoutMs?: number
}

/** 单个回合的全部可变状态：settled 后由 settleTurnNow 归档，activeTurn 指针随即清空 */
export interface ActiveTurnState {
  turnEvents: BackendSessionEvents
  startedAt: number
  idleMs: number
  idleTimer: NodeJS.Timeout
  agentEndFallbackTimer?: NodeJS.Timeout
  compactionCompleted?: boolean
  pendingEdits: Map<string, { toolName: string; edit: ToolEditMeta | null }>
  currentMessageStreamed: boolean
  delegationSegments: string[]
  lastAssistantText: string
  sawAssistantMessageEnd: boolean
  sawContextUsage: boolean
  previousContextTokens: number | undefined
  sawAgentEnd: boolean
  stopRequested: boolean
  timedOut: boolean
  settling: boolean
  settled: boolean
  // Pi 可在同一回合内重试多次。仅单次请求的错误能被重试成功消除。
  attemptError?: string
  turnError?: string
  usage: {
    hasUsage: boolean
    hasCost: boolean
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    reasoningTokens: number
    totalTokens: number
    costUsd: number
  }
  settledWaiters: Set<() => void>
  resolve: (result: BackendTurnResult) => void
}

/**
 * 会话级共享状态：原 createPiBackend().start 闭包里的全部 let 变量收拢于此，
 * 唯一实例在 start.ts 创建，经 PiSessionContext 传引用；所有读写都走字段访问（绝不解构成局部常量）。
 */
export interface PiSessionScope {
  closed: boolean
  handshook: boolean
  firstTurnStarted: boolean
  stopRequestedBeforeTurn: boolean
  resolvedSessionId: string
  activeModel: string
  activeProvider: string
  knownContextWindow: number | undefined
  lastContextTokens: number | undefined
  compactionRevision: number
  lastTurnEvents: BackendSessionEvents
  compactInFlight: boolean
  compactObserver: ((result: ContextUsagePatch | { error: string }) => void) | undefined
  supportsAgentSettled: boolean
  activeTurn: ActiveTurnState | null
  turnChain: Promise<void>
  /** 连接级许可闸门：extension_ui 提问的唯一回包通道（connectionId 稳定、真实关闭即 abort） */
  readonly permission: PermissionConnectionBinding
  /** 在途 extension_ui 提问：原生请求 id → 回包槽（同号替换覆盖；回合结算/停止时全量撤销） */
  readonly pendingDialogs: Map<string | number, PermissionReplySlot>
}

/** 一个存活会话的完整执行上下文：start 入参 + 原始事件 + RPC 连接 + 临时文件 + 会话级状态 */
export interface PiSessionContext {
  readonly input: PiStartInput
  readonly rawEvents: BackendSessionEvents
  readonly conn: PiRpcConnection
  readonly tempFiles: string[]
  readonly scope: PiSessionScope
}
