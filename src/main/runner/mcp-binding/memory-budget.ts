import { createHash, randomUUID } from 'node:crypto'
import type { PermissionRequest } from '../../../shared/contracts'
import { effectiveDelegateOwner } from '../../../shared/dispatch-identity'
import { isMemoryBudgetRequest, parseMemoryBudget, withinMemoryBudget,
  type MemoryBudget, type MemoryBudgetCall, type MemoryBudgetRequest, type MemoryBudgetResult } from '../../../shared/memory-budget'
import type { PermissionDecision } from '../../../shared/permission-protocol'
import type { Task } from '../../../shared/types'
import type { RunClaim } from '../../execution/identity'
import { applyTaskMemoryBudget, effectiveMemoryBudget, registeredMemoryBudgets, isMemoryTight } from '../../platform/process-guard'
import { relayHold } from '../../relay-gate'
import { sameExecutionOwner, type TaskExpectation, type TaskStore } from '../../store'
import type { McpBindingContext } from './context'

export interface MemoryBudgetPorts {
  store: TaskStore
  isCurrentRun(claim: RunClaim): boolean
  childFollowUpGate(task: Task): { ok: boolean; reason?: string }
  ask?: (request: PermissionRequest) => Promise<PermissionDecision>
  note(id: string, text: string, expected?: TaskExpectation): void
  push(id: string): void
}

const lifetime = 30 * 60_000
const reject = (error: string) => ({ ok: false, error })
const describe = (b: MemoryBudget) => `单进程 ${b.processGiB} GiB，整树 ${b.treeGiB} GiB`
const busy = new Set<string>()

// 新建树按当前配置；旧树仍受独立 Job 上限约束，不能靠改全局值推定旧树已提额。
function limits(task: Task) {
  const global = effectiveMemoryBudget()
  const next = task.memoryBudget ?? global
  const registered = registeredMemoryBudgets(task.id)
  const ceiling = registered.reduce((a, b) => ({
    processGiB: Math.min(a.processGiB, b.processGiB), treeGiB: Math.min(a.treeGiB, b.treeGiB)
  }), next)
  return { global, next, registered, ceiling, pressure: isMemoryTight() }
}

function eligible(task: Task) {
  return !task.investigation && !task.suppressIssue && !task.deliveryTransferToTaskId &&
    !task.officeAgentId && !task.council && !task.consult && !task.meetingId
}

// 申请要跨越子单从运行到完成的状态变化。只绑定执行归属与工作内容，不绑定状态、事件或结果。
function scopeVersion(child: Task, parent: Task): string {
  return createHash('sha256').update(JSON.stringify([child, parent].map(t => [
    t.id, t.runId, t.executionOwner?.instance, t.executionOwner?.pid, t.executionOwner?.token,
    t.workVersion, t.dispatchId, t.relayProgress?.requirementVersion
  ]))).digest('hex')
}

function pending(child: Task | undefined, parent: Task) {
  const req = child?.memoryBudgetRequest
  if (!child || child.status !== 'done' || !eligible(child) || !isMemoryBudgetRequest(req) ||
    child.parentTaskId !== parent.id || effectiveDelegateOwner(child) !== parent.runId ||
    req.parentTaskId !== parent.id || req.parentRunId !== parent.runId || req.runId !== child.runId ||
    req.expiresAt <= Date.now() || req.scopeVersion !== scopeVersion(child, parent)) return
  return req
}

function approval(target: Task, budget: MemoryBudget, reason: string): PermissionRequest {
  const { next, registered } = limits(target)
  return {
    requestId: randomUUID(), toolName: '提高 Windows 内存额度', riskLevel: 'high',
    reason: `仅限任务 ${target.id}「${target.title.slice(0, 100)}」。预计提交峰值及申请上限为${describe(budget)}。` +
      `当前新树上限为${describe(next)}。提高额度可能耗尽系统内存，告急仍会暂停派单。申请理由：${reason}`,
    input: { taskId: target.id, next, registered, budget, reason },
    options: [
      { optionId: 'grant', name: '仅批准此任务', response: { decision: 'allow', scope: 'once' } },
      { optionId: 'reject', name: '拒绝', response: { decision: 'deny' } }
    ]
  }
}

