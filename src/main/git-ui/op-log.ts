import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { sanitizeGitOutput } from '../../shared/git-ui'
import type { GitOpLogEntry, GitOpLogRefChange, GitOpUndoConflict } from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import type { GitStreamOptions } from './exec'
import { findHardResetOverwrites } from './log'

/* ============================================================
   阶段 3 · 操作日志与撤销（主进程实现）
   - GitOpLog：写操作前后的引用快照差分 + 每仓库持久化（git-oplog/<hash>.json）
   - write() 漏斗挂钩：capture（before 快照 + 破坏性操作快照引用）→ action → finish（after 快照 + 落盘）
   - runUndoEntry：撤销的预检与执行体（update-ref --stdin 事务，全有或全无，绝不 --force）
   快照 / 落盘 / 记录的任何异常都只 console.warn，绝不影响写操作本身。
   ============================================================ */

/** ctx.git / write.git 的统一签名：返回取两者共同的结构子集（RepoContext.git 不带 cancelled），写路径经 opts 携带 input（update-ref --stdin），SHA 长度不硬编码 */
export type GitFn = (args: string[], opts?: GitStreamOptions) => Promise<{
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  truncated: boolean
}>

/** write() 第 4 参中的操作日志元数据：detail 由挂钩点传入（op / 分支名 / 短 SHA），undoes 指向被撤销条目 */
export interface GitOpLogMeta {
  detail?: string
  undoes?: string
  onEntry?: (entry: GitOpLogEntry) => void | Promise<void>
}

/** 一次写操作前（或后）的引用快照：heads / tags / stash + HEAD 位置 */
export interface GitRefSnapshot {
  /** HEAD 指向的完整 SHA；空仓库为 '' */
  headSha: string
  /** HEAD 的符号引用目标（refs/heads/<分支>）；游离 HEAD 为 '' */
  headRef: string
  /** 引用名 → 完整 SHA（SHA-1 40 位 / SHA-256 64 位，不硬编码长度） */
  refs: Map<string, string>
}

/** write() 漏斗前半的产物：before 快照 +（破坏性操作时）快照引用 */
export interface GitOpLogCapture {
  before?: GitRefSnapshot
  snapshotRef?: string
}

const MAX_ENTRIES = 200
const MAX_SNAPSHOT_REFS = 50
const SUMMARY_MAX_CHARS = 120
const OPLOG_REF_PREFIX = 'refs/agentdeck/oplog/'
const HEADS_PREFIX = 'refs/heads/'
/** OID 只认 SHA-1 40 位 / SHA-256 64 位十六进制，长度不硬编码为 40 */
const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
/** 快照只取 heads / tags / stash，撤销也只允许恢复这三类引用；禁止空白与控制字符，防止拼进 update-ref --stdin 时注入 */
const UNDO_REF_RE = /^refs\/(?:heads|tags)\/[^\s\x00-\x1f\x7f]+$|^refs\/stash$/
const HEAD_REF_RE = /^refs\/heads\/[^\s\x00-\x1f\x7f]+$/
const MAX_REF_CHARS = 512
const REASON_LABEL: Record<string, string> = {
  commit: '提交',
  fetch: '获取',
  pull: '拉取',
  push: '推送',
  stage: '暂存',
  unstage: '取消暂存',
  discard: '丢弃改动',
  resolve: '冲突处理',
  continue: '冲突处理',
  abort: '冲突处理',
  'apply-hunk': '应用差异',
  'apply-lines': '应用差异',
  'ignore-file': '忽略规则',
  'apply-delivery': '合入交付',
  'dismiss-integration': '处理交付',
  'op-undo': '撤销操作',
  restack: 'Restack'
}
/** branch-op / tag-op / stash-op / commit-op / worktree-op 的标签由 input.op 细分 */
const OP_SUMMARY: Record<string, Record<string, string>> = {
  'branch-op': { create: '新建分支', checkout: '切换分支', rename: '重命名分支', delete: '删除分支', merge: '合并分支', rebase: '变基分支' },
  'tag-op': { create: '创建标签', delete: '删除标签' },
  'stash-op': { save: '保存贮藏', apply: '应用贮藏', pop: '弹出贮藏', drop: '删除贮藏' },
  'commit-op': { checkout: '检出提交', 'checkout-file': '检出提交', 'cherry-pick': '拣选提交', revert: '撤销提交', reset: '重置分支', fixup: '修补提交', 'rebase-interactive': '交互式变基' },
  'worktree-op': { add: '添加工作树', remove: '移除工作树', prune: '清理工作树' }
}
/** 破坏性操作（按 reason + input.op）：执行前为 HEAD 建快照引用，保证旧提交不被回收 */
const SNAPSHOT_OPS: Record<string, ReadonlySet<string>> = {
  'commit-op': new Set(['reset', 'cherry-pick', 'revert', 'rebase-interactive', 'checkout']),
  'branch-op': new Set(['delete', 'rebase']),
  'stash-op': new Set(['drop', 'pop'])
}

