// 任务索引的磁盘形态。tasks.json 只留 diff 引用，大段正文按内容摘要存进任务目录，
// 内存里的 Task 仍带完整 gitDiff。TaskStore 与 IssueStore 都必须经这里读写索引。
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { Task } from '../shared/types'
import { atomicWriteJson, atomicWriteText, isJsonObject, readJsonFile } from './persistence'

/** 超过此 UTF-8 字节数的 gitDiff 不进索引。 */
export const GIT_DIFF_INLINE_LIMIT = 4096
/** 单次写索引最多花这么久同步迁出旧正文，余下的保持内联。主进程由 externalize 在后台迁移，
 *  这里只兜住没有后台迁移的进程。本次新产生的 diff 不受它限制。 */
const SPILL_BUDGET_MS = 10
/** 后台迁移最多扫几遍，防止个别文件反复对不上时空转 */
const EXTERNALIZE_PASSES = 5

const DIFF_FILE = /^git-diff-[a-f0-9]{64}\.patch$/
/** 正文文件，以及写到一半就退出留下的临时文件 */
const DIFF_RESIDUE = /^git-diff-[a-f0-9]{64}\.patch(\..+\.tmp)?$/
/** 索引顶层标记，表示写入方认得 gitDiffRef。旧版本写回时会连同引用一起丢掉它，据此触发找回。 */
const REF_MARKER = 'gitDiffRefs'
const TASK_ID = /^[A-Za-z0-9_-]{1,160}$/

export interface GitDiffRef {
  sha256: string
  bytes: number
}

/** 索引里有引用、内存里没有正文的任务（文件缺失，或调用方不需要正文）。写回时原样保留。 */
export type DetachedGitDiffs = Map<string, GitDiffRef>

/** 后台已写好、索引还没引用的正文。改用引用前要核对文件仍是当时写下的那个。 */
interface PreparedDiff extends GitDiffRef {
  text: string
  stamp: string
  /** 写完时目录里还有别的正文或临时文件，改用引用后需要清理 */
  cluttered: boolean
}

/** 后台迁移需要的存储操作，由 TaskStore 提供 */
export interface ExternalizeHost {
  /** 内存里的任务，不触发读盘 */
  tasks(): readonly Task[]
  get(id: string): Task | undefined
  /** 持锁并对齐磁盘索引后执行 */
  locked(action: (document: IndexEnvelope) => void): void
  /** 落一次索引，让写好的正文改用引用 */
  publish(): void
}

interface IndexEnvelope {
  tasks: Task[]
  pendingTaskSnapshots?: string[]
  pendingTaskDeletes?: string[]
  detachedGitDiffs?: DetachedGitDiffs
}

const warned = new Set<string>()
function warnOnce(file: string, message: string, error?: unknown): void {
  const key = file + '\n' + message
  if (warned.has(key)) return
  warned.add(key)
  console.warn(`[TaskIndex] ${message}：${file}`, ...(error === undefined ? [] : [error]))
}

function parseRef(value: unknown): GitDiffRef | undefined {
  if (!isJsonObject(value) || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)
    || !Number.isSafeInteger(value.bytes) || Number(value.bytes) < 0) return undefined
  return { sha256: value.sha256, bytes: Number(value.bytes) }
}

const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

function diffFile(tasksDir: string, id: string, sha256: string): string {
  return path.join(tasksDir, id, `git-diff-${sha256}.patch`)
}

const isLarge = (text: unknown): text is string => typeof text === 'string'
  && (text.length > GIT_DIFF_INLINE_LIMIT || Buffer.byteLength(text) > GIT_DIFF_INLINE_LIMIT)

