import { AGENT_THINKING_VALUES, BACKEND_IDS, CHAT_PALETTES, CONCURRENCY_MAX, CONCURRENCY_MIN, MAX_PENDING_FOLLOWUP_CONTENT, SKINS, THINKING_LEVELS, THINKING_SOURCES, type AgentThinking, type AppSettings, type Automation, type GoalAcceptancePatch, type GoalEvolutionPatch, type GoalPatchProvenance, type IssuePriority, type IssueStatus, type RunTrigger, type TaskStatus, type ThinkingLevel, type ThinkingSource } from '../shared/types'
import type { AgentGroup, CompleteBackgroundWaitOptions, GoalCheckpointInput, GoalCreateInput, GoalEvolveInput, IssueCreateInput, IssueForkInput, IssueTransferInput, IssueUpdatePatch, PendingFollowUpAddInput, SendFollowUpNowInput, TaskCreateInput } from '../shared/contracts'
import type { FamilyNoteAddInput, FamilyNoteDeleteInput, FamilyNoteToggleLockInput, FamilyNoteUpdateInput } from '../shared/family'
import { parseTeamCollabRequest } from '../shared/team-collab-plan'
import { parseAutoCompact } from '../shared/auto-compact'
import { parseMemoryBudget } from '../shared/memory-budget'
import { isOnboardingState } from '../shared/onboarding'
import { CONSULT_MODES, MAX_CONSULT_CONFIRM_SECONDS, MIN_CONSULT_CONFIRM_SECONDS } from '../shared/consult'
import { INNER_COUNCIL_MAX_MEMBERS_MAX, INNER_COUNCIL_MAX_MEMBERS_MIN } from '../shared/inner-council'
import { WORKSPACE_RULES_INJECT_CEILING_CHARS, WORKSPACE_RULES_INJECT_MIN_CHARS } from '../shared/workspace-rules'
import { MAX_BORROWS_PER_TASK_LIMIT } from '../shared/borrow'
import { LAST_OPEN_ISSUE_MAX_ID_CHARS, LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS, LAST_OPEN_ISSUE_MAX_TITLE_CHARS, LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS, type LastOpenIssueInput, type LastOpenIssueKind, type LastOpenIssueMutationInput } from '../shared/last-open-issue'
import { PREDICTION_AGENT_ID } from '../shared/composer-prediction'
import type { Agent } from './agents'
import type { ApiPreset } from './presets'

const issueStatuses = new Set<IssueStatus>(['backlog', 'todo', 'in_progress', 'in_review', 'done', 'blocked', 'cancelled'])
const issuePriorities = new Set<IssuePriority>(['urgent', 'high', 'medium', 'low', 'none'])
const taskStatuses = new Set<TaskStatus>(['queued', 'running', 'done', 'failed', 'cancelled'])
const triggers = new Set<RunTrigger>(['assignment', 'mention', 'autopilot', 'manual', 'handoff', 'meeting'])
const backendIds = new Set<string>(BACKEND_IDS)
const thinkingLevels = new Set<string>(THINKING_LEVELS)
const agentThinkingValues = new Set<string>(AGENT_THINKING_VALUES)
const thinkingSources = new Set<string>(THINKING_SOURCES)

const settingsKeys = new Set<keyof AppSettings>(['onboarding', 'theme', 'skin', 'calmEffects', 'uiFontSize', 'composerPrediction', 'chatPalette', 'zcodePath', 'dshPath', 'nodePath', 'concurrency', 'notifyOnDone', 'codexControlled', 'mode', 'workerConcurrency', 'sharedDir', 'turnIdleTimeoutMs', 'permissionTimeoutMs', 'triageTimeoutMs', 'maxRetryAttempts', 'retryBackoffMs', 'delegateMaxRounds', 'delegateMaxTotalRounds', 'delegateMaxDepth', 'doomLoopThreshold', 'worktreeMaxAgeDays', 'autoMergeToBase', 'consultMode', 'consultConfirmSeconds', 'maxConsultsPerTask', 'consultEnabled', 'maxGlobalClonesPerLeader', 'maxWorkspaceClonesPerLeader', 'maxCouncilsPerTask', 'maxCouncilMembers', 'borrowEnabled', 'maxBorrowsPerTask', 'browserAgentEnabled', 'browserAgentAllowUserTabs', 'memoryBudget', 'autoCompact', 'rulesInjectMaxChars', 'updateFeedUrl'])

/** 调优参数的合法区间：越界直接拒绝，防止手滑值把看门狗/预算打穿 */
const settingsIntRanges: Partial<Record<keyof AppSettings, [min: number, max: number]>> = {
  uiFontSize: [12, 16],
  turnIdleTimeoutMs: [1_000, 86_400_000],
  permissionTimeoutMs: [5_000, 3_600_000],
  triageTimeoutMs: [5_000, 3_600_000],
  maxRetryAttempts: [0, 10],
  retryBackoffMs: [0, 3_600_000],
  delegateMaxRounds: [1, 50],
  delegateMaxTotalRounds: [1, 200],
  delegateMaxDepth: [1, 10],
  doomLoopThreshold: [2, 100],
  worktreeMaxAgeDays: [1, 365],
  consultConfirmSeconds: [MIN_CONSULT_CONFIRM_SECONDS, MAX_CONSULT_CONFIRM_SECONDS],
  maxConsultsPerTask: [0, 10],
  maxGlobalClonesPerLeader: [0, 30],
  maxWorkspaceClonesPerLeader: [0, 20],
  maxCouncilsPerTask: [0, 10],
  maxCouncilMembers: [INNER_COUNCIL_MAX_MEMBERS_MIN, INNER_COUNCIL_MAX_MEMBERS_MAX],
  maxBorrowsPerTask: [0, MAX_BORROWS_PER_TASK_LIMIT],
  rulesInjectMaxChars: [WORKSPACE_RULES_INJECT_MIN_CHARS, WORKSPACE_RULES_INJECT_CEILING_CHARS]
}

/** IPC 入参边界校验（抛错版，与 persistence.isJsonObject 的布尔守卫不是同义谓词）：
 *  非对象直接抛 `${label} 必须是对象`。原 ipc/extensions.ts、ipc/skills.ts 各有一份逐字拷贝，归并于此。 */
export function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 必须是对象`)
  return value as Record<string, unknown>
}

/** 键白名单断言：出现未知字段抛 `${label}包含未知字段: ${key}`。 */
export function assertKeys(input: Record<string, unknown>, allowed: readonly string[], label: string) {
  const keys = new Set(allowed)
  for (const key of Object.keys(input)) if (!keys.has(key)) throw new Error(`${label}包含未知字段: ${key}`)
}

/** 执行期思考强度白名单（仅 5 档，不含 'auto'；空 = 缺省） */
function optionalThinking(value: unknown, label: string): ThinkingLevel | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !thinkingLevels.has(value)) throw new Error(`${label} 无效: ${String(value)}`)
  return value as ThinkingLevel
}

/** Agent 配置面思考强度白名单（5 档 + 'auto' 动态分诊；空 = 平台默认） */
function optionalAgentThinking(value: unknown, label: string): AgentThinking | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !agentThinkingValues.has(value)) throw new Error(`${label} 无效: ${String(value)}`)
  return value as AgentThinking
}

/** 思考强度决策来源白名单 */
function optionalThinkingSource(value: unknown, label: string): ThinkingSource | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !thinkingSources.has(value)) throw new Error(`${label} 无效: ${String(value)}`)
  return value as ThinkingSource
}

function stringValue(value: unknown, label: string, required = true): string | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`)
  const result = value.trim()
  if (required && !result) throw new Error(`${label} 不能为空`)
  return result
}

function optionalString(value: unknown, label: string) {
  return stringValue(value, label, false)
}

/** 可选字符串的「原文透传」变体：undefined 合法、非字符串抛错，但**不 trim**——
 *  供 hook/skill 正文、originName、来源名称等用户内容使用（trim 会篡改用户内容）。
 *  这是有意与上面 trimmed 版并存的两套语义，不可互相替代。 */
export function optionalRawString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`)
  return value
}

function booleanValue(value: unknown, label: string, required = true): boolean | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value !== 'boolean') throw new Error(`${label} 必须是布尔值`)
  return value
}

function finiteNumber(value: unknown, label: string, required = true): number | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} 必须是有限数字`)
  return value
}

