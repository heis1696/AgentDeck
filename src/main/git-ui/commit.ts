import type { Stats } from 'node:fs'
import { copyFile, link, lstat, mkdir, readFile, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { sanitizeGitOutput } from '../../shared/git-ui'
import type { GitStreamOptions, GitStreamResult } from './exec'
import { scanIndexMarkers, scanWorktreeMarkers } from './conflict'
import { computeStagedToken } from './status'
import type {
  GitCommitData, GitCommitInput, GitConflictActionData, GitConflictActionInput,
  GitConflictKind, GitConflictMarker, GitConflictResolveSideInput, GitDiscardData, GitDiscardInput,
  GitStageData, GitStageInput, GitUiErrorCode, GitUiResult
} from '../../shared/git-ui'

export interface WriteContext {
  gitDir?: string
  git: (args: string[], opts?: GitStreamOptions) => Promise<GitStreamResult>
  trashFile?: (absPath: string) => Promise<void>
  conflictKind: () => Promise<GitConflictKind | undefined>
  /** 覆盖前备份原内容的输出仓（index.ts 接线：output: this.ports.output）；缺省时跳过备份 */
  output?: { backup: (repoDir: string, op: string, content: string | Buffer) => Promise<string> }
}

type GitResult = Awaited<ReturnType<WriteContext['git']>>
type GitFailure = Extract<GitUiResult<never>, { ok: false }>
const MAX_PATH_BYTES = 128 * 1024 * 1024
const TRASH_BATCH_SIZE = 100
const GIT_ARG_CHUNK_MAX_COUNT = 300
const GIT_ARG_CHUNK_MAX_CHARS = 20_000

class OperationError extends Error {
  constructor(
    message: string,
    readonly code: GitUiErrorCode = 'git-failed',
    readonly outputId?: string,
    readonly interruptedWrite?: boolean,
    readonly staleLockDetected?: boolean,
    readonly markerFiles?: GitConflictMarker[],
    readonly emptyStep?: { sha: string; subject: string },
    readonly overwriteFiles?: string[]
  ) {
    super(message)
  }
}

function failure(error: unknown): GitFailure {
  if (error instanceof OperationError) {
    return {
      ok: false,
      code: error.code,
      error: sanitizeGitOutput(error.message),
      ...(error.outputId ? { outputId: error.outputId } : {}),
      ...(error.code === 'cancelled' ? { cancelled: true } : {}),
      ...(error.interruptedWrite ? { interruptedWrite: true } : {}),
      ...(error.staleLockDetected ? { staleLockDetected: true } : {}),
      ...(error.markerFiles?.length ? { markerFiles: error.markerFiles } : {}),
      ...(error.emptyStep ? { emptyStep: error.emptyStep } : {}),
      ...(error.overwriteFiles?.length ? { overwriteFiles: error.overwriteFiles } : {})
    }
  }
  return { ok: false, code: 'git-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
}

function requireGit(result: GitResult, action: string): void {
  if (result.cancelled) throw new OperationError(`${action}已取消`, 'cancelled', result.outputId, result.interruptedWrite, result.staleLockDetected)
  if (!result.ok || result.truncated) {
    const timedOut = result.timedOut === true || /\btimed?\s*out\b|\btimeout\b/i.test(result.stderr)
    throw new OperationError(
      `${action}失败：${result.truncated ? 'Git 输出超出安全限制' : (result.stderr.trim() || result.stdout.trim() || 'Git 命令失败')}`,
      timedOut ? 'timeout' : 'git-failed',
      result.outputId,
      result.interruptedWrite,
      result.staleLockDetected
    )
  }
}

function chunkPathsByBudget(files: string[], maxCount = GIT_ARG_CHUNK_MAX_COUNT, maxChars = GIT_ARG_CHUNK_MAX_CHARS): string[][] {
  if (files.length <= 1) return files.length ? [files] : []
  const chunks: string[][] = []
  let current: string[] = []
  let chars = 0
  for (const file of files) {
    const cost = file.length + 18
    if (current.length > 0 && (current.length >= maxCount || chars + cost > maxChars)) {
      chunks.push(current)
      current = []
      chars = 0
    }
    current.push(file)
    chars += cost
  }
  if (current.length) chunks.push(current)
  return chunks
}

interface IndexFingerprint {
  exists: boolean
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: number
}

async function resolveGitDirForIndex(ctx: WriteContext, root: string): Promise<string | undefined> {
  if (ctx.gitDir) return ctx.gitDir
  const dotGit = path.join(root, '.git')
  try {
    const stat = await lstat(dotGit)
    if (stat.isDirectory()) return dotGit
    if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= 4096) {
      const content = await readFile(dotGit, 'utf8')
      const match = /^gitdir:\s*(.+)$/im.exec(content)
      if (match) return path.resolve(root, match[1].trim())
    }
  } catch {}
  return undefined
}

async function readIndexFingerprint(gitDir: string | undefined): Promise<IndexFingerprint | undefined> {
  if (!gitDir) return undefined
  try {
    const stat = await lstat(path.join(gitDir, 'index'))
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined
    return {
      exists: true,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, mtimeMs: 0, ctimeMs: 0, size: 0, ino: 0 }
    }
    return undefined
  }
}

