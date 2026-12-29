// 主进程团队自进化模块（纯 Node，严禁 import electron）：
// 1. WorkerReviewStore：按队员环形沉淀 submitReview 审核战绩与高退回预警；
// 2. AgentRevisionStore：调优/改写前自动保存最多 5 版快照，支持一键回滚；
// 3. TeamEvolutionService：领队免审批 Copy 派生全局/工作区专属专职分身、迭代调优、退役与通用原型停用/恢复。
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { AGENT_THINKING_VALUES, type AgentThinking } from '../shared/types'
import { isSystemAgent } from '../shared/triage'
import { isDispatchTaskType, type ReviewActionMeta } from '../shared/dispatch-identity'
import {
  AGENT_REVISION_RING_CAP,
  DEFAULT_MAX_GLOBAL_CLONES,
  DEFAULT_MAX_WORKSPACE_CLONES,
  EVOLUTION_NAME_MAX_CHARS,
  EVOLUTION_NOTE_MAX_CHARS,
  EVOLUTION_PROMPT_MAX_CHARS,
  EVOLUTION_REASON_MAX_CHARS,
  EVOLUTION_ROLE_MAX_CHARS,
  HIGH_FAIL_THRESHOLD,
  HIGH_FAIL_WINDOW,
  WORKER_REVIEW_RING_CAP,
  hasGlobalReplacement,
  isAgentDisabled,
  isSubordinateActiveForLeader,
  resolveSubordinateIds,
  sanitizeEvolutionText,
  type AgentRevisionRecord,
  type AgentRevisionSnapshot,
  type CloneWorkerInput,
  type TeamEvolutionLimits,
  type TuneWorkerInput,
  type WorkerReviewAction,
  type WorkerReviewRecord,
  type WorkerReviewSummary
} from '../shared/team-evolution'
import { atomicWriteJson } from './persistence'
import type { Agent } from './agents'
import type { WorkerTuneDiscardResult, WorkerTuneListResult, WorkerTuneProposal, WorkerTuneSaveResult } from '../shared/worker-tune'
import { parseTuneProposal, tuneBaseVersion, tuneChanges, tuneNameConflict, TUNE_PROPOSAL_CAP } from './worker-tune'

const THINKING_SET = new Set<string>(AGENT_THINKING_VALUES)
const WORKER_REVIEW_ACTIONS_CAP = 8
const REVIEW_META_ID_MAX_CHARS = 160

export type WorkerReviewRecordInput = Omit<WorkerReviewRecord, 'id' | 'ts' | 'reviewActions'> & {
  ts?: number
  meta?: ReviewActionMeta
}

function sanitizeReviewMetaString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const chars = Array.from(trimmed)
  if (chars.length <= REVIEW_META_ID_MAX_CHARS) return trimmed
  const clamped = chars.slice(0, REVIEW_META_ID_MAX_CHARS).join('').trim()
  return clamped || undefined
}

function sanitizeReviewActionMeta(raw: unknown): ReviewActionMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const obj = raw as Record<string, unknown>
  const out: ReviewActionMeta = {}
  const dispatchId = sanitizeReviewMetaString(obj.dispatchId)
  if (dispatchId) out.dispatchId = dispatchId
  const requestSpanId = sanitizeReviewMetaString(obj.requestSpanId)
  if (requestSpanId) out.requestSpanId = requestSpanId
  const batchId = sanitizeReviewMetaString(obj.batchId)
  if (batchId) out.batchId = batchId
  const childRunId = sanitizeReviewMetaString(obj.childRunId)
  if (childRunId) out.childRunId = childRunId
  const deliveryVersion = sanitizeReviewMetaString(obj.deliveryVersion)
  if (deliveryVersion) out.deliveryVersion = deliveryVersion
  const reviewedHead = sanitizeReviewMetaString(obj.reviewedHead)
  if (reviewedHead) out.reviewedHead = reviewedHead
  if (isDispatchTaskType(obj.taskType)) out.taskType = obj.taskType
  if (typeof obj.followUpCount === 'number' && Number.isInteger(obj.followUpCount) && obj.followUpCount >= 0) {
    out.followUpCount = obj.followUpCount === 0 ? 0 : obj.followUpCount
  }
  return out
}

function sanitizeReviewAction(raw: unknown): WorkerReviewAction | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.ts !== 'number' || !Number.isFinite(obj.ts) || obj.ts < 0) return null
  if (obj.verdict !== 'pass' && obj.verdict !== 'fail') return null
  const note = typeof obj.note === 'string' ? sanitizeEvolutionText(obj.note, 400) : ''
  const meta = sanitizeReviewActionMeta(obj)
  return {
    ts: obj.ts,
    verdict: obj.verdict,
    ...(note ? { note } : {}),
    ...meta
  }
}

function sanitizeLoadedReviewRecord(raw: unknown): WorkerReviewRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Partial<WorkerReviewRecord> & Record<string, unknown>
  if (typeof r.id !== 'string' || (r.verdict !== 'pass' && r.verdict !== 'fail')) return null
  const cleaned: WorkerReviewRecord = { ...(r as WorkerReviewRecord) }
  if (Object.prototype.hasOwnProperty.call(r, 'reviewActions')) {
    if (Array.isArray(r.reviewActions)) {
      const validActions = r.reviewActions
        .map((item) => sanitizeReviewAction(item))
        .filter((item): item is WorkerReviewAction => item !== null)
        .slice(-WORKER_REVIEW_ACTIONS_CAP)
      if (validActions.length > 0) cleaned.reviewActions = validActions
      else delete cleaned.reviewActions
    } else {
      delete cleaned.reviewActions
    }
  }
  return cleaned
}

