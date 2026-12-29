// 执行内核（批次 2）：会话安装 / 回合身份 / 启动句柄 / 失效 / 退出确认原语的状态唯一所有者。
// 设计与迁移归属见 docs/plan/runner-decomposition.md §5.1/§6.2；TaskRunner 保留编排与外部门面，
// 经窄端口回调业务侧（pushTask、工作流态清扫、事件组装），绝不反向依赖 runner。
// 内核边界：只管身份签发、登记、失效、退出确认原语——业务裁决（prompt、委派、通知、
// pipeline 结算）一律留在 runner 编排层（被否决的「上帝内核」见 §4.5）。
import type { ExecutionOwner, Task, TaskStatus } from '../../shared/types'
import { sameExecutionOwner, type TaskExpectation } from '../store'
import type { BackendSession, BackendSessionEvents, BackendTurnResult, BackendTurnStamp } from '../backends/types'
import { runCondition, type RunClaim, type TurnRecord } from './identity'
import { SessionTurnRouter } from './session-turn-router'
import { awaitCleanup, checkedCleanup, strictCleanup } from './cleanup'
import { TurnLifecycle, type EventGateToken } from '../turn-lifecycle'
import { sameWorktreePath } from '../git'
import {
  MonitorManager,
  applicableBudgets,
  turnStrategy,
  type MonitorClock,
  type MonitorEnd,
  type MonitorHandle,
  type MonitorReasonCode,
  type MonitorSignal,
  type MonitorSignalPort,
  type MonitorSnapshot,
  type MonitorStrategy
} from './monitor'
import { waitTotalCapMs } from './wait-policy'

/** 回合事件组装请求（批次 2 由 runner 的 makeTurnEvents 提供，批次 3 后由 turn-events 模块提供） */
export interface TurnEventsRequest {
  taskId: string
  router: SessionTurnRouter
  claim: RunClaim
  token: EventGateToken
  stamp: BackendTurnStamp
  onTurnEnd?: (r: BackendTurnResult) => void
  /** 回合作废登记钩子：事件工厂在此交出「作废本回合事件批」的回调，内核挂到
   *  TurnRecord.onRevoked 上——路由器任何 revoke（新回合顶替/放弃/退役）自动收口批，
   *  结构上杜绝遗留 BoundedEventBatcher 令 isIdle() 永久 false。 */
  onRevokeRegister?: (fn: () => void) => void
  /** 可选同步事件观测钩子（在批缓冲与 abandonTurn 之前触发，供 sendTurn 断链恢复捕获本回合是否已有工具/输出副作用） */
  onObservedEvent?: (event: Omit<import('../../shared/types').TaskEvent, 'seq'>) => void
}

/** closeSession 的退役会话暂存条目（批次 5 起台账归 execution/termination.ts 唯一所有，
 *  内核只经 retainRetiredSession 端口上报候选，判定与落账都在协调器单点） */
export interface RetiredSessionEntry {
  taskId: string
  session: BackendSession
  closing?: Promise<void>
  closed: boolean
}

/** 会话释放台账条目：同会话重复登记复用在途 promise；失败保留 release 供重试；完成摘账（I7.4） */
export interface WorktreeSessionRelease {
  workdir: string
  promise: Promise<void>
  release: () => Promise<void>
  failed: boolean
}

/**
 * 回合空转上限：等待终态期间「没有任何事件」（文本增量/工具/状态）达到该时长才判超时。
 * 有事件即续命——真实 agent 一个回合跑十几分钟很正常，固定总时长会把还在工作的回合误杀。
 * 预算来源经端口注入（runner 的 turnBudgetMs：测试 env > 设置，dsh 按固定总预算）。
 */
const turnTimeoutError = (budgetMs: number): BackendTurnResult =>
  ({ ok: false, response: '', error: `回合超时（${Math.round(budgetMs / 60000)} 分钟无进展，已停止本回合）` })
export { turnTimeoutError }

const turnTotalCapError = (totalCapMs: number): BackendTurnResult =>
  ({ ok: false, response: '', error: `回合超时（已达总时长上限 ${Math.round(totalCapMs / 60000)} 分钟，已停止本回合）` })

/** M6（§11.2 / I09）：非超时等待释放的结构化结果，与空转超时彻底拆离，绝不伪装成「回合超时」 */
export type WatchdogReleaseCause = 'superseded' | 'user-stop' | 'shutdown' | 'disposed'

export function turnReleasedResult(cause: WatchdogReleaseCause): BackendTurnResult {
  const error = cause === 'superseded'
    ? '回合已被新追问取代'
    : cause === 'user-stop'
      ? '回合已由用户停止'
      : cause === 'shutdown'
        ? '应用正在关闭，回合等待已释放'
        : '回合等待已释放'
  return { ok: false, response: '', error }
}

export const toolIdleBudgetMs = (budgetMs: number): number =>
  budgetMs < 60_000 ? budgetMs * 3 : Math.max(budgetMs * 3, 30 * 60_000)

function createKernelFallbackClock(): MonitorClock {
  return {
    monotonicNow: () => Date.now(),
    wallNow: () => Date.now(),
    schedule(delayMs, callback) {
      const clamped = Math.max(0, delayMs)
      const timer = setTimeout(callback, clamped > 0 ? Math.ceil(clamped) : 0)
      return { cancel: () => clearTimeout(timer), timer }
    }
  }
}

interface WatchdogRecord {
  /** 兼容投影：只读返回底层 MonitorManager 当前唯一物理定时器（零第二套独立定时器） */
  readonly timer: unknown
  /** 观察信号的身份：taskId + 每次武装递增的 attempt（同一运行内重新武装不得与上一次的观察记录相撞）；
   *  runId 在武装时冻结（运行归属先于武装建立），通知时不重读当前归属，旧记录的信号不会带上新运行的 runId */
  taskId: string
  attempt: number
  runId?: string
  claim?: RunClaim
  monitorId?: string
  handle?: MonitorHandle
  /** 本回合在途具名工具调用的子监测句柄（kind:'tool-call'），随回合收口一并释放，绝不泄漏 activeOwnerCount */
  toolMonitors: Map<string, MonitorHandle>
  /** 非宿主 enforce（独立单测 / shadow / off）时的作用域局部 MonitorManager，结束后立即 dispose */
  localManager?: MonitorManager
  useHostManager: boolean
  /** §11.2 拆解出口 1：仅解除调用方等待承诺（绝不调用 onFire、绝不产出超时错误） */
  releaseWaiter: (cause: WatchdogReleaseCause) => void
  /** §11.2 拆解出口 2：真正的空转/总上限到期裁决（换代→onFire→停会话/句柄→以超时错误决议等待方） */
  expireByIdleBudget: (source: 'timer' | 'sweep', end?: MonitorEnd, snapshot?: MonitorSnapshot) => void
  /** 兼容旧字段名：仅保留给显式空转裁决 */
  expire: (cause: 'timer' | 'sweep') => void
  budgetMs: number
  lastActivity: number
  pausedAt?: number
  pauseReasons: Set<string>
  tools: Set<string>
  anonymousTools: number
  extended: boolean
  activitySeq: number
  settled: boolean
  localClosing: boolean
}

/**
 * 内核端口：每个端口都是单个动作，不暴露任何 Map（窄端口注入，非「Context 袋」，§4.2）。
 * execution/* → runner.ts 反向 import 严禁；需要回调一律经此注入（§5.2）。
 */
export interface ExecutionKernelPorts {
  /** 看门狗观察端口（只读观察，缺省零开销）：与 RunnerPorts / 适配器用同一个 MonitorSignalPort 形状，调用方直接传 manager.port */
  monitorSignal?: MonitorSignalPort
  /** M6 宿主唯一监测器：turn 处于 enforce 时作为回合看门狗的唯一裁决者（零局部定时器） */
  monitorManager?: MonitorManager
  /** M6 显式后台等待交接探针（零墙钟猜测）：仅用于 turn 降级时区分单降交接/双降退场/无后台等待 */
  backgroundWaitHandoverState?: (taskId: string, runId?: string) => 'active' | 'downgraded' | 'none'
  /** 可选回合绝对总上限覆盖（ms）；缺省时常规流式回合取 max(waitTotalCapMs(), toolIdleBudgetMs(budgetMs))，dsh 取 turnBudgetMs */
  turnTotalCapMs?(taskId: string): number | undefined
  /** M6 宿主结构化结束事件回调（仅 enforce 下在裁决/取代/停止时触发，经 emitHostMonitorEvent 独立写入口落盘） */
  onTurnMonitorEnd?(taskId: string, end: MonitorEnd, snapshot: MonitorSnapshot, claim?: RunClaim): void
  /** 持久层只读探针：isCurrentRun 与 bumpTurnGen 的状态同步（不持有 TaskStore 引用） */
  matches(taskId: string, expected: TaskExpectation): boolean
  status(taskId: string): TaskStatus | undefined
  /** releaseWorktreeSessions 的终态/身份核对快照（只读三字段，不暴露整表） */
  taskSnapshot(taskId: string): Pick<Task, 'status' | 'runId' | 'executionOwner'> | undefined
  /** 回合预算（runner：测试 env > 设置；dsh 固定总预算） */
  turnBudgetMs(taskId: string): number
  toolGraceEnabled?(taskId: string): boolean
  onToolGrace?(taskId: string, budgetMs: number): void
  /** 会话安装/回收后的广播（runner：pushTask） */
  onSessionInstalled(taskId: string): void
  /** 工作流态清扫（runner 单点实现：权限在飞/doom 窗/嗅探与拒单账/worker 编号预留）；
   *  scope 显式列出本次要清的半部——五个清扫位各自的原语义逐位保持，不偷偷扩大 */
  purgeTaskWorkflowState(taskId: string, scope: { permissions?: boolean; delegationLedger?: boolean; workerIndex?: boolean }): void
  /** 事件批 drain（批次 3a 起委托 EventPump.close；批次 2 曾由 runner 实现 closeEventBatches） */
  drainEvents(taskId: string, timeoutMs?: number): Promise<boolean>
  /** 回合事件组装（批次 2 由 runner 提供 makeTurnEvents，批次 3 后由 turn-events 模块提供） */
  composeTurnEvents(req: TurnEventsRequest): BackendSessionEvents
  /** closeSession 的平台会话保留候选（批次 5 起经 termination 协调器：meetingId 判定
   *  与 retiredProviderSessions 台账都在协调器单点，内核只上报不落账） */
  retainRetiredSession(key: string, entry: RetiredSessionEntry): void
  /** 孤儿启动句柄兜底（runner：executor.registerCleanup） */
  registerOrphanLaunchCleanup(key: string | undefined, action: () => Promise<void>): Promise<void>
}

