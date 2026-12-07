// 工作区避坑记忆（Workspace Memory）：主进程纯 Node 存储、路径归一与双锚点鲜度计算。
// 严禁 import electron；存储根路径（sharedDir）与工作区目录（workdir）均由调用方注入，便于冒烟测试直连。
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import {
  WORKSPACE_MEMORY_MAX_CONTENT_CHARS,
  WORKSPACE_MEMORY_MAX_CONTEXT_ENTRIES,
  WORKSPACE_MEMORY_MAX_ENTRIES,
  WORKSPACE_MEMORY_MAX_REFS,
  WORKSPACE_MEMORY_MAX_TITLE_CHARS,
  isAgentWritableMemoryCategory,
  isMemoryCategory,
  normalizeMemoryId,
  normalizeMemoryRefPath,
  type MemoryActor,
  type MemoryCategory,
  type MemoryRefAnchor,
  type WorkspaceMemoryEntry,
  type WorkspaceMemoryEntryView,
  type WorkspaceMemoryFreshness,
  type WorkspaceMemoryIndexItem,
  type WorkspaceMemoryListResult,
  type WorkspaceMemoryMutationResult,
  type WorkspaceMemoryUpsertInput
} from '../shared/workspace-memory'
import { sharedPathKey } from '../shared/path-key'
import { runGit, worktreeAvailability } from './git'

const MAX_REF_FILE_BYTES = 2 * 1024 * 1024
const GIT_PROBE_TIMEOUT_MS = 3_000
const STORE_SCHEMA_VERSION = 1

interface PersistedMemoryFile {
  schemaVersion: number
  workspaceRoot: string
  updatedAt: number
  entries: WorkspaceMemoryEntry[]
}

export interface WorkspaceMemoryLocation {
  workspaceRoot: string
  workspaceKey: string
  storageDir: string
  storeFile: string
}

/** 单工作区串行写锁队列（key = sharedPathKey(storeFile)） */
const writeQueues = new Map<string, Promise<unknown>>()

function withWriteLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(lockKey) ?? Promise.resolve()
  const run = prev.then(task, task)
  const settled = run.then(() => undefined, () => undefined)
  writeQueues.set(lockKey, settled)
  void settled.finally(() => {
    if (writeQueues.get(lockKey) === settled) writeQueues.delete(lockKey)
  })
  return run
}

function writeFileAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, file)
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch {}
    throw err
  }
}

function validDir(dir: string): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof dir !== 'string' || !dir.trim()) return { ok: false, error: '工作区路径为空' }
  const target = dir.trim()
  if (target.includes('\0')) return { ok: false, error: '工作区路径含空字节' }
  try {
    const stat = fs.statSync(target)
    if (!stat.isDirectory()) return { ok: false, error: '工作区路径不是目录' }
    return { ok: true, value: path.resolve(target) }
  } catch {
    return { ok: false, error: '工作区目录不存在或不可访问' }
  }
}

function workspaceSlug(workspaceRoot: string): string {
  const base = path.basename(workspaceRoot).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return (base || 'workspace').slice(0, 32)
}

/** 解析工作区记忆存储位置：自动把隔离 worktree 归一到主仓库根路径。 */
export async function resolveWorkspaceMemoryLocation(sharedDir: string, workdir: string): Promise<WorkspaceMemoryLocation | null> {
  if (typeof sharedDir !== 'string' || !sharedDir.trim()) return null
  const checked = validDir(workdir)
  if (!checked.ok) return null
  const wt = await worktreeAvailability(checked.value)
  const workspaceRoot = wt.available && wt.repoDir ? path.resolve(wt.repoDir) : checked.value
  const workspaceKey = sharedPathKey(workspaceRoot)
  const hash8 = createHash('sha256').update(workspaceKey, 'utf8').digest('hex').slice(0, 8)
  const storageDir = path.join(path.resolve(sharedDir.trim()), 'memories', `${workspaceSlug(workspaceRoot)}-${hash8}`)
  return {
    workspaceRoot,
    workspaceKey,
    storageDir,
    storeFile: path.join(storageDir, 'memories.json')
  }
}

