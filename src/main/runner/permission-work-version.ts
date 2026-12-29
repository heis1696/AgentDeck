import { pendingGuidance } from '../relay-gate'
import { createHash } from 'node:crypto'
import type { TaskStore } from '../store'
import type { Task } from '../../shared/types'
import type { PermissionRequest } from '../../shared/contracts'
import type { PermissionBroker, PermissionScope } from '../permission-broker'
import { permissionAction, type PermissionDecision } from '../../shared/permission-protocol'
import { permissionFingerprint } from '../permission-validation'

const identity = (owner: Task['executionOwner']) => owner && [owner.pid, owner.instance, owner.token]

type PolicyContext = {
  workspaceKind: string; workspaceKey: string; readOnlyWorkspace: boolean
  roleKind: string; activeRules: unknown
}

/** Only execution identity and policy inputs; no event or result log traversal. */
export function permissionWorkVersion(task: Task, host: PolicyContext, claim: unknown, options: unknown, ancestors: unknown = []): string {
  return createHash('sha256').update(JSON.stringify({
    title: task.title, prompt: task.prompt, workdir: task.workdir, backend: task.backend,
    agentId: task.agentId, handoff: task.handoff, workVersion: task.workVersion,
    runId: task.runId, owner: identity(task.executionOwner), claim, status: task.status,
    parentTaskId: task.parentTaskId, dispatchId: task.dispatchId,
    delegateOwnerRunId: task.delegateOwnerRunId, delegateSourceRunId: task.delegateSourceRunId,
    transfer: task.transfer, continuesFrom: task.continuesFrom,
    requirementVersion: task.relayProgress?.requirementVersion, relayControl: task.relayControl,
    relayState: task.relayProgress?.state, relayGuard: task.relayGuard,
    workspaceKind: host.workspaceKind, workspaceKey: host.workspaceKey,
    readOnlyWorkspace: host.readOnlyWorkspace, roleKind: host.roleKind, activeRules: host.activeRules,
    worktree: task.worktree, borrow: task.borrow, options, ancestors
  })).digest('hex')
}

/** Last synchronous gate before returning the answer to the provider callback. */
export function permissionFinalDecision<T extends PermissionDecision>(
  result: T, expected: string, current: () => string, request: PermissionRequest, snapshot: string
): T | { decision: 'deny' } {
  try {
    if (result.decision !== 'deny' && (current() !== expected || permissionFingerprint(request) !== snapshot)) return { decision: 'deny' }
    return result
  } catch { return { decision: 'deny' } }
}

export interface PermissionPorts {
  getTask(id: string): Task | undefined
  host(task: Task): PolicyContext | undefined
  claim(id: string): { runId: string } | undefined
  options(): unknown
  broker: PermissionBroker
  begin(id: string, req: PermissionRequest): void
  end(id: string, req: PermissionRequest): void
}

/** Re-read task and ancestor policy at approval boundaries. */
export function permissionPolicy(id: string, ports: PermissionPorts): { version: string; readOnly: boolean } {
  const denied = { version: 'denied', readOnly: true }
  try {
    const task = ports.getTask(id)
    if (!task) return denied
    const host = ports.host(task)
    if (!host) return denied
    const ancestors: unknown[] = []
    const seen = new Set([id])
    let current: Task = task
    while (current.parentTaskId) {
      if (seen.has(current.parentTaskId) || seen.size >= 32) return denied
      seen.add(current.parentTaskId)
      const parent = ports.getTask(current.parentTaskId)
      if (!parent) return denied
      const record = parent.dispatchLedger?.records?.find((item) =>
        (current.dispatchId && item.dispatchId === current.dispatchId) || item.childTaskId === current.id)
      ancestors.push({ id: parent.id, runId: parent.runId, owner: identity(parent.executionOwner),
        status: parent.status, workVersion: parent.workVersion, transfer: parent.transfer,
        relayControl: parent.relayControl, relayGuard: parent.relayGuard, relayProgress: parent.relayProgress && {
          state: parent.relayProgress.state, requirementVersion: parent.relayProgress.requirementVersion
        }, writeScope: record?.writeScope })
      if (isStopped(parent)) return denied
      current = parent
    }
    if (isStopped(task)) return denied
    return { version: permissionWorkVersion(task, host, ports.claim(id), ports.options(), ancestors), readOnly: host.readOnlyWorkspace }
  } catch { return denied }
}

