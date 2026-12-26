// 工作区目录清单（@ 文件引用的补全数据源）+ 文件读取（文件浏览 tab）：纯 fs、零 electron 依赖，可独立冒烟。
// 边界：subdir/path 必须是相对段且不得越出 base；重目录按名单跳过；单目录条目上限防大仓卡顿。
import fs from 'node:fs'
import path from 'node:path'
import type { WorkspaceEntriesResult, WorkspaceFileRead } from '../shared/contracts'
import { classifyPreviewFile, extOfPath, isImageExtension, type WorkspacePreviewMeta } from '../shared/preview'
import { mimeForExt } from './preview-server'

/** 单目录条目上限：超出置 truncated（补全面板照常工作，只是不无限列） */
export const WORKSPACE_LISTING_CAP = 500

/** 重目录跳过名单：这些目录对「给 agent 圈文件上下文」没有价值且动辄上万条 */
export const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.next', 'coverage', 'release', '.agentdeck-worktrees', '.agentdeck-reports'])

function bad(code: WorkspaceEntriesResult['code'], error: string): WorkspaceEntriesResult {
  return { ok: false, code, error, entries: [], truncated: false }
}

/** 列 base/subdir 的直接子项：目录在前文件在后、字典序；不读 .gitignore（名单制跳过重目录） */
export function listWorkspaceEntries(baseDir: string, subdir: string): WorkspaceEntriesResult {
  const relative = subdir.trim().replace(/\\/g, '/')
  if (relative.includes('\0')) return bad('bad-subdir', '子目录路径含空字节')
  if (path.isAbsolute(relative)) return bad('bad-subdir', '子目录必须是相对路径')
  const segments = relative.split('/').filter((segment) => segment.length > 0)
  if (segments.some((segment) => segment === '..')) return bad('bad-subdir', '子目录不允许包含 ..')
  const base = path.resolve(baseDir)
  const target = path.resolve(base, ...segments)
  // 双保险：拼出来的目标必须仍在 base 内（Windows 盘符差异等极端写法在此拦下）
  const containment = path.relative(base, target)
  if (containment.startsWith('..') || path.isAbsolute(containment)) return bad('escapes-root', '子目录越出工作区根目录')
  let dirents: fs.Dirent[]
  try {
    dirents = fs.readdirSync(target, { withFileTypes: true })
  } catch (cause) {
    return bad('list-failed', cause instanceof Error ? cause.message : String(cause))
  }
  const dirs: Array<{ name: string; kind: 'dir' }> = []
  const files: Array<{ name: string; kind: 'file' }> = []
  for (const dirent of dirents) {
    if (dirent.isDirectory()) {
      if (SKIP_DIRS.has(dirent.name)) continue
      dirs.push({ name: dirent.name, kind: 'dir' })
    } else if (dirent.isFile()) {
      files.push({ name: dirent.name, kind: 'file' })
    }
  }
  // 补全面板的字典序按不区分大小写排（README 与 readme 同级时退回码点序保证稳定）
  const byName = (a: { name: string }, b: { name: string }) => {
    const la = a.name.toLowerCase()
    const lb = b.name.toLowerCase()
    if (la !== lb) return la < lb ? -1 : 1
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  }
  const entries = [...dirs.sort(byName), ...files.sort(byName)]
  const truncated = entries.length > WORKSPACE_LISTING_CAP
  return { ok: true, entries: truncated ? entries.slice(0, WORKSPACE_LISTING_CAP) : entries, truncated }
}

/** 文件读取上限：超出拒绝（CodeViewer 分页渲染的上界，也防误点大文件卡 IO） */
export const WORKSPACE_READ_CAP = 512 * 1024
export const WORKSPACE_IMAGE_READ_CAP = 10 * 1024 * 1024

/** 二进制嗅探窗口：前 8KB 出现 NUL 字节即判二进制（git 同款启发式） */
const BINARY_SNIFF = 8 * 1024

