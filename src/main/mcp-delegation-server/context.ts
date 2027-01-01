// 工具处理函数共用的调用上下文与守卫。
import type { RunFeedbackState } from '../execution/feedback-store'
import type { McpToolCallOutcome, McpContextSnapshot, ActiveRunEntry } from './types'

/** 单次工具调用的上下文：运行绑定、回合状态、宿主快照与已解析参数 */
export interface ToolCallContext {
  entry: ActiveRunEntry
  runState: RunFeedbackState
  snap: McpContextSnapshot
  args: Record<string, unknown>
  rawArgs: unknown
  connectionSignal?: AbortSignal
}

export function collectPendingAsyncReasons({ entry, runState }: ToolCallContext): string[] {
  const reasons: string[] = []
  if (runState.actions.investigates.length > 0) reasons.push(`只读调查(${runState.actions.investigates.length})`)
  if (runState.actions.borrows.length > 0) reasons.push(`编外借调(${runState.actions.borrows.length})`)
  if (runState.actions.consults.length > 0) reasons.push(`专项咨询(${runState.actions.consults.length})`)
  if (runState.actions.councils.length > 0) reasons.push(`脑内会议(${runState.actions.councils.length})`)
  if (runState.actions.handoff) reasons.push('阶段接力')
  if (runState.pendingDelegateChildIds.size > 0) reasons.push(`在途派单子任务(${runState.pendingDelegateChildIds.size})`)
  if (runState.inFlightAsyncAccepts > 0) reasons.push('受理中的异步协作')
  for (const extra of entry.binding.describePendingAsyncWork?.() ?? []) {
    if (extra && !reasons.includes(extra)) reasons.push(extra)
  }
  return reasons
}

export function awaitingUserQuestionError(actionLabel: string): McpToolCallOutcome {
  return {
    isError: true,
    payload: {
      ok: false,
      accepted: false,
      error: `当前回合已调用 agentdeck_ask_user 向用户提问并进入等待选择态，不再受理新的${actionLabel}；请立即结束当前回复等待用户提交选择。`
    }
  }
}
