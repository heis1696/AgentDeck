// 基线回放在子单树内的 apply 与失败回滚，含过期 index.lock 的处理。
import fs from 'node:fs'
import path from 'node:path'
import { runGit, repoProbeEnv, runGitWithLockRetry, isGitLockError, gitError } from './exec'
import type { GitCommandResult } from './exec'
import { isWithin } from './paths'
import { probeCurrentBranch } from './repo'
import { verifyWorktreeGeneration } from './worktree-metadata'

/** 子 worktree 陈锁阈值：index.lock mtime 距今超过该值视为陈锁（残留竞态）而非活锁 */
const CHILD_STALE_LOCK_MS = 5000

/** 子 worktree 陈锁清除：rev-parse --git-path index.lock 定位锁路径（沿用调用方 env，
 *  与触发锁错的解析一致），仅当 mtime 距今超过 5s 才删除（返回是否删除成功）。安全前提：
 *  子 worktree 由本流程刚创建、子 agent 尚未启动、无并发写者，此刻仍在的锁只可能是建树
 *  竞态残留（进程被杀/崩溃遗留），删除不会伤害任何真实写者；领队 workdir 侧的锁一律不删
 *  ——可能属于用户真实 git 进程，只走既有退避重试。
 *  容器校验（防误删领队/主仓锁）：解析出的锁路径必须落在该子 worktree 自己的 gitdir 容器
 *  内——用剥离定向变量的干净 env 重新发现子 worktree 的真实 gitdir（即
 *  <主仓>/.git/worktrees/<子名>/）作容器前缀，路径归属判定走 isWithin（含 .. 逃逸与
 *  路径段边界，裸 startsWith 会放行 <子名>-eviltwin 这类前缀同名目录）。不在容器内
 *  （如 env 污染 GIT_DIR 指向主仓导致解析到主仓 .git/index.lock）一律拒绝删除、按重试
 *  耗尽收场——那把锁可能属于用户真实 git 进程，删了会砸掉领队侧并发写。 */
async function breakStaleChildIndexLock(childWorkdir: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  const resolved = await runGit(childWorkdir, ['rev-parse', '--git-path', 'index.lock'], 15000, env)
  const rel = resolved.ok ? resolved.stdout.trim() : ''
  if (!rel) return false
  const lockPath = path.isAbsolute(rel) ? rel : path.join(childWorkdir, rel)
  const probe = await runGit(childWorkdir, ['rev-parse', '--absolute-git-dir'], 15000, repoProbeEnv(env))
  const container = probe.ok ? path.resolve(probe.stdout.trim()) : ''
  if (!container || !isWithin(container, lockPath)) return false
  try {
    if (Date.now() - fs.statSync(lockPath).mtimeMs <= CHILD_STALE_LOCK_MS) return false
    fs.unlinkSync(lockPath)
    return true
  } catch {
    return false
  }
}

/** 子侧应用段专用（replayLeaderBaseline 的 cherry-pick/reset/status 三步）：
 *  既有撞锁退避重试之外，重试耗尽仍是锁错时检查子 worktree 的 index.lock——
 *  陈锁（mtime>5s 且锁路径落在子 worktree 自己的 gitdir 容器内）则删除后追加最后一次
 *  尝试；锁新鲜（真活锁）、锁路径越出容器（env 污染兜底，防误删领队/主仓锁）或删除失败
 *  一律按重试耗尽处理，原样返回失败结果（不无限制加时）。 */
export async function runChildApplyGit(
  childWorkdir: string,
  args: string[],
  timeout = 15000,
  env?: NodeJS.ProcessEnv,
  beforeAttempt?: () => Promise<string | null>
): Promise<GitCommandResult> {
  let result = await runGitWithLockRetry(childWorkdir, args, timeout, env, false, beforeAttempt)
  if (!result.ok && !result.guardBlocked && result.treeKillConfirmed !== false && isGitLockError(result)) {
    if (beforeAttempt) {
      const blocked = await beforeAttempt()
      if (blocked) {
        return { ok: false, stdout: '', stderr: `generation guard aborted stale-lock break: ${blocked}`, code: null, aborted: true, abortReason: blocked, guardBlocked: blocked }
      }
    }
    if (await breakStaleChildIndexLock(childWorkdir, env)) {
      if (beforeAttempt) {
        const blocked = await beforeAttempt()
        if (blocked) {
          return { ok: false, stdout: '', stderr: `generation guard aborted post-lock retry: ${blocked}`, code: null, aborted: true, abortReason: blocked, guardBlocked: blocked }
        }
      }
      result = await runGit(childWorkdir, args, timeout, env)
    }
  }
  return result
}

