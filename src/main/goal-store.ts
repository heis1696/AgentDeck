import fs from 'node:fs'
import path from 'node:path'
import { isGoalStatus, type AcceptanceCriterion, type Goal, type GoalApprovalSnapshot, type GoalCheckpoint, type GoalRun, type GoalSpecDecision, type GoalSpecSnapshot, type GoalStatus, type Task, type TaskEvent, type TaskUsage } from '../shared/types'
import { executionRecordFromTask } from '../shared/taskflow'
import { EventLog } from './event-log'
import { atomicWriteJson, isJsonObject, withStorageTransaction } from './persistence'

/** Versioned durable index for long-running goals. */
export const GOAL_INDEX_SCHEMA_VERSION = 1 as const

export interface GoalIndexDocument {
  schemaVersion: typeof GOAL_INDEX_SCHEMA_VERSION
  goals: Goal[]
  runs: GoalRun[]
  checkpoints: GoalCheckpoint[]
  specSnapshots?: GoalSpecSnapshot[]
  specDecisions?: GoalSpecDecision[]
  specApprovals?: GoalApprovalSnapshot[]
}

export interface GoalCreateRecord {
  issueId: string
  text: string
  completionConditions: string[]
  acceptanceCriteria?: Array<Pick<AcceptanceCriterion, 'id' | 'text'> | string>
  stopConditions: string[]
  maxRuns: number
  maxDurationMs: number
  blockCap?: number
  noProgressCap?: number
  workdir: string
  agentId?: string
  backend?: string
  status?: GoalStatus
}

export interface GoalCheckpointRecord {
  goalId: string
  runId: string
  phaseIndex: number
  summary: string
  completedConditions: string[]
  incompleteConditions: string[]
  nextPlan: string
  blockers: string[]
  createdAt?: number
  durationMs?: number
  usage?: TaskUsage
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean) : []
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function normalizeAcceptance(value: unknown, fallback: string[] = []): AcceptanceCriterion[] {
  const source = Array.isArray(value) ? value : fallback
  return source.flatMap((item, index) => {
    if (typeof item === 'string') {
      const text = item.trim()
      return text ? [{ id: `ac_${index}`, text, status: 'pending' as const }] : []
    }
    if (!isJsonObject(item) || typeof item.text !== 'string' || !item.text.trim()) return []
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `ac_${index}`
    const status = item.status === 'passed' || item.status === 'failed' ? item.status : 'pending'
    return [{ id, text: item.text.trim(), status, ...(typeof item.passedAt === 'number' && Number.isFinite(item.passedAt) ? { passedAt: item.passedAt } : {}), ...(typeof item.evidence === 'string' && item.evidence.trim() ? { evidence: item.evidence.trim() } : {}) }]
  })
}

function normalizeApprovalSnapshot(value: unknown) {
  if (!isJsonObject(value)) return undefined
  if (typeof value.requestId !== 'string' || typeof value.goalId !== 'string' || typeof value.workVersion !== 'string' || typeof value.actor !== 'string') return undefined
  if (typeof value.specGeneration !== 'number' || !Number.isInteger(value.specGeneration) || value.specGeneration < 1) return undefined
  if (typeof value.approvedAt !== 'number' || !Number.isFinite(value.approvedAt) || value.approvedAt <= 0) return undefined
  return {
    requestId: value.requestId.trim(), goalId: value.goalId.trim(), specGeneration: value.specGeneration,
    workVersion: value.workVersion.trim(), approvedAt: value.approvedAt, actor: value.actor.trim()
  }
}

function validGoal(value: unknown): value is Goal {
  if (!isJsonObject(value)) return false
  return typeof value.id === 'string' && !!value.id
    && typeof value.issueId === 'string' && !!value.issueId
    && typeof value.text === 'string'
    && Array.isArray(value.completionConditions) && Array.isArray(value.stopConditions)
    && typeof value.maxRuns === 'number' && Number.isFinite(value.maxRuns)
    && typeof value.maxDurationMs === 'number' && Number.isFinite(value.maxDurationMs)
    && isGoalStatus(value.status)
    && typeof value.runCount === 'number' && typeof value.totalDurationMs === 'number'
    && typeof value.createdAt === 'number' && typeof value.updatedAt === 'number'
}

