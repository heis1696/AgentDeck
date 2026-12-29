import { constants as fsConstants, promises as fs } from 'node:fs'
import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { parseGitBlamePorcelain, parseGitLogOutput, sanitizeGitOutput } from '../../shared/git-ui'
import type {
  GitBlameData, GitBlameRequest, GitCommitDetail, GitCommitDetailRequest, GitCommitFileChange,
  GitCommitOpData, GitCommitOpInput, GitCompareMode, GitCompareRefsData, GitCompareRefsRequest,
  GitLogCommit, GitLogData, GitLogRequest, GitUiErrorCode, GitUiResult
} from '../../shared/git-ui'
import { overwriteListToken, type RepoContext } from './guard'
import { validateFiles, type WriteContext } from './commit'
import { GIT_PROGRESS_POLICIES } from './progress'
import { safePath } from './safe-path'

type GitResult = Awaited<ReturnType<RepoContext['git']>> & { cancelled?: boolean; timedOut?: boolean; interruptedWrite?: boolean; staleLockDetected?: boolean; outputId?: string; stdoutBuffer?: Buffer }
type GitRunner = Pick<RepoContext, 'git'>
const MAX_OUTPUT = 64 * 1024 * 1024
const BLAME_MAX_BYTES = 4 * 1024 * 1024
const BLAME_PROBE_BYTES = 8 * 1024
const BLAME_MAX_FILE_BYTES = 1024 * 1024
const BLAME_DEFAULT_MAX_LINES = 2000
const BLAME_HARD_MAX_LINES = 5000
const FORMAT = '%x1e%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%s'

class LogError extends Error {
  constructor(
    readonly code: GitUiErrorCode,
    message: string,
    readonly outputId?: string,
    readonly interruptedWrite?: boolean,
    readonly staleLockDetected?: boolean,
    readonly overwriteFiles?: string[]
  ) { super(message) }
}

function fail(error: unknown): GitUiResult<never> {
  const code = error instanceof LogError ? error.code : 'git-failed'
  return {
    ok: false,
    code,
    error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 2000),
    ...(error instanceof LogError && error.outputId ? { outputId: error.outputId } : {}),
    ...(code === 'cancelled' ? { cancelled: true } : {}),
    ...(error instanceof LogError && error.interruptedWrite ? { interruptedWrite: true } : {}),
    ...(error instanceof LogError && error.staleLockDetected ? { staleLockDetected: true } : {}),
    ...(error instanceof LogError && error.overwriteFiles?.length ? { overwriteFiles: error.overwriteFiles } : {})
  }
}

function checked(result: GitResult, action: string): string {
  if (result.cancelled) throw new LogError('cancelled', `${action}已取消`, result.outputId, result.interruptedWrite, result.staleLockDetected)
  if (!result.ok || result.truncated) {
    const timedOut = result.timedOut === true || /\btimed?\s*out\b|\btimeout\b/i.test(result.stderr)
    throw new LogError(
      timedOut ? 'timeout' : 'git-failed',
      `${action}失败：${result.truncated ? 'Git 输出超出安全限制' : result.stderr.trim() || result.stdout.trim() || 'Git 命令失败'}`,
      result.outputId,
      result.interruptedWrite,
      result.staleLockDetected
    )
  }
  return result.stdout
}

