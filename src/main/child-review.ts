// 子单审核裁决：MCP submit_review 与正文 <review> 共用同一套准入、恢复屏障、写入与留痕。
import type { ProtocolActionData, Task } from '../shared/types'
import { effectiveDelegateOwner } from '../shared/dispatch-identity'
import type { TaskExpectation, TaskStore } from './store'

export interface ChildReviewInput {
  childId: string
  seq: number
  verdict: 'pass' | 'fail'
  note?: string
  /** 审核所针对的报告版本；子单换代后旧结论不得写入 */
  expected?: TaskExpectation
  /** 结论取自回复正文的 <review>，界面据此不重复画卡片 */
  fromText?: true
}

export type ChildReviewResult =
  | { ok: true; child: Task; expected?: TaskExpectation; childRunId?: string }
  | { ok: false; error: string }

export interface ChildReviewPorts {
  store: Pick<TaskStore, 'get' | 'matches'>
  /** 当前领队运行 */
  runId: string
  /** 本次运行已把该子单合入的目标分支 */
  mergedBranch: (childId: string) => string | undefined
  /** 恢复屏障；写入失败由实现方打污点，不阻断审核 */
  recordBarrier: (child: Task, childRunId?: string) => void
  applyReview: (childId: string, verdict: 'pass' | 'fail', note?: string, expected?: TaskExpectation) => void
  emitAction: (action: ProtocolActionData, text: string) => void
}

export function decideChildReview(ports: ChildReviewPorts, input: ChildReviewInput): ChildReviewResult {
  const { childId, seq, verdict, note } = input
  const child = ports.store.get(childId)
  if (!child || child.status !== 'done') return { ok: false, error: `子单 #${seq} 当前状态不可审核` }
  const owner = effectiveDelegateOwner(child)
  if (owner && owner !== ports.runId) {
    return { ok: false, error: `子单 #${seq} 的归属已转移给其他运行，当前运行无权审核` }
  }
  const expected: TaskExpectation | undefined = owner ? { ...input.expected, delegateOwnerRunId: ports.runId } : input.expected
  if (expected && !ports.store.matches(childId, expected)) {
    return { ok: false, error: `子单 #${seq} 在报告发出后已进入新运行或归属已变化，禁止把基于旧报告的审核结论写入新版子单` }
  }
  const mergedBranch = child.worktree?.mergedIntoBranch || ports.mergedBranch(childId)
  if (verdict === 'fail' && mergedBranch) {
    return { ok: false, error: `子单 #${seq} 改动已合入 ${mergedBranch}，无法再改判为 fail 排除合入；如需修正请改派新单或直接修复提交` }
  }
  const childRunId = input.expected?.runId?.trim() || child.runId
  // 屏障先于裁决落盘：中途崩溃后新运行据此不再重复授权审核
  ports.recordBarrier(child, childRunId)
  ports.applyReview(childId, verdict, note, expected)
  ports.emitAction(
    { kind: 'review', of: `#${seq}`, verdict, ...(note ? { note } : {}), childId, ...(input.fromText ? { fromText: true } : {}) },
    `单 #${seq} 审核${verdict === 'pass' ? '通过' : '退回'}${note ? `：${note}` : ''}`
  )
  return { ok: true, child, ...(expected ? { expected } : {}), ...(childRunId ? { childRunId } : {}) }
}
