// 文件存储：userData/tasks.json（索引）+ userData/tasks/<id>/events.jsonl（日志流）
import fs from 'node:fs'
import path from 'node:path'
import { relayHold } from './relay-gate'
import { transferredWorkerIds } from './relay-safety'
import { deliveryVersion, normalizeDeliveryHandoff } from './delivery-handoff'
import { createHash, randomUUID } from 'node:crypto'
import {
  isBackgroundTaskKind,
  isMonitorEventLiveness,
  isTaskEventDurable,
  isTaskStatus,
  isThinkingLevel,
  isThinkingSource,
  type BackgroundTaskItem,
  type MonitorEventFileClue,
  type PendingFollowUp,
  type Task,
  type TaskBackgroundWait,
  type TaskEvent,
  type IntegrationInfo,
  type ExecutionOwner,
  type TaskStatus,
  type TaskGitOperation
} from '../shared/types'
import { normalizeRelayConclusion } from '../shared/family'
import { effectiveDelegateOwner, normalizeDispatchLedger, type DispatchLedger } from '../shared/dispatch-identity'
import { isTaskCouncilMeta } from '../shared/inner-council'
import { isTaskConsultMeta } from '../shared/consult'
import { isTaskBorrowMeta } from '../shared/borrow'
import { normalizeUserQuestionRequest } from '../shared/user-question'
import { executionRecordFromTask } from '../shared/taskflow'
import { isWorktreeLockedForDelete, worktreePathKey } from './git'
import { archiveChanges, normalizeRelayFields, persistRelayArchive, readRelayArchive, type RelayArchive } from './relay-archive'
import { EventCountCache, EventLog } from './event-log'
import { normalizePendingFollowUps } from './pending-follow-up'
import { normalizeFeedbackDelivery } from '../shared/feedback-delivery'
import { taskReportVersion } from './execution/feedback-journal'
import { DerivedTaskFiles, TaskIndexIO, derivedWorkOf, type DetachedGitDiffs } from './task-index-io'
import { atomicWriteJson, readJsonFile, withStorageTransaction, assertSynchronousAction, assertTransactionToken, processOwnerState, createExecutionOwner, isJsonObject, type SynchronousAction, type TransactionToken } from './persistence'

/** Version of the task index envelope, independent from per-task snapshots. */
export const TASK_INDEX_SCHEMA_VERSION = 1 as const

export interface TaskIndexDocument {
  schemaVersion: typeof TASK_INDEX_SCHEMA_VERSION
  tasks: Task[]
  deletedDedupeKeys?: string[]
  /** Terminal runs awaiting an idempotent Issue projection acknowledgement. */
  pendingIssueProjections?: Task[]
  pendingTaskSnapshots?: string[]
  pendingTaskDeletes?: string[]
  /** 仅内存：有引用但没有正文的 diff。落盘时由 TaskIndexIO 写回 gitDiffRef，不作为字段序列化。 */
  detachedGitDiffs?: DetachedGitDiffs
}

/** 派生文件重试与启动修复的合并窗口 */
const DERIVED_FLUSH_MS = 250
/** 纯事件追加只推进 eventCount，JSONL 才是权威，索引可以晚些合并落盘 */
const EVENT_FLUSH_MS = 5000

type LegacyTask = Partial<Task> & {
  mode?: string
  squad?: { integrationBranch?: string; integrationNote?: string }
}

/** Current on-disk Task shape. Unknown keys must not become implicit schema. */
const TASK_INDEX_FIELDS = [
  'id', 'title', 'prompt', 'workdir', 'backend', 'delegationTransport', 'agentId', 'thinking', 'thinkingSource', 'thinkingReason', 'skipTriage', 'trigger', 'issueId',
  'suppressIssue', 'runId', 'executionOwner', 'gitOperation', 'goalId', 'phaseIndex', 'parentTaskId', 'workerIndex', 'integration', 'status',
  'createdAt', 'startedAt', 'endedAt', 'result', 'error', 'failure', 'attempt', 'privateCwd',
  'roundsUsed', 'handoff', 'continuousRelay', 'relayPlans', 'relayProgress', 'relayMessages', 'relayActions', 'relayGuard', 'relayResources', 'relayControl', 'relayIntent', 'relayRechecked', 'relayMode', 'transfer', 'continuesFrom', 'familyId', 'relayConclusion', 'predictionRunModel', 'checkpointOrigin', 'forkedFromTaskId', 'forkedFromIssueId', 'forkFromSessionId', 'forkMode', 'parked', 'dispatchHold', 'manualStartConfirmedAt', 'backgroundRunning', 'backgroundWait', 'sessionId',
  'gitDiff', 'gitStat', 'gitSnapshot', 'usage', 'eventCount', 'unavailableReason', 'worktree', 'workVersion', 'dedupeKey',
  'deliveryHandoff', 'deliveryReview', 'deliveryTransferToTaskId', 'deliveryIntegrationNeedsReview', 'delegateSourceRunId', 'delegateOwnerRunId', 'delegateDeliveredAt', 'delegateRejections', 'requestSpanId', 'segmentId', 'dispatchId', 'dispatchLedger', 'feedbackDelivery', 'officeAgentId', 'meetingId', 'meetingTaskRole', 'council', 'consult', 'borrow', 'investigation', 'terminatedRunId', 'pendingQuestion', 'pendingFollowUps'
] as const

const MAX_BACKGROUND_WAIT_TASKS = 32

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function cleanSingleLineText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim()
}

function cleanBackgroundFilePath(raw: unknown, maxLen = 512): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, maxLen).trim()
  return cleaned || undefined
}

function cleanBackgroundTailPreview(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const cleaned = raw
    .replace(/\r\n|\r/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
    .replace(/[^\S\n]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 240)
    .trim()
  return cleaned || undefined
}

function normalizeBackgroundFileClue(raw: unknown): MonitorEventFileClue | undefined {
  if (!isJsonObject(raw)) return undefined
  const outputPath = cleanBackgroundFilePath(raw.outputPath, 512)
  if (!outputPath || typeof raw.exists !== 'boolean') return undefined
  const clue: MonitorEventFileClue = {
    outputPath,
    exists: raw.exists
  }
  if (isNonNegativeFinite(raw.bytes)) clue.bytes = raw.bytes
  if (isNonNegativeFinite(raw.mtimeMs)) clue.mtimeMs = raw.mtimeMs
  const tailPreview = cleanBackgroundTailPreview(raw.tailPreview)
  if (tailPreview) clue.tailPreview = tailPreview
  if (typeof raw.hasNewOutput === 'boolean') clue.hasNewOutput = raw.hasNewOutput
  return clue
}

/** 白名单清洗 Task.backgroundWait（含运行态与重启对账孤儿未知态投影）；非法或清空时返回 undefined */
export function normalizeTaskBackgroundWait(raw: unknown): TaskBackgroundWait | undefined {
  if (!isJsonObject(raw)) return undefined
  if (!isPositiveFinite(raw.since) || !isPositiveFinite(raw.lastActivityAt) || typeof raw.canCompleteNow !== 'boolean') {
    return undefined
  }
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) return undefined

  const phase = raw.phase === 'in-turn' || raw.phase === 'post-turn' || raw.phase === 'orphaned'
    ? raw.phase
    : undefined
  const progress = raw.progress === 'advancing' || raw.progress === 'quiet' || raw.progress === 'stalled'
    ? raw.progress
    : undefined
  const canCompleteNow = phase === 'in-turn' || phase === 'orphaned' ? false : raw.canCompleteNow

  const seenIds = new Set<string>()
  const cleaned: BackgroundTaskItem[] = []
  for (const entry of raw.tasks) {
    if (cleaned.length >= MAX_BACKGROUND_WAIT_TASKS) break
    if (!isJsonObject(entry)) continue
    const taskId = typeof entry.taskId === 'string'
      ? entry.taskId.replace(/[\u0000-\u001f\u007f]+/g, '').trim().slice(0, 160).trim()
      : ''
    const label = cleanSingleLineText(entry.label, 200)
    if (!taskId || !label || !isPositiveFinite(entry.startedAt) || !isPositiveFinite(entry.lastActivityAt)) continue
    if (seenIds.has(taskId)) continue
    seenIds.add(taskId)

    const item: BackgroundTaskItem = {
      taskId,
      label,
      startedAt: entry.startedAt,
      lastActivityAt: entry.lastActivityAt
    }
    if (isBackgroundTaskKind(entry.kind)) item.kind = entry.kind
    const toolName = cleanSingleLineText(entry.toolName, 80)
    if (toolName) item.toolName = toolName
    const command = cleanSingleLineText(entry.command, 240)
    if (command) item.command = command
    if (isNonNegativeFinite(entry.outputBytes)) item.outputBytes = entry.outputBytes
    if (typeof entry.cancellable === 'boolean') item.cancellable = entry.cancellable
    if (isMonitorEventLiveness(entry.liveness)) item.liveness = entry.liveness
    if (typeof entry.orphaned === 'boolean') item.orphaned = entry.orphaned
    const outputPath = cleanBackgroundFilePath(entry.outputPath, 512)
    if (outputPath) item.outputPath = outputPath
    const fileClue = normalizeBackgroundFileClue(entry.fileClue)
    if (fileClue) item.fileClue = fileClue
    cleaned.push(item)
  }

  if (cleaned.length === 0) return undefined
  return {
    since: raw.since,
    tasks: cleaned,
    lastActivityAt: raw.lastActivityAt,
    canCompleteNow,
    ...(phase ? { phase } : {}),
    ...(progress ? { progress } : {})
  }
}

