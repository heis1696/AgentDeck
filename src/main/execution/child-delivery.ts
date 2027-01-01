import {
  effectiveDelegateOwner, effectiveDispatchRecordOwner, normalizeDispatchDeliveryId,
  type DispatchDeliveryIdentity, type DispatchRecordChannel, type DispatchTaskType
} from '../../shared/dispatch-identity'
import { deriveWorkspaceKeySync, resolveActiveSubordinates } from '../../shared/team-evolution'
import { isSystemAgent } from '../../shared/triage'
import type { Task, TaskBorrowMeta } from '../../shared/types'
import { isOfficeTask } from '../agent-sessions'
import type { AgentLike, DelegateCall } from '../collab-types'
import { resolveTeamCollabRoster } from '../team-collab/roster'
import {
  dispatchDigest, dispatchLeaderVersion, prepareDispatchPayload, type DispatchDeliveryLookup,
  type DispatchDeliveryMatch, type StoredDispatchDelivery
} from '../dispatch-delivery'
import type { TaskExpectation } from '../store'

export interface DispatchAcceptInput {
  taskId: string
  originRunId: string
  channel: DispatchRecordChannel
  borrowId?: string
  to: string
  agentId?: string
  requestKeyAgentId: string
  prompt: string
  taskType?: DispatchTaskType
  writeScope?: readonly string[]
}

export interface DispatchAcceptedIdentity extends Partial<DispatchDeliveryIdentity> {
  dispatchId: string
  requestSpanId: string
  segmentId: string
  batchId: string
}

export type DispatchDeliveryAdmission =
  | { kind: 'accepted'; identity: DispatchAcceptedIdentity & DispatchDeliveryIdentity }
  | Exclude<DispatchDeliveryLookup, { kind: 'new' }>
  | { kind: 'unavailable' }

export interface DispatchTelemetryPort {
  recordAccepted(input: DispatchAcceptInput): DispatchAcceptedIdentity | null
  acceptDelivery(input: DispatchAcceptInput, delivery: DispatchDeliveryMatch & { leaderVersion: string; expected: TaskExpectation }): DispatchDeliveryAdmission
  recordLinked(taskId: string, requestSpanId: string, dispatchId: string, childTaskId: string, linkedAt: number): void
  recordBuildFailed(taskId: string, requestSpanId: string, dispatchId: string, failReason?: string): void
  recordAbandoned(taskId: string, requestSpanId: string, dispatchId: string, reason?: string): void
  recordGuardRejection(taskId: string, requestSpanId: string, reason: string, at: number): void
  recordDedupHit(taskId: string, requestSpanId: string | undefined, childTaskId: string, dispatchId?: string): void
}

export type DispatchDeliveryFailure = 'build_failed' | 'abandoned' | 'uncertain'

export interface AcceptSnapshot extends Partial<DispatchDeliveryIdentity> {
  dispatchId?: string
  requestSpanId?: string
  worker?: string
  deduplicated?: boolean
  adopted?: true
  warnings?: string[]
  alreadyDelivered?: boolean
  receiptOnly?: boolean
  legacy?: boolean
  pending?: boolean
  error?: string
  deliveryState?: DispatchDeliveryFailure
}

export interface SpawnObservation {
  snapshot?: AcceptSnapshot
  taskId: string
  runId?: string
  settled: boolean
}

/** A tool call holds its own observation even if a later call takes the mutex. */
export class DispatchAcceptSnapshots {
  private readonly byKey = new Map<string, SpawnObservation>()
  private readonly byCall = new WeakMap<DelegateCall, SpawnObservation>()

  start(call: DelegateCall, key: string, taskId: string, runId: string | undefined, inFlight: boolean): SpawnObservation {
    const existing = inFlight ? this.byKey.get(key) : undefined
    if (existing) {
      this.byCall.set(call, existing)
      return existing
    }
    if (this.byKey.size >= 512) {
      for (const [id, entry] of this.byKey) {
        if (entry.settled) this.byKey.delete(id)
        if (this.byKey.size < 384) break
      }
    }
    const entry = { taskId, runId, settled: false }
    this.byKey.set(key, entry)
    this.byCall.set(call, entry)
    return entry
  }

  peek(key: string | DelegateCall): AcceptSnapshot | undefined {
    const snapshot = (typeof key === 'string' ? this.byKey.get(key) : this.byCall.get(key))?.snapshot
    return snapshot && { ...snapshot, ...(snapshot.warnings ? { warnings: [...snapshot.warnings] } : {}) }
  }

  clear(taskId: string, runId?: string): void {
    for (const [key, entry] of this.byKey) {
      if (entry.taskId === taskId && entry.settled && (runId === undefined || entry.runId === runId)) this.byKey.delete(key)
    }
  }
}

export interface ChildDispatchOptions {
  allowBorrowedTarget?: boolean
  borrow?: TaskBorrowMeta
}

