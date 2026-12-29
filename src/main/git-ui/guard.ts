import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, readFile, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { GitClearStaleLockData, GitConflictKind, GitIndexLockInfo, GitUiErrorCode, GitUiResult } from '../../shared/git-ui'
import { sharedPathKey as key } from '../../shared/path-key'
import type { Task } from '../../shared/types'
import { isIntegrationBranch, WORKTREE_POOL_OWNER, worktreeInPool, worktreeOwnerTaskId } from '../git'
import { runGitStream } from './exec'
import { countPendingIntegrations, type IntegrationDeps } from './integration'
import { hasActiveRepoWriteLock } from './lock'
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

/** 硬重置覆盖清单的标识：去重排序后取 sha256，与返回顺序无关，供确认与重试之间比对清单是否变化 */
export function overwriteListToken(files: readonly string[]): string {
  const merged = [...new Set(files)].sort().join('\n')
  return createHash('sha256').update(merged, 'utf8').digest('hex')
}

export function validDirectoryPath(dir: string): boolean {
  return typeof dir === 'string' && path.isAbsolute(dir) && !/[\x00-\x1f\x7f]/.test(dir)
    && !/^[\\/]{2}[?.](?:[\\/]|$)/.test(dir)
    && !dir.split(/[\\/]/).some(part => part === '..' || part.replace(/[. ]+$/, '').toLowerCase() === '.git')
}

