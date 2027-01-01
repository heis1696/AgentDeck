// 最近看过的任务事件缓存（LRU）：切回任务时同帧显示，随后只补读增量。
// 只收持久事件（整数 seq）；live 片段离开期间会漏收，留着只会得到残缺正文。
import type { SidecarSnapshot } from '../../../shared/contracts'
import type { TaskEvent } from '../../../shared/types'

export const TASK_EVENTS_CACHE_MAX_TASKS = 8
export const TASK_EVENTS_CACHE_MAX_EVENTS = 60_000

export interface TaskEventsCacheEntry {
  events: TaskEvent[]
  /** 末条持久事件的 seq，增量读游标 */
  cursor: number
  /** 权威来源可能已变化：仍可先显示，但必须全量重读 */
  stale: boolean
}

/** 缓存需要常驻收听的通知 */
export interface TaskEventsCacheSource {
  onEventsInvalidated: (callback: (taskId: string) => void) => () => void
  onSidecarStatus: (callback: (status: SidecarSnapshot['status']) => void) => () => void
  onTaskDeleted?: (callback: (taskId: string) => void) => () => void
}

/** 截出可缓存部分：快照覆盖范围内的持久事件，之后只接受连续的 seq（漏推送时不越过缺口） */
export function durableEventsPrefix(events: TaskEvent[], snapshotSeq: number): { events: TaskEvent[]; cursor: number } {
  let cursor = 0
  let kept: TaskEvent[] | null = null
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (Number.isInteger(event.seq) && event.durability !== 'live' && (event.seq <= snapshotSeq || event.seq === cursor + 1)) {
      cursor = event.seq
      kept?.push(event)
    } else {
      kept ??= events.slice(0, i)
    }
  }
  // 没有过滤时保留原数组引用，已建好的回合模型可以直接复用
  return { events: kept ?? events, cursor }
}

export class TaskEventsCache {
  private readonly entries = new Map<string, TaskEventsCacheEntry>()
  private readonly deleted = new Set<string>()
  private readonly watched = new WeakSet<TaskEventsCacheSource>()
  private total = 0

  constructor(
    private readonly maxTasks = TASK_EVENTS_CACHE_MAX_TASKS,
    private readonly maxEvents = TASK_EVENTS_CACHE_MAX_EVENTS
  ) {}

  get size(): number { return this.entries.size }
  get eventCount(): number { return this.total }

  /** 渲染期读取：不改 LRU 顺序 */
  peek(taskId: string): TaskEventsCacheEntry | undefined {
    return this.entries.get(taskId)
  }

  get(taskId: string): TaskEventsCacheEntry | undefined {
    const entry = this.entries.get(taskId)
    if (entry) {
      this.entries.delete(taskId)
      this.entries.set(taskId, entry)
    }
    return entry
  }

  set(taskId: string, entry: TaskEventsCacheEntry): void {
    this.delete(taskId)
    if (this.deleted.has(taskId) || !entry.events.length || entry.events.length > this.maxEvents) return
    this.entries.set(taskId, entry)
    this.total += entry.events.length
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxTasks && this.total <= this.maxEvents) break
      this.delete(oldest)
    }
  }

  delete(taskId: string): void {
    const entry = this.entries.get(taskId)
    if (!entry) return
    this.total -= entry.events.length
    this.entries.delete(taskId)
  }

  markStale(): void {
    for (const entry of this.entries.values()) entry.stale = true
  }

  /** 常驻订阅：没有挂载控制器的任务也要能收到失效、删除和重连通知 */
  watch(source: TaskEventsCacheSource): void {
    if (this.watched.has(source)) return
    this.watched.add(source)
    source.onEventsInvalidated((taskId) => this.delete(taskId))
    source.onTaskDeleted?.((taskId) => {
      this.delete(taskId)
      // 仍挂载的控制器稍后卸载时不得把已删任务写回来
      this.deleted.add(taskId)
    })
    source.onSidecarStatus((status) => {
      if (status === 'ready') this.markStale()
    })
  }
}