/** 任务级执行态清扫位（F2 统一清单）：内核持有状态的单点收口。
 *  新增任务级执行态必须登记进 sweepTaskExecutionState 的固定次序里，五个清扫位自动跟随；
 *  工作流态（runner 侧）经 ports.purgeTaskWorkflowState 单点回调。 */
export interface TaskSweepOptions {
  /** 看门狗处置（§11.2 拆解）：
   *  - release=解除等待承诺（取消/立即发送/终止协调等非超时路径，绝不调用 onFire 或产出超时结果）；
   *  - expire=真正空转超时裁决（仅保留给显式空转裁决与历史兼容）；
   *  - disarm=静默拆除（不决议等待方，forget/shutdown 生命周期边界用） */
  watchdog?: 'release' | 'expire' | 'disarm'
  /** watchdog='release' 时的结构化释放原因（I09：superseded / user-stop / disposed / shutdown） */
  watchdogReleaseCause?: WatchdogReleaseCause
  /** 作废在飞回合回调（bumpTurnGen：换代 + 状态同步 + 清会话主） */
  invalidateTurns?: boolean
  /** 清重试定时器（clearTimeout + 摘除） */
  retry?: boolean
  /** 摘运行认领 */
  claim?: boolean
  /** 摘启动句柄 */
  launch?: boolean
  /** 会话登记处置：drop=摘 sessions/sessionWorkdirs 并退役路由；retireOnly=仅退役路由
   *  （会话登记留给终止协调按身份摘除，批次 5 前的 terminateSession 语义） */
  session?: 'drop' | 'retireOnly'
  /** 工作流态清扫（经端口回调 runner 单点实现） */
  workflow?: { permissions?: boolean; delegationLedger?: boolean; workerIndex?: boolean }
  /** 生命周期门处置：dispose=作废并保留 Map 项（cancel/retireExecutionState 原语义，
   *  含「不存在则惰性创建再作废」）；disposeDrop=作废并摘除（forget/shutdown 原语义） */
  lifecycle?: 'dispose' | 'disposeDrop'
}

export class ExecutionKernel {
  private readonly ports: ExecutionKernelPorts
  /** taskId → 安装的 provider 会话（与 sessionWorkdirs 成对增删，I1.5） */
  readonly sessions = new Map<string, BackendSession>()
  /** 会话绑定的工作目录（安装该会话时 backend.start 用的 cwd）。续链换基线后
   *  task.workdir 变更，followUp 凭它发现内存会话还跑在旧目录，强制走 resume 重建。 */
  readonly sessionWorkdirs = new Map<string, string>()
  readonly worktreeSessionReleases = new Map<BackendSession, WorktreeSessionRelease>()
  /** Runs this runner committed to. Only a committed claim may start a backend
   *  or authorize a later write; the durable record is the tie-breaker. */
  readonly claims = new Map<string, RunClaim>()
  /** Per-session turn router: the single place that maps an adapter callback to
   *  a turn. Turn records are immutable; only the routing pointer moves. */
  readonly sessionTurns = new WeakMap<BackendSession, SessionTurnRouter>()
  /** Turn sequence for stamp ids (monotonic across sessions of one runner). */
  private turnSeq = 0
  /** 看门狗武装序号：只用于观察信号的 target.attempt，不参与任何裁决 */
  private watchdogAttempt = 0
  /** M6 分种单降兜底表：仅当 turn 被降级而权威 background-task 仍在 enforce 托管时登记，
   *  后台正常结束或异常退场调用 resumeWatchdog(taskId, 'bg-wait', runId) 且 runId 匹配时启动有界兜底（绝不树杀后台子进程），杜绝回调回合静默永挂 */
  private readonly degradedBgWaitWaiters = new Map<string, {
    runId?: string
    armFallback: () => void
    resolve: (cause?: WatchdogReleaseCause) => void
    clearTimer: () => void
  }>()
  /** M6 单次 stop 共享表：看门狗超时已发出的 session.stop() 在同代 closeSession 中复用同一次 Promise，不重发第二次 stop RPC */
  private readonly timeoutStoppedSessions = new WeakMap<BackendSession, { generation: number; promise: Promise<unknown> }>()
  readonly turnStartObservers = new Map<string, (identity: { taskId: string; runId: string; turnId: string }) => void>()
  /** 启动即注册的中止与后台等待控制句柄（一次性 CLI 在 session 返回前就要能取消、无损 detach 或跳过后台等待） */
  readonly launchHandles = new Map<string, { stop: () => void | Promise<unknown>; detach?: (reason?: string) => void | Promise<unknown>; completeBackgroundWait?: () => Promise<{ ok: boolean; error?: string }> }>()
  /** 启动句柄的回合/运行归属（与 launchHandles 同进同退）：按回合或 claim 精确清账，
   *  防旧回合句柄把后继回合/自动重试的收尾清账误删，也防「followUp 永不清理」泄漏。 */
  private readonly launchOwners = new Map<string, { claim: RunClaim; turnId: string }>()
  /** Delayed provider retries must be cancellable and must not outlive shutdown. */
  readonly retryTimers = new Map<string, NodeJS.Timeout>()
  /** 回合空转看门狗：等待终态期间任务有新事件即续命，长时间无进展才判超时 */
  readonly turnWatchdogs = new Map<string, WatchdogRecord>()
  /** Lifecycle gate: prevents abandoned-turn callbacks from resolving a newer waiter. */
  /** One gate/lifecycle per task. The Task remains the durable compatibility
   * record; these objects only own in-memory callback admission state. */
  readonly turnLifecycles = new Map<string, TurnLifecycle>()

  constructor(ports: ExecutionKernelPorts) {
    this.ports = ports
  }

  // ---------------------------------------------------------------- 身份签发

  /** Resolve a caller-supplied run id to the claim this kernel committed.
   *  A run id this runner never claimed cannot authorize turns or writes.
   *  传入凭证对象时按运行号与归属比对，返回登记的那一份：回合事件按登记对象准入，
   *  拿内容相同的副本开回合，回复会被全部丢弃，直到空转超时。 */
  claimForRun(taskId: string, expected?: string | RunClaim): RunClaim | undefined {
    const claim = this.claims.get(taskId)
    if (!claim || expected === undefined) return claim
    if (typeof expected === 'string') return claim.runId === expected ? claim : undefined
    return expected.taskId === taskId && claim.runId === expected.runId && sameExecutionOwner(claim.owner, expected.owner) ? claim : undefined
  }

  /** True while the exact claimed Run is still the committed running one. */
  isCurrentRun(claim: RunClaim | undefined): claim is RunClaim {
    return !!claim && this.ports.matches(claim.taskId, runCondition(claim))
  }

  setClaim(taskId: string, claim: RunClaim) {
    this.claims.set(taskId, claim)
  }

  /** 续聊认领新 Run 后，若该任务已挂载空闲常驻会话，将其路由的 lastClaim 同步过户到新 Run：
   *  确保准备阶段（openTurn 之前）发生 terminateTask 时，会话归属校验能识别它属于本次 Run，
   *  同时也让迟到的旧 Run 终止在准备阶段即被 I1.2 拦住。 */
  adoptIdleSessionClaim(taskId: string, claim: RunClaim) {
    const session = this.sessions.get(taskId)
    if (!session) return
    const router = this.sessionTurns.get(session)
    if (router && !router.hasOpenTurn()) router.lastClaim = claim
  }

  dropClaim(taskId: string) {
    this.claims.delete(taskId)
  }

  dropClaimIfCurrent(taskId: string, claim: RunClaim) {
    if (this.claims.get(taskId) === claim) this.claims.delete(taskId)
  }

  nextTurnSeq(): number {
    return ++this.turnSeq
  }

  // ---------------------------------------------------------------- 登记与路由

