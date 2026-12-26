import type { SidecarSnapshot } from '../../../shared/contracts'
import type { TaskEvent } from '../../../shared/types'
import { mergeTaskEvents } from './eventMerge'

export const TASK_EVENT_BATCH_DELAY_MS = 16
export const TASK_EVENT_BATCH_MAX_ITEMS = 64
// 主进程单次 tasks:events 返回上限：store.readEvents(id, afterSeq, limit=5000)（sidecar 路径
// events.read → sidecar-server → 同一 store 默认值）。渲染层据此判断「短页 = 已读完」，避免
// 为普通短任务多发一次空页请求；满页才按 lastSeq 继续翻。
export const TASK_EVENTS_PAGE_LIMIT = 5000

export interface TaskEventsSource {
  readSnapshot: (taskId: string, afterSeq?: number) => Promise<TaskEvent[]>
  onEvent: (callback: (taskId: string, event: TaskEvent) => void) => () => void
  onEventsInvalidated: (callback: (taskId: string) => void) => () => void
  onSidecarStatus: (callback: (status: SidecarSnapshot['status']) => void) => () => void
}

export interface TaskEventsScheduler {
  schedule: (callback: () => void, delayMs: number) => unknown
  cancel: (handle: unknown) => void
}

export interface TaskEventsControllerOptions {
  maxDelayMs?: number
  maxBatchItems?: number
  scheduler?: TaskEventsScheduler
}

const defaultScheduler: TaskEventsScheduler = {
  schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

export class TaskEventsController {
  readonly taskId: string
  private events: TaskEvent[] = []
  private pendingBatch: TaskEvent[] = []
  private pendingSnapshot: TaskEvent[] = []
  private batchTimer: unknown | null = null
  private requestId = 0
  private loadingRequest = 0
  private disposed = false
  private readonly scheduler: TaskEventsScheduler
  private readonly maxDelayMs: number
  private readonly maxBatchItems: number
  private readonly unsubscribe: Array<() => void>

  constructor(
    taskId: string,
    private readonly source: TaskEventsSource,
    private readonly onEvents: (events: TaskEvent[]) => void,
    options: TaskEventsControllerOptions = {}
  ) {
    this.taskId = taskId
    this.scheduler = options.scheduler ?? defaultScheduler
    this.maxDelayMs = options.maxDelayMs ?? TASK_EVENT_BATCH_DELAY_MS
    this.maxBatchItems = options.maxBatchItems ?? TASK_EVENT_BATCH_MAX_ITEMS
    this.unsubscribe = [
      source.onEvent((id, event) => {
        if (id !== this.taskId || this.disposed) return
        if (this.loadingRequest) this.pendingSnapshot.push(event)
        this.enqueue(event)
      }),
      source.onEventsInvalidated((id) => {
        if (id === this.taskId && !this.disposed) void this.refresh().catch(() => {})
      }),
      source.onSidecarStatus((status) => {
        if (status === 'ready' && !this.disposed) void this.refresh().catch(() => {})
      })
    ]
  }

  async refresh(): Promise<TaskEvent[]> {
    if (this.disposed) return []
    const request = ++this.requestId
    this.loadingRequest = request
    this.pendingSnapshot = []
    this.flushBatch()
    const snapshot: TaskEvent[] = []
    try {
      // 按每页最后的 seq 翻页直到读完；全部读完后一次提交（快照仍是权威替换）。
      // 翻页期间 loadingRequest 保持非零：到达的实时事件进 pendingSnapshot，终态一并合并，不丢。
      let afterSeq = 0
      for (;;) {
        const page = await this.source.readSnapshot(this.taskId, afterSeq)
        // 任务切换 / 更新的刷新请求已接管：旧请求不再继续翻页，也不提交
        if (this.disposed || request !== this.requestId) return snapshot
        if (!page.length) break
        const lastSeq = page[page.length - 1].seq
        // seq 没有前进（服务端忽略 afterSeq 的兜底）：立即退出，防死循环
        if (lastSeq <= afterSeq) break
        snapshot.push(...page)
        // 短页 = 已读完（普通短任务只发一次请求）；满页才继续翻
        if (page.length < TASK_EVENTS_PAGE_LIMIT) break
        afterSeq = lastSeq
      }
      const pending = this.pendingSnapshot
      this.pendingSnapshot = []
      this.loadingRequest = 0
      this.clearBatch()
      this.commit(mergeTaskEvents(snapshot, pending))
      return snapshot
    } catch (error) {
      if (!this.disposed && request === this.requestId) {
        this.loadingRequest = 0
        this.pendingSnapshot = []
      }
      throw error
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    ++this.requestId
    this.loadingRequest = 0
    this.pendingSnapshot = []
    this.clearBatch()
    for (const unsubscribe of this.unsubscribe) unsubscribe()
  }

  private enqueue(event: TaskEvent): void {
    this.pendingBatch.push(event)
    if (this.pendingBatch.length >= this.maxBatchItems) {
      this.flushBatch()
      return
    }
    if (this.batchTimer === null) {
      this.batchTimer = this.scheduler.schedule(() => {
        this.batchTimer = null
        this.flushBatch()
      }, this.maxDelayMs)
    }
  }

  private flushBatch(): void {
    if (this.batchTimer !== null) {
      this.scheduler.cancel(this.batchTimer)
      this.batchTimer = null
    }
    if (!this.pendingBatch.length || this.disposed) return
    const batch = this.pendingBatch
    this.pendingBatch = []
    this.commit(mergeTaskEvents(this.events, batch))
  }

  private clearBatch(): void {
    if (this.batchTimer !== null) {
      this.scheduler.cancel(this.batchTimer)
      this.batchTimer = null
    }
    this.pendingBatch = []
  }

  private commit(next: TaskEvent[]): void {
    if (this.disposed || next === this.events) return
    this.events = next
    this.onEvents(next)
  }
}
