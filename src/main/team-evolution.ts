// 主进程团队自进化模块（纯 Node，严禁 import electron）：
// 1. WorkerReviewStore：按队员环形沉淀 submitReview 审核战绩与高退回预警；
// 2. AgentRevisionStore：调优/改写前自动保存最多 5 版快照，支持一键回滚；
// 3. TeamEvolutionService：领队免审批 Copy 派生全局/工作区专属专职分身、迭代调优、退役与通用原型停用/恢复。
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { AGENT_THINKING_VALUES, type AgentThinking } from '../shared/types'
import { isSystemAgent } from '../shared/triage'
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
  sanitizeEvolutionText,
  type AgentRevisionRecord,
  type AgentRevisionSnapshot,
  type CloneWorkerInput,
  type TeamEvolutionLimits,
  type TuneWorkerInput,
  type WorkerReviewRecord,
  type WorkerReviewSummary
} from '../shared/team-evolution'
import { atomicWriteJson } from './persistence'
import type { Agent } from './agents'

const THINKING_SET = new Set<string>(AGENT_THINKING_VALUES)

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
  private byWorker: Record<string, WorkerReviewRecord[]>

  constructor(userDataDir: string) {
    this.file = path.join(userDataDir, 'worker-reviews.json')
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
          .filter((r): r is WorkerReviewRecord => !!r && typeof r === 'object' && typeof r.id === 'string' && (r.verdict === 'pass' || r.verdict === 'fail'))
          .slice(-WORKER_REVIEW_RING_CAP)
      }
      return clean
    } catch {
      return {}
    }
  }

  private persist(): void {
    atomicWriteJson(this.file, { schemaVersion: 1, byWorker: this.byWorker })
  }

  record(input: Omit<WorkerReviewRecord, 'id' | 'ts'> & { ts?: number }): WorkerReviewRecord {
    const entry: WorkerReviewRecord = {
      ...input,
      id: `rev_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
      ts: input.ts ?? Date.now(),
      ...(input.note ? { note: sanitizeEvolutionText(input.note, 400) } : {})
    }
    const current = this.byWorker[input.workerId] ?? []
    // 同一 childTaskId 经追问二次审核时按最终裁决就地替换并移至尾部，避免 1 单计成多单或残留已翻盘的旧 fail
    const deduped = input.childTaskId
      ? current.filter((r) => r.childTaskId !== input.childTaskId)
      : current
    this.byWorker[input.workerId] = [...deduped, entry].slice(-WORKER_REVIEW_RING_CAP)
    this.persist()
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
    reason?: string
  ): AgentRevisionRecord {
    const entry: AgentRevisionRecord = {
      id: `snap_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
      ts: Date.now(),
      agentId: agent.id,
      actor,
      ...(reason ? { reason: sanitizeEvolutionText(reason, EVOLUTION_REASON_MAX_CHARS) } : {}),
      before: snapshotOfAgent(agent)
    }
    const current = this.byAgent[agent.id] ?? []
    this.byAgent[agent.id] = [...current, entry].slice(-AGENT_REVISION_RING_CAP)
    this.persist()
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
    const subSet = new Set(leader.subordinates ?? [])
    const subs = team.filter((a) => subSet.has(a.id))
    return subs.find((a) => a.id.toLowerCase() === q) ?? subs.find((a) => a.name.toLowerCase() === q)
  }

  getReviews(leaderId: string, workerQuery?: string, workspaceKey?: string): {
    ok: boolean
    error?: string
    workers?: Array<{ id: string; name: string; isPrototype: boolean; scope: 'prototype' | 'global' | 'workspace'; locked: boolean; summary: WorkerReviewSummary; recentRecords: WorkerReviewRecord[] }>
  } {
    const team = this.opts.getAgents()
    const leader = team.find((a) => a.id === leaderId)
    if (!leader) return { ok: false, error: '当前领队不存在于名册中' }
    const subIds = new Set(leader.subordinates ?? [])
    let targets = team.filter((a) => subIds.has(a.id) && !isSystemAgent(a))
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
        recentRecords: this.opts.reviewStore.listRecent(w.id, workspaceKey, 10)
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

  async tuneWorker(
    leaderId: string,
    input: TuneWorkerInput,
    ctx: { taskId?: string }
  ): Promise<EvolutionResult<{ worker: Agent; revisionId: string }>> {
    return this.serialize(() => {
      const team = this.opts.getAgents()
      const leader = team.find((a) => a.id === leaderId)
      if (!leader) return { ok: false, error: '当前领队不存在于名册中' }
      const target = this.findLeaderSub(leader, team, input.worker)
      if (!target) return { ok: false, error: `未在你名下找到队员 "${input.worker}"` }
      if (!target.derivedFrom) {
        return {
          ok: false,
          error: `「${target.name}」是用户指派的通用原型队员，领队不可直接修改；请改用 agentdeck_clone_worker 从它 Copy 派生一个专职队员后再调优`
        }
      }
      if (target.ownerLeaderId && target.ownerLeaderId !== leader.id) {
        return { ok: false, error: `「${target.name}」不属于当前领队派生，无权修改` }
      }
      if (target.locked) {
        return { ok: false, error: `「${target.name}」已被用户锁定（locked），不可通过 MCP 修改` }
      }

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

      const rev = this.opts.revisionStore.record(
        target,
        { kind: 'agent', label: leader.name, ...(ctx.taskId ? { taskId: ctx.taskId } : {}) },
        input.reason
      )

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

      const committed = this.opts.commitAgents(team.map((a) => (a.id === target.id ? updated : a)))
      const finalWorker = committed.find((a) => a.id === target.id) ?? updated
      return { ok: true, worker: finalWorker, revisionId: rev.id }
    })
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
      if (target.ownerLeaderId && target.ownerLeaderId !== leader.id) {
        return { ok: false, error: `「${target.name}」不属于当前领队派生，无权退役` }
      }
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
      return {
        ok: true,
        prototypeId: proto.id,
        prototypeName: proto.name,
        active,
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