  lifecycle(taskId: string) {
    let lifecycle = this.turnLifecycles.get(taskId)
    if (!lifecycle) {
      lifecycle = new TurnLifecycle({ taskId, initialStatus: this.ports.status(taskId) ?? 'queued' })
      this.turnLifecycles.set(taskId, lifecycle)
    }
    return lifecycle
  }

  sessionOf(taskId: string): BackendSession | undefined {
    return this.sessions.get(taskId)
  }

  workdirOf(taskId: string): string | undefined {
    return this.sessionWorkdirs.get(taskId)
  }

  claimOf(taskId: string): RunClaim | undefined {
    return this.claims.get(taskId)
  }

  routerOf(session: BackendSession): SessionTurnRouter | undefined {
    return this.sessionTurns.get(session)
  }

  launchHandleOf(taskId: string) {
    return this.launchHandles.get(taskId)
  }

  dropLaunchHandle(taskId: string) {
    this.launchHandles.delete(taskId)
    this.launchOwners.delete(taskId)
  }

  /** 按回合清账：只删仍归该回合的那个句柄（迟到收尾不得误删后继回合的句柄） */
  dropLaunchHandleForTurn(taskId: string, turnId: string) {
    if (this.launchOwners.get(taskId)?.turnId !== turnId) return
    this.dropLaunchHandle(taskId)
  }

  /** 按运行归属清账：只删仍归该 claim（同 runId + 同 executionOwner）的句柄。
   *  旧代码先摘 claim/runId 再清句柄，`isCurrentRun` 守卫会失效导致漏清——
   *  本方法不看持久层当前状态，直接按捕获的运行身份判定。 */
  dropLaunchHandleForClaim(taskId: string, claim: RunClaim) {
    const owner = this.launchOwners.get(taskId)
    if (!owner) {
      // 归属未知（历史遗留/无 claim 路径）：退化为按任务直接清账
      this.launchHandles.delete(taskId)
      return
    }
    if (owner.claim === claim || (owner.claim.runId === claim.runId && sameExecutionOwner(owner.claim.owner, claim.owner))) {
      this.dropLaunchHandle(taskId)
    }
  }

  /** 终态兜底安全网：句柄仍在但归属已不是当前运行（或归属不可考）时清账 */
  dropLaunchHandleIfStale(taskId: string) {
    if (!this.launchHandles.has(taskId)) return
    const owner = this.launchOwners.get(taskId)
    if (!owner || !this.isCurrentRun(owner.claim)) this.dropLaunchHandle(taskId)
  }

  registerTurnStartObserver(runId: string, observer: (identity: { taskId: string; runId: string; turnId: string }) => void) {
    this.turnStartObservers.set(runId, observer)
  }

  dropTurnStartObserver(runId: string) {
    this.turnStartObservers.delete(runId)
  }

  hasRetryTimer(taskId: string): boolean {
    return this.retryTimers.has(taskId)
  }

  armRetryTimer(taskId: string, timer: NodeJS.Timeout) {
    this.retryTimers.set(taskId, timer)
  }

  sessionCount(): number {
    return this.sessions.size
  }

  launchCount(): number {
    return this.launchHandles.size
  }

  /** 会话级通道（一个 BackendSession 一个，交给适配器后不再改变）：把适配器回调
   * 连同它携带的回合身份交给路由器。身份不明的回调在这里被丢弃，不会被记到
   * "当前回合"头上。 */
  sessionChannel(router: SessionTurnRouter): BackendSessionEvents {
    const pick = (stamp?: BackendTurnStamp) => router.resolve(stamp)
    return {
      openPromptPrediction: stamp => stamp ? pick(stamp)?.events.openPromptPrediction?.() : undefined,
      onEvent: (e, stamp) => { pick(stamp)?.events.onEvent(e) },
      onHeartbeat: (stamp) => { pick(stamp)?.events.onHeartbeat?.() },
      onTurnActivity: (detail, stamp) => { pick(stamp)?.events.onTurnActivity?.(detail) },
      onTurnMonitorStart: (request, stamp) => pick(stamp)?.events.onTurnMonitorStart?.(request),
      onTurnEnd: (r, stamp) => { pick(stamp)?.events.onTurnEnd(r) },
      onPermission: (req, stamp) => {
        const record = pick(stamp)
        return record?.events.onPermission?.(req) ?? Promise.resolve({ decision: 'deny' as const })
      },
      onSessionId: (sessionId, stamp) => { pick(stamp)?.events.onSessionId?.(sessionId) },
      onBackgroundWait: (wait, stamp) => { pick(stamp)?.events.onBackgroundWait?.(wait) },
      onMonitorSignal: (signal, stamp) => { pick(stamp)?.events.onMonitorSignal?.(signal) },
      onBackgroundWaitStart: (request, stamp) => pick(stamp)?.events.onBackgroundWaitStart?.(request),
      onContextUsage: (usage, stamp) => { pick(stamp)?.events.onContextUsage?.(usage) },
      onRuntimeHint: (hint, stamp) => { pick(stamp)?.events.onRuntimeHint?.(hint) },
      onLaunch: (handle) => {
        const record = router.current()
        // 辅助回合（已终态会话上的总结轮）不继承运行归属：既不误杀总结轮进程，
        // 也不写入 launchHandles / executor.cleanups（否则 isIdle 永久 false）。
        if (record?.auxiliary === true) return
        if (!record || !this.isCurrentRun(record.claim) || !this.lifecycle(record.taskId).accepts(record.token)) {
          const claim = record?.claim ?? router.lastClaim
          void this.ports.registerOrphanLaunchCleanup(claim ? `${claim.taskId}:${claim.runId}` : undefined, () => checkedCleanup(() => handle.stop()))
          return
        }
        this.launchHandles.set(record.taskId, handle)
        this.launchOwners.set(record.taskId, { claim: record.claim, turnId: record.stamp.id })
        this.lifecycle(record.taskId).registerLaunch(handle.stop)
      }
    }
  }

  /** 开启一个回合：身份一经创建即冻结，之后只读。 */
  openTurn(
    taskId: string,
    router: SessionTurnRouter,
    claim: RunClaim,
    generation: number,
    sessionOwner: string | undefined,
    onTurnEnd?: (r: BackendTurnResult) => void,
    onObservedEvent?: (event: Omit<import('../../shared/types').TaskEvent, 'seq'>) => void
  ): TurnRecord {
    const seq = router.nextSeq()
    const stamp: BackendTurnStamp = Object.freeze({
      seq,
      id: `turn_${taskId}_${generation}_${this.nextTurnSeq()}_${Math.random().toString(36).slice(2, 8)}`
    })
    const token: EventGateToken = Object.freeze({ generation, sessionOwner })
    // 回合被撤销（顶替/放弃/退役）时同步作废本回合事件批：事件工厂在组装期交出回调，
    // 记录一经创建即冻结，闭包集合在 openTurn 内一次性收齐。
    const revokers: Array<() => void> = []
    const events = this.ports.composeTurnEvents({
      taskId, router, claim, token, stamp, onTurnEnd,
      onRevokeRegister: (fn) => { revokers.push(fn) },
      ...(onObservedEvent ? { onObservedEvent } : {})
    })
    const record: TurnRecord = {
      taskId, seq, stamp, generation, claim, token, events,
      onRevoked: () => { for (const revoke of revokers) revoke() }
    }
    router.lastClaim = claim
    router.openTurn(record)
    const observer = this.turnStartObservers.get(claim.runId)
    observer?.({ taskId, runId: claim.runId, turnId: stamp.id })
    return record
  }

  /** 会话仍是当前运行、且能证明新回合归属时，才允许在同一连接上开新回合。 */
  sessionMayOpenNewTurn(session: BackendSession): boolean {
    const router = this.sessionTurns.get(session)
    if (!router) return false
    return session.turnScoped === true && router.mayOpenNewTurn()
  }

  /** 关掉一个连接的归属：之后它吐出的任何回调都不再被采纳。 */
  retireSession(session: BackendSession, reason: 'closed' | 'replaced' = 'closed') {
    this.sessionTurns.get(session)?.retire(reason)
  }

  /**
   * 会话安装唯一入口（I1.1；§1.2 三处逐字拷贝的六步序列在此收口：原 run()、
   * startIsolatedTurn()、followUp() resume 分支）。调用前置条件：持久绑定已成功
   * （store.updateIf + runCondition；绑定失败走 closeLateSession，会话绝不进内存表）。
   * 次序固定：setSessionOwner → attachSession → router.legacy/owner → sessionTurns
   * → sessions → sessionWorkdirs → 广播；新增安装步骤只改这里。
   */
  installSession(input: { taskId: string; session: BackendSession; router: SessionTurnRouter; generation: number; workdir: string }): void {
    const life = this.lifecycle(input.taskId)
    life.gate.setSessionOwner(input.session.sessionId)
    void life.attachSession({ generation: input.generation, sessionOwner: input.session.sessionId }, input.session)
    // 适配器声明了回合身份才允许在同一连接上继续跑回合；否则连接一旦失去
    // 归属确定性（有回合没收终态就被放弃）就必须重建。
    input.router.legacy = input.session.turnScoped !== true
    input.router.owner = input.session.sessionId
    this.sessionTurns.set(input.session, input.router)
    this.sessions.set(input.taskId, input.session)
    this.sessionWorkdirs.set(input.taskId, input.workdir)
    this.ports.onSessionInstalled(input.taskId)
  }

