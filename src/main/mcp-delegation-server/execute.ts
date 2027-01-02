// 工具分发：校验运行仍有效，再按工具名交给对应处理函数。
import { type McpToolCallOutcome, type ActiveRunEntry, stateOf } from './types'
import { AGENTDECK_MCP_TOOLS, ASYNC_COLLAB_TOOL_NAMES } from './tool-names'
import { asRecord } from './args'
import type { ToolCallContext } from './context'
import { askUser, context, readParentTask, recordRound, todo } from './tools/session'
import { confirmDelivery, dispatchWorker, followupWorker, mergeReviewed, submitReview } from './tools/dispatch'
import { applyDelivery, inspectDelivery } from './tools/delivery'
import { readReport } from './tools/reports'
import { consultCaptain, investigate, conveneCouncil } from './tools/collab'
import { borrowWorker } from './tools/borrow'
import { handoffPhase, concludeRelay, registerRelayPlan, familyNoteAdd, familyNoteUpdate, familyNoteDelete } from './tools/relay'
import { memoryRead, memorySearch, memoryUpsert, memoryDelete } from './tools/memory'
import { memoryBudget } from './tools/memory-budget'
import { browserTool } from './tools/browser'
import { teamPlan, teamBlock, teamVerify } from './tools/team-collab'
import { workerReviews, cloneWorker, tuneWorker, retireWorker, togglePrototype } from './tools/team'

type ToolHandler = (ctx: ToolCallContext) => McpToolCallOutcome | Promise<McpToolCallOutcome>

/** 交付核对回合（runState.deliveryCheckActive）放行的白名单：
 *  confirm_delivery、只读查询、ask_user 与保持原权限闸的接力/收官申报；todo 只放行只读读取形态。 */
const DELIVERY_CHECK_ALLOWED_TOOLS = new Set<string>([
  AGENTDECK_MCP_TOOLS.confirmDelivery,
  AGENTDECK_MCP_TOOLS.inspectDelivery,
  AGENTDECK_MCP_TOOLS.context,
  AGENTDECK_MCP_TOOLS.readGuidance,
  AGENTDECK_MCP_TOOLS.readReport,
  AGENTDECK_MCP_TOOLS.readParentTask,
  AGENTDECK_MCP_TOOLS.memoryRead,
  AGENTDECK_MCP_TOOLS.memorySearch,
  AGENTDECK_MCP_TOOLS.workerReviews,
  AGENTDECK_MCP_TOOLS.askUser,
  AGENTDECK_MCP_TOOLS.handoffPhase,
  AGENTDECK_MCP_TOOLS.concludeRelay
])

/** 核对回合闸门：todo 读（{}）视为只读查询，携带 todos 的写表按写操作拒绝 */
function deliveryCheckAllows(name: string, args: Record<string, unknown>): boolean {
  if (name === AGENTDECK_MCP_TOOLS.todo) return args.todos === undefined
  return DELIVERY_CHECK_ALLOWED_TOOLS.has(name)
}

