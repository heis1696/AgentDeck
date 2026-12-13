import { createHash } from 'node:crypto'
import type { Goal, GoalApprovalSnapshot, GoalCheckpoint, GoalRun, GoalSpecDecision, GoalSpecSnapshot, GoalStatus, Task, TaskEvent, ThinkingLevel, ThinkingSource } from '../shared/types'
import { nextEscalatedThinkingLevel } from '../shared/triage'
import type { GoalCheckpointInput, GoalCreateInput, GoalEvolveInput } from '../shared/contracts'
import { isTerminalGoalStatus, validateGoalTransition } from '../shared/taskflow'
import { GoalStore, type GoalCreateRecord } from './goal-store'
import { findHandoffSuccessor } from './handoff'
import { goalLaunchPrompt, goalRoundRecap, ambiguousCriterionQuestion, AMBIGUITY_CLARIFY_FALLBACK } from './prompts/goal'

export const DEFAULT_BLOCK_CAP = 8
export const DEFAULT_NO_PROGRESS_CAP = 2
/** Runner attempts are zero-based: first execution is attempt 0. */
export const DEFAULT_MAX_RETRY_ATTEMPTS = 2
export const MAX_PHASE_EXECUTIONS = DEFAULT_MAX_RETRY_ATTEMPTS + 1
export const DOOM_LOOP_THRESHOLD = 3
/** Ambiguity above this value must be clarified before execution/evolution. */
export const AMBIGUITY_THRESHOLD = 0.2

export interface GoalToolCall {
  /** Canonical backend field; `name` is accepted for raw event fixtures. */
  toolName?: string
  name?: string
  input?: unknown
}

/** Stable JSON for tool arguments so object key ordering cannot evade detection. */
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]))
  }
  return value
}

function stableJson(value: unknown) {
  try { return JSON.stringify(stableValue(value)) } catch { return String(value) }
}

/** SHA-256 signature of exactly the visible model output, excluding evaluator prose. */
export function progressKeyForOutput(output: string) {
  return createHash('sha256').update(output.trim(), 'utf8').digest('hex')
}

/** Compatibility name used by the Goal design notes and integrations. */
export const computeGoalProgressKey = progressKeyForOutput

/** Backwards-friendly aliases for callers that describe this as a signature. */
export const stableProgressKey = progressKeyForOutput
export const computeProgressKey = progressKeyForOutput

/** Returns true when the trailing window contains the same tool and arguments. */
export function detectDoomLoop(calls: readonly GoalToolCall[], threshold = DOOM_LOOP_THRESHOLD) {
  if (!Number.isInteger(threshold) || threshold < 2 || calls.length < threshold) return false
  const window = calls.slice(-threshold)
  const name = window[0].toolName ?? window[0].name ?? ''
  const input = stableJson(window[0].input)
  return !!name && window.every((call) => (call.toolName ?? call.name) === name && stableJson(call.input) === input)
}

export interface GoalBudgetExplanation {
  phaseAttempt: number
  phaseExecutions: number
  maxPhaseExecutions: number
  goalFailures: number
  maxGoalFailures: number
  goalRuns: number
  maxGoalRuns: number
}

/** Human-readable accounting shared by retry and Goal failure paths. */
export function explainGoalBudget(goal: Pick<Goal, 'runCount' | 'maxRuns' | 'failures'>, task: Pick<Task, 'attempt'>, maxRetryAttempts = DEFAULT_MAX_RETRY_ATTEMPTS): GoalBudgetExplanation {
  const phaseAttempt = Math.max(0, task.attempt ?? 0)
  const retryBudget = Number.isFinite(maxRetryAttempts) ? Math.max(0, Math.floor(maxRetryAttempts)) : DEFAULT_MAX_RETRY_ATTEMPTS
  return {
    phaseAttempt,
    phaseExecutions: phaseAttempt + 1,
    maxPhaseExecutions: retryBudget + 1,
    goalFailures: Math.max(0, goal.failures ?? 0),
    maxGoalFailures: 2,
    goalRuns: Math.max(0, goal.runCount),
    maxGoalRuns: goal.maxRuns
  }
}

function budgetText(goal: Goal, task: Task, nextFailure?: number, maxRetryAttempts = DEFAULT_MAX_RETRY_ATTEMPTS) {
  const budget = explainGoalBudget(goal, task, maxRetryAttempts)
  const failures = nextFailure ?? budget.goalFailures
  return `Phase execution ${budget.phaseExecutions}/${budget.maxPhaseExecutions}; Goal failures ${failures}/${budget.maxGoalFailures}; Goal runs ${budget.goalRuns}/${budget.maxGoalRuns}`
}

function isBackgroundRunning(task: Task, checkpoint: ParsedCheckpoint | null) {
  if (task.backgroundRunning === true) return true
  const text = `${checkpoint?.summary ?? ''} ${checkpoint?.blockers.join(' ') ?? ''}`
  return /background[_ ]running|background task.*running|后台.*运行/i.test(text)
}

export interface GoalTaskInput {
  title: string
  prompt: string
  workdir: string
  backend?: string
  agentId?: string
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  issueId: string
  goalId: string
  phaseIndex: number
  trigger: 'autopilot' | 'manual'
  startNow: boolean
  /** Process-local idempotency key for this Goal phase creation. */
  dedupeKey?: string
}

/**
 * Deterministic evidence returned by the host-side acceptance verifier.  The
 * model may suggest completedConditions in its checkpoint, but only this
 * callback can mark a criterion as passed when it is configured.
 */
export interface GoalAcceptanceEvidence {
  criterionId: string
  passed: boolean
  evidence?: string
}

export type GoalAcceptanceVerifierResult =
  | readonly GoalAcceptanceEvidence[]
  | Record<string, { passed: boolean; evidence?: string }>
  | null

export type GoalAcceptanceVerifier = (
  goal: Goal,
  task: Task,
  checkpoint: GoalCheckpoint
) => GoalAcceptanceVerifierResult

export interface GoalControllerOptions {
  /** Creates a compatibility Task and, when requested, enqueues it. */
  createTask: (input: GoalTaskInput) => Task
  enqueueTask?: (task: Task) => void
  /** Clears a parked task before a user explicitly starts it. */
  startTask?: (task: Task) => Task
  cancelTask?: (taskId: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string }
  /** Optional source of persisted tasks used by restart recovery. */
  listTasks?: () => Task[]
  onUpdated?: (goal: Goal) => void
  /** 续轮首选：同会话续聊（v2） */
  continueTask?: (taskId: string, content: string, opts?: { thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string }) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string }
  /** 判定目标 Agent 是否处于动态思考档（自动升档安全网仅对 auto 生效） */
  isAutoThinking?: (agentId?: string) => boolean
  /** 解析目标后端生效的协议通道（mcp 时不再教旧版 <round/> 与 XML 接力标记） */
  resolveTransport?: (backendId?: string) => 'mcp' | 'prompt'
  /** 完成时调用：Issue 归档 done（v2） */
  finalizeIssue?: (issueId: string) => void
  /** Optional sink for a human-visible Goal guard event. */
  onGuard?: (goal: Goal, reason: string, detail: string) => void
  /** doom-loop 审批阈值（固定值或实时读设置的取值函数；缺省用 DOOM_LOOP_THRESHOLD） */
  doomLoopThreshold?: number | (() => number)
  /** Must match TaskRunner's automatic retry setting (attempts are zero-based). */
  maxRetryAttempts?: number | (() => number)
  /**
   * Optional host-side result gate. When supplied, model-reported
   * completedConditions are advisory only; missing, malformed or thrown
   * verification is treated as a failed gate.
   */
  verifyAcceptance?: GoalAcceptanceVerifier
}

