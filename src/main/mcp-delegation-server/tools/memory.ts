// 工作区记忆。
import {
  AGENT_WRITABLE_MEMORY_CATEGORIES,
  MEMORY_CATEGORIES,
  isAgentWritableMemoryCategory,
  isMemoryCategory,
  type MemoryCategory
} from '../../../shared/workspace-memory'
import type { McpToolCallOutcome } from '../types'
import type { ToolCallContext } from '../context'

export async function memoryRead(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, args } = ctx
  if (!entry.binding.workspaceMemory) {
    return { isError: true, payload: { ok: false, error: '当前任务未挂载工作区记忆端口。' } }
  }
  const rawIds = Array.isArray(args.ids)
    ? args.ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : []
  if (!rawIds.length) {
    return { isError: true, payload: { ok: false, error: '参数缺失：ids 必须是非空字符串数组。' } }
  }
  const res = await entry.binding.workspaceMemory.read(rawIds)
  if (!res.ok) {
    return { isError: true, payload: { ok: false, error: res.error ?? '读取工作区记忆失败。' } }
  }
  return { isError: false, payload: { ok: true, entries: res.entries, missingIds: res.missingIds } }
}

export async function memorySearch(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, args } = ctx
  if (!entry.binding.workspaceMemory) {
    return { isError: true, payload: { ok: false, error: '当前任务未挂载工作区记忆端口。' } }
  }
  const query = typeof args.query === 'string' ? args.query.trim() : undefined
  let category: MemoryCategory | undefined
  if (args.category !== undefined) {
    if (!isMemoryCategory(args.category)) {
      return { isError: true, payload: { ok: false, error: `category 非法，允许值：${MEMORY_CATEGORIES.join(' / ')}` } }
    }
    category = args.category
  }
  const res = await entry.binding.workspaceMemory.search({ query, category })
  if (!res.ok) {
    return { isError: true, payload: { ok: false, error: res.error ?? '检索工作区记忆失败。' } }
  }
  return { isError: false, payload: { ok: true, total: res.entries.length, entries: res.entries } }
}

export async function memoryUpsert(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap, args } = ctx
  if (!entry.binding.workspaceMemory) {
    return { isError: true, payload: { ok: false, error: '当前任务未挂载工作区记忆端口。' } }
  }
  if (snap.roleKind === 'worker' || snap.roleKind === 'council' || snap.roleKind === 'consult') {
    return { isError: true, payload: { ok: false, error: '只读协作角色（队员/脑内会议参会者）对工作区记忆仅拥有只读权限；请把建议写入交付意见，由领队决定是否录入。' } }
  }
  if (args.category === 'context') {
    return { isError: true, payload: { ok: false, code: 'category-restricted', error: 'context（背景）分类仅限用户手动维护，Agent 不可写入。若为跨任务复用的外部环境坑点或隐性限制，请改用 pitfall 或 decision；若为项目背景/代码结构说明，请勿写入记忆。' } }
  }
  if (!isAgentWritableMemoryCategory(args.category)) {
    return { isError: true, payload: { ok: false, code: 'invalid-input', error: `category 非法，Agent 可写值：${AGENT_WRITABLE_MEMORY_CATEGORIES.join(' / ')}` } }
  }
  const title = typeof args.title === 'string' ? args.title.trim() : ''
  const content = typeof args.content === 'string' ? args.content.trim() : ''
  if (!title || !content) {
    return { isError: true, payload: { ok: false, error: 'title 与 content 均必须为非空字符串。' } }
  }
  const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined
  const refs = Array.isArray(args.refs)
    ? args.refs.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : undefined
  if (args.refs !== undefined && !Array.isArray(args.refs)) {
    return { isError: true, payload: { ok: false, error: 'refs 必须是字符串数组。' } }
  }
  const res = await entry.binding.workspaceMemory.upsert({ id, category: args.category, title, content, refs })
  if (!res.ok) {
    return { isError: true, payload: { ok: false, code: res.code, error: res.error ?? '写入工作区记忆失败。' } }
  }
  runState.mcpMutationSeq++
  return {
    isError: false,
    payload: {
      ok: true,
      ...(res.created !== undefined ? { created: res.created } : {}),
      ...(res.warning ? { warning: res.warning } : {}),
      entry: res.entry
    }
  }
}

export async function memoryDelete(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap, args } = ctx
  if (!entry.binding.workspaceMemory) {
    return { isError: true, payload: { ok: false, error: '当前任务未挂载工作区记忆端口。' } }
  }
  if (snap.roleKind === 'worker' || snap.roleKind === 'council' || snap.roleKind === 'consult') {
    return { isError: true, payload: { ok: false, error: '只读协作角色（队员/脑内会议参会者）对工作区记忆仅拥有只读权限，不能删除工作区记忆。' } }
  }
  const id = typeof args.id === 'string' ? args.id.trim() : ''
  if (!id) {
    return { isError: true, payload: { ok: false, error: '参数缺失：id 必须为非空字符串。' } }
  }
  const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
  const res = await entry.binding.workspaceMemory.delete(id, reason)
  if (!res.ok) {
    return { isError: true, payload: { ok: false, code: res.code, error: res.error ?? '删除工作区记忆失败。' } }
  }
  runState.mcpMutationSeq++
  return { isError: false, payload: { ok: true, deletedId: id } }
}
