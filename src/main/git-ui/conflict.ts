import path from 'node:path'
import { lstat, readFile } from 'node:fs/promises'
import { sanitizeGitOutput } from '../../shared/git-ui'
import type {
  GitConflictKind,
  GitConflictMarker,
  GitConflictVersion,
  GitConflictVersionsData,
  GitConflictVersionsRequest,
  GitUiErrorCode,
  GitUiResult
} from '../../shared/git-ui'
import type { ReadContext } from './status'
import { classifyFailure, resolveErrorCode } from './git-errors'

/** 单侧冲突版本的最大读取字节数，超过则截断并标记 truncated */
const MAX_STAGE_BYTES = 1024 * 1024
/** 冲突标记扫描默认上限（文件数与总字节），防止拖慢首屏 */
const MARKER_SCAN_MAX_FILES = 200
const MARKER_SCAN_MAX_BYTES = 16 * 1024 * 1024
/** 单个文件扫描上限：冲突标记一般位于文件前部，超限仅截断不误报 */
const MARKER_PER_FILE_MAX_BYTES = 4 * 1024 * 1024

class ConflictError extends Error {
  constructor(
    message: string,
    readonly code: GitUiErrorCode = 'git-failed'
  ) { super(message) }
}

function fail(error: unknown): GitUiResult<never> {
  const code = resolveErrorCode(error)
  return { ok: false, code, error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 2000) }
}

function validateRelPath(file: unknown): string {
  if (typeof file !== 'string' || !file) throw new ConflictError('无效的文件路径', 'bad-request')
  if (/[\x00-\x1f\x7f]/.test(file) || file.includes('\\') || file.includes(':') || path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) {
    throw new ConflictError('无效的文件路径', 'bad-request')
  }
  const parts = file.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new ConflictError('无效的文件路径', 'bad-request')
  }
  return file
}

/**
 * 判断文本内容里是否依次出现行首的 <<<<<<<、=======、>>>>>>> 冲突标记。
 * 返回首个 <<<<<<< 所在行号（从 1 开始）；不满足「依次出现」则返回 undefined。
 */
export function detectConflictMarkers(text: string): { line: number } | undefined {
  if (!text) return undefined
  let line = 1
  let idx = 0
  const len = text.length
  let state: 0 | 1 | 2 = 0
  let startLine = 0
  while (idx <= len) {
    const nl = text.indexOf('\n', idx)
    const end = nl === -1 ? len : nl
    const lineText = text.slice(idx, end).replace(/\r$/, '')
    if (state === 0) {
      if (/^<{7}(?: |$)/.test(lineText)) { state = 1; startLine = line }
    } else if (state === 1) {
      if (/^={7}(?: |$)/.test(lineText)) state = 2
    } else {
      if (/^>{7}(?: |$)/.test(lineText)) return { line: startLine }
    }
    if (nl === -1) break
    idx = nl + 1
    line++
  }
  return undefined
}

interface MarkerScanLimits {
  maxFiles?: number
  maxBytes?: number
  maxFileBytes?: number
}

/** 供 commit.ts / status.ts 共用的最小 git 运行器形状（主进程 read/write 路径均兼容） */
export interface MarkerScanGit {
  (args: string[], opts?: { maxBytes?: number; captureBuffer?: boolean }): Promise<{
    ok: boolean
    stdout: string
    stderr: string
    truncated: boolean
    code: number | null
    stdoutBuffer?: Buffer
  }>
}

async function collectMarkers(
  readText: (file: string) => Promise<string | undefined>,
  files: string[],
  limits: MarkerScanLimits = {}
): Promise<GitConflictMarker[]> {
  const maxFiles = limits.maxFiles ?? MARKER_SCAN_MAX_FILES
  const maxBytes = limits.maxBytes ?? MARKER_SCAN_MAX_BYTES
  const markers: GitConflictMarker[] = []
  let totalBytes = 0
  for (const file of files.slice(0, maxFiles)) {
    if (totalBytes >= maxBytes) break
    const text = await readText(file)
    if (text === undefined) continue
    totalBytes += Buffer.byteLength(text, 'utf8')
    const hit = detectConflictMarkers(text)
    if (hit) markers.push({ path: file, line: hit.line })
  }
  return markers
}