function warn(context: string, error: unknown): void {
  console.warn(`[git-oplog] ${context}（不影响本次写操作）:`, error instanceof Error ? error.message : String(error))
}

function isOid(value: string): boolean {
  return OID_RE.test(value)
}

/** write() 漏斗里输入对象的 op 字段（branch-op / tag-op / stash-op / commit-op / sync 各变体） */
export function opTokenOf(input: object): string | undefined {
  const op = (input as { op?: unknown }).op
  return typeof op === 'string' ? op : undefined
}

/**
 * opLogNeedsSnapshot：破坏性操作需要在 action 前为 HEAD 建快照引用 refs/agentdeck/oplog/<id>。
 * 撤销自身也算：撤销会移走被撤销操作的 after 值，若该提交仅由被移走的引用可达，「撤销的撤销」就会 not-found，
 * 所以撤销前把当前 HEAD（即被撤销条目的 after）也存一份。
 */
export function opLogNeedsSnapshot(reason: string, op?: string): boolean {
  if (reason === 'pull' || reason === 'op-undo' || reason === 'restack') return true
  return !!op && !!SNAPSHOT_OPS[reason]?.has(op)
}

/**
 * 从写操作输入提取摘要细分信息（op + 分支名 / 短 SHA），只在有 op 标签映射的 reason 上生效；
 * 其余 reason 的摘要回落到分支名（record 内处理）。绝不拼入命令行参数与 URL。
 */
export function opDetail(reason: string, input: object): string | undefined {
  const table = OP_SUMMARY[reason]
  if (!table) return undefined
  const op = opTokenOf(input)
  if (!op || !table[op]) return undefined
  const fields = input as { name?: unknown; newName?: unknown; commitSha?: unknown; onto?: unknown; ref?: unknown; message?: unknown }
  const subject = op === 'rename' && typeof fields.name === 'string' && typeof fields.newName === 'string'
    ? `${fields.name} → ${fields.newName}`
    : typeof fields.name === 'string' ? fields.name
    : typeof fields.commitSha === 'string' ? shortSha(fields.commitSha)
    : typeof fields.onto === 'string' ? shortSha(fields.onto)
    : typeof fields.ref === 'string' ? fields.ref
    : typeof fields.message === 'string' ? fields.message
    : ''
  return [op, subject].filter(Boolean).join(' · ')
}

/** 条目 id：时间前缀（base36）+ 随机尾，使快照引用按 refname 排序 ≈ 按时间排序，供裁剪保留最近 50 个 */
export function newOpLogId(): string {
  return `${Date.now().toString(36)}-${randomBytes(8).toString('hex')}`
}

function branchOf(headRef: string): string {
  return headRef.startsWith(HEADS_PREFIX) ? headRef.slice(HEADS_PREFIX.length) : ''
}

function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

/** 引用差分：新增 / 删除 / 移动，按引用名排序；before / after 为空串表示当时不存在 */
export function diffRefs(before: Map<string, string>, after: Map<string, string>): GitOpLogRefChange[] {
  const changes: GitOpLogRefChange[] = []
  const names = new Set([...before.keys(), ...after.keys()])
  for (const name of names) {
    const old = before.get(name) ?? ''
    const current = after.get(name) ?? ''
    if (old !== current) changes.push({ ref: name, before: old, after: current })
  }
  changes.sort((left, right) => left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0)
  return changes
}