export interface GoalDecision {
  status: GoalStatus
  complete: boolean
  shouldContinue: boolean
  reason?: string
  /** Stable guard code for event/UI consumers. */
  stopReason?: string
  /** A deferred evaluation must wait for background work to settle. */
  defer?: boolean
}

type ParsedCheckpoint = GoalCheckpointInput

function cleanLines(values: unknown): string[] {
  return Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string').map((value) => value.trim()).filter(Boolean) : []
}

function normalize(value: string) {
  return value.toLocaleLowerCase().replace(/\s+/g, ' ').trim()
}

function mentions(text: string, condition: string) {
  const wanted = normalize(condition)
  return !!wanted && normalize(text).includes(wanted)
}

function acceptanceTexts(goal: Pick<Goal, 'acceptanceCriteria' | 'completionConditions'>) {
  const criteria = goal.acceptanceCriteria?.map((criterion) => criterion.text.trim()).filter(Boolean) ?? []
  return criteria.length ? criteria : goal.completionConditions
}

function resultGatePassed(goal: Goal) {
  if (goal.status === 'completed') return true
  const criteria = goal.acceptanceCriteria ?? []
  return criteria.length > 0 && criteria.every((criterion) => criterion.status === 'passed')
}

/** Parse the small, optional checkpoint envelope an agent can return.
 *  协议要求 checkpoint 放在最终回复末尾、所有其他代码块之后：围栏块从后往前逐个尝试，
 *  回复前面出现的其他代码块（命令、diff、示例）不会顶掉真正的 checkpoint。 */
function parseCheckpoint(result: string, conditions: string[]): ParsedCheckpoint | null {
  const fenced = [...result.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1].trim()).reverse()
  const candidates = [...fenced, result.trim()]
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate) as Record<string, unknown>
      if (!value || typeof value !== 'object' || typeof value.summary !== 'string') continue
      return {
        summary: value.summary.trim(),
        completedConditions: cleanLines(value.completedConditions),
        incompleteConditions: cleanLines(value.incompleteConditions),
        nextPlan: typeof value.nextPlan === 'string' ? value.nextPlan.trim() : '',
        blockers: cleanLines(value.blockers)
      }
    } catch {
      // A normal prose result is handled below.
    }
  }
  if (!result.trim()) return null
  const completedConditions = conditions.filter((condition) => mentions(result, condition))
  return {
    summary: result.trim(),
    completedConditions,
    incompleteConditions: conditions.filter((condition) => !completedConditions.includes(condition)),
    nextPlan: '',
    blockers: []
  }
}

/**
 * Coordinates a Goal's durable state and its compatibility Tasks. The
 * controller owns goal transitions; GoalStore remains a deliberately dumb
 * persistence boundary.
 */
export class GoalController {
  private readonly goals: GoalStore
  private readonly options: GoalControllerOptions
  private readonly taskByGoal = new Map<string, string>()
  private readonly updateListeners = new Set<(goal: Goal) => void>()
  /** 在飞续轮标记：防止重复派发（goalId+taskId 去重） */
  private readonly inflightContinues = new Set<string>()
  private readonly toolWindows = new Map<string, GoalToolCall[]>()
  private readonly doomLoopNotified = new Set<string>()

  constructor(goals: GoalStore, options: GoalControllerOptions) {
    this.goals = goals
    this.options = options
    if (options.onUpdated) this.updateListeners.add(options.onUpdated)
  }

  private retryAttempts() {
    const value = typeof this.options.maxRetryAttempts === 'function'
      ? this.options.maxRetryAttempts()
      : this.options.maxRetryAttempts
    return Number.isFinite(value) ? Math.max(0, Math.floor(value as number)) : DEFAULT_MAX_RETRY_ATTEMPTS
  }

  subscribe(listener: (goal: Goal) => void) {
    this.updateListeners.add(listener)
    return () => this.updateListeners.delete(listener)
  }

  list() { return this.goals.list() }
  get(id: string) { return this.goals.get(id) }
  runs(id: string) { return this.goals.runs(id) }
  checkpoints(id: string) { return this.goals.checkpoints(id) }
  decisions(id: string): GoalSpecDecision[] { return this.goals.decisions(id) }

  transferLeader(issueId: string, input: { task: Task; agentId: string; backend: string }): Goal | null {
    const candidates = this.goals.list().filter((goal) => goal.issueId === issueId && goal.status !== 'completed' && goal.status !== 'cancelled')
    const goal = candidates.find((item) => ['active', 'waiting_user', 'draft'].includes(item.status)) ?? candidates[0]
    if (!goal) return null
    const prevTaskId = this.taskByGoal.get(goal.id)
    if (prevTaskId && prevTaskId !== input.task.id) {
      this.toolWindows.delete(prevTaskId)
      this.doomLoopNotified.delete(prevTaskId)
    }
    this.taskByGoal.set(goal.id, input.task.id)
    const updated = this.goals.update(goal.id, {
      agentId: input.agentId,
      backend: input.backend,
      currentRunId: input.task.runId ?? input.task.id,
      ...(input.task.parked
        ? {
            status: goal.status === 'draft' ? 'draft' as const : 'waiting_user' as const,
            blockedReason: '已转接新队长，等你启动',
            stopReason: 'transfer_parked'
          }
        : {
            status: 'active' as const,
            failures: 0,
            progressKey: undefined,
            noProgress: 0,
            blockCount: 0,
            blockedReason: undefined,
            stopReason: undefined
          })
    })
    if (updated) this.emit(updated)
    return updated ?? null
  }

