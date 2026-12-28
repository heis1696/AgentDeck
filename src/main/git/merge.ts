// 分支合并：对象库合并、合入目标分支或托管工作树、干净树对齐。
import fs from 'node:fs'
import path from 'node:path'
import { runGitWithLockRetry, gitError, AGENT_GIT_IDENTITY, readOnlyGitEnv, runGit, gitPerfArgs } from './exec'
import { managedRoot, MANAGED_BRANCH_PREFIX, sameWorktreePath, isWithin } from './paths'
import {
  branchHead,
  isBranchAncestor,
  isIntegrationBranch,
  repositoryRoot,
  isBranchCheckedOut,
  probeCurrentBranch
} from './repo'
import {
  registerWorktreeGeneration,
  verifyWorktreeGeneration,
  writeMetadata,
  removeMetadata,
  resolveManagedWorktree
} from './worktree-metadata'
import {
  planGitOpTimeout,
  planWorktreeAddTimeout,
  isLargeRepoScale,
  checkoutWorkersArgs,
  checkoutProgressWatch
} from './scale'
import { withRepoCheckoutGate } from './locks'
import { removeWorktreeDir, worktreeDirty, isExcludedUntrackedArtifact } from './worktree-remove'

async function mergeBranchesObjectDb(
  repoDir: string,
  targetBranch: string,
  sourceBranch: string,
  expectedTargetHead?: string
): Promise<{ ok: boolean; conflict: boolean; unsupported: boolean; advanced: boolean; head?: string; message: string }> {
  const targetHead = await branchHead(repoDir, targetBranch)
  const sourceHead = await branchHead(repoDir, sourceBranch)
  if (expectedTargetHead && targetHead !== expectedTargetHead) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: 'target branch changed before detached merge' }
  }
  if (!targetHead || !sourceHead) {
    return {
      ok: false,
      conflict: false,
      unsupported: false,
      advanced: false,
      message: `cannot resolve branch heads (${targetBranch}=${targetHead || 'missing'}, ${sourceBranch}=${sourceHead || 'missing'})`
    }
  }
  if (await isBranchAncestor(repoDir, sourceHead, targetHead)) {
    return { ok: true, conflict: false, unsupported: false, advanced: false, head: targetHead, message: '' }
  }
  const mergeTimeout = await planGitOpTimeout(repoDir, 'merge')
  const mt = await runGitWithLockRetry(repoDir, ['merge-tree', '--write-tree', '--messages', targetHead, sourceHead], mergeTimeout, undefined, true)
  const combinedErr = `${mt.stderr}\n${mt.stdout}`
  if (!mt.ok && mt.code !== 1 && /unknown option|usage: git merge-tree/i.test(combinedErr)) {
    return { ok: false, conflict: false, unsupported: true, advanced: false, message: gitError(mt) }
  }
  if (mt.code === 1) {
    const lines = mt.stdout.split(/\r?\n/).filter((l) => l.trim())
    const rest = lines.length > 1 && /^[0-9a-f]{40,64}$/i.test(lines[0].trim()) ? lines.slice(1).join('\n') : mt.stdout
    const detail = `${mt.stderr}\n${rest}`.trim()
    return { ok: false, conflict: true, unsupported: false, advanced: false, message: `merge conflict: ${detail.slice(0, 400)}` }
  }
  if (!mt.ok) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: gitError(mt) }
  }
  const treeOid = (mt.stdout.split(/\r?\n/)[0] ?? '').trim()
  if (!/^[0-9a-f]{40,64}$/i.test(treeOid)) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: `unexpected merge-tree output: ${mt.stdout.slice(0, 200)}` }
  }
  const committed = await runGitWithLockRetry(
    repoDir,
    [...AGENT_GIT_IDENTITY, 'commit-tree', treeOid, '-p', targetHead, '-p', sourceHead, '-m', 'agentdeck: integration'],
    30000,
    undefined,
    true
  )
  if (!committed.ok) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: `commit-tree failed: ${gitError(committed)}` }
  }
  const newCommitOid = committed.stdout.trim()
  if (!/^[0-9a-f]{40,64}$/i.test(newCommitOid)) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: `unexpected commit-tree output: ${committed.stdout.slice(0, 200)}` }
  }
  const moved = await runGitWithLockRetry(repoDir, ['update-ref', '--no-deref', `refs/heads/${targetBranch}`, newCommitOid, targetHead], 15000, undefined, true)
  if (!moved.ok) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: `update-ref failed: ${gitError(moved)}` }
  }
  return { ok: true, conflict: false, unsupported: false, advanced: true, head: newCommitOid, message: '' }
}

