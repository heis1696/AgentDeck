// 目录与分支的删除原语：脏树判定、解除目录联接、移除工作树、带重试与旧值校验的删分支。
import fs from 'node:fs'
import path from 'node:path'
import {
  gitPerfArgs,
  runGitWithLockRetry,
  readOnlyGitEnv,
  runGit,
  gitError,
  lockRetryDelayMs,
  isGitLockError
} from './exec'
import type { GitCommandResult } from './exec'
import { worktreePathKey, sameWorktreePath } from './paths'
import { isBranchCheckedOut } from './repo'
import { planGitOpTimeout } from './scale'

const IGNORED_ARTIFACT_SEGMENTS = new Set(['__pycache__', 'node_modules', 'dist', 'build'])

export function isExcludedUntrackedArtifact(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized) return false
  if (normalized.endsWith('.pyc')) return true
  return normalized.split('/').some((part) => IGNORED_ARTIFACT_SEGMENTS.has(part))
}

export async function worktreeDirty(wtDir: string): Promise<{ ok: boolean; dirty: boolean; artifactsOnly: boolean }> {
  if (!fs.existsSync(wtDir)) return { ok: true, dirty: false, artifactsOnly: false }
  const statusTimeout = await planGitOpTimeout(wtDir, 'status')
  const perf = gitPerfArgs()
  const result = await runGitWithLockRetry(
    wtDir,
    [...perf, 'status', '--porcelain', '--untracked-files=all', '-z'],
    statusTimeout,
    readOnlyGitEnv(),
    true
  )
  if (!result.ok) return { ok: false, dirty: false, artifactsOnly: false }
  if (!result.stdout) return { ok: true, dirty: false, artifactsOnly: false }
  const tokens = result.stdout.split('\0')
  let sawArtifact = false
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (!entry) continue
    const x = entry[0] ?? ' '
    const y = entry[1] ?? ' '
    if (x === '?' && y === '?') {
      const rel = entry.slice(3)
      if (isExcludedUntrackedArtifact(rel)) {
        sawArtifact = true
        continue
      }
      return { ok: true, dirty: true, artifactsOnly: false }
    }
    return { ok: true, dirty: true, artifactsOnly: false }
  }
  return { ok: true, dirty: false, artifactsOnly: sawArtifact }
}

/** 列出目录树内的全部链接（含 Windows 目录联接），不进入链接目标。 */
async function findLinksInTree(root: string): Promise<string[]> {
  const links: string[] = []
  const pending = [root]
  while (pending.length) {
    const batch = pending.splice(0, 32)
    const found = await Promise.all(batch.map(async (dir) => {
      try {
        return { dir, entries: await fs.promises.readdir(dir, { withFileTypes: true }) }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') return { dir, entries: [] }
        throw error
      }
    }))
    for (const { dir, entries } of found) {
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isSymbolicLink()) links.push(full)
        else if (entry.isDirectory()) pending.push(full)
      }
    }
  }
  return links
}

/** Windows 版 git worktree remove 会穿过目录联接，删掉联接目标里的文件（例如指向主仓库的
 *  node_modules）。移除前先摘掉树内的链接本身，目标内容不动。任何一步无法确认都返回
 *  失败原因，调用方不得继续移除。 */
