import type {
  BackendBackgroundObservation,
  BackendExtraMcpServer,
  BackendMcpEndpoint,
  BackendSessionEvents,
  BackendTurnEndReason,
  BackendTurnResult,
  BackgroundWaitController
} from '../types'
import type { CliJsonlRunner } from '../cli-common'
import type { BackgroundTaskRecord } from '../background-tasks'
import type { AgyTranscriptCache } from '../agy-transcript'
import type {
  BackgroundTaskKind,
  MonitorEventLiveness,
  MonitorEventProgress,
  TaskBackgroundWait,
  TaskEvent,
  ThinkingLevel,
  ToolEditMeta
} from '../../../shared/types'

export interface AgyTurnConfig {
  prompt: string
  workdir: string
  resumeSessionId: string | undefined
  events: BackendSessionEvents
  model?: string
  thinking?: ThinkingLevel
  systemPrompt?: string
  mcpEndpoint?: BackendMcpEndpoint
  overlayDir?: string
  idleTimeoutMs?: number
  thinkingProtocol?: string
  extraMcpServers?: readonly BackendExtraMcpServer[]
  taskId?: string
}

export interface StepUsageTotals {
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cacheReadTokens: number
  totalTokens: number
}

export interface AgyUsageState {
  /** 当前活跃模型（初始取 model 入参；init / 旁路 transcript 直报时更新，供窗口上限与上报标注） */
  activeModel: string
  /** 按 step_index 去重记录本轮 DONE 步骤的增量用量（避免 result.usage 跨轮累计导致重复计费） */
  readonly stepUsages: Map<number, StepUsageTotals>
  /** 已上报过上下文占用的步骤（stdout 与 transcript 旁路对同一步骤只报一次） */
  readonly contextUsageSteps: Set<number>
  reportStepContextUsage: (stepIndex: number | undefined, usage: StepUsageTotals) => void
  emitStepUsageSums: (durationMs: number) => number | undefined
}

export interface AgyStepState {
  /** 工具步骤状态去重：同一 step_index 可能收到多条 ACTIVE 或重复 DONE */
  readonly startedTools: Map<number, { name: string; edit: ToolEditMeta | null }>
  readonly completedTools: Set<number>
  /** checkpoint 步骤状态去重（stdout 与 transcript 旁路共享）：避免重复发状态或重复计数压缩 */
  readonly startedCheckpoints: Set<number>
  readonly completedCheckpoints: Set<number>
  /** stdout 已启动但尚未归还的工具步骤（用于队头阻塞检测与最小 step_index 锚点） */
  readonly openToolSteps: Map<number, { name: string; label: string; startedAt: number }>
  /** 按 step_index 聚合本轮每个 agent_response 的文本，供 delegationText 扫描全轮中间发言 */
  readonly agentStepTexts: Map<number, string>
  readonly stdoutTextSteps: Set<number>
  readonly sideChannelTextSteps: Set<number>
  anonymousStepSeq: number
  streamedSteps: () => string[]
}

export interface AgySettlementState {
  readonly turnStartedAt: number
  readonly baseMaxStepIndex: number
  sessionId: string
  emittedSessionId: string
  settled: boolean
  settle: (v: { sessionId: string } & BackendTurnResult) => void
  readonly done: Promise<{ sessionId: string } & BackendTurnResult>
  runner: CliJsonlRunner | undefined
  onSettling?: (ok: boolean) => void
  noteSessionId: (...candidates: string[]) => boolean
  emit: (e: Omit<TaskEvent, 'seq' | 'ts'>) => void
  finish: (
    ok: boolean,
    response: string,
    error?: string,
    delegationText?: string,
    tokenCount?: number,
    endReason?: BackendTurnEndReason
  ) => void
  detachDegraded: (reason?: string) => void
}

export interface AgyBgState {
  readonly bgTasks: Map<string, BackgroundTaskRecord>
  /** step_index → bgTaskId 精确映射（stdout 终态归还或 transcript 清理时按确切 id 移除） */
  readonly bgTasksByStep: Map<number, string>
  /** bgTaskId → 本地后台日志路径（用于 stat 感知活跃输出与识别静默孤儿） */
  readonly bgLogPaths: Map<string, string>
  /** system_message 同一步骤可能先后发 ACTIVE/DONE，且可能由旁路先读到，按 stepIndex 去重 */
  readonly handledSystemSteps: Set<number>
  bgWaiting: boolean
  bgWaitSince: number
  bgWaitGen: number
  /** M4 唯一后台等待监测句柄（经宿主 MonitorManager 或独立单次实例裁决，绝不保留双定时器） */
  bgWaitController: BackgroundWaitController | undefined
  bgWaitProgress: MonitorEventProgress | undefined
  bgWaitTaskLiveness: Readonly<Record<string, MonitorEventLiveness>> | undefined
  anonymousBgSeq: number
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
  registerBg: (
    stepIndex: number | undefined,
    kind: BackgroundTaskKind,
    label: string,
    opts?: { taskId?: string; startedAt?: number; logPath?: string }
  ) => string
  removeBgTask: (taskId: string, terminal?: { status?: string; outcome?: 'succeeded' | 'failed' | 'lost' }) => void
  popOldestBgTask: () => void
  clearBgTimers: (
    outcome?: 'settled' | 'manual-complete' | 'released',
    releaseReason?: 'superseded' | 'user-stop' | 'shutdown' | 'disposed'
  ) => void
  wakeBg: (
    message?: string,
    outcome?: 'settled' | 'manual-complete' | 'released',
    releaseReason?: 'superseded' | 'user-stop' | 'shutdown' | 'disposed'
  ) => void
  bgSnapshot: () => TaskBackgroundWait | null
  finishWithStreamed: () => void
  enterBgWait: () => void
  refreshBgLogActivity: () => boolean
  completeBackgroundWait: () => Promise<{ ok: boolean; error?: string }>
  clearOnFinish: (ok: boolean) => void
}

export interface AgyTranscriptState {
  holProbeTimer: NodeJS.Timeout | undefined
  holPollTimer: NodeJS.Timeout | undefined
  holActive: boolean
  transcriptCache: AgyTranscriptCache | undefined
  transcriptCursorStep: number
  readonly pendingTranscriptToolCalls: Array<{ name: string; rawArgs: string; label: string; killTaskId?: string }>
  clearHolTimers: () => void
  startHolPolling: () => void
  scheduleHolProbe: () => void
  pollTranscript: (recheckOnly: boolean) => void
}

export interface AgyTurnContext {
  config: AgyTurnConfig
  usage: AgyUsageState
  steps: AgyStepState
  settlement: AgySettlementState
  bg: AgyBgState
  transcript: AgyTranscriptState
}