/** Structured merge implementation. 优先在对象库（git merge-tree --write-tree）零检出合并，
 *  不创建临时 worktree；仅目标分支已在别处检出或旧版 Git 不支持 --write-tree 时回落临时 worktree。 */
export async function mergeBranchInto(
  repoDir: string,
  targetBranch: string,
  sourceBranch: string
): Promise<{ ok: boolean; conflict: boolean; message: string; cleanupWarning?: string }> {
  if (!isIntegrationBranch(targetBranch)) return { ok: false, conflict: false, message: '拒绝向业务分支写入内部集成提交' }
  const root = await repositoryRoot(repoDir)
  if (!root) return { ok: false, conflict: false, message: 'cannot resolve merge repository root' }
  const exists = await runGitWithLockRetry(root, ['rev-parse', '--verify', targetBranch], 15000, readOnlyGitEnv())
  if (!exists.ok || !exists.stdout.trim()) {
    const created = await runGitWithLockRetry(root, ['branch', targetBranch], 30000, undefined, true)
    if (!created.ok) return { ok: false, conflict: false, message: `cannot create integration branch ${targetBranch}: ${gitError(created)}` }
  }
  const checkedOut = await isBranchCheckedOut(root, targetBranch)
  if (checkedOut.ok && !checkedOut.checkedOut) {
    const objRes = await mergeBranchesObjectDb(root, targetBranch, sourceBranch)
    if (!objRes.unsupported) {
      return { ok: objRes.ok, conflict: objRes.conflict, message: objRes.message }
    }
  }
  const tmpName = `.agentdeck-merge-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`
  const wtPath = path.join(managedRoot(root), tmpName)
  fs.mkdirSync(managedRoot(root), { recursive: true })
  // 合并建树与 worker 建树同一规模档位（60s 固定超时在大仓必被检出击穿）
  const planned = await planWorktreeAddTimeout(root, repoDir)
  const heavyCheckout = isLargeRepoScale(planned.fileCount ?? 0, planned.totalBytes)
  const gated = await withRepoCheckoutGate(root, heavyCheckout, () =>
    runGit(root, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', wtPath, targetBranch], planned.timeoutMs, undefined, true, checkoutProgressWatch(planned.timeoutMs, true))
  )
  if (!gated.ok) return { ok: false, conflict: false, message: `cannot create merge worktree: aborted (${gated.abortReason})` }
  const added = gated.value
  if (!added.ok) return { ok: false, conflict: false, message: `cannot create merge worktree: ${gitError(added)}` }
  const generationId = await registerWorktreeGeneration(root, wtPath)
  if (!generationId) {
    // I16 fail-closed：代际标记写入失败（含已有不同代际标记）绝不强删目录，保留现场待人工/启动核验
    return { ok: false, conflict: false, message: 'cannot mark merge worktree generation (scene preserved)', cleanupWarning: `${tmpName}: generation marker could not be written; directory preserved` }
  }
  const verifyMergeGen = () => verifyWorktreeGeneration(root, wtPath, generationId, targetBranch)
  try {
    writeMetadata({
      ownerTaskId: tmpName,
      generationId,
      repoDir: root,
      path: wtPath,
      branch: targetBranch,
      baseSha: (await branchHead(root, targetBranch)) ?? '',
      createdAt: Date.now(),
      cleanupStatus: 'active'
    })
  } catch (error) {
    const message = `cannot persist merge worktree ownership metadata: ${error instanceof Error ? error.message : String(error)}`
    const removed = await removeWorktreeDir(root, wtPath, { force: true, unlockLocked: true, beforeAttempt: verifyMergeGen })
    if (removed.guardBlocked) {
      return { ok: false, conflict: false, message, cleanupWarning: `${tmpName}: generation mismatch (${removed.guardBlocked}); directory preserved` }
    }
    return { ok: false, conflict: false, message, ...(!removed.ok ? { cleanupWarning: `${tmpName}: ${gitError(removed)}` } : {}) }
  }
  // finally 兜不住（目录被占用等）→ 留痕不静默：目录名+原因进返回值（调用方记时间线），
  // 同时 console.warn 留现场；尸体由下轮启动清扫的 crashLeftover 通道兜底回收。
  let cleanupWarning: string | undefined
  const withWarning = <T extends { ok: boolean; conflict: boolean; message: string }>(result: T): T =>
    cleanupWarning ? { ...result, cleanupWarning } : result
  let outcome = { ok: false, conflict: false, message: 'merge did not complete' }
  let mergeTreeKillUnconfirmed = false
  const mergeTimeout = await planGitOpTimeout(root, 'merge')
  try {
    const merged = await runGitWithLockRetry(wtPath, [...gitPerfArgs(false), ...AGENT_GIT_IDENTITY, 'merge', '--no-ff', '-m', 'agentdeck: integration', sourceBranch], mergeTimeout, undefined, true, verifyMergeGen)
    if (merged.treeKillConfirmed === false) mergeTreeKillUnconfirmed = true
    const detail = `${merged.stderr}\n${merged.stdout}`.trim()
    const conflict = !mergeTreeKillUnconfirmed && !merged.guardBlocked && /conflict|automatic merge failed/i.test(detail)
    if (merged.guardBlocked) {
      cleanupWarning = `${tmpName}: generation verification failed before merge (${merged.guardBlocked}); directory preserved fail-closed`
      outcome = { ok: false, conflict: false, message: `merge aborted due to generation mismatch: ${merged.guardBlocked}` }
    } else if (mergeTreeKillUnconfirmed) {
      outcome = { ok: false, conflict: false, message: `merge timed out/aborted with unconfirmed process-tree kill: ${detail.slice(0, 300)}` }
    } else if (conflict) {
      const aborted = await runGitWithLockRetry(wtPath, ['merge', '--abort'], mergeTimeout, undefined, true, verifyMergeGen)
      if (aborted.guardBlocked) {
        cleanupWarning = `${tmpName}: generation verification failed before merge --abort (${aborted.guardBlocked}); directory preserved fail-closed`
      } else if (aborted.treeKillConfirmed === false) {
        mergeTreeKillUnconfirmed = true
      }
      outcome = { ok: false, conflict: true, message: `merge conflict: ${detail.slice(0, 400)}` }
    } else if (!merged.ok) {
      outcome = { ok: false, conflict: false, message: detail.slice(0, 400) || `git exit ${merged.code ?? 'unknown'}` }
    } else {
      outcome = { ok: true, conflict: false, message: '' }
    }
  } finally {
    if (mergeTreeKillUnconfirmed) {
      cleanupWarning = `${tmpName}: merge process-tree termination unconfirmed; directory preserved fail-closed`
      console.warn(`[git] merge 临时 worktree 进程树终止未确认（保留现场，禁止强删）：${tmpName}`)
    } else {
      const removed = await removeWorktreeDir(root, wtPath, { force: true, unlockLocked: true, beforeAttempt: verifyMergeGen })
      if (removed.guardBlocked) {
        cleanupWarning = `${tmpName}: generation verification failed (${removed.guardBlocked}); directory preserved fail-closed`
        console.warn(`[git] merge 临时 worktree 代际核验不符（保留现场，禁止强删）：${tmpName} — ${removed.guardBlocked}`)
      } else {
        if (removed.ok) removeMetadata(root, tmpName)
        if (!removed.ok && fs.existsSync(wtPath)) {
          cleanupWarning = `${tmpName}: ${gitError(removed)}`
          console.warn(`[git] merge 临时 worktree 清理失败（保留现场，待下轮清扫兜底）：${tmpName} — ${gitError(removed)}`)
        }
      }
    }
  }
  return withWarning(outcome)
}

/** 就地把 sourceBranch merge 进托管 worktree 当前检出的分支（续链二次集成：
 *  领队 worktree 已检出集成分支，临时 worktree 再检出同一分支会被 git 拒绝）。
 *  只接受 `.agentdeck-worktrees` 下的托管目录——绝不就地改用户工作副本。
 *  前置校验（fail-closed，问题显式回报而非静默合并）：
 *  ① owner metadata 存在且（传入 expectedOwner 时）归属一致，目录的 git-common-dir
 *    确实落在声称的主仓库下——防外来仓库伪装托管路径；
 *  ② status --porcelain 干净——领队留在托管 worktree 的未提交改动不该被卷进合并。
 *  冲突即 abort，返回形状与 mergeBranchInto 一致。 */
export async function mergeIntoManagedWorktree(
  wtDir: string,
  sourceBranch: string,
  expectedOwner = ''
): Promise<{ ok: boolean; conflict: boolean; message: string; cleanupWarning?: string }> {
  const refuse = (message: string) => ({ ok: false, conflict: false, message })
  const resolved = await resolveManagedWorktree(wtDir)
  if (!resolved) return refuse('refusing in-place merge outside .agentdeck-worktrees')
  const { repoDir, metadata } = resolved
  if (!metadata) return refuse('refusing in-place merge: worktree has no owner metadata')
  const activeBranch = await probeCurrentBranch(wtDir)
  if (!metadata.branch.startsWith(MANAGED_BRANCH_PREFIX) || !activeBranch.ok || activeBranch.branch !== metadata.branch) return refuse('managed branch changed')
  if (expectedOwner && metadata.ownerTaskId !== expectedOwner) {
    return refuse(`refusing in-place merge: worktree owner ${metadata.ownerTaskId} does not match ${expectedOwner}`)
  }
  const gcd = await runGit(wtDir, ['rev-parse', '--git-common-dir'], 15000)
  if (!gcd.ok) return refuse(`refusing in-place merge: cannot resolve git dir: ${gitError(gcd)}`)
  const gitDir = path.resolve(wtDir, gcd.stdout.trim())
  // 根目录归属按别名折叠判定：别名写法的 gitDir 恰为仓库 .git 时 isWithin 因 relative==='' 漏判、
  // 裸 === 大小写敏感——原位合并会被误拒
  const repoGitDir = path.resolve(repoDir, '.git')
  if (!(sameWorktreePath(gitDir, repoGitDir) || isWithin(repoGitDir, gitDir))) {
    return refuse(`refusing in-place merge: worktree does not belong to ${repoDir}`)
  }
  const cleanliness = await worktreeDirty(wtDir)
  if (!cleanliness.ok) return refuse('refusing in-place merge: could not determine worktree status')
  if (cleanliness.dirty) {
    return refuse('refusing in-place merge: managed worktree has uncommitted changes (commit or clean first); scene preserved')
  }
  if (await isBranchAncestor(wtDir, sourceBranch, 'HEAD')) {
    return { ok: true, conflict: false, message: '' }
  }
  const verifyManagedGen = async (): Promise<string | null> => {
    if (!metadata.generationId) return 'legacy worktree metadata has no generation identity'
    return verifyWorktreeGeneration(repoDir, wtDir, metadata.generationId, metadata.branch || undefined)
  }
  const mergeTimeout = await planGitOpTimeout(repoDir, 'merge')
  const merged = await runGitWithLockRetry(wtDir, [...gitPerfArgs(false), ...AGENT_GIT_IDENTITY, 'merge', '--no-ff', '-m', 'agentdeck: integration', sourceBranch], mergeTimeout, undefined, true, verifyManagedGen)
  if (merged.guardBlocked) {
    return {
      ok: false,
      conflict: false,
      message: `refusing in-place merge: ${merged.guardBlocked}; scene preserved`,
      cleanupWarning: `${resolved.name}: generation verification failed before merge (${merged.guardBlocked}); scene preserved`
    }
  }
  const detail = `${merged.stderr}\n${merged.stdout}`.trim()
  if (merged.treeKillConfirmed === false) {
    return { ok: false, conflict: false, message: `merge timed out/aborted with unconfirmed process-tree kill: ${detail.slice(0, 300)}` }
  }
  const conflict = /conflict|automatic merge failed/i.test(detail)
  if (conflict) {
    const aborted = await runGitWithLockRetry(wtDir, ['merge', '--abort'], mergeTimeout, undefined, true, verifyManagedGen)
    if (aborted.guardBlocked) {
      return {
        ok: false,
        conflict: true,
        message: `merge conflict: ${detail.slice(0, 400)}`,
        cleanupWarning: `${resolved.name}: generation verification failed before merge --abort (${aborted.guardBlocked}); scene preserved`
      }
    }
    const abortWarning = aborted.treeKillConfirmed === false
      ? `${resolved.name}: merge --abort process-tree termination unconfirmed; scene preserved`
      : !aborted.ok
        ? `${resolved.name}: merge --abort failed (${gitError(aborted)})`
        : undefined
    return {
      ok: false,
      conflict: true,
      message: `merge conflict: ${detail.slice(0, 400)}`,
      ...(abortWarning ? { cleanupWarning: abortWarning } : {})
    }
  }
  if (!merged.ok) return { ok: false, conflict: false, message: detail.slice(0, 400) || `git exit ${merged.code ?? 'unknown'}` }
  return { ok: true, conflict: false, message: '' }
}

/** porcelain 脏列分类：?? 或工作副本列（第二列）有改动 = 真脏；仅暂存列（第一列）= index 陈旧形态 */
function classifyPorcelainDirt(stdout: string, nulSeparated = false): { stagedOnly: boolean; realDirty: boolean } {
  let stagedOnly = false
  let realDirty = false
  const lines = nulSeparated ? stdout.split('\0') : stdout.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    const x = line[0]
    const y = line[1]
    if (x === '?' && y === '?') {
      if (nulSeparated && isExcludedUntrackedArtifact(line.slice(3))) continue
      realDirty = true
      continue
    }
    if (nulSeparated && (x === 'R' || x === 'C' || y === 'R' || y === 'C')) i++
    if (y && y !== ' ') { realDirty = true; continue }
    if (x && x !== ' ') stagedOnly = true
  }
  return { stagedOnly, realDirty }
}

