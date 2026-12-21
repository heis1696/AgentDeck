// 工作区开发规则（Workspace Rules）：主进程纯 Node 存储（全球 + 单仓双层叠加，只由用户编辑）。
// 严禁 import electron；存储根路径（sharedDir）与工作区目录（workdir）均由调用方注入，便于冒烟测试直连。
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { sharedPathKey } from '../shared/path-key'
import {
  WORKSPACE_RULE_MAX_CONTENT_CHARS,
  WORKSPACE_RULE_MAX_TITLE_CHARS,
  WORKSPACE_RULES_MAX_GLOBAL,
  WORKSPACE_RULES_MAX_WORKSPACE,
  isRuleScope,
  isRuleTarget,
  normalizeRuleId,
  resolveEffectiveRules,
  sanitizeRuleText,
  type EffectiveWorkspaceRule,
  type RuleMatchContext,
  type RuleScope,
  type WorkspaceRuleEntry,
  type WorkspaceRuleUpsertInput,
  type WorkspaceRulesListResult,
  type WorkspaceRulesMutationResult
} from '../shared/workspace-rules'
import { escapeProtocolLiterals } from './delegate'
import { resolveWorkspaceMemoryLocation } from './workspace-memory'

const STORE_SCHEMA_VERSION = 1

interface PersistedGlobalRulesFile {
  schemaVersion: number
  updatedAt: number
  rules: WorkspaceRuleEntry[]
}

interface PersistedWorkspaceRulesFile {
  schemaVersion: number
  workspaceRoot: string
  updatedAt: number
  rules: WorkspaceRuleEntry[]
  mutedGlobalIds?: string[]
}

/** 单文件串行写锁队列（key = sharedPathKey(file)） */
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

function resolveGlobalRulesLocation(sharedDir: string): { storageDir: string; storeFile: string } | null {
  if (typeof sharedDir !== 'string' || !sharedDir.trim()) return null
  const storageDir = path.join(path.resolve(sharedDir.trim()), 'rules')
  return {
    storageDir,
    storeFile: path.join(storageDir, 'global-rules.json')
  }
}

function normalizePersistedRule(raw: unknown): WorkspaceRuleEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = normalizeRuleId(r.id)
  if (!id) return null
  const title = sanitizeRuleText(r.title, WORKSPACE_RULE_MAX_TITLE_CHARS, true)
  const content = sanitizeRuleText(r.content, WORKSPACE_RULE_MAX_CONTENT_CHARS, false)
  if (!title || !content) return null
  const target = isRuleTarget(r.target) ? r.target : 'all'
  const now = Date.now()
  return {
    id,
    title,
    content,
    enabled: r.enabled !== false,
    target,
    createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : now,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : now
  }
}

function readGlobalRulesFile(storeFile: string): { ok: true; rules: WorkspaceRuleEntry[] } | { ok: false; error: string } {
  if (!fs.existsSync(storeFile)) return { ok: true, rules: [] }
  try {
    const raw = fs.readFileSync(storeFile, 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedGlobalRulesFile>
    const list = Array.isArray(parsed?.rules) ? parsed.rules : []
    const rules: WorkspaceRuleEntry[] = []
    const seen = new Set<string>()
    for (const item of list) {
      const normalized = normalizePersistedRule(item)
      if (!normalized || seen.has(normalized.id)) continue
      seen.add(normalized.id)
      rules.push(normalized)
    }
    return { ok: true, rules }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '全局规则文件解析失败' }
  }
}

