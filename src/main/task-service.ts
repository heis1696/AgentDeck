import type { Task, RunTrigger, WorktreeInfo, ThinkingLevel, ThinkingSource, TaskForkMode, TaskTransferMeta } from '../shared/types'
import type { TeamCollab, TeamCollabRef } from '../shared/team-collab'
import type { TaskCreateInput as IpcTaskCreateInput } from '../shared/contracts'
import { admitTeamCollab, type TeamCollabAdmission } from './team-collab/admission'
import { deriveSegmentId } from '../shared/dispatch-identity'
import { parseMemoryBudget, type MemoryBudget } from '../shared/memory-budget'
import { resolveFamilyId } from '../shared/family'
import type { TaskCouncilMeta } from '../shared/inner-council'
import type { TaskConsultMeta } from '../shared/consult'
import type { TaskBorrowMeta } from '../shared/borrow'
import { sameExecutionOwner, type TaskStore } from './store'
import type { IssueStore } from './issue-store'
import { findHandoffSuccessor, repeatsHandoffPhase } from './handoff'
import { isUnresolvedTransferredDelivery } from './delivery-handoff'
import { canSwitchContext, contextArchive } from './relay-admission'
import { relayGuardForAdvance } from './relay-watch'
import { relayHold } from './relay-gate'
import { hasPendingRelayInput } from './relay-safety'
import { collectTaskCascade } from './task-lifecycle'
import { resolveInheritedIntegrationState } from './git'
import { assertOrdinaryTaskAgent } from './ordinary-task-agent'
import { sameTeamCollabRef, TeamCollabDispatchError, validateTrustedChildTeamCollabRef } from './team-collab/dispatch'

/** The small agent shape needed to resolve a task's execution backend. */
export interface TaskAgentRef {
  id: string
  backend: string
}

export interface TaskCreateInput {
  title: string
  prompt: string
  workdir?: string
  backend?: string
  agentId?: string
  trigger?: RunTrigger
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  skipTriage?: boolean
  handoff?: string
  /** 持续施工；子单、目标、会议和内部会话传了也不生效 */
  continuousRelay?: boolean
  transfer?: TaskTransferMeta
  startNow?: boolean
  parked?: boolean
  backgroundRunning?: boolean
  suppressIssue?: boolean
  issueId?: string
  continuesFrom?: string
  /** 统一家族 ID：显式传入优先；缺省由 createTask 沿父/前驱继承或落根 Issue ID */
  familyId?: string
  forkedFromTaskId?: string
  forkedFromIssueId?: string
  forkFromSessionId?: string
  forkMode?: TaskForkMode
  goalId?: string
  phaseIndex?: number
  parentTaskId?: string
  workerIndex?: number
  unavailableReason?: string
  worktree?: WorktreeInfo
  /** 委派子单建单门禁：创建即持有，归属绑定+登记核实三步全过才翻面入队 */
  dispatchHold?: boolean
  /** 办公室会话标记：只由 AgentSessionRegistry 写入（不暴露在公开建单 IPC 白名单里） */
  officeAgentId?: string
  meetingId?: string
  meetingTaskRole?: Task['meetingTaskRole']
  council?: TaskCouncilMeta
  consult?: TaskConsultMeta
  borrow?: TaskBorrowMeta
  /** 用户指定或经派单者授权的本任务内存额度：仅普通根任务接受（parseMemoryBudget 严校验），
   *  子单、接力、fork、Goal 阶段等派生血缘不自动继承；审批凭据 memoryBudgetRequest 建单入口一律不收。 */
  memoryBudget?: MemoryBudget
  /** 只读调查子单标记：仅 ChildSpawner.spawnInvestigateChild 传入（不暴露在公开建单 IPC 白名单里） */
  investigation?: boolean
  /** Durable idempotency key for replayed creation requests. */
  dedupeKey?: string
  /** Public request id accepted by the Task IPC boundary. */
  requestId?: string
  /** Alias used by integrations that call this an idempotency key. */
  idempotencyKey?: string
}

/** Compatibility name used by IPC context and callers from the first stage. */
export type CreateTaskInput = TaskCreateInput