export function parseId(value: unknown, label = 'id') {
  return stringValue(value, label)!
}

/** tasks:cancel 的打断回执：undefined = 系统取消不打标；string（含空串）= 用户打断，
 *  非空 trim 后钳制 500 字符（空串/纯空白归空 = 「未填写原因」） */
export function parseCancelReason(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('reason 必须是字符串')
  return value.trim().slice(0, 500)
}

/** tasks:compact 的可选压缩指引：undefined / 空串忽略，非空 trim 并钳制 2000 字符 */
export function parseCompactInstructions(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error('instructions 必须是字符串')
  const trimmed = value.trim().slice(0, 2000)
  return trimmed || undefined
}

/** tasks:complete-bg-wait 可选动作与身份守卫（旧版 preload 不传时返回 undefined） */
export function parseCompleteBackgroundWaitOptions(value: unknown): CompleteBackgroundWaitOptions | undefined {
  if (value === undefined || value === null) return undefined
  const obj = record(value, 'completeBackgroundWait options')
  const out: CompleteBackgroundWaitOptions = {}
  if (obj.action !== undefined) {
    if (obj.action !== 'skip' && obj.action !== 'dismiss-orphaned') {
      throw new Error('action 必须是 skip 或 dismiss-orphaned')
    }
    out.action = obj.action
  }
  if (obj.runId !== undefined) {
    if (typeof obj.runId !== 'string' || !obj.runId.trim()) throw new Error('runId 必须是非空字符串')
    out.runId = obj.runId.trim().slice(0, 160)
  }
  if (obj.since !== undefined) {
    const since = finiteNumber(obj.since, 'since')
    if (since === undefined || since < 0) throw new Error('since 必须是非负有限数字')
    out.since = since
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function parseContent(value: unknown, label = '内容') {
  return stringValue(value, label)!
}

/** 单文件 diff 的文件参数：仓库相对路径（正斜杠）；拒绝绝对路径/盘符/`..` 逃逸。
 *  git.ts 侧还会再校验一次——这里只负责在 IPC 边界把人话错误挡下来。 */
export function parseRepoRelativePath(value: unknown, label = 'file'): string {
  const raw = stringValue(value, label)!
  const normalized = raw.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) throw new Error(`${label} 必须是仓库相对路径`)
  const segments: string[] = []
  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') throw new Error(`${label} 不能包含 ..`)
    segments.push(segment)
  }
  if (!segments.length) throw new Error(`${label} 不能为空`)
  return segments.join('/')
}

interface CreateOptions { teamCollabPlatform?: string }

const createFields = ['title', 'workdir', 'backend', 'agentId', 'thinking', 'thinkingSource', 'thinkingReason',
  'skipTriage', 'handoff', 'continuousRelay', 'memoryBudget', 'startNow', 'trigger', 'requestId', 'idempotencyKey']

export function parseTaskCreate(value: unknown, options: CreateOptions = {}): TaskCreateInput {
  const input = record(value, '任务参数')
  assertKeys(input, [...createFields, 'prompt', ...(options.teamCollabPlatform ? ['teamCollab'] : [])], '任务参数')
  const trigger = input.trigger
  if (trigger !== undefined && (typeof trigger !== 'string' || !triggers.has(trigger as RunTrigger))) throw new Error('trigger 无效')
  if (input.startNow !== undefined && typeof input.startNow !== 'boolean') throw new Error('startNow 必须是布尔值')
  if (input.skipTriage !== undefined && typeof input.skipTriage !== 'boolean') throw new Error('skipTriage 必须是布尔值')
  const thinking = optionalThinking(input.thinking, 'thinking')
  const thinkingSource = optionalThinkingSource(input.thinkingSource, 'thinkingSource')
  const thinkingReason = optionalString(input.thinkingReason, 'thinkingReason')?.slice(0, 120)
  const agentId = optionalString(input.agentId, 'agentId')
  const teamCollab = options.teamCollabPlatform && input.teamCollab !== undefined
    ? parseTeamCollabRequest(input.teamCollab, agentId ?? '', options.teamCollabPlatform) : undefined
  return {
    title: stringValue(input.title, 'title')!,
    prompt: stringValue(input.prompt, 'prompt')!,
    workdir: stringValue(input.workdir, 'workdir', false) ?? '',
    backend: optionalString(input.backend, 'backend'),
    agentId,
    ...(teamCollab ? { teamCollab } : {}),
    ...(thinking ? { thinking } : {}),
    ...(thinkingSource ? { thinkingSource } : {}),
    ...(thinkingReason ? { thinkingReason } : {}),
    ...(input.skipTriage === true ? { skipTriage: true } : {}),
    handoff: optionalString(input.handoff, 'handoff'),
    ...(input.memoryBudget !== undefined ? { memoryBudget: parseMemoryBudget(input.memoryBudget) } : {}),
    ...(input.continuousRelay !== undefined && booleanValue(input.continuousRelay, 'continuousRelay') ? { continuousRelay: true } : {}),
    startNow: input.startNow as boolean | undefined,
    trigger: trigger as RunTrigger | undefined,
    requestId: optionalString(input.requestId, 'requestId'),
    idempotencyKey: optionalString(input.idempotencyKey, 'idempotencyKey')
  }
}

export function parseIssueCreate(value: unknown, options: CreateOptions = {}): IssueCreateInput {
  const input = record(value, 'Issue 参数')
  assertKeys(input, [...createFields, 'description', 'titleAuto', ...(options.teamCollabPlatform ? ['teamCollab'] : [])], 'Issue 参数')
  const { titleAuto, description, ...fields } = input
  const { prompt, ...task } = parseTaskCreate({ ...fields, prompt: description }, options)
  // Accept the retired flag from older clients without forwarding it.
  if (titleAuto !== undefined && typeof titleAuto !== 'boolean') throw new Error('titleAuto 必须是布尔值')
  return { ...task, description: prompt }
}

export function parseIssuePatch(value: unknown): IssueUpdatePatch {
  const input = record(value, 'Issue 更新')
  assertKeys(input, ['priority', 'status', 'labels', 'dueDate', 'pinned', 'pinNote'], 'Issue 更新')
  if (input.priority !== undefined && (typeof input.priority !== 'string' || !issuePriorities.has(input.priority as IssuePriority))) throw new Error('priority 无效')
  if (input.status !== undefined && (typeof input.status !== 'string' || !issueStatuses.has(input.status as IssueStatus))) throw new Error('status 无效')
  if (input.labels !== undefined && (!Array.isArray(input.labels) || input.labels.some((label) => typeof label !== 'string'))) throw new Error('labels 必须是字符串数组')
  if (input.dueDate !== undefined && (typeof input.dueDate !== 'number' || !Number.isFinite(input.dueDate))) throw new Error('dueDate 必须是数字')
  if (input.pinned !== undefined && typeof input.pinned !== 'boolean') throw new Error('pinned 必须是布尔值')
  if (input.pinNote !== undefined && typeof input.pinNote !== 'string') throw new Error('pinNote 必须是字符串')
  return {
    priority: input.priority as IssuePriority | undefined,
    status: input.status as IssueStatus | undefined,
    labels: input.labels as string[] | undefined,
    dueDate: input.dueDate as number | undefined,
    pinned: input.pinned as boolean | undefined,
    ...(input.pinNote !== undefined ? { pinNote: input.pinNote.trim().slice(0, 120) } : {})
  }
}