/** 解析并校验关联文件仍在工作区内（防绝对路径 / .. / 符号链接逃逸）。 */
function resolveSafeRefPath(workdir: string, relRef: string): { rel: string; abs: string } | null {
  const rel = normalizeMemoryRefPath(relRef)
  if (!rel) return null
  const baseAbs = path.resolve(workdir)
  const targetAbs = path.resolve(baseAbs, rel)
  const diff = path.relative(baseAbs, targetAbs)
  if (!diff || diff.startsWith('..') || path.isAbsolute(diff)) return null
  if (fs.existsSync(targetAbs)) {
    try {
      const realBase = fs.realpathSync(baseAbs)
      const realTarget = fs.realpathSync(targetAbs)
      const realDiff = path.relative(realBase, realTarget)
      if (!realDiff || realDiff.startsWith('..') || path.isAbsolute(realDiff)) return null
    } catch {
      return null
    }
  }
  return { rel, abs: targetAbs }
}

function hashFilePrefix12(absFile: string): { ok: true; hash: string } | { ok: false; reason: 'missing' | 'not-file' | 'too-large' | 'read-error' } {
  try {
    const stat = fs.statSync(absFile)
    if (!stat.isFile()) return { ok: false, reason: 'not-file' }
    if (stat.size > MAX_REF_FILE_BYTES) return { ok: false, reason: 'too-large' }
    const buf = fs.readFileSync(absFile)
    return { ok: true, hash: createHash('sha256').update(buf).digest('hex').slice(0, 12) }
  } catch {
    return { ok: false, reason: 'missing' }
  }
}

async function readHeadCommit(workdir: string): Promise<string | undefined> {
  const res = await runGit(workdir, ['rev-parse', 'HEAD'], GIT_PROBE_TIMEOUT_MS)
  if (!res.ok) return undefined
  const sha = res.stdout.trim()
  return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : undefined
}

async function computeRefAnchors(
  workdir: string,
  rawRefs: string[] | undefined
): Promise<{ ok: true; refs: string[]; anchors: MemoryRefAnchor[]; anchoredCommit?: string } | { ok: false; error: string }> {
  if (!rawRefs?.length) {
    return { ok: true, refs: [], anchors: [], anchoredCommit: await readHeadCommit(workdir) }
  }
  const refs: string[] = []
  const seen = new Set<string>()
  for (const item of rawRefs) {
    const safe = resolveSafeRefPath(workdir, item)
    if (!safe) {
      return { ok: false, error: `关联文件路径非法或越出工作区：${String(item)}` }
    }
    if (seen.has(safe.rel)) continue
    seen.add(safe.rel)
    refs.push(safe.rel)
  }
  if (refs.length > WORKSPACE_MEMORY_MAX_REFS) {
    return { ok: false, error: `单条记忆关联文件不得超过 ${WORKSPACE_MEMORY_MAX_REFS} 个` }
  }
  const anchors: MemoryRefAnchor[] = []
  for (const rel of refs) {
    const abs = path.resolve(workdir, rel)
    const hashed = hashFilePrefix12(abs)
    if (!hashed.ok) {
      const reasonText = hashed.reason === 'too-large'
        ? '文件超过 2MB 上限'
        : hashed.reason === 'not-file'
          ? '目标不是普通文件'
          : '文件不存在或不可读'
      return { ok: false, error: `关联文件无效（${rel}）：${reasonText}` }
    }
    anchors.push({ path: rel, sha256: hashed.hash })
  }
  return { ok: true, refs, anchors, anchoredCommit: await readHeadCommit(workdir) }
}