export interface ChildTaskCreateInput {
  parentTaskId: string
  dedupeKey?: string
  delegateSourceRunId?: string
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  title: string
  prompt: string
  workdir?: string
  backend: string
  agentId?: string
  workerIndex?: number
  unavailableReason?: string
  worktree?: WorktreeInfo
  dispatchHold?: boolean
  suppressIssue?: boolean
  council?: TaskCouncilMeta
  consult?: TaskConsultMeta
  borrow?: TaskBorrowMeta
  investigation?: boolean
  trigger?: RunTrigger
  /** 逻辑交付标识（dsp_ 前缀；仅 ChildSpawner 受理点通过内部通道传入） */
  dispatchId?: string
  /** 受理时冻结的跨度标识（rsp_ 前缀；仅内部通道传入，缺省时沿父单继承） */
  requestSpanId?: string
  /** 受理时冻结的阶段标识（seg_ 前缀；仅内部通道传入，缺省时沿父单继承） */
  segmentId?: string
  /** 联合攻坚子单归属（仅 ChildSpawner 通过 createChildTask 内部通道传入，公开建单不可伪造） */
  teamCollabRef?: TeamCollabRef
}

interface TrustedChildDispatchIdentity {
  dispatchId?: string
  requestSpanId?: string
  segmentId?: string
  teamCollabRef?: TeamCollabRef
}

function cleanIdentityField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

export interface HandoffTaskCreateInput {
  observed?: Pick<Task, 'runId' | 'executionOwner' | 'requestSpanId' | 'workVersion'> & { requirementVersion?: number }
  mode?: import('../shared/relay-progress').RelayMode
  sourceTaskId: string
  issueId: string
  brief: string
  start: 'auto' | 'parked'
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
}

export interface TaskServiceOptions {
  store: TaskStore
  issueStore?: IssueStore | null
  getAgent?: (agentId: string) => TaskAgentRef | undefined
  resolveAgent?: (agentId: string) => TaskAgentRef | undefined
  defaultBackend?: string
}

/**
 * Application boundary for all compatibility Task creation.
 *
 * TaskStore remains the durable compatibility store; this service owns the
 * invariants that used to be repeated by IPC, Goal and handoff callers.
 */
export class TaskService {
  private readonly store: TaskStore
  private readonly issueStore: IssueStore | null
  private readonly getAgent?: (agentId: string) => TaskAgentRef | undefined
  private readonly defaultBackend: string
  private readonly dedupe = new Map<string, string>()

  constructor(options: TaskServiceOptions)
  constructor(store: TaskStore, issueStore: IssueStore | null, getAgent?: (agentId: string) => TaskAgentRef | undefined)
  constructor(
    optionsOrStore: TaskServiceOptions | TaskStore,
    legacyIssueStore?: IssueStore | null,
    legacyGetAgent?: (agentId: string) => TaskAgentRef | undefined
  ) {
    if (legacyIssueStore !== undefined) {
      this.store = optionsOrStore as TaskStore
      this.issueStore = legacyIssueStore
      this.getAgent = legacyGetAgent
      this.defaultBackend = 'zcode'
      return
    }
    const options = optionsOrStore as TaskServiceOptions
    this.store = options.store
    this.issueStore = options.issueStore ?? null
    this.getAgent = options.getAgent ?? options.resolveAgent
    this.defaultBackend = options.defaultBackend ?? 'zcode'
  }

  taskCascade(taskIds: string[]): Task[] {
    return collectTaskCascade(this.store.list(), taskIds)
  }

  /** Retention deletes data only: never remove a branch or worktree. */
  async deleteTerminalCascade(taskIds: string[], forget: (id: string) => unknown, validate: (tasks: Task[]) => boolean): Promise<string[] | null> {
    const tasks = this.taskCascade(taskIds)
    const terminal = (items: Task[]) => items.every((task) => ['done', 'failed', 'cancelled'].includes(task.status))
    if (!terminal(tasks) || !validate(tasks)) return null
    const deleted = this.store.transaction((tx) => {
      const current = collectTaskCascade(tx.list(), taskIds)
      if (current.some((task) => task.gitOperation !== undefined)) return null
      if (current.length !== tasks.length || !terminal(current) || !current.every((task) => tasks.some((prior) => prior.id === task.id && prior.runId === task.runId && sameExecutionOwner(prior.executionOwner, task.executionOwner))) || !validate(current)) return null
      for (const task of current) tx.delete(task.id)
      return current.map((task) => task.id)
    })
    // Deletion wins the claim race before cleanup can stop any local session.
    // Failed validation must have no effects on a replacement execution.
    if (!deleted) return null
    for (const id of deleted) await forget(id)
    this.store.flush()
    return deleted
  }

