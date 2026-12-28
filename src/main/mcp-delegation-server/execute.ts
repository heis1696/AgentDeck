// 工具分发：校验运行仍有效，再按工具名交给对应处理函数。
import { type McpToolCallOutcome, type ActiveRunEntry, stateOf } from './types'
import { AGENTDECK_MCP_TOOLS, ASYNC_COLLAB_TOOL_NAMES } from './tool-names'
import { asRecord } from './args'
import type { ToolCallContext } from './context'
import { askUser, context, readParentTask, recordRound } from './tools/session'
import { dispatchWorker, followupWorker, submitReview } from './tools/dispatch'
import { readReport } from './tools/reports'
import { consultCaptain, investigate, conveneCouncil } from './tools/collab'
import { borrowWorker } from './tools/borrow'
import { handoffPhase, concludeRelay, registerRelayPlan, familyNoteAdd, familyNoteUpdate, familyNoteDelete } from './tools/relay'
import { memoryRead, memorySearch, memoryUpsert, memoryDelete } from './tools/memory'
import { workerReviews, cloneWorker, tuneWorker, retireWorker, togglePrototype } from './tools/team'

type ToolHandler = (ctx: ToolCallContext) => McpToolCallOutcome | Promise<McpToolCallOutcome>

const HANDLERS = new Map<string, ToolHandler>([
  [AGENTDECK_MCP_TOOLS.readGuidance, ({ entry, snap, args }) => {
    if (!['worker', 'leader', 'solo'].includes(snap.roleKind) || !entry.binding.readRelayMail || (args.ackIds !== undefined && (!Array.isArray(args.ackIds) || args.ackIds.length > 100 || args.ackIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 200)))) return { isError: true, payload: { ok: false, error: 'Not permitted or invalid acknowledgement' } }
    const result = entry.binding.readRelayMail((args.ackIds ?? []) as string[])
    return { isError: !result.ok, payload: { ...result } }
  }],
  [AGENTDECK_MCP_TOOLS.reportProgress, ({ entry, snap, args }) => {
    if (snap.roleKind !== 'worker' || !entry.binding.reportRelayProgress || typeof args.id !== 'string' || typeof args.content !== 'string' || !Number.isInteger(args.requirementVersion) || (args.action !== 'blocker' && args.action !== 'finding')) return { isError: true, payload: { ok: false, error: 'Not permitted or invalid report' } }
    const result = entry.binding.reportRelayProgress({ id: args.id, action: args.action, content: args.content, requirementVersion: args.requirementVersion as number })
    return { isError: !result.ok, payload: { ...result } }
  }],
  [AGENTDECK_MCP_TOOLS.askUser, askUser],
  [AGENTDECK_MCP_TOOLS.context, context],
  [AGENTDECK_MCP_TOOLS.dispatchWorker, dispatchWorker],
  [AGENTDECK_MCP_TOOLS.followupWorker, followupWorker],
  [AGENTDECK_MCP_TOOLS.submitReview, submitReview],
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
  [AGENTDECK_MCP_TOOLS.borrowWorker, borrowWorker]
])

export async function executeToolCall(entry: ActiveRunEntry, name: string, rawArgs: unknown): Promise<McpToolCallOutcome> {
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
  const snap = entry.binding.getContextSnapshot()
  const handler = HANDLERS.get(name)
  if (!handler) return { isError: true, payload: { ok: false, error: `未知工具：${name}` } }
  return handler({ entry, runState, snap, args, rawArgs })
}
