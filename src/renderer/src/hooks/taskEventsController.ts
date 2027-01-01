import type { TaskEvent } from '../../../shared/types'
import { mergeTaskEvents } from './eventMerge'
import { durableEventsPrefix, type TaskEventsCache, type TaskEventsCacheSource } from './taskEventsCache'

// 空闲后的首条立即提交；持续流式时按间隔合批，上一批较大再放宽一倍。
export const TASK_EVENT_BATCH_DELAY_MS = 50
export const TASK_EVENT_BATCH_BUSY_ITEMS = 32
export const TASK_EVENT_BATCH_MAX_ITEMS = 512
// 主进程单次 tasks:events 返回上限：store.readEvents(id, afterSeq, limit=5000)（sidecar 路径
// events.read → sidecar-server → 同一 store 默认值）。渲染层据此判断「短页 = 已读完」，避免
// 为普通短任务多发一次空页请求；满页才按 lastSeq 继续翻。
export const TASK_EVENTS_PAGE_LIMIT = 5000
/** 不超过这个游标的短日志直接全量读：成本与增量相当，且对不上时不必再多读一趟 */
export const TASK_EVENTS_FULL_READ_MAX_SEQ = 32

export interface TaskEventsSource extends TaskEventsCacheSource {
  readSnapshot: (taskId: string, afterSeq?: number) => Promise<TaskEvent[]>
  onEvent: (callback: (taskId: string, event: TaskEvent) => void) => () => void
}

export interface TaskEventsScheduler {
  schedule: (callback: () => void, delayMs: number) => unknown
  cancel: (handle: unknown) => void
}

export interface TaskEventsControllerOptions {
  maxDelayMs?: number
  maxBatchItems?: number
  scheduler?: TaskEventsScheduler
  cache?: TaskEventsCache
}

