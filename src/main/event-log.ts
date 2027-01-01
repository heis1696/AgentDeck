import fs from 'node:fs'
import path from 'node:path'
import { isJsonObject, withFileLock, type SynchronousAction } from './persistence'
import type { TaskEvent, TodoItem } from '../shared/types'
import {
  extractProtocolAction,
  isTaskEventDurable,
  isTaskEventLiveOnly,
  PROTOCOL_ACTION_EVENT_TYPE,
  TASK_EVENT_SCHEMA_VERSION,
  isTaskEventKind
} from '../shared/types'

/** The shape accepted from legacy JSONL and backend adapters before normalization. */
type TaskEventInput = Omit<TaskEvent, 'seq'> & { seq?: number }

export interface ReplayDivergence {
  seq: number
  reason: 'missing' | 'unexpected' | 'mismatch'
  expected?: TaskEvent
  actual?: TaskEvent
}

export interface ReplayResult {
  ok: boolean
  checked: number
  divergence?: ReplayDivergence
}

export class UnsupportedTaskEventVersionError extends Error {
  readonly version: number

  constructor(version: number) {
    super(`Unsupported task event schema version: ${version}`)
    this.name = 'UnsupportedTaskEventVersionError'
    this.version = version
  }
}

function finiteInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Migrate one event at the read/append boundary. Version zero means the
 * original JSONL shape (no version field); it is normalized to v=1 without
 * rewriting the source file until a later append/truncate.
 */
export function migrateTaskEvent(raw: unknown, fallbackSeq?: number, now = Date.now()): TaskEvent | null {
  if (!isJsonObject(raw)) return null
  const sourceVersion = raw.v ?? raw.version ?? 0
  if (typeof sourceVersion !== 'number' || !Number.isInteger(sourceVersion) || sourceVersion < 0) return null
  if (sourceVersion > TASK_EVENT_SCHEMA_VERSION) throw new UnsupportedTaskEventVersionError(sourceVersion)

  const seqValue = raw.seq ?? fallbackSeq
  // append() supplies a harmless placeholder when the producer leaves seq out;
  // read-side callers omit fallbackSeq and therefore still reject missing seq.
  if (!finiteInt(seqValue) || seqValue === 0) return null
  const ts = finiteNumber(raw.ts) ? raw.ts : now
  const originalKind = typeof raw.kind === 'string' ? raw.kind : undefined
  const kind = originalKind && isTaskEventKind(originalKind) ? originalKind : 'raw'
  const out: TaskEvent = {
    ...raw,
    seq: seqValue,
    ts,
    kind: kind as TaskEvent['kind'],
    // Keep both spellings available to old/new callers while writing the
    // canonical `v` field on disk.
    v: TASK_EVENT_SCHEMA_VERSION,
    version: TASK_EVENT_SCHEMA_VERSION
  }
  if (kind === 'raw' && originalKind && originalKind !== 'raw') out.rawKind = originalKind

  // A missing durability marker is deliberately durable for compatibility:
  // existing `kind: text` JSONL is a replayable transcript. Only explicit
  // live markers or manifest-listed provider deltas opt out of persistence.
  if (isTaskEventLiveOnly(out)) {
    out.durability = 'live'
    out.durable = false
  } else {
    out.durability = 'durable'
    if (out.durable === undefined) {
      out.durable = {
        aggregate: 'task',
        aggregateId: typeof out.aggregate === 'string' ? out.aggregate : undefined,
        seq: seqValue,
        version: TASK_EVENT_SCHEMA_VERSION
      }
    }
  }
  return out
}

function eventIdentity(event: TaskEvent): string | undefined {
  if (typeof event.eventId === 'string' && event.eventId) return `event:${event.eventId}`
  if (typeof event.id === 'string' && event.id) return `id:${event.id}`
  return undefined
}

