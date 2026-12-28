// 队员战绩、派生、调优与退役。
import { AGENT_THINKING_VALUES, type AgentThinking } from '../../../shared/types'
import type { McpToolCallOutcome } from '../types'
import type { ToolCallContext } from '../context'

export function workerReviews(ctx: ToolCallContext): McpToolCallOutcome {
  const { entry, snap, args } = ctx
  if (snap.roleKind !== 'leader' || !entry.binding.teamEvolution) {
    return { isError: true, payload: { ok: false, error: '当前任务角色未启用队员战绩查询通道。' } }
  }
  const worker = typeof args.worker === 'string' && args.worker.trim() ? args.worker.trim() : undefined
  const scope = args.scope === 'all' ? 'all' : 'workspace'
  const res = entry.binding.teamEvolution.getReviews(worker, scope)
  if (!res.ok) return { isError: true, payload: { ok: false, error: res.error ?? '查询队员战绩失败。' } }
  return { isError: false, payload: { ok: true, scope, workers: res.workers } }
}

export async function cloneWorker(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap, args } = ctx
  if (snap.roleKind !== 'leader' || !entry.binding.teamEvolution) {
    return { isError: true, payload: { ok: false, error: '仅领队任务可 Copy 派生专职队员。' } }
  }
  const from = typeof args.from === 'string' ? args.from.trim() : ''
  const name = typeof args.name === 'string' ? args.name.trim() : ''
  const systemPrompt = typeof args.systemPrompt === 'string' ? args.systemPrompt.trim() : ''
  const scope = args.scope === 'global' || args.scope === 'workspace' ? args.scope : null
  if (!from || !name || !systemPrompt || !scope) {
    return { isError: true, payload: { ok: false, error: 'from、name、systemPrompt 与 scope（"global" | "workspace"）均为必填。' } }
  }
  const thinking = typeof args.thinking === 'string' && (AGENT_THINKING_VALUES as readonly string[]).includes(args.thinking)
    ? (args.thinking as AgentThinking)
    : undefined
  if (args.thinking !== undefined && !thinking) {
    return { isError: true, payload: { ok: false, error: `thinking 无效：${String(args.thinking)}` } }
  }
  const res = await entry.binding.teamEvolution.cloneWorker({
    from,
    name,
    systemPrompt,
    scope,
    ...(typeof args.role === 'string' ? { role: args.role } : {}),
    ...(typeof args.note === 'string' ? { note: args.note } : {}),
    ...(typeof args.sharedWorkspace === 'boolean' ? { sharedWorkspace: args.sharedWorkspace } : {}),
    ...(thinking ? { thinking } : {}),
    ...(typeof args.reason === 'string' ? { reason: args.reason } : {})
  })
  if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
  runState.mcpMutationSeq++
  return {
    isError: false,
    payload: {
      ok: true,
      worker: {
        id: res.worker.id,
        name: res.worker.name,
        backend: res.worker.backend,
        role: res.worker.role ?? '',
        sharedWorkspace: !!res.worker.sharedWorkspace,
        scope
      },
      note: `已派生并立即入编「${res.worker.name}」，本回合可直接调用 agentdeck_dispatch_worker({ to: "${res.worker.name}", ... }) 派单。`
    }
  }
}

export async function tuneWorker(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap, args } = ctx
  if (snap.roleKind !== 'leader' || !entry.binding.teamEvolution) {
    return { isError: true, payload: { ok: false, error: '仅领队任务可调优派生队员。' } }
  }
  const worker = typeof args.worker === 'string' ? args.worker.trim() : ''
  if (!worker) return { isError: true, payload: { ok: false, error: 'worker 参数不能为空。' } }
  const thinking = typeof args.thinking === 'string' && (AGENT_THINKING_VALUES as readonly string[]).includes(args.thinking)
    ? (args.thinking as AgentThinking)
    : undefined
  if (args.thinking !== undefined && !thinking) {
    return { isError: true, payload: { ok: false, error: `thinking 无效：${String(args.thinking)}` } }
  }
  const res = await entry.binding.teamEvolution.tuneWorker({
    worker,
    ...(typeof args.name === 'string' ? { name: args.name } : {}),
    ...(typeof args.role === 'string' ? { role: args.role } : {}),
    ...(typeof args.systemPrompt === 'string' ? { systemPrompt: args.systemPrompt } : {}),
    ...(typeof args.note === 'string' ? { note: args.note } : {}),
    ...(typeof args.sharedWorkspace === 'boolean' ? { sharedWorkspace: args.sharedWorkspace } : {}),
    ...(thinking ? { thinking } : {}),
    ...(typeof args.reason === 'string' ? { reason: args.reason } : {})
  })
  if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
  runState.mcpMutationSeq++
  return {
    isError: false,
    payload: {
      ok: true,
      revisionId: res.revisionId,
      worker: {
        id: res.worker.id,
        name: res.worker.name,
        role: res.worker.role ?? '',
        sharedWorkspace: !!res.worker.sharedWorkspace
      }
    }
  }
}

export async function retireWorker(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap, args } = ctx
  if (snap.roleKind !== 'leader' || !entry.binding.teamEvolution) {
    return { isError: true, payload: { ok: false, error: '仅领队任务可退役派生队员。' } }
  }
  const worker = typeof args.worker === 'string' ? args.worker.trim() : ''
  if (!worker) return { isError: true, payload: { ok: false, error: 'worker 参数不能为空。' } }
  const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined
  const res = await entry.binding.teamEvolution.retireWorker(worker, reason)
  if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
  runState.mcpMutationSeq++
  return {
    isError: false,
    payload: {
      ok: true,
      retiredId: res.retiredId,
      retiredName: res.retiredName,
      restoredPrototypes: res.restoredPrototypes
    }
  }
}

export async function togglePrototype(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { entry, runState, snap, args } = ctx
  if (snap.roleKind !== 'leader' || !entry.binding.teamEvolution) {
    return { isError: true, payload: { ok: false, error: '仅领队任务可停用或恢复通用原型。' } }
  }
  const prototype = typeof args.prototype === 'string' ? args.prototype.trim() : ''
  if (!prototype || typeof args.active !== 'boolean') {
    return { isError: true, payload: { ok: false, error: 'prototype（非空字符串）与 active（布尔值）均为必填。' } }
  }
  const res = await entry.binding.teamEvolution.togglePrototype(prototype, args.active)
  if (!res.ok) return { isError: true, payload: { ok: false, error: res.error } }
  runState.mcpMutationSeq++
  return {
    isError: false,
    payload: {
      ok: true,
      prototypeId: res.prototypeId,
      prototypeName: res.prototypeName,
      active: res.active
    }
  }
}