/** 增量读的重叠锚点：同一 seq 的内容不同说明日志被改写过 */
function sameEvent(a: TaskEvent, b: TaskEvent): boolean {
  return a.seq === b.seq && a.ts === b.ts && a.kind === b.kind && a.text === b.text
    && a.eventId === b.eventId && a.id === b.id && JSON.stringify(a.data) === JSON.stringify(b.data)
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
  /** 权威内容覆盖到的 seq；null = 当前内容未经快照确认，不写缓存 */
  private snapshotSeq: number | null = null
  private needsFull = true
  /** 历史内容是否已经交给过界面（缓存首帧或首个快照） */
  private historyShown = false
  private lastFlushAt: number | null = null
  private lastBatchSize = 0
  private readonly cache?: TaskEventsCache
  private readonly scheduler: TaskEventsScheduler
  private readonly maxDelayMs: number
  private readonly maxBatchItems: number
  private readonly unsubscribe: Array<() => void>

  constructor(
    taskId: string,
    private readonly source: TaskEventsSource,
    /** urgent = 错误、用户消息、首次出现内容（缓存首帧或首个快照），不应降低渲染优先级 */
    private readonly onEvents: (events: TaskEvent[], urgent: boolean) => void,
    options: TaskEventsControllerOptions = {}
  ) {
    this.taskId = taskId
    this.scheduler = options.scheduler ?? defaultScheduler
    this.maxDelayMs = options.maxDelayMs ?? TASK_EVENT_BATCH_DELAY_MS
    this.maxBatchItems = options.maxBatchItems ?? TASK_EVENT_BATCH_MAX_ITEMS
    this.cache = options.cache
    this.cache?.watch(source)
    const cached = this.cache?.get(taskId)
    if (cached) {
      this.events = cached.events
      this.snapshotSeq = cached.cursor
      this.needsFull = cached.stale
    }
    this.unsubscribe = [
      source.onEvent((id, event) => {
        if (id !== this.taskId || this.disposed) return
        if (this.loadingRequest) this.pendingSnapshot.push(event)
        this.enqueue(event)
      }),
      source.onEventsInvalidated((id) => {
        if (id !== this.taskId || this.disposed) return
        this.snapshotSeq = null
        void this.refresh().catch(() => {})
      }),
      source.onSidecarStatus((status) => {
        if (status === 'ready' && !this.disposed) void this.refresh().catch(() => {})
      })
    ]
  }

  /** 首次装载：命中缓存先交出缓存再补增量，否则全量读取 */
  async load(): Promise<void> {
    if (this.disposed) return
    const cursor = this.snapshotSeq
    const anchor = this.events[this.events.length - 1]
    if (anchor) {
      this.historyShown = true
      this.onEvents(this.events, true)
    }
    if (this.needsFull || !cursor || cursor <= TASK_EVENTS_FULL_READ_MAX_SEQ || anchor?.seq !== cursor) {
      await this.refresh()
      return
    }
    const request = ++this.requestId
    this.loadingRequest = request
    this.pendingSnapshot = []
    const added: TaskEvent[] = []
    try {
      // 从游标前一位读起，首条必须与缓存末条一致，之后 seq 必须连续；否则全量重读。
      let expected = cursor
      let afterSeq = cursor - 1
      for (;;) {
        const page = await this.source.readSnapshot(this.taskId, afterSeq)
        if (this.disposed || request !== this.requestId) return
        const before = expected
        for (const event of page) {
          if (event.seq !== expected || (expected === cursor && !sameEvent(event, anchor))) {
            await this.refresh()
            return
          }
          if (expected !== cursor) added.push(event)
          expected++
        }
        if (page.length < TASK_EVENTS_PAGE_LIMIT || expected === before) break
        afterSeq = expected - 1
      }
      // 连锚点都读不到：日志已被截断
      if (expected === cursor) {
        await this.refresh()
        return
      }
      this.loadingRequest = 0
      this.pendingSnapshot = []
      const batch = this.pendingBatch
      this.clearBatch()
      this.snapshotSeq = expected - 1
      this.commit(mergeTaskEvents(mergeTaskEvents(this.events, batch), added), false)
    } catch (error) {
      if (this.disposed || request !== this.requestId) return
      this.loadingRequest = 0
      this.pendingSnapshot = []
      this.needsFull = true
      throw error
    }
  }

  async refresh(): Promise<TaskEvent[]> {
    if (this.disposed) return []
    const request = ++this.requestId
    this.loadingRequest = request
    this.pendingSnapshot = []
    this.needsFull = true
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
      this.snapshotSeq = snapshot.length ? snapshot[snapshot.length - 1].seq : 0
      this.needsFull = false
      const first = !this.historyShown
      this.historyShown = true
      this.commit(mergeTaskEvents(snapshot, pending), first)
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
    this.save()
    this.disposed = true
    ++this.requestId
    this.loadingRequest = 0
    this.pendingSnapshot = []
    this.clearBatch()
    for (const unsubscribe of this.unsubscribe) unsubscribe()
  }

  private save(): void {
    if (!this.cache || this.snapshotSeq === null) return
    const latest = this.pendingBatch.length ? mergeTaskEvents(this.events, this.pendingBatch) : this.events
    this.cache.set(this.taskId, { ...durableEventsPrefix(latest, this.snapshotSeq), stale: this.needsFull })
  }

  private enqueue(event: TaskEvent): void {
    this.pendingBatch.push(event)
    if (event.kind === 'error' || event.kind === 'user') {
      this.flushBatch(true)
      return
    }
    if (this.pendingBatch.length >= this.maxBatchItems) {
      this.flushBatch()
      return
    }
    if (this.batchTimer === null) {
      const interval = this.lastBatchSize > TASK_EVENT_BATCH_BUSY_ITEMS ? this.maxDelayMs * 2 : this.maxDelayMs
      const wait = this.lastFlushAt === null ? 0 : Math.max(0, interval - (Date.now() - this.lastFlushAt))
      this.batchTimer = this.scheduler.schedule(() => {
        this.batchTimer = null
        this.flushBatch()
      }, wait)
    }
  }

  private flushBatch(urgent = false): void {
    if (this.batchTimer !== null) {
      this.scheduler.cancel(this.batchTimer)
      this.batchTimer = null
    }
    if (!this.pendingBatch.length || this.disposed) return
    const batch = this.pendingBatch
    this.pendingBatch = []
    this.lastFlushAt = Date.now()
    this.lastBatchSize = batch.length
    this.commit(mergeTaskEvents(this.events, batch), urgent || !this.events.length)
  }

  private clearBatch(): void {
    if (this.batchTimer !== null) {
      this.scheduler.cancel(this.batchTimer)
      this.batchTimer = null
    }
    this.pendingBatch = []
  }

  private commit(next: TaskEvent[], urgent: boolean): void {
    if (this.disposed || next === this.events) return
    this.events = next
    this.onEvents(next, urgent)
  }
}