/**
 * 就地最小读取 userDataDir/agents.json，得到「注册名册里登记过哪些 agent id」。
 * 不能 import ./agents（它直接 import electron），这里只按形状宽容解析（数组元素为
 * 带非空字符串 id 的对象）；文件缺失/损坏/形状不符一律返回空集——fail-closed：
 * 宁可让真实旧办公室单不被补写（收养降级为重新拉首回合），也不在无可信来源时误补写。
 */
function readTrustedOfficeAgentIds(userDataDir: string): ReadonlySet<string> {
  try {
    const raw: unknown = readJsonFile(path.join(userDataDir, 'agents.json'), undefined)
    const ids = new Set<string>()
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (isJsonObject(entry) && typeof entry.id === 'string' && entry.id.trim()) ids.add(entry.id.trim())
      }
    }
    return ids
  } catch {
    return new Set()
  }
}

/**
 * Migrate one index entry. `sourceVersion` is explicit: legacy fields are
 * only interpreted for version 0, so future schema additions do not grow an
 * implicit compatibility branch.
 */
export function migrateTaskRecord(raw: unknown, sourceVersion = 0, now = Date.now(), options: { recoverRunning?: boolean; trustedOfficeAgentIds?: ReadonlySet<string> } = {}): Task | null {
  if (!isJsonObject(raw)) return null
  const old = raw as LegacyTask
  const out: Record<string, unknown> = {}
  for (const field of TASK_INDEX_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(raw, field)) out[field] = raw[field]
  }
  if (typeof out.id !== 'string' || !out.id.trim()) return null

  // Fields introduced before the first explicit schema version.
  if (sourceVersion < TASK_INDEX_SCHEMA_VERSION) {
    delete out.mode
    const squad = isJsonObject(old.squad) ? old.squad : undefined
    if (squad) {
      const integration: IntegrationInfo = {}
      if (typeof squad.integrationBranch === 'string' && squad.integrationBranch) integration.branch = squad.integrationBranch
      if (typeof squad.integrationNote === 'string' && squad.integrationNote) integration.note = squad.integrationNote
      if (integration.branch || integration.note) out.integration = integration
    }
    // Always remove the legacy container, including malformed values. The
    // versioned shape must never retain an implicit compatibility field.
    delete out.squad
  } else {
    // These fields are not part of the versioned shape. Drop them even when a
    // hand-edited/current index still contains them, without interpreting
    // their values as another compatibility format.
    delete out.mode
    delete out.squad
  }

  // 历史版本在集成树无改动收尾时会误把独立集成分支标为 merged_to_base，加载时归一化回 integration_branch
  if (
    isJsonObject(out.integration)
    && out.integration.mode === 'merged_to_base'
    && typeof out.integration.branch === 'string'
    && /^agentdeck\/task-[^/]+$/.test(out.integration.branch)
  ) {
    out.integration = { ...out.integration, mode: 'integration_branch' }
  }

  // Older indexes may omit fields introduced after the initial schema.
  if (typeof out.eventCount !== 'number' || !Number.isFinite(out.eventCount) || out.eventCount < 0) out.eventCount = 0
  if (typeof out.workdir !== 'string') out.workdir = ''
  if (!String(out.workdir).trim() && !out.sessionId && !out.forkFromSessionId) out.privateCwd = true
  if (typeof out.backend !== 'string' || !out.backend) out.backend = 'zcode'
  if (out.delegationTransport !== 'mcp' && out.delegationTransport !== 'prompt') delete out.delegationTransport
  if (!isThinkingLevel(out.thinking)) delete out.thinking
  if (!isThinkingSource(out.thinkingSource)) delete out.thinkingSource
  if (typeof out.thinkingReason === 'string' && out.thinkingReason.trim()) out.thinkingReason = out.thinkingReason.trim().slice(0, 120)
  else delete out.thinkingReason
  if (out.skipTriage !== true) delete out.skipTriage
  if (!isTaskStatus(out.status)) out.status = 'queued'
  if (typeof out.manualStartConfirmedAt !== 'number' || !Number.isFinite(out.manualStartConfirmedAt) || out.manualStartConfirmedAt <= 0) delete out.manualStartConfirmedAt
  if (out.deliveryIntegrationNeedsReview !== true) delete out.deliveryIntegrationNeedsReview
  if (typeof out.deliveryTransferToTaskId !== 'string' || !out.deliveryTransferToTaskId.trim()) delete out.deliveryTransferToTaskId
  if (out.deliveryHandoff !== undefined) {
    const normalized = normalizeDeliveryHandoff(out.deliveryHandoff,
      isJsonObject(out.worktree) && typeof out.worktree.branch === 'string' && !!out.worktree.branch, now)
    out.deliveryHandoff = normalized.handoff
    if (normalized.ownerOverride) out.delegateOwnerRunId = normalized.ownerOverride
  }
  if (out.deliveryReview !== undefined) {
    const r = out.deliveryReview
    if (!isJsonObject(r) || (r.verdict !== 'pass' && r.verdict !== 'fail')
      || typeof r.childRunId !== 'string' || !r.childRunId || typeof r.reviewerRunId !== 'string' || !r.reviewerRunId
      || typeof r.at !== 'number' || !Number.isFinite(r.at) || r.at <= 0) delete out.deliveryReview
    else if (r.sources !== undefined && (!isJsonObject(r.sources) || Object.values(r.sources).some((sha) => typeof sha !== 'string'))) delete r.sources
  }
  if (typeof out.delegateSourceRunId !== 'string' || !out.delegateSourceRunId) delete out.delegateSourceRunId
  if (typeof out.delegateOwnerRunId === 'string' && out.delegateOwnerRunId.trim()) out.delegateOwnerRunId = out.delegateOwnerRunId.trim()
  else delete out.delegateOwnerRunId
  if (typeof out.delegateDeliveredAt !== 'number' || !Number.isFinite(out.delegateDeliveredAt) || out.delegateDeliveredAt <= 0
    || out.status === 'queued' || out.status === 'running') delete out.delegateDeliveredAt
  if (Array.isArray(out.delegateRejections)) {
    out.delegateRejections = out.delegateRejections.filter((entry): entry is { runId: string; reason: string; key?: string; deliveredAt?: number } =>
      isJsonObject(entry) && typeof entry.runId === 'string' && !!entry.runId && typeof entry.reason === 'string' && !!entry.reason)
      .map((entry) => ({ runId: entry.runId, reason: entry.reason,
        ...(typeof entry.key === 'string' && entry.key ? { key: entry.key } : {}),
        ...(typeof entry.deliveredAt === 'number' && Number.isFinite(entry.deliveredAt) && entry.deliveredAt > 0 ? { deliveredAt: entry.deliveredAt } : {}) }))
  } else delete out.delegateRejections
  if (out.council !== undefined && !isTaskCouncilMeta(out.council)) delete out.council
  if (out.consult !== undefined && !isTaskConsultMeta(out.consult)) delete out.consult
  if (out.borrow !== undefined && !isTaskBorrowMeta(out.borrow)) delete out.borrow
  if (out.investigation !== true) delete out.investigation

  // P-1 协作调度身份与派单账清洗：三个标识字段必须是非空字符串否则删除；
  // 派单账走 normalizeDispatchLedger 剔除非法跨度/记录，整体无效或版本未知时删字段而非丢弃任务。
  for (const field of ['requestSpanId', 'segmentId', 'dispatchId'] as const) {
    const value = out[field]
    if (typeof value === 'string' && value.trim()) out[field] = value.trim()
    else delete out[field]
  }
  if (Object.prototype.hasOwnProperty.call(out, 'dispatchLedger')) {
    const normalizedLedger = normalizeDispatchLedger(out.dispatchLedger)
    if (normalizedLedger) out.dispatchLedger = normalizedLedger
    else delete out.dispatchLedger
  }

  if (out.feedbackDelivery !== undefined) out.feedbackDelivery = normalizeFeedbackDelivery(out.feedbackDelivery)

  // 统一家族 ID：只保留合法非空字符串（trim 后仍非空、钳制 160 字符），无效一律删除，
  // 不让伪造/损坏值成为隐式 schema。
  if (typeof out.familyId === 'string' && out.familyId.trim()) out.familyId = out.familyId.trim().slice(0, 160)
  else delete out.familyId
  if (out.continuousRelay !== true) delete out.continuousRelay
  normalizeRelayFields(out)
  // 阶段接力显式收官声明：走 shared/family 的 normalizeRelayConclusion 校验，结构不合法整字段删除
  if (Object.prototype.hasOwnProperty.call(out, 'relayConclusion')) {
    const conclusion = normalizeRelayConclusion(out.relayConclusion)
    if (conclusion) out.relayConclusion = conclusion
    else delete out.relayConclusion
  }

  if (Object.prototype.hasOwnProperty.call(out, 'transfer')) {
    const value = out.transfer
    if (!isJsonObject(value) || !['fromTaskId', 'fromBackend', 'toBackend'].every((key) => typeof value[key] === 'string' && (value[key] as string).trim()) || typeof value.transferredAt !== 'number' || !Number.isFinite(value.transferredAt) || value.transferredAt <= 0) {
      delete out.transfer
    } else {
      const normalized: Record<string, unknown> = { fromTaskId: (value.fromTaskId as string).trim(), fromBackend: (value.fromBackend as string).trim(), toBackend: (value.toBackend as string).trim(), transferredAt: value.transferredAt }
      for (const key of ['fromAgentId', 'fromAgentName', 'toAgentId', 'toAgentName', 'reason']) {
        if (typeof value[key] === 'string' && (value[key] as string).trim()) normalized[key] = (value[key] as string).trim().slice(0, 200)
      }
      if (typeof value.userInstruction === 'string' && value.userInstruction.trim()) normalized.userInstruction = value.userInstruction
      out.transfer = normalized
    }
  }
  if (Object.prototype.hasOwnProperty.call(out, 'pendingQuestion')) {
    const question = out.pendingQuestion
    try {
      if (!isJsonObject(question)
        || typeof question.questionId !== 'string' || !question.questionId.trim()
        || (question.status !== 'pending' && question.status !== 'answered' && question.status !== 'cancelled')
        || typeof question.createdAt !== 'number' || !Number.isFinite(question.createdAt) || question.createdAt <= 0
        || (question.answeredAt !== undefined && (typeof question.answeredAt !== 'number' || !Number.isFinite(question.answeredAt) || question.answeredAt <= 0))
        || (question.answers !== undefined && !Array.isArray(question.answers))) throw new Error('Invalid pending question')
      normalizeUserQuestionRequest({ title: question.title, description: question.description, questions: question.questions })
    } catch {
      delete out.pendingQuestion
    }
  }
  // 待发送追问队列清洗：非法元素整条丢弃（必填三项：非空 id / 非空 content / 正有限
  // createdAt），可选字段（relay/updatedAt/lastError）只清洗自身不否决整条；按 id 去重
  if (Object.prototype.hasOwnProperty.call(out, 'pendingFollowUps')) {
    const queue = normalizePendingFollowUps(out.pendingFollowUps)
    if (queue) out.pendingFollowUps = queue
    else delete out.pendingFollowUps
  }

  // 办公室会话标记迁移（一次性）：officeAgentId 是本仓库新增字段，旧办公室单没有它。
  // 运行期判据只认该字段（键形可被用户冒用），所以这里给真正的旧办公室单补上。
  // 可信来源判定：旧判据「键形 office_<agentId> + 标题以「·办公室」结尾 + suppressIssue」
  // 的每一项都来自任务记录自身，全部是建单入口可自由填写的字段（requestId/idempotencyKey
  // 会成为 dedupeKey；sidecar 的 suppressIssue 不受白名单约束），照键形伪造即可全部满足。
  // 因此额外要求 agentId ∈ trustedOfficeAgentIds——TaskStore 构造时从 userDataDir/agents.json
  // 读出的注册名册。名册只由「用户在队伍设置里保存队伍」一条路径写入（saveAgents，仅本机
  // IPC；sidecar 没有 agents 端点），任何建单入口都写不到它：伪造单的 agentId 无法被洗进
  // 名册，只能冒用**已登记**的队长 id。为什么不选「同索引存在注册表创建痕迹」（另一张带
  // officeAgentId 的单）：要迁移的人群是前 officeAgentId 时代的旧单，那个年代的整份索引里
  // 不存在任何带该字段的记录，判据恒不成立——等于抛弃全部真实旧办公室单，恰是收养路径
  // 要防的回归。
  // 残留风险：① 冒用已登记 id 的伪造单仍能通过全部判据——名册只回答「这个 id 存在」，
  // 回答不了「这张单是注册表建的」；其后由收养侧的键位次序兜底（真实办公室单的 office:v2:
  // 键在 pickKey 里先于 legacyLookup 命中，伪造单只在真单不存在时才可能被收养）。② 名册
  // 随时间变化：该 id 尚未入册时伪造单被拒，用户保存队伍后重开索引会补写。③ 名册缺失/
  // 损坏按空集处理（fail-closed），真实旧单不被补写、收养降级为重新拉首回合。彻底关闭
  // 需要把「注册表建单」事实以建单入口无法伪造的方式写在记录上（即 officeAgentId 本身），
  // 迁移层只能做到来源收窄。
  if (out.officeAgentId === undefined) {
    const agentId = typeof out.agentId === 'string' ? out.agentId : ''
    const key = typeof out.dedupeKey === 'string' ? out.dedupeKey : ''
    const title = typeof out.title === 'string' ? out.title : ''
    const legacyOffice = agentId.length > 0 && key === `office_${agentId}` && title.endsWith('·办公室') && out.suppressIssue === true
      && (options.trustedOfficeAgentIds?.has(agentId) ?? false)
    if (legacyOffice) out.officeAgentId = agentId
  }

  // A running task cannot survive an application restart. This recovery is
  // deliberately idempotent: the persisted result is terminal on next load.
  if (out.status === 'running' && options.recoverRunning !== false) {
    const hadLegacySquad = sourceVersion < TASK_INDEX_SCHEMA_VERSION && isJsonObject(old.squad)
    out.status = 'failed'
    if (typeof out.error !== 'string' || !out.error) {
      out.error = hadLegacySquad ? '旧版协同任务在升级后中断，请重新运行' : '应用重启导致任务中断，请重新运行'
    }
    if (typeof out.endedAt !== 'number' || !Number.isFinite(out.endedAt)) out.endedAt = now
  }

  if (Object.prototype.hasOwnProperty.call(out, 'backgroundWait')) {
    const normalizedWait = normalizeTaskBackgroundWait(out.backgroundWait)
    if (normalizedWait && (out.status === 'running' || normalizedWait.phase === 'orphaned')) {
      out.backgroundWait = normalizedWait
    } else {
      delete out.backgroundWait
    }
  }

  // Rebuild in a deterministic key order so the first migration and every
  // subsequent load produce byte-identical JSON.
  const canonical: Record<string, unknown> = {}
  for (const field of TASK_INDEX_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(out, field)) canonical[field] = out[field]
  }
  return canonical as unknown as Task
}