function validRef(ref: unknown): ref is string {
  return typeof ref === 'string' && ref.length > 0 && ref.length <= 1024 && !ref.startsWith('-') && !/[\x00-\x20\x7f~^:?*\[\\]/.test(ref) && !ref.includes('..') && !ref.includes('@{') && !ref.endsWith('.') && !ref.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
}

async function resolveCommit(ctx: GitRunner, sha: string): Promise<string> {
  if (typeof sha !== 'string' || !/^[a-f\d]{4,64}$/i.test(sha)) throw new LogError('bad-request', '无效的提交哈希')
  const result: GitResult = await ctx.git(['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`])
  if (result.cancelled || result.truncated) checked(result, '校验提交')
  if (!result.ok) throw new LogError('not-found', '提交不存在或不是有效的提交', result.outputId)
  return result.stdout.trim()
}

async function resolveAnyRef(ctx: GitRunner, ref: string): Promise<string> {
  if (!validRef(ref)) throw new LogError('bad-request', '无效的提交或分支引用')
  const result: GitResult = await ctx.git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])
  if (result.cancelled || result.truncated) checked(result, '校验引用')
  if (!result.ok) throw new LogError('not-found', `引用 ${ref} 不存在或不是有效的提交`, result.outputId)
  return result.stdout.trim()
}

async function headSha(ctx: GitRunner): Promise<string> {
  const result: GitResult = await ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  if (result.cancelled || result.truncated || (!result.ok && result.code !== 1)) checked(result, '读取 HEAD')
  return result.ok ? result.stdout.trim() : ''
}

function parseFileLogBatch(raw: string): Array<{ commit: GitLogCommit; body: string }> {
  if (!raw) return []
  const tokens = raw.split('\0')
  const items: Array<{ commit: GitLogCommit; body: string }> = []
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]
    if (!token) { index++; continue }
    const cleaned = token.replace(/^\r?\n/, '')
    if (!cleaned.startsWith('\x1e')) { index++; continue }
    const commit = parseGitLogOutput(cleaned)[0]
    if (!commit) throw new LogError('git-failed', '提交历史格式无效')
    const body = tokens[++index] ?? ''
    index++
    while (index < tokens.length) {
      const next = tokens[index]
      if (!next) { index++; continue }
      const statusToken = next.replace(/^\r?\n/, '')
      if (statusToken.startsWith('\x1e')) break
      if (/^[AMDRCTUXB]\d*$/i.test(statusToken)) {
        const code = statusToken[0].toUpperCase()
        if (code === 'R' || code === 'C') {
          const origPath = tokens[index + 1]
          const newPath = tokens[index + 2]
          if (origPath && newPath && !commit.filePath) {
            commit.fileStatus = code
            commit.fileOrigPath = origPath
            commit.filePath = newPath
          }
          index += 3
        } else {
          const filePath = tokens[index + 1]
          if (filePath && !commit.filePath) {
            commit.fileStatus = code
            commit.filePath = filePath
          }
          index += 2
        }
      } else {
        index++
      }
    }
    items.push({ commit, body })
  }
  return items
}

function parseDiffFileChanges(statusesRaw: string, statsRaw: string): GitCommitFileChange[] {
  const statuses = statusesRaw.split('\0')
  const stats = statsRaw.split('\0')
  const files: GitCommitFileChange[] = []
  for (let index = 0; index < statuses.length && statuses[index];) {
    const status = statuses[index++]
    const renamed = status.startsWith('R') || status.startsWith('C')
    const firstPath = statuses[index++]
    const filePath = renamed ? statuses[index++] : firstPath
    if (!firstPath || !filePath) throw new LogError('git-failed', '提交文件格式无效')
    files.push({ status: status[0], path: filePath, ...(renamed ? { origPath: firstPath } : {}), additions: 0, deletions: 0 })
  }
  const byPath = new Map(files.map((file) => [file.path, file]))
  for (let index = 0; index < stats.length && stats[index];) {
    const entry = stats[index++]
    const firstTab = entry.indexOf('\t')
    const secondTab = entry.indexOf('\t', firstTab + 1)
    if (firstTab < 0 || secondTab < 0) throw new LogError('git-failed', '提交统计格式无效')
    const additions = entry.slice(0, firstTab)
    const deletions = entry.slice(firstTab + 1, secondTab)
    let filePath = entry.slice(secondTab + 1)
    if (!filePath) { index++; filePath = stats[index++] }
    const file = byPath.get(filePath)
    if (!file) throw new LogError('git-failed', '提交统计与文件清单不一致')
    if (additions === '-' || deletions === '-') file.binary = true
    else { file.additions = Number(additions); file.deletions = Number(deletions) }
  }
  return files
}