function readWorkspaceRulesFile(storeFile: string): { ok: true; rules: WorkspaceRuleEntry[]; mutedGlobalIds: string[] } | { ok: false; error: string } {
  if (!fs.existsSync(storeFile)) return { ok: true, rules: [], mutedGlobalIds: [] }
  try {
    const raw = fs.readFileSync(storeFile, 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceRulesFile>
    const list = Array.isArray(parsed?.rules) ? parsed.rules : []
    const rules: WorkspaceRuleEntry[] = []
    const seen = new Set<string>()
    for (const item of list) {
      const normalized = normalizePersistedRule(item)
      if (!normalized || seen.has(normalized.id)) continue
      seen.add(normalized.id)
      rules.push(normalized)
    }
    const mutedSet = new Set<string>()
    if (Array.isArray(parsed?.mutedGlobalIds)) {
      for (const rawId of parsed.mutedGlobalIds) {
        const id = normalizeRuleId(rawId)
        if (id) mutedSet.add(id)
      }
    }
    return { ok: true, rules, mutedGlobalIds: [...mutedSet] }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '工作区规则文件解析失败' }
  }
}

function deriveRuleId(title: string, existingIds: Set<string>): string {
  const ascii = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  const base = ascii && /^[a-z0-9]/.test(ascii) ? ascii : 'rule'
  for (let i = 0; i < 8; i++) {
    const candidate = `${base}-${randomBytes(3).toString('hex')}`
    const normalized = normalizeRuleId(candidate)
    if (normalized && !existingIds.has(normalized)) return normalized
  }
  return `rule-${Date.now().toString(36)}`
}

async function resolveScopeStorage(sharedDir: string, workdir: string, scope: RuleScope): Promise<
  | { ok: true; scope: 'global'; storageDir: string; storeFile: string; cap: number }
  | { ok: true; scope: 'workspace'; storageDir: string; storeFile: string; workspaceRoot: string; cap: number }
  | { ok: false; code: 'bad-dir'; error: string }
> {
  if (scope === 'global') {
    const g = resolveGlobalRulesLocation(sharedDir)
    if (!g) return { ok: false, code: 'bad-dir', error: '未配置共享存储目录' }
    return { ok: true, scope: 'global', storageDir: g.storageDir, storeFile: g.storeFile, cap: WORKSPACE_RULES_MAX_GLOBAL }
  }
  const loc = await resolveWorkspaceMemoryLocation(sharedDir, workdir)
  if (!loc) return { ok: false, code: 'bad-dir', error: '工作区目录不可用或未配置共享目录' }
  return {
    ok: true,
    scope: 'workspace',
    storageDir: loc.storageDir,
    storeFile: path.join(loc.storageDir, 'rules.json'),
    workspaceRoot: loc.workspaceRoot,
    cap: WORKSPACE_RULES_MAX_WORKSPACE
  }
}

export async function listWorkspaceRules(sharedDir: string, workdir?: string): Promise<WorkspaceRulesListResult> {
  const globalLoc = resolveGlobalRulesLocation(sharedDir)
  if (!globalLoc) {
    return {
      ok: false,
      code: 'read-failed',
      error: '未配置共享存储目录',
      globalRules: [],
      workspaceRules: [],
      mutedGlobalIds: []
    }
  }
  const gRead = readGlobalRulesFile(globalLoc.storeFile)
  if (!gRead.ok) {
    return {
      ok: false,
      code: 'read-failed',
      error: gRead.error,
      globalStorageDir: globalLoc.storageDir,
      globalRules: [],
      workspaceRules: [],
      mutedGlobalIds: []
    }
  }

  const trimmedWorkdir = typeof workdir === 'string' ? workdir.trim() : ''
  if (!trimmedWorkdir) {
    return {
      ok: true,
      globalStorageDir: globalLoc.storageDir,
      globalRules: gRead.rules,
      workspaceRules: [],
      mutedGlobalIds: []
    }
  }

  const loc = await resolveWorkspaceMemoryLocation(sharedDir, trimmedWorkdir)
  if (!loc) {
    return {
      ok: false,
      code: 'bad-dir',
      error: '工作区目录不可用或不存在',
      globalStorageDir: globalLoc.storageDir,
      globalRules: gRead.rules,
      workspaceRules: [],
      mutedGlobalIds: []
    }
  }
  const wsStoreFile = path.join(loc.storageDir, 'rules.json')
  const wRead = readWorkspaceRulesFile(wsStoreFile)
  if (!wRead.ok) {
    return {
      ok: false,
      code: 'read-failed',
      error: wRead.error,
      workspaceRoot: loc.workspaceRoot,
      storageDir: loc.storageDir,
      globalStorageDir: globalLoc.storageDir,
      globalRules: gRead.rules,
      workspaceRules: [],
      mutedGlobalIds: []
    }
  }
  return {
    ok: true,
    workspaceRoot: loc.workspaceRoot,
    storageDir: loc.storageDir,
    globalStorageDir: globalLoc.storageDir,
    globalRules: gRead.rules,
    workspaceRules: wRead.rules,
    mutedGlobalIds: wRead.mutedGlobalIds
  }
}

