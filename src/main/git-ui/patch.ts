import type { GitApplyHunkData, GitApplyHunkInput, GitUiResult } from '../../shared/git-ui'
import { inspectSelection, validateFiles, type WriteContext } from './commit'

export function parseRawDiffPatch(raw: Buffer): { header: Buffer; hunks: Array<{ header: string; bytes: Buffer }>; binary: boolean } {
  const lines: Array<{ start: number; end: number; text: string }> = []
  let offset = 0
  while (offset < raw.length) {
    const newline = raw.indexOf(10, offset)
    const end = newline < 0 ? raw.length : newline + 1
    lines.push({ start: offset, end, text: raw.subarray(offset, newline < 0 ? end : newline).toString('utf8') })
    offset = end
  }
  const starts = lines.filter((line) => /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line.text))
  const headerEnd = starts[0]?.start ?? raw.length
  return {
    header: raw.subarray(0, headerEnd),
    hunks: starts.map((line, index) => ({ header: line.text.replace(/\r$/, ''), bytes: raw.subarray(line.start, starts[index + 1]?.start ?? raw.length) })),
    binary: lines.some((line) => line.text.startsWith('Binary files ') || line.text === 'GIT binary patch')
  }
}

export function buildSingleHunkPatch(raw: Buffer, hunkIndex: number, expectedHunkHeader?: string): Buffer {
  const parsed = parseRawDiffPatch(raw)
  const hunk = parsed.hunks[hunkIndex]
  if (parsed.binary || !hunk) throw new Error('Unsupported or missing hunk')
  if (expectedHunkHeader !== undefined && expectedHunkHeader !== hunk.header) throw new Error('stale-ref')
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
      || (input.action === 'unstage' ? input.scope !== 'staged' : input.scope !== 'unstaged')) return { ok: false, code: 'bad-request', error: 'Invalid hunk operation' }
    const [file] = validateFiles([input.file])
    await inspectSelection(ctx, [file])
    const conflict = await ctx.git(['ls-files', '--unmerged', '-z', '--', `:(top,literal)${file}`])
    if (!conflict.ok || conflict.truncated) return { ok: false, code: 'git-failed', error: conflict.stderr || 'Cannot inspect conflicts' }
    if (conflict.stdout) return { ok: false, code: 'conflict', error: 'File is conflicted', conflictFiles: [file], conflictKind: await ctx.conflictKind() }
    if (input.expectedHeadSha) {
      const head = await ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD'])
      if (!head.ok || head.stdout.trim() !== input.expectedHeadSha) return { ok: false, code: 'stale-ref', error: 'HEAD changed' }
    }
    const diff = await ctx.git(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', '-U3', ...(input.scope === 'staged' ? ['--cached'] : []), '--', `:(top,literal)${file}`], { captureBuffer: true, maxBytes: 128 * 1024 * 1024 })
    if (!diff.ok || diff.truncated || !diff.stdoutBuffer) return { ok: false, code: 'git-failed', error: diff.stderr || 'Cannot read diff' }
    const parsed = parseRawDiffPatch(diff.stdoutBuffer)
    if (parsed.binary) return { ok: false, code: 'unsupported', error: 'Binary files do not have text hunks' }
    if (!parsed.hunks[input.hunkIndex] || (input.expectedHunkHeader !== undefined && parsed.hunks[input.hunkIndex].header !== input.expectedHunkHeader)) return { ok: false, code: 'stale-ref', error: 'Hunk changed' }
    const patch = buildSingleHunkPatch(diff.stdoutBuffer, input.hunkIndex, input.expectedHunkHeader)
    const result = await ctx.git(['apply', ...(input.action === 'discard' ? [] : ['--cached']), ...(input.action === 'stage' ? [] : ['-R']), '--unidiff-zero', '--whitespace=nowarn', '-'], { input: patch, readOnly: false })
    if (!result.ok || result.truncated || result.cancelled) return { ok: false, code: result.cancelled ? 'cancelled' : 'git-failed', error: result.stderr || 'Cannot apply hunk', ...(result.outputId ? { outputId: result.outputId } : {}) }
    return { ok: true, data: { file, action: input.action, hunkIndex: input.hunkIndex }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return { ok: false, code: 'bad-request', error: error instanceof Error ? error.message : String(error) }
  }
}
