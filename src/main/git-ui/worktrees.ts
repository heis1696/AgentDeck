import path from 'node:path'
import { readdir, realpath, stat } from 'node:fs/promises'
import { sanitizeGitOutput } from '../../shared/git-ui'
import type { GitUiResult, GitWorktreeItem, GitWorktreeListData, GitWorktreeOpData, GitWorktreeOpInput } from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import { removeWorktreeDir } from '../git/worktree-remove'
import type { WriteContext } from './commit'
import type { GitStreamResult } from './exec'
import { validDirectoryPath, type RepoContext } from './guard'
import { GIT_PROGRESS_POLICIES } from './progress'
import { RefError } from './safe-path'

export interface WorktreeDeps {
  showItemInFolder: (path: string) => void
  openPath: (dir: string) => Promise<string>
}

type Failure = Extract<GitUiResult<never>, { ok: false }>
type GitResult = Partial<GitStreamResult> & Pick<GitStreamResult, 'ok' | 'stdout' | 'stderr' | 'truncated' | 'code'>
type Git = (args: string[]) => Promise<GitResult>
type AddInput = Extract<GitWorktreeOpInput, { op: 'add' }>
type RemoveInput = Extract<GitWorktreeOpInput, { op: 'remove' }>

function fail(error: unknown): Failure {
  const issue = error instanceof RefError ? error : new RefError(error instanceof Error ? error.message : String(error))
  return {
    ok: false,
    code: issue.code,
    error: sanitizeGitOutput(issue.message).slice(0, 2000),
    ...(issue.outputId ? { outputId: issue.outputId } : {}),
    ...(issue.code === 'cancelled' ? { cancelled: true } : {}),
    ...(issue.interruptedWrite ? { interruptedWrite: true } : {}),
    ...(issue.staleLockDetected ? { staleLockDetected: true } : {})
  }
}

function check(result: GitResult, action: string): void {
  if (result.ok && !result.truncated && !result.cancelled) return
  const code = result.cancelled ? 'cancelled' : result.timedOut ? 'timeout' : 'git-failed'
  const detail = result.truncated ? '输出超过限制' : result.stderr.trim() || result.stdout.trim() || 'Git 命令失败'
  throw new RefError(result.cancelled ? action + '已取消' : action + '失败：' + detail,
    code, result.outputId, result.interruptedWrite, result.staleLockDetected)
}

function isManaged(repoDir: string, dir: string): boolean {
  const root = sharedPathKey(path.join(repoDir, '.agentdeck-worktrees'))
  const key = sharedPathKey(dir)
  return key === root || key.startsWith(root + path.sep)
}

function findItem(items: GitWorktreeItem[], dir: string): GitWorktreeItem | undefined {
  const key = sharedPathKey(dir)
  return items.find(item => sharedPathKey(item.path) === key)
}

async function registrations(ctx: RepoContext, git: Git): Promise<GitWorktreeItem[]> {
  const result = await git(['worktree', 'list', '--porcelain', '-z'])
  check(result, '读取工作树登记')
  const items: GitWorktreeItem[] = []
  let item: GitWorktreeItem | undefined
  for (const field of result.stdout.split('\0')) {
    if (!field) {
      item = undefined
      continue
    }
    const space = field.indexOf(' ')
    const name = space < 0 ? field : field.slice(0, space)
    const value = space < 0 ? '' : field.slice(space + 1)
    if (name === 'worktree' && !item && path.isAbsolute(value)) {
      item = {
        path: value,
        kind: isManaged(ctx.repoDir, value) ? 'managed' : items.length ? 'linked' : 'main',
        current: sharedPathKey(value) === sharedPathKey(ctx.dir),
        headSha: '',
        detached: false
      }
      items.push(item)
      continue
    }
    if (!item || name === 'worktree') throw new RefError('工作树登记格式无效')
    switch (name) {
      case 'HEAD':
        item.headSha = value
        break
      case 'branch':
        if (value.startsWith('refs/heads/')) item.branch = value.slice('refs/heads/'.length)
        break
      case 'detached':
        item.detached = true
        break
      case 'bare':
        item.headSha = ''
        break
      case 'locked':
        item.locked = true
        if (value) item.lockReason = sanitizeGitOutput(value)
        break
      case 'prunable':
        item.prunable = true
        if (value) item.pruneReason = sanitizeGitOutput(value)
        break
    }
  }
  if (!items.length || !result.stdout.endsWith('\0\0')) throw new RefError('工作树登记不完整')
  return items
}