export function parseIssueFork(value: unknown): IssueForkInput {
  const input = record(value, 'Fork 参数')
  assertKeys(input, ['sourceTaskId', 'prompt', 'title', 'agentId', 'backend', 'thinking', 'thinkingSource', 'thinkingReason', 'skipTriage', 'startNow', 'pinSource', 'pinNote', 'copyFamilyNotes'], 'Fork 参数')
  const sourceTaskId = stringValue(input.sourceTaskId, 'sourceTaskId')!
  const prompt = stringValue(input.prompt, 'prompt')!
  const title = optionalString(input.title, 'title')?.slice(0, 120)
  const agentId = optionalString(input.agentId, 'agentId')
  const backend = optionalString(input.backend, 'backend')
  if (backend !== undefined && !backendIds.has(backend)) throw new Error(`不支持的后端：${backend}`)
  if (input.startNow !== undefined && typeof input.startNow !== 'boolean') throw new Error('startNow 必须是布尔值')
  if (input.skipTriage !== undefined && typeof input.skipTriage !== 'boolean') throw new Error('skipTriage 必须是布尔值')
  if (input.pinSource !== undefined && typeof input.pinSource !== 'boolean') throw new Error('pinSource 必须是布尔值')
  if (input.pinNote !== undefined && typeof input.pinNote !== 'string') throw new Error('pinNote 必须是字符串')
  if (input.copyFamilyNotes !== undefined && typeof input.copyFamilyNotes !== 'boolean') throw new Error('copyFamilyNotes 必须是布尔值')
  const thinking = optionalThinking(input.thinking, 'thinking')
  const thinkingSource = optionalThinkingSource(input.thinkingSource, 'thinkingSource')
  const thinkingReason = optionalString(input.thinkingReason, 'thinkingReason')?.slice(0, 120)
  return {
    sourceTaskId,
    prompt,
    ...(title ? { title } : {}),
    ...(agentId ? { agentId } : {}),
    ...(backend ? { backend } : {}),
    ...(thinking ? { thinking } : {}),
    ...(thinkingSource ? { thinkingSource } : {}),
    ...(thinkingReason ? { thinkingReason } : {}),
    ...(input.skipTriage === true ? { skipTriage: true } : {}),
    ...(input.startNow !== undefined ? { startNow: input.startNow } : {}),
    ...(input.pinSource !== undefined ? { pinSource: input.pinSource } : {}),
    ...(input.pinNote !== undefined ? { pinNote: input.pinNote.trim().slice(0, 120) } : {}),
    ...(input.copyFamilyNotes === true ? { copyFamilyNotes: true } : {})
  }
}

function stringArrayValue(value: unknown, label: string, required = false): string[] {
  if (value === undefined && !required) return []
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  if (value.length > 100) throw new Error(`${label} has too many entries`)
  const result = value.map((item) => {
    if (typeof item !== 'string') throw new Error(`${label} entries must be strings`)
    return item.trim()
  }).filter(Boolean)
  if (required && result.length === 0) throw new Error(`${label} cannot be empty`)
  return result
}

