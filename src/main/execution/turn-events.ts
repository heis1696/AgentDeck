// 回合事件工厂（批次 3b）：原 TaskRunner.makeTurnEvents 整函数外移（runner.ts 逐行搬移，
// 零行为变化），依赖全部经窄端口注入（docs/plan/runner-decomposition.md §5.1/§6.3 3b）。
// 工厂闭包持有单回合态（eventSequence/terminalStarted/persistenceProblem/ownershipCheckedAt），
// 只读本回合的不可变身份（claim / generation / token）。execution/* → runner.ts 反向
// import 严禁（§5.2）；store/kernel/pump 的访问全部收口在 TurnEventsPorts 的单个动作里，
// 不持有 TaskStore 引用、不暴露任何 Map（窄端口注入，非「Context 袋」）。
//
// 本模块承载的时序不变量（§2 组2，回归锚点见 smoke-event-pipeline / smoke-lifecycle /
// smoke-turn-identity / smoke-retitle-cap / smoke-turn-lifecycle）：
// - I2.1 终态四步：持久提交 → 门禁收口（closeTurn）→ 投递 → waiter 完成（锚点注释见
//   工厂内 onTurnEnd，施工禁止重排）；
// - I2.2 取消路径的 drain 期间失败改走 abandonTurn（isCancelling 探针）；
// - I2.3 关机路径不把溢出改写为具名失败（isShuttingDown 探针）；
// - I2.4 flush 失败分支与终态同构：同一条 closeTurn → onTurnEnd → resolveResume 链；
// - I2.5 接受即恢复边界：STAGED_BATCH_ID_PREFIX 暂存批身份，合并判定放行暂存身份。
import type { ContextUsagePatch, Task, TaskBackgroundWait, TaskEvent } from '../../shared/types'
import type { BackendRuntimeHint } from '../../shared/runtime-status'
import type { TaskExpectation, TaskStore } from '../store'
import { classifyRelayTool, createRelayToolObserver, findRelayAction, reserveRelayAction, verifyRelayAction } from '../relay-actions'
import { openPredictionReceiver } from '../composer-prediction/inbox'
import { createCheckpointEditObserver } from '../checkpoint-code-observer'
import type { BackendMonitorSignal, BackendSessionEvents, BackendTurnEndReason, BackendTurnResult, BackendTurnStamp, BackgroundWaitController, BackgroundWaitMonitorRequest, PermissionRequest, TurnMonitorController, TurnMonitorRequest } from '../backends/types'
import type { PermissionDecision } from '../../shared/permission-protocol'
import type { PermissionScope } from '../permission-broker'
import type { EventGateToken, TurnLifecycle } from '../turn-lifecycle'
import { BoundedEventBatcher } from '../event-batcher'
import { isAgentDeckMcpToolName } from '../mcp-delegation-server/tool-names'
import { copyRedactedEventCompareKey, createBrowserToolEventSanitizer } from './browser-tool-redact'
import { runCondition, type RunClaim } from './identity'
import { contextUsageUpdate } from './context-history'
import type { RuntimeStatusTracker } from './runtime-status'
import type { SessionTurnRouter } from './session-turn-router'
import type { TurnEventsRequest } from './execution-kernel'

export type RunnerEvent = Omit<TaskEvent, 'seq'>

const STREAM_DELTA_TYPES = new Set(['text.delta', 'reasoning.delta', 'tool.input.delta', 'compaction.delta'])

function isStreamDeltaEvent(event: RunnerEvent): boolean {
  return event.kind === 'text' && (!event.type || event.type.endsWith('.delta') || STREAM_DELTA_TYPES.has(event.type))
}

function hasStableEventIdentity(event: RunnerEvent): boolean {
  return (typeof event.eventId === 'string' && event.eventId.length > 0)
    || (typeof event.id === 'string' && event.id.length > 0)
}

/** 接受即恢复边界（onPending 正常路径）给无身份事件暂存的批身份前缀：崩溃重放/
 * 重试幂等用它当稳定身份，但它不算「提供方身份」——合并判定必须放行，否则每个
 * delta 在接受时被派 id 后即终结合并链（IPC 每 token 一包）。 */
