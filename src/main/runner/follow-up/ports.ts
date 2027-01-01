// 续聊各模块的宿主端口。每个模块只声明自己用到的动作；
// attach* 注入的服务与处理器晚于构造才赋值，一律做成 getter 或函数，使用时读取。
import type { CollabProtocol, RecoveryHandoffTicket, RequestSpanStamp } from '../../../shared/dispatch-identity'
import type { TriageAssessInput, TriageAssessResult } from '../../../shared/triage'
import type { Task, TaskEvent, ThinkingLevel } from '../../../shared/types'
import type { AgentBackend, BackendExtraMcpServer, BackendMcpEndpoint, BackendSession, BackendSessionEvents, BackendTurnEndReason, BackendTurnResult } from '../../backends/types'
import type { AgentLike } from '../../collab-types'
import type { DoomWindow } from '../../execution/doom-window'
import type { ExecutionKernel } from '../../execution/execution-kernel'
import type { PersistedReportCopyInfo, RunFeedbackState } from '../../execution/feedback-store'
import type { RunClaim, TurnRecord } from '../../execution/identity'
import type { RuntimeStatusTracker } from '../../execution/runtime-status'
import type { MonitorManager } from '../../execution/monitor'
import type { SessionTurnRouter } from '../../execution/session-turn-router'
import type { FlowEngine } from '../../pipeline/flow'
import type { TaskExpectation, TaskStore } from '../../store'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { IntegrationBaselineResult } from '../integration-baseline'
import type { RequestSpans } from '../request-span'
import type { RunScopes, TaskScopes } from '../scopes'
import type { SessionLaunch, TurnHostContext } from '../turn-host'

interface RunGuardPorts {
  readonly shuttingDown: boolean
  isCurrentRun(claim: RunClaim | undefined): boolean
}

/** 准入校验与接力复用 */
export interface AdmissionPorts {
  readonly shuttingDown: boolean
  readonly store: Pick<TaskStore, 'get' | 'list' | 'updateIf'>
  readonly taskScopes: Pick<TaskScopes, 'peek'>
  readonly backends: ReadonlyMap<string, AgentBackend>
  readonly kernel: Pick<ExecutionKernel, 'sessionOf'>
  readonly onContinue: ((input: { sourceTaskId: string; issueId: string; brief: string; start: 'auto' | 'parked' }) => unknown) | null
  enforceMeetingGuard(task: Task): boolean
  pushTask(taskId: string): void
  isDispatchIdentityExempt(task: Task): boolean
  isLeaderCapable(task: Task, backend: AgentBackend | undefined): boolean
  recordUser(taskId: string, text: string, expected?: TaskExpectation, requestSpan?: RequestSpanStamp, origin?: 'user' | 'system'): void
  invalidateRecoveryTicket(taskId: string): void
  enqueue(task: Task): void
  resolveHostContext(task: Task, backend: AgentBackend): TurnHostContext
  armDelegateSniffer(taskId: string, opts?: { sniffText?: boolean }): void
}

/** 认领与认领后的准备 */
export interface FollowUpClaimPorts {
  readonly shuttingDown: boolean
  readonly store: Pick<TaskStore, 'claimRun' | 'transaction'>
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'beginRun' | 'setPhase'>
  readonly doomWindows: Pick<DoomWindow, 'forget'>
  readonly requestSpans: Pick<RequestSpans, 'stampFollowUp'>
  sealInvestigationTask(taskId: string): void
  openClaimedRun(claim: RunClaim, backend: AgentBackend, session: 'reuse'): { collabProtocol: CollabProtocol; reservedTicket: RecoveryHandoffTicket | null; feedback: RunFeedbackState }
  recordChildDispatchAttempt(claimed: Task, runId: string, kind: 'followup', opts: { followUpOrigin?: 'user' }): void
  recordUser(taskId: string, text: string, expected?: TaskExpectation, requestSpan?: RequestSpanStamp, origin?: 'user' | 'system', eventId?: string): TaskEvent | null
  pushTask(taskId: string): void
  failLaunch(claim: RunClaim, error: string, opts?: { closeSession?: boolean }): Promise<boolean>
}