/** Validate Goal IPC input at the main-process boundary. */
export function parseGoalCreate(value: unknown): GoalCreateInput {
  const input = record(value, 'Goal parameters')
  assertKeys(input, ['text', 'issueId', 'completionConditions', 'acceptanceCriteria', 'stopConditions', 'maxRuns', 'maxDurationMs', 'blockCap', 'noProgressCap', 'workdir', 'agentId', 'backend', 'startNow', 'ambiguityScore'], 'Goal parameters')
  if (input.startNow !== undefined && typeof input.startNow !== 'boolean') throw new Error('startNow must be boolean')
  if (input.maxRuns === undefined || typeof input.maxRuns !== 'number' || !Number.isInteger(input.maxRuns) || input.maxRuns < 1 || input.maxRuns > 10000) throw new Error('maxRuns must be an integer between 1 and 10000')
  const maxDurationMs = input.maxDurationMs
  if (typeof maxDurationMs !== 'number' || !Number.isFinite(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > 365 * 24 * 60 * 60 * 1000) throw new Error('maxDurationMs must be between 1ms and 365 days')
  if (input.blockCap !== undefined && (typeof input.blockCap !== 'number' || !Number.isInteger(input.blockCap) || input.blockCap < 1 || input.blockCap > 1000)) throw new Error('blockCap must be an integer between 1 and 1000')
  if (input.noProgressCap !== undefined && (typeof input.noProgressCap !== 'number' || !Number.isInteger(input.noProgressCap) || input.noProgressCap < 1 || input.noProgressCap > 1000)) throw new Error('noProgressCap must be an integer between 1 and 1000')
  if (input.ambiguityScore !== undefined && (typeof input.ambiguityScore !== 'number' || !Number.isFinite(input.ambiguityScore) || input.ambiguityScore < 0 || input.ambiguityScore > 1)) throw new Error('ambiguityScore must be between 0 and 1')
  const acceptanceCriteria = input.acceptanceCriteria === undefined ? undefined : (() => {
    if (!Array.isArray(input.acceptanceCriteria) || input.acceptanceCriteria.length > 100) throw new Error('acceptanceCriteria must be an array of at most 100 entries')
    const ids = new Set<string>()
    const parsed = input.acceptanceCriteria.map((item, index) => {
      if (typeof item === 'string') {
        const text = stringValue(item, `acceptanceCriteria[${index}]`)!
        const id = `ac_${index}`
        if (ids.has(id)) throw new Error(`acceptanceCriteria contains duplicate id: ${id}`)
        ids.add(id)
        return text
      }
      const criterion = record(item, `acceptanceCriteria[${index}]`)
      assertKeys(criterion, ['id', 'text'], `acceptanceCriteria[${index}]`)
      const id = stringValue(criterion.id, `acceptanceCriteria[${index}].id`)!
      if (ids.has(id)) throw new Error(`acceptanceCriteria contains duplicate id: ${id}`)
      ids.add(id)
      return { id, text: stringValue(criterion.text, `acceptanceCriteria[${index}].text`)! }
    })
    return parsed
  })()
  return {
    text: stringValue(input.text, 'text')!,
    issueId: stringValue(input.issueId, 'issueId')!,
    completionConditions: stringArrayValue(input.completionConditions, 'completionConditions', true),
    acceptanceCriteria,
    stopConditions: stringArrayValue(input.stopConditions, 'stopConditions'),
    maxRuns: input.maxRuns,
    maxDurationMs,
    blockCap: input.blockCap as number | undefined,
    noProgressCap: input.noProgressCap as number | undefined,
    workdir: stringValue(input.workdir, 'workdir', false) ?? '',
    agentId: optionalString(input.agentId, 'agentId'),
    backend: optionalString(input.backend, 'backend'),
    startNow: input.startNow as boolean | undefined,
    ambiguityScore: input.ambiguityScore as number | undefined
  }
}

export function parseGoalCheckpoint(value: unknown): GoalCheckpointInput {
  const input = record(value, 'Goal checkpoint')
  assertKeys(input, ['summary', 'completedConditions', 'incompleteConditions', 'nextPlan', 'blockers'], 'Goal checkpoint')
  return {
    summary: stringValue(input.summary, 'summary')!,
    completedConditions: stringArrayValue(input.completedConditions, 'completedConditions'),
    incompleteConditions: stringArrayValue(input.incompleteConditions, 'incompleteConditions'),
    nextPlan: stringValue(input.nextPlan, 'nextPlan', false) ?? '',
    blockers: stringArrayValue(input.blockers, 'blockers')
  }
}

/** Loop 4 规格补丁来源：谁提议、为何改。 */
function parsePatchProvenance(value: unknown, label: string): GoalPatchProvenance {
  const rec = record(value, label)
  assertKeys(rec, ['source', 'rationale', 'evidence', 'author', 'createdAt'], label)
  return {
    source: stringValue(rec.source, `${label}.source`)!,
    rationale: stringValue(rec.rationale, `${label}.rationale`)!,
    ...(Array.isArray(rec.evidence) ? { evidence: rec.evidence.map((item, index) => stringValue(item, `${label}.evidence[${index}]`)!) } : {}),
    ...(rec.author !== undefined ? { author: stringValue(rec.author, `${label}.author`) } : {}),
    ...(rec.createdAt !== undefined ? { createdAt: finiteNumber(rec.createdAt, `${label}.createdAt`) } : {})
  }
}

function parseGoalEvolutionPatch(value: unknown): GoalEvolutionPatch {
  const rec = record(value, 'patch')
  assertKeys(rec, ['text', 'criteria', 'provenance'], 'patch')
  if (!Array.isArray(rec.criteria)) throw new Error('patch.criteria 必须是数组')
  const criteria = rec.criteria.map((item, index): GoalAcceptancePatch => {
    const criterion = record(item, `patch.criteria[${index}]`)
    assertKeys(criterion, ['action', 'criterionId', 'text', 'provenance'], `patch.criteria[${index}]`)
    const action = criterion.action
    if (action !== 'keep' && action !== 'revise' && action !== 'add') throw new Error(`patch.criteria[${index}].action 必须是 keep/revise/add`)
    return {
      action,
      criterionId: optionalString(criterion.criterionId, `patch.criteria[${index}].criterionId`),
      text: optionalString(criterion.text, `patch.criteria[${index}].text`),
      provenance: criterion.provenance === undefined ? undefined : parsePatchProvenance(criterion.provenance, `patch.criteria[${index}].provenance`)
    }
  })
  return {
    text: optionalString(rec.text, 'patch.text'),
    criteria,
    provenance: parsePatchProvenance(rec.provenance, 'patch.provenance')
  }
}

/** Validate Goal spec-evolution IPC input at the main-process boundary. */
export function parseGoalEvolve(value: unknown): GoalEvolveInput {
  const input = record(value, 'Goal evolve parameters')
  assertKeys(input, ['patch', 'approve', 'outcomeGatePassed', 'ambiguityScore', 'approvalSnapshot'], 'Goal evolve parameters')
  let approvalSnapshot: GoalEvolveInput['approvalSnapshot']
  if (input.approvalSnapshot !== undefined) {
    const snapshot = record(input.approvalSnapshot, 'approvalSnapshot')
    assertKeys(snapshot, ['requestId', 'goalId', 'specGeneration', 'workVersion', 'approvedAt', 'actor'], 'approvalSnapshot')
    const specGeneration = snapshot.specGeneration
    const approvedAt = snapshot.approvedAt
    if (typeof specGeneration !== 'number' || !Number.isInteger(specGeneration) || specGeneration < 1) throw new Error('approvalSnapshot.specGeneration must be a positive integer')
    if (typeof approvedAt !== 'number' || !Number.isFinite(approvedAt) || approvedAt <= 0) throw new Error('approvalSnapshot.approvedAt must be a positive timestamp')
    approvalSnapshot = {
      requestId: stringValue(snapshot.requestId, 'approvalSnapshot.requestId')!,
      goalId: stringValue(snapshot.goalId, 'approvalSnapshot.goalId')!,
      specGeneration,
      workVersion: stringValue(snapshot.workVersion, 'approvalSnapshot.workVersion')!,
      approvedAt,
      actor: stringValue(snapshot.actor, 'approvalSnapshot.actor')!
    }
  }
  return {
    patch: input.patch === undefined ? undefined : parseGoalEvolutionPatch(input.patch),
    approve: input.approve === undefined ? undefined : booleanValue(input.approve, 'approve'),
    outcomeGatePassed: input.outcomeGatePassed === undefined ? undefined : booleanValue(input.outcomeGatePassed, 'outcomeGatePassed'),
    ambiguityScore: finiteNumber(input.ambiguityScore, 'ambiguityScore', false),
    approvalSnapshot
  }
}

export function parseTaskStatus(value: unknown): TaskStatus {
  if (typeof value !== 'string' || !taskStatuses.has(value as TaskStatus)) throw new Error('任务状态无效')
  return value as TaskStatus
}

export function parseSettingsPatch(value: unknown): Partial<AppSettings> {
  const input = record(value, '设置')
  for (const key of Object.keys(input)) if (!settingsKeys.has(key as keyof AppSettings)) throw new Error(`未知设置项: ${key}`)
  if (input.autoCompact !== undefined) input.autoCompact = parseAutoCompact(input.autoCompact)
  if (input.memoryBudget !== undefined && input.memoryBudget !== null) input.memoryBudget = parseMemoryBudget(input.memoryBudget)
  if ('onboarding' in input && !isOnboardingState(input.onboarding)) throw new Error('onboarding invalid')
  if (input.theme !== undefined && !['dark', 'light', 'system'].includes(String(input.theme))) throw new Error('theme 无效')
  if (input.mode !== undefined && !['yolo', 'build', 'edit', 'plan'].includes(String(input.mode))) throw new Error('mode 无效')
  if (input.composerPrediction !== undefined && !['off', 'local', 'native', 'model', 'issue'].includes(input.composerPrediction as string)) throw new Error('composerPrediction 无效')
  if (input.chatPalette !== undefined && !(CHAT_PALETTES as readonly string[]).includes(input.chatPalette as string)) throw new Error('chatPalette 无效')
  if (input.skin !== undefined && !(SKINS as readonly string[]).includes(input.skin as string)) throw new Error('skin 无效')
  if (input.calmEffects !== undefined && typeof input.calmEffects !== 'boolean') throw new Error('calmEffects 必须是布尔值')
  for (const key of ['concurrency', 'workerConcurrency'] as const) {
    if (input[key] !== undefined && (typeof input[key] !== 'number' || !Number.isInteger(input[key]) || input[key] < CONCURRENCY_MIN || input[key] > CONCURRENCY_MAX)) throw new Error(`${key} 必须是 1-32 的整数`)
  }
  for (const [key, [min, max]] of Object.entries(settingsIntRanges) as Array<[keyof AppSettings, [number, number]]>) {
    const value = input[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)) throw new Error(`${key} 必须是 ${min}-${max} 的整数`)
  }
  for (const key of ['zcodePath', 'dshPath', 'nodePath'] as const) if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error(`${key} 必须是字符串`)
  for (const key of ['sharedDir', 'updateFeedUrl'] as const) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'string') throw new Error(`${key} 必须是字符串`)
      input[key] = input[key].trim()
    }
  }
  if (input.codexControlled !== undefined && typeof input.codexControlled !== 'boolean') throw new Error('codexControlled 必须是布尔值')
  if (input.notifyOnDone !== undefined && typeof input.notifyOnDone !== 'boolean') throw new Error('notifyOnDone 必须是布尔值')
  if (input.autoMergeToBase !== undefined && typeof input.autoMergeToBase !== 'boolean') throw new Error('autoMergeToBase 必须是布尔值')
  if (input.consultMode !== undefined && !(CONSULT_MODES as readonly string[]).includes(String(input.consultMode))) throw new Error('consultMode 无效')
  if (input.consultEnabled !== undefined && typeof input.consultEnabled !== 'boolean') throw new Error('consultEnabled 必须是布尔值')
  if (input.borrowEnabled !== undefined && typeof input.borrowEnabled !== 'boolean') throw new Error('borrowEnabled 必须是布尔值')
  if (input.browserAgentEnabled !== undefined && typeof input.browserAgentEnabled !== 'boolean') throw new Error('browserAgentEnabled 必须是布尔值')
  if (input.browserAgentAllowUserTabs !== undefined && typeof input.browserAgentAllowUserTabs !== 'boolean') throw new Error('browserAgentAllowUserTabs 必须是布尔值')
  return input as Partial<AppSettings>
}

export type AutomationCreateInput = Pick<Automation, 'name' | 'prompt' | 'workdir' | 'scheduleMinutes' | 'output'>
  & Partial<Pick<Automation, 'agentId' | 'enabled' | 'kind' | 'description' | 'thinking' | 'variables' | 'pinned' | 'schedule' | 'missedPolicy' | 'changeGate' | 'quotaGuard' | 'outputMode'>>
export type AutomationUpdateInput = Partial<AutomationCreateInput>

function parsePlaybookVariables(value: unknown): Automation['variables'] {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 20) throw new Error('variables 必须是最多 20 项的数组')
  return value.map((item, idx) => {
    const rec = record(item, `variables[${idx}]`)
    assertKeys(rec, ['key', 'label', 'defaultValue', 'placeholder', 'options', 'required'], `variables[${idx}]`)
    const key = stringValue(rec.key, `variables[${idx}].key`)!
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(key)) throw new Error(`variables[${idx}].key 格式非法`)
    const label = stringValue(rec.label, `variables[${idx}].label`)!
    const defaultValue = optionalString(rec.defaultValue, `variables[${idx}].defaultValue`)
    const placeholder = optionalString(rec.placeholder, `variables[${idx}].placeholder`)
    const options = rec.options === undefined ? undefined : stringArrayValue(rec.options, `variables[${idx}].options`)
    if (rec.required !== undefined && typeof rec.required !== 'boolean') throw new Error(`variables[${idx}].required 必须是布尔值`)
    return {
      key,
      label,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
      ...(options?.length ? { options } : {}),
      ...(rec.required === true ? { required: true } : {})
    }
  })
}

