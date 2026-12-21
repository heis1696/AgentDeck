import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { sanitizeGitOutput, type GitOutputEntry } from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'

const MAX_ENTRIES = 200
const MAX_LOG_BYTES = 32 * 1024
const LOG_HEAD_RATIO = 0.25
const MAX_COMMAND_BYTES = 8 * 1024
const MAX_BACKUP_BYTES = 2 * 1024 * 1024
const MAX_BACKUPS = 30
const OMISSION_MARKER_RESERVE_BYTES = 48
const MAX_ACTIVE_LINE_CHARS = 64 * 1024
const PROGRESS_STAGE_PREFIX_RE = /^(?:remote:\s*)?(Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Writing objects|Updating files|Checking out files|Filtering content):/i
const GENERIC_PROGRESS_STAGE_RE = /^(?:remote:\s*)?([A-Za-z][A-Za-z0-9 _-]{1,36}):\s*(?:\d{1,3}%\s*\(|\d+(?:,\s*done\.?)?\s*$)/i
const REBASING_STAGE_PREFIX_RE = /^Rebasing\s*\(/i
const backupQueues = new Map<string, Promise<void>>()

function repoKey(repoDir: string): string {
  if (!repoDir.trim()) throw new Error('Repository directory is required')
  return sharedPathKey(path.resolve(repoDir))
}

function utf8PrefixBuffer(bytes: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0)
  if (bytes.length <= maxBytes) return bytes
  let start = maxBytes - 1
  let steps = 0
  while (start > 0 && steps < 3 && (bytes[start] & 0xc0) === 0x80) {
    start--
    steps++
  }
  const lead = bytes[start]
  let seqLen = 1
  if ((lead & 0x80) === 0) seqLen = 1
  else if ((lead & 0xe0) === 0xc0) seqLen = 2
  else if ((lead & 0xf0) === 0xe0) seqLen = 3
  else if ((lead & 0xf8) === 0xf0) seqLen = 4
  return start + seqLen > maxBytes ? bytes.subarray(0, start) : bytes.subarray(0, maxBytes)
}

function utf8SuffixBuffer(bytes: Buffer, maxBytes: number): Buffer {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || !bytes.length) return Buffer.alloc(0)
  let start = bytes.length > maxBytes ? bytes.length - maxBytes : 0
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
  return bytes.subarray(start)
}

function clipUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  return new StringDecoder('utf8').write(bytes.subarray(0, maxBytes))
}

const EXISTING_OMISSION_MARKER_RE = /\n\.\.\. \(omitted (\d+) bytes\) \.\.\.\n/

/** 首尾保留截断（Head + Tail Window）：默认保留前 25%（8 KB）+ 省略标记 + 后 75%（24 KB），严格遵守 UTF-8 字符边界 */
export function clipHeadTailUtf8(value: string, maxBytes: number, headRatio = LOG_HEAD_RATIO): string {
  if (!value) return ''
  if (maxBytes === Infinity) return value
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return ''
  const limit = Math.floor(maxBytes)
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= limit) return value
  if (limit < 96) return utf8SuffixBuffer(bytes, limit).toString('utf8')
  const usable = Math.max(2, limit - OMISSION_MARKER_RESERVE_BYTES)
  const headBudget = Math.max(1, Math.floor(usable * headRatio))
  const tailBudget = Math.max(1, usable - headBudget)

  // 若输入已含首尾省略标记（例如 sanitizeLog 脱敏扩容后触发二次截断），合并折叠两端并累加省略字节数，严禁腰斩原标记
  const existing = EXISTING_OMISSION_MARKER_RE.exec(value)
  if (existing && existing.index !== undefined) {
    const existingHeadBytes = Buffer.from(value.slice(0, existing.index), 'utf8')
    const existingTailBytes = Buffer.from(value.slice(existing.index + existing[0].length), 'utf8')
    const priorOmitted = Number.parseInt(existing[1], 10) || 0
    const head = utf8PrefixBuffer(existingHeadBytes, headBudget)
    const tail = utf8SuffixBuffer(existingTailBytes, tailBudget)
    const omitted = priorOmitted + (existingHeadBytes.length - head.length) + (existingTailBytes.length - tail.length)
    return `${head.toString('utf8')}\n... (omitted ${omitted} bytes) ...\n${tail.toString('utf8')}`
  }

  const head = utf8PrefixBuffer(bytes, headBudget)
  const tail = utf8SuffixBuffer(bytes, tailBudget)
  const omitted = bytes.length - head.length - tail.length
  if (omitted <= 0) return value
  return `${head.toString('utf8')}\n... (omitted ${omitted} bytes) ...\n${tail.toString('utf8')}`
}

