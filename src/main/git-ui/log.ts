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
import { classifyFailure } from './git-errors'
import { validateFiles, type WriteContext } from './commit'
import { GIT_PROGRESS_POLICIES } from './progress'
import { rebaseInteractive } from './rebase-plan'
import { safePath } from './safe-path'

type GitResult = Awaited<ReturnType<RepoContext['git']>> & { cancelled?: boolean; timedOut?: boolean; interruptedWrite?: boolean; staleLockDetected?: boolean; outputId?: string; stdoutBuffer?: Buffer }
/** 碰撞检测只读 ok / code / stdout / stderr / truncated：RepoContext.git 与 WriteContext.git（后者多一个 cancelled）的公共子集 */
type OverwriteProbeGit = (args: string[], opts?: { maxBytes?: number }) => Promise<Pick<GitResult, 'ok' | 'code' | 'stdout' | 'stderr' | 'truncated'>>
type GitRunner = Pick<RepoContext, 'git'>
const MAX_OUTPUT = 64 * 1024 * 1024
const BLAME_MAX_BYTES = 4 * 1024 * 1024
const BLAME_PROBE_BYTES = 8 * 1024
const BLAME_MAX_FILE_BYTES = 1024 * 1024
const BLAME_DEFAULT_MAX_LINES = 2000
const BLAME_HARD_MAX_LINES = 5000
const FORMAT = '%x1e%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%s'
/** 待推送标记集合的哈希上限：超出部分不标记（只影响高亮，不影响历史本身） */
const UNPUSHED_MAX = 5000

/**
 * 本地分支可达、任何远端引用都不可达的提交 = 尚未推送。与 primary/all 范围一致排除 agentdeck/ 集成分支；
 * 仓库没有任何远端引用时视为无处可推、返回空集。任何失败都退化为「不标记」，不影响历史读取。
 */