function parsePatrolSchedule(value: unknown): Automation['schedule'] {
  if (value === undefined) return undefined
  const rec = record(value, 'schedule')
  assertKeys(rec, ['mode', 'minutes', 'hour', 'minute'], 'schedule')
  const mode = rec.mode
  if (mode === 'interval') {
    const minutes = finiteNumber(rec.minutes, 'schedule.minutes', true)!
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525_600) throw new Error('schedule.minutes 必须是 1-525600 的整数')
    return { mode: 'interval', minutes }
  }
  if (mode === 'daily' || mode === 'weekdays') {
    const hour = finiteNumber(rec.hour, 'schedule.hour', true)!
    const minute = finiteNumber(rec.minute, 'schedule.minute', true)!
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('schedule.hour 必须是 0-23 的整数')
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) throw new Error('schedule.minute 必须是 0-59 的整数')
    return { mode, hour, minute }
  }
  throw new Error('schedule.mode 无效')
}

function parseAutomationFields(value: unknown, partial: boolean): AutomationCreateInput | AutomationUpdateInput {
  const input = record(value, partial ? 'Automation 更新' : 'Automation 参数')
  assertKeys(
    input,
    ['name', 'prompt', 'workdir', 'agentId', 'scheduleMinutes', 'output', 'enabled', 'kind', 'description', 'thinking', 'variables', 'pinned', 'schedule', 'missedPolicy', 'changeGate', 'quotaGuard', 'outputMode'],
    partial ? 'Automation 更新' : 'Automation 参数'
  )
  const kind = input.kind
  if (kind !== undefined && kind !== 'playbook' && kind !== 'patrol') throw new Error('kind 无效')
  const scheduleObj = parsePatrolSchedule(input.schedule)
  const scheduleRequired = !partial && kind !== 'playbook' && scheduleObj === undefined
  const schedule = finiteNumber(input.scheduleMinutes, 'scheduleMinutes', scheduleRequired)
  if (schedule !== undefined && (!Number.isInteger(schedule) || schedule < 1 || schedule > 525_600)) throw new Error('scheduleMinutes 必须是 1-525600 的整数')
  const outputMode = input.outputMode
  if (outputMode !== undefined && outputMode !== 'always_issue' && outputMode !== 'issue_on_alert' && outputMode !== 'log_only') throw new Error('outputMode 无效')
  if (!partial && input.output === undefined && outputMode === undefined && kind !== 'playbook') throw new Error('output 不能为空')
  if (input.output !== undefined && input.output !== 'issue' && input.output !== 'run_only') throw new Error('output 无效')
  if (input.missedPolicy !== undefined && input.missedPolicy !== 'skip' && input.missedPolicy !== 'run_once') throw new Error('missedPolicy 无效')
  if (input.changeGate !== undefined && input.changeGate !== 'always' && input.changeGate !== 'git_new_commit' && input.changeGate !== 'git_dirty_or_commit') throw new Error('changeGate 无效')
  if (input.quotaGuard !== undefined && input.quotaGuard !== 'off' && input.quotaGuard !== 'tier2' && input.quotaGuard !== 'tier3') throw new Error('quotaGuard 无效')
  const result: AutomationUpdateInput = {}
  if (!partial || input.name !== undefined) result.name = stringValue(input.name, 'name', !partial) ?? ''
  if (!partial || input.prompt !== undefined) result.prompt = stringValue(input.prompt, 'prompt', !partial) ?? ''
  if (!partial || input.workdir !== undefined) result.workdir = stringValue(input.workdir, 'workdir', false) ?? ''
  if (input.agentId !== undefined) result.agentId = optionalString(input.agentId, 'agentId')
  if (kind !== undefined) result.kind = kind
  if (input.description !== undefined) result.description = optionalString(input.description, 'description') ?? ''
  if (input.thinking !== undefined) result.thinking = optionalAgentThinking(input.thinking, 'thinking')
  if (input.variables !== undefined) result.variables = parsePlaybookVariables(input.variables)
  if (input.pinned !== undefined) result.pinned = booleanValue(input.pinned, 'pinned')
  if (scheduleObj !== undefined) result.schedule = scheduleObj
  if (schedule !== undefined) result.scheduleMinutes = schedule
  else if (!partial) result.scheduleMinutes = scheduleObj?.mode === 'interval' ? scheduleObj.minutes : 60
  if (input.missedPolicy !== undefined) result.missedPolicy = input.missedPolicy
  if (input.changeGate !== undefined) result.changeGate = input.changeGate
  if (input.quotaGuard !== undefined) result.quotaGuard = input.quotaGuard
  if (outputMode !== undefined) result.outputMode = outputMode
  if (input.output !== undefined) result.output = input.output
  else if (!partial) result.output = outputMode === 'log_only' ? 'run_only' : 'issue'
  if (input.enabled !== undefined) result.enabled = booleanValue(input.enabled, 'enabled')
  return result
}

export function parseAutomationCreate(value: unknown): AutomationCreateInput {
  return parseAutomationFields(value, false) as AutomationCreateInput
}

export function parseAutomationUpdate(value: unknown): AutomationUpdateInput {
  return parseAutomationFields(value, true)
}

export function parseAgents(value: unknown): Agent[] {
  const limitError = 'agents 必须是最多 100 项的数组（另可包含内置预测师）'
  if (!Array.isArray(value) || value.length > 101) throw new Error(limitError)
  const ids = new Set<string>()
  const agents = value.map((item, index) => {
    const input = record(item, `agent[${index}]`)
    assertKeys(input, ['id', 'name', 'backend', 'role', 'systemPrompt', 'subordinates', 'consultants', 'model', 'presetId', 'thinking', 'thinkingProtocol', 'sharedWorkspace', 'maxConcurrentTasks', 'note', 'color', 'derivedFrom', 'ownerLeaderId', 'workspaceKeys', 'locked', 'disabled', 'mutedPrototypes', 'attachedMcpServers', 'groupId', 'isPublic', 'isLeader'], `agent[${index}]`)
    const id = stringValue(input.id, `agent[${index}].id`)!
    const backend = stringValue(input.backend, `agent[${index}].backend`)!
    if (ids.has(id)) throw new Error(`agent id 重复: ${id}`)
    if (!backendIds.has(backend)) throw new Error(`agent backend 无效: ${backend}`)
    ids.add(id)
    const subordinates = input.subordinates === undefined ? undefined : stringArrayValue(input.subordinates, `agent[${index}].subordinates`)
    const consultants = input.consultants === undefined ? undefined : stringArrayValue(input.consultants, `agent[${index}].consultants`)
    const workspaceKeys = input.workspaceKeys === undefined ? undefined : stringArrayValue(input.workspaceKeys, `agent[${index}].workspaceKeys`)
    const mutedPrototypes = input.mutedPrototypes === undefined ? undefined : stringArrayValue(input.mutedPrototypes, `agent[${index}].mutedPrototypes`)
    const attachedMcpServers = input.attachedMcpServers === undefined ? undefined : stringArrayValue(input.attachedMcpServers, `agent[${index}].attachedMcpServers`)
    if (input.maxConcurrentTasks !== undefined && (typeof input.maxConcurrentTasks !== 'number' || !Number.isInteger(input.maxConcurrentTasks) || input.maxConcurrentTasks < 1 || input.maxConcurrentTasks > CONCURRENCY_MAX)) throw new Error(`agent[${index}].maxConcurrentTasks must be an integer from 1 to ${CONCURRENCY_MAX}`)
    if (input.locked !== undefined && typeof input.locked !== 'boolean') throw new Error(`agent[${index}].locked 必须是布尔值`)
    if (input.sharedWorkspace !== undefined && typeof input.sharedWorkspace !== 'boolean') throw new Error(`agent[${index}].sharedWorkspace 必须是布尔值`)
    if (input.disabled !== undefined && typeof input.disabled !== 'boolean') throw new Error(`agent[${index}].disabled 必须是布尔值`)
    if (input.isPublic !== undefined && typeof input.isPublic !== 'boolean') throw new Error(`agent[${index}].isPublic 必须是布尔值`)
    if (input.isLeader !== undefined && typeof input.isLeader !== 'boolean') throw new Error(`agent[${index}].isLeader 必须是布尔值`)
    // groupId：可选字符串，trim 后 ≤64 字符；非空透传（指向已删分组的清理归 agents:save / groups-save 级联）
    const groupId = optionalString(input.groupId, `agent[${index}].groupId`)
    if (groupId && groupId.length > 64) throw new Error('groupId 过长（最多 64 字符）')
    const thinkingProtocol = optionalString(input.thinkingProtocol, `agent[${index}].thinkingProtocol`)
    const derivedFrom = optionalString(input.derivedFrom, `agent[${index}].derivedFrom`)
    const ownerLeaderId = optionalString(input.ownerLeaderId, `agent[${index}].ownerLeaderId`)
    return {
      id,
      name: stringValue(input.name, `agent[${index}].name`)! ,
      backend,
      color: stringValue(input.color, `agent[${index}].color`)! ,
      ...(optionalString(input.role, `agent[${index}].role`) ? { role: optionalString(input.role, `agent[${index}].role`) } : {}),
      ...(optionalString(input.systemPrompt, `agent[${index}].systemPrompt`) ? { systemPrompt: optionalString(input.systemPrompt, `agent[${index}].systemPrompt`) } : {}),
      ...(subordinates ? { subordinates } : {}),
      ...(consultants ? { consultants } : {}),
      ...(optionalString(input.model, `agent[${index}].model`) ? { model: optionalString(input.model, `agent[${index}].model`) } : {}),
      ...(optionalString(input.presetId, `agent[${index}].presetId`) ? { presetId: optionalString(input.presetId, `agent[${index}].presetId`) } : {}),
      ...(optionalAgentThinking(input.thinking, `agent[${index}].thinking`) ? { thinking: optionalAgentThinking(input.thinking, `agent[${index}].thinking`) } : {}),
      ...(thinkingProtocol ? { thinkingProtocol } : {}),
      ...(input.sharedWorkspace === true ? { sharedWorkspace: true } : {}),
      ...(input.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: input.maxConcurrentTasks as number } : {}),
      ...(optionalString(input.note, `agent[${index}].note`) ? { note: optionalString(input.note, `agent[${index}].note`) } : {}),
      ...(derivedFrom ? { derivedFrom } : {}),
      ...(ownerLeaderId ? { ownerLeaderId } : {}),
      ...(workspaceKeys?.length ? { workspaceKeys } : {}),
      ...(input.locked === true ? { locked: true } : {}),
      ...(input.disabled === true ? { disabled: true } : {}),
      ...(mutedPrototypes?.length ? { mutedPrototypes } : {}),
      ...(attachedMcpServers?.length ? { attachedMcpServers } : {}),
      ...(groupId ? { groupId } : {}),
      ...(input.isPublic === true ? { isPublic: true } : {}),
      ...(input.isLeader === true ? { isLeader: true } : {})
    }
  })
  if (agents.length > 100 && !ids.has(PREDICTION_AGENT_ID)) throw new Error(limitError)
  return agents
}

