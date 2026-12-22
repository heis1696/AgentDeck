/**
 * C v1 写入范围声明（writeScope / leaderWriteScope）共享纯函数契约（main 与 renderer 共用）。
 *
 * 铁律：
 * - 纯 TypeScript：严禁 import node:*、electron 或 src/main/** 下任何文件；
 * - 所有函数均为无副作用纯函数，平台参数显式可注入以支持跨平台确定性测试；
 * - 仅支持精确文件与尾 `/` 目录前缀，不支持 glob 通配符（方案 §3.2、§5.5.4）。
 */

/** 单条派单声明的写入范围上限（与 MCP schema maxItems 对齐） */
export const WRITE_SCOPE_MAX_ITEMS = 32

export type WriteScopePlatform = 'win32' | 'darwin' | 'linux' | (string & {})

export type WriteScopeEntryKind = 'file' | 'dir'

export type WriteScopeRejectReason =
  | 'not_string'
  | 'empty'
  | 'invalid_chars'
  | 'absolute_path'
  | 'drive_letter'
  | 'parent_traversal'
  | 'wildcard'

export interface WriteScopeNormalizedEntry {
  /** 归一后的仓库相对路径（正斜杠；目录前缀以 `/` 结尾，精确文件无尾 `/`） */
  path: string
  kind: WriteScopeEntryKind
  /** 平台相关比较键：win32 小写折叠，其余平台区分大小写 */
  compareKey: string
}

export interface WriteScopeRejectedItem {
  raw: string
  reason: WriteScopeRejectReason
}

export interface NormalizeWriteScopeOptions {
  platform?: WriteScopePlatform
  maxItems?: number
}

export interface NormalizeWriteScopeResult {
  /** 归一并按平台比较键去重后的路径列表（保序，受 maxItems 截断） */
  entries: string[]
  /** 与 entries 一一对应的结构化条目 */
  items: WriteScopeNormalizedEntry[]
  /** 被拒收的原始条目及原因 */
  rejected: WriteScopeRejectedItem[]
  /** 超出 maxItems 被截断的合法去重条目数 */
  truncated: number
}

export interface WriteScopeOverlap {
  left: string
  right: string
}

/** 零 Node 依赖读取默认运行平台（Node 下取 process.platform，无 process 时回落 linux） */
export function defaultWriteScopePlatform(): WriteScopePlatform {
  const platform = (globalThis as { process?: { platform?: unknown } }).process?.platform
  return typeof platform === 'string' && platform ? platform : 'linux'
}

/** 当前平台是否大小写折叠（仅 win32 折叠） */
export function isWriteScopeCaseFolded(platform: WriteScopePlatform = defaultWriteScopePlatform()): boolean {
  return platform === 'win32'
}

/** 判断已归一路径是否为目录前缀（尾 `/`） */
export function isWriteScopeDir(normalizedPath: string): boolean {
  return normalizedPath.endsWith('/')
}

/** 根据平台生成比较键（win32 折叠小写，其余平台原样） */
export function writeScopeCompareKey(
  normalizedPath: string,
  platform: WriteScopePlatform = defaultWriteScopePlatform()
): string {
  return isWriteScopeCaseFolded(platform) ? normalizedPath.toLowerCase() : normalizedPath
}

const DRIVE_LETTER_RE = /^[A-Za-z]:/
const WILDCARD_RE = /[*?[\]]/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

/**
 * 归一单条写入范围路径：
 * - 反斜杠转 `/`；
 * - 拒绝非字符串、空串、控制字符、绝对路径（含 UNC `\\server\share`）、盘符（如 `C:`）、
 *   父目录穿越段 `..`、通配符 `* ? [ ]`；
 * - 去除 `./` 与重复分隔符；仅剩空段（如 `.`、`./`）按空串拒绝；
 * - 尾 `/`（或末尾段为 `.` 如 `src/a/.`）视为目录前缀并保留尾 `/`；否则视为精确文件。
 */
