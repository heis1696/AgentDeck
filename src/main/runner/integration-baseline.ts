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
import {
  checkRootCollabBaselineEligible,
  classifyTeamCollabRuntime,
  materializeTeamCollabBaseline,
  teamCollabBaselineBranch,
  verifyTeamCollabChildRuntime,
  verifyTeamCollabRootBaseline,
  type TeamCollabRuntimeClassification
} from '../team-collab/baseline'
import { reclaimWithAudit } from '../worktree-return'

export interface IntegrationBaselinePorts {
  startCollab?(task: Task): string | undefined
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

/** 联合攻坚隔离基线的回收（仅回收本次调用以出生凭据建出的树与分支，分支 tip 走 CAS 删除）。 */
async function reclaimTeamCollabBaselineWorktree(
  ports: IntegrationBaselinePorts,
  taskId: string,
  claim: RunClaim,
  cleanup: { path: string; ownerTaskId: string; generationId: string; branch: string; expectedTipSha: string },
  cause: string
): Promise<void> {
  const result = await reclaimWorktree(cleanup.path, {
    expectedOwnerTaskId: cleanup.ownerTaskId,
    expectedGenerationId: cleanup.generationId,
    expectedBranch: cleanup.branch,
    deleteBranch: true,
    expectedBranchTipSha: cleanup.expectedTipSha
  })
  const failure = !result.ok ? (result.reason || result.status) : undefined
  ports.note(taskId, failure
    ? `${cause}，隔离工作树回收存在残留（${failure}），现场保留`
    : `${cause}，已核验归属并回收联合攻坚隔离基线工作树与托管分支，无残留`, runIdentity(claim))
}

/** 联合攻坚根/子单的隔离环境守卫：根首跑物化一次 B0，重进只复验；子单只核验属主树，不另建根。 */
async function ensureTeamCollabRuntime(
  ports: IntegrationBaselinePorts,
  taskId: string,
  activeTask: Task,
  claim: RunClaim,
  classification: Extract<TeamCollabRuntimeClassification, { kind: 'root' | 'child' }>
): Promise<IntegrationBaselineResult> {
  if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
  if (classification.kind === 'child') {
    const verdict = await verifyTeamCollabChildRuntime(activeTask, classification.root)
    if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
    if (!verdict.ok) return { ok: false, error: verdict.reason }
    return { ok: true, task: activeTask, materialized: false }
  }
  const collab = classification.collab
  if (collab.baseline) {
    const refusal = checkRootCollabBaselineEligible(collab)
    if (refusal) return { ok: false, error: refusal }
    // 重进：核对代际、分支、归属和 B0 祖先，不重复回放、不退回主区
    const verdict = await verifyTeamCollabRootBaseline(activeTask)
    if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
    if (!verdict.ok) return { ok: false, error: verdict.reason }
    return { ok: true, task: activeTask, materialized: false }
  }
  const ineligible = checkRootCollabBaselineEligible(collab)
  if (ineligible) return { ok: false, error: ineligible }
  ports.note(taskId, '建立联合攻坚隔离基线：固定原主区目标并派生托管分支与独立工作树', runCondition(claim))
  const result = await materializeTeamCollabBaseline(activeTask, {
    monitor: {
      manager: ports.monitorManager,
      identity: { taskId, runId: claim.runId },
      targetId: `task-${taskId}`,
      targetLabel: `联合攻坚隔离工作树 ${teamCollabBaselineBranch(taskId)}`,
      isCallerActive: () => ports.isCurrentRun(claim),
      onMonitorEvent: (event, meta?: WorktreeBuildMonitorEventMeta) => {
        const isTerminalOrCleanup = meta?.phase === 'ended' || meta?.stage === 'cleanup-verification'
        ports.emitHostMonitorEvent(taskId, event, isTerminalOrCleanup ? runIdentity(claim) : runCondition(claim))
      }
    }
  })
  if (!result.ok) {
    if (result.cleanup) {
      await reclaimTeamCollabBaselineWorktree(ports, taskId, claim, result.cleanup, result.error)
    } else if (result.scenePreserved) {
      ports.note(taskId, `⚠ ${result.error}（现场保留，未清理）`, runCondition(claim))
    }
    if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
    return { ok: false, error: result.error }
  }
  // 防止失效 Run 越权落库：基线、workdir、worktree 与 integration 以回合条件 CAS 一次写入
  const baselineGenerationId = result.worktree.generationId
  if (!baselineGenerationId) return { ok: false, error: '联合攻坚隔离工作树缺少代际凭据，拒绝落盘' }
  const persisted = ports.store.updateIf(taskId, runCondition(claim), {
    workdir: result.worktree.path,
    worktree: result.worktree,
    integration: {
      branch: result.worktree.branch,
      targetBranch: result.baseline.targetBranch,
      mode: 'integration_branch',
      note: result.note
    },
    teamCollab: { ...collab, baseline: result.baseline }
  })
  if (!persisted) {
    await reclaimTeamCollabBaselineWorktree(ports, taskId, claim, {
      path: result.worktree.path,
      ownerTaskId: taskId,
      generationId: baselineGenerationId,
      branch: result.worktree.branch,
      expectedTipSha: result.baseline.replayBaseSha
    }, ports.isCurrentRun(claim) ? '联合攻坚隔离基线落盘失败' : '按需建立联合攻坚隔离基线后回合已失效')
    return ports.isCurrentRun(claim)
      ? { ok: false, error: '联合攻坚隔离基线落盘失败，已回滚刚建立的工作树，请重试' }
      : { ok: false, error: '回合已失效', staleRun: true }
  }
  ports.pushTask(taskId)
  ports.note(taskId, result.note, runCondition(claim))
  return { ok: true, task: persisted, materialized: true }
}

/** 首回合启动与追问共用的集成基线核验/按需物化守卫：
 *  0. 联合攻坚根/子单走专属隔离守卫（根首跑物化 B0 一次、重进只复验、子单核验属主树），
 *     绝不回退主区，也绝不走下方普通集成分支的回退/物化路径；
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

  const collabClass = classifyTeamCollabRuntime(activeTask, (id) => ports.store.get(id))
  if (collabClass.kind === 'reject') return { ok: false, error: collabClass.reason }
  if (collabClass.kind !== 'non_collab') {
    if (!ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
    try {
      const rootId = ports.startCollab?.(activeTask)
      if (rootId) ports.pushTask(rootId)
    } catch (error) {
      return { ok: false, error: String(error) }
    }
    return await ensureTeamCollabRuntime(ports, taskId, activeTask, claim, collabClass)
  }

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
