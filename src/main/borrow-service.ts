// 编外借调审批（Borrow Worker）主进程协调器、人工审批 Broker 与持久存储（纯 Node，严禁 import electron）：
// - BorrowStore：持久化 userData/borrows.json（原子写入，上限 200 条，重启自动收口残留态）；
// - BorrowApprovalBroker：纯人工审批队列（绝不倒计时自动放行；无 UI 客户端 fail-closed 拒绝）；
// - BorrowService：解析编外可借调名单、校验双模式（readonly / edit）与预算、推送人工审批、
//   执行批准后的编制授权回调、并发跑完 readonly 只读借调子单并捕获原始全文，以及将批准的 edit
//   借调项规范化交还给调用方走 ChildSpawner 隔离 worktree 建单。
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Task, ThinkingLevel, ThinkingSource } from '../shared/types'
import { buildTaskLookup, resolveFamilyId } from '../shared/family'
import { isSubordinateActiveForLeader } from '../shared/team-evolution'
import { isSystemAgent } from '../shared/triage'
import {
  BORROW_NOTE_MAX_CHARS,
  BORROW_PROMPT_MAX_CHARS,
  BORROW_REASON_MAX_CHARS,
  BORROW_STORED_CAP,
  BORROW_STORED_RESPONSE_MAX_CHARS,
  DEFAULT_MAX_BORROWS_PER_TASK,
  isBorrowGrant,
  isBorrowMode,
  sanitizeBorrowText,
  type BorrowApprovalResolution,
  type BorrowCall,
  type BorrowGrant,
  type BorrowMode,
  type BorrowRecord,
  type IssueBorrowedMember,
  type PendingBorrowBatch,
  type PendingBorrowItem,
  type TaskBorrowMeta
} from '../shared/borrow'
import { escapeProtocolLiterals, type AgentLike } from './delegate'
import { waitForChildTasks } from './execution/child-wait'
import { waitTotalCapMs } from './execution/wait-policy'
import { atomicWriteJson, readJsonFile } from './persistence'

const BORROW_SCHEMA_VERSION = 1 as const
const DEFAULT_POLL_INTERVAL_MS = 200

interface PersistedBorrowDoc {
  schemaVersion: number
  borrows: BorrowRecord[]
  issueMembers?: IssueBorrowedMember[]
}

export interface BorrowableAgentInfo {
  agent: AgentLike
  currentOwners: string[]
  alreadyConsultant: boolean
  /** 若该成员已获批为本 Issue 的只读临时队员且本身支持改代码，则标注 'readonly'（仅升级为 edit 时才需再次借调审批） */
  alreadyBorrowedMode?: BorrowMode
}

/**
 * 将当前 Issue 家族内已批准的临时借调队员合并入领队的活跃队员名单：
 * - 永久直属队员优先（不重复添加）；
 * - 仅获批 readonly 权限的临时队员强制叠加 `sharedWorkspace: true`，防止经 dispatch_worker 静默越权改代码；
 * - 获批 edit 权限的临时队员具备完整隔离 worktree 改代码与只读调查能力。
 */
export function mergeIssueBorrowedSubordinates(
  baseSubs: ReadonlyArray<AgentLike>,
  team: ReadonlyArray<AgentLike>,
  issueMembers: ReadonlyArray<IssueBorrowedMember>,
  opts: { availableBackends?: ReadonlySet<string> } = {}
): AgentLike[] {
  if (!issueMembers.length) return [...baseSubs]
  const seen = new Set(baseSubs.map((s) => s.id))
  const merged: AgentLike[] = [...baseSubs]
  for (const member of issueMembers) {
    if (!member.targetAgentId || seen.has(member.targetAgentId)) continue
    const candidate = team.find((a) => a.id === member.targetAgentId)
    if (!candidate || isSystemAgent(candidate)) continue
    if (opts.availableBackends && !opts.availableBackends.has(candidate.backend)) continue
    seen.add(candidate.id)
    merged.push({
      ...candidate,
      ...(member.mode === 'readonly' ? { sharedWorkspace: true } : {}),
      temporaryForIssue: true,
      borrowMode: member.mode,
      sourceBorrowId: member.sourceBorrowId
    })
  }
  return merged
}

/**
 * 解析当前领队/单兵可申请借调的编外团队成员：
 * - 排除系统内置 Agent（锻造师/分诊师/Git 助手）与自己；
 * - 排除已是当前领队活跃直属队员的成员（直属队员直接走派单/调查）；
 * - 排除已在本 Issue 获批为可改代码临时队员，或本身只读且已获批为只读临时队员的成员（无需再次审批）；
 * - 若某可写成员仅在本 Issue 获批过只读临时权限，则以 alreadyBorrowedMode='readonly' 保留供升级 edit 审批使用；
 * - 排除当前后端不可用或绑定到其他工作区的专属分身。
 */
export function resolveBorrowableAgents(
  me: AgentLike | undefined,
  team: ReadonlyArray<AgentLike>,
  opts: { workspaceKey?: string; availableBackends?: ReadonlySet<string>; issueMembers?: ReadonlyArray<IssueBorrowedMember> } = {}
): BorrowableAgentInfo[] {
  const activeSubIds = new Set<string>()
  if (me?.subordinates?.length) {
    for (const id of me.subordinates) {
      const sub = team.find((a) => a.id === id)
      if (sub && isSubordinateActiveForLeader(me, sub, opts.workspaceKey)) {
        activeSubIds.add(sub.id)
      }
    }
  }
  const issueMemberById = new Map((opts.issueMembers ?? []).map((m) => [m.targetAgentId, m]))
  const consultantIds = new Set(me?.consultants ?? [])
  const out: BorrowableAgentInfo[] = []
  for (const candidate of team) {
    if (!candidate.id || candidate.id === me?.id) continue
    if (isSystemAgent(candidate)) continue
    // 用户停用的成员对所有领队不可见：不进可借调编外名单
    if (candidate.disabled === true) continue
    if (activeSubIds.has(candidate.id)) continue
    if (opts.availableBackends && !opts.availableBackends.has(candidate.backend)) continue
    if (candidate.workspaceKeys?.length) {
      if (!opts.workspaceKey || !candidate.workspaceKeys.includes(opts.workspaceKey)) continue
    }
    const existingTemp = issueMemberById.get(candidate.id)
    if (existingTemp) {
      // 已在本 Issue 获批 edit 权限，或本身是只读成员且已获批 readonly 权限 → 无需再出现在可借调编外名单
      if (existingTemp.mode === 'edit' || candidate.sharedWorkspace === true) continue
    }
    const currentOwners = team
      .filter((owner) => owner.id !== candidate.id && (owner.subordinates ?? []).includes(candidate.id))
      .map((owner) => owner.name)
    out.push({
      agent: candidate,
      currentOwners,
      alreadyConsultant: consultantIds.has(candidate.id),
      ...(existingTemp ? { alreadyBorrowedMode: existingTemp.mode } : {})
    })
  }
  return out
}