/** 两次快照的完整差分：引用变化 + HEAD 位置变化 + 操作时分支名 */
export function diffSnapshots(before: GitRefSnapshot, after: GitRefSnapshot) {
  return {
    refs: diffRefs(before.refs, after.refs),
    headBefore: before.headSha,
    headAfter: after.headSha,
    headRefBefore: before.headRef,
    headRefAfter: after.headRef,
    branch: branchOf(before.headRef)
  }
}

/** summary 只由 reason（或 op 细分标签）与引用名 / 短 SHA 拼成，经 sanitizeGitOutput 处理并限 120 字符 */
export function buildSummary(reason: string, detail: string | undefined, branch: string): string {
  const table = OP_SUMMARY[reason]
  let label = table ? undefined : (REASON_LABEL[reason] ?? reason)
  let suffix = ''
  if (detail) {
    const sep = detail.indexOf(' · ')
    const token = sep >= 0 ? detail.slice(0, sep) : detail
    if (table && token && table[token]) {
      label = table[token]
      suffix = sep >= 0 ? detail.slice(sep + 3) : ''
    } else {
      suffix = detail
    }
  }
  if (!suffix && !table) suffix = branch
  const summary = sanitizeGitOutput([label, suffix].filter(Boolean).join(' · ')).slice(0, SUMMARY_MAX_CHARS)
  return summary || reason
}

function isEntryShape(value: unknown): value is GitOpLogEntry {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<GitOpLogEntry>
  return typeof item.id === 'string' && typeof item.reason === 'string' && typeof item.ts === 'number'
    && typeof item.undoable === 'boolean' && Array.isArray(item.refs)
    && item.refs.every(ref => !!ref && typeof ref.ref === 'string' && typeof ref.before === 'string' && typeof ref.after === 'string')
}

/**
 * 盘上条目进入撤销前的严格校验：引用名形态、OID 长度、HEAD 字段形态、仓库路径。
 * 日志文件可被外部改写，条目里的值会被拼进 update-ref --stdin 与 symbolic-ref 参数，不合规一律拒绝。
 */
export function isValidUndoEntry(entry: GitOpLogEntry): boolean {
  const oidOrEmpty = (value: unknown): boolean => value === '' || (typeof value === 'string' && isOid(value))
  const headRefOrEmpty = (value: unknown): boolean => value === '' || (typeof value === 'string' && value.length <= MAX_REF_CHARS && HEAD_REF_RE.test(value))
  if (typeof entry.repoDir !== 'string' || !entry.repoDir) return false
  if (!oidOrEmpty(entry.headBefore) || !oidOrEmpty(entry.headAfter)) return false
  if (!headRefOrEmpty(entry.headRefBefore) || !headRefOrEmpty(entry.headRefAfter)) return false
  return entry.refs.every(change => change.ref.length <= MAX_REF_CHARS && UNDO_REF_RE.test(change.ref)
    && oidOrEmpty(change.before) && oidOrEmpty(change.after) && change.before !== change.after)
}

async function readRef(git: GitFn, ref: string): Promise<string> {
  const probe = await git(['rev-parse', '--verify', '-q', ref])
  return probe.ok ? probe.stdout.trim() : ''
}

async function readSymbolicRef(git: GitFn): Promise<string> {
  const probe = await git(['symbolic-ref', '-q', 'HEAD'])
  return probe.ok ? probe.stdout.trim() : ''
}

async function readHeadSha(git: GitFn): Promise<string> {
  const probe = await git(['rev-parse', '--verify', '-q', 'HEAD'])
  return probe.ok ? probe.stdout.trim() : ''
}

/** 一次 update-ref --stdin 引用事务：全有或全无，每条命令自带旧值校验（create 校验不存在 / delete·update 校验旧值） */
export async function applyRefTransaction(git: GitFn, commands: string[]): Promise<{ ok: boolean; stderr: string }> {
  if (!commands.length) return { ok: true, stderr: '' }
  const result = await git(['update-ref', '--stdin'], { input: `${commands.join('\n')}\n`, readOnly: false })
  return { ok: result.ok && !result.truncated, stderr: result.stderr }
}