export async function hasUnsafeCheckoutOverlap(wtDir: string, fromTree: string, toTree: string, timeout: number, env = readOnlyGitEnv()): Promise<boolean> {
  const others = (...flags: string[]) => runGitWithLockRetry(wtDir,
    ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', ...flags, '--', ':/'], timeout, env, true)
  const results = await Promise.all([
    runGitWithLockRetry(wtDir, ['diff', '--no-relative', '--no-renames', '--ignore-submodules=none', '--name-only', '--diff-filter=AMT', '-z', fromTree, toTree, '--'], timeout, env, true),
    others('--ignored'), others(), others('--ignored', '--directory'), others('--directory')
  ])
  if (results.some((result) => !result.ok || result.stderr.trim() || (result.stdout !== '' && !result.stdout.endsWith('\0')) || result.stdout.includes('\ufffd'))) return true
  const paths = results.map((result) => result.stdout.split('\0').filter(Boolean).map((value) => value.replace(/\/$/, '').toLowerCase()))
  const local = new Set(paths.slice(1).flat())
  for (const changed of paths[0]) {
    if (local.has(changed)) return true
    let parent = changed
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'))
      if (local.has(parent)) return true
    }
  }
  const changedPaths = new Set(paths[0])
  for (const file of local) {
    let parent = file
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'))
      if (changedPaths.has(parent)) return true
    }
  }
  return false
}

