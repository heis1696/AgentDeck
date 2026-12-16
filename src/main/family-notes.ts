// 家族临时备注库（Family Notes）主进程存储：userData/family-notes/<safeKey>.json（原子写，纯 Node，严禁 import electron）。
// - FamilyNoteStore：实现 shared/family 的 FamilyNoteRunnerPort（TaskRunner/MCP 由子单 B 粘合消费），
//   并额外提供用户侧锁定/解锁、Fork 快照拷贝、家族物理删除与订阅广播；
//   主进程 × sidecar 双实例一致性：缓存绑定复合磁盘身份（对方落盘即失效重读），
//   全部写操作经 per-family 文件锁跨进程串行（锁内读最新盘态 → 修改 → 原子落盘，锁外广播）；
// - pruneOrphanFamilyNotes：家族内 Task/Issue 全部清空后的物理回收判定（tasks:delete 与 retention 共用）。
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import {
  FAMILY_NOTES_MAX,
  FAMILY_NOTE_MAX_CHARS,
  buildTaskLookup,
  normalizeFamilyNote,
  normalizeFamilyNoteContent,
  resolveFamilyId,
  type FamilyMeetingLike,
  type FamilyNote,
  type FamilyNoteActor,
  type FamilyNoteMutationResult,
  type FamilyNoteRunnerPort,
  type FamilyNotesSnapshot
} from '../shared/family'
import type { Issue, Task } from '../shared/types'
import { atomicWriteJson, readJsonFile, withFileLock } from './persistence'

const FAMILY_NOTES_SCHEMA_VERSION = 1 as const

interface PersistedFamilyNotesFile {
  schemaVersion: typeof FAMILY_NOTES_SCHEMA_VERSION
  familyId: string
  version: number
  updatedAt: number
  notes: FamilyNote[]
}

export interface FamilyNoteListeners {
  onUpdated?: (snapshot: FamilyNotesSnapshot) => void
  onDeleted?: (familyId: string) => void
}

function emptySnapshot(familyId: string): FamilyNotesSnapshot {
  return { familyId, version: 0, updatedAt: 0, notes: [] }
}

function validateWriteContent(content: unknown): { ok: true; content: string } | (FamilyNoteMutationResult & { ok: false }) {
  const clean = normalizeFamilyNoteContent(content)
  if (!clean) return { ok: false, code: 'invalid-input', error: '备注内容不能为空' }
  if (clean.length > FAMILY_NOTE_MAX_CHARS) {
    return {
      ok: false,
      code: 'invalid-input',
      actualLength: clean.length,
      maxLength: FAMILY_NOTE_MAX_CHARS,
      error: `备注正文超长（当前 ${clean.length} 字，单条上限 ${FAMILY_NOTE_MAX_CHARS} 字），已拒绝写入以避免静默截断。请精简内容、按阶段/主题拆分为多条备注分别写入，或将详细方案落仓库计划文档后仅在备注记路径与核心阶段清单。`
    }
  }
  return { ok: true, content: clean }
}

/**
 * familyId → 安全文件名基名（防路径穿越）：只保留字母/数字/下划线/连字符，其余 UTF-8 字节
 * 按 %XX 十六进制转义（'..'、分隔符、盘符冒号都不在保留集内，穿越写法必然被转义掉）；
 * 转义后为空或超长则退化为 sha256 短哈希（可逆性让位给安全，familyId 本就存于 JSON 文档内）。
 */
function familyNoteSafeKey(familyId: string): string {
  const clean = familyId.trim()
  const escaped = clean.replace(/[^A-Za-z0-9_-]/g, (ch) => {
    const bytes = Buffer.from(ch, 'utf8')
    return [...bytes].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('')
  })
  if (!escaped || escaped.length > 200) return 'fnh_' + createHash('sha256').update(clean).digest('hex').slice(0, 32)
  return escaped
}

export class FamilyNoteStore implements FamilyNoteRunnerPort {
  private readonly dir: string
  /** 内存快照缓存（绑定磁盘身份）：主进程与 sidecar 各持一份实例，任一方落盘即换身份、
   *  对方下次读取必然失效重读——跨进程双实例不再基于过期缓存覆盖彼此的数据 */
  private readonly cache = new Map<string, { snapshot: FamilyNotesSnapshot; identity: string }>()
  private readonly listeners = new Set<FamilyNoteListeners>()

  constructor(userDataDir: string) {
    this.dir = path.join(userDataDir, 'family-notes')
  }