  /** Issue a durable approval for the current specification generation. */
  approveEvolution(id: string, actor = 'user'): GoalApprovalSnapshot | null {
    const goal = this.goals.get(id)
    const spec = goal ? this.goals.snapshots(id).at(-1) : null
    if (!goal || !spec || !actor.trim()) return null
    const approval: GoalApprovalSnapshot = {
      requestId: `approval_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      goalId: id,
      specGeneration: spec.generation,
      workVersion: spec.id,
      approvedAt: Date.now(),
      actor: actor.trim()
    }
    return this.goals.saveSpecApproval(approval)
  }

  /** Record a malformed/denied production proposal without applying it. */
  rejectEvolution(id: string, reason: string) {
    const goal = this.goals.get(id)
    if (!goal) return { ok: false as const, error: '目标不存在' }
    // generation 由 GoalStore 在写事务锁内分配（双写者并发下锁外读算会撞代，已复现）
    this.goals.recordSpecDecision({
      goalId: id,
      decision: 'rejected',
      reason: reason.trim() || 'invalid evolution proposal'
    })
    return { ok: false as const, error: reason }
  }

  /** Loop 4 规格快照：按 generation 升序只读返回；目标不存在时返回空表。 */
  snapshots(id: string): GoalSpecSnapshot[] {
    const goal = this.goals.get(id)
    return goal ? this.goals.snapshots(goal.id) : []
  }

  /** Advance one Loop 4 step. The result gate is checked before any patch or
   * generation work so a passing generation never pays for evolution. */
  evolveStep(id: string, input: GoalEvolveInput): { ok: boolean; error?: string; goal?: Goal; snapshot?: GoalSpecSnapshot; questions?: string[] } {
    const goal = this.goals.get(id)
    if (!goal) return { ok: false, error: '目标不存在' }
    const latest = this.goals.snapshots(goal.id).at(-1)
    if (resultGatePassed(goal)) return { ok: true, goal, snapshot: latest, questions: [] }
    return this.evolve(id, input)
  }

  /**
   * Loop 4 规格进化：应用用户批准的补丁并落 'applied' 快照。
   * 未批准（approve≠true）或无补丁一律拒绝——规格变更必须留痕、可回滚。
   */
  evolve(id: string, input: GoalEvolveInput): { ok: boolean; error?: string; goal?: Goal; snapshot?: GoalSpecSnapshot; questions?: string[] } {
    const goal = this.goals.get(id)
    if (!goal) return { ok: false, error: '目标不存在' }
    const reject = (reason: string, patch?: GoalEvolveInput['patch']) => {
      this.goals.recordSpecDecision({
        goalId: goal.id,
        decision: 'rejected',
        reason,
        ...(patch ? { patch, provenance: patch.provenance } : {})
      })
      return { ok: false as const, error: reason }
    }
    // The outcome gate is authoritative. A goal that already passed in its
    // initial generation must not spend tokens on an evolution ceremony.
    if (resultGatePassed(goal)) {
      return { ok: true, goal, snapshot: this.goals.snapshots(goal.id).at(-1), questions: [] }
    }
    if (goal.totalDurationMs >= goal.maxDurationMs) {
      const reason = `Goal duration budget exhausted (${goal.totalDurationMs}/${goal.maxDurationMs}ms)`
      const decision = reject(reason, input.patch)
      const updated = this.goals.update(goal.id, { status: 'blocked', blockedReason: reason, stopReason: 'duration_budget' }) ?? goal
      this.emit(updated)
      this.options.onGuard?.(updated, 'duration_budget', reason)
      return { ...decision, goal: updated }
    }
    if ((goal.noProgress ?? 0) >= (goal.noProgressCap ?? DEFAULT_NO_PROGRESS_CAP)) {
      const reason = `No progress guard reached (${goal.noProgress ?? 0}/${goal.noProgressCap ?? DEFAULT_NO_PROGRESS_CAP}); waiting for user`
      const decision = reject(reason, input.patch)
      const updated = this.goals.update(goal.id, { status: 'waiting_user', blockedReason: reason, stopReason: 'no_progress' }) ?? goal
      this.emit(updated)
      this.options.onGuard?.(updated, 'no_progress', reason)
      return { ...decision, goal: updated }
    }
    if (input.ambiguityScore !== undefined && input.ambiguityScore > AMBIGUITY_THRESHOLD) {
      const questions = (goal.acceptanceCriteria ?? []).filter((criterion) => criterion.status !== 'passed')
        .map((criterion) => ambiguousCriterionQuestion(criterion.id, criterion.text))
      const reason = `Goal ambiguity ${input.ambiguityScore.toFixed(3)} exceeds threshold ${AMBIGUITY_THRESHOLD}`
      reject(reason, input.patch)
      return { ok: false, error: reason, questions: questions.length ? questions : [AMBIGUITY_CLARIFY_FALLBACK] }
    }
    const patch = input.patch
    const approval = input.approvalSnapshot
    if (approval) {
      const currentSpec = this.goals.snapshots(goal.id).at(-1)
      const approvalError = this.validateApprovalSnapshot(goal, approval, currentSpec?.generation ?? 1, currentSpec?.id)
      if (approvalError) return reject(approvalError, patch)
    }
    if (!patch || !Array.isArray(patch.criteria)) return reject('缺少规格进化补丁（patch）')
    if (input.approve !== true) return reject('规格进化需用户批准（approve=true）后才能应用', patch)
    if (!patch.provenance?.source?.trim() || !patch.provenance.rationale?.trim()) return reject('规格进化补丁必须包含 provenance.source 和 provenance.rationale', patch)
    if (approval && !patch.text?.trim() && patch.criteria.every((criterion) => criterion.action === 'keep')) {
      return reject('规格进化补丁不能是空操作（至少 revise/add 一条标准或修改目标文本）', patch)
    }
    const criteria = (goal.acceptanceCriteria ?? []).map((criterion) => ({ ...criterion }))
    const seen = new Set<string>()
    for (const [index, criterionPatch] of patch.criteria.entries()) {
      if (criterionPatch.action !== 'keep' && criterionPatch.action !== 'revise' && criterionPatch.action !== 'add') {
        return reject(`第 ${index + 1} 条补丁 action 必须是 keep/revise/add`, patch)
      }
      if (criterionPatch.action === 'add') {
        const text = criterionPatch.text?.trim()
        if (!text) return reject(`第 ${index + 1} 条 add 补丁缺少 text`, patch)
        const id = criterionPatch.criterionId?.trim() || `ac_${Date.now().toString(36)}_${index}`
        if (criteria.some((criterion) => criterion.id === id) || seen.has(id)) return reject(`验收标准 ${id} 已存在`, patch)
        seen.add(id)
        criteria.push({ id, text, status: 'pending' })
        continue
      }
      const criterionId = criterionPatch.criterionId?.trim()
      if (!criterionId) return reject(`第 ${index + 1} 条 ${criterionPatch.action} 补丁缺少 criterionId`, patch)
      if (seen.has(criterionId)) return reject(`验收标准 ${criterionId} 在同一补丁中重复`, patch)
      seen.add(criterionId)
      const target = criteria.find((criterion) => criterion.id === criterionId)
      if (!target) return reject(`验收标准 ${criterionId} 不存在`, patch)
      if (criterionPatch.action === 'revise') {
        const text = criterionPatch.text?.trim()
        if (!text) return reject(`验收标准 ${criterionId} 的 revise 补丁缺少 text`, patch)
        if (target.status === 'passed') return reject(`已通过验收标准 ${criterionId} 不得 revise`, patch)
        target.text = text
        // 修订后的标准视为未验收，需要重新通过结果闸门
        target.status = 'pending'
        delete target.passedAt
        delete target.evidence
      }
      // 'keep'：不改内容，仅随快照记录保留意图
    }
    const text = patch.text?.trim() || goal.text
    const goalSnapshot: Goal = { ...goal, text, acceptanceCriteria: criteria.map((criterion) => ({ ...criterion })) }
    const checkpoint = this.goals.checkpoints(goal.id).at(-1)
    const snapshotInput = {
      goalId: goal.id,
      text,
      acceptanceCriteria: criteria,
      completionConditions: goal.completionConditions,
      stopConditions: goal.stopConditions,
      outcomeGatePassed: resultGatePassed(goal),
      decision: 'applied' as const,
      goalSnapshot,
      ...(checkpoint ? { checkpoint } : {}),
      patch,
      ...(patch.provenance?.rationale ? { reason: patch.provenance.rationale } : {}),
      ...(approval ? { approvalSnapshot: approval } : {})
    }
    const decisionInput = {
      goalId: goal.id,
      decision: 'applied' as const,
      reason: patch.provenance.rationale,
      patch,
      provenance: patch.provenance,
      ...(approval ? { approvalSnapshot: approval } : {})
    }
    const snapshot = this.goals.commitSpecEvolution({ goalId: goal.id, goalPatch: { text, acceptanceCriteria: criteria }, snapshot: snapshotInput, decision: decisionInput })!
    const updated = this.goals.get(goal.id)!
    this.emit(updated)
    return { ok: true, goal: updated, snapshot, questions: [] }
  }

  private validateApprovalSnapshot(goal: Goal, approval: GoalApprovalSnapshot, currentGeneration: number, currentWorkVersion?: string) {
    if (approval.goalId !== goal.id) return 'approvalSnapshot.goalId does not match Goal'
    if (approval.specGeneration !== currentGeneration) return `approvalSnapshot is stale (expected generation ${currentGeneration})`
    if (!approval.requestId.trim() || !approval.workVersion.trim() || !approval.actor.trim()) return 'approvalSnapshot identity fields are required'
    if (currentWorkVersion && approval.workVersion !== currentWorkVersion) return 'approvalSnapshot.workVersion does not match current specification'
    if (!Number.isFinite(approval.approvedAt) || approval.approvedAt <= 0) return 'approvalSnapshot.approvedAt is invalid'
    const issued = this.goals.specApproval(approval.requestId)
    if (!issued || JSON.stringify(issued) !== JSON.stringify(approval)) return 'approvalSnapshot was not issued by the approval gate'
    if (this.goals.decisions(goal.id).some((decision) => decision.approvalSnapshot?.requestId === approval.requestId)) return 'approvalSnapshot.requestId has already been consumed'
    return null
  }

  /** 规格回滚：以历史快照覆盖当前规格并落 'rollback' 记录；generation 只增不减，历史不可变。 */
  rollback(id: string, generation: number): { ok: boolean; error?: string; goal?: Goal; snapshot?: GoalSpecSnapshot } {
    const goal = this.goals.get(id)
    if (!goal) return { ok: false, error: '目标不存在' }
    if (!Number.isInteger(generation) || generation < 1) return { ok: false, error: 'generation 必须是正整数' }
    const base = this.goals.snapshotForGeneration(goal.id, generation)
    const passedBeforeRollback = (goal.acceptanceCriteria ?? []).filter((criterion) => criterion.status === 'passed')
    const rollbackTargets = base ? new Map(base.acceptanceCriteria.map((criterion) => [criterion.id, criterion])) : new Map<string, { text: string }>()
    if (base && passedBeforeRollback.some((criterion) => rollbackTargets.get(criterion.id)?.text !== criterion.text)) {
      this.goals.recordSpecDecision({ goalId: goal.id, decision: 'rejected', reason: 'cannot weaken a passed acceptance criterion' })
      return { ok: false, error: 'cannot weaken a passed acceptance criterion' }
    }
    const preservedPassed = new Map(passedBeforeRollback.map((criterion) => [criterion.id, criterion]))
    const rollbackCriteria = base ? base.acceptanceCriteria.map((criterion) => {
      const passed = preservedPassed.get(criterion.id)
      return passed ? { ...criterion, status: 'passed' as const, passedAt: passed.passedAt, evidence: passed.evidence } : { ...criterion }
    }) : []
    if (!base) return { ok: false, error: `规格快照 generation ${generation} 不存在` }
    if (base.decision === 'rollback') return { ok: false, error: `generation ${generation} 本身是回滚记录，不能作为回滚目标` }
    const rollbackComplete = rollbackCriteria.length > 0 && rollbackCriteria.every((criterion) => criterion.status === 'passed')
    const rollbackPatch = {
      text: base.text,
      acceptanceCriteria: rollbackCriteria,
      completionConditions: base.completionConditions,
      stopConditions: base.stopConditions,
      ...(rollbackComplete
        ? { status: 'completed' as const, blockedReason: undefined, stopReason: undefined }
        : { status: 'waiting_user' as const, blockedReason: `Specification rolled back to generation ${generation}; review before continuing`, stopReason: 'spec_rollback' })
    }
    const snapshotInput = {
      goalId: goal.id,
      text: base.text,
      acceptanceCriteria: rollbackCriteria,
      completionConditions: base.completionConditions,
      stopConditions: base.stopConditions,
      outcomeGatePassed: base.outcomeGatePassed,
      decision: 'rollback' as const,
      goalSnapshot: { ...goal, text: base.text, acceptanceCriteria: rollbackCriteria, completionConditions: base.completionConditions, stopConditions: base.stopConditions },
      ...(this.goals.checkpoints(goal.id).at(-1) ? { checkpoint: this.goals.checkpoints(goal.id).at(-1)! } : {}),
      reason: `回滚到 generation ${generation}`
    }
    const decisionInput = {
      goalId: goal.id,
      decision: 'rollback' as const,
      reason: `回滚到 generation ${generation}`
    }
    const snapshot = this.goals.commitSpecEvolution({ goalId: goal.id, goalPatch: rollbackPatch, snapshot: snapshotInput, decision: decisionInput })!
    const updated = this.goals.get(goal.id)!
    this.emit(updated)
    return { ok: true, goal: updated, snapshot }
  }

  /** doom-loop 阈值：设置取值函数实时读，未配置回落到常量 */
  private doomThreshold(): number {
    const configured = this.options.doomLoopThreshold
    return typeof configured === 'function' ? configured() : configured ?? DOOM_LOOP_THRESHOLD
  }

  /**
   * Observe one tool invocation for a Goal task. Callers may feed TaskEvent
   * records here without coupling the controller to a particular backend.
   * Doom-loop approval is deliberately a Goal guard, so a later terminal Task
   * event cannot silently resume it.
   */
  observeToolCall(taskId: string, toolName: string, input?: unknown) {
    const task = this.options.listTasks?.().find((candidate) => candidate.id === taskId)
    const goalId = task?.goalId ?? [...this.taskByGoal.entries()].find(([, currentTaskId]) => currentTaskId === taskId)?.[0]
    if (!goalId || !toolName.trim()) return { doomLoop: false as const }
    const owner = this.goals.get(goalId)
    if (!owner || (task?.issueId && task.issueId !== owner.issueId)) return { doomLoop: false as const }
    const calls = this.toolWindows.get(taskId) ?? []
    calls.push({ toolName: toolName.trim(), name: toolName.trim(), input })
    const threshold = this.doomThreshold()
    // Keep enough history for a trailing-window detector while bounding memory.
    if (calls.length > threshold) calls.splice(0, calls.length - threshold)
    this.toolWindows.set(taskId, calls)
    if (!detectDoomLoop(calls, threshold) || this.doomLoopNotified.has(taskId)) return { doomLoop: false as const }
    this.doomLoopNotified.add(taskId)
    const goal = owner
    if (isTerminalGoalStatus(goal.status)) return { doomLoop: true as const, goal }
    const reason = `Doom loop detected: ${threshold} identical ${toolName.trim()} calls; user approval required`
    const next = this.goals.update(goal.id, {
      status: 'waiting_user',
      blockedReason: reason,
      stopReason: 'doom_loop'
    })
    if (next) {
      this.emit(next)
      this.options.onGuard?.(next, 'doom_loop', reason)
    }
    return { doomLoop: true as const, goal: next ?? goal, reason }
  }

  /** Adapt TaskEvent tool payloads to observeToolCall for runner integrations. */
  onTaskEvent(taskId: string, event: Pick<TaskEvent, 'kind' | 'data' | 'text'>) {
    if (event.kind !== 'tool') return { doomLoop: false as const }
    const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {}
    if (data.runnerDoomHandled === true) return { doomLoop: false as const }
    if (data.phase !== undefined && data.phase !== 'started') return { doomLoop: false as const }
    const toolName = typeof event.text === 'string' ? event.text
      : typeof data.toolName === 'string' ? data.toolName
      : typeof data.name === 'string' ? data.name : ''
    if (!toolName) return { doomLoop: false as const }
    return this.observeToolCall(taskId, toolName, data.input ?? data.args)
  }

  private emit(goal: Goal | null) {
    if (!goal) return null
    for (const listener of this.updateListeners) listener(goal)
    return goal
  }

  private transition(id: string, status: GoalStatus, actor: 'controller' | 'user') {
    const goal = this.goals.get(id)
    if (!goal) return { ok: false as const, error: 'Goal does not exist' }
    const result = validateGoalTransition(goal.status, status, actor)
    if (!result.ok) return result
    return { ok: true as const, goal: this.goals.update(id, { status })! }
  }

  create(input: GoalCreateInput): Goal {
    const text = input.text.trim()
    const completionConditions = cleanLines(input.completionConditions)
    const issueId = input.issueId.trim()
    if (!text) throw new Error('Goal text cannot be empty')
    if (!issueId) throw new Error('issueId is required')
    if (!completionConditions.length) throw new Error('At least one completion condition is required')
    if (!Number.isInteger(input.maxRuns) || input.maxRuns < 1 || input.maxRuns > 10000) throw new Error('maxRuns must be an integer between 1 and 10000')
    if (!Number.isFinite(input.maxDurationMs) || input.maxDurationMs <= 0) throw new Error('maxDurationMs must be positive')
    if (input.blockCap !== undefined && (!Number.isInteger(input.blockCap) || input.blockCap < 1 || input.blockCap > 1000)) throw new Error('blockCap must be an integer between 1 and 1000')
    if (input.noProgressCap !== undefined && (!Number.isInteger(input.noProgressCap) || input.noProgressCap < 1 || input.noProgressCap > 1000)) throw new Error('noProgressCap must be an integer between 1 and 1000')
    if (typeof input.workdir !== 'string') throw new Error('workdir is required')
    const id = `goal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const record: GoalCreateRecord = {
      issueId,
      text,
      completionConditions,
      ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
      stopConditions: cleanLines(input.stopConditions),
      maxRuns: input.maxRuns,
      maxDurationMs: input.maxDurationMs,
      blockCap: input.blockCap ?? DEFAULT_BLOCK_CAP,
      noProgressCap: input.noProgressCap ?? DEFAULT_NO_PROGRESS_CAP,
      workdir: input.workdir,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.backend ? { backend: input.backend } : {})
    }
    const goal = this.goals.create(record)
    // Interview gate runs before any Task is adopted, created, or enqueued.
    // Ambiguous goals remain visible for clarification without consuming a
    // run, duration, or retry budget.
    if (input.ambiguityScore !== undefined && input.ambiguityScore > AMBIGUITY_THRESHOLD) {
      const reason = `Goal ambiguity ${input.ambiguityScore.toFixed(3)} exceeds threshold ${AMBIGUITY_THRESHOLD}; clarification required`
      const waiting = this.goals.update(goal.id, {
        status: 'waiting_user',
        blockedReason: reason,
        stopReason: 'ambiguity'
      })!
      this.emit(waiting)
      this.options.onGuard?.(waiting, 'ambiguity', reason)
      return waiting
    }
    // v2：收养该 Issue 现有最新 Task（无则建首个；有则登记为当前阶段任务）
    const knownTasks = this.options.listTasks?.() ?? []
    const existing = knownTasks.filter((t) => t.issueId === issueId).sort((a, b) => b.createdAt - a.createdAt)[0]
    if (existing) {
      // 有现有任务：登记为当前阶段（不新建）
      this.taskByGoal.set(goal.id, existing.id)
      const currentRunId = existing.runId ?? existing.id
      const updated = this.goals.update(goal.id, { currentRunId, status: 'active' })!
      this.emit(updated)
      // startNow 时按状态启动：queued→enqueue；done/failed→续聊回灌；running→等终态
      if (input.startNow !== false) {
        if (existing.status === 'queued') {
          const started = this.options.startTask?.(existing) ?? existing
          this.options.enqueueTask?.(started)
        } else if (existing.status === 'done' || existing.status === 'failed') {
          // 立即触发首轮续聊
          void this.triggerContinue(goal.id, existing.id, undefined)
        }
        // running 不需要操作，onTaskChanged 会在终态时自动续轮
      }
    } else {
      // 无任务：建首个
      const launched = this.launchNext(goal, input.startNow !== false)
      if (!launched.ok) throw new Error(launched.error)
      if (input.startNow === false) {
        const parked = this.goals.update(goal.id, { status: 'draft' })!
        this.emit(parked)
      }
    }
    return this.goals.get(goal.id)!
  }