  /** 摘除任务的会话登记并退役其路由（不 清 claim/工作流账——调用方自行编排）。
   *  返回被摘除的会话；无登记时返回 undefined。 */
  dropInstalledSession(taskId: string, reason: 'closed' | 'replaced' = 'closed'): BackendSession | undefined {
    const session = this.sessions.get(taskId)
    this.sessions.delete(taskId)
    this.sessionWorkdirs.delete(taskId)
    if (session) this.retireSession(session, reason)
    return session
  }

  /** 仅当登记仍是传入会话时摘除（终止协调按身份防误摘，I1.2） */
  dropSessionIfCurrent(taskId: string, session: BackendSession) {
    if (this.sessions.get(taskId) !== session) return
    this.sessions.delete(taskId)
    this.sessionWorkdirs.delete(taskId)
  }

  // ---------------------------------------------------------------- 失效

  /** 释放看门狗关联的全部 tool-call 子监测与局部管理器，确保零残留定时器与 activeOwnerCount 归零 */
  private cleanupWatchdogResources(w: WatchdogRecord, reason: MonitorReasonCode) {
    for (const toolHandle of w.toolMonitors.values()) {
      try { toolHandle.release(reason, { skipEvaluation: true }) } catch {}
    }
    w.toolMonitors.clear()
    if (w.localManager) {
      const local = w.localManager
      w.localManager = undefined
      try { local.dispose(reason) } catch {}
    }
  }

  /** 当前任务是否存在在途未结算的宿主回合看门狗（供单裁决者代理核验与零预算防发前守卫使用） */
  hasActiveWatchdog(taskId: string): boolean {
    const w = this.turnWatchdogs.get(taskId)
    return !!w && !w.settled
  }

  /** 当前在途回合看门狗的唯一 monitorId（单裁决者代理复用） */
  watchdogMonitorId(taskId: string): string | undefined {
    const w = this.turnWatchdogs.get(taskId)
    return w && !w.settled ? w.monitorId : undefined
  }

  /** 看门狗静默拆除（不裁决超时、不决议等待方）：normal completion / forget / 换哨兵等生命周期边界用 */
  disarmWatchdog(taskId: string, cause: WatchdogReleaseCause = 'disposed') {
    const prevDegraded = this.degradedBgWaitWaiters.get(taskId)
    if (prevDegraded) {
      prevDegraded.clearTimer()
      this.degradedBgWaitWaiters.delete(taskId)
    }
    const w = this.turnWatchdogs.get(taskId)
    if (!w || w.settled) return
    w.settled = true
    w.localClosing = true
    this.turnWatchdogs.delete(taskId)
    try { w.handle?.release(cause, { skipEvaluation: true }) } catch {}
    this.cleanupWatchdogResources(w, cause)
    this.emitWatchdogSignal(w, () => ({ kind: 'control', control: 'release', releaseReason: cause }))
  }

  /** §11.2 拆解出口 1：仅解除调用方等待承诺（取消 / 立即发送 / 终止协调 / 关机），绝不调用 onFire 或产出虚假超时 */
  releaseWaiter(taskId: string, cause: WatchdogReleaseCause = 'disposed'): boolean {
    const degraded = this.degradedBgWaitWaiters.get(taskId)
    if (degraded) {
      degraded.clearTimer()
      this.degradedBgWaitWaiters.delete(taskId)
      if (cause !== 'shutdown') degraded.resolve(cause)
      return true
    }
    const w = this.turnWatchdogs.get(taskId)
    if (!w || w.settled) return false
    w.releaseWaiter(cause)
    return true
  }

  /** §11.2 拆解出口 2：真正的空转/总上限超时到期裁决（换代 → onFire → 停会话/启动句柄 → 以超时错误决议等待方） */
  expireByIdleBudget(taskId: string, source: 'timer' | 'sweep' = 'sweep'): boolean {
    const w = this.turnWatchdogs.get(taskId)
    if (!w || w.settled) return false
    w.expireByIdleBudget(source)
    return true
  }

  /** 兼容旧门面：显式空转裁决（取消/立即发送/终止协调均已迁至 releaseWaiter，绝不再借道本方法） */
  expireWatchdog(taskId: string) {
    this.expireByIdleBudget(taskId, 'sweep')
  }

  bumpTurnGen(taskId: string) {
    const life = this.lifecycle(taskId)
    // 换代即作废在飞回合：它的回调从此不再可投递，无法归属的连接标记为不可复用
    const session = this.sessions.get(taskId)
    if (session) this.sessionTurns.get(session)?.abandonOpen()
    // TurnLifecycle is the authority for callback generations. A new
    // generation starts ownerless so synchronous start callbacks can be
    // admitted; the session owner is installed as soon as start resolves.
    const gen = life.invalidate()
    life.gate.setStatus(this.ports.status(taskId) ?? 'queued')
    life.gate.setSessionOwner(undefined)
    return gen
  }

  /** 任务级执行态统一清扫（F2 单点清单）。内核持有的任务键状态只在这里摘除；
   *  固定次序：watchdog → invalidateTurns → retry → claim → launch → session →
   *  workflow(端口) → terminal → lifecycle。各清扫位的组合见 runner 侧调用点。 */
  sweepTaskExecutionState(taskId: string, o: TaskSweepOptions = {}): void {
    if (o.watchdog === 'release') this.releaseWaiter(taskId, o.watchdogReleaseCause ?? 'disposed')
    else if (o.watchdog === 'expire') this.expireByIdleBudget(taskId, 'sweep')
    else if (o.watchdog === 'disarm') this.disarmWatchdog(taskId)
    if (o.invalidateTurns) this.bumpTurnGen(taskId)
    if (o.retry) this.clearRetry(taskId)
    if (o.claim) this.claims.delete(taskId)
    if (o.launch) this.dropLaunchHandle(taskId)
    if (o.session === 'drop') this.dropInstalledSession(taskId)
    else if (o.session === 'retireOnly') {
      const session = this.sessions.get(taskId)
      if (session) this.retireSession(session)
    }
    if (o.workflow) this.ports.purgeTaskWorkflowState(taskId, o.workflow)
    if (o.lifecycle === 'dispose') this.lifecycle(taskId).dispose()
    else if (o.lifecycle === 'disposeDrop') {
      this.turnLifecycles.get(taskId)?.dispose()
      this.turnLifecycles.delete(taskId)
    }
  }

  // ---------------------------------------------------------------- 看门狗（M6 交权统一 MonitorManager）

  private resolveTurnTotalCapMs(taskId: string, budgetMs: number, toolGraceDisabled: boolean): number | undefined {
    const injected = this.ports.turnTotalCapMs?.(taskId)
    if (injected !== undefined && Number.isFinite(injected)) return Math.max(0, injected)
    const env = Number(process.env.AGENTDECK_TURN_TOTAL_CAP_MS)
    if (Number.isFinite(env) && env > 0) return env
    if (toolGraceDisabled) return Math.max(0, budgetMs)
    return Math.max(waitTotalCapMs(), toolIdleBudgetMs(budgetMs))
  }