const stampOf = (stat: fs.BigIntStats): string => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`

/** 读不到或摘要不符返回 undefined，只告警，不抛错。 */
function readDiff(tasksDir: string, id: string, ref: GitDiffRef): string | undefined {
  const file = diffFile(tasksDir, id, ref.sha256)
  try {
    const bytes = fs.readFileSync(file)
    if (bytes.length === ref.bytes && digest(bytes) === ref.sha256) return bytes.toString('utf8')
    warnOnce(file, 'Git 差异文件与索引摘要不符，已保留引用')
  } catch (error) {
    warnOnce(file, 'Git 差异文件无法读取，已保留引用', error)
  }
  return undefined
}

/** 快照与索引记录是否出自同一次提交：每次更新 diff 都会连带更新其中至少一项 */
function sameRevision(snapshot: Record<string, unknown>, entry: Record<string, unknown>): boolean {
  return ['runId', 'endedAt', 'workVersion', 'gitStat', 'gitSnapshot'].every((key) => JSON.stringify(snapshot[key]) === JSON.stringify(entry[key]))
}

/** 旧版本抹掉引用后，按任务目录里的正文文件找回。规则固定，拿不准就不恢复，只告警，文件保留。
 *  - 索引里留有 gitDiff 键的不找回：可能是旧版写入的新正文，也可能是空串清空。
 *  - 只有一份正文时，需有旁证说明 diff 不是被清掉的：同时清 diff、gitStat、gitSnapshot 是唯一的
 *    整体清空写法，所以后两者仍在即可；否则看 task.json 快照里的 diff 摘要是否一致。
 *  - 有多份正文时，只认与 task.json 快照摘要一致的那份。
 *  - 快照晚于索引写出，中途退出会留下上一版。它与索引记录不是同一版本时不作旁证，免得复活旧正文。
 *  - 选中的正文必须与文件名摘要相符。 */
function recoverDiff(tasksDir: string, entry: Record<string, unknown>, known: GitDiffRef & { text?: string } | undefined): (GitDiffRef & { text: string }) | undefined {
  if (typeof entry.id !== 'string' || !TASK_ID.test(entry.id) || 'gitDiff' in entry) return undefined
  const directory = path.join(tasksDir, entry.id)
  let found: string[]
  try { found = fs.readdirSync(directory).filter((name) => DIFF_FILE.test(name)).map((name) => name.slice('git-diff-'.length, -'.patch'.length)) }
  catch { return undefined }
  if (!found.length) return undefined
  let sha256 = found.length === 1 && (entry.gitStat || entry.gitSnapshot) ? found[0] : undefined
  if (!sha256) {
    try {
      const snapshot = readJsonFile<unknown>(path.join(directory, 'task.json'), undefined)
      const expected = isJsonObject(snapshot) && typeof snapshot.gitDiff === 'string' && sameRevision(snapshot, entry) ? digest(Buffer.from(snapshot.gitDiff, 'utf8')) : undefined
      sha256 = found.find((candidate) => candidate === expected)
    } catch { /* 快照损坏等同没有旁证 */ }
  }
  if (sha256 && known?.sha256 === sha256 && known.text !== undefined) return { sha256, bytes: known.bytes, text: known.text }
  try {
    const bytes = sha256 ? fs.readFileSync(diffFile(tasksDir, entry.id, sha256)) : undefined
    if (sha256 && bytes && digest(bytes) === sha256) return { sha256, bytes: bytes.length, text: bytes.toString('utf8') }
  } catch { /* 读不到等同损坏 */ }
  warnOnce(directory, '索引丢失了 Git 差异引用，现有正文文件无法确认，未自动恢复')
  return undefined
}

/** 直接读原始索引的只读调用方用它还原单条记录。引用字段不外传。 */
export function hydrateRawTask(tasksDir: string, raw: unknown): unknown {
  if (!isJsonObject(raw) || raw.gitDiffRef === undefined) return raw
  const { gitDiffRef, ...task } = raw
  if (typeof task.gitDiff === 'string' && task.gitDiff) return task
  const ref = parseRef(gitDiffRef)
  const text = ref && typeof task.id === 'string' && TASK_ID.test(task.id) ? readDiff(tasksDir, task.id, ref) : undefined
  return text === undefined ? task : { ...task, gitDiff: text }
}

/** Current on-disk Task shape. Unknown keys must not become implicit schema. */
export const TASK_INDEX_FIELDS = [
  'id', 'title', 'prompt', 'workdir', 'backend', 'delegationTransport', 'agentId', 'thinking', 'thinkingSource', 'thinkingReason', 'skipTriage', 'trigger', 'issueId',
  'suppressIssue', 'runId', 'executionOwner', 'gitOperation', 'goalId', 'phaseIndex', 'parentTaskId', 'workerIndex', 'integration', 'status',
  'createdAt', 'startedAt', 'endedAt', 'result', 'error', 'failure', 'attempt', 'privateCwd',
  'teamCollab', 'teamCollabRef', 'deliveryCleanup',
  'roundsUsed', 'handoff', 'continuousRelay', 'relayPlans', 'relayProgress', 'relayMessages', 'relayActions', 'relayGuard', 'relayResources', 'relayControl', 'relayIntent', 'relayRechecked', 'relayMode', 'transfer', 'continuesFrom', 'familyId', 'relayConclusion', 'predictionRunModel', 'checkpointOrigin', 'forkedFromTaskId', 'forkedFromIssueId', 'forkFromSessionId', 'forkMode', 'parked', 'dispatchHold', 'manualStartConfirmedAt', 'backgroundRunning', 'backgroundWait', 'sessionId',
  'gitDiff', 'gitStat', 'gitSnapshot', 'usage', 'contextUsage', 'contextHistory', 'eventCount', 'unavailableReason', 'worktree', 'workVersion', 'dedupeKey',
  'deliveryHandoff', 'deliveryReview', 'deliveryTransferToTaskId', 'deliveryIntegrationNeedsReview', 'delegateSourceRunId', 'delegateOwnerRunId', 'delegateDeliveredAt', 'delegateRejections', 'requestSpanId', 'segmentId', 'dispatchId', 'dispatchLedger', 'feedbackDelivery', 'officeAgentId', 'meetingId', 'meetingTaskRole', 'council', 'consult', 'borrow', 'investigation', 'terminatedRunId', 'pendingQuestion', 'pendingFollowUps', 'memoryBudget', 'memoryBudgetRequest'
] as const

export class TaskIndexIO {
  readonly file: string
  /** 最近一次读到或提交的索引里，各任务引用的正文。text 用来免去重复读盘与重复算摘要。 */
  private published = new Map<string, GitDiffRef & { text?: string }>()
  /** 最近一次读到或提交的索引里仍内联的大正文 */
  private inline = new Map<string, string>()
  private readonly prepared = new Map<string, PreparedDiff>()
  private externalizing = false
  /** 各任务的序列化结果。已提交的任务只有 eventCount 会原地改动，其余改动都换新对象，因此按对象复用。 */
  private readonly serialized = new WeakMap<Task, { eventCount: number; sha256: string | undefined; json: string }>()

  constructor(private readonly tasksDir: string) {
    this.file = path.join(tasksDir, 'tasks.json')
  }

  /** 索引文件磁盘身份：dev:ino:size:mtimeMs 复合键。原子写必换 inode，原地改写也被
   *  size/mtime 兜住；stat 不可读视为已变（朝安全方向失效）。前提是 NTFS 级别的
   *  inode/mtime 粒度——FAT/exFAT（ino 恒 0、mtime 2s 粒度）上同尺寸写入有理论撞键，
   *  表现为一读陈旧缓存后自愈；userDataDir 常规在 %APPDATA%（NTFS），仅显式指到
   *  外来卷（AGENTDECK_USER_DATA_DIR → U 盘/网络盘）才可能触发。 */
  identity(): string | undefined {
    try {
      const stat = fs.statSync(this.file, { bigint: true })
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
    } catch {
      return undefined
    }
  }

  /** 返回还原后的原始索引及其读取前的身份，交给 migrateTaskIndex 清洗。索引不存在时 raw 为 undefined。
   *  读取不一定持锁：对端可能在读索引与读正文之间提交并清理旧正文，索引已换代就重读。 */
  read(loadDiffs: boolean): { raw: unknown; detached: DetachedGitDiffs; identity: string | undefined } {
    for (let attempt = 0; ; attempt++) {
      const identity = this.identity()
      const { settled, ...source } = this.readOnce(loadDiffs)
      if (!loadDiffs || settled || attempt >= 3 || this.identity() === identity) return { ...source, identity }
    }
  }

  /** settled：全部引用都有正文，且没有走找回流程，不需要复核索引是否换代 */
  private readOnce(loadDiffs: boolean): { raw: unknown; detached: DetachedGitDiffs; settled: boolean } {
    const raw = readJsonFile<unknown>(this.file, undefined)
    const detached: DetachedGitDiffs = new Map()
    const published: typeof this.published = new Map()
    const inline: typeof this.inline = new Map()
    const entries = Array.isArray(raw) ? raw : isJsonObject(raw) && Array.isArray(raw.tasks) ? raw.tasks : []
    // 标记在，引用就可信，不碰任务目录。两种读取方式都要找回，否则不取正文的一方写回时会坐实丢失。
    const stripped = entries.length > 0 && !(isJsonObject(raw) && raw[REF_MARKER] === 1)
    for (const entry of entries) {
      if (!isJsonObject(entry)) continue
      if (typeof entry.id === 'string' && isLarge(entry.gitDiff)) inline.set(entry.id, entry.gitDiff)
      if (entry.gitDiffRef === undefined) {
        const known = typeof entry.id === 'string' ? this.published.get(entry.id) : undefined
        // 上次读到时还是内联正文、没有引用可丢，现在没了就是被清掉，预写文件不能当作丢失的引用找回
        const recovered = stripped && !this.inline.has(String(entry.id)) ? recoverDiff(this.tasksDir, entry, known) : undefined
        if (!recovered) continue
        const { text, ...ref } = recovered
        published.set(String(entry.id), loadDiffs ? recovered : ref)
        if (loadDiffs) entry.gitDiff = text
        else detached.set(String(entry.id), ref)
        continue
      }
      const ref = parseRef(entry.gitDiffRef)
      delete entry.gitDiffRef
      if (!ref || typeof entry.id !== 'string' || !TASK_ID.test(entry.id) || (typeof entry.gitDiff === 'string' && entry.gitDiff)) continue
      const known = this.published.get(entry.id)
      const text = known?.sha256 === ref.sha256 && known.text !== undefined ? known.text
        : loadDiffs ? readDiff(this.tasksDir, entry.id, ref) : undefined
      published.set(entry.id, { ...ref, ...(text === undefined ? {} : { text }) })
      delete entry.gitDiff
      if (text === undefined) detached.set(entry.id, ref)
      else entry.gitDiff = text
    }
    // Issue 投影只用运行身份、报告与用量，不用 diff。旧索引里的副本在这里去掉。
    if (isJsonObject(raw) && Array.isArray(raw.pendingIssueProjections)) {
      for (const entry of raw.pendingIssueProjections) {
        if (!isJsonObject(entry)) continue
        delete entry.gitDiff
        delete entry.gitDiffRef
      }
    }
    this.published = published
    this.inline = inline
    return { raw, detached, settled: !detached.size && !stripped }
  }

  /** 先落正文、再发布索引、最后清理旧正文。调用方必须持有存储锁，且 document 基于当前磁盘索引。 */
  write(document: IndexEnvelope): void {
    const { detachedGitDiffs, tasks: _tasks, ...envelope } = document
    const next: typeof this.published = new Map()
    const inline: typeof this.inline = new Map()
    const budget = { deadline: performance.now() + SPILL_BUDGET_MS, wroteFresh: false }
    const tasks = document.tasks.map((task) => {
      const ref = this.refFor(task, detachedGitDiffs, budget)
      if (!ref) {
        if (isLarge(task.gitDiff)) inline.set(task.id, task.gitDiff)
      } else next.set(task.id, ref)
      return this.serialize(task, ref)
    })
    const head = JSON.stringify({ ...envelope, [REF_MARKER]: 1 })
    atomicWriteText(this.file, `${head.slice(0, -1)},"tasks":[${tasks.join(',')}]}`)
    const previous = this.published, wasInline = this.inline
    this.published = next
    this.inline = inline
    for (const task of document.tasks) {
      const current = next.get(task.id)?.sha256
      // 内联正文移走或清空时也要清目录：上次后台迁移可能中途退出，留下过同一份正文
      if (previous.get(task.id)?.sha256 === current && !(wasInline.has(task.id) && !inline.has(task.id))) continue
      const ready = this.prepared.get(task.id)
      if (ready && ready.sha256 === current) {
        this.prepared.delete(task.id)
        if (!ready.cluttered && !previous.has(task.id)) continue
      }
      this.sweep(task.id, current)
    }
    this.dropStale(document)
  }

  private serialize(task: Task, ref: GitDiffRef | undefined): string {
    const known = this.serialized.get(task)
    if (known && known.eventCount === task.eventCount && known.sha256 === ref?.sha256) return known.json
    const { gitDiff, ...rest } = task
    const json = JSON.stringify(ref ? { ...rest, gitDiffRef: { sha256: ref.sha256, bytes: ref.bytes } } : task)
    // 仍内联的大正文不缓存，免得内存里多留一份
    if (ref || !isLarge(gitDiff)) this.serialized.set(task, { eventCount: task.eventCount, sha256: ref?.sha256, json })
    return json
  }

  private refFor(task: Task, detached: DetachedGitDiffs | undefined, budget: { deadline: number; wroteFresh: boolean }): (GitDiffRef & { text?: string }) | undefined {
    const text = task.gitDiff
    if (typeof text !== 'string') return detached?.get(task.id)
    if (!isLarge(text)) return undefined
    const known = this.published.get(task.id)
    if (known && known.text === text) return { ...known, text }
    if (!TASK_ID.test(task.id)) return undefined
    const ready = this.prepared.get(task.id)
    if (ready?.text === text) {
      // 持锁期间没有别的进程会动正文文件，此刻核对通过，引用就一直有效
      if (this.stamp(task.id, ready.sha256) === ready.stamp) return { sha256: ready.sha256, bytes: ready.bytes, text }
      this.prepared.delete(task.id)
    }
    // 旧正文只用剩余预算；新产生的至少写一份，避免刚完成的任务又把大段正文塞回索引
    const fresh = this.inline.get(task.id) !== text
    if (fresh ? budget.wroteFresh && performance.now() > budget.deadline : this.externalizing || performance.now() > budget.deadline) return undefined
    if (fresh) budget.wroteFresh = true
    const bytes = encodeExact(text)
    if (!bytes) return undefined
    const ref = { sha256: digest(bytes), bytes: bytes.length, text }
    const file = diffFile(this.tasksDir, task.id, ref.sha256)
    try {
      if (!sameContent(file, bytes)) atomicWriteText(file, text)
    } catch (error) {
      // 正文仍可随索引落盘，不因单个任务目录不可写而挡住全部写入。
      warnOnce(file, 'Git 差异文件写入失败，本次随索引保存', error)
      return undefined
    }
    return ref
  }

  private stamp(id: string, sha256: string): string | undefined {
    try { return stampOf(fs.statSync(diffFile(this.tasksDir, id, sha256), { bigint: true })) }
    catch { return undefined }
  }

  /** 在后台把内联正文写成文件，逐个进行并让出事件循环，期间不持锁、不改索引。
   *  索引只在持锁写入时改用引用（见 refFor），所以随时中断都安全：留下的文件没有引用，
   *  下次启动核对内容后复用，或在该任务的正文变化时清掉。同一份数据只应由一个进程执行。 */
  async externalize(host: ExternalizeHost, signal?: AbortSignal): Promise<void> {
    if (this.externalizing) return
    this.externalizing = true
    const skipped = new Map<string, string>()
    try {
      for (let pass = 0; pass < EXTERNALIZE_PASSES && !signal?.aborted; pass++) {
        const queue = host.tasks().filter((task) => TASK_ID.test(task.id) && isLarge(task.gitDiff)
          && this.published.get(task.id)?.text !== task.gitDiff && skipped.get(task.id) !== task.gitDiff).map((task) => task.id)
        if (!queue.length) return
        for (const id of queue) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          if (signal?.aborted) return
          const text = host.get(id)?.gitDiff
          if (!isLarge(text) || this.published.get(id)?.text === text || this.prepared.get(id)?.text === text) continue
          const ready = await this.prepare(id, text)
          if (!ready) {
            skipped.set(id, text)
            continue
          }
          this.prepared.set(id, ready)
          // 写文件期间正文变了或任务删了：刚写的文件已经没用，立即清掉
          if (host.get(id)?.gitDiff === text) continue
          try { host.locked((document) => this.dropStale(document)) }
          catch { /* 一时拿不到锁，随下一次写索引清理 */ }
        }
        if (this.prepared.size && !signal?.aborted) host.publish()
      }
    } finally {
      this.externalizing = false
    }
  }

  /** 写临时文件、fsync、改名，再记下文件身份。写不成返回 undefined，正文留在索引里。 */
  private async prepare(id: string, text: string): Promise<PreparedDiff | undefined> {
    const bytes = encodeExact(text)
    if (!bytes) return undefined
    const sha256 = digest(bytes)
    const file = diffFile(this.tasksDir, id, sha256)
    const directory = path.dirname(file)
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    try {
      // 刚确认过任务还在，同步建目录。之后任务若被删除，下面的写入会因目录不存在而失败，不会把它建回来。
      fs.mkdirSync(directory, { recursive: true })
      const existing = await fs.promises.readFile(file).catch(() => undefined)
      if (!existing?.equals(bytes)) {
        try {
          const handle = await fs.promises.open(temporary, 'wx', 0o600)
          try {
            await handle.writeFile(bytes)
            await handle.sync()
          } finally { await handle.close() }
          await renameWhenFree(temporary, file)
        } finally { await fs.promises.unlink(temporary).catch(() => undefined) }
      }
      const stamp = stampOf(await fs.promises.stat(file, { bigint: true }))
      const cluttered = (await fs.promises.readdir(directory)).some((name) => DIFF_RESIDUE.test(name) && name !== path.basename(file))
      return { sha256, bytes: bytes.length, text, stamp, cluttered }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warnOnce(file, 'Git 差异文件后台写入失败，正文留在索引', error)
      return undefined
    }
  }

  /** 丢掉已经用不上的预写文件：任务已删除，或正文已变。调用方必须持锁，且 document 基于当前磁盘索引。 */
  private dropStale(document: IndexEnvelope): void {
    if (!this.prepared.size) return
    const current = new Map(document.tasks.map((task) => [task.id, task]))
    for (const [id, ready] of [...this.prepared]) {
      const task = current.get(id)
      if (task?.gitDiff === ready.text) continue
      this.prepared.delete(id)
      this.sweep(id, this.published.get(id)?.sha256)
      // 目录是任务删除后被预写重新建出来的，只在已空时移除
      if (!task) try { fs.rmdirSync(path.join(this.tasksDir, id)) } catch { /* 不存在或还有别的文件 */ }
    }
  }

  /** 清掉该任务已无引用的正文，包括上次崩溃留下的。失败只留下多余文件。 */
  private sweep(id: string, keep: string | undefined): void {
    if (!TASK_ID.test(id)) return
    const directory = path.join(this.tasksDir, id)
    try {
      for (const name of fs.readdirSync(directory)) {
        if (DIFF_RESIDUE.test(name) && name !== `git-diff-${keep}.patch`) fs.unlinkSync(path.join(directory, name))
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warnOnce(directory, '旧 Git 差异文件清理失败', error)
    }
  }
}

/** 截断可能切开代理对，UTF-8 存不回原文。这种正文留在 JSON 里，转义后可逐字还原。 */
function encodeExact(text: string): Buffer | undefined {
  const bytes = Buffer.from(text, 'utf8')
  return bytes.toString('utf8') === text ? bytes : undefined
}

/** Windows 上目标可能正被读取或扫描，短暂重试 */
async function renameWhenFree(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { return await fs.promises.rename(from, to) }
    catch (error) {
      if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await new Promise((resolve) => setTimeout(resolve, 25 << attempt))
    }
  }
}

function sameContent(file: string, bytes: Buffer): boolean {
  try { return fs.readFileSync(file).equals(bytes) }
  catch { return false }
}

/** 派生文件待办的比较签名，空串表示没有待办 */
export function derivedWorkOf(document: IndexEnvelope): string {
  const snapshots = document.pendingTaskSnapshots ?? [], deletes = document.pendingTaskDeletes ?? []
  return snapshots.length || deletes.length ? JSON.stringify([snapshots, deletes]) : ''
}

/** 由索引派生的文件工作：写 task.json 快照、删除已移除任务的目录。重复执行无害。 */
export class DerivedTaskFiles {
  readonly snapshots = new Set<string>()
  readonly deletes = new Set<string>()

  constructor(private readonly taskDir: (id: string) => string) {}

  get idle(): boolean { return !this.snapshots.size && !this.deletes.size }

  /** 接手磁盘索引里登记的待办（上次崩溃或其他进程留下的） */
  adopt(document: IndexEnvelope): void {
    for (const id of document.pendingTaskSnapshots ?? []) this.snapshots.add(id)
    for (const id of document.pendingTaskDeletes ?? []) this.deletes.add(id)
  }

  /** 把内存队列写进文档的待办字段 */
  stamp(document: IndexEnvelope): void {
    const currentIds = new Set(document.tasks.map((task) => task.id))
    document.pendingTaskSnapshots = [...this.snapshots].filter((id) => currentIds.has(id))
    document.pendingTaskDeletes = [...this.deletes].filter((id) => !currentIds.has(id))
    if (!document.pendingTaskSnapshots.length) delete document.pendingTaskSnapshots
    if (!document.pendingTaskDeletes.length) delete document.pendingTaskDeletes
  }

  /** 按 document 执行。做完的从队列和文档里移除，失败的留下，最后抛出首个错误。 */
  run(document: IndexEnvelope, skip?: (id: string) => boolean): void {
    const tasks = new Map(document.tasks.map((task) => [task.id, task]))
    const failures: unknown[] = []
    const drain = (queue: Set<string>, work: (id: string) => void) => {
      for (const id of [...queue]) {
        if (skip?.(id)) continue
        try { work(id); queue.delete(id) }
        catch (error) { failures.push(error) }
      }
    }
    drain(this.deletes, (id) => {
      if (!tasks.has(id)) fs.rmSync(this.taskDir(id), { recursive: true, force: true })
    })
    drain(this.snapshots, (id) => {
      const task = tasks.get(id)
      if (task) atomicWriteJson(path.join(this.taskDir(id), 'task.json'), task, { compact: true })
    })
    this.stamp(document)
    if (failures.length) throw failures[0]
  }
}