  /** Return the task registered for a durable idempotency key. */
  deduped(key: string): Task | null {
    key = key.trim()
    if (!key) return null
    const cached = this.dedupe.get(key)
    if (cached) {
      const task = this.store.get(cached)
      if (task) return task
      this.dedupe.delete(key)
    }
    const persisted = this.store.list().find((task) => task.dedupeKey === key)
    if (persisted) this.dedupe.set(key, persisted.id)
    return persisted ?? null
  }

  private normalizeDedupeKey(input: TaskCreateInput): string | undefined {
    const aliases = [input.dedupeKey, input.requestId, input.idempotencyKey]
      .map((candidate) => typeof candidate === 'string' ? candidate.trim() : '')
      .filter(Boolean)
    if (new Set(aliases).size > 1) throw new Error('Conflicting task idempotency keys')
    return aliases[0]
  }

  /** Alias used by internal callers that model this as a request service. */
  create(input: TaskCreateInput, trigger: RunTrigger = input.trigger ?? 'assignment'): Task {
    return this.createTask(input, trigger)
  }

  createTask(input: TaskCreateInput, trigger: RunTrigger = input.trigger ?? 'assignment', delegateSourceRunId?: string): Task {
    // 公开建单入口绝不接收外部传入的 dispatchId / requestSpanId / segmentId / dispatchLedger / delegateOwnerRunId：
    // 仅经内部 createTaskInternal 的可信身份参数或事务内可信来源解析生成。
    return this.createTaskInternal(input, trigger, delegateSourceRunId)
  }

  async createTeamCollabTask(input: IpcTaskCreateInput, ports: TeamCollabAdmission): Promise<Task> {
    const { title, prompt, workdir, agentId, thinking, thinkingSource, thinkingReason, skipTriage,
      handoff, startNow, requestId, idempotencyKey, memoryBudget, teamCollab } = input
    const root = { title, prompt, workdir, agentId: agentId?.trim(), thinking, thinkingSource,
      thinkingReason, skipTriage, handoff, startNow, requestId, idempotencyKey, memoryBudget }
    const state = await admitTeamCollab({ ...root, teamCollab, trigger: input.trigger, continuousRelay: input.continuousRelay }, ports)
    return this.createTaskInternal(root, 'assignment', undefined, undefined, state)
  }

