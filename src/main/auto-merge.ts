// 委派子单自动合入当前基线分支（如 main）引擎 + 手动一键重试合并到当前分支。
// 设计原则（fail-closed）：
// ① 审核 pass 即时合入当前分支，同一领队串行队列互斥（防同回合并发 submit_review 撞 gitOperation）；
// ② 委派收尾时兜底合入未标 fail 的 done 子单（绝不把 failed/cancelled/fail 子单合进主线）；
// ③ 主工作区脏（有未提交改动）绝不强行覆盖或私自提交——降级合入集成分支 agentdeck/task-<id>；
// ④ 合并冲突立刻 git merge --abort 保持主线干净，保留子单分支并把冲突文件清单回报给领队/用户；
// ⑤ 降级/隔离分支支持通过 tasks:merge-to-base 一键重试合入主仓库当前分支。
import fs from 'node:fs'
import type { IntegrationInfo, Task } from '../shared/types'
import type { TaskMergeToBaseResult } from '../shared/contracts'
import { currentGitChanges } from '../shared/git-snapshot'
import type { TaskExpectation, TaskStore } from './store'
import { withRepoWriteLock } from './git-ui/lock'
import {
  branchDiffSummary,
  branchExists,
  branchHead,
  commitAllDetailed,
  deleteBranch,
  isBranchAncestor,
  isIntegrationBranch,
  markWorktreeCleanup,
  mergeBranchInto,
  mergeBranchIntoWorkdir,
  probeCurrentBranch,
  reclaimWorktree,
  resolveRepositoryRoot,
  runGit,
  sameWorktreePath,
  worktreeInPool,
  worktreeOwnerTaskId
} from './git'

/** 单次审核 pass / 收尾兜底自动合入的结果（既回传 MCP submit_review，也用于时间线与最终汇总） */
export interface ReviewMergeOutcome {
  status: 'merged' | 'already_merged' | 'no_changes' | 'fallback_dirty' | 'fallback_conflict' | 'failed'
  targetBranch?: string
  fallbackBranch?: string
  sourceBranch?: string
  headSha?: string
  conflictFiles?: string[]
  message: string
}

/** 单次领队 Run 内的自动合入状态追踪器（跨同 Run 的多次 submit_review 与收尾集成共享） */
export class RunBaseMergeTracker {
  readonly taskId: string
  readonly runId: string
  baseBranch = ''
  /** 本次 Run 首次合入前的目标分支 HEAD，用于结束时精确计算 branchDiffSummary */
  runBaseSha = ''
  /** 已成功合入目标分支（含已是祖先的零改动单）的子单 id */
  readonly mergedChildIds = new Set<string>()
  /** 实际推进了目标分支 HEAD 的子单 id */
  readonly advancedChildIds = new Set<string>()
  /** 因主工作区脏而降级合入集成分支的子单 id */
  readonly fallbackDirtyChildIds = new Set<string>()
  /** 尚未合入目标基线的待合并分支（集成分支或冲突保留的子单分支） */
  readonly pendingBranches = new Set<string>()
  /** 各冲突分支对应的冲突文件清单 */
  readonly conflictByBranch = new Map<string, string[]>()
  /** 冲突发生时的双端 HEAD（用于收尾阶段跳过毫无变化的重复冲突重试，避免重复刷时间线） */
  readonly conflictHeads = new Map<string, { targetHead: string; sourceHead: string }>()
  /** 本次 Run 遇到的非冲突/非脏失败原因 */
  readonly errors: string[] = []
  private tail: Promise<unknown> = Promise.resolve()

  constructor(taskId: string, runId: string) {
    this.taskId = taskId
    this.runId = runId
  }

  /** 串行化同一领队 Run 内的并发合入调用（如模型同回合并发调多次 submit_review） */
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }
}

export interface AutoMergeHostPorts {
  store: TaskStore
  pushTask: (taskId: string) => void
  note: (taskId: string, text: string, expected?: TaskExpectation) => void
  releaseWorktreeSessions?: (workdir: string) => Promise<boolean>
}

export interface TaskMergeToBaseOptions {
  expectedSourceBranch?: string
  expectedTargetBranch?: string
  expectedSourceSha?: string
  expectedTargetSha?: string
  strategy?: 'abort-on-conflict' | 'keep-conflict-for-agent'
  beforeMerge?: () => Promise<void>
  onKeptConflict?: (result: TaskMergeToBaseExtendedResult) => Promise<void>
}

export type TaskMergeToBaseExtendedResult = TaskMergeToBaseResult & {
  stale?: boolean
  abortFailed?: boolean
  keptConflictForAgent?: boolean
  headSha?: string
}

function childIdentityOf(child: Task): TaskExpectation {
  return {
    status: child.status,
    runId: child.runId,
    executionOwner: child.executionOwner,
    attempt: child.attempt,
    startedAt: child.startedAt,
    phaseIndex: child.phaseIndex,
    workdir: child.workdir,
    workVersion: child.workVersion
  }
}

function resolveChildOwnBranch(child: Task, leaderTaskId: string, index: number): string {
  if (child.worktree?.branch) return child.worktree.branch
  return currentGitChanges(child) ? `agentdeck/${leaderTaskId}_c${index}` : ''
}

function childOwnsItsWorktree(leader: Task, child: Task): boolean {
  if (!child.worktree || !child.workdir) return false
  if (leader.workdir && sameWorktreePath(child.workdir, leader.workdir)) return false
  return child.worktree.ownerTaskId === child.id && sameWorktreePath(child.worktree.path, child.workdir)
}

