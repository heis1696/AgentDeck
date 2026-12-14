import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import type { Stats } from 'node:fs'
import { lstat, open, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { sanitizeGitOutput } from '../../shared/git-ui'
import type {
  GitCommitData, GitCommitInput, GitConflictActionData, GitConflictActionInput,
  GitConflictKind, GitConflictResolveSideInput, GitDiscardData, GitDiscardInput,
  GitStageData, GitStageInput, GitUiErrorCode, GitUiResult
} from '../../shared/git-ui'

export interface WriteContext {
  git: (args: string[], opts?: { readOnly?: boolean; maxBytes?: number; env?: NodeJS.ProcessEnv; backupPath?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null; cancelled: boolean; truncated: boolean; outputId?: string }>
  backup: (op: string, content: string | Buffer) => Promise<string>
  conflictKind: () => Promise<GitConflictKind | undefined>
}

type GitResult = Awaited<ReturnType<WriteContext['git']>>
type GitFailure = Extract<GitUiResult<never>, { ok: false }>
const MAX_BACKUP_BYTES = 2 * 1024 * 1024
const BASE85 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~'

class OperationError extends Error {
  constructor(message: string, readonly code: GitUiErrorCode = 'git-failed', readonly outputId?: string, readonly backupPath?: string) {
    super(message)
  }
}

function failure(error: unknown): GitFailure {
  if (error instanceof OperationError) {
    return { ok: false, code: error.code, error: sanitizeGitOutput(error.message), ...(error.outputId ? { outputId: error.outputId } : {}), ...(error.backupPath ? { backupPath: error.backupPath } : {}), ...(error.code === 'cancelled' ? { cancelled: true } : {}) }
  }
  return { ok: false, code: 'git-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
}

function requireGit(result: GitResult, action: string): void {
  if (result.cancelled) throw new OperationError(`${action}已取消`, 'cancelled', result.outputId)
  if (!result.ok || result.truncated) {
    throw new OperationError(`${action}失败：${result.truncated ? 'Git 输出超出安全限制' : (result.stderr.trim() || result.stdout.trim() || 'Git 命令失败')}`, 'git-failed', result.outputId)
  }
}

function literalPath(file: string): string {
  return `:(top,literal)${file}`
}

function validateFiles(files: string[]): string[] {
  if (!Array.isArray(files) || files.length === 0 || files.some((file) => typeof file !== 'string')) {
    throw new OperationError('必须选择至少一个文件', 'bad-request')
  }
  const unique = [...new Set(files)]
  for (const file of unique) {
    const parts = file.split('/')
    if (!file || file.includes('\0') || file.includes('\\') || file.includes(':') || path.posix.isAbsolute(file) || path.win32.isAbsolute(file)
      || /^\.agentdeck-(worktrees|reports)$/i.test(parts[0])
      || parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'
        || (process.platform === 'win32' && (/[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))) {
      throw new OperationError(`不安全的文件路径：${file}`, 'bad-request')
    }
  }
  return unique
}

async function repositoryRoot(ctx: WriteContext): Promise<string> {
  const result = await ctx.git(['rev-parse', '--show-toplevel'])
  requireGit(result, '获取仓库根目录')
  const root = result.stdout.replace(/\r?\n$/, '')
  if (!root) throw new OperationError('无法确定仓库根目录')
  return realpath(root)
}

async function inspectFilesystem(root: string, file: string): Promise<Stats | undefined> {
  const parts = file.split('/')
  let current = root
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index])
    let stat: Stats
    try {
      stat = await lstat(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    if (stat.isSymbolicLink()) throw new OperationError(`不允许操作符号链接：${file}`, 'bad-request')
    const canonical = await realpath(current)
    const relative = path.relative(root, canonical)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
      || relative.split(path.sep).some((part) => part.toLowerCase() === '.git')) {
      throw new OperationError(`文件路径逃逸仓库或进入 Git 元数据：${file}`, 'bad-request')
    }
    if (index < parts.length - 1) {
      if (!stat.isDirectory()) throw new OperationError(`文件的父路径不是目录：${file}`, 'bad-request')
    } else {
      if (!stat.isFile()) throw new OperationError(`仅允许操作普通文件：${file}`, 'bad-request')
      return stat
    }
  }
  return undefined
}

interface IndexEntry {
  mode: string
  oid: string
  stage: number
}

async function indexEntries(ctx: WriteContext, files: string[], backupPath?: string): Promise<Map<string, IndexEntry[]>> {
  const result = await ctx.git(['ls-files', '--full-name', '--stage', '-z', '--', ...files.map(literalPath)], { maxBytes: MAX_BACKUP_BYTES + 1, ...(backupPath ? { backupPath } : {}) })
  requireGit(result, '检查索引文件')
  const selected = new Set(files)
  const entries = new Map<string, IndexEntry[]>()
  for (const record of result.stdout.split('\0').filter(Boolean)) {
    const match = /^(\d+) ([0-9a-f]+) ([0-3])\t([\s\S]+)$/.exec(record)
    if (!match || !selected.has(match[4])) throw new OperationError('所选路径包含目录或无法识别的索引条目', 'bad-request')
    const entry = { mode: match[1], oid: match[2], stage: Number(match[3]) }
    if (entry.mode !== '100644' && entry.mode !== '100755') throw new OperationError(`不支持操作符号链接或子模块：${match[4]}`, 'bad-request')
    const list = entries.get(match[4]) || []
    list.push(entry)
    entries.set(match[4], list)
  }
  return entries
}

async function checkHeadPaths(ctx: WriteContext, files: string[]): Promise<boolean> {
  const head = await ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (!head.ok) {
    if (!head.cancelled && !head.truncated && head.code === 1) return false
    requireGit(head, '检查 HEAD')
  }
  const tree = await ctx.git(['ls-tree', '-r', '--full-tree', '-z', 'HEAD', '--', ...files.map(literalPath)], { maxBytes: MAX_BACKUP_BYTES + 1 })
  requireGit(tree, '检查 HEAD 文件')
  const selected = new Set(files)
  for (const record of tree.stdout.split('\0').filter(Boolean)) {
    const match = /^(\d+) \S+ [0-9a-f]+\t([\s\S]+)$/.exec(record)
    if (!match || !selected.has(match[2])) throw new OperationError('所选路径包含目录或无法识别的 HEAD 条目', 'bad-request')
    if (match[1] !== '100644' && match[1] !== '100755') throw new OperationError(`不支持操作符号链接或子模块：${match[2]}`, 'bad-request')
  }
  return true
}

async function inspectSelection(ctx: WriteContext, files: string[]): Promise<{ root: string; entries: Map<string, IndexEntry[]> }> {
  const root = await repositoryRoot(ctx)
  for (const file of files) await inspectFilesystem(root, file)
  return { root, entries: await indexEntries(ctx, files) }
}

function sameStat(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs && left.mode === right.mode
}

interface FileSnapshot {
  file: string
  mode?: number
  data?: Buffer
}

async function snapshotFile(root: string, file: string): Promise<FileSnapshot> {
  const before = await inspectFilesystem(root, file)
  if (!before) return { file }
  if (before.size > MAX_BACKUP_BYTES) throw new OperationError(`文件超过 2MB 备份上限：${file}`, 'bad-request')
  const fullPath = path.join(root, ...file.split('/'))
  const handle = await open(fullPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0))
  try {
    const opened = await handle.stat()
    const current = await inspectFilesystem(root, file)
    if (!opened.isFile() || !current || !sameStat(before, opened) || !sameStat(before, current)) {
      throw new OperationError(`文件在备份时发生变化：${file}`)
    }
    const resolved = await realpath(fullPath)
    const relative = path.relative(root, resolved)
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new OperationError(`文件路径逃逸仓库：${file}`, 'bad-request')
    }
    const data = Buffer.alloc(before.size)
    let offset = 0
    while (offset < data.length) {
      const read = await handle.read(data, offset, data.length - offset, offset)
      if (!read.bytesRead) throw new OperationError(`文件在备份时发生变化：${file}`)
      offset += read.bytesRead
    }
    const after = await handle.stat()
    const pathAfter = await inspectFilesystem(root, file)
    if (!pathAfter || !sameStat(before, after) || !sameStat(before, pathAfter)) throw new OperationError(`文件在备份时发生变化：${file}`)
    return { file, mode: before.mode, data }
  } finally {
    await handle.close()
  }
}

