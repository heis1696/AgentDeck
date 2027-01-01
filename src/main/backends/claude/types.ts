import type {
  BackendBackgroundObservation,
  BackendExtraMcpServer,
  BackendMcpEndpoint,
  BackendSessionEvents,
  BackendTurnEndReason,
  BackendTurnResult,
  BackgroundTaskQueryResult,
  BackgroundWaitController
} from '../types'
import type { CliJsonlRunner, JsonObject } from '../cli-common'
import type { BackgroundTaskRecord } from '../background-tasks'
import type { ClaudePidRegistryOptions, ClaudeProcessEvidence } from './pid-registry'
import type {
  MonitorEventLiveness,
  MonitorEventProgress,
  TaskBackgroundWait,
  TaskEvent,
  ThinkingLevel,
  ToolEditMeta
} from '../../../shared/types'

export interface ClaudeBackendOptions {
  pidRegistry?: ClaudePidRegistryOptions
}

export interface ClaudeTurnConfig {
  prompt: string
  workdir: string
  resumeSessionId: string | undefined
  events: BackendSessionEvents
  model?: string
  connection?: { name: string; baseURL: string; apiKey: string }
  thinking?: ThinkingLevel
  systemPrompt?: string
  mcpEndpoint?: BackendMcpEndpoint
  forkSession?: boolean
  idleTimeoutMs?: number
  thinkingProtocol?: string
  extraMcpServers?: readonly BackendExtraMcpServer[]
  pidRegistry?: ClaudePidRegistryOptions
  taskId?: string
}

export interface ClaudeUsageState {
  resultCount: number
  latestCostUsd: number | undefined
  latestNumTurns: number | undefined
  latestDurationMs: number | undefined
  latestModelUsage: unknown
  latestUsageRaw: Record<string, unknown>
  tokenSums: { input: number; output: number; cacheRead: number; cacheCreation: number }
  latestResult: { response: string; ok: boolean; error?: string } | undefined
  /** 最新一段 result 已落账但 usage/final 事件尚未发射（等待/收口路径延迟到 finish 统一发射） */
  usagePending: boolean
  /** 当前活跃模型（init / 主会话 assistant / model 入参兜底）：供窗口上限命中与压缩事件标注 */
  activeModel: string
  /** 本回合是否已收到主会话 assistant 的 usage（无则用 result.usage 兜底补发上下文占用） */
  sawAssistantUsage: boolean
  /** 最后一次主会话 assistant 解析出的上下文占用：
   *  Claude 2.1.357 的 assistant 帧 output_tokens 恒为 0，result 阶段据 outputTokens === 0 判定并用 result.usage 回填真实输出 */
  lastAssistantContext: {
    inputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    outputTokens: number
    usedTokens: number
  } | undefined
  /** 当前 result 段内带 usage 的主会话请求（message.id 去重），只有恰好一步时 result.usage 才可归属到单步 */
  segmentStepIds: Set<string>
  /** 当前 result 段内发生过压缩：result.usage 混入压缩前请求，不得回填占用 */
  segmentCompacted: boolean
}

export interface ClaudeSettlementState {
  sessionId: string
  cliVersion: string
  readonly turnStartedAt: number
  sessionIdResolve: (sid: string) => void
  readonly sessionIdReady: Promise<string>
  settled: boolean
  settle: (v: { sessionId: string } & BackendTurnResult) => void
  readonly done: Promise<{ sessionId: string } & BackendTurnResult>
  /** 主会话（非子代理）发言与各段 result 回复：跨回调回合累加，保住 <delegate> 标记 */
  readonly delegationSegments: string[]
  runner: CliJsonlRunner | undefined
  /** 当前 Claude CLI 子进程 PID（进程退出或脱离时立即清零，禁止复用旧 PID） */
  processPid: number | undefined
  onBeforeFinish?: (waitOutcome: 'settled' | 'manual-complete' | 'released') => void
  emit: (e: Omit<TaskEvent, 'seq' | 'ts'>) => void
  pushDelegation: (text: string) => void
  emitUsageAndFinal: (suppressFinal?: boolean) => void
  finish: (
    ok: boolean,
    response: string,
    error?: string,
    opts?: { suppressFinal?: boolean; waitOutcome?: 'settled' | 'manual-complete' | 'released'; endReason?: BackendTurnEndReason }
  ) => void
  finishWithLatest: (ok: boolean, force?: boolean, note?: string) => void
  detachDegraded: (reason?: string) => void
}