/** 迟到回灌、恢复对账与发送后确认 */
export interface LateDeliveryPorts {
  readonly store: Pick<TaskStore, 'get' | 'list' | 'matches' | 'updateIf'>
  readonly taskScopes: Pick<TaskScopes, 'peek'>
  readonly monitorManager: Pick<MonitorManager, 'releaseDelivery' | 'modeFor' | 'list' | 'isAuthoritativeOwner' | 'settleTarget' | 'claimDelivery' | 'confirmDelivery'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'inspectNotice' | 'state'>
  isCurrentRun(claim: RunClaim | undefined): boolean
  isChildTerminalSettled(child: Task): boolean
  childVersionExpectation(snap: Task): TaskExpectation
  undeliveredInvestigations(task: Task): Task[]
  isInvestigationSettled(task: Task): boolean
  workerNameOf(child: Task): string
  lateInvestigationRawText(child: Task): string
  peekFamilyNotesDelta(taskId: string): { version: number; deltaText: string } | null
  commitFamilyNotesVersion(taskId: string, version: number): void
  buildUserFollowUpDispatchAnchor(taskId: string, runId: string, liveParent: Task, backend: AgentBackend, opts: { origin?: 'user'; relay?: boolean }): string
  openDeliveriesNotice(task: Task): string
  markChildReportDelivered(childId: string, runId?: string, expected?: TaskExpectation): boolean
}

/** 回合前准备：守卫、副本预落盘、思考强度、基线与会话取舍 */
export interface FollowUpTurnPorts extends RunGuardPorts {
  readonly store: Pick<TaskStore, 'get' | 'updateIf'>
  readonly taskScopes: Pick<TaskScopes, 'of'>
  readonly kernel: Pick<ExecutionKernel, 'sessionOf' | 'workdirOf'>
  readonly triageAssessor: ((input: TriageAssessInput) => Promise<TriageAssessResult>) | null
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'beginRun' | 'setPhase'>
  meetingGuardAllows(task: Task): boolean
  closeSession(taskId: string, expected?: TaskExpectation, preserveProviderSession?: boolean): Promise<void>
  failTask(taskId: string, error: string, claim?: RunClaim): void
  pushTask(taskId: string): void
  note(taskId: string, text: string, expected?: TaskExpectation): void
  undeliveredInvestigations(task: Task): Task[]
  workerNameOf(child: Task): string
  lateInvestigationRawText(child: Task): string
  raceFollowUpPrep<T>(claim: RunClaim, promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }>
  persistFeedbackCopy(input: { sourceTaskId: string; workdir?: string; readOnlyWorkspace?: boolean; markdown: string }): Promise<PersistedReportCopyInfo | null>
  takeDoomEscalation(taskId: string): boolean
  ensureTaskIntegrationBaseline(taskId: string, task: Task, claim: RunClaim): Promise<IntegrationBaselineResult>
  contextRefreshes(task: Task): Array<() => Promise<void>>
  sessionMayOpenNewTurn(session: BackendSession): boolean
}

/** 内存会话续聊 */
export interface LiveTurnPorts extends RunGuardPorts {
  readonly store: Pick<TaskStore, 'matches'>
  readonly runScopes: Pick<RunScopes, 'of'>
  readonly kernel: Pick<ExecutionKernel, 'sessionOf'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'rehydrateAdoptedSpawnsForRun' | 'ensureRecoveryAdoptedForRun'>
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'beginRun' | 'setPhase'>
  opts(): { notify: boolean }
  raceFollowUpPrep<T>(claim: RunClaim, promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }>
  prepareMcpEndpoint(taskId: string, claim: RunClaim, backend: AgentBackend, mode: 'rebind'): Promise<BackendMcpEndpoint | undefined>
  sendTurnInternal(
    taskId: string,
    session: BackendSession,
    content: () => string,
    claim: RunClaim,
    turnOpts: { thinking?: ThinkingLevel; skipFamilyNotesDelta: boolean; allowDisconnectRecovery: boolean }
  ): Promise<BackendTurnResult & { hadSideEffects?: boolean }>
  closeSession(taskId: string, expected?: TaskExpectation, preserveProviderSession?: boolean): Promise<void>
  completeTurn(taskId: string, session: BackendSession, r: BackendTurnResult, claim: RunClaim, consultDepth: number, meetingTurn: boolean, relayRequested: boolean): Promise<string>
  notify(task: Task, what: string, body: string): void
}

