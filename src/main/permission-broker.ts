import { randomUUID } from 'node:crypto'
import type { PermissionRequest } from '../shared/contracts'
import { matchesPermissionDecision, type PermissionDecision, type PermissionReply, type PublishedPermission } from '../shared/permission-protocol'
import { parsePermissionReply, permissionFingerprint, publishOption } from './permission-validation'

export type WorkVersion = string | number
export interface PermissionScope {
  runId: string
  turnId: string
  source: 'provider' | 'doom' | 'internal'
  signal?: AbortSignal
}

type Pending = {
  taskId: string
  identity: string
  workVersion: WorkVersion
  request: PublishedPermission
  original: PermissionRequest
  fingerprint: string
  scopeSignal?: AbortSignal
  connectionSignal?: AbortSignal
  cleanup(): void
  resolve(decision: PermissionDecision): void
  timer: NodeJS.Timeout
}

export class PermissionBroker {
  private pending = new Map<string, Pending>()
  private identities = new Map<string, string>
  // 同一连接同步替换同号请求时，适配器会在 ask 之前先撤销旧卡。仅保留本次调用栈内的提醒归属。
  private readonly justRevoked = new Set<string>()
  private taskVersions = new Map<string, WorkVersion>()
  private closed = false

  constructor(
    private readonly onRequest: (taskId: string, request: PublishedPermission) => void,
    /** 固定毫秒数或实时读取设置的取值函数（每次 ask 时取当前值，改设置无需重启） */
    private readonly timeoutMs: number | (() => number) = 5 * 60 * 1000,
    private readonly getWorkVersion?: (taskId: string) => WorkVersion | undefined,
    private readonly onAnswer?: (id: string, request: PermissionRequest, decision: PermissionDecision['decision']) => void,
    private readonly onFirstPending?: (taskId: string) => void
  ) {}

  private timeout(): number {
    return typeof this.timeoutMs === 'function' ? this.timeoutMs() : this.timeoutMs
  }

  pendingFor(taskId: string): PublishedPermission[] {
    return [...this.pending.values()].filter((pending) => pending.taskId === taskId).map((pending) => structuredClone(pending.request))
  }

  pendingAll(): Array<{ taskId: string; request: PublishedPermission }> {
    const snapshot: Array<{ taskId: string; request: PublishedPermission }> = []
    const now = Date.now()
    for (const [key, pending] of this.pending) {
      if (pending.request.expiresAt <= now) {
        this.settle(key, pending, { decision: 'deny' }, 'expired')
      } else if (pending.scopeSignal?.aborted || pending.connectionSignal?.aborted) {
        this.settle(key, pending, { decision: 'deny' }, 'cancelled')
      } else if (!this.isCurrent(pending)) {
        this.settle(key, pending, { decision: 'deny' }, 'invalidated')
      } else if (this.pending.get(key) === pending) {
        snapshot.push({ taskId: pending.taskId, request: structuredClone(pending.request) })
      }
    }
    return snapshot
  }

  private isCurrent(pending: Pending): boolean {
    try {
      const current = this.getWorkVersion ? this.getWorkVersion(pending.taskId) : this.taskVersions.get(pending.taskId)
      return current === pending.workVersion && pending.original.connectionSignal === pending.connectionSignal &&
        !pending.connectionSignal?.aborted && !pending.scopeSignal?.aborted && permissionFingerprint(pending.original) === pending.fingerprint
    } catch { return false }
  }

  /** Refresh only tasks with pending requests; never traverse tasks when idle. */
  refreshPending(affected?: (taskId: string) => boolean) {
    if (!this.getWorkVersion || this.pending.size === 0) return
    for (const taskId of new Set([...this.pending.values()].map((entry) => entry.taskId))) {
      if (affected && !affected(taskId)) continue
      this.setWorkVersion(taskId, this.getWorkVersion(taskId) ?? 'denied')
    }
  }

  private publish(taskId: string, request: PublishedPermission) {
    try { this.onRequest(taskId, request) }
    catch { /* A missing renderer can recover pending requests through the snapshot API. */ }
  }

  private settle(key: string, pending: Pending, decision: PermissionDecision, resolution: NonNullable<PublishedPermission['resolution']>) {
    if (this.pending.get(key) !== pending) return
    this.pending.delete(key)
    this.identities.delete(pending.identity)
    clearTimeout(pending.timer)
    pending.cleanup()
    pending.resolve(decision)
    // Finish replacement/cancellation before observers can reenter the broker.
    queueMicrotask(() => this.publish(pending.taskId, structuredClone({ ...pending.request, resolution })))
  }

  /** Update the current content version and invalidate older pending requests. */
  setWorkVersion(taskId: string, version: WorkVersion) {
    const previous = this.taskVersions.get(taskId)
    this.taskVersions.set(taskId, version)
    if (previous !== undefined && previous !== version) this.invalidateTask(taskId, version)
  }

  setTaskWorkVersion(taskId: string, version: WorkVersion) {
    this.setWorkVersion(taskId, version)
  }

  updateTaskVersion(taskId: string, version: WorkVersion) {
    this.setWorkVersion(taskId, version)
  }

  /** Alias used by lifecycle callers when a task snapshot changes. */
  invalidateTask(taskId: string, version?: WorkVersion) {
    if (version !== undefined) this.taskVersions.set(taskId, version)
    for (const [key, pending] of [...this.pending]) {
      if (pending.taskId !== taskId) continue
      if (version !== undefined && pending.workVersion === version) continue
      this.settle(key, pending, { decision: 'deny' }, 'invalidated')
    }
  }