/** Kept for Prompt XML, approved borrow and tasks created before span tracking. */
export function computeSpawnMutexKey(
  taskId: string, call: Pick<DelegateCall, 'to' | 'prompt'>, runId: string | undefined,
  opts?: { borrow?: Pick<TaskBorrowMeta, 'borrowId'> }
): string {
  if (opts?.borrow) return `borrow:${opts.borrow.borrowId}`
  return runId ? `delegate:${dispatchDigest([taskId, runId, call.to, call.prompt])}` : `${taskId}\n${call.to}\n${call.prompt}`
}

const rejectionKeys = new WeakMap<object, string>()

export function rememberDispatchRejectionKey(call: DelegateCall, key: string): void {
  rejectionKeys.set(call, key)
}

export function dispatchRejectionKey(call: Pick<DelegateCall, 'to' | 'prompt'>): string {
  return rejectionKeys.get(call) ?? `${call.to}\n${call.prompt}`
}

export function readChildDispatchVersion(task: Task, get: (taskId: string) => Task | undefined): string {
  const rootId = task.relayProgress?.rootTaskId
  return dispatchLeaderVersion(task, rootId && rootId !== task.id ? get(rootId) : undefined)
}

export function resolveChildDelivery(
  task: Task, call: DelegateCall, team: AgentLike[], getExtra: ((me: AgentLike | undefined, subs: AgentLike[]) => AgentLike[]) | undefined,
  get: (taskId: string) => Task | undefined, opts?: ChildDispatchOptions
) {
  const me = team.find((agent) => agent.id === task.agentId)
  const workspaceKey = deriveWorkspaceKeySync(task.workdir, task.worktree?.repoDir)
  // 联合攻坚统一名单：root=自有队员+有效受邀队长、captain=自有队员剔除其他队长、worker=空；普通任务走原解析。
  // 协同任务关闭临时借调名单（getExtra）与 allowBorrowedTarget 旁路。
  const collab = resolveTeamCollabRoster({ task, team, workspaceKey, getRootTask: (id) => get(id) })
  const subs = collab.subs ?? resolveActiveSubordinates(me, team, workspaceKey, { excludeSystemAgents: true })
  subs.push(...(collab.blockBorrow ? [] : (getExtra?.(me, subs).filter((agent) => !isSystemAgent(agent)) ?? [])))
  // 队长按名字精确区分：普通任务保留后端兜底；协同任务的后端兜底跳过项目队长，避免同后端误派
  let target = subs.find((agent) => agent.name.toLowerCase() === call.to.toLowerCase())
  if (!target) {
    target = collab.role === 'none'
      ? subs.find((agent) => agent.backend.toLowerCase() === call.to.toLowerCase())
      : subs.find((agent) => agent.backend.toLowerCase() === call.to.toLowerCase() && !collab.captainIdSet.has(agent.id))
  }
  if (!target && opts?.allowBorrowedTarget && !collab.blockBorrowedTarget) {
    const pool = team.filter((agent) => agent.id !== me?.id && !isSystemAgent(agent))
    target = pool.find((agent) => agent.id === opts.borrow?.targetAgentId)
      ?? pool.find((agent) => agent.name.toLowerCase() === call.to.toLowerCase())
  }
  if (target) target = { ...target }
  const effectiveBorrow: TaskBorrowMeta | undefined = opts?.borrow ? { ...opts.borrow } : (target?.temporaryForIssue ? {
    borrowId: target.sourceBorrowId || `brw_issue_${target.id}`,
    parentTaskId: task.id,
    mode: target.borrowMode ?? (target.sharedWorkspace ? 'readonly' : 'edit'),
    targetAgentId: target.id,
    targetName: target.name,
    ...(me?.name ? { sourceAgentName: me.name } : {}),
    grant: 'once'
  } : undefined)
  const parent = task.parentTaskId ? get(task.parentTaskId) : undefined
  const exempt = Boolean(opts?.borrow || isOfficeTask(task) || task.meetingId || (parent && (isOfficeTask(parent) || parent.meetingId)))
  const durable = !exempt && (call.deliveryId !== undefined
    || (task.delegationTransport === 'mcp' && (task.status === 'running' || !!task.requestSpanId?.trim())))
  const leaderVersion = readChildDispatchVersion(task, get)
  return {
    me, subs, target, effectiveBorrow, exempt, durable, leaderVersion,
    payload: target && prepareDispatchPayload(call, task, leaderVersion, target, !!me?.sharedWorkspace, effectiveBorrow),
    deliveryId: normalizeDispatchDeliveryId(call.deliveryId)
  }
}