  start(id: string) {
    const goal = this.goals.get(id)
    if (!goal) return { ok: false as const, error: 'Goal does not exist' }
    if (goal.status !== 'draft') return { ok: false as const, error: `Goal cannot start from ${goal.status}` }
    const transitioned = this.transition(id, 'active', 'user')
    if (!transitioned.ok) return transitioned
    this.emit(transitioned.goal)
    const existingId = this.taskByGoal.get(id)
    const knownTasks = this.options.listTasks?.() ?? []
    const existing = (existingId ? knownTasks.find((task) => task.id === existingId) : undefined)
      ?? knownTasks.filter((task) => task.goalId === id && task.status === 'queued').sort((a, b) => b.createdAt - a.createdAt)[0]
    if (existing && existing.status === 'queued') {
      const updated = this.goals.update(id, { currentRunId: existing.runId ?? existing.id })!
      this.emit(updated)
      const started = this.options.startTask?.(existing) ?? existing
      this.options.enqueueTask?.(started)
      return { ok: true as const, task: started }
    }
    return this.launchNext(transitioned.goal)
  }

  pause(id: string) {
    const goal = this.goals.get(id)
    if (!goal) return { ok: false as const, error: 'Goal does not exist' }
    const transitioned = this.transition(id, 'waiting_user', 'user')
    if (!transitioned.ok) return transitioned
    const taskId = this.taskByGoal.get(id)
    if (taskId && this.options.cancelTask) void Promise.resolve(this.options.cancelTask(taskId)).catch(() => {})
    const updated = this.goals.update(id, { blockedReason: 'Paused by user', stopReason: 'user_pause' })!
    this.emit(updated)
    return { ok: true as const }
  }

