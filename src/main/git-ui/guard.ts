import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { GitConflictKind, GitUiErrorCode } from '../../shared/git-ui'
import { sharedPathKey as key } from '../../shared/path-key'
import type { Task } from '../../shared/types'
import { isIntegrationBranch, WORKTREE_POOL_OWNER, worktreeInPool, worktreeOwnerTaskId } from '../git'
import { runGitStream } from './exec'
import type { IntegrationDeps } from './integration'
import type { ReadContext } from './status'

export class GuardError extends Error {
  constructor(readonly code: GitUiErrorCode, message: string) { super(message) }
}

function denied(): never { throw new GuardError('dir-not-allowed', '目录无效或工作树已被回收') }

const same = (first: string, second: string) => key(first) === key(second)
const inside = (root: string, child: string) => same(root, child) || key(child).startsWith(key(root) + path.sep)
const managed = (dir: string) => key(dir).split(path.sep).includes('.agentdeck-worktrees')

export async function detectConflict(gitDir: string): Promise<GitConflictKind | undefined> {
  // 与 Git wt-status.c 保持一致：判断 rebase 进行中只认 rebase-merge / rebase-apply 目录，
  // 忽略历史残留的孤立 REBASE_HEAD 文件，避免误弹冲突横幅并错误锁定拉取与提交操作。
  const markers: [string, GitConflictKind, 'dir' | 'file'][] = [
    ['rebase-merge', 'rebase', 'dir'],
    ['rebase-apply', 'rebase', 'dir'],
    ['MERGE_HEAD', 'merge', 'file'],
    ['CHERRY_PICK_HEAD', 'cherry-pick', 'file'],
    ['REVERT_HEAD', 'revert', 'file']
  ]
  for (const [name, kind, expectedType] of markers) {
    try {
      const stat = await lstat(path.join(gitDir, name))
      if (expectedType === 'dir' ? stat.isDirectory() : stat.isFile()) return kind
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return undefined
}

export type RepoContext = ReadContext & { gitDir: string }

export function validDirectoryPath(dir: string): boolean {
  return typeof dir === 'string' && path.isAbsolute(dir) && !/[\x00-\x1f\x7f]/.test(dir)
    && !/^[\\/]{2}[?.](?:[\\/]|$)/.test(dir)
    && !dir.split(/[\\/]/).some(part => part === '..' || part.replace(/[. ]+$/, '').toLowerCase() === '.git')
}

export async function guardDirectory(deps: IntegrationDeps, requested: string, tasks = deps.store.list()): Promise<RepoContext> {
  if (!validDirectoryPath(requested)) denied()
  const target = path.resolve(requested)
  const real = await realpath(target).catch(denied)
  if (!validDirectoryPath(real) || !(await lstat(real).catch(denied)).isDirectory()) denied()
  for (const candidate of [target, real]) {
    if (!managed(candidate)) continue
    const parent = path.dirname(path.dirname(candidate))
    if (managed(parent) || !same(path.dirname(candidate), path.join(parent, '.agentdeck-worktrees'))
      || !same(real, path.join(await realpath(parent).catch(denied), '.agentdeck-worktrees', path.basename(candidate)))) denied()
  }
  const probe = await runGitStream(real, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir'])
  if (!probe.ok) {
    if (managed(real)) denied()
    return { dir: real, repoDir: real, gitDir: '', ownership: 'not-a-repo', activeTasks: [], pendingIntegrationCount: 0, git: async () => denied() }
  }
  const paths = probe.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
  if (probe.truncated || paths.length !== 3 || !paths.every(item => path.isAbsolute(item))) denied()
  const [dir, common, gitDir] = await Promise.all(paths.map(item => realpath(item))).catch(denied)
  const repoDir = path.dirname(common)
  if (!inside(dir, real) || !same(common, path.join(repoDir, '.git')) || !inside(common, gitDir)) denied()
  const linked = !same(dir, repoDir)
  const owners = tasks.filter(task => task.worktree && same(task.worktree.path, dir) && task.worktree.cleanupStatus !== 'removed')
  const owner = owners.find(task => task.worktree?.cleanupStatus !== 'pooled')
  if (managed(real) && (!linked || !same(real, dir) || !same(path.dirname(dir), path.join(repoDir, '.agentdeck-worktrees')))) denied()
  if (linked || owners.length) {
    if (worktreeInPool(repoDir, dir)) denied()
    const registered = await runGitStream(repoDir, ['worktree', 'list', '--porcelain', '-z'])
    if (!registered.ok || registered.truncated || !registered.stdout.split('\0').some(row => row.startsWith('worktree ') && same(row.slice(9), dir))) denied()
    const current = await worktreeOwnerTaskId(dir)
    if (current === WORKTREE_POOL_OWNER || (!current && owners.some(task => task.worktree?.cleanupStatus === 'pooled'))) denied()
  }
  const badge = (task: Task) => ({
    taskId: task.id, title: task.title, status: task.status, gitOperation: !!task.gitOperation,
    ...(task.issueId ? { issueId: task.issueId, issueIdentifier: deps.issueStore.get(task.issueId)?.identifier } : {})
  })
  const activeTasks = []
  const pendingBranches = new Set<string>()
  for (const task of tasks) {
    const workdir = task.worktree?.path || task.workdir
    const root = task.worktree?.repoDir || task.workdir
    const integration = task.integration
    if (integration && root && inside(repoDir, root) && !(integration.mode === 'merged_to_base' && !integration.pendingBranches?.length)) {
      const candidates = integration.pendingBranches?.length
        ? integration.pendingBranches
        : integration.branch && isIntegrationBranch(integration.branch) ? [integration.branch] : []
      for (const branch of candidates) {
        if (branch) pendingBranches.add(branch)
      }
    }
    if (task.status === 'queued' || (task.status !== 'running' && !task.gitOperation)) continue
    const effective = workdir && await realpath(workdir).catch(() => workdir)
    const bound = task.gitOperation && root && await realpath(root).catch(() => root)
    if ((bound && inside(repoDir, bound)) || (task.status === 'running' && !task.worktree && effective && inside(dir, effective) && !managed(effective))) {
      activeTasks.push(badge(task))
    }
  }
  let pendingIntegrationCount = 0
  if (pendingBranches.size > 0) {
    let refs = await runGitStream(repoDir, ['for-each-ref', '--no-merged', 'HEAD', '--format=%(refname:strip=2)', 'refs/heads/'])
    if (!refs.ok || refs.truncated) {
      refs = await runGitStream(repoDir, ['for-each-ref', '--format=%(refname:strip=2)', 'refs/heads/'])
    }
    if (refs.ok && !refs.truncated) {
      const liveBranches = new Set(refs.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean))
      for (const branch of pendingBranches) {
        if (liveBranches.has(branch)) pendingIntegrationCount++
      }
    }
  }
  const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
  const readOnly = linked || managed(dir) || !!owner || isIntegrationBranch(head.replace(/^ref: refs\/heads\//, ''))
  return {
    dir, repoDir, gitDir, pendingIntegrationCount, activeTasks,
    ownership: readOnly ? 'readonly-managed' : activeTasks.some(task => task.gitOperation === true) ? 'locked-by-task' : 'writable-main',
    ...(owner ? { managedTask: { ...badge(owner), branch: owner.worktree?.branch } } : {}),
    conflictKind: await detectConflict(gitDir),
    // 只读界面探针（status / refs / log / diff）不写入用户可见的 GitOutput 命令日志，
    // 避免打开或切回页面时底部命令行持续刷屏；显式操作走 WriteContext.git 照常记录。
    git: (args, options) => runGitStream(dir, args, { ...options, repoDir })
  }
}

export async function requireKnownRepo(ctx: RepoContext, dirs: readonly string[]): Promise<void> {
  const candidates = new Set(dirs.filter(validDirectoryPath))
  const roots: string[] = []
  for (const candidate of candidates) {
    const real = await realpath(candidate).catch(() => '')
    if (!validDirectoryPath(real)) continue
    if (same(real, ctx.repoDir)) return
    roots.push(real)
  }
  if (roots.length) {
    const trees = await ctx.git(['worktree', 'list', '--porcelain', '-z'])
    if (trees.ok && !trees.truncated) {
      const paths = trees.stdout.split('\0').filter(row => row.startsWith('worktree ')).map(row => row.slice(9))
      for (const root of roots) {
        if (!paths.some(dir => inside(dir, root))) continue
        const probe = await runGitStream(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
        if (!probe.ok || probe.truncated) continue
        const common = await realpath(probe.stdout.replace(/\r?\n$/, '')).catch(() => '')
        if (common && same(common, path.join(ctx.repoDir, '.git'))) return
      }
    }
  }
  throw new GuardError('dir-not-allowed', '请先通过「+ 添加」或在工作区选择该仓库后再执行写入操作')
}

export function requireWritable(ctx: RepoContext): void {
  if (ctx.ownership === 'not-a-repo') throw new GuardError('not-a-repo', '不是 Git 仓库')
  if (ctx.ownership === 'readonly-managed') throw new GuardError('readonly-managed', '托管工作树仅供查看')
  if (ctx.ownership === 'locked-by-task') throw new GuardError('locked-by-task', '任务正在使用该目录，请等待任务结束')
}