  /**
   * 空转哨兵：护送一个回合的等待（M6 已交权统一 MonitorManager('turn'/'tool-call')，零第二套独立定时器）。
   * 到点先停掉进行中的回合（会话仍可续聊，不留僵尸 agent 继续在后台跑），再以超时错误裁决等待方；
   * 取消 / 立即发送 / 终止协调走 releaseWaiter(cause) 直接解阻，绝不调用 onFire 或产出超时错误。
   */
  idleSentinel(taskId: string, onFire?: (budgetMs: number) => void): { timeout: Promise<BackendTurnResult>; cancel: () => void } {
    this.disarmWatchdog(taskId)
    const budgetMs = Math.max(0, this.ports.turnBudgetMs(taskId))
    const hostManager = this.ports.monitorManager
    const useHostManager = !!hostManager && hostManager.modeFor('turn') === 'enforce'
    const localManager = useHostManager
      ? undefined
      : new MonitorManager({
          clock: createKernelFallbackClock(),
          hostInstanceId: 'kernel-watchdog-local',
          mode: { default: 'enforce' }
        })
    const activeManager = useHostManager ? hostManager! : localManager!
    const claim = this.claims.get(taskId)
    const attempt = ++this.watchdogAttempt
    const identity = { taskId, ...(claim?.runId ? { runId: claim.runId } : {}) }
    const target = { type: 'turn' as const, id: taskId, attempt }
    const ownerToken = claim?.owner?.token

    let resolveWaiterPromise: (result: BackendTurnResult) => void = () => {}
    let promiseSettled = false
    let cancelledByCaller = false
    const resolveOnce = (result: BackendTurnResult) => {
      if (promiseSettled) return
      promiseSettled = true
      resolveWaiterPromise(result)
    }
    const stopActiveHandleForDegrade = () => {
      const session = this.sessions.get(taskId)
      if (session) {
        void Promise.resolve(session.stop()).catch(() => {})
      } else {
        void Promise.resolve(this.launchHandles.get(taskId)?.stop()).catch(() => {})
      }
    }
    /** 后台等待态降级无损解阻：严格调用专用逻辑回合无损释放（detachDegradedTurn / onLaunch.detach），
     *  绝不复用会树杀传输进程的 BackendSession.detach() 或 stop()/kill() */
    const detachActiveHandleForDegrade = (reason?: string) => {
      const session = this.sessions.get(taskId)
      if (session?.detachDegradedTurn) {
        void Promise.resolve(session.detachDegradedTurn(reason)).catch(() => {})
        return
      }
      const launch = this.launchHandles.get(taskId)
      if (launch?.detach) {
        void Promise.resolve(launch.detach(reason)).catch(() => {})
      }
    }
    const timeout = new Promise<BackendTurnResult>((resolve) => {
      resolveWaiterPromise = resolve
    })

    const hasActiveTools = (rec: WatchdogRecord) =>
      (rec.tools.size > 0 || rec.anonymousTools > 0) && this.ports.toolGraceEnabled?.(taskId) !== false
    const toolGraceDisabledAtOpen = this.ports.toolGraceEnabled?.(taskId) === false
    const initialTotalCap = this.resolveTurnTotalCapMs(taskId, budgetMs, toolGraceDisabledAtOpen)

    // 哨兵只裁决自己武装的那一回合：零延迟自动重试会在上一回合收尾（finally cancel）
    // 之前就用同一 taskId 换上新看门狗，过期/释放/取消必须先核对记录身份，
    // 否则会误删后继回合的监测器——后继回合从此无人看护，永久卡在 running。（I3.1）
    const record: WatchdogRecord = {
      get timer() {
        return activeManager.activeTimerHandle()
      },
      taskId,
      attempt,
      runId: claim?.runId,
      claim,
      toolMonitors: new Map(),
      localManager,
      useHostManager,
      budgetMs,
      lastActivity: Date.now(),
      pauseReasons: new Set(),
      tools: new Set(),
      anonymousTools: 0,
      extended: false,
      activitySeq: 0,
      settled: false,
      localClosing: false,
      releaseWaiter: (cause) => {
        if (record.settled || this.turnWatchdogs.get(taskId) !== record) return
        record.settled = true
        record.localClosing = true
        this.turnWatchdogs.delete(taskId)
        // skipEvaluation:true 防止事件循环晚到（now >= deadline 但计时器未执行）时取消/立即发送被覆写成 idle-expired/capped
        try { record.handle?.release(cause, { skipEvaluation: true }) } catch {}
        const snap = record.handle?.snapshot()
        this.cleanupWatchdogResources(record, cause)
        // §11.2 / I2.3：关机边界只作废定时器与监测器，不以错误决议等待方（避免把活跃任务改写为 failed）；
        // 取消 / 立即发送 / 终止协调立即以非超时释放结果解除等待承诺，绝不调用 onFire！
        if (cause !== 'shutdown') {
          resolveOnce(turnReleasedResult(cause))
        }
        if (useHostManager && snap?.end && snap.end.exit === 'released' && (cause === 'superseded' || cause === 'user-stop')) {
          try { this.ports.onTurnMonitorEnd?.(taskId, snap.end, snap, record.claim) } catch {}
        }
        this.emitWatchdogSignal(record, () => ({ kind: 'control', control: 'release', releaseReason: cause }))
      },
      expireByIdleBudget: (source, monitorEnd, monitorSnapshot) => {
        if (record.settled || this.turnWatchdogs.get(taskId) !== record) return
        record.settled = true
        record.localClosing = true
        this.turnWatchdogs.delete(taskId)
        // 若由显式调用触发（非管理器到期回调），同步收口监测句柄防泄漏 activeOwnerCount
        if (!monitorEnd) {
          try { record.handle?.release('disposed', { skipEvaluation: true }) } catch {}
        }
        const snap = monitorSnapshot ?? record.handle?.snapshot()
        this.cleanupWatchdogResources(record, 'disposed')
        // Invalidate callbacks from the abandoned turn before stopping it. A
        // late terminal event must never settle a later retry or follow-up.
        const genAfterBump = this.bumpTurnGen(taskId)
        const effectiveBudget = record.tools.size || record.anonymousTools ? toolIdleBudgetMs(budgetMs) : budgetMs
        onFire?.(effectiveBudget)
        const session = this.sessions.get(taskId)
        if (session) {
          const stopPromise = Promise.resolve().then(() => session.stop()).catch(() => {})
          this.timeoutStoppedSessions.set(session, { generation: genAfterBump, promise: stopPromise })
        } else {
          void Promise.resolve(this.launchHandles.get(taskId)?.stop()).catch(() => {})
        }
        resolveOnce(
          monitorEnd?.exit === 'capped' && initialTotalCap !== undefined
            ? turnTotalCapError(initialTotalCap)
            : turnTimeoutError(effectiveBudget)
        )
        if (useHostManager && monitorEnd && snap) {
          try { this.ports.onTurnMonitorEnd?.(taskId, monitorEnd, snap, record.claim) } catch {}
        }
        // source 区分计时器到点（timer）与显式 sweep 到期
        this.emitWatchdogSignal(record, () => ({
          kind: 'verdict',
          verdict: {
            exit: monitorEnd?.exit ?? 'idle-expired',
            reasonCode: monitorEnd?.reasonCode ?? 'idle-budget',
            detail: source
          },
          detail: source
        }))
      },
      expire: (cause) => {
        record.expireByIdleBudget(cause)
      }
    }

    // 先挂账再 open：若 budgetMs=0 / totalMs=0 在 open() 内同步触发到期，onEnded 立即看见本记录并清理，绝不反插死句柄
    this.turnWatchdogs.set(taskId, record)
    this.emitWatchdogSignal(record, () => ({ kind: 'control', control: 'armed', detail: `budgetMs=${budgetMs}` }))

    const strategy: MonitorStrategy = {
      kind: 'turn',
      accepts: (signal) => turnStrategy.accepts(signal),
      interpret: (signal, snapshot) => turnStrategy.interpret(signal, snapshot),
      classify: (facts, snapshot) => turnStrategy.classify(facts, snapshot),
      budgets: (snapshot) => {
        const activeTools = hasActiveTools(record)
        const idleLimit = activeTools ? toolIdleBudgetMs(budgetMs) : budgetMs
        const totalCap = this.resolveTurnTotalCapMs(taskId, budgetMs, toolGraceDisabledAtOpen)
        return applicableBudgets({
          ...snapshot,
          budgets: {
            ...snapshot.budgets,
            ...(totalCap !== undefined ? { totalMs: totalCap } : {}),
            unknownMs: idleLimit,
            evidenceTtlMs: Math.max(1, idleLimit),
            ...(activeTools && !record.extended && idleLimit > budgetMs ? { quietMs: budgetMs } : { quietMs: undefined })
          }
        })
      }
    }

    const handle = activeManager.open({
      kind: 'turn',
      identity,
      target,
      ownerToken,
      authority: 'owner',
      strategy,
      budgets: {
        ...(initialTotalCap !== undefined ? { totalMs: initialTotalCap } : {}),
        unknownMs: budgetMs,
        evidenceTtlMs: Math.max(1, budgetMs)
      },
      onStateChange: (snapshot) => {
        if (record.settled || this.turnWatchdogs.get(taskId) !== record || record.pausedAt !== undefined) return
        if (snapshot.progress === 'quiet' && !record.extended && hasActiveTools(record)) {
          const limit = toolIdleBudgetMs(budgetMs)
          record.extended = true
          try { this.ports.onToolGrace?.(taskId, limit) } catch (error) { console.error('[ExecutionKernel] Tool grace notification failed', error) }
        }
      },
      onEnded: (end, endedHandle) => {
        if (record.localClosing || record.settled) return
        if (end.exit === 'idle-expired' || end.exit === 'capped') {
          record.expireByIdleBudget('timer', end, endedHandle.snapshot())
        }
      }
    })

    if (handle) {
      record.handle = handle
      record.monitorId = handle.monitorId
      if (record.settled) {
        // open() 期间同步到期：清理可能遗留的局部资源，绝不反插
        this.cleanupWatchdogResources(record, 'disposed')
      } else if (useHostManager) {
        // 宿主在途 setMode 降级（enforce → shadow/off）或外部 dispose 时不调 onEnded，只兑现 handle.ended：
        // 必须即时清理投影与 tool-call 子监测，绝不泄漏 activeOwnerCount；
        // 非关机外部释放按显式权威交接状态分流（零墙钟猜测）：
        // - 'none'：直接经 setTimeout(0) unref 兑现 turnReleasedResult(releaseCause)，让同拍已启动的 onTurnEnd/batcher.close
        //   先完成，同时保证静默适配器立即解阻不漏槽（I13）；
        // - 'downgraded'：权威 background-task owner 同拍双降，交由其 onReleased + runner.detach() 优雅退场（绝不树杀后台子进程）；
        // - 'active'：仅 turn 单降、权威 background-task 仍在 enforce 托管 → 登记 degradedBgWaitWaiters，
        //   后台正常完成交还控制权（resumeWatchdog('bg-wait')）或异常退场时立即以 background-wait-degraded 解阻，杜绝回调静默永挂；
        // - 关机边界（reasonCode === 'shutdown'）严格维持不兑现裸 sentinel 的基线契约（S03-shutdown / I2.3）。
        void handle.ended.then((end) => {
          if (record.localClosing || record.settled) return
          if (this.turnWatchdogs.get(taskId) === record) {
            const wasBgWaitPaused = record.pauseReasons.has('bg-wait')
            const handover = wasBgWaitPaused
              ? (this.ports.backgroundWaitHandoverState?.(taskId, record.runId) ?? 'none')
              : 'none'
            record.settled = true
            this.turnWatchdogs.delete(taskId)
            const releaseCause: WatchdogReleaseCause = end.reasonCode === 'shutdown'
              ? 'shutdown'
              : end.reasonCode === 'superseded'
                ? 'superseded'
                : end.reasonCode === 'user-stop'
                  ? 'user-stop'
                  : 'disposed'
            this.cleanupWatchdogResources(record, releaseCause)
            if (releaseCause !== 'shutdown') {
              if (handover === 'active') {
                let fallbackTimer: ReturnType<typeof setTimeout> | undefined
                const clearTimer = () => {
                  if (fallbackTimer !== undefined) {
                    clearTimeout(fallbackTimer)
                    fallbackTimer = undefined
                  }
                }
                const entry = {
                  runId: record.runId,
                  clearTimer,
                  resolve: (overrideCause?: WatchdogReleaseCause) => {
                    clearTimer()
                    if (cancelledByCaller || promiseSettled) return
                    const c = overrideCause ?? releaseCause
                    if (!overrideCause) detachActiveHandleForDegrade()
                    const res: BackendTurnResult = overrideCause
                      ? turnReleasedResult(c)
                      : { ...turnReleasedResult(c), endReason: 'background-wait-degraded' }
                    resolveOnce(res)
                  },
                  armFallback: () => {
                    if (cancelledByCaller || promiseSettled || fallbackTimer !== undefined) return
                    // 有界兜底窗口：允许健康回调回合在短宽限内自然收尾，静默回调超时后无损 detach（绝不树杀）并携带 background-wait-degraded 退场
                    const graceMs = Math.min(Math.max(budgetMs, 1), 300)
                    fallbackTimer = setTimeout(() => {
                      fallbackTimer = undefined
                      // 若期间同回合重新进入新的权威后台等待 B，保持挂起，绝不提前截断 B
                      if (this.ports.backgroundWaitHandoverState?.(taskId, record.runId) === 'active') return
                      if (this.degradedBgWaitWaiters.get(taskId) === entry) {
                        this.degradedBgWaitWaiters.delete(taskId)
                      }
                      entry.resolve()
                    }, graceMs)
                    fallbackTimer.unref?.()
                  }
                }
                this.degradedBgWaitWaiters.set(taskId, entry)
              } else if (handover === 'none') {
                const released: BackendTurnResult = wasBgWaitPaused
                  ? { ...turnReleasedResult(releaseCause), endReason: 'background-wait-degraded' }
                  : turnReleasedResult(releaseCause)
                const t = setTimeout(() => {
                  if (cancelledByCaller || promiseSettled) return
                  if (wasBgWaitPaused) detachActiveHandleForDegrade()
                  else stopActiveHandleForDegrade()
                  resolveOnce(released)
                }, 0)
                t.unref?.()
              }
            }
          }
        })
      }
    }

    return {
      timeout,
      cancel: () => {
        cancelledByCaller = true
        const pendingDegraded = this.degradedBgWaitWaiters.get(taskId)
        if (pendingDegraded && pendingDegraded.runId === record.runId) {
          pendingDegraded.clearTimer()
          this.degradedBgWaitWaiters.delete(taskId)
        }
        if (this.turnWatchdogs.get(taskId) !== record || record.settled) return
        this.disarmWatchdog(taskId, 'disposed')
      }
    }
  }