const STAGED_BATCH_ID_PREFIX = 'agentdeck:batch:'

function hasStagedBatchIdentity(event: RunnerEvent): boolean {
  return typeof event.eventId === 'string' && event.eventId.startsWith(STAGED_BATCH_ID_PREFIX)
}

function streamType(event: RunnerEvent): string {
  return event.type || 'text.delta'
}

function streamPersistence(event: RunnerEvent): 'live' | 'durable' {
  if (event.durability === 'durable' || event.durable === true || (event.durable && typeof event.durable === 'object')) return 'durable'
  if (event.durability === 'live' || event.durable === false || STREAM_DELTA_TYPES.has(event.type ?? '')) return 'live'
  return 'durable'
}

function mergeStreamEvents(previous: RunnerEvent, next: RunnerEvent): RunnerEvent {
  return {
    ...previous,
    text: `${previous.text ?? ''}${next.text ?? ''}`,
    data: next.data ?? previous.data
  }
}

function eventSize(event: RunnerEvent): number {
  return Buffer.byteLength(JSON.stringify(event), 'utf8') + 1
}

/**
 * 回合事件工厂端口（§6.3 3b 端口清单）：每个端口都是单个动作，不暴露任何 Map。
 * 命名对应：store 的 stagePendingEvents/appendEvents/clearPendingEvents；kernel 的
 * isCurrentRun/lifecycle/touchWatchdog 和 claimOf；runner 的
 * sniffDelegates/observeToolCall/pushEvent（外加 onTaskEvent/pushTask/askPermission
 * 与 taskOf/updateIf 两个 onSessionId 绑定必需的 store 探针）；isCancelling(taskId)/
 * isShuttingDown() 只读探针；批次 3a EventPump 的登记窄面 register/revoke。
 */
export interface TurnEventsPorts {
  /** Optional durable external-action ledger, supplied by the runner. */
  relayStore?: Pick<TaskStore, 'get' | 'list' | 'transaction'>
  // ── store 持久化写路径（事件日志与恢复副本双写的全部入口）
  stagePendingEvents(taskId: string, turnId: string, runId: string, events: readonly RunnerEvent[], expected: TaskExpectation, openedAt: number): boolean
  appendEvents(taskId: string, events: readonly RunnerEvent[], expected: TaskExpectation): TaskEvent[]
  clearPendingEvents(taskId: string, turnId: string): void
  // store 只读探针（meetingExecution 标记 / onSessionId 的 sessionId 短路）与条件写
  // （resume 身份绑定：迟到回调不得改指更新的 Run）
  taskOf(taskId: string): Task | undefined
  updateIf(taskId: string, expected: TaskExpectation, patch: Partial<Task>): Task | undefined
  // ── kernel 原语（回合门禁与看门狗）
  lifecycle(taskId: string): TurnLifecycle
  isCurrentRun(claim: RunClaim | undefined): boolean
  claimOf(taskId: string): RunClaim | undefined
  touchWatchdog(taskId: string): void
  /** M6（I03/I05）：平台/连接心跳入口——只记 heartbeatCount，绝不刷新空转截止或绝对上限 */
  onWatchdogHeartbeat?(taskId: string): void
  observeWatchdogTool?(taskId: string, data: Record<string, unknown>): void
  /** M6 回合静默裁决挂接：适配器经宿主唯一 MonitorManager('turn') 裁决回合静默判停 */
  onTurnMonitorStart?(taskId: string, request: TurnMonitorRequest, claim: RunClaim, stamp: BackendTurnStamp): TurnMonitorController | undefined
  // ── runner 编排回调（业务裁决留在 runner，经端口回调）
  sniffDelegates(taskId: string, delta?: string): void
  observeToolCall(taskId: string, event: RunnerEvent, claim: RunClaim, scope: PermissionScope): void
  pushEvent(taskId: string, e: TaskEvent): void
  onTaskEvent?(taskId: string, event: RunnerEvent): void
  pushTask(taskId: string): void
  askPermission(taskId: string, req: PermissionRequest, scope: PermissionScope): Promise<PermissionDecision>
  // ── M3 可见性窄端口（缺省时保留原有默认行为，直接消费本工厂的旧 smoke 零回归）：
  //    结构化监测信号交后台任务观察协调器；后台等待快照与回合终态清扫可被接管。
  //    onMonitorSignal 绝不续命看门狗、不触委派嗅探、不计工具（I05 硬红线）。
  onMonitorSignal?(taskId: string, signal: BackendMonitorSignal, claim: RunClaim, stamp: BackendTurnStamp): void
  onBackgroundWait?(taskId: string, wait: TaskBackgroundWait | null, claim: RunClaim, stamp: BackendTurnStamp): void
  /** M3 后台等待裁决挂接：经宿主唯一 MonitorManager(background-task) 裁决，绝不续命看门狗（I05） */
  onBackgroundWaitStart?(taskId: string, request: BackgroundWaitMonitorRequest, claim: RunClaim, stamp: BackendTurnStamp): BackgroundWaitController | undefined
  onTurnEndCleanup?(taskId: string, claim: RunClaim, stamp: BackendTurnStamp): void
  /** 运行期状态追踪窄端口（纯内存投影，绝不写盘或刷新看门狗） */
  runtimeStatus?: Pick<
    RuntimeStatusTracker,
    'setPhase' | 'clearTurnTools' | 'noteActivity' | 'noteToolStart' | 'noteToolEnd' | 'noteReplyEmitted' | 'noteBackendHint' | 'beginPermission' | 'endPermission' | 'syncBackgroundWait'
  >
  // ── 只读探针（取消/关机编排态，runner 持有；I2.2/I2.3 分支的裁决输入）
  isCancelling(taskId: string): boolean
  isShuttingDown(): boolean
  // ── 事件批登记（批次 3a EventPump 的窄面：回合工厂只登记/摘除自己的批）
  register(batcher: BoundedEventBatcher<RunnerEvent>, taskId: string): void
  /** 作废单批：dispose + 摘台账（批溢出 / 终态未获接受的单批收口） */
  revoke(batcher: BoundedEventBatcher<RunnerEvent>): void
  /** 仅摘台账登记（批已 close 提交成功或已在失败分支 dispose），不重复 dispose */
  forget(batcher: BoundedEventBatcher<RunnerEvent>): void
}