  resume(id: string) {
    return this.continue(id)
  }

  continue(id: string) {
    const goal = this.goals.get(id)
    if (!goal) return { ok: false as const, error: 'Goal does not exist' }
    if (!['waiting_user', 'blocked', 'failed'].includes(goal.status)) return { ok: false as const, error: `Goal cannot continue from ${goal.status}` }
    if (goal.runCount >= goal.maxRuns) return { ok: false as const, error: 'Goal run budget exhausted' }
    if (goal.totalDurationMs >= goal.maxDurationMs) return { ok: false as const, error: 'Goal duration budget exhausted' }
    const transitioned = this.transition(id, 'active', 'user')
    if (!transitioned.ok) return transitioned
    // Continuing is an explicit human acknowledgement of a fuse. Start the
    // progress/block windows fresh so the previous run cannot immediately
    // consume the new budget.
    const updated = this.goals.update(id, {
      blockedReason: undefined,
      stopReason: undefined,
      progressKey: undefined,
      noProgress: 0,
      blockCount: 0
    })!
    const taskId = this.taskByGoal.get(id)
    if (taskId) {
      this.toolWindows.delete(taskId)
      this.doomLoopNotified.delete(taskId)
    }
    this.emit(updated)
    // 若当前已有停放/排队的 Goal 后继任务（如转接队长并暂存的新任务），优先直接启动它而非跳过新建
    const knownTasks = this.options.listTasks?.() ?? []
    const tracked = (taskId ? knownTasks.find((task) => task.id === taskId) : undefined)
      ?? knownTasks.filter((task) => task.goalId === id && task.status === 'queued').sort((a, b) => b.createdAt - a.createdAt)[0]
    if (tracked && tracked.status === 'queued') {
      this.taskByGoal.set(id, tracked.id)
      const started = this.options.startTask?.(tracked) ?? tracked
      this.options.enqueueTask?.(started)
      return { ok: true as const, task: started }
    }
    // v2：优先对最新 Task 触发续轮（首选 followUp，无则 launchNext）
    if (taskId) {
      void this.triggerContinue(id, taskId, undefined)
      return { ok: true as const }
    }
    return this.launchNext(updated)
  }

  cancel(id: string) {
    const goal = this.goals.get(id)
    if (!goal) return { ok: false as const, error: 'Goal does not exist' }
    if (isTerminalGoalStatus(goal.status)) return { ok: false as const, error: 'Goal is already terminal' }
    const transitioned = this.transition(id, 'cancelled', 'user')
    if (!transitioned.ok) return transitioned
    const taskId = this.taskByGoal.get(id)
    if (taskId && this.options.cancelTask) void Promise.resolve(this.options.cancelTask(taskId)).catch(() => {})
    const updated = this.goals.update(id, { stopReason: 'user_cancel', blockedReason: 'Cancelled by user' })!
    this.emit(updated)
    return { ok: true as const }
  }

