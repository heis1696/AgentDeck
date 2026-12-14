import { createHash } from 'node:crypto'
import { sanitizeGitOutput, type GitApplyHunkData, type GitApplyHunkInput, type GitUiResult } from '../../shared/git-ui'
import { inspectSelection, validateFiles, type WriteContext } from './commit'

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

function selectHunk(parsed: ReturnType<typeof parseRawDiffPatch>, hunkIndex: number, expectedHunkHeader?: string, expectedHunkHash?: string): Buffer {
  const hunk = parsed.hunks[hunkIndex]
  if (parsed.binary || !hunk) throw new Error('Unsupported or missing hunk')
  if (expectedHunkHeader !== undefined && expectedHunkHeader !== hunk.header) throw new Error('stale-ref')
  if (expectedHunkHash !== undefined && hashRawHunk(hunk.bytes) !== expectedHunkHash.toLowerCase()) throw new Error('stale-ref')
  const headerParts: Buffer[] = []
  let offset = 0
  while (offset < parsed.header.length) {
    const newline = parsed.header.indexOf(10, offset)
    const end = newline < 0 ? parsed.header.length : newline + 1
    const line = parsed.header.subarray(offset, end)
    if (!line.subarray(0, 9).equals(Buffer.from('old mode ')) && !line.subarray(0, 9).equals(Buffer.from('new mode '))) headerParts.push(line)
    offset = end
  }
  return Buffer.concat([...headerParts, hunk.bytes])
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
    if (!diff.ok || diff.truncated || !diff.stdoutBuffer) return { ok: false, code: 'git-failed', error: sanitizeGitOutput(diff.stderr || '无法获取完整补丁') }
    const parsed = parseRawDiffPatch(diff.stdoutBuffer)
    if (parsed.binary) return { ok: false, code: 'unsupported', error: '二进制文件不支持分块操作' }
    if (!parsed.hunks[input.hunkIndex] || (input.expectedHunkHeader !== undefined && parsed.hunks[input.hunkIndex].header !== input.expectedHunkHeader)) return { ok: false, code: 'stale-ref', error: '补丁块已变化，请刷新后重试' }
    if (hashRawHunk(parsed.hunks[input.hunkIndex].bytes) !== input.expectedHunkHash.toLowerCase()) return { ok: false, code: 'stale-ref', error: '该改动块内容已变化，请刷新后重试' }
    const patch = selectHunk(parsed, input.hunkIndex)
    const result = await ctx.git(['apply', ...(input.action === 'discard' ? [] : ['--cached']), ...(input.action === 'stage' ? [] : ['-R']), '--unidiff-zero', '--whitespace=nowarn', '-'], { input: patch, readOnly: false })
    if (!result.ok || result.truncated || result.cancelled) return { ok: false, code: result.cancelled ? 'cancelled' : 'git-failed', error: sanitizeGitOutput(result.stderr || '无法应用补丁块'), ...(result.outputId ? { outputId: result.outputId } : {}) }
    return { ok: true, data: { file, action: input.action, hunkIndex: input.hunkIndex }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return { ok: false, code: 'bad-request', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
  }
}