export interface CreateBorrowReadonlyTaskInput {
  title: string
  prompt: string
  workdir: string
  backend: string
  agentId: string
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  parentTaskId: string
  familyId?: string
  suppressIssue?: boolean
  trigger: 'assignment'
  unavailableReason: string
  borrow: TaskBorrowMeta
}

export interface BorrowServicePorts {
  readonly store: BorrowStore
  readonly taskStore: {
    get(taskId: string): Task | undefined
    list?: () => Task[]
  }
  readonly getAgents: () => AgentLike[]
  readonly listBackends?: () => string[]
  readonly createReadonlyTask: (input: CreateBorrowReadonlyTaskInput) => Task
  readonly enqueueTask: (task: Task) => void
  readonly cancelTask: (taskId: string) => Promise<unknown>
  readonly hasPendingRetry?: (taskId: string) => boolean
  readonly hasUiClient?: () => boolean
  /** 审批通过且用户选择顺便加入编制时触发（串行落盘并广播给渲染层） */
  readonly grantRelation?: (input: {
    leaderId: string
    targetId: string
    relation: 'subordinate' | 'consultant'
  }) => Promise<{ ok: boolean; error?: string }>
  readonly persistReportCopy?: (input: {
    sourceTaskId: string
    workdir: string
    title: string
    worker: string
    status: string
    runId?: string
    borrowId: string
    body: string
    finishedAt: number
  }) => Promise<{ copyPath?: string; copyAbsPath?: string; copyLocation?: 'repo' | 'userdata' } | null>
  readonly onUpdated?: (record: BorrowRecord) => void
  readonly onDeleted?: (borrowId: string) => void
  readonly onApprovalRequest?: (batch: PendingBorrowBatch) => void
  readonly onApprovalClosed?: (batchId: string) => void
  readonly pollIntervalMs?: number
  readonly readonlyTimeoutMs?: number
}

export interface BorrowReadonlyOutcome {
  borrowId: string
  targetAgentId: string
  targetName: string
  targetBackend: string
  mode: 'readonly'
  grant: BorrowGrant
  reusedIssueGrant?: boolean
  grantApplied?: 'subordinate' | 'consultant'
  grantError?: string
  childTaskId: string
  sourceRunId?: string
  status: 'done' | 'failed' | 'cancelled'
  title: string
  fullText: string
  error?: string
  copyPath?: string
  copyAbsPath?: string
  copyLocation?: 'repo' | 'userdata'
}

export interface BorrowApprovedEditItem {
  borrowId: string
  targetAgentId: string
  targetName: string
  targetBackend: string
  mode: 'edit'
  grant: BorrowGrant
  reusedIssueGrant?: boolean
  grantApplied?: 'subordinate' | 'consultant'
  grantError?: string
  call: BorrowCall
  meta: TaskBorrowMeta
}

export interface BorrowRejectedOutcome {
  borrowId?: string
  targetName: string
  mode: BorrowMode
  reason: string
}

export interface BorrowBatchOutcome {
  readonlyResults: BorrowReadonlyOutcome[]
  approvedEdits: BorrowApprovedEditItem[]
  rejected: BorrowRejectedOutcome[]
  abandoned?: boolean
}