/** 有界内存首尾窗口文本缓冲：未超 maxBytes 原样保留，超限后冻结头部并环形保留尾部，保证末尾报错不丢 */
export class HeadTailTextBuffer {
  private readonly maxBytes: number
  private readonly headRatio: number
  private readonly headBudget: number
  private readonly tailBudget: number
  private totalBytes = 0
  private overflowed = false
  private rawChunks: Buffer[] = []
  private headBuf: Buffer = Buffer.alloc(0)
  private tailChunks: Buffer[] = []
  private tailBytes = 0

  constructor(maxBytes: number, headRatio = LOG_HEAD_RATIO) {
    this.maxBytes = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0
    this.headRatio = Number.isFinite(headRatio) ? Math.min(0.9, Math.max(0.05, headRatio)) : LOG_HEAD_RATIO
    if (this.maxBytes < 96) {
      this.headBudget = 0
      this.tailBudget = this.maxBytes
    } else {
      const usable = Math.max(2, this.maxBytes - OMISSION_MARKER_RESERVE_BYTES)
      this.headBudget = Math.max(1, Math.floor(usable * headRatio))
      this.tailBudget = Math.max(1, usable - this.headBudget)
    }
  }

  get truncated(): boolean {
    return this.overflowed || (this.maxBytes <= 0 && this.totalBytes > 0)
  }

  get byteLength(): number {
    return this.totalBytes
  }

  get hasContent(): boolean {
    return this.totalBytes > 0
  }

  append(text: string): void {
    if (!text) return
    const buf = Buffer.from(text, 'utf8')
    if (!buf.length) return
    this.totalBytes += buf.length
    if (this.maxBytes <= 0) {
      this.overflowed = true
      return
    }
    if (!this.overflowed) {
      if (this.totalBytes <= this.maxBytes) {
        this.rawChunks.push(buf)
        return
      }
      this.overflowed = true
      const combined = this.rawChunks.length ? Buffer.concat([...this.rawChunks, buf]) : buf
      this.rawChunks = []
      this.headBuf = this.headBudget > 0 ? Buffer.from(utf8PrefixBuffer(combined, this.headBudget)) : Buffer.alloc(0)
      const tailSlice = this.tailBudget > 0 ? combined.subarray(Math.max(this.headBuf.length, combined.length - this.tailBudget)) : Buffer.alloc(0)
      if (tailSlice.length) {
        const copy = Buffer.from(tailSlice)
        this.tailChunks = [copy]
        this.tailBytes = copy.length
      }
      return
    }
    if (this.tailBudget <= 0) return
    if (buf.length >= this.tailBudget) {
      const copy = Buffer.from(buf.subarray(buf.length - this.tailBudget))
      this.tailChunks = [copy]
      this.tailBytes = copy.length
      return
    }
    this.tailChunks.push(buf)
    this.tailBytes += buf.length
    this.trimTail()
  }

  private trimTail(): void {
    while (this.tailChunks.length > 1 && this.tailBytes - this.tailChunks[0].length >= this.tailBudget) {
      const dropped = this.tailChunks.shift()!
      this.tailBytes -= dropped.length
    }
    if (this.tailBytes > this.tailBudget && this.tailChunks.length > 0) {
      const excess = this.tailBytes - this.tailBudget
      this.tailChunks[0] = this.tailChunks[0].subarray(excess)
      this.tailBytes = this.tailBudget
    }
    if (this.tailChunks.length > 256) {
      const compacted = Buffer.concat(this.tailChunks)
      this.tailChunks = [compacted]
      this.tailBytes = compacted.length
    }
  }