/**
 * Parse both the pre-versioned array and the current envelope. The returned
 * document always uses the current shape; callers can compare it with the
 * source to decide whether an atomic rewrite is needed.
 */
export function migrateTaskIndex(raw: unknown, now = Date.now(), options: { recoverRunning?: boolean; trustedOfficeAgentIds?: ReadonlySet<string> } = {}): TaskIndexDocument {
  let sourceVersion = 0
  let entries: unknown[] = []
  if (Array.isArray(raw)) {
    entries = raw
  } else if (isJsonObject(raw)) {
    if (!Array.isArray(raw.tasks)) throw new Error('Invalid task index: expected tasks array')
    if (!Object.prototype.hasOwnProperty.call(raw, 'schemaVersion')) {
      throw new Error('Invalid task index: missing schema version')
    }
    const value = raw.schemaVersion
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new Error('Invalid task index schema version')
    }
    sourceVersion = value
    entries = raw.tasks
  } else {
    throw new Error('Invalid task index: expected array or versioned document')
  }
  if (sourceVersion > TASK_INDEX_SCHEMA_VERSION) {
    throw new Error(`Unsupported task index schema version: ${sourceVersion}`)
  }
  return {
    schemaVersion: TASK_INDEX_SCHEMA_VERSION,
    ...(isJsonObject(raw) && Array.isArray(raw.deletedDedupeKeys) ? { deletedDedupeKeys: raw.deletedDedupeKeys.filter((key): key is string => typeof key === 'string') } : {}),
    ...(isJsonObject(raw) && Array.isArray(raw.pendingIssueProjections) ? { pendingIssueProjections: raw.pendingIssueProjections.map((entry) => migrateTaskRecord(entry, sourceVersion, now, { recoverRunning: false, trustedOfficeAgentIds: options.trustedOfficeAgentIds })).filter((task): task is Task => task !== null) } : {}),
    ...(isJsonObject(raw) && Array.isArray(raw.pendingTaskSnapshots) ? { pendingTaskSnapshots: raw.pendingTaskSnapshots.filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(id)) } : {}),
    ...(isJsonObject(raw) && Array.isArray(raw.pendingTaskDeletes) ? { pendingTaskDeletes: raw.pendingTaskDeletes.filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(id)) } : {}),
    tasks: entries
      .map((entry) => migrateTaskRecord(entry, sourceVersion, now, options))
      .filter((task): task is Task => task !== null)
  }
}

/** TaskStore 与 IssueStore 共用的索引读取口。索引不存在时没有 document。 */
export function readTaskIndex(io: TaskIndexIO, loadDiffs: boolean, trustedOfficeAgentIds?: ReadonlySet<string>): { identity?: string; document?: TaskIndexDocument } {
  const { raw, detached, identity } = io.read(loadDiffs)
  if (raw === undefined) return { identity }
  const document = migrateTaskIndex(raw, Date.now(), { recoverRunning: false, trustedOfficeAgentIds })
  if (detached.size) document.detachedGitDiffs = detached
  return { identity, document }
}

export type TaskCreateRecord = Pick<Task, 'title' | 'prompt' | 'workdir' | 'backend'> & Partial<Pick<Task,
  'parentTaskId' | 'workerIndex' | 'integration' | 'agentId' | 'thinking' | 'thinkingSource' | 'thinkingReason' | 'skipTriage' | 'handoff' | 'continuousRelay' | 'relayMode' | 'transfer' | 'continuesFrom' | 'forkedFromTaskId' | 'forkedFromIssueId' | 'forkFromSessionId' | 'forkMode' | 'parked' |
  'backgroundRunning' | 'suppressIssue' | 'trigger' | 'issueId' | 'goalId' | 'phaseIndex' |
  'unavailableReason' | 'worktree' | 'workVersion' | 'dedupeKey' | 'delegateSourceRunId' | 'dispatchHold' | 'officeAgentId' |
  'requestSpanId' | 'segmentId' | 'dispatchId' | 'dispatchLedger' |
  'meetingId' | 'meetingTaskRole' | 'council' | 'consult' | 'borrow' | 'investigation' | 'familyId' | 'relayConclusion'>>