export async function getLog(ctx: RepoContext, input: GitLogRequest): Promise<GitUiResult<GitLogData>> {
  try {
    if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1) || input.skip !== undefined && (!Number.isSafeInteger(input.skip) || input.skip < 0)) throw new LogError('bad-request', '无效的分页参数')
    if (input.query !== undefined && typeof input.query !== 'string' || input.author !== undefined && (typeof input.author !== 'string' || /[\x00\r\n]/.test(input.author))) throw new LogError('bad-request', '无效的搜索参数')
    const scope = input.scope ?? 'current'
    const wide = scope === 'all' || scope === 'primary'
    if (!wide && scope !== 'current' && !validRef(scope)) throw new LogError('bad-request', '无效的引用')
    if (input.path !== undefined && (typeof input.path !== 'string' || !input.path || /[\x00\r\n\\]/.test(input.path) || input.path.startsWith('/') || /^[a-z]:/i.test(input.path) || input.path.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'))) throw new LogError('bad-request', '无效的路径')
    if (input.snapshotTips !== undefined && (!Array.isArray(input.snapshotTips) || !input.snapshotTips.length || input.snapshotTips.length > 500 ||
      input.snapshotTips.some(sha => typeof sha !== 'string' || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(sha)))) throw new LogError('bad-request', '无效的历史快照')
    let snapshotTips = input.snapshotTips
    const [head, refsResult] = await Promise.all([
      headSha(ctx),
      !snapshotTips && wide
        ? ctx.git(['for-each-ref', '--sort=-committerdate', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes', ...(scope === 'all' ? ['refs/tags'] : [])], { maxBytes: MAX_OUTPUT })
        : undefined
    ])
    if (!snapshotTips && scope === 'current' && head) snapshotTips = [head]
    if (!snapshotTips && !wide && scope !== 'current') {
      const resolved = await ctx.git(['rev-parse', '--verify', '--end-of-options', `${scope}^{commit}`])
      if (resolved.truncated) checked(resolved, '校验引用')
      if (!resolved.ok) throw new LogError('not-found', '引用不存在或不是提交')
      snapshotTips = [resolved.stdout.trim()]
    }
    if (refsResult) {
      const refs = checked(refsResult, '读取引用').split('\n').map(line => line.trim()).filter(Boolean)
        .filter(line => scope === 'all' || !/^\S+ refs\/(?:heads|remotes\/[^/]+)\/agentdeck\//.test(line))
        .map(line => line.split(' ')[0])
      snapshotTips = [...new Set([...(head ? [head] : []), ...refs])].slice(0, 500)
    }
    if (!snapshotTips?.length) return { ok: true, data: { commits: [], hasMore: false, nextSkip: input.skip ?? 0, headSha: head } }
    const limit = Math.min(input.limit ?? 200, 500)
    const skip = input.skip ?? 0
    const query = (input.query ?? '').toLowerCase()
    const trackFile = !!input.path
    const followRenames = trackFile && input.follow !== false
    const matches: GitLogCommit[] = []
    let offset = query ? 0 : skip
    let matched = offset
    const batchSize = query ? 500 : limit + 1
    while (matches.length <= limit) {
      const args = [
        '-c', 'core.quotePath=false',
        'log', '--date-order', '--decorate=full', // 按提交时间排序（各分支按时间交错），同时保证子先于父
        ...(followRenames ? ['--follow'] : []),
        ...(trackFile ? ['--name-status', '-z'] : []),
        `--format=${FORMAT}%x00${query ? '%b' : ''}%x00`,
        `--skip=${offset}`,
        `--max-count=${batchSize}`
      ]
      if (input.author) args.push('--fixed-strings', '--regexp-ignore-case', `--author=${input.author}`)
      args.push(...snapshotTips)
      if (input.path) args.push('--', `:(top,literal)${input.path}`)
      const raw = checked(await ctx.git(args, { maxBytes: MAX_OUTPUT }), '读取提交历史')
      let count = 0
      if (trackFile) {
        const batch = parseFileLogBatch(raw)
        count = batch.length
        for (const { commit, body } of batch) {
          if (query && ![commit.hash, commit.shortHash, commit.subject, body, commit.author, commit.authorEmail, commit.filePath || '', commit.fileOrigPath || '', ...commit.refs.map((ref) => ref.name)].some((value) => value.toLowerCase().includes(query))) continue
          if (matched++ >= skip) matches.push(commit)
          if (matches.length > limit) break
        }
      } else {
        const records = raw.split('\0')
        count = (records.length - 1) / 2
        if (!Number.isInteger(count)) throw new LogError('git-failed', '提交历史格式无效')
        for (let index = 0; index < count; index++) {
          const body = records[2 * index + 1]
          const commit = parseGitLogOutput(records[2 * index])[0]
          if (!commit) throw new LogError('git-failed', '提交历史格式无效')
          if (query && ![commit.hash, commit.shortHash, commit.subject, body, commit.author, commit.authorEmail, ...commit.refs.map((ref) => ref.name)].some((value) => value.toLowerCase().includes(query))) continue
          if (matched++ >= skip) matches.push(commit)
          if (matches.length > limit) break
        }
      }
      if (count < batchSize || matches.length > limit) break
      offset += count
    }
    const hasMore = matches.length > limit
    const commits = matches.slice(0, limit)
    return { ok: true, data: { commits, hasMore, nextSkip: skip + commits.length, headSha: head, ...(snapshotTips?.length ? { snapshotTips } : {}) } }
  } catch (error) { return fail(error) }
}

export async function getCommitDetail(ctx: RepoContext, input: GitCommitDetailRequest): Promise<GitUiResult<GitCommitDetail>> {
  try {
    const sha = await resolveCommit(ctx, input.commitSha)
    const format = `${FORMAT}%x00%b%x00%cn%x00%cI%x00`
    const raw = checked(await ctx.git(['show', '-s', '--decorate=full', `--format=${format}`, sha], { maxBytes: MAX_OUTPUT }), '读取提交详情')
    const [metadata, body, committer, committerDate] = raw.split('\0')
    const commit = parseGitLogOutput(metadata)[0]
    if (!commit || body === undefined || committer === undefined || committerDate === undefined) throw new LogError('git-failed', '提交详情格式无效')
    const common = ['diff-tree', '--root', '--no-commit-id', '-r', '-M', '-z']
    const revisions = commit.parents.length ? [commit.parents[0], sha] : [sha]
    const [statuses, stats] = await Promise.all([
      ctx.git([...common, '--name-status', ...revisions], { maxBytes: MAX_OUTPUT }),
      ctx.git([...common, '--numstat', ...revisions], { maxBytes: MAX_OUTPUT })
    ])
    const files = parseDiffFileChanges(checked(statuses, '读取提交文件'), checked(stats, '读取提交统计'))
    return { ok: true, data: { ...commit, body, committer, committerDate, files: files.slice(0, 1000), ...(files.length > 1000 ? { truncatedFiles: true } : {}) } }
  } catch (error) { return fail(error) }
}

export async function compareRefs(ctx: RepoContext, input: GitCompareRefsRequest): Promise<GitUiResult<GitCompareRefsData>> {
  try {
    const mode: GitCompareMode = input.mode ?? 'three-dot'
    if (mode !== 'three-dot' && mode !== 'two-dot') throw new LogError('bad-request', '无效的对比模式')
    const baseSha = await resolveAnyRef(ctx, input.baseRef)
    const targetSha = await resolveAnyRef(ctx, input.targetRef)
    const countsRaw = checked(await ctx.git(['rev-list', '--left-right', '--count', `${baseSha}...${targetSha}`]), '统计提交差异')
    const [behindStr, aheadStr] = countsRaw.trim().split(/\s+/)
    const behindCount = Number(behindStr) || 0
    const aheadCount = Number(aheadStr) || 0

    let mergeBaseSha: string | undefined
    const mergeBase = await ctx.git(['merge-base', baseSha, targetSha])
    if (mergeBase.ok && !mergeBase.truncated && /^[0-9a-f]{40,64}$/i.test(mergeBase.stdout.trim())) {
      mergeBaseSha = mergeBase.stdout.trim()
    } else if (!mergeBase.ok && mergeBase.code !== 1) {
      checked(mergeBase, '计算共同祖先')
    }

    let leftSha = baseSha
    let effectiveMode: GitCompareMode = mode
    let note: string | undefined
    if (mode === 'three-dot') {
      if (mergeBaseSha) leftSha = mergeBaseSha
      else {
        effectiveMode = 'two-dot'
        note = '两引用无共同祖先，当前已自动切换为两端直接对比'
      }
    }

    const common = ['-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', '-z']
    const statusesRaw = checked(await ctx.git([...common, '--name-status', leftSha, targetSha], { maxBytes: MAX_OUTPUT }), '读取对比文件清单')
    const statsRaw = checked(await ctx.git([...common, '--numstat', leftSha, targetSha], { maxBytes: MAX_OUTPUT }), '读取对比统计')
    const allFiles = parseDiffFileChanges(statusesRaw, statsRaw)
    const totalAdditions = allFiles.reduce((sum, file) => sum + file.additions, 0)
    const totalDeletions = allFiles.reduce((sum, file) => sum + file.deletions, 0)
    return {
      ok: true,
      data: {
        baseRef: input.baseRef,
        targetRef: input.targetRef,
        baseSha,
        targetSha,
        ...(mergeBaseSha ? { mergeBaseSha } : {}),
        mode,
        effectiveMode,
        aheadCount,
        behindCount,
        totalAdditions,
        totalDeletions,
        files: allFiles.slice(0, 1000),
        ...(allFiles.length > 1000 ? { truncatedFiles: true } : {}),
        ...(note ? { note } : {})
      }
    }
  } catch (error) { return fail(error) }
}

function countBufferLines(buf: Buffer): number {
  if (!buf.length) return 0
  let count = 0
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 10) count++
  }
  if (buf[buf.length - 1] !== 10) count++
  return count
}

export async function getBlame(ctx: RepoContext, input: GitBlameRequest): Promise<GitUiResult<GitBlameData>> {
  try {
    let file: string
    try { [file] = validateFiles([input.file]) } catch (error) {
      throw new LogError('bad-request', error instanceof Error ? error.message : String(error))
    }
    const ignoreWhitespace = input.ignoreWhitespace === true
    const maxLines = input.maxLines !== undefined
      ? Math.max(1, Math.min(BLAME_HARD_MAX_LINES, Math.floor(input.maxLines)))
      : BLAME_DEFAULT_MAX_LINES
    if (input.maxLines !== undefined && (!Number.isSafeInteger(input.maxLines) || input.maxLines < 1 || input.maxLines > BLAME_HARD_MAX_LINES)) {
      throw new LogError('bad-request', '无效的追溯行数上限')
    }

    let resolvedRef: string | undefined
    let totalLines = 0
    let truncatedByRange = false
    let sizeBytes = 0

    if (input.ref !== undefined) {
      resolvedRef = await resolveAnyRef(ctx, input.ref)
      const typeCheck = await ctx.git(['cat-file', '-t', `${resolvedRef}:${file}`])
      if (typeCheck.truncated) checked(typeCheck, '检查历史文件类型')
      if (!typeCheck.ok) throw new LogError('not-found', '指定提交中不存在此文件')
      if (typeCheck.stdout.trim() !== 'blob') throw new LogError('bad-request', '仅支持对普通文本文件执行逐行追溯')
      const sizeRes = checked(await ctx.git(['cat-file', '-s', `${resolvedRef}:${file}`]), '读取文件大小')
      sizeBytes = Number(sizeRes.trim()) || 0
      const probe: GitResult = await ctx.git(['show', `${resolvedRef}:${file}`], {
        maxBytes: sizeBytes <= BLAME_MAX_FILE_BYTES ? Math.max(BLAME_PROBE_BYTES, sizeBytes + 16) : BLAME_PROBE_BYTES,
        captureBuffer: true
      } as Parameters<RepoContext['git']>[1])
      if (!probe.ok && !probe.truncated) checked(probe, '探测历史文件内容')
      const buf = probe.stdoutBuffer ?? Buffer.from(probe.stdout, 'utf8')
      const headSlice = buf.subarray(0, Math.min(buf.length, BLAME_PROBE_BYTES))
      if (headSlice.includes(0)) {
        return {
          ok: true,
          data: { file, ref: resolvedRef, ignoreWhitespace, binary: true, truncated: false, totalLines: 0, lines: [], note: '二进制文件不支持逐行追溯' }
        }
      }
      if (sizeBytes === 0) {
        return {
          ok: true,
          data: { file, ref: resolvedRef, ignoreWhitespace, binary: false, truncated: false, totalLines: 0, lines: [], note: '空文件，无代码行可追溯' }
        }
      }
      if (sizeBytes > BLAME_MAX_FILE_BYTES || probe.truncated) {
        truncatedByRange = true
      } else {
        totalLines = countBufferLines(buf)
        if (totalLines > maxLines) truncatedByRange = true
      }
    } else {
      const tracked = await ctx.git(['ls-files', '--error-unmatch', '--', `:(top,literal)${file}`])
      if (!tracked.ok) throw new LogError('unsupported', '未跟踪文件尚无提交历史，暂存并提交后即可逐行追溯')
      const absPath = await safePath(ctx.dir, file).catch((err) => {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') throw new LogError('not-found', '工作区中不存在该文件')
        throw new LogError('bad-request', err instanceof Error ? err.message : String(err))
      })
      const handle = await fs.open(absPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
      try {
        const stat = await handle.stat()
        if (!stat.isFile()) throw new LogError('bad-request', '仅支持对普通文件执行逐行追溯')
        sizeBytes = stat.size
        const probeSize = Math.min(sizeBytes, BLAME_PROBE_BYTES)
        const probeBuf = Buffer.allocUnsafe(probeSize)
        if (probeSize > 0) await handle.read(probeBuf, 0, probeSize, 0)
        if (probeBuf.includes(0)) {
          return {
            ok: true,
            data: { file, ignoreWhitespace, binary: true, truncated: false, totalLines: 0, lines: [], note: '二进制文件不支持逐行追溯' }
          }
        }
        if (sizeBytes === 0) {
          return {
            ok: true,
            data: { file, ignoreWhitespace, binary: false, truncated: false, totalLines: 0, lines: [], note: '空文件，无代码行可追溯' }
          }
        }
        if (sizeBytes > BLAME_MAX_FILE_BYTES) {
          truncatedByRange = true
        } else {
          const fullBuf = Buffer.allocUnsafe(sizeBytes)
          let offset = 0
          while (offset < sizeBytes) {
            const { bytesRead } = await handle.read(fullBuf, offset, sizeBytes - offset, offset)
            if (!bytesRead) break
            offset += bytesRead
          }
          totalLines = countBufferLines(fullBuf.subarray(0, offset))
          if (totalLines > maxLines) truncatedByRange = true
        }
      } finally {
        await handle.close()
      }
    }

    const args = [
      '-c', 'core.quotePath=false',
      'blame', '--porcelain',
      ...(ignoreWhitespace ? ['-w'] : []),
      ...(truncatedByRange ? ['-L', `1,${maxLines}`] : []),
      ...(resolvedRef ? [resolvedRef] : []),
      '--', file
    ]
    const rawResult: GitResult = await ctx.git(args, { maxBytes: BLAME_MAX_BYTES })
    if (rawResult.cancelled) throw new LogError('cancelled', '逐行追溯已取消', rawResult.outputId)
    if (!rawResult.ok && !rawResult.truncated) checked(rawResult, '逐行追溯')
    const lines = parseGitBlamePorcelain(rawResult.stdout)
    const truncated = truncatedByRange || rawResult.truncated
    const reportedTotal = totalLines || lines.length
    const note = truncated
      ? `文件较大，已安全截断并展示前 ${lines.length} 行追溯结果${totalLines > lines.length ? `（共 ${totalLines} 行）` : ''}`
      : undefined
    return {
      ok: true,
      data: {
        file,
        ...(resolvedRef ? { ref: resolvedRef } : {}),
        ignoreWhitespace,
        binary: false,
        truncated,
        totalLines: reportedTotal,
        lines,
        ...(note ? { note } : {})
      }
    }
  } catch (error) { return fail(error) }
}

/** 硬重置会覆盖的未跟踪文件（含忽略文件、文件与目录互相遮挡）。只查目标有而索引没有的路径 */
async function findHardResetOverwrites(write: WriteContext, sha: string): Promise<string[]> {
  const root = checked(await write.git(['rev-parse', '--show-toplevel']), '获取仓库根目录').replace(/\r?\n$/, '')
  const incoming = checked(await write.git(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=D', '-z', sha], { maxBytes: MAX_OUTPUT }), '比较重置目标').split('\0').filter(Boolean)
  const kinds = new Map<string, Promise<'none' | 'dir' | 'file'>>()
  const kind = (file: string) => {
    const known = kinds.get(file)
    if (known) return known
    const value = lstat(path.join(root, ...file.split('/'))).then(stat => stat.isDirectory() ? 'dir' as const : 'file' as const, () => 'none' as const)
    kinds.set(file, value)
    return value
  }
  const blocked = new Set<string>()
  for (const file of incoming) {
    const parts = file.split('/')
    for (let depth = 1; depth <= parts.length; depth++) {
      const current = parts.slice(0, depth).join('/')
      const found = await kind(current)
      if (found === 'none') break
      if (found === 'file' || depth === parts.length) { blocked.add(current); break }
    }
  }
  const magic = process.platform === 'win32' || process.platform === 'darwin' ? ':(top,literal,icase)' : ':(top,literal)'
  const paths = [...blocked]
  const overwrite = new Set<string>()
  for (let index = 0; index < paths.length; index += 100) {
    const listed = checked(await write.git(['ls-files', '--others', '--full-name', '-z', '--', ...paths.slice(index, index + 100).map(file => magic + file)], { maxBytes: MAX_OUTPUT }), '检查未跟踪文件')
    for (const file of listed.split('\0')) if (file) overwrite.add(file)
  }
  return [...overwrite]
}

export async function commitOp(write: WriteContext, input: GitCommitOpInput): Promise<GitUiResult<GitCommitOpData>> {
  try {
    if (!['checkout', 'checkout-file', 'cherry-pick', 'revert', 'reset', 'fixup', 'rebase-interactive'].includes(input.op)) throw new LogError('bad-request', '无效的提交操作')
    if (input.op === 'reset' && !['soft', 'mixed', 'hard'].includes(input.resetMode)) throw new LogError('bad-request', '无效的重置模式')
    if (input.op === 'fixup' || input.op === 'rebase-interactive') {
      // 占位：阶段 2 由 rebase-plan.ts 实现（fixup = commit --fixup；交互式变基 = 注入 todo）
      throw new LogError('unsupported', '交互式变基尚未可用')
    }
    const sha = await resolveCommit(write, input.commitSha)
    if (input.expectedHeadSha !== undefined && (await headSha(write)) !== input.expectedHeadSha.toLowerCase()) throw new LogError('stale-ref', 'HEAD 已变化，请刷新后重试')
    let args: string[]
    if (input.op === 'checkout') args = ['checkout', '--progress', '--detach', sha]
    else if (input.op === 'checkout-file') {
      let file: string
      try { [file] = validateFiles([input.file]) } catch (error) { throw new LogError('bad-request', error instanceof Error ? error.message : String(error)) }
      const literal = `:(top,literal)${file}`
      const tree = checked(await write.git(['ls-tree', '-z', sha, '--', literal], { maxBytes: MAX_OUTPUT }), '检查提交文件')
      const entry = tree.split('\0').filter(Boolean).find(item => item.slice(item.indexOf('\t') + 1) === file && item.includes('\t'))
      if (!entry) throw new LogError('not-found', '提交中不存在该文件')
      const [mode, type] = entry.slice(0, entry.indexOf('\t')).split(' ')
      if (!['100644', '100755'].includes(mode) || type !== 'blob') throw new LogError('bad-request', '仅允许恢复普通文件')
      const root = checked(await write.git(['rev-parse', '--show-toplevel']), '获取仓库根目录').replace(/\r?\n$/, '')
      try { await safePath(root, file, true) } catch (error) {
        if ((error as { code?: string }).code === 'bad-request') throw new LogError('bad-request', error instanceof Error ? error.message : String(error))
        throw error
      }
      args = ['checkout', sha, '--', literal]
    } else if (input.op === 'reset') args = ['reset', `--${input.resetMode}`, sha]
    else {
      const parents = checked(await write.git(['rev-list', '--parents', '-n', '1', sha]), '读取提交父节点').trim().split(/\s+/)
      const parentCount = parents.length - 1
      if (parentCount > 1 && (!Number.isSafeInteger(input.mainline) || input.mainline! < 1 || input.mainline! > parentCount)) throw new LogError('bad-request', '合并提交需指定主线父提交编号')
      if (parentCount <= 1 && input.mainline !== undefined) throw new LogError('bad-request', '非合并提交不能指定主线父提交编号')
      args = [input.op, ...(input.op === 'revert' ? ['--no-edit'] : []), ...(input.mainline !== undefined ? ['-m', String(input.mainline)] : []), sha]
    }
    // 硬重置：执行前找出会被覆盖的未跟踪文件（含忽略文件、目录与文件互相遮挡）。
    // 首次与授权重试都复扫，并以清单标识（overwriteToken）绑定用户确认过的内容：
    // 确认期间清单变化（新增/删除文件）则拒绝并返回新清单，避免放行用户没有确认过的文件。
    if (input.op === 'reset' && input.resetMode === 'hard') {
      const overwriteFiles = await findHardResetOverwrites(write, sha)
      if (overwriteFiles.length) {
        const overwriteToken = overwriteListToken(overwriteFiles)
        if (input.allowOverwriteUntracked !== true) {
          return { ok: false, code: 'git-failed', error: `硬重置会覆盖 ${overwriteFiles.length} 个未跟踪文件（含忽略文件），请确认后再执行`, overwriteFiles, overwriteToken }
        }
        if (input.overwriteToken !== overwriteToken) {
          return { ok: false, code: 'git-failed', error: '待覆盖文件清单已变化，请重新确认', overwriteFiles, overwriteToken }
        }
      }
    }
    const isLargeWrite = input.op === 'checkout' || input.op === 'reset' || input.op === 'cherry-pick' || input.op === 'revert'
    const result = await write.git(args, {
      readOnly: false,
      env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' },
      ...(isLargeWrite ? {
        progressPolicy: GIT_PROGRESS_POLICIES.worktreeWrite,
        progressPhase: input.op === 'checkout' ? 'checkout' : 'other',
        progressStage: 'writing',
        cancellable: false
      } : {})
    })
    if (!result.ok && !result.cancelled && (input.op === 'cherry-pick' || input.op === 'revert')) {
      const kind = await write.conflictKind()
      const filesResult = await write.git(['diff', '--name-only', '--diff-filter=U', '-z'], { maxBytes: MAX_OUTPUT })
      const files = checked(filesResult, '读取冲突文件').split('\0').filter(Boolean)
      if (kind || files.length) return { ok: false, code: 'conflict', error: sanitizeGitOutput(result.stderr.trim() || result.stdout.trim() || '操作发生冲突').slice(0, 2000), conflictKind: kind ?? input.op, conflictFiles: files, ...(result.outputId ? { outputId: result.outputId } : {}) }
    }
    checked(result, '提交操作')
    const head = await headSha(write)
    return { ok: true, data: { op: input.op, summary: input.op === 'checkout-file' ? `已恢复文件至提交 ${sha.slice(0, 7)}` : sanitizeGitOutput(result.stdout.trim() || result.stderr.trim() || '操作完成').slice(0, 2000), headSha: head }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) { return fail(error) }
}