  private formatOverflow(tailRaw: Buffer, totalBytes: number): string {
    if (this.maxBytes <= 0) return ''
    const tailValid = utf8SuffixBuffer(tailRaw, this.tailBudget)
    if (!this.headBuf.length) return tailValid.toString('utf8')
    const omitted = Math.max(0, totalBytes - this.headBuf.length - tailValid.length)
    if (omitted <= 0) return `${this.headBuf.toString('utf8')}${tailValid.toString('utf8')}`
    return `${this.headBuf.toString('utf8')}\n... (omitted ${omitted} bytes) ...\n${tailValid.toString('utf8')}`
  }

  toString(): string {
    if (this.maxBytes <= 0 || this.totalBytes === 0) return ''
    if (!this.overflowed) return Buffer.concat(this.rawChunks).toString('utf8')
    const tailRaw = this.tailChunks.length === 1 ? this.tailChunks[0] : Buffer.concat(this.tailChunks)
    return this.formatOverflow(tailRaw, this.totalBytes)
  }

  previewWithExtra(extra: string): string {
    if (!extra) return this.toString()
    if (this.maxBytes <= 0) return ''
    const extraBuf = Buffer.from(extra, 'utf8')
    if (!this.overflowed) {
      const base = this.rawChunks.length ? Buffer.concat(this.rawChunks).toString('utf8') : ''
      if (this.totalBytes + extraBuf.length <= this.maxBytes) return base + extra
      return clipHeadTailUtf8(base + extra, this.maxBytes, this.headRatio)
    }
    const tailCombined = this.tailChunks.length ? Buffer.concat([...this.tailChunks, extraBuf]) : extraBuf
    return this.formatOverflow(tailCombined, this.totalBytes + extraBuf.length)
  }
}

function extractFoldStageKey(line: string): string | undefined {
  const trimmed = line.trimStart()
  if (!trimmed) return undefined
  const known = PROGRESS_STAGE_PREFIX_RE.exec(trimmed)
  if (known) return known[1].toLowerCase()
  if (REBASING_STAGE_PREFIX_RE.test(trimmed)) return 'rebasing'
  const generic = GENERIC_PROGRESS_STAGE_RE.exec(trimmed)
  if (generic) return generic[1].trim().toLowerCase()
  return undefined
}

function shouldFreezeStashedLine(stashed: string, next: string): boolean {
  if (!stashed) return false
  if (/^(?:fatal|error|warning):/i.test(stashed.trimStart())) return true
  if (/^(?:fatal|error):/i.test(next.trimStart())) return true
  return extractFoldStageKey(stashed) !== extractFoldStageKey(next)
}

/**
 * 流式 `\r` 进度折叠 + 首尾窗口缓冲：
 * - 独立 `\r`（非 `\r\n`）同阶段覆写当前行，仅在 `\n`、阶段名变化、遇 fatal/error 或流结束时定格；
 * - 正确处理跨 chunk 拆分的 `\r` + `\n`；
 * - 底层直连 HeadTailTextBuffer，大仓高频进度输出不会撑爆内存或吞掉末尾报错。
 */
export class FoldingTextWindow {
  private readonly window: HeadTailTextBuffer
  private activeLine = ''
  private stashedCrLine: string | undefined
  private pendingCr = false
  private endsWithNewline = false

  constructor(maxBytes: number, headRatio = LOG_HEAD_RATIO) {
    this.window = new HeadTailTextBuffer(maxBytes, headRatio)
  }

  get truncated(): boolean {
    return this.window.truncated
  }

  get hasContent(): boolean {
    return this.window.hasContent || this.activeLine.length > 0 || (this.stashedCrLine?.length ?? 0) > 0
  }

  get foldedBytes(): number {
    return this.window.byteLength
      + Buffer.byteLength(this.activeLine, 'utf8')
      + (this.stashedCrLine ? Buffer.byteLength(this.stashedCrLine, 'utf8') : 0)
  }

  private commitText(text: string): void {
    if (!text) return
    this.window.append(text)
    this.endsWithNewline = text.endsWith('\n')
  }