  private fileFor(familyId: string): string {
    return path.join(this.dir, `${familyNoteSafeKey(familyId)}.json`)
  }

  /** 备注文件锁（与 JSON 同目录；listFamilyIds/prune 扫盘只认 .json，不受 .lock 目录影响） */
  private lockFileFor(familyId: string): string {
    fs.mkdirSync(this.dir, { recursive: true })
    return path.join(this.dir, `${familyNoteSafeKey(familyId)}.lock`)
  }

  /** 与 issue-store 同构的复合磁盘身份（dev:ino:size:mtimeNs，bigint stat）；
   *  mtimeNs 避免毫秒内连写撞同身份；不可读/不存在记为 'missing'（与缓存一致即命中空库）。 */
  private fileIdentity(file: string): string {
    try {
      const stat = fs.statSync(file, { bigint: true })
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
    } catch {
      return 'missing'
    }
  }

  /** 容宽容错规范化：坏文档按空库处理（fail-closed），不认不属于本家族的文件内容 */
  private normalizeDoc(raw: unknown, familyId: string): FamilyNotesSnapshot {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptySnapshot(familyId)
    const doc = raw as Partial<PersistedFamilyNotesFile>
    if (typeof doc.familyId !== 'string' || doc.familyId.trim() !== familyId) return emptySnapshot(familyId)
    const seen = new Set<string>()
    const notes: FamilyNote[] = []
    if (Array.isArray(doc.notes)) {
      for (const item of doc.notes) {
        const note = normalizeFamilyNote(item, familyId)
        if (!note || seen.has(note.id)) continue
        seen.add(note.id)
        notes.push(note)
        if (notes.length >= FAMILY_NOTES_MAX) break
      }
    }
    const version = typeof doc.version === 'number' && Number.isInteger(doc.version) && doc.version > 0
      ? doc.version
      : (notes.length ? 1 : 0)
    const updatedAt = typeof doc.updatedAt === 'number' && Number.isFinite(doc.updatedAt) && doc.updatedAt > 0
      ? doc.updatedAt
      : (notes.at(-1)?.updatedAt ?? 0)
    return { familyId, version, updatedAt, notes }
  }

  private load(familyId: string): FamilyNotesSnapshot {
    const file = this.fileFor(familyId)
    const identity = this.fileIdentity(file)
    // 身份与缓存一致才命中：对方实例（主进程 × sidecar）落盘即换身份，此处必然重读
    const cached = this.cache.get(familyId)
    if (cached && cached.identity === identity) return cached.snapshot
    let snapshot: FamilyNotesSnapshot
    try {
      snapshot = this.normalizeDoc(readJsonFile<unknown>(file, undefined), familyId)
    } catch (error) {
      // 损坏文件按空库处理：宁可丢备注也不让一条坏 JSON 拖垮任务运行
      console.error('[FamilyNoteStore] 备注文件读取失败，按空库处理', familyId, error)
      snapshot = emptySnapshot(familyId)
    }
    this.cache.set(familyId, { snapshot, identity })
    return snapshot
  }

  private persist(snapshot: FamilyNotesSnapshot): void {
    const doc: PersistedFamilyNotesFile = {
      schemaVersion: FAMILY_NOTES_SCHEMA_VERSION,
      familyId: snapshot.familyId,
      version: snapshot.version,
      updatedAt: snapshot.updatedAt,
      notes: snapshot.notes
    }
    const file = this.fileFor(snapshot.familyId)
    atomicWriteJson(file, doc, { compact: true })
    // 写后立刻锚定新磁盘身份：紧随其后的读取免重读盘，也不会把本进程写盘误判成对方变更
    this.cache.set(snapshot.familyId, { snapshot, identity: this.fileIdentity(file) })
  }

  private tryPersist(snapshot: FamilyNotesSnapshot): FamilyNoteMutationResult | null {
    try {
      this.persist(snapshot)
      return null
    } catch (error) {
      return { ok: false, code: 'io-failed', error: error instanceof Error ? error.message : '写入家族备注失败' }
    }
  }

  private emitUpdated(snapshot: FamilyNotesSnapshot): void {
    for (const listener of this.listeners) {
      try { listener.onUpdated?.(snapshot) } catch (error) { console.error('[FamilyNoteStore] onUpdated listener failed', error) }
    }
  }

  private emitDeleted(familyId: string): void {
    for (const listener of this.listeners) {
      try { listener.onDeleted?.(familyId) } catch (error) { console.error('[FamilyNoteStore] onDeleted listener failed', error) }
    }
  }