function readWorktreeText(root: string, file: string, maxFileBytes: number): Promise<string | undefined> {
  return (async () => {
    const abs = path.join(root, ...file.split('/'))
    try {
      const st = await lstat(abs)
      if (!st.isFile() || st.isSymbolicLink()) return undefined
      if (st.size > maxFileBytes) return undefined
      const buf = await readFile(abs)
      if (buf.includes(0)) return undefined
      return buf.toString('utf8')
    } catch {
      return undefined
    }
  })()
}

/** 扫描工作区文件内容中的冲突标记（跳过缺失、符号链接、二进制与超限文件） */
export function scanWorktreeMarkers(root: string, files: string[], limits: MarkerScanLimits = {}): Promise<GitConflictMarker[]> {
  return collectMarkers((file) => readWorktreeText(root, file, limits.maxFileBytes ?? MARKER_PER_FILE_MAX_BYTES), files, limits)
}

/** 扫描暂存区内容中的冲突标记：先用一次 git grep 找候选，只读取命中的文件 */
export async function scanIndexMarkers(git: MarkerScanGit, chunks: string[][]): Promise<GitConflictMarker[]> {
  const markers: GitConflictMarker[] = []
  for (const chunk of chunks) {
    const found = await git(['grep', '--cached', '--full-name', '-I', '-l', '-z', '-e', '^<<<<<<<', '--', ...chunk.map(file => `:(top,literal)${file}`)], { maxBytes: 4 * 1024 * 1024 })
    if (found.truncated || (!found.ok && found.code !== 1)) throw new ConflictError(`检查冲突标记失败：${found.stderr.trim() || 'Git 命令失败'}`, classifyFailure(found))
    for (const file of found.stdout.split('\0').filter(Boolean)) {
      const blob = await git(['cat-file', 'blob', `:0:${file}`], { maxBytes: 64 * 1024 * 1024 })
      const hit = blob.ok ? detectConflictMarkers(blob.stdout) : undefined
      if (hit) markers.push({ path: file, line: hit.line })
    }
  }
  return markers
}

async function revParse(ctx: ReadContext, ref: string): Promise<string | undefined> {
  const res = await ctx.git(['rev-parse', '--verify', '--quiet', ref], { maxBytes: 128 })
  return res.ok && !res.truncated && res.stdout.trim() ? res.stdout.trim() : undefined
}

async function readGitFile(ctx: ReadContext, relPath: string): Promise<string | undefined> {
  const resolved = await ctx.git(['rev-parse', '--path-format=absolute', '--git-path', relPath], { maxBytes: 4096 })
  if (!resolved.ok || resolved.truncated || !resolved.stdout.trim()) return undefined
  try {
    const content = await readFile(resolved.stdout.trim(), 'utf8')
    const trimmed = content.trim()
    return trimmed || undefined
  } catch {
    return undefined
  }
}

/** 将提交解析成可读标签：优先本地/远端分支名，其次「短哈希 主题」，最后回退到短哈希 */
async function friendlyCommitName(ctx: ReadContext, sha: string): Promise<string> {
  const refs = await ctx.git(['for-each-ref', '--format=%(refname:short)', '--points-at', sha, 'refs/heads', 'refs/remotes'], { maxBytes: 64 * 1024 })
  if (refs.ok && !refs.truncated) {
    const name = refs.stdout.split('\n').map((line) => line.trim()).filter(Boolean)[0]
    if (name) return name
  }
  const log = await ctx.git(['log', '-1', '--format=%h %s', sha], { maxBytes: 4096 })
  if (log.ok && !log.truncated && log.stdout.trim()) return log.stdout.trim()
  return sha.slice(0, 7)
}

/** 以「短哈希 主题」描述一个正在重放的提交（不优先分支名，避免变基/挑选中分支指向陈旧位置造成误导） */
async function commitSubjectName(ctx: ReadContext, sha: string): Promise<string> {
  const log = await ctx.git(['log', '-1', '--format=%h %s', sha], { maxBytes: 4096 })
  if (log.ok && !log.truncated && log.stdout.trim()) return log.stdout.trim()
  return sha.slice(0, 7)
}

