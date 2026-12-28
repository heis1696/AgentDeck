// 首回合启动与追问共用的集成基线核验/按需物化。
import fs from 'node:fs'
import type { Task, TaskEvent } from '../../shared/types'
import type { RunClaim } from '../execution/identity'
import { runCondition, runIdentity } from '../execution/identity'
import type { MonitorManager } from '../execution/monitor'
import type { WorktreeBuildMonitorEventMeta } from '../execution/worktree-build-monitor'
import { createWorktreeAtBranch, getResumableIntegrationBranch, isBranchCheckedOut, isIntegrationBranch, probeBranchExists, probeCurrentBranch, reclaimWorktree, resolveRepositoryRoot, sameWorktreePath, verifyManagedIntegrationWorktreeSync } from '../git'
import { isOfficeTask } from '../agent-sessions'
import type { TaskExpectation, TaskStore } from '../store'
import { reclaimWithAudit } from '../worktree-return'

export interface IntegrationBaselinePorts {
  readonly store: Pick<TaskStore, 'get' | 'updateIf'>
  readonly monitorManager: MonitorManager
  isCurrentRun(claim: RunClaim | undefined): boolean
  pushTask(taskId: string): void
  note(taskId: string, text: string, expected?: TaskExpectation): void
  emitHostMonitorEvent(taskId: string, event: Omit<TaskEvent, 'seq'>, expected?: TaskExpectation): void
}

export type IntegrationBaselineResult =
  | { ok: true; task: Task; materialized: boolean }
  | { ok: false; error: string; staleRun?: boolean }

/** 首回合启动与追问共用的集成基线核验/按需物化守卫：
 *  1. 若任务仍挂着已归池/被复用/丢失的托管集成 worktree，先安全回退到 repoDir 并摘除陈旧引用；
 *  2. 若存在活跃的独立集成分支（含接力继承与大仓延迟检出），区分「当前目录已检出目标分支」「可安全物化」「被占用或无法核验」；
 *     最后一种 fail-closed 明确报错，阻止在错误基线（如 main）上静默继续执行。 */
