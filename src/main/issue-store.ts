import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { Comment, Issue, IssuePriority, IssueStatus, Run, Task, TaskForkMode } from '../shared/types'
import { resolveFamilyId } from '../shared/family'
import { executionRecordFromTask, taskStatusToIssueStatus, validateIssueMove } from '../shared/taskflow'
import { atomicWriteJson, isJsonObject, readJsonFile, withStorageTransaction } from './persistence'
import { readTaskIndex, type TaskIndexDocument } from './store'
import { TaskIndexIO } from './task-index-io'
import { DeferredRunCounters, onlyCountersDiffer, sameRun, type RunCounterChanges } from './issue-update'

/** 只有计数变化时，整份 Issue 索引最多晚这么久落盘 */
const COUNTER_FLUSH_MS = 5000

type TaskDocumentProvider = () => { identity: string; document: TaskIndexDocument; io: TaskIndexIO }

type Persisted = {
  issues: Issue[]
  runs: Run[]
  comments: Comment[]
  nextIdentifier: number
  /** Explicit retention deletes must survive a later task projection. */
  deletedIssueIds?: string[]
  deletedTaskIds?: string[]
  /** One-shot repair gate: set once the historical `updatedAt` pollution caused by
   *  the 0673b63 `familyId` backfill has been reconciled, so later human edits can
   *  never be rolled back by a second repair pass. */
  backfillUpdatedAtRepairedAt?: number
}