export interface UndoRunSuccess { ok: true; restored: string[]; filesSynced: boolean; note?: string }
export interface UndoRunFailure {
  ok: false
  code: 'not-found' | 'bad-request' | 'stale-ref' | 'git-failed'
  error: string
  undoConflicts?: GitOpUndoConflict[]
}
export type UndoRun = UndoRunSuccess | UndoRunFailure

/** 恢复目标里已跟踪、而当前以未跟踪形态存在于磁盘的路径（reset --hard 会静默覆盖它们）；目标为空或检查失败返回 undefined */
async function undoOverwrites(readGit: GitFn, targetSha: string): Promise<string[] | undefined> {
  if (!targetSha) return []
  try { return await findHardResetOverwrites({ git: readGit }, targetSha) } catch { return undefined }
}

/**
 * 撤销执行体：条目校验 → 预检（引用与 HEAD 仍处于操作后状态）→ 旧值可访问性 → update-ref --stdin 事务恢复
 * → HEAD 纠偏（symbolic-ref / --no-deref）→ 文件同步（普通提交只重置索引保留改动；其余在工作区干净且无未跟踪碰撞时 reset --hard）。
 * 调用方（index.ts opUndo 的 action）必须已持仓库写锁并完成 authorize；读走 readGit，写走 writeGit（进命令日志）。
 */