export async function listWorktrees(ctx: RepoContext): Promise<GitUiResult<GitWorktreeListData>> {
  try {
    const items = await registrations(ctx, ctx.git)
    const pending = items.filter(item => !item.prunable)
    async function probe(): Promise<void> {
      for (let item = pending.shift(); item; item = pending.shift()) {
        const head = await ctx.git(['-C', item.path, 'rev-parse', '--verify', '--quiet', 'HEAD'])
        item.headSha = head.ok && !head.truncated ? head.stdout.trim() : ''
        if (item.kind !== 'linked' || items.length > 30) continue
        const status = await ctx.git(['-C', item.path, 'status', '--porcelain', '-uno', '-z'])
        if (status.ok && !status.truncated) item.dirty = status.stdout.length > 0
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, probe))
    return { ok: true, data: { repoDir: ctx.repoDir, mainPath: items[0].path, currentPath: ctx.dir, items } }
  } catch (error) {
    return fail(error)
  }
}

// 目标尚未创建时，从最近的已有父目录解析联接，防止绕过托管目录检查。
async function resolvedTarget(dir: string): Promise<string> {
  let parent = dir
  for (;;) {
    try {
      return path.resolve(await realpath(parent), path.relative(parent, dir))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path.dirname(parent)) throw error
      parent = path.dirname(parent)
    }
  }
}

async function validateTarget(ctx: RepoContext, items: GitWorktreeItem[], dir: string): Promise<void> {
  const resolved = await resolvedTarget(dir)
  if (isManaged(ctx.repoDir, dir) || isManaged(ctx.repoDir, resolved)) {
    throw new RefError('托管目录由任务系统管理，请从任务页创建', 'bad-request')
  }
  if (findItem(items, dir) || findItem(items, resolved)) throw new RefError('该目录已登记为工作树', 'bad-request')
  try {
    if ((await readdir(dir)).length) throw new RefError('目标目录非空', 'bad-request')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    if (code === 'ENOTDIR') throw new RefError('目标路径不是目录', 'bad-request')
    throw error
  }
}

async function validateBranch(git: Git, items: GitWorktreeItem[], name: string, create: boolean): Promise<void> {
  if (!name || name.startsWith('-') || name.includes('\0')) throw new RefError('无效的分支名', 'bad-request')
  const format = await git(['check-ref-format', '--branch', name])
  if (format.cancelled || format.truncated || format.timedOut) check(format, '校验分支名')
  if (!format.ok || format.stdout.trim() !== name) throw new RefError('无效的分支名', 'bad-request')
  const ref = await git(['show-ref', '--verify', '--quiet', 'refs/heads/' + name])
  if (!ref.ok && ref.code !== 1 || ref.truncated || ref.cancelled || ref.timedOut) check(ref, '查询分支')
  if (create) {
    if (ref.ok) throw new RefError('分支已存在', 'bad-request')
    return
  }
  if (!ref.ok) throw new RefError('分支不存在', 'not-found')
  const occupied = items.find(item => item.branch === name)
  if (occupied) throw new RefError('分支已被工作树 ' + occupied.path + ' 检出', 'bad-request')
}

async function startSha(git: Git, ref: string): Promise<string> {
  if (!ref || ref.includes('\0')) throw new RefError('无效的起点', 'bad-request')
  const result = await git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
  if (result.cancelled || result.truncated || result.timedOut) check(result, '解析起点')
  if (!result.ok) throw new RefError('起点不存在或无法解析为提交', 'not-found')
  const sha = result.stdout.trim()
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) throw new RefError('起点提交 SHA 无效')
  return sha
}

async function add(write: WriteContext, ctx: RepoContext, items: GitWorktreeItem[], input: AddInput): Promise<GitWorktreeOpData> {
  const { path: dir, branch, newBranch, startPoint } = input
  await validateTarget(ctx, items, dir)
  if (branch !== undefined && (newBranch !== undefined || startPoint !== undefined)) {
    throw new RefError('检出已有分支时不能指定新分支或起点', 'bad-request')
  }
  const name = newBranch ?? branch
  if (name !== undefined) await validateBranch(write.git, items, name, newBranch !== undefined)
  // Git 2.49 的 worktree add 不支持 --progress，仍使用写入进度策略。
  const args = ['worktree', 'add']
  if (newBranch) args.push('-b', newBranch)
  if (!name) args.push('--detach')
  // 已有分支是路径后的提交参数，传 SHA 会让 Git 游离检出。
  args.push('--', dir, branch ?? await startSha(write.git, startPoint ?? 'HEAD'))
  const result = await write.git(args, {
    readOnly: false,
    progressPolicy: GIT_PROGRESS_POLICIES.worktreeWrite,
    progressPhase: 'checkout',
    progressStage: 'writing',
    cancellable: false,
    env: { GIT_TERMINAL_PROMPT: '0' }
  })
  if (!result.ok && !result.cancelled && /already used by worktree|already checked out at/i.test(result.stderr)) {
    throw new RefError(result.stderr, 'bad-request', result.outputId)
  }
  check(result, '添加工作树')
  const summary = '已添加工作树 ' + dir + (name ? '，分支 ' + name : '，游离检出')
  return { op: 'add', path: dir, summary, ...(name ? { branch: name } : {}) }
}