/**
 * Goal metadata is intentionally kept separate from tasks.json. Writes use
 * the same temporary-file + rename discipline as TaskStore/IssueStore.
 */
export class GoalStore {
  private readonly userDataDir: string
  private readonly dir: string
  private readonly file: string
  private readonly eventLog: EventLog
  private data: GoalIndexDocument = { schemaVersion: GOAL_INDEX_SCHEMA_VERSION, goals: [], runs: [], checkpoints: [], specSnapshots: [], specDecisions: [], specApprovals: [] }
  /** 与 this.data 配对的索引文件磁盘身份（dev:ino:size:mtimeMs，同 TaskStore/IssueStore）：
   *  主进程与 sidecar 双写者共用一份 goals/index.json，他进程落盘（或本进程再落盘）
   *  即换身份——读前失效重载、写前锁内重载，双方不再各自抱死装载时的内存。 */
  private dataIdentity: string | undefined

  constructor(userDataDir: string) {
    this.userDataDir = userDataDir
    this.dir = path.join(userDataDir, 'goals')
    this.file = path.join(this.dir, 'index.json')
    this.eventLog = new EventLog(path.join(this.dir, 'events.jsonl'))
    fs.mkdirSync(this.dir, { recursive: true })
    withStorageTransaction(userDataDir, () => this.load())
  }

  /** 索引文件磁盘身份复合键；stat 不可读视为已变（朝安全方向失效）。 */
  private fileIdentity(): string | undefined {
    try {
      const stat = fs.statSync(this.file, { bigint: true })
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
    } catch {
      return undefined
    }
  }