/**
 * 事件管道：落盘 + 推 UI；onTurnEnd 可挂回调。
 *
 * 闭包只读本回合的不可变身份（claim / generation / token），运行器任何时刻都不再
 * 改写它——给旧回调"重新授权"的唯一途径因此消失。
 */
export function createTurnEvents(deps: TurnEventsPorts): (req: TurnEventsRequest) => BackendSessionEvents {
  return ({ taskId, router, claim, token, stamp, onTurnEnd, onRevokeRegister, onObservedEvent }: TurnEventsRequest): BackendSessionEvents => {
    const life = deps.lifecycle(taskId)
    const browserSanitizer = createBrowserToolEventSanitizer(taskId)
    const relayObserver = deps.relayStore ? createRelayToolObserver(deps.relayStore, claim) : undefined
    const checkpointObserver = createCheckpointEditObserver(() => deps.taskOf(taskId), claim, stamp.id)
    const active = (kind?: string, terminal = false) => {
      if (deps.claimOf(taskId) !== claim) return false
      return life.accepts(token, { kind, terminal })
    }
    let ownershipCheckedAt = 0
    let ownershipValid = true
    const durableActive = (kind?: string, terminal = false, throttleMs = 0) => {
      if (!active(kind, terminal)) return false
      const now = Date.now()
      if (throttleMs > 0 && now - ownershipCheckedAt < throttleMs) return ownershipValid
      ownershipCheckedAt = now
      ownershipValid = deps.isCurrentRun(claim)
      if (ownershipValid) life.setStatus('running')
      return ownershipValid && life.accepts(token, { kind, terminal })
    }
    let eventSequence = 0
    let terminalStarted = false
    const permissions = new AbortController()
    const scope: PermissionScope = { runId: claim.runId, turnId: stamp.id, source: 'provider', signal: permissions.signal }
    onRevokeRegister?.(() => permissions.abort())
    let persistenceProblem = ''
    /** 本回合已触发的后台等待结构化退场原因：即使紧随其后的事件落盘/批提交失败也必须独立保留，防止 runner 走 closeSession 树杀后台子进程或自动重试 */
    let bgWaitEndReason: BackendTurnEndReason | undefined
    /** 本回合适配器挂载的回合静默监测句柄：回合作废或终态时兜底释放，结构性杜绝 activeOwnerCount 泄漏（I13） */
    const activeTurnMonitors = new Set<TurnMonitorController>()
    const releaseTurnMonitors = (reason: 'superseded' | 'disposed' = 'disposed') => {
      deps.runtimeStatus?.clearTurnTools(taskId, claim.runId)
      if (!activeTurnMonitors.size) return
      for (const ctrl of [...activeTurnMonitors]) {
        activeTurnMonitors.delete(ctrl)
        try { ctrl.finish('released', reason) } catch {}
      }
    }
    let stagedClean = false
    let stagedProtected = false
    const turnOpenedAt = Date.now()
    const meetingExecution = deps.taskOf(taskId)?.meetingId ? { runId: claim.runId, turnId: stamp.id } : undefined
    const stagePending = (events: readonly RunnerEvent[]) => {
      for (const event of events) {
        if (!hasStableEventIdentity(event)) event.eventId = `${STAGED_BATCH_ID_PREFIX}${stamp.id}:${++eventSequence}`
      }
      try {
        if (deps.stagePendingEvents(taskId, stamp.id, claim.runId, events, runCondition(claim), turnOpenedAt)) return true
      } catch (error) {
        console.error('[TaskRunner] Pending event backup failed', taskId, error)
      }
      if (!persistenceProblem.includes('日志与恢复副本均写入失败')) persistenceProblem = '事件恢复副本无法写入；本轮记录可能不完整'
      return false
    }
    let batcher!: BoundedEventBatcher<RunnerEvent>
    batcher = new BoundedEventBatcher<RunnerEvent>({
      // Ten UI updates per second remain visually responsive while keeping
      // synchronous durable commits off the per-token cadence.
      maxDelayMs: 100,
      maxRetryDelayMs: 5_000,
      maxItems: 64,
      maxBytes: 128 * 1024,
      maxPendingBytes: 1024 * 1024,
      onPending: (events) => {
        const ok = stagePending(events)
        stagedClean = ok
        stagedProtected = ok
        return ok
      },
      sizeOf: eventSize,
      // 接受即恢复边界会给合并组领导暂存批身份（接受时同步写恢复副本需要稳定身份，
      // 崩溃重放与重试幂等都靠它）——这类暂存身份不算稳定身份：合并链照常延续，
      // 否则每个 delta 都因领导带 id 被拆成独立事件，IPC/UI 每 token 一包。
      canMerge: (previous, next) => isStreamDeltaEvent(previous)
        && isStreamDeltaEvent(next)
        && (!hasStableEventIdentity(previous) || hasStagedBatchIdentity(previous))
        && !hasStableEventIdentity(next)
        && streamType(previous) === streamType(next)
        && streamPersistence(previous) === streamPersistence(next),
      merge: (previous, next) => {
        stagedClean = false
        return mergeStreamEvents(previous, next)
      },
      onFlush: (events) => {
        // Local lifecycle checks stay memory-only on the per-delta hot path.
        // The conditional batch append below is the durable ownership gate.
        if (!events.length) return true
        if (!active(events[0].kind)) return true
        const protectedEvents = stagedClean ? stagedProtected : stagePending(events)
        let full: TaskEvent[]
        try {
          full = deps.appendEvents(taskId, events, runCondition(claim))
        } catch (error) {
          stagedClean = false
          stagedProtected = false
          persistenceProblem = protectedEvents ? '事件日志写入失败，事件已保存在本地恢复副本' : '事件日志与恢复副本均写入失败，本轮记录可能丢失'
          console.error('[TaskRunner] Event log write failed', taskId, error)
          return false
        }
        if (full.length !== events.length) {
          stagedClean = false
          stagedProtected = false
          // A replaced Run must discard its stale batch. A still-current Run
          // retains the same identified events and retries with backoff.
          if (!durableActive(events[0].kind)) return true
          persistenceProblem = protectedEvents ? '事件日志未完整写入，事件已保存在本地恢复副本' : '事件日志与恢复副本均写入失败，本轮记录可能丢失'
          return false
        }
        stagedClean = false
        stagedProtected = false
        persistenceProblem = ''
        try { deps.clearPendingEvents(taskId, stamp.id) }
        catch (error) { console.error('[TaskRunner] Pending event cleanup failed', taskId, error) }
        ownershipCheckedAt = Date.now()
        ownershipValid = true
        for (let index = 0; index < events.length; index++) {
          const event = events[index]
          if (!active(event.kind)) continue
          try {
            deps.touchWatchdog(taskId)
            if (event.kind === 'text') deps.sniffDelegates(taskId, event.text)
            if (event.kind === 'tool' && !permissions.signal.aborted) deps.observeToolCall(taskId, event, claim, scope)
            deps.onTaskEvent?.(taskId, event)
            deps.pushEvent(taskId, full[index])
          } catch (error) {
            // The batch is already durable. Do not retry it after a host/UI
            // callback failure, or the same events could be appended twice.
            console.error('[TaskRunner] Event delivery failed after commit', error)
          }
        }
        return true
      }
    })
    deps.register(batcher, taskId)
    // 回合作废即作废本批：路由器 revoke（新回合顶替/放弃/退役）触发。
    // 向后兼容：smoke-usage-subscriptions 直连消费本工厂时不传该钩子。
    onRevokeRegister?.(() => {
      releaseTurnMonitors('superseded')
      relayObserver?.dispose()
      checkpointObserver.dispose()
      deps.revoke(batcher)
    })
    return {
      openPromptPrediction: () => durableActive() && !terminalStarted
        ? openPredictionReceiver(deps.relayStore, deps.taskOf(taskId), stamp.id) : undefined,
      onEvent: (incoming: RunnerEvent) => {
        // Legacy zcode, dsh ACP, and OpenCode CLI fallback text events are
        // durable by contract. Explicit provider live markers stay live, but
        // ordinary text is merged without changing its persistence semantics.
        const incomingEvent = meetingExecution ? { ...incoming, execution: meetingExecution } : incoming
        if (incomingEvent !== incoming) copyRedactedEventCompareKey(incoming, incomingEvent)
        let e = browserSanitizer.sanitize(incomingEvent)
        if (!active(e.kind)) return
        if (e.kind === 'final') e.execution = { runId: claim.runId, turnId: stamp.id }
        if (e.kind === 'tool') checkpointObserver.observe(e, () => durableActive(e.kind))
        onObservedEvent?.(e)
        if (e.kind === 'tool' && relayObserver) {
          // This observes backend activity; it cannot stop a tool already run
          // by a backend that bypasses the host approval callback.
          try { relayObserver.observe(e) }
          catch { console.error('[TaskRunner] External action observation could not be persisted') }
        }
        if (deps.runtimeStatus) {
          if (e.kind === 'text') {
            deps.runtimeStatus.noteActivity(taskId, { runId: claim.runId, phase: 'streaming' })
          } else if (e.kind === 'tool') {
            const rawData = e.data && typeof e.data === 'object' ? e.data as Record<string, unknown> : {}
            const phase = typeof rawData.phase === 'string'
              ? rawData.phase
              : (typeof rawData.status === 'string' ? rawData.status : undefined)
            const rawToolId = rawData.toolId ?? rawData.toolCallId ?? rawData.callId
            const toolId = typeof rawToolId === 'string' && rawToolId.trim()
              ? rawToolId.trim()
              : (typeof rawToolId === 'number' && Number.isFinite(rawToolId) ? String(rawToolId) : undefined)
            const rawName = (e.text || (typeof rawData.name === 'string' ? rawData.name : '')).trim()
            if (phase === 'started' || phase === 'running') {
              const editFile = rawData.edit && typeof rawData.edit === 'object'
                ? (rawData.edit as { file?: unknown }).file
                : undefined
              const argDetail = typeof editFile === 'string'
                ? editFile
                : (typeof rawData.args === 'string' ? rawData.args : undefined)
              deps.runtimeStatus.noteToolStart(taskId, { toolId, name: rawName || 'tool', detail: argDetail, runId: claim.runId })
            } else if (phase === 'result' || phase === 'completed' || phase === 'failed' || phase === 'error' || phase === 'cancelled' || phase === 'canceled') {
              deps.runtimeStatus.noteToolEnd(taskId, { toolId, ...(rawName ? { name: rawName } : {}), runId: claim.runId })
            } else {
              deps.runtimeStatus.noteActivity(taskId, { runId: claim.runId })
            }
          } else if (e.kind === 'final') {
            deps.runtimeStatus.noteReplyEmitted(taskId, { runId: claim.runId })
          }
        }
        if (e.kind === 'tool') {
          // The runner owns the live PermissionBroker decision in production.
          // Mark the forwarded event so GoalController does not run a second
          // doom-loop state machine for the same tool invocation.
          const data = e.data && typeof e.data === 'object' ? e.data as Record<string, unknown> : {}
          deps.observeWatchdogTool?.(taskId, data)
          const nextEvent = { ...e, data: { ...data, runnerDoomHandled: true } }
          copyRedactedEventCompareKey(e, nextEvent)
          e = nextEvent
        }
        // The append, side effects, and renderer broadcast happen once per
        // bounded batch. A final event remains in the same ordered queue and
        // is flushed synchronously by onTurnEnd below.
        if (!batcher.add(e) && !deps.isShuttingDown() && !terminalStarted && durableActive(e.kind)) {
          terminalStarted = true
          permissions.abort()
          relayObserver?.dispose()
          checkpointObserver.dispose()
          deps.revoke(batcher)
          const failure: BackendTurnResult = {
            ok: false,
            response: '',
            error: persistenceProblem || '事件恢复副本写入失败或待写事件超过上限',
            ...(bgWaitEndReason ? { endReason: bgWaitEndReason } : {})
          }
          router.closeTurn(stamp.id)
          onTurnEnd?.(failure)
          life.resolveResume(token, failure)
        }
      },
      // M6（I03/I05）：平台心跳绝不刷新回合空转预算或绝对上限，只记入 heartbeatCount
      onHeartbeat: () => { if (durableActive(undefined, false, 1_000)) deps.onWatchdogHeartbeat?.(taskId) },
      // M6（§5.4）：仅明确归属本回合的静默协议活动（思考增量/tool_input_delta/有归属帧）才推进回合空转证据
      onTurnActivity: (detail?: string) => {
        if (durableActive(undefined, false, 1_000)) {
          deps.touchWatchdog(taskId)
          deps.runtimeStatus?.noteActivity(taskId, { runId: claim.runId, ...(detail ? { detail } : {}) })
        }
      },
      onTurnMonitorStart: deps.onTurnMonitorStart
        ? (request: TurnMonitorRequest) => {
            if (!active()) return undefined
            const raw = deps.onTurnMonitorStart?.(taskId, request, claim, stamp)
            if (!raw) return undefined
            const wrapped: TurnMonitorController = {
              monitorId: raw.monitorId,
              noteActivity: (evidenceKind, detail) => raw.noteActivity(evidenceKind, detail),
              noteHeartbeat: (detail) => raw.noteHeartbeat(detail),
              pause: () => raw.pause(),
              resume: () => raw.resume(),
              finish: (outcome, releaseReason) => {
                activeTurnMonitors.delete(wrapped)
                raw.finish(outcome, releaseReason)
              }
            }
            activeTurnMonitors.add(wrapped)
            return wrapped
          }
        : undefined,
      onTurnEnd: (r: BackendTurnResult) => {
        if (terminalStarted) return
        terminalStarted = true
        permissions.abort()
        relayObserver?.dispose()
        checkpointObserver.dispose()
        releaseTurnMonitors('disposed')
        if (!durableActive('final', true)) {
          deps.revoke(batcher)
          // 终态没被接受（运行器已换代/任务已终态）：本回合就此作废，回调不再可投递
          router.abandonTurn(stamp.id)
          return
        }
        // 回合收尾即退出后台任务等待态（非持久运行态字段，立即清空以便 UI 在 git 快照期间先撤下横幅）；
        // 提供了 onTurnEndCleanup 端口时交给观察协调器收口（区分 in-turn/orphaned 投影），否则保留原逻辑
        if (deps.onTurnEndCleanup) deps.onTurnEndCleanup(taskId, claim, stamp)
        else if (deps.taskOf(taskId)?.backgroundWait !== undefined) {
          if (deps.updateIf(taskId, runCondition(claim), { backgroundWait: undefined })) {
            deps.pushTask(taskId)
          }
        }
        deps.runtimeStatus?.clearTurnTools(taskId, claim.runId)
        deps.runtimeStatus?.setPhase(taskId, 'flushing_events', {
          runId: claim.runId,
          detail: '排空回合事件日志并确认落盘',
          afterReply: true
        })
        // ── I2.1 终态四步（注释锚点，施工禁止重排）────────────────────────
        // ① 持久提交：batcher.close 等待已接受事件全部落盘（未提交分支与终态同构，I2.4）
        // ② 门禁收口：router.closeTurn 先关闭本回合，再投递
        // ③ 投递：onTurnEnd 回调（投递可能同步开启下一回合：委派回灌）
        // ④ waiter 完成：life.resolveResume（TurnLifecycle 持一次性 waiter 与换代核对）
        void batcher.close(5_000).then((committed) => {
          // 批已 close（提交完成或失败已 dispose）：此处只摘台账登记，不重复 dispose——对齐 3a 的 forget 语义
          deps.forget(batcher)
          if (!committed) {
            batcher.dispose()
            if (!deps.isShuttingDown() && !deps.isCancelling(taskId) && durableActive('final', true)) {
              const effectiveEndReason = r.endReason ?? bgWaitEndReason
              const failure: BackendTurnResult = {
                ok: false,
                response: '',
                error: persistenceProblem || '事件日志未能写入，待本地恢复',
                ...(effectiveEndReason ? { endReason: effectiveEndReason } : {})
              }
              router.closeTurn(stamp.id)
              onTurnEnd?.(failure)
              life.resolveResume(token, failure)
            } else router.abandonTurn(stamp.id)
            return
          }
          if (!durableActive('final', true)) {
            router.abandonTurn(stamp.id)
            return
          }
          // 先收口本回合再投递：投递可能同步开启下一回合（委派回灌）。
          router.closeTurn(stamp.id)
          onTurnEnd?.(r)
          // TurnLifecycle owns the one-shot waiter and generation check. This
          // keeps terminal admission on the same gate as ordinary events.
          life.resolveResume(token, r)
        })
      },
      onSessionId: (sessionId: string) => {
        if (!active() || !sessionId) return
        const task = deps.taskOf(taskId)
        if (!task || task.sessionId === sessionId) return
        // A resume id belongs to one Run. Binding it conditionally keeps a
        // delayed session callback from repointing a newer Run.
        if (!deps.updateIf(taskId, runCondition(claim), { sessionId })) return
        life.gate.setSessionOwner(sessionId)
        deps.pushTask(taskId)
      },
      onBackgroundWait: (wait: TaskBackgroundWait | null) => {
        if (!active()) return
        deps.runtimeStatus?.syncBackgroundWait(taskId, wait, claim.runId)
        // M3：提供了观察协调器端口时交权（协调器区分 in-turn/post-turn 投影）；否则保留原有默认写入行为
        if (deps.onBackgroundWait) {
          deps.onBackgroundWait(taskId, wait, claim, stamp)
          return
        }
        const task = deps.taskOf(taskId)
        if (!task) return
        const next = wait && wait.tasks.length > 0 ? wait : undefined
        if (JSON.stringify(task.backgroundWait ?? null) === JSON.stringify(next ?? null)) return
        if (!deps.updateIf(taskId, runCondition(claim), { backgroundWait: next })) return
        deps.pushTask(taskId)
      },
      // 结构化监测信号（I05 硬红线）：只按回合身份投递给观察协调器——严禁在这里续命看门狗、
      // 嗅探委派、观察工具或计数，监测器自己的信号绝不是目标证据
      onMonitorSignal: (signal: BackendMonitorSignal) => {
        if (!active()) return
        deps.onMonitorSignal?.(taskId, signal, claim, stamp)
      },
      // M4 后台等待唯一裁决入口：按回合身份校验（过期回合直接拒接返回 undefined，不武装任何定时器）；
      // 同步记录后台等待结构化退场原因，确保即使紧随其后的日志写入/批提交失败也保留禁杀/禁重试语义
      onBackgroundWaitStart: deps.onBackgroundWaitStart
        ? (request: BackgroundWaitMonitorRequest) => {
            if (!active()) return undefined
            const wrappedRequest: BackgroundWaitMonitorRequest = {
              ...request,
              onCapped: (decision) => {
                bgWaitEndReason = 'background-wait-capped'
                request.onCapped(decision)
              },
              ...(request.onReleased
                ? {
                    onReleased: (reason) => {
                      bgWaitEndReason = 'background-wait-degraded'
                      request.onReleased?.(reason)
                    }
                  }
                : {})
            }
            return deps.onBackgroundWaitStart?.(taskId, wrappedRequest, claim, stamp)
          }
        : undefined,
      onContextUsage: (patch: ContextUsagePatch) => {
        if (!active() || permissions.signal.aborted) return
        const task = deps.taskOf(taskId)
        if (!task) return
        const update = contextUsageUpdate(task, claim.runId, stamp.id, patch)
        if (!update || !deps.updateIf(taskId, runCondition(claim), update)) return
        deps.pushTask(taskId)
      },
      onRuntimeHint: (hint: BackendRuntimeHint) => {
        if (!active()) return
        // I05 硬红线：适配器轻量提示严禁触碰看门狗活动时间戳，仅推进可观测运行阶段
        deps.runtimeStatus?.noteBackendHint(taskId, hint, claim.runId)
      },
      onPermission: async (req: PermissionRequest) => {
        if (permissions.signal.aborted || req.connectionSignal?.aborted || !durableActive()) return { decision: 'deny' as const }
        const relayKey = deps.relayStore ? classifyRelayTool(req.toolName, req.input) : undefined
        let relayWorkVersion: string | null | undefined
        if (relayKey && deps.relayStore) {
          try {
            if (relayKey.partial || findRelayAction(deps.relayStore, taskId, relayKey).state !== 'available') return { decision: 'deny' as const }
            const task = deps.relayStore.get(taskId)
            if (!task) return { decision: 'deny' as const }
            relayWorkVersion = task.workVersion ?? null
          } catch {
            return { decision: 'deny' as const }
          }
        }
        const track = Boolean(deps.runtimeStatus && !isAgentDeckMcpToolName(req.toolName))
        if (track) {
          deps.runtimeStatus?.beginPermission(taskId, {
            runId: claim.runId,
            detail: req.toolName ? `审批 ${req.toolName}` : req.reason,
            token: req
          })
        }
        try {
          const choice = await deps.askPermission(taskId, req, scope)
          if (choice.decision === 'deny') return choice
          if (permissions.signal.aborted || req.connectionSignal?.aborted || !durableActive()) return { decision: 'deny' as const }
          if (choice.decision === 'answer' || choice.decision === 'leave' || !relayKey || !deps.relayStore) return choice
          try {
            const reserved = reserveRelayAction(deps.relayStore, claim, relayKey, relayWorkVersion)
            if (!reserved.ok) return { decision: 'deny' as const }
            if (permissions.signal.aborted || req.connectionSignal?.aborted || !durableActive()) {
              verifyRelayAction(deps.relayStore, taskId, reserved.action.id, { outcome: 'not_executed' })
              return { decision: 'deny' as const }
            }
            relayObserver?.approved(relayKey, reserved.action)
            return choice
          } catch {
            return { decision: 'deny' as const }
          }
        } finally {
          if (track) deps.runtimeStatus?.endPermission(taskId, { runId: claim.runId, token: req })
        }
      }
    }
  }
}
