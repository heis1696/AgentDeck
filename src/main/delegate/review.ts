// 回灌回合的正文审核：把 <review> 对应到已送达的子单，逐单裁决，最后把通过的一次合入。
import type { Task } from '../../shared/types'
import type { TaskExpectation, TaskStore } from '../store'
import type { DelegateCall, ReviewCall } from '../collab-types'
import type { ChildReviewInput, ChildReviewResult } from '../child-review'
import type { DelegationContext } from './types'

export interface DeliveredReviewDeps {
  store: Pick<TaskStore, 'get' | 'matches'>
  observeOnlyChildIds: ReadonlySet<string>
  reviewVerdicts: Map<string, { verdict: 'pass' | 'fail'; note?: string }>
  note: (text: string) => void
  active: () => boolean
  applyReview?: (input: ChildReviewInput) => ChildReviewResult
  /** 以下几项仅自动合入开启时提供 */
  readReviewSources?: DelegationContext['readReviewSources']
  trackReview?: DelegationContext['trackReview']
  mergeApproved?: DelegationContext['mergeApproved']
}

const matchReview = (reviews: readonly ReviewCall[], seq: number, child: Task, call?: DelegateCall): ReviewCall | undefined =>
  // 先按序号精确匹配，再按队员名或标题兜底
  reviews.find((review) => review.of === `#${seq}`)
  ?? reviews.find((review) => review.of === call?.to || (child.title && child.title.includes(review.of)))

/** 返回 false 表示合入期间领队运行已失效，调用方应放弃本回合。 */
export async function reviewDeliveredChildren(
  deps: DeliveredReviewDeps,
  delivered: Iterable<{ childId: string; seq: number; call?: DelegateCall }>,
  expectations: ReadonlyMap<string, TaskExpectation>,
  reviews: readonly ReviewCall[],
  /** MCP 工具已当场裁决过的子单 */
  alreadyReviewed: ReadonlySet<string>
): Promise<boolean> {
  const { store, note } = deps
  let passed = false
  for (const { childId, seq, call } of delivered) {
    if (call?.recoveryMode === 'observe' || (deps.observeOnlyChildIds.has(childId) && !call?.followUpChildId)) continue
    const sentExpected = expectations.get(childId)
    // H1b：文本审核与自动合入必须与发出的报告同版本，发中换代的子单绝不落旧版审核结论
    if (!sentExpected || !store.matches(childId, sentExpected)) continue
    const child = store.get(childId)
    if (!child || child.status !== 'done' || alreadyReviewed.has(childId)) continue
    const review = matchReview(reviews, seq, child, call)
    if (!review) {
      note(`单 #${seq} 未出审核结论，保留人工审核`)
      continue
    }
    const read = review.verdict === 'pass' ? await deps.readReviewSources?.({ childId, seq }) : undefined
    if (!deps.active()) return false
    const decided = deps.applyReview?.({ ...(read ? { sources: read.sources, targetBranch: read.targetBranch } : {}), childId, seq, verdict: review.verdict, ...(review.note ? { note: review.note } : {}), expected: sentExpected, fromText: true })
    if (decided && !decided.ok) {
      note(`⚠ 单 #${seq} 的审核结论未采纳：${decided.error}`)
      continue
    }
    deps.reviewVerdicts.set(childId, { verdict: review.verdict, ...(review.note ? { note: review.note } : {}) })
    deps.trackReview?.({ childId, seq, verdict: review.verdict, expected: decided?.ok && decided.expected ? decided.expected : sentExpected, ...(read ? { read } : {}) })
    if (review.verdict === 'pass') passed = true
  }
  if (passed) await deps.mergeApproved?.()
  return deps.active()
}