  ask(taskId: string, request: PermissionRequest, workVersion?: WorkVersion,
    scope: PermissionScope = { runId: '', turnId: '', source: 'internal' }): Promise<PermissionDecision> {
    const deny = (): Promise<PermissionDecision> => Promise.resolve({ decision: 'deny' })
    const { requestId, connectionId, connectionSignal, toolName, reason, riskLevel, input } = request
    if (this.closed || scope.signal?.aborted || connectionSignal?.aborted) return deny()
    if (connectionSignal !== undefined && !(connectionSignal instanceof AbortSignal)) return deny()
    if (!(typeof requestId === 'string' || Number.isFinite(requestId)) ||
      (connectionId !== undefined && (typeof connectionId !== 'string' || !connectionId.trim()))) return deny()
    // JSON tuples preserve numeric IDs and delimiters. Internal approvals have their own namespace.
    const identity = JSON.stringify([taskId, scope.runId, scope.turnId, scope.source, connectionId, requestId])
    const snapshot = workVersion ?? request.workVersion ?? this.getWorkVersion?.(taskId) ?? this.taskVersions.get(taskId) ?? '0'
    this.setWorkVersion(taskId, snapshot)
    const firstPending = this.onFirstPending && !this.justRevoked.has(identity) && ![...this.pending.values()].some(entry => entry.taskId === taskId)
    const previousId = this.identities.get(identity)
    const previous = previousId && this.pending.get(previousId)
    if (previous) this.settle(previous.request.brokerId, previous, { decision: 'deny' }, 'invalidated')

    let fingerprint: string
    let published: PublishedPermission
    const timeout = this.timeout()
    try {
      if (![toolName, reason, riskLevel].every(field => typeof field === 'string')) return deny()
      fingerprint = permissionFingerprint(request)
      if (new Set(request.options.map(option => option.optionId)).size !== request.options.length) return deny()
      const options = request.options.map(publishOption).filter(option => option !== undefined)
      if (request.options.length && !options.length) return deny()
      const requestedAt = Date.now()
      published = {
        brokerId: randomUUID(), requestToken: randomUUID(), requestedAt, expiresAt: requestedAt + timeout,
        toolName, reason, riskLevel, ...(input !== undefined ? { input: structuredClone(input) } : {}), options
      }
    } catch { return deny() }

    return new Promise(resolve => {
      const key = published.brokerId
      const cancel = () => {
        if (connectionSignal?.aborted) {
          this.justRevoked.add(identity)
          queueMicrotask(() => this.justRevoked.delete(identity))
        }
        this.settle(key, pending, { decision: 'deny' }, 'cancelled')
      }
      const signals = new Set([scope.signal, connectionSignal])
      const pending: Pending = {
        taskId, identity, workVersion: snapshot, request: published, original: request, fingerprint,
        scopeSignal: scope.signal, connectionSignal, resolve,
        timer: setTimeout(() => this.settle(key, pending, { decision: 'deny' }, 'expired'), timeout),
        cleanup: () => { for (const signal of signals) signal?.removeEventListener('abort', cancel) }
      }
      this.pending.set(key, pending)
      this.identities.set(identity, key)
      for (const signal of signals) {
        if (signal?.aborted) return cancel()
        signal?.addEventListener('abort', cancel, { once: true })
      }
      this.publish(taskId, structuredClone(published))
      if (firstPending && this.pending.get(key) === pending) {
        try { this.onFirstPending?.(taskId) } catch { /* 通知不可用时仍可在任务详情审批 */ }
      }
    })
  }

  resolve(reply: PermissionReply) {
    const invalid = { ok: false, error: '权限响应无效' }
    if (arguments.length !== 1) return invalid
    let parsed: PermissionReply
    try { parsed = parsePermissionReply(reply) } catch { return invalid }
    const { brokerId, requestToken, decision } = parsed
    const pending = this.pending.get(brokerId)
    if (!pending || requestToken !== pending.request.requestToken) return invalid
    if (pending.request.expiresAt <= Date.now()) {
      this.settle(brokerId, pending, { decision: 'deny' }, 'expired')
      return { ok: false, error: '权限请求已超时并拒绝' }
    }
    if (!this.isCurrent(pending)) {
      this.settle(brokerId, pending, { decision: 'deny' }, 'invalidated')
      return { ok: false, error: '权限请求已失效，请重新选择' }
    }
    try {
      if (!matchesPermissionDecision(pending.original.options, decision) ||
        !matchesPermissionDecision(pending.request.options, decision)) return invalid
    } catch {
      this.settle(brokerId, pending, { decision: 'deny' }, 'invalidated')
      return invalid
    }
    if (this.pending.get(brokerId) !== pending) return invalid
    this.settle(brokerId, pending, decision, 'answered')
    this.onAnswer?.(pending.taskId, pending.original, decision.decision)
    return { ok: true }
  }

  cancelTask(taskId: string) {
    for (const [key, pending] of [...this.pending]) {
      if (pending.taskId !== taskId) continue
      this.settle(key, pending, { decision: 'deny' }, 'cancelled')
    }
  }

  /** 任务删除后连同内容版本一起清掉；cancelTask 只拒绝在途请求，任务还可能重跑 */
  forgetTask(taskId: string) {
    this.cancelTask(taskId)
    this.taskVersions.delete(taskId)
  }

  shutdown() {
    this.closed = true
    for (const [key, pending] of [...this.pending]) {
      this.settle(key, pending, { decision: 'deny' }, 'cancelled')
    }
    this.taskVersions.clear()
  }
}