  private resolveStashed(): void {
    if (this.stashedCrLine === undefined) return
    if (this.activeLine) {
      if (shouldFreezeStashedLine(this.stashedCrLine, this.activeLine)) {
        this.commitText(`${this.stashedCrLine}\n`)
      }
    } else {
      this.commitText(`${this.stashedCrLine}\n`)
    }
    this.stashedCrLine = undefined
  }

  push(text: string): void {
    if (!text) return
    let pos = 0
    const len = text.length
    while (pos < len) {
      const ch = text.charCodeAt(pos)
      if (ch === 13) {
        if (!this.pendingCr) {
          this.resolveStashed()
          this.pendingCr = true
        }
        pos++
        continue
      }
      if (ch === 10) {
        if (this.pendingCr) {
          this.pendingCr = false
        } else {
          this.resolveStashed()
        }
        this.commitText(`${this.activeLine}\n`)
        this.activeLine = ''
        pos++
        continue
      }
      if (this.pendingCr) {
        if (this.activeLine) this.stashedCrLine = this.activeLine
        this.activeLine = ''
        this.pendingCr = false
      }
      const nextCr = text.indexOf('\r', pos)
      const nextLf = text.indexOf('\n', pos)
      let end: number
      if (nextCr === -1 && nextLf === -1) end = len
      else if (nextCr === -1) end = nextLf
      else if (nextLf === -1) end = nextCr
      else end = nextCr < nextLf ? nextCr : nextLf

      const seg = pos === 0 && end === len ? text : text.slice(pos, end)
      this.activeLine += seg
      if (this.activeLine.length > MAX_ACTIVE_LINE_CHARS) {
        this.resolveStashed()
        this.commitText(this.activeLine)
        this.activeLine = ''
      }
      pos = end
    }
  }

  appendLine(text: string): void {
    if (!text) return
    this.flush()
    const prefix = this.window.hasContent && !this.endsWithNewline ? '\n' : ''
    this.commitText(`${prefix}${text}`)
  }

  flush(): void {
    this.pendingCr = false
    if (this.stashedCrLine !== undefined) {
      if (this.activeLine) {
        if (shouldFreezeStashedLine(this.stashedCrLine, this.activeLine)) {
          this.commitText(`${this.stashedCrLine}\n`)
        }
      } else {
        this.commitText(this.stashedCrLine)
      }
      this.stashedCrLine = undefined
    }
    if (this.activeLine) {
      this.commitText(this.activeLine)
      this.activeLine = ''
    }
  }

  snapshot(): string {
    let tail = ''
    if (this.stashedCrLine !== undefined) {
      if (!this.activeLine) {
        tail = this.stashedCrLine
      } else if (shouldFreezeStashedLine(this.stashedCrLine, this.activeLine)) {
        const prevStage = extractFoldStageKey(this.stashedCrLine)
        const lowerActive = this.activeLine.trimStart().replace(/^remote:\s*/i, '').toLowerCase()
        const mightStillMatch = !!prevStage && lowerActive.length < prevStage.length && prevStage.startsWith(lowerActive)
        tail = mightStillMatch ? this.stashedCrLine : `${this.stashedCrLine}\n${this.activeLine}`
      } else {
        tail = this.activeLine
      }
    } else if (this.activeLine) {
      tail = this.activeLine
    }
    return tail ? this.window.previewWithExtra(tail) : this.window.toString()
  }
}