export function createMemoryBudgetHandler(ctx: McpBindingContext, ports: MemoryBudgetPorts) {
  const { taskId, claim, expected } = ctx
  const { store } = ports
  const note = (text: string) => ports.note(taskId, text, expected)
  return async (call: MemoryBudgetCall, connectionSignal?: AbortSignal): Promise<MemoryBudgetResult> => {
    const live = ctx.getLiveContext()
    if (connectionSignal?.aborted || !live || !ports.isCurrentRun(claim) || !eligible(live.task) ||
      !['leader', 'worker', 'solo'].includes(live.host.roleKind)) return reject('当前运行无权申请内存额度')
    const actor = live.task
    const leader = live.host.roleKind === 'leader'
    const current = limits(actor)
    if (call.action === 'status') {
      const requests = leader ? store.list().flatMap(child => {
        const r = pending(child, actor)
        return r ? [{ childTaskId: child.id, requestId: r.requestId, budget: r.budget, reason: r.reason,
          expiresAt: r.expiresAt, requiresUser: !withinMemoryBudget(r.budget, current.ceiling),
          canFollowUp: ports.childFollowUpGate(child).ok }] : []
      }) : []
      return { ok: true, ...current, requests, supported: process.platform === 'win32' }
    }
    if (call.action === 'estimate') {
      const peak = parseMemoryBudget({ processGiB: call.processGiB, treeGiB: call.treeGiB })
      const fitsNewChild = withinMemoryBudget(peak, current.global)
      note(`内存峰值预估：${describe(peak)}，${fitsNewChild ? '未超出' : '超出'}新子单默认额度。依据：${call.reason}`)
      return { ok: true, ...current, peak, fitsNewChild, fitsTask: withinMemoryBudget(peak, current.ceiling), granted: false }
    }
    if (process.platform !== 'win32') return reject('仅 Windows 支持进程树内存额度')
    const hold = relayHold(store.list(), taskId)
    if (hold || (live.host.readOnlyWorkspace && !(actor.parentTaskId && call.action === 'request'))) return reject(hold ?? '只读任务不能调整额度')

    let target = actor
    let request: MemoryBudgetRequest | undefined
    let budget: MemoryBudget
    let reason: string
    if (call.action === 'decide') {
      const child = store.get(call.childTaskId)
      request = leader && child ? pending(child, actor) : undefined
      if (!child || !request || request.requestId !== call.requestId) return reject('申请已失效或不属于本次直接派单')
      if (call.approve) {
        const gate = ports.childFollowUpGate(child)
        if (!gate.ok) return reject(gate.reason ?? '该子单不能继续执行')
      }
      target = child
      budget = request.budget
      reason = request.reason
    } else {
      budget = parseMemoryBudget({ processGiB: call.processGiB, treeGiB: call.treeGiB })
      reason = call.reason.trim()
      if (!reason || reason.length > 1000) return reject('请提供申请理由和估算依据')
      if (actor.parentTaskId) {
        const owner = effectiveDelegateOwner(actor)
        const parent = store.get(actor.parentTaskId)
        if (!owner || parent?.status !== 'running' || parent.runId !== owner || !eligible(parent)) return reject('直接派单者已失效')
        const previous = actor.memoryBudgetRequest
        if (previous?.runId === claim.runId && previous.scopeVersion === scopeVersion(actor, parent) && previous.expiresAt > Date.now()) return reject('本轮已有待处理申请，请结束本轮并在报告中说明')
        const data: MemoryBudgetRequest = { requestId: randomUUID(), runId: claim.runId,
          parentTaskId: parent.id, parentRunId: owner, scopeVersion: scopeVersion(actor, parent),
          budget, reason, expiresAt: Date.now() + lifetime }
        const saved = store.updateIf(taskId, { ...expected, delegateOwnerRunId: owner }, { memoryBudgetRequest: data })
        if (!saved) return reject('申请未保存，运行已失效')
        note(`向直接派单者申请内存额度：${describe(budget)}。申请号 ${data.requestId}。理由：${reason}`)
        return { ok: true, pending: true, granted: false, requestId: data.requestId, expiresAt: data.expiresAt,
          nextStep: '尚未获批。请在正常报告中说明申请号并结束本轮，等派单者通过 status 核对、decide 审批和追问恢复。' }
      }
      if (live.host.roleKind === 'worker') return reject('找不到直接派单者')
    }

    if (busy.has(target.id)) return reject('该任务已有审批或调额操作在处理')
    busy.add(target.id)
    try {
      const needsUser = !request || !withinMemoryBudget(budget, current.ceiling)
      let granted = call.action !== 'decide' || call.approve
      if (granted && needsUser) {
        if (!ports.ask) return reject('当前宿主没有用户审批界面，额度未变')
        if (actor.parentTaskId) return reject('超出授权，请先向直接派单者申请本任务提额')
        const result = await ports.ask({ ...approval(target, budget, reason), connectionSignal })
        granted = result.decision === 'allow' && result.optionId === 'grant'
      }
      if (connectionSignal?.aborted || !ports.isCurrentRun(claim) || ctx.getLiveContext()?.host.roleKind !== live.host.roleKind) return reject('审批所属运行失效')
      // 授权提交点。等待用户期间任务可能已取消、换主、被追问或被撤回。
      const committed = store.transaction(tx => {
        const a = tx.get(taskId)
        const t = tx.get(target.id)
        if (!a || !t || a.status !== 'running' || a.runId !== claim.runId || !sameExecutionOwner(a.executionOwner, claim.owner) ||
          !eligible(a) || !eligible(t) || relayHold(tx.list(), t.id) || t.runId !== target.runId ||
          !sameExecutionOwner(t.executionOwner, target.executionOwner) || t.workVersion !== target.workVersion ||
          JSON.stringify(t.memoryBudget) !== JSON.stringify(target.memoryBudget)) return false
        if (request && (pending(t, a)?.requestId !== request.requestId ||
          JSON.stringify(t.memoryBudgetRequest) !== JSON.stringify(request) || (granted && !ports.childFollowUpGate(t).ok))) return false
        if (granted && !needsUser && !withinMemoryBudget(budget, limits(a).ceiling)) return false
        if (!granted && !request) return true
        return !!tx.update(t.id, { ...(request && { memoryBudgetRequest: undefined }), ...(granted && { memoryBudget: budget }) })
      })
      if (!committed) return reject('审批已过期或归属、任务状态已变化，未授权')
      ports.push(target.id)
      if (!granted) {
        note(`未批准 ${target.id} 的内存申请，额度不变。`)
        return { ok: true, granted: false, status: 'denied', nextStep: '未获批准或已超时，不能按新额度执行。' }
      }
      const applied = await applyTaskMemoryBudget(target.id, budget)
      const message = `任务 ${target.id} 已获${needsUser ? '用户' : '直接派单者'}批准，${describe(budget)}。已保存，确认更新 ${applied.updated} 棵专属进程树。` +
        (applied.ok ? '' : `未确认全部生效：${applied.error}。新启动的专属树使用新额度，共享服务不变。`)
      note(message)
      return { ok: true, granted: true, persisted: true, budget, applied, message,
        ...(request && { nextStep: '通过 followup_worker 追问原单继续，若现有作业未更新请先核对 status。' }) }
    } finally { busy.delete(target.id) }
  }
}