export function replayDispatchReceipt(
  taskId: string, originRunId: string | undefined, record: StoredDispatchDelivery, identity: DispatchDeliveryIdentity,
  allTasks: Task[], inFlight: boolean
): { snapshot: AcceptSnapshot; child?: Task; recoverHolding?: Task; repairLink?: boolean } {
  const { dispatchId, requestSpanId } = record
  const receipt = { ...identity, dispatchId, requestSpanId, worker: record.to, deduplicated: true as const }
  const matches = allTasks.filter((child) => child.parentTaskId === taskId && child.dispatchId === dispatchId)
  const child = matches.length === 1 ? matches[0] : undefined
  const liveRecord = 'channel' in record ? record : undefined
  const sameOwner = child && effectiveDelegateOwner(child) === originRunId
    && liveRecord && effectiveDispatchRecordOwner(liveRecord) === originRunId
  const adopted = sameOwner && liveRecord.adoptions?.some((item) => item.toRunId === originRunId)
  if (!record.isolated && matches.length <= 1 && (!record.childTaskId || record.childTaskId === child?.id)) {
    if (inFlight && record.state === 'accepted') return { snapshot: { ...receipt, pending: true } }
    if (child && record.state !== 'abandoned') {
      const snapshot: AcceptSnapshot = {
        ...receipt,
        ...(adopted ? { adopted: true } : {}),
        receiptOnly: !sameOwner || !!child.delegateDeliveredAt || child.status === 'cancelled' || !!liveRecord?.barrier
          || !!child.deliveryTransferToTaskId
      }
      if (child.dispatchHold !== true) return { snapshot, child, repairLink: !!sameOwner && record.state !== 'linked' }
      if (!snapshot.receiptOnly && child.status === 'queued' && !child.parked && !child.gitOperation) return { snapshot, recoverHolding: child }
    }
  }
  const failed = matches.length === 0 && !record.isolated
    && (record.state === 'build_failed' || record.state === 'abandoned')
  return { snapshot: {
    ...receipt,
    deliveryState: failed ? record.state as DispatchDeliveryFailure : 'uncertain',
    error: failed
      ? record.failReason || `派单 ${dispatchId} 已结束且未交付子单`
      : `旧派单 ${dispatchId} 尚未核实子单或归属，请核对原派单；本次未重复建单`
  } }
}

export interface SpawnCollectContext {
  phase: 'inactive' | 'guard_rejected' | 'existing' | 'recovering' | 'recovery_failed' | 'accepted' | 'build_failed' | 'abandoned'
  requestSpanId?: string
  accepted?: DispatchAcceptedIdentity
  guardReason?: string
  failReason?: string
  existingChildId?: string
  existingDispatchId?: string
  closeChildId?: string
  writeScopeReservationKey?: string
}

export function settleSpawnCollection(
  telemetry: DispatchTelemetryPort | undefined,
  taskId: string,
  collect: SpawnCollectContext,
  returnedChild: Task | null,
  thrownError: unknown,
  hasThrown: boolean
): void {
  if (!telemetry) return
  try {
    if (collect.phase === 'inactive') return
    if (collect.phase === 'guard_rejected') {
      if (collect.requestSpanId && collect.guardReason) {
        telemetry.recordGuardRejection(taskId, collect.requestSpanId, collect.guardReason, Date.now())
      }
      return
    }
    if (collect.phase === 'existing') {
      if (collect.existingChildId) {
        telemetry.recordDedupHit(taskId, collect.requestSpanId, collect.existingChildId, collect.existingDispatchId)
      }
      return
    }
    if (collect.phase === 'recovering' || collect.phase === 'recovery_failed') {
      const existingDispatchId = collect.existingDispatchId?.trim()
      if (!existingDispatchId) return
      const spanId = collect.requestSpanId ?? ''
      if (hasThrown) {
        const msg = thrownError instanceof Error ? thrownError.message : String(thrownError)
        telemetry.recordBuildFailed(taskId, spanId, existingDispatchId, `恢复调度异常（${msg}）`)
        return
      }
      if (collect.phase === 'recovery_failed') {
        telemetry.recordBuildFailed(taskId, spanId, existingDispatchId, collect.failReason || '恢复调度失败')
        return
      }
      if (returnedChild) {
        telemetry.recordLinked(taskId, spanId, existingDispatchId, returnedChild.id, Date.now())
      } else {
        telemetry.recordBuildFailed(taskId, spanId, existingDispatchId, collect.failReason || '恢复调度失败')
      }
      return
    }
    if (!collect.accepted) return
    const { dispatchId, requestSpanId } = collect.accepted
    if (hasThrown) {
      const msg = thrownError instanceof Error ? thrownError.message : String(thrownError)
      telemetry.recordBuildFailed(taskId, requestSpanId, dispatchId, `建单异常（${msg}）`)
      return
    }
    if (returnedChild) {
      const childDispatchId = returnedChild.dispatchId?.trim()
      if (childDispatchId && childDispatchId !== dispatchId) {
        telemetry.recordAbandoned(taskId, requestSpanId, dispatchId, `同键子单已由其他记录创建（${childDispatchId}）`)
        telemetry.recordLinked(taskId, requestSpanId, childDispatchId, returnedChild.id, Date.now())
      } else {
        telemetry.recordLinked(taskId, requestSpanId, dispatchId, returnedChild.id, Date.now())
      }
      return
    }
    if (collect.phase === 'build_failed' || collect.failReason) {
      telemetry.recordBuildFailed(taskId, requestSpanId, dispatchId, collect.failReason)
    } else {
      telemetry.recordAbandoned(taskId, requestSpanId, dispatchId)
    }
  } catch {
    // 旁路结算异常隔离，绝不影响建单结果
  }
}