/** agents:groups-save 的分组白名单校验（IPC 边界抛错版；手改文件的宽容清洗归 agent-groups.normalizeAgentGroups） */
export function parseAgentGroups(value: unknown): AgentGroup[] {
  if (!Array.isArray(value)) throw new Error('groups 必须是数组')
  if (value.length > 50) throw new Error('groups 最多 50 项')
  const ids = new Set<string>()
  const names = new Set<string>()
  return value.map((item, index) => {
    const input = record(item, `group[${index}]`)
    assertKeys(input, ['id', 'name', 'color', 'description', 'order', 'createdAt'], `group[${index}]`)
    const id = stringValue(input.id, `group[${index}].id`)!
    if (ids.has(id)) throw new Error(`group id 重复: ${id}`)
    ids.add(id)
    const name = stringValue(input.name, `group[${index}].name`)!
    if (name.length > 32) throw new Error(`group[${index}].name 超长（最多 32 字符）`)
    const nameKey = name.toLowerCase()
    if (names.has(nameKey)) throw new Error(`分组名称重复: ${name}`)
    names.add(nameKey)
    if (typeof input.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(input.color)) throw new Error(`group[${index}].color 必须是 #RRGGBB 颜色`)
    const description = optionalString(input.description, `group[${index}].description`)
    if (description && description.length > 120) throw new Error(`group[${index}].description 超长（最多 120 字符）`)
    const order = input.order
    if (typeof order !== 'number' || !Number.isFinite(order) || !Number.isInteger(order) || order < 0) throw new Error(`group[${index}].order 必须是非负整数`)
    const createdAt = finiteNumber(input.createdAt, `group[${index}].createdAt`)!
    return {
      id,
      name,
      color: input.color,
      ...(description ? { description } : {}),
      order,
      createdAt
    }
  })
}

/** 线协议白名单：与 presets.ts 的 ApiPreset.protocol 对齐（缺省 = 按 baseURL 推断，故 undefined 合法） */
const presetProtocols = new Set<NonNullable<ApiPreset['protocol']>>(['anthropic', 'openai'])

export function parsePresets(value: unknown): ApiPreset[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error('presets 必须是最多 100 项的数组')
  const ids = new Set<string>()
  return value.map((item, index) => {
    const input = record(item, `preset[${index}]`)
    assertKeys(input, ['id', 'name', 'baseURL', 'apiKey', 'protocol', 'note', 'createdAt'], `preset[${index}]`)
    const id = stringValue(input.id, `preset[${index}].id`)!
    const protocol = input.protocol
    if (ids.has(id)) throw new Error(`preset id 重复: ${id}`)
    if (protocol !== undefined && (typeof protocol !== 'string' || !presetProtocols.has(protocol as NonNullable<ApiPreset['protocol']>))) throw new Error(`preset protocol 无效: ${String(protocol)}`)
    ids.add(id)
    return {
      id,
      name: stringValue(input.name, `preset[${index}].name`)! ,
      baseURL: stringValue(input.baseURL, `preset[${index}].baseURL`)! ,
      apiKey: stringValue(input.apiKey, `preset[${index}].apiKey`)! ,
      // 显式协议必须原样回传：丢字段会让保存后的预设退回 baseURL 推断，用户选的 openai 被静默改回 anthropic
      ...(protocol !== undefined ? { protocol: protocol as NonNullable<ApiPreset['protocol']> } : {}),
      createdAt: finiteNumber(input.createdAt, `preset[${index}].createdAt`)! ,
      ...(optionalString(input.note, `preset[${index}].note`) ? { note: optionalString(input.note, `preset[${index}].note`) } : {})
    }
  })
}

export function parseFollowUpOptions(value: unknown): { relay?: boolean; collectFinal?: boolean; wait?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string; skipTriage?: boolean } {
  if (value === undefined) return {}
  const input = record(value, '追问选项')
  assertKeys(input, ['relay', 'collectFinal', 'wait', 'thinking', 'thinkingSource', 'thinkingReason', 'skipTriage'], '追问选项')
  const thinking = optionalThinking(input.thinking, 'thinking')
  const thinkingSource = optionalThinkingSource(input.thinkingSource, 'thinkingSource')
  const thinkingReason = optionalString(input.thinkingReason, 'thinkingReason')?.slice(0, 120)
  return {
    ...(input.relay === undefined ? {} : { relay: booleanValue(input.relay, 'relay') }),
    ...(input.collectFinal === undefined ? {} : { collectFinal: booleanValue(input.collectFinal, 'collectFinal') }),
    ...(input.wait === undefined ? {} : { wait: booleanValue(input.wait, 'wait') }),
    ...(thinking ? { thinking } : {}),
    ...(thinkingSource ? { thinkingSource } : {}),
    ...(thinkingReason ? { thinkingReason } : {}),
    ...(input.skipTriage === undefined ? {} : { skipTriage: booleanValue(input.skipTriage, 'skipTriage') })
  }
}

// ---- 待发送追问（队列 + 立即发送）：IPC 边界校验。正文统一 trim 非空 + 钳制
// MAX_PENDING_FOLLOWUP_CONTENT（与 store 迁移清洗同一上限），runner 侧再兜一道语义校验。

/** 待发送追问正文：trim 非空、钳制上限（入队/编辑共用） */
function parsePendingFollowUpContent(value: unknown, label: string): string {
  return parseContent(value, label).slice(0, MAX_PENDING_FOLLOWUP_CONTENT)
}

/** tasks:followup-queue-add 入参（PendingFollowUpAddInput） */
export function parsePendingFollowUpAdd(value: unknown): PendingFollowUpAddInput {
  const input = record(value, '待发送参数')
  assertKeys(input, ['content', 'relay'], '待发送参数')
  return {
    content: parsePendingFollowUpContent(input.content, '待发送内容'),
    ...(input.relay !== undefined ? { relay: booleanValue(input.relay, 'relay') } : {})
  }
}