/** UTF-16 BOM 识别：FF FE = LE、FE FF = BE（BOM 本身会在解码时剥掉） */
function utf16BomOf(data: Buffer): 'utf-16le' | 'utf-16be' | undefined {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) return 'utf-16le'
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) return 'utf-16be'
  return undefined
}

/** 末尾截断的 UTF-8 多字节序列长度：512KB 截断点落在字符中间时不至于整份文件判成非 UTF-8 */
function trailingPartialUtf8Length(data: Buffer): number {
  const len = data.length
  let lead = len - 1
  while (lead >= 0 && lead >= len - 4 && (data[lead] & 0xc0) === 0x80) lead--
  if (lead < 0) return 0
  const byte = data[lead]
  const need = (byte & 0xe0) === 0xc0 ? 1 : (byte & 0xf0) === 0xe0 ? 2 : (byte & 0xf8) === 0xf0 ? 3 : 0
  return need > 0 && len - 1 - lead < need ? lead : 0
}

/**
 * 文本解码（读文件与二进制嗅探共用）：UTF-16LE/BE 按 BOM 直接解；
 * 无 BOM 先严格 UTF-8（合法 UTF-8 的结果与 BOM 处理保持不变，前导 EF BB BF 一并剥掉），
 * 失败再试 gb18030（中文 Windows 常见编码）；两者都解不动返回 undefined（调用方按现状兜底）。
 */
export function decodeWorkspaceText(data: Buffer): string | undefined {
  const bom16 = utf16BomOf(data)
  if (bom16) return new TextDecoder(bom16).decode(data)
  const strictUtf8 = new TextDecoder('utf-8', { fatal: true })
  try {
    return strictUtf8.decode(data)
  } catch {
    const partial = trailingPartialUtf8Length(data)
    if (partial > 0) {
      try {
        return strictUtf8.decode(data.subarray(0, partial))
      } catch { /* 落到 gb18030 */ }
    }
  }
  try {
    // fatal：gb18030 也解不动的字节（真二进制误入）按现状兜底，不产 U+FFFD 假文本
    return new TextDecoder('gb18030', { fatal: true }).decode(data)
  } catch {
    return undefined
  }
}

function badRead(code: WorkspaceFileRead['code'], error: string, rel: string): WorkspaceFileRead {
  return { ok: false, code, error, path: rel }
}

