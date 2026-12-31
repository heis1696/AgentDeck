import { agyParallel } from '../shared/platform-support'
import { agySchedulingVersion } from './backends/agy/locator'
import type { Task } from '../shared/types'
import { relayHold } from './relay-gate'
import { transferredWorkerIds } from './relay-safety'

export interface SchedulerLimits {
  concurrency: number
  workerConcurrency?: number
}

interface SchedulerSlot {
  taskId: string
  worker: boolean
  yielded: boolean
  external?: boolean
  agentId?: string
  runId?: string
  reclaim?: { promise: Promise<boolean>; resolve: (acquired: boolean) => void; signal?: AbortSignal; onAbort?: () => void }
}

interface ExternalWaiter {
  taskId: string
  agentId: string
  worker: boolean
  signal?: AbortSignal
  onAbort: () => void
  resolve: (release: (() => void) | undefined) => void
}

/** Queues normal tasks and delegated workers without knowing execution details. */
export class Scheduler {
  private runningNormal = 0
  private runningWorkers = 0
  private pumping = false
  /** 按次发射（entry 对象身份）跟踪槽位：挂起等待让槽，取消/异常退出时按身份收口 */
  private readonly activeSlots = new Map<string, SchedulerSlot>()
  private readonly allSlots = new Set<SchedulerSlot>()
  private readonly externalWaiters: ExternalWaiter[] = []

  constructor(
    private readonly listTasks: () => Task[],
    private readonly limits: () => SchedulerLimits,
    private readonly run: (taskId: string) => Promise<void>,
    private readonly agentLimit: (agentId: string) => number | undefined = () => undefined,
    /** 系统内存告急：有任务在跑时不再放行新任务；空闲时照常放行，避免读数偏高导致永远不派单 */
    private readonly paused: () => boolean = () => false
  ) {}

  enqueue() {
    this.pump()
  }

  private pump(resumeOnly = false) {
    if (this.pumping) return
    this.pumping = true
    try {
      // Resumptions have priority over new work for the same agent. Other
      // agents can still use either pool while a resumption is blocked.
      for (const [taskId, entry] of this.activeSlots) {
        if (entry.reclaim && this.canRunAgent(entry.agentId)) {
          this.reclaimSlot(taskId)
        }
      }
      for (const waiter of [...this.externalWaiters]) {
        if ([...this.allSlots].some((slot) => slot.taskId === waiter.taskId) || !this.canRunAgent(waiter.agentId)) continue
        this.removeExternalWaiter(waiter)
        const entry: SchedulerSlot = { taskId: waiter.taskId, worker: waiter.worker, agentId: waiter.agentId, yielded: false, external: true }
        this.activeSlots.set(waiter.taskId, entry)
        this.allSlots.add(entry)
        waiter.resolve(() => {
          if (this.activeSlots.get(waiter.taskId) !== entry) return
          this.finishReclaim(entry, false)
          this.activeSlots.delete(waiter.taskId)
          this.allSlots.delete(entry)
          // A follow-up doesn't free a global slot. Only wake the queue if it
          // could have been holding back this Agent, a rerun or a handoff.
          const unblocksQueue = this.listTasks().some((task) => task.status === 'queued' && (
            task.id === waiter.taskId || task.continuesFrom === waiter.taskId ||
            (task.agentId === waiter.agentId && this.agentLimit(waiter.agentId) !== undefined)
          ))
          this.pump(!unblocksQueue)
        })
      }
      if (resumeOnly) return
      const { concurrency, workerConcurrency } = this.limits()
      const tasks = this.listTasks()
      const transferred = transferredWorkerIds(tasks)
      const active = new Set(tasks.filter((task) => task.status === 'queued' || task.status === 'running').map((task) => task.id))
      for (const entry of this.allSlots) active.add(entry.taskId)
      const queued = tasks
        // dispatchHold：归属绑定+登记核实未完成的委派子单，自创建起对调度器不可见
        .filter((task) => task.status === 'queued' && !task.parked && !task.dispatchHold && task.gitOperation === undefined && !transferred.has(task.id) && !relayHold(tasks, task.id)
          && !(task.transfer && task.pendingQuestion?.status === 'pending'))
        // A handoff may be created before its source finishes asynchronous
        // finalization. Spare concurrency must not overlap those phases.
        .filter((task) => !task.continuesFrom || !active.has(task.continuesFrom))
        .sort((a, b) => a.createdAt - b.createdAt)
      const normal = queued.filter((task) => !task.parentTaskId)
      const workers = queued.filter((task) => !!task.parentTaskId)
      const launchAvailable = (queue: Task[], worker: boolean, limit: number) => {
        while ((worker ? this.runningWorkers : this.runningNormal) < Math.max(1, limit)) {
          const index = queue.findIndex((task) => this.canLaunchTask(task, tasks) && this.canRunAgent(task.agentId))
          if (index < 0 || (this.runningNormal + this.runningWorkers > 0 && this.paused())) break
          this.launch(queue.splice(index, 1)[0], worker)
        }
      }
      launchAvailable(normal, false, concurrency)
      launchAvailable(workers, true, workerConcurrency ?? concurrency)
    } finally {
      this.pumping = false
    }
  }