export async function ensureTaskIntegrationBaseline(
  ports: IntegrationBaselinePorts,
  taskId: string,
  initialTask: Task,
  claim: RunClaim
): Promise<IntegrationBaselineResult> {
  let activeTask = initialTask
  let materialized = false

  if (
    activeTask.worktree
    && isIntegrationBranch(activeTask.worktree.branch)
    && sameWorktreePath(activeTask.workdir, activeTask.worktree.path)
    && activeTask.worktree.repoDir
    && !verifyManagedIntegrationWorktreeSync(activeTask.worktree)
  ) {
    const recovered = ports.store.updateIf(taskId, runCondition(claim), {
      workdir: activeTask.worktree.repoDir,
      worktree: undefined
    })
    if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
    if (recovered) {
      activeTask = recovered
      materialized = true
      ports.pushTask(taskId)
    }
  }

  const integrationBranch = getResumableIntegrationBranch(activeTask.integration)
  if (!integrationBranch || activeTask.council || isOfficeTask(activeTask)) {
    return { ok: true, task: activeTask, materialized }
  }

  const worktreeAligned = Boolean(
    activeTask.worktree
    && activeTask.worktree.branch === integrationBranch
    && fs.existsSync(activeTask.worktree.path)
    && sameWorktreePath(activeTask.workdir, activeTask.worktree.path)
  )
  if (worktreeAligned) {
    return { ok: true, task: activeTask, materialized }
  }

  if (activeTask.workdir && fs.existsSync(activeTask.workdir)) {
    const cur = await probeCurrentBranch(activeTask.workdir)
    if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
    if (cur.ok && cur.branch === integrationBranch) {
      return { ok: true, task: activeTask, materialized }
    }
  }

  const repoDir = activeTask.worktree?.repoDir || (await resolveRepositoryRoot(activeTask.workdir))
  if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
  if (!repoDir) {
    return { ok: false, error: `无法定位集成分支 ${integrationBranch} 所属仓库，已阻止在错误基线上执行` }
  }
  const branchProbe = await probeBranchExists(repoDir, integrationBranch)
  if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
  if (!branchProbe.ok) {
    return { ok: false, error: `无法核验集成分支 ${integrationBranch} 是否存在（${branchProbe.reason}），已阻止在错误基线上执行，请重试` }
  }
  if (!branchProbe.exists) {
    return { ok: true, task: activeTask, materialized }
  }
  if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }

  const checked = await isBranchCheckedOut(repoDir, integrationBranch)
  if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
  if (!checked.ok) {
    return { ok: false, error: `无法核验集成分支 ${integrationBranch} 的检出状态，已阻止在错误基线上执行，请重试` }
  }
  if (checked.checkedOut) {
    return { ok: false, error: `集成分支 ${integrationBranch} 正被其他工作树占用，已阻止在错误基线上执行；请先释放占用工作树后再重试` }
  }

  const wt = await createWorktreeAtBranch(repoDir, `task-${taskId}-integrated`, integrationBranch, taskId, {
    allowPoolReuse: true,
    monitor: {
      manager: ports.monitorManager,
      identity: { taskId, runId: claim.runId },
      targetId: `task-${taskId}-integrated`,
      targetLabel: `按需集成工作树 ${integrationBranch}`,
      isCallerActive: () => ports.isCurrentRun(claim),
      onMonitorEvent: (event, meta?: WorktreeBuildMonitorEventMeta) => {
        const isTerminalOrCleanup = meta?.phase === 'ended' || meta?.stage === 'cleanup-verification'
        ports.emitHostMonitorEvent(taskId, event, isTerminalOrCleanup ? runIdentity(claim) : runCondition(claim))
      }
    }
  })
  if (!wt) {
    if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
    return { ok: false, error: `无法按需检出集成分支 ${integrationBranch} 的工作树，已阻止在错误基线上执行` }
  }

  const auditIntegrationReclaim = async (cause: 'user-stop' | 'caller-inactive' | 'persist-failed', label: string) => {
    await reclaimWithAudit({
      path: wt.path,
      reclaim: () => reclaimWorktree(wt.path, { expectedOwnerTaskId: taskId, expectedGenerationId: wt.metadata.generationId }),
      audit: {
        manager: ports.monitorManager,
        onMonitorEvent: (event) => ports.emitHostMonitorEvent(taskId, event, runIdentity(claim)),
        sourceMonitorId: wt.monitorId,
        targetId: `task-${taskId}-integrated`,
        targetLabel: `按需集成工作树 ${integrationBranch}`,
        runId: claim.runId,
        cause
      },
      summary: (failure) => !failure
        ? `${label}，已核验归属并回收按需集成工作树（集成分支 ${integrationBranch} 保留），无残留`
        : `${label}，按需集成工作树回收存在残留（${failure}），现场保留`
    })
  }

  if (!ports.isCurrentRun(claim)) {
    const cause = ports.store.get(taskId)?.status === 'cancelled' ? 'user-stop' as const : 'caller-inactive' as const
    await auditIntegrationReclaim(cause, '按需检出集成工作树后回合已失效')
    return { ok: false, error: '回合已失效', staleRun: true }
  }

  const persisted = ports.store.updateIf(taskId, runCondition(claim), {
    workdir: wt.path,
    worktree: wt.metadata
  })
  if (!persisted) {
    await auditIntegrationReclaim('persist-failed', '按需检出集成工作树未落盘')
    return { ok: false, error: ports.isCurrentRun(claim) ? `按需检出集成分支 ${integrationBranch} 的工作树落盘失败` : '回合已失效', staleRun: !ports.isCurrentRun(claim) }
  }
  ports.pushTask(taskId)
  ports.note(taskId, `按需检出集成 worktree：领队工作区 → ${wt.path}（检出 ${integrationBranch}${wt.pooled ? '，复用池命中' : ''}）`, runCondition(claim))
  return { ok: true, task: persisted, materialized: true }
}
