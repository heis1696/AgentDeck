// 首跑各模块的宿主端口。每个模块只声明自己用到的动作；
// attach* 注入的服务与处理器晚于构造才赋值，一律做成 getter 或函数，使用时读取。
import type { CollabProtocol, RecoveryHandoffTicket } from '../../../shared/dispatch-identity'
import type { FamilyNoteRunnerPort } from '../../../shared/family'
import type { TriageAssessInput, TriageAssessResult } from '../../../shared/triage'
import type { Task } from '../../../shared/types'
import type { AgentBackend, BackendExtraMcpServer, BackendMcpEndpoint, BackendSession, BackendSessionEvents, BackendTurnEndReason, BackendTurnResult, DelegationTransport } from '../../backends/types'
import type { AgentLike } from '../../collab-types'
import type { DoomWindow } from '../../execution/doom-window'
import type { RunClaim, TurnRecord } from '../../execution/identity'
import type { SessionTurnRouter } from '../../execution/session-turn-router'
import type { McpDelegationServer } from '../../mcp-delegation-server'
import type { FlowEngine } from '../../pipeline/flow'
import type { RuntimeStatusTracker } from '../../execution/runtime-status'
import type { TaskExpectation, TaskStore } from '../../store'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { IntegrationBaselineResult } from '../integration-baseline'
import type { RequestSpans } from '../request-span'
import type { TaskScopes } from '../scopes'
import type { SessionLaunch, TurnHostContext } from '../turn-host'

/** 认领与认领后的同步准备 */
export interface FirstRunClaimPorts {
  readonly shuttingDown: boolean
  readonly store: Pick<TaskStore, 'get' | 'claimRun'>
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'beginRun' | 'setPhase'>
  readonly doomWindows: Pick<DoomWindow, 'forget'>
  readonly backends: ReadonlyMap<string, AgentBackend>
  readonly requestSpans: Pick<RequestSpans, 'stampRun'>
  enforceMeetingGuard(task: Task): boolean
  failTask(taskId: string, error: string): void
  pushTask(taskId: string): void
  newRunId(taskId: string): string
  resolveDelegationTransport(backend: AgentBackend): DelegationTransport
  openClaimedRun(claim: RunClaim, backend: AgentBackend, session: 'new', opts?: { resetArchive?: boolean }): { collabProtocol: CollabProtocol; reservedTicket: RecoveryHandoffTicket | null }
  bindInvestigationRun(task: Task, runId: string): string | undefined
  recordChildDispatchAttempt(claimed: Task, runId: string, kind: 'run', opts: { isAutoRetry: boolean }): void
  recordUser(taskId: string, text: string, expected?: TaskExpectation, requestSpan?: ReturnType<RequestSpans['stampRun']>): void
}

/** 首条消息组装 */
export interface FirstRunPromptPorts {
  readonly store: Pick<TaskStore, 'get' | 'readEvents' | 'relayArchive'>
  readonly taskScopes: Pick<TaskScopes, 'of' | 'peek'>
  readonly getSharedDir: (() => string) | null
  readonly teamEvolution: object | null
  readonly familyNotesPort: FamilyNoteRunnerPort | null
  opts(): { autoMergeToBase?: boolean; rulesInjectMaxChars?: number }
  note(taskId: string, text: string, expected?: TaskExpectation): void
}

/** 分诊与档位落库 */
export interface FirstRunTriagePorts {
  readonly store: Pick<TaskStore, 'get' | 'updateIf'>
  readonly triageAssessor: ((input: TriageAssessInput) => Promise<TriageAssessResult>) | null
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'beginRun' | 'setPhase'>
  touchWatchdog(taskId: string): void
  isCurrentRun(claim: RunClaim | undefined): boolean
  note(taskId: string, text: string, expected?: TaskExpectation): void
  pushTask(taskId: string): void
}