function newBorrowId(prefix: 'brw' | 'bbat' | 'bitm'): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`
}

function clampForStore(text: string | undefined): string | undefined {
  if (!text) return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  return trimmed.length > BORROW_STORED_RESPONSE_MAX_CHARS
    ? `${trimmed.slice(0, BORROW_STORED_RESPONSE_MAX_CHARS)}\n\n…（过长已截断）`
    : trimmed
}

function isValidBorrowRecordShape(raw: unknown): raw is BorrowRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return typeof rec.id === 'string' && !!rec.id
    && typeof rec.parentTaskId === 'string' && !!rec.parentTaskId
    && typeof rec.targetAgentId === 'string' && !!rec.targetAgentId
    && typeof rec.targetName === 'string' && !!rec.targetName
    && isBorrowMode(rec.mode)
}

function isValidIssueBorrowedMemberShape(raw: unknown): raw is IssueBorrowedMember {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return typeof rec.familyId === 'string' && !!rec.familyId.trim()
    && typeof rec.targetAgentId === 'string' && !!rec.targetAgentId.trim()
    && typeof rec.targetName === 'string' && !!rec.targetName.trim()
    && isBorrowMode(rec.mode)
    && isBorrowGrant(rec.grant)
    && typeof rec.sourceBorrowId === 'string' && !!rec.sourceBorrowId.trim()
    && typeof rec.approvedAt === 'number' && Number.isFinite(rec.approvedAt)
    && typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
    && (rec.leaderAgentId === undefined || typeof rec.leaderAgentId === 'string')
}

export class BorrowStore {
  private readonly file: string
  private borrows: BorrowRecord[] = []
  private issueMembers: IssueBorrowedMember[] = []

  constructor(userDataDir: string) {
    this.file = path.join(userDataDir, 'borrows.json')
    const loaded = this.load()
    this.borrows = loaded.borrows
    this.issueMembers = loaded.issueMembers
  }

  private load(): { borrows: BorrowRecord[]; issueMembers: IssueBorrowedMember[] } {
    const raw: unknown = readJsonFile(this.file, { schemaVersion: BORROW_SCHEMA_VERSION, borrows: [], issueMembers: [] })
    const items = Array.isArray(raw)
      ? raw
      : (raw && typeof raw === 'object' && Array.isArray((raw as Partial<PersistedBorrowDoc>).borrows))
        ? (raw as Partial<PersistedBorrowDoc>).borrows!
        : []
    const members = raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray((raw as Partial<PersistedBorrowDoc>).issueMembers)
      ? (raw as Partial<PersistedBorrowDoc>).issueMembers!
      : []
    return {
      borrows: items.filter(isValidBorrowRecordShape),
      issueMembers: members.filter(isValidIssueBorrowedMemberShape)
    }
  }

  private save(): void {
    const doc: PersistedBorrowDoc = {
      schemaVersion: BORROW_SCHEMA_VERSION,
      borrows: this.borrows,
      issueMembers: this.issueMembers
    }
    atomicWriteJson(this.file, doc)
  }

  listIssueMembers(familyId: string, leaderAgentId?: string): IssueBorrowedMember[] {
    const fid = familyId.trim()
    if (!fid) return []
    const leaderKey = leaderAgentId ?? ''
    return this.issueMembers
      .filter((m) => m.familyId === fid && (m.leaderAgentId ?? '') === leaderKey)
      .sort((a, b) => a.approvedAt - b.approvedAt)
  }

  grantIssueMember(input: IssueBorrowedMember): IssueBorrowedMember {
    const fid = input.familyId.trim()
    const leaderKey = input.leaderAgentId ?? ''
    const idx = this.issueMembers.findIndex(
      (m) => m.familyId === fid && (m.leaderAgentId ?? '') === leaderKey && m.targetAgentId === input.targetAgentId
    )
    if (idx >= 0) {
      const prev = this.issueMembers[idx]
      // 权限上限只升不降（readonly -> edit；已获 edit 后再做只读任务不会降回 readonly）
      const mode: BorrowMode = prev.mode === 'edit' || input.mode === 'edit' ? 'edit' : 'readonly'
      const next: IssueBorrowedMember = {
        ...prev,
        targetName: input.targetName,
        mode,
        grant: input.grant === 'add_subordinate' ? 'add_subordinate' : (prev.grant === 'add_subordinate' ? 'add_subordinate' : input.grant),
        sourceBorrowId: input.sourceBorrowId,
        updatedAt: input.updatedAt
      }
      this.issueMembers[idx] = next
      this.save()
      return next
    }
    const created: IssueBorrowedMember = {
      ...input,
      familyId: fid
    }
    this.issueMembers.push(created)
    this.save()
    return created
  }

  deleteIssueMembersByFamilies(familyIds: readonly string[]): number {
    if (!familyIds.length) return 0
    const targets = new Set(familyIds.map((id) => id.trim()).filter(Boolean))
    if (!targets.size) return 0
    const before = this.issueMembers.length
    this.issueMembers = this.issueMembers.filter((m) => !targets.has(m.familyId))
    const removed = before - this.issueMembers.length
    if (removed > 0) this.save()
    return removed
  }

  pruneIssueMembersNotIn(survivingFamilies: ReadonlySet<string>): number {
    const before = this.issueMembers.length
    this.issueMembers = this.issueMembers.filter((m) => survivingFamilies.has(m.familyId))
    const removed = before - this.issueMembers.length
    if (removed > 0) this.save()
    return removed
  }

  list(parentTaskId?: string): BorrowRecord[] {
    const base = parentTaskId ? this.borrows.filter((b) => b.parentTaskId === parentTaskId) : this.borrows
    return [...base].sort((a, b) => b.createdAt - a.createdAt)
  }

  get(borrowId: string): BorrowRecord | undefined {
    return this.borrows.find((b) => b.id === borrowId)
  }

  upsert(record: BorrowRecord): BorrowRecord {
    const idx = this.borrows.findIndex((b) => b.id === record.id)
    if (idx >= 0) {
      this.borrows[idx] = record
    } else {
      this.borrows.push(record)
    }
    if (this.borrows.length > BORROW_STORED_CAP) {
      const live = this.borrows.filter((b) => b.status === 'pending_approval' || b.status === 'running')
      const settled = this.borrows
        .filter((b) => b.status !== 'pending_approval' && b.status !== 'running')
        .sort((a, b) => a.createdAt - b.createdAt)
      const keepSettled = Math.max(0, BORROW_STORED_CAP - live.length)
      this.borrows = [...(keepSettled > 0 ? settled.slice(-keepSettled) : []), ...live]
        .sort((a, b) => a.createdAt - b.createdAt)
    }
    this.save()
    return record
  }

  deleteByParentTasks(parentTaskIds: readonly string[]): string[] {
    if (!parentTaskIds.length) return []
    const targets = new Set(parentTaskIds)
    const deleted: string[] = []
    this.borrows = this.borrows.filter((b) => {
      if (targets.has(b.parentTaskId)) {
        deleted.push(b.id)
        return false
      }
      return true
    })
    if (deleted.length) this.save()
    return deleted
  }

  recoverRunning(now = Date.now()): BorrowRecord[] {
    const recovered: BorrowRecord[] = []
    let changed = false
    this.borrows = this.borrows.map((b) => {
      if (b.status !== 'pending_approval' && b.status !== 'running') return b
      changed = true
      const next: BorrowRecord = {
        ...b,
        status: b.status === 'pending_approval' ? 'cancelled' : 'failed',
        error: b.status === 'pending_approval' ? '应用重启导致借调审批中断' : (b.error || '应用重启导致借调执行中断'),
        updatedAt: now,
        endedAt: now
      }
      recovered.push(next)
      return next
    })
    if (changed) this.save()
    return recovered
  }
}

interface PendingApprovalEntry {
  batch: PendingBorrowBatch
  resolve: (resolution: BorrowApprovalResolution) => void
  settled: boolean
}

/**
 * 纯人工审批协调器：
 * - 绝不设自动同意倒计时，所有编外借调必须等待用户明确点击决定；
 * - 无 UI 客户端时 fail-closed 全部拒绝，绝不静默偷跑；
 * - 父任务取消/删单时立即联动收口并广播关闭审批条。
 */
export class BorrowApprovalBroker {
  private readonly pending = new Map<string, PendingApprovalEntry>()
  private readonly onRequest?: (batch: PendingBorrowBatch) => void
  private readonly onClosed?: (batchId: string) => void
  private readonly hasUiClient: () => boolean

  constructor(opts: {
    onRequest?: (batch: PendingBorrowBatch) => void
    onClosed?: (batchId: string) => void
    hasUiClient?: () => boolean
  } = {}) {
    this.onRequest = opts.onRequest
    this.onClosed = opts.onClosed
    this.hasUiClient = opts.hasUiClient ?? (() => true)
  }

  listPending(): PendingBorrowBatch[] {
    return [...this.pending.values()]
      .filter((e) => !e.settled)
      .map((e) => e.batch)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  requestBatch(batch: PendingBorrowBatch): Promise<BorrowApprovalResolution> {
    if (!this.hasUiClient()) {
      return Promise.resolve({
        batchId: batch.batchId,
        decisions: batch.items.map((item) => ({
          itemId: item.itemId,
          approved: false,
          note: '当前无交互界面，无法完成编外借调人工审批'
        })),
        reason: 'reject_all'
      })
    }
    return new Promise<BorrowApprovalResolution>((resolve) => {
      const entry: PendingApprovalEntry = { batch, resolve, settled: false }
      this.pending.set(batch.batchId, entry)
      this.onRequest?.(batch)
    })
  }

  resolveBatch(resolution: BorrowApprovalResolution): boolean {
    const entry = this.pending.get(resolution.batchId)
    if (!entry || entry.settled) return false
    const byId = new Map(resolution.decisions.map((d) => [d.itemId, d]))
    const normalized: BorrowApprovalResolution = {
      batchId: resolution.batchId,
      decisions: entry.batch.items.map((item) => {
        const picked = byId.get(item.itemId)
        if (!picked || !picked.approved) {
          return {
            itemId: item.itemId,
            approved: false,
            ...(picked?.note ? { note: sanitizeBorrowText(picked.note, BORROW_NOTE_MAX_CHARS, true) } : {})
          }
        }
        let grant: BorrowGrant = isBorrowGrant(picked.grant) ? picked.grant : 'once'
        // edit 模式下不支持仅加为只读顾问（避免权限语义错位）；若已是顾问则降为 once
        if (grant === 'add_consultant' && (item.mode === 'edit' || item.alreadyConsultant)) {
          grant = 'once'
        }
        return {
          itemId: item.itemId,
          approved: true,
          grant,
          ...(picked.note ? { note: sanitizeBorrowText(picked.note, BORROW_NOTE_MAX_CHARS, true) } : {})
        }
      }),
      reason: resolution.reason ?? 'manual'
    }
    this.settle(entry, normalized)
    return true
  }

  cancelForParent(parentTaskId: string): number {
    let count = 0
    for (const entry of [...this.pending.values()]) {
      if (entry.batch.parentTaskId !== parentTaskId || entry.settled) continue
      count++
      this.settle(entry, {
        batchId: entry.batch.batchId,
        decisions: entry.batch.items.map((item) => ({
          itemId: item.itemId,
          approved: false,
          note: '父任务已取消，借调审批已关闭'
        })),
        reason: 'cancelled'
      })
    }
    return count
  }

  cancelAll(reasonNote = '应用关闭，借调审批已取消'): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.settled) continue
      this.settle(entry, {
        batchId: entry.batch.batchId,
        decisions: entry.batch.items.map((item) => ({
          itemId: item.itemId,
          approved: false,
          note: reasonNote
        })),
        reason: 'cancelled'
      })
    }
  }

  private settle(entry: PendingApprovalEntry, resolution: BorrowApprovalResolution): void {
    if (entry.settled) return
    entry.settled = true
    this.pending.delete(entry.batch.batchId)
    this.onClosed?.(entry.batch.batchId)
    entry.resolve(resolution)
  }
}

function buildReadonlyBorrowPrompt(input: {
  leaderName: string
  targetName: string
  prompt: string
  background?: string
  reason?: string
}): string {
  const sections: string[] = [
    '【只读协作约定（经用户审批通过的编外借调）】',
    `你当前正受「${input.leaderName}」临时借调（已获用户批准，只读模式），共享当前工作区协助完成只读核查、代码审查或专业分析。`,
    '- 严禁修改、创建或删除任何文件，严禁执行会变更 Git 状态或磁盘状态的命令。',
    '- 给出清晰、有源码路径与行号依据的结论，不确定的推测须明确标出。'
  ]
  if (input.reason?.trim()) {
    sections.push(`【借调目的】\n${input.reason.trim()}`)
  }
  if (input.background?.trim()) {
    sections.push(`【任务背景】\n${input.background.trim()}`)
  }
  sections.push(`【借调任务指令】\n${input.prompt.trim()}`)
  return sections.join('\n\n')
}

export class BorrowService {
  private readonly ports: BorrowServicePorts
  readonly broker: BorrowApprovalBroker
  private readonly pollIntervalMs: number
  private readonly readonlyTimeoutMs?: number

  constructor(ports: BorrowServicePorts) {
    this.ports = ports
    this.pollIntervalMs = Math.max(20, ports.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    this.readonlyTimeoutMs = ports.readonlyTimeoutMs !== undefined ? Math.max(1000, ports.readonlyTimeoutMs) : undefined
    this.broker = new BorrowApprovalBroker({
      onRequest: ports.onApprovalRequest,
      onClosed: ports.onApprovalClosed,
      hasUiClient: ports.hasUiClient
    })
  }

  list(parentTaskId?: string): BorrowRecord[] {
    return this.ports.store.list(parentTaskId)
  }

  get(borrowId: string): BorrowRecord | undefined {
    return this.ports.store.get(borrowId)
  }

  /** 查询某 Issue 家族下已批准成为该队长临时队员的成员列表 */
  listIssueMembers(familyId: string, leaderAgentId?: string): IssueBorrowedMember[] {
    return this.ports.store.listIssueMembers(familyId, leaderAgentId)
  }

  listPendingBatches(): PendingBorrowBatch[] {
    return this.broker.listPending()
  }

  resolveApprovalBatch(resolution: BorrowApprovalResolution): boolean {
    return this.broker.resolveBatch(resolution)
  }

  usedCountForParent(parentTaskId: string): number {
    return this.ports.store.list(parentTaskId).filter((b) => !b.reusedIssueGrant).length
  }

  recover(): BorrowRecord[] {
    const recovered = this.ports.store.recoverRunning()
    for (const r of recovered) this.ports.onUpdated?.(r)
    return recovered
  }

  async cancelForParent(parentTaskId: string): Promise<void> {
    this.broker.cancelForParent(parentTaskId)
    const active = this.ports.store.list(parentTaskId).filter((b) => b.status === 'running' || b.status === 'pending_approval')
    const now = Date.now()
    for (const rec of active) {
      if (rec.childTaskId && rec.mode === 'readonly') {
        await this.ports.cancelTask(rec.childTaskId).catch(() => {})
      }
      const next: BorrowRecord = {
        ...rec,
        status: 'cancelled',
        error: rec.error || '父任务已取消',
        updatedAt: now,
        endedAt: now
      }
      this.ports.store.upsert(next)
      this.ports.onUpdated?.(next)
    }
  }

  private resolveFamilyIdForTask(task: Task): string {
    if (this.ports.taskStore.list) {
      const byId = buildTaskLookup(this.ports.taskStore.list())
      if (!byId.has(task.id)) byId.set(task.id, task)
      return resolveFamilyId(task, byId)
    }
    const chainById = new Map<string, Task>()
    let cursor: Task | undefined = task
    while (cursor && !chainById.has(cursor.id)) {
      chainById.set(cursor.id, cursor)
      const nextId: string | undefined = cursor.parentTaskId || cursor.continuesFrom
      cursor = nextId ? this.ports.taskStore.get(nextId) : undefined
    }
    return resolveFamilyId(task, chainById)
  }

  deleteForTasks(parentTaskIds: readonly string[]): string[] {
    if (!parentTaskIds.length) return []
    const deletingSet = new Set(parentTaskIds)
    const candidateFamilies = new Set<string>()
    for (const pid of parentTaskIds) {
      this.broker.cancelForParent(pid)
      for (const rec of this.ports.store.list(pid)) {
        if (rec.familyId) candidateFamilies.add(rec.familyId)
      }
      const task = this.ports.taskStore.get(pid)
      if (task) candidateFamilies.add(this.resolveFamilyIdForTask(task))
    }
    const deleted = this.ports.store.deleteByParentTasks(parentTaskIds)
    for (const id of deleted) this.ports.onDeleted?.(id)

    // 仅当整个 Issue 家族再无任何存活任务时才清理该家族的临时队员授权：
    // 兼容 store.delete 先于 deleteForTasks 执行、以及接力后继阶段未单独产生 BorrowRecord 的场景。
    if (this.ports.taskStore.list) {
      const allTasks = this.ports.taskStore.list()
      const byId = buildTaskLookup(allTasks)
      const survivingFamilies = new Set<string>()
      for (const t of allTasks) {
        if (deletingSet.has(t.id)) continue
        survivingFamilies.add(resolveFamilyId(t, byId))
      }
      this.ports.store.pruneIssueMembersNotIn(survivingFamilies)
    } else if (candidateFamilies.size > 0) {
      const survivingFamilies = new Set<string>()
      for (const rec of this.ports.store.list()) {
        if (rec.familyId) survivingFamilies.add(rec.familyId)
      }
      const orphanFamilies = [...candidateFamilies].filter((fid) => !survivingFamilies.has(fid))
      if (orphanFamilies.length) this.ports.store.deleteIssueMembersByFamilies(orphanFamilies)
    }
    return deleted
  }

  markEditRecordRunning(borrowId: string, childTaskId: string): void {
    const existing = this.ports.store.get(borrowId)
    if (!existing) return
    const next: BorrowRecord = {
      ...existing,
      status: 'running',
      childTaskId,
      updatedAt: Date.now()
    }
    this.ports.store.upsert(next)
    this.ports.onUpdated?.(next)
  }

  markEditRecordSettled(borrowId: string, status: 'done' | 'failed' | 'cancelled', detail?: { error?: string; response?: string }): void {
    const existing = this.ports.store.get(borrowId)
    if (!existing) return
    const now = Date.now()
    const next: BorrowRecord = {
      ...existing,
      status,
      ...(detail?.error ? { error: detail.error } : {}),
      ...(detail?.response ? { response: clampForStore(detail.response) } : {}),
      updatedAt: now,
      endedAt: now
    }
    this.ports.store.upsert(next)
    this.ports.onUpdated?.(next)
  }

  /**
   * 批次审批并执行：
   * 1. 校验每条申请的目标、权限模式与预算；
   * 2. 若目标已在本 Issue 家族内获批为临时队员且权限覆盖本次模式，直接免审批复用（不弹审批条、不扣次）；
   * 3. 对首次申请或由只读升级为可改代码的申请汇总为单张 PendingBorrowBatch，挂起等待人工审批（零自动放行）；
   * 4. 批准项持久化为本 Issue 临时队员，并按选择执行编制授权回调；
   * 5. 批准的 readonly 项并发创建共享只读子单并等待终态回灌；
   * 6. 批准的 edit 项规范化返回给调用方走 ChildSpawner 隔离 worktree 建单。
   */
  async executeBatch(input: {
    parentTaskId: string
    familyId?: string
    parentRunId?: string
    calls: readonly BorrowCall[]
    workspaceKey?: string
    maxBorrowsPerTask?: number
    isActive: () => boolean
    onStatus?: (text: string) => void
    onApprovalDecided?: (item: {
      borrowId: string
      to: string
      mode: BorrowMode
      prompt: string
      reason?: string
      sparse?: string
      thinking?: ThinkingLevel
      approved: boolean
      grant?: BorrowGrant
      reusedIssueGrant?: boolean
      rejectNote?: string
    }) => void
  }): Promise<BorrowBatchOutcome> {
    const parent = this.ports.taskStore.get(input.parentTaskId)
    if (!parent || !input.calls.length) {
      return { readonlyResults: [], approvedEdits: [], rejected: [] }
    }

    const familyId = input.familyId?.trim() || this.resolveFamilyIdForTask(parent)
    const team = this.ports.getAgents()
    const me = parent.agentId ? team.find((a) => a.id === parent.agentId) : undefined
    const leaderName = me?.name || parent.backend
    const availableBackends = this.ports.listBackends ? new Set(this.ports.listBackends()) : undefined
    const issueMembers = this.ports.store.listIssueMembers(familyId, me?.id)
    const borrowable = resolveBorrowableAgents(me, team, { workspaceKey: input.workspaceKey, availableBackends, issueMembers })
    const limit = input.maxBorrowsPerTask ?? DEFAULT_MAX_BORROWS_PER_TASK
    let remaining = Math.max(0, limit - this.usedCountForParent(parent.id))

    const rejected: BorrowRejectedOutcome[] = []
    const staged: Array<{
      itemId: string
      record: BorrowRecord
      call: BorrowCall
      info: BorrowableAgentInfo
    }> = []
    const approvedReadonly: Array<{
      record: BorrowRecord
      grant: BorrowGrant
      reusedIssueGrant?: boolean
      grantApplied?: 'subordinate' | 'consultant'
      grantError?: string
    }> = []
    const approvedEdits: BorrowApprovedEditItem[] = []
    const now = Date.now()

    for (const rawCall of input.calls) {
      const to = rawCall.to.trim()
      const mode: BorrowMode = isBorrowMode(rawCall.mode) ? rawCall.mode : 'readonly'
      const prompt = sanitizeBorrowText(rawCall.prompt, BORROW_PROMPT_MAX_CHARS)
      const reason = rawCall.reason ? sanitizeBorrowText(rawCall.reason, BORROW_REASON_MAX_CHARS, true) : undefined
      if (!to || !prompt) {
        rejected.push({ targetName: to || '未知成员', mode, reason: '借调目标与指令均不能为空' })
        continue
      }

      // 优先检查是否已在本 Issue 获批为临时队员（同一 Issue 内只需审批一次；若由 readonly 升级 edit 则仍走下方人工审批）
      const existingTemp = issueMembers.find((m) =>
        m.targetAgentId === to || m.targetName.toLowerCase() === to.toLowerCase()
      )
      if (existingTemp) {
        const liveTarget = team.find((a) => a.id === existingTemp.targetAgentId)
        const backendOk = liveTarget && (!availableBackends || availableBackends.has(liveTarget.backend)) && !isSystemAgent(liveTarget)
        if (liveTarget && backendOk) {
          if (mode === 'edit' && liveTarget.sharedWorkspace) {
            rejected.push({
              targetName: liveTarget.name,
              mode,
              reason: `「${liveTarget.name}」配置为只读共享协作，不允许以 edit（改代码）模式借调，请改用 readonly`
            })
            continue
          }
          if (existingTemp.mode === 'edit' || mode === 'readonly') {
            const borrowId = newBorrowId('brw')
            const reusedRec: BorrowRecord = {
              id: borrowId,
              parentTaskId: parent.id,
              familyId,
              ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
              ...(me?.id ? { leaderAgentId: me.id } : {}),
              leaderName,
              targetAgentId: liveTarget.id,
              targetName: liveTarget.name,
              targetBackend: liveTarget.backend,
              ...(liveTarget.model ? { targetModel: liveTarget.model } : {}),
              ...(liveTarget.role ? { targetRole: liveTarget.role } : {}),
              ...(liveTarget.color ? { targetColor: liveTarget.color } : {}),
              workdir: parent.workdir,
              mode,
              prompt,
              ...(rawCall.background?.trim() ? { background: rawCall.background.trim() } : {}),
              ...(reason ? { reason } : {}),
              ...(rawCall.sparse?.trim() ? { sparse: rawCall.sparse.trim() } : {}),
              ...(rawCall.summary ? { summary: true } : {}),
              ...(rawCall.thinking ? { thinking: rawCall.thinking } : {}),
              status: 'running',
              grant: existingTemp.grant,
              reusedIssueGrant: true,
              createdAt: now,
              updatedAt: now,
              resolvedAt: now
            }
            this.ports.store.upsert(reusedRec)
            this.ports.onUpdated?.(reusedRec)
            input.onStatus?.(`♻️ 「${liveTarget.name}」已是本 Issue 临时队员，免二次审批直接执行（${mode === 'edit' ? '可改代码' : '只读'}）`)
            input.onApprovalDecided?.({
              borrowId: reusedRec.id,
              to: reusedRec.targetName,
              mode: reusedRec.mode,
              prompt: reusedRec.prompt,
              reason: reusedRec.reason,
              sparse: reusedRec.sparse,
              thinking: reusedRec.thinking,
              approved: true,
              grant: existingTemp.grant,
              reusedIssueGrant: true
            })
            const normalizedCall: BorrowCall = { ...rawCall, to: liveTarget.name, mode, prompt, ...(reason ? { reason } : {}) }
            if (mode === 'edit') {
              approvedEdits.push({
                borrowId: reusedRec.id,
                targetAgentId: reusedRec.targetAgentId,
                targetName: reusedRec.targetName,
                targetBackend: reusedRec.targetBackend,
                mode: 'edit',
                grant: existingTemp.grant,
                reusedIssueGrant: true,
                call: normalizedCall,
                meta: {
                  borrowId: reusedRec.id,
                  parentTaskId: parent.id,
                  mode: 'edit',
                  targetAgentId: reusedRec.targetAgentId,
                  targetName: reusedRec.targetName,
                  sourceAgentName: leaderName,
                  grant: existingTemp.grant
                }
              })
            } else {
              approvedReadonly.push({
                record: reusedRec,
                grant: existingTemp.grant,
                reusedIssueGrant: true
              })
            }
            continue
          }
        }
      }

      if (limit <= 0) {
        rejected.push({ targetName: to, mode, reason: '编外借调已在设置中禁用（单任务上限为 0）' })
        continue
      }
      if (remaining <= 0) {
        rejected.push({ targetName: to, mode, reason: `本任务编外借调次数已达上限（${limit} 次）` })
        continue
      }
      const matched = borrowable.find((b) =>
        b.agent.id === to || b.agent.name.toLowerCase() === to.toLowerCase()
      )
      if (!matched) {
        rejected.push({
          targetName: to,
          mode,
          reason: `「${to}」不在可借调编外名单中（可能已是你的直属队员、系统内置角色或当前不可用）`
        })
        continue
      }
      if (mode === 'edit' && matched.agent.sharedWorkspace) {
        rejected.push({
          targetName: matched.agent.name,
          mode,
          reason: `「${matched.agent.name}」配置为只读共享协作，不允许以 edit（改代码）模式借调，请改用 readonly`
        })
        continue
      }

      remaining--
      const borrowId = newBorrowId('brw')
      const itemId = newBorrowId('bitm')
      const record: BorrowRecord = {
        id: borrowId,
        parentTaskId: parent.id,
        familyId,
        ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
        ...(me?.id ? { leaderAgentId: me.id } : {}),
        leaderName,
        targetAgentId: matched.agent.id,
        targetName: matched.agent.name,
        targetBackend: matched.agent.backend,
        ...(matched.agent.model ? { targetModel: matched.agent.model } : {}),
        ...(matched.agent.role ? { targetRole: matched.agent.role } : {}),
        ...(matched.agent.color ? { targetColor: matched.agent.color } : {}),
        workdir: parent.workdir,
        mode,
        prompt,
        ...(rawCall.background?.trim() ? { background: rawCall.background.trim() } : {}),
        ...(reason ? { reason } : {}),
        ...(rawCall.sparse?.trim() ? { sparse: rawCall.sparse.trim() } : {}),
        ...(rawCall.summary ? { summary: true } : {}),
        ...(rawCall.thinking ? { thinking: rawCall.thinking } : {}),
        status: 'pending_approval',
        createdAt: now,
        updatedAt: now
      }
      this.ports.store.upsert(record)
      this.ports.onUpdated?.(record)
      staged.push({ itemId, record, call: { ...rawCall, to: matched.agent.name, mode, prompt, ...(reason ? { reason } : {}) }, info: matched })
    }

    if (staged.length > 0) {
      const batchId = newBorrowId('bbat')
      const pendingItems: PendingBorrowItem[] = staged.map(({ itemId, record, info }) => ({
        itemId,
        borrowId: record.id,
        targetAgentId: record.targetAgentId,
        targetName: record.targetName,
        targetBackend: record.targetBackend,
        ...(record.targetModel ? { targetModel: record.targetModel } : {}),
        ...(record.targetRole ? { targetRole: record.targetRole } : {}),
        ...(record.targetColor ? { targetColor: record.targetColor } : {}),
        ...(info.agent.sharedWorkspace ? { targetSharedWorkspace: true } : {}),
        currentOwners: info.currentOwners,
        alreadyConsultant: info.alreadyConsultant,
        ...(info.alreadyBorrowedMode === 'readonly' && record.mode === 'edit' ? { upgradeFromReadonly: true } : {}),
        mode: record.mode,
        prompt: record.prompt,
        ...(record.reason ? { reason: record.reason } : {}),
        ...(record.sparse ? { sparse: record.sparse } : {}),
        ...(record.thinking ? { thinking: record.thinking } : {})
      }))

      input.onStatus?.(`🛂 等待人工审批 ${pendingItems.length} 项编外借调申请（${pendingItems.map((i) => `${i.targetName}/${i.mode === 'edit' ? '改代码' : '只读'}`).join('、')}）…`)

      const resolution = await this.broker.requestBatch({
        batchId,
        parentTaskId: parent.id,
        parentTaskTitle: parent.title,
        ...(me?.id ? { sourceAgentId: me.id } : {}),
        sourceAgentName: leaderName,
        createdAt: Date.now(),
        items: pendingItems
      })

      if (!input.isActive() || resolution.reason === 'cancelled') {
        const cancelTs = Date.now()
        for (const s of staged) {
          const cancelled: BorrowRecord = {
            ...s.record,
            status: 'cancelled',
            error: '父任务已取消或切换运行',
            updatedAt: cancelTs,
            endedAt: cancelTs
          }
          this.ports.store.upsert(cancelled)
          this.ports.onUpdated?.(cancelled)
        }
        return { readonlyResults: [], approvedEdits: [], rejected, abandoned: true }
      }

      const decisionMap = new Map(resolution.decisions.map((d) => [d.itemId, d]))
      const resolvedAt = Date.now()

      for (const s of staged) {
        const decision = decisionMap.get(s.itemId)
        if (!decision || !decision.approved) {
          const rejectReason = decision?.note?.trim() || '用户拒绝了本次编外借调申请'
          const updated: BorrowRecord = {
            ...s.record,
            status: 'rejected',
            rejectNote: rejectReason,
            resolvedAt,
            updatedAt: resolvedAt,
            endedAt: resolvedAt
          }
          this.ports.store.upsert(updated)
          this.ports.onUpdated?.(updated)
          rejected.push({ borrowId: updated.id, targetName: updated.targetName, mode: updated.mode, reason: rejectReason })
          input.onApprovalDecided?.({
            borrowId: updated.id,
            to: updated.targetName,
            mode: updated.mode,
            prompt: updated.prompt,
            reason: updated.reason,
            sparse: updated.sparse,
            thinking: updated.thinking,
            approved: false,
            rejectNote: rejectReason
          })
          continue
        }

        const grant: BorrowGrant = decision.grant ?? 'once'
        let grantApplied: 'subordinate' | 'consultant' | undefined
        let grantError: string | undefined
        if (grant !== 'once' && me?.id && this.ports.grantRelation) {
          const relation = grant === 'add_subordinate' ? 'subordinate' : 'consultant'
          const granted = await this.ports.grantRelation({
            leaderId: me.id,
            targetId: s.record.targetAgentId,
            relation
          }).catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
          if (granted.ok) grantApplied = relation
          else grantError = granted.error
        }

        // 只要用户批准，该成员即成为当前 Issue 家族下该队长的临时队员（整个 Issue 生命周期免重复审批）
        this.ports.store.grantIssueMember({
          familyId,
          ...(me?.id ? { leaderAgentId: me.id } : {}),
          targetAgentId: s.record.targetAgentId,
          targetName: s.record.targetName,
          mode: s.record.mode,
          grant,
          sourceBorrowId: s.record.id,
          approvedAt: resolvedAt,
          updatedAt: resolvedAt
        })

        const updated: BorrowRecord = {
          ...s.record,
          status: 'running',
          grant,
          resolvedAt,
          updatedAt: resolvedAt
        }
        this.ports.store.upsert(updated)
        this.ports.onUpdated?.(updated)
        s.record = updated
        input.onApprovalDecided?.({
          borrowId: updated.id,
          to: updated.targetName,
          mode: updated.mode,
          prompt: updated.prompt,
          reason: updated.reason,
          sparse: updated.sparse,
          thinking: updated.thinking,
          approved: true,
          grant
        })

        if (updated.mode === 'edit') {
          approvedEdits.push({
            borrowId: updated.id,
            targetAgentId: updated.targetAgentId,
            targetName: updated.targetName,
            targetBackend: updated.targetBackend,
            mode: 'edit',
            grant,
            ...(grantApplied ? { grantApplied } : {}),
            ...(grantError ? { grantError } : {}),
            call: s.call,
            meta: {
              borrowId: updated.id,
              parentTaskId: parent.id,
              mode: 'edit',
              targetAgentId: updated.targetAgentId,
              targetName: updated.targetName,
              sourceAgentName: leaderName,
              grant
            }
          })
        } else {
          approvedReadonly.push({
            record: updated,
            grant,
            ...(grantApplied ? { grantApplied } : {}),
            ...(grantError ? { grantError } : {})
          })
        }
      }
    }

    if (!approvedReadonly.length) {
      return { readonlyResults: [], approvedEdits, rejected }
    }

    // 并发创建并执行已批准的 readonly 编外借调子单
    const runningReadonly: Array<{
      item: (typeof approvedReadonly)[number]
      childTask: Task
    }> = []

    for (const item of approvedReadonly) {
      const rec = item.record
      const meta: TaskBorrowMeta = {
        borrowId: rec.id,
        parentTaskId: parent.id,
        mode: 'readonly',
        targetAgentId: rec.targetAgentId,
        targetName: rec.targetName,
        sourceAgentName: leaderName,
        grant: item.grant
      }
      const prompt = buildReadonlyBorrowPrompt({
        leaderName,
        targetName: rec.targetName,
        prompt: rec.prompt,
        background: rec.background,
        reason: rec.reason
      })
      const childTask = this.ports.createReadonlyTask({
        title: `借调(只读) · ${rec.targetName}: ${(rec.reason || rec.prompt).slice(0, 32).replace(/\n/g, ' ')}`,
        prompt,
        workdir: parent.workdir,
        backend: rec.targetBackend,
        agentId: rec.targetAgentId,
        ...(rec.thinking ? {
          thinking: rec.thinking,
          thinkingSource: 'leader' as const,
          thinkingReason: `编外借调「${rec.targetName}」指定思考强度`
        } : {}),
        parentTaskId: parent.id,
        ...(familyId.trim() ? { familyId: familyId.trim() } : {}),
        suppressIssue: false,
        trigger: 'assignment',
        unavailableReason: '编外借调（只读模式）：共享工作区只读，不创建 worktree',
        borrow: meta
      })
      const withChild: BorrowRecord = {
        ...rec,
        childTaskId: childTask.id,
        updatedAt: Date.now()
      }
      this.ports.store.upsert(withChild)
      this.ports.onUpdated?.(withChild)
      item.record = withChild
      this.ports.enqueueTask(childTask)
      runningReadonly.push({ item, childTask })
    }

    input.onStatus?.(`⏳ 等待 ${runningReadonly.length} 个已批准只读借调子单完成（${runningReadonly.map((r) => r.item.record.targetName).join('、')}）…`)

    const waitExit = await waitForChildTasks(
      {
        ids: () => runningReadonly.map((r) => r.childTask.id),
        get: (id) => this.ports.taskStore.get(id),
        isSettled: (t) => (t.status === 'done' || t.status === 'cancelled' || (t.status === 'failed' && !(this.ports.hasPendingRetry?.(t.id) ?? false))),
        active: () => input.isActive(),
        onHeartbeat: ({ elapsedMs, live }) => {
          input.onStatus?.(`⏳ 仍有 ${live.length} 个只读借调子单执行中（已等待 ${Math.round(elapsedMs / 1000)}s）…`)
        }
      },
      {
        pollMs: this.pollIntervalMs,
        totalCapMs: this.readonlyTimeoutMs ?? waitTotalCapMs(),
        heartbeatMs: 30_000
      }
    )

    if (!input.isActive() || waitExit === 'inactive') {
      return { readonlyResults: [], approvedEdits, rejected, abandoned: true }
    }

    const readonlyResults: BorrowReadonlyOutcome[] = []
    const finishedAt = Date.now()
    for (const { item, childTask } of runningReadonly) {
      const latest = this.ports.taskStore.get(childTask.id) ?? childTask
      const rec = item.record
      const isDone = latest.status === 'done'
      const isCancelled = latest.status === 'cancelled'
      const rawText = latest.result?.trim() || ''
      const errText = isDone
        ? undefined
        : latest.error?.trim() || (waitExit === 'capped' ? '等待只读借调超时（子单可能仍在后台运行）' : `只读借调未正常完成（${latest.status}）`)
      const status: 'done' | 'failed' | 'cancelled' = isDone ? 'done' : isCancelled ? 'cancelled' : 'failed'

      let copyInfo: { copyPath?: string; copyAbsPath?: string; copyLocation?: 'repo' | 'userdata' } | null = null
      if (rawText && this.ports.persistReportCopy) {
        copyInfo = await this.ports.persistReportCopy({
          sourceTaskId: latest.id,
          workdir: parent.workdir,
          title: latest.title,
          worker: rec.targetName,
          status,
          runId: latest.runId,
          borrowId: rec.id,
          body: rawText,
          finishedAt
        }).catch(() => null)
      }

      const settledRec: BorrowRecord = {
        ...rec,
        status,
        ...(rawText ? { response: clampForStore(rawText) } : {}),
        ...(errText ? { error: errText } : {}),
        updatedAt: finishedAt,
        endedAt: finishedAt
      }
      this.ports.store.upsert(settledRec)
      this.ports.onUpdated?.(settledRec)

      readonlyResults.push({
        borrowId: rec.id,
        targetAgentId: rec.targetAgentId,
        targetName: rec.targetName,
        targetBackend: rec.targetBackend,
        mode: 'readonly',
        grant: item.grant,
        ...(item.reusedIssueGrant ? { reusedIssueGrant: true } : {}),
        ...(item.grantApplied ? { grantApplied: item.grantApplied } : {}),
        ...(item.grantError ? { grantError: item.grantError } : {}),
        childTaskId: latest.id,
        ...(latest.runId ? { sourceRunId: latest.runId } : {}),
        status,
        title: latest.title,
        fullText: escapeProtocolLiterals(rawText || (errText ? `（${errText}）` : '（未返回文字内容）')),
        ...(errText ? { error: errText } : {}),
        ...(copyInfo?.copyPath ? { copyPath: copyInfo.copyPath } : {}),
        ...(copyInfo?.copyAbsPath ? { copyAbsPath: copyInfo.copyAbsPath } : {}),
        ...(copyInfo?.copyLocation ? { copyLocation: copyInfo.copyLocation } : {})
      })
    }

    return { readonlyResults, approvedEdits, rejected }
  }
}