function sanitizeLog(value: string, maxBytes: number, mode: 'head' | 'head-tail' = 'head-tail'): string {
  const sanitized = sanitizeGitOutput(value)
    .replace(/(https?:\/\/)([^\s/?#"'<>]*)/gi, (match, scheme: string, authority: string, offset: number, text: string) => {
      if (offset + match.length === text.length || /[@:]/.test(authority)) return `${scheme}***`
      return `${scheme}${authority}`
    })
    .replace(/(socks(?:4a?|5h?)?:\/\/)[^\s/?#"'<>]+@/gi, '$1***@')
    .replace(/(authorization\s*:\s*)[^\r\n]*/gi, '$1***')
    .replace(/(--(?:password|token|secret)(?:=|\s+))[^\s]+/gi, '$1***')
  return mode === 'head' ? clipUtf8(sanitized, maxBytes) : clipHeadTailUtf8(sanitized, maxBytes, LOG_HEAD_RATIO)
}

async function ensureDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  const info = await lstat(dir)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Unsafe backup directory')
}

export class GitOutput {
  private readonly root: string
  private readonly entries = new Map<string, GitOutputEntry[]>()
  private readonly listeners = new Set<(entry: GitOutputEntry) => void>()
  private disposed = false

  constructor(userData: string) {
    if (!userData.trim()) throw new Error('User data directory is required')
    this.root = path.resolve(userData, 'git-backups')
  }

  subscribe(callback: (entry: GitOutputEntry) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(callback)
    return () => { this.listeners.delete(callback) }
  }

  list(repoDir: string): GitOutputEntry[] {
    return (this.entries.get(repoKey(repoDir)) ?? []).map((entry) => ({ ...entry }))
  }

  record(entry: GitOutputEntry): void {
    if (this.disposed) return
    const key = repoKey(entry.repoDir)
    const clean: GitOutputEntry = {
      ...entry,
      cmd: sanitizeLog(entry.cmd, MAX_COMMAND_BYTES, 'head'),
      stdout: sanitizeLog(entry.stdout, MAX_LOG_BYTES, 'head-tail'),
      stderr: sanitizeLog(entry.stderr, MAX_LOG_BYTES, 'head-tail')
    }
    const current = this.entries.get(key) ?? []
    const index = current.findIndex((item) => item.id === clean.id)
    if (index < 0) current.push(clean)
    else current[index] = clean
    if (current.length > MAX_ENTRIES) current.splice(0, current.length - MAX_ENTRIES)
    this.entries.set(key, current)
    for (const listener of this.listeners) {
      try { listener({ ...clean }) } catch {}
    }
  }

  async backupDir(repoDir: string): Promise<string> {
    const hash = createHash('sha256').update(repoKey(repoDir)).digest('hex').slice(0, 8)
    const dir = path.join(this.root, hash)
    await ensureDirectory(this.root)
    await ensureDirectory(dir)
    return dir
  }

  async backup(repoDir: string, op: string, content: string | Buffer): Promise<string> {
    if (Buffer.byteLength(content) > MAX_BACKUP_BYTES) throw new Error('Git backup exceeds 2 MB')
    const key = `${sharedPathKey(this.root)}\0${repoKey(repoDir)}`
    const previous = backupQueues.get(key) ?? Promise.resolve()
    const result = previous.then(async () => {
      const dir = await this.backupDir(repoDir)
      const safeOp = op.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'backup'
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
      const file = path.join(dir, `${timestamp}-${randomBytes(8).toString('hex')}-${safeOp}.patch`)
      const handle = await open(file, 'wx', 0o600)
      let written = false
      try {
        await handle.writeFile(content)
        await handle.sync()
        await handle.close()
        written = true
      } finally {
        if (!written) {
          await handle.close().catch(() => {})
          await unlink(file).catch(() => {})
        }
      }
      const items = (await readdir(dir, { withFileTypes: true }))
        .filter((item) => item.isFile() && item.name.endsWith('.patch'))
      const files = await Promise.all(items.map(async (item) => {
        const filePath = path.join(dir, item.name)
        return { filePath, modified: (await stat(filePath)).mtimeMs }
      }))
      files.sort((left, right) => left.modified - right.modified || left.filePath.localeCompare(right.filePath))
      let excess = files.length - MAX_BACKUPS
      for (const item of files) {
        if (excess <= 0) break
        if (item.filePath === file) continue
        await unlink(item.filePath)
        excess--
      }
      return file
    })
    const settled = result.then(() => {}, () => {})
    backupQueues.set(key, settled)
    void settled.then(() => {
      if (backupQueues.get(key) === settled) backupQueues.delete(key)
    })
    return result
  }

  dispose(): void {
    this.disposed = true
    this.entries.clear()
    this.listeners.clear()
  }
}
