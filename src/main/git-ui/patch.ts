import { createHash } from 'node:crypto'
import { sanitizeGitOutput, type GitApplyHunkData, type GitApplyHunkInput, type GitApplyLinesData, type GitApplyLinesInput, type GitHunkAction, type GitUiResult } from '../../shared/git-ui'
import { inspectSelection, validateFiles, type WriteContext } from './commit'
import { classifyFailure } from './git-errors'

export const HUNK_DIFF_OPTIONS = ['--no-relative', '--src-prefix=a/', '--dst-prefix=b/', '-U3'] as const

export function parseRawDiffPatch(raw: Buffer): { header: Buffer; hunks: Array<{ header: string; bytes: Buffer }>; binary: boolean } {
  const starts: Array<{ start: number; header: string }> = []
  let binary = false
  let offset = 0
  let oldRemaining = 0
  let newRemaining = 0
  while (offset < raw.length) {
    const newline = raw.indexOf(10, offset)
    const end = newline < 0 ? raw.length : newline + 1
    if (raw[offset] === 64 || raw[offset] === 66 || raw[offset] === 71) {
      const text = raw.toString('utf8', offset, newline < 0 ? end : newline).replace(/\r$/, '')
      const match = oldRemaining === 0 && newRemaining === 0 ? /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(text) : null
      if (match) {
        starts.push({ start: offset, header: text })
        oldRemaining = match[1] === undefined ? 1 : Number(match[1])
        newRemaining = match[2] === undefined ? 1 : Number(match[2])
      } else if (!oldRemaining && !newRemaining && (text.startsWith('Binary files ') || text === 'GIT binary patch')) binary = true
    }
    if (oldRemaining || newRemaining) {
      if (raw[offset] === 32 || raw[offset] === 10 || (raw[offset] === 13 && raw[offset + 1] === 10)) { oldRemaining--; newRemaining-- }
      else if (raw[offset] === 45) oldRemaining--
      else if (raw[offset] === 43) newRemaining--
      if (oldRemaining < 0 || newRemaining < 0) throw new Error('Invalid hunk line counts')
    }
    offset = end
  }
  if (oldRemaining || newRemaining) throw new Error('Incomplete hunk')
  const headerEnd = starts[0]?.start ?? raw.length
  return {
    header: raw.subarray(0, headerEnd),
    hunks: starts.map((line, index) => ({ header: line.header, bytes: raw.subarray(line.start, starts[index + 1]?.start ?? raw.length) })),
    binary
  }
}