  /** 清除目标模式：非终态先停掉在跑任务（同 cancel 的任务侧处理），随后删掉目标及其
   *  运行/检查点记录。删除后 Issue 与目标模式彻底脱钩——面板回到可重新开启的空态，
   *  也不会再有任何自动续轮。 */
  remove(id: string) {
    const goal = this.goals.get(id)
    if (!goal) return { ok: false as const, error: 'Goal does not exist' }
    if (!isTerminalGoalStatus(goal.status)) {
      const taskId = this.taskByGoal.get(id)
      if (taskId && this.options.cancelTask) void Promise.resolve(this.options.cancelTask(taskId)).catch(() => {})
    }
    const taskId = this.taskByGoal.get(id)
    if (taskId) {
      this.toolWindows.delete(taskId)
      this.doomLoopNotified.delete(taskId)
    }
    this.taskByGoal.delete(id)
    this.goals.delete(id)
    return { ok: true as const }
  }

  /** Persist a user/agent-provided checkpoint without changing lifecycle. */
  checkpoint(id: string, input: GoalCheckpointInput) {
    const goal = this.goals.get(id)
    if (!goal) return null
    const taskId = this.taskByGoal.get(id)
    const run = taskId ? this.goals.runs(id).find((item) => item.taskId === taskId) : undefined
    if (!run) return null
    return this.goals.addCheckpoint({
      goalId: id,
      runId: run.id,
      phaseIndex: run.phaseIndex,
      summary: input.summary.trim(),
      completedConditions: cleanLines(input.completedConditions),
      incompleteConditions: cleanLines(input.incompleteConditions),
      nextPlan: input.nextPlan.trim(),
      blockers: cleanLines(input.blockers),
      durationMs: run.durationMs,
      usage: run.usage
    })
  }

  /** Mark active goals as waiting after application restart. */
  recover(tasks = this.options.listTasks?.() ?? []): Goal[] {
    const changed: Goal[] = []
    for (const goal of this.goals.list()) {
      if (goal.status !== 'active') continue
      const candidates = tasks.filter((task) => task.goalId === goal.id).sort((a, b) => b.createdAt - a.createdAt)
      const current = candidates.find((task) => task.status === 'queued' || task.status === 'running') ?? candidates[0]
      if (current) this.taskByGoal.set(goal.id, current.id)
      const updated = this.goals.update(goal.id, { status: 'waiting_user', blockedReason: 'Application restarted; confirm continuation', stopReason: 'application_restart' })
      if (updated) { changed.push(updated); this.emit(updated) }
    }
    return changed
  }

  /** Feed every TaskChanged notification to the goal state machine (v2：只认 task.issueId === goal.issueId 的任务）。 */
  onTaskChanged(task: Task): GoalDecision | null {
    if (!task.goalId) return null
    const goal = this.goals.get(task.goalId)
    if (!goal) return null
    // v2：只处理该 Issue 的任务（天然收养 <continue> 接力任务——循环跟随 Issue 最新任务）
    if (task.issueId !== goal.issueId) return null
    const knownTasks = this.options.listTasks?.() ?? []
    // 旧任务若已有未取消的接力/转接后继，忽略其迟到状态通知，避免覆写当前任务归属或状态
    if (findHandoffSuccessor(knownTasks, task)) return null
    const previousTaskId = this.taskByGoal.get(goal.id)
    if (previousTaskId && previousTaskId !== task.id && task.continuesFrom !== previousTaskId) {
      const currentTask = knownTasks.find((item) => item.id === previousTaskId)
      if (currentTask && currentTask.transfer && currentTask.status !== 'cancelled') return null
    }
    this.taskByGoal.set(goal.id, task.id)
    if (task.status === 'queued' || task.status === 'running') {
      // 停放（parked）的排队任务尚未启动，绝不把 draft/waiting_user 的 Goal 静默升为 active
      if (task.status === 'queued' && task.parked) {
        return { status: goal.status, complete: false, shouldContinue: false }
      }
      // A queued task does not have an execution id yet. Persist the GoalRun
      // once the runner assigns runId, so one phase cannot produce a phantom
      // legacy run followed by a second concrete run after dispatch.
      const run = task.status === 'running' ? this.goals.upsertRunFromTask(task) : null
      const currentRunId = run?.id ?? task.runId
      if (goal.status === 'draft' || (goal.status === 'waiting_user' && goal.stopReason === 'transfer_parked')) {
        this.emit(this.goals.update(goal.id, { status: 'active', blockedReason: undefined, stopReason: undefined, ...(currentRunId ? { currentRunId } : {}) }))
      } else if (currentRunId) this.emit(this.goals.update(goal.id, { currentRunId }))
      return { status: 'active', complete: false, shouldContinue: false }
    }
    if (!['done', 'failed', 'cancelled'].includes(task.status)) return null
    const projected = this.goals.upsertRunFromTask(task)
    if (!projected) return null
    const retrying = task.status === 'failed' && task.failure?.retryable && (task.attempt ?? 0) < this.retryAttempts()
    if (retrying) {
      const reason = `${budgetText(goal, task, undefined, this.retryAttempts())}; retrying transient failure: ${task.error || 'Run failed'}`
      const updated = this.goals.update(goal.id, { currentRunId: projected.id, status: 'active', blockedReason: reason, stopReason: undefined })
      this.emit(updated)
      return { status: 'active', complete: false, shouldContinue: false, reason }
    }
    // Runner may publish the same terminal snapshot more than once. A
    // checkpoint is the durable idempotency marker for a completed phase.
    const alreadyHandled = this.goals.checkpointForRun(projected.id)
    if (alreadyHandled) {
      const current = this.goals.get(goal.id)
      return current ? {
        status: current.status,
        complete: current.status === 'completed',
        shouldContinue: false,
        reason: current.blockedReason
      } : null
    }
    // 单轮时长优先用本轮挂钟投影（projected.durationMs），避免 followUp 多阶段把跨轮累计的 task.usage.durationMs 重复计入
    const duration = projected.durationMs ?? Math.max(0, (task.endedAt ?? Date.now()) - (task.startedAt ?? task.createdAt))
    const runCount = Math.max(goal.runCount, (task.phaseIndex ?? goal.runCount) + 1)
    const totalDurationMs = Math.max(goal.totalDurationMs, goal.totalDurationMs + Math.max(0, duration))
    const update = { runCount, totalDurationMs, currentRunId: projected.id }
    this.goals.update(goal.id, update)
    const resultText = task.result ?? task.error ?? ''
    const resultConditions = acceptanceTexts(goal)
    const parsed = parseCheckpoint(resultText, resultConditions) ?? {
      summary: resultText.trim() || (task.status === 'cancelled' ? 'Run cancelled' : 'Run ended without a checkpoint'),
      completedConditions: [],
      incompleteConditions: [...resultConditions],
      nextPlan: '',
      blockers: task.status === 'cancelled' ? ['Run cancelled'] : task.status === 'failed' ? [task.error || 'Run failed'] : []
    }
    const checkpointRecord = this.goals.addCheckpoint({
      goalId: goal.id,
      runId: projected.id,
      phaseIndex: projected.phaseIndex,
      ...parsed,
      durationMs: projected.durationMs ?? duration,
      usage: projected.usage
    })
    // Project evidence onto first-class criteria. A configured host-side
    // verifier is authoritative: model completedConditions remain advisory
    // and cannot mark a criterion PASS on their own.
    const verification = this.verifyAcceptance(goal, task, checkpointRecord)
    const completedEvidence = parsed.completedConditions.map(normalize)
    const acceptanceCriteria = (goal.acceptanceCriteria ?? []).map((criterion) => {
      if (criterion.status === 'passed') return { ...criterion }
      if (verification) {
        const evidence = verification.get(criterion.id)
        if (evidence) {
          if (evidence.passed) {
            return {
              ...criterion,
              status: 'passed' as const,
              passedAt: Date.now(),
              ...(evidence.evidence ? { evidence: evidence.evidence } : {})
            }
          }
          return {
            ...criterion,
            status: 'failed' as const,
            ...(evidence.evidence ? { evidence: evidence.evidence } : {})
          }
        }
        // Fail closed when the verifier threw or returned zero valid entries;
        // when it verified other machine-rule criteria and omitted this
        // natural-language one, fall through to checkpoint matching.
        if (verification.size === 0) return { ...criterion }
      }
      const matched = completedEvidence.some((item) => item === normalize(criterion.id) || item === normalize(criterion.text) || mentions(item, criterion.text))
      return matched ? { ...criterion, status: 'passed' as const, passedAt: Date.now(), evidence: parsed.summary } : { ...criterion }
    })
    if (acceptanceCriteria.some((criterion, index) => JSON.stringify(criterion) !== JSON.stringify(goal.acceptanceCriteria?.[index]))) {
      this.goals.update(goal.id, { acceptanceCriteria })
    }
    // Progress is derived from the visible model output only. Evaluator prose,
    // timing and failure wording are intentionally excluded so the same output
    // cannot evade the no-progress guard by changing its explanation.
    const output = task.result ?? task.error ?? ''
    const nextProgressKey = progressKeyForOutput(output)
    const nextNoProgress = goal.progressKey === nextProgressKey ? (goal.noProgress ?? 0) + 1 : 0
    this.goals.update(goal.id, { progressKey: nextProgressKey, noProgress: nextNoProgress })
    const latestGoal = this.goals.get(goal.id) ?? goal
    const decision = this.decide(latestGoal, task, parsed, !!verification)
    // v2：完成时调用 finalizeIssue（归档 Issue）；非重试失败自动续轮（failures 上限 2）
    if (decision.complete && decision.status === 'completed') {
      this.options.finalizeIssue?.(goal.issueId)
    }
    if (decision.status !== goal.status || decision.reason !== goal.blockedReason || decision.stopReason !== goal.stopReason) {
      const next = this.goals.update(goal.id, {
        status: decision.status,
        blockedReason: decision.reason,
        ...(decision.stopReason ? { stopReason: decision.stopReason } : { stopReason: undefined })
      })!
      this.emit(next)
      if (decision.stopReason) this.options.onGuard?.(next, decision.stopReason, decision.reason ?? decision.stopReason)
    } else {
      this.emit(this.goals.get(goal.id))
    }
    // Runtime evidence belongs to the current specification generation. Keep
    // generation 1 replayable with the final lifecycle state after the result
    // gate and budget decision have been durably applied.
    const currentGoal = this.goals.get(goal.id) ?? goal
    const currentSpec = this.goals.snapshots(goal.id).at(-1)
    if (currentSpec) {
      this.goals.updateSpecSnapshot(goal.id, currentSpec.generation, {
        checkpoint: checkpointRecord,
        outcomeGatePassed: resultGatePassed(currentGoal),
        goalSnapshot: { ...currentGoal, acceptanceCriteria: currentGoal.acceptanceCriteria?.map((criterion) => ({ ...criterion })) }
      })
    }
    if (decision.status === 'completed' || decision.status === 'failed' || decision.status === 'cancelled') {
      this.toolWindows.delete(goal.id)
      this.doomLoopNotified.delete(goal.id)
    }
    // v2：续轮引擎（首选同会话续聊 continueTask，兜底 launchNext 新任务）
    if (decision.shouldContinue && decision.status === 'active') {
      const next = this.goals.get(goal.id)
      // An explicit <continue> already created the next phase. Do not also
      // follow up the source session, which would produce a duplicate Run.
      const hasHandoff = (this.options.listTasks?.() ?? []).some((candidate) =>
        candidate.continuesFrom === task.id
        && candidate.issueId === goal.issueId
        && (candidate.trigger === 'handoff' || candidate.goalId === goal.id)
      )
      // 用户排队的待发送追问优先：先让队列跑完，本轮 Goal 续轮暂缓（下一轮评估会再触发）
      const hasPendingFollowUp = (task.pendingFollowUps?.length ?? 0) > 0
      if (next && previousTaskId === task.id && !hasHandoff && !hasPendingFollowUp) void this.triggerContinue(next.id, task.id, parsed)
    }
    return decision
  }

