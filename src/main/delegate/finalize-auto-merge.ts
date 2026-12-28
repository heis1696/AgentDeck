// 收尾集成之一：自动合入当前分支。
import type { IntegrationInfo, Task } from '../../shared/types'
import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import {
  RunBaseMergeTracker,
  buildAutoMergeIntegrationInfo,
  carryPendingIntegration,
  mergeChildToBase,
  retryPendingIntegrationBranchToBase
} from '../auto-merge'
import { branchExists, branchDiffSummary, isIntegrationBranch, snapshotGitAfter } from '../git'
import type { DelegationSessionRuntime } from './runtime'

/** 返回 null 表示运行已失效，调用方应按放弃处理。 */
export async function autoMergeOnFinalize(rt: DelegationSessionRuntime, mergeTracker: RunBaseMergeTracker): Promise<{
  integrationRecord: IntegrationInfo | undefined
  gitDiff: string
  gitStat: string
  gitSnapshot: Task['gitSnapshot']
} | null> {
  const { taskId, expected, ctx, runId, task, baseBranch, state, active, note } = rt
  const { store, runner, pushTask } = ctx
  const { allChildren, reportedChildren, deliveredChildExpectations, reviewVerdicts } = state
  let integrationRecord: IntegrationInfo | undefined
  let gitDiff = ''
  let gitStat = ''
  let gitSnapshot: Task['gitSnapshot']
  const autoMergePorts = {
    store,
    pushTask,
    note: (_id: string, text: string) => note(text),
    releaseWorktreeSessions: runner.releaseWorktreeSessions ? (workdir: string) => runner.releaseWorktreeSessions(workdir) : undefined,
    ...(ctx.recordIntegrationBarrier ? {
      recordIntegrationBarrier: ({ leaderTaskId, child, childRunId }: { leaderTaskId: string; child: Task; childRunId?: string }) => {
        ctx.recordIntegrationBarrier?.(child, childRunId, leaderTaskId)
      }
    } : {})
  }
  let idx = 0
  let skippedFailCount = 0
  let skippedFailedCount = 0
  const heldBranches: NonNullable<IntegrationInfo['heldBranches']> = []
  for (const cid of new Set(allChildren)) {
    idx++
    // P-2 R6-5：observe 模式收编的跨跨度交付绝不进入收尾自动直合候选
    if (state.observeOnlyChildIds.has(cid)) continue
    const c = reportedChildren.get(cid) ?? store.get(cid)
    if (!c || !c.workdir) continue
    const childOwner = effectiveDelegateOwner(c)
    if (runId && childOwner && childOwner !== runId) continue
    if (mergeTracker.mergedChildIds.has(cid) || mergeTracker.aggregatedChildIds.has(cid)) continue
    if (c.status === 'cancelled') continue
    const priorVerdict = reviewVerdicts.get(cid)
    if (priorVerdict?.verdict === 'fail') {
      skippedFailCount++
      if (c.worktree?.branch) heldBranches.push({ branch: c.worktree.branch, reason: 'rejected', taskId: cid })
      note(`单 #${idx} 审核为 fail（废弃单）不并入当前分支 ${baseBranch}：工作分支 ${c.worktree?.branch || '（无元数据）'} 保留待查`)
      continue
    }
    if (c.status !== 'done') {
      skippedFailedCount++
      if (c.worktree?.branch) heldBranches.push({ branch: c.worktree.branch, reason: 'failed', taskId: cid })
      note(`单 #${idx} 状态为 ${c.status}，不自动合入当前分支 ${baseBranch}：工作分支 ${c.worktree?.branch || '（无元数据）'} 保留待查`)
      continue
    }
    ctx.onRuntimePhase?.('integrating_git', `合入单 #${idx} 到目标分支 ${baseBranch}`)
    // H1b：收尾兜底自动合入必须与实际送达的子单版本一致，绝不合入未送达或发中换代的新版子单
    const deliveredExpected = deliveredChildExpectations.get(cid)
    if (!deliveredExpected || !store.matches(cid, deliveredExpected)) {
      note(`单 #${idx} 已进入新运行或尚未确认送达，跳过收尾自动合入当前分支 ${baseBranch}`)
      continue
    }
    await mergeChildToBase(autoMergePorts, mergeTracker, {
      leaderTaskId: taskId,
      childId: cid,
      seq: idx,
      expectedLeader: expected,
      expectedChild: deliveredExpected,
      trigger: 'loop_end',
      isActive: active
    })
    if (!active()) return null
  }
  // 若此前有子单因主工作区脏降级进集成分支，收尾时再检测一次：若主工作区已干净则自动合回
  if (mergeTracker.pendingBranches.has(`agentdeck/task-${taskId}`)) {
    await retryPendingIntegrationBranchToBase(autoMergePorts, mergeTracker, {
      leaderTaskId: taskId,
      expectedLeader: expected,
      isActive: active
    })
    if (!active()) return null
  }
  const replayedFiles = [...reportedChildren.values()]
    .reduce((total, child) => total + (child.worktree?.replay?.files ?? 0), 0)
  integrationRecord = buildAutoMergeIntegrationInfo(mergeTracker, { skippedFailCount, skippedFailedCount, replayedFiles })
  const fallbackIntegBranch = `agentdeck/task-${taskId}`
  if (mergeTracker.advancedChildIds.size > 0 && mergeTracker.runBaseSha) {
    const sum = await branchDiffSummary(task.workdir, mergeTracker.runBaseSha, mergeTracker.deliverySha || baseBranch)
    if (!active()) return null
    gitDiff = sum.diff
    gitStat = sum.stat
    gitSnapshot = sum.snapshot
  } else if (mergeTracker.pendingBranches.has(fallbackIntegBranch) && (await branchExists(task.workdir, fallbackIntegBranch))) {
    const sum = await branchDiffSummary(task.workdir, baseBranch, fallbackIntegBranch)
    if (!active()) return null
    gitDiff = sum.diff
    gitStat = sum.stat
    gitSnapshot = sum.snapshot
  } else {
    const dirty = await snapshotGitAfter(task.workdir)
    if (!active()) return null
    if (dirty.diff.trim() || dirty.stat.trim()) {
      gitDiff = dirty.diff || ''
      gitStat = dirty.stat || ''
      gitSnapshot = dirty.snapshot
    }
    if (!integrationRecord) {
      const existingPending = (task.integration?.pendingBranches ?? []).filter(Boolean)
      const existingFallbackMode = task.integration?.mode === 'fallback_dirty'
        || task.integration?.mode === 'fallback_conflict'
        || task.integration?.mode === 'failed'
      if (existingPending.length > 0 && existingFallbackMode && task.integration) {
        // 保留既有未处置的降级待合入列表，避免本轮无改动覆盖丢失其他待处理分支
        integrationRecord = { ...task.integration }
      } else {
        const isInteg = isIntegrationBranch(baseBranch)
        const preservedTarget = isInteg && task.integration?.targetBranch && !isIntegrationBranch(task.integration.targetBranch)
          ? task.integration.targetBranch
          : baseBranch
        integrationRecord = {
          branch: baseBranch,
          targetBranch: preservedTarget,
          mode: isInteg ? 'integration_branch' : 'merged_to_base',
          ...(runId ? { runId } : {}),
          note: skippedFailCount || skippedFailedCount ? `无合格子任务改动需合入 ${baseBranch}${skippedFailCount ? `（${skippedFailCount} 个 fail 废弃单未合入）` : ''}${skippedFailedCount ? `（${skippedFailedCount} 个失败子单未合入）` : ''}` : '子任务无独立分支改动；领队若自己改了文件，改动保留在主目录工作区（未提交）'
        }
      }
    }
  }
  // 上一轮仍未处置的来源与本轮退回、失败的单一并留在记录里
  if (integrationRecord && heldBranches.length) integrationRecord = { ...integrationRecord, heldBranches }
  integrationRecord = carryPendingIntegration(store.get(taskId)?.integration, integrationRecord, mergeTracker)
  return { integrationRecord, gitDiff, gitStat, gitSnapshot }
}