  /** 看门狗观察信号（只读观察）：端口缺省零开销——不构造信号、不调用任何业务探针；观察异常一律吞掉，绝不传回业务调用栈。
   *  信号正文经 thunk 传入，确认端口存在之后才构造；避免向已直连的同一宿主 MonitorManager 重复投递 */
  private emitWatchdogSignal(w: WatchdogRecord, build: () => Omit<MonitorSignal, 'identity' | 'target'>) {
    try {
      const port = this.ports.monitorSignal
      if (!port) return
      if (w.useHostManager && port === this.ports.monitorManager?.port) return
      port.deliver({ ...build(), identity: { taskId: w.taskId, runId: w.runId }, target: { type: 'turn', id: w.taskId, attempt: w.attempt } })
    } catch {}
  }

  private watchdogManagerOf(w: WatchdogRecord): MonitorManager | undefined {
    return w.useHostManager ? this.ports.monitorManager : w.localManager
  }

  /** 任务有真实有归属进展事件：刷新回合空转证据（绝不移动 totalMs 绝对上限；I3.1：只刷新当前记录） */
  touchWatchdog(taskId: string) {
    const w = this.turnWatchdogs.get(taskId)
    if (!w || w.settled) return
    w.lastActivity = w.pausedAt ?? Date.now()
    const manager = this.watchdogManagerOf(w)
    if (manager && w.monitorId) {
      const seq = ++w.activitySeq
      manager.port.deliver({
        kind: 'progress',
        identity: { taskId: w.taskId, ...(w.runId ? { runId: w.runId } : {}) },
        monitorId: w.monitorId,
        target: { type: 'turn', id: w.taskId, attempt: w.attempt },
        ownerToken: w.claim?.owner?.token,
        evidence: 'attributed-message',
        fingerprint: `turn:${w.attempt}:${seq}`
      })
    }
    this.emitWatchdogSignal(w, () => ({ kind: 'transport', evidence: 'transport' }))
  }

  /** 平台/连接心跳（I03/I05）：只记 heartbeatCount，受内核 R5 证据门禁约束绝不刷新空转截止或绝对上限 */
  recordWatchdogHeartbeat(taskId: string) {
    const w = this.turnWatchdogs.get(taskId)
    if (!w || w.settled) return
    const manager = this.watchdogManagerOf(w)
    if (manager && w.monitorId) {
      manager.port.deliver({
        kind: 'heartbeat',
        identity: { taskId: w.taskId, ...(w.runId ? { runId: w.runId } : {}) },
        monitorId: w.monitorId,
        target: { type: 'turn', id: w.taskId, attempt: w.attempt },
        ownerToken: w.claim?.owner?.token,
        evidence: 'platform-heartbeat'
      })
    }
    this.emitWatchdogSignal(w, () => ({ kind: 'heartbeat', evidence: 'platform-heartbeat' }))
  }

  observeWatchdogTool(taskId: string, data: Record<string, unknown>) {
    const w = this.turnWatchdogs.get(taskId)
    if (!w || w.settled || this.ports.toolGraceEnabled?.(taskId) === false) return
    // 工具身份字段两种写法都认：其余后端发 toolId，ZCode 适配器发 toolCallId。
    // 只认一种时 ZCode 工具会落到匿名计数，重复 started 只配到一个 result 就留下退不掉的宽限
    const rawId = data.toolId ?? data.toolCallId
    const id = typeof rawId === 'string' && rawId ? rawId : undefined
    const phase = data.phase
    const manager = this.watchdogManagerOf(w)
    const identity = { taskId: w.taskId, ...(w.runId ? { runId: w.runId } : {}) }
    if (phase === 'started') {
      if (id) w.tools.add(id)
      else w.anonymousTools++
    } else if (phase === 'result' || phase === 'completed' || phase === 'failed') {
      if (id) w.tools.delete(id)
      else w.anonymousTools = Math.max(0, w.anonymousTools - 1)
    } else return
    w.lastActivity = w.pausedAt ?? Date.now()
    // 先向 turn 监测投递 tool-phase 证据（置 liveness='alive' 并刷新 lastEvidenceAt），再开/结 tool-call 子监测：
    // 否则 manager.open(tool-call) 触发 reschedule() 时 turn 仍处 liveness='unknown' 且已读到 3x 工具宽限，
    // 会把 turn.idleDeadline 棘轮拉高至 T0+3x，工具提前结束后无法回落到正常空转预算。
    if (manager && w.monitorId) {
      const seq = ++w.activitySeq
      manager.port.deliver({
        kind: 'evidence',
        identity,
        monitorId: w.monitorId,
        target: { type: 'turn', id: w.taskId, attempt: w.attempt },
        ownerToken: w.claim?.owner?.token,
        evidence: 'tool-phase',
        detail: `${id ?? ''}:${String(phase)}:${seq}`
      })
    }
    if (phase === 'started' && id) {
      // 为具名工具调用在统一管理器里建立独立 tool-call 观测（仅记录因果链与工具周期，不抢回合裁决权）
      if (manager && manager.modeFor('tool-call') === 'enforce' && !w.toolMonitors.has(id)) {
        const toolLimit = toolIdleBudgetMs(w.budgetMs)
        try {
          const toolHandle = manager.open({
            kind: 'tool-call',
            identity,
            target: { type: 'tool-call', id, attempt: w.attempt },
            ownerToken: w.claim?.owner?.token,
            authority: 'owner',
            ...(w.monitorId ? { waitsOn: w.monitorId } : {}),
            budgets: { quietMs: w.budgetMs, stallMs: toolLimit, evidenceTtlMs: Math.max(1, toolLimit) }
          })
          if (toolHandle) {
            w.toolMonitors.set(id, toolHandle)
            manager.port.deliver({
              kind: 'evidence',
              identity,
              monitorId: toolHandle.monitorId,
              target: { type: 'tool-call', id, attempt: w.attempt },
              ownerToken: w.claim?.owner?.token,
              evidence: 'tool-phase',
              detail: `${id}:started`
            })
            if (w.pausedAt !== undefined) toolHandle.pause()
          }
        } catch {}
      }
    } else if ((phase === 'result' || phase === 'completed' || phase === 'failed') && id) {
      const toolHandle = w.toolMonitors.get(id)
      if (toolHandle && manager) {
        w.toolMonitors.delete(id)
        manager.port.deliver({
          kind: 'evidence',
          identity,
          monitorId: toolHandle.monitorId,
          target: { type: 'tool-call', id, attempt: w.attempt },
          ownerToken: w.claim?.owner?.token,
          evidence: 'tool-phase',
          detail: `${id}:${String(phase)}`
        })
      }
    }
    this.emitWatchdogSignal(w, () => ({ kind: 'transport', evidence: 'transport' }))
    this.emitWatchdogSignal(w, () => ({ kind: 'evidence', evidence: 'tool-phase', detail: `${id ?? ''}:${String(phase)}` }))
  }