export function normalizeWriteScopeEntry(
  raw: unknown,
  platform: WriteScopePlatform = defaultWriteScopePlatform()
): { ok: true; entry: WriteScopeNormalizedEntry } | { ok: false; rejected: WriteScopeRejectedItem } {
  if (typeof raw !== 'string') {
    return { ok: false, rejected: { raw: String(raw), reason: 'not_string' } }
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, rejected: { raw, reason: 'invalid_chars' } }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, rejected: { raw, reason: 'empty' } }
  }

  const slashed = trimmed.replace(/\\/g, '/')
  if (DRIVE_LETTER_RE.test(slashed)) {
    return { ok: false, rejected: { raw, reason: 'drive_letter' } }
  }
  if (slashed.startsWith('/')) {
    return { ok: false, rejected: { raw, reason: 'absolute_path' } }
  }
  if (WILDCARD_RE.test(slashed)) {
    return { ok: false, rejected: { raw, reason: 'wildcard' } }
  }

  const hadTrailingSlash = slashed.endsWith('/')
  const rawSegments = slashed.split('/')
  let lastNonEmptySegment = ''
  const segments: string[] = []
  for (const seg of rawSegments) {
    if (seg === '') continue
    lastNonEmptySegment = seg
    if (seg === '.') continue
    if (seg === '..') {
      return { ok: false, rejected: { raw, reason: 'parent_traversal' } }
    }
    segments.push(seg)
  }

  if (segments.length === 0) {
    return { ok: false, rejected: { raw, reason: 'empty' } }
  }

  const isDir = hadTrailingSlash || lastNonEmptySegment === '.'
  const normalizedPath = isDir ? `${segments.join('/')}/` : segments.join('/')
  return {
    ok: true,
    entry: {
      path: normalizedPath,
      kind: isDir ? 'dir' : 'file',
      compareKey: writeScopeCompareKey(normalizedPath, platform)
    }
  }
}

/**
 * 批量归一写入范围声明：
 * - 返回 `{ entries, items, rejected, truncated }`；
 * - 按平台比较键去重（保序，首次写法胜出）；
 * - 合法条目超 `maxItems`（默认 32）时截断并计入 `truncated`；非法项进 `rejected` 而不抛错。
 */
export function normalizeWriteScope(
  rawEntries: readonly unknown[] | null | undefined,
  optionsOrPlatform?: NormalizeWriteScopeOptions | WriteScopePlatform
): NormalizeWriteScopeResult {
  const options: NormalizeWriteScopeOptions = typeof optionsOrPlatform === 'string'
    ? { platform: optionsOrPlatform }
    : (optionsOrPlatform ?? {})
  const platform = options.platform ?? defaultWriteScopePlatform()
  const maxItems = typeof options.maxItems === 'number' && Number.isInteger(options.maxItems) && options.maxItems >= 0
    ? options.maxItems
    : WRITE_SCOPE_MAX_ITEMS

  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    return { entries: [], items: [], rejected: [], truncated: 0 }
  }

  const entries: string[] = []
  const items: WriteScopeNormalizedEntry[] = []
  const rejected: WriteScopeRejectedItem[] = []
  const seenKeys = new Set<string>()
  let truncated = 0

  for (const raw of rawEntries) {
    const res = normalizeWriteScopeEntry(raw, platform)
    if (!res.ok) {
      rejected.push(res.rejected)
      continue
    }
    if (seenKeys.has(res.entry.compareKey)) continue
    seenKeys.add(res.entry.compareKey)
    if (entries.length >= maxItems) {
      truncated += 1
      continue
    }
    entries.push(res.entry.path)
    items.push(res.entry)
  }

  return { entries, items, rejected, truncated }
}

/**
 * 判断两条已归一（或可归一）写入范围条目是否重叠：
 * - 文件 vs 文件：比较键相等；
 * - 目录前缀 vs 文件：文件比较键以目录前缀比较键开头（因目录前缀以 `/` 结尾，`src/a/` 不含 `src/ab`）；
 * - 目录前缀 vs 目录前缀：两者比较键互为前缀（含相等）；
 * - 任一输入非法时返回 `false`。
 */
export function writeScopeEntriesOverlap(
  left: string,
  right: string,
  platform: WriteScopePlatform = defaultWriteScopePlatform()
): boolean {
  const a = normalizeWriteScopeEntry(left, platform)
  const b = normalizeWriteScopeEntry(right, platform)
  if (!a.ok || !b.ok) return false

  const ka = a.entry.compareKey
  const kb = b.entry.compareKey
  if (a.entry.kind === 'file' && b.entry.kind === 'file') {
    return ka === kb
  }
  if (a.entry.kind === 'dir' && b.entry.kind === 'file') {
    return kb.startsWith(ka)
  }
  if (a.entry.kind === 'file' && b.entry.kind === 'dir') {
    return ka.startsWith(kb)
  }
  return ka.startsWith(kb) || kb.startsWith(ka)
}