/**
 * 幻影暂存守卫下的干净副本对齐：把托管 worktree 的 index/工作副本对齐到其检出分支当前 HEAD。
 * 判脏后先 `update-index --refresh` 再重判——刷新成功且残余脏仅在暂存列（index 陈旧，
 * 典型如 update-ref 回指后分支前进而副本停在旧提交）才考虑 `reset --hard` 对齐；
 * 提供旧 HEAD 时必须证明 index tree 与旧提交树相同，否则保留现场；
 * 未跟踪或工作副本列有改动 = 领队真实未落盘改动，fail-closed 拒绝对齐；
 * refresh 撞 index.lock（并发）按锁退避重试（400-900ms 抖动 × 2），耗尽 fail-closed。
 */
export async function realignCleanWorktreeToHead(wtDir: string, expectedOldHeadSha?: string): Promise<{ ok: boolean; reason?: string }> {
  if (!wtDir || !fs.existsSync(wtDir)) return { ok: false, reason: 'worktree directory missing' }
  const statusTimeout = await planGitOpTimeout(wtDir, 'status')
  const roEnv = readOnlyGitEnv()
  const perf = gitPerfArgs()
  const statusOnce = async () => runGitWithLockRetry(wtDir, [...perf, 'status', '--porcelain', '--untracked-files=all', '-z'], statusTimeout, roEnv, true)
  let status = await statusOnce()
  if (!status.ok) return { ok: false, reason: 'could not determine worktree status' }
  const firstPass = classifyPorcelainDirt(status.stdout, true)
  if (!firstPass.stagedOnly && !firstPass.realDirty) return { ok: true }
  // 幻影暂存守卫：先刷新 index 的 stat 缓存再重判，stat 陈旧造成的幻影暂存就地消解
  const refreshed = await runGitWithLockRetry(wtDir, [...perf, 'update-index', '--refresh'], statusTimeout, undefined, true)
  if (!refreshed.ok) return { ok: false, reason: `index refresh failed: ${gitError(refreshed)}` }
  status = await statusOnce()
  if (!status.ok) return { ok: false, reason: 'could not re-determine worktree status' }
  const { stagedOnly, realDirty } = classifyPorcelainDirt(status.stdout, true)
  if (!stagedOnly && !realDirty) return { ok: true }
  if (realDirty || !stagedOnly) {
    return { ok: false, reason: 'worktree has real uncommitted changes (fail-closed); scene preserved' }
  }
  const mergeTimeout = await planGitOpTimeout(wtDir, 'merge')
  const indexTree = await runGitWithLockRetry(wtDir, [...perf, 'write-tree'], statusTimeout, undefined, true)
  if (!indexTree.ok || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(indexTree.stdout.trim())) return { ok: false, reason: 'index tree verification failed; scene preserved' }
  if (expectedOldHeadSha !== undefined) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(expectedOldHeadSha)) {
      return { ok: false, reason: 'invalid previous HEAD; scene preserved' }
    }
    const oldTree = await runGitWithLockRetry(wtDir, ['rev-parse', '--verify', '--quiet', `${expectedOldHeadSha}^{tree}`], 15000, roEnv)
    if (!oldTree.ok || !oldTree.stdout.trim() || oldTree.stdout.trim() !== indexTree.stdout.trim()) {
      return { ok: false, reason: 'index differs from previous HEAD or tree verification failed (fail-closed); scene preserved' }
    }
  }
  const headTree = await branchHead(wtDir, 'HEAD^{tree}')
  if (!headTree || await hasUnsafeCheckoutOverlap(wtDir, indexTree.stdout.trim(), headTree, statusTimeout)) {
    return { ok: false, reason: 'checkout paths overlap local files or cannot be verified; scene preserved' }
  }
  const [currentHeadTree, currentIndex] = await Promise.all([
    branchHead(wtDir, 'HEAD^{tree}'), runGitWithLockRetry(wtDir, [...perf, 'write-tree'], statusTimeout, undefined, true)
  ])
  if (currentHeadTree !== headTree || !currentIndex.ok || currentIndex.stdout !== indexTree.stdout) {
    return { ok: false, reason: 'HEAD or index changed during verification; scene preserved' }
  }
  const reset = await runGitWithLockRetry(wtDir, [...gitPerfArgs(false), 'reset', '--hard', 'HEAD'], mergeTimeout, undefined, true)
  if (!reset.ok) return { ok: false, reason: `reset failed: ${gitError(reset)}` }
  const verify = await statusOnce()
  if (!verify.ok) return { ok: false, reason: 'worktree not clean after realignment' }
  const after = classifyPorcelainDirt(verify.stdout, true)
  if (after.stagedOnly || after.realDirty) return { ok: false, reason: 'worktree not clean after realignment' }
  return { ok: true }
}