/** 按期望提交原子删除分支（先确认未被任何 worktree 检出，避免破坏检出中的工作树） */
async function deleteBranchIfAt(repoDir: string, branch: string, expectedSha: string): Promise<'deleted' | 'moved' | 'skipped'> {
  if (!repoDir || !branch || !expectedSha) return 'skipped'
  const trees = await runGit(repoDir, ['worktree', 'list', '--porcelain', '-z'], 15000)
  if (!trees.ok) return 'skipped'
  const checkedOutRef = `branch refs/heads/${branch}`
  if (trees.stdout.split('\0').some((entry) => entry === checkedOutRef)) return 'skipped'
  const removed = await runGit(repoDir, ['update-ref', '-d', `refs/heads/${branch}`, expectedSha], 15000)
  if (removed.ok) return 'deleted'
  const current = await branchHead(repoDir, `refs/heads/${branch}`)
  if (current && current !== expectedSha) return 'moved'
  return 'skipped'
}

/** 根据当前 tracker 构造领队任务的 IntegrationInfo 快照 */
export function buildAutoMergeIntegrationInfo(
  tracker: RunBaseMergeTracker,
  opts: { skippedFailCount?: number; skippedFailedCount?: number; replayedFiles?: number } = {}
): IntegrationInfo | undefined {
  const baseBranch = tracker.baseBranch
  if (!baseBranch) return undefined
  const integrationBranch = `agentdeck/task-${tracker.taskId}`
  const pending = [...tracker.pendingBranches]
  const mergedCount = tracker.advancedChildIds.size
  const fallbackDirtyCount = tracker.fallbackDirtyChildIds.size
  const skippedFailCount = opts.skippedFailCount ?? 0
  const skippedFailedCount = opts.skippedFailedCount ?? 0
  const replayedFiles = opts.replayedFiles ?? 0

  const extras: string[] = []
  if (skippedFailCount > 0) extras.push(`${skippedFailCount} 个 fail 废弃单未合入（工作分支保留待查）`)
  if (skippedFailedCount > 0) extras.push(`${skippedFailedCount} 个失败子单未合入主分支（工作分支保留待查）`)
  if (replayedFiles > 0) extras.push(`含领队回放基线 ${replayedFiles} 文件`)
  const extraSuffix = extras.length ? `；${extras.join('；')}` : ''

  if (tracker.conflictByBranch.size > 0) {
    const conflictSummary = [...tracker.conflictByBranch.entries()]
      .map(([br, files]) => files.length ? `${br}（${files.slice(0, 5).join('、')}${files.length > 5 ? ' 等' : ''}）` : br)
      .join('；')
    const mergedPrefix = mergedCount > 0 ? `已合入 ${mergedCount} 个子单到 ${baseBranch}；` : ''
    const dirtyMid = fallbackDirtyCount > 0 && pending.includes(integrationBranch)
      ? `另有 ${fallbackDirtyCount} 个子单降级保存在 ${integrationBranch}；`
      : ''
    return {
      branch: pending[0] ?? integrationBranch,
      targetBranch: baseBranch,
      mode: 'fallback_conflict',
      pendingBranches: pending,
      runId: tracker.runId,
      note: `${mergedPrefix}${dirtyMid}合入 ${baseBranch} 存在冲突：${conflictSummary}（已中止合并保持 ${baseBranch} 干净，分支已保留；解决冲突后可点「合并到 ${baseBranch}」重试${extraSuffix}）`
    }
  }

  if (pending.length > 0 && (fallbackDirtyCount > 0 || pending.includes(integrationBranch))) {
    const mergedPrefix = mergedCount > 0 ? `已有 ${mergedCount} 个子单合入 ${baseBranch}；` : ''
    return {
      branch: pending.includes(integrationBranch) ? integrationBranch : pending[0],
      targetBranch: baseBranch,
      mode: 'fallback_dirty',
      pendingBranches: pending,
      runId: tracker.runId,
      note: `${mergedPrefix}主工作区（${baseBranch}）存在未提交改动，已安全降级合入 ${pending.join('、')}（${fallbackDirtyCount || pending.length} 项待合入${extraSuffix}）；提交或清理主工作区后可一键合并到 ${baseBranch}`
    }
  }

  if (tracker.errors.length > 0) {
    return {
      branch: pending[0] ?? baseBranch,
      targetBranch: baseBranch,
      mode: 'failed',
      ...(pending.length ? { pendingBranches: pending } : {}),
      runId: tracker.runId,
      note: `自动合入 ${baseBranch} 未完全成功：${tracker.errors.join('；')}（现场已保留${extraSuffix}）`
    }
  }

  if (mergedCount > 0) {
    const isInteg = isIntegrationBranch(baseBranch)
    return {
      branch: baseBranch,
      targetBranch: baseBranch,
      mode: isInteg ? 'integration_branch' : 'merged_to_base',
      runId: tracker.runId,
      note: isInteg
        ? `改动已合入集成分支 ${baseBranch}（${mergedCount} 个子任务${extraSuffix}），确认后可合并回主分支`
        : `改动已自动合入当前分支 ${baseBranch}（${mergedCount} 个子任务${extraSuffix}）`
    }
  }

  return undefined
}

/** 把单个已完成的委派子单（审核 pass 或收尾兜底未标 fail 的 done 单）合入领队当前分支。
 *  全程经 tracker.enqueue 串行排队并持 store.claimGitOperation 租约，确保并发安全与 fail-closed。 */