function canonicalEvent(event: TaskEvent): string {
  // seq is assigned by this log, while both version aliases are equivalent.
  // Keep all semantic fields (including aggregate metadata) in the comparison.
  const migrated = migrateTaskEvent(event, event.seq) ?? event
  const copy: Record<string, unknown> = { ...migrated }
  delete copy.seq
  delete copy.v
  delete copy.version
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable)
    if (!isJsonObject(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
  }
  return JSON.stringify(stable(copy))
}

/**
 * Append-only event log for one task directory. Durable events are written to
 * JSONL; live-only fragments are returned to the caller for broadcast but do
 * not consume the durable sequence or appear in replay.
 */
export class EventLog {
  private liveSequence = 0
  /** Durable events by seq. Readers slice this cache; the file is only
   * touched to fold in growth beyond the watermark. */
  private events = new Map<number, TaskEvent>()
  private eventsByIdentity = new Map<string, TaskEvent>()
  private maxSeq = 0
  private latestTodo?: { seq: number; todos: TodoItem[] }
  private indexed = false
  /** Bytes of the file already folded into the cache. Growth beyond it is
   * parsed incrementally; a line still missing its newline holds the
   * watermark back so a torn write is never half-indexed. */
  private indexedSize = 0
  private indexedFileIdentity?: string
  /** True when unconsumed bytes exist past the watermark (a trailing
   * fragment without its newline). Re-checked before any append, because
   * writing after it would concatenate onto the fragment. */
  private pendingTail = false
  private endsWithNewline = false
  private keysMonotonic = true
  private sequenceDivergence?: ReplayDivergence

  constructor(private readonly file: string) {}

  private withWriteLock<T>(action: SynchronousAction<T>): T {
    return withFileLock<T>(this.file + '.lock', action, { kind: 'event', timeoutMs: 250 })
  }

  /** Bring the cache up to date with the file before serving a read or
   * assigning a sequence. Without this an instance that indexed earlier
   * would allocate a stale maxSeq+1 and collide with an external writer —
   * the duplicate-seq mode seen on restart reconciliation. */
  private ensureFresh() {
    if (!this.indexed) return this.rebuild()
    let stat: fs.BigIntStats
    // A missing file (e.g. retention purging the task dir from another
    // process) must drop the cached events, not serve ghosts forever.
    try { stat = fs.statSync(this.file, { bigint: true }) } catch { return this.rebuild() }
    if (`${stat.dev}:${stat.ino}` !== this.indexedFileIdentity) return this.rebuild()
    const size = Number(stat.size)
    if (size === this.indexedSize) return
    if (size < this.indexedSize) return this.rebuild()
    this.consumeFrom(this.indexedSize)
  }