/** 评估单条记忆的实时鲜度：无变动时零 git 调用、免疫 rebase；变动时按需统计提交漂移。 */
export async function evaluateEntryFreshness(workdir: string, entry: WorkspaceMemoryEntry): Promise<WorkspaceMemoryFreshness> {
  if (!entry.refs.length) return { state: 'fresh' }
  const missingRefs: string[] = []
  const changedRefs: string[] = []
  for (const rel of entry.refs) {
    const safe = resolveSafeRefPath(workdir, rel)
    if (!safe) {
      missingRefs.push(rel)
      continue
    }
    const hashed = hashFilePrefix12(safe.abs)
    if (!hashed.ok) {
      missingRefs.push(rel)
      continue
    }
    const anchor = entry.anchors.find((a) => a.path === rel)
    if (!anchor || anchor.sha256 !== hashed.hash) {
      changedRefs.push(rel)
    }
  }
  if (missingRefs.length > 0) {
    return {
      state: 'broken',
      missingRefs,
      ...(changedRefs.length > 0 ? { changedRefs } : {})
    }
  }
  if (changedRefs.length === 0) {
    return { state: 'fresh' }
  }
  let driftCommits: number | undefined
  if (entry.anchoredCommit) {
    const rev = await runGit(workdir, ['rev-list', '--count', `${entry.anchoredCommit}..HEAD`, '--', ...changedRefs], GIT_PROBE_TIMEOUT_MS)
    if (rev.ok) {
      const parsed = Number.parseInt(rev.stdout.trim(), 10)
      if (Number.isFinite(parsed) && parsed > 0) driftCommits = parsed
    }
  }
  return {
    state: 'drifted',
    changedRefs,
    ...(driftCommits !== undefined ? { driftCommits } : {})
  }
}

function normalizePersistedEntry(raw: unknown): WorkspaceMemoryEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = normalizeMemoryId(r.id)
  if (!id || !isMemoryCategory(r.category)) return null
  const title = typeof r.title === 'string' ? r.title.trim() : ''
  const content = typeof r.content === 'string' ? r.content.trim() : ''
  if (!title || !content) return null
  const refs = Array.isArray(r.refs)
    ? r.refs.map((item) => normalizeMemoryRefPath(item)).filter((v): v is string => !!v)
    : []
  const anchors: MemoryRefAnchor[] = Array.isArray(r.anchors)
    ? r.anchors
        .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object' && !Array.isArray(a))
        .map((a) => ({ path: normalizeMemoryRefPath(a.path) ?? '', sha256: typeof a.sha256 === 'string' ? a.sha256 : '' }))
        .filter((a) => a.path && a.sha256)
    : []
  const actorRaw = r.updatedBy && typeof r.updatedBy === 'object' ? (r.updatedBy as Record<string, unknown>) : {}
  const updatedBy: MemoryActor = {
    kind: actorRaw.kind === 'user' ? 'user' : 'agent',
    label: typeof actorRaw.label === 'string' && actorRaw.label.trim() ? actorRaw.label.trim() : 'unknown',
    ...(typeof actorRaw.taskId === 'string' && actorRaw.taskId.trim() ? { taskId: actorRaw.taskId.trim() } : {})
  }
  return {
    id,
    category: r.category,
    title,
    content,
    refs,
    anchors,
    ...(typeof r.anchoredCommit === 'string' && r.anchoredCommit.trim() ? { anchoredCommit: r.anchoredCommit.trim() } : {}),
    pinned: r.pinned === true,
    createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : Date.now(),
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now(),
    updatedBy
  }
}

function readPersistedEntries(storeFile: string): { ok: true; entries: WorkspaceMemoryEntry[] } | { ok: false; error: string } {
  if (!fs.existsSync(storeFile)) return { ok: true, entries: [] }
  try {
    const raw = fs.readFileSync(storeFile, 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedMemoryFile>
    const list = Array.isArray(parsed?.entries) ? parsed.entries : []
    const entries: WorkspaceMemoryEntry[] = []
    const seen = new Set<string>()
    for (const item of list) {
      const normalized = normalizePersistedEntry(item)
      if (!normalized || seen.has(normalized.id)) continue
      seen.add(normalized.id)
      entries.push(normalized)
    }
    return { ok: true, entries }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '记忆文件解析失败' }
  }
}