/** 按 sessionId 重建会话 */
export interface ResumeTurnPorts extends RunGuardPorts {
  readonly store: Pick<TaskStore, 'get' | 'matches'>
  readonly runScopes: Pick<RunScopes, 'of'>
  readonly flowEngine: Pick<FlowEngine, 'run'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'rehydrateAdoptedSpawnsForRun' | 'ensureRecoveryAdoptedForRun'>
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'beginRun' | 'setPhase' | 'setPhaseIf'>
  opts(): { notify: boolean }
  failTask(taskId: string, error: string, claim?: RunClaim, opts?: { endReason?: BackendTurnEndReason }): void
  pushTask(taskId: string): void
  idleSentinel(taskId: string): { timeout: Promise<BackendTurnResult>; cancel: () => void }
  bumpTurnGen(taskId: string): number
  lifecycle(taskId: string): ReturnType<ExecutionKernel['lifecycle']>
  sessionChannel(router: SessionTurnRouter): BackendSessionEvents
  openTurn(taskId: string, router: SessionTurnRouter, claim: RunClaim, generation: number, session: undefined): TurnRecord
  buildNativeSystemPrompt(task: Task, backend: AgentBackend): string | undefined
  raceFollowUpPrep<T>(claim: RunClaim, promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }>
  prepareMcpEndpoint(taskId: string, claim: RunClaim, backend: AgentBackend, mode: 'new'): Promise<BackendMcpEndpoint | undefined>
  meetingGuardAllows(task: Task): boolean
  resolveSessionExtraMcp(taskId: string, task: Task, me: AgentLike | undefined, backend: AgentBackend, expected: TaskExpectation, emitNotes: boolean): BackendExtraMcpServer[] | undefined
  launchSession(claim: RunClaim, launch: SessionLaunch): Promise<BackendSession>
  bindSession(claim: RunClaim, started: { session: BackendSession; router: SessionTurnRouter; generation: number; workdir: string }): Promise<boolean>
  completeTurn(taskId: string, session: BackendSession, r: BackendTurnResult, claim: RunClaim, consultDepth: number, meetingTurn: boolean, relayRequested: boolean): Promise<string>
  notify(task: Task, what: string, body: string): void
  closeFlowTurn(claim: RunClaim, router: SessionTurnRouter | undefined, turnStampId: string | undefined): Promise<void>
  clearLeftoverSuspension(claim: RunClaim): void
  releaseFailedSession(claim: RunClaim, endReason: BackendTurnEndReason | undefined): Promise<boolean>
}

/** 续聊串接；各步骤的端口按模块分组下传 */
export interface FollowUpPorts {
  readonly admission: AdmissionPorts
  readonly claim: FollowUpClaimPorts
  readonly lateDelivery: LateDeliveryPorts
  readonly turn: FollowUpTurnPorts
  readonly live: LiveTurnPorts
  readonly resume: ResumeTurnPorts
  readonly kernel: Pick<ExecutionKernel, 'registerTurnStartObserver' | 'dropTurnStartObserver' | 'dropLaunchHandleForClaim'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'finishRun'>
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'beginRun' | 'setPhase' | 'setPhaseIf'>
  newRunId(taskId: string): string
  isCurrentRun(claim: RunClaim | undefined): boolean
  failTurn(claim: RunClaim, error: string, endReason: BackendTurnEndReason | undefined): Promise<{ failed: boolean; sessionKept: boolean }>
  failTask(taskId: string, error: string, claim?: RunClaim): void
  pushTask(taskId: string): void
  acquireFollowUpAgentSlot(task: Task, claim: RunClaim): Promise<(() => void) | undefined>
  compactBeforeFollowUp?(claim: RunClaim): Promise<unknown> | undefined
  endRun(taskId: string, runId: string): void
  /** 登记进在途回合表 */
  trackTurn<T>(taskId: string, promise: Promise<T>): Promise<T>
}