const HANDLERS = new Map<string, ToolHandler>([
  [AGENTDECK_MCP_TOOLS.readGuidance, ({ entry, snap, args }) => {
    if (!['worker', 'leader', 'solo'].includes(snap.roleKind) || !entry.binding.readRelayMail || (args.ackIds !== undefined && (!Array.isArray(args.ackIds) || args.ackIds.length > 100 || args.ackIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 200)))) return { isError: true, payload: { ok: false, error: 'Not permitted or invalid acknowledgement' } }
    const result = entry.binding.readRelayMail((args.ackIds ?? []) as string[])
    return { isError: !result.ok, payload: { ...result } }
  }],
  [AGENTDECK_MCP_TOOLS.askUser, askUser],
  [AGENTDECK_MCP_TOOLS.context, context],
  [AGENTDECK_MCP_TOOLS.todo, todo],
  [AGENTDECK_MCP_TOOLS.memoryBudget, memoryBudget],
  [AGENTDECK_MCP_TOOLS.browser, browserTool],
  [AGENTDECK_MCP_TOOLS.dispatchWorker, dispatchWorker],
  [AGENTDECK_MCP_TOOLS.followupWorker, followupWorker],
  [AGENTDECK_MCP_TOOLS.submitReview, submitReview],
  [AGENTDECK_MCP_TOOLS.mergeReviewed, mergeReviewed],
  [AGENTDECK_MCP_TOOLS.confirmDelivery, confirmDelivery],
  [AGENTDECK_MCP_TOOLS.inspectDelivery, inspectDelivery],
  [AGENTDECK_MCP_TOOLS.applyDelivery, applyDelivery],
  [AGENTDECK_MCP_TOOLS.readParentTask, readParentTask],
  [AGENTDECK_MCP_TOOLS.readReport, readReport],
  [AGENTDECK_MCP_TOOLS.recordRound, recordRound],
  [AGENTDECK_MCP_TOOLS.consultCaptain, consultCaptain],
  [AGENTDECK_MCP_TOOLS.investigate, investigate],
  [AGENTDECK_MCP_TOOLS.handoffPhase, handoffPhase],
  [AGENTDECK_MCP_TOOLS.registerRelayPlan, registerRelayPlan],
  [AGENTDECK_MCP_TOOLS.concludeRelay, concludeRelay],
  [AGENTDECK_MCP_TOOLS.familyNoteAdd, familyNoteAdd],
  [AGENTDECK_MCP_TOOLS.familyNoteUpdate, familyNoteUpdate],
  [AGENTDECK_MCP_TOOLS.familyNoteDelete, familyNoteDelete],
  [AGENTDECK_MCP_TOOLS.memoryRead, memoryRead],
  [AGENTDECK_MCP_TOOLS.memorySearch, memorySearch],
  [AGENTDECK_MCP_TOOLS.memoryUpsert, memoryUpsert],
  [AGENTDECK_MCP_TOOLS.memoryDelete, memoryDelete],
  [AGENTDECK_MCP_TOOLS.workerReviews, workerReviews],
  [AGENTDECK_MCP_TOOLS.cloneWorker, cloneWorker],
  [AGENTDECK_MCP_TOOLS.tuneWorker, tuneWorker],
  [AGENTDECK_MCP_TOOLS.retireWorker, retireWorker],
  [AGENTDECK_MCP_TOOLS.togglePrototype, togglePrototype],
  [AGENTDECK_MCP_TOOLS.conveneCouncil, conveneCouncil],
  [AGENTDECK_MCP_TOOLS.borrowWorker, borrowWorker],
  [AGENTDECK_MCP_TOOLS.teamPlan, teamPlan],
  [AGENTDECK_MCP_TOOLS.teamBlock, teamBlock],
  [AGENTDECK_MCP_TOOLS.teamVerify, teamVerify]
])

export async function executeToolCall(entry: ActiveRunEntry, name: string, rawArgs: unknown, connectionSignal?: AbortSignal): Promise<McpToolCallOutcome> {
  const runState = stateOf(entry)
  if (!entry.active || !entry.binding.isActive() || runState.phase !== 'active') {
    return {
      isError: true,
      payload: {
        ok: false,
        ...(ASYNC_COLLAB_TOOL_NAMES.has(name) ? { accepted: false } : {}),
        error: '当前任务运行已结束或未在执行中，不再受理操作。'
      }
    }
  }
  entry.binding.onActivity?.()
  const args = asRecord(rawArgs) ?? {}
  // 受限模式（交付核对回合）：收尾后补充回合可能绕过 suspend 重开协作，这里按白名单闸住
  // 派单/追问/审核/再次合入及其他写操作；异步工具的拒绝保留 accepted:false 回执最小集
  if (runState.deliveryCheckActive === true && !deliveryCheckAllows(name, args)) {
    return {
      isError: true,
      payload: {
        ok: false,
        ...(ASYNC_COLLAB_TOOL_NAMES.has(name) ? { accepted: false } : {}),
        error: '当前处于交付核对回合：仅受理 agentdeck_confirm_delivery、只读查询与 agentdeck_ask_user 提问（接力/收官申报仍按原权限闸），不受理派单、追问、审核、合入或其他写操作。请完成核对申报后结束回复。'
      }
    }
  }
  const snap = entry.binding.getContextSnapshot()
  const handler = HANDLERS.get(name)
  if (!handler) return { isError: true, payload: { ok: false, error: `未知工具：${name}` } }
  return handler({ entry, runState, snap, args, rawArgs, connectionSignal })
}
