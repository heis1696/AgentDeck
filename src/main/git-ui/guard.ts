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

function denied(): never { throw new GuardError('dir-not-allowed', '目录未授权或工作树已被回收') }

const same = (first: string, second: string) => key(first) === key(second)
const inside = (root: string, child: string) => same(root, child) || key(child).startsWith(key(root) + path.sep)
const managed = (dir: string) => key(dir).split(path.sep).includes('.agentdeck-worktrees')

export async function detectConflict(gitDir: string): Promise<GitConflictKind | undefined> {
  const markers: [string, GitConflictKind][] = [
    ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['REBASE_HEAD', 'rebase'],
    ['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']
  ]
  for (const [name, kind] of markers) {
    try { await lstat(path.join(gitDir, name)); return kind } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return undefined
}

export function boundDirs(tasks: Task[], recent: readonly string[]): string[] {
  const dirs = new Map<string, string>()
  for (const dir of [...recent, ...tasks.flatMap(task => [task.worktree?.repoDir, task.workdir, task.worktree?.path])]) {
    if (dir && path.isAbsolute(dir)) dirs.set(key(dir), dir)
  }
  return [...dirs.values()]
}

export type RepoContext = ReadContext & { gitDir: string }

export async function guardDirectory(deps: IntegrationDeps, requested: string, recent: readonly string[], tasks = deps.store.list(), blocked?: (dir: string) => boolean): Promise<RepoContext> {
  if (!path.isAbsolute(requested) || /[\0\r\n]/.test(requested)) denied()
  const allowed = boundDirs(tasks, recent).filter(dir => !blocked?.(dir))
  const target = path.resolve(requested)
  const parent = path.dirname(path.dirname(target))
  const managedChild = same(path.dirname(target), path.join(parent, '.agentdeck-worktrees'))
  const anchor = managedChild ? parent : target
  if (blocked?.(anchor) || blocked?.(target)) denied()
  const exact = allowed.find(dir => same(dir, target))
  const candidate = recent.find(dir => same(dir, target) || inside(anchor, dir)) || exact || allowed.find(dir => inside(anchor, dir))
  if (!candidate) denied()
  const real = await realpath(target).catch(denied)
  const explicit = recent.some(dir => same(dir, candidate))
  if (!explicit && (!same(real, target) || !same(await realpath(candidate).catch(denied), candidate))) denied()
  if (managedChild && !same(real, path.join(await realpath(parent), '.agentdeck-worktrees', path.basename(target)))) denied()
  if (!same(candidate, target)) {
    const probe = await runGitStream(candidate, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    if (!probe.ok || probe.truncated || !same(await realpath(probe.stdout.trimEnd()).catch(denied), path.join(await realpath(anchor), '.git'))) denied()
  }
  const probe = await runGitStream(real, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir'])
  if (!probe.ok) {
    if (!explicit || !exact || managed(real)) denied()
    return { dir: real, repoDir: real, gitDir: '', ownership: 'not-a-repo', activeTasks: [], pendingIntegrationCount: 0, git: async () => denied() }
  }
  const paths = probe.stdout.trimEnd().split(/\r?\n/)
  if (probe.truncated || paths.length !== 3 || !paths.every(item => path.isAbsolute(item))) denied()
  const [dir, common, gitDir] = await Promise.all(paths.map(item => realpath(item)))
  const repoDir = path.dirname(common)
  if (!inside(dir, real) || !same(common, path.join(repoDir, '.git')) || !inside(common, gitDir)) denied()
  const linked = !same(dir, repoDir)
  if (blocked?.(repoDir)) denied()
  if (!explicit) {
    const binding = tasks.find(task => task.worktree
      ? same(task.worktree.repoDir, repoDir) && (same(candidate, repoDir) || same(candidate, task.worktree.path))
      : same(task.workdir, candidate) && inside(repoDir, candidate) && !managed(candidate))
    if (!binding || !same(common, path.join(linked ? parent : dir, '.git'))) denied()
    const recorded = binding.worktree?.createdAt ?? binding.createdAt
    const metadata = await Promise.all([lstat(repoDir), lstat(common), lstat(candidate)]).catch(denied)
    if (!recorded || metadata.some(item => !item.isDirectory() || Math.floor(item.birthtimeMs) > recorded)) denied()
  }
  const owner = tasks.find(task => task.worktree && same(task.worktree.path, dir) && task.worktree.cleanupStatus !== 'removed')
  if (linked || managed(dir)) {
    if (!same(path.dirname(dir), path.join(repoDir, '.agentdeck-worktrees')) || worktreeInPool(repoDir, dir)) denied()
    const registered = await runGitStream(repoDir, ['worktree', 'list', '--porcelain', '-z'])
    if (!registered.ok || registered.truncated || !registered.stdout.split('\0').some(row => row.startsWith('worktree ') && same(row.slice(9), dir))) denied()
    const current = await worktreeOwnerTaskId(dir)
    if (current === WORKTREE_POOL_OWNER || (!current && owner?.worktree?.cleanupStatus === 'pooled')) denied()
  }
  const badge = (task: Task) => ({
    taskId: task.id, title: task.title, status: task.status, gitOperation: !!task.gitOperation,
    ...(task.issueId ? { issueId: task.issueId, issueIdentifier: deps.issueStore.get(task.issueId)?.identifier } : {})
  })
  const activeTasks = []
  let pendingIntegrationCount = 0
  for (const task of tasks) {
    const workdir = task.worktree?.path || task.workdir
    const root = task.worktree?.repoDir || task.workdir
    const integration = task.integration
    if (integration && integration.mode !== 'merged_to_base' && root && inside(repoDir, root)) {
      pendingIntegrationCount += integration.pendingBranches?.length || (integration.branch && isIntegrationBranch(integration.branch) ? 1 : 0)
    }
    if (!(task.status === 'running' || task.status === 'queued' || task.gitOperation)) continue
    const effective = workdir && await realpath(workdir).catch(() => workdir)
    if ((effective && inside(dir, effective) && (linked || !managed(effective))) || (task.gitOperation && root && inside(dir, root))) activeTasks.push(badge(task))
  }
  const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
  const readOnly = linked || managed(dir) || !!owner || isIntegrationBranch(head.replace(/^ref: refs\/heads\//, ''))
  return {
    dir, repoDir, gitDir, pendingIntegrationCount, activeTasks,
    ownership: readOnly ? 'readonly-managed' : activeTasks.length ? 'locked-by-task' : 'writable-main',
    ...(owner ? { managedTask: { ...badge(owner), branch: owner.worktree?.branch } } : {}),
    conflictKind: await detectConflict(gitDir),
    git: (args, options) => runGitStream(dir, args, { ...options, repoDir, output: deps.output })
  }
}

export function requireWritable(ctx: RepoContext): void {
  if (ctx.ownership === 'not-a-repo') throw new GuardError('not-a-repo', '不是 Git 仓库')
  if (ctx.ownership === 'readonly-managed') throw new GuardError('readonly-managed', '托管工作树仅供查看')
  if (ctx.ownership === 'locked-by-task') throw new GuardError('locked-by-task', '任务正在使用该目录，请等待任务结束')
}