  private createTaskInternal(
    input: TaskCreateInput,
    trigger: RunTrigger = input.trigger ?? 'assignment',
    delegateSourceRunId?: string,
    trustedChildIdentity?: TrustedChildDispatchIdentity,
    authorizedRoot?: TeamCollab
  ): Task {
    assertOrdinaryTaskAgent(input.agentId)
    const dedupeKey = this.normalizeDedupeKey(input)
    // 内存额度只在普通根任务上生效：parseMemoryBudget 严校验（多余键、非法数值直接拒绝），
    // 派生血缘（子单/接力/fork/Goal 阶段）不自动继承也不接受显式注入。dedupe 幂等重放返回
    // 已有任务，天然不覆盖原值；这里提前校验使非法值在所有建单路径一致失败。
    const memoryBudget = input.memoryBudget != null ? parseMemoryBudget(input.memoryBudget) : undefined
    const derivedLineage = Boolean(input.parentTaskId || input.continuesFrom || input.forkedFromTaskId
      || input.forkedFromIssueId || input.forkFromSessionId || input.goalId)
    const rootMemoryBudget = derivedLineage ? undefined : memoryBudget
    const agent = input.agentId ? this.getAgent?.(input.agentId) : undefined
    assertOrdinaryTaskAgent(agent?.id)
    if (authorizedRoot && this.getAgent && !agent) throw new Error('Team coordinator is no longer available')
    const backend = agent?.backend ?? input.backend ?? this.defaultBackend
    const title = input.title.trim() || '未命名任务'
    const prompt = input.prompt.trim()
    const task = this.store.transaction((tx) => {
      let cachedTasks: Task[] | undefined
      const listTasks = () => (cachedTasks ??= tx.list())
      const existing = dedupeKey ? listTasks().find((item) => item.dedupeKey === dedupeKey) : undefined
      if (existing) assertOrdinaryTaskAgent(existing.agentId)
      if (existing && (existing.teamCollab || authorizedRoot)
        && (!existing.teamCollab || !authorizedRoot || existing.agentId !== input.agentId
          || existing.workdir !== input.workdir?.trim() || existing.teamCollab.mode !== authorizedRoot.mode
          || JSON.stringify(existing.teamCollab.captainIds) !== JSON.stringify(authorizedRoot.captainIds)
          || (authorizedRoot.mode === 'manual' && JSON.stringify(existing.teamCollab.plan) !== JSON.stringify(authorizedRoot.plan)))) {
        throw new Error('Conflicting team collaboration request')
      }
      const parent = input.parentTaskId ? tx.get(input.parentTaskId) : undefined
      const exemptFromDispatchIdentity = Boolean(
        input.officeAgentId
        || input.meetingId
        || parent?.officeAgentId
        || parent?.meetingId
      )
      const collabCheck = (input.parentTaskId || trustedChildIdentity?.teamCollabRef !== undefined)
        ? validateTrustedChildTeamCollabRef({
            parent,
            childAgentId: agent?.id ?? input.agentId,
            teamCollabRef: trustedChildIdentity?.teamCollabRef,
            isExemptInternal: exemptFromDispatchIdentity,
            isInvestigation: Boolean(input.investigation),
            isConsult: Boolean(input.consult),
            isCouncil: Boolean(input.council),
            isBorrow: Boolean(input.borrow),
            getTask: (id) => tx.get(id)
          })
        : { ok: true as const, ref: undefined }
      if (!collabCheck.ok) {
        throw new TeamCollabDispatchError(collabCheck.reason)
      }
      const resolvedTeamCollabRef = collabCheck.ref
      if (existing && resolvedTeamCollabRef && !sameTeamCollabRef(existing.teamCollabRef, resolvedTeamCollabRef)) {
        throw new TeamCollabDispatchError('联合攻坚幂等重放任务归属身份不一致，拒绝复用')
      }
      let resolvedDispatchId: string | undefined
      let resolvedRequestSpanId: string | undefined
      let resolvedSegmentId: string | undefined
      let deriveOwnSegmentId = false

      if (!existing) {
        const hold = parent && relayHold(listTasks(), parent.id)
        if (hold) throw new Error(hold)
        const source = input.continuesFrom ? tx.get(input.continuesFrom) : undefined
        // 办公室会话、会议容器与会议专属会话（含会议下属调查单）一律不盖调度跨度戳
        if (!exemptFromDispatchIdentity) {
          if (input.parentTaskId) {
            // a. 开发子单（内部通道传入）优先；b. 其他带 parentTaskId 子单沿父单继承
            resolvedDispatchId = cleanIdentityField(trustedChildIdentity?.dispatchId)
            resolvedRequestSpanId = cleanIdentityField(trustedChildIdentity?.requestSpanId) ?? cleanIdentityField(parent?.requestSpanId)
            resolvedSegmentId = cleanIdentityField(trustedChildIdentity?.segmentId) ?? cleanIdentityField(parent?.segmentId)
          } else if (input.continuesFrom) {
            // c. 接力后继 / 经 TaskService 建单的转接后继：继承来源任务当时的 requestSpanId，segmentId 取自身
            resolvedRequestSpanId = cleanIdentityField(source?.requestSpanId)
            deriveOwnSegmentId = true
          } else if (input.goalId) {
            // d. Goal 兜底新建阶段 Task：同一 goalId 下已有带跨度的顶层 Task 时继承最近一个的 requestSpanId
            let latestGoalTask: Task | undefined
            for (const candidate of listTasks()) {
              if (candidate.goalId !== input.goalId) continue
              if (candidate.parentTaskId || candidate.officeAgentId || candidate.meetingId) continue
              if (!cleanIdentityField(candidate.requestSpanId)) continue
              if (
                !latestGoalTask
                || candidate.createdAt > latestGoalTask.createdAt
                || (candidate.createdAt === latestGoalTask.createdAt && (candidate.phaseIndex ?? -1) > (latestGoalTask.phaseIndex ?? -1))
              ) {
                latestGoalTask = candidate
              }
            }
            if (latestGoalTask) {
              resolvedRequestSpanId = cleanIdentityField(latestGoalTask.requestSpanId)
              deriveOwnSegmentId = true
            }
          }
          // f. 其余顶层任务（含 Goal 首阶段、分叉任务）：创建时不写，留待首次启动新建跨度
        }
      }

      const created = existing ?? tx.create({
        ...(authorizedRoot ? { teamCollab: authorizedRoot } : {}),
        title, prompt, workdir: input.workdir?.trim() ?? '', backend, trigger,
        ...(agent ? { agentId: agent.id } : (!this.getAgent && input.agentId) ? { agentId: input.agentId } : {}),
        ...(input.thinking ? { thinking: input.thinking } : {}),
        ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
        ...(input.thinkingReason?.trim() ? { thinkingReason: input.thinkingReason.trim().slice(0, 120) } : {}),
        ...(input.skipTriage ? { skipTriage: true } : {}),
        ...(input.handoff?.trim() ? { handoff: input.handoff.trim() } : {}),
        ...(input.continuousRelay === true && !input.parentTaskId && !input.goalId && !input.meetingId
          && !input.officeAgentId && !input.consult && !input.council && !input.investigation && !input.suppressIssue
          ? { continuousRelay: true } : {}),
        ...(input.startNow === false || input.parked ? { parked: true } : {}),
        ...(input.backgroundRunning ? { backgroundRunning: true } : {}),
        ...(input.suppressIssue ? { suppressIssue: true } : {}),
        ...(input.issueId?.trim() ? { issueId: input.issueId.trim() } : {}),
        ...(input.transfer ? { transfer: input.transfer } : {}),
        ...(input.continuesFrom ? { continuesFrom: input.continuesFrom } : {}),
        ...(input.forkedFromTaskId ? { forkedFromTaskId: input.forkedFromTaskId } : {}),
        ...(input.forkedFromIssueId ? { forkedFromIssueId: input.forkedFromIssueId } : {}),
        ...(input.forkFromSessionId ? { forkFromSessionId: input.forkFromSessionId } : {}),
        ...(input.forkMode ? { forkMode: input.forkMode } : {}),
        ...(input.goalId ? { goalId: input.goalId } : {}),
        ...(input.phaseIndex !== undefined ? { phaseIndex: input.phaseIndex } : {}),
        ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
        ...(input.workerIndex !== undefined ? { workerIndex: input.workerIndex } : {}),
        ...(input.unavailableReason ? { unavailableReason: input.unavailableReason } : {}),
        ...(input.worktree ? { worktree: input.worktree } : {}),
        ...(input.dispatchHold ? { dispatchHold: true } : {}),
        ...(input.officeAgentId ? { officeAgentId: input.officeAgentId } : {}),
        ...(input.meetingId ? { meetingId: input.meetingId } : {}),
        ...(input.meetingTaskRole ? { meetingTaskRole: input.meetingTaskRole } : {}),
        ...(input.council ? { council: input.council } : {}),
        ...(input.consult ? { consult: input.consult } : {}),
      ...(input.borrow ? { borrow: input.borrow } : {}),
        ...(rootMemoryBudget ? { memoryBudget: rootMemoryBudget } : {}),
        ...(input.investigation ? { investigation: true } : {}),
        ...(dedupeKey ? { dedupeKey } : {}),
        ...(delegateSourceRunId ? { delegateSourceRunId } : {}),
        ...(resolvedDispatchId ? { dispatchId: resolvedDispatchId } : {}),
        ...(resolvedRequestSpanId ? { requestSpanId: resolvedRequestSpanId } : {}),
        ...(resolvedSegmentId ? { segmentId: resolvedSegmentId } : {}),
        ...(input.familyId?.trim() ? { familyId: input.familyId.trim() } : {})
      })
      if (!existing) {
        const patches: Partial<Task> = {}
        if (!created.suppressIssue && !created.issueId) patches.issueId = 'iss_' + created.id
        // 统一家族 ID：显式传入（已随 create 落在 created 上）优先；委派子单/阶段接力沿
        // parentTaskId → continuesFrom 继承；普通顶层任务落到自己的根 Issue ID；
        // 办公室会话等无 Issue 内部单不强写假家族。
        if (!created.familyId?.trim()) {
          if (input.parentTaskId || input.continuesFrom) {
            patches.familyId = resolveFamilyId(created, new Map(tx.list().map((item) => [item.id, item])))
          } else if (!created.suppressIssue) {
            patches.familyId = patches.issueId ?? created.issueId ?? 'iss_' + created.id
          }
        }
        if (deriveOwnSegmentId) {
          patches.segmentId = deriveSegmentId(created.id)
        }
        if (resolvedTeamCollabRef) {
          patches.teamCollabRef = resolvedTeamCollabRef
        }
        if (patches.issueId !== undefined || patches.familyId !== undefined || patches.segmentId !== undefined || patches.teamCollabRef !== undefined) tx.update(created.id, patches)
      }
      return tx.get(created.id)!
    })
    this.issueStore?.syncEventually(this.store.list())
    if (dedupeKey) this.dedupe.set(dedupeKey, task.id)
    return task
  }