async function detachWorktreeLinks(
  wtDir: string,
  force: boolean,
  beforeAttempt?: () => Promise<string | null>
): Promise<{ guardBlocked?: string; failure?: string }> {
  if (process.platform !== 'win32') return {}
  try {
    const links = await findLinksInTree(wtDir)
    if (!links.length) return {}
    const blocked = await beforeAttempt?.()
    if (blocked) return { guardBlocked: blocked }
    let removable = links
    if (!force) {
      const listed = await runGit(wtDir, ['ls-files', '-s', '-z'], 30000, readOnlyGitEnv(), true)
      if (!listed.ok) return { failure: `无法核对工作树内的链接，保留现场（${gitError(listed)}）` }
      // 普通回收要求工作树干净：已跟踪的符号链接留给 git 自己删，提前摘掉会让工作树变脏
      const tracked = new Set(listed.stdout.split('\0')
        .filter(line => line.startsWith('120000 '))
        .map(line => worktreePathKey(path.join(wtDir, line.slice(line.indexOf('\t') + 1)))))
      removable = links.filter(link => !tracked.has(worktreePathKey(link)))
      if (!removable.length) return {}
      const status = await runGit(wtDir, ['status', '--porcelain', '-z'], 30000, readOnlyGitEnv(), true)
      if (!status.ok) return { failure: `无法核对工作树状态，保留现场（${gitError(status)}）` }
      if (status.stdout) return { failure: '工作树有未提交改动且包含目录链接，保留现场' }
    }
    for (const link of removable) {
      try {
        await fs.promises.unlink(link)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return {}
  } catch (error) {
    return { failure: `无法安全解除工作树内的目录链接，保留现场（${error instanceof Error ? error.message : String(error)}）` }
  }
}

function verifiedRemovalLinks(wtDir: string): string[] {
  if (!fs.lstatSync(wtDir).isDirectory() || !sameWorktreePath(fs.realpathSync.native(wtDir), wtDir)) {
    throw new Error('worktree path changed before link inspection')
  }
  const links: string[] = []
  const pending = [wtDir]
  while (pending.length) {
    const dir = pending.pop()!
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) links.push(full)
      else if (entry.isDirectory()) pending.push(full)
    }
  }
  return links
}

/** Windows 移除前只摘归档范围外的忽略链接。已跟踪或未忽略的链接参与归档核验，摘掉会使凭据失效。 */
async function prepareVerifiedRemoval(wtDir: string, verify: () => Promise<string | null>): Promise<string | null> {
  try {
    const blocked = await verify()
    if (blocked) return blocked
    const links = verifiedRemovalLinks(wtDir)
    if (!links.length) return null
    const index = await runGit(wtDir, ['ls-files', '-z'], 30000, readOnlyGitEnv(), true)
    if (!index.ok) return 'could not verify indexed paths before removing worktree links'
    const tracked = index.stdout.split('\0').filter(Boolean).map(file => worktreePathKey(path.join(wtDir, file)))
    for (const link of links) {
      const key = worktreePathKey(link)
      if (tracked.some(file => file === key || file.startsWith(key + path.sep))) {
        return 'worktree contains an archived link or a link over tracked paths'
      }
      const ignored = await runGit(wtDir, ['check-ignore', '--quiet', '--', path.relative(wtDir, link)], 15000, readOnlyGitEnv())
      if (!ignored.ok) return 'worktree link could not be confirmed outside the archive'
    }
    const changed = await verify()
    if (changed) return changed
    const current = verifiedRemovalLinks(wtDir)
    const checked = new Set(links)
    if (current.length !== checked.size || current.some(link => !checked.has(link))) {
      return 'worktree links changed before removal'
    }
    for (const link of current) fs.unlinkSync(link)
    const finalBlock = await verify()
    if (finalBlock) return finalBlock
    return verifiedRemovalLinks(wtDir).length ? 'worktree links appeared before removal' : null
  } catch (error) {
    return `could not safely inspect or detach worktree links: ${error instanceof Error ? error.message : String(error)}`
  }
}

type WorktreeRemoveOptions = { force?: boolean } & (
  | { unlockLocked?: boolean; beforeAttempt?: () => Promise<string | null>; verifiedDeliveryGuard?: never }
  | { unlockLocked?: never; beforeAttempt?: never; verifiedDeliveryGuard: () => Promise<string | null> }
)

