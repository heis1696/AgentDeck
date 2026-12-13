// 家族临时备注库（Family Notes）主进程存储：userData/family-notes/<safeKey>.json（原子写，纯 Node，严禁 import electron）。
// - FamilyNoteStore：实现 shared/family 的 FamilyNoteRunnerPort（TaskRunner/MCP 由子单 B 粘合消费），
//   并额外提供用户侧锁定/解锁、Fork 快照拷贝、家族物理删除与订阅广播；
// - pruneOrphanFamilyNotes：家族内 Task/Issue 全部清空后的物理回收判定（tasks:delete 与 retention 共用）。
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import {
  FAMILY_NOTES_MAX,
  buildTaskLookup,
  normalizeFamilyNote,
  resolveFamilyId,
  sanitizeFamilyNoteContent,
  type FamilyNote,
  type FamilyNoteActor,
  type FamilyNoteMutationResult,
  type FamilyNoteRunnerPort,
  type FamilyNotesSnapshot
} from '../shared/family'
import type { Issue, Task } from '../shared/types'
import { atomicWriteJson, readJsonFile } from './persistence'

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
  /** 内存快照缓存：写路径串行（全同步），读路径命中免重读盘 */
  private readonly cache = new Map<string, FamilyNotesSnapshot>()
  private readonly listeners = new Set<FamilyNoteListeners>()

  constructor(userDataDir: string) {
    this.dir = path.join(userDataDir, 'family-notes')
  }

  private fileFor(familyId: string): string {
    return path.join(this.dir, `${familyNoteSafeKey(familyId)}.json`)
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
    const cached = this.cache.get(familyId)
    if (cached) return cached
    let snapshot: FamilyNotesSnapshot
    try {
      snapshot = this.normalizeDoc(readJsonFile<unknown>(this.fileFor(familyId), undefined), familyId)
    } catch (error) {
      // 损坏文件按空库处理：宁可丢备注也不让一条坏 JSON 拖垮任务运行
      console.error('[FamilyNoteStore] 备注文件读取失败，按空库处理', familyId, error)
      snapshot = emptySnapshot(familyId)
    }
    this.cache.set(familyId, snapshot)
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
    atomicWriteJson(this.fileFor(snapshot.familyId), doc, { compact: true })
    this.cache.set(snapshot.familyId, snapshot)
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

  /** FamilyNoteRunnerPort 端口语义：用户条目默认锁定，队长/队员条目不锁定 */
  add(familyId: string, content: string, actor: FamilyNoteActor): FamilyNoteMutationResult {
    return this.addWithOptions(familyId, content, actor, { locked: actor.type === 'user' })
  }

  /** 用户侧 IPC 入口：显式携带 locked（用户创建默认锁定，可显式传 false 解锁） */
  addWithOptions(familyId: string, content: string, actor: FamilyNoteActor, options: { locked?: boolean } = {}): FamilyNoteMutationResult {
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    if (!id) return { ok: false, code: 'invalid-input', error: 'familyId 不能为空' }
    const clean = sanitizeFamilyNoteContent(content)
    if (!clean) return { ok: false, code: 'invalid-input', error: '备注内容不能为空' }
    const snapshot = this.load(id)
    if (snapshot.notes.length >= FAMILY_NOTES_MAX) {
      return { ok: false, code: 'limit-reached', error: `该家族临时备注已达 ${FAMILY_NOTES_MAX} 条上限，请先删减` }
    }
    const now = Date.now()
    const name = typeof actor.name === 'string' && actor.name.trim()
      ? actor.name.trim().slice(0, 64)
      : (actor.type === 'user' ? '用户' : actor.type === 'leader' ? '队长' : '队员')
    const locked = actor.type === 'user' && options.locked !== false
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
    this.emitUpdated(next)
    return { ok: true, note, snapshot: next }
  }

  update(familyId: string, noteId: string, content: string, actor: FamilyNoteActor): FamilyNoteMutationResult {
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    const key = typeof noteId === 'string' ? noteId.trim() : ''
    if (!id || !key) return { ok: false, code: 'invalid-input', error: 'familyId 与 noteId 不能为空' }
    if (actor.type === 'worker') return { ok: false, code: 'forbidden', error: '队员仅可新增家族临时备注，无权修改或删除已有条目' }
    const clean = sanitizeFamilyNoteContent(content)
    if (!clean) return { ok: false, code: 'invalid-input', error: '备注内容不能为空' }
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
    this.emitUpdated(next)
    return { ok: true, note: next.notes.find((item) => item.id === key), snapshot: next }
  }

  remove(familyId: string, noteId: string, actor: FamilyNoteActor): FamilyNoteMutationResult {
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    const key = typeof noteId === 'string' ? noteId.trim() : ''
    if (!id || !key) return { ok: false, code: 'invalid-input', error: 'familyId 与 noteId 不能为空' }
    if (actor.type === 'worker') return { ok: false, code: 'forbidden', error: '队员仅可新增家族临时备注，无权修改或删除已有条目' }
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
    this.emitUpdated(next)
    return { ok: true, snapshot: next }
  }

  /** 锁定/解锁：仅用户本人可调用（队长/队员一律 forbidden） */
  toggleLock(familyId: string, noteId: string, locked: boolean, actor: FamilyNoteActor): FamilyNoteMutationResult {
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    const key = typeof noteId === 'string' ? noteId.trim() : ''
    if (!id || !key) return { ok: false, code: 'invalid-input', error: 'familyId 与 noteId 不能为空' }
    if (actor.type !== 'user') return { ok: false, code: 'forbidden', error: '仅用户可锁定或解锁家族备注' }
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
    this.emitUpdated(next)
    return { ok: true, note: next.notes.find((item) => item.id === key), snapshot: next }
  }

  /** Fork 可选拷贝：原家族无备注返回 null；有备注则深拷贝生成新 noteId、改写 familyId，
   *  保留原作者/内容/locked 标记并落盘返回新快照（两家族此后独立演进互不污染）。 */
  copyFamily(fromFamilyId: string, toFamilyId: string): FamilyNotesSnapshot | null {
    const from = typeof fromFamilyId === 'string' ? fromFamilyId.trim() : ''
    const to = typeof toFamilyId === 'string' ? toFamilyId.trim() : ''
    if (!from || !to || from === to) return null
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
    this.emitUpdated(snapshot)
    return snapshot
  }

  /** 物理删除家族备注库文件并清缓存；确有文件被删时触发删除监听并返回 true */
  deleteFamily(familyId: string): boolean {
    const id = typeof familyId === 'string' ? familyId.trim() : ''
    if (!id) return false
    let existed = false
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
 * 家族物理回收：对每个候选 familyId，检查剩余 Task（resolveFamilyId）与剩余 Issue
 * （issue.familyId ?? issue.id）是否已无任何存活记录；已清空则调用 store.deleteFamily
 * 物理销毁其备注库文件并回调 onDeleted。返回实际回收的 familyId 列表。
 */
export function pruneOrphanFamilyNotes(
  candidateFamilyIds: Iterable<string>,
  remainingTasks: readonly Task[],
  remainingIssues: readonly Issue[],
  store: Pick<FamilyNoteStore, 'deleteFamily'>,
  onDeleted?: (familyId: string) => void
): string[] {
  const live = new Set<string>()
  const byId = buildTaskLookup(remainingTasks)
  for (const task of remainingTasks) {
    const familyId = resolveFamilyId(task, byId).trim()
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