export function mergeChildToBase(
  ports: AutoMergeHostPorts,
  tracker: RunBaseMergeTracker,
  input: {
    leaderTaskId: string
    childId: string
    seq: number
    expectedLeader: TaskExpectation
    /** 内存级子单报告版本期望（零持久化字段）：加锁后及申请 Git 租约前复验，阻断排队期间换代跨代合入 */
    expectedChild?: TaskExpectation
    trigger: 'review_pass' | 'loop_end'
    isActive: () => boolean
  }
): Promise<ReviewMergeOutcome> {
  return tracker.enqueue(async () => {
    const leader = ports.store.get(input.leaderTaskId)
    if (!leader?.workdir || !(await resolveRepositoryRoot(leader.workdir))) {
      return { status: 'no_changes', message: '领队无 Git 工作目录，跳过合并' }
    }
    return withRepoWriteLock(leader.workdir, () => mergeChildToBaseExclusive(ports, tracker, input, leader.workdir))
  })
}

async function mergeChildToBaseExclusive(
  ports: AutoMergeHostPorts,
  tracker: RunBaseMergeTracker,
  input: {
    leaderTaskId: string
    childId: string
    seq: number
    expectedLeader: TaskExpectation
    expectedChild?: TaskExpectation
    trigger: 'review_pass' | 'loop_end'
    isActive: () => boolean
  },
  lockedDir: string
): Promise<ReviewMergeOutcome> {
  const { store, pushTask, note, releaseWorktreeSessions } = ports
  const { leaderTaskId, childId, seq, expectedLeader, expectedChild, trigger, isActive } = input

  if (!isActive()) return { status: 'failed', message: '领队运行已失效，跳过合并' }
  const leader = store.get(leaderTaskId)
  const child = store.get(childId)
  if (!leader || !leader.workdir) return { status: 'no_changes', message: '领队无工作目录，跳过合并' }
  if (leader.workdir !== lockedDir) return { status: 'failed', message: '领队工作目录已变化，取消合并' }
  if (!child) return { status: 'failed', message: `子单 #${seq} 不存在` }
  if (expectedChild && !store.matches(childId, expectedChild)) {
    const msg = `子单 #${seq} 已进入新运行，跳过基于旧版报告的自动合入`
    note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
    return { status: 'failed', message: msg }
  }
  if (child.status !== 'done') return { status: 'no_changes', message: `子单 #${seq} 状态为 ${child.status}，不自动合入主分支` }
  if (tracker.mergedChildIds.has(childId) || child.worktree?.mergedIntoBranch) {
    return {
      status: 'already_merged',
      targetBranch: child.worktree?.mergedIntoBranch ?? tracker.baseBranch,
      message: `单 #${seq} 已合入 ${child.worktree?.mergedIntoBranch ?? tracker.baseBranch}`
    }
  }
  if (tracker.fallbackDirtyChildIds.has(childId)) {
    const fallbackBranch = `agentdeck/task-${leaderTaskId}`
    return {
      status: 'fallback_dirty',
      targetBranch: tracker.baseBranch,
      fallbackBranch,
      message: `单 #${seq} 已降级保存在集成分支 ${fallbackBranch}，待主工作区干净后合入 ${tracker.baseBranch}`
    }
  }

  const branchProbe = await probeCurrentBranch(leader.workdir)
  if (!isActive()) return { status: 'failed', message: '领队运行已失效，跳过合并' }
  if (!branchProbe.ok || !branchProbe.branch) {
    return { status: 'no_changes', message: '领队工作目录非 Git 分支，跳过自动合入' }
  }
  const baseBranch = tracker.baseBranch || branchProbe.branch
  if (!tracker.baseBranch) tracker.baseBranch = baseBranch
  if (!tracker.runBaseSha) {
    const initialHead = await branchHead(leader.workdir, baseBranch)
    if (initialHead) tracker.runBaseSha = initialHead
  }

  const ownBranch = resolveChildOwnBranch(child, leaderTaskId, child.workerIndex ?? seq)
  const subIntegrationCandidate = `agentdeck/task-${childId}`
  const subIntegration = (await branchExists(leader.workdir, subIntegrationCandidate)) ? subIntegrationCandidate : ''
  if (!isActive()) return { status: 'failed', message: '领队运行已失效，跳过合并' }

  const candidateBranches = [ownBranch, subIntegration].filter(Boolean)
  if (!candidateBranches.length) {
    tracker.mergedChildIds.add(childId)
    return { status: 'no_changes', targetBranch: baseBranch, message: `单 #${seq} 无独立工作分支改动` }
  }

  const capturedChild: TaskExpectation = expectedChild
    ? { ...childIdentityOf(child), ...expectedChild }
    : childIdentityOf(child)
  const latestLeader = store.get(leaderTaskId)
  if (!latestLeader || latestLeader.workdir !== lockedDir || !isActive()) return { status: 'failed', message: '领队运行已失效，跳过合并' }
  const leaderClaimExpected: TaskExpectation = {
    ...expectedLeader,
    workdir: latestLeader.workdir,
    workVersion: latestLeader.workVersion
  }
  const operation = store.claimGitOperation([
    { id: leaderTaskId, expected: leaderClaimExpected },
    { id: childId, expected: capturedChild }
  ])
  if (!operation) {
    const msg = `单 #${seq} 合并暂缓：工作区正被其他 Git 操作占用或任务状态已变化`
    note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
    return { status: 'failed', targetBranch: baseBranch, sourceBranch: ownBranch || subIntegration, message: msg }
  }

  const integrationBranch = `agentdeck/task-${leaderTaskId}`
  const childOpExpected: TaskExpectation = { ...capturedChild, gitOperationToken: operation.token }
  const leaderOpExpected: TaskExpectation = { ...leaderClaimExpected, gitOperationToken: operation.token }

  try {
    const earlyPooled = !!child.workdir && worktreeInPool(leader.workdir, child.workdir)
    const terminalReclaimed = !!child.workdir && !fs.existsSync(child.workdir) && child.worktree?.cleanupStatus === 'removed'

    // 兜底落盘：正常子单在终态已经 commitAll，此处仅对仍归属本单的 worktree 做一次保险校验
    const treeStillOurs = !earlyPooled && !terminalReclaimed
      && !!child.workdir && (await worktreeOwnerTaskId(child.workdir)) === child.id
    if (ownBranch && treeStillOurs) {
      const landed = await commitAllDetailed(child.workdir, `agentdeck: ${child.title}`)
      if (!isActive()) return { status: 'failed', message: '领队运行已失效，合并已取消' }
      if (landed.failed) {
        const msg = `单 #${seq} 的 worktree 改动落盘失败：${landed.reason}（未合入 ${baseBranch}，现场保留）`
        tracker.errors.push(msg)
        if (ownBranch) tracker.pendingBranches.add(ownBranch)
        if (child.worktree) {
          store.updateIf(childId, childOpExpected, {
            worktree: { ...child.worktree, cleanupStatus: 'retained', cleanupReason: `合入前落盘失败：${landed.reason}` }
          })
        }
        note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
        return { status: 'failed', targetBranch: baseBranch, sourceBranch: ownBranch, message: msg }
      }
    }

    let advanced = false
    let lastHeadSha = await branchHead(leader.workdir, baseBranch)
    const mergedBranches: string[] = []
    let fallbackDirtyTriggered = false
    let conflictOutcome: ReviewMergeOutcome | null = null
    let failedOutcome: ReviewMergeOutcome | null = null

    for (const branch of candidateBranches) {
      if (!(await branchExists(leader.workdir, branch))) continue
      if (trigger === 'loop_end') {
        const prevConflict = tracker.conflictHeads.get(branch)
        if (prevConflict) {
          const [curTarget, curSource] = await Promise.all([
            branchHead(leader.workdir, baseBranch),
            branchHead(leader.workdir, branch)
          ])
          if (curTarget === prevConflict.targetHead && curSource === prevConflict.sourceHead) {
            conflictOutcome = {
              status: 'fallback_conflict',
              targetBranch: baseBranch,
              sourceBranch: branch,
              ...(tracker.conflictByBranch.get(branch)?.length ? { conflictFiles: tracker.conflictByBranch.get(branch) } : {}),
              message: `单 #${seq} 分支 ${branch} 与 ${baseBranch} 仍存在未解决冲突（分支已保留）`
            }
            break
          }
        }
      }
      const res = await mergeBranchIntoWorkdir(leader.workdir, branch, {
        expectedBranch: baseBranch,
        message: `merge ${branch} into ${baseBranch} (${trigger === 'review_pass' ? `review pass #${seq}` : `finalize #${seq}`})`
      })
      if (!isActive()) return { status: 'failed', message: '领队运行已失效，合并中断' }

      if (res.ok) {
        if (res.advanced) advanced = true
        if (res.headSha) lastHeadSha = res.headSha
        mergedBranches.push(branch)
        tracker.pendingBranches.delete(branch)
        tracker.conflictByBranch.delete(branch)
        tracker.conflictHeads.delete(branch)
        continue
      }

      if (res.dirty) {
        // 主工作区有未提交改动：绝不强行覆写，fail-closed 降级合入隔离集成分支（对象库零检出）
        const fb = await mergeBranchInto(leader.workdir, integrationBranch, branch)
        if (!isActive()) return { status: 'failed', message: '领队运行已失效，降级合入中断' }
        if (fb.ok) {
          fallbackDirtyTriggered = true
          tracker.fallbackDirtyChildIds.add(childId)
          tracker.pendingBranches.add(integrationBranch)
          tracker.pendingBranches.delete(branch)
          tracker.conflictByBranch.delete(branch)
          tracker.conflictHeads.delete(branch)
          mergedBranches.push(branch)
          note(
            leaderTaskId,
            `⚠ 主工作区（${baseBranch}）有未提交改动，单 #${seq} 已安全降级合入集成分支 ${integrationBranch}（提交或清理主工作区后可一键合并到 ${baseBranch}）`,
            expectedLeader
          )
          continue
        }
        // 降级到集成分支本身也冲突或失败 → 保留原分支绝不丢提交
        tracker.pendingBranches.add(branch)
        if (fb.conflict) {
          tracker.conflictByBranch.set(branch, [])
          const [curTarget, curSource] = await Promise.all([
            branchHead(leader.workdir, baseBranch),
            branchHead(leader.workdir, branch)
          ])
          if (curTarget && curSource) tracker.conflictHeads.set(branch, { targetHead: curTarget, sourceHead: curSource })
          conflictOutcome = {
            status: 'fallback_conflict',
            targetBranch: baseBranch,
            sourceBranch: branch,
            message: `主工作区（${baseBranch}）脏且降级合入 ${integrationBranch} 冲突：${fb.message}（分支 ${branch} 已保留）`
          }
          note(leaderTaskId, `⚠ ${conflictOutcome.message}`, expectedLeader)
        } else {
          const msg = `主工作区（${baseBranch}）脏且降级合入失败：${fb.message}（分支 ${branch} 已保留）`
          tracker.errors.push(msg)
          failedOutcome = { status: 'failed', targetBranch: baseBranch, sourceBranch: branch, message: msg }
          note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
        }
        break
      }

      if (res.conflict) {
        tracker.pendingBranches.add(branch)
        tracker.conflictByBranch.set(branch, res.conflictFiles ?? [])
        const [curTarget, curSource] = await Promise.all([
          branchHead(leader.workdir, baseBranch),
          branchHead(leader.workdir, branch)
        ])
        if (curTarget && curSource) tracker.conflictHeads.set(branch, { targetHead: curTarget, sourceHead: curSource })
        if (child.worktree && !earlyPooled && !terminalReclaimed) {
          store.updateIf(childId, childOpExpected, {
            worktree: { ...child.worktree, cleanupStatus: 'retained', cleanupReason: res.message }
          })
        }
        const filesLabel = res.conflictFiles?.length ? `（冲突文件：${res.conflictFiles.join('、')}）` : ''
        const msg = `单 #${seq} 合入 ${baseBranch} 发生冲突${filesLabel}，已中止合并保持 ${baseBranch} 干净；分支 ${branch} 已保留`
        note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
        conflictOutcome = {
          status: 'fallback_conflict',
          targetBranch: baseBranch,
          sourceBranch: branch,
          ...(res.conflictFiles?.length ? { conflictFiles: res.conflictFiles } : {}),
          message: msg
        }
        break
      }

      // 其他失败（例如用户中途切走了分支）→ 尝试降级保存到集成分支，否则保留原分支
      const fb = await mergeBranchInto(leader.workdir, integrationBranch, branch)
      if (!isActive()) return { status: 'failed', message: '领队运行已失效' }
      if (fb.ok) {
        tracker.fallbackDirtyChildIds.add(childId)
        tracker.pendingBranches.add(integrationBranch)
        mergedBranches.push(branch)
        const msg = `单 #${seq} 无法直接合入 ${baseBranch}（${res.message}），已安全降级保存到集成分支 ${integrationBranch}`
        note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
        fallbackDirtyTriggered = true
        continue
      }
      tracker.pendingBranches.add(branch)
      const msg = `单 #${seq} 合入 ${baseBranch} 失败：${res.message}（分支 ${branch} 已保留）`
      tracker.errors.push(msg)
      note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
      failedOutcome = { status: 'failed', targetBranch: baseBranch, sourceBranch: branch, message: msg }
      break
    }

    const allBranchesHandled = !conflictOutcome && !failedOutcome

    // 全部源分支已安全落入目标分支或降级集成分支后，回收 worktree 并清理已合并的子单分支
    if (allBranchesHandled) {
      let treeTransferred = false
      let cleanupOk = true
      if (childOwnsItsWorktree(leader, child) && !earlyPooled && !terminalReclaimed) {
        const reclaimed = await reclaimWorktree(child.workdir, {
          repool: true,
          expectedOwnerTaskId: child.id,
          beforeReclaim: releaseWorktreeSessions ? (wd) => releaseWorktreeSessions(wd) : undefined,
          ...(child.worktree?.generationId ? { expectedGenerationId: child.worktree.generationId } : {})
        })
        if (!isActive()) return { status: 'failed', message: '领队运行已失效' }
        treeTransferred = !reclaimed.ok && reclaimed.status === 'retained' && (reclaimed.reason ?? '').includes('ownership changed')
        if (!treeTransferred && child.worktree) {
          store.updateIf(childId, childOpExpected, {
            worktree: {
              ...child.worktree,
              cleanupStatus: reclaimed.status,
              ...(reclaimed.reason ? { cleanupReason: reclaimed.reason } : {}),
              ...(reclaimed.ok ? { cleanedAt: Date.now() } : {}),
              ...(mergedBranches.length > 0 && !fallbackDirtyTriggered ? { mergedIntoBranch: baseBranch, mergedAt: Date.now() } : {})
            }
          })
          if (!reclaimed.ok && (reclaimed.status === 'failed' || reclaimed.residue?.length)) cleanupOk = false
        }
      } else if (child.worktree && mergedBranches.length > 0 && !fallbackDirtyTriggered) {
        store.updateIf(childId, childOpExpected, {
          worktree: {
            ...child.worktree,
            mergedIntoBranch: baseBranch,
            mergedAt: Date.now()
          }
        })
      }

      if (cleanupOk) {
        for (const mergedBr of mergedBranches) {
          if (mergedBr === baseBranch || mergedBr === integrationBranch) continue
          const deleted = await deleteBranch(leader.workdir, mergedBr)
          if (!deleted && child.worktree && !earlyPooled && !terminalReclaimed && !treeTransferred) {
            await markWorktreeCleanup(child.workdir, 'retained', `branch ${mergedBr} could not be deleted`)
          }
        }
      }

      if (!fallbackDirtyTriggered) {
        tracker.mergedChildIds.add(childId)
        if (advanced) tracker.advancedChildIds.add(childId)
        if (advanced) {
          note(
            leaderTaskId,
            `✅ 单 #${seq} ${trigger === 'review_pass' ? '审核通过并已即时合入' : '收尾兜底合入'} ${baseBranch}（${lastHeadSha.slice(0, 7)}）`,
            expectedLeader
          )
        }
      }
    }

    // 实时刷新领队 integration 元数据，UI 横幅与上下文立即可见
    const liveIntegration = buildAutoMergeIntegrationInfo(tracker)
    if (liveIntegration) {
      store.updateIf(leaderTaskId, leaderOpExpected, { integration: liveIntegration })
      pushTask(leaderTaskId)
    }

    if (conflictOutcome) return conflictOutcome
    if (failedOutcome) return failedOutcome
    if (fallbackDirtyTriggered) {
      return {
        status: 'fallback_dirty',
        targetBranch: baseBranch,
        fallbackBranch: integrationBranch,
        message: `主工作区（${baseBranch}）存在未提交改动，单 #${seq} 已安全降级合入集成分支 ${integrationBranch}（未改动主工作区）`
      }
    }
    if (!advanced) {
      return {
        status: 'already_merged',
        targetBranch: baseBranch,
        ...(lastHeadSha ? { headSha: lastHeadSha } : {}),
        message: `单 #${seq} 的改动已在 ${baseBranch} 中（无新增提交）`
      }
    }
    return {
      status: 'merged',
      targetBranch: baseBranch,
      ...(lastHeadSha ? { headSha: lastHeadSha } : {}),
      message: `单 #${seq} 已成功合入 ${baseBranch}（${lastHeadSha.slice(0, 7)}），当前工作区已包含该子单改动`
    }
  } finally {
    store.releaseGitOperation(operation)
  }
}