function backfillLegacyReviewAction(prev: WorkerReviewRecord): WorkerReviewAction {
  const ts = typeof prev.ts === 'number' && Number.isFinite(prev.ts) && prev.ts >= 0 ? prev.ts : 0
  const note = typeof prev.note === 'string' ? sanitizeEvolutionText(prev.note, 400) : ''
  return {
    ts,
    verdict: prev.verdict,
    ...(note ? { note } : {})
  }
}

/** 对外投影（getReviews / MCP agentdeck_worker_reviews）：显式只保留 P-1 前的十二字段集合，不暴露 reviewActions */
function projectPublicReviewRecord(record: WorkerReviewRecord): WorkerReviewRecord {
  return {
    id: record.id,
    ts: record.ts,
    leaderId: record.leaderId,
    workerId: record.workerId,
    workerName: record.workerName,
    childTaskId: record.childTaskId,
    childTitle: record.childTitle,
    ...(record.workspaceKey !== undefined ? { workspaceKey: record.workspaceKey } : {}),
    verdict: record.verdict,
    ...(record.note !== undefined ? { note: record.note } : {}),
    ...(record.thinking !== undefined ? { thinking: record.thinking } : {}),
    ...(record.isolatedWorktree !== undefined ? { isolatedWorktree: record.isolatedWorktree } : {})
  }
}

/**
 * 审核战绩写入保护包装：record 或落盘抛错时仅记录警告并返回 null，
 * 不得阻断 Issue 状态收口、审核评论中继与后续自动合入。
 */
export function recordWorkerReviewSafely(
  store: Pick<WorkerReviewStore, 'record'>,
  input: WorkerReviewRecordInput,
  warn: (message: string, error: unknown) => void = (message, error) => console.warn(message, error)
): WorkerReviewRecord | null {
  try {
    return store.record(input)
  } catch (error) {
    warn('[team-evolution] 写入审核战绩失败（不阻断审核裁决与合入）:', error)
    return null
  }
}

interface PersistedReviewMap {
  schemaVersion: number
  byWorker: Record<string, WorkerReviewRecord[]>
}

interface PersistedRevisionMap {
  schemaVersion: number
  byAgent: Record<string, AgentRevisionRecord[]>
}

function summarizeWorkerRecords(workerId: string, records: ReadonlyArray<WorkerReviewRecord>, workspaceKey?: string): WorkerReviewSummary {
  const scoped = workspaceKey ? records.filter((r) => r.workspaceKey === workspaceKey) : records
  const total = scoped.length
  const passed = scoped.filter((r) => r.verdict === 'pass').length
  const failed = total - passed
  const passRate = total > 0 ? passed / total : null
  const recentWindow = scoped.slice(-HIGH_FAIL_WINDOW)
  const recentFailsInWindow = recentWindow.filter((r) => r.verdict === 'fail').length
  const highFailureAlert = recentWindow.length >= HIGH_FAIL_THRESHOLD && recentFailsInWindow >= HIGH_FAIL_THRESHOLD
  const recentFailures = scoped
    .filter((r) => r.verdict === 'fail')
    .slice(-5)
    .reverse()
    .map((r) => ({
      ts: r.ts,
      note: r.note || '（未填写退回原因）',
      childTitle: r.childTitle,
      ...(r.workspaceKey ? { workspaceKey: r.workspaceKey } : {})
    }))
  const lastReviewedAt = scoped.length ? scoped[scoped.length - 1].ts : undefined
  return {
    workerId,
    total,
    passed,
    failed,
    passRate,
    recentFailures,
    highFailureAlert,
    ...(lastReviewedAt !== undefined ? { lastReviewedAt } : {})
  }
}

export class WorkerReviewStore {
  private readonly file: string
  private readonly writeJson: (file: string, value: unknown) => void
  private byWorker: Record<string, WorkerReviewRecord[]>

  constructor(userDataDir: string, opts?: { writeJson?: (file: string, value: unknown) => void }) {
    this.file = path.join(userDataDir, 'worker-reviews.json')
    this.writeJson = opts?.writeJson ?? atomicWriteJson
    this.byWorker = this.load()
  }