  private rebuild() {
    this.events.clear()
    this.eventsByIdentity.clear()
    this.maxSeq = 0
    this.latestTodo = undefined
    this.pendingTail = false
    this.endsWithNewline = false
    this.keysMonotonic = true
    this.sequenceDivergence = undefined
    this.indexedFileIdentity = undefined
    let bytes: Buffer
    try {
      const fd = fs.openSync(this.file, 'r')
      try {
        const stat = fs.fstatSync(fd, { bigint: true })
        bytes = fs.readFileSync(fd)
        this.indexedFileIdentity = `${stat.dev}:${stat.ino}`
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      this.indexedSize = 0
      this.indexed = true
      return
    }
    this.indexedSize = this.consumeLines(bytes, 0)
    // Reads never truncate a partial write from another process. A complete
    // legacy object without its delimiter is safe to index without mutation.
    if (this.pendingTail) {
      try {
        this.indexEvent(migrateTaskEvent(JSON.parse(bytes.subarray(this.indexedSize).toString('utf8'))))
        this.indexedSize = bytes.length
        this.pendingTail = false
        this.endsWithNewline = bytes.length > 0 && bytes[bytes.length - 1] === 0x0a
      } catch (error) {
        if (error instanceof UnsupportedTaskEventVersionError) throw error
      }
    } else {
      this.endsWithNewline = bytes.length > 0 && bytes[bytes.length - 1] === 0x0a
    }
    this.indexed = true
  }

  /** Index every newline-terminated line in `bytes`; returns the consumed
   * length. A trailing fragment without its newline is left unconsumed. */
  private consumeLines(bytes: Buffer, from: number): number {
    let pos = from
    while (pos < bytes.length) {
      const end = bytes.indexOf(0x0a, pos)
      if (end < 0) break
      this.indexLine(bytes.subarray(pos, end))
      pos = end + 1
    }
    this.pendingTail = pos < bytes.length
    return pos
  }

  /** Fold file bytes in `[start, EOF)` into the cache without re-reading
   * what the watermark already covers. */
  private consumeFrom(start: number) {
    let bytes: Buffer
    try {
      const fd = fs.openSync(this.file, 'r')
      try {
        const stat = fs.fstatSync(fd, { bigint: true })
        if (`${stat.dev}:${stat.ino}` !== this.indexedFileIdentity) return this.rebuild()
        const length = Number(stat.size) - start
        if (length <= 0) return
        bytes = Buffer.alloc(length)
        let read = 0
        while (read < length) {
          const chunk = fs.readSync(fd, bytes, read, length - read, start + read)
          if (chunk <= 0) break
          read += chunk
        }
        if (read < length) bytes = bytes.subarray(0, read)
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return
    }
    this.indexedSize = start + this.consumeLines(bytes, 0)
    if (bytes.length > 0) {
      this.endsWithNewline = !this.pendingTail && bytes[bytes.length - 1] === 0x0a
    }
  }

  private indexLine(line: Buffer) {
    const text = line.toString('utf8').trim()
    if (!text) return
    try {
      this.indexEvent(migrateTaskEvent(JSON.parse(text)))
    } catch (error) {
      if (error instanceof UnsupportedTaskEventVersionError) throw error
      // Malformed historical lines stay untouched; they cannot enter the
      // replay index and therefore cannot create a duplicate sequence.
    }
  }

  private indexEvent(event: TaskEvent | null) {
    if (!event) return
    if (isTaskEventDurable(event)) {
      const existing = this.events.get(event.seq)
      if (existing) {
        if (canonicalEvent(existing) === canonicalEvent(event)) return
        this.sequenceDivergence ??= { seq: event.seq, reason: 'mismatch', expected: existing, actual: event }
        // Retain historical collisions with deterministic replay cursors,
        // while verifyReplay still reports the original corrupt sequence.
        const seq = this.maxSeq + 1
        event = { ...event, seq, durable: { ...(typeof event.durable === 'object' ? event.durable : { aggregate: 'task' as const, version: TASK_EVENT_SCHEMA_VERSION }), seq } }
      }
      if (event.seq < this.maxSeq) this.keysMonotonic = false
      this.events.set(event.seq, event)
      if (event.seq > this.maxSeq) this.maxSeq = event.seq
      if (event.kind === 'status' && event.type === PROTOCOL_ACTION_EVENT_TYPE && event.seq > (this.latestTodo?.seq ?? 0)) {
        const action = extractProtocolAction(event)
        if (action?.kind === 'todo') this.latestTodo = { seq: event.seq, todos: action.todos }
      }
    }
    const identity = eventIdentity(event)
    if (identity) this.eventsByIdentity.set(identity, event)
  }

  /** Resolve a pending trailing fragment before an append lands after it:
   * consume it if it has become a complete event by now, otherwise drop the
   * torn write so the new line does not concatenate onto garbage. */
  private reconcileTail() {
    if (!this.pendingTail) return
    const size = this.fileSize()
    if (size <= this.indexedSize) {
      this.pendingTail = false
      return
    }
    let bytes: Buffer
    try {
      const fd = fs.openSync(this.file, 'r')
      try {
        const length = size - this.indexedSize
        bytes = Buffer.alloc(length)
        let read = 0
        while (read < length) {
          const chunk = fs.readSync(fd, bytes, read, length - read, this.indexedSize + read)
          if (chunk <= 0) break
          read += chunk
        }
        if (read < length) bytes = bytes.subarray(0, read)
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return
    }
    try {
      this.indexEvent(migrateTaskEvent(JSON.parse(bytes.toString('utf8'))))
      this.indexedSize = size
      this.endsWithNewline = bytes.length > 0 && bytes[bytes.length - 1] === 0x0a
    } catch (error) {
      if (error instanceof UnsupportedTaskEventVersionError) throw error
      try {
        const fd = fs.openSync(this.file, 'r+')
        try { fs.ftruncateSync(fd, this.indexedSize) } finally { fs.closeSync(fd) }
      } catch {}
      this.endsWithNewline = false
    }
    this.pendingTail = false
  }

  private writeLines(lines: string[]) {
    if (lines.length === 0) return
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    let payload = lines.join('')
    if (this.indexedSize > 0 && !this.endsWithNewline) {
      const size = this.fileSize()
      if (size > 0) {
        // The file may legitimately end without a newline (a consumed legacy
        // tail); separate the new line instead of concatenating onto it.
        const last = Buffer.alloc(1)
        const probe = fs.openSync(this.file, 'r')
        try { fs.readSync(probe, last, 0, 1, size - 1) } finally { fs.closeSync(probe) }
        if (last[0] !== 0x0a) payload = '\n' + payload
      }
    }
    const fd = fs.openSync(this.file, 'a')
    try {
      const bytes = Buffer.from(payload, 'utf8')
      let written = 0
      while (written < bytes.length) {
        const count = fs.writeSync(fd, bytes, written, bytes.length - written)
        if (count === 0) throw new Error('Event log write made no progress')
        written += count
      }
      // append() is the durable boundary; a successful return means bytes are
      // handed to the filesystem, not merely retained in a process buffer.
      fs.fsyncSync(fd)
      const stat = fs.fstatSync(fd, { bigint: true })
      this.indexedFileIdentity = `${stat.dev}:${stat.ino}`
      this.indexedSize = Number(stat.size)
      this.endsWithNewline = true
    } finally {
      fs.closeSync(fd)
    }
  }

  /** Append one event. Repeating an event with the same id/eventId is a no-op. */
  append(event: TaskEventInput): TaskEvent | null {
    return this.withWriteLock(() => this.appendLocked(event))
  }

  private appendLocked(event: TaskEventInput): TaskEvent | null {
    const fullInput = migrateTaskEvent(event, 1)
    if (!fullInput) return null
    this.ensureFresh()
    this.reconcileTail()

    const identity = eventIdentity(fullInput)
    if (identity) {
      const prior = this.eventsByIdentity.get(identity)
      if (prior) return prior
    }

    if (isTaskEventLiveOnly(fullInput)) {
      // Live events have no durable cursor. A fractional cursor keeps their
      // renderer ordering between surrounding durable records while never
      // matching an integer `afterSeq`; it is process-local.
      fullInput.seq = this.maxSeq + (++this.liveSequence / 1_000_000)
      fullInput.durability = 'live'
      fullInput.durable = false
      if (identity) this.eventsByIdentity.set(identity, fullInput)
      return fullInput
    }

    const requestedSeq = event.seq
    const next = this.maxSeq + 1
    if (requestedSeq !== undefined && requestedSeq !== next) {
      const existing = this.events.get(requestedSeq)
      if (existing && canonicalEvent(existing) === canonicalEvent(fullInput)) return existing
      return null
    }
    fullInput.seq = next
    fullInput.durability = 'durable'
    if (!fullInput.durable || typeof fullInput.durable === 'boolean') {
      fullInput.durable = { aggregate: 'task', seq: next, version: TASK_EVENT_SCHEMA_VERSION }
    } else {
      fullInput.durable = { ...fullInput.durable, seq: next, version: fullInput.durable.version ?? TASK_EVENT_SCHEMA_VERSION }
    }
    try {
      this.writeLines([JSON.stringify(fullInput) + '\n'])
    } catch {
      this.indexed = false
      this.endsWithNewline = false
      return null
    }
    this.indexEvent(fullInput)
    return fullInput
  }

  /** Append multiple events in one fsync boundary while preserving ordering. */
  appendBatch(events: readonly TaskEventInput[]): TaskEvent[] {
    return this.withWriteLock(() => this.appendBatchLocked(events))
  }

  private appendBatchLocked(events: readonly TaskEventInput[]): TaskEvent[] {
    const result: TaskEvent[] = []
    const durable: TaskEvent[] = []
    const lines: string[] = []
    this.ensureFresh()
    this.reconcileTail()
    let next = this.maxSeq
    for (const event of events) {
      const normalized = migrateTaskEvent(event, 1)
      if (!normalized) continue
      const identity = eventIdentity(normalized)
      const prior = identity ? this.eventsByIdentity.get(identity) : undefined
      if (prior) {
        result.push(prior)
        continue
      }
      if (isTaskEventLiveOnly(normalized)) {
        // `next` includes durable events already staged in this batch. Using
        // maxSeq here would place a live event after a staged durable event
        // before the batch has been indexed, reversing renderer order.
        normalized.seq = next + (++this.liveSequence / 1_000_000)
        normalized.durability = 'live'
        normalized.durable = false
        if (identity) this.eventsByIdentity.set(identity, normalized)
        result.push(normalized)
        continue
      }
      const requestedSeq = event.seq
      if (requestedSeq !== undefined && requestedSeq !== next + 1) continue
      normalized.seq = ++next
      normalized.durability = 'durable'
      if (!normalized.durable || typeof normalized.durable === 'boolean') {
        normalized.durable = { aggregate: 'task', seq: normalized.seq, version: TASK_EVENT_SCHEMA_VERSION }
      } else {
        // The enclosing durable sequence is authoritative. Do not preserve a
        // caller-supplied durable.seq that disagrees with the assigned log
        // cursor; otherwise replay sees contradictory sequence metadata.
        normalized.durable = { ...normalized.durable, seq: normalized.seq, version: normalized.durable.version ?? TASK_EVENT_SCHEMA_VERSION }
      }
      result.push(normalized)
      durable.push(normalized)
      lines.push(JSON.stringify(normalized) + '\n')
      if (identity) this.eventsByIdentity.set(identity, normalized)
    }
    try {
      this.writeLines(lines)
    } catch {
      this.indexed = false
      this.endsWithNewline = false
      return []
    }
    for (const event of durable) this.indexEvent(event)
    return result
  }

  /** Synchronous appends are already fsync'd; retained as an explicit API boundary. */
  flush() {
    this.ensureFresh()
  }

  private fileSize() {
    try {
      const stat = fs.statSync(this.file, { bigint: true })
      this.indexedFileIdentity = `${stat.dev}:${stat.ino}`
      return Number(stat.size)
    } catch { return 0 }
  }

  truncate(keepThroughSeq: number): TaskEvent[] | null {
    return this.withWriteLock(() => this.truncateLocked(keepThroughSeq))
  }

  private truncateLocked(keepThroughSeq: number): TaskEvent[] | null {
    const kept: TaskEvent[] = []
    try {
      this.ensureFresh()
      for (const event of this.read(0, Number.MAX_SAFE_INTEGER)) {
        if (event.seq <= keepThroughSeq) kept.push(event)
      }
      const tmp = this.file + '.tmp'
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(tmp, kept.map((event) => JSON.stringify(event)).join('\n') + (kept.length ? '\n' : ''), 'utf8')
      const fd = fs.openSync(tmp, 'r+')
      try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      fs.renameSync(tmp, this.file)
      this.indexed = false
      this.ensureFresh()
      return kept
    } catch {
      return null
    }
  }

  count() {
    this.ensureFresh()
    return this.events.size
  }

  readTodoItems(): TodoItem[] {
    this.ensureFresh()
    return this.latestTodo ? this.latestTodo.todos.map(item => ({ ...item })) : []
  }

  read(afterSeq = 0, limit = 5000): TaskEvent[] {
    const out: TaskEvent[] = []
    this.ensureFresh()
    if (!Number.isFinite(limit) || limit <= 0) return out
    if (this.keysMonotonic) {
      for (const event of this.events.values()) {
        if (event.seq <= afterSeq) continue
        out.push(event)
        if (out.length >= limit) break
      }
      return out
    }
    const seqs = [...this.events.keys()].sort((a, b) => a - b)
    for (const seq of seqs) {
      if (seq <= afterSeq) continue
      const event = this.events.get(seq)
      if (event) out.push(event)
      if (out.length >= limit) break
    }
    return out
  }

  /** Compare a replay candidate with durable history and report the first split. */
  verifyReplay(expected: readonly TaskEvent[]): ReplayResult {
    const actual = this.read(0, Number.MAX_SAFE_INTEGER)
    const normalizedExpected = expected
      .map((event) => migrateTaskEvent(event, event.seq))
      .filter((event): event is TaskEvent => !!event && isTaskEventDurable(event))
    const total = Math.max(normalizedExpected.length, actual.length)
    for (let i = 0; i < total; i++) {
      const want = normalizedExpected[i]
      const got = actual[i]
      if (this.sequenceDivergence && got && got.seq >= this.sequenceDivergence.seq) {
        return { ok: false, checked: i, divergence: this.sequenceDivergence }
      }
      if (!want) return { ok: false, checked: i, divergence: { seq: got.seq, reason: 'unexpected', actual: got } }
      if (!got) return { ok: false, checked: i, divergence: { seq: want.seq, reason: 'missing', expected: want } }
      if (want.seq !== got.seq || canonicalEvent(want) !== canonicalEvent(got)) {
        return { ok: false, checked: i, divergence: { seq: want.seq, reason: 'mismatch', expected: want, actual: got } }
      }
    }
    return { ok: true, checked: total }
  }

  assertReplay(expected: readonly TaskEvent[]) {
    const result = this.verifyReplay(expected)
    if (!result.ok) throw new Error(`Task event replay diverged at seq ${result.divergence?.seq ?? '?'}`)
    return result
  }

  /** `replay(afterSeq)` aliases durable reads; `replay(events)` verifies history. */
  replay(afterSeq?: number | readonly TaskEvent[], limit = 5000): TaskEvent[] | ReplayResult {
    return Array.isArray(afterSeq)
      ? this.verifyReplay(afterSeq)
      : this.read(typeof afterSeq === 'number' ? afterSeq : 0, limit)
  }
}

/** 按文件身份缓存的事件数。身份未变就不打开日志，只留两个标量，不持有事件内容。 */
export class EventCountCache {
  private readonly entries = new Map<string, { identity: string; count: number }>()

  /** 先取身份再计数：期间若有追加，记下的是旧身份，下次会重新核对。 */
  count(file: string, open: () => EventLog): number {
    let identity: string
    let size: bigint
    try {
      const stat = fs.statSync(file, { bigint: true })
      identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
      size = stat.size
    } catch (error) {
      this.entries.delete(file)
      // 没有日志就是零条，不必为它占用一个日志实例
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
      return open().count()
    }
    const known = this.entries.get(file)
    if (known?.identity === identity) return known.count
    const count = open().count()
    // 非空文件数出零条，可能只是这次没读成，不缓存
    if (count || !size) this.entries.set(file, { identity, count })
    else this.entries.delete(file)
    return count
  }

  /** 只留仍在册的日志，对端删掉的任务不再占位 */
  retain(files: ReadonlySet<string>): void {
    for (const file of this.entries.keys()) if (!files.has(file)) this.entries.delete(file)
  }

  forget(file: string): void { this.entries.delete(file) }
}