async function listUnpushed(ctx: GitRunner): Promise<string[]> {
  const hasRemote = await ctx.git(['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes'], { maxBytes: 1024 })
  if (!hasRemote.ok || !hasRemote.stdout.trim()) return []
  const result = await ctx.git(['rev-list', `--max-count=${UNPUSHED_MAX}`, '--exclude=refs/heads/agentdeck/*', '--branches', '--not', '--remotes'], { maxBytes: 64 * 1024 * 1024 })
  return result.ok && !result.truncated ? result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : []
}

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
    throw new LogError(
      classifyFailure(result),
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

/** query 按 Hash 前缀精确匹配的形式（7–64 位十六进制） */
const HASH_PREFIX_QUERY = /^[0-9a-f]{7,64}$/i

type LogSearchPlan = {
  /** 主 walk 的 git 侧过滤参数（--grep / --author / --committer / -S / 日期），须置于 rev 参数之前 */
  filters: string[]
  /** message 模式「提交说明 ∪ 作者」并集的 --author=<query> 维度 walk；null = 单命令路径 */
  unionFilters: string[] | null
  /** 非 null 时 query 走 Hash 前缀路径：从 0 分批扫描 + Node 侧前缀匹配 */
  hashPrefix: string | null
  /** regex 模式开启：git 可能因非法搜索表达式退出 128 */
  regexActive: boolean
}

/**
 * 把搜索条件下沉为 git 原生过滤参数。query 为空时不产生 query 相关过滤（--grep / -S / Hash 前缀都不加）；
 * 7–64 位十六进制的 query 按 Hash 前缀处理，git 侧仅叠加 author/committer/日期。
 * git 的头部模式跨类别（--grep × --author × --committer）只取「与」（git 文档 Commit Limiting，2.49 实测一致）：
 * 「提交说明 ∪ 作者」的并集在无显式 author 过滤时拆成 --grep=<query> 与 --author=<query> 两条 walk 在 Node 合并；
 * 有显式 author 过滤时 query 只搜提交说明（--grep=<query> --author=<author> 跨类别「与」）。
 * content 模式 = -S，与头部过滤天然取「与」。regex/caseSensitive 仅由下沉 git 的 message query 驱动，
 * content 模式对 -S 无意义，author/committer 始终字面量 + 忽略大小写。
 */
/** 纯日期输入（YYYY-MM-DD）：显式补全起止时刻，避免 git approxidate 按当前墙钟时分秒截断当天边界 */
const BARE_ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

function buildSearchPlan(input: GitLogRequest, query: string): LogSearchPlan {
  const rangeFilters: string[] = []
  if (input.since) rangeFilters.push(`--since=${BARE_ISO_DATE.test(input.since) ? `${input.since}T00:00:00` : input.since}`)
  if (input.until) rangeFilters.push(`--until=${BARE_ISO_DATE.test(input.until) ? `${input.until}T23:59:59` : input.until}`)
  const hashPrefix = query && HASH_PREFIX_QUERY.test(query) ? query.toLowerCase() : null
  const messageQuery = !!query && !hashPrefix && input.searchMode !== 'content'
  const contentQuery = !!query && !hashPrefix && input.searchMode === 'content'
  const regexActive = (messageQuery || contentQuery) && input.regex === true
  const headerFlags = [
    messageQuery && input.regex === true ? '-E' : '--fixed-strings',
    ...(messageQuery && input.caseSensitive !== true ? ['--regexp-ignore-case'] : [])
  ]
  const identity: string[] = []
  if (input.author) identity.push(`--author=${input.author}`)
  if (input.committer) identity.push(`--committer=${input.committer}`)
  const filters = [...rangeFilters]
  // 旗标须随 --grep 一同下发（否则默认 BRE 且大小写敏感）；仅 content 模式且无身份过滤时才不需要
  if (messageQuery || identity.length) filters.push(...headerFlags)
  if (messageQuery) filters.push(`--grep=${query}`)
  if (contentQuery) filters.push(`-S${query}`, ...(input.regex === true ? ['--pickaxe-regex'] : []))
  filters.push(...identity)
  if (messageQuery && !input.author) {
    return {
      filters,
      unionFilters: [...headerFlags, `--author=${query}`, ...identity, ...rangeFilters],
      hashPrefix: null,
      regexActive
    }
  }
  return { filters, unionFilters: null, hashPrefix, regexActive }
}

/** 执行 log 命令；regex 模式下 git 因非法搜索表达式退出 128 时转 bad-request（stderr 首行脱敏后随错误返回） */
async function runLogCommand(ctx: GitRunner, args: string[], regexActive: boolean): Promise<string> {
  const result: GitResult = await ctx.git(args, { maxBytes: MAX_OUTPUT })
  if (regexActive && !result.ok && !result.cancelled && !result.truncated && result.code === 128) {
    const line = result.stderr.split(/\r?\n/).find(part => part.trim()) ?? ''
    throw new LogError('bad-request', `搜索表达式无效：${sanitizeGitOutput(line).trim() || 'Git 拒绝了该搜索表达式'}`, result.outputId)
  }
  return checked(result, '读取提交历史')
}

export async function getLog(ctx: RepoContext, input: GitLogRequest): Promise<GitUiResult<GitLogData>> {
  try {
    if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1) || input.skip !== undefined && (!Number.isSafeInteger(input.skip) || input.skip < 0)) throw new LogError('bad-request', '无效的分页参数')
    if (input.query !== undefined && typeof input.query !== 'string' || input.author !== undefined && (typeof input.author !== 'string' || /[\x00\r\n]/.test(input.author))) throw new LogError('bad-request', '无效的搜索参数')
    if (input.searchMode !== undefined && input.searchMode !== 'message' && input.searchMode !== 'content' || input.regex !== undefined && typeof input.regex !== 'boolean' || input.caseSensitive !== undefined && typeof input.caseSensitive !== 'boolean' ||
      input.since !== undefined && (typeof input.since !== 'string' || /[\x00\r\n]/.test(input.since)) || input.until !== undefined && (typeof input.until !== 'string' || /[\x00\r\n]/.test(input.until)) ||
      input.committer !== undefined && (typeof input.committer !== 'string' || /[\x00\r\n]/.test(input.committer))) throw new LogError('bad-request', '无效的搜索参数')
    const scope = input.scope ?? 'current'
    const wide = scope === 'all' || scope === 'primary'
    if (!wide && scope !== 'current' && !validRef(scope)) throw new LogError('bad-request', '无效的引用')
    if (input.path !== undefined && (typeof input.path !== 'string' || !input.path || /[\x00\r\n\\]/.test(input.path) || input.path.startsWith('/') || /^[a-z]:/i.test(input.path) || input.path.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'))) throw new LogError('bad-request', '无效的路径')
    if (input.snapshotTips !== undefined && (!Array.isArray(input.snapshotTips) || !input.snapshotTips.length || input.snapshotTips.length > 500 ||
      input.snapshotTips.some(sha => typeof sha !== 'string' || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(sha)))) throw new LogError('bad-request', '无效的历史快照')
    let snapshotTips = input.snapshotTips
    const snapshotTipsFromInput = !!snapshotTips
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
    const unpushed = snapshotTipsFromInput ? [] : await listUnpushed(ctx)
    const unpushedMark = unpushed.length ? { unpushed } : {}
    if (!snapshotTips?.length) return { ok: true, data: { commits: [], hasMore: false, nextSkip: input.skip ?? 0, headSha: head, ...unpushedMark } }
    const limit = Math.min(input.limit ?? 200, 500)
    const skip = input.skip ?? 0
    const query = input.query ?? ''
    const trackFile = !!input.path
    const followRenames = trackFile && input.follow !== false
    const search = buildSearchPlan(input, query)
    const parseCommits = (raw: string): Array<{ commit: GitLogCommit; commitDate: string }> => {
      if (trackFile) return parseFileLogBatch(raw).map(({ commit, body }) => ({ commit, commitDate: body }))
      const records = raw.split('\0')
      const count = (records.length - 1) / 2
      if (!Number.isInteger(count)) throw new LogError('git-failed', '提交历史格式无效')
      const items: Array<{ commit: GitLogCommit; commitDate: string }> = []
      for (let index = 0; index < count; index++) {
        const commit = parseGitLogOutput(records[2 * index])[0]
        if (!commit) throw new LogError('git-failed', '提交历史格式无效')
        items.push({ commit, commitDate: records[2 * index + 1] ?? '' })
      }
      return items
    }
    if (search.unionFilters) {
      // message 模式「提交说明 ∪ 作者」并集：--grep 与 --author 各走一条 walk（fetch 到 skip+limit+1 即可保证
      // 合并排序后的页面前缀稳定），按提交日期降序合并去重后切片分页
      const fetchSize = skip + limit + 1
      const seen = new Set<string>()
      const merged: Array<{ commit: GitLogCommit; commitDate: string }> = []
      for (const filters of [search.filters, search.unionFilters]) {
        const args = [
          '-c', 'core.quotePath=false',
          'log', '--date-order', '--decorate=full', // 按提交时间排序（各分支按时间交错），同时保证子先于父
          ...(followRenames ? ['--follow'] : []),
          ...(trackFile ? ['--name-status', '-z'] : []),
          `--format=${FORMAT}%x00%cI%x00`,
          `--max-count=${fetchSize}`,
          ...filters,
          ...snapshotTips,
          ...(input.path ? ['--', `:(top,literal)${input.path}`] : [])
        ]
        for (const { commit, commitDate } of parseCommits(await runLogCommand(ctx, args, search.regexActive))) {
          if (seen.has(commit.hash)) continue
          seen.add(commit.hash)
          merged.push({ commit, commitDate })
        }
      }
      merged.sort((x, y) => {
        const delta = (Date.parse(y.commitDate) || 0) - (Date.parse(x.commitDate) || 0)
        return delta !== 0 ? delta : x.commit.hash < y.commit.hash ? -1 : 1
      })
      const page = merged.slice(skip, skip + limit).map(({ commit }) => commit)
      return { ok: true, data: { commits: page, hasMore: merged.length > skip + limit, nextSkip: skip + page.length, headSha: head, ...(snapshotTips?.length ? { snapshotTips } : {}), ...unpushedMark } }
    }
    if (!search.hashPrefix) {
      // query 已下沉 git（无 query 或 content 模式）：一次命令完成服务端分页，多取 1 条判断 hasMore
      const args = [
        '-c', 'core.quotePath=false',
        'log', '--date-order', '--decorate=full', // 按提交时间排序（各分支按时间交错），同时保证子先于父
        ...(followRenames ? ['--follow'] : []),
        ...(trackFile ? ['--name-status', '-z'] : []),
        `--format=${FORMAT}%x00%x00`,
        `--skip=${skip}`,
        `--max-count=${limit + 1}`,
        ...search.filters,
        ...snapshotTips,
        ...(input.path ? ['--', `:(top,literal)${input.path}`] : [])
      ]
      const commits = (await parseCommits(await runLogCommand(ctx, args, search.regexActive))).map(({ commit }) => commit)
      const hasMore = commits.length > limit
      const page = commits.slice(0, limit)
      return { ok: true, data: { commits: page, hasMore, nextSkip: skip + page.length, headSha: head, ...(snapshotTips?.length ? { snapshotTips } : {}), ...unpushedMark } }
    }
    // Hash 前缀：git 无法按前缀过滤，保留从 0 分批扫描 + Node 侧前缀匹配（author/committer/日期等 git 侧参数照传）
    const q = search.hashPrefix
    const matches: GitLogCommit[] = []
    let offset = 0
    let matched = 0
    const batchSize = 500
    while (matches.length <= limit) {
      const args = [
        '-c', 'core.quotePath=false',
        'log', '--date-order', '--decorate=full', // 按提交时间排序（各分支按时间交错），同时保证子先于父
        ...(followRenames ? ['--follow'] : []),
        ...(trackFile ? ['--name-status', '-z'] : []),
        `--format=${FORMAT}%x00%x00`,
        ...search.filters,
        `--skip=${offset}`,
        `--max-count=${batchSize}`,
        ...snapshotTips,
        ...(input.path ? ['--', `:(top,literal)${input.path}`] : [])
      ]
      const batch = parseCommits(await runLogCommand(ctx, args, search.regexActive))
      for (const { commit } of batch) {
        if (!commit.hash.toLowerCase().startsWith(q) && !commit.shortHash.toLowerCase().startsWith(q)) continue
        if (matched++ >= skip) matches.push(commit)
        if (matches.length > limit) break
      }
      if (batch.length < batchSize || matches.length > limit) break
      offset += batch.length
    }
    const hasMore = matches.length > limit
    const commits = matches.slice(0, limit)
    return { ok: true, data: { commits, hasMore, nextSkip: skip + commits.length, headSha: head, ...(snapshotTips?.length ? { snapshotTips } : {}), ...unpushedMark } }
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

/** 提交身份校验（沿用 commit.ts 的做法）：缺 user.name / user.email 时给 no-git-identity 提示 */
async function requireGitIdentity(git: WriteContext['git']): Promise<void> {
  for (const key of ['user.name', 'user.email']) {
    const value = await git(['config', '--get', key])
    if (value.cancelled || value.truncated || (!value.ok && value.code !== 1)) checked(value, '检查 Git 身份')
    if (!value.ok || !value.stdout.trim()) throw new LogError('no-git-identity', '请先在本机 Git 配置 user.name 和 user.email', value.outputId)
  }
}

/**
 * 硬重置会覆盖的未跟踪文件（含忽略文件、文件与目录互相遮挡）。只查目标有而索引没有的路径。
 * 阶段 3 撤销的文件同步（op-log.ts）复用同一检测，因此导出且只依赖 write.git。
 */
export async function findHardResetOverwrites(write: { git: OverwriteProbeGit }, sha: string): Promise<string[]> {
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
    if (input.op === 'rebase-interactive') return rebaseInteractive(write, input)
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
    else if (input.op === 'fixup') {
      // 修补提交：目标必须是 HEAD 祖先且非合并提交；暂存区为空时拒绝；不在冲突中间态执行
      const kind = await write.conflictKind()
      if (kind) throw new LogError('bad-request', '请先完成或中止当前的冲突操作再记修补提交')
      const ancestor = await write.git(['merge-base', '--is-ancestor', sha, 'HEAD'])
      if (ancestor.cancelled || ancestor.truncated || (!ancestor.ok && ancestor.code !== 1)) checked(ancestor, '校验修补目标')
      if (!ancestor.ok) throw new LogError('bad-request', '修补目标不在当前分支历史中')
      const parents = checked(await write.git(['rev-list', '--parents', '-n', '1', sha]), '读取提交父节点').trim().split(/\s+/)
      if (parents.length > 2) throw new LogError('bad-request', '合并提交不能记为修补提交')
      const staged = await write.git(['diff', '--cached', '--quiet'])
      if (staged.cancelled || staged.truncated || (!staged.ok && staged.code !== 1)) checked(staged, '检查暂存区')
      if (staged.ok) throw new LogError('bad-request', '没有已暂存的改动可记为修补提交')
      await requireGitIdentity(write.git)
      args = ['commit', `--fixup=${sha}`]
    }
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