export async function rollbackChildReplay(
  childWorkdir: string,
  childBaseSha: string,
  env: NodeJS.ProcessEnv,
  guard?: {
    expectedBranch?: string
    expectedCurrentSha?: string
    repoDir?: string
    generationId?: string
    verifyIdentity?: () => Promise<string | null>
  }
): Promise<{ ok: boolean; reason: string; scenePreserved?: boolean }> {
  const verifyRollbackIdentity = async (): Promise<string | null> => {
    if (guard?.verifyIdentity) return guard.verifyIdentity()
    if (guard?.repoDir && guard?.generationId) {
      const genMismatch = await verifyWorktreeGeneration(guard.repoDir, childWorkdir, guard.generationId, guard.expectedBranch)
      if (genMismatch) return genMismatch
    }
    if (guard?.expectedBranch) {
      const cur = await probeCurrentBranch(childWorkdir)
      if (!cur.ok || cur.branch !== guard.expectedBranch) {
        return `child branch changed (expected ${guard.expectedBranch}, got ${cur.ok ? (cur.branch || 'detached') : cur.reason ?? 'unknown'})`
      }
    }
    return null
  }
  const preIssue = await verifyRollbackIdentity()
  if (preIssue) {
    return { ok: false, scenePreserved: true, reason: `子 worktree 回滚前归属/代际核验失败（${preIssue}），禁止覆盖并保留现场` }
  }
  const branchName = guard?.expectedBranch
  const expectedCurrentSha = guard?.expectedCurrentSha
  if (branchName && expectedCurrentSha) {
    if (expectedCurrentSha !== childBaseSha) {
      // I16 CAS 回退分支指针：仅当分支仍指向本次 replaySha 时才原子退回 childBaseSha；并发新提交 B 存在时拒收并保留现场
      const casBack = await runGitWithLockRetry(
        childWorkdir,
        ['update-ref', `refs/heads/${branchName}`, childBaseSha, expectedCurrentSha],
        30000,
        env,
        false,
        verifyRollbackIdentity
      )
      if (!casBack.ok) {
        return {
          ok: false,
          scenePreserved: true,
          reason: `子分支已偏离回放提交或代际变更（禁止覆盖并发提交，保留现场）：${gitError(casBack)}`
        }
      }
    } else {
      const curTip = await runGitWithLockRetry(childWorkdir, ['rev-parse', `refs/heads/${branchName}`], 15000, env)
      if (!curTip.ok || curTip.stdout.trim() !== childBaseSha) {
        return {
          ok: false,
          scenePreserved: true,
          reason: `子分支已偏离原基线（禁止覆盖并发提交，保留现场）：${curTip.ok ? curTip.stdout.trim() : gitError(curTip)}`
        }
      }
    }
  }
  const postCasIssue = await verifyRollbackIdentity()
  if (postCasIssue) {
    return { ok: false, scenePreserved: true, reason: `子 worktree 回滚前归属/代际核验失败（${postCasIssue}），禁止改写工作区并保留现场` }
  }
  const curHead = await runGitWithLockRetry(childWorkdir, ['rev-parse', 'HEAD'], 15000, env)
  if (!curHead.ok || curHead.stdout.trim() !== childBaseSha) {
    return {
      ok: false,
      scenePreserved: true,
      reason: `子分支 HEAD 非预期基线（${curHead.ok ? curHead.stdout.trim() : gitError(curHead)}），禁止重置工作区并保留现场`
    }
  }
  // 仅重置 index 与工作树（read-tree --reset -u 永不移动任何分支 ref），且每次重试与陈锁清除前均复验归属/代际与 HEAD
  const verifyReadTreeAttempt = async (): Promise<string | null> => {
    const idErr = await verifyRollbackIdentity()
    if (idErr) return idErr
    const h = await runGit(childWorkdir, ['rev-parse', 'HEAD'], 15000, env)
    if (!h.ok || h.stdout.trim() !== childBaseSha) {
      return `HEAD diverged before read-tree retry (expected ${childBaseSha.slice(0, 8)}, got ${h.ok ? h.stdout.trim().slice(0, 8) : gitError(h)})`
    }
    return null
  }
  const resetRes = await runChildApplyGit(childWorkdir, ['read-tree', '--reset', '-u', childBaseSha], 30000, env, verifyReadTreeAttempt)
  if (resetRes.guardBlocked) {
    return { ok: false, scenePreserved: true, reason: `子 worktree 重置重试前归属/代际变化（${resetRes.guardBlocked}），禁止覆盖并保留现场` }
  }
  const [head, indexTree, baseTree, status] = await Promise.all([
    runGitWithLockRetry(childWorkdir, ['rev-parse', 'HEAD'], 15000, env),
    runGitWithLockRetry(childWorkdir, ['write-tree'], 30000, env),
    runGitWithLockRetry(childWorkdir, ['rev-parse', `${childBaseSha}^{tree}`], 15000, env),
    runChildApplyGit(childWorkdir, ['status', '--porcelain', '--untracked-files=all'], 15000, env)
  ])
  const problems: string[] = []
  if (!head.ok || head.stdout.trim() !== childBaseSha) problems.push(`HEAD 未回到子基线：${head.ok ? head.stdout.trim() : gitError(head)}`)
  if (!indexTree.ok || !baseTree.ok || indexTree.stdout.trim() !== baseTree.stdout.trim()) {
    problems.push(`index 未恢复到子基线：${!indexTree.ok ? gitError(indexTree) : !baseTree.ok ? gitError(baseTree) : 'tree 不匹配'}`)
  }
  if (!status.ok || status.stdout.trim()) problems.push(`worktree 状态未恢复干净：${status.ok ? status.stdout.trim() : gitError(status)}`)
  return problems.length
    ? { ok: false, reason: `子 worktree 回滚失败或无法核验：${problems.join('；')}` }
    : { ok: true, reason: '子 worktree HEAD、index 与工作区均已核验回到子基线' }
}