  /** 查看家族当前备注快照（只读；未知家族返回空快照，不落盘） */
  snapshot(familyId: string): FamilyNotesSnapshot {
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    return id ? this.load(id) : emptySnapshot(id)
  }

  /** FamilyNoteRunnerPort 端口语义：用户条目默认锁定，队长条目不锁定 */
  add(familyId: string, content: string, actor: FamilyNoteActor): FamilyNoteMutationResult {
    return this.addWithOptions(familyId, content, actor, { locked: actor.type === 'user' })
  }

  /** 用户侧 IPC 入口：显式携带 locked（用户创建默认锁定，可显式传 false 解锁） */
  addWithOptions(familyId: string, content: string, actor: FamilyNoteActor, options: { locked?: boolean } = {}): FamilyNoteMutationResult {
    if (actor.type === 'worker') return { ok: false, code: 'forbidden', error: '队员无权写入家族临时备注（只读参考，请在交付报告中说明由队长决定是否沉淀）' }
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    if (!id) return { ok: false, code: 'invalid-input', error: 'familyId 不能为空' }
    const validated = validateWriteContent(content)
    if (!validated.ok) return validated
    const clean = validated.content
    const name = typeof actor.name === 'string' && actor.name.trim()
      ? actor.name.trim().slice(0, 64)
      : (actor.type === 'user' ? '用户' : '队长')
    const locked = actor.type === 'user' && options.locked !== false
    let broadcast: FamilyNotesSnapshot | undefined
    // 锁内 load 最新磁盘状态 → 修改 → 落盘；锁外广播。双实例并发写以文件锁串行，
    // 且 load 按磁盘身份命中，杜绝基于过期缓存覆盖对方刚写入的数据
    const result = withFileLock(this.lockFileFor(id), (): FamilyNoteMutationResult => {
      const snapshot = this.load(id)
      if (snapshot.notes.length >= FAMILY_NOTES_MAX) {
        return { ok: false, code: 'limit-reached', error: `该家族临时备注已达 ${FAMILY_NOTES_MAX} 条上限，请先删减` }
      }
      const now = Date.now()
      const note: FamilyNote = {
        id: 'fn_' + randomBytes(6).toString('hex'),
        familyId: id,
        content: clean,
        authorType: actor.type,
        authorName: name,
        ...(typeof actor.agentId === 'string' && actor.agentId.trim() ? { authorAgentId: actor.agentId.trim().slice(0, 120) } : {}),
        ...(typeof actor.taskId === 'string' && actor.taskId.trim() ? { sourceTaskId: actor.taskId.trim().slice(0, 120) } : {}),
        ...(typeof actor.issueId === 'string' && actor.issueId.trim() ? { sourceIssueId: actor.issueId.trim().slice(0, 120) } : {}),
        ...(typeof actor.stageLabel === 'string' && actor.stageLabel.trim() ? { stageLabel: actor.stageLabel.trim().slice(0, 40) } : {}),
        createdAt: now,
        updatedAt: now,
        ...(locked ? { locked: true } : {})
      }
      const next: FamilyNotesSnapshot = { familyId: id, version: snapshot.version + 1, updatedAt: now, notes: [...snapshot.notes, note] }
      const failure = this.tryPersist(next)
      if (failure) return failure
      broadcast = next
      return { ok: true, note, snapshot: next }
    })
    if (broadcast) this.emitUpdated(broadcast)
    return result
  }

  update(familyId: string, noteId: string, content: string, actor: FamilyNoteActor): FamilyNoteMutationResult {
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    const key = typeof noteId === 'string' ? noteId.trim() : ''
    if (!id || !key) return { ok: false, code: 'invalid-input', error: 'familyId 与 noteId 不能为空' }
    if (actor.type === 'worker') return { ok: false, code: 'forbidden', error: '队员无权修改家族临时备注（只读参考，请在交付报告中说明由队长决定是否沉淀）' }
    const validated = validateWriteContent(content)
    if (!validated.ok) return validated
    const clean = validated.content
    let broadcast: FamilyNotesSnapshot | undefined
    const result = withFileLock(this.lockFileFor(id), (): FamilyNoteMutationResult => {
      const snapshot = this.load(id)
      const note = snapshot.notes.find((item) => item.id === key)
      if (!note) return { ok: false, code: 'not-found', error: '未找到该家族备注' }
      if (actor.type === 'leader' && note.locked === true) return { ok: false, code: 'locked', error: '该条目已由用户锁定，仅用户可修改或删除' }
      const now = Date.now()
      const updatedBy = typeof actor.name === 'string' && actor.name.trim() ? actor.name.trim().slice(0, 64) : undefined
      const next: FamilyNotesSnapshot = {
        familyId: id,
        version: snapshot.version + 1,
        updatedAt: now,
        notes: snapshot.notes.map((item) => (item.id === key
          ? { ...item, content: clean, updatedAt: now, ...(updatedBy ? { updatedBy } : {}) }
          : item))
      }
      const failure = this.tryPersist(next)
      if (failure) return failure
      broadcast = next
      return { ok: true, note: next.notes.find((item) => item.id === key), snapshot: next }
    })
    if (broadcast) this.emitUpdated(broadcast)
    return result
  }