  private launch(task: Task, worker: boolean) {
    const entry: SchedulerSlot = { taskId: task.id, worker, yielded: false, agentId: task.agentId }
    this.activeSlots.set(task.id, entry)
    this.allSlots.add(entry)
    if (worker) this.runningWorkers++
    else this.runningNormal++
    const running = (async () => this.run(task.id))()
    const claimed = this.listTasks().find((current) => current.id === task.id)
    if (claimed?.status === 'running') entry.runId = claimed.runId
    void running.catch((error) => {
      console.error('[Scheduler] Task launch failed', error)
    }).finally(() => {
      this.finishReclaim(entry, false)
      if (this.activeSlots.get(task.id) === entry) this.activeSlots.delete(task.id)
      this.allSlots.delete(entry)
      if (!entry.yielded) {
        if (worker) this.runningWorkers = Math.max(0, this.runningWorkers - 1)
        else this.runningNormal = Math.max(0, this.runningNormal - 1)
      }
      this.pump()
    })
  }

  private canLaunchTask(task: Task, tasks: Task[]): boolean {
    // 旧版/未知版本轮流使用同一目录，避免并发进程争抢会话。让槽领队仍可派发队员。
    if (task.backend === 'agy') {
      let parallel: boolean | undefined
      for (const slot of this.allSlots) {
        if (slot.yielded || slot.taskId === task.id) continue
        const other = tasks.find(t => t.id === slot.taskId)
        if (other?.backend !== 'agy') continue
        parallel ??= agyParallel(process.platform, agySchedulingVersion())
        if (!parallel || (task.sessionId && other.sessionId === task.sessionId)) return false
      }
    }
    const entry = this.activeSlots.get(task.id)
    // A durable requeue after a different claimed run is a replacement, not
    // another launch of the same queued record. Agent capacity still counts
    // every displaced slot until its own run has actually finished.
    return !entry || (!entry.external && !!entry.runId && task.runId !== entry.runId)
  }