export async function runUndoEntry(readGit: GitFn, writeGit: GitFn, entry: GitOpLogEntry | undefined, repoDir: string): Promise<UndoRun> {
  // a. 条目校验：不存在 / 形态不合规 / 属于其他仓库 / 不可撤销 / 已撤销
  if (!entry) return { ok: false, code: 'not-found', error: '日志条目不存在' }
  if (!isValidUndoEntry(entry)) return { ok: false, code: 'bad-request', error: '日志条目格式无效，已拒绝撤销' }
  if (sharedPathKey(path.resolve(entry.repoDir)) !== sharedPathKey(path.resolve(repoDir))) {
    return { ok: false, code: 'bad-request', error: '该操作记录属于其他仓库，不能在这里撤销' }
  }
  if (!entry.undoable) return { ok: false, code: 'bad-request', error: entry.undoBlocked ?? '该操作不可撤销' }
  if (entry.undone !== undefined) return { ok: false, code: 'bad-request', error: '该操作已撤销' }

  // b. 预检：被记录引用的当前值必须仍等于操作后的值；HEAD 的符号目标与 OID 同样校验，任一不符整体放弃
  const conflicts: GitOpUndoConflict[] = []
  const recordedRefs = new Set(entry.refs.map(change => change.ref))
  for (const change of entry.refs) {
    const current = await readRef(readGit, change.ref)
    if (current !== change.after) conflicts.push({ ref: change.ref, expected: change.after, actual: current })
  }
  const [sym, head] = await Promise.all([readSymbolicRef(readGit), readHeadSha(readGit)])
  if (sym !== entry.headRefAfter) conflicts.push({ ref: 'HEAD', expected: entry.headRefAfter, actual: sym })
  if (head !== entry.headAfter) conflicts.push({ ref: 'HEAD', expected: entry.headAfter, actual: head })
  // 记录里未变化的 HEAD 原分支（如分支切换的目标）不在 refs 差分里，用 headBefore 复核它没有漂移
  if (entry.headRefBefore && !recordedRefs.has(entry.headRefBefore)) {
    const target = await readRef(readGit, entry.headRefBefore)
    if (target !== entry.headBefore) conflicts.push({ ref: entry.headRefBefore, expected: entry.headBefore, actual: target })
  }
  if (conflicts.length) {
    return { ok: false, code: 'stale-ref', error: '引用已被改动，撤销已整体放弃', undoConflicts: conflicts }
  }

  // c. 旧值可访问性：每个非空旧值必须仍是可解析的提交（快照引用通常已兜底，GC 后才会走到这里）
  const oldValues = new Set<string>()
  for (const change of entry.refs) if (change.before) oldValues.add(change.before)
  if (entry.headBefore) oldValues.add(entry.headBefore)
  for (const sha of oldValues) {
    const probe = await readGit(['cat-file', '-e', `${sha}^{commit}`])
    if (!probe.ok) return { ok: false, code: 'not-found', error: '旧提交已不可访问，无法撤销' }
  }

  // e前置. 文件同步预检：趁 HEAD 仍处于操作后状态（与工作区/索引同基）先确认干净与否；
  // 事务恢复后工作区相对恢复后的 HEAD 必然「脏」，那时再判就永远同步不了。未跟踪 ? 不算脏、也不得触碰。
  const headWillChange = entry.headBefore !== entry.headAfter || entry.headRefBefore !== entry.headRefAfter
  let worktreeClean = false
  if (headWillChange) {
    const status = await readGit(['status', '--porcelain=v2'])
    worktreeClean = status.ok && !status.truncated && !status.stdout.split(/\r?\n/).some(line => /^(?:1|2|u) /.test(line))
  }

  // d. 执行：一次 update-ref --stdin 事务恢复引用（移动→update 复原，新建→delete 删除，被删→create 重建）
  const commands: string[] = []
  const restored: string[] = []
  for (const change of entry.refs) {
    if (change.before && change.after) {
      commands.push(`update ${change.ref} ${change.before} ${change.after}`)
      restored.push(change.ref)
    } else if (change.before) {
      commands.push(`create ${change.ref} ${change.before}`)
      restored.push(change.ref)
    } else if (change.after) {
      // 操作新建的引用要删除：delete 带旧值校验（此时当前值已由预检确认等于 after）
      commands.push(`delete ${change.ref} ${change.after}`)
    }
  }
  if (commands.length) {
    const tx = await applyRefTransaction(writeGit, commands)
    // --stdin 是单事务：任一条旧值校验失败（或 Git 拒绝，如分支在其他 worktree 检出）则所有命令都不生效
    if (!tx.ok) {
      const detail = sanitizeGitOutput(tx.stderr).trim().replace(/\s+/g, ' ').slice(0, 200)
      return { ok: false, code: 'stale-ref', error: `恢复引用被 Git 拒绝，未改动任何引用${detail ? `：${detail}` : ''}` }
    }
  }
  // HEAD 纠偏：符号目标恢复走 symbolic-ref；此前游离走 --no-deref 直接指回旧提交（非游离 HEAD 绝不 --no-deref）
  if (entry.headRefBefore && entry.headRefBefore !== entry.headRefAfter) {
    const symbolic = await writeGit(['symbolic-ref', 'HEAD', entry.headRefBefore], { readOnly: false })
    if (!symbolic.ok || symbolic.truncated) {
      return { ok: false, code: 'git-failed', error: '引用已恢复，但 HEAD 分支目标恢复失败，请刷新后核对' }
    }
    restored.push('HEAD')
  } else if (!entry.headRefBefore && (entry.headRefAfter || entry.headBefore !== entry.headAfter)) {
    const headNow = await readHeadSha(readGit)
    const detached = await writeGit(['update-ref', '--no-deref', 'HEAD', entry.headBefore, headNow], { readOnly: false })
    if (!detached.ok || detached.truncated) {
      return { ok: false, code: 'git-failed', error: '引用已恢复，但游离 HEAD 恢复失败，请刷新后核对' }
    }
    restored.push('HEAD')
  }

  // e. 文件同步：仅当 HEAD 的 OID 或符号目标真的会变化且预检时工作区干净
  let filesSynced = false
  let note: string | undefined
  if (!headWillChange) {
    note = 'HEAD 未变化，无需同步文件'
  } else if (!worktreeClean) {
    note = '工作区有未提交改动，仅恢复引用，文件未改动'
  } else if (entry.reason === 'commit' || !entry.headBefore) {
    // 撤销普通提交 = 取消提交、保留改动：只把索引重置回提交前（混合重置），工作树一个字节都不动，
    // 提交里的修改回到未暂存、新增文件回到未跟踪；恢复目标为空（撤销首个提交）同理，绝不让文件从磁盘消失
    const mixed = await writeGit(['reset', '-q'], { readOnly: false, progressStage: 'writing', cancellable: false })
    if (mixed.ok && !mixed.truncated) {
      filesSynced = true
      note = '改动已保留在工作区（未暂存）'
    } else {
      note = `引用已恢复，但索引同步失败：${sanitizeGitOutput(mixed.stderr).trim().slice(0, 200) || '未知原因'}`
    }
  } else {
    // reset --hard 会静默覆盖「与恢复目标里已跟踪文件同名的未跟踪文件」（Git 2.49 实测）：有碰撞只恢复引用、绝不 reset
    const overwrites = await undoOverwrites(readGit, entry.headBefore)
    if (overwrites === undefined) {
      note = '无法确认未跟踪文件是否与恢复目标同名，仅恢复引用，文件未改动'
    } else if (overwrites.length) {
      note = `有 ${overwrites.length} 个未跟踪文件与恢复目标同名（如 ${overwrites[0]}），仅恢复引用，文件未改动`
    } else {
      const synced = await writeGit(['reset', '-q', '--hard'], { readOnly: false, progressStage: 'writing', cancellable: false })
      if (synced.ok && !synced.truncated) filesSynced = true
      else note = `引用已恢复，但同步文件失败：${sanitizeGitOutput(synced.stderr).trim().slice(0, 200) || '未知原因'}`
    }
  }
  return { ok: true, restored, filesSynced, ...(note ? { note } : {}) }
}