function sameIndexFingerprint(a: IndexFingerprint | undefined, b: IndexFingerprint | undefined): boolean {
  if (!a || !b) return false
  return a.exists === b.exists
    && a.mtimeMs === b.mtimeMs
    && a.ctimeMs === b.ctimeMs
    && a.size === b.size
    && a.ino === b.ino
}

function literalPath(file: string): string {
  return `:(top,literal)${file}`
}

export function validateFiles(files: string[]): string[] {
  if (!Array.isArray(files) || files.length === 0 || files.some((file) => typeof file !== 'string')) {
    throw new OperationError('必须选择至少一个文件', 'bad-request')
  }
  const unique = [...new Set(files)]
  for (const file of unique) {
    const parts = file.split('/')
    if (!file || /[\x00-\x1f\x7f]/.test(file) || file.includes('\\') || file.includes(':') || path.posix.isAbsolute(file) || path.win32.isAbsolute(file)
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

async function indexEntries(ctx: WriteContext, files: string[]): Promise<Map<string, IndexEntry[]>> {
  const selected = new Set(files)
  const entries = new Map<string, IndexEntry[]>()
  for (const chunk of chunkPathsByBudget(files)) {
    const result = await ctx.git(['ls-files', '--full-name', '--stage', '-z', '--', ...chunk.map(literalPath)], { maxBytes: MAX_PATH_BYTES })
    requireGit(result, '检查索引文件')
    for (const record of result.stdout.split('\0').filter(Boolean)) {
      const match = /^(\d+) ([0-9a-f]+) ([0-3])\t([\s\S]+)$/.exec(record)
      if (!match || !selected.has(match[4])) throw new OperationError('所选路径包含目录或无法识别的索引条目', 'bad-request')
      const entry = { mode: match[1], oid: match[2], stage: Number(match[3]) }
      if (entry.mode !== '100644' && entry.mode !== '100755') throw new OperationError(`不支持操作符号链接或子模块：${match[4]}`, 'bad-request')
      const list = entries.get(match[4]) || []
      list.push(entry)
      entries.set(match[4], list)
    }
  }
  return entries
}

async function checkHeadPaths(ctx: WriteContext, files: string[]): Promise<Set<string> | undefined> {
  const head = await ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (!head.ok) {
    if (!head.cancelled && !head.truncated && head.code === 1) return undefined
    requireGit(head, '检查 HEAD')
  }
  const tree = await ctx.git(['ls-tree', '-r', '--full-tree', '-z', 'HEAD', '--', ...files.map(literalPath)], { maxBytes: MAX_PATH_BYTES })
  requireGit(tree, '检查 HEAD 文件')
  const selected = new Set(files)
  const paths = new Set<string>()
  for (const record of tree.stdout.split('\0').filter(Boolean)) {
    const match = /^(\d+) \S+ [0-9a-f]+\t([\s\S]+)$/.exec(record)
    if (!match || !selected.has(match[2])) throw new OperationError('所选路径包含目录或无法识别的 HEAD 条目', 'bad-request')
    if (match[1] !== '100644' && match[1] !== '100755') throw new OperationError(`不支持操作符号链接或子模块：${match[2]}`, 'bad-request')
    paths.add(match[2])
  }
  return paths
}

export async function inspectSelection(ctx: WriteContext, files: string[]): Promise<{ root: string; entries: Map<string, IndexEntry[]> }> {
  const [root, entries] = await Promise.all([repositoryRoot(ctx), indexEntries(ctx, files)])
  for (const file of files) await inspectFilesystem(root, file)
  return { root, entries }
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
    if (input.resolving === true) {
      const root = await repositoryRoot(ctx)
      const markers = await scanWorktreeMarkers(root, files, { maxFiles: 2000, maxBytes: 128 * 1024 * 1024, maxFileBytes: 64 * 1024 * 1024 })
      if (markers.length && !input.allowConflictMarkers) {
        throw new OperationError(`待标记文件仍含冲突标记（${markers.length} 个），请先解决冲突内容或确认后重试`, 'conflict', undefined, undefined, undefined, markers)
      }
    }
    const result = await ctx.git(['add', '--', ...files.map(literalPath)], { readOnly: false })
    requireGit(result, '暂存文件')
    return { ok: true, data: { affected: files.length }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return failure(error)
  }
}

async function expandRenames(ctx: WriteContext, files: string[]): Promise<string[]> {
  const result = await ctx.git(['diff', '--cached', '--name-status', '-M', '-z'], { maxBytes: MAX_PATH_BYTES })
  requireGit(result, '检查暂存重命名')
  const fields = result.stdout.split('\0')
  const selected = new Set(files)
  for (let index = 0; index < fields.length && fields[index];) {
    const status = fields[index++]
    const first = fields[index++]
    if (!first) throw new OperationError('无法识别暂存文件状态')
    if (status.startsWith('R') || status.startsWith('C')) {
      const second = fields[index++]
      if (!second) throw new OperationError('无法识别暂存重命名')
      if (status.startsWith('R') && (selected.has(first) || selected.has(second))) {
        selected.add(first)
        selected.add(second)
      }
    }
  }
  return validateFiles([...selected])
}

export async function unstageFiles(ctx: WriteContext, input: GitStageInput): Promise<GitUiResult<GitStageData>> {
  try {
    const files = await expandRenames(ctx, validateFiles(input.files))
    const [, hasHead] = await Promise.all([inspectSelection(ctx, files), checkHeadPaths(ctx, files)])
    const result = await ctx.git(hasHead ? ['restore', '--staged', '--', ...files.map(literalPath)] : ['rm', '--cached', '-f', '--', ...files.map(literalPath)], { readOnly: false })
    requireGit(result, '取消暂存')
    return { ok: true, data: { affected: files.length }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return failure(error)
  }
}

export async function discardFiles(ctx: WriteContext, input: GitDiscardInput): Promise<GitUiResult<GitDiscardData>> {
  try {
    const requested = input.includeUntracked ? await expandUntracked(ctx, input.files) : validateFiles(input.files)
    const files = input.includeStaged ? await expandRenames(ctx, requested) : requested
    const root = await repositoryRoot(ctx)
    const resolvedGitDir = await resolveGitDirForIndex(ctx, root)
    for (const file of files) await inspectFilesystem(root, file)
    let baselineIndex = await readIndexFingerprint(resolvedGitDir)
    const entries = await indexEntries(ctx, files)
    for (const [file, items] of entries) {
      if (items.some((item) => item.stage !== 0)) throw new OperationError(`冲突文件不能丢弃：${file}`, 'conflict')
    }
    const headFiles = input.includeStaged ? await checkHeadPaths(ctx, files) ?? new Set<string>() : new Set<string>()
    const tracked = files.filter((file) => entries.has(file) || headFiles.has(file))
    const added = input.includeStaged ? tracked.filter((file) => !headFiles.has(file)) : []
    const restore = tracked.filter((file) => !added.includes(file))
    const candidates = files.filter((file) => !entries.has(file) && !headFiles.has(file))
    const candidateSet = new Set(candidates)
    const untracked: string[] = []
    if (input.includeUntracked && candidates.length) {
      for (const chunk of chunkPathsByBudget(candidates)) {
        const others = await ctx.git(['ls-files', '--full-name', '--others', '--exclude-standard', '-z', '--', ...chunk.map(literalPath)], { maxBytes: MAX_PATH_BYTES })
        requireGit(others, '检查未跟踪文件')
        for (const item of others.stdout.split('\0').filter(Boolean)) {
          if (!candidateSet.has(item)) throw new OperationError('所选路径包含目录', 'bad-request')
          untracked.push(item)
        }
      }
    }
    const toTrash = [...added, ...untracked]
    // 变更前预检全部待移入回收站文件，避免已暂存重命名在半途失败留下半边状态
    for (const file of toTrash) {
      const preStat = await inspectFilesystem(root, file)
      if (!preStat) continue
      if (!preStat.isFile() || preStat.nlink !== 1 || !preStat.ino) throw new OperationError(`无法安全验证文件身份：${file}`, 'bad-request')
    }
    let outputId: string | undefined
    if (restore.length) {
      const result = await ctx.git(['restore', ...(input.includeStaged ? ['--staged'] : []), '--worktree', '--', ...restore.map(literalPath)], { readOnly: false })
      requireGit(result, '恢复文件')
      outputId = result.outputId
    }
    if (added.length) {
      const result = await ctx.git(['rm', '--cached', '-f', '--', ...added.map(literalPath)], { readOnly: false })
      requireGit(result, '移除新增文件索引')
      outputId = result.outputId
    }
    let trashedCount = 0
    if (toTrash.length) {
      if (restore.length || added.length) {
        baselineIndex = await readIndexFingerprint(resolvedGitDir)
        const stagedAfter = await indexEntries(ctx, toTrash)
        if (stagedAfter.size > 0) throw new OperationError('待删除文件已被暂存，请刷新后重试', 'stale-ref')
      }
      const trashRoot = path.join(resolvedGitDir || path.join(root, '.git'), 'agentdeck-trash')
      await mkdir(trashRoot, { recursive: true, mode: 0o700 })
      if (path.relative(trashRoot, await realpath(trashRoot)) || (await lstat(trashRoot)).isSymbolicLink()) {
        throw new OperationError('回收隔离目录不安全', 'bad-request')
      }

      interface QuarantinedItem {
        file: string
        absolute: string
        stat: Stats
        quarantineDir: string
        quarantined: string
        moved: boolean
      }
      const verifyQuarantined = async (item: QuarantinedItem) => {
        const current = await lstat(item.quarantined)
        if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 || current.ino !== item.stat.ino || current.dev !== item.stat.dev) {
          throw new OperationError('待删除文件已变化', 'stale-ref')
        }
      }

      for (let offset = 0; offset < toTrash.length; offset += TRASH_BATCH_SIZE) {
        const batch = toTrash.slice(offset, offset + TRASH_BATCH_SIZE)
        const preBatchIndex = await readIndexFingerprint(resolvedGitDir)
        if (!sameIndexFingerprint(baselineIndex, preBatchIndex)) {
          const stagedNow = await indexEntries(ctx, batch)
          if (stagedNow.size > 0) throw new OperationError('待删除文件已被暂存，请刷新后重试', 'stale-ref')
          baselineIndex = preBatchIndex
        }

        const quarantinedItems: QuarantinedItem[] = []
        try {
          for (const file of batch) {
            const stat = await inspectFilesystem(root, file)
            if (!stat) continue
            if (!stat.isFile() || stat.nlink !== 1 || !stat.ino) throw new OperationError(`无法安全验证文件身份：${file}`, 'bad-request')
            const quarantineDir = path.join(trashRoot, randomUUID())
            await mkdir(quarantineDir, { mode: 0o700 })
            const quarantined = path.join(quarantineDir, path.basename(file))
            const item: QuarantinedItem = {
              file,
              absolute: path.join(root, ...file.split('/')),
              stat,
              quarantineDir,
              quarantined,
              moved: false
            }
            quarantinedItems.push(item)
            await rename(item.absolute, item.quarantined)
            item.moved = true
            await verifyQuarantined(item)
          }

          if (quarantinedItems.length) {
            const postMoveIndex = await readIndexFingerprint(resolvedGitDir)
            if (!sameIndexFingerprint(baselineIndex, postMoveIndex)) {
              const stagedNow = await indexEntries(ctx, quarantinedItems.map((item) => item.file))
              if (stagedNow.size > 0) throw new OperationError('待删除文件已被暂存，请刷新后重试', 'stale-ref')
              baselineIndex = postMoveIndex
            }
          }

          for (const item of quarantinedItems) {
            await verifyQuarantined(item)
            if (ctx.trashFile) {
              try { await ctx.trashFile(item.quarantined) } catch {
                await verifyQuarantined(item)
                await unlink(item.quarantined)
              }
            } else {
              await unlink(item.quarantined)
            }
            item.moved = false
            trashedCount++
          }
        } catch (error) {
          const preservedPaths: string[] = []
          for (const item of quarantinedItems) {
            if (!item.moved) continue
            let exists = false
            try {
              const current = await lstat(item.quarantined)
              exists = current.isFile() && !current.isSymbolicLink()
              if (exists && !await inspectFilesystem(root, item.file)) {
                await link(item.quarantined, item.absolute)
                const restored = await lstat(item.absolute)
                const remaining = await lstat(item.quarantined)
                if (restored.ino === remaining.ino && restored.dev === remaining.dev) {
                  await unlink(item.quarantined)
                  exists = false
                }
              }
            } catch {}
            if (exists) preservedPaths.push(item.quarantined)
          }
          if (preservedPaths.length) {
            const baseMsg = error instanceof Error ? error.message : String(error)
            const code = error instanceof OperationError ? error.code : 'git-failed'
            const suffix = preservedPaths.length === 1
              ? `（原文件已安全保留在隔离目录：${preservedPaths[0]}）`
              : `（${preservedPaths.length} 个原文件已安全保留在隔离目录：${preservedPaths[0]} 等）`
            throw new OperationError(`${baseMsg}${suffix}`, code, error instanceof OperationError ? error.outputId : outputId)
          }
          throw error
        } finally {
          for (const item of quarantinedItems) {
            try { await rmdir(item.quarantineDir) } catch {}
          }
        }
      }
    }
    return { ok: true, data: { restoredCount: restore.length + added.length, trashedCount }, ...(outputId ? { outputId } : {}) }
  } catch (error) {
    return failure(error)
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
    const kind = await ctx.conflictKind()
    if (input.expectedMergeHeadSha || kind === 'merge') {
      if (!input.expectedMergeHeadSha || kind !== 'merge' || input.amend) throw new OperationError('合并状态已变化，请刷新后重试', 'stale-ref')
      const merge = await ctx.git(['rev-parse', '--verify', 'MERGE_HEAD'])
      if (!merge.ok || merge.truncated || merge.stdout.trim() !== input.expectedMergeHeadSha) throw new OperationError('合并来源已变化，请刷新后重试', 'stale-ref')
      const unresolved = await ctx.git(['ls-files', '--unmerged', '-z'])
      requireGit(unresolved, '检查合并冲突')
      if (unresolved.stdout) throw new OperationError('请先解决并暂存全部冲突文件', 'conflict')
    }
    if (input.expectedStagedToken !== undefined) {
      const token = await computeStagedToken(ctx.git)
      if (token === undefined || token !== input.expectedStagedToken) {
        throw new OperationError('暂存内容已变化，请刷新后重新确认提交', 'stale-ref')
      }
    }
    // 只查相对 HEAD 有变化的暂存文件，命中冲突标记则拒绝（除非用户显式确认 allowConflictMarkers）
    await checkStagedMarkers(ctx, input.allowConflictMarkers)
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

/** 写入前检查暂存内容是否仍含冲突标记（只查相对 HEAD 有变化的暂存文件） */
async function checkStagedMarkers(ctx: WriteContext, allowConflictMarkers: boolean | undefined): Promise<void> {
  if (allowConflictMarkers) return
  const stagedList = await ctx.git(['diff', '--cached', '--name-only', '--no-renames', '-z'], { maxBytes: MAX_PATH_BYTES })
  requireGit(stagedList, '检查暂存文件')
  const stagedFiles = stagedList.stdout.split('\0').filter(Boolean)
  if (!stagedFiles.length) return
  const markers = await scanIndexMarkers(ctx.git, chunkPathsByBudget(stagedFiles))
  if (markers.length) {
    throw new OperationError(`暂存内容中仍有冲突标记（${markers.length} 个文件），请处理后再继续或确认重试`, 'conflict', undefined, undefined, undefined, markers)
  }
}

/** 覆盖或删除前，工作区内容与所选一方不同就先备份；备份失败则不继续 */
async function backupBeforeResolve(ctx: WriteContext, root: string, file: string, sideOid?: string): Promise<string | undefined> {
  if (!ctx.output) return undefined
  const stat = await inspectFilesystem(root, file)
  if (!stat) return undefined
  const absolute = path.join(root, ...file.split('/'))
  if (sideOid) {
    const hashed = await ctx.git(['hash-object', '--', absolute], { maxBytes: 256 })
    if (hashed.ok && hashed.stdout.trim().toLowerCase() === sideOid.toLowerCase()) return undefined
  }
  if (stat.size <= 2 * 1024 * 1024) return ctx.output.backup(root, `conflict-${path.basename(file)}`, await readFile(absolute))
  // 超过补丁备份上限的大文件放进 Git 目录下的隔离区，避免大文件冲突无法处理
  const gitDir = await resolveGitDirForIndex(ctx, root)
  const dir = path.join(gitDir || path.join(root, '.git'), 'agentdeck-trash', randomUUID())
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const target = path.join(dir, path.basename(file))
  await copyFile(absolute, target)
  return target
}

export async function conflictResolveSide(ctx: WriteContext, input: GitConflictResolveSideInput): Promise<GitUiResult<{ file: string; side: 'ours' | 'theirs'; staged: boolean; backupPath?: string }>> {
  try {
    if (input.side !== 'ours' && input.side !== 'theirs') throw new OperationError('无效的冲突处理侧', 'bad-request')
    const [file] = validateFiles([input.file])
    const { root, entries } = await inspectSelection(ctx, [file])
    const fileEntries = entries.get(file) ?? []
    if (!fileEntries.some((entry) => entry.stage !== 0)) throw new OperationError('文件不处于冲突状态', 'bad-request')
    const stageNum = input.side === 'ours' ? 2 : 3
    const selected = fileEntries.find((entry) => entry.stage === stageNum)
    // 选中的一方删除了文件：执行删除并标记已解决（git rm -f 会清除未合并条目并暂存删除）
    const backupPath = await backupBeforeResolve(ctx, root, file, selected?.oid)
    if (!selected) {
      const removed = await ctx.git(['rm', '-f', '--', literalPath(file)], { readOnly: false })
      requireGit(removed, '删除冲突文件')
      return { ok: true, data: { file, side: input.side, staged: true, ...(backupPath ? { backupPath } : {}) }, ...(removed.outputId ? { outputId: removed.outputId } : {}) }
    }
    const result = await ctx.git(['checkout', `--${input.side}`, '--', literalPath(file)], { readOnly: false })
    requireGit(result, '选用冲突侧')
    if (input.markResolved) {
      const added = await ctx.git(['add', '--', literalPath(file)], { readOnly: false })
      if (!added.ok || added.cancelled || added.truncated) throw new OperationError(`冲突侧已写入，但暂存失败：${added.stderr.trim() || added.stdout.trim() || 'Git 命令失败'}`, added.cancelled ? 'cancelled' : 'git-failed', added.outputId)
      return { ok: true, data: { file, side: input.side, staged: true, ...(backupPath ? { backupPath } : {}) }, ...(added.outputId ? { outputId: added.outputId } : {}) }
    }
    return { ok: true, data: { file, side: input.side, staged: false, ...(backupPath ? { backupPath } : {}) }, ...(result.outputId ? { outputId: result.outputId } : {}) }
  } catch (error) {
    return failure(error)
  }
}

/** 正在处理的提交是否已没有改动（暂存区与 HEAD 相同）。交互变基的 edit 停顿不算 */
async function emptyStep(ctx: WriteContext, kind: 'rebase' | 'cherry-pick' | 'revert'): Promise<{ sha: string; subject: string } | undefined> {
  const staged = await ctx.git(['diff', '--cached', '--quiet'])
  if (!staged.ok) return undefined
  if (kind === 'rebase' && ctx.gitDir && await lstat(path.join(ctx.gitDir, 'rebase-merge', 'amend')).then(() => true, () => false)) return undefined
  const ref = { rebase: 'REBASE_HEAD', 'cherry-pick': 'CHERRY_PICK_HEAD', revert: 'REVERT_HEAD' }[kind]
  const commit = await ctx.git(['log', '-1', '--format=%H%x00%s', ref], { maxBytes: 64 * 1024 })
  if (!commit.ok || commit.truncated) return undefined
  const [sha, subject = ''] = commit.stdout.trim().split('\0')
  return sha ? { sha, subject } : undefined
}

async function conflictAction(ctx: WriteContext, input: GitConflictActionInput, action: 'continue' | 'abort'): Promise<GitUiResult<GitConflictActionData>> {
  try {
    if (!['merge', 'rebase', 'cherry-pick', 'revert'].includes(input.kind)) throw new OperationError('无效的冲突类型', 'bad-request')
    const current = await ctx.conflictKind()
    if (current !== input.kind) throw new OperationError(`当前冲突状态不是 ${input.kind}，请刷新后重试`, 'bad-request')
    const env = { ...process.env, GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' }

    let verb: 'continue' | 'abort' | 'skip' = action
    if (action === 'continue') {
      const before = await conflictDetails(ctx)
      if (!before.conflictFiles?.length) {
        await checkStagedMarkers(ctx, input.allowConflictMarkers)
        if (input.kind !== 'merge') {
          const dirty = await ctx.git(['diff', '--name-only', '-z'], { maxBytes: MAX_PATH_BYTES })
          requireGit(dirty, '检查未暂存改动')
          const dirtyFiles = dirty.stdout.split('\0').filter(Boolean)
          if (dirtyFiles.length && input.kind === 'rebase') {
            return { ok: false, code: 'conflict', error: `还有 ${dirtyFiles.length} 个文件的改动没有暂存，请先暂存或丢弃再继续`, conflictKind: input.kind, conflictFiles: dirtyFiles }
          }
          // 新版 Git 会静默丢弃已无改动的提交并返回成功，因此必须在继续之前判断
          const step = await emptyStep(ctx, input.kind)
          if (step) {
            if (!input.skipEmpty) {
              return { ok: false, code: 'conflict', error: `提交 ${step.sha.slice(0, 7)} ${step.subject} 已没有改动，确认后可跳过`, conflictKind: input.kind, emptyStep: step }
            }
            verb = 'skip'
          }
        }
      }
    }

    const result = await ctx.git(['-c', 'core.editor=true', input.kind, `--${verb}`], { readOnly: false, env })
    const details = await conflictDetails(ctx)
    if (result.cancelled) return { ok: false, code: 'cancelled', error: '冲突操作已取消', cancelled: true, ...details, ...(result.outputId ? { outputId: result.outputId } : {}) }
    if (!result.ok || result.truncated || details.conflictKind || details.conflictFiles?.length) {
      const rawMsg = sanitizeGitOutput(result.stderr.trim() || result.stdout.trim() || '操作后冲突中间态未清除')
      const friendly = !details.conflictKind && details.conflictFiles?.length && result.ok
        ? '操作已完成，但恢复本地改动时发生冲突。原改动仍保留在贮藏里，请解决冲突后提交。'
        : action === 'continue' && details.conflictFiles?.length
        ? `仍有 ${details.conflictFiles.length} 个文件未标记已解决，请先处理并点击「标记已解决」后再继续。\n${rawMsg}`
        : rawMsg
      return { ok: false, code: details.conflictKind || details.conflictFiles?.length ? 'conflict' : 'git-failed', error: friendly, ...details, ...(result.outputId ? { outputId: result.outputId } : {}) }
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