function persistedFrom(raw: unknown): Persisted {
  if (raw !== undefined && !isJsonObject(raw)) throw new Error('Invalid Issue index')
  const value = isJsonObject(raw) ? raw : {}
  for (const field of ['issues', 'runs', 'comments']) {
    if (value[field] !== undefined && !Array.isArray(value[field])) throw new Error(`Invalid Issue index: ${field}`)
  }
  const deletedIssueIds = Array.isArray(value.deletedIssueIds)
    ? [...new Set(value.deletedIssueIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
    : undefined
  const deletedTaskIds = Array.isArray(value.deletedTaskIds)
    ? [...new Set(value.deletedTaskIds.filter((id): id is string => typeof id === 'string' && id.length > 0))]
    : undefined
  const backfillUpdatedAtRepairedAt = typeof value.backfillUpdatedAtRepairedAt === 'number'
    && Number.isFinite(value.backfillUpdatedAtRepairedAt)
    && value.backfillUpdatedAtRepairedAt > 0
    ? value.backfillUpdatedAtRepairedAt
    : undefined
  return {
    issues: Array.isArray(value.issues) ? value.issues as Issue[] : [],
    runs: Array.isArray(value.runs) ? value.runs as Run[] : [],
    comments: Array.isArray(value.comments) ? value.comments as Comment[] : [],
    nextIdentifier: typeof value.nextIdentifier === 'number' && Number.isFinite(value.nextIdentifier) && value.nextIdentifier > 0
      ? value.nextIdentifier
      : 1,
    ...(deletedIssueIds?.length ? { deletedIssueIds } : {}),
    ...(deletedTaskIds?.length ? { deletedTaskIds } : {}),
    ...(backfillUpdatedAtRepairedAt !== undefined ? { backfillUpdatedAtRepairedAt } : {})
  }
}

function clonePersisted(value: Persisted): Persisted {
  return structuredClone(value)
}

/** 投影专用副本：projectTasks 与 repairBackfillUpdatedAt 只整体替换记录的顶层字段，
 *  逐条浅拷贝就能保证写失败时原数据不变，不必深拷贝全部正文。 */
function copyForProjection(value: Persisted): Persisted {
  return {
    ...value,
    issues: value.issues.map((issue) => ({ ...issue })),
    runs: value.runs.map((run) => ({ ...run })),
    comments: value.comments.map((comment) => ({ ...comment }))
  }
}

function stableUsageJson(usage: Task['usage'] | undefined): string {
  if (!usage) return ''
  const rec = usage as unknown as Record<string, unknown>
  const keys = Object.keys(usage).sort()
  let out = '{'
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    const val = rec[key]
    if (val === undefined) continue
    if (out.length > 1) out += ','
    out += JSON.stringify(key) + ':' + JSON.stringify(val)
  }
  return out + '}'
}

function updateHashField(hash: ReturnType<typeof createHash>, value: string) {
  hash.update(String(value.length))
  hash.update(':')
  hash.update(value)
}

/** 已提交文档里的任务只有 eventCount 会原地改动，其余改动都换新对象，正文摘要因此可以按对象复用。 */
const taskDigests = new WeakMap<Task, { eventCount: number; digest: string }>()

function taskDigest(task: Task, committed: boolean): string {
  const known = committed ? taskDigests.get(task) : undefined
  if (known?.eventCount === task.eventCount) return known.digest
  const hash = createHash('sha256')
  updateHashField(hash, task.id)
  hash.update(task.suppressIssue ? '1' : '0')
  const fields = task.suppressIssue ? [] : [
    task.issueId ?? '',
    String(task.createdAt),
    task.parentTaskId ?? '',
    task.status,
    task.title,
    task.prompt,
    task.forkedFromIssueId ?? '',
    task.forkedFromTaskId ?? '',
    task.forkMode ?? '',
    task.endedAt !== undefined ? String(task.endedAt) : '',
    task.agentId ?? '',
    task.runId ?? '',
    task.result ?? '',
    task.error ?? '',
    task.backend,
    task.attempt !== undefined ? String(task.attempt) : '',
    task.trigger ?? '',
    task.startedAt !== undefined ? String(task.startedAt) : '',
    String(task.eventCount),
    task.goalId ?? '',
    task.phaseIndex !== undefined ? String(task.phaseIndex) : '',
    task.familyId ?? '',
    stableUsageJson(task.usage)
  ]
  for (const field of fields) updateHashField(hash, field)
  const digest = hash.digest('base64')
  if (committed) taskDigests.set(task, { eventCount: task.eventCount, digest })
  return digest
}

function taskFingerprint(tasks: Task[], committed: boolean): string {
  const hash = createHash('sha256')
  hash.update(String(tasks.length))
  for (const task of tasks) hash.update(taskDigest(task, committed))
  return hash.digest('hex')
}

/** Durable issue/run projection over the existing task execution store. */
export class IssueStore {
  private readonly userDataDir: string
  private readonly file: string
  private readonly taskIndexFile: string
  /** 没有提供方时自用的索引读写口，只认引用，不加载 diff 正文 */
  private readonly taskIndexIO: TaskIndexIO
  private data: Persisted = { issues: [], runs: [], comments: [], nextIdentifier: 1 }
  private lastTaskFingerprint = ''
  /** 指纹与投影文档的磁盘身份绑定：身份未变即文档未变，免重算 13MB 排序键指纹 */
  private fingerprintIdentity: string | undefined
  /** 投影文档缓存：任务索引文件身份未变时复用已解析文档，免 13MB 重读重解析 */
  private projectionCache: { identity: string; document: TaskIndexDocument } | undefined
  /** issues/index.json 磁盘身份：与 this.data 配对，他进程写盘（或本进程落盘）即失效 */
  private dataIdentity: string | undefined
  private readIndexes: {
    identity: string | undefined
    dataRef: Persisted
    byId: Map<string, Issue>
    byIdentifier: Map<string, Issue>
    runsByIssue: Map<string, Run[]>
    runsByTask: Map<string, Run>
    commentsByIssue: Map<string, Comment[]>
  } | undefined
  private latestTasks = new Map<string, Task>()
  private pendingProjection = new Map<string, Task>()
  private projectionTimer: NodeJS.Timeout | undefined
  private projectionRetryMs = 250
  /** 已进内存、尚未落盘的运行计数。任何一次写盘都会带上它们。 */
  private readonly deferredCounters = new DeferredRunCounters()
  private counterTimer: NodeJS.Timeout | undefined
  private closed = false
  private readonly taskDocumentProvider: TaskDocumentProvider | undefined
  private readonly taskIndexWrittenNotifier: (() => void) | undefined

  /** taskDocument 提供方（主/sidecar 进程内接线 TaskStore 权威文档口）：命中即免读盘；
   *  缺省回退到自身按文件身份的解析缓存，独立构造（smoke/独立实例）行为不变。
   *  noteTaskIndexWritten 配套回执通道：provider 模式下回执写盘后由 TaskStore 重配对
   *  缓存身份（内容即其共享文档），双方都免去一次全量重载。 */
  constructor(userDataDir: string, options: { taskDocument?: TaskDocumentProvider; noteTaskIndexWritten?: () => void } = {}) {
    this.userDataDir = userDataDir
    this.file = path.join(userDataDir, 'issues', 'index.json')
    this.taskIndexIO = new TaskIndexIO(path.join(userDataDir, 'tasks'))
    this.taskIndexFile = this.taskIndexIO.file
    this.taskDocumentProvider = options.taskDocument
    this.taskIndexWrittenNotifier = options.noteTaskIndexWritten
    this.data = withStorageTransaction(this.userDataDir, () => {
      const current = this.readDataLocked()
      if (this.backfillIssueIds(current)) this.writeDataLocked(current)
      return current
    })
  }

  /** 与 TaskStore 同构的复合磁盘身份（dev:ino:size:mtimeMs）；不可读视为已变。 */
  private fileIdentity(file: string): string | undefined {
    try {
      const stat = fs.statSync(file, { bigint: true })
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
    } catch {
      return undefined
    }
  }

  private readDataLocked(): Persisted {
    const identity = this.fileIdentity(this.file)
    if (this.dataIdentity !== undefined && identity === this.dataIdentity) return this.data
    const current = persistedFrom(readJsonFile<unknown>(this.file, undefined))
    // 对端换了索引：把未落盘的计数接到新内容上。对端也写过同一次运行时，下次投影从任务重算。
    if (this.deferredCounters.reapply(current.runs)) {
      this.lastTaskFingerprint = ''
      this.fingerprintIdentity = undefined
    }
    this.data = current
    this.dataIdentity = identity
    return current
  }

  /** 统一落盘口：写后同步换新身份，紧随其后的读取不再重读 6.4MB。 */
  private writeDataLocked(next: Persisted): void {
    atomicWriteJson(this.file, next, { compact: true })
    this.data = next
    this.dataIdentity = this.fileIdentity(this.file)
    this.readIndexes = undefined
    this.deferredCounters.clear()
    clearTimeout(this.counterTimer)
    this.counterTimer = undefined
  }

  /** 只有可重算的计数变了：先更新内存，合并后再写盘。中途崩溃由启动投影从任务重算。 */
  private deferCounters(next: Persisted, changes: RunCounterChanges): void {
    this.deferredCounters.add(changes)
    this.data = next
    this.readIndexes = undefined
    this.scheduleCounterFlush()
  }

  private scheduleCounterFlush(): void {
    if (this.counterTimer) return
    this.counterTimer = setTimeout(() => {
      this.counterTimer = undefined
      this.flushCounters()
    }, COUNTER_FLUSH_MS)
    this.counterTimer.unref()
  }

  /** 失败不抛出：计数仍在内存里，未关闭时稍后重试。 */
  private flushCounters(): void {
    if (!this.deferredCounters.size) return
    try {
      withStorageTransaction(this.userDataDir, () => {
        const current = this.readDataLocked()
        if (this.deferredCounters.size) this.writeDataLocked(current)
      })
    } catch (error) {
      console.error('[IssueStore] Run counters not saved yet', error)
      if (!this.closed) this.scheduleCounterFlush()
    }
  }

  private getReadIndexes() {
    this.data = this.readDataLocked()
    if (this.readIndexes && this.readIndexes.dataRef === this.data && this.readIndexes.identity === this.dataIdentity) {
      return this.readIndexes
    }
    const byId = new Map<string, Issue>()
    const byIdentifier = new Map<string, Issue>()
    for (const issue of this.data.issues) {
      if (!byId.has(issue.id)) byId.set(issue.id, issue)
      if (issue.identifier && !byIdentifier.has(issue.identifier)) byIdentifier.set(issue.identifier, issue)
    }
    const runsByIssue = new Map<string, Run[]>()
    const runsByTask = new Map<string, Run>()
    for (const run of this.data.runs) {
      let bucket = runsByIssue.get(run.issueId)
      if (!bucket) { bucket = []; runsByIssue.set(run.issueId, bucket) }
      bucket.push(run)
      const prev = runsByTask.get(run.taskId)
      if (!prev || (run.startedAt ?? 0) > (prev.startedAt ?? 0)) runsByTask.set(run.taskId, run)
    }
    for (const bucket of runsByIssue.values()) {
      if (bucket.length > 1) bucket.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
    }
    const commentsByIssue = new Map<string, Comment[]>()
    for (const comment of this.data.comments) {
      let bucket = commentsByIssue.get(comment.issueId)
      if (!bucket) { bucket = []; commentsByIssue.set(comment.issueId, bucket) }
      bucket.push(comment)
    }
    for (const bucket of commentsByIssue.values()) {
      if (bucket.length > 1) bucket.sort((a, b) => a.createdAt - b.createdAt)
    }
    this.readIndexes = { identity: this.dataIdentity, dataRef: this.data, byId, byIdentifier, runsByIssue, runsByTask, commentsByIssue }
    return this.readIndexes
  }

  /** 投影输入读取：优先进程内 TaskStore 权威文档（零读盘），否则按文件身份复用
   *  已解析文档；身份变化（本进程事务落盘或 sidecar 写盘）才真正重读重解析。
   *  tasks.json 缺失时投影输入只能是调用方传入的 fallback 数组——没有磁盘身份可锚定，
   *  identity 返回 undefined，指纹门对其失效（每次现算，等同旧行为）。 */
  private readProjectionTasksLocked(fallback: Task[]): { tasks: Task[]; document?: TaskIndexDocument; io: TaskIndexIO; identity?: string; fromProvider: boolean } {
    const combinePending = (document: TaskIndexDocument): Task[] => {
      const pending = document.pendingIssueProjections
      if (!pending || !pending.length) return document.tasks
      const currentIds = new Set<string>()
      for (let i = 0; i < document.tasks.length; i++) currentIds.add(document.tasks[i].id)
      const out: Task[] = []
      for (let i = 0; i < pending.length; i++) {
        if (currentIds.has(pending[i].id)) out.push(pending[i])
      }
      for (let i = 0; i < document.tasks.length; i++) out.push(document.tasks[i])
      return out
    }
    const provided = this.taskDocumentProvider?.()
    if (provided && provided.identity) {
      const document = provided.document
      return { tasks: combinePending(document), document, io: provided.io, identity: provided.identity, fromProvider: true }
    }
    const io = this.taskIndexIO
    const identity = this.fileIdentity(this.taskIndexFile)
    if (identity && this.projectionCache?.identity === identity) {
      const document = this.projectionCache.document
      return { tasks: combinePending(document), document, io, identity, fromProvider: false }
    }
    const { document } = readTaskIndex(io, false)
    if (!document) return { tasks: fallback, io, fromProvider: false }
    if (identity) this.projectionCache = { identity, document }
    return { document, tasks: combinePending(document), io, identity, fromProvider: false }
  }

  private backfillIssueIds(data: Persisted): boolean {
    const used = new Set(data.issues.map((issue) => issue.id).filter(Boolean))
    let patched = false
    for (const issue of data.issues) {
      if (issue.id) continue
      issue.id = issue.taskId && !used.has(`iss_${issue.taskId}`) ? `iss_${issue.taskId}` : this.id('iss')
      used.add(issue.id)
      patched = true
    }
    return patched
  }

  private id(prefix: string) { return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}` }

  private findIssue(data: Persisted, id: string) {
    return data.issues.find((issue) => issue.id === id || issue.identifier === id)
  }

  private rebuildLatestTasks(tasks: Task[]) {
    this.latestTasks.clear()
    for (const task of tasks) {
      if (task.suppressIssue) continue
      const key = task.issueId ?? `iss_${task.id}`
      const current = this.latestTasks.get(key)
      if (!current || task.createdAt >= current.createdAt) this.latestTasks.set(key, task)
    }
  }

  /** Rebuild the projection from committed task snapshots. */
  sync(tasks: Task[]) {
    withStorageTransaction(this.userDataDir, () => {
      const { tasks: committedTasks, document, io, identity, fromProvider } = this.readProjectionTasksLocked(tasks)
      const fingerprint = identity !== undefined && this.fingerprintIdentity === identity ? this.lastTaskFingerprint : taskFingerprint(committedTasks, identity !== undefined)
      const current = this.readDataLocked()

      // Reads still refresh local state. A different IssueStore instance may
      // have committed comments or metadata since the previous projection.
      if (fingerprint === this.lastTaskFingerprint && !document?.pendingIssueProjections?.length) {
        this.data = current
        // 内容等价的索引改写（如 TaskStore 同内容落盘）也要认领新身份：
        // 否则身份门永远判「变过」，每次 sync 都重算一遍 13MB 指纹
        this.fingerprintIdentity = identity
        this.rebuildLatestTasks(committedTasks)
        return
      }

      const next = copyForProjection(current)
      // 一次性历史修复必须早于投影：先还原被 0673b63 批量刷脏的 updatedAt，
      // 投影随后在正确的基线上继续推进（也不会再用结构回填补丁覆盖恢复值）。
      const repaired = current.issues.length > 0 && !next.backfillUpdatedAtRepairedAt && committedTasks.length > 0
        ? this.repairBackfillUpdatedAt(next, committedTasks, document !== undefined)
        : false
      const counters: RunCounterChanges = new Map()
      const mutated = this.projectTasks(next, committedTasks, counters) || repaired
      // 回执依赖已落盘的 Issue：有待清回执时，计数也不能只留在内存里
      const counted = counters.size > 0 || this.deferredCounters.size > 0
      if (mutated || (counted && (this.closed || !!document?.pendingIssueProjections?.length))) this.writeDataLocked(next)
      else if (counters.size) this.deferCounters(next, counters)
      // Acknowledgement follows the Issue commit. Replaying after an ack write
      // failure finds the same run/report identities and cannot duplicate them.
      if (document?.pendingIssueProjections?.length) {
        const acknowledged = document.pendingIssueProjections
        delete document.pendingIssueProjections
        try {
          io.write(document)
        } catch (error) {
          // 回执写失败回滚内存字段：provider 路径下 document 是 TaskStore 的共享缓存
          // 文档，提前删除会让下一次 sync 误判「无待回执」而永久丢失回执队列
          document.pendingIssueProjections = acknowledged
          throw error
        }
        if (fromProvider) {
          // provider 模式：写盘内容即 TaskStore 共享文档，通知其重配对缓存身份，
          // 双方都免去一次全量重载；自身无需维护 projectionCache（永不走该分支读）
          this.taskIndexWrittenNotifier?.()
        } else {
          this.projectionCache = { identity: this.fileIdentity(this.taskIndexFile) ?? '', document }
        }
      }

      // A failed write leaves both the old fingerprint and the old in-memory
      // snapshot intact, so the next sync retries the same projection.
      this.lastTaskFingerprint = fingerprint
      this.fingerprintIdentity = identity
      this.rebuildLatestTasks(committedTasks)
    })
  }

  /** Projection failure must not fail an already committed execution or creation. */
  syncEventually(tasks: Task[]) {
    if (this.closed) return
    try {
      this.sync(tasks)
      this.pendingProjection.clear()
      clearTimeout(this.projectionTimer)
      this.projectionTimer = undefined
      this.projectionRetryMs = 250
    } catch (error) {
      for (const task of tasks) this.pendingProjection.set(task.id + ':' + executionRecordFromTask(task).id, structuredClone(task))
      console.error('[IssueStore] Projection pending; committed tasks retained', error)
      if (!this.projectionTimer) {
        this.projectionTimer = setTimeout(() => {
          this.projectionTimer = undefined
          this.syncEventually([...this.pendingProjection.values()])
        }, this.projectionRetryMs)
        this.projectionTimer.unref()
        this.projectionRetryMs = Math.min(this.projectionRetryMs * 2, 5000)
      }
    }
  }

  syncTaskEventually(task: Task, parent?: Task) {
    const latest = this.latestTasks.get(task.issueId ?? 'iss_' + task.id)
    this.syncEventually([...(latest && latest.id !== task.id ? [latest] : []), task, ...(parent ? [parent] : [])])
  }

  /**
   * Return the durable Issue when it is available, otherwise expose the same
   * stable task-derived identity that the next projection will persist.
   *
   * This is deliberately read-only. A failed projection must not make an IPC
   * creation request create a second Task just to manufacture an Issue.
   */
  issueForTask(task: Task): Issue {
    const issueId = task.issueId ?? `iss_${task.id}`
    try {
      const issue = this.get(issueId)
      if (issue) return issue
    } catch {
      // The committed Task is still the source of truth while the projection
      // is unavailable. Return the deterministic view below and let the retry
      // timer repair durable Issue state.
    }
    const delegated = !!task.parentTaskId
    return {
      id: issueId,
      identifier: `YOU-PENDING-${issueId}`,
      title: task.title,
      description: task.prompt,
      status: taskStatusToIssueStatus(task.status),
      priority: 'none',
      labels: delegated ? ['委派'] : [],
      position: task.createdAt,
      createdBy: delegated ? 'agent' : 'user',
      createdAt: task.createdAt,
      updatedAt: task.endedAt ?? task.createdAt,
      taskId: task.id,
      ...(task.agentId ? { assignee: { type: 'agent' as const, id: task.agentId } } : {})
    }
  }

  close() {
    this.closed = true
    clearTimeout(this.projectionTimer)
    this.projectionTimer = undefined
    clearTimeout(this.counterTimer)
    this.counterTimer = undefined
    this.flushCounters()
  }

  /**
   * 一次性无损修复 `0673b63` 的 familyId 回填写脏 `updatedAt`。
   *
   * 该提交让结构回填补丁也盖 `Date.now()`，升级启动后全库历史 Issue 被同批刷成同一时刻：
   * 看板「今天」吞掉全部历史、历史日期下拉消失、30 天保留计时器整体重置。刷脏值本身
   * 无法与真实人工编辑区分，但可以用「证据上界」反证——一条 Issue 的真实活动时间不可能
   * 晚于它自己的任务 / Run / 评论 / 创建时间。据此识别两类污染：
   *   1) 同一批量投影突发簇（相邻 updatedAt 间隔 <= 5s 且簇大小 >= 3）；
   *   2) 零人工编辑痕迹（从未经过 updateIssue：无 statusOverride / priority=none /
   *      无 dueDate / 未置顶 / 标签只有自动补的「委派」）。
   * 只有这两类才回退到 `derivedActivityAt`，独立人工编辑过的记录原样保留。
   * 修复成功后落盘 `backfillUpdatedAtRepairedAt` 永久关闸，之后人工编辑绝不被二次回退。
   */
  private repairBackfillUpdatedAt(data: Persisted, tasks: Task[], hasTaskDocument: boolean): boolean {
    if (!data.issues.length) return false
    const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0

    const tasksById = new Map<string, Task>()
    const tasksByIssueId = new Map<string, Task[]>()
    const bareTasksById = new Map<string, Task>()
    for (const task of tasks) {
      // 归属证据宁多勿少：多算只会抬高基线、少修，不会误伤真实人工时间戳。
      if (!tasksById.has(task.id)) tasksById.set(task.id, task)
      if (task.issueId) {
        const bucket = tasksByIssueId.get(task.issueId)
        if (bucket) bucket.push(task)
        else tasksByIssueId.set(task.issueId, [task])
      } else {
        bareTasksById.set(task.id, task)
      }
    }
    const runsByIssueId = new Map<string, Run[]>()
    for (const run of data.runs) {
      const bucket = runsByIssueId.get(run.issueId)
      if (bucket) bucket.push(run)
      else runsByIssueId.set(run.issueId, [run])
    }
    const commentsByIssueId = new Map<string, Comment[]>()
    for (const comment of data.comments) {
      const bucket = commentsByIssueId.get(comment.issueId)
      if (bucket) bucket.push(comment)
      else commentsByIssueId.set(comment.issueId, [comment])
    }

    const matchedTaskIssueIds = new Set<string>()
    const suspects: { issue: Issue; derivedActivityAt: number }[] = []
    for (const issue of data.issues) {
      let derivedActivityAt = 0
      let hasEvidence = false
      const note = (at: unknown) => {
        if (validTime(at) && at > derivedActivityAt) derivedActivityAt = at
      }
      if (validTime(issue.createdAt)) {
        derivedActivityAt = issue.createdAt
        hasEvidence = true
      }
      note(issue.pinnedAt)
      const attributed = tasksByIssueId.get(issue.id) ?? []
      for (const task of attributed) {
        matchedTaskIssueIds.add(issue.id)
        hasEvidence = true
        note(task.createdAt)
        note(task.startedAt)
        note(task.endedAt)
      }
      const legacyTask = issue.taskId ? tasksById.get(issue.taskId) : undefined
      if (legacyTask) {
        matchedTaskIssueIds.add(issue.id)
        hasEvidence = true
        note(legacyTask.createdAt)
        note(legacyTask.startedAt)
        note(legacyTask.endedAt)
      }
      if (issue.id.startsWith('iss_')) {
        // 历史任务未落 issueId 时沿用 `iss_<taskId>` 约定
        const derivedTask = bareTasksById.get(issue.id.slice('iss_'.length))
        if (derivedTask) {
          matchedTaskIssueIds.add(issue.id)
          hasEvidence = true
          note(derivedTask.createdAt)
          note(derivedTask.startedAt)
          note(derivedTask.endedAt)
        }
      }
      for (const run of runsByIssueId.get(issue.id) ?? []) {
        hasEvidence = true
        note(run.startedAt)
        note(run.finishedAt)
      }
      for (const comment of commentsByIssueId.get(issue.id) ?? []) {
        hasEvidence = true
        note(comment.createdAt)
      }
      if (!hasEvidence || !validTime(issue.updatedAt)) continue
      // 60s 容差：吸收「任务收尾 → 投影落盘」的合法时钟抖动
      if (issue.updatedAt <= derivedActivityAt + 60_000) continue
      suspects.push({ issue, derivedActivityAt })
    }

    let mutated = false
    suspects.sort((a, b) => a.issue.updatedAt - b.issue.updatedAt)
    let clusterStart = 0
    while (clusterStart < suspects.length) {
      let clusterEnd = clusterStart + 1
      while (clusterEnd < suspects.length && suspects[clusterEnd].issue.updatedAt - suspects[clusterEnd - 1].issue.updatedAt <= 5_000) clusterEnd++
      const burst = clusterEnd - clusterStart >= 3
      for (let index = clusterStart; index < clusterEnd; index++) {
        const suspect = suspects[index]
        // 簇内是机器批量刷写（即便曾被人工设过优先级/标签/statusOverride 也被同批刷脏）；
        // 簇外的单条疑似记录只有在零人工编辑痕迹时才回退。
        if (!burst && hasHumanEditTrace(suspect.issue)) continue
        if (suspect.issue.updatedAt === suspect.derivedActivityAt) continue
        suspect.issue.updatedAt = suspect.derivedActivityAt
        mutated = true
      }
      clusterStart = clusterEnd
    }

    // 只有「完整 tasks.json 目录」或「所有 Issue 都能对上任务」才敢确认这是全量基线；
    // 否则保留未关闸状态，等下一次带全量任务的 sync 继续修复。
    if (hasTaskDocument || data.issues.every((issue) => matchedTaskIssueIds.has(issue.id))) {
      data.backfillUpdatedAtRepairedAt = Date.now()
      mutated = true
    }
    return mutated
  }

  /** 返回是否有必须立即落盘的改动；只有计数不同的运行记进 counters，不算在内。 */
  private projectTasks(data: Persisted, tasks: Task[], counters: RunCounterChanges): boolean {
    let mutated = false
    const deleted = new Set(data.deletedIssueIds ?? [])
    const deletedTasks = new Set(data.deletedTaskIds ?? [])
    const latestByIssue = new Map<string, Task>()
    type IndexedIssue = { issue: Issue; order: number }
    const issuesById = new Map<string, IndexedIssue>()
    const taskIdHeaps = new Map<string, IndexedIssue[]>()
    const pushTaskIdCandidate = (entry: IndexedIssue) => {
      const key = entry.issue.taskId
      if (key === undefined) return
      const heap = taskIdHeaps.get(key) ?? []
      let index = heap.length
      heap.push(entry)
      while (index > 0) {
        const parent = Math.floor((index - 1) / 2)
        if (heap[parent].order <= entry.order) break
        heap[index] = heap[parent]
        index = parent
      }
      heap[index] = entry
      taskIdHeaps.set(key, heap)
    }
    const firstIssueByTaskId = (taskId: string) => {
      const heap = taskIdHeaps.get(taskId)
      while (heap?.length && heap[0].issue.taskId !== taskId) {
        const tail = heap.pop()!
        if (!heap.length) break
        let index = 0
        while (true) {
          const left = index * 2 + 1
          const right = left + 1
          if (left >= heap.length) break
          const child = right < heap.length && heap[right].order < heap[left].order ? right : left
          if (heap[child].order >= tail.order) break
          heap[index] = heap[child]
          index = child
        }
        heap[index] = tail
      }
      return heap?.[0]
    }
    const findProjectionIssue = (taskId: string, issueId?: string, includeEmptyIssueId = false) => {
      const byTask = firstIssueByTaskId(taskId)
      const byId = issueId !== undefined && (includeEmptyIssueId || !!issueId) ? issuesById.get(issueId) : undefined
      return byTask && byId ? (byTask.order <= byId.order ? byTask : byId) : byTask ?? byId
    }
    const addIssueIndex = (issue: Issue, order: number) => {
      const entry = { issue, order }
      if (!issuesById.has(issue.id)) issuesById.set(issue.id, entry)
      pushTaskIdCandidate(entry)
      return entry
    }
    for (let index = 0; index < data.issues.length; index++) addIssueIndex(data.issues[index], index)

    const runsById = new Map<string, Run>()
    for (const run of data.runs) if (!runsById.has(run.id)) runsById.set(run.id, run)
    const taskById = new Map<string, Task>()
    for (const task of tasks) if (!taskById.has(task.id)) taskById.set(task.id, task)
    // 统一家族 ID：任务显式落盘值优先；历史旧记录沿 parentTaskId → continuesFrom 惰性回溯
    const familyIdOf = (task: Task): string | undefined => {
      const direct = typeof task.familyId === 'string' ? task.familyId.trim() : ''
      if (direct) return direct
      const resolved = resolveFamilyId(task, taskById).trim()
      return resolved || undefined
    }

    const reportKey = (issueId: string, runId: string) => JSON.stringify([issueId, runId])
    const legacyReportKey = (issueId: string, authorId: string, content: string, createdAt: number) => JSON.stringify([issueId, authorId, content, String(createdAt)])
    const reportsByRun = new Map<string, Comment>()
    for (const comment of data.comments) {
      if (comment.author.type !== 'agent') continue
      if (comment.runId !== undefined) {
        const key = reportKey(comment.issueId, comment.runId)
        if (!reportsByRun.has(key)) reportsByRun.set(key, comment)
      }
    }
    // 键含评论全文，只有出现缺报告的收尾运行时才值得建
    let legacyIndex: Map<string, Comment[]> | undefined
    const legacyReportsByMatch = () => {
      if (legacyIndex) return legacyIndex
      legacyIndex = new Map()
      for (const comment of data.comments) {
        if (comment.author.type !== 'agent' || comment.runId) continue
        const key = legacyReportKey(comment.issueId, comment.author.id, comment.content, comment.createdAt)
        const matching = legacyIndex.get(key)
        if (matching) matching.push(comment)
        else legacyIndex.set(key, [comment])
      }
      return legacyIndex
    }

    for (const task of tasks) {
      if (task.suppressIssue) continue
      const key = task.issueId ?? `iss_${task.id}`
      const current = latestByIssue.get(key)
      if (!current || task.createdAt >= current.createdAt) latestByIssue.set(key, task)
    }

    for (const task of tasks) {
      if (task.suppressIssue) continue
      const issueId = task.issueId ?? `iss_${task.id}`
      if (deleted.has(issueId) || deletedTasks.has(task.id)) continue

      const existingEntry = findProjectionIssue(task.id, task.issueId)
      const existing = existingEntry?.issue
      const isDelegated = !!task.parentTaskId
      const derivedStatus = taskStatusToIssueStatus(task.status)
      const status = existingStatus(existing, task.status, derivedStatus)
      const isLatest = latestByIssue.get(issueId)?.id === task.id

      if (!existing) {
        const issue: Issue = {
          id: issueId,
          identifier: `YOU-${data.nextIdentifier++}`,
          title: task.title,
          description: task.prompt,
          status,
          priority: 'none',
          labels: isDelegated ? ['委派'] : [],
          position: task.createdAt,
          ...(task.forkedFromIssueId ? { forkedFromIssueId: task.forkedFromIssueId } : {}),
          ...(task.forkedFromTaskId ? { forkedFromTaskId: task.forkedFromTaskId } : {}),
          ...(task.forkMode ? { forkMode: task.forkMode } : {}),
          createdBy: isDelegated ? 'agent' : 'user',
          createdAt: task.createdAt,
          updatedAt: task.endedAt ?? task.createdAt,
          taskId: task.id
        }
        if (task.agentId) issue.assignee = { type: 'agent', id: task.agentId }
        const familyId = familyIdOf(task)
        if (familyId) issue.familyId = familyId
        addIssueIndex(issue, data.issues.length)
        data.issues.push(issue)
        mutated = true
      } else {
        // 真实活动变更 vs 结构/模式回填：只有前者能推进 updatedAt。
        // `0673b63` 起 familyId 回填也走同一句 `Object.assign(..., { updatedAt: Date.now() })`，
        // 升级启动重投影把全库历史 Issue 一次性刷成「今天」：看板「今天」吞掉全部历史、
        // 历史日期下拉清空、30 天保留计时器集体重置。结构字段必须原地回填、时间戳不动。
        const activityPatch: Partial<Issue> = {}
        const schemaPatch: Partial<Issue> = {}
        if (isLatest && existing.taskId !== task.id) activityPatch.taskId = task.id
        if (isLatest && existing.title !== task.title) activityPatch.title = task.title
        if (isLatest && !task.transfer && existing.description !== task.prompt) activityPatch.description = task.prompt
        if (isLatest && existing.status !== status) activityPatch.status = status
        if (isLatest && task.agentId && existing.assignee?.id !== task.agentId) activityPatch.assignee = { type: 'agent', id: task.agentId }
        if (isLatest && task.forkedFromIssueId && existing.forkedFromIssueId !== task.forkedFromIssueId) schemaPatch.forkedFromIssueId = task.forkedFromIssueId
        if (isLatest && task.forkedFromTaskId && existing.forkedFromTaskId !== task.forkedFromTaskId) schemaPatch.forkedFromTaskId = task.forkedFromTaskId
        if (isLatest && task.forkMode && existing.forkMode !== task.forkMode) schemaPatch.forkMode = task.forkMode
        if (isLatest) {
          const familyId = familyIdOf(task)
          if (familyId && existing.familyId !== familyId) schemaPatch.familyId = familyId
        }
        if (isDelegated && existing.createdBy !== 'agent') schemaPatch.createdBy = 'agent'
        if (isDelegated && !existing.labels.includes('委派')) schemaPatch.labels = [...existing.labels, '委派']
        const touchesActivity = Object.keys(activityPatch).length > 0
        if (touchesActivity || Object.keys(schemaPatch).length) {
          const previousTaskId = existing.taskId
          Object.assign(existing, schemaPatch)
          if (touchesActivity) {
            Object.assign(existing, activityPatch)
            // 忠实反映实时任务的启动/完成/新运行时间；绝不让历史任务重投影把旧记录拖成「今天」。
            const taskActivityAt = Math.max(task.endedAt ?? 0, task.startedAt ?? 0, task.createdAt ?? 0)
            if (taskActivityAt > 0) {
              const currentUpdatedAt = typeof existing.updatedAt === 'number' && Number.isFinite(existing.updatedAt) ? existing.updatedAt : 0
              existing.updatedAt = Math.max(currentUpdatedAt, taskActivityAt)
            } else {
              existing.updatedAt = Date.now()
            }
          }
          if (previousTaskId !== existing.taskId && existingEntry) pushTaskIdCandidate(existingEntry)
          mutated = true
        }
      }

      const issue = firstIssueByTaskId(task.id)?.issue ?? issuesById.get(issueId)?.issue
      if (!issue || (task.status === 'queued' && !task.runId)) continue

      const execution = executionRecordFromTask(task)
      const run: Run = { ...execution, issueId: issue.id }
      const currentRun = runsById.get(run.id)
      if (currentRun) {
        if (!sameRun(currentRun, run)) {
          if (!onlyCountersDiffer(currentRun, run)) mutated = true
          else if (!counters.has(run.id)) counters.set(run.id, { before: { ...currentRun }, after: currentRun })
          Object.assign(currentRun, run)
        }
      } else {
        data.runs.push(run)
        runsById.set(run.id, run)
        mutated = true
      }

      if (task.status !== 'done' && task.status !== 'failed') continue
      const reportText = task.status === 'done' ? task.result?.trim() : task.error?.trim()
      const reportContent = task.status === 'done'
        ? reportText
        : reportText ? `Agent execution error: ${reportText}` : 'Agent execution error'
      const runReportKey = reportKey(issue.id, run.id)
      const report = reportsByRun.get(runReportKey)
      const expectedAuthorId = task.agentId ?? task.backend
      // Legacy comments have no runId. Claim one only when the producing
      // agent and the terminal timestamp both prove that it belongs to this
      // execution. Multiple matching comments are ambiguous and remain
      // untouched; this run receives its own report instead.
      const legacyKey = !report && reportContent && typeof task.endedAt === 'number'
        ? legacyReportKey(issue.id, expectedAuthorId, reportContent, task.endedAt)
        : undefined
      const legacyReports = legacyKey ? legacyReportsByMatch().get(legacyKey) ?? [] : []
      const legacyReport = legacyReports.length === 1 ? legacyReports[0] : undefined
      if (report) {
        if (reportContent !== report.content) {
          report.content = reportContent ?? ''
          mutated = true
        }
      } else if (legacyReport) {
        // A legacy report can only be claimed by this one execution. Once it
        // has a runId, an identical later run receives its own report.
        legacyReport.runId = run.id
        legacyReportsByMatch().delete(legacyKey!)
        reportsByRun.set(runReportKey, legacyReport)
        mutated = true
      } else if ((task.status === 'done' || task.status === 'failed') && reportContent) {
        const comment: Comment = {
          id: this.id('com'),
          issueId: issue.id,
          author: { type: 'agent', id: task.agentId ?? task.backend },
          content: reportContent,
          reactions: [],
          runId: run.id,
          createdAt: task.endedAt ?? Date.now()
        }
        data.comments.push(comment)
        reportsByRun.set(runReportKey, comment)
        mutated = true
      }
    }

    // Parent links are part of the Issue projection, while Task remains the
    // scheduling source of truth.
    for (const task of tasks) {
      if (task.suppressIssue || !task.parentTaskId) continue
      const child = findProjectionIssue(task.id, task.issueId)?.issue
      const parent = taskById.get(task.parentTaskId)
      const parentIssue = parent && findProjectionIssue(parent.id, parent.issueId, true)?.issue
      if (child && parentIssue && child.parentIssueId !== parentIssue.id) {
        // 父链是结构回填，不是活动：只补字段，绝不动 updatedAt。
        child.parentIssueId = parentIssue.id
        mutated = true
      }
    }
    return mutated
  }

  /** Apply one task change without rebuilding unrelated Issues. */
  syncTask(task: Task, parent?: Task) {
    if (task.suppressIssue) return
    const key = task.issueId ?? `iss_${task.id}`
    const latest = this.latestTasks.get(key)
    const candidates = [
      ...(latest && latest.id !== task.id ? [latest] : []),
      task,
      ...(parent ? [parent] : [])
    ]
    this.sync(candidates)
  }

  deleteIssue(id: string): boolean {
    return withStorageTransaction(this.userDataDir, () => {
      const current = this.readDataLocked()
      const issue = current.issues.find((item) => item.id === id)
      if (!issue) {
        this.data = current
        return false
      }
      const next = clonePersisted(current)
      next.issues = next.issues.filter((item) => item.id !== id)
      next.runs = next.runs.filter((run) => run.issueId !== id)
      next.comments = next.comments.filter((comment) => comment.issueId !== id)
      next.deletedIssueIds = [...new Set([...(next.deletedIssueIds ?? []), id])]
      next.deletedTaskIds = [...new Set([...(next.deletedTaskIds ?? []), issue.taskId])]
      this.writeDataLocked(next)
      this.latestTasks.delete(id)
      this.lastTaskFingerprint = ''
      this.fingerprintIdentity = undefined
      return true
    })
  }

  list() {
    this.data = this.readDataLocked()
    return [...this.data.issues].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(id: string) {
    const idx = this.getReadIndexes()
    return idx.byId.get(id) ?? idx.byIdentifier.get(id)
  }

  runs(issueId: string) {
    return (this.getReadIndexes().runsByIssue.get(issueId) ?? []).slice()
  }

  /** Return the most recent projected run for a compatibility task. */
  runForTask(taskId: string) {
    return this.getReadIndexes().runsByTask.get(taskId)
  }

  // 评论可原地修订报告内容；不能只比较数量或最后一条的时间。
  // 读索引随落盘或外部替换重建，按桶惰性缓存，只计算被推送的 Issue。
  private readonly commentVersions = new WeakMap<Comment[], string>()
  commentsVersion(issueId: string): string {
    const bucket = this.getReadIndexes().commentsByIssue.get(issueId)
    if (!bucket?.length) return '0'
    let version = this.commentVersions.get(bucket)
    if (!version) {
      version = createHash('sha256').update(JSON.stringify(bucket)).digest('base64url')
      this.commentVersions.set(bucket, version)
    }
    return version
  }

  comments(issueId: string) {
    return (this.getReadIndexes().commentsByIssue.get(issueId) ?? []).slice()
  }

  addComment(issueId: string, content: string, author: { type: 'agent' | 'user'; id: string } = { type: 'user', id: 'user' }, source?: { meetingId?: string; sourceTurnId?: string }): Comment | null {
    if (!content.trim()) return null
    return withStorageTransaction(this.userDataDir, () => {
      const current = this.readDataLocked()
      const issue = this.findIssue(current, issueId)
      if (!issue) {
        // 暗坑补灯：返回 null 是"未送达"而非"已送达但没人看"——必须留下可查的痕迹，
        // 调用方据此降级到任务证据/事件通道
        console.warn(`[issue-store] addComment dropped: issue ${issueId} not found (${content.length} chars discarded)`)
        this.data = current
        return null
      }
      const duplicate = source?.meetingId && source.sourceTurnId ? current.comments.find((comment) => comment.issueId === issue.id && comment.meetingId === source.meetingId && comment.sourceTurnId === source.sourceTurnId) : undefined
      if (duplicate) { this.data = current; return duplicate }
      const next = clonePersisted(current)
      const nextIssue = this.findIssue(next, issue.id)!
      const comment: Comment = { id: this.id('com'), issueId: nextIssue.id, author, content: content.trim(), reactions: [], createdAt: Date.now(), ...(source?.meetingId ? { meetingId: source.meetingId, sourceTurnId: source.sourceTurnId } : {}) }
      next.comments.push(comment)
      nextIssue.updatedAt = comment.createdAt
      this.writeDataLocked(next)
      return comment
    })
  }

  updateMetadata(id: string, patch: { priority?: IssuePriority; labels?: string[]; dueDate?: number; pinned?: boolean; pinNote?: string }) {
    return this.updateIssue(id, patch)
  }

  updateWorkflow(id: string, status: IssueStatus) {
    // 人工流转走 shared/taskflow 的 ISSUE_TRANSITIONS 矩阵（与任务/目标同款防线）：
    // UI 只渲染合法目标，这里是后端兜底——非法流转拒绝写盘并抛出中文原因。
    return this.updateIssue(id, { status })
  }

  /** 机器收口通道（审核裁决 pass/fail、finalizeIssue）：语义即「直达终态/受阻」，
   *  不受人工矩阵约束（矩阵管的是 UI 人工流转），行为与旧 updateWorkflow 一致。 */
  settleWorkflow(id: string, status: IssueStatus) {
    return this.updateIssue(id, { status, settle: true })
  }

  /** Combined IPC update retained for callers that change workflow and metadata together. */
  update(id: string, patch: { priority?: IssuePriority; labels?: string[]; dueDate?: number; status?: IssueStatus; pinned?: boolean; pinNote?: string }) {
    return this.updateIssue(id, patch)
  }

  /** 清除人工状态覆盖（如转接指定队长重开 Issue 时，让看板状态重新跟随新队长的实时执行态） */
  clearStatusOverride(id: string): Issue | null {
    return withStorageTransaction(this.userDataDir, () => {
      const current = this.readDataLocked()
      const issue = this.findIssue(current, id)
      if (!issue) {
        this.data = current
        return null
      }
      if (issue.statusOverride === undefined) {
        this.data = current
        return issue
      }
      const next = clonePersisted(current)
      const nextIssue = this.findIssue(next, issue.id)!
      delete nextIssue.statusOverride
      nextIssue.updatedAt = Date.now()
      this.writeDataLocked(next)
      this.lastTaskFingerprint = ''
      this.fingerprintIdentity = undefined
      return nextIssue
    })
  }

  private updateIssue(id: string, patch: { priority?: IssuePriority; labels?: string[]; dueDate?: number; status?: IssueStatus; pinned?: boolean; pinNote?: string; settle?: boolean }) {
    return withStorageTransaction(this.userDataDir, () => {
      const current = this.readDataLocked()
      const issue = this.findIssue(current, id)
      if (!issue) {
        this.data = current
        return null
      }
      // settle = 机器收口（审核裁决/finalize），直达不校验；否则人工流转必须过矩阵
      if (patch.status && patch.status !== issue.status && !patch.settle) {
        const verdict = validateIssueMove(issue.status, patch.status)
        if (!verdict.ok) {
          this.data = current
          throw new Error(verdict.error)
        }
      }
      const next = clonePersisted(current)
      const nextIssue = this.findIssue(next, issue.id)!
      this.applyMetadata(nextIssue, patch)
      if (patch.status) {
        nextIssue.status = patch.status
        nextIssue.statusOverride = patch.status
      }
      nextIssue.updatedAt = Date.now()
      this.writeDataLocked(next)
      return nextIssue
    })
  }

  private applyMetadata(issue: Issue, patch: { priority?: IssuePriority; labels?: string[]; dueDate?: number; pinned?: boolean; pinNote?: string }) {
    if (patch.priority) issue.priority = priorityForIssue(patch.priority)
    if (patch.labels) issue.labels = [...new Set(patch.labels.map((label) => label.trim()).filter(Boolean))].slice(0, 20)
    if (patch.dueDate !== undefined) issue.dueDate = patch.dueDate > 0 ? patch.dueDate : undefined
    if (patch.pinned === true) {
      issue.pinned = true
      if (!issue.pinnedAt) issue.pinnedAt = Date.now()
    } else if (patch.pinned === false) {
      issue.pinned = undefined
      issue.pinnedAt = undefined
      if (patch.pinNote === undefined) issue.pinNote = undefined
    }
    if (patch.pinNote !== undefined) {
      const trimmed = patch.pinNote.trim().slice(0, 120)
      issue.pinNote = trimmed || undefined
    }
  }

  deleteMeetingComments(meetingId: string): void {
    withStorageTransaction(this.userDataDir, () => {
      const current = this.readDataLocked()
      const next = clonePersisted(current)
      next.comments = next.comments.filter((comment) => comment.meetingId !== meetingId)
      this.writeDataLocked(next)
    })
  }
}

/** 零人工编辑痕迹：`updateIssue` 之外（从未经人工改过状态/优先级/截止日/置顶/标签）的记录。 */
function hasHumanEditTrace(issue: Issue): boolean {
  return issue.statusOverride !== undefined
    || issue.priority !== 'none'
    || issue.dueDate !== undefined
    || !!issue.pinned
    || !(issue.labels ?? []).every((label) => label === '委派')
}

function existingStatus(issue: Issue | undefined, taskStatus: Task['status'], derived: IssueStatus): IssueStatus {
  // A human workflow choice is durable. An active execution is the only
  // transient state allowed to surface over it.
  if (issue?.statusOverride && taskStatus !== 'running') return issue.statusOverride
  return derived
}

export function priorityForIssue(value: unknown): IssuePriority {
  return value === 'urgent' || value === 'high' || value === 'medium' || value === 'low' ? value : 'none'
}