/** 记录输入：before / after 快照已由 write() 漏斗取好，git 只用于 undoable 的旧值可访问性检查 */
export interface GitOpLogRecordInput {
  id: string
  repoDir: string
  reason: string
  ok: boolean
  before: GitRefSnapshot
  after: GitRefSnapshot
  git?: GitFn
  detail?: string
  undoes?: string
  snapshotRef?: string
}

export class GitOpLog {
  private readonly root: string
  private readonly repos = new Map<string, GitOpLogEntry[]>()
  /** 进行中的首次读盘按仓库去重：并发首次访问（如列表读取撞上第一条记录）必须拿到同一个数组，否则后到者会覆盖掉先到者刚追加的条目 */
  private readonly loading = new Map<string, Promise<GitOpLogEntry[]>>()
  private readonly queues = new Map<string, Promise<void>>()
  private disposed = false

  constructor(userData: string) {
    if (!userData.trim()) throw new Error('User data directory is required')
    this.root = path.resolve(userData, 'git-oplog')
  }

  private repoKey(repoDir: string): string {
    if (!repoDir.trim()) throw new Error('Repository directory is required')
    return sharedPathKey(path.resolve(repoDir))
  }

  private fileFor(key: string): string {
    const hash = createHash('sha256').update(key).digest('hex').slice(0, 16)
    return path.join(this.root, `${hash}.json`)
  }

  private load(key: string): Promise<GitOpLogEntry[]> {
    const cached = this.repos.get(key)
    if (cached) return Promise.resolve(cached)
    const inflight = this.loading.get(key)
    if (inflight) return inflight
    const task = this.loadFromDisk(key).finally(() => { this.loading.delete(key) })
    this.loading.set(key, task)
    return task
  }