export interface ClaudeBgState {
  readonly bgTasks: Map<string, BackgroundTaskRecord>
  readonly bgFirstSeen: Map<string, number>
  /** 记录已见任务的人类可读标签：真实 Claude 先发 background_tasks_changed([]) 再发 task_notification，靠此缓存保留描述 */
  readonly bgLabelsById: Map<string, string>
  /** 一旦观测到非空 background_tasks_changed / task_started / task_notification 即置位 */
  sawBackgroundTask: boolean
  bgWaiting: boolean
  bgWaitSince: number
  drainTimer: NodeJS.Timeout | undefined
  /** 排水窗代次令牌：每次撤销或重新武装递增，防旧回调在台账重新非空后误收口 */
  drainGen: number
  /** M4 唯一后台等待监测句柄（经宿主 MonitorManager 或独立单次实例裁决，绝不保留双定时器） */
  bgWaitController: BackgroundWaitController | undefined
  bgWaitProgress: MonitorEventProgress | undefined
  bgWaitTaskLiveness: Readonly<Record<string, MonitorEventLiveness>> | undefined
  /** 本次逻辑等待周期的单调剩余总预算与排水窗起始锚点（严禁用墙钟 Date.now() 扣预算，§8 暂停冻结口径一致） */
  bgWaitRemainingBudgetMs: number | undefined
  bgWaitDrainStartedMono: number | undefined
  bgWaitDrainClock: (() => number) | undefined
  /** 已发过 terminal 的任务（exactly-once）：background_tasks_changed 与 task_notification
   *  背靠背（同一 task_id）只发一次终态，先到者赢 */
  readonly bgTerminalEmitted: Set<string>
  /** 最后已知原始 status（changed/task_started/task_notification 均刷新）：静默对账移除时定性用 */
  readonly bgStatusById: Map<string, string>
  /** 最近一次 sessions/<pid>.json 关联校验结果与已证实的实例标识（仅验证通过时填充） */
  lastPidEvidence: ClaudeProcessEvidence | undefined
  lastVerifiedPidInstanceId: string | undefined
  clearDrainTimer: () => void
  clearBgTimers: (
    outcome?: 'settled' | 'manual-complete' | 'released',
    releaseReason?: 'superseded' | 'user-stop' | 'shutdown' | 'disposed'
  ) => void
  exitBgWait: (
    outcome?: 'settled' | 'manual-complete' | 'released',
    releaseReason?: 'superseded' | 'user-stop' | 'shutdown' | 'disposed'
  ) => void
  bgSnapshot: () => TaskBackgroundWait | null
  bgLabels: () => string
  bgNotificationOutcome: (status: string | undefined) => 'succeeded' | 'failed' | 'lost' | undefined
  bgOutputPathOf: (rec: JsonObject) => string | undefined
  bgObservation: (
    rec: BackgroundTaskRecord,
    event: BackendBackgroundObservation['event'],
    extra?: { status?: string; outcome?: BackendBackgroundObservation['outcome'] }
  ) => BackendBackgroundObservation
  emitBgSignal: (
    rec: BackgroundTaskRecord,
    event: BackendBackgroundObservation['event'],
    extra?: { status?: string; outcome?: BackendBackgroundObservation['outcome'] }
  ) => void
  emitBgTerminal: (
    rec: BackgroundTaskRecord,
    extra: { status?: string; outcome?: BackendBackgroundObservation['outcome'] }
  ) => void
  queryPidRegistryTask: (taskId: string, signal?: AbortSignal) => Promise<BackgroundTaskQueryResult | null>
  attachBgWaitController: () => void
  enterBgWait: () => void
  armDrainGrace: (customMs?: number) => void
  completeBackgroundWait: () => Promise<{ ok: boolean; error?: string }>
}

export interface ClaudeTurnContext {
  config: ClaudeTurnConfig
  usage: ClaudeUsageState
  settlement: ClaudeSettlementState
  bg: ClaudeBgState
  /** tool_result 里没有入参：started 时按 tool_use id 存好编辑元数据，result 时补挂上 */
  pendingEdits: Map<string, ToolEditMeta>
}