/** 委派循环收尾时重试把降级留在集成分支 agentdeck/task-<id> 的改动合回主分支（若主工作区此时已干净） */
export async function retryPendingIntegrationBranchToBase(
  ports: AutoMergeHostPorts,
  tracker: RunBaseMergeTracker,
  input: {
    leaderTaskId: string
    expectedLeader: TaskExpectation
    isActive: () => boolean
  }
): Promise<boolean> {
  return tracker.enqueue(async () => {
    const { store, note } = ports
    const { leaderTaskId, expectedLeader, isActive } = input
    const integrationBranch = `agentdeck/task-${leaderTaskId}`
    if (!tracker.pendingBranches.has(integrationBranch) || !tracker.baseBranch) return false
    if (!isActive()) return false
    const leader = store.get(leaderTaskId)
    if (!leader?.workdir) return false
    return withRepoWriteLock(leader.workdir, async () => {
      if (!isActive() || store.get(leaderTaskId)?.workdir !== leader.workdir) return false
      if (!(await branchExists(leader.workdir, integrationBranch))) {
        tracker.pendingBranches.delete(integrationBranch)
        return false
      }
      const leaderClaimExpected: TaskExpectation = {
        ...expectedLeader,
        workdir: leader.workdir,
        workVersion: leader.workVersion
      }
      const operation = store.claimGitOperation([{ id: leaderTaskId, expected: leaderClaimExpected }])
      if (!operation) return false
      try {
        const res = await mergeBranchIntoWorkdir(leader.workdir, integrationBranch, {
          expectedBranch: tracker.baseBranch,
          message: `merge ${integrationBranch} into ${tracker.baseBranch} (finalize retry)`
        })
        if (!res.ok) return false
        tracker.pendingBranches.delete(integrationBranch)
        for (const cid of tracker.fallbackDirtyChildIds) {
          tracker.mergedChildIds.add(cid)
          tracker.advancedChildIds.add(cid)
        }
        tracker.fallbackDirtyChildIds.clear()
        await deleteBranch(leader.workdir, integrationBranch)
        note(leaderTaskId, `✅ 主工作区已干净，降级集成分支 ${integrationBranch} 已收尾合入 ${tracker.baseBranch}`, expectedLeader)
        return true
      } finally {
        store.releaseGitOperation(operation)
      }
    })
  })
}

