import type {
  BackgroundTaskKind,
  ContextUsagePatch,
  MonitorEventLiveness,
  MonitorEventProgress,
  TaskEvent,
  ThinkingLevel
} from '../../../shared/types'
import type {
  BackendBackgroundObservation,
  BackendMcpEndpoint,
  BackendSessionEvents,
  BackendTurnEndReason,
  BackendTurnStamp,
  BackgroundTaskQueryResult,
  BackgroundWaitController,
  TurnMonitorController,
  TurnMonitorRequest
} from '../types'
import type { ZcodeModelSelection } from '../zcode-config'
import type { ZcodeConnection } from '../zcode-transport'
import type { ZcodeBackgroundEntry, ZcodeBackgroundLedger } from '../zcode-background'

export interface ZcodeTurnConfig {
  prompt: string
  workdir: string
  mode: string
  model?: string
  thinking?: ThinkingLevel
  thinkingProtocol?: string
  connection?: { name: string; baseURL: string; apiKey: string; protocol?: 'anthropic' | 'openai' }
  mcpEndpoint?: BackendMcpEndpoint
  rawEvents: BackendSessionEvents
  resumeSessionId?: string
  forkFromSessionId?: string
  turn?: BackendTurnStamp
  bundle: string
  cwd: string
  modelSelection: ZcodeModelSelection | null
  conn: ZcodeConnection
}

export interface ZcodeTurnEndPayload {
  response: string
  ok: boolean
  error?: string
  endReason?: BackendTurnEndReason
  delegationText?: string
}

export interface ZcodeMonitorState {
  sendTurnMonitor: TurnMonitorController | undefined
  callbackTurnMonitor: TurnMonitorController | undefined
  startTurnMonitor: (request: TurnMonitorRequest) => TurnMonitorController
  noteTurnActivity: (evidenceKind?: 'attributed-message' | 'tool-phase', detail?: string) => void
  noteTurnHeartbeat: (detail?: string) => void
  clearCallbackCap: (
    outcome?: 'settled' | 'released',
    releaseReason?: 'superseded' | 'user-stop' | 'shutdown' | 'disposed'
  ) => void
}

export interface ZcodeTurnState {
  active: BackendSessionEvents
  channel: () => BackendSessionEvents
  setTurn: (stamp?: BackendTurnStamp) => void
  emit: (e: Omit<TaskEvent, 'seq' | 'ts'>) => void
  turnResolver: ((v: { response: string; ok: boolean; error?: string; endReason?: BackendTurnEndReason }) => void) | null
  /** 在飞回合的静默监测释放函数：新回合起步/会话关闭时撤掉旧回合的监测器 */
  releaseSendSettleCap: ((outcome?: 'settled' | 'released', reason?: 'superseded' | 'user-stop' | 'shutdown' | 'disposed') => void) | undefined
  /** 回合身份令牌：每次 send 递增；异步回写共享状态前先核对，旧回合的迟到结果不动新回合 */
  turnToken: number
  currentText: string
  /** 最后一条 assistant 消息：自上一次工具活动以来累计的文本增量 */
  lastSegment: string
  lastTurnEnd: ZcodeTurnEndPayload | null
  /** 回合内最近一条错误事件（payload.error），终态缺 errorMessage 时兜底 */
  lastTurnError: string
  /** 本回合是否仍在进行（send 串行化判断用） */
  turnActive: boolean
  /**
   * send 串行化期间：正在停掉被放弃的旧回合。它的收尾终态不再外发
   * （final/onTurnEnd 都不发），否则会立刻 resolve 新回合在 runner 侧的
   * 等待、并把旧回合的终段混进新回合的事件流。
   */
  swallowingStaleTurnEnd: boolean
  /** 等待旧回合终态的回调（send 串行化时挂起，终态到达即放行） */
  readonly turnEndWaiters: Set<() => void>
  flushTurnEndWaiters: () => void
  /** 流式看门狗：模型偶发无限生成循环（实测 10 分钟吐 1.5MB），超限强制停止 */
  textOverflowed: boolean
  readonly TEXT_LIMIT: number
  /** 服务端上有回合在跑：我们发的 start/send，或服务端自己起的回调回合 */
  turnInFlight: boolean
  /** 逻辑回合开口：start/send 到本逻辑回合收尾（final + onTurnEnd）为止；回调回合同属一个逻辑回合 */
  permissionsStopped?: boolean
  logicalOpen: boolean
  /** 委派扫描文本跨回合段累加（原回合 + 各回调回合），逻辑回合收尾时放进 delegationText */
  delegationScanAccum: string
  /** 会话 id 容器（事件处理器在赋值前注册，经此读取） */
  readonly sessionIdHolder: { value: string }
  /** 工具参数流聚合：toolCallId → {name, args} */
  readonly toolInputs: Map<string, { name: string; args: string }>
  /** 已收尾/放弃的 turnId → 正常收尾时的发射通道（放弃的回合为 null） */
  readonly closedTurns: Map<string, BackendSessionEvents | null>
  /** 最近一个产出过内容、尚可能在服务端跑着的回合：超时/停止等没有终态帧的路径靠它认旧帧 */
  liveTurnId: string
  /** resume/fork 后、首次 send 前到达的帧只可能属于历史回合 */
  openingResumed: boolean
  closeTurn: (turnId: string, owner?: BackendSessionEvents | null) => void
  isClosedTurn: (turnId: string) => boolean
}

type ZcodeCompactTerminal = { ok: boolean; error?: string; contextUsage?: ContextUsagePatch }