/** 找出两组写入范围之间所有重叠对（忽略非法项；按去重后的归一路径输出） */
export function findWriteScopeOverlaps(
  leftScope: readonly string[],
  rightScope: readonly string[],
  platform: WriteScopePlatform = defaultWriteScopePlatform()
): WriteScopeOverlap[] {
  const left = normalizeWriteScope(leftScope, { platform, maxItems: Number.MAX_SAFE_INTEGER }).items
  const right = normalizeWriteScope(rightScope, { platform, maxItems: Number.MAX_SAFE_INTEGER }).items
  if (!left.length || !right.length) return []

  const overlaps: WriteScopeOverlap[] = []
  for (const a of left) {
    for (const b of right) {
      let hit = false
      if (a.kind === 'file' && b.kind === 'file') hit = a.compareKey === b.compareKey
      else if (a.kind === 'dir' && b.kind === 'file') hit = b.compareKey.startsWith(a.compareKey)
      else if (a.kind === 'file' && b.kind === 'dir') hit = a.compareKey.startsWith(b.compareKey)
      else hit = a.compareKey.startsWith(b.compareKey) || b.compareKey.startsWith(a.compareKey)
      if (hit) overlaps.push({ left: a.path, right: b.path })
    }
  }
  return overlaps
}

/** 两组写入范围是否存在任意重叠 */
export function writeScopesOverlap(
  leftScope: readonly string[],
  rightScope: readonly string[],
  platform: WriteScopePlatform = defaultWriteScopePlatform()
): boolean {
  return findWriteScopeOverlaps(leftScope, rightScope, platform).length > 0
}

/** 判断某条实际改动文件路径是否落在已声明的写入范围内（供 C v1 回灌越界检查使用） */
export function isPathWithinWriteScope(
  filePath: string,
  declaredScope: readonly string[],
  platform: WriteScopePlatform = defaultWriteScopePlatform()
): boolean {
  const target = normalizeWriteScopeEntry(filePath, platform)
  if (!target.ok || target.entry.kind !== 'file') return false
  const scopeItems = normalizeWriteScope(declaredScope, { platform, maxItems: Number.MAX_SAFE_INTEGER }).items
  for (const item of scopeItems) {
    if (item.kind === 'file' && target.entry.compareKey === item.compareKey) return true
    if (item.kind === 'dir' && target.entry.compareKey.startsWith(item.compareKey)) return true
  }
  return false
}

/** 过滤出超出声明写入范围的改动文件（返回去重后的归一路径；非法改动路径原样保留以避免漏报） */
export function findOutOfScopePaths(
  changedPaths: readonly string[],
  declaredScope: readonly string[],
  platform: WriteScopePlatform = defaultWriteScopePlatform()
): string[] {
  if (!changedPaths.length) return []
  const scopeItems = normalizeWriteScope(declaredScope, { platform, maxItems: Number.MAX_SAFE_INTEGER }).items
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawPath of changedPaths) {
    const parsed = normalizeWriteScopeEntry(rawPath, platform)
    if (!parsed.ok) {
      const trimmed = rawPath.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        out.push(trimmed)
      }
      continue
    }
    const { path: normPath, compareKey } = parsed.entry
    if (seen.has(compareKey)) continue
    let covered = false
    for (const item of scopeItems) {
      if (item.kind === 'file' && compareKey === item.compareKey) {
        covered = true
        break
      }
      if (item.kind === 'dir' && compareKey.startsWith(item.compareKey)) {
        covered = true
        break
      }
    }
    if (!covered) {
      seen.add(compareKey)
      out.push(normPath)
    }
  }
  return out
}

/** 判断两组写入范围声明在当前平台下是否语义相等（无序集合比较，供同批领队范围一致性检查使用） */
export function areWriteScopesEqual(
  leftScope: readonly string[],
  rightScope: readonly string[],
  platform: WriteScopePlatform = defaultWriteScopePlatform()
): boolean {
  const left = normalizeWriteScope(leftScope, { platform, maxItems: Number.MAX_SAFE_INTEGER }).items
  const right = normalizeWriteScope(rightScope, { platform, maxItems: Number.MAX_SAFE_INTEGER }).items
  if (left.length !== right.length) return false
  const leftKeys = new Set(left.map((item) => item.compareKey))
  for (const item of right) {
    if (!leftKeys.has(item.compareKey)) return false
  }
  return true
}