/** UI「一键重试合并到当前分支」IPC（tasks:merge-to-base）的唯一实现：
 *  将任务尚未合入的集成分支或冲突保留子单分支合入主仓库当前检出分支（如 main）。 */
export async function mergeTaskIntegrationToBase(
  ports: AutoMergeHostPorts,
  taskId: string,
  options: TaskMergeToBaseOptions = {}
): Promise<TaskMergeToBaseExtendedResult> {
  const task = ports.store.get(taskId)
  if (!task) return { ok: false, error: '任务不存在' }
  const candidateDir = task.worktree?.repoDir || task.workdir
  if (!candidateDir) return { ok: false, error: '任务没有绑定 Git 仓库工作目录' }
  const repoDir = await resolveRepositoryRoot(candidateDir)
  if (!repoDir || !fs.existsSync(repoDir)) return { ok: false, error: '无法定位主仓库目录' }
  return withRepoWriteLock(repoDir, async () => {
    const result = await mergeTaskIntegrationToBaseLocked(ports, taskId, repoDir, options)
    if (result.keptConflictForAgent && options.strategy === 'keep-conflict-for-agent') {
      await options.onKeptConflict?.(result)
    }
    return result
  })
}

async function mergeTaskIntegrationToBaseLocked(
  ports: AutoMergeHostPorts,
  taskId: string,
  lockedRepoDir: string,
  options: TaskMergeToBaseOptions
): Promise<TaskMergeToBaseExtendedResult> {
  const { store, pushTask, note, releaseWorktreeSessions } = ports
  const task = store.get(taskId)
  if (!task) return { ok: false, error: '任务不存在' }
  if (task.status === 'running' || task.status === 'queued') {
    return { ok: false, error: '任务仍在执行或排队中，请等待结束后再合并' }
  }
  if (task.gitOperation) {
    return { ok: false, error: '当前有其他 Git 操作正在进行，请稍后重试' }
  }
  const integration = task.integration
  if (!integration) return { ok: false, stale: options.expectedSourceSha !== undefined, error: '该任务没有可合并的集成分支记录' }
  if (integration.mode === 'dismissed') {
    return { ok: false, error: '该任务的集成分支已标记为弃用 / 已人工同步，无需再次合入' }
  }
  if ((options.expectedSourceBranch !== undefined || options.expectedTargetBranch !== undefined)
    && (!options.expectedSourceSha || !options.expectedTargetSha)) {
    return { ok: false, stale: true, error: '审查合入需要源和目标的完整提交，请刷新后重试' }
  }

  const candidateDir = task.worktree?.repoDir || task.workdir
  if (!candidateDir) return { ok: false, error: '任务没有绑定 Git 仓库工作目录' }
  const repoDir = (await resolveRepositoryRoot(candidateDir)) ?? candidateDir
  if (!repoDir || !fs.existsSync(repoDir)) return { ok: false, error: '无法定位主仓库目录' }
  if (!sameWorktreePath(repoDir, lockedRepoDir)) return { ok: false, error: '任务仓库已变化，请刷新后重试' }

  const rawSources = integration.pendingBranches?.length
    ? [...integration.pendingBranches]
    : (integration.branch && isIntegrationBranch(integration.branch) ? [integration.branch] : [])
  let sourceBranches: string[] = []
  for (const b of rawSources) {
    if (b && !sourceBranches.includes(b) && (await branchExists(repoDir, b))) {
      sourceBranches.push(b)
    }
  }
  if (!sourceBranches.length) {
    return { ok: false, error: '没有找到可合并的待合入分支（可能已合并或分支已删除）', ...(options.expectedSourceSha !== undefined ? { stale: true } : {}) }
  }
  let deferredSources: string[] = []
  if (options.expectedSourceSha !== undefined) {
    const matches: string[] = []
    for (const source of sourceBranches) {
      if (options.expectedSourceBranch !== undefined && source !== options.expectedSourceBranch) continue
      if (await branchHead(repoDir, `refs/heads/${source}`) === options.expectedSourceSha) matches.push(source)
    }
    if (!matches.length) return { ok: false, stale: true, error: '审查的源分支已变化，请刷新后重试' }
    if (matches.length > 1) return { ok: false, stale: true, error: '多个待合入分支指向同一提交，无法确定审查的分支' }
    deferredSources = sourceBranches.filter((source) => source !== matches[0])
    sourceBranches = matches
  } else if (options.expectedTargetSha !== undefined && sourceBranches.length > 1) {
    return { ok: false, error: '多个待合入分支需要分别指定审查的源提交' }
  }

  const branchProbe = await probeCurrentBranch(repoDir)
  if ((options.expectedTargetBranch !== undefined && (!branchProbe.ok || branchProbe.branch !== options.expectedTargetBranch))
    || (options.expectedTargetSha !== undefined && (!branchProbe.ok || !branchProbe.branch || branchProbe.branch === 'HEAD'
      || await branchHead(repoDir, `refs/heads/${branchProbe.branch}`) !== options.expectedTargetSha))) {
    return { ok: false, stale: true, error: '审查的目标分支已变化，请刷新后重试' }
  }
  if (!branchProbe.ok || !branchProbe.branch || branchProbe.branch === 'HEAD') {
    return { ok: false, error: branchProbe.ok ? '主仓库当前处于 detached HEAD 状态，请先切换到目标分支（如 main）再合并' : `无法读取主仓库当前分支：${branchProbe.reason}` }
  }
  const targetBranch = branchProbe.branch
  if (isIntegrationBranch(targetBranch)) {
    return { ok: false, error: `主仓库当前检出的是集成分支 ${targetBranch}，请先切换回目标分支（如 main）再合并` }
  }

  const expected: TaskExpectation = {
    status: task.status,
    runId: task.runId,
    executionOwner: task.executionOwner,
    attempt: task.attempt,
    startedAt: task.startedAt,
    phaseIndex: task.phaseIndex,
    workdir: task.workdir,
    workVersion: task.workVersion
  }
  const integrationBefore = JSON.stringify(integration)
  const worktreeBefore = JSON.stringify(task.worktree)
  await options.beforeMerge?.()
  const currentTask = store.get(taskId)
  if (!currentTask || JSON.stringify(currentTask.integration) !== integrationBefore
    || JSON.stringify(currentTask.worktree) !== worktreeBefore) {
    return { ok: false, stale: options.expectedSourceSha !== undefined, error: '任务集成信息或仓库已变化，请刷新后重试' }
  }
  const operation = store.claimGitOperation([{ id: taskId, expected }])
  if (!operation) return { ok: false, error: '任务状态已变化或正被其他 Git 操作占用，请重试' }

  const opExpected: TaskExpectation = { ...expected, gitOperationToken: operation.token }
  const succeeded: string[] = []
  const remaining: string[] = []
  let mergedCount = 0
  let failDirty = false
  let failConflict = false
  let failConflictFiles: string[] | undefined
  let failStale = false
  let failAbortFailed = false
  let failKeptConflict = false
  let failError = ''
  let finalHead = ''
  let integratedTreeToReset: { path: string; generationId?: string } | null = null

  try {
    const headBefore = await branchHead(repoDir, targetBranch)
    const deleteSourceBranch = async (src: string): Promise<void> => {
      if (options.expectedSourceSha !== undefined) {
        const outcome = await deleteBranchIfAt(repoDir, src, options.expectedSourceSha)
        if (outcome === 'moved' && !deferredSources.includes(src)) deferredSources.push(src)
      } else {
        await deleteBranch(repoDir, src)
      }
    }
    for (let i = 0; i < sourceBranches.length; i++) {
      const src = sourceBranches[i]
      const res = await mergeBranchIntoWorkdir(repoDir, src, {
        expectedBranch: targetBranch,
        expectedSourceSha: options.expectedSourceSha,
        expectedTargetSha: options.expectedTargetSha,
        keepConflict: options.strategy === 'keep-conflict-for-agent',
        message: `merge ${src} into ${targetBranch} (manual retry)`
      })
      if (res.ok) {
        succeeded.push(src)
        if (res.advanced) mergedCount++
        if (options.expectedSourceSha !== undefined) {
          const currentSource = await branchHead(repoDir, `refs/heads/${src}`)
          if (currentSource && currentSource !== options.expectedSourceSha) {
            deferredSources.push(src)
            continue
          }
        }
        // 若该集成分支正被任务的托管集成 worktree 检出，先释放并回收托管目录再删分支
        if (
          task.worktree?.branch === src
          && task.worktree.path
          && !sameWorktreePath(task.worktree.path, repoDir)
        ) {
          const reclaimed = await reclaimWorktree(task.worktree.path, {
            repool: true,
            expectedOwnerTaskId: task.worktree.ownerTaskId || task.id,
            beforeReclaim: releaseWorktreeSessions ? (wd) => releaseWorktreeSessions(wd) : undefined,
            ...(task.worktree.generationId ? { expectedGenerationId: task.worktree.generationId } : {})
          })
          if (reclaimed.ok) {
            integratedTreeToReset = { path: task.worktree.path, generationId: task.worktree.generationId }
            await deleteSourceBranch(src)
          }
        } else {
          // 若 src 是冲突保留的子单工作分支且其 worktree 尚未归池/回收，先回收目录再删分支（避免 git 拒绝删检出中的分支）
          const ownerChild = store.list().find((c) => c.parentTaskId === taskId && c.worktree?.branch === src)
          if (
            ownerChild?.worktree?.path
            && !sameWorktreePath(ownerChild.worktree.path, repoDir)
            && !worktreeInPool(repoDir, ownerChild.worktree.path)
            && fs.existsSync(ownerChild.worktree.path)
          ) {
            await reclaimWorktree(ownerChild.worktree.path, {
              repool: true,
              expectedOwnerTaskId: ownerChild.worktree.ownerTaskId || ownerChild.id,
              beforeReclaim: releaseWorktreeSessions ? (wd) => releaseWorktreeSessions(wd) : undefined,
              ...(ownerChild.worktree.generationId ? { expectedGenerationId: ownerChild.worktree.generationId } : {})
            }).catch(() => {})
          }
          await deleteSourceBranch(src)
          if (ownerChild?.worktree && !deferredSources.includes(src)) {
            store.updateIf(ownerChild.id, childIdentityOf(ownerChild), {
              worktree: { ...ownerChild.worktree, mergedIntoBranch: targetBranch, mergedAt: Date.now() }
            })
          }
        }
      } else {
        failDirty = res.dirty
        failConflict = res.conflict
        failConflictFiles = res.conflictFiles
        failStale = res.stale === true
        failAbortFailed = res.abortFailed === true
        failKeptConflict = res.keptConflict === true
        failError = res.message
        remaining.push(...sourceBranches.slice(i), ...deferredSources)
        break
      }
    }

    if (remaining.length > 0) {
      if (failStale && !succeeded.length) {
        return { ok: false, stale: true, targetBranch, error: failError }
      }
      const mode: IntegrationInfo['mode'] = failConflict ? 'fallback_conflict' : failDirty ? 'fallback_dirty' : 'failed'
      const partialNote = succeeded.length > 0 ? `已合入 ${succeeded.join('、')} 到 ${targetBranch}；` : ''
      const noteText = `${partialNote}合并到 ${targetBranch} 失败：${failError}（剩余分支 ${remaining.join('、')} 已保留）`
      store.updateIf(taskId, opExpected, {
        integration: {
          branch: remaining[0],
          targetBranch,
          mode,
          pendingBranches: remaining,
          ...(task.runId ? { runId: task.runId } : {}),
          note: noteText
        }
      })
      note(taskId, `⚠ 手动合并到 ${targetBranch} 失败：${failError}`)
      pushTask(taskId)
      return {
        ok: false,
        mergedCount,
        targetBranch,
        sourceBranches: succeeded,
        dirty: failDirty,
        conflict: failConflict,
        ...(failConflictFiles?.length ? { conflictFiles: failConflictFiles } : {}),
        ...(failStale ? { stale: true } : {}),
        ...(failAbortFailed ? { abortFailed: true } : {}),
        ...(failKeptConflict ? { keptConflictForAgent: true } : {}),
        error: failError,
        note: noteText
      }
    }

    const headAfter = await branchHead(repoDir, targetBranch)
    finalHead = headAfter
    let diffPatch: Partial<Task> = {}
    if (headBefore && headAfter && headBefore !== headAfter) {
      const sum = await branchDiffSummary(repoDir, headBefore, targetBranch)
      diffPatch = {
        ...(sum.diff ? { gitDiff: sum.diff } : {}),
        ...(sum.stat ? { gitStat: sum.stat } : {}),
        gitSnapshot: {
          ...sum.snapshot,
          runId: task.runId,
          phaseIndex: task.phaseIndex,
          startedAt: task.startedAt
        }
      }
    }
    const doneNote = `已合入当前分支 ${targetBranch}（合并来源：${succeeded.join('、')}）${deferredSources.length ? `；待合入分支已保留：${deferredSources.join('、')}` : ''}`
    store.updateIf(taskId, opExpected, {
      ...diffPatch,
      integration: deferredSources.length ? {
        ...integration,
        branch: deferredSources[0],
        targetBranch,
        pendingBranches: deferredSources,
        note: doneNote
      } : {
        branch: targetBranch,
        targetBranch,
        mode: 'merged_to_base',
        ...(task.runId ? { runId: task.runId } : {}),
        note: doneNote
      }
    })
    note(taskId, `✅ ${doneNote}`)
  } finally {
    store.releaseGitOperation(operation)
  }

  // M1 两步：释放 gitOperation 后再把曾经指向托管集成 worktree 的 task.workdir 切回主仓库根
  if (integratedTreeToReset) {
    store.updateIf(taskId, { status: task.status, runId: task.runId, executionOwner: task.executionOwner }, {
      workdir: repoDir,
      worktree: undefined
    })
  }
  pushTask(taskId)

  return {
    ok: true,
    mergedCount,
    targetBranch,
    sourceBranches: succeeded,
    ...(finalHead ? { headSha: finalHead } : {}),
    note: `已合入当前分支 ${targetBranch}（合并来源：${succeeded.join('、')}）${deferredSources.length ? `；待合入分支已保留：${deferredSources.join('、')}` : ''}`
  }
}