async function resolveLabels(ctx: ReadContext): Promise<{ oursLabel: string; theirsLabel: string }> {
  const kind: GitConflictKind | undefined = ctx.conflictKind
  const headBranch = await ctx.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { maxBytes: 4096 })
  const ours = headBranch.ok && !headBranch.truncated && headBranch.stdout.trim() ? headBranch.stdout.trim() : 'HEAD'

  if (kind === 'rebase') {
    // 变基时 ours 是目标分支（onto），theirs 是正在重放的提交（stopped-sha / REBASE_HEAD）
    const onto = (await readGitFile(ctx, 'rebase-merge/onto')) ?? await readGitFile(ctx, 'rebase-apply/onto')
    const stopped = (await readGitFile(ctx, 'rebase-merge/stopped-sha')) ?? await revParse(ctx, 'REBASE_HEAD')
    return {
      oursLabel: onto ? await friendlyCommitName(ctx, onto) : '目标分支',
      theirsLabel: stopped ? await commitSubjectName(ctx, stopped) : '正在重放的提交'
    }
  }
  if (kind === 'merge') {
    const mergeHead = await revParse(ctx, 'MERGE_HEAD')
    return {
      oursLabel: ours,
      theirsLabel: mergeHead ? await friendlyCommitName(ctx, mergeHead) : '被合并分支'
    }
  }
  if (kind === 'cherry-pick' || kind === 'revert') {
    const ref = kind === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : 'REVERT_HEAD'
    const head = await revParse(ctx, ref)
    return {
      oursLabel: ours,
      theirsLabel: head ? `${kind === 'revert' ? '撤销 ' : ''}${await commitSubjectName(ctx, head)}` : (kind === 'cherry-pick' ? '被挑选的提交' : '被还原的提交')
    }
  }
  // 没有操作标志、只有索引未合并（如恢复贮藏）
  return { oursLabel: ours, theirsLabel: '恢复的改动' }
}

async function readStageBlob(ctx: ReadContext, oid: string): Promise<GitConflictVersion> {
  const res = await ctx.git(['cat-file', 'blob', oid], { maxBytes: MAX_STAGE_BYTES, captureBuffer: true })
  // 截断也算存在：误报「不存在」会让界面给出「接受删除」
  if (!res.ok && !res.truncated) throw new ConflictError('读取冲突版本失败', classifyFailure(res))
  const buf = res.stdoutBuffer ?? Buffer.from(res.stdout, 'utf8')
  const binary = buf.includes(0)
  return {
    exists: true,
    ...(binary ? { binary: true } : { text: buf.toString('utf8') }),
    ...(res.truncated ? { truncated: true } : {})
  }
}

/** 读取冲突文件在索引第 1/2/3 阶段的内容，供界面并排核对 */
export async function getConflictVersions(ctx: ReadContext, input: GitConflictVersionsRequest): Promise<GitUiResult<GitConflictVersionsData>> {
  try {
    const file = validateRelPath(input?.file)
    const entriesRes = await ctx.git(['ls-files', '--stage', '--unmerged', '-z', '--', `:(top,literal)${file}`], { maxBytes: 256 * 1024 })
    if (!entriesRes.ok || entriesRes.truncated) {
      return { ok: false, code: classifyFailure(entriesRes), error: sanitizeGitOutput(entriesRes.stderr.trim() || '读取冲突索引失败').slice(0, 2000) }
    }
    const stages: Record<1 | 2 | 3, string | undefined> = { 1: undefined, 2: undefined, 3: undefined }
    for (const record of entriesRes.stdout.split('\0').filter(Boolean)) {
      const match = /^\d+ ([0-9a-f]+) ([0-3])\t([\s\S]+)$/.exec(record)
      if (!match || match[3] !== file) continue
      const stage = Number(match[2])
      if (stage === 1 || stage === 2 || stage === 3) stages[stage] = match[1]
    }
    if (!stages[1] && !stages[2] && !stages[3]) {
      return { ok: false, code: 'not-found', error: '该文件当前不处于冲突状态' }
    }
    const [base, ours, theirs, labels] = await Promise.all([
      stages[1] ? readStageBlob(ctx, stages[1]) : Promise.resolve({ exists: false } as GitConflictVersion),
      stages[2] ? readStageBlob(ctx, stages[2]) : Promise.resolve({ exists: false } as GitConflictVersion),
      stages[3] ? readStageBlob(ctx, stages[3]) : Promise.resolve({ exists: false } as GitConflictVersion),
      resolveLabels(ctx)
    ])
    return { ok: true, data: { file, base, ours, theirs, oursLabel: labels.oursLabel, theirsLabel: labels.theirsLabel } }
  } catch (error) {
    return fail(error)
  }
}