function sameSnapshot(left: FileSnapshot, right: FileSnapshot): boolean {
  return left.mode === right.mode && (left.data === undefined ? right.data === undefined : right.data !== undefined && left.data.equals(right.data))
}

function quotePatchPath(file: string): string {
  let result = '"'
  for (const byte of Buffer.from(file, 'utf8')) {
    if (byte === 34 || byte === 92) result += `\\${String.fromCharCode(byte)}`
    else if (byte >= 32 && byte <= 126) result += String.fromCharCode(byte)
    else result += `\\${byte.toString(8).padStart(3, '0')}`
  }
  return `${result}"`
}

function binaryLiteral(data: Buffer): string {
  const compressed = deflateSync(data)
  const lines: string[] = []
  for (let offset = 0; offset < compressed.length; offset += 52) {
    const chunk = compressed.subarray(offset, offset + 52)
    let line = String.fromCharCode(chunk.length <= 26 ? 64 + chunk.length : 70 + chunk.length)
    for (let position = 0; position < chunk.length; position += 4) {
      const bytes = Buffer.alloc(4)
      chunk.copy(bytes, 0, position, Math.min(position + 4, chunk.length))
      let value = bytes.readUInt32BE(0)
      let encoded = ''
      for (let digit = 0; digit < 5; digit++) {
        encoded = BASE85[value % 85] + encoded
        value = Math.floor(value / 85)
      }
      line += encoded
    }
    lines.push(line)
  }
  return `literal ${data.length}\n${lines.join('\n')}\n\n`
}