export async function upsertWorkspaceRule(
  sharedDir: string,
  workdir: string,
  input: WorkspaceRuleUpsertInput
): Promise<WorkspaceRulesMutationResult> {
  if (!isRuleScope(input?.scope)) {
    return { ok: false, code: 'invalid-input', error: '规则作用域非法（仅支持 global 或 workspace）' }
  }
  const title = sanitizeRuleText(input.title, WORKSPACE_RULE_MAX_TITLE_CHARS, true)
  const content = sanitizeRuleText(input.content, WORKSPACE_RULE_MAX_CONTENT_CHARS, false)
  if (!title || !content) {
    return { ok: false, code: 'invalid-input', error: '规则标题与约束正文均不能为空' }
  }
  let target = input.target ?? 'all'
  if (!isRuleTarget(target)) {
    return { ok: false, code: 'invalid-input', error: '适用角色 target 非法' }
  }

  const storage = await resolveScopeStorage(sharedDir, workdir, input.scope)
  if (!storage.ok) return storage

  let explicitId: string | undefined
  if (input.id !== undefined && String(input.id).trim() !== '') {
    const norm = normalizeRuleId(input.id)
    if (!norm) return { ok: false, code: 'invalid-input', error: '规则 ID 非法，仅支持小写字母、数字与 . _ -' }
    explicitId = norm
  }

  const lockKey = sharedPathKey(storage.storeFile)
  return withWriteLock(lockKey, async () => {
    const read = storage.scope === 'global'
      ? readGlobalRulesFile(storage.storeFile)
      : readWorkspaceRulesFile(storage.storeFile)
    if (!read.ok) return { ok: false, code: 'io-failed', error: read.error }

    const existingIds = new Set(read.rules.map((r) => r.id))
    const ruleId = explicitId ?? deriveRuleId(title, existingIds)
    const idx = read.rules.findIndex((r) => r.id === ruleId)
    if (idx === -1 && read.rules.length >= storage.cap) {
      return {
        ok: false,
        code: 'limit-reached',
        error: `${storage.scope === 'global' ? '全局' : '工作区'}规则数量已达 ${storage.cap} 条上限，请删减或合并既有规则。`
      }
    }

    const now = Date.now()
    const prev = idx >= 0 ? read.rules[idx] : undefined
    const nextEntry: WorkspaceRuleEntry = {
      id: ruleId,
      title,
      content,
      enabled: input.enabled ?? prev?.enabled ?? true,
      target: input.target ?? prev?.target ?? 'all',
      createdAt: prev?.createdAt ?? now,
      updatedAt: now
    }
    const rules = idx >= 0
      ? read.rules.map((r, i) => (i === idx ? nextEntry : r))
      : [nextEntry, ...read.rules]

    try {
      if (storage.scope === 'global') {
        const payload: PersistedGlobalRulesFile = { schemaVersion: STORE_SCHEMA_VERSION, updatedAt: now, rules }
        writeFileAtomic(storage.storeFile, JSON.stringify(payload, null, 2) + '\n')
      } else {
        const wsRead = read as { ok: true; rules: WorkspaceRuleEntry[]; mutedGlobalIds: string[] }
        const payload: PersistedWorkspaceRulesFile = {
          schemaVersion: STORE_SCHEMA_VERSION,
          workspaceRoot: storage.workspaceRoot,
          updatedAt: now,
          rules,
          ...(wsRead.mutedGlobalIds.length ? { mutedGlobalIds: wsRead.mutedGlobalIds } : {})
        }
        writeFileAtomic(storage.storeFile, JSON.stringify(payload, null, 2) + '\n')
      }
    } catch (err) {
      return { ok: false, code: 'io-failed', error: err instanceof Error ? err.message : '写入规则文件失败' }
    }
    return { ok: true, entry: nextEntry }
  })
}