  private load(): Record<string, WorkerReviewRecord[]> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<PersistedReviewMap>
      if (!raw || typeof raw !== 'object' || !raw.byWorker || typeof raw.byWorker !== 'object') return {}
      const clean: Record<string, WorkerReviewRecord[]> = {}
      for (const [workerId, list] of Object.entries(raw.byWorker)) {
        if (!Array.isArray(list)) continue
        clean[workerId] = list
          .map((r) => sanitizeLoadedReviewRecord(r))
          .filter((r): r is WorkerReviewRecord => r !== null)
          .slice(-WORKER_REVIEW_RING_CAP)
      }
      return clean
    } catch {
      return {}
    }
  }

  private persist(byWorker: Record<string, WorkerReviewRecord[]>): void {
    this.writeJson(this.file, { schemaVersion: 1, byWorker })
  }

  record(input: WorkerReviewRecordInput): WorkerReviewRecord {
    const now = Date.now()
    const ts = typeof input.ts === 'number' && Number.isFinite(input.ts) && input.ts >= 0 ? input.ts : now
    const sanitizedNote = input.note ? sanitizeEvolutionText(input.note, 400) : ''
    const sanitizedMeta = sanitizeReviewActionMeta(input.meta)
    const currentAction: WorkerReviewAction = {
      ts,
      verdict: input.verdict,
      ...(sanitizedNote ? { note: sanitizedNote } : {}),
      ...sanitizedMeta
    }

    const current = this.byWorker[input.workerId] ?? []
    const replaced = input.childTaskId
      ? current.filter((r) => r.childTaskId === input.childTaskId)
      : []
    const prevActions = replaced.flatMap((prev) => (
      prev.reviewActions && prev.reviewActions.length > 0
        ? prev.reviewActions
        : [backfillLegacyReviewAction(prev)]
    ))
    const reviewActions = [...prevActions, currentAction].slice(-WORKER_REVIEW_ACTIONS_CAP)

    const entry: WorkerReviewRecord = {
      id: `rev_${now.toString(36)}_${randomBytes(3).toString('hex')}`,
      ts,
      leaderId: input.leaderId,
      workerId: input.workerId,
      workerName: input.workerName,
      childTaskId: input.childTaskId,
      childTitle: input.childTitle,
      ...(input.workspaceKey ? { workspaceKey: input.workspaceKey } : {}),
      verdict: input.verdict,
      ...(sanitizedNote ? { note: sanitizedNote } : {}),
      ...(input.thinking ? { thinking: input.thinking } : {}),
      ...(input.isolatedWorktree !== undefined ? { isolatedWorktree: input.isolatedWorktree } : {}),
      reviewActions
    }
    // 同一 childTaskId 经追问二次审核时按最终裁决就地替换并移至尾部，避免 1 单计成多单或残留已翻盘的旧 fail
    const deduped = input.childTaskId
      ? current.filter((r) => r.childTaskId !== input.childTaskId)
      : current
    const nextByWorker: Record<string, WorkerReviewRecord[]> = {
      ...this.byWorker,
      [input.workerId]: [...deduped, entry].slice(-WORKER_REVIEW_RING_CAP)
    }
    this.persist(nextByWorker)
    this.byWorker = nextByWorker
    return entry
  }

  summarizeWorker(workerId: string, workspaceKey?: string): WorkerReviewSummary {
    return summarizeWorkerRecords(workerId, this.byWorker[workerId] ?? [], workspaceKey)
  }

  summarizeAll(agentIds: ReadonlyArray<string>, workspaceKey?: string): Record<string, WorkerReviewSummary> {
    const out: Record<string, WorkerReviewSummary> = {}
    const allIds = new Set([...agentIds, ...Object.keys(this.byWorker)])
    for (const id of allIds) {
      out[id] = this.summarizeWorker(id, workspaceKey)
    }
    return out
  }

  listRecent(workerId: string, workspaceKey?: string, limit = 15): WorkerReviewRecord[] {
    const list = this.byWorker[workerId] ?? []
    const scoped = workspaceKey ? list.filter((r) => r.workspaceKey === workspaceKey) : list
    return scoped.slice(-Math.max(1, limit)).reverse()
  }
}

export function snapshotOfAgent(agent: Pick<Agent, 'name' | 'role' | 'systemPrompt' | 'note' | 'thinking' | 'sharedWorkspace' | 'workspaceKeys'>): AgentRevisionSnapshot {
  return {
    name: agent.name,
    ...(agent.role ? { role: agent.role } : {}),
    ...(agent.systemPrompt ? { systemPrompt: agent.systemPrompt } : {}),
    ...(agent.note ? { note: agent.note } : {}),
    ...(agent.thinking ? { thinking: agent.thinking } : {}),
    ...(agent.sharedWorkspace !== undefined ? { sharedWorkspace: agent.sharedWorkspace } : {}),
    ...(agent.workspaceKeys?.length ? { workspaceKeys: [...agent.workspaceKeys] } : {})
  }
}

export class AgentRevisionStore {
  private readonly file: string
  private byAgent: Record<string, AgentRevisionRecord[]>

  constructor(userDataDir: string) {
    this.file = path.join(userDataDir, 'agent-revisions.json')
    this.byAgent = this.load()
  }

