// 子单审核裁决：MCP submit_review 与正文 <review> 共用同一套准入、恢复屏障、写入与留痕。
import type { ProtocolActionData, Task } from '../shared/types'
import { effectiveDelegateOwner } from '../shared/dispatch-identity'
import type { TaskExpectation, TaskStore } from './store'
import { deliverySourceUnchanged, deliveryVersion, reviewTarget } from './delivery-handoff'
import { integrationPolicy } from './team-collab/policy'

export interface ChildReviewInput {
  childId: string
  seq: number
  verdict: 'pass' | 'fail'
  note?: string
  /** 审核所针对的报告版本；子单换代后旧结论不得写入 */
  expected?: TaskExpectation
  /** 通过时有改动的来源提交，与结论一起落盘 */
  sources?: Record<string, string>
  targetBranch?: string
  /** 结论取自回复正文的 <review>，界面据此不重复画卡片 */
  fromText?: true
}

export type ChildReviewResult =
  | { ok: true; child: Task; expected?: TaskExpectation; childRunId?: string }
  | { ok: false; error: string }

export interface ChildReviewPorts {
  store: Pick<TaskStore, 'get' | 'matches'> & Partial<Pick<TaskStore, 'transaction'>>
  leaderTaskId?: string
  /** 当前领队运行 */
  runId: string
  /** 本次运行已把该子单合入的目标分支 */
  mergedBranch: (childId: string) => string | undefined
  /** 恢复屏障；写入失败由实现方打污点，不阻断审核 */
  recordBarrier: (child: Task, childRunId?: string) => void
  applyReview: (childId: string, verdict: 'pass' | 'fail', note?: string, expected?: TaskExpectation) => void
  emitAction: (action: ProtocolActionData, text: string) => void
}

/** The MCP collaboration path commits the root ledger and the child projection together. */
export type CommitTeamCollabReview = (child: Task, expected?: TaskExpectation) => 'written' | 'unchanged' | 'stale'

export function decideChildReview(ports: ChildReviewPorts, input: ChildReviewInput, commitCollab?: CommitTeamCollabReview): ChildReviewResult {
  const { childId, seq, verdict, note } = input
  const child = ports.store.get(childId)
  if (!child || child.status !== 'done') return { ok: false, error: `子单 #${seq} 当前状态不可审核` }
  if (!commitCollab && integrationPolicy(child) !== 'ordinary-branch') {
    return { ok: false, error: `子单 #${seq} 属于联合攻坚，请使用 agentdeck_submit_review` }
  }
  const owner = effectiveDelegateOwner(child)
  const handoff = child.deliveryHandoff
  if (handoff && (handoff.ownerTaskId !== ports.leaderTaskId || handoff.ownerRunId !== ports.runId
    || handoff.childRunId !== child.runId || handoff.childVersion !== deliveryVersion(child)
    || !deliverySourceUnchanged(child) || handoff.state !== 'pending_review')) {
    return { ok: false, error: `子单 #${seq} 的交付处置权或版本已变化` }
  }
  if (owner && owner !== ports.runId) {
    return { ok: false, error: `子单 #${seq} 的归属已转移给其他运行，当前运行无权审核` }
  }
  const expected: TaskExpectation | undefined = owner ? { ...input.expected, delegateOwnerRunId: ports.runId,
    ...(handoff ? { deliveryVersion: handoff.childVersion } : {}) } : input.expected
  if (expected && !ports.store.matches(childId, expected)) {
    return { ok: false, error: `子单 #${seq} 在报告发出后已进入新运行或归属已变化，禁止把基于旧报告的审核结论写入新版子单` }
  }
  if (verdict === 'fail' && child.gitOperation) {
    return { ok: false, error: `子单 #${seq} 正在合入或处理 Git 操作，请等它结束后再审核` }
  }
  const mergedBranch = child.worktree?.mergedIntoBranch || ports.mergedBranch(childId)
  if (verdict === 'fail' && mergedBranch) {
    return { ok: false, error: `子单 #${seq} 改动已合入 ${mergedBranch}，无法再改判为 fail 排除合入；如需修正请改派新单或直接修复提交` }
  }
  const childRunId = input.expected?.runId?.trim() || child.runId
  if (handoff && (!ports.store.transaction || !ports.leaderTaskId || !childRunId)) {
    return { ok: false, error: `子单 #${seq} 无法原子确认处置权` }
  }
  // Preserve the existing recovery barrier order for ordinary dispatches.
  // Transferred deliveries use the atomic disposition write below as their barrier.
  if (!handoff) ports.recordBarrier(child, childRunId)
  if (commitCollab) {
    const result = commitCollab(child, expected)
    if (result === 'stale') return { ok: false, error: `子单 #${seq} 审核期间运行、计划或交付归属已变化` }
    if (result === 'unchanged') return { ok: true, child, expected, childRunId }
  } else if (ports.store.transaction && ports.leaderTaskId && childRunId) {
    const targetDir = handoff && child.worktree?.branch && verdict === 'pass' ? ports.store.get(ports.leaderTaskId)?.workdir : undefined
    const target = reviewTarget(targetDir)
    if (targetDir && !target) return { ok: false, error: '无法确认交付目标分支与当前基线，请先核对工作区' }
    const written = ports.store.transaction((tx) => {
      const leader = tx.get(ports.leaderTaskId!)
      const current = tx.get(childId)
      if (!leader || leader.status !== 'running' || leader.runId !== ports.runId || !current
        || current.runId !== childRunId || current.status !== 'done' || integrationPolicy(current) !== 'ordinary-branch') return false
      if (target && leader.workdir !== targetDir) return false
      const live = current.deliveryHandoff
      if (handoff && (!live || live.ownerTaskId !== ports.leaderTaskId || live.ownerRunId !== ports.runId
        || live.childRunId !== childRunId || live.state !== 'pending_review')) return false
      if (!handoff && live) return false
      if (verdict === 'fail' && (current.gitOperation || current.worktree?.mergedIntoBranch || current.worktree?.mergedAt)) return false
      const knownNonGit = !current.workdir?.trim() || /not a Git worktree|共享工作区（只读协作）/i.test(current.unavailableReason ?? '')
      const reportOnly = knownNonGit && !current.worktree?.branch && !current.integration?.branch && !current.integration?.pendingBranches?.length
        && !(current.gitDiff ?? '').trim() && !(current.gitStat ?? '').trim()
      return !!tx.update(childId, {
        deliveryReview: { verdict, childRunId, reviewerRunId: ports.runId, at: Date.now(),
          ...(verdict === 'pass' && !live && input.sources && Object.keys(input.sources).length
            ? { sources: input.sources, ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}) } : {}) },
        ...(live ? { deliveryHandoff: { ...live, ...target, state: verdict === 'fail' ? 'rejected' : reportOnly ? 'accepted' : 'approved' } } : {})
      }, expected)
    })
    if (!written) return { ok: false, error: `子单 #${seq} 审核期间运行或交付归属已变化` }
  }
  if (handoff) ports.recordBarrier(child, childRunId)
  ports.applyReview(childId, verdict, note, expected)
  ports.emitAction(
    { kind: 'review', of: `#${seq}`, verdict, ...(note ? { note } : {}), childId, ...(input.fromText ? { fromText: true } : {}) },
    `单 #${seq} 审核${verdict === 'pass' ? '通过' : '退回'}${note ? `：${note}` : ''}`
  )
  return { ok: true, child, ...(expected ? { expected } : {}), ...(childRunId ? { childRunId } : {}) }
}