function untrackedPatch(snapshot: FileSnapshot, hashAlgorithm: 'sha1' | 'sha256'): string {
  const data = snapshot.data!
  const digest = createHash(hashAlgorithm).update(`blob ${data.length}\0`).update(data).digest('hex')
  const mode = snapshot.mode! & 0o111 ? '100755' : '100644'
  return `diff --git ${quotePatchPath(`a/${snapshot.file}`)} ${quotePatchPath(`b/${snapshot.file}`)}\nnew file mode ${mode}\nindex ${'0'.repeat(digest.length)}..${digest}\nGIT binary patch\n${binaryLiteral(data)}${binaryLiteral(Buffer.alloc(0))}`
}

async function trackedBinaryPatch(ctx: WriteContext, files: string[], snapshots: FileSnapshot[], entries: Map<string, IndexEntry[]>, algorithm: 'sha1' | 'sha256'): Promise<string> {
  const result = await ctx.git(['diff', '--raw', '-z', '--no-abbrev', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-relative', '--', ...files.map(literalPath)], { maxBytes: MAX_BACKUP_BYTES + 1 })
  requireGit(result, '生成二进制备份')
  const tokens = result.stdout.split('\0')
  let patch = ''
  for (let index = 0; index < tokens.length && tokens[index]; index += 2) {
    const match = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([MD])$/.exec(tokens[index])
    const file = tokens[index + 1]
    const entry = entries.get(file)?.[0]
    const snapshot = snapshots.find((item) => item.file === file)
    if (!match || !entry || !snapshot || entry.mode !== match[1] || entry.oid !== match[3]
      || (match[2] !== '000000' && match[2] !== '100644' && match[2] !== '100755')
      || (match[2] === '000000') !== (snapshot.data === undefined)) {
      throw new OperationError('二进制备份期间文件或索引发生变化')
    }
    const data = snapshot.data || Buffer.alloc(0)
    const digest = snapshot.data === undefined ? '0'.repeat(entry.oid.length) : createHash(algorithm).update(`blob ${data.length}\0`).update(data).digest('hex')
    patch += `diff --git ${quotePatchPath(`a/${file}`)} ${quotePatchPath(`b/${file}`)}\n`
    if (match[2] === '000000') patch += `deleted file mode ${entry.mode}\n`
    else if (match[2] !== entry.mode) patch += `old mode ${entry.mode}\nnew mode ${match[2]}\n`
    patch += `index ${entry.oid}..${digest}${match[2] === entry.mode ? ` ${entry.mode}` : ''}\nGIT binary patch\n${binaryLiteral(data)}`
  }
  if (!patch) throw new OperationError('无法生成无损二进制备份')
  return patch
}

async function expandUntracked(ctx: WriteContext, requested: string[]): Promise<string[]> {
  const dirs = requested.filter(file => file.endsWith('/'))
  if (!dirs.length) return validateFiles(requested)
  validateFiles(dirs.map(dir => dir.slice(0, -1)))
  const result = await ctx.git(['ls-files', '--full-name', '--others', '--exclude-standard', '-z', '--', ...dirs.map(literalPath)], { maxBytes: 1024 * 1024 })
  requireGit(result, '展开未跟踪目录')
  const children = result.stdout.split('\0').filter(Boolean)
  if (!children.length || children.length > 2000 || children.some(child => !dirs.some(dir => child.startsWith(dir)))) {
    throw new OperationError('无法安全展开未跟踪目录，请按文件操作', 'bad-request')
  }
  return validateFiles([...requested.filter(file => !file.endsWith('/')), ...children])
}

export async function stageFiles(ctx: WriteContext, input: GitStageInput): Promise<GitUiResult<GitStageData>> {
  try {
    const files = await expandUntracked(ctx, input.files)
    await inspectSelection(ctx, files)
    const result = await ctx.git(['add', '--', ...files.map(literalPath)], { readOnly: false })
    requireGit(result, '暂存文件')
    return { ok: true, data: { affected: files.length }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return failure(error)
  }
}

export async function unstageFiles(ctx: WriteContext, input: GitStageInput): Promise<GitUiResult<GitStageData>> {
  try {
    const files = validateFiles(input.files)
    await inspectSelection(ctx, files)
    const hasHead = await checkHeadPaths(ctx, files)
    const result = await ctx.git(hasHead ? ['restore', '--staged', '--', ...files.map(literalPath)] : ['rm', '--cached', '-f', '--', ...files.map(literalPath)], { readOnly: false })
    requireGit(result, '取消暂存')
    return { ok: true, data: { affected: files.length }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return failure(error)
  }
}

export async function discardFiles(ctx: WriteContext, input: GitDiscardInput): Promise<GitUiResult<GitDiscardData>> {
  let backupPath: string | undefined
  try {
    const files = input.includeUntracked ? await expandUntracked(ctx, input.files) : validateFiles(input.files)
    const { root, entries } = await inspectSelection(ctx, files)
    for (const [file, items] of entries) {
      if (items.some((item) => item.stage !== 0)) throw new OperationError(`冲突文件不能直接丢弃：${file}`, 'conflict')
    }
    let tracked = files.filter((file) => entries.has(file))
    if (tracked.length) {
      const changed = await ctx.git(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-relative', '--', ...tracked.map(literalPath)], { maxBytes: MAX_BACKUP_BYTES + 1 })
      requireGit(changed, '检查工作区改动')
      const selected = new Set(tracked)
      const changedFiles = changed.stdout.split('\0').filter(Boolean)
      if (changedFiles.some((file) => !selected.has(file))) throw new OperationError('所选路径包含目录', 'bad-request')
      const changedSet = new Set(changedFiles)
      tracked = tracked.filter((file) => changedSet.has(file))
    }
    const candidates = files.filter((file) => !entries.has(file))
    let untracked: string[] = []
    if (input.includeUntracked && candidates.length) {
      const others = await ctx.git(['ls-files', '--full-name', '--others', '--exclude-standard', '-z', '--', ...candidates.map(literalPath)], { maxBytes: MAX_BACKUP_BYTES + 1 })
      requireGit(others, '检查未跟踪文件')
      const selected = new Set(candidates)
      untracked = others.stdout.split('\0').filter(Boolean)
      if (untracked.some((file) => !selected.has(file))) throw new OperationError('所选路径包含目录', 'bad-request')
    }
    const affected = [...tracked, ...untracked]
    if (!affected.length) return { ok: true, data: { restoredCount: 0 } }
    const snapshots: FileSnapshot[] = []
    let snapshotBytes = 0
    for (const file of affected) {
      const snapshot = await snapshotFile(root, file)
      if (untracked.includes(file) && snapshot.data === undefined) throw new OperationError(`未跟踪文件已消失：${file}`)
      snapshotBytes += snapshot.data?.length || 0
      if (snapshotBytes > MAX_BACKUP_BYTES) throw new OperationError('文件内容超过 2MB 备份上限', 'bad-request')
      snapshots.push(snapshot)
    }
    let patch = ''
    let needsBinaryPatch = false
    if (tracked.length) {
      const diff = await ctx.git(['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', '--', ...tracked.map(literalPath)], { maxBytes: MAX_BACKUP_BYTES + 1 })
      requireGit(diff, '生成备份补丁')
      needsBinaryPatch = diff.stdout.includes('\ufffd')
      if (!needsBinaryPatch) patch = diff.stdout
    }
    if (untracked.length || needsBinaryPatch) {
      const objectFormat = await ctx.git(['rev-parse', '--show-object-format'])
      requireGit(objectFormat, '检查对象格式')
      const algorithm = objectFormat.stdout.trim()
      if (algorithm !== 'sha1' && algorithm !== 'sha256') throw new OperationError('不支持的 Git 对象格式')
      if (needsBinaryPatch) patch = await trackedBinaryPatch(ctx, tracked, snapshots, entries, algorithm)
      for (const snapshot of snapshots) if (untracked.includes(snapshot.file)) patch += untrackedPatch(snapshot, algorithm)
    }
    const rawSnapshots = Buffer.from(JSON.stringify(snapshots.map((snapshot) => ({ path: snapshot.file, mode: snapshot.mode ?? null, contentBase64: snapshot.data?.toString('base64') ?? null }))), 'utf8').toString('base64')
    patch += `\n# AgentDeck raw snapshots v1 (concatenate following base64 lines to recover JSON)\n${rawSnapshots.match(/.{1,76}/g)?.map((line) => `# ${line}`).join('\n') || ''}\n`
    if (Buffer.byteLength(patch, 'utf8') > MAX_BACKUP_BYTES) throw new OperationError('备份超过 2MB 上限，已拒绝丢弃', 'bad-request')
    backupPath = await ctx.backup('discard', patch)
    if (!backupPath) throw new OperationError('无法创建备份')
    const currentEntries = await indexEntries(ctx, files, backupPath)
    if (JSON.stringify([...entries]) !== JSON.stringify([...currentEntries])) throw new OperationError('索引在备份后发生变化，已拒绝丢弃', 'git-failed', undefined, backupPath)
    for (const snapshot of snapshots) {
      if (!sameSnapshot(snapshot, await snapshotFile(root, snapshot.file))) throw new OperationError(`文件在备份后发生变化：${snapshot.file}`, 'git-failed', undefined, backupPath)
    }
    let outputId: string | undefined
    if (tracked.length) {
      const result = await ctx.git(['restore', '--worktree', '--', ...tracked.map(literalPath)], { readOnly: false, backupPath })
      outputId = result.outputId
      if (!result.ok || result.cancelled || result.truncated) throw new OperationError(`恢复文件失败，部分文件可能已更改：${result.stderr.trim() || result.stdout.trim() || 'Git 命令失败'}`, result.cancelled ? 'cancelled' : 'git-failed', result.outputId, backupPath)
    }
    for (const file of untracked) {
      const original = snapshots.find((snapshot) => snapshot.file === file)!
      if (!sameSnapshot(original, await snapshotFile(root, file))) throw new OperationError(`文件在删除前发生变化：${file}`, 'git-failed', outputId, backupPath)
      await unlink(path.join(root, ...file.split('/')))
    }
    return { ok: true, data: { restoredCount: affected.length, backupPath }, ...(outputId ? { outputId } : {}) }
  } catch (error) {
    const result = failure(error)
    return backupPath && !result.backupPath ? { ...result, backupPath } : result
  }
}

function userIdentityEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined, EMAIL: undefined, GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined }
}

export async function commitChanges(ctx: WriteContext, input: GitCommitInput): Promise<GitUiResult<GitCommitData>> {
  try {
    if (typeof input.message !== 'string' || !input.message.trim() || input.message.includes('\0')) throw new OperationError('提交说明不能为空', 'bad-request')
    const env = userIdentityEnv()
    for (const key of ['user.name', 'user.email']) {
      const value = await ctx.git(['config', '--get', key], { env })
      if (value.cancelled || value.truncated || (!value.ok && value.code !== 1)) requireGit(value, '检查 Git 身份')
      if (!value.ok || !value.stdout.trim()) throw new OperationError('请先在本机 Git 配置 user.name 和 user.email', 'no-git-identity', value.outputId)
    }
    if (input.amend) {
      const parents = await ctx.git(['rev-list', '--parents', '-n', '1', 'HEAD'])
      if (!parents.ok && !parents.cancelled && !parents.truncated) throw new OperationError('没有可修改的提交', 'amend-blocked', parents.outputId)
      requireGit(parents, '检查待修改提交')
      if (parents.stdout.trim().split(/\s+/).length > 2) throw new OperationError('不能修改合并提交', 'amend-blocked', parents.outputId)
      const published = await ctx.git(['for-each-ref', '--contains=HEAD', '--format=%(refname)', 'refs/remotes/'])
      requireGit(published, '检查远端提交')
      if (published.stdout.trim()) throw new OperationError('该提交已存在于远端跟踪分支，不能修改', 'amend-blocked', published.outputId)
      const upstream = await ctx.git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
      if (upstream.ok && upstream.stdout.trim()) {
        const ancestor = await ctx.git(['merge-base', '--is-ancestor', 'HEAD', '@{upstream}'])
        if (ancestor.ok) throw new OperationError('该提交已推送到上游，不能修改', 'amend-blocked', ancestor.outputId)
        if (ancestor.cancelled || ancestor.truncated || ancestor.code !== 1) requireGit(ancestor, '检查上游提交')
      } else if (upstream.cancelled || upstream.truncated || (upstream.code !== 1 && upstream.code !== 128)) {
        requireGit(upstream, '检查上游分支')
      }
    }
    const result = await ctx.git(['commit', ...(input.amend ? ['--amend'] : []), '-m', input.message], { readOnly: false, env })
    requireGit(result, '提交')
    const details = await ctx.git(['log', '-1', '--format=%H%x00%h%x00%s'])
    if (!details.ok || details.truncated) throw new OperationError('提交已完成，但无法读取提交信息；请刷新后检查，勿重复提交', 'git-failed', result.outputId)
    const [sha, shortSha, summary] = details.stdout.replace(/\r?\n$/, '').split('\0')
    if (!sha || !shortSha) throw new OperationError('提交已完成，但提交信息不完整；请刷新后检查，勿重复提交', 'git-failed', result.outputId)
    const branch = await ctx.git(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    if ((!branch.ok && branch.code !== 1) || branch.truncated || branch.cancelled) throw new OperationError('提交已完成，但无法读取分支；请刷新后检查，勿重复提交', 'git-failed', result.outputId)
    return { ok: true, data: { sha, shortSha, branch: branch.stdout.trim(), summary: summary || '' }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return failure(error)
  }
}

async function conflictDetails(ctx: WriteContext): Promise<{ conflictKind?: GitConflictKind; conflictFiles?: string[] }> {
  const conflictKind = await ctx.conflictKind()
  const files = await ctx.git(['diff', '--name-only', '--diff-filter=U', '-z'])
  requireGit(files, '复核未解决文件')
  return { ...(conflictKind ? { conflictKind } : {}), conflictFiles: files.stdout.split('\0').filter(Boolean) }
}

export async function conflictResolveSide(ctx: WriteContext, input: GitConflictResolveSideInput): Promise<GitUiResult<{ file: string; side: 'ours' | 'theirs'; staged: boolean }>> {
  try {
    if (input.side !== 'ours' && input.side !== 'theirs') throw new OperationError('无效的冲突处理侧', 'bad-request')
    const [file] = validateFiles([input.file])
    const { entries } = await inspectSelection(ctx, [file])
    if (!await ctx.conflictKind() || !entries.get(file)?.some((entry) => entry.stage !== 0)) throw new OperationError('文件不处于冲突状态', 'bad-request')
    const result = await ctx.git(['checkout', `--${input.side}`, '--', literalPath(file)], { readOnly: false })
    requireGit(result, '选用冲突侧')
    if (input.markResolved) {
      const added = await ctx.git(['add', '--', literalPath(file)], { readOnly: false })
      if (!added.ok || added.cancelled || added.truncated) throw new OperationError(`冲突侧已写入，但暂存失败：${added.stderr.trim() || added.stdout.trim() || 'Git 命令失败'}`, added.cancelled ? 'cancelled' : 'git-failed', added.outputId)
      return { ok: true, data: { file, side: input.side, staged: true }, ...(added.outputId ? { outputId: added.outputId } : {}) }
    }
    return { ok: true, data: { file, side: input.side, staged: false }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return failure(error)
  }
}

async function conflictAction(ctx: WriteContext, input: GitConflictActionInput, action: 'continue' | 'abort'): Promise<GitUiResult<GitConflictActionData>> {
  try {
    if (!['merge', 'rebase', 'cherry-pick', 'revert'].includes(input.kind)) throw new OperationError('无效的冲突类型', 'bad-request')
    const current = await ctx.conflictKind()
    if (current !== input.kind) throw new OperationError(`当前冲突状态不是 ${input.kind}，请刷新后重试`, 'bad-request')
    const result = await ctx.git([input.kind, `--${action}`], { readOnly: false, env: { ...process.env, GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' } })
    const details = await conflictDetails(ctx)
    if (result.cancelled) return { ok: false, code: 'cancelled', error: '冲突操作已取消', cancelled: true, ...details, ...(result.outputId ? { outputId: result.outputId } : {}) }
    if (!result.ok || result.truncated || details.conflictKind || details.conflictFiles?.length) {
      return { ok: false, code: details.conflictKind || details.conflictFiles?.length ? 'conflict' : 'git-failed', error: sanitizeGitOutput(result.stderr.trim() || result.stdout.trim() || '操作后冲突中间态未清除'), ...details, ...(result.outputId ? { outputId: result.outputId } : {}) }
    }
    return { ok: true, data: { kind: input.kind, completed: true, message: action === 'abort' ? '已中止并清除冲突状态' : '已继续并完成操作' }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return failure(error)
  }
}

export async function conflictContinue(ctx: WriteContext, input: GitConflictActionInput): Promise<GitUiResult<GitConflictActionData>> {
  return conflictAction(ctx, input, 'continue')
}

export async function conflictAbort(ctx: WriteContext, input: GitConflictActionInput): Promise<GitUiResult<GitConflictActionData>> {
  return conflictAction(ctx, input, 'abort')
}