function sortEntries(entries: WorkspaceMemoryEntryView[]): WorkspaceMemoryEntryView[] {
  return [...entries].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
    return a.id.localeCompare(b.id)
  })
}

function deriveMemoryId(title: string, existingIds: Set<string>): string {
  const ascii = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  const base = ascii && /^[a-z0-9]/.test(ascii) ? ascii : 'mem'
  for (let i = 0; i < 8; i++) {
    const candidate = `${base}-${randomBytes(3).toString('hex')}`
    const normalized = normalizeMemoryId(candidate)
    if (normalized && !existingIds.has(normalized)) return normalized
  }
  return `mem-${Date.now().toString(36)}`
}

export async function listWorkspaceMemories(sharedDir: string, workdir: string): Promise<WorkspaceMemoryListResult> {
  const loc = await resolveWorkspaceMemoryLocation(sharedDir, workdir)
  if (!loc) {
    return { ok: false, code: 'bad-dir', error: '工作区目录不可用或未配置共享目录', entries: [] }
  }
  const read = readPersistedEntries(loc.storeFile)
  if (!read.ok) {
    return { ok: false, code: 'read-failed', error: read.error, workspaceRoot: loc.workspaceRoot, storageDir: loc.storageDir, entries: [] }
  }
  const freshnessWorkdir = path.resolve(workdir)
  const views = await Promise.all(
    read.entries.map(async (entry): Promise<WorkspaceMemoryEntryView> => ({
      ...entry,
      freshness: await evaluateEntryFreshness(freshnessWorkdir, entry)
    }))
  )
  return {
    ok: true,
    workspaceRoot: loc.workspaceRoot,
    storageDir: loc.storageDir,
    entries: sortEntries(views)
  }
}

export async function getWorkspaceMemoryIndex(sharedDir: string, workdir: string): Promise<WorkspaceMemoryIndexItem[]> {
  const listed = await listWorkspaceMemories(sharedDir, workdir)
  if (!listed.ok) return []
  return listed.entries.map((entry) => ({
    id: entry.id,
    category: entry.category,
    title: entry.title,
    refs: entry.refs,
    pinned: entry.pinned,
    freshness: entry.freshness,
    updatedAt: entry.updatedAt,
    updatedBy: entry.updatedBy
  }))
}

export async function readWorkspaceMemories(
  sharedDir: string,
  workdir: string,
  ids: string[]
): Promise<{ ok: boolean; error?: string; entries: WorkspaceMemoryEntryView[]; missingIds: string[] }> {
  const loc = await resolveWorkspaceMemoryLocation(sharedDir, workdir)
  if (!loc) return { ok: false, error: '工作区目录不可用或未配置共享目录', entries: [], missingIds: [] }
  const read = readPersistedEntries(loc.storeFile)
  if (!read.ok) return { ok: false, error: read.error, entries: [], missingIds: [] }
  const byId = new Map(read.entries.map((e) => [e.id, e]))
  const freshnessWorkdir = path.resolve(workdir)
  const entries: WorkspaceMemoryEntryView[] = []
  const missingIds: string[] = []
  const seen = new Set<string>()
  for (const rawId of ids) {
    const id = normalizeMemoryId(rawId)
    if (!id) {
      missingIds.push(String(rawId))
      continue
    }
    if (seen.has(id)) continue
    seen.add(id)
    const hit = byId.get(id)
    if (hit) {
      entries.push({ ...hit, freshness: await evaluateEntryFreshness(freshnessWorkdir, hit) })
    } else {
      missingIds.push(id)
    }
  }
  return { ok: true, entries, missingIds }
}