  private canRunAgent(agentId?: string): boolean {
    if (!agentId) return true
    const limit = this.agentLimit(agentId)
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) return true
    let active = 0
    for (const entry of this.allSlots) {
      if (!entry.yielded && entry.agentId === agentId) active++
    }
    return active < limit
  }

  private finishReclaim(entry: SchedulerSlot, acquired: boolean): void {
    const pending = entry.reclaim
    if (!pending) return
    entry.reclaim = undefined
    if (pending.signal && pending.onAbort) pending.signal.removeEventListener('abort', pending.onAbort)
    pending.resolve(acquired)
  }

  private removeExternalWaiter(waiter: ExternalWaiter): void {
    const index = this.externalWaiters.indexOf(waiter)
    if (index >= 0) this.externalWaiters.splice(index, 1)
    waiter.signal?.removeEventListener('abort', waiter.onAbort)
  }

  /** Existing follow-up turns do not consume a global pool slot, but share the Agent limit. */
  acquireExternal(taskId: string, agentId: string, worker: boolean, signal?: AbortSignal): Promise<(() => void) | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      const waiter: ExternalWaiter = {
        taskId, agentId, worker, signal, resolve,
        onAbort: () => { this.removeExternalWaiter(waiter); resolve(undefined) }
      }
      this.externalWaiters.push(waiter)
      signal?.addEventListener('abort', waiter.onAbort, { once: true })
      if (signal?.aborted) waiter.onAbort()
      // Registering a follow-up must not start unrelated queued tasks before
      // the leader has taken its delivery snapshot.
      else if (this.pumping) queueMicrotask(() => this.pump(true))
      else this.pump(true)
    })
  }

  /** 让出并发槽（领队挂起等待队员/会议时）：立即按当前上限拉起排队任务 */
  yieldSlot(taskId: string): boolean {
    const entry = this.activeSlots.get(taskId)
    if (!entry || entry.yielded) return false
    entry.yielded = true
    if (!entry.external) {
      if (entry.worker) this.runningWorkers = Math.max(0, this.runningWorkers - 1)
      else this.runningNormal = Math.max(0, this.runningNormal - 1)
    }
    if (this.pumping) queueMicrotask(() => this.pump())
    else this.pump()
    return true
  }

  /** 全局池保留软上限；显式 Agent 上限必须有空位才能恢复。 */
  reclaimSlot(taskId: string): boolean {
    const entry = this.activeSlots.get(taskId)
    if (!entry || !entry.yielded || !this.canRunAgent(entry.agentId)) return false
    entry.yielded = false
    if (!entry.external) {
      if (entry.worker) this.runningWorkers++
      else this.runningNormal++
    }
    this.finishReclaim(entry, true)
    return true
  }

  /** 等待恢复 Agent 名额；取消只撤销当前槽位的恢复请求。 */
  waitForReclaim(taskId: string, signal?: AbortSignal): Promise<boolean> {
    const entry = this.activeSlots.get(taskId)
    if (!entry || !entry.yielded || signal?.aborted) return Promise.resolve(false)
    if (entry.reclaim) {
      const pending = entry.reclaim.promise
      if (!signal) return pending
      return new Promise((resolve) => {
        const onAbort = () => { signal.removeEventListener('abort', onAbort); resolve(false) }
        signal.addEventListener('abort', onAbort, { once: true })
        void pending.then((acquired) => { signal.removeEventListener('abort', onAbort); resolve(acquired) })
        if (signal.aborted) onAbort()
      })
    }
    if (this.reclaimSlot(taskId)) return Promise.resolve(true)
    let resolve!: (acquired: boolean) => void
    const promise = new Promise<boolean>((done) => { resolve = done })
    const onAbort = () => {
      this.finishReclaim(entry, false)
      this.pump()
    }
    entry.reclaim = { promise, resolve, signal, onAbort }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    return promise
  }

  isYielded(taskId: string): boolean {
    const entry = this.activeSlots.get(taskId)
    return !!entry && entry.yielded
  }

  stats(): { runningNormal: number; runningWorkers: number; yieldedNormal: number; yieldedWorkers: number } {
    let yieldedNormal = 0
    let yieldedWorkers = 0
    for (const entry of this.allSlots) {
      if (!entry.yielded || entry.external) continue
      if (entry.worker) yieldedWorkers++
      else yieldedNormal++
    }
    return {
      runningNormal: this.runningNormal,
      runningWorkers: this.runningWorkers,
      yieldedNormal,
      yieldedWorkers
    }
  }
}