  private load() {
    const identity = this.fileIdentity()
    if (this.dataIdentity !== undefined && identity === this.dataIdentity) return
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    try {
      const parsed = JSON.parse(raw) as Partial<GoalIndexDocument>
      if (parsed.schemaVersion !== GOAL_INDEX_SCHEMA_VERSION) {
        throw new Error(`Unsupported goal index schema version: ${String(parsed.schemaVersion)}`)
      }
      const goals = Array.isArray(parsed.goals) ? parsed.goals.filter(validGoal).map((goal) => ({
        ...goal,
        completionConditions: stringArray(goal.completionConditions),
        stopConditions: stringArray(goal.stopConditions),
        runCount: Number.isFinite(goal.runCount) ? goal.runCount : 0,
        totalDurationMs: Number.isFinite(goal.totalDurationMs) ? goal.totalDurationMs : 0,
        noProgress: typeof goal.noProgress === 'number' && Number.isFinite(goal.noProgress) ? Math.max(0, goal.noProgress) : 0,
        noProgressCap: typeof goal.noProgressCap === 'number' && Number.isFinite(goal.noProgressCap) && goal.noProgressCap > 0 ? Math.floor(goal.noProgressCap) : 2,
        blockCount: typeof goal.blockCount === 'number' && Number.isFinite(goal.blockCount) ? Math.max(0, goal.blockCount) : 0,
        blockCap: typeof goal.blockCap === 'number' && Number.isFinite(goal.blockCap) && goal.blockCap > 0 ? Math.floor(goal.blockCap) : 8,
        ...(typeof goal.progressKey === 'string' && goal.progressKey ? { progressKey: goal.progressKey } : {}),
        ...(typeof goal.stopReason === 'string' && goal.stopReason ? { stopReason: goal.stopReason } : {}),
        acceptanceCriteria: normalizeAcceptance(goal.acceptanceCriteria, stringArray(goal.completionConditions))
      })) : []
      const runs = Array.isArray(parsed.runs) ? parsed.runs.filter((run): run is GoalRun => isJsonObject(run)
        && typeof run.id === 'string' && !!run.id
        && typeof run.goalId === 'string' && !!run.goalId
        && typeof run.phaseIndex === 'number' && Number.isInteger(run.phaseIndex) && run.phaseIndex >= 0
        && typeof run.issueId === 'string' && !!run.issueId
        && typeof run.taskId === 'string' && !!run.taskId
        && typeof run.trigger === 'string'
        && typeof run.prompt === 'string'
        && typeof run.transcriptEventCount === 'number'
        && (run.status === 'running' || run.status === 'completed' || run.status === 'cancelled' || run.status === 'error')) : []
      const checkpoints = Array.isArray(parsed.checkpoints) ? parsed.checkpoints.filter((cp): cp is GoalCheckpoint => isJsonObject(cp)
        && typeof cp.id === 'string' && !!cp.id
        && typeof cp.goalId === 'string' && !!cp.goalId
        && typeof cp.runId === 'string' && !!cp.runId
        && typeof cp.phaseIndex === 'number' && Number.isInteger(cp.phaseIndex) && cp.phaseIndex >= 0
        && typeof cp.summary === 'string').map((cp) => ({
        ...cp,
        completedConditions: stringArray(cp.completedConditions),
        incompleteConditions: stringArray(cp.incompleteConditions),
        blockers: stringArray(cp.blockers),
        nextPlan: typeof cp.nextPlan === 'string' ? cp.nextPlan : ''
      })) : []
      const specSnapshots = Array.isArray(parsed.specSnapshots) ? parsed.specSnapshots.filter((snapshot): snapshot is GoalSpecSnapshot => isJsonObject(snapshot)
        && typeof snapshot.id === 'string' && !!snapshot.id
        && typeof snapshot.goalId === 'string' && !!snapshot.goalId
        && typeof snapshot.generation === 'number' && Number.isInteger(snapshot.generation) && snapshot.generation >= 0
        && typeof snapshot.text === 'string'
        && Array.isArray(snapshot.acceptanceCriteria)
        && Array.isArray(snapshot.completionConditions)
        && Array.isArray(snapshot.stopConditions)
        && typeof snapshot.createdAt === 'number'
        && typeof snapshot.outcomeGatePassed === 'boolean'
        && (snapshot.decision === 'initial' || snapshot.decision === 'applied' || snapshot.decision === 'rejected' || snapshot.decision === 'rollback')).map((snapshot) => ({
        ...snapshot,
        acceptanceCriteria: normalizeAcceptance(snapshot.acceptanceCriteria),
        completionConditions: stringArray(snapshot.completionConditions),
        stopConditions: stringArray(snapshot.stopConditions)
      })) : []
      for (const snapshot of specSnapshots) {
        if (snapshot.goalSnapshot) snapshot.goalSnapshot = { ...snapshot.goalSnapshot, acceptanceCriteria: normalizeAcceptance(snapshot.goalSnapshot.acceptanceCriteria, stringArray(snapshot.goalSnapshot.completionConditions)) }
        if (snapshot.checkpoint) snapshot.checkpoint = { ...snapshot.checkpoint, completedConditions: stringArray(snapshot.checkpoint.completedConditions), incompleteConditions: stringArray(snapshot.checkpoint.incompleteConditions), blockers: stringArray(snapshot.checkpoint.blockers) }
        if (snapshot.approvalSnapshot) snapshot.approvalSnapshot = normalizeApprovalSnapshot(snapshot.approvalSnapshot)
      }
      const specDecisions = Array.isArray(parsed.specDecisions) ? parsed.specDecisions.filter((item): item is GoalSpecDecision => isJsonObject(item)
        && typeof item.id === 'string' && !!item.id
        && typeof item.goalId === 'string' && !!item.goalId
        && typeof item.generation === 'number' && Number.isInteger(item.generation) && item.generation >= 1
        && (item.decision === 'applied' || item.decision === 'rejected' || item.decision === 'rollback')
        && typeof item.createdAt === 'number' && typeof item.reason === 'string') : []
      for (const decision of specDecisions) if (decision.approvalSnapshot) decision.approvalSnapshot = normalizeApprovalSnapshot(decision.approvalSnapshot)
      const specApprovals = Array.isArray(parsed.specApprovals)
        ? parsed.specApprovals.map(normalizeApprovalSnapshot).filter((item): item is GoalApprovalSnapshot => !!item)
        : []
      this.data = { schemaVersion: GOAL_INDEX_SCHEMA_VERSION, goals, runs, checkpoints, specSnapshots, specDecisions, specApprovals }
      this.dataIdentity = identity
      // Legacy v1 goals predate Loop 4 snapshots. Materialize their current
      // spec as generation 1 so later rollback/replay has a complete lineage.
      let backfilled = false
      for (const goal of goals) {
        if (specSnapshots.some((snapshot) => snapshot.goalId === goal.id)) continue
        specSnapshots.push({
          id: this.id('spec'),
          goalId: goal.id,
          generation: 1,
          text: goal.text,
          acceptanceCriteria: normalizeAcceptance(goal.acceptanceCriteria, stringArray(goal.completionConditions)),
          completionConditions: [...goal.completionConditions],
          stopConditions: [...goal.stopConditions],
          createdAt: goal.createdAt,
          outcomeGatePassed: false,
          decision: 'initial',
          goalSnapshot: { ...goal, acceptanceCriteria: goal.acceptanceCriteria?.map((criterion) => ({ ...criterion })) },
          reason: 'backfilled from legacy Goal record'
        })
        backfilled = true
      }
      // 读路径（无锁）也可能触发这份一次性补档落盘：先确认读取期间磁盘身份未再变，
      // 避免把基于旧底版的补档覆写到他人已提交的版本上（写路径持锁，不受此限）。
      if (backfilled && this.fileIdentity() === identity) this.save()
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error))
    }
  }

  private save() {
    // 唯一临时名 + fsync + 原子替换：双写者不再互踩固定 .tmp，目标文件也不会因
    // 写一半失败而损坏（TaskStore/IssueStore 同款纪律）。
    atomicWriteJson(this.file, this.data)
    this.dataIdentity = this.fileIdentity()
  }

  private appendGoalEvent(goalId: string, text: string, data: Record<string, unknown> = {}) {
    this.eventLog.append({ ts: Date.now(), kind: 'status', text, data: { goalId, ...data } })
  }

  events(goalId: string, afterSeq = 0): TaskEvent[] {
    return this.eventLog.read(afterSeq).filter((event) => {
      const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {}
      return data.goalId === goalId
    })
  }

  private id(prefix: string) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  }

  list() {
    this.load()
    return [...this.data.goals].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(id: string) {
    this.load()
    return this.data.goals.find((goal) => goal.id === id) ?? null
  }

  create(input: GoalCreateRecord): Goal {
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      const now = Date.now()
      const goal: Goal = {
        id: this.id('goal'),
        issueId: input.issueId,
        text: input.text,
        completionConditions: [...input.completionConditions],
        acceptanceCriteria: normalizeAcceptance(input.acceptanceCriteria, input.completionConditions),
        stopConditions: [...input.stopConditions],
        maxRuns: input.maxRuns,
        maxDurationMs: input.maxDurationMs,
        blockCap: input.blockCap ?? 8,
        status: input.status ?? 'draft',
        runCount: 0,
        totalDurationMs: 0,
        noProgress: 0,
        noProgressCap: input.noProgressCap ?? 2,
        blockCount: 0,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(input.backend ? { backend: input.backend } : {}),
        ...(input.workdir ? { workdir: input.workdir } : {}),
        createdAt: now,
        updatedAt: now
      }
      this.data.goals.push(goal)
      this.writeSpecSnapshot({
        goalId: goal.id,
        generation: 1,
        text: goal.text,
        acceptanceCriteria: goal.acceptanceCriteria ?? [],
        completionConditions: goal.completionConditions,
        stopConditions: goal.stopConditions,
        outcomeGatePassed: false,
        decision: 'initial',
        goalSnapshot: { ...goal, acceptanceCriteria: goal.acceptanceCriteria?.map((criterion) => ({ ...criterion })) }
      })
      this.save()
      return goal
    })
  }

  update(id: string, patch: Partial<Omit<Goal, 'id' | 'createdAt'>>): Goal | null {
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      const goal = this.get(id)
      if (!goal) return null
      Object.assign(goal, patch, { updatedAt: Date.now() })
      this.save()
      return goal
    })
  }

  /** 删除目标及其全部运行/检查点记录（「清除目标模式」用）；id 不存在返回 false */
  delete(id: string): boolean {
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      const before = this.data.goals.length
      this.data.goals = this.data.goals.filter((goal) => goal.id !== id)
      if (this.data.goals.length === before) return false
      this.data.runs = this.data.runs.filter((run) => run.goalId !== id)
      this.data.checkpoints = this.data.checkpoints.filter((checkpoint) => checkpoint.goalId !== id)
      this.data.specSnapshots = (this.data.specSnapshots ?? []).filter((snapshot) => snapshot.goalId !== id)
      this.data.specDecisions = (this.data.specDecisions ?? []).filter((decision) => decision.goalId !== id)
      this.data.specApprovals = (this.data.specApprovals ?? []).filter((approval) => approval.goalId !== id)
      this.save()
      return true
    })
  }

  runs(goalId: string): GoalRun[] {
    this.load()
    return this.data.runs.filter((run) => run.goalId === goalId).sort((a, b) => (a.phaseIndex - b.phaseIndex) || ((a.startedAt ?? 0) - (b.startedAt ?? 0)))
  }

  getRun(id: string) {
    this.load()
    return this.data.runs.find((run) => run.id === id) ?? null
  }

  /** Upsert is keyed by execution id so repeated TaskChanged events are safe. */
  upsertRun(run: GoalRun): GoalRun {
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      return this.writeRun(run)
    })
  }

  /** Project the compatibility Task shape into a goal-owned Run. */
  upsertRunFromTask(task: Task): GoalRun | null {
    if (!task.goalId) return null
    const goalId = task.goalId
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      const execution = executionRecordFromTask(task)
      const run: GoalRun = {
        ...execution,
        goalId,
        phaseIndex: task.phaseIndex ?? this.runs(goalId).length
      }
      return this.writeRun(run)
    })
  }

  /** 锁内私有核：追加/更新一条 run 并落盘。upsertRunFromTask 复用以免公共方法嵌套加锁。 */
  private writeRun(run: GoalRun): GoalRun {
    const current = this.getRun(run.id)
    if (current) Object.assign(current, run)
    else this.data.runs.push({ ...run })
    this.save()
    return current ?? run
  }

  checkpoints(goalId: string): GoalCheckpoint[] {
    this.load()
    return this.data.checkpoints.filter((checkpoint) => checkpoint.goalId === goalId).sort((a, b) => (a.phaseIndex - b.phaseIndex) || (a.createdAt - b.createdAt))
  }

  /** Return immutable Loop 4 specification snapshots in generation order. */
  snapshots(goalId: string): GoalSpecSnapshot[] {
    this.load()
    return (this.data.specSnapshots ?? []).filter((snapshot) => snapshot.goalId === goalId)
      .sort((a, b) => (a.generation - b.generation) || (a.createdAt - b.createdAt))
      .map(cloneJson)
  }

  snapshotForGeneration(goalId: string, generation: number) {
    return this.snapshots(goalId).find((snapshot) => snapshot.generation === generation) ?? null
  }

  saveSpecSnapshot(input: Omit<GoalSpecSnapshot, 'id' | 'createdAt'> & { id?: string; createdAt?: number }): GoalSpecSnapshot {
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      return this.writeSpecSnapshot(input)
    })
  }

  /** 锁内私有核：构建、幂等校验、追加、落盘、发事件。create() 复用以免公共方法嵌套加锁。 */
  private writeSpecSnapshot(input: Omit<GoalSpecSnapshot, 'id' | 'createdAt'> & { id?: string; createdAt?: number }): GoalSpecSnapshot {
    const snapshot: GoalSpecSnapshot = {
      ...input,
      id: input.id ?? this.id('spec'),
      createdAt: input.createdAt ?? Date.now(),
      acceptanceCriteria: input.acceptanceCriteria.map((criterion) => ({ ...criterion })),
      completionConditions: [...input.completionConditions],
      stopConditions: [...input.stopConditions]
    }
    if (snapshot.goalSnapshot) snapshot.goalSnapshot = { ...snapshot.goalSnapshot, acceptanceCriteria: snapshot.goalSnapshot.acceptanceCriteria?.map((criterion) => ({ ...criterion })) }
    if (snapshot.checkpoint) snapshot.checkpoint = { ...snapshot.checkpoint, completedConditions: [...snapshot.checkpoint.completedConditions], incompleteConditions: [...snapshot.checkpoint.incompleteConditions], blockers: [...snapshot.checkpoint.blockers] }
    const snapshots = this.data.specSnapshots ?? (this.data.specSnapshots = [])
    const existing = snapshots.find((item) => item.id === snapshot.id)
    if (existing) {
      // Snapshots are append-only records. Replaying the exact same write is
      // idempotent; a caller may not mutate history by reusing an old id.
      if (JSON.stringify(existing) !== JSON.stringify(snapshot)) throw new Error(`spec snapshot id already exists: ${snapshot.id}`)
      return cloneJson(existing)
    }
    snapshots.push(cloneJson(snapshot))
    this.save()
    this.appendGoalEvent(snapshot.goalId, `goal.spec.${snapshot.decision}`, { generation: snapshot.generation, snapshotId: snapshot.id })
    return cloneJson(snapshot)
  }

  /** Update the current generation with runtime evidence without creating a new generation. */
  updateSpecSnapshot(goalId: string, generation: number, patch: Partial<Pick<GoalSpecSnapshot, 'outcomeGatePassed' | 'checkpoint' | 'goalSnapshot'>>): GoalSpecSnapshot | null {
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      const snapshots = this.data.specSnapshots ?? []
      const snapshot = snapshots.find((item) => item.goalId === goalId && item.generation === generation)
      if (!snapshot) return null
      Object.assign(snapshot, cloneJson(patch))
      this.save()
      this.appendGoalEvent(goalId, 'goal.spec.evidence', { generation, checkpointId: patch.checkpoint?.id, outcomeGatePassed: patch.outcomeGatePassed === true })
      return cloneJson(snapshot)
    })
  }

  /** Atomically commit a new Goal specification, its snapshot, and decision.
   *  `snapshot`/`decision` 的 `generation` 均可省略——一律由本方法在锁内分配，调用方传入的值会被覆盖。 */
  commitSpecEvolution(input: {
    goalId: string
    goalPatch: Partial<Omit<Goal, 'id' | 'createdAt'>>
    snapshot: Omit<GoalSpecSnapshot, 'id' | 'createdAt' | 'generation'> & { id?: string; createdAt?: number; generation?: number }
    decision: Omit<GoalSpecDecision, 'id' | 'createdAt' | 'generation'> & { id?: string; createdAt?: number; generation?: number }
  }): GoalSpecSnapshot | null {
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      const goal = this.get(input.goalId)
      if (!goal) return null
      // 代数在锁内分配（与 recordSpecDecision 同口径）：调用方传入的 generation 可能是
      // 锁外读算的陈旧值，并发写者会撞成同一代。以锁内实测最大值为准，两处始终一致。
      const generation = this.nextSpecGeneration(input.goalId)
      const snapshot: GoalSpecSnapshot = {
        ...input.snapshot,
        generation,
        id: input.snapshot.id ?? this.id('spec'),
        createdAt: input.snapshot.createdAt ?? Date.now(),
        acceptanceCriteria: input.snapshot.acceptanceCriteria.map((criterion) => ({ ...criterion })),
        completionConditions: [...input.snapshot.completionConditions],
        stopConditions: [...input.snapshot.stopConditions]
      }
      const decision: GoalSpecDecision = {
        ...input.decision,
        generation,
        id: input.decision.id ?? this.id('decision'),
        createdAt: input.decision.createdAt ?? Date.now()
      }
      const snapshots = this.data.specSnapshots ?? (this.data.specSnapshots = [])
      const decisions = this.data.specDecisions ?? (this.data.specDecisions = [])
      if (snapshots.some((item) => item.id === snapshot.id) || decisions.some((item) => item.id === decision.id)) throw new Error('spec evolution record already exists')
      Object.assign(goal, input.goalPatch, { updatedAt: Date.now() })
      snapshots.push(cloneJson(snapshot))
      decisions.push(cloneJson(decision))
      this.save()
      this.appendGoalEvent(input.goalId, `goal.spec.${decision.decision}`, { generation: snapshot.generation, snapshotId: snapshot.id, decisionId: decision.id })
      return cloneJson(snapshot)
    })
  }

  /**
   * 下一快照代数：**现有快照**的最大 generation + 1（建目标时的初始快照为 1）。
   *
   * 语义约束（不得改动）：代数由**快照**推进，被拒提案（只有 decision、无 snapshot）
   * 复用当前代数——这是既有契约，`decisions()` 的排序 `(generation) || (createdAt)`
   * 正是为同代决策提供稳定次序。不要把 decision 的 generation 计入最大值。
   *
   * ⚠ 必须在**写事务锁内**调用（`commitSpecEvolution` / `recordSpecDecision` 内部）。
   * 历史缺陷：调用方先在锁外 `snapshots()` 读 max、再另起一次锁写入——两个写者
   * （主进程 / sidecar）并发时会各自读到同一 max，快照撞成同一代数（已复现）。
   * 现由本方法在锁内计算，分配与写入原子化。
   */
  nextSpecGeneration(goalId: string): number {
    this.load()
    return (this.data.specSnapshots ?? [])
      .filter((snapshot) => snapshot.goalId === goalId)
      .reduce((max, snapshot) => Math.max(max, snapshot.generation), 0) + 1
  }

  /** Record an accepted/rejected decision independently of committed snapshots.
   *  `generation` 一律在锁内按当前快照代数分配、**忽略调用方传入值**——调用方在锁外
   *  读算的代数并发下会陈旧（历史缺陷：两个写者撞成一代）。 */
  recordSpecDecision(input: Omit<GoalSpecDecision, 'id' | 'createdAt' | 'generation'> & { id?: string; createdAt?: number; generation?: number }): GoalSpecDecision {
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      const generation = this.nextSpecGeneration(input.goalId)
      const decision: GoalSpecDecision = { ...input, generation, id: input.id ?? this.id('decision'), createdAt: input.createdAt ?? Date.now() }
      const decisions = this.data.specDecisions ?? (this.data.specDecisions = [])
      const existing = decisions.find((item) => item.id === decision.id)
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(decision)) throw new Error(`spec decision id already exists: ${decision.id}`)
        return cloneJson(existing)
      }
      decisions.push(cloneJson(decision))
      this.save()
      this.appendGoalEvent(decision.goalId, `goal.spec.${decision.decision}`, { generation: decision.generation, decisionId: decision.id })
      return cloneJson(decision)
    })
  }

  /** Replayable decision history, including rejected proposals. */
  decisions(goalId: string): GoalSpecDecision[] {
    this.load()
    return (this.data.specDecisions ?? []).filter((decision) => decision.goalId === goalId)
      .sort((a, b) => (a.generation - b.generation) || (a.createdAt - b.createdAt))
      .map(cloneJson)
  }

  replaySpecDecisions(goalId: string) { return this.decisions(goalId) }

  saveSpecApproval(approval: GoalApprovalSnapshot) {
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      const approvals = this.data.specApprovals ?? (this.data.specApprovals = [])
      if (approvals.some((item) => item.requestId === approval.requestId)) throw new Error('approval requestId already exists')
      approvals.push(cloneJson(approval))
      this.save()
      this.appendGoalEvent(approval.goalId, 'goal.spec.approval', { generation: approval.specGeneration, requestId: approval.requestId })
      return cloneJson(approval)
    })
  }

  specApproval(requestId: string) {
    this.load()
    const approval = (this.data.specApprovals ?? []).find((item) => item.requestId === requestId)
    return approval ? cloneJson(approval) : null
  }

  specApprovals(goalId: string) {
    this.load()
    return (this.data.specApprovals ?? []).filter((approval) => approval.goalId === goalId).map(cloneJson)
  }

  checkpointForRun(runId: string) {
    this.load()
    return this.data.checkpoints.find((checkpoint) => checkpoint.runId === runId) ?? null
  }

  /** Persist exactly one checkpoint for each phase/run. */
  addCheckpoint(input: GoalCheckpointRecord): GoalCheckpoint {
    return withStorageTransaction(this.userDataDir, () => {
      this.load()
      const existing = this.checkpointForRun(input.runId)
      const checkpoint: GoalCheckpoint = {
        id: existing?.id ?? this.id('checkpoint'),
        goalId: input.goalId,
        runId: input.runId,
        phaseIndex: input.phaseIndex,
        summary: input.summary,
        completedConditions: [...input.completedConditions],
        incompleteConditions: [...input.incompleteConditions],
        nextPlan: input.nextPlan,
        blockers: [...input.blockers],
        createdAt: existing?.createdAt ?? input.createdAt ?? Date.now(),
        ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
        ...(input.usage ? { usage: input.usage } : {})
      }
      if (existing) Object.assign(existing, checkpoint)
      else this.data.checkpoints.push(checkpoint)
      this.save()
      this.appendGoalEvent(input.goalId, 'goal.checkpoint', { runId: input.runId, phaseIndex: input.phaseIndex, checkpointId: checkpoint.id })
      return existing ?? checkpoint
    })
  }

  /** Tests and restart recovery can force a clean reload. */
  reload() {
    withStorageTransaction(this.userDataDir, () => this.load())
  }
}