  /**
   * Invoke the injected verifier defensively. A callback error or malformed
   * response yields an empty map, keeping the result gate closed while still
   * preserving the model checkpoint for explanatory/replay purposes.
   */
  private verifyAcceptance(goal: Goal, task: Task, checkpoint: GoalCheckpoint): Map<string, GoalAcceptanceEvidence> | null {
    const verifier = this.options.verifyAcceptance
    if (!verifier) return null
    try {
      const result = verifier(goal, task, checkpoint)
      if (result === null || result === undefined) return null
      const verified = new Map<string, GoalAcceptanceEvidence>()
      const entries: Array<[string, unknown]> = Array.isArray(result)
        ? result.map((item) => [typeof item?.criterionId === 'string' ? item.criterionId : '', item] as [string, unknown])
        : result && typeof result === 'object'
          ? Object.entries(result)
          : []
      for (const [entryId, raw] of entries) {
        const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
        if (!item || typeof item !== 'object') continue
        const criterionId = (typeof item.criterionId === 'string' ? item.criterionId : entryId).trim()
        if (!criterionId || typeof item.passed !== 'boolean' || verified.has(criterionId)) continue
        const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : ''
        verified.set(criterionId, { criterionId, passed: item.passed, ...(evidence ? { evidence } : {}) })
      }
      return verified
    } catch {
      return new Map()
    }
  }