  remove(familyId: string, noteId: string, actor: FamilyNoteActor): FamilyNoteMutationResult {
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    const key = typeof noteId === 'string' ? noteId.trim() : ''
    if (!id || !key) return { ok: false, code: 'invalid-input', error: 'familyId 与 noteId 不能为空' }
    if (actor.type === 'worker') return { ok: false, code: 'forbidden', error: '队员无权删除家族临时备注（只读参考，请在交付报告中说明由队长决定是否沉淀）' }
    let broadcast: FamilyNotesSnapshot | undefined
    const result = withFileLock(this.lockFileFor(id), (): FamilyNoteMutationResult => {
      const snapshot = this.load(id)
      const note = snapshot.notes.find((item) => item.id === key)
      if (!note) return { ok: false, code: 'not-found', error: '未找到该家族备注' }
      if (actor.type === 'leader' && note.locked === true) return { ok: false, code: 'locked', error: '该条目已由用户锁定，仅用户可修改或删除' }
      const now = Date.now()
      const next: FamilyNotesSnapshot = {
        familyId: id,
        version: snapshot.version + 1,
        updatedAt: now,
        notes: snapshot.notes.filter((item) => item.id !== key)
      }
      const failure = this.tryPersist(next)
      if (failure) return failure
      broadcast = next
      return { ok: true, snapshot: next }
    })
    if (broadcast) this.emitUpdated(broadcast)
    return result
  }

  /** 锁定/解锁：仅用户本人可调用（队长/队员一律 forbidden） */
  toggleLock(familyId: string, noteId: string, locked: boolean, actor: FamilyNoteActor): FamilyNoteMutationResult {
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    const key = typeof noteId === 'string' ? noteId.trim() : ''
    if (!id || !key) return { ok: false, code: 'invalid-input', error: 'familyId 与 noteId 不能为空' }
    if (actor.type !== 'user') return { ok: false, code: 'forbidden', error: '仅用户可锁定或解锁家族备注' }
    let broadcast: FamilyNotesSnapshot | undefined
    const result = withFileLock(this.lockFileFor(id), (): FamilyNoteMutationResult => {
      const snapshot = this.load(id)
      if (!snapshot.notes.some((item) => item.id === key)) return { ok: false, code: 'not-found', error: '未找到该家族备注' }
      const now = Date.now()
      const updatedBy = typeof actor.name === 'string' && actor.name.trim() ? actor.name.trim().slice(0, 64) : undefined
      const next: FamilyNotesSnapshot = {
        familyId: id,
        version: snapshot.version + 1,
        updatedAt: now,
        notes: snapshot.notes.map((item) => {
          if (item.id !== key) return item
          const toggled: FamilyNote = { ...item, updatedAt: now, ...(updatedBy ? { updatedBy } : {}) }
          if (locked === true) toggled.locked = true
          else delete toggled.locked
          return toggled
        })
      }
      const failure = this.tryPersist(next)
      if (failure) return failure
      broadcast = next
      return { ok: true, note: next.notes.find((item) => item.id === key), snapshot: next }
    })
    if (broadcast) this.emitUpdated(broadcast)
    return result
  }

