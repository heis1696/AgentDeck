import { parseMemoryBudget, type MemoryBudgetCall } from '../../../shared/memory-budget'
import { asRecord } from '../args'
import type { ToolCallContext } from '../context'
import { AGENTDECK_MCP_TOOLS } from '../tool-names'
import type { McpContextSnapshot, McpToolCallOutcome, McpToolDefinition } from '../types'

const MAX_REASON_LENGTH = 1000
const MAX_ID_LENGTH = 200

export function supportsMemoryBudget(role: McpContextSnapshot['roleKind']): boolean {
  return role === 'leader' || role === 'worker' || role === 'solo'
}

export function memoryBudgetDefinition(canDecide: boolean): McpToolDefinition {
  const id = { type: 'string', minLength: 1, maxLength: MAX_ID_LENGTH }
  const actions: MemoryBudgetCall['action'][] = ['status', 'estimate', 'request']
  if (canDecide) actions.push('decide')
  return {
    name: AGENTDECK_MCP_TOOLS.memoryBudget,
    description: '内存额度（GiB）。status 查询本任务、全局与直属待审；estimate 只预估，request 提交申请，均须填 processGiB、treeGiB、reason。' +
      (canDecide ? 'decide 处理直属待审，须填 childTaskId、requestId、approve。' : ''),
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: actions },
        processGiB: { type: 'number' },
        treeGiB: { type: 'number' },
        reason: { type: 'string', description: `去除首尾空白后 1–${MAX_REASON_LENGTH} 字` },
        ...(canDecide ? { childTaskId: id, requestId: id, approve: { type: 'boolean' } } : {})
      },
      required: ['action'],
      additionalProperties: false
    }
  }
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ID_LENGTH && value.trim().length > 0
}

function hasFields(args: Record<string, unknown>, ...fields: string[]): boolean {
  return Object.keys(args).length === fields.length && fields.every(field => Object.hasOwn(args, field))
}

function parseCall(rawArgs: unknown): MemoryBudgetCall {
  const args = asRecord(rawArgs)
  if (args?.action === 'status' && hasFields(args, 'action')) return { action: 'status' }
  if ((args?.action === 'estimate' || args?.action === 'request') && hasFields(args, 'action', 'processGiB', 'treeGiB', 'reason')) {
    const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
    if (reason && reason.length <= MAX_REASON_LENGTH) {
      const budget = parseMemoryBudget({ processGiB: args.processGiB, treeGiB: args.treeGiB })
      return { action: args.action, ...budget, reason }
    }
  }
  if (args?.action === 'decide' && hasFields(args, 'action', 'childTaskId', 'requestId', 'approve')) {
    const { childTaskId, requestId, approve } = args
    if (isId(childTaskId) && isId(requestId) && typeof approve === 'boolean') {
      return { action: 'decide', childTaskId, requestId, approve }
    }
  }
  throw new Error('内存额度工具参数无效')
}

export async function memoryBudget({ entry, snap, rawArgs, connectionSignal }: ToolCallContext): Promise<McpToolCallOutcome> {
  const binding = entry.binding
  if (!binding.memoryBudget || !supportsMemoryBudget(snap.roleKind)) {
    return { isError: true, payload: { ok: false, error: '当前任务无权使用内存额度工具' } }
  }
  const call = parseCall(rawArgs)
  if (call.action === 'decide' && snap.roleKind !== 'leader') {
    return { isError: true, payload: { ok: false, error: '仅领队可处理内存额度申请' } }
  }
  const payload = await binding.memoryBudget(call, connectionSignal)
  return { isError: payload.ok !== true, payload }
}