export async function guardDirectory(deps: IntegrationDeps, requested: string, tasks = deps.store.list(), includePending = true): Promise<RepoContext> {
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
  for (const task of tasks) {
    const workdir = task.worktree?.path || task.workdir
    const root = task.worktree?.repoDir || task.workdir
    if (task.status !== 'running' && !task.gitOperation) continue
    const effective = workdir && await realpath(workdir).catch(() => workdir)
    const bound = task.gitOperation && root && await realpath(root).catch(() => root)
    if ((bound && inside(repoDir, bound)) || (task.status === 'running' && !task.worktree && effective && inside(dir, effective) && !managed(effective))) {
      activeTasks.push(badge(task))
    }
  }
  const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
  const pendingIntegrationCount = includePending ? await countPendingIntegrations(repoDir, common, tasks) : 0
  const readOnly = linked || managed(dir) || !!owner || isIntegrationBranch(head.replace(/^ref: refs\/heads\//, ''))
  return {
    dir, repoDir, gitDir, pendingIntegrationCount: pendingIntegrationCount ?? 0, pendingIntegrationUnknown: pendingIntegrationCount === undefined, activeTasks,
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

export const STALE_LOCK_MIN_AGE_MS = 10_000
const LOCK_PROBE_TIMEOUT_MS = 5_000
const READONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'for-each-ref', 'rev-parse', 'show', 'blame', 'ls-files',
  'ls-tree', 'cat-file', 'symbolic-ref', 'rev-list', 'merge-base', 'check-ref-format',
  'show-ref', 'shortlog', 'describe', 'ls-remote', 'version'
])

function formatLockAgeZh(ageMs: number): string {
  const sec = Math.max(1, Math.round(ageMs / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  if (min < 60) return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`
  const hrs = Math.floor(min / 60)
  return `超过 ${hrs} 小时`
}

function normalizeCmdForMatch(text: string): string {
  const replaced = text.replace(/\\/g, '/')
  return process.platform === 'win32' ? replaced.toLowerCase() : replaced
}

function commandMentionsPath(cmdNorm: string, targetPath: string): boolean {
  const needle = normalizeCmdForMatch(path.resolve(targetPath)).replace(/\/+$/, '')
  if (!needle) return false
  let from = 0
  while (true) {
    const idx = cmdNorm.indexOf(needle, from)
    if (idx < 0) return false
    const before = idx > 0 ? cmdNorm[idx - 1] : ''
    const after = idx + needle.length < cmdNorm.length ? cmdNorm[idx + needle.length] : ''
    const leftOk = !before || /[\s"'=,:]/.test(before)
    const rightOk = !after || /[\s"'/,]/.test(after)
    if (leftOk && rightOk) return true
    from = idx + needle.length
  }
}

function isLikelyReadOnlyGitCommand(cmdLine: string): boolean {
  const tokens = cmdLine.match(/"[^"]*"|'[^']*'|\S+/g)
  if (!tokens?.length) return false
  let i = 0
  // 跳过可执行文件名（如 git / git.exe / "C:\...\git.exe"）
  const first = tokens[0].replace(/^["']|["']$/g, '').replace(/\\/g, '/').toLowerCase()
  if (first.endsWith('/git') || first.endsWith('/git.exe') || first === 'git' || first === 'git.exe') i = 1
  while (i < tokens.length) {
    const raw = tokens[i].replace(/^["']|["']$/g, '')
    if (!raw) { i++; continue }
    if (raw === '-C' || raw === '-c' || raw === '--git-dir' || raw === '--work-tree' || raw === '--namespace' || raw === '--super-prefix' || raw === '--config-env') {
      i += 2
      continue
    }
    if (raw.startsWith('-')) {
      i++
      continue
    }
    const sub = raw.toLowerCase()
    if (READONLY_GIT_SUBCOMMANDS.has(sub)) return true
    if (sub === 'config') {
      const rest = tokens.slice(i + 1).map(t => t.replace(/^["']|["']$/g, ''))
      return rest.some(arg => arg === '--get' || arg === '--get-all' || arg === '--get-regexp' || arg === '--list' || arg === '-l')
    }
    if (sub === 'remote') {
      const next = tokens[i + 1]?.replace(/^["']|["']$/g, '')
      return !next || next === '-v' || next === '--verbose' || next === 'get-url' || next === 'show'
    }
    if (sub === 'worktree') {
      const next = tokens[i + 1]?.replace(/^["']|["']$/g, '')
      return next === 'list'
    }
    if (sub === 'branch') {
      const rest = tokens.slice(i + 1).map(t => t.replace(/^["']|["']$/g, ''))
      return rest.length === 0 || rest.includes('--list')
    }
    return false
  }
  return false
}

function execProbe(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, {
      env,
      timeout: LOCK_PROBE_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024
    }, (error, stdout, stderr) => {
      const exitCode = error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
        ? (error as unknown as { code: number }).code
        : error ? null : 0
      resolve({ ok: !error, code: exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

export type LockOccupancyStatus = 'free' | 'occupied' | 'missing' | 'unknown'

async function probeLockOccupancy(lockPath: string, repoDir: string, gitDir: string): Promise<LockOccupancyStatus> {
  const matchTargets = [repoDir, gitDir].filter(Boolean)
  const hasActiveRepoGitWrite = (cmdLines: string[]): boolean => {
    for (const raw of cmdLines) {
      const line = raw.trim()
      if (!line) continue
      const norm = normalizeCmdForMatch(line)
      if (!matchTargets.some(target => commandMentionsPath(norm, target))) continue
      if (!isLikelyReadOnlyGitCommand(line)) return true
    }
    return false
  }

  if (process.platform === 'win32') {
    const psScript = [
      "$ErrorActionPreference = 'Stop'",
      'try {',
      '  $f = [System.IO.File]::Open($env:AGENTDECK_LOCK_PATH, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)',
      '  $f.Dispose()',
      '} catch [System.IO.FileNotFoundException] {',
      "  Write-Output '__AGENTDECK_LOCK_MISSING__'",
      '  exit 0',
      '} catch {',
      "  Write-Output '__AGENTDECK_LOCK_BUSY__'",
      '  exit 0',
      '}',
      "Write-Output '__AGENTDECK_LOCK_FREE__'",
      "$procs = Get-CimInstance Win32_Process -Filter \"Name='git.exe'\" -Property CommandLine | ForEach-Object { $_.CommandLine }",
      'if ($procs) { foreach ($line in $procs) { if ($line) { Write-Output $line } } }'
    ].join('\n')
    const probe = await execProbe('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      ...process.env,
      AGENTDECK_LOCK_PATH: lockPath
    })
    if (!probe.ok) return 'unknown'
    const lines = probe.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const marker = lines[0]
    if (marker === '__AGENTDECK_LOCK_MISSING__') return 'missing'
    if (marker === '__AGENTDECK_LOCK_BUSY__') return 'occupied'
    if (marker !== '__AGENTDECK_LOCK_FREE__') return 'unknown'
    return hasActiveRepoGitWrite(lines.slice(1)) ? 'occupied' : 'free'
  }

  // POSIX (macOS / Linux)：优先用 lsof 核实无进程持句柄，再用 ps 核实本仓无活跃 git 写进程；工具缺失时保守返回 unknown (fail-closed)
  const lsof = await execProbe('lsof', ['-F', 'p', '--', lockPath])
  if (lsof.ok && lsof.stdout.trim()) return 'occupied'
  if (!lsof.ok && lsof.code !== 1) return 'unknown'
  const ps = await execProbe('ps', ['-eo', 'args'])
  if (!ps.ok) return 'unknown'
  const gitLines = ps.stdout.split(/\r?\n/).filter(line => /(?:^|\/|\s)git(?:\s|$)/.test(line))
  return hasActiveRepoGitWrite(gitLines) ? 'occupied' : 'free'
}

export async function verifyIndexLockContainer(
  realGitDir: string,
  candidatePath: string
): Promise<{ ok: true; realPath: string; stat: Stats } | { ok: false; code: GitUiErrorCode; error: string }> {
  if (!realGitDir || !candidatePath || !path.isAbsolute(realGitDir) || !path.isAbsolute(candidatePath)) {
    return { ok: false, code: 'bad-request', error: '拒绝操作：锁文件路径或 Git 目录无效' }
  }
  const canonicalGitDir = await realpath(realGitDir).catch(() => '')
  if (!canonicalGitDir) {
    return { ok: false, code: 'bad-request', error: '拒绝操作：无法验证 Git 目录真实路径' }
  }
  const normalizedCandidate = path.resolve(candidatePath)
  if (path.basename(normalizedCandidate) !== 'index.lock') {
    return { ok: false, code: 'bad-request', error: '拒绝操作：目标文件名不是 index.lock' }
  }
  if (!inside(canonicalGitDir, normalizedCandidate) || !same(path.dirname(normalizedCandidate), canonicalGitDir)) {
    return { ok: false, code: 'bad-request', error: '拒绝操作：锁文件路径越出仓库 .git 目录边界' }
  }
  const realParent = await realpath(path.dirname(normalizedCandidate)).catch(() => '')
  if (!realParent || !same(realParent, canonicalGitDir)) {
    return { ok: false, code: 'bad-request', error: '拒绝操作：锁文件父目录存在符号链接或越界逃逸' }
  }
  let stat: Stats
  try {
    stat = await lstat(normalizedCandidate)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, code: 'not-found', error: '锁文件 .git/index.lock 已不存在，无需清理' }
    }
    return { ok: false, code: 'git-failed', error: '无法读取 .git/index.lock 状态' }
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, code: 'bad-request', error: '拒绝操作：.git/index.lock 是符号链接，存在安全风险' }
  }
  if (!stat.isFile()) {
    return { ok: false, code: 'bad-request', error: '拒绝操作：.git/index.lock 不是普通文件' }
  }
  const realLockPath = await realpath(normalizedCandidate).catch(() => '')
  if (!realLockPath || !inside(canonicalGitDir, realLockPath) || !same(path.dirname(realLockPath), canonicalGitDir) || path.basename(realLockPath) !== 'index.lock') {
    return { ok: false, code: 'bad-request', error: '拒绝操作：锁文件真实路径越出 .git 容器范围' }
  }
  return { ok: true, realPath: realLockPath, stat }
}

/** 只读探测仓库 .git/index.lock 状态；严格执行 realpath 容器校验与保守陈锁判定 */
export async function detectStaleLock(gitDir: string, repoDir?: string): Promise<GitIndexLockInfo | undefined> {
  if (!gitDir) return undefined
  const realGitDir = await realpath(gitDir).catch(() => '')
  if (!realGitDir) return undefined
  const candidate = path.join(realGitDir, 'index.lock')
  const verified = await verifyIndexLockContainer(realGitDir, candidate)
  if (!verified.ok) return undefined
  const { realPath, stat } = verified
  const ageMs = Math.max(0, Date.now() - stat.mtimeMs)
  let likelyStale = false
  const commonDir = repoDir ? path.join(repoDir, '.git') : realGitDir
  if (ageMs >= STALE_LOCK_MIN_AGE_MS && !hasActiveRepoWriteLock(commonDir) && !hasActiveRepoWriteLock(realGitDir)) {
    const occupancy = await probeLockOccupancy(realPath, repoDir || path.dirname(realGitDir), realGitDir)
    if (occupancy === 'missing') return undefined
    likelyStale = occupancy === 'free'
  }
  return {
    path: realPath,
    size: stat.size,
    ageMs,
    likelyStale
  }
}

/** 显式安全清理陈旧 .git/index.lock（仅由用户在前端二次确认后调用，全链路 fail-closed） */
export async function clearStaleIndexLock(ctx: RepoContext): Promise<GitUiResult<GitClearStaleLockData>> {
  const gitPathProbe = await runGitStream(ctx.dir, ['rev-parse', '--git-path', 'index.lock'], { repoDir: ctx.repoDir })
  if (!gitPathProbe.ok || gitPathProbe.truncated || !gitPathProbe.stdout.trim()) {
    return { ok: false, code: 'git-failed', error: '无法通过 Git 解析 index.lock 路径，已取消清理' }
  }
  const gitDirProbe = await runGitStream(ctx.dir, ['rev-parse', '--absolute-git-dir'], { repoDir: ctx.repoDir })
  if (!gitDirProbe.ok || gitDirProbe.truncated || !gitDirProbe.stdout.trim()) {
    return { ok: false, code: 'git-failed', error: '无法验证仓库 .git 绝对目录，已取消清理' }
  }
  const realGitDir = await realpath(gitDirProbe.stdout.trim()).catch(() => '')
  if (!realGitDir || !same(realGitDir, ctx.gitDir)) {
    return { ok: false, code: 'bad-request', error: '拒绝清理：仓库 .git 目录与受保护上下文不一致' }
  }
  const rawLock = gitPathProbe.stdout.trim()
  const candidate = path.isAbsolute(rawLock) ? path.resolve(rawLock) : path.resolve(ctx.dir, rawLock)
  const verified = await verifyIndexLockContainer(realGitDir, candidate)
  if (!verified.ok) return { ok: false, code: verified.code, error: verified.error }

  const { realPath, stat } = verified
  const ageMs = Math.max(0, Date.now() - stat.mtimeMs)
  if (ageMs < STALE_LOCK_MIN_AGE_MS) {
    return {
      ok: false,
      code: 'git-failed',
      error: `拒绝清理：.git/index.lock 仅存在 ${Math.max(1, Math.floor(ageMs / 1000))} 秒（低于 10 秒安全阈值），可能有 Git 进程正在写入，请稍候刷新后再试`
    }
  }
  const occupancy = await probeLockOccupancy(realPath, ctx.repoDir, realGitDir)
  if (occupancy === 'missing') {
    return { ok: false, code: 'not-found', error: '锁文件 .git/index.lock 已自行释放，无需清理' }
  }
  if (occupancy === 'occupied') {
    return { ok: false, code: 'git-failed', error: '拒绝清理：检测到锁文件正被进程占用或本仓库存在活跃 Git 写进程，请等待其完成后再试' }
  }
  if (occupancy !== 'free') {
    return { ok: false, code: 'git-failed', error: '拒绝清理：无法确认锁文件未被其他进程占用，为保护索引已中止删除' }
  }
  // TOCTOU 复核：确认探测期间锁文件未被替换为新的活锁或符号链接
  const recheck = await verifyIndexLockContainer(realGitDir, realPath)
  if (!recheck.ok) return { ok: false, code: recheck.code, error: recheck.error }
  if (recheck.stat.ino !== stat.ino || recheck.stat.dev !== stat.dev || recheck.stat.mtimeMs !== stat.mtimeMs) {
    return { ok: false, code: 'stale-ref', error: '拒绝清理：校验期间 .git/index.lock 已发生变化，请刷新后再试' }
  }
  try {
    await unlink(recheck.realPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      return { ok: false, code: 'not-found', error: '锁文件 .git/index.lock 已不存在' }
    }
    return { ok: false, code: 'git-failed', error: `清理 .git/index.lock 失败：${error instanceof Error ? error.message : String(error)}` }
  }
  return {
    ok: true,
    data: {
      cleared: true,
      path: recheck.realPath,
      ageMs,
      size: stat.size,
      summary: `已安全清除陈旧锁文件 .git/index.lock（残留 ${formatLockAgeZh(ageMs)}）`
    }
  }
}

export function requireWritable(ctx: RepoContext): void {
  if (ctx.ownership === 'not-a-repo') throw new GuardError('not-a-repo', '不是 Git 仓库')
  if (ctx.ownership === 'readonly-managed') throw new GuardError('readonly-managed', '托管工作树仅供查看')
  if (ctx.ownership === 'locked-by-task') throw new GuardError('locked-by-task', '任务正在使用该目录，请等待任务结束')
}