export interface ZcodeContextState {
  /** 最近一次已上报的上下文快照 */
  latestContextUsage: ContextUsagePatch | null
  /** 本回合是否已收到 CLI 直报的 contextUsage（决定回合终态是否需要目录兜底） */
  sawProviderContextUsage: boolean
  /** 手动压缩终态 waiter（compaction.terminal / state.updated session_compacted 唤醒） */
  compactWaiter: { resolve: (result: ZcodeCompactTerminal) => void; timer: NodeJS.Timeout } | null
  selection: ZcodeModelSelection | null
  observedModel?: string
  appliedThinking: ThinkingLevel | undefined
  currentModelLabel: () => string | undefined
  resetContextTurnState: () => void
  wakeCompactWaiter: (result: ZcodeCompactTerminal) => void
  waitCompactTerminal: (timeoutMs: number) => Promise<ZcodeCompactTerminal>
  reportContextUsage: (patch: ContextUsagePatch, opts?: { provider?: boolean }) => void
  emitCompactEvent: () => void
  maybeEmitUsageFallback: (rawUsage: unknown) => void
}

export interface ZcodeBgState {
  readonly bgLedger: ZcodeBackgroundLedger
  /** 等待态：回合段已正常结束、台账里还有后台任务，等 CLI 回调续跑 */
  waitingBg: boolean
  /** 竞态 1：最近一次「回合在飞时后台任务进入终态」的时间戳（回调回合可能已在 CLI 排队） */
  lastBgTerminalAt: number
  /** 本次进入后台等待态的时间戳（等待快照 since 锚点） */
  bgWaitSince: number
  /** 竞态 1 宽限定时器：回合刚结束、台账已空，短等 CLI 的回调回合开口再收尾 */
  bgGraceTimer: NodeJS.Timeout | undefined
  bgGraceEnded: { response: string; ok: boolean; error?: string; delegationText?: string } | null
  /** 开窗回合的 turnId（startBgGraceTimer 记）：窗口内迟到的同 turnId 工具结果允许穿过旧帧过滤补登记 */
  bgGraceTurnId: string
  /** 「后台启动迹象」判定输入（每回合段经 resetBgStartHints 重置）：最近工具启动时刻 /
   *  启动后是否已有结果 / 是否见过后台启动文案——成功终态先于后台登记时的迟到窗口开关 */
  bgLastToolStartAt: number
  bgGotResultSinceStart: boolean
  bgSawStartText: boolean
  /** 竞态 2 排水定时器：等待态中最后一个任务已移除但 CLI 不发回调，到点自动收尾 */
  bgDrainTimer: NodeJS.Timeout | undefined
  /** M4 唯一后台等待监测句柄（经宿主 MonitorManager 或独立单次实例裁决，绝不保留双定时器） */
  bgWaitController: BackgroundWaitController | undefined
  bgWaitProgress: MonitorEventProgress | undefined
  bgWaitTaskLiveness: Readonly<Record<string, MonitorEventLiveness>> | undefined
  /** 本次逻辑等待周期的单调剩余总预算与排水窗起始锚点（严禁用墙钟 Date.now() 扣预算，§8 暂停冻结口径一致） */
  bgWaitRemainingBudgetMs: number | undefined
  bgWaitDrainStartedMono: number | undefined
  bgWaitDrainClock: (() => number) | undefined
  resetBgStartHints: () => void
  clearBgWaitTimers: (
    outcome?: 'settled' | 'manual-complete' | 'released',
    releaseReason?: 'superseded' | 'user-stop' | 'shutdown' | 'disposed'
  ) => void
  cancelResidualBackgroundTasks: (taskIds: readonly string[]) => void
  pushBgWaitSnapshot: () => void
  bgKindOf: (entry: ZcodeBackgroundEntry) => BackgroundTaskKind
  bgOutcomeForStatus: (status: string | undefined) => 'succeeded' | 'failed' | 'lost' | undefined
  bgObservation: (
    entry: ZcodeBackgroundEntry,
    event: BackendBackgroundObservation['event'],
    outcome?: BackendBackgroundObservation['outcome']
  ) => BackendBackgroundObservation
  emitBgMonitorSignal: (observation: BackendBackgroundObservation) => void
  startBgDrainTimer: () => void
  startBgGraceTimer: (ended: { response: string; ok: boolean; error?: string; delegationText?: string }, turnId?: string) => void
  onWaitingBgLedgerPopulated: (taskId: string, fp: string, progressed: boolean) => void
  registerBackgroundFromToolResult: (toolCallId: string, toolName: string, content: unknown) => string | null
  enterBgWait: () => void
  completeBackgroundWait: () => Promise<{ ok: boolean; error?: string }>
  handoverToDrain: () => void
}

export interface ZcodeTurnContext {
  config: ZcodeTurnConfig
  monitor: ZcodeMonitorState
  turn: ZcodeTurnState
  context: ZcodeContextState
  bg: ZcodeBgState
  finalizeLogicalTurn: (
    ended: ZcodeTurnEndPayload,
    opts?: { suppressFinal?: boolean; waitOutcome?: 'settled' | 'manual-complete' | 'released' }
  ) => void
  handleTurnEnd: (r: { response: string; ok: boolean; error?: string }, opts?: { force?: boolean }, turnId?: string) => void
  startCallbackTurn: () => void
  attachBgWaitController: () => void
  queryZcodeBackgroundTask: (taskId: string, signal?: AbortSignal) => Promise<BackgroundTaskQueryResult | null>
  detachDegraded: (reason?: string) => void
  /**
   * 撤销本连接全部在途权限请求（events.ts 装配真实实现，之前是零开销空操作）：
   * 回合段收尾/切回合/用户停止时调用，撤销只是 abort 撤销信号并停发回包，不伪造协议帧。
   */
  revokeOpenPermissions: (reason?: unknown) => void
}
