import type { Task } from '../shared/types'

export interface SchedulerLimits {
  concurrency: number
  workerConcurrency?: number
}

interface SchedulerSlot {
  worker: boolean
  yielded: boolean
}

/** Queues normal tasks and delegated workers without knowing execution details. */
export class Scheduler {
  private runningNormal = 0
  private runningWorkers = 0
  private pumping = false
  /** 按次发射（entry 对象身份）跟踪槽位：挂起等待让槽，取消/异常退出时按身份收口 */
  private readonly activeSlots = new Map<string, SchedulerSlot>()

  constructor(
    private readonly listTasks: () => Task[],
    private readonly limits: () => SchedulerLimits,
    private readonly run: (taskId: string) => Promise<void>
  ) {}

  enqueue() {
    this.pump()
  }

  private pump() {
    if (this.pumping) return
    this.pumping = true
    try {
      const { concurrency, workerConcurrency } = this.limits()
      const tasks = this.listTasks()
      const active = new Set(tasks.filter((task) => task.status === 'queued' || task.status === 'running').map((task) => task.id))
      const queued = tasks
        // dispatchHold：归属绑定+登记核实未完成的委派子单，自创建起对调度器不可见
        .filter((task) => task.status === 'queued' && !task.parked && !task.dispatchHold && task.gitOperation === undefined)
        // A handoff may be created before its source finishes asynchronous
        // finalization. Spare concurrency must not overlap those phases.
        .filter((task) => !task.continuesFrom || !active.has(task.continuesFrom))
        .sort((a, b) => a.createdAt - b.createdAt)
      const normal = queued.filter((task) => !task.parentTaskId)
      const workers = queued.filter((task) => !!task.parentTaskId)
      while (this.runningNormal < Math.max(1, concurrency) && normal.length) {
        this.launch(normal.shift()!, false)
      }
      while (this.runningWorkers < Math.max(1, workerConcurrency ?? concurrency) && workers.length) {
        this.launch(workers.shift()!, true)
      }
    } finally {
      this.pumping = false
    }
  }

  private launch(task: Task, worker: boolean) {
    const entry: SchedulerSlot = { worker, yielded: false }
    this.activeSlots.set(task.id, entry)
    if (worker) this.runningWorkers++
    else this.runningNormal++
    void this.run(task.id).catch((error) => {
      console.error('[Scheduler] Task launch failed', error)
    }).finally(() => {
      if (this.activeSlots.get(task.id) === entry) this.activeSlots.delete(task.id)
      if (!entry.yielded) {
        if (worker) this.runningWorkers = Math.max(0, this.runningWorkers - 1)
        else this.runningNormal = Math.max(0, this.runningNormal - 1)
      }
      this.pump()
    })
  }

  /** 让出并发槽（领队挂起等待队员/会议时）：立即按当前上限拉起排队任务 */
  yieldSlot(taskId: string): boolean {
    const entry = this.activeSlots.get(taskId)
    if (!entry || entry.yielded) return false
    entry.yielded = true
    if (entry.worker) this.runningWorkers = Math.max(0, this.runningWorkers - 1)
    else this.runningNormal = Math.max(0, this.runningNormal - 1)
    if (this.pumping) queueMicrotask(() => this.pump())
    else this.pump()
    return true
  }

  /** 收回先前让出的槽位：软上限即时唤醒，避免 pump 继续放行新任务直到活跃数回落 */
  reclaimSlot(taskId: string): boolean {
    const entry = this.activeSlots.get(taskId)
    if (!entry || !entry.yielded) return false
    entry.yielded = false
    if (entry.worker) this.runningWorkers++
    else this.runningNormal++
    return true
  }

  isYielded(taskId: string): boolean {
    const entry = this.activeSlots.get(taskId)
    return !!entry && entry.yielded
  }

  stats(): { runningNormal: number; runningWorkers: number; yieldedNormal: number; yieldedWorkers: number } {
    let yieldedNormal = 0
    let yieldedWorkers = 0
    for (const entry of this.activeSlots.values()) {
      if (!entry.yielded) continue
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
