/**
 * 工作区避坑记忆共享契约与纯校验函数（主进程 / 渲染层 / 冒烟测试共用）。
 * 纯 TypeScript：严禁 import node:*、electron、main 或 renderer。
 */

export const MEMORY_CATEGORIES = ['pitfall', 'decision', 'preference', 'context'] as const
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number]
export const AGENT_WRITABLE_MEMORY_CATEGORIES = ['pitfall', 'decision', 'preference'] as const
export type AgentWritableMemoryCategory = (typeof AGENT_WRITABLE_MEMORY_CATEGORIES)[number]
export type MemoryFreshnessState = 'fresh' | 'drifted' | 'broken'

export const WORKSPACE_MEMORY_MAX_ENTRIES = 30
export const WORKSPACE_MEMORY_MAX_CONTEXT_ENTRIES = 5
export const WORKSPACE_MEMORY_MAX_CREATES_PER_RUN = 2
export const WORKSPACE_MEMORY_MAX_TITLE_CHARS = 120
export const WORKSPACE_MEMORY_MAX_CONTENT_CHARS = 1500
export const WORKSPACE_MEMORY_MAX_REFS = 5
export const WORKSPACE_MEMORY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const WORKSPACE_MEMORY_REF_MAX_CHARS = 240

export interface MemoryRefAnchor {
  path: string
  sha256: string
}

export interface MemoryActor {
  kind: 'user' | 'agent'
  label: string
  taskId?: string
}

export interface WorkspaceMemoryEntry {
  id: string
  category: MemoryCategory
  title: string
  content: string
  refs: string[]
  anchors: MemoryRefAnchor[]
  anchoredCommit?: string
  pinned: boolean
  createdAt: number
  updatedAt: number
  updatedBy: MemoryActor
}

export interface WorkspaceMemoryFreshness {
  state: MemoryFreshnessState
  missingRefs?: string[]
  changedRefs?: string[]
  driftCommits?: number
}

export type WorkspaceMemoryEntryView = WorkspaceMemoryEntry & {
  freshness: WorkspaceMemoryFreshness
}

export interface WorkspaceMemoryIndexItem {
  id: string
  category: MemoryCategory
  title: string
  refs: string[]
  pinned: boolean
  freshness: WorkspaceMemoryFreshness
  updatedAt: number
  updatedBy: MemoryActor
}

export interface WorkspaceMemoryUpsertInput {
  id?: string
  category: MemoryCategory
  title: string
  content: string
  refs?: string[]
  pinned?: boolean
}

export interface WorkspaceMemoryListResult {
  ok: boolean
  code?: 'bad-dir' | 'read-failed'
  error?: string
  workspaceRoot?: string
  storageDir?: string
  entries: WorkspaceMemoryEntryView[]
}

export interface WorkspaceMemoryMutationResult {
  ok: boolean
  code?: 'bad-dir' | 'invalid-input' | 'category-restricted' | 'pinned' | 'limit-reached' | 'run-limit-reached' | 'not-found' | 'io-failed'
  error?: string
  warning?: string
  created?: boolean
  entry?: WorkspaceMemoryEntryView
}

const CATEGORY_SET = new Set<string>(MEMORY_CATEGORIES)
const AGENT_WRITABLE_CATEGORY_SET = new Set<string>(AGENT_WRITABLE_MEMORY_CATEGORIES)

export function isMemoryCategory(value: unknown): value is MemoryCategory {
  return typeof value === 'string' && CATEGORY_SET.has(value)
}

export function isAgentWritableMemoryCategory(value: unknown): value is AgentWritableMemoryCategory {
  return typeof value === 'string' && AGENT_WRITABLE_CATEGORY_SET.has(value)
}

/** 校验并规范化记忆条目 id：小写 trim 后匹配 ^[a-z0-9][a-z0-9._-]{0,63}$ */
export function normalizeMemoryId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  return WORKSPACE_MEMORY_ID_PATTERN.test(normalized) ? normalized : null
}

/**
 * 校验并规范化关联文件的仓库相对路径：
 * 统一分隔符为 `/`、剥离前导 `./`、拒绝空字节/绝对路径/Windows 盘符/`..` 段/超长路径。
 */
export function normalizeMemoryRefPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || trimmed.length > WORKSPACE_MEMORY_REF_MAX_CHARS) return null
  // 拒绝 Windows 盘符（含 C:foo 相对盘符写法）与 UNC / 根路径
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) return null
  const unified = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  const stripped = unified.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  if (!stripped || stripped === '.') return null
  const segments = stripped.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null
  return stripped
}