export async function searchWorkspaceMemories(
  sharedDir: string,
  workdir: string,
  opts: { query?: string; category?: MemoryCategory } = {}
): Promise<{ ok: boolean; error?: string; entries: WorkspaceMemoryEntryView[] }> {
  const listed = await listWorkspaceMemories(sharedDir, workdir)
  if (!listed.ok) return { ok: false, error: listed.error, entries: [] }
  const terms = typeof opts.query === 'string'
    ? opts.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    : []
  const filtered = listed.entries.filter((entry) => {
    if (opts.category && entry.category !== opts.category) return false
    if (terms.length === 0) return true
    const haystack = `${entry.id}\n${entry.title}\n${entry.content}\n${entry.refs.join('\n')}`.toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
  return { ok: true, entries: filtered }
}

export interface UpsertWorkspaceMemoryOptions {
  /** 单次运行期新建条数限流（仅对新建条目生效，更新已有条目不占额度；在写锁内原子校验，免疫并发 tool calls 竞态） */
  createBudget?: {
    limit: number
    used: () => number
    onCreate?: () => void
  }
}

export async function upsertWorkspaceMemory(
  sharedDir: string,
  workdir: string,
  input: WorkspaceMemoryUpsertInput,
  actor: MemoryActor,
  opts?: UpsertWorkspaceMemoryOptions
): Promise<WorkspaceMemoryMutationResult> {
  const loc = await resolveWorkspaceMemoryLocation(sharedDir, workdir)
  if (!loc) return { ok: false, code: 'bad-dir', error: '工作区目录不可用或未配置共享目录' }
  if (!input || typeof input !== 'object') return { ok: false, code: 'invalid-input', error: '记忆参数无效' }
  if (!isMemoryCategory(input.category)) {
    return { ok: false, code: 'invalid-input', error: 'category 必须是 pitfall | decision | preference | context 之一' }
  }
  if (actor.kind === 'agent' && !isAgentWritableMemoryCategory(input.category)) {
    return {
      ok: false,
      code: 'category-restricted',
      error: 'context（背景）分类仅限用户手动维护，Agent 不可写入。若为跨任务复用的外部环境坑点或隐性限制，请改用 pitfall 或 decision；若为项目背景/代码结构说明，请勿写入记忆。'
    }
  }
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  const content = typeof input.content === 'string' ? input.content.trim() : ''
  if (!title) return { ok: false, code: 'invalid-input', error: '标题不能为空' }
  if ([...title].length > WORKSPACE_MEMORY_MAX_TITLE_CHARS) {
    return { ok: false, code: 'invalid-input', error: `标题长度不能超过 ${WORKSPACE_MEMORY_MAX_TITLE_CHARS} 字` }
  }
  if (!content) return { ok: false, code: 'invalid-input', error: '正文不能为空' }
  if ([...content].length > WORKSPACE_MEMORY_MAX_CONTENT_CHARS) {
    return { ok: false, code: 'invalid-input', error: `正文长度不能超过 ${WORKSPACE_MEMORY_MAX_CONTENT_CHARS} 字` }
  }
  let explicitId: string | null = null
  if (typeof input.id === 'string' && input.id.trim()) {
    explicitId = normalizeMemoryId(input.id)
    if (!explicitId) {
      return { ok: false, code: 'invalid-input', error: 'id 格式非法：仅允许小写字母、数字、点、下划线和连字符，且以字母或数字开头（最长 64 字符）' }
    }
  }
  const freshnessWorkdir = path.resolve(workdir)
  const lockKey = sharedPathKey(loc.storeFile)
  return withWriteLock(lockKey, async () => {
    const read = readPersistedEntries(loc.storeFile)
    if (!read.ok) return { ok: false, code: 'io-failed', error: read.error }
    const entries = [...read.entries]
    const existingIds = new Set(entries.map((e) => e.id))
    const targetId = explicitId ?? deriveMemoryId(title, existingIds)
    const idx = entries.findIndex((e) => e.id === targetId)
    const existing = idx >= 0 ? entries[idx] : undefined
    if (actor.kind === 'agent' && existing?.category === 'context') {
      return { ok: false, code: 'category-restricted', error: `记忆条目 "${targetId}" 为用户维护的 context（背景）条目，Agent 不可修改。` }
    }
    if (existing?.pinned && actor.kind === 'agent') {
      return { ok: false, code: 'pinned', error: `记忆条目 "${targetId}" 已被用户锁定（pinned），Agent 不可修改。` }
    }
    if (!existing && opts?.createBudget && opts.createBudget.used() >= opts.createBudget.limit) {
      return {
        ok: false,
        code: 'run-limit-reached',
        error: `本任务已新建 ${opts.createBudget.limit} 条工作区记忆（单次任务新建上限 ${opts.createBudget.limit} 条）。请只保留最高价值的避坑经验，或传入已有条目 id 合并更新。`
      }
    }
    if (!existing && entries.length >= WORKSPACE_MEMORY_MAX_ENTRIES) {
      return {
        ok: false,
        code: 'limit-reached',
        error: `当前工作区记忆已达上限（${WORKSPACE_MEMORY_MAX_ENTRIES} 条），请先清理或合并旧条目。`
      }
    }
    const anchored = await computeRefAnchors(freshnessWorkdir, input.refs)
    if (!anchored.ok) return { ok: false, code: 'invalid-input', error: anchored.error }

    const now = Date.now()
    const nextPinned = actor.kind === 'user' && typeof input.pinned === 'boolean'
      ? input.pinned
      : (existing?.pinned ?? false)
    const nextEntry: WorkspaceMemoryEntry = {
      id: targetId,
      category: input.category,
      title,
      content,
      refs: anchored.refs,
      anchors: anchored.anchors,
      ...(anchored.anchoredCommit ? { anchoredCommit: anchored.anchoredCommit } : {}),
      pinned: nextPinned,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      updatedBy: {
        kind: actor.kind,
        label: actor.label.trim() || (actor.kind === 'user' ? '用户' : 'Agent'),
        ...(actor.taskId ? { taskId: actor.taskId } : {})
      }
    }
    if (idx >= 0) entries[idx] = nextEntry
    else entries.push(nextEntry)

    const payload: PersistedMemoryFile = {
      schemaVersion: STORE_SCHEMA_VERSION,
      workspaceRoot: loc.workspaceRoot,
      updatedAt: now,
      entries
    }
    try {
      writeFileAtomic(loc.storeFile, JSON.stringify(payload, null, 2) + '\n')
    } catch (err) {
      return { ok: false, code: 'io-failed', error: err instanceof Error ? err.message : '写入记忆文件失败' }
    }
    if (!existing) opts?.createBudget?.onCreate?.()
    const contextCount = entries.filter((e) => e.category === 'context').length
    const warning = input.category === 'context' && contextCount > WORKSPACE_MEMORY_MAX_CONTEXT_ENTRIES
      ? `context 类记忆当前已达 ${contextCount} 条（建议不超过 ${WORKSPACE_MEMORY_MAX_CONTEXT_ENTRIES} 条），可适时清理过期上下文。`
      : undefined
    return {
      ok: true,
      created: !existing,
      ...(warning ? { warning } : {}),
      entry: {
        ...nextEntry,
        freshness: await evaluateEntryFreshness(freshnessWorkdir, nextEntry)
      }
    }
  })
}

export async function deleteWorkspaceMemory(
  sharedDir: string,
  workdir: string,
  id: string,
  actor: MemoryActor
): Promise<WorkspaceMemoryMutationResult> {
  const loc = await resolveWorkspaceMemoryLocation(sharedDir, workdir)
  if (!loc) return { ok: false, code: 'bad-dir', error: '工作区目录不可用或未配置共享目录' }
  const normId = normalizeMemoryId(id)
  if (!normId) return { ok: false, code: 'invalid-input', error: '记忆条目 id 非法' }
  const lockKey = sharedPathKey(loc.storeFile)
  return withWriteLock(lockKey, async () => {
    const read = readPersistedEntries(loc.storeFile)
    if (!read.ok) return { ok: false, code: 'io-failed', error: read.error }
    const idx = read.entries.findIndex((e) => e.id === normId)
    if (idx === -1) return { ok: false, code: 'not-found', error: `未找到记忆条目 "${normId}"` }
    const existing = read.entries[idx]
    if (actor.kind === 'agent' && existing.category === 'context') {
      return { ok: false, code: 'category-restricted', error: `记忆条目 "${normId}" 为用户维护的 context（背景）条目，Agent 不可删除。` }
    }
    if (existing.pinned && actor.kind === 'agent') {
      return { ok: false, code: 'pinned', error: `记忆条目 "${normId}" 已被用户锁定（pinned），Agent 不可删除。` }
    }
    const nextEntries = read.entries.filter((e) => e.id !== normId)
    const now = Date.now()
    const payload: PersistedMemoryFile = {
      schemaVersion: STORE_SCHEMA_VERSION,
      workspaceRoot: loc.workspaceRoot,
      updatedAt: now,
      entries: nextEntries
    }
    try {
      writeFileAtomic(loc.storeFile, JSON.stringify(payload, null, 2) + '\n')
    } catch (err) {
      return { ok: false, code: 'io-failed', error: err instanceof Error ? err.message : '写入记忆文件失败' }
    }
    return {
      ok: true,
      entry: { ...existing, freshness: { state: 'fresh' } }
    }
  })
}

export async function setWorkspaceMemoryPinned(
  sharedDir: string,
  workdir: string,
  id: string,
  pinned: boolean
): Promise<WorkspaceMemoryMutationResult> {
  const loc = await resolveWorkspaceMemoryLocation(sharedDir, workdir)
  if (!loc) return { ok: false, code: 'bad-dir', error: '工作区目录不可用或未配置共享目录' }
  const normId = normalizeMemoryId(id)
  if (!normId) return { ok: false, code: 'invalid-input', error: '记忆条目 id 非法' }
  const freshnessWorkdir = path.resolve(workdir)
  const lockKey = sharedPathKey(loc.storeFile)
  return withWriteLock(lockKey, async () => {
    const read = readPersistedEntries(loc.storeFile)
    if (!read.ok) return { ok: false, code: 'io-failed', error: read.error }
    const idx = read.entries.findIndex((e) => e.id === normId)
    if (idx === -1) return { ok: false, code: 'not-found', error: `未找到记忆条目 "${normId}"` }
    const now = Date.now()
    const updated: WorkspaceMemoryEntry = {
      ...read.entries[idx],
      pinned: Boolean(pinned),
      updatedAt: now,
      updatedBy: { kind: 'user', label: '用户' }
    }
    const entries = [...read.entries]
    entries[idx] = updated
    const payload: PersistedMemoryFile = {
      schemaVersion: STORE_SCHEMA_VERSION,
      workspaceRoot: loc.workspaceRoot,
      updatedAt: now,
      entries
    }
    try {
      writeFileAtomic(loc.storeFile, JSON.stringify(payload, null, 2) + '\n')
    } catch (err) {
      return { ok: false, code: 'io-failed', error: err instanceof Error ? err.message : '写入记忆文件失败' }
    }
    return {
      ok: true,
      entry: { ...updated, freshness: await evaluateEntryFreshness(freshnessWorkdir, updated) }
    }
  })
}

export async function ensureWorkspaceMemoryDir(sharedDir: string, workdir: string): Promise<string | null> {
  const loc = await resolveWorkspaceMemoryLocation(sharedDir, workdir)
  if (!loc) return null
  fs.mkdirSync(loc.storageDir, { recursive: true })
  return loc.storageDir
}
