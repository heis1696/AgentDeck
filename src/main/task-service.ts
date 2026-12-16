import type { Task, RunTrigger, WorktreeInfo, ThinkingLevel, ThinkingSource, TaskForkMode, TaskTransferMeta } from '../shared/types'
import { resolveFamilyId } from '../shared/family'
import type { TaskCouncilMeta } from '../shared/inner-council'
import type { TaskConsultMeta } from '../shared/consult'
import type { TaskBorrowMeta } from '../shared/borrow'
import { sameExecutionOwner, type TaskStore } from './store'
import type { IssueStore } from './issue-store'
import { findHandoffSuccessor, repeatsHandoffPhase } from './handoff'
import { sameWorktreePath } from './git'
import { assertOrdinaryTaskAgent } from './ordinary-task-agent'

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
}

export interface HandoffTaskCreateInput {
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
    const ids = new Set(taskIds)
    const tasks = this.store.list()
    let changed = true
    while (changed) {
      changed = false
      for (const task of tasks) {
        if (task.parentTaskId && ids.has(task.parentTaskId) && !ids.has(task.id)) {
          ids.add(task.id)
          changed = true
        }
      }
    }
    return tasks.filter((task) => ids.has(task.id))
  }

  /** Retention deletes data only: never remove a branch or worktree. */
  async deleteTerminalCascade(taskIds: string[], forget: (id: string) => unknown, validate: (tasks: Task[]) => boolean): Promise<string[] | null> {
    const tasks = this.taskCascade(taskIds)
    const terminal = (items: Task[]) => items.every((task) => ['done', 'failed', 'cancelled'].includes(task.status))
    if (!terminal(tasks) || !validate(tasks)) return null
    const deleted = this.store.transaction((tx) => {
      const ids = new Set(taskIds)
      const all = tx.list()
      let grew = true
      while (grew) {
        grew = false
        for (const task of all) if (task.parentTaskId && ids.has(task.parentTaskId) && !ids.has(task.id)) { ids.add(task.id); grew = true }
      }
      const current = all.filter((task) => ids.has(task.id))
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
    assertOrdinaryTaskAgent(input.agentId)
    const dedupeKey = this.normalizeDedupeKey(input)
    const agent = input.agentId ? this.getAgent?.(input.agentId) : undefined
    assertOrdinaryTaskAgent(agent?.id)
    const backend = agent?.backend ?? input.backend ?? this.defaultBackend
    const title = input.title.trim() || '未命名任务'
    const prompt = input.prompt.trim()
    const task = this.store.transaction((tx) => {
      const existing = dedupeKey ? tx.list().find((item) => item.dedupeKey === dedupeKey) : undefined
      if (existing) assertOrdinaryTaskAgent(existing.agentId)
      const created = existing ?? tx.create({
        title, prompt, workdir: input.workdir ?? '', backend, trigger,
        ...(agent ? { agentId: agent.id } : (!this.getAgent && input.agentId) ? { agentId: input.agentId } : {}),
        ...(input.thinking ? { thinking: input.thinking } : {}),
        ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
        ...(input.thinkingReason?.trim() ? { thinkingReason: input.thinkingReason.trim().slice(0, 120) } : {}),
        ...(input.skipTriage ? { skipTriage: true } : {}),
        ...(input.handoff?.trim() ? { handoff: input.handoff.trim() } : {}),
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
        ...(input.investigation ? { investigation: true } : {}),
        ...(dedupeKey ? { dedupeKey } : {}),
        ...(delegateSourceRunId ? { delegateSourceRunId } : {}),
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
        if (patches.issueId !== undefined || patches.familyId !== undefined) tx.update(created.id, patches)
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
    return this.createTask({
      title: input.title,
      prompt: input.prompt,
      workdir: input.workdir ?? '',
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
    }, input.trigger ?? 'assignment', input.delegateSourceRunId)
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
      if (repeatsHandoffPhase(source, brief)) return null
      const firstLine = brief.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
      // 接力后继与源任务同一 familyId（家族身份沿接力链延续）
      const familyId = resolveFamilyId(source, new Map(tx.list().map((item) => [item.id, item])))
      // 继承源任务的集成分支与（若仍位于同一托管集成目录）worktree 元数据：
      // 保留原 ownerTaskId 对齐磁盘 sidecar，避免阶段 2 退化成「无集成分支标识、被误判主工作区」
      // 或后续追问尝试二次检出同一集成分支撞 Git 互斥；删除/清扫侧按共享引用保护该目录。
      const inheritedIntegration = source.integration?.branch
        ? {
            branch: source.integration.branch,
            note: source.integration.note || `沿用上一阶段集成分支 ${source.integration.branch}，确认后可自行 merge`
          }
        : undefined
      const inheritedWorktree = source.worktree
        && inheritedIntegration
        && source.worktree.branch === inheritedIntegration.branch
        && sameWorktreePath(source.workdir, source.worktree.path)
        ? { ...source.worktree }
        : undefined
      const task = tx.create({
        title: '▶ ' + (firstLine?.slice(0, 40) ?? source.title + ' (next phase)'),
        prompt: brief, workdir: source.workdir, agentId: source.agentId, backend: source.backend,
        issueId, continuesFrom: source.id, trigger: 'handoff',
        ...(familyId?.trim() ? { familyId: familyId.trim() } : {}),
        ...(inheritedIntegration ? { integration: inheritedIntegration } : {}),
        ...(inheritedWorktree ? { worktree: inheritedWorktree } : {}),
        ...(input.thinking ? { thinking: input.thinking } : {}),
        ...(input.thinkingSource ? { thinkingSource: input.thinkingSource } : {}),
        ...(input.thinkingReason?.trim() ? { thinkingReason: input.thinkingReason.trim().slice(0, 120) } : {}),
        ...(source.goalId ? { goalId: source.goalId } : {}),
        ...(phaseIndex !== undefined ? { phaseIndex } : {}),
        ...(input.start === 'parked' ? { parked: true } : {})
      })
      return { task, created: true }
    })
    if (resolved) this.issueStore?.syncEventually(this.store.list())
    return resolved
  }
}