/**
 * 临时 worktree 通道（同分支双检出）：托管 worktree 已检出集成分支、就地合并又被拒
 * （非冲突）时的退路——优先在对象库 `git merge-tree --write-tree` 合并后 `update-ref`
 * 回指，仅在不支持时退回 `--detach` 临时 worktree，最后按幻影暂存守卫
 * （realignCleanWorktreeToHead）把托管副本对齐到新 HEAD。
 * 归属校验与 mergeIntoManagedWorktree 同源；冲突即 abort；合并已落在分支上但对齐失败时
 * 返回 ok:false 并说明（分支结果保留，现场 fail-closed 留给排查）。
 */
export async function mergeIntoManagedWorktreeDetached(
  wtDir: string,
  sourceBranch: string,
  expectedOwner = ''
): Promise<{ ok: boolean; conflict: boolean; message: string; cleanupWarning?: string }> {
  const refuse = (message: string) => ({ ok: false, conflict: false, message })
  const resolved = await resolveManagedWorktree(wtDir)
  if (!resolved) return refuse('refusing detached merge outside .agentdeck-worktrees')
  const { repoDir, metadata } = resolved
  if (!metadata) return refuse('refusing detached merge: worktree has no owner metadata')
  if (expectedOwner && metadata.ownerTaskId !== expectedOwner) {
    return refuse(`refusing detached merge: worktree owner ${metadata.ownerTaskId} does not match ${expectedOwner}`)
  }
  const branch = metadata.branch
  if (!branch?.startsWith(MANAGED_BRANCH_PREFIX)) return refuse('refusing detached merge: no managed branch in owner metadata')
  const head = await branchHead(repoDir, branch)
  if (!head) return refuse(`refusing detached merge: branch ${branch} has no head`)
  const managedBranch = await probeCurrentBranch(wtDir)
  const oldHead = await branchHead(wtDir, 'HEAD')
  if (!managedBranch.ok || managedBranch.branch !== branch || !oldHead || oldHead !== head) {
    return refuse('refusing detached merge: managed worktree HEAD or branch does not match owner metadata')
  }
  const cleanliness = await worktreeDirty(wtDir)
  if (!cleanliness.ok || cleanliness.dirty) {
    return refuse('managed copy realignment failed: worktree has uncommitted changes or status is unavailable (fail-closed); scene preserved')
  }

  const objRes = await mergeBranchesObjectDb(repoDir, branch, sourceBranch, head)
  if (!objRes.unsupported) {
    if (!objRes.ok) return { ok: false, conflict: objRes.conflict, message: objRes.message }
    const realignBranch = await probeCurrentBranch(wtDir)
    if (!realignBranch.ok || realignBranch.branch !== branch) return refuse('managed worktree branch changed before realignment; scene preserved')
    const realigned = await realignCleanWorktreeToHead(wtDir, oldHead)
    if (!realigned.ok) {
      return { ok: false, conflict: false, message: `merged into ${branch} via detached worktree, but managed copy realignment failed: ${realigned.reason ?? 'unknown'}` }
    }
    return { ok: true, conflict: false, message: '' }
  }

  const tmpName = `.agentdeck-merge-detach-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`
  const wtPath = path.join(managedRoot(repoDir), tmpName)
  // 合并建树与 worker 建树同一规模档位（60s 固定超时在大仓必被检出击穿）
  const planned = await planWorktreeAddTimeout(repoDir, repoDir)
  const heavyCheckout = isLargeRepoScale(planned.fileCount ?? 0, planned.totalBytes)
  const gated = await withRepoCheckoutGate(repoDir, heavyCheckout, () =>
    runGit(repoDir, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', '--detach', wtPath, head], planned.timeoutMs, undefined, true, checkoutProgressWatch(planned.timeoutMs, true))
  )
  if (!gated.ok) return refuse(`cannot create detached merge worktree: aborted (${gated.abortReason})`)
  const added = gated.value
  if (!added.ok) return refuse(`cannot create detached merge worktree: ${gitError(added)}`)
  const generationId = await registerWorktreeGeneration(repoDir, wtPath)
  if (!generationId) {
    // I16 fail-closed：代际标记写入失败绝不强删目录，保留现场
    return { ...refuse('cannot mark detached merge worktree generation (scene preserved)'), cleanupWarning: `${tmpName}: generation marker could not be written; directory preserved` }
  }
  const verifyDetachedGen = () => verifyWorktreeGeneration(repoDir, wtPath, generationId)
  try {
    writeMetadata({
      ownerTaskId: tmpName,
      generationId,
      repoDir,
      path: wtPath,
      branch,
      baseSha: head,
      createdAt: Date.now(),
      cleanupStatus: 'active'
    })
  } catch (error) {
    const message = `cannot persist detached merge worktree ownership metadata: ${error instanceof Error ? error.message : String(error)}`
    const removed = await removeWorktreeDir(repoDir, wtPath, { force: true, unlockLocked: true, beforeAttempt: verifyDetachedGen })
    if (removed.guardBlocked) {
      return { ...refuse(message), cleanupWarning: `${tmpName}: generation mismatch (${removed.guardBlocked}); directory preserved` }
    }
    return { ...refuse(message), ...(!removed.ok ? { cleanupWarning: `${tmpName}: ${gitError(removed)}` } : {}) }
  }
  // finally 兜不住（目录被占用等）→ 留痕不静默：目录名+原因进返回值（调用方记时间线），
  // 同时 console.warn 留现场；尸体由下轮启动清扫的 crashLeftover 通道兜底回收。
  let cleanupWarning: string | undefined
  const withWarning = <T extends { ok: boolean; conflict: boolean; message: string }>(result: T): T =>
    cleanupWarning ? { ...result, cleanupWarning } : result
  let outcome = { ok: false, conflict: false, message: 'merge did not complete' }
  let mergedOk = false
  let mergeTreeKillUnconfirmed = false
  const mergeTimeout = await planGitOpTimeout(repoDir, 'merge')
  try {
    const merged = await runGitWithLockRetry(wtPath, [...gitPerfArgs(false), ...AGENT_GIT_IDENTITY, 'merge', '--no-ff', '-m', 'agentdeck: integration', sourceBranch], mergeTimeout, undefined, true, verifyDetachedGen)
    if (merged.treeKillConfirmed === false) mergeTreeKillUnconfirmed = true
    const detail = `${merged.stderr}\n${merged.stdout}`.trim()
    const conflict = !mergeTreeKillUnconfirmed && !merged.guardBlocked && /conflict|automatic merge failed/i.test(detail)
    if (merged.guardBlocked) {
      cleanupWarning = `${tmpName}: generation verification failed before merge (${merged.guardBlocked}); directory preserved fail-closed`
      outcome = { ok: false, conflict: false, message: `detached merge aborted due to generation mismatch: ${merged.guardBlocked}` }
    } else if (mergeTreeKillUnconfirmed) {
      outcome = { ok: false, conflict: false, message: `detached merge timed out/aborted with unconfirmed process-tree kill: ${detail.slice(0, 300)}` }
    } else if (conflict) {
      const aborted = await runGitWithLockRetry(wtPath, ['merge', '--abort'], mergeTimeout, undefined, true, verifyDetachedGen)
      if (aborted.guardBlocked) {
        cleanupWarning = `${tmpName}: generation verification failed before merge --abort (${aborted.guardBlocked}); directory preserved fail-closed`
      } else if (aborted.treeKillConfirmed === false) {
        mergeTreeKillUnconfirmed = true
      }
      outcome = { ok: false, conflict: true, message: `merge conflict: ${detail.slice(0, 400)}` }
    } else if (!merged.ok) {
      outcome = { ok: false, conflict: false, message: detail.slice(0, 400) || `git exit ${merged.code ?? 'unknown'}` }
    } else {
      // 回指集成分支前及每一次 update-ref 尝试前都复验本代归属：防合并期间或退避期间脚手架换代后把异树 HEAD 回指进集成分支
      const preRefGen = await verifyDetachedGen()
      if (preRefGen) {
        cleanupWarning = `${tmpName}: generation verification failed before update-ref (${preRefGen}); directory preserved fail-closed`
        outcome = { ok: false, conflict: false, message: `detached merge worktree generation changed before update-ref: ${preRefGen}` }
      } else {
        const mergedHead = await branchHead(wtPath, 'HEAD')
        if (!mergedHead) {
          outcome = { ok: false, conflict: false, message: 'detached merge produced no head' }
        } else {
          const moved = await runGitWithLockRetry(repoDir, ['update-ref', `refs/heads/${branch}`, mergedHead, head], 15000, undefined, true, verifyDetachedGen)
          if (moved.treeKillConfirmed === false) mergeTreeKillUnconfirmed = true
          if (moved.guardBlocked) {
            cleanupWarning = `${tmpName}: generation verification failed before update-ref (${moved.guardBlocked}); directory preserved fail-closed`
            outcome = { ok: false, conflict: false, message: `detached merge worktree generation changed before update-ref: ${moved.guardBlocked}` }
          } else if (!moved.ok) outcome = { ok: false, conflict: false, message: `update-ref failed: ${gitError(moved)}` }
          else mergedOk = true
        }
      }
    }
  } finally {
    if (mergeTreeKillUnconfirmed) {
      cleanupWarning = `${tmpName}: detached merge process-tree termination unconfirmed; directory preserved fail-closed`
      console.warn(`[git] merge 临时 worktree 进程树终止未确认（保留现场，禁止强删）：${tmpName}`)
    } else {
      const removed = await removeWorktreeDir(repoDir, wtPath, { force: true, unlockLocked: true, beforeAttempt: verifyDetachedGen })
      if (removed.guardBlocked) {
        cleanupWarning = `${tmpName}: generation verification failed (${removed.guardBlocked}); directory preserved fail-closed`
        console.warn(`[git] merge 临时 worktree 代际核验不符（保留现场，禁止强删）：${tmpName} — ${removed.guardBlocked}`)
      } else {
        if (removed.ok) removeMetadata(repoDir, tmpName)
        if (!removed.ok && fs.existsSync(wtPath)) {
          cleanupWarning = `${tmpName}: ${gitError(removed)}`
          console.warn(`[git] merge 临时 worktree 清理失败（保留现场，待下轮清扫兜底）：${tmpName} — ${gitError(removed)}`)
        }
      }
    }
  }
  if (!mergedOk) return withWarning(outcome)
  // 回指后托管副本停在旧提交（index 陈旧形态）：幻影暂存守卫下对齐干净副本
  const realignBranch = await probeCurrentBranch(wtDir)
  if (!realignBranch.ok || realignBranch.branch !== branch) {
    return withWarning(refuse('managed worktree branch changed before realignment; scene preserved'))
  }
  const realigned = await realignCleanWorktreeToHead(wtDir, oldHead)
  if (!realigned.ok) {
    return withWarning({ ok: false, conflict: false, message: `merged into ${branch} via detached worktree, but managed copy realignment failed: ${realigned.reason ?? 'unknown'}` })
  }
  return withWarning({ ok: true, conflict: false, message: '' })
}