export type DispatchLedgerMutator = (current: DispatchLedger | undefined, task: Task) => DispatchLedger | undefined

export interface DispatchLedgerMutationResult {
  ok: boolean
  changed: boolean
  task?: Task
  ledger?: DispatchLedger
  error?: string
}

export interface TaskExpectation {
  status?: TaskStatus | readonly TaskStatus[]
  runId?: string
  /** 子单当前有效 owner 条件匹配：undefined = 不检查；非 undefined 时匹配 effectiveDelegateOwner(task)（缺省等价于 delegateSourceRunId） */
  delegateOwnerRunId?: string
  executionOwner?: ExecutionOwner
  parked?: boolean
  dispatchHold?: boolean
  attempt?: number
  phaseIndex?: number
  startedAt?: number
  endedAt?: number
  gitOperationToken?: string
  deliveryTransferToTaskId?: string
  deliveryVersion?: string
  reportVersionDigest?: string
  workdir?: string
  workVersion?: string
}

export interface GitOperationClaim extends TaskGitOperation { taskIds: string[] }

export function sameExecutionOwner(a: ExecutionOwner | undefined, b: ExecutionOwner | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (!isJsonObject(a) || !isJsonObject(b) || typeof a.pid !== 'number' || a.pid <= 0 || typeof a.instance !== 'string' || !a.instance || typeof a.token !== 'string' || !a.token) return false
  return a.pid === b.pid && a.instance === b.instance && a.token === b.token
}

function matchesTask(task: Task, expected: TaskExpectation): boolean {
  for (const key of Object.keys(expected) as Array<keyof TaskExpectation>) {
    if (key === 'status') {
      const statuses = expected.status
      if (Array.isArray(statuses) ? !statuses.includes(task.status) : task.status !== statuses) return false
    } else if (key === 'delegateOwnerRunId') {
      if (expected.delegateOwnerRunId === undefined) continue
      if (effectiveDelegateOwner(task) !== expected.delegateOwnerRunId) return false
    } else if (key === 'deliveryVersion') {
      if (expected.deliveryVersion !== undefined && deliveryVersion(task) !== expected.deliveryVersion) return false
    } else if (key === 'reportVersionDigest') {
      if (expected.reportVersionDigest !== undefined && taskReportVersion(task) !== expected.reportVersionDigest) return false
    } else if (key === 'executionOwner') {
      if (!sameExecutionOwner(task.executionOwner, expected.executionOwner)) return false
    } else if (key === 'gitOperationToken') {
      if (task.gitOperation?.token !== expected.gitOperationToken) return false
    } else if (task[key] !== expected[key]) return false
  }
  return true
}

export interface TaskTransaction {
  relayArchive?(id: string): RelayArchive | undefined
  get(id: string): Task | undefined
  list(): Task[]
  create(input: TaskCreateRecord): Task
  update(id: string, patch: Partial<Task>, expected?: TaskExpectation): Task | undefined
  delete(id: string, expected?: TaskExpectation): boolean
  appendEvent(id: string, event: Omit<TaskEvent, 'seq'>, expected?: TaskExpectation): TaskEvent | null
  appendEvents(id: string, events: readonly Omit<TaskEvent, 'seq'>[], expected?: TaskExpectation): TaskEvent[]
}

export class TaskStore {
  private readonly dir: string
  private readonly userDataDir: string
  /** 办公室旧单迁移的可信来源（userDataDir/agents.json 注册名册），构造时读取一次 */
  private readonly trustedOfficeAgentIds: ReadonlySet<string>
  private logs = new Map<string, EventLog>()
  private readonly eventCounts = new EventCountCache()
  private readonly derived = new DerivedTaskFiles((id) => this.taskDir(id))
  private pendingGitReleases = new Map<string, GitOperationClaim>()
  private indexTimer: NodeJS.Timeout | undefined
  private indexTimerDueAt = 0
  private indexDirty = false
  /** 磁盘索引里登记的派生待办。做完后不单独重写索引，随下一次写入或显式 flush 清掉；
   *  期间被重启或其他进程读到，只会重复生成同样的快照或删除已不存在的目录。 */
  private durableWork = ''
  /** 显式 flush 失败后，后台重试也要把回执写完 */
  private retryAcknowledgement = false
  private flushRetryDelayMs = DERIVED_FLUSH_MS
  private readonly indexIO: TaskIndexIO
  private restartInterrupted: Task[] = []
  /** 水合缓存（框架层读路径）：内存权威文档 + 磁盘身份失效。索引经原子写发布
   *  （tmp+rename，inode 必变），另一进程（sidecar）落盘即改身份、下次读自然重载；
   *  本进程写入在 saveIndex 内同步换新身份。事务走 readDocumentForWrite 的私有
   *  副本，半途抛错不污染缓存——与此前「每次全量重读即回滚」语义等价。 */
  private cachedDocument: TaskIndexDocument | undefined
  private cachedIndexIdentity: string | undefined
  private cachedById = new Map<string, Task>()

  constructor(userDataDir: string, options: { recoverRunning?: boolean } = {}) {
    this.userDataDir = userDataDir
    this.dir = path.join(userDataDir, 'tasks')
    this.indexIO = new TaskIndexIO(this.dir)
    this.trustedOfficeAgentIds = readTrustedOfficeAgentIds(userDataDir)
    const document = this.readDocument()
    this.recoverPendingEventBatches(document.tasks)
    // 启动时发现上次退出没收尾的计数或派生文件，尽快修复，不等事件合并窗口
    if (this.indexDirty || derivedWorkOf(document)) this.scheduleFlush()
    if (options.recoverRunning === true) this.restartInterrupted = this.recoverDeadRuns('failed')
  }