export async function removeWorktreeDir(
  repoDir: string,
  wtDir: string,
  options: WorktreeRemoveOptions = {}
): Promise<GitCommandResult> {
  const timeout = await planGitOpTimeout(repoDir, 'remove')
  const forceFlags = options.unlockLocked ? ['--force', '--force'] : options.force ? ['--force'] : []
  const args = ['worktree', 'remove', ...forceFlags, wtDir]
  const verifyDelivery = options.verifiedDeliveryGuard
  const beforeAttempt = verifyDelivery && process.platform === 'win32'
    ? () => prepareVerifiedRemoval(wtDir, verifyDelivery)
    : verifyDelivery ?? options.beforeAttempt
  const attempt = async (): Promise<GitCommandResult> => {
    const detached = verifyDelivery ? {} : await detachWorktreeLinks(wtDir, forceFlags.length > 0, options.beforeAttempt)
    if (detached.guardBlocked || detached.failure) {
      return {
        ok: false, stdout: '', stderr: detached.guardBlocked ?? detached.failure ?? '', code: null,
        ...(detached.guardBlocked ? { guardBlocked: detached.guardBlocked } : {})
      }
    }
    const removed = await runGitWithLockRetry(repoDir, args, timeout, undefined, true, beforeAttempt)
    if (!removed.ok || process.platform !== 'win32') return removed
    const listing = await runGit(repoDir, ['worktree', 'list', '--porcelain', '-z'], 15000, readOnlyGitEnv())
    if (!listing.ok) return { ...removed, ok: false, guardBlocked: '无法核验工作树移除结果，保留现场' }
    const registered = listing.stdout.split('\0').some(line => line.startsWith('worktree ') && sameWorktreePath(line.slice(9), wtDir))
    if (!registered && !fs.existsSync(wtDir)) return removed
    const reason = '工作树移除后仍有目录或 Git 注册，保留现场等待清理'
    return { ...removed, ok: false, stderr: reason, ...(!registered || !beforeAttempt ? { guardBlocked: reason } : {}) }
  }
  let result = await attempt()
  if (result.ok || result.treeKillConfirmed === false || result.guardBlocked) return result
  for (const delay of [500, 1500]) {
    await new Promise((resolve) => setTimeout(resolve, delay))
    result = await attempt()
    if (result.ok || result.treeKillConfirmed === false || result.guardBlocked) return result
  }
  return result
}

/** 回收原子性（fix4）：失败步骤重试一次——Windows 句柄滞后/瞬时 EBUSY 的窗口期常是秒级，
 *  重试仍败才交残留清单上报（调用方记时间线），不再静默。 */
export const CLEANUP_RETRY_DELAY_MS = 500

export async function deleteBranchWithRetry(workdir: string, name: string): Promise<boolean> {
  if (await deleteBranch(workdir, name)) return true
  const checked = await isBranchCheckedOut(workdir, name)
  if (!checked.ok || checked.checkedOut) return false
  await new Promise((resolve) => setTimeout(resolve, CLEANUP_RETRY_DELAY_MS))
  return deleteBranch(workdir, name)
}

/** I16 原子条件删分支：
 *  1. 每一次实际删除尝试前都重新执行 isBranchCheckedOut 检出守卫（绝不在通用锁重试内部绕过检出复验）；
 *  2. 以 `git update-ref -d refs/heads/<name> <expectedSha>` 原子比对并删除，杜绝读后删 TOCTOU 误删新提交；
 *  3. 仅在瞬时锁错且未发生 treeKillConfirmed===false 时退避重试。 */
export async function deleteBranchAtExpectedSha(workdir: string, name: string, expectedSha: string): Promise<{ ok: boolean; reason?: string }> {
  if (!workdir || !name || !expectedSha) return { ok: false, reason: 'missing branch or expected SHA' }
  const ref = `refs/heads/${name}`
  let lastResult: GitCommandResult | undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? CLEANUP_RETRY_DELAY_MS : lockRetryDelayMs()))
    }
    const checked = await isBranchCheckedOut(workdir, name)
    if (!checked.ok || checked.checkedOut) {
      return { ok: false, reason: checked.ok ? `branch ${name} is checked out by a worktree` : `could not verify checkout status of ${name}` }
    }
    const symbolic = await runGit(workdir, ['symbolic-ref', '--quiet', ref], 15000, readOnlyGitEnv())
    if (symbolic.code !== 1) return { ok: false, reason: 'cannot safely delete symbolic or unknown branch' }
    const res = await runGit(workdir, ['update-ref', '--no-deref', '-d', ref, expectedSha], 15000, undefined, true)
    lastResult = res
    if (res.ok) return { ok: true }
    if (res.treeKillConfirmed === false) return { ok: false, reason: 'process-tree termination unconfirmed during branch delete' }
    if (!isGitLockError(res)) return { ok: false, reason: gitError(res) }
  }
  return { ok: false, reason: lastResult ? gitError(lastResult) : 'branch delete failed' }
}

/** 删除分支（best-effort）。用 -D：跨 worktree 场景 -d 的"是否已合并"判定不可靠，由调用方保证内容已合入集成分支。 */
export async function deleteBranch(workdir: string, name: string): Promise<boolean> {
  if (!workdir || !name) return false
  return (await runGit(workdir, ['branch', '-D', name], 15000)).ok
}