export async function deleteWorkspaceRule(
  sharedDir: string,
  workdir: string,
  scope: RuleScope,
  id: string
): Promise<WorkspaceRulesMutationResult> {
  if (!isRuleScope(scope)) {
    return { ok: false, code: 'invalid-input', error: '规则作用域非法' }
  }
  const normId = normalizeRuleId(id)
  if (!normId) return { ok: false, code: 'invalid-input', error: '规则 ID 非法' }

  const storage = await resolveScopeStorage(sharedDir, workdir, scope)
  if (!storage.ok) return storage

  const lockKey = sharedPathKey(storage.storeFile)
  return withWriteLock(lockKey, async () => {
    const read = storage.scope === 'global'
      ? readGlobalRulesFile(storage.storeFile)
      : readWorkspaceRulesFile(storage.storeFile)
    if (!read.ok) return { ok: false, code: 'io-failed', error: read.error }

    const existing = read.rules.find((r) => r.id === normId)
    if (!existing) return { ok: false, code: 'not-found', error: `未找到规则 "${normId}"` }
    const rules = read.rules.filter((r) => r.id !== normId)
    const now = Date.now()
    try {
      if (storage.scope === 'global') {
        const payload: PersistedGlobalRulesFile = { schemaVersion: STORE_SCHEMA_VERSION, updatedAt: now, rules }
        writeFileAtomic(storage.storeFile, JSON.stringify(payload, null, 2) + '\n')
      } else {
        const wsRead = read as { ok: true; rules: WorkspaceRuleEntry[]; mutedGlobalIds: string[] }
        const payload: PersistedWorkspaceRulesFile = {
          schemaVersion: STORE_SCHEMA_VERSION,
          workspaceRoot: storage.workspaceRoot,
          updatedAt: now,
          rules,
          ...(wsRead.mutedGlobalIds.length ? { mutedGlobalIds: wsRead.mutedGlobalIds } : {})
        }
        writeFileAtomic(storage.storeFile, JSON.stringify(payload, null, 2) + '\n')
      }
    } catch (err) {
      return { ok: false, code: 'io-failed', error: err instanceof Error ? err.message : '写入规则文件失败' }
    }
    return { ok: true, entry: existing }
  })
}

export async function setWorkspaceRuleEnabled(
  sharedDir: string,
  workdir: string,
  scope: RuleScope,
  id: string,
  enabled: boolean
): Promise<WorkspaceRulesMutationResult> {
  if (!isRuleScope(scope)) {
    return { ok: false, code: 'invalid-input', error: '规则作用域非法' }
  }
  const normId = normalizeRuleId(id)
  if (!normId) return { ok: false, code: 'invalid-input', error: '规则 ID 非法' }

  const storage = await resolveScopeStorage(sharedDir, workdir, scope)
  if (!storage.ok) return storage

  const lockKey = sharedPathKey(storage.storeFile)
  return withWriteLock(lockKey, async () => {
    const read = storage.scope === 'global'
      ? readGlobalRulesFile(storage.storeFile)
      : readWorkspaceRulesFile(storage.storeFile)
    if (!read.ok) return { ok: false, code: 'io-failed', error: read.error }

    const idx = read.rules.findIndex((r) => r.id === normId)
    if (idx === -1) return { ok: false, code: 'not-found', error: `未找到规则 "${normId}"` }
    const now = Date.now()
    const updated: WorkspaceRuleEntry = { ...read.rules[idx], enabled: Boolean(enabled), updatedAt: now }
    const rules = read.rules.map((r, i) => (i === idx ? updated : r))
    try {
      if (storage.scope === 'global') {
        const payload: PersistedGlobalRulesFile = { schemaVersion: STORE_SCHEMA_VERSION, updatedAt: now, rules }
        writeFileAtomic(storage.storeFile, JSON.stringify(payload, null, 2) + '\n')
      } else {
        const wsRead = read as { ok: true; rules: WorkspaceRuleEntry[]; mutedGlobalIds: string[] }
        const payload: PersistedWorkspaceRulesFile = {
          schemaVersion: STORE_SCHEMA_VERSION,
          workspaceRoot: storage.workspaceRoot,
          updatedAt: now,
          rules,
          ...(wsRead.mutedGlobalIds.length ? { mutedGlobalIds: wsRead.mutedGlobalIds } : {})
        }
        writeFileAtomic(storage.storeFile, JSON.stringify(payload, null, 2) + '\n')
      }
    } catch (err) {
      return { ok: false, code: 'io-failed', error: err instanceof Error ? err.message : '写入规则文件失败' }
    }
    return { ok: true, entry: updated }
  })
}