async function prune(write: WriteContext): Promise<GitWorktreeOpData> {
  const result = await write.git(['worktree', 'prune', '-v'], { readOnly: false })
  check(result, '清理失效登记')
  const pruned: string[] = []
  for (const line of (result.stdout + '\n' + result.stderr).split(/\r?\n/)) {
    const match = /^Removing worktrees\/([^:]+): /.exec(line)
    if (match) pruned.push(match[1])
  }
  return { op: 'prune', pruned, summary: '已清理 ' + pruned.length + ' 条失效登记' }
}

async function remove(write: WriteContext, ctx: RepoContext, items: GitWorktreeItem[], input: RemoveInput): Promise<GitWorktreeOpData> {
  const item = findItem(items, input.path)
  if (!item) throw new RefError('工作树未登记', 'not-found')
  if (item.current) throw new RefError('不能移除当前所在工作树', 'bad-request')
  if (item.kind === 'main') throw new RefError('不能移除主工作树', 'bad-request')
  if (item.kind === 'managed') throw new RefError('托管工作树请在任务页或「待合入」清理', 'readonly-managed')
  if (item.locked) {
    const reason = item.lockReason ? '（' + item.lockReason + '）' : ''
    throw new RefError('工作树已锁定' + reason + '，请先 git worktree unlock', 'bad-request')
  }
  const dir = item.path
  if (item.prunable) {
    const cleaned = await prune(write)
    if (findItem(await registrations(ctx, write.git), dir)) throw new RefError('失效登记仍在保留期内，请稍后重试')
    return { ...cleaned, op: 'remove', path: dir, summary: '工作树已失效，仅清理登记。' + cleaned.summary }
  }
  const status = await write.git(['-C', dir, 'status', '--porcelain', '--untracked-files=all', '-z'])
  check(status, '检查工作树改动')
  if (status.stdout && input.force !== true) {
    // porcelain v1 -z 的重命名和复制记录额外带一个原路径。
    const fields = status.stdout.split('\0')
    let count = 0
    for (let i = 0; i < fields.length - 1; i++) {
      count++
      if (/[RC]/.test(fields[i].slice(0, 2))) i++
    }
    throw new RefError('该工作树有 ' + count + ' 个未提交改动，移除会一并丢弃且不可恢复；确认请带 force 重试', 'dirty-worktree')
  }
  const removed = await removeWorktreeDir(ctx.repoDir, dir, { force: input.force === true })
  if (!removed.ok) throw new RefError(removed.stderr.trim() || '移除工作树失败')
  if (findItem(await registrations(ctx, write.git), dir)) throw new RefError('移除后仍有登记，保留现场')
  return { op: 'remove', path: dir, summary: '已移除工作树 ' + dir }
}

/** add / remove / prune 由 write() 持有仓库写锁。 */
export async function worktreeOp(write: WriteContext, ctx: RepoContext, input: GitWorktreeOpInput, deps: WorktreeDeps): Promise<GitUiResult<GitWorktreeOpData>> {
  try {
    if (input.op === 'reveal' || input.op === 'open') return worktreeReveal(ctx, input, deps)
    if (input.op === 'prune') return { ok: true, data: await prune(write) }
    if (!validDirectoryPath(input.path)) throw new RefError('无效的工作树路径', 'bad-request')
    const items = await registrations(ctx, write.git)
    const data = input.op === 'add' ? await add(write, ctx, items, input) : await remove(write, ctx, items, input)
    return { ok: true, data }
  } catch (error) {
    return fail(error)
  }
}

export async function worktreeReveal(ctx: RepoContext, input: Extract<GitWorktreeOpInput, { op: 'reveal' | 'open' }>, deps: WorktreeDeps): Promise<GitUiResult<GitWorktreeOpData>> {
  try {
    const item = findItem(await registrations(ctx, ctx.git), input.path)
    if (!item) throw new RefError('工作树未登记', 'bad-request')
    const dir = item.path
    if (item.prunable || !(await stat(dir).catch(() => undefined))?.isDirectory()) {
      throw new RefError('工作树目录不存在', 'not-found')
    }
    if (input.op === 'reveal') {
      deps.showItemInFolder(dir)
      return { ok: true, data: { op: 'reveal', path: dir, summary: '已在资源管理器中定位' } }
    }
    const err = await deps.openPath(dir)
    if (err) throw new RefError(err)
    return { ok: true, data: { op: 'open', path: dir, summary: '已打开工作树目录' } }
  } catch (error) {
    return fail(error)
  }
}