  /** 懒加载：首次访问某仓库时读盘；解析失败把文件改名为 *.corrupt-<ts> 并当作空日志，绝不抛到调用方 */
  private async loadFromDisk(key: string): Promise<GitOpLogEntry[]> {
    const file = this.fileFor(key)
    let entries: GitOpLogEntry[] = []
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
      if (Array.isArray(parsed)) entries = parsed.filter(isEntryShape)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        try { await rename(file, `${file}.corrupt-${Date.now()}`) } catch { /* 隔离失败也按空日志继续 */ }
        warn(`日志文件损坏，已隔离并按空日志继续（${key}）`, error)
      }
    }
    this.repos.set(key, entries)
    return entries
  }

  /** 当前仓库操作日志，最新在前；返回副本 */
  async list(repoDir: string): Promise<GitOpLogEntry[]> {
    const entries = await this.load(this.repoKey(repoDir))
    return entries.map(entry => ({ ...entry, refs: entry.refs.map(ref => ({ ...ref })) }))
  }

  async get(repoDir: string, id: string): Promise<GitOpLogEntry | undefined> {
    const entries = await this.load(this.repoKey(repoDir))
    const entry = entries.find(item => item.id === id)
    return entry ? { ...entry, refs: entry.refs.map(ref => ({ ...ref })) } : undefined
  }

  /** 引用快照：一次 for-each-ref（NUL 分隔，分支名可含空格）+ symbolic-ref + rev-parse HEAD */
  async snapshot(git: GitFn): Promise<GitRefSnapshot> {
    const [refsOut, sym, head] = await Promise.all([
      git(['for-each-ref', '--format=%(refname)%00%(objectname)', '--', 'refs/heads', 'refs/tags', 'refs/stash']),
      git(['symbolic-ref', '-q', 'HEAD']),
      git(['rev-parse', '--verify', '-q', 'HEAD'])
    ])
    if (refsOut.truncated) throw new Error('引用快照输出被截断')
    const refs = new Map<string, string>()
    for (const line of refsOut.stdout.split(/\r?\n/)) {
      const sep = line.indexOf('\0')
      if (sep <= 0) continue
      const name = line.slice(0, sep)
      const oid = line.slice(sep + 1)
      if (name && isOid(oid)) refs.set(name, oid)
    }
    return { headSha: head.ok ? head.stdout.trim() : '', headRef: sym.ok ? sym.stdout.trim() : '', refs }
  }

  /**
   * write() 漏斗前半：before 快照 + 破坏性操作（reason / op 命中清单且 headBefore 非空）为 HEAD 建
   * refs/agentdeck/oplog/<id> 快照引用，同一事务里按 refname 排序保留最近 50 个。任何异常吞掉并 warn。
   */
  async capture(git: GitFn, id: string, reason: string, input: object): Promise<GitOpLogCapture> {
    try {
      const before = await this.snapshot(git)
      if (!before.headSha || !opLogNeedsSnapshot(reason, opTokenOf(input))) return { before }
      const snapshotRef = await this.createSnapshotRef(git, id, before.headSha)
      return snapshotRef ? { before, snapshotRef } : { before }
    } catch (error) {
      warn('快照失败', error)
      return {}
    }
  }

  /** write() 漏斗后半：after 快照 → 差分落盘 → 返回条目（供 onEntry 挂钩）。失败返回 undefined 并 warn。 */
  async finish(git: GitFn, id: string, repoDir: string, reason: string, ok: boolean, capture: GitOpLogCapture,
    meta?: GitOpLogMeta, detail?: string): Promise<GitOpLogEntry | undefined> {
    if (!capture.before || this.disposed) return undefined
    try {
      const after = await this.snapshot(git)
      return await this.record({
        id, repoDir, reason, ok, before: capture.before, after, git,
        ...(detail ? { detail } : {}), ...(meta?.undoes ? { undoes: meta.undoes } : {}),
        ...(capture.snapshotRef ? { snapshotRef: capture.snapshotRef } : {})
      })
    } catch (error) {
      warn('记录失败', error)
      return undefined
    }
  }

  async record(input: GitOpLogRecordInput): Promise<GitOpLogEntry> {
    const key = this.repoKey(input.repoDir)
    const entries = await this.load(key)
    const diff = diffSnapshots(input.before, input.after)
    const undoable = await this.assessUndoable(input, diff.refs)
    const entry: GitOpLogEntry = {
      id: input.id,
      ts: Date.now(),
      repoDir: path.resolve(input.repoDir),
      reason: input.reason,
      summary: buildSummary(input.reason, input.detail, diff.branch),
      ok: input.ok,
      branch: diff.branch,
      headBefore: diff.headBefore,
      headAfter: diff.headAfter,
      headRefBefore: diff.headRefBefore,
      headRefAfter: diff.headRefAfter,
      refs: diff.refs,
      undoable: undoable.undoable,
      ...(undoable.undoBlocked ? { undoBlocked: undoable.undoBlocked } : {}),
      ...(input.snapshotRef ? { snapshotRef: input.snapshotRef } : {}),
      ...(input.undoes ? { undoes: input.undoes } : {})
    }
    entries.unshift(entry)
    if (entries.length > MAX_ENTRIES) entries.length = MAX_ENTRIES
    await this.persist(key)
    return { ...entry, refs: entry.refs.map(ref => ({ ...ref })) }
  }

  private async assessUndoable(input: GitOpLogRecordInput, refs: GitOpLogRefChange[]): Promise<{ undoable: boolean; undoBlocked?: string }> {
    if (!input.ok) return { undoable: false, undoBlocked: '操作未成功' }
    const headMoved = input.before.headSha !== input.after.headSha || input.before.headRef !== input.after.headRef
    if (!refs.length && !headMoved) return { undoable: false, undoBlocked: '没有引用变化' }
    if (!input.git) return { undoable: true }
    const oldValues = new Set<string>()
    for (const change of refs) if (change.before) oldValues.add(change.before)
    if (input.before.headSha && input.before.headSha !== input.after.headSha) oldValues.add(input.before.headSha)
    for (const sha of oldValues) {
      const probe = await input.git(['cat-file', '-e', `${sha}^{commit}`])
      if (!probe.ok) return { undoable: false, undoBlocked: '旧提交已不可访问' }
    }
    return { undoable: true }
  }

  /** 破坏性操作前为 HEAD 建快照引用；同一 --stdin 事务里按 refname 排序保留最近 50 个 */
  private async createSnapshotRef(git: GitFn, id: string, sha: string): Promise<string | undefined> {
    const ref = OPLOG_REF_PREFIX + id
    const existing = await git(['for-each-ref', '--sort=-refname', '--format=%(refname)%00%(objectname)', OPLOG_REF_PREFIX])
    const commands = [`create ${ref} ${sha}`]
    for (const line of existing.stdout.split(/\r?\n/).slice(MAX_SNAPSHOT_REFS - 1)) {
      const sep = line.indexOf('\0')
      if (sep <= 0) continue
      const [name, oid] = [line.slice(0, sep), line.slice(sep + 1)]
      if (name.startsWith(OPLOG_REF_PREFIX) && isOid(oid)) commands.push(`delete ${name} ${oid}`)
    }
    const saved = await applyRefTransaction(git, commands)
    if (!saved.ok) throw new Error(`保存操作快照引用失败: ${sanitizeGitOutput(saved.stderr).slice(0, 200)}`)
    return ref
  }

  /** 原条目标记已撤销（undone = ts）；undoId 为撤销条目自身的 id（其 undoes 字段指向本条），按 id 在已加载仓库内查找并原子更新 */
  async markUndone(id: string, ts: number, undoId: string): Promise<GitOpLogEntry | undefined> {
    for (const [key, entries] of this.repos) {
      const entry = entries.find(item => item.id === id)
      if (!entry) continue
      entry.undone = ts
      await this.persist(key)
      return { ...entry, refs: entry.refs.map(ref => ({ ...ref })) }
    }
    return undefined
  }

  /** 同仓库写入串行化（同 output.ts 的 backupQueues）：内存为权威态，队列内原子写 .tmp → rename */
  private async persist(key: string): Promise<void> {
    if (this.disposed) return
    const entries = this.repos.get(key)
    if (!entries) return
    const previous = this.queues.get(key) ?? Promise.resolve()
    const task = previous.then(() => this.writeRepo(key, entries))
    const settled = task.then(() => {}, () => {})
    this.queues.set(key, settled)
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key)
    })
    try { await task } catch (error) { warn('落盘失败', error) }
  }

  private async writeRepo(key: string, entries: GitOpLogEntry[]): Promise<void> {
    await mkdir(this.root, { recursive: true })
    const file = this.fileFor(key)
    const tmp = `${file}.tmp`
    await writeFile(tmp, JSON.stringify(entries), 'utf8')
    await rename(tmp, file)
  }

  /** 落盘所有已加载仓库；dispose 后不再接受新记录 */
  async dispose(): Promise<void> {
    this.disposed = true
    const pending = [...this.queues.values()]
    if (pending.length) await Promise.allSettled(pending)
    const flushes: Promise<void>[] = []
    for (const [key, entries] of this.repos) flushes.push(this.writeRepo(key, entries).catch(() => {}))
    await Promise.all(flushes)
    this.repos.clear()
    this.loading.clear()
    this.queues.clear()
  }
}