export function hashRawHunk(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function buildSingleHunkPatch(raw: Buffer, hunkIndex: number, expectedHunkHeader?: string, expectedHunkHash?: string): Buffer {
  return selectHunk(parseRawDiffPatch(raw), hunkIndex, expectedHunkHeader, expectedHunkHash)
}

function splitHeaderLines(header: Buffer): Buffer[] {
  const lines: Buffer[] = []
  let offset = 0
  while (offset < header.length) {
    const newline = header.indexOf(10, offset)
    const end = newline < 0 ? header.length : newline + 1
    lines.push(header.subarray(offset, end))
    offset = end
  }
  return lines
}

function cleanHeaderLines(header: Buffer): Buffer[] {
  return splitHeaderLines(header).filter(
    line => !line.subarray(0, 9).equals(Buffer.from('old mode ')) && !line.subarray(0, 9).equals(Buffer.from('new mode '))
  )
}

function selectHunk(parsed: ReturnType<typeof parseRawDiffPatch>, hunkIndex: number, expectedHunkHeader?: string, expectedHunkHash?: string): Buffer {
  const hunk = parsed.hunks[hunkIndex]
  if (parsed.binary || !hunk) throw new Error('Unsupported or missing hunk')
  if (expectedHunkHeader !== undefined && expectedHunkHeader !== hunk.header) throw new Error('stale-ref')
  if (expectedHunkHash !== undefined && hashRawHunk(hunk.bytes) !== expectedHunkHash.toLowerCase()) throw new Error('stale-ref')
  return Buffer.concat([...cleanHeaderLines(parsed.header), hunk.bytes])
}

interface ParsedHunkBodyLine {
  kind: 'ctx' | 'del' | 'add'
  bytes: Buffer
  noNewline: Buffer | null
}

function replaceFirstByte(bytes: Buffer, byte: number): Buffer {
  const copy = Buffer.from(bytes)
  if (copy.length > 0) copy[0] = byte
  return copy
}

function normalizeContextBytes(bytes: Buffer): Buffer {
  if (bytes.length > 0 && bytes[0] === 32) return bytes
  return Buffer.concat([Buffer.from([32]), bytes])
}

function parseHunkBody(hunkBytes: Buffer): {
  oldStart: number
  newStart: number
  headerSuffix: string
  body: ParsedHunkBodyLine[]
} {
  const firstNewline = hunkBytes.indexOf(10)
  if (firstNewline < 0) throw new Error('Invalid hunk header')
  const headerText = hunkBytes.toString('utf8', 0, firstNewline).replace(/\r$/, '')
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(headerText)
  if (!match) throw new Error('Invalid hunk header')
  const oldStart = Number(match[1])
  const newStart = Number(match[3])
  const headerSuffix = match[5] ?? ''

  const body: ParsedHunkBodyLine[] = []
  let offset = firstNewline + 1
  while (offset < hunkBytes.length) {
    const newline = hunkBytes.indexOf(10, offset)
    const end = newline < 0 ? hunkBytes.length : newline + 1
    const lineBytes = hunkBytes.subarray(offset, end)
    if (lineBytes.length >= 2 && lineBytes[0] === 92 && lineBytes[1] === 32) {
      if (body.length > 0) body[body.length - 1].noNewline = lineBytes
    } else if (lineBytes[0] === 45) {
      body.push({ kind: 'del', bytes: lineBytes, noNewline: null })
    } else if (lineBytes[0] === 43) {
      body.push({ kind: 'add', bytes: lineBytes, noNewline: null })
    } else {
      body.push({ kind: 'ctx', bytes: normalizeContextBytes(lineBytes), noNewline: null })
    }
    offset = end
  }
  return { oldStart, newStart, headerSuffix, body }
}

/**
 * 在原始字节流基础上精确构造单 Hunk 内选中变更行子集补丁：
 * - 完整保留原文件 CRLF/LF、中文路径与 `\ No newline at end of file` 语义；
 * - 正向 stage：未选 `+` 忽略，未选 `-` 转为上下文行；
 * - 反向 unstage/discard（供 `git apply -R`）：未选 `-` 忽略，未选 `+` 转为上下文行；
 * - 新建/删除文件局部勾选时自动改写 `/dev/null` 头为普通修改头并重算 `@@` 行号与计数。
 */
export function buildLineSubsetPatch(
  raw: Buffer,
  hunkIndex: number,
  selectedLineIndices: readonly number[],
  action: GitHunkAction,
  expectedHunkHeader?: string,
  expectedHunkHash?: string
): { patch: Buffer; appliedLines: number } {
  const parsed = parseRawDiffPatch(raw)
  const hunk = parsed.hunks[hunkIndex]
  if (parsed.binary || !hunk) throw new Error('Unsupported or missing hunk')
  if (expectedHunkHeader !== undefined && expectedHunkHeader !== hunk.header) throw new Error('stale-ref')
  if (expectedHunkHash !== undefined && hashRawHunk(hunk.bytes) !== expectedHunkHash.toLowerCase()) throw new Error('stale-ref')

  const { oldStart: origOldStart, newStart: origNewStart, headerSuffix, body } = parseHunkBody(hunk.bytes)
  const selected = new Set<number>()
  for (const idx of selectedLineIndices) {
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= body.length) throw new Error('bad-request: 无效的行索引')
    const entry = body[idx]
    if (entry.kind === 'ctx') throw new Error('bad-request: 仅支持勾选新增或删除的变更行')
    selected.add(idx)
  }
  if (!selected.size) throw new Error('bad-request: 请至少勾选一行变更')

  const allChangeCount = body.reduce((acc, item) => acc + (item.kind === 'ctx' ? 0 : 1), 0)
  if (selected.size === allChangeCount) {
    return { patch: selectHunk(parsed, hunkIndex), appliedLines: selected.size }
  }

  const forward = action === 'stage'
  const out: ParsedHunkBodyLine[] = []
  for (let index = 0; index < body.length; index++) {
    const item = body[index]
    const picked = selected.has(index)
    if (item.kind === 'ctx') {
      out.push(item)
    } else if (forward) {
      if (item.kind === 'add') {
        if (picked) out.push(item)
      } else {
        out.push(picked ? item : { kind: 'ctx', bytes: replaceFirstByte(item.bytes, 32), noNewline: item.noNewline })
      }
    } else {
      if (item.kind === 'del') {
        if (picked) out.push(item)
      } else {
        out.push(picked ? item : { kind: 'ctx', bytes: replaceFirstByte(item.bytes, 32), noNewline: item.noNewline })
      }
    }
  }

  const hasOldAfter = new Array<boolean>(out.length).fill(false)
  const hasNewAfter = new Array<boolean>(out.length).fill(false)
  let seenOld = false
  let seenNew = false
  for (let index = out.length - 1; index >= 0; index--) {
    hasOldAfter[index] = seenOld
    hasNewAfter[index] = seenNew
    const kind = out[index].kind
    if (kind === 'del' || kind === 'ctx') seenOld = true
    if (kind === 'add' || kind === 'ctx') seenNew = true
  }

  const bodyChunks: Buffer[] = []
  let oldCount = 0
  let newCount = 0
  for (let index = 0; index < out.length; index++) {
    const item = out[index]
    if (item.kind === 'del') {
      bodyChunks.push(item.bytes)
      oldCount++
      if (item.noNewline && !hasOldAfter[index]) bodyChunks.push(item.noNewline)
    } else if (item.kind === 'add') {
      bodyChunks.push(item.bytes)
      newCount++
      if (item.noNewline && !hasNewAfter[index]) bodyChunks.push(item.noNewline)
    } else {
      if (!item.noNewline) {
        bodyChunks.push(item.bytes)
      } else if (!hasOldAfter[index] && !hasNewAfter[index]) {
        bodyChunks.push(item.bytes, item.noNewline)
      } else if (!hasOldAfter[index] && hasNewAfter[index]) {
        // 旧侧为无尾换行末行，但新侧后续有新增行：拆分为 -(+noNewline) 与 +(有换行) 以确保 git apply 精确匹配
        bodyChunks.push(replaceFirstByte(item.bytes, 45), item.noNewline, replaceFirstByte(item.bytes, 43))
      } else if (hasOldAfter[index] && !hasNewAfter[index]) {
        bodyChunks.push(replaceFirstByte(item.bytes, 45), replaceFirstByte(item.bytes, 43), item.noNewline)
      } else {
        bodyChunks.push(item.bytes)
      }
      oldCount++
      newCount++
    }
  }

  let oldStart = origOldStart
  let newStart = origNewStart
  const headerLines = cleanHeaderLines(parsed.header)
  let dstPathLine: Buffer | undefined
  let srcPathLine: Buffer | undefined
  for (const line of headerLines) {
    const text = line.toString('utf8')
    if (text.startsWith('+++ ') && text.trim() !== '+++ /dev/null') dstPathLine = line
    if (text.startsWith('--- ') && text.trim() !== '--- /dev/null') srcPathLine = line
  }

  const adjustedHeaders: Buffer[] = []
  const partialNewFile = oldCount > 0 && headerLines.some(line => line.subarray(0, 14).equals(Buffer.from('new file mode ')) || line.toString('utf8').trim() === '--- /dev/null')
  const partialDelFile = newCount > 0 && headerLines.some(line => line.subarray(0, 18).equals(Buffer.from('deleted file mode ')) || line.toString('utf8').trim() === '+++ /dev/null')
  for (const line of headerLines) {
    if (partialNewFile) {
      if (line.subarray(0, 14).equals(Buffer.from('new file mode '))) continue
      if (line.toString('utf8').trim() === '--- /dev/null' && dstPathLine) {
        const replaced = dstPathLine.toString('utf8').replace(/^\+\+\+ ("?)b\//, '--- $1a/')
        adjustedHeaders.push(Buffer.from(replaced, 'utf8'))
        continue
      }
    }
    if (partialDelFile) {
      if (line.subarray(0, 18).equals(Buffer.from('deleted file mode '))) continue
      if (line.toString('utf8').trim() === '+++ /dev/null' && srcPathLine) {
        const replaced = srcPathLine.toString('utf8').replace(/^--- ("?)a\//, '+++ $1b/')
        adjustedHeaders.push(Buffer.from(replaced, 'utf8'))
        continue
      }
    }
    adjustedHeaders.push(line)
  }
  if (partialNewFile && oldStart === 0) oldStart = 1
  if (partialDelFile && newStart === 0) newStart = 1
  if (oldCount === 0 && origOldStart === 0) oldStart = 0
  if (newCount === 0 && origNewStart === 0) newStart = 0

  const newHeader = Buffer.from(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${headerSuffix}\n`, 'utf8')
  return {
    patch: Buffer.concat([...adjustedHeaders, newHeader, ...bodyChunks]),
    appliedLines: selected.size
  }
}

export async function applyHunk(ctx: WriteContext, input: GitApplyHunkInput): Promise<GitUiResult<GitApplyHunkData>> {
  try {
    if (!input || !Number.isInteger(input.hunkIndex) || input.hunkIndex < 0 || !['stage', 'unstage', 'discard'].includes(input.action)
      || (input.action === 'unstage' ? input.scope !== 'staged' : input.scope !== 'unstaged')
      || typeof input.expectedHunkHash !== 'string' || !/^[a-f0-9]{64}$/i.test(input.expectedHunkHash)) return { ok: false, code: 'bad-request', error: 'Invalid hunk operation' }
    const [file] = validateFiles([input.file])
    const { entries } = await inspectSelection(ctx, [file])
    if (entries.get(file)?.some(entry => entry.stage !== 0)) return { ok: false, code: 'conflict', error: '文件存在冲突', conflictFiles: [file], conflictKind: await ctx.conflictKind() }
    const diff = await ctx.git(['-c', 'diff.suppressBlankEmpty=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', ...HUNK_DIFF_OPTIONS, ...(input.scope === 'staged' ? ['--cached'] : []), '--', `:(top,literal)${file}`], { captureBuffer: true, maxBytes: 128 * 1024 * 1024 })
    if (!diff.ok || diff.truncated || !diff.stdoutBuffer) return { ok: false, code: classifyFailure(diff), error: sanitizeGitOutput(diff.stderr || '无法获取完整补丁') }
    const parsed = parseRawDiffPatch(diff.stdoutBuffer)
    if (parsed.binary) return { ok: false, code: 'unsupported', error: '二进制文件不支持分块操作' }
    if (!parsed.hunks[input.hunkIndex] || (input.expectedHunkHeader !== undefined && parsed.hunks[input.hunkIndex].header !== input.expectedHunkHeader)) return { ok: false, code: 'stale-ref', error: '补丁块已变化，请刷新后重试' }
    if (hashRawHunk(parsed.hunks[input.hunkIndex].bytes) !== input.expectedHunkHash.toLowerCase()) return { ok: false, code: 'stale-ref', error: '该改动块内容已变化，请刷新后重试' }
    const patch = selectHunk(parsed, input.hunkIndex)
    const result = await ctx.git(['apply', ...(input.action === 'discard' ? [] : ['--cached']), ...(input.action === 'stage' ? [] : ['-R']), '--unidiff-zero', '--whitespace=nowarn', '-'], { input: patch, readOnly: false })
    if (!result.ok || result.truncated || result.cancelled) return { ok: false, code: result.cancelled ? 'cancelled' : classifyFailure(result), error: sanitizeGitOutput(result.stderr || '无法应用补丁块'), ...(result.outputId ? { outputId: result.outputId } : {}) }
    return { ok: true, data: { file, action: input.action, hunkIndex: input.hunkIndex }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return { ok: false, code: 'bad-request', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
  }
}

export async function applyLines(ctx: WriteContext, input: GitApplyLinesInput): Promise<GitUiResult<GitApplyLinesData>> {
  try {
    if (!input || !Number.isInteger(input.hunkIndex) || input.hunkIndex < 0 || !['stage', 'unstage', 'discard'].includes(input.action)
      || (input.action === 'unstage' ? input.scope !== 'staged' : input.scope !== 'unstaged')
      || !Array.isArray(input.lineIndices) || !input.lineIndices.length
      || typeof input.expectedHunkHash !== 'string' || !/^[a-f0-9]{64}$/i.test(input.expectedHunkHash)) {
      return { ok: false, code: 'bad-request', error: '无效的行级补丁操作参数' }
    }
    const [file] = validateFiles([input.file])
    const { entries } = await inspectSelection(ctx, [file])
    if (entries.get(file)?.some(entry => entry.stage !== 0)) {
      return { ok: false, code: 'conflict', error: '文件存在冲突', conflictFiles: [file], conflictKind: await ctx.conflictKind() }
    }
    const diff = await ctx.git([
      '-c', 'diff.suppressBlankEmpty=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
      ...HUNK_DIFF_OPTIONS, ...(input.scope === 'staged' ? ['--cached'] : []), '--', `:(top,literal)${file}`
    ], { captureBuffer: true, maxBytes: 128 * 1024 * 1024 })
    if (!diff.ok || diff.truncated || !diff.stdoutBuffer) {
      return { ok: false, code: classifyFailure(diff), error: sanitizeGitOutput(diff.stderr || '无法获取完整补丁') }
    }
    const parsed = parseRawDiffPatch(diff.stdoutBuffer)
    if (parsed.binary) return { ok: false, code: 'unsupported', error: '二进制文件不支持行级操作' }
    if (!parsed.hunks[input.hunkIndex] || (input.expectedHunkHeader !== undefined && parsed.hunks[input.hunkIndex].header !== input.expectedHunkHeader)) {
      return { ok: false, code: 'stale-ref', error: '补丁块已变化，请刷新后重试' }
    }
    if (hashRawHunk(parsed.hunks[input.hunkIndex].bytes) !== input.expectedHunkHash.toLowerCase()) {
      return { ok: false, code: 'stale-ref', error: '该改动块内容已变化，请刷新后重试' }
    }
    let built: { patch: Buffer; appliedLines: number }
    try {
      built = buildLineSubsetPatch(diff.stdoutBuffer, input.hunkIndex, input.lineIndices, input.action, input.expectedHunkHeader, input.expectedHunkHash)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { ok: false, code: msg === 'stale-ref' ? 'stale-ref' : 'bad-request', error: sanitizeGitOutput(msg.replace(/^bad-request:\s*/, '')) }
    }
    const result = await ctx.git([
      'apply', ...(input.action === 'discard' ? [] : ['--cached']), ...(input.action === 'stage' ? [] : ['-R']),
      '--unidiff-zero', '--whitespace=nowarn', '-'
    ], { input: built.patch, readOnly: false })
    if (!result.ok || result.truncated || result.cancelled) {
      return {
        ok: false,
        code: result.cancelled ? 'cancelled' : classifyFailure(result),
        error: sanitizeGitOutput(result.stderr || '无法应用行级补丁'),
        ...(result.outputId ? { outputId: result.outputId } : {})
      }
    }
    return {
      ok: true,
      data: { file, action: input.action, hunkIndex: input.hunkIndex, appliedLines: built.appliedLines },
      ...(result.outputId ? { outputId: result.outputId } : {})
    }
  } catch (error) {
    return { ok: false, code: 'bad-request', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
  }
}
