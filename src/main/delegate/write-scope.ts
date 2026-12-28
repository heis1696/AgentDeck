// 回灌报告的写入范围核对。
import type { Task } from '../../shared/types'
import { findOutOfScopePaths, normalizeWriteScope, WRITE_SCOPE_MAX_ITEMS } from '../../shared/write-scope'
import { branchHead, diffNameOnlyBetween } from '../git'
import type { DelegateCall } from '../collab-types'
import { formatWriteScopeReportSection } from './report'
import type { DelegationSessionRuntime } from './runtime'

function findDeclaredWriteScopeForChild(
  leader: Task | undefined,
  child: Task,
  call?: DelegateCall
): string[] | undefined {
  const records = leader?.dispatchLedger?.records
  if (records?.length) {
    const childDispatchId = child.dispatchId?.trim()
    const rec = (childDispatchId ? records.find((r) => r.dispatchId === childDispatchId) : undefined)
      ?? records.find((r) => r.childTaskId === child.id)
    if (rec?.writeScope?.length) return rec.writeScope
  }
  if (call?.writeScope?.length) {
    const norm = normalizeWriteScope(call.writeScope, { platform: process.platform, maxItems: WRITE_SCOPE_MAX_ITEMS }).entries
    if (norm.length > 0) return norm
  }
  return undefined
}

/** P-2 C v1 回灌越界清单实算：
 *  按 worktree.baseSha（有回放时即回放提交）到 commitAllDetailed 后的 branchHead 实算 diff，
 *  经 findOutOfScopePaths 过滤。提交落盘失败或盘点失败输出「无法完整核验」；
 *  共享工作区、无工作树、无基线、未声明范围时返回 undefined（不出这一节）。 */
export async function computeChildWriteScopeSection(
  rt: DelegationSessionRuntime,
  child: Task,
  call: DelegateCall | undefined,
  commitLossReason: string | undefined
): Promise<string | undefined> {
  if (child.status !== 'done' && child.status !== 'failed') return undefined
  const liveLeader = rt.ctx.store.get(rt.taskId) ?? rt.task
  const declaredScope = findDeclaredWriteScopeForChild(liveLeader, child, call)
  if (!declaredScope?.length) return undefined
  const workerAgent = rt.team.find((a) => a.id === child.agentId)
  if (rt.sharesLeaderWorkspace(child) || workerAgent?.sharedWorkspace === true) return undefined
  if (!child.worktree || !child.workdir) return undefined
  const baseSha = child.worktree.baseSha?.trim()
  if (!baseSha) return undefined
  if (commitLossReason) {
    return formatWriteScopeReportSection({
      status: 'unverifiable',
      unverifiableReason: `改动落盘失败：${commitLossReason}`
    })
  }
  const repoDir = child.worktree.repoDir?.trim() || child.workdir
  const branch = child.worktree.branch?.trim()
  if (!branch) {
    return formatWriteScopeReportSection({
      status: 'unverifiable',
      unverifiableReason: '缺少工作分支元数据'
    })
  }
  const headSha = await branchHead(repoDir, `refs/heads/${branch}`)
  if (!rt.active()) return undefined
  if (!headSha) {
    return formatWriteScopeReportSection({
      status: 'unverifiable',
      unverifiableReason: `无法读取工作分支 ${branch} 的 HEAD`
    })
  }
  const diff = await diffNameOnlyBetween(repoDir, baseSha, headSha)
  if (!rt.active()) return undefined
  if (!diff.ok) {
    return formatWriteScopeReportSection({
      status: 'unverifiable',
      unverifiableReason: `差异盘点失败：${diff.reason || 'git diff 失败'}`
    })
  }
  const outOfScopePaths = findOutOfScopePaths(diff.paths, declaredScope, process.platform)
  return formatWriteScopeReportSection({
    status: 'verified',
    changedCount: diff.paths.length,
    outOfScopePaths
  })
}