/** 启动节点 */
export interface FirstRunLaunchPorts {
  readonly store: Pick<TaskStore, 'get' | 'readEvents' | 'updateIf'>
  readonly getSharedDir: (() => string) | null
  readonly dispatchRecovery: Pick<DispatchRecovery, 'buildNoticePreview' | 'ensureRecoveryAdoptedForRun'>
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'beginRun' | 'setPhase' | 'setPhaseIf'>
  isCurrentRun(claim: RunClaim | undefined): boolean
  note(taskId: string, text: string, expected?: TaskExpectation): void
  pushTask(taskId: string): void
  ensureTaskIntegrationBaseline(taskId: string, task: Task, claim: RunClaim): Promise<IntegrationBaselineResult>
  refreshTaskWorkspaceContext(taskId: string, workdir: string): Promise<void>
  buildNativeSystemPrompt(task: Task, backend: AgentBackend): string | undefined
  prepareMcpEndpoint(taskId: string, claim: RunClaim, backend: AgentBackend, mode: 'new'): Promise<BackendMcpEndpoint | undefined>
  resolveSessionExtraMcp(taskId: string, task: Task, me: AgentLike | undefined, backend: AgentBackend, expected: TaskExpectation, emitNotes: boolean): BackendExtraMcpServer[] | undefined
  launchSession(claim: RunClaim, launch: SessionLaunch): Promise<BackendSession>
  bindSession(claim: RunClaim, started: { session: BackendSession; router: SessionTurnRouter; generation: number; workdir: string }): Promise<boolean>
}

/** 首跑串接、流程节点与收尾；各步骤的端口按模块分组下传 */
export interface FirstRunPorts {
  readonly claim: FirstRunClaimPorts
  readonly prompt: FirstRunPromptPorts
  readonly triage: FirstRunTriagePorts
  readonly launch: FirstRunLaunchPorts
  readonly store: Pick<TaskStore, 'flushEvents' | 'matches'>
  readonly getSharedDir: (() => string) | null
  readonly flowEngine: Pick<FlowEngine, 'run'>
  readonly mcpServer: Pick<McpDelegationServer, 'deactivateRun'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'finishRun'>
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'beginRun' | 'setPhase' | 'setPhaseIf'>
  opts(): { notify: boolean }
  isCurrentRun(claim: RunClaim | undefined): boolean
  pushTask(taskId: string): void
  bumpTurnGen(taskId: string): number
  sessionChannel(router: SessionTurnRouter): BackendSessionEvents
  openTurn(taskId: string, router: SessionTurnRouter, claim: RunClaim, generation: number, session: undefined, settle: (r: BackendTurnResult) => void): TurnRecord
  contextRefreshes(task: Task): Array<() => Promise<void>>
  resolveHostContext(task: Task, backend: AgentBackend): TurnHostContext
  buildNativeSystemPrompt(task: Task, backend: AgentBackend): string | undefined
  resolveTaskFamilyMeta(task: Task): { familyId: string; stageIndex: number; originTask: Task | null; previousStages: string[] }
  armDelegateSniffer(taskId: string, opts?: { sniffText?: boolean }): void
  idleSentinel(taskId: string): { timeout: Promise<BackendTurnResult>; cancel: () => void }
  failTurn(claim: RunClaim, error: string, endReason: BackendTurnEndReason | undefined): Promise<{ failed: boolean; sessionKept: boolean }>
  maybeAutoRetry(taskId: string, claim?: RunClaim): void
  notifyFailure(taskId: string, snapshot: Task, msg: string): void
  failLaunch(claim: RunClaim, error: string): Promise<boolean>
  completeTurn(taskId: string, session: BackendSession, r: BackendTurnResult, claim: RunClaim): Promise<string>
  closeFlowTurn(claim: RunClaim, router: SessionTurnRouter | undefined, turnStampId: string | undefined): Promise<void>
  clearLeftoverSuspension(claim: RunClaim): void
  endRun(taskId: string, runId: string): void
  notify(task: Task, what: string, body: string): void
}