function isStopped(task: Task): boolean {
  return !!task.deliveryTransferToTaskId || pendingGuidance(task) || task.relayGuard?.decision === 'pause' || task.relayControl === 'pause' || task.relayControl === 'stop' ||
    task.relayProgress?.state === 'paused' || task.relayProgress?.state === 'stopped'
}

/** Fixed provider read tools only. Shell and unknown tools cannot establish read-only behavior. */
export function isReadOnlyPermission(req: PermissionRequest): boolean {
  return ['Read', 'Glob', 'Grep', 'read_file', 'list_directory', 'search_files'].includes(req.toolName)
}

export function automaticPermission(req: PermissionRequest): PermissionDecision {
  const option = req.options.find(item => permissionAction(item) === 'allow')
  if (option) return { decision: 'allow', optionId: option.optionId }
  return req.options.length ? { decision: 'deny' } : { decision: 'allow' }
}

export function askExternalPermission(id: string, req: PermissionRequest, ports: PermissionPorts,
  scope?: PermissionScope): Promise<PermissionDecision> {
  const policy = permissionPolicy(id, ports)
  // DSH exposes a free-form ACP title, not an authoritative tool identity.
  if (policy.version === 'denied' || (policy.readOnly && (ports.getTask(id)?.backend === 'dsh' || !isReadOnlyPermission(req)))) return Promise.resolve({ decision: 'deny' })
  const runId = ports.claim(id)?.runId ?? ports.getTask(id)?.runId ?? ''
  if (scope && scope.runId !== runId) return Promise.resolve({ decision: 'deny' })
  const connectionSignal = req.connectionSignal
  let snapshot: string
  try { snapshot = permissionFingerprint(req) } catch { return Promise.resolve({ decision: 'deny' }) }
  ports.begin(id, req)
  return ports.broker.ask(id, req, policy.version, scope ?? { runId, turnId: '', source: 'internal' })
    .finally(() => ports.end(id, req))
    .then((result) => permissionFinalDecision(result, policy.version, () =>
      scope?.signal?.aborted || connectionSignal?.aborted || req.connectionSignal !== connectionSignal
        ? 'denied' : permissionPolicy(id, ports).version, req, snapshot))
}

/** A task push only refreshes permissions for that task and its descendants. */
export function permissionDependsOn(id: string, changed: string, getTask: (id: string) => Task | undefined): boolean {
  const seen = new Set<string>()
  while (id && !seen.has(id) && seen.size < 32) {
    if (id === changed) return true
    seen.add(id)
    const task = getTask(id)
    if (!task) return true
    id = task.parentTaskId ?? ''
  }
  return !!id
}

/** Only a user's actual answer counts. Replacement, expiry and stale tokens
 * are not denials. Never store approval arguments in the relay record. */
export function recordRelayPermission(store: TaskStore, id: string, req: PermissionRequest,
  decision: PermissionDecision['decision'], push: (id: string) => void) {
  if (decision === 'answer' || decision === 'leave') return
  const actor = store.get(id)
  if (!actor || actor.status !== 'running' || actor.goalId || (!actor.relayProgress && !actor.parentTaskId)) return
  const changed = store.transaction(tx => {
    let root = tx.get(id)
    if (root?.runId !== actor.runId || root?.status !== 'running') return
    const seen = new Set<string>()
    while (root.parentTaskId) {
      if (seen.has(root.id)) return
      seen.add(root.id)
      const parent = tx.get(root.parentTaskId)
      if (!parent || parent.status !== 'running' || parent.runId !== (root.delegateOwnerRunId ?? root.delegateSourceRunId)) return
      root = parent
    }
    if (!root.relayProgress || isStopped(root) || root.goalId) return
    const fingerprint = 'denied:' + createHash('sha256').update(JSON.stringify([
      root.relayProgress.requirementVersion, actor.workdir, req.toolName, req.input
    ])).digest('hex')
    const repeated = root.relayGuard?.fingerprint === fingerprint
    if (decision !== 'deny' && !repeated) return
    const relayGuard: Task['relayGuard'] = decision !== 'deny' ? undefined : {
      fingerprint, decision: repeated ? 'pause' : 'continue',
      reason: repeated ? '同一操作再次被拒绝，已暂停施工。请调整方案或重新确认权限。' : '用户拒绝了该操作，不能用新会话绕过审批。'
    }
    const updated = tx.update(root.id, { relayGuard, ...(relayGuard?.decision === 'pause' ? { relayControl: 'pause', relayIntent: undefined } : {}) })
    return updated?.id
  })
  if (changed) push(changed)
}