  createChildTask(input: ChildTaskCreateInput): Task {
    const parent = this.store.get(input.parentTaskId)
    // 家族身份显式随父落盘：委派子单（含脑内会议成员）与宿主任务同一 familyId
    const familyId = parent
      ? resolveFamilyId(parent, new Map(this.store.list().map((item) => [item.id, item])))
      : undefined
    return this.createTaskInternal({
      title: input.title,
      prompt: input.prompt,
      workdir: input.workdir?.trim() ?? '',
      backend: input.backend,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.thinking ? { thinking: input.thinking } : {}),
      ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
      ...(input.thinkingReason ? { thinkingReason: input.thinkingReason } : {}),
      parentTaskId: input.parentTaskId,
      ...(familyId?.trim() ? { familyId: familyId.trim() } : {}),
      dedupeKey: input.dedupeKey,
      workerIndex: input.workerIndex,
      unavailableReason: input.unavailableReason,
      worktree: input.worktree,
      dispatchHold: input.dispatchHold,
      suppressIssue: parent?.meetingId ? true : input.suppressIssue,
      ...(input.council ? { council: input.council } : {}),
      ...(input.consult ? { consult: input.consult } : {}),
      ...(input.borrow ? { borrow: input.borrow } : {}),
      ...(input.investigation ? { investigation: true } : {}),
      ...(parent?.meetingId ? { meetingId: parent.meetingId, meetingTaskRole: 'investigation' as const } : {})
    }, input.trigger ?? 'assignment', input.delegateSourceRunId, {
      dispatchId: input.dispatchId,
      requestSpanId: input.requestSpanId,
      segmentId: input.segmentId,
      teamCollabRef: input.teamCollabRef
    })
  }

  /**
   * Create the next phase on the same Issue. Handoffs are idempotent for a
   * source so reworded stream/replay callbacks cannot add parallel successors.
   */
  createHandoffTask(input: HandoffTaskCreateInput): Task | null {
    return this.resolveHandoffTask(input)?.task ?? null
  }

  resolveHandoffTask(input: HandoffTaskCreateInput): { task: Task; created: boolean } | null {
    const resolved = this.store.transaction((tx) => {
      const source = tx.get(input.sourceTaskId)
      if (!source) return null
      const brief = input.brief.trim()
      if (!brief) return null
      const issueId = source.issueId ?? input.issueId.trim()
      if (!issueId) return null
      const existing = findHandoffSuccessor(tx.list(), { id: source.id, issueId })
      const phaseIndex = source.goalId === undefined ? undefined : (source.phaseIndex ?? 0) + 1
      if (existing) {
        if (source.goalId && (existing.goalId !== source.goalId || existing.phaseIndex !== phaseIndex)) {
          tx.update(existing.id, { goalId: source.goalId, phaseIndex })
        }
        return { task: tx.get(existing.id)!, created: false }
      }
      // A4：先到的待答/待发输入优先于新接力——无有效后继且源任务仍有未决用户输入时拒绝建后继，
      // 原任务完成后由待发送队列按原意图派发；已有后继的重放仍走上面的幂等分支，不重复拦截。
      if (relayHold(tx.list(), source.id) || hasPendingRelayInput(source) || source.deliveryTransferToTaskId || source.relayControl === 'pause' || source.relayControl === 'stop') return null
      if (source.deliveryIntegrationNeedsReview || tx.list().some(c => c.deliveryHandoff?.ownerTaskId === source.id && isUnresolvedTransferredDelivery(c))) return null
      const observed = input.observed
      if (observed && (source.status !== 'running' || source.runId !== observed.runId
        || !sameExecutionOwner(source.executionOwner, observed.executionOwner)
        || source.requestSpanId !== observed.requestSpanId || source.workVersion !== observed.workVersion
        || source.relayProgress?.requirementVersion !== observed.requirementVersion)) return null
      if (!source.goalId && (source.parked || source.dispatchHold || source.status === 'cancelled' || source.status === 'failed')) return null
      if (input.mode === 'context') {
        if (!canSwitchContext(source)) return null
        const archive = tx.relayArchive?.(source.id) ?? contextArchive(this.store, source, tx.list())
        if (!archive || archive.gaps.length || relayGuardForAdvance(archive, brief, 'context').decision !== 'continue') return null
      } else {
        const entryId = source.relayProgress?.stageTaskId
        const stagePrompt = entryId && entryId !== source.id ? tx.get(entryId)?.prompt : undefined
        if ((input.mode !== undefined && input.mode !== 'phase') || repeatsHandoffPhase(source, brief, stagePrompt)) return null
      }
      const firstLine = brief.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
      // 接力后继与源任务同一 familyId（家族身份沿接力链延续）
      const familyId = resolveFamilyId(source, new Map(tx.list().map((item) => [item.id, item])))
      // 继承源任务的集成分支与（若仍位于同一托管集成目录）worktree 元数据：
      // 保留原 ownerTaskId 对齐磁盘 sidecar，避免阶段 2 退化成「无集成分支标识、被误判主工作区」
      // 或后续追问尝试二次检出同一集成分支撞 Git 互斥；删除/清扫侧按共享引用保护该目录。
      const inherited = resolveInheritedIntegrationState(source, source.workdir, '沿用上一阶段集成分支')
      const exemptFromDispatchIdentity = Boolean(source.officeAgentId || source.meetingId)
      const inheritedRequestSpanId = exemptFromDispatchIdentity ? undefined : cleanIdentityField(source.requestSpanId)
      const task = tx.create({
        title: '▶ ' + (firstLine?.slice(0, 40) ?? source.title + ' (next phase)'),
        prompt: brief, workdir: inherited.workdir, agentId: source.agentId, backend: source.backend,
        issueId, continuesFrom: source.id, trigger: 'handoff',
        ...(input.mode ? { relayMode: input.mode } : {}),
        ...(source.continuousRelay && !source.goalId ? { continuousRelay: true } : {}),
        ...(familyId?.trim() ? { familyId: familyId.trim() } : {}),
        ...(inherited.integration ? { integration: inherited.integration } : {}),
        ...(inherited.worktree ? { worktree: inherited.worktree } : {}),
        ...(input.thinking ? { thinking: input.thinking } : {}),
        ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
        ...(input.thinkingReason?.trim() ? { thinkingReason: input.thinkingReason.trim().slice(0, 120) } : {}),
        ...(source.goalId ? { goalId: source.goalId } : {}),
        ...(phaseIndex !== undefined ? { phaseIndex } : {}),
        ...(input.start === 'parked' ? { parked: true } : {}),
        ...(inheritedRequestSpanId ? { requestSpanId: inheritedRequestSpanId } : {})
      })
      if (source.relayIntent) tx.update(source.id, { relayIntent: undefined })
      if (!exemptFromDispatchIdentity) {
        tx.update(task.id, { segmentId: deriveSegmentId(task.id) })
      }
      return { task: tx.get(task.id)!, created: true }
    })
    if (resolved) this.issueStore?.syncEventually(this.store.list())
    return resolved
  }
}