  /** 暂停看门狗（支持多原因安全叠加，如 post-turn 后台等待 'bg-wait' 与外部 'manual'；暂停冻结全部预算含 totalMs） */
  pauseWatchdog(taskId: string, reason = 'manual') {
    if (reason === 'bg-wait') {
      // M6：同回合在 A 交还后的有界兜底窗口内重新进入新的权威后台等待 B 时，撤销 A 的兜底计时器并继续挂起等待 B 交还
      const pendingDegraded = this.degradedBgWaitWaiters.get(taskId)
      if (pendingDegraded) pendingDegraded.clearTimer()
    }
    const w = this.turnWatchdogs.get(taskId)
    if (!w || w.settled) return
    const wasPaused = w.pauseReasons.size > 0
    w.pauseReasons.add(reason)
    if (wasPaused) return
    w.pausedAt = Date.now()
    w.handle?.pause()
    for (const toolHandle of w.toolMonitors.values()) toolHandle.pause()
  }

  /** 恢复看门狗（所有暂停原因解除后才恢复并顺延预算；若在 bg-wait 期间 turn 已被单降，仅在同 runId 后台交还控制权时武装有界无损兜底，绝不树杀） */
  resumeWatchdog(taskId: string, reason = 'manual', runId?: string) {
    const w = this.turnWatchdogs.get(taskId)
    if (!w || w.settled) {
      if (reason === 'bg-wait') {
        const pendingDegraded = this.degradedBgWaitWaiters.get(taskId)
        if (pendingDegraded && (runId === undefined || pendingDegraded.runId === undefined || pendingDegraded.runId === runId)) {
          pendingDegraded.armFallback()
        }
      }
      return
    }
    w.pauseReasons.delete(reason)
    if (w.pauseReasons.size > 0 || w.pausedAt === undefined) return
    w.lastActivity += Math.max(0, Date.now() - w.pausedAt)
    w.pausedAt = undefined
    w.handle?.resume()
    for (const toolHandle of w.toolMonitors.values()) toolHandle.resume()
  }

  clearRetry(taskId: string) {
    const timer = this.retryTimers.get(taskId)
    if (!timer) return false
    clearTimeout(timer)
    this.retryTimers.delete(taskId)
    return true
  }

  // ---------------------------------------------------------------- 退出确认原语

  /** 会话释放台账登记（I7.4）：同会话重复登记复用在途 promise；失败保留 release；完成摘账 */
  trackSessionRelease(session: BackendSession, workdir: string, release: () => Promise<void>): Promise<void> {
    const previous = this.worktreeSessionReleases.get(session)
    if (previous && !previous.failed) return previous.promise
    const retry = previous?.release ?? release
    const entry = { workdir: previous?.workdir ?? workdir, promise: Promise.resolve().then(retry), release: retry, failed: false }
    this.worktreeSessionReleases.set(session, entry)
    void entry.promise.then(() => {
      if (this.worktreeSessionReleases.get(session) === entry) this.worktreeSessionReleases.delete(session)
    }, () => { entry.failed = true })
    return entry.promise
  }

  /**
   * Close a provider session that resolved for a Run this runner no longer
   * owns. It was never installed in memory, so it is stopped directly instead
   * of going through the task-keyed session map.
   */
  async closeLateSession(session: BackendSession, claim?: RunClaim | null) {
    let closed = false
    const cleanup = this.ports.registerOrphanLaunchCleanup(claim ? `${claim.taskId}:${claim.runId}` : undefined, async () => {
      if (closed) return
      let stopError: unknown
      try { await checkedCleanup(() => session.stop()) } catch (error) { stopError = error }
      await checkedCleanup(() => session.close())
      closed = true
      if (stopError) throw stopError
    })
    await awaitCleanup(() => cleanup)
  }

  /**
   * 会议进入 waiting_user 等已返回终态时的保活释放：
   * - 支持 detach 的后端（OpenCode Server / ZCode）：不调 stop()/close()，仅 detach 断开本地连接，
   *   同时经 retainRetiredSession（parkRetiredSession）挂入退役台账，供停止/散会/删除/结案时彻底关闭；
   * - 不支持 detach 的后端（一次性 CLI）：关闭本地句柄，保留 task.sessionId 供续聊恢复。
   * - 若任务非终态或仍有在途回合，拒绝保活释放（调用方应对其走严格 terminateTask）。
   */
  async detachTaskSession(
    taskId: string,
    timeoutMs = 4_000
  ): Promise<{ ok: boolean; error?: string; hadSession: boolean; preservedProviderSession: boolean }> {
    const s = this.sessions.get(taskId)
    if (!s) {
      // 首次 detach/close 超时或失败后，session 已从 sessions 摘除但仍挂在释放台账中；
      // 后台复查再次调用时在此继续等待在途释放或重试失败释放，确认进程已退出后摘账。
      const pendingReleases = this.sessionReleasesForTask(taskId)
      if (!pendingReleases.length) return { ok: true, hadSession: false, preservedProviderSession: false }
      const snap = this.ports.taskSnapshot(taskId)
      if (!snap || !['done', 'failed', 'cancelled'].includes(snap.status)) {
        return { ok: false, error: '任务仍在运行，不能保留会话释放', hadSession: true, preservedProviderSession: false }
      }
      const problems: string[] = []
      let preservedProviderSession = false
      for (const [session, entry] of pendingReleases) {
        const preserved = Boolean(session.detach)
        if (preserved) preservedProviderSession = true
        await strictCleanup(
          () => entry.failed ? this.trackSessionRelease(session, entry.workdir, entry.release) : entry.promise,
          preserved ? '会话断开' : '会话关闭',
          problems,
          timeoutMs
        )
      }
      return problems.length
        ? { ok: false, error: problems.join('；'), hadSession: true, preservedProviderSession }
        : { ok: true, hadSession: true, preservedProviderSession }
    }
    const snap = this.ports.taskSnapshot(taskId)
    if (!snap || !['done', 'failed', 'cancelled'].includes(snap.status) || this.sessionTurns.get(s)?.hasOpenTurn()) {
      return { ok: false, error: '任务仍在运行，不能保留会话释放', hadSession: true, preservedProviderSession: false }
    }
    const workdir = this.sessionWorkdirs.get(taskId) ?? ''
    const claim = this.claims.get(taskId) ?? this.sessionTurns.get(s)?.lastClaim
    await this.ports.drainEvents(taskId)
    if (this.sessions.get(taskId) !== s) return { ok: true, hadSession: false, preservedProviderSession: false }
    const latestSnap = this.ports.taskSnapshot(taskId)
    if (!latestSnap || !['done', 'failed', 'cancelled'].includes(latestSnap.status) || this.sessionTurns.get(s)?.hasOpenTurn()) {
      return { ok: false, error: '任务已恢复运行，放弃保留会话释放', hadSession: true, preservedProviderSession: false }
    }
    this.sweepTaskExecutionState(taskId, { invalidateTurns: true, retry: true, launch: true, workflow: { delegationLedger: true } })
    const preservedProviderSession = Boolean(s.detach)
    if (preservedProviderSession) {
      this.ports.retainRetiredSession(`${taskId}:${s.sessionId ?? claim?.runId ?? latestSnap.runId ?? 'detached'}`, { taskId, session: s, closed: false })
    }
    this.dropInstalledSession(taskId)
    this.turnLifecycles.get(taskId)?.detachSession(s)
    const problems: string[] = []
    await strictCleanup(() => this.trackSessionRelease(s, workdir, async () => {
      if (s.detach) {
        await checkedCleanup(() => s.detach!())
      } else {
        await awaitCleanup(() => s.stop())
        await checkedCleanup(() => s.close())
      }
    }), preservedProviderSession ? '会话断开' : '会话关闭', problems, timeoutMs)
    // 若同任务此前复查/续跑遗留了更早的未完成释放条目，一并收口
    for (const [staleSession, entry] of this.sessionReleasesForTask(taskId)) {
      if (staleSession === s) continue
      const stalePreserved = Boolean(staleSession.detach)
      await strictCleanup(
        () => entry.failed ? this.trackSessionRelease(staleSession, entry.workdir, entry.release) : entry.promise,
        stalePreserved ? '会话断开' : '会话关闭',
        problems,
        timeoutMs
      )
    }
    return problems.length
      ? { ok: false, error: problems.join('；'), hadSession: true, preservedProviderSession }
      : { ok: true, hadSession: true, preservedProviderSession }
  }