  private taskDir(id: string) {
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(id)) throw new Error('Invalid task id')
    return path.join(this.dir, id)
  }

  backendCwd(task: Task, requiresSameCwd = false): string {
    if (task.workdir?.trim()) return task.workdir.trim()
    if (requiresSameCwd && !task.privateCwd && (task.sessionId || task.forkFromSessionId)) return process.cwd()
    const parent = path.resolve(this.taskDir(task.id))
    const cwd = path.join(parent, 'cwd')
    for (const dir of [parent, cwd]) {
      if (dir === cwd) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      const info = fs.lstatSync(dir)
      if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid())) {
        throw new Error(`Invalid task directory: ${dir}`)
      }
    }
    return cwd
  }

  private eventFile(id: string) { return path.join(this.taskDir(id), 'events.jsonl') }

  /** JSONL is authoritative for events, including an append followed by process
   *  exit before the delayed index/snapshot flush could run. */
  private reconcileCount(task: Task) {
    const count = this.eventCounts.count(this.eventFile(task.id), () => this.eventLog(task.id))
    if (task.eventCount !== count) this.noteCount(task, count)
  }

  private noteCount(task: Task, count: number) {
    task.eventCount = count
    this.derived.snapshots.add(task.id)
    this.indexDirty = true
    this.scheduleFlush(EVENT_FLUSH_MS)
  }

  private eventLog(id: string) {
    let log = this.logs.get(id)
    if (log) {
      this.logs.delete(id)
      this.logs.set(id, log)
      return log
    }
    if (this.logs.size >= 32) {
      for (const candidate of this.logs.keys()) {
        if (!this.derived.snapshots.has(candidate)) {
          this.logs.delete(candidate)
          break
        }
      }
    }
    log = new EventLog(this.eventFile(id))
    this.logs.set(id, log)
    return log
  }

  private pendingEventFile(id: string, turnId: string) {
    const name = createHash('sha256').update(turnId).digest('hex')
    return path.join(this.taskDir(id), 'pending-events', `${name}.json`)
  }

  stagePendingEvents(id: string, turnId: string, runId: string, events: readonly Omit<TaskEvent, 'seq'>[], expected: TaskExpectation, openedAt = Date.now()): boolean {
    const durable = events.filter(isTaskEventDurable)
    if (!durable.length) return true
    return withStorageTransaction(this.userDataDir, () => {
      this.readDocument(false)
      const task = this.cachedById.get(id)
      if (!task || !matchesTask(task, expected)) return false
      atomicWriteJson(this.pendingEventFile(id, turnId), { version: 1, taskId: id, runId, turnId, openedAt, events: durable }, { compact: true })
      return true
    })
  }

  clearPendingEvents(id: string, turnId: string): void {
    try { fs.unlinkSync(this.pendingEventFile(id, turnId)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }

  private recoverPendingEventBatches(tasks: readonly Task[]): void {
    for (const task of tasks) {
      const directory = path.join(this.taskDir(task.id), 'pending-events')
      let files: string[]
      try { files = fs.readdirSync(directory).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[TaskStore] Pending event directory unreadable', task.id, error)
        continue
      }
      const batches: Array<{ file: string; turnId: string; openedAt: number; events: Array<Omit<TaskEvent, 'seq'>> }> = []
      let invalid = false
      for (const file of files) {
        try {
          const pending: unknown = readJsonFile(path.join(directory, file), undefined)
          if (!isJsonObject(pending) || pending.version !== 1 || pending.taskId !== task.id || typeof pending.runId !== 'string'
            || !pending.runId || typeof pending.turnId !== 'string' || !pending.turnId
            || createHash('sha256').update(pending.turnId).digest('hex') + '.json' !== file
            || (pending.openedAt !== undefined && (!Number.isFinite(pending.openedAt) || Number(pending.openedAt) < 0))
            || !Array.isArray(pending.events) || !pending.events.length || !pending.events.every((event) => isJsonObject(event)
              && !('seq' in event) && ((typeof event.id === 'string' && !!event.id) || (typeof event.eventId === 'string' && !!event.eventId))
              && Number.isFinite(event.ts) && typeof event.kind === 'string' && !!event.kind
              && isTaskEventDurable(event as Omit<TaskEvent, 'seq'>))) throw new Error('Invalid pending event batch')
          const events = pending.events as Array<Omit<TaskEvent, 'seq'>>
          batches.push({ file, turnId: pending.turnId, openedAt: typeof pending.openedAt === 'number' ? pending.openedAt : events[0].ts, events })
        } catch (error) {
          console.error('[TaskStore] Pending event replay failed', task.id, file, error)
          invalid = true
        }
      }
      if (invalid) continue
      batches.sort((left, right) => left.openedAt - right.openedAt || left.file.localeCompare(right.file))
      for (const batch of batches) {
        try {
          const committed = this.appendEvents(task.id, batch.events)
          if (committed.length !== batch.events.length) throw new Error('Pending event replay incomplete')
          this.clearPendingEvents(task.id, batch.turnId)
        } catch (error) {
          console.error('[TaskStore] Pending event replay failed', task.id, batch.file, error)
          break
        }
      }
    }
  }

  private readDocument(deriveCounts: boolean | string = true): TaskIndexDocument {
    const identity = this.indexIO.identity()
    if (this.cachedDocument && identity !== undefined && identity === this.cachedIndexIdentity) {
      // 缓存文档在装载时已派生 eventCount，本进程内由 append/truncate 增量维护；
      // 他进程的计数漂移随其索引落盘改身份，下次读全量重载时修正。
      // 单任务读（get）保留逐任务对账：外部进程可能只追加了 JSONL 而索引尚在延迟写，
      // 一次 stat 的代价换回单任务新鲜度；全量 sweep 只留给真正的重载路径。
      if (typeof deriveCounts === 'string') {
        const task = this.cachedById.get(deriveCounts)
        if (task) this.reconcileCount(task)
      }
      return this.cachedDocument
    }
    const loaded = readTaskIndex(this.indexIO, true, this.trustedOfficeAgentIds)
    const document: TaskIndexDocument = loaded.document ?? { schemaVersion: TASK_INDEX_SCHEMA_VERSION, tasks: [] }
    for (const task of document.tasks) {
      // 本进程尚未落盘的计数不能被对端的旧索引盖掉，已打开的日志一并对账
      if (deriveCounts !== true && task.id !== deriveCounts && !this.derived.snapshots.has(task.id) && !this.logs.has(task.id)) continue
      this.reconcileCount(task)
    }
    this.cachedDocument = document
    this.cachedById = new Map(document.tasks.map((task) => [task.id, task]))
    this.cachedIndexIdentity = loaded.identity
    this.eventCounts.retain(new Set(document.tasks.map((task) => this.eventFile(task.id))))
    this.durableWork = derivedWorkOf(document)
    return document
  }

  /** 变更路径专用：缓存命中返回浅工作副本，单条任务按需写时拷贝（COW）——事务在中途抛错时
   *  丢弃的是副本，缓存与磁盘保持一致（等价于此前全量深拷贝的回滚语义）。 */
  private copyDocumentShallow(base: TaskIndexDocument): TaskIndexDocument {
    return {
      schemaVersion: base.schemaVersion,
      tasks: base.tasks.slice(),
      ...(base.deletedDedupeKeys ? { deletedDedupeKeys: base.deletedDedupeKeys.slice() } : {}),
      ...(base.pendingIssueProjections ? { pendingIssueProjections: base.pendingIssueProjections.slice() } : {}),
      ...(base.pendingTaskSnapshots ? { pendingTaskSnapshots: base.pendingTaskSnapshots.slice() } : {}),
      ...(base.pendingTaskDeletes ? { pendingTaskDeletes: base.pendingTaskDeletes.slice() } : {}),
      ...(base.detachedGitDiffs ? { detachedGitDiffs: new Map(base.detachedGitDiffs) } : {})
    }
  }

  private saveIndex(document: TaskIndexDocument) {
    document.tasks.sort((a, b) => b.createdAt - a.createdAt)
    this.indexIO.write(document)
    this.cachedDocument = document
    this.cachedById = new Map(document.tasks.map((task) => [task.id, task]))
    this.cachedIndexIdentity = this.indexIO.identity()
    this.durableWork = derivedWorkOf(document)
    this.indexDirty = false
  }

  /** 已排的定时器更早就沿用，更晚则提前，避免重试被事件合并窗口拖住 */
  private scheduleFlush(delayMs = DERIVED_FLUSH_MS) {
    const dueAt = performance.now() + delayMs
    if (this.indexTimer) {
      if (this.indexTimerDueAt <= dueAt) return
      clearTimeout(this.indexTimer)
    }
    this.indexTimerDueAt = dueAt
    this.indexTimer = setTimeout(() => {
      this.indexTimer = undefined
      try {
        this.flushPending(this.retryAcknowledgement)
      } catch (error) {
        console.error('[TaskStore] Background flush failed; pending writes retained', error)
      }
    }, delayMs)
    this.indexTimer.unref()
  }

  /** Every mutation starts with committed state; the view expires on return. */
  transaction<T>(action: SynchronousAction<T, TaskTransaction>): T {
    return this.transactionWithCountScope(action, true)
  }

  private transactionWithCountScope<T>(action: SynchronousAction<T, TaskTransaction>, deriveCounts: boolean | string): T {
    assertSynchronousAction(action)
    const work = ((token: TransactionToken) => {
      const document = this.copyDocumentShallow(this.readDocument(deriveCounts))
      const tasks = new Map(document.tasks.map((task) => [task.id, task]))
      const cloned = new Set<string>()
      const mutableTask = (id: string): Task | undefined => {
        const existing = tasks.get(id)
        if (!existing) return undefined
        if (cloned.has(id)) return existing
        const copy = structuredClone(existing)
        tasks.set(id, copy)
        cloned.add(id)
        return copy
      }
      const touched = new Set<string>()
      const removed = new Set<string>()
      const deletedKeys = new Set(document.deletedDedupeKeys ?? [])
      const projectionKey = (task: Task) => JSON.stringify([task.id, executionRecordFromTask(task).id])
      const projections = new Map((document.pendingIssueProjections ?? []).map((task) => [projectionKey(task), task]))
      let changed = false
      const active = () => assertTransactionToken(token)
      const view: TaskTransaction = {
        relayArchive: (id) => {
          active()
          return readRelayArchive(tasks.get(id), tasks, (key, after, limit) => this.eventLog(key).read(after, limit),
            key => path.join(this.taskDir(key), 'relay.json'))
        },
        get: (id) => { active(); return tasks.get(id) },
        list: () => { active(); return [...tasks.values()].sort((a, b) => b.createdAt - a.createdAt) },
        create: (input) => {
          active()
          if (input.dedupeKey) {
            const existing = [...tasks.values()].find((task) => task.dedupeKey === input.dedupeKey)
            if (existing) return existing
            if (deletedKeys.has(input.dedupeKey)) throw new Error('Task request was explicitly deleted')
          }
          const task: Task = {
            id: 't_' + Date.now().toString(36) + '_' + randomUUID().replace(/-/g, '').slice(0, 12),
            title: input.title, prompt: input.prompt, workdir: input.workdir, backend: input.backend,
            ...(!input.workdir?.trim() ? { privateCwd: true } : {}),
            status: 'queued', createdAt: Date.now(), eventCount: 0
          }
          const fields = ['parentTaskId', 'workerIndex', 'integration', 'agentId', 'thinking', 'thinkingSource', 'thinkingReason', 'skipTriage', 'handoff', 'continuousRelay', 'relayMode', 'transfer', 'continuesFrom', 'familyId', 'relayConclusion', 'forkedFromTaskId', 'forkedFromIssueId', 'forkFromSessionId', 'forkMode', 'parked',
            'backgroundRunning', 'suppressIssue', 'trigger', 'issueId', 'goalId', 'phaseIndex',
            'unavailableReason', 'worktree', 'workVersion', 'dedupeKey', 'delegateSourceRunId', 'dispatchHold',
            'requestSpanId', 'segmentId', 'dispatchId', 'dispatchLedger',
            'officeAgentId', 'meetingId', 'meetingTaskRole', 'council', 'consult', 'borrow', 'investigation'] as const
          for (const field of fields) {
            const value = input[field]
            if (value || typeof value === 'number') Object.assign(task, { [field]: value })
          }
          tasks.set(task.id, task)
          cloned.add(task.id)
          touched.add(task.id)
          changed = true
          return task
        },
        update: (id, patch, expected = {}) => {
          active()
          const current = tasks.get(id)
          if (!current || !matchesTask(current, expected)) return undefined
          if (patch.id !== undefined && patch.id !== id) throw new Error('Task identity is immutable')
          const contentFields: Array<keyof Task> = ['title', 'prompt', 'workdir', 'backend', 'agentId', 'handoff']
          const contentChanged = contentFields.some((field) => Object.prototype.hasOwnProperty.call(patch, field) && patch[field] !== current[field])
          if (contentChanged && !Object.prototype.hasOwnProperty.call(patch, 'workVersion')) {
            const currentVer = Number.parseInt(current.workVersion ?? '0', 10)
            patch = { ...patch, workVersion: Number.isFinite(currentVer) ? String(currentVer + 1) : '1' }
          }
          if (current.gitOperation !== undefined) {
            const ownsOperation = typeof expected.gitOperationToken === 'string' && expected.gitOperationToken === current.gitOperation?.token
            const has = (key: keyof Task) => Object.prototype.hasOwnProperty.call(patch, key)
            if (has('gitOperation') && !ownsOperation) return undefined
            if (contentChanged && !ownsOperation) return undefined
            if ((has('workdir') || has('worktree')) && !ownsOperation) return undefined
            if (['runId', 'attempt', 'startedAt', 'phaseIndex', 'workVersion'].some((key) => has(key as keyof Task) && patch[key as keyof Task] !== current[key as keyof Task])) return undefined
            if (has('executionOwner') && !sameExecutionOwner(current.executionOwner, patch.executionOwner)) return undefined
            if (has('status') && patch.status !== current.status
              && !(current.status === 'running' && (patch.status === 'cancelled' || patch.status === 'failed'))) return undefined
          }
          // 全库不变式：建单门禁（dispatchHold）只在建单时落一次（create 路径），此后任何
          // 更新都不得把 queued+dispatchHold 组合「生产」出来——重跑/移动类补丁漏清门禁
          // 造出的正是调度器永不可见、手动入口也领不动的僵尸。更新可以从该组合原样穿过
          //（不触碰门禁的补丁），合成结果新出现该组合一律落空拒绝（与 updateIf 落空同规）。
          const hasKey = (key: keyof Task) => Object.prototype.hasOwnProperty.call(patch, key)
          const nextStatus = hasKey('status') ? patch.status : current.status
          const nextHold = hasKey('dispatchHold') ? patch.dispatchHold : current.dispatchHold
          if (nextStatus === 'queued' && nextHold === true && !(current.status === 'queued' && current.dispatchHold === true)) return undefined
          if (Object.prototype.hasOwnProperty.call(patch, 'feedbackDelivery')) patch = { ...patch, feedbackDelivery: normalizeFeedbackDelivery(patch.feedbackDelivery) }
          const patchKeys = Object.keys(patch) as Array<keyof Task>
          const isDispatchMetaOnlyPatch = patchKeys.length > 0 && patchKeys.every((key) => key === 'dispatchLedger' || key === 'feedbackDelivery' || key === 'delegateDeliveredAt' || key === 'delegateOwnerRunId' || key === 'deliveryHandoff' || key === 'deliveryReview' || key === 'deliveryTransferToTaskId' || key === 'deliveryIntegrationNeedsReview')
          const task = mutableTask(id)!
          Object.assign(task, patch)
          if (hasKey('gitDiff')) document.detachedGitDiffs?.delete(id)
          if (!isDispatchMetaOnlyPatch && ['done', 'failed', 'cancelled'].includes(task.status)) {
            // 投影只用运行身份、报告与用量，不存 diff 副本
            const { gitDiff: _unused, ...projection } = task
            projections.set(projectionKey(task), structuredClone(projection))
          }
          touched.add(id)
          changed = true
          return task
        },
        delete: (id, expected = {}) => {
          active()
          const task = tasks.get(id)
          if (!task || !matchesTask(task, expected)) return false
          if (task.gitOperation !== undefined) return false
          if (task.dedupeKey) deletedKeys.add(task.dedupeKey)
          tasks.delete(id)
          document.detachedGitDiffs?.delete(id)
          cloned.delete(id)
          touched.delete(id)
          removed.add(id)
          changed = true
          return true
        },
        appendEvent: (id, event, expected = {}) => {
          active()
          const current = tasks.get(id)
          if (!current || !matchesTask(current, expected)) return null
          const log = this.eventLog(id)
          const full = log.append(event)
          if (full && isTaskEventDurable(full)) {
            const task = mutableTask(id)!
            this.noteCount(task, log.count())
          }
          return full
        },
        appendEvents: (id, events, expected = {}) => {
          active()
          const current = tasks.get(id)
          if (!current || !matchesTask(current, expected) || events.length === 0) return []
          const log = this.eventLog(id)
          const full = log.appendBatch(events)
          if (full.some(isTaskEventDurable)) {
            const task = mutableTask(id)!
            this.noteCount(task, log.count())
          }
          return full
        }
      }
      const result = action(view)
      if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('Task transactions must be synchronous')
      if (changed) {
        const snapshots = archiveChanges(tasks, touched, mutableTask, id => path.join(this.taskDir(id), 'relay.json'),
          (id, after, limit) => this.eventLog(id).read(after, limit))
        document.tasks = [...tasks.values()]
        if (deletedKeys.size) document.deletedDedupeKeys = [...deletedKeys]
        for (const [key, task] of projections) if (!tasks.has(task.id)) projections.delete(key)
        if (projections.size) document.pendingIssueProjections = [...projections.values()]
        else delete document.pendingIssueProjections
        // 与本次改动无关的旧待办先做完，不再写进新索引。否则两个进程交替写入时，
        // 待办会不断累积，每次都要重写越来越多的快照。失败的照旧留在队列里。
        this.derived.adopt(document)
        try { this.derived.run(document, (id) => touched.has(id) || cloned.has(id) || removed.has(id)) }
        catch { /* 提交后会再试一次，并在那里上报和安排重试 */ }
        for (const id of touched) this.derived.snapshots.add(id)
        for (const id of removed) {
          this.logs.delete(id)
          this.eventCounts.forget(this.eventFile(id))
          this.derived.snapshots.delete(id)
          this.derived.deletes.add(id)
        }
        // Commit derived-file work with the authoritative mutation so a crash
        // cannot lose a failed snapshot write or directory deletion.
        this.derived.stamp(document)
        this.saveIndex(document)
        for (const [file, archive] of snapshots) persistRelayArchive(file, archive)
        // Snapshots are derived data. A failed snapshot cannot roll back an
        // already committed index, but remains queued for explicit/background retry.
        try { this.derived.run(document) }
        catch (error) { console.error('[TaskStore] Snapshot flush pending', error); this.scheduleFlush() }
      } else if (this.cachedDocument && cloned.size > 0) {
        // 纯事件追加不落索引（延迟到后台 flush）：磁盘 tasks.json 落后于 JSONL 权威时，
        // 缓存必须立即吸收计数真值——旧行为靠每次全量重读+派生自动修复，缓存化后此为唯一通道。
        for (const id of cloned) {
          const task = tasks.get(id)
          const cached = this.cachedById.get(id)
          if (task && cached && cached.eventCount !== task.eventCount) cached.eventCount = task.eventCount
        }
      }
      return result
    }) as SynchronousAction<T>
    return withStorageTransaction<T>(this.userDataDir, work)
  }

  create(input: TaskCreateRecord): Task { return this.transaction((tx) => tx.create(input)) }

  /** 单任务读取。返回对象与内存权威文档共享（缓存命中路径）：调用方**只读**，
   *  任何改动必须走事务（update/appendEvent…）——原地改返回对象会驻留缓存直到
   *  下一次磁盘身份变化，且可能随事务落盘（静默数据腐坏，现行调用面已审计为零）。 */
  get(id: string): Task | undefined {
    this.readDocument(id)
    return this.cachedById.get(id)
  }

  /** 进程内投影消费口（IssueStore 注入用）：权威文档 + 磁盘身份。缓存命中零读盘；
   *  他进程写盘（sidecar）在下次调用时自动重载一次并换新身份。文档为共享缓存对象，
   *  调用方只读，不得原地改动。写回执必须用随附的 io，它持有 diff 引用与摘要缓存。 */
  documentForProjection(): { identity: string; document: TaskIndexDocument; io: TaskIndexIO } {
    const document = this.readDocument(false)
    return { identity: this.cachedIndexIdentity ?? '', document, io: this.indexIO }
  }

  /** IssueStore 投影回执的身份重配对：回执在 .storage.lock 内直写 tasks.json 清空
   *  pendingIssueProjections——内容与本进程缓存文档一致（共享文档被同步删字段），
   *  仅缓存身份滞后。重配对免去 TaskStore 下一次读的整份重解析（每次任务完结一回）。 */
  noteIndexWrittenExternally(): void {
    this.cachedIndexIdentity = this.indexIO.identity()
    // 写盘内容就是共享文档，未落盘的计数与派生回执一并落了盘
    this.durableWork = this.cachedDocument ? derivedWorkOf(this.cachedDocument) : ''
    this.indexDirty = false
  }

  /** 共享缓存文档的 tasks 数组不得被调用方原地排序/增删：浅拷贝后排序。 */
  list(): Task[] { return this.readDocument().tasks.slice().sort((a, b) => b.createdAt - a.createdAt) }

  update(id: string, patch: Partial<Task>) { return this.updateIf(id, {}, patch) }

  updateIf(id: string, expected: TaskExpectation, patch: Partial<Task>): Task | undefined {
    return this.transaction((tx) => tx.update(id, patch, expected))
  }

  /**
   * 在单个存储事务内原子完成「读当前派单账 → 纯归约 → 有变化才落盘」。
   * - 任务不存在或未命中可选 expected 时静默返回 `{ changed: false }`，不写盘、不抛错；
   * - reducer 返回与原账同一引用（`next === current`）时视为无变化，不写盘；
   * - 仅变更 `dispatchLedger` 的更新不触发终态 Issue 投影，也不调用 `noteIndexWrittenExternally`。
   */
  mutateDispatchLedger(
    taskId: string,
    reducer: DispatchLedgerMutator,
    expected?: TaskExpectation
  ): { changed: boolean; task?: Task; ledger?: DispatchLedger } {
    return this.transaction((tx) => {
      const task = tx.get(taskId)
      if (!task) return { changed: false }
      if (expected && !matchesTask(task, expected)) return { changed: false, task, ledger: task.dispatchLedger }
      const current = task.dispatchLedger
      const next = reducer(current, task)
      if (next === current) return { changed: false, task, ledger: current }
      const updated = tx.update(taskId, { dispatchLedger: next }, expected)
      if (!updated) return { changed: false, task, ledger: current }
      return { changed: true, task: updated, ledger: updated.dispatchLedger }
    })
  }

  /**
   * 旁路派单账不抛错写入包装：捕获事务或 I/O 异常并返回结构化结果，
   * 保证派单账写入失败绝不阻断建单、认领、审核、合入主流程。
   */
  tryMutateDispatchLedger(
    taskId: string,
    reducer: DispatchLedgerMutator,
    expected?: TaskExpectation
  ): DispatchLedgerMutationResult {
    try {
      const res = this.mutateDispatchLedger(taskId, reducer, expected)
      return { ok: true, ...res }
    } catch (error) {
      return {
        ok: false,
        changed: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  matches(id: string, expected: TaskExpectation): boolean {
    const task = this.get(id)
    return !!task && matchesTask(task, expected)
  }

  /** Reserve every affected task before any asynchronous Git side effect. */
  claimGitOperation(records: readonly { id: string; expected: TaskExpectation }[]): GitOperationClaim | undefined {
    if (!records.length || new Set(records.map((entry) => entry.id)).size !== records.length) return undefined
    const operation: TaskGitOperation = { token: randomUUID(), owner: createExecutionOwner(), createdAt: Date.now() }
    return this.transaction((tx) => {
      for (const entry of records) {
        const task = tx.get(entry.id)
        if (!task || task.status === 'queued' || task.gitOperation !== undefined || !matchesTask(task, entry.expected)) return undefined
      }
      for (const entry of records) tx.update(entry.id, { gitOperation: operation }, entry.expected)
      return { ...operation, taskIds: records.map((entry) => entry.id) }
    })
  }

  /** Reserve terminal tasks before reclaiming their worktree or a repo merge worktree.
   *  仓库归属判定与 git.ts 的路径键同源折叠：在跑任务的 workdir/worktree.repoDir 按
   *  别名写法（大小写/盘符拼写差异）登记时，mergeWorktree 租约必须照样覆盖它——
   *  漏覆盖会在仓库仍有在跑任务时误发租约，清扫就能动到活任务的现场。 */
  claimWorktreeCleanup(repoDir: string, ownerTaskId: string, mergeWorktree = false): GitOperationClaim | undefined {
    const rootKey = worktreePathKey(repoDir)
    // 根键自带分隔符（盘符根 C:\、文件系统根 /、UNC 根）不得再拼第二个 sep：根下
    // 任务键（c:\ws）不以双分隔符前缀（c:\\）开头，无脑拼会把根下在跑任务漏出租约
    // 覆盖面——与 acceptance-verifier 的根前缀规则同一套（根前缀只在缺分隔符时补）
    const rootPrefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`
    const belongsToRepo = (task: Task) => [task.worktree?.repoDir, task.workdir].some((candidate) => {
      if (!candidate) return false
      const key = worktreePathKey(candidate)
      return key === rootKey || key.startsWith(rootPrefix)
    })
    const operation: TaskGitOperation = { token: randomUUID(), owner: createExecutionOwner(), createdAt: Date.now() }
    return this.transaction((tx) => {
      const all = tx.list()
      const byId = new Map(all.map((task) => [task.id, task]))
      const targets: Task[] = []
      if (mergeWorktree) {
        targets.push(...all.filter(belongsToRepo))
      } else {
        let task = byId.get(ownerTaskId)
        const seen = new Set<string>()
        while (task && !seen.has(task.id)) {
          seen.add(task.id)
          targets.push(task)
          task = task.parentTaskId ? byId.get(task.parentTaskId) : undefined
        }
      }
      if (!targets.length || targets.some((task) => !['done', 'failed', 'cancelled'].includes(task.status) || task.gitOperation !== undefined)) return undefined
      for (const task of targets) tx.update(task.id, { gitOperation: operation }, {
        status: task.status, runId: task.runId, executionOwner: task.executionOwner,
        attempt: task.attempt, phaseIndex: task.phaseIndex, startedAt: task.startedAt,
        workdir: task.workdir, workVersion: task.workVersion
      })
      return { ...operation, taskIds: targets.map((task) => task.id) }
    })
  }

  releaseGitOperation(claim: GitOperationClaim): void {
    if (claim.owner.pid !== process.pid || processOwnerState(claim.owner) !== 'live') throw new Error('Git operation belongs to another process')
    this.pendingGitReleases.set(claim.token, claim)
    try {
      this.transaction((tx) => {
        for (const id of claim.taskIds) tx.update(id, { gitOperation: undefined }, { gitOperationToken: claim.token })
      })
      this.pendingGitReleases.delete(claim.token)
    } catch (error) {
      this.scheduleFlush(this.flushRetryDelayMs)
      this.flushRetryDelayMs = Math.min(this.flushRetryDelayMs * 2, 5000)
      throw error
    }
  }

  /** Clear only operations whose exact process identity is proven dead. */
  recoverDeadGitOperations(): Task[] {
    const candidates = this.list().filter((task) => task.gitOperation && processOwnerState(task.gitOperation.owner) === 'dead')
    if (!candidates.length) return []
    return this.transaction((tx) => {
      const recovered: Task[] = []
      for (const stale of candidates) {
        const operation = stale.gitOperation!
        const current = tx.get(stale.id)
        if (!current?.gitOperation || current.gitOperation.token !== operation.token
          || !sameExecutionOwner(current.gitOperation.owner, operation.owner)) continue
        tx.appendEvent(stale.id, {
          eventId: `git-operation-recovery:${operation.token}:${stale.id}`,
          ts: Date.now(), kind: 'status',
          text: 'Confirmed dead Git operation owner; released persisted reservation',
          data: { gitOperationRecovery: operation.token }
        }, { gitOperationToken: operation.token })
        const cleared = tx.update(stale.id, { gitOperation: undefined }, { gitOperationToken: operation.token })
        if (cleared) recovered.push(stale)
      }
      return recovered
    })
  }

  /** 清扫回收失败不再静默：owner 任务在册 → 其时间线记一条 status 事件（目录名+原因+
   *  占用排查提示），每轮清扫各记一条——连续多轮失败在时间线上可见；无主（裸 merge 尸体）
   *  退化为 console.warn 留现场。 */
  noteWorktreeCleanupFailure(repoDir: string, failure: { name: string; reason: string; ownerTaskId?: string }): void {
    const derived = failure.name.replace(/_c\d+$/, '')
    const owner = (failure.ownerTaskId ? this.get(failure.ownerTaskId) : undefined)
      ?? (derived !== failure.name ? this.get(derived) : undefined)
    if (!owner) {
      console.warn(`[worktree] 清理失败（保留现场，待下轮清扫重试）：${failure.name} — ${failure.reason}`)
      return
    }
    this.appendEvent(owner.id, {
      eventId: `worktree-cleanup-failed:${failure.name}:${Date.now()}`,
      ts: Date.now(), kind: 'status',
      text: `worktree 清理失败：${failure.name}（${failure.reason}）。若连续多轮失败，请检查是否有外部程序（IDE/git GUI）占用该目录。`,
      data: { worktreeCleanupFailed: { repoDir, name: failure.name, reason: failure.reason } }
    })
  }

  claimRun(id: string, expected: TaskExpectation, runId: string, owner: ExecutionOwner, patch: Partial<Task> = {},
    bindPending?: (tx: TaskTransaction, task: Task) => PendingFollowUp[] | undefined): Task | undefined {
    if (!owner.token || owner.pid !== process.pid || processOwnerState(owner) !== 'live') throw new Error('Invalid execution owner')
    return this.transaction((tx) => {
      const task = tx.get(id)
      // dispatchHold 是建单门禁的硬闸：归属绑定+登记核实未完成的子单，任何执行领取一律拒绝；
      // 若任务绑定目录正处于工作树删除窗口（worktreeDeleteLocks），同样互斥拒绝领取运行权。
      if (
        !task
        || task.gitOperation !== undefined
        || task.dispatchHold === true || !!task.deliveryTransferToTaskId
        || task.status === 'running'
        || (task.status === 'queued' && task.transfer && task.pendingQuestion?.status === 'pending')
        || relayHold(tx.list(), id)
        || (task.parentTaskId && transferredWorkerIds(tx.list()).has(id))
        || (task.status === 'queued' && task.parked)
        || !matchesTask(task, expected)
        || isWorktreeLockedForDelete(task.workdir)
        || isWorktreeLockedForDelete(task.worktree?.path)
        || isWorktreeLockedForDelete(patch.workdir)
        || isWorktreeLockedForDelete(patch.worktree?.path)
      ) return undefined
      if (bindPending) {
        const pendingFollowUps = bindPending(tx, task)
        if (!pendingFollowUps) return undefined
        patch = { ...patch, pendingFollowUps }
      }
      const claimed = tx.update(id, { ...patch, status: 'running', runId, executionOwner: { ...owner, leaseExpiresAt: Date.now() + 30000 } }, expected)
      if (!claimed) return undefined
      // Bind disposition in the same transaction as the successor's run claim.
      for (const child of task.transfer ? tx.list() : []) {
        const h = child.deliveryHandoff
        if (!h || h.ownerTaskId !== id || (h.state !== 'pending_review' && h.state !== 'approved')) continue
        const unchanged = child.status === 'done' && child.runId === h.childRunId && deliveryVersion(child) === h.childVersion && !child.gitOperation
        const next = unchanged
          ? { ...h, ownerRunId: runId, state: 'pending_review' as const }
          : { ...h, ownerRunId: undefined, state: 'quarantined' as const, reason: 'Delivery version or Git operation changed' }
        if (!tx.update(child.id, { deliveryHandoff: next, delegateOwnerRunId: unchanged ? runId : `transfer:${id}` })) {
          throw new Error('Could not bind delivery disposition')
        }
      }
      return claimed
    })
  }

  delete(id: string) { this.transaction((tx) => tx.delete(id)) }

  deleteIf(id: string, expected: TaskExpectation): boolean { return this.transaction((tx) => tx.delete(id, expected)) }

  appendEvent(id: string, event: Omit<TaskEvent, 'seq'>, expected: TaskExpectation = {}): TaskEvent | null {
    return withStorageTransaction(this.userDataDir, () => {
      this.readDocument(id)
      const task = this.cachedById.get(id)
      if (!task || !matchesTask(task, expected)) return null
      const log = this.eventLog(id)
      const full = log.append(event)
      if (full && isTaskEventDurable(full)) {
        this.noteCount(task, log.count())
      }
      return full
    })
  }

  appendEvents(id: string, events: readonly Omit<TaskEvent, 'seq'>[], expected: TaskExpectation = {}): TaskEvent[] {
    if (events.length === 0) return []
    return withStorageTransaction(this.userDataDir, () => {
      this.readDocument(id)
      const task = this.cachedById.get(id)
      if (!task || !matchesTask(task, expected)) return []
      const log = this.eventLog(id)
      const full = log.appendBatch(events)
      if (full.some(isTaskEventDurable)) {
        this.noteCount(task, log.count())
      }
      return full
    })
  }

  /** 显式落盘：计数、派生文件和磁盘上的待办登记全部收干净 */
  flush() { this.flushPending(true) }

  /** acknowledge 为 false（后台定时器）时，只剩待办登记没清就不单独重写索引 */
  private flushPending(acknowledge: boolean) {
    if (this.indexTimer) { clearTimeout(this.indexTimer); this.indexTimer = undefined }
    try {
      for (const claim of [...this.pendingGitReleases.values()]) this.releaseGitOperation(claim)
      // 稳态早退：无任何待写工作且缓存有效时跳过锁与克隆（写盘只用私有副本，
      // 写失败丢弃副本即可，缓存不受污染）
      if (!this.indexDirty && this.derived.idle) {
        const cached = this.cachedDocument
        if (cached && !derivedWorkOf(cached)
          && (!acknowledge || (!this.durableWork && this.indexIO.identity() === this.cachedIndexIdentity))) return
      }
      withStorageTransaction(this.userDataDir, () => {
        const document = this.copyDocumentShallow(this.readDocument(false))
        let dirty = this.indexDirty
        const byId = new Map(document.tasks.map((task) => [task.id, task]))
        const candidateIds = new Set<string>([...this.derived.snapshots, ...this.logs.keys()])
        for (const id of candidateIds) {
          const current = byId.get(id)
          if (!current) continue
          const count = this.eventLog(id).count()
          if (count !== current.eventCount) {
            const copy = structuredClone(current)
            copy.eventCount = count
            byId.set(id, copy)
            this.derived.snapshots.add(id)
            dirty = true
          }
        }
        if (dirty) {
          document.tasks = [...byId.values()]
          this.indexDirty = true
        }
        this.derived.adopt(document)
        // 这里的改动只有 JSONL 可重算的计数，先写派生文件再发布索引，一次写入即可带上回执。
        // 中途退出时磁盘仍留着旧登记与旧计数，重启会按 JSONL 重做。
        let failure: { error: unknown } | undefined
        try { this.derived.run(document) } catch (error) { failure = { error } }
        if (dirty || derivedWorkOf(document) !== this.durableWork) this.saveIndex(document)
        if (failure) throw failure.error
        this.retryAcknowledgement = false
        this.flushRetryDelayMs = DERIVED_FLUSH_MS
      })
    } catch (error) {
      this.retryAcknowledgement ||= acknowledge
      if (!this.indexTimer || this.indexTimerDueAt > performance.now() + this.flushRetryDelayMs) {
        this.scheduleFlush(this.flushRetryDelayMs)
        this.flushRetryDelayMs = Math.min(this.flushRetryDelayMs * 2, 5000)
      }
      throw error
    }
  }

  /** 把旧索引里内联的 diff 正文移到任务目录，全部写完后落一次索引。只由主进程启动时调用一次。 */
  externalizeDiffs(signal?: AbortSignal): Promise<void> {
    return this.indexIO.externalize({
      tasks: () => this.cachedDocument?.tasks ?? [],
      get: (id) => this.cachedById.get(id),
      locked: (action) => withStorageTransaction(this.userDataDir, () => action(this.readDocument(false))),
      publish: () => { this.indexDirty = true; this.flushPending(false) }
    }, signal)
  }

  flushEvents(id: string) { void id; this.flush() }

  reload() {
    this.logs.clear()
    this.cachedById.clear()
    this.cachedDocument = undefined
    this.cachedIndexIdentity = undefined
    this.readDocument()
  }

  /** Probe outside the lock, then conditionally commit the exact observed run. */
  recoverDeadRuns(status: 'queued' | 'failed', ids?: readonly string[]): Task[] {
    const candidates = this.list().filter((task) => task.status === 'running'
      && (!ids || ids.includes(task.id) || (!!task.runId && ids.includes(task.runId)))
      && processOwnerState(task.executionOwner) === 'dead')
    if (!candidates.length) return []
    return this.transaction((tx) => {
      const recovered: Task[] = []
      for (const stale of candidates) {
        const expected: TaskExpectation = { status: 'running', runId: stale.runId, executionOwner: stale.executionOwner }
        if (status === 'queued' && !tx.update(stale.id, { status: 'failed', endedAt: Date.now(), error: 'Execution owner process exited; run interrupted' }, expected)) continue
        const patch: Partial<Task> = status === 'queued'
          ? { status, runId: undefined, executionOwner: undefined, startedAt: undefined, endedAt: undefined, error: undefined, suspended: undefined, backgroundWait: undefined }
          : { status, endedAt: Date.now(), error: 'Execution owner process exited; run interrupted', suspended: undefined, backgroundWait: undefined }
        const task = tx.update(stale.id, patch, status === 'queued' ? { ...expected, status: 'failed' } : expected)
        if (!task) continue
        tx.appendEvent(stale.id, { eventId: 'owner-recovery-' + stale.id + '-' + stale.runId + '-' + stale.executionOwner?.token,
          ts: Date.now(), kind: 'status', text: status === 'queued' ? 'Confirmed dead execution owner; queued for recovery' : 'Confirmed dead execution owner; marked interrupted' })
        recovered.push(stale)
      }
      return recovered
    })
  }

  drainRestartInterrupted(): Task[] {
    const drained = this.restartInterrupted
    this.restartInterrupted = []
    return drained
  }

  truncateEvents(id: string, keepThroughSeq: number, expected: TaskExpectation = {}): boolean {
    return withStorageTransaction(this.userDataDir, () => {
      const document = this.copyDocumentShallow(this.readDocument())
      const index = document.tasks.findIndex((item) => item.id === id)
      const current = index >= 0 ? document.tasks[index] : undefined
      if (!current || !matchesTask(current, expected)) return false
      const kept = this.eventLog(id).truncate(keepThroughSeq)
      if (!kept) return false
      const task = structuredClone(current)
      task.eventCount = kept.length
      document.tasks[index] = task
      this.derived.snapshots.add(id)
      this.indexDirty = true
      this.scheduleFlush()
      this.derived.adopt(document)
      this.derived.stamp(document)
      this.saveIndex(document)
      this.derived.run(document)
      return true
    })
  }

  relayArchive(id: string) {
    return withStorageTransaction(this.userDataDir, () => {
      this.readDocument(id)
      return readRelayArchive(this.cachedById.get(id), this.cachedById, (key, after, limit) => this.readEvents(key, after, limit),
        key => path.join(this.taskDir(key), 'relay.json'), true)
    })
  }

  readEvents(id: string, afterSeq = 0, limit = 5000): TaskEvent[] {
    this.readDocument(false)
    if (!this.cachedById.has(id)) return []
    return this.eventLog(id).read(afterSeq, limit)
  }
  readTodoItems(id: string) {
    this.readDocument(false)
    return this.cachedById.has(id) ? this.eventLog(id).readTodoItems() : []
  }
}