  private load(): Record<string, AgentRevisionRecord[]> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<PersistedRevisionMap>
      if (!raw || typeof raw !== 'object' || !raw.byAgent || typeof raw.byAgent !== 'object') return {}
      const clean: Record<string, AgentRevisionRecord[]> = {}
      for (const [agentId, list] of Object.entries(raw.byAgent)) {
        if (!Array.isArray(list)) continue
        clean[agentId] = list
          .filter((r): r is AgentRevisionRecord => !!r && typeof r === 'object' && typeof r.id === 'string' && !!r.before)
          .slice(-AGENT_REVISION_RING_CAP)
      }
      return clean
    } catch {
      return {}
    }
  }

  private persist(): void {
    atomicWriteJson(this.file, { schemaVersion: 1, byAgent: this.byAgent })
  }

  record(
    agent: Agent,
    actor: { kind: 'user' | 'agent'; label: string; taskId?: string },
    reason?: string,
    commit?: () => void
  ): AgentRevisionRecord {
    const entry: AgentRevisionRecord = {
      id: `snap_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
      ts: Date.now(),
      agentId: agent.id,
      actor,
      ...(reason ? { reason: sanitizeEvolutionText(reason, EVOLUTION_REASON_MAX_CHARS) } : {}),
      before: snapshotOfAgent(agent)
    }
    const previous = this.byAgent
    const current = previous[agent.id] ?? []
    this.byAgent = { ...previous, [agent.id]: [...current, entry].slice(-AGENT_REVISION_RING_CAP) }
    let persisted = false
    try {
      this.persist()
      persisted = true
      commit?.()
    } catch (err) {
      this.byAgent = previous
      if (persisted) this.persist()
      throw err
    }
    return entry
  }

  list(agentId: string): AgentRevisionRecord[] {
    return [...(this.byAgent[agentId] ?? [])].reverse()
  }

  get(agentId: string, revisionId: string): AgentRevisionRecord | undefined {
    return (this.byAgent[agentId] ?? []).find((r) => r.id === revisionId)
  }
}

export type EvolutionResult<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: string }

export interface TeamEvolutionServiceOptions {
  getAgents: () => Agent[]
  commitAgents: (next: Agent[]) => Agent[]
  reviewStore: WorkerReviewStore
  revisionStore: AgentRevisionStore
  newId?: () => string
}

export class TeamEvolutionService {
  private readonly opts: TeamEvolutionServiceOptions
  private readonly tuneProposals = new Map<string, { proposal: WorkerTuneProposal; workspaceKey?: string }>()
  private readonly tuneListeners = new Set<() => void>()
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(opts: TeamEvolutionServiceOptions) {
    this.opts = opts
  }

  private serialize<T>(fn: () => T): Promise<T> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.then(() => undefined, () => undefined)
    return next
  }

  private findLeaderSub(leader: Agent, team: Agent[], query: string): Agent | undefined {
    const q = query.trim().toLowerCase()
    if (!q) return undefined
    const subSet = new Set(resolveSubordinateIds(leader, team))
    const subs = team.filter((a) => subSet.has(a.id) && !isAgentDisabled(a))
    return subs.find((a) => a.id.toLowerCase() === q) ?? subs.find((a) => a.name.toLowerCase() === q)
  }

  private workerOwnershipError(leader: Agent, target: Agent, action: '修改' | '退役'): string | undefined {
    if (target.ownerLeaderId === leader.id) return undefined
    if (!leader.subordinates?.includes(target.id)) {
      return `「${target.name}」是公共队员且不属于当前领队派生，无权修改；请用 agentdeck_clone_worker 从它 Copy 派生自己的专职队员`
    }
    if (target.ownerLeaderId) return `「${target.name}」不属于当前领队派生，无权${action}`
  }

  getReviews(leaderId: string, workerQuery?: string, workspaceKey?: string): {
    ok: boolean
    error?: string
    workers?: Array<{ id: string; name: string; isPrototype: boolean; scope: 'prototype' | 'global' | 'workspace'; locked: boolean; summary: WorkerReviewSummary; recentRecords: WorkerReviewRecord[] }>
  } {
    const team = this.opts.getAgents()
    const leader = team.find((a) => a.id === leaderId)
    if (!leader) return { ok: false, error: '当前领队不存在于名册中' }
    const subIds = new Set(resolveSubordinateIds(leader, team))
    let targets = team.filter((a) => subIds.has(a.id) && !isSystemAgent(a) && !isAgentDisabled(a))
    if (workerQuery?.trim()) {
      const hit = this.findLeaderSub(leader, team, workerQuery)
      if (!hit) return { ok: false, error: `未在你名下找到队员 "${workerQuery.trim()}"` }
      targets = [hit]
    }
    return {
      ok: true,
      workers: targets.map((w) => ({
        id: w.id,
        name: w.name,
        isPrototype: !w.derivedFrom,
        scope: !w.derivedFrom ? 'prototype' : (w.workspaceKeys?.length ? 'workspace' : 'global'),
        locked: w.locked === true,
        summary: this.opts.reviewStore.summarizeWorker(w.id, workspaceKey),
        recentRecords: this.opts.reviewStore.listRecent(w.id, workspaceKey, 10).map(projectPublicReviewRecord)
      }))
    }
  }

  async cloneWorker(
    leaderId: string,
    input: CloneWorkerInput,
    ctx: { workspaceKey?: string; taskId?: string; limits?: Partial<TeamEvolutionLimits> }
  ): Promise<EvolutionResult<{ worker: Agent }>> {
    return this.serialize(() => {
      const team = this.opts.getAgents()
      const leader = team.find((a) => a.id === leaderId)
      if (!leader) return { ok: false, error: '当前领队不存在于名册中' }
      const source = this.findLeaderSub(leader, team, input.from)
      if (!source || isSystemAgent(source)) {
        return { ok: false, error: `源队员 "${input.from}" 不在你的可驱使名单里，不能跨队克隆` }
      }
      if (!isSubordinateActiveForLeader(leader, source, ctx.workspaceKey)) {
        return { ok: false, error: `源队员 "${input.from}" 在当前工作区不可用，不能作为克隆来源` }
      }
      const name = sanitizeEvolutionText(input.name, EVOLUTION_NAME_MAX_CHARS)
      const systemPrompt = sanitizeEvolutionText(input.systemPrompt, EVOLUTION_PROMPT_MAX_CHARS)
      if (!name) return { ok: false, error: '新队员名称不能为空' }
      if (!systemPrompt) return { ok: false, error: '新队员 systemPrompt 不能为空' }

      const scope = input.scope === 'workspace' ? 'workspace' : 'global'
      if (scope === 'workspace' && !ctx.workspaceKey) {
        return { ok: false, error: '当前任务未绑定工作区目录，无法创建工作区专属分身（可改用 scope="global"）' }
      }

      const maxGlobal = ctx.limits?.maxGlobalClonesPerLeader ?? DEFAULT_MAX_GLOBAL_CLONES
      const maxWorkspace = ctx.limits?.maxWorkspaceClonesPerLeader ?? DEFAULT_MAX_WORKSPACE_CLONES
      const ownedClones = team.filter((a) => a.derivedFrom && a.ownerLeaderId === leader.id)
      if (scope === 'global') {
        const globalCount = ownedClones.filter((a) => !a.workspaceKeys?.length).length
        if (globalCount >= maxGlobal) {
          return {
            ok: false,
            error: `全局专职派生队员已达上限（${globalCount}/${maxGlobal}），请先用 agentdeck_retire_worker 退役废弃的全局分身或在设置中调高上限`
          }
        }
      } else {
        const wsCount = ownedClones.filter((a) => a.workspaceKeys?.includes(ctx.workspaceKey!)).length
        if (wsCount >= maxWorkspace) {
          return {
            ok: false,
            error: `当前工作区专属派生队员已达上限（${wsCount}/${maxWorkspace}），请先用 agentdeck_retire_worker 清理废弃分身或在设置中调高上限`
          }
        }
      }

      const rootProtoId = source.derivedFrom ?? source.id
      const role = sanitizeEvolutionText(input.role ?? source.role ?? '', EVOLUTION_ROLE_MAX_CHARS)
      const note = sanitizeEvolutionText(input.note ?? '', EVOLUTION_NOTE_MAX_CHARS)
      const thinking = input.thinking && THINKING_SET.has(input.thinking) ? input.thinking : source.thinking
      const newId = this.opts.newId?.() ?? `ag_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`

      const cloned: Agent = {
        id: newId,
        name,
        backend: source.backend,
        color: source.color,
        ...(role ? { role } : {}),
        systemPrompt,
        ...(note ? { note } : {}),
        ...(source.model ? { model: source.model } : {}),
        ...(source.presetId ? { presetId: source.presetId } : {}),
        ...(source.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: source.maxConcurrentTasks } : {}),
        ...(thinking ? { thinking } : {}),
        ...(typeof input.sharedWorkspace === 'boolean'
          ? (input.sharedWorkspace ? { sharedWorkspace: true } : {})
          : (source.sharedWorkspace ? { sharedWorkspace: true } : {})),
        derivedFrom: rootProtoId,
        ownerLeaderId: leader.id,
        ...(scope === 'workspace' && ctx.workspaceKey ? { workspaceKeys: [ctx.workspaceKey] } : {})
      }

      const nextTeam = team.map((a) => (
        a.id === leader.id
          ? { ...a, subordinates: [...(a.subordinates ?? []), newId] }
          : a
      ))
      nextTeam.push(cloned)
      const committed = this.opts.commitAgents(nextTeam)
      const finalWorker = committed.find((a) => a.id === newId) ?? cloned
      return { ok: true, worker: finalWorker }
    })
  }

  private tuneTarget(team: Agent[], leaderId: string, worker: string): EvolutionResult<{ leader: Agent; target: Agent }> {
    const leader = team.find((a) => a.id === leaderId)
    if (!leader || isAgentDisabled(leader) || isSystemAgent(leader)) return { ok: false, error: '当前领队不可用' }
    const target = this.findLeaderSub(leader, team, worker)
    if (!target || target.id === leader.id || isSystemAgent(target)) {
      return { ok: false, error: `未在你名下找到可调优的队员 "${worker}"` }
    }
    if (!target.derivedFrom) {
      return { ok: false, error: `「${target.name}」是通用原型队员，请先用 agentdeck_clone_worker 派生专职队员` }
    }
    const ownershipError = this.workerOwnershipError(leader, target, '修改')
    if (ownershipError) return { ok: false, error: ownershipError }
    if (target.locked) return { ok: false, error: `「${target.name}」已被用户锁定（locked），不可调优` }
    return { ok: true, leader, target }
  }

  onTuneChanged(listener: () => void): () => void {
    this.tuneListeners.add(listener)
    return () => this.tuneListeners.delete(listener)
  }

  private notifyTuneChanged(): void {
    for (const listener of this.tuneListeners) {
      try {
        listener()
      } catch (err) {
        console.warn('[team-evolution] 调优提案通知失败', err)
      }
    }
  }

  listTuneProposals(): WorkerTuneListResult {
    return { ok: true, proposals: Array.from(this.tuneProposals.values(), ({ proposal }) => structuredClone(proposal)) }
  }

  proposeWorkerTune(
    leaderId: string,
    raw: unknown,
    ctx: { taskId?: string; workspaceKey?: string; isCurrentRun: () => boolean }
  ): Promise<EvolutionResult<{ proposalId: string; workerName: string }>> {
    const { input, errors } = parseTuneProposal(raw)
    const { taskId, workspaceKey, isCurrentRun } = ctx
    return this.serialize(() => {
      if (!isCurrentRun()) return { ok: false, error: '当前运行已失效' }
      const team = this.opts.getAgents()
      const found = input.worker ? this.tuneTarget(team, leaderId, input.worker) : undefined
      if (!found) return { ok: false, error: errors.join('；') }
      if (!found.ok) return { ok: false, error: [...errors, found.error].join('；') }
      const { leader, target } = found
      if (!isSubordinateActiveForLeader(leader, target, workspaceKey)) errors.push('worker 在当前工作区不可用')
      if (input.name && tuneNameConflict(team, target, input.name)) errors.push('name 与其他 Agent 名称或 id 冲突')
      const changes = tuneChanges(target, input)
      if (!changes.length) errors.push('没有可调优的差异')
      if (errors.length) return { ok: false, error: errors.join('；') }
      if (this.tuneProposals.size >= TUNE_PROPOSAL_CAP) {
        return { ok: false, error: '待确认提案已满，请在 Agent 管理中先处理已有提案' }
      }
      const id = `tune_${randomBytes(16).toString('hex')}`
      const proposal: WorkerTuneProposal = {
        id, baseVersion: tuneBaseVersion(target), createdAt: Date.now(),
        leaderId, leaderName: leader.name, workerId: target.id, workerName: target.name,
        ...(taskId ? { taskId } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        changes
      }
      this.tuneProposals.set(id, { proposal, workspaceKey })
      this.notifyTuneChanged()
      return { ok: true, proposalId: id, workerName: target.name }
    })
  }

  discardTuneProposal(id: string): Promise<WorkerTuneDiscardResult> {
    return this.serialize(() => {
      if (!this.tuneProposals.delete(id)) return { ok: false, error: '提案不存在或已处理' }
      this.notifyTuneChanged()
      return { ok: true }
    })
  }

  saveTuneProposal(id: string, baseVersion: string): Promise<WorkerTuneSaveResult> {
    return this.serialize(() => {
      const stale = { ok: false, stale: true, error: '提案已处理或队员配置已变化，请重新核对' } as const
      const pending = this.tuneProposals.get(id)
      if (!pending || pending.proposal.baseVersion !== baseVersion) return stale
      const { proposal, workspaceKey } = pending
      const team = this.opts.getAgents()
      const found = this.tuneTarget(team, proposal.leaderId, proposal.workerId)
      if (!found.ok) return { ok: false, stale: true, error: found.error }
      const { leader, target } = found
      if (target.id !== proposal.workerId || tuneBaseVersion(target) !== baseVersion ||
        !isSubordinateActiveForLeader(leader, target, workspaceKey)) return stale
      const input: TuneWorkerInput = { worker: target.id, reason: proposal.reason }
      for (const { field, after } of proposal.changes) {
        if (field === 'thinking') input.thinking = after as AgentThinking
        else input[field] = after
      }
      if (input.name && tuneNameConflict(team, target, input.name)) {
        return { ok: false, stale: true, error: 'name 与其他 Agent 名称或 id 冲突' }
      }
      const result = this.applyTune(team, target, input, {
        kind: 'user', label: '用户', ...(proposal.taskId ? { taskId: proposal.taskId } : {})
      })
      if (!result.ok) return result
      this.tuneProposals.delete(id)
      this.notifyTuneChanged()
      return { ok: true, revisionId: result.revisionId }
    })
  }

  async tuneWorker(
    leaderId: string,
    input: TuneWorkerInput,
    ctx: { taskId?: string }
  ): Promise<EvolutionResult<{ worker: Agent; revisionId: string }>> {
    return this.serialize(() => {
      const team = this.opts.getAgents()
      const found = this.tuneTarget(team, leaderId, input.worker)
      if (!found.ok) return found
      return this.applyTune(team, found.target, input, {
        kind: 'agent', label: found.leader.name, ...(ctx.taskId ? { taskId: ctx.taskId } : {})
      })
    })
  }

  private applyTune(
    team: Agent[],
    target: Agent,
    input: TuneWorkerInput,
    actor: AgentRevisionRecord['actor']
  ): EvolutionResult<{ worker: Agent; revisionId: string }> {
    const nextName = input.name !== undefined ? sanitizeEvolutionText(input.name, EVOLUTION_NAME_MAX_CHARS) : target.name
    if (!nextName) return { ok: false, error: '队员名称不能为空' }
    const nextPrompt = input.systemPrompt !== undefined ? sanitizeEvolutionText(input.systemPrompt, EVOLUTION_PROMPT_MAX_CHARS) : target.systemPrompt
    if (input.systemPrompt !== undefined && !nextPrompt) return { ok: false, error: 'systemPrompt 不能为空' }
    const nextRole = input.role !== undefined ? sanitizeEvolutionText(input.role, EVOLUTION_ROLE_MAX_CHARS) : target.role
    const nextNote = input.note !== undefined ? sanitizeEvolutionText(input.note, EVOLUTION_NOTE_MAX_CHARS) : target.note
    let nextThinking: AgentThinking | undefined = target.thinking
    if (input.thinking !== undefined) {
      if (!THINKING_SET.has(input.thinking)) return { ok: false, error: `thinking 档位无效：${String(input.thinking)}` }
      nextThinking = input.thinking
    }
    const nextShared = input.sharedWorkspace !== undefined ? input.sharedWorkspace : target.sharedWorkspace

    const updated: Agent = {
      ...target,
      name: nextName,
      ...(nextRole ? { role: nextRole } : {}),
      ...(nextPrompt ? { systemPrompt: nextPrompt } : {}),
      ...(nextNote ? { note: nextNote } : {}),
      ...(nextThinking ? { thinking: nextThinking } : {}),
      ...(nextShared ? { sharedWorkspace: true } : {})
    }
    if (!nextRole) delete updated.role
    if (!nextNote) delete updated.note
    if (!nextShared) delete updated.sharedWorkspace

    let finalWorker = updated
    const rev = this.opts.revisionStore.record(target, actor, input.reason, () => {
      const committed = this.opts.commitAgents(team.map((a) => (a.id === target.id ? updated : a)))
      finalWorker = committed.find((a) => a.id === target.id) ?? updated
    })
    return { ok: true, worker: finalWorker, revisionId: rev.id }
  }

  async retireWorker(
    leaderId: string,
    workerQuery: string,
    ctx: { reason?: string; taskId?: string }
  ): Promise<EvolutionResult<{ retiredId: string; retiredName: string; restoredPrototypes: string[] }>> {
    return this.serialize(() => {
      const team = this.opts.getAgents()
      const leader = team.find((a) => a.id === leaderId)
      if (!leader) return { ok: false, error: '当前领队不存在于名册中' }
      const target = this.findLeaderSub(leader, team, workerQuery)
      if (!target) return { ok: false, error: `未在你名下找到队员 "${workerQuery}"` }
      if (!target.derivedFrom) {
        return {
          ok: false,
          error: `「${target.name}」是通用原型队员，不能被退役删除；若已拥有全局专职替代者，请改用 agentdeck_toggle_prototype 停用`
        }
      }
      const ownershipError = this.workerOwnershipError(leader, target, '退役')
      if (ownershipError) return { ok: false, error: ownershipError }
      if (target.locked) {
        return { ok: false, error: `「${target.name}」已被用户锁定（locked），不可退役` }
      }

      const prevMuted = new Set(leader.mutedPrototypes ?? [])
      this.opts.revisionStore.record(
        target,
        { kind: 'agent', label: leader.name, ...(ctx.taskId ? { taskId: ctx.taskId } : {}) },
        ctx.reason ? `退役：${ctx.reason}` : '领队退役分身'
      )

      const surviving = team.filter((a) => a.id !== target.id)
      const nextTeam = surviving.map((a) => {
        const nextSubs = a.subordinates?.includes(target.id)
          ? a.subordinates.filter((sid) => sid !== target.id)
          : a.subordinates
        let nextMuted = a.mutedPrototypes
        if (a.id === leader.id && nextMuted?.length) {
          nextMuted = nextMuted.filter((pid) => hasGlobalReplacement(leader.id, pid, surviving))
        }
        const copy: Agent = { ...a }
        if (nextSubs?.length) copy.subordinates = nextSubs
        else delete copy.subordinates
        if (nextMuted?.length) copy.mutedPrototypes = nextMuted
        else delete copy.mutedPrototypes
        return copy
      })
      const committed = this.opts.commitAgents(nextTeam)
      const nextLeader = committed.find((a) => a.id === leader.id)
      const nextMuted = new Set(nextLeader?.mutedPrototypes ?? [])
      const restoredPrototypes = [...prevMuted].filter((pid) => !nextMuted.has(pid))
      return {
        ok: true,
        retiredId: target.id,
        retiredName: target.name,
        restoredPrototypes
      }
    })
  }

  async togglePrototype(
    leaderId: string,
    prototypeQuery: string,
    active: boolean
  ): Promise<EvolutionResult<{ prototypeId: string; prototypeName: string; active: boolean; agents: Agent[] }>> {
    return this.serialize(() => {
      const team = this.opts.getAgents()
      const leader = team.find((a) => a.id === leaderId)
      if (!leader) return { ok: false, error: '当前领队不存在于名册中' }
      const proto = this.findLeaderSub(leader, team, prototypeQuery)
      if (!proto || isSystemAgent(proto)) {
        return { ok: false, error: `未在你名下找到通用原型 "${prototypeQuery}"` }
      }
      if (proto.derivedFrom) {
        return { ok: false, error: `「${proto.name}」是派生队员而不是通用原型` }
      }
      if (!active && !hasGlobalReplacement(leader.id, proto.id, team)) {
        return {
          ok: false,
          error: `停用通用原型「${proto.name}」被拒绝：必须先在本队拥有至少 1 个基于它派生的全局专职队员（scope="global"）；仅靠工作区专属临时分身不能停用通用原型`
        }
      }
      const prevMuted = leader.mutedPrototypes ?? []
      const nextMuted = active
        ? prevMuted.filter((id) => id !== proto.id)
        : [...new Set([...prevMuted, proto.id])]
      const nextTeam = team.map((a) => {
        if (a.id !== leader.id) return a
        const copy = { ...a }
        if (nextMuted.length) copy.mutedPrototypes = nextMuted
        else delete copy.mutedPrototypes
        return copy
      })
      const committed = this.opts.commitAgents(nextTeam)
      const committedLeader = committed.find((agent) => agent.id === leader.id)
      if (!committedLeader) return { ok: false, error: '保存后找不到当前领队，无法确认原型状态' }
      const savedActive = !committedLeader.mutedPrototypes?.includes(proto.id)
      if (savedActive !== active) {
        return { ok: false, error: `保存后通用原型「${proto.name}」仍处于${savedActive ? '启用' : '停用'}状态` }
      }
      return {
        ok: true,
        prototypeId: proto.id,
        prototypeName: proto.name,
        active: savedActive,
        agents: committed
      }
    })
  }

  async toggleLock(agentId: string, locked: boolean): Promise<EvolutionResult<{ agents: Agent[] }>> {
    return this.serialize(() => {
      const team = this.opts.getAgents()
      const target = team.find((a) => a.id === agentId)
      if (!target) return { ok: false, error: '目标 Agent 不存在' }
      if (!target.derivedFrom) return { ok: false, error: '通用原型本身即受保护，无需单独锁定' }
      const nextTeam = team.map((a) => {
        if (a.id !== agentId) return a
        const copy = { ...a }
        if (locked) copy.locked = true
        else delete copy.locked
        return copy
      })
      const committed = this.opts.commitAgents(nextTeam)
      return { ok: true, agents: committed }
    })
  }

  async rollbackAgent(agentId: string, revisionId: string): Promise<EvolutionResult<{ agents: Agent[] }>> {
    return this.serialize(() => {
      const team = this.opts.getAgents()
      const target = team.find((a) => a.id === agentId)
      if (!target) return { ok: false, error: '目标 Agent 不存在' }
      const rev = this.opts.revisionStore.get(agentId, revisionId)
      if (!rev) return { ok: false, error: '未找到指定修订快照' }
      this.opts.revisionStore.record(target, { kind: 'user', label: '用户' }, `回滚至 ${new Date(rev.ts).toLocaleString('zh-CN')}`)
      const snap = rev.before
      const restored: Agent = {
        ...target,
        name: snap.name,
        ...(snap.role ? { role: snap.role } : {}),
        ...(snap.systemPrompt ? { systemPrompt: snap.systemPrompt } : {}),
        ...(snap.note ? { note: snap.note } : {}),
        ...(snap.thinking ? { thinking: snap.thinking } : {}),
        ...(snap.sharedWorkspace ? { sharedWorkspace: true } : {}),
        ...(snap.workspaceKeys?.length ? { workspaceKeys: [...snap.workspaceKeys] } : {})
      }
      if (!snap.role) delete restored.role
      if (!snap.systemPrompt) delete restored.systemPrompt
      if (!snap.note) delete restored.note
      if (!snap.thinking) delete restored.thinking
      if (!snap.sharedWorkspace) delete restored.sharedWorkspace
      if (!snap.workspaceKeys?.length) delete restored.workspaceKeys

      const committed = this.opts.commitAgents(team.map((a) => (a.id === agentId ? restored : a)))
      return { ok: true, agents: committed }
    })
  }

  /**
   * 审批通过编外借调时同步将目标 Agent 加入发起方的直属队员（subordinates）或可咨询专员（consultants）。
   * 走同一串行 writeChain，与 clone/tune/retire 无写竞态；若加入的是曾被静音的通用原型则一并解除静音。
   */
  async grantRelation(
    leaderId: string,
    targetId: string,
    relation: 'subordinate' | 'consultant'
  ): Promise<EvolutionResult<{ agents: Agent[]; added: boolean }>> {
    return this.serialize(() => {
      const team = this.opts.getAgents()
      const leader = team.find((a) => a.id === leaderId)
      if (!leader) return { ok: false, error: '发起方 Agent 不存在' }
      const target = team.find((a) => a.id === targetId)
      if (!target) return { ok: false, error: '目标 Agent 不存在' }
      if (leader.id === target.id) return { ok: false, error: '不能将自己加入自己的编制' }
      if (isSystemAgent(target)) return { ok: false, error: '系统内置角色不可加入队员或顾问编制' }

      let added = false
      const nextTeam = team.map((a) => {
        if (a.id !== leader.id) return a
        const copy: Agent = { ...a }
        if (relation === 'subordinate') {
          const prev = copy.subordinates ?? []
          if (!prev.includes(target.id)) {
            copy.subordinates = [...prev, target.id]
            added = true
          }
          if (copy.mutedPrototypes?.includes(target.id)) {
            const rest = copy.mutedPrototypes.filter((id) => id !== target.id)
            if (rest.length) copy.mutedPrototypes = rest
            else delete copy.mutedPrototypes
          }
        } else {
          const prev = copy.consultants ?? []
          if (!prev.includes(target.id)) {
            copy.consultants = [...prev, target.id]
            added = true
          }
        }
        return copy
      })
      const committed = this.opts.commitAgents(nextTeam)
      return { ok: true, agents: committed, added }
    })
  }
}
