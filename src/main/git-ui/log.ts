import { parseGitLogOutput, sanitizeGitOutput } from '../../shared/git-ui'
import type { GitCommitDetail, GitCommitDetailRequest, GitCommitFileChange, GitCommitOpData, GitCommitOpInput, GitLogCommit, GitLogData, GitLogRequest, GitUiErrorCode, GitUiResult } from '../../shared/git-ui'
import type { RepoContext } from './guard'
import { validateFiles, type WriteContext } from './commit'
import { safePath } from './refs'

type GitResult = Awaited<ReturnType<RepoContext['git']>> & { cancelled?: boolean; outputId?: string }
type GitRunner = Pick<RepoContext, 'git'>
const MAX_OUTPUT = 64 * 1024 * 1024
const FORMAT = '%x1e%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%s'

class LogError extends Error {
  constructor(readonly code: GitUiErrorCode, message: string, readonly outputId?: string) { super(message) }
}

function fail(error: unknown): GitUiResult<never> {
  const code = error instanceof LogError ? error.code : 'git-failed'
  return { ok: false, code, error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)).slice(0, 2000), ...(error instanceof LogError && error.outputId ? { outputId: error.outputId } : {}), ...(code === 'cancelled' ? { cancelled: true } : {}) }
}

function checked(result: GitResult, action: string): string {
  if (result.cancelled) throw new LogError('cancelled', `${action}已取消`, result.outputId)
  if (!result.ok || result.truncated) throw new LogError('git-failed', `${action}失败：${result.truncated ? 'Git 输出超出安全限制' : result.stderr.trim() || result.stdout.trim() || 'Git 命令失败'}`, result.outputId)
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

async function headSha(ctx: GitRunner): Promise<string> {
  const result: GitResult = await ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  if (result.cancelled || result.truncated || (!result.ok && result.code !== 1)) checked(result, '读取 HEAD')
  return result.ok ? result.stdout.trim() : ''
}

export async function getLog(ctx: RepoContext, input: GitLogRequest): Promise<GitUiResult<GitLogData>> {
  try {
    if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1) || input.skip !== undefined && (!Number.isSafeInteger(input.skip) || input.skip < 0)) throw new LogError('bad-request', '无效的分页参数')
    if (input.query !== undefined && typeof input.query !== 'string' || input.author !== undefined && (typeof input.author !== 'string' || /[\x00\r\n]/.test(input.author))) throw new LogError('bad-request', '无效的搜索参数')
    const scope = input.scope ?? 'current'
    if (scope !== 'all' && scope !== 'current' && !validRef(scope)) throw new LogError('bad-request', '无效的引用')
    if (input.path !== undefined && (typeof input.path !== 'string' || !input.path || /[\x00\r\n\\]/.test(input.path) || input.path.startsWith('/') || /^[a-z]:/i.test(input.path) || input.path.split('/').some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'))) throw new LogError('bad-request', '无效的路径')
    const head = await headSha(ctx)
    if (input.snapshotTips !== undefined && (!Array.isArray(input.snapshotTips) || !input.snapshotTips.length || input.snapshotTips.length > 500 ||
      input.snapshotTips.some(sha => typeof sha !== 'string' || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(sha)))) throw new LogError('bad-request', '无效的历史快照')
    let snapshotTips = input.snapshotTips
    if (!snapshotTips && scope === 'current' && head) snapshotTips = [head]
    if (!snapshotTips && scope !== 'all' && scope !== 'current') {
      const resolved = await ctx.git(['rev-parse', '--verify', '--end-of-options', `${scope}^{commit}`])
      if (resolved.truncated) checked(resolved, '校验引用')
      if (!resolved.ok) throw new LogError('not-found', '引用不存在或不是提交')
      snapshotTips = [resolved.stdout.trim()]
    }
    if (!snapshotTips && scope === 'all') {
      const refs = checked(await ctx.git(['for-each-ref', '--sort=-committerdate', '--format=%(objectname)', 'refs/heads', 'refs/remotes', 'refs/tags'], { maxBytes: MAX_OUTPUT }), '读取引用')
      snapshotTips = [...new Set([...(head ? [head] : []), ...refs.split('\n').map(value => value.trim()).filter(Boolean)])].slice(0, 500)
    }
    if (!snapshotTips?.length) return { ok: true, data: { commits: [], hasMore: false, nextSkip: input.skip ?? 0, headSha: head } }
    const limit = Math.min(input.limit ?? 200, 500)
    const skip = input.skip ?? 0
    const query = (input.query ?? '').toLowerCase()
    const matches: GitLogCommit[] = []
    let offset = query ? 0 : skip
    let matched = offset
    const batchSize = query ? 500 : limit + 1
    while (matches.length <= limit) {
      const args = ['log', '--topo-order', '--decorate=full', `--format=${FORMAT}%x00${query ? '%b' : ''}%x00`, `--skip=${offset}`, `--max-count=${batchSize}`]
      if (input.author) args.push('--fixed-strings', '--regexp-ignore-case', `--author=${input.author}`)
      args.push(...snapshotTips)
      if (input.path) args.push('--', `:(top,literal)${input.path}`)
      const raw = checked(await ctx.git(args, { maxBytes: MAX_OUTPUT }), '读取提交历史')
      const records = raw.split('\0')
      const count = (records.length - 1) / 2
      if (!Number.isInteger(count)) throw new LogError('git-failed', '提交历史格式无效')
      for (let index = 0; index < count; index++) {
        const body = records[2 * index + 1]
        const commit = parseGitLogOutput(records[2 * index])[0]
        if (!commit) throw new LogError('git-failed', '提交历史格式无效')
        if (query && ![commit.hash, commit.shortHash, commit.subject, body, commit.author, commit.authorEmail, ...commit.refs.map((ref) => ref.name)].some((value) => value.toLowerCase().includes(query))) continue
        if (matched++ >= skip) matches.push(commit)
        if (matches.length > limit) break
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
    const statuses = checked(await ctx.git([...common, '--name-status', ...revisions], { maxBytes: MAX_OUTPUT }), '读取提交文件').split('\0')
    const stats = checked(await ctx.git([...common, '--numstat', ...revisions], { maxBytes: MAX_OUTPUT }), '读取提交统计').split('\0')
    const files: GitCommitFileChange[] = []
    for (let index = 0; index < statuses.length && statuses[index];) {
      const status = statuses[index++]
      const renamed = status.startsWith('R') || status.startsWith('C')
      const firstPath = statuses[index++]
      const path = renamed ? statuses[index++] : firstPath
      if (!firstPath || !path) throw new LogError('git-failed', '提交文件格式无效')
      files.push({ status: status[0], path, ...(renamed ? { origPath: firstPath } : {}), additions: 0, deletions: 0 })
    }
    const byPath = new Map(files.map((file) => [file.path, file]))
    for (let index = 0; index < stats.length && stats[index];) {
      const entry = stats[index++]
      const firstTab = entry.indexOf('\t')
      const secondTab = entry.indexOf('\t', firstTab + 1)
      if (firstTab < 0 || secondTab < 0) throw new LogError('git-failed', '提交统计格式无效')
      const additions = entry.slice(0, firstTab)
      const deletions = entry.slice(firstTab + 1, secondTab)
      let path = entry.slice(secondTab + 1)
      if (!path) { index++; path = stats[index++] }
      const file = byPath.get(path)
      if (!file) throw new LogError('git-failed', '提交统计与文件清单不一致')
      if (additions === '-' || deletions === '-') file.binary = true
      else { file.additions = Number(additions); file.deletions = Number(deletions) }
    }
    return { ok: true, data: { ...commit, body, committer, committerDate, files: files.slice(0, 1000), ...(files.length > 1000 ? { truncatedFiles: true } : {}) } }
  } catch (error) { return fail(error) }
}

export async function commitOp(write: WriteContext, input: GitCommitOpInput): Promise<GitUiResult<GitCommitOpData>> {
  try {
    if (!['checkout', 'checkout-file', 'cherry-pick', 'revert', 'reset'].includes(input.op)) throw new LogError('bad-request', '无效的提交操作')
    if (input.op === 'reset' && !['soft', 'mixed', 'hard'].includes(input.resetMode)) throw new LogError('bad-request', '无效的重置模式')
    const sha = await resolveCommit(write, input.commitSha)
    if (input.expectedHeadSha !== undefined && (await headSha(write)) !== input.expectedHeadSha.toLowerCase()) throw new LogError('stale-ref', 'HEAD 已变化，请刷新后重试')
    let args: string[]
    if (input.op === 'checkout') args = ['checkout', '--detach', sha]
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
    const result = await write.git(args, { readOnly: false, env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' } })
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