/** 读 base/relative 的文本内容：realpath 双向解析防符号链接逃逸，512KB 上限，NUL 嗅探拒二进制 */
export function readWorkspaceFile(baseDir: string, relative: string): WorkspaceFileRead {
  const rel = relative.trim().replace(/\\/g, '/')
  if (rel.includes('\0')) return badRead('bad-path', '文件路径含空字节', rel)
  if (path.isAbsolute(rel)) return badRead('bad-path', '文件路径必须是相对路径', rel)
  const segments = rel.split('/').filter((segment) => segment.length > 0)
  if (segments.some((segment) => segment === '..')) return badRead('bad-path', '文件路径不允许包含 ..', rel)
  if (!segments.length) return badRead('bad-path', '文件路径为空', rel)
  const base = fs.realpathSync(fs.existsSync(baseDir) ? baseDir : path.resolve(baseDir))
  const joined = path.resolve(base, ...segments)
  let real: string
  try {
    real = fs.realpathSync(joined)
  } catch {
    return badRead('missing', '文件不存在或不可访问', rel)
  }
  // realpath 后仍在 base 内：符号链接指向工作区外的逃逸在此拦下
  const containment = path.relative(base, real)
  if (containment.startsWith('..') || path.isAbsolute(containment)) return badRead('escapes-root', '文件越出工作区根目录', rel)
  let stat: fs.Stats
  try {
    stat = fs.statSync(real)
  } catch {
    return badRead('missing', '文件不可访问', rel)
  }
  if (!stat.isFile()) return badRead('bad-path', '目标不是普通文件', rel)
  let fd: number | undefined
  try {
    fd = fs.openSync(real, 'r')
    const header = Buffer.alloc(12)
    const h = header.subarray(0, fs.readSync(fd, header, 0, header.length, 0))
    const mime = h.length >= 8 && h.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png'
      : h.length >= 3 && h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff ? 'image/jpeg'
      : h.length >= 6 && (h.subarray(0, 6).toString('ascii') === 'GIF87a' || h.subarray(0, 6).toString('ascii') === 'GIF89a') ? 'image/gif'
      : h.length >= 12 && h.subarray(0, 4).toString('ascii') === 'RIFF' && h.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp'
      : undefined
    const cap = mime ? WORKSPACE_IMAGE_READ_CAP : WORKSPACE_READ_CAP
    if (stat.size > cap) return badRead('too-large', `文件超过 ${mime ? '10MB' : '512KB'} 上限`, rel)
    const buffer = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < buffer.length) {
      const n = fs.readSync(fd, buffer, length, buffer.length - length, length)
      if (!n) break
      length += n
    }
    if (length > cap) return badRead('too-large', '文件超过预览大小上限', rel)
    const data = buffer.subarray(0, length)
    if (length !== stat.size || !data.subarray(0, h.length).equals(h)) return badRead('read-failed', '文件正在变化，请刷新重试', rel)
    if (mime) return { ok: true, path: rel, size: length, image: { mime, base64: data.toString('base64') } }
    // UTF-16 文本按 BOM 剥掉 BOM 后不含 NUL；先看 BOM 再做 NUL 嗅探，避免文本被判成二进制
    if (!utf16BomOf(data) && data.subarray(0, BINARY_SNIFF).includes(0)) return { ok: true, code: 'binary', path: rel, size: length }
    const text = decodeWorkspaceText(data)
    return { ok: true, path: rel, content: text ?? data.toString('utf8'), size: length }
  } catch (cause) {
    return badRead('read-failed', cause instanceof Error ? cause.message : String(cause), rel)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/** 禁止通过「系统默认应用打开」直接执行的可执行脚本/程序扩展名 */
const BLOCKED_EXTERNAL_EXEC_EXTS = new Set([
  'exe', 'bat', 'cmd', 'com', 'msi', 'msp', 'ps1', 'psm1', 'psd1',
  'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'scr', 'pif', 'lnk', 'hta',
  'reg', 'cpl', 'dll', 'sys', 'sh', 'command', 'app', 'run', 'jar'
])

export function isBlockedExternalExec(filePath: string): boolean {
  return BLOCKED_EXTERNAL_EXEC_EXTS.has(extOfPath(filePath))
}

export type SafeWorkspaceFileResult =
  | { ok: true; rel: string; real: string; base: string; stat: fs.Stats }
  | { ok: false; code: 'bad-path' | 'missing' | 'escapes-root'; error: string; rel: string }

/** 校验并解析工作区内普通文件：拒绝绝对路径/空字节/..，经 realpath 双重确认不越出 baseDir */
export function resolveSafeWorkspaceFile(baseDir: string, relative: string): SafeWorkspaceFileResult {
  const rel = relative.trim().replace(/\\/g, '/')
  if (rel.includes('\0')) return { ok: false, code: 'bad-path', error: '文件路径含空字节', rel }
  if (path.isAbsolute(rel)) return { ok: false, code: 'bad-path', error: '文件路径必须是相对路径', rel }
  const segments = rel.split('/').filter((segment) => segment.length > 0)
  if (segments.some((segment) => segment === '..')) return { ok: false, code: 'bad-path', error: '文件路径不允许包含 ..', rel }
  if (!segments.length) return { ok: false, code: 'bad-path', error: '文件路径为空', rel }
  let base: string
  try {
    base = fs.realpathSync(fs.existsSync(baseDir) ? baseDir : path.resolve(baseDir))
  } catch {
    return { ok: false, code: 'missing', error: '工作区目录不可访问', rel }
  }
  const joined = path.resolve(base, ...segments)
  let real: string
  try {
    real = fs.realpathSync(joined)
  } catch {
    return { ok: false, code: 'missing', error: '文件不存在或不可访问', rel }
  }
  const containment = path.relative(base, real)
  if (containment.startsWith('..') || path.isAbsolute(containment)) {
    return { ok: false, code: 'escapes-root', error: '文件越出工作区根目录', rel }
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(real)
  } catch {
    return { ok: false, code: 'missing', error: '文件不可访问', rel }
  }
  if (!stat.isFile()) return { ok: false, code: 'bad-path', error: '目标不是普通文件', rel }
  return { ok: true, rel: segments.join('/'), real, base, stat }
}

const MAX_SIBLING_IMAGES = 200

/** 轻量读取文件元数据与预览分类（不加载整文件到内存；供桌面全类型预览调度使用） */
export function statWorkspaceFile(baseDir: string, relative: string): WorkspacePreviewMeta {
  const resolved = resolveSafeWorkspaceFile(baseDir, relative)
  const fallbackName = relative.trim().replace(/\\/g, '/').split('/').pop() || relative
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code,
      error: resolved.error,
      path: resolved.rel,
      name: fallbackName,
      ext: extOfPath(resolved.rel)
    }
  }
  const { rel, real, stat } = resolved
  const name = rel.split('/').pop() || rel
  const ext = extOfPath(rel)
  let sniffMime: string | undefined
  let isBinary = false
  let fd: number | undefined
  try {
    fd = fs.openSync(real, 'r')
    const sampleSize = Math.min(BINARY_SNIFF, stat.size)
    if (sampleSize > 0) {
      const sample = Buffer.alloc(sampleSize)
      const n = fs.readSync(fd, sample, 0, sampleSize, 0)
      const h = sample.subarray(0, n)
      sniffMime = h.length >= 8 && h.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png'
        : h.length >= 3 && h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff ? 'image/jpeg'
        : h.length >= 6 && (h.subarray(0, 6).toString('ascii') === 'GIF87a' || h.subarray(0, 6).toString('ascii') === 'GIF89a') ? 'image/gif'
        : h.length >= 12 && h.subarray(0, 4).toString('ascii') === 'RIFF' && h.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp'
        : h.length >= 5 && h.subarray(0, 5).toString('ascii') === '%PDF-' ? 'application/pdf'
        : undefined
      // 与 readWorkspaceFile 一致：UTF-16 文本按 BOM 认出，NUL 嗅探只对无 BOM 的内容生效
      isBinary = utf16BomOf(h) ? false : h.includes(0)
    }
  } catch (cause) {
    return {
      ok: false,
      code: 'read-failed',
      error: cause instanceof Error ? cause.message : String(cause),
      path: rel,
      name,
      ext
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }

  const category = classifyPreviewFile(rel, sniffMime, isBinary)
  const mime = sniffMime ?? mimeForExt(ext)
  let siblingImages: string[] | undefined
  if (category === 'image' || category === 'svg') {
    try {
      const parentRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
      const parentDir = path.dirname(real)
      const dirents = fs.readdirSync(parentDir, { withFileTypes: true })
      const imgs: string[] = []
      for (const d of dirents) {
        if (!d.isFile()) continue
        if (isImageExtension(d.name)) {
          imgs.push(parentRel ? `${parentRel}/${d.name}` : d.name)
        }
      }
      imgs.sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
      if (imgs.length > 0) siblingImages = imgs.slice(0, MAX_SIBLING_IMAGES)
    } catch {
      siblingImages = undefined
    }
  }

  return {
    ok: true,
    path: rel,
    name,
    ext,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    mime,
    category,
    isBinary,
    siblingImages
  }
}