  /** Fork 可选拷贝：原家族无备注返回 null；有备注则深拷贝生成新 noteId、改写 familyId，
   *  保留原作者/内容/locked 标记并落盘返回新快照（两家族此后独立演进互不污染）。
   *  写入目标族加文件锁（只锁写侧一把锁，避免双家族交叉拷贝的两锁次序死锁）。 */
  copyFamily(fromFamilyId: string, toFamilyId: string): FamilyNotesSnapshot | null {
    const from = typeof fromFamilyId === 'string' ? fromFamilyId.trim() : ''
    const to = typeof toFamilyId === 'string' ? toFamilyId.trim() : ''
    if (!from || !to || from === to) return null
    let broadcast: FamilyNotesSnapshot | undefined
    const copied = withFileLock(this.lockFileFor(to), (): FamilyNotesSnapshot | null => {
      const source = this.load(from)
      if (!source.notes.length) return null
      const now = Date.now()
      const snapshot: FamilyNotesSnapshot = {
        familyId: to,
        version: 1,
        updatedAt: now,
        notes: source.notes.map((note) => ({ ...note, id: 'fn_' + randomBytes(6).toString('hex'), familyId: to }))
      }
      const failure = this.tryPersist(snapshot)
      if (failure) throw new Error(failure.error ?? '写入家族备注失败')
      broadcast = snapshot
      return snapshot
    })
    if (broadcast) this.emitUpdated(broadcast)
    return copied
  }

  /** 物理删除家族备注库文件并清缓存；确有文件被删时触发删除监听并返回 true */
  deleteFamily(familyId: string): boolean {
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    if (!id) return false
    let existed = false
    withFileLock(this.lockFileFor(id), (): boolean => {
      try {
        fs.unlinkSync(this.fileFor(id))
        existed = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.error('[FamilyNoteStore] 备注文件删除失败', id, error)
          return false
        }
      }
      this.cache.delete(id)
      return existed
    })
    if (existed) this.emitDeleted(id)
    return existed
  }

  /** 现存家族清单（逐文件读 familyId 权威值；目录缺失/不可读返回空表） */
  listFamilyIds(): string[] {
    let entries: string[]
    try {
      entries = fs.readdirSync(this.dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[FamilyNoteStore] 备注目录读取失败', error)
      return []
    }
    const ids = new Set<string>()
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue
      try {
        const raw: unknown = readJsonFile(path.join(this.dir, entry), undefined)
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        const familyId = (raw as { familyId?: unknown }).familyId
        if (typeof familyId === 'string' && familyId.trim()) ids.add(familyId.trim())
      } catch (error) {
        console.error('[FamilyNoteStore] 备注文件读取失败（清单跳过）', entry, error)
      }
    }
    return [...ids]
  }

  /** 订阅变更广播（更新/删除）；返回退订函数 */
  subscribe(listeners: FamilyNoteListeners): () => void {
    this.listeners.add(listeners)
    return () => { this.listeners.delete(listeners) }
  }
}

/**
 * 家族物理回收：对每个候选 familyId，检查剩余 Task 与剩余 Issue 是否已无任何存活记录；
 * 已清空则调用 store.deleteFamily 物理销毁其备注库文件并回调 onDeleted。返回实际回收的
 * familyId 列表。
 * 存活收集双保险（防 tasks:delete 删父单后误删仍有存活后代的家族）：
 * - 显式 task.familyId 直接占族（父子链被删断也能保命）；
 * - resolveFamilyId 回溯根归族（传入 meetingsById 时，脑内会议成员经 meetingId 保护会议家族）。
 * meetingsById 可选：既有 4/5 参调用 100% 向后兼容。
 */
export function pruneOrphanFamilyNotes(
  candidateFamilyIds: Iterable<string>,
  remainingTasks: readonly Task[],
  remainingIssues: readonly Issue[],
  store: Pick<FamilyNoteStore, 'deleteFamily'>,
  onDeleted?: (familyId: string) => void,
  meetingsById?: ReadonlyMap<string, FamilyMeetingLike>
): string[] {
  const live = new Set<string>()
  const byId = buildTaskLookup(remainingTasks)
  for (const task of remainingTasks) {
    const direct = typeof task.familyId === 'string' ? task.familyId.trim() : ''
    if (direct) live.add(direct)
    const familyId = resolveFamilyId(task, byId, meetingsById).trim()
    if (familyId) live.add(familyId)
  }
  for (const issue of remainingIssues) {
    const familyId = typeof issue.familyId === 'string' && issue.familyId.trim() ? issue.familyId.trim() : issue.id
    if (familyId) live.add(familyId)
  }
  const pruned: string[] = []
  const seen = new Set<string>()
  for (const candidate of candidateFamilyIds) {
    const familyId = typeof candidate === 'string' ? candidate.trim() : ''
    if (!familyId || seen.has(familyId)) continue
    seen.add(familyId)
    if (live.has(familyId)) continue
    if (store.deleteFamily(familyId)) {
      pruned.push(familyId)
      onDeleted?.(familyId)
    }
  }
  return pruned
}