  /** 关闭并移除内存会话（容错）：防止放弃的会话继续在后台跑、往任务日志里交错写事件 */
  async closeSession(taskId: string, expected?: TaskExpectation, preserveProviderSession = false) {
    const s = this.sessions.get(taskId)
    const workdir = this.sessionWorkdirs.get(taskId) ?? ''
    const claim = this.claims.get(taskId) ?? (s && this.sessionTurns.get(s)?.lastClaim)
    if (expected && (!claim || claim.runId !== expected.runId || !sameExecutionOwner(claim.owner, expected.executionOwner))) return
    await this.ports.drainEvents(taskId)
    if (this.sessions.get(taskId) !== s) return
    const latestClaim = this.claims.get(taskId) ?? (s && this.sessionTurns.get(s)?.lastClaim)
    if (expected && (!latestClaim || latestClaim.runId !== expected.runId || !sameExecutionOwner(latestClaim.owner, expected.executionOwner))) return
    const genBeforeSweep = this.lifecycle(taskId).generation
    const priorTimeoutStop = s ? this.timeoutStoppedSessions.get(s) : undefined
    const reuseTimeoutStop = !!priorTimeoutStop && priorTimeoutStop.generation === genBeforeSweep
    if (s && priorTimeoutStop) this.timeoutStoppedSessions.delete(s)
    this.sweepTaskExecutionState(taskId, { invalidateTurns: true, retry: true, launch: true, workflow: { delegationLedger: true } })
    if (!s) return
    if (preserveProviderSession && s.detach) {
      this.ports.retainRetiredSession(`${taskId}:${s.sessionId ?? claim?.runId}`, { taskId, session: s, closed: false })
    }
    this.dropInstalledSession(taskId)
    // 会话在此处释放（close 或 detach），从 lifecycle 解绑防 attachSession 前会话清扫二次释放
    this.turnLifecycles.get(taskId)?.detachSession(s)
    await awaitCleanup(() => this.trackSessionRelease(s, workdir, async () => {
      if (reuseTimeoutStop && priorTimeoutStop) {
        await awaitCleanup(() => priorTimeoutStop.promise)
      } else {
        await awaitCleanup(() => s.stop())
      }
      await checkedCleanup(() => preserveProviderSession && s.detach ? s.detach() : s.close())
    }), 4_000)
  }

  async releaseWorktreeSessions(workdir: string): Promise<boolean> {
    const targets: Array<{ taskId: string; session: BackendSession }> = []
    for (const [taskId, session] of this.sessions) {
      const boundDir = this.sessionWorkdirs.get(taskId)
      if (!boundDir || !sameWorktreePath(boundDir, workdir)) continue
      const task = this.ports.taskSnapshot(taskId)
      if (!task || !['done', 'failed', 'cancelled'].includes(task.status)) return false
      const claim = this.claims.get(taskId) ?? this.sessionTurns.get(session)?.lastClaim
      if (!claim || claim.runId !== task.runId || !sameExecutionOwner(claim.owner, task.executionOwner)) return false
      if (this.sessionTurns.get(session)?.hasOpenTurn()) return false
      targets.push({ taskId, session })
    }
    for (const { taskId, session } of targets) {
      this.clearRetry(taskId)
      this.bumpTurnGen(taskId)
      this.retireSession(session, 'replaced')
      // F1（§8）：与 closeSession 的 detachSession 对称——release 摘 runner 侧登记时
      // 同步解除 lifecycle 挂载。缺口后果：已 detach 保留的 provider 会话仍挂在
      // sessionValue 上，后继 attachSession 的 previous 清扫会把它当旧会话 stop/close，
      // detach 保留语义被抵消；lifecycle.cancel() 同理会二次关闭已释放会话。
      this.turnLifecycles.get(taskId)?.detachSession(session)
      const promise = this.trackSessionRelease(session, workdir, async () => {
        if (session.detach) await session.detach()
        else {
          await awaitCleanup(() => session.stop())
          await session.close()
        }
      })
      void promise.then(() => {
        if (this.sessions.get(taskId) !== session) return
        this.sessions.delete(taskId)
        this.sessionWorkdirs.delete(taskId)
        this.dropLaunchHandle(taskId)
        this.ports.purgeTaskWorkflowState(taskId, { permissions: true })
      }, () => {})
    }
    const pending = [...this.worktreeSessionReleases].filter(([, entry]) => sameWorktreePath(entry.workdir, workdir))
    const results = await Promise.all(pending.map(([session, entry]) => {
      const promise = entry.failed ? this.trackSessionRelease(session, entry.workdir, entry.release) : entry.promise
      return awaitCleanup(() => promise, 4_000)
    }))
    return results.every(Boolean)
  }

  // ---------------------------------------------------------------- 只读视图（termination 协调器的专用窄面）

  /** 释放台账的派生快照，按 lastClaim 过滤——不暴露 worktreeSessionReleases Map 本体；
   *  批次 5 起只被 execution/termination.ts 经同名窄端口消费。 */

  /** terminateTask 专用的释放台账判定：该任务身份的会话是否有在途/失败释放 */
  hasSessionReleaseClaimedBy(taskId: string, runId: string | undefined, owner: ExecutionOwner | undefined): boolean {
    for (const session of this.worktreeSessionReleases.keys()) {
      const last = this.sessionTurns.get(session)?.lastClaim
      if (last?.taskId === taskId && last.runId === runId && sameExecutionOwner(last.owner, owner)) return true
    }
    return false
  }

  /** terminateTask 专用的释放台账只读视图（按 lastClaim.taskId 过滤） */
  sessionReleasesForTask(taskId: string): Array<[BackendSession, WorktreeSessionRelease]> {
    return [...this.worktreeSessionReleases].filter(([session]) => this.sessionTurns.get(session)?.lastClaim?.taskId === taskId)
  }

  dropSessionRelease(session: BackendSession) {
    this.worktreeSessionReleases.delete(session)
  }

  /** 只读导出当前任务看门狗状态快照（供深度诊断使用，绝不刷新活动时刻） */
  watchdogSnapshot(taskId: string): {
    lastActivityAt: number
    budgetMs: number
    pausedReasons: string[]
    openTools: string[]
    anonymousTools: number
  } | undefined {
    const w = this.turnWatchdogs.get(taskId)
    if (!w || w.settled) return undefined
    return {
      lastActivityAt: w.lastActivity,
      budgetMs: w.budgetMs,
      pausedReasons: [...w.pauseReasons],
      openTools: [...w.tools],
      anonymousTools: w.anonymousTools
    }
  }

  // ---------------------------------------------------------------- 关机边界

  /** 关机时的执行态清扫（shutdown 的内核半部）：失效回调 → 停自有会话 → 等释放台账，
   *  不把活跃任务改写为 failed（I2.3）。runner 侧保留事件批/工作流态/executor 半部。 */
  async shutdownExecutionState(): Promise<void> {
    for (const timer of this.retryTimers.values()) clearTimeout(timer)
    this.retryTimers.clear()
    for (const [taskId, handle] of this.launchHandles) {
      this.bumpTurnGen(taskId)
      if (!this.sessions.has(taskId)) await awaitCleanup(() => handle.stop())
    }
    this.launchHandles.clear()
    this.launchOwners.clear()
    // Shutdown is a lifecycle boundary, not a task failure. Invalidate the
    // callbacks and clear watchdog timers without resolving them as timeout;
    // the app is already leaving and must not rewrite active tasks to failed.
    for (const [taskId, watchdog] of this.turnWatchdogs) {
      this.bumpTurnGen(taskId)
      if (!watchdog.settled) {
        watchdog.settled = true
        watchdog.localClosing = true
        try { watchdog.handle?.release('shutdown', { skipEvaluation: true }) } catch {}
        this.cleanupWatchdogResources(watchdog, 'shutdown')
        this.emitWatchdogSignal(watchdog, () => ({ kind: 'control', control: 'release', releaseReason: 'shutdown' }))
      }
    }
    this.turnWatchdogs.clear()
    for (const pending of this.degradedBgWaitWaiters.values()) pending.clearTimer()
    this.degradedBgWaitWaiters.clear()
    // 停/关会话之前先清空 claims：避免 in-flight followUp 收到关机触发的进程退出报错时仍判 isCurrentRun=true，
    // 跌入 resume 重建路径在 shutdown 期间反手拉起孤儿后端子进程
    this.claims.clear()
    for (const [, s] of this.sessions) {
      this.retireSession(s, 'replaced')
      await awaitCleanup(() => s.stop())
      await awaitCleanup(() => s.close())
    }
    await Promise.all([...this.worktreeSessionReleases].map(([session, entry]) => {
      const promise = entry.failed ? this.trackSessionRelease(session, entry.workdir, entry.release) : entry.promise
      return awaitCleanup(() => promise, 4_000)
    }))
    this.sessions.clear()
    // 会话清空必须连带清目录绑定：sessionWorkdirs 的键值只在随会话安装/关闭时增删，
    // 留着旧 taskId→workdir 就是悬空脏数据，下个生命周期读到的是上个生命周期的 cwd（I1.5）
    this.sessionWorkdirs.clear()
    for (const lifecycle of this.turnLifecycles.values()) lifecycle.dispose()
    this.turnLifecycles.clear()
  }
}