/** tasks:followup-queue-update 入参（itemId + 正文） */
export function parsePendingFollowUpUpdate(itemId: unknown, content: unknown): { itemId: string; content: string } {
  return { itemId: parseId(itemId, 'itemId'), content: parsePendingFollowUpContent(content, '待发送内容') }
}

/** tasks:followup-queue-remove 入参（itemId 可省略 = 清空整条队列） */
export function parsePendingFollowUpRemove(itemId: unknown): { itemId?: string } {
  return itemId === undefined ? {} : { itemId: parseId(itemId, 'itemId') }
}

/** tasks:followup-send-now 入参（SendFollowUpNowInput）：content 与 itemId 二选一，
 *  不可同时提供、也不可同时为空 */
export function parseSendFollowUpNow(value: unknown): SendFollowUpNowInput {
  const input = record(value, '立即发送参数')
  assertKeys(input, ['content', 'itemId', 'relay', 'thinking', 'thinkingSource', 'thinkingReason', 'skipTriage', 'expected'], '立即发送参数')
  const hasContent = input.content !== undefined
  const hasItemId = input.itemId !== undefined
  if (hasContent === hasItemId) throw new Error('content 与 itemId 必须二选一')
  const thinking = optionalThinking(input.thinking, 'thinking')
  const thinkingSource = optionalThinkingSource(input.thinkingSource, 'thinkingSource')
  const thinkingReason = optionalString(input.thinkingReason, 'thinkingReason')?.slice(0, 120)
  return {
    ...(input.expected !== undefined ? { expected: parseRelayObservation(input.expected) } : {}),
    ...(hasContent ? { content: parsePendingFollowUpContent(input.content, '待发送内容') } : {}),
    ...(hasItemId ? { itemId: parseId(input.itemId, 'itemId') } : {}),
    ...(input.relay !== undefined ? { relay: booleanValue(input.relay, 'relay') } : {}),
    ...(thinking ? { thinking } : {}),
    ...(thinkingSource ? { thinkingSource } : {}),
    ...(thinkingReason ? { thinkingReason } : {}),
    ...(input.skipTriage !== undefined ? { skipTriage: booleanValue(input.skipTriage, 'skipTriage') } : {})
  }
}

function parseRelayTarget(value: unknown): import('../shared/relay-live').RelayTarget {
  const obj = record(value, '消息目标')
  assertKeys(obj, ['taskId', 'runId', 'requestSpanId'], '消息目标')
  return { taskId: parseId(obj.taskId), runId: obj.runId === null ? null : parseId(obj.runId),
    requestSpanId: obj.requestSpanId === null ? null : parseId(obj.requestSpanId) }
}

function parseRelayObservation(value: unknown) {
  const { requirementVersion, ...target } = record(value, '执行身份')
  if (typeof requirementVersion !== 'number' || !Number.isSafeInteger(requirementVersion) || requirementVersion < 1) throw new Error('需求版本无效')
  return { ...parseRelayTarget(target), requirementVersion }
}

export function parseRelayCommand(value: unknown): import('../shared/relay-live').RelayCommand {
  const { action, id, targets, content, referenceId, outcome, review, ...observation } = record(value, '施工控制')
  const base = { ...parseRelayObservation(observation), id: parseId(id) }
  if (base.id.length > 200) throw new Error('消息编号过长')
  if (action === 'guide') {
    if (referenceId !== undefined || outcome !== undefined || !Array.isArray(targets) || !targets.length || targets.length > 100) throw new Error('指导对象无效')
    const parsed = targets.map(parseRelayTarget)
    if (new Set(parsed.map(x => x.taskId)).size !== parsed.length) throw new Error('指导对象重复')
    const message = { ...base, action: 'guide' as const, targets: parsed, content: parsePendingFollowUpContent(content, '指导内容') }
    if (review === undefined) return message
    const context = record(review, '咨询来源')
    assertKeys(context, ['stageTaskId', 'planVersion', 'workVersion'], '咨询来源')
    const planVersion = context.planVersion
    if (typeof planVersion !== 'number' || !Number.isSafeInteger(planVersion) || planVersion < 1) throw new Error('计划版本无效')
    return { ...message, review: { stageTaskId: parseId(context.stageTaskId), planVersion,
      workVersion: context.workVersion === null ? null : parseId(context.workVersion) } }
  }
  if (review !== undefined || targets !== undefined || content !== undefined) throw new Error('控制参数无效')
  if (action === 'verify' && (outcome === 'confirmed' || outcome === 'not_executed')) return { ...base, action, referenceId: parseId(referenceId), outcome }
  if (outcome !== undefined) throw new Error('核实结果无效')
  if (action === 'withdraw') return { ...base, action, referenceId: parseId(referenceId) }
  if (referenceId === undefined && (action === 'pause' || action === 'resume' || action === 'end' || action === 'emergency')) return { ...base, action }
  throw new Error('施工控制操作无效')
}

const triageKinds = new Set(['task', 'followup', 'delegate', 'goal', 'handoff'] as const)

export function parseTriageAssess(value: unknown): import('../shared/triage').TriageAssessInput {
  const input = record(value, '分诊参数')
  assertKeys(input, ['requestId', 'prompt', 'handoff', 'agentId', 'workdir', 'currentThinking', 'kind'], '分诊参数')
  const kind = stringValue(input.kind, 'kind')!
  if (!triageKinds.has(kind as 'task')) throw new Error(`kind 无效: ${kind}`)
  const currentThinking = optionalThinking(input.currentThinking, 'currentThinking')
  return {
    ...(optionalString(input.requestId, 'requestId') ? { requestId: optionalString(input.requestId, 'requestId') } : {}),
    prompt: stringValue(input.prompt, 'prompt')!.slice(0, 20_000),
    ...(optionalString(input.handoff, 'handoff') ? { handoff: optionalString(input.handoff, 'handoff')!.slice(0, 4_000) } : {}),
    ...(optionalString(input.agentId, 'agentId') ? { agentId: optionalString(input.agentId, 'agentId') } : {}),
    ...(optionalString(input.workdir, 'workdir') ? { workdir: optionalString(input.workdir, 'workdir') } : {}),
    ...(currentThinking ? { currentThinking } : {}),
    kind: kind as import('../shared/triage').TriageAssessKind
  }
}

export { parsePermissionDecision, parsePermissionReply } from './permission-validation'

export function parseNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Error(`${label} 必须是非负整数`)
  return value
}

export function parseBackendId(value: unknown): string {
  const id = parseId(value, 'backendId')
  if (!backendIds.has(id)) throw new Error(`backendId 无效: ${id}`)
  return id
}

export function parseRuntimeSnapshotOpts(value: unknown): { force?: boolean } {
  if (value === undefined) return {}
  const input = record(value, 'runtime snapshot')
  assertKeys(input, ['force'], 'runtime snapshot')
  if (input.force !== undefined && typeof input.force !== 'boolean') throw new Error('force 必须是布尔值')
  return input.force === undefined ? {} : { force: input.force }
}

export function parseRuntimeInstallBackend(value: unknown): import('../shared/types').BackendId {
  return parseBackendId(value) as import('../shared/types').BackendId
}

export function parseAnalyticsRange(value: unknown): { since?: number; until?: number } {
  if (value === undefined) return {}
  const input = record(value, 'analytics range')
  assertKeys(input, ['since', 'until'], 'analytics range')
  const since = finiteNumber(input.since, 'since', false)
  const until = finiteNumber(input.until, 'until', false)
  if (since !== undefined && since < 0) throw new Error('since 必须是非负数')
  if (until !== undefined && until < 0) throw new Error('until 必须是非负数')
  if (since !== undefined && until !== undefined && since > until) throw new Error('since 不能晚于 until')
  return { ...(since !== undefined ? { since } : {}), ...(until !== undefined ? { until } : {}) }
}

export function parseNotification(value: unknown): { title: string; body: string } {
  const input = record(value, '通知参数')
  assertKeys(input, ['title', 'body'], '通知参数')
  return { title: stringValue(input.title, 'title')!, body: stringValue(input.body, 'body', false) ?? '' }
}