export async function setGlobalRuleMuted(
  sharedDir: string,
  workdir: string,
  globalRuleId: string,
  muted: boolean
): Promise<{ ok: boolean; error?: string }> {
  const normId = normalizeRuleId(globalRuleId)
  if (!normId) return { ok: false, error: '全局规则 ID 非法' }
  const storage = await resolveScopeStorage(sharedDir, workdir, 'workspace')
  if (!storage.ok) return { ok: false, error: storage.error }
  if (storage.scope !== 'workspace') return { ok: false, error: '工作区存储解析异常' }

  const lockKey = sharedPathKey(storage.storeFile)
  return withWriteLock(lockKey, async () => {
    const read = readWorkspaceRulesFile(storage.storeFile)
    if (!read.ok) return { ok: false, error: read.error }
    const nextMuted = new Set(read.mutedGlobalIds)
    if (muted) nextMuted.add(normId)
    else nextMuted.delete(normId)
    const now = Date.now()
    const payload: PersistedWorkspaceRulesFile = {
      schemaVersion: STORE_SCHEMA_VERSION,
      workspaceRoot: storage.workspaceRoot,
      updatedAt: now,
      rules: read.rules,
      ...(nextMuted.size ? { mutedGlobalIds: [...nextMuted] } : {})
    }
    try {
      writeFileAtomic(storage.storeFile, JSON.stringify(payload, null, 2) + '\n')
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '写入屏蔽状态失败' }
    }
    return { ok: true }
  })
}

export async function ensureWorkspaceRulesDir(sharedDir: string, workdir?: string, scope?: RuleScope): Promise<string | null> {
  if (scope === 'global' || !workdir?.trim()) {
    const g = resolveGlobalRulesLocation(sharedDir)
    if (!g) return null
    fs.mkdirSync(g.storageDir, { recursive: true })
    return g.storageDir
  }
  const loc = await resolveWorkspaceMemoryLocation(sharedDir, workdir)
  if (!loc) return null
  fs.mkdirSync(loc.storageDir, { recursive: true })
  return loc.storageDir
}

/**
 * 解析对当前任务与角色生效的开发规则（全局 + 工作区叠加，已剔除关闭项与单仓屏蔽项，且对文案执行协议字面量转义）。
 * 规则只由用户编写，但通过 escapeProtocolLiterals 避免用户文本中的 `<delegate>` 等字面量误触 Prompt 嗅探器。
 */
export async function getActiveWorkspaceRules(
  sharedDir: string,
  workdir?: string,
  roleKind?: 'leader' | 'worker' | 'solo' | 'office' | 'council' | 'consult',
  ctx?: RuleMatchContext
): Promise<EffectiveWorkspaceRule[]> {
  const listed = await listWorkspaceRules(sharedDir, workdir)
  if (!listed.ok && listed.globalRules.length === 0) return []
  const effective = resolveEffectiveRules(listed.globalRules, listed.workspaceRules, listed.mutedGlobalIds, roleKind, ctx)
  return effective.map((r) => ({
    ...r,
    title: escapeProtocolLiterals(r.title),
    content: escapeProtocolLiterals(r.content)
  }))
}