  private decide(goal: Goal, task: Task, checkpoint: ParsedCheckpoint | null, verifierActive = false): GoalDecision {
    // A user cancellation wins over the compatibility Task's eventual
    // cancellation callback. Do not resurrect a terminal Goal to waiting_user.
    if (goal.status === 'cancelled') return { status: 'cancelled', complete: false, shouldContinue: false, reason: goal.blockedReason, stopReason: goal.stopReason }
    if (goal.status === 'completed') return { status: 'completed', complete: true, shouldContinue: false }
    // A doom-loop or no-progress fuse is a human decision boundary. Late task
    // terminal events must not turn that waiting state back into auto-run.
    if (goal.status === 'waiting_user' && goal.stopReason) {
      return { status: 'waiting_user', complete: false, shouldContinue: false, reason: goal.blockedReason, stopReason: goal.stopReason }
    }
    if (task.status === 'cancelled') return { status: 'waiting_user', complete: false, shouldContinue: false, reason: 'Run cancelled; waiting for user', stopReason: 'cancelled' }
    // TaskRunner may perform a bounded automatic retry for transient failures.
    // Keep the Goal active while that same phase is being re-queued; only a
    // non-retryable or exhausted failure becomes a user-visible failed Goal.
    if (task.status === 'failed' && task.failure?.retryable && (task.attempt ?? 0) < this.retryAttempts()) {
      return { status: 'active', complete: false, shouldContinue: false, reason: `${budgetText(goal, task, undefined, this.retryAttempts())}; retrying transient failure: ${task.error || 'Run failed'}` }
    }
    // v2：非重试失败自动续轮（failures 上限 2；续轮成功后清零）
    if (task.status === 'failed') {
      const failures = (goal.failures ?? 0) + 1
      this.goals.update(goal.id, { failures })
      if (failures < 2) {
        return { status: 'active', complete: false, shouldContinue: true, reason: `${budgetText(goal, task, failures, this.retryAttempts())}; auto-continue after failure: ${task.error || 'Run failed'}` }
      }
      return { status: 'failed', complete: false, shouldContinue: false, reason: `${budgetText(goal, task, failures, this.retryAttempts())}; failure limit reached: ${task.error || 'Run failed'}`, stopReason: 'failure_cap' }
    }
    // 成功续轮时清零 failures
    if (task.status === 'done' && goal.failures) {
      this.goals.update(goal.id, { failures: 0 })
    }
    if (isBackgroundRunning(task, checkpoint)) {
      const reason = 'Deferred: background task still running; waiting for its result'
      return { status: 'active', complete: false, shouldContinue: false, reason, stopReason: 'defer', defer: true }
    }
    const completed = checkpoint?.completedConditions ?? []
    const completedNormalized = completed.map(normalize)
    const criteria = goal.acceptanceCriteria ?? goal.completionConditions.map((text, index) => ({ id: `ac_${index}`, text, status: 'pending' as const }))
    // Acceptance criteria are the result gate. Legacy completionConditions are
    // retained as a compatibility fallback when no first-class list exists.
    // With a verifier configured, only persisted criterion statuses count;
    // model self-reports are deliberately ignored.
    const complete = verifierActive
      ? criteria.length > 0 && criteria.every((criterion) => criterion.status === 'passed')
      : criteria.every((criterion) => criterion.status === 'passed'
        || completedNormalized.some((item) => item === normalize(criterion.id) || item === normalize(criterion.text) || mentions(item, criterion.text)))
    if (complete) return { status: 'completed', complete: true, shouldContinue: false }
    const stop = goal.stopConditions.find((condition) => mentions(`${checkpoint?.summary ?? ''} ${checkpoint?.blockers.join(' ') ?? ''}`, condition))
    if (stop) return { status: 'waiting_user', complete: false, shouldContinue: false, reason: `Stop condition: ${stop}`, stopReason: 'stop_condition' }
    if (goal.runCount >= goal.maxRuns) return { status: 'blocked', complete: false, shouldContinue: false, reason: `Goal run budget exhausted (${goal.runCount}/${goal.maxRuns})`, stopReason: 'run_budget' }
    if (goal.totalDurationMs >= goal.maxDurationMs) return { status: 'blocked', complete: false, shouldContinue: false, reason: `Goal duration budget exhausted (${goal.totalDurationMs}/${goal.maxDurationMs}ms)`, stopReason: 'duration_budget' }
    const blockCap = goal.blockCap ?? DEFAULT_BLOCK_CAP
    const blockCount = (goal.blockCount ?? 0) + 1
    const noProgress = goal.noProgress ?? 0
    const noProgressCap = goal.noProgressCap ?? DEFAULT_NO_PROGRESS_CAP
    if (noProgress >= noProgressCap) {
      const reason = `No progress guard reached (${noProgress}/${noProgressCap}); waiting for user`
      return { status: 'waiting_user', complete: false, shouldContinue: false, reason, stopReason: 'no_progress' }
    }
    this.goals.update(goal.id, { blockCount })
    if (blockCount >= blockCap) {
      const reason = `Checker block cap reached (${blockCount}/${blockCap}); waiting for user`
      return { status: 'waiting_user', complete: false, shouldContinue: false, reason, stopReason: 'block_cap' }
    }
    return { status: 'active', complete: false, shouldContinue: true }
  }

  private launchNext(goal: Goal, enqueue = true, escalation?: { thinking: ThinkingLevel; thinkingSource: ThinkingSource; thinkingReason: string }): { ok: boolean; error?: string; task?: Task } {
    if (goal.runCount >= goal.maxRuns) return { ok: false, error: `Goal run budget exhausted (${goal.runCount}/${goal.maxRuns})` }
    if (goal.totalDurationMs >= goal.maxDurationMs) return { ok: false, error: `Goal duration budget exhausted (${goal.totalDurationMs}/${goal.maxDurationMs}ms)` }
    const phaseIndex = goal.runCount
    const previous = this.goals.checkpoints(goal.id).at(-1)
    const resultConditions = acceptanceTexts(goal)
    // v2：目标任务 prompt 组装（含首阶段 GOAL_BLOCK / MCP_GOAL_BLOCK 注入）集中在 prompts/goal.ts
    const transport = this.options.resolveTransport?.(goal.backend) ?? 'prompt'
    const prompt = goalLaunchPrompt({ goalText: goal.text, phaseIndex, resultConditions, stopConditions: goal.stopConditions, previous, transport })
    try {
      const task = this.options.createTask({
        title: goal.text.slice(0, 120),
        prompt,
        workdir: goal.workdir ?? '',
        backend: goal.backend,
        agentId: goal.agentId,
        ...(escalation ?? {}),
        issueId: goal.issueId,
        goalId: goal.id,
        phaseIndex,
        trigger: phaseIndex === 0 ? 'manual' : 'autopilot',
        dedupeKey: `goal_${goal.id}:phase_${phaseIndex}`,
        startNow: enqueue
      })
      this.taskByGoal.set(goal.id, task.id)
      const updated = this.goals.update(goal.id, { currentRunId: task.runId ?? task.id, status: 'active' })!
      this.emit(updated)
      if (enqueue) this.options.enqueueTask?.(task)
      return { ok: true, task }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      const updated = this.goals.update(goal.id, { status: 'failed', blockedReason: reason, stopReason: 'launch_failed' })
      this.emit(updated)
      return { ok: false, error: reason }
    }
  }

  /** 续轮引擎（v2）：首选同会话续聊 continueTask（runner.followUp），无 continueTask 或无 sessionId 时走 launchNext 兜底 */
  private async triggerContinue(goalId: string, taskId: string, checkpoint: ParsedCheckpoint | null | undefined) {
    const key = `${goalId}:${taskId}`
    if (this.inflightContinues.has(key)) return
    this.inflightContinues.add(key)
    try {
      const goal = this.goals.get(goalId)
      const task = this.options.listTasks?.().find((t) => t.id === taskId)
      if (!goal || !task) return
      const previous = checkpoint ?? this.goals.checkpoints(goalId).at(-1)
      const n = goal.runCount + 1
      const failures = goal.failures ?? 0
      const transport = task.delegationTransport ?? this.options.resolveTransport?.(task.backend ?? goal.backend) ?? 'prompt'
      const content = goalRoundRecap({
        runCount: goal.runCount,
        summary: previous?.summary,
        incomplete: previous?.incompleteConditions ?? acceptanceTexts(goal),
        nextPlan: previous?.nextPlan,
        blockers: previous?.blockers,
        failures,
        taskError: task.error,
        transport
      })
      // 停滞安全网：上一轮无可见进展且目标 Agent 处于动态思考档 → 下轮自动升一档
      const autoEligible = this.options.isAutoThinking
        ? this.options.isAutoThinking(task.agentId ?? goal.agentId)
        : (task.thinking !== undefined && (task.thinkingSource === undefined || task.thinkingSource === 'triage' || task.thinkingSource === 'fallback' || task.thinkingSource === 'escalation'))
      const escalated = (goal.noProgress ?? 0) >= 1 && autoEligible
        ? nextEscalatedThinkingLevel(task.thinking)
        : null
      const escalation = escalated
        ? { thinking: escalated, thinkingSource: 'escalation' as const, thinkingReason: '目标模式连续无进展，自动升档' }
        : undefined

      // 首选 continueTask（同会话续聊）
      if (this.options.continueTask && task.sessionId) {
        const result = await Promise.resolve(this.options.continueTask(taskId, content, escalation))
        if (result.ok) return
        // continueTask 失败时走 launchNext 兜底（会话可能已死）
      }
      // 兜底：launchNext 新任务
      this.launchNext(goal, true, escalation)
    } finally {
      this.inflightContinues.delete(key)
    }
  }
}

export { parseCheckpoint }