export function parseUserQuestionSubmit(value: unknown): import('../shared/user-question').UserQuestionSubmitInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('选项提交格式无效')
  const input = value as Record<string, unknown>
  const questionId = parseId(input.questionId, 'questionId')
  if (input.action !== 'submit' && input.action !== 'cancel') throw new Error('选项操作无效')
  if (input.answers !== undefined && (!Array.isArray(input.answers) || input.answers.length > 4)) throw new Error('答案格式无效')
  const answers = (input.answers as unknown[] | undefined)?.map((v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('答案格式无效')
    const answer = v as Record<string, unknown>
    if (!Array.isArray(answer.selected) || answer.selected.length > 8 || !answer.selected.every(x => typeof x === 'string' && x.length <= 200)) throw new Error('所选选项无效')
    if (answer.custom !== undefined && (typeof answer.custom !== 'string' || answer.custom.length > 2000)) throw new Error('自定义答案无效')
    return { selected: answer.selected as string[], ...(answer.custom !== undefined ? { custom: answer.custom as string } : {}) }
  })
  return { questionId, action: input.action, ...(answers !== undefined ? { answers } : {}) }
}

export function parseIssueTransfer(value: unknown): IssueTransferInput {
  const input = record(value, '转接参数')
  assertKeys(input, ['sourceTaskId', 'targetAgentId', 'previewRevision', 'instruction', 'summary', 'reason', 'thinking', 'thinkingSource', 'thinkingReason', 'skipTriage', 'startNow', 'stopRunning'], '转接参数')
  const sourceTaskId = parseId(input.sourceTaskId, 'sourceTaskId')
  const targetAgentId = parseId(input.targetAgentId, 'targetAgentId')
  const text = (key: string, max: number) => { const v = optionalRawString(input[key], key); if (v !== undefined && v.length > max) throw new Error(`${key} 超过长度上限`); return v }
  const instruction = text('instruction', 4000), summary = text('summary', 12000), reason = text('reason', 200), thinkingReason = text('thinkingReason', 120)
  const thinking = optionalThinking(input.thinking, 'thinking'), thinkingSource = optionalThinkingSource(input.thinkingSource, 'thinkingSource')
  const skipTriage = booleanValue(input.skipTriage, 'skipTriage', false), startNow = booleanValue(input.startNow, 'startNow', false), stopRunning = booleanValue(input.stopRunning, 'stopRunning', false)
  return { sourceTaskId, targetAgentId, ...(input.previewRevision !== undefined ? { previewRevision: text('previewRevision', 128) } : {}), instruction, summary, reason, thinking, thinkingSource, thinkingReason, skipTriage, startNow, stopRunning }
}

// ---- 家族临时备注（family-notes:* IPC）入参白名单 ----

export function parseFamilyNoteAdd(value: unknown): FamilyNoteAddInput {
  const input = record(value, '家族备注参数')
  assertKeys(input, ['familyId', 'content', 'locked'], '家族备注参数')
  const locked = booleanValue(input.locked, 'locked', false)
  // content 不在此处裁剪：存储层统一做 \r\n 归一/trim，并在空内容或超过 FAMILY_NOTE_MAX_CHARS 时
  // 返回结构化 invalid-input 拒写（绝不静默截断，与 agent 侧调用同一错误通道）
  return {
    familyId: stringValue(input.familyId, 'familyId')!,
    content: stringValue(input.content, 'content', false) ?? '',
    ...(locked !== undefined ? { locked } : {})
  }
}

export function parseFamilyNoteUpdate(value: unknown): FamilyNoteUpdateInput {
  const input = record(value, '家族备注更新')
  assertKeys(input, ['familyId', 'noteId', 'content'], '家族备注更新')
  return {
    familyId: stringValue(input.familyId, 'familyId')!,
    noteId: stringValue(input.noteId, 'noteId')!,
    content: stringValue(input.content, 'content', false) ?? ''
  }
}

export function parseFamilyNoteDelete(value: unknown): FamilyNoteDeleteInput {
  const input = record(value, '家族备注删除')
  assertKeys(input, ['familyId', 'noteId'], '家族备注删除')
  return {
    familyId: stringValue(input.familyId, 'familyId')!,
    noteId: stringValue(input.noteId, 'noteId')!
  }
}

export function parseFamilyNoteToggleLock(value: unknown): FamilyNoteToggleLockInput {
  const input = record(value, '家族备注锁定')
  assertKeys(input, ['familyId', 'noteId', 'locked'], '家族备注锁定')
  return {
    familyId: stringValue(input.familyId, 'familyId')!,
    noteId: stringValue(input.noteId, 'noteId')!,
    locked: booleanValue(input.locked, 'locked')!
  }
}

// ---- 上次打开的 Issue（issues:last-open-set）入参白名单 ----

const lastOpenIssueKinds = new Set<LastOpenIssueKind>(['task', 'meeting'])

function boundedLastOpenString(value: unknown, label: string, max: number, required: true): string
function boundedLastOpenString(value: unknown, label: string, max: number, required?: false): string | undefined
function boundedLastOpenString(value: unknown, label: string, max: number, required = false): string | undefined {
  const trimmed = stringValue(value, label, required)
  if (!trimmed) return undefined
  if (trimmed.length > max) throw new Error(`${label} 不能超过 ${max} 个字符`)
  return trimmed
}

export function parseLastOpenIssueInput(value: unknown): LastOpenIssueMutationInput {
  const input = record(value, '上次打开的 Issue 参数')
  // 删除单条分支：只允许 removeTargetId 一个字段，不接受其余记录字段（防止误删+upsert 歧义）
  if (input.removeTargetId !== undefined) {
    assertKeys(input, ['removeTargetId'], '上次打开的 Issue 删除参数')
    const removeTargetId = boundedLastOpenString(input.removeTargetId, 'removeTargetId', LAST_OPEN_ISSUE_MAX_ID_CHARS, true)
    if (!removeTargetId) throw new Error('removeTargetId 不能为空')
    return { removeTargetId }
  }
  assertKeys(input, ['targetId', 'kind', 'taskId', 'issueId', 'issueIdentifier', 'meetingId', 'title', 'workdir', 'openedAt'], '上次打开的 Issue 参数')
  const targetId = boundedLastOpenString(input.targetId, 'targetId', LAST_OPEN_ISSUE_MAX_ID_CHARS, true)
  if (typeof input.kind !== 'string' || !lastOpenIssueKinds.has(input.kind as LastOpenIssueKind)) {
    throw new Error(`kind 无效: ${String(input.kind)}`)
  }
  const kind = input.kind as LastOpenIssueKind
  const title = boundedLastOpenString(input.title, 'title', LAST_OPEN_ISSUE_MAX_TITLE_CHARS, true)
  const taskId = boundedLastOpenString(input.taskId, 'taskId', LAST_OPEN_ISSUE_MAX_ID_CHARS)
  const issueId = boundedLastOpenString(input.issueId, 'issueId', LAST_OPEN_ISSUE_MAX_ID_CHARS)
  const issueIdentifier = boundedLastOpenString(input.issueIdentifier, 'issueIdentifier', LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS)
  const meetingId = boundedLastOpenString(input.meetingId, 'meetingId', LAST_OPEN_ISSUE_MAX_ID_CHARS)
  if (kind === 'meeting') {
    if (!meetingId) throw new Error('meetingId 不能为空')
    if (targetId !== `meeting:${meetingId}`) throw new Error('会议 targetId 与 meetingId 不一致')
  } else if (targetId.startsWith('meeting:')) {
    throw new Error('task 类型的 targetId 不能使用 meeting: 前缀')
  }
  const workdir = boundedLastOpenString(input.workdir, 'workdir', LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS)
  const rawOpenedAt = finiteNumber(input.openedAt, 'openedAt', false)
  let openedAt: number | undefined
  if (rawOpenedAt !== undefined) {
    openedAt = Math.trunc(rawOpenedAt)
    if (openedAt <= 0) throw new Error('openedAt 必须是正数')
  }
  return {
    targetId,
    kind,
    ...(taskId ? { taskId } : {}),
    ...(issueId ? { issueId } : {}),
    ...(issueIdentifier ? { issueIdentifier } : {}),
    ...(meetingId ? { meetingId } : {}),
    title,
    ...(workdir ? { workdir } : {}),
    ...(openedAt !== undefined ? { openedAt } : {})
  }
}
