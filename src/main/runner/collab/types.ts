// 协作执行的对外类型。InvestigateReceipt / InvestigateHandler 由 runner.ts 按原名转出口。
import type { InvestigateCall } from '../../collab-types'
import type { TaskExpectation } from '../../store'

/** 调查处理器回执。字符串 = 调查报告正文（既有接线与 smoke 桩的兼容形态）；对象 = 带子单标识的结构化回执：
 *  report 报告 / failed 未产出结果 / pending 等待已结束但子单仍在跑。后两者绝不进「调查结果」正文。 */
export type InvestigateReceipt =
  | string
  | { kind: 'report'; childId: string; text: string; runId?: string; expected?: TaskExpectation; monitorId?: string }
  | { kind: 'failed'; childId?: string; text: string; runId?: string; expected?: TaskExpectation; monitorId?: string; retryQueuedCancel?: boolean }
  | { kind: 'pending'; childId: string; text: string; monitorId?: string }
export type InvestigateHandler = (input: { sourceTaskId: string; call: InvestigateCall; depth: number }) => Promise<InvestigateReceipt | null>

/** 只读调查批量等待的提前唤醒与续等钩子（在途派单终局失败时让位给失败单先行回灌） */
export interface InvestigateBatchWake {
  /** 提前唤醒条件（如在途派单出现终局失败）：成立即放弃本次等待、不产出回执 */
  wakeIf?: () => boolean
  onWoken?: () => void
  /** 续等：上次被唤醒的调查子单（calls 下标 → 子单 id），跳过建单直接重新等待 */
  resume?: ReadonlyMap<number, string>
  onSpawned?: (spawned: Map<number, string>) => void
}
