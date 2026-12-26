// git 快照与委派 worktree 支持
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FileDiffErrorCode, FileDiffResult, WorkspaceGitSummary, WorktreeInspectItem, WorktreeInspectKind } from '../shared/contracts'
import type { IntegrationInfo, Task, TaskGitSnapshot, WorktreeCleanupStatus, WorktreeInfo } from '../shared/types'
import { currentProcessIdentity, processOwnerState } from './persistence'
import {
  emitWorktreeCleanupVerificationEvent,
  openWorktreeBuildMonitor,
  type WorktreeBuildAbortDecision,
  type WorktreeBuildController,
  type WorktreeBuildMonitorContext
} from './execution/worktree-build-monitor'

export type { WorktreeBuildMonitorContext }

export interface GitCheckoutProgress {
  percent: number
  done: number
  total: number
  phase?: string
}

export interface GitProgressWatchOptions {
  /** 收到单调推进的 git 进度输出时，允许延期到的绝对上限（ms，必须 >= timeout） */
  maxTimeoutMs: number
  /** 超过基础超时后，连续多久没有任何新进度推进即判卡死并击杀（ms） */
  stallTimeoutMs: number
  /** 可选进度回调（仅在进度单调推进时触发） */
  onProgress?: (progress: GitCheckoutProgress) => void
  /** true = 固定硬超时（不允许单调进度顺延超过基础超时），仍走统一监测器 */
  fixedTimeout?: boolean
  /** 可选统一监测上下文（独立调用 runGit 时传入） */
  monitor?: WorktreeBuildMonitorContext
  /** 可选外部持有的唯一 WorktreeBuildController（多步建树复用单一 owner，零双裁决者） */
  controller?: WorktreeBuildController
  /** 可选检出阶段描述（进入阶段 2「检出中」时展示） */
  phaseLabel?: string
}

export interface GitCommandResult {
  ok: boolean
  stdout: string
  stderr: string
  code: number | null
  /** 超时击杀特征（execFile 的 killed/SIGTERM，或树杀通道的超时裁决触发）。
   *  调用方（createWorktree 等）凭它判失败，绝不允许落入「目录像合法就当成功」的容错。 */
  timedOut?: boolean
  /** 非超时中止（调用方取消 / 运行归属失效 / 模式降级或关机释放） */
  aborted?: boolean
  /** 中止原因码（来自统一监测器 MonitorReasonCode） */
  abortReason?: string
  /** 超时/中止路径触发进程树击杀后，是否已确认整树终止且子进程关闭（false = 未确认停写，严禁清理/逐出/写回落） */
  treeKillConfirmed?: boolean
  /** beforeAttempt 代际/归属前置守卫拦截原因（命中时零后续 Git spawn，调用方立即停止重试并保留现场） */
  guardBlocked?: string
  /** 启用 progressWatch 时最后观测到的单调检出进度（供超时诊断与日志展示） */
  lastProgress?: GitCheckoutProgress
  /** 树杀通道实际耗时（ms；包含进度延期后的真实等待时长） */
  elapsedMs?: number
}

export interface WorktreeCreateResult {
  path: string
  branch: string
  metadata: WorktreeInfo
  /** worktree add 实际采用的超时（ms）——规模自适应档位的观测出口（smoke/UI 说明用） */
  addTimeoutMs?: number
  /** 规模估计的文件数（缓存命中/注入时一并带回；计数失败缺省时不带） */
  fileCount?: number
  /** HEAD 追踪文件总字节数（ls-tree -r -l 估算；无法获取时省略） */
  totalBytes?: number
  /** true = 从复用池换基线获得（秒级，未走全量 worktree add）——观测出口，语义无差别 */
  pooled?: boolean
  /** 稀疏检出结果观测面（调用方落时间线注记用）；无此字段 = 未声明稀疏，全量原行为 */
  sparse?: WorktreeSparseOutcome
  /** 本次建树关联的统一监测器 ID（供调用方取消后同源清理留痕使用） */
  monitorId?: string
}

/** 稀疏检出（docs/WORKTREE-BIG-REPO-PERF.md §6）：applied = cone 范围生效；
 *  fallback = 回落全量（reason 供时间线注记——含被拒目录/失败原因，不静默、不拒单） */
export interface WorktreeSparseOutcome {
  status: 'applied' | 'fallback'
  /** applied 时：生效的目录前缀列表 */
  dirs?: string[]
  /** fallback 时：回落原因 */
  reason?: string
}

export interface WorktreeCleanupResult {
  ok: boolean
  status: WorktreeCleanupStatus
  path: string
  branch?: string
  reason?: string
  /** 部分成功残留清单（目录已回收但分支/git 注册仍在）：调用方据此记时间线事件，不静默 */
  residue?: string[]
}

export interface WorktreePruneResult {
  repoDir: string
  scanned: number
  removed: string[]
  retained: Array<{ name: string; reason: string }>
  failed: Array<{ name: string; reason: string; ownerTaskId?: string }>
}

const DEFAULT_WORKTREE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const WORKTREE_METADATA_DIR = '.metadata'
const MANAGED_BRANCH_PREFIX = 'agentdeck/'
const AGENT_GIT_IDENTITY = ['-c', 'user.useConfigOnly=true'] as const

/** 大仓阈值（HEAD 追踪+未跟踪文件总数 ≥ 此值）：启用延迟检出集成树、重检出串行门与更短空闲池 TTL */
export const WORKTREE_LARGE_REPO_FILE_THRESHOLD = 10_000
/** 大仓体量阈值（HEAD 追踪文件总字节 ≥ 2 GiB）：低文件数大二进制仓同样按大仓处理 */
export const WORKTREE_LARGE_REPO_BYTES_THRESHOLD = 2 * 1024 * 1024 * 1024
/** 普通仓进程内复用池空闲逐出阈值（4 小时） */
export const WORKTREE_POOL_IDLE_TTL_MS = 4 * 60 * 60 * 1000
/** 大仓进程内复用池空闲逐出阈值（60 分钟，避免 68 GiB 热树长期占盘） */
export const WORKTREE_POOL_LARGE_REPO_IDLE_TTL_MS = 60 * 60 * 1000
/** 建树超时残尸（locked=initializing 且无代际/侧车）最小静默年龄（5 分钟）：防误清仍在启动中的建树 */
export const WORKTREE_INITIALIZING_CORPSE_MIN_AGE_MS = 5 * 60 * 1000

/** 运行时系统目录：领队/子单工作区里的委派 sidecar，回放与 status 视角都不该看见它们。
 *  统一走 info/exclude 忽略（不改 tracked 文件，零污染），代码里再做一层路径过滤兜底。 */
export const SYSTEM_SIDECAR_DIRS = ['.agentdeck-worktrees', '.agentdeck-reports'] as const

/** 把系统目录追加进 gitdir 的 info/exclude；幂等，只追加缺失项。
 *  判定按行拆分后整行精确匹配（子串判定会把 .agentdeck-reports-old 误认成
 *  .agentdeck-reports 已存在而跳过追加）；追加失败 warn 不静默。 */
function appendGitExcludes(gitDir: string, entries: readonly string[]) {
  const excludeFile = path.join(gitDir, 'info', 'exclude')
  try {
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true })
    const cur = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : ''
    const lines = new Set(cur.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
    const missing = entries.filter((entry) => !lines.has(`${entry}/`))
    if (missing.length) fs.appendFileSync(excludeFile, '\n' + missing.map((entry) => `${entry}/\n`).join(''))
  } catch (err) {
    console.warn(`[git] info/exclude 追加失败（${excludeFile}），系统目录可能污染 git status：`, err)
  }
}

/** 集成分支（agentdeck/task-<taskId>）持有用户尚未 merge 的唯一集成结果：
 *  启动清扫一律不得删除，只有删任务的显式回收路径（tasks:delete → removeWorktree）可以带走它。 */
export function isIntegrationBranch(name: string | undefined | null): boolean {
  return !!name && /^agentdeck\/task-[^/]+$/.test(name)
}

/** 识别历史版本 delegate.ts 无改动兜底在集成树上误标的记录：
 *  合法的直合落盘只会指向主/业务分支（如 main），绝不会出现 `mode === 'merged_to_base'` 且 `branch` 为 `agentdeck/task-*`。 */
export function isLegacyMislabeledIntegrationBranch(
  integration?: Pick<IntegrationInfo, 'branch' | 'mode'> | null
): boolean {
  return Boolean(integration?.mode === 'merged_to_base' && isIntegrationBranch(integration.branch))
}

/** 返回可按需物化/可跨阶段继承的活跃独立集成分支：
 *  仅放行符合 `agentdeck/task-<id>` 命名且 mode 为 `integration_branch`、历史缺省（严格 `=== undefined`）
 *  或历史误标（`mode === 'merged_to_base'` 且指向 `agentdeck/task-*`）的记录；
 *  显式排除普通 `merged_to_base`（如 `main`）、`fallback_dirty`、`fallback_conflict`、`failed`、`dismissed` 与空字符串。 */
export function getResumableIntegrationBranch(
  integration?: Pick<IntegrationInfo, 'branch' | 'mode'> | null
): string | undefined {
  const branch = integration?.branch
  if (!branch || !isIntegrationBranch(branch)) return undefined
  if (
    integration.mode !== undefined
    && integration.mode !== 'integration_branch'
    && !isLegacyMislabeledIntegrationBranch(integration)
  ) {
    return undefined
  }
  return branch
}

function resolveWorktreeGitDirSync(wtPath: string): string | null {
  try {
    const dotGit = path.join(wtPath, '.git')
    const stat = fs.statSync(dotGit)
    if (stat.isDirectory()) return dotGit
    if (!stat.isFile()) return null
    const raw = fs.readFileSync(dotGit, 'utf8')
    const match = /^gitdir:\s*(.+)$/m.exec(raw)
    if (!match?.[1]) return null
    return path.resolve(wtPath, match[1].trim())
  } catch {
    return null
  }
}

const WORKTREE_DELETE_LOCKS_KEY = Symbol.for('agentdeck.worktreeDeleteLocks')

function worktreeDeleteLockMap(): Map<string, number> {
  const g = globalThis as Record<PropertyKey, unknown>
  let map = g[WORKTREE_DELETE_LOCKS_KEY] as Map<string, number> | undefined
  if (!map) {
    map = new Map<string, number>()
    g[WORKTREE_DELETE_LOCKS_KEY] = map
  }
  return map
}

function canonicalWorktreeLockKeys(candidate?: string): string[] {
  if (!candidate || !candidate.trim()) return []
  const keys = new Set<string>([worktreePathKey(candidate)])
  try {
    keys.add(worktreePathKey(fs.realpathSync(candidate)))
  } catch { /* 目录可能不存在或已移除 */ }
  return [...keys]
}

/** 同步登记正在删除/回收的托管工作树路径锁（跨模块/跨 bundle 共享同一 globalThis 锁表）：
 *  与目录继承绑定（verifyManagedIntegrationWorktreeSync）、运行领取（TaskStore.claimRun）
 *  和目录删除（dismissIntegration / reclaimWorktree）共享同一互斥约束，闭合新旧持有者并发窗口。 */
export function acquireWorktreeDeleteLock(...wtPaths: Array<string | undefined>): () => void {
  const map = worktreeDeleteLockMap()
  const keys = new Set<string>()
  for (const wtPath of wtPaths) {
    for (const key of canonicalWorktreeLockKeys(wtPath)) keys.add(key)
  }
  const lockedKeys = [...keys]
  for (const key of lockedKeys) {
    map.set(key, (map.get(key) ?? 0) + 1)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    for (const key of lockedKeys) {
      const next = (map.get(key) ?? 0) - 1
      if (next <= 0) map.delete(key)
      else map.set(key, next)
    }
  }
}

export function isWorktreeLockedForDelete(candidate?: string): boolean {
  const map = worktreeDeleteLockMap()
  if (!map.size || !candidate || !candidate.trim()) return false
  for (const key of canonicalWorktreeLockKeys(candidate)) {
    if ((map.get(key) ?? 0) > 0) return true
  }
  return false
}

/** 同步核验托管集成工作树在磁盘上是否仍归属原任务、未入池、未被删除锁占用、代际一致且实际检出目标分支。 */
export function verifyManagedIntegrationWorktreeSync(wt: WorktreeInfo): boolean {
  if (!wt.repoDir || !wt.path || !wt.branch || !wt.ownerTaskId || !wt.generationId) return false
  if (wt.cleanupStatus === 'removed' || wt.cleanupStatus === 'pooled') return false
  if (!isWithin(managedRoot(wt.repoDir), wt.path)) return false
  if (worktreeInPool(wt.repoDir, wt.path)) return false
  if (isWorktreeLockedForDelete(wt.path)) return false
  if (!fs.existsSync(wt.path)) return false
  const expectedRepoGitDir = resolveWorktreeGitDirSync(wt.repoDir)
  if (!expectedRepoGitDir) return false
  const live = readMetadataFile(metadataFile(wt.repoDir, path.basename(wt.path)))
  if (
    !live
    || live.ownerTaskId !== wt.ownerTaskId
    || live.cleanupStatus === 'pooled'
    || live.cleanupStatus === 'removed'
    || live.branch !== wt.branch
    || !sameWorktreePath(live.path, wt.path)
    || !sameWorktreePath(live.repoDir, wt.repoDir)
    || live.generationId !== wt.generationId
  ) {
    return false
  }
  const wtGitDir = resolveWorktreeGitDirSync(wt.path)
  if (!wtGitDir) return false
  if (!isWithin(path.join(expectedRepoGitDir, 'worktrees'), wtGitDir)) return false
  try {
    const commonRaw = fs.readFileSync(path.join(wtGitDir, 'commondir'), 'utf8').trim()
    if (!commonRaw) return false
    const resolvedCommon = path.resolve(wtGitDir, commonRaw)
    if (!sameWorktreePath(resolvedCommon, expectedRepoGitDir)) return false
  } catch {
    return false
  }
  try {
    const head = fs.readFileSync(path.join(wtGitDir, 'HEAD'), 'utf8').trim()
    if (head !== `ref: refs/heads/${wt.branch}`) return false
  } catch {
    return false
  }
  try {
    const actualGen = fs.readFileSync(path.join(wtGitDir, WORKTREE_GENERATION_FILE), 'utf8').trim()
    if (actualGen !== wt.generationId) return false
  } catch {
    return false
  }
  return true
}

export interface InheritedIntegrationState {
  workdir: string
  integration?: IntegrationInfo
  worktree?: WorktreeInfo
}

/** 阶段接力 / 队长转接继承源任务的集成记录与托管工作树引用：
 *  1. 集成语义继承（integration）：严格走 getResumableIntegrationBranch 白名单，保留 mode 与 targetBranch，不复制旧 runId；
 *     普通直合（merged_to_base）、降级（fallback_*）、失败与弃用记录不复制到后继（保留在原任务供工作台操作）。
 *  2. 托管目录继承（worktree / workdir）：独立按实际托管目录、分支、sidecar 归属/代际与当前检出状态判定——
 *     若源任务在托管集成树上手动合回失败转为 fallback_*，目录仍有效且归属未变时保留共享 worktree 引用；
 *     若托管目录已被回收、归池、丢失或源仓库 .git 损坏/缺失，自动回退 workdir 至 repoDir，绝不把陈旧目录交给后继启动。 */
export function resolveInheritedIntegrationState(
  source: Pick<Task, 'workdir' | 'integration' | 'worktree'>,
  requestedWorkdir: string,
  fallbackNoteLabel: string
): InheritedIntegrationState {
  const resumableBranch = getResumableIntegrationBranch(source.integration)
  const inheritedTargetBranch = source.integration?.targetBranch && !isIntegrationBranch(source.integration.targetBranch)
    ? source.integration.targetBranch
    : undefined
  const integration: IntegrationInfo | undefined = resumableBranch
    ? {
        branch: resumableBranch,
        ...(inheritedTargetBranch ? { targetBranch: inheritedTargetBranch } : {}),
        mode: 'integration_branch',
        note: source.integration?.note || `${fallbackNoteLabel} ${resumableBranch}，确认后可应用到工作区，由用户自行提交`
      }
    : undefined

  const wt = source.worktree
  if (!wt || !sameWorktreePath(requestedWorkdir, wt.path)) {
    return { workdir: requestedWorkdir, ...(integration ? { integration } : {}) }
  }

  const mode = source.integration?.mode
  const isAppliedBase = mode === 'merged_to_base' && !isLegacyMislabeledIntegrationBranch(source.integration)
  const reclaimed = wt.cleanupStatus === 'removed' || wt.cleanupStatus === 'pooled'
  const liveTreeValid = verifyManagedIntegrationWorktreeSync(wt)
  const canShareManagedTree = Boolean(
    !reclaimed
    && liveTreeValid
    && isIntegrationBranch(wt.branch)
    && mode !== 'dismissed'
    && !isAppliedBase
  )

  if (canShareManagedTree) {
    return {
      workdir: requestedWorkdir,
      ...(integration ? { integration } : {}),
      worktree: { ...wt }
    }
  }

  return {
    workdir: wt.repoDir || requestedWorkdir,
    ...(integration ? { integration } : {})
  }
}

/** 树杀通道自身的二次 deadline：taskkill 挂死/事件不齐时强制收口——超时路径已判败，
 *  绝不允许因「击杀通道自己 pending」把整条派单链挂住。 */
const TREE_KILL_DEADLINE_MS = 3000
/** POSIX 进程组 SIGTERM 到 SIGKILL 升级宽限：严格小于总 deadline，确保升级击杀先于 deadline 执行 */
const POSIX_SIGTERM_GRACE_MS = Math.min(1000, Math.floor(TREE_KILL_DEADLINE_MS / 2))
/** 树杀完成（或通道收口）后给 child close 事件的宽限：窗口内正常退出按真实退出码收场，
 *  窗口外（击杀失败存活）强制按未确认终止判败返回。 */
const TREE_KILL_CLOSE_GRACE_MS = 500

interface TreeKillOutcome {
  /** true = 已确认整树进程终止；false = 树杀失败/非零退出/超时未确认，禁止后续逐出、清理或写回落 */
  confirmed: boolean
  reason?: string
}

/** 进程树击杀（仅长超时命令的超时/中止路径启用）。
 *  返回有界且可区分的终止结果：
 *  - win32：仅 taskkill /PID <pid> /T /F 以 exit 0 结束才视为 confirmed=true；非零退出（含 128 父先退后代可能仍持锁）、
 *    spawn 错误或 deadline 超时一律返回 confirmed=false（绝不阻塞，但调用方严禁据此逐出/清理/写回落）；
 *  - posix：SIGTERM 给独立进程组 -pid，POSIX_SIGTERM_GRACE_MS 后升级 SIGKILL，轮询 process.kill(-pid, 0) === ESRCH
 *    才返回 confirmed=true，超时仍存活返回 confirmed=false。 */
function killProcessTree(child: ChildProcess): Promise<TreeKillOutcome> {
  return new Promise((resolve) => {
    const pid = child.pid
    if (!pid) {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      resolve({ confirmed: false, reason: 'missing child pid' })
      return
    }
    let done = false
    let poll: NodeJS.Timeout | undefined
    let escalate: NodeJS.Timeout | undefined
    const finish = (outcome: TreeKillOutcome) => {
      if (done) return
      done = true
      clearTimeout(deadline)
      if (poll) clearInterval(poll)
      if (escalate) clearTimeout(escalate)
      resolve(outcome)
    }
    const deadline = setTimeout(() => {
      try {
        if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL')
      } catch {}
      try { child.kill('SIGKILL') } catch {}
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, 0)
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') {
            finish({ confirmed: true })
            return
          }
        }
      }
      finish({ confirmed: false, reason: 'tree kill deadline exceeded' })
    }, TREE_KILL_DEADLINE_MS)
    deadline.unref?.()

    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      const onDone = (code: number | null) => {
        if (code === 0) finish({ confirmed: true })
        else finish({ confirmed: false, reason: `taskkill exit ${code ?? 'null'}` })
      }
      killer.on('close', onDone)
      killer.on('exit', onDone)
      killer.on('error', (err) => {
        try { child.kill('SIGKILL') } catch { /* 已退出 */ }
        finish({ confirmed: false, reason: `taskkill error: ${err instanceof Error ? err.message : String(err)}` })
      })
    } else {
      const groupGone = (): boolean => {
        try {
          process.kill(-pid, 0)
          return false
        } catch (err) {
          return (err as NodeJS.ErrnoException)?.code === 'ESRCH'
        }
      }
      try { process.kill(-pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* 已退出 */ } }
      if (groupGone()) { finish({ confirmed: true }); return }
      poll = setInterval(() => {
        if (groupGone()) finish({ confirmed: true })
      }, 50)
      poll.unref?.()
      escalate = setTimeout(() => {
        try { process.kill(-pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }
        if (groupGone()) finish({ confirmed: true })
      }, POSIX_SIGTERM_GRACE_MS)
      escalate.unref?.()
    }
  })
}

const GIT_PROGRESS_FRAME_RE = /(Updating files|Checking out files|Filtering content):\s*(\d+)%\s*\((\d+)\/(\d+)\)(?:,\s*done\.)?/g
const GIT_PROGRESS_LINE_RE = /^\s*(?:Updating files|Checking out files|Filtering content):\s*\d+%\s*\(\d+\/\d+\)(?:,\s*done\.)?\s*$/
const GIT_CHECKOUT_PHASE_RE = /\b(Preparing worktree|Checking out files|Updating files|Filtering content|Resetting|HEAD is now at)\b/i
const MAX_PROGRESS_STDERR_LINES = 200

/** 树杀通道的 spawn 实现：无 maxBuffer 上限（大仓 ls-files 全量输出装得下），超时/中止整树击杀。
 *  仅 killTree 调用方使用；普通短命令继续走 execFile（行为零变化）。
 *  M7 资源层交权（docs/plan/unified-monitor.md §13 M7 / I16）：
 *  - 超时、停滞、总上限与调用方失活/取消裁决统一由 MonitorManager('worktree-build') + worktreeBuildStrategy 驱动，
 *    零独立手写 setTimeout 裁决者；监测器只决定「应当中止 / 状态可见」，Git 层负责进程树终止、归属核验与清理；
 *  - 中止/超时触发进程树击杀后，即便父 git 进程抢先 close 也必须等待有界树杀结果，并以 treeKillConfirmed 如实汇报；
 *  - 启用 progressWatch 时注入 GIT_PROGRESS_DELAY=1 让 git 在非 TTY 管道上照常输出进度；
 *    仅严格单调推进时更新进展与续期（不缩短初始基础预算，受绝对上限约束），重复/回退/0/0 进度帧一律拒收；
 *  - 过滤 `\r` 覆盖刷新的纯进度帧，避免大仓数千条进度行淹没尾部真实 fatal/error 报错。 */
function runGitTreeKilled(
  workdir: string,
  args: string[],
  timeout: number,
  env?: NodeJS.ProcessEnv,
  progressWatch?: GitProgressWatchOptions
): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    const parentController = progressWatch?.controller
    const useProgressFilter = !!progressWatch && !progressWatch.fixedTimeout
    const spawnEnv = progressWatch && env?.GIT_PROGRESS_DELAY === undefined
      ? { ...(env ?? {}), GIT_PROGRESS_DELAY: '1' }
      : env

    let ownedController: WorktreeBuildController | undefined
    let controller: WorktreeBuildController | undefined = parentController
    let child: ChildProcess | undefined
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    const stderrLines: string[] = []
    let stderrTail = ''
    let progressCarry = ''
    let lastProgress: GitCheckoutProgress | undefined
    let settled = false
    let timedOut = false
    let aborted = false
    let abortReason: string | undefined
    let childClosed = false
    let killPromise: Promise<TreeKillOutcome> | undefined
    let killOutcome: TreeKillOutcome | undefined
    let forced: NodeJS.Timeout | undefined

    const pushStderrSegment = (segment: string) => {
      const trimmed = segment.trim()
      if (!trimmed || GIT_PROGRESS_LINE_RE.test(trimmed)) return
      stderrLines.push(segment)
      if (stderrLines.length > MAX_PROGRESS_STDERR_LINES) stderrLines.shift()
    }

    const finish = (ok: boolean, code: number | null) => {
      if (settled) return
      settled = true
      if (forced) clearTimeout(forced)
      if (parentController) {
        parentController.setAbortHandler(undefined)
      } else if (ownedController) {
        ownedController.setAbortHandler(undefined)
        ownedController.finish(ok ? 'succeeded' : (timedOut || aborted) ? 'aborted' : 'failed')
      }
      const elapsedMs = controller ? Math.max(controller.elapsedMs(), Date.now() - startedAt) : Date.now() - startedAt
      if (useProgressFilter && stderrTail) {
        pushStderrSegment(stderrTail)
        stderrTail = ''
      }
      const cleanStderr = useProgressFilter ? stderrLines.join('\n').trim() : stderr
      const progressNote = lastProgress ? `，停滞于 ${lastProgress.percent}% (${lastProgress.done}/${lastProgress.total})` : ''
      const treeKillConfirmed = (timedOut || aborted)
        ? (!child ? true : (killOutcome?.confirmed === true && childClosed))
        : undefined
      const killNote = treeKillConfirmed === false
        ? `（进程树终止未确认：${killOutcome?.reason ?? '子进程未关闭'}）`
        : ''
      const abortMsg = timedOut
        ? `git 命令超时（${Math.max(1, Math.round(elapsedMs / 1000))}s${progressNote}），已发起进程树击杀${killNote}`
        : aborted
          ? `git 命令已中止（${abortReason ?? 'user-stop'}，${Math.max(1, Math.round(elapsedMs / 1000))}s${progressNote}），已发起进程树击杀${killNote}`
          : ''
      resolve({
        ok,
        stdout,
        stderr: abortMsg
          ? (cleanStderr ? `${cleanStderr}\n${abortMsg}` : abortMsg)
          : cleanStderr,
        code,
        timedOut,
        ...(aborted ? { aborted: true, ...(abortReason ? { abortReason } : {}) } : {}),
        ...(treeKillConfirmed !== undefined ? { treeKillConfirmed } : {}),
        ...(lastProgress ? { lastProgress } : {}),
        elapsedMs
      })
    }

    const triggerKill = (decision: WorktreeBuildAbortDecision) => {
      if (settled || killPromise) return
      if (decision.timedOut) {
        timedOut = true
      } else {
        aborted = true
        abortReason = decision.reasonCode
      }
      if (!child) {
        killOutcome = { confirmed: true }
        finish(false, null)
        return
      }
      killPromise = killProcessTree(child).then((outcome) => {
        killOutcome = outcome
        return outcome
      })
      void killPromise.then(() => {
        if (settled) return
        if (childClosed) {
          finish(false, null)
          return
        }
        // 二次 deadline：树杀通道限时收口后 child 仍可能因击杀失败而存活（close 永不来）
        // ——强制 finish 并标 treeKillConfirmed=false，绝不 pending
        forced = setTimeout(() => {
          killOutcome = { confirmed: false, reason: killOutcome?.reason ?? 'child close grace exceeded' }
          finish(false, null)
        }, TREE_KILL_CLOSE_GRACE_MS)
        forced.unref?.()
      })
    }

    if (!controller && (timeout > 0 || progressWatch?.monitor)) {
      ownedController = openWorktreeBuildMonitor({
        baseTimeoutMs: timeout,
        allowProgressExtension: !!progressWatch && !progressWatch.fixedTimeout,
        ...(progressWatch ? { maxTimeoutMs: progressWatch.maxTimeoutMs, stallTimeoutMs: progressWatch.stallTimeoutMs } : {}),
        onAbort: triggerKill
      }, progressWatch?.monitor)
      controller = ownedController
    } else if (parentController) {
      parentController.setAbortHandler(triggerKill)
    }

    // 入口已被取消、调用方已失活或宿主管理器已关停（disposed）：直接按中止收口，零 git spawn
    if (settled || controller?.aborted) {
      if (!settled && controller?.abortDecision) triggerKill(controller.abortDecision)
      else if (!settled) { aborted = true; abortReason = 'disposed'; killOutcome = { confirmed: true }; finish(false, null) }
      return
    }

    child = spawn('git', ['-C', workdir, ...args], {
      windowsHide: true,
      env: spawnEnv,
      // posix：独立进程组，超时可整组击杀；win32 靠 taskkill /T 按树杀
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    controller?.noteProcessStarted(child.pid)

    child.stdout?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.setEncoding?.('utf8')
    child.stderr?.on('data', (rawChunk) => {
      const chunk = typeof rawChunk === 'string' ? rawChunk : String(rawChunk)
      if (!progressWatch) {
        stderr += chunk
        return
      }
      if (controller && controller.stage === 'initial-no-progress') {
        const phaseMatch = GIT_CHECKOUT_PHASE_RE.exec(chunk)
        if (phaseMatch) {
          controller.noteCheckingOut(progressWatch.phaseLabel ? `${progressWatch.phaseLabel} · ${phaseMatch[1]}` : phaseMatch[1])
        }
      }
      const scanText = progressCarry + chunk
      GIT_PROGRESS_FRAME_RE.lastIndex = 0
      let matchedFrame = false
      let match: RegExpExecArray | null
      while ((match = GIT_PROGRESS_FRAME_RE.exec(scanText)) !== null) {
        matchedFrame = true
        const phase = match[1]
        const percent = Number.parseInt(match[2], 10)
        const done = Number.parseInt(match[3], 10)
        const total = Number.parseInt(match[4], 10)
        if (!Number.isFinite(percent) || !Number.isFinite(done) || !Number.isFinite(total)) continue
        if (total <= 0 || percent < 0 || percent > 100 || done < 0 || done > total) continue
        const candidate: GitCheckoutProgress = { percent, done, total, phase }
        if (controller && controller.stage === 'initial-no-progress') {
          controller.noteCheckingOut(progressWatch.phaseLabel ? `${progressWatch.phaseLabel} · ${phase}` : phase)
        }
        const accepted = controller
          ? controller.noteProgress(candidate)
          : (!lastProgress || done > lastProgress.done || percent > lastProgress.percent)
        if (accepted) {
          lastProgress = candidate
          try { progressWatch.onProgress?.(lastProgress) } catch { /* 观测回调失败不中断检出 */ }
        }
      }
      if (!matchedFrame && controller && controller.stage === 'checking-out') {
        const phaseMatch = GIT_CHECKOUT_PHASE_RE.exec(chunk)
        if (phaseMatch) controller.noteCheckingOut(progressWatch.phaseLabel ? `${progressWatch.phaseLabel} · ${phaseMatch[1]}` : phaseMatch[1])
      }
      progressCarry = scanText.length > 120 ? scanText.slice(-120) : scanText
      if (useProgressFilter) {
        const combined = stderrTail + chunk
        const parts = combined.split(/\r\n|\n|\r/)
        stderrTail = parts.pop() ?? ''
        for (const part of parts) pushStderrSegment(part)
      } else {
        stderr += chunk
      }
    })
    child.on('error', (err) => {
      childClosed = true
      if (err) stderr = stderr ? `${stderr}\n${String(err)}` : String(err)
      if (timedOut || aborted || killPromise) {
        // 树杀已启动期间发生 error：绝不清除 timedOut/aborted 或提前抢跑结算，与 close 共用有界 killPromise 屏障
        if (killPromise) {
          void killPromise.then(() => { if (!settled) finish(false, null) })
          return
        }
        finish(false, null)
        return
      }
      finish(false, -1)
    })
    child.on('close', (code) => {
      childClosed = true
      if (timedOut || aborted) {
        // 中止/超时路径：即便父 git 抢先 close，也必须等有界树杀确认完成后再结算
        if (killPromise) {
          void killPromise.then(() => { if (!settled) finish(false, null) })
          return
        }
        finish(false, null)
        return
      }
      finish(code === 0, code)
    })
  })
}

/** Preserve process exit status and stderr. Empty stdout is a valid result.
 *  killTree（默认 false，仅 worktree add 等长超时命令启用）：超时路径走 spawn+进程树击杀——
 *  只杀 git 父进程会让 checkout 孤儿继续持锁，是那台机锁连环的根因（见 killProcessTree）。 */
export function runGit(
  workdir: string,
  args: string[],
  timeout = 15000,
  env?: NodeJS.ProcessEnv,
  killTree = false,
  progressWatch?: GitProgressWatchOptions
): Promise<GitCommandResult> {
  const gitEnv = env ?? repoProbeEnv()
  if (killTree) return runGitTreeKilled(workdir, args, timeout, gitEnv, progressWatch)
  return new Promise((resolve) => {
    execFile('git', ['-C', workdir, ...args], { timeout, windowsHide: true, env: gitEnv }, (err, stdout, stderr) => {
      const error = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null
      const timedOut = !!error && (error.killed === true || error.signal === 'SIGTERM')
      resolve({
        ok: !error,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? '') || (error ? String(error.message ?? error) : ''),
        code: !error ? 0 : typeof error.code === 'number' ? error.code : -1,
        timedOut
      })
    })
  })
}

async function git(workdir: string, args: string[], timeout = 15000, env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await runGit(workdir, args, timeout, env)
  return result.ok ? result.stdout : ''
}

function readOnlyGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...repoProbeEnv(env), GIT_OPTIONAL_LOCKS: '0' }
}

/** Git 性能参数：Windows Git 2.50 的系统 etc/gitconfig 默认开启 core.fscache=true，
 *  配合 checkout.workers>1 执行写操作（worktree add / checkout / switch / reset / merge）
 *  会触发 "unable to stat just-written file: No such file or directory"；写命令必须显式
 *  传 core.fscache=false 覆盖系统配置，仅只读命令（status/diff）保留 core.fscache=true 提速。 */
export function gitPerfArgs(readOnly = true): string[] {
  return [
    '-c', 'core.preloadindex=true',
    ...(process.platform === 'win32'
      ? ['-c', `core.fscache=${readOnly ? 'true' : 'false'}`, '-c', 'core.longpaths=true']
      : [])
  ]
}

function gitError(result: GitCommandResult): string {
  const detail = (result.stderr || result.stdout).trim()
  return `git exit ${result.code ?? 'unknown'}${detail ? `: ${detail.slice(0, 500)}` : ''}`
}

/** 工作区 git 概览（渲染契约 workspace:gitSummary）：三次轻量探测合成一张状态卡。
 *  派单页与任务详情用它回答「这个目录现在长什么样」——分支/领先落后/未提交计数/最近提交。
 *  非仓库、git 失败一律 ok:false 带码，绝不抛：UI 显示灰态而不是报错。
 *  porcelain v1 双字符 XY 解析：'??' 未跟踪；X 非 = 暂存改动；Y 非 = 未暂存改动。 */
export async function workspaceGitSummary(workdir: string): Promise<WorkspaceGitSummary> {
  const roEnv = readOnlyGitEnv()
  const inside = await runGit(workdir, ['rev-parse', '--is-inside-work-tree'], 10_000, roEnv)
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return { ok: false, code: 'not-a-repo', error: '该目录不是 git 仓库' }
  }
  const statusTimeout = await planGitOpTimeout(workdir, 'status')
  const status = await runGit(workdir, [...gitPerfArgs(), 'status', '--porcelain=v1', '-b', '--untracked-files=normal'], statusTimeout, roEnv)
  if (!status.ok) return { ok: false, code: 'git-failed', error: gitError(status) }
  let branch: string | undefined
  let ahead: number | undefined
  let behind: number | undefined
  let staged = 0
  let unstaged = 0
  let untracked = 0
  for (const line of status.stdout.split('\n')) {
    if (line.startsWith('## ')) {
      const header = line.slice(3)
      const track = /\[(?:ahead (\d+))?(?:,\s*)?(?:behind (\d+))?\]/.exec(header)
      branch = header.split('...')[0].replace(/\s*\[.*$/, '').trim() || undefined
      ahead = track?.[1] ? Number(track[1]) : undefined
      behind = track?.[2] ? Number(track[2]) : undefined
      continue
    }
    if (line.length < 2) continue
    const x = line[0]
    const y = line[1]
    if (x === '?' && y === '?') { untracked++; continue }
    if (x !== ' ') staged++
    if (y !== ' ') unstaged++
  }
  let lastCommit: WorkspaceGitSummary['lastCommit']
  const log = await runGit(workdir, ['log', '-1', '--format=%h%x1f%s%x1f%cr'], 10_000)
  if (log.ok && log.stdout.trim()) {
    const [hash, subject, when] = log.stdout.trim().split('\x1f')
    lastCommit = { hash: hash ?? '', subject: subject ?? '', when: when ?? '' }
  }
  return { ok: true, branch, ahead, behind, staged, unstaged, untracked, lastCommit }
}

/** git 并发写冲突指纹：index 文件锁存在或另一 git 进程持有（回放/对齐按此重试而非立即拒单） */
export const GIT_LOCK_ERROR_RE = /index\.lock|Another git process/i

export function isGitLockError(result: GitCommandResult): boolean {
  return GIT_LOCK_ERROR_RE.test(`${result.stderr}\n${result.stdout}`)
}

const lockRetryDelayMs = (): number => 400 + Math.floor(Math.random() * 501)

/** 撞锁退避重试（共 3 次尝试，间隔 400-900ms 抖动）；传入 beforeAttempt 时在每一次实际执行前复验代际/归属，失配立即阻断且零后续 spawn */
async function runGitWithLockRetry(
  workdir: string,
  args: string[],
  timeout = 15000,
  env?: NodeJS.ProcessEnv,
  killTree = false,
  beforeAttempt?: () => Promise<string | null>
): Promise<GitCommandResult> {
  if (beforeAttempt) {
    const blocked = await beforeAttempt()
    if (blocked) {
      return { ok: false, stdout: '', stderr: `generation guard aborted attempt: ${blocked}`, code: null, aborted: true, abortReason: blocked, guardBlocked: blocked }
    }
  }
  let result = await runGit(workdir, args, timeout, env, killTree)
  for (let attempt = 0; !result.ok && result.treeKillConfirmed !== false && attempt < 2 && isGitLockError(result); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, lockRetryDelayMs()))
    if (beforeAttempt) {
      const blocked = await beforeAttempt()
      if (blocked) {
        return { ok: false, stdout: '', stderr: `generation guard aborted retry: ${blocked}`, code: null, aborted: true, abortReason: blocked, guardBlocked: blocked }
      }
    }
    result = await runGit(workdir, args, timeout, env, killTree)
  }
  return result
}

/** 锁冲突耗尽时的拒单文案后缀（非锁失败返回空串） */
function lockConflictSuffix(result: GitCommandResult): string {
  return isGitLockError(result) ? '—— 领队 git 并发写冲突，请稍后重派' : ''
}

/** 子 worktree 陈锁阈值：index.lock mtime 距今超过该值视为陈锁（残留竞态）而非活锁 */
const CHILD_STALE_LOCK_MS = 5000

/** 会劫持 git 仓库解析的定向环境变量：GIT_DIR 指向其他仓库会让 -C 解析到错误目标。
 *  默认 Git 命令与探测先剥离继承值；显式 env 仍支持回放流程的私有 GIT_INDEX_FILE。 */
const GIT_REPO_REDIRECT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES', 'GIT_NAMESPACE'] as const

function repoProbeEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const probe: NodeJS.ProcessEnv = { ...(env ?? process.env) }
  for (const key of GIT_REPO_REDIRECT_ENV_KEYS) delete probe[key]
  return probe
}

/** 子 worktree 陈锁清除：rev-parse --git-path index.lock 定位锁路径（沿用调用方 env，
 *  与触发锁错的解析一致），仅当 mtime 距今超过 5s 才删除（返回是否删除成功）。安全前提：
 *  子 worktree 由本流程刚创建、子 agent 尚未启动、无并发写者，此刻仍在的锁只可能是建树
 *  竞态残留（进程被杀/崩溃遗留），删除不会伤害任何真实写者；领队 workdir 侧的锁一律不删
 *  ——可能属于用户真实 git 进程，只走既有退避重试。
 *  容器校验（防误删领队/主仓锁）：解析出的锁路径必须落在该子 worktree 自己的 gitdir 容器
 *  内——用剥离定向变量的干净 env 重新发现子 worktree 的真实 gitdir（即
 *  <主仓>/.git/worktrees/<子名>/）作容器前缀，路径归属判定走 isWithin（含 .. 逃逸与
 *  路径段边界，裸 startsWith 会放行 <子名>-eviltwin 这类前缀同名目录）。不在容器内
 *  （如 env 污染 GIT_DIR 指向主仓导致解析到主仓 .git/index.lock）一律拒绝删除、按重试
 *  耗尽收场——那把锁可能属于用户真实 git 进程，删了会砸掉领队侧并发写。 */
async function breakStaleChildIndexLock(childWorkdir: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  const resolved = await runGit(childWorkdir, ['rev-parse', '--git-path', 'index.lock'], 15000, env)
  const rel = resolved.ok ? resolved.stdout.trim() : ''
  if (!rel) return false
  const lockPath = path.isAbsolute(rel) ? rel : path.join(childWorkdir, rel)
  const probe = await runGit(childWorkdir, ['rev-parse', '--absolute-git-dir'], 15000, repoProbeEnv(env))
  const container = probe.ok ? path.resolve(probe.stdout.trim()) : ''
  if (!container || !isWithin(container, lockPath)) return false
  try {
    if (Date.now() - fs.statSync(lockPath).mtimeMs <= CHILD_STALE_LOCK_MS) return false
    fs.unlinkSync(lockPath)
    return true
  } catch {
    return false
  }
}

/** 子侧应用段专用（replayLeaderBaseline 的 cherry-pick/reset/status 三步）：
 *  既有撞锁退避重试之外，重试耗尽仍是锁错时检查子 worktree 的 index.lock——
 *  陈锁（mtime>5s 且锁路径落在子 worktree 自己的 gitdir 容器内）则删除后追加最后一次
 *  尝试；锁新鲜（真活锁）、锁路径越出容器（env 污染兜底，防误删领队/主仓锁）或删除失败
 *  一律按重试耗尽处理，原样返回失败结果（不无限制加时）。 */
async function runChildApplyGit(
  childWorkdir: string,
  args: string[],
  timeout = 15000,
  env?: NodeJS.ProcessEnv,
  beforeAttempt?: () => Promise<string | null>
): Promise<GitCommandResult> {
  let result = await runGitWithLockRetry(childWorkdir, args, timeout, env, false, beforeAttempt)
  if (!result.ok && !result.guardBlocked && result.treeKillConfirmed !== false && isGitLockError(result)) {
    if (beforeAttempt) {
      const blocked = await beforeAttempt()
      if (blocked) {
        return { ok: false, stdout: '', stderr: `generation guard aborted stale-lock break: ${blocked}`, code: null, aborted: true, abortReason: blocked, guardBlocked: blocked }
      }
    }
    if (await breakStaleChildIndexLock(childWorkdir, env)) {
      if (beforeAttempt) {
        const blocked = await beforeAttempt()
        if (blocked) {
          return { ok: false, stdout: '', stderr: `generation guard aborted post-lock retry: ${blocked}`, code: null, aborted: true, abortReason: blocked, guardBlocked: blocked }
        }
      }
      result = await runGit(childWorkdir, args, timeout, env)
    }
  }
  return result
}

async function rollbackChildReplay(
  childWorkdir: string,
  childBaseSha: string,
  env: NodeJS.ProcessEnv,
  guard?: {
    expectedBranch?: string
    expectedCurrentSha?: string
    repoDir?: string
    generationId?: string
    verifyIdentity?: () => Promise<string | null>
  }
): Promise<{ ok: boolean; reason: string; scenePreserved?: boolean }> {
  const verifyRollbackIdentity = async (): Promise<string | null> => {
    if (guard?.verifyIdentity) return guard.verifyIdentity()
    if (guard?.repoDir && guard?.generationId) {
      const genMismatch = await verifyWorktreeGeneration(guard.repoDir, childWorkdir, guard.generationId, guard.expectedBranch)
      if (genMismatch) return genMismatch
    }
    if (guard?.expectedBranch) {
      const cur = await probeCurrentBranch(childWorkdir)
      if (!cur.ok || cur.branch !== guard.expectedBranch) {
        return `child branch changed (expected ${guard.expectedBranch}, got ${cur.ok ? (cur.branch || 'detached') : cur.reason ?? 'unknown'})`
      }
    }
    return null
  }
  const preIssue = await verifyRollbackIdentity()
  if (preIssue) {
    return { ok: false, scenePreserved: true, reason: `子 worktree 回滚前归属/代际核验失败（${preIssue}），禁止覆盖并保留现场` }
  }
  const branchName = guard?.expectedBranch
  const expectedCurrentSha = guard?.expectedCurrentSha
  if (branchName && expectedCurrentSha) {
    if (expectedCurrentSha !== childBaseSha) {
      // I16 CAS 回退分支指针：仅当分支仍指向本次 replaySha 时才原子退回 childBaseSha；并发新提交 B 存在时拒收并保留现场
      const casBack = await runGitWithLockRetry(
        childWorkdir,
        ['update-ref', `refs/heads/${branchName}`, childBaseSha, expectedCurrentSha],
        30000,
        env,
        false,
        verifyRollbackIdentity
      )
      if (!casBack.ok) {
        return {
          ok: false,
          scenePreserved: true,
          reason: `子分支已偏离回放提交或代际变更（禁止覆盖并发提交，保留现场）：${gitError(casBack)}`
        }
      }
    } else {
      const curTip = await runGitWithLockRetry(childWorkdir, ['rev-parse', `refs/heads/${branchName}`], 15000, env)
      if (!curTip.ok || curTip.stdout.trim() !== childBaseSha) {
        return {
          ok: false,
          scenePreserved: true,
          reason: `子分支已偏离原基线（禁止覆盖并发提交，保留现场）：${curTip.ok ? curTip.stdout.trim() : gitError(curTip)}`
        }
      }
    }
  }
  const postCasIssue = await verifyRollbackIdentity()
  if (postCasIssue) {
    return { ok: false, scenePreserved: true, reason: `子 worktree 回滚前归属/代际核验失败（${postCasIssue}），禁止改写工作区并保留现场` }
  }
  const curHead = await runGitWithLockRetry(childWorkdir, ['rev-parse', 'HEAD'], 15000, env)
  if (!curHead.ok || curHead.stdout.trim() !== childBaseSha) {
    return {
      ok: false,
      scenePreserved: true,
      reason: `子分支 HEAD 非预期基线（${curHead.ok ? curHead.stdout.trim() : gitError(curHead)}），禁止重置工作区并保留现场`
    }
  }
  // 仅重置 index 与工作树（read-tree --reset -u 永不移动任何分支 ref），且每次重试与陈锁清除前均复验归属/代际与 HEAD
  const verifyReadTreeAttempt = async (): Promise<string | null> => {
    const idErr = await verifyRollbackIdentity()
    if (idErr) return idErr
    const h = await runGit(childWorkdir, ['rev-parse', 'HEAD'], 15000, env)
    if (!h.ok || h.stdout.trim() !== childBaseSha) {
      return `HEAD diverged before read-tree retry (expected ${childBaseSha.slice(0, 8)}, got ${h.ok ? h.stdout.trim().slice(0, 8) : gitError(h)})`
    }
    return null
  }
  const resetRes = await runChildApplyGit(childWorkdir, ['read-tree', '--reset', '-u', childBaseSha], 30000, env, verifyReadTreeAttempt)
  if (resetRes.guardBlocked) {
    return { ok: false, scenePreserved: true, reason: `子 worktree 重置重试前归属/代际变化（${resetRes.guardBlocked}），禁止覆盖并保留现场` }
  }
  const [head, indexTree, baseTree, status] = await Promise.all([
    runGitWithLockRetry(childWorkdir, ['rev-parse', 'HEAD'], 15000, env),
    runGitWithLockRetry(childWorkdir, ['write-tree'], 30000, env),
    runGitWithLockRetry(childWorkdir, ['rev-parse', `${childBaseSha}^{tree}`], 15000, env),
    runChildApplyGit(childWorkdir, ['status', '--porcelain', '--untracked-files=all'], 15000, env)
  ])
  const problems: string[] = []
  if (!head.ok || head.stdout.trim() !== childBaseSha) problems.push(`HEAD 未回到子基线：${head.ok ? head.stdout.trim() : gitError(head)}`)
  if (!indexTree.ok || !baseTree.ok || indexTree.stdout.trim() !== baseTree.stdout.trim()) {
    problems.push(`index 未恢复到子基线：${!indexTree.ok ? gitError(indexTree) : !baseTree.ok ? gitError(baseTree) : 'tree 不匹配'}`)
  }
  if (!status.ok || status.stdout.trim()) problems.push(`worktree 状态未恢复干净：${status.ok ? status.stdout.trim() : gitError(status)}`)
  return problems.length
    ? { ok: false, reason: `子 worktree 回滚失败或无法核验：${problems.join('；')}` }
    : { ok: true, reason: '子 worktree HEAD、index 与工作区均已核验回到子基线' }
}

export type GitRepositoryProbeResult =
  | { status: 'repo' }
  | { status: 'not-repo'; reason?: string }
  | { status: 'error'; reason: string }

export async function probeGitRepository(workdir: string): Promise<GitRepositoryProbeResult> {
  if (!workdir) return { status: 'not-repo', reason: 'workspace not configured' }
  let result: GitCommandResult
  try {
    result = await runGit(workdir, ['rev-parse', '--is-inside-work-tree'], 15000, repoProbeEnv())
  } catch (error) {
    return { status: 'error', reason: error instanceof Error ? error.message : String(error) }
  }
  if (!result.ok) {
    const detail = `${result.stderr}\n${result.stdout}`
    if (result.code === 128 && /not a git repository/i.test(detail)) {
      const marker = gitMarkerForPath(workdir)
      if (marker) {
        return { status: 'error', reason: marker.reason ?? `Git metadata exists at ${marker.path}, but Git rejected the workspace` }
      }
      return { status: 'not-repo', reason: 'workspace is not a Git worktree' }
    }
    return { status: 'error', reason: gitError(result) }
  }
  const inside = result.stdout.trim()
  if (inside === 'true') return { status: 'repo' }
  if (inside === 'false') return { status: 'not-repo', reason: 'workspace is not a Git worktree' }
  return { status: 'error', reason: `unexpected Git repository probe response: ${inside || '(empty)'}` }
}

function gitMarkerForPath(workdir: string): { path: string; reason?: string } | undefined {
  let directory: string
  try { directory = path.resolve(workdir) }
  catch (error) { return { path: workdir, reason: error instanceof Error ? error.message : String(error) } }
  while (true) {
    const markerPath = path.join(directory, '.git')
    let marker: fs.Stats
    try { marker = fs.lstatSync(markerPath) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { path: markerPath, reason: `could not inspect Git metadata at ${markerPath}: ${String(error)}` }
      }
      const parent = path.dirname(directory)
      if (parent === directory) return undefined
      directory = parent
      continue
    }
    if (marker.isFile()) {
      let pointer: string
      try { pointer = fs.readFileSync(markerPath, 'utf8') }
      catch (error) { return { path: markerPath, reason: `could not read Git pointer ${markerPath}: ${String(error)}` } }
      const match = /^gitdir:\s*(.+?)\s*$/im.exec(pointer)
      if (!match) return { path: markerPath, reason: `invalid Git pointer at ${markerPath}` }
      const target = path.resolve(directory, match[1])
      try {
        if (!fs.statSync(target).isDirectory()) return { path: markerPath, reason: `Git pointer at ${markerPath} does not target a directory` }
      } catch { return { path: markerPath, reason: `Git pointer at ${markerPath} targets a missing directory` } }
    }
    return { path: markerPath }
  }
}

export async function isGitRepo(workdir: string): Promise<boolean> {
  return (await probeGitRepository(workdir)).status === 'repo'
}

export async function probeCurrentBranch(workdir: string): Promise<{ ok: true; branch: string } | { ok: false; reason: string }> {
  if (!workdir) return { ok: false, reason: 'workspace not configured' }
  let result: GitCommandResult
  try {
    result = await runGit(workdir, ['rev-parse', '--abbrev-ref', 'HEAD'], 15000, readOnlyGitEnv())
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  if (!result.ok) return { ok: false, reason: gitError(result) }
  return { ok: true, branch: result.stdout.trim() }
}

/** 分支是否存在（二层委派集成时探测子任务的集成分支） */
export async function branchExists(workdir: string, name: string): Promise<boolean> {
  if (!workdir || !name) return false
  // rev-parse --verify --quiet：存在 → 输出哈希；不存在 → 空输出
  return (await git(workdir, ['rev-parse', '--verify', '--quiet', name], 15000, readOnlyGitEnv())).trim() !== ''
}

/** 严格区分「本地分支不存在（exit 1）」与「Git 探测失败（exit 128/超时/异常）」，供启动基线门 fail-closed 裁决。 */
export async function probeBranchExists(
  workdir: string,
  name: string
): Promise<{ ok: true; exists: boolean } | { ok: false; reason: string }> {
  if (!workdir || !name) return { ok: false, reason: '缺少仓库路径或分支名' }
  const ref = name.startsWith('refs/') ? name : `refs/heads/${name}`
  const res = await runGit(workdir, ['show-ref', '--verify', '--quiet', ref], 15000, readOnlyGitEnv())
  if (res.ok) return { ok: true, exists: true }
  if (!res.timedOut && !res.aborted && res.code === 1) return { ok: true, exists: false }
  return { ok: false, reason: gitError(res) }
}

async function listLocalBranches(root: string): Promise<Set<string> | null> {
  const res = await runGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], 15000, readOnlyGitEnv())
  if (!res.ok) return null
  const branches = new Set<string>()
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed) branches.add(trimmed)
  }
  return branches
}

/** 解析 ref（分支名/sha）到完整 sha；不存在返回空串（续链二次集成的本轮起点基线用） */
export async function branchHead(workdir: string, ref: string): Promise<string> {
  if (!workdir || !ref) return ''
  return (await git(workdir, ['rev-parse', '--verify', '--quiet', ref], 15000, readOnlyGitEnv())).trim()
}

/** 判定 ancestorRef 是否已是 descendantRef 的祖先提交（已合过/零净新增分支跳过冗余合并） */
export async function isBranchAncestor(workdir: string, ancestorRef: string, descendantRef: string): Promise<boolean> {
  if (!workdir || !ancestorRef || !descendantRef) return false
  const result = await runGit(workdir, ['merge-base', '--is-ancestor', ancestorRef, descendantRef], 15000, readOnlyGitEnv())
  return result.ok && result.code === 0
}

export interface GitSnapshotResult {
  diff: string
  stat: string
  snapshot: TaskGitSnapshot
}

export interface WorktreePruneLease { release(): void }

/** Preserve live task worktrees and every repository with an in-flight Git reservation.
 *  `worktree` 传入了待清理目录的 owner metadata（pruneWorktrees 注入）：续链集成 worktree
 *  （task-<id>-integrated 检出集成分支）持有用户尚未 merge 的唯一集成结果，owner 任务还在
 *  看板上就不算遗留目录——只按 owner.integration.branch 认归属，不要求 task.workdir 仍指向
 *  它（放弃窗口/用户改绑工作目录都不构成丢弃集成分支的理由；删除任务仍走连带回收）。
 *  owner 任务在册且终态 cancelled 的 worktree 同样保留（现场原样留待人工排查/删任务统一回收）。 */
const isDismissedIntegration = (mode: string | undefined) => mode === 'dismissed'

/** 判定共享托管集成目录的后继持有者：既覆盖继承了同集成分支记录的后继，
 *  也覆盖前序手动合回失败转为 fallback_* 后仅继承托管 worktree 引用的 continuesFrom 后继。 */
function isSharedManagedTreeHolder(
  holder: Task,
  branch: string | undefined,
  wtPath: string | undefined
): boolean {
  if (!branch || isDismissedIntegration(holder.integration?.mode)) return false
  if (holder.integration?.branch === branch) return true
  return Boolean(
    holder.continuesFrom
    && holder.worktree?.branch === branch
    && (!wtPath || sameWorktreePath(holder.worktree.path, wtPath))
  )
}

export function shouldKeepTaskWorktree(
  tasks: readonly Task[],
  repoDir: string,
  ownerTaskId: string,
  worktree?: Pick<WorktreeInfo, 'path' | 'branch'>,
  options?: { maxIntegratedIdleMs?: number; now?: number }
): boolean {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const owner = tasks.find((task) => task.id === ownerTaskId)
  if (worktree?.branch && tasks.some(task => task.integration?.pendingBranches?.includes(worktree.branch)
    && task.integration.mode !== 'dismissed' && task.integration.mode !== 'merged_to_base')) return true
  let related = owner
  const seen = new Set<string>()
  while (related && !seen.has(related.id)) {
    seen.add(related.id)
    if (related.status === 'queued' || related.status === 'running' || related.gitOperation !== undefined) return true
    related = related.parentTaskId ? byId.get(related.parentTaskId) : undefined
  }
  // 阶段接力/转接后继可能沿用上一阶段的集成 worktree（磁盘 sidecar 仍记 ownerTaskId 为源任务）：
  // 收集同集成分支/同目录上的所有后继持有者，任一活跃或取消即保留，闲置时长按链上最近活跃时间算。
  const sharedIntegratedHolders = worktree
    ? tasks.filter((task) =>
        task.id !== ownerTaskId
        && (
          (!!task.integration?.branch && task.integration.branch === worktree.branch
            && (!!worktree.path && sameWorktreePath(task.worktree?.path || task.workdir, worktree.path)))
          || (!!task.continuesFrom && !!worktree.path && sameWorktreePath(task.worktree?.path || task.workdir, worktree.path))
        )
      )
    : []
  for (const holder of sharedIntegratedHolders) {
    if (holder.status === 'queued' || holder.status === 'running' || holder.gitOperation !== undefined || holder.status === 'cancelled') {
      return true
    }
  }
  // cancelled 终态的现场原样保留（目录与分支都留）：终态即落盘对 cancelled 是例外，
  // 清扫若连分支一起收走，「保留现场」就只活到下次重启——回收统一走删任务的显式路径
  //（tasks:delete → removeWorktree 连目录带分支），清扫不得代替它。
  if (owner?.status === 'cancelled') return true
  const integratedHolders = [
    ...(owner && worktree && owner.integration?.branch && owner.integration.branch === worktree.branch && !isDismissedIntegration(owner.integration?.mode) ? [owner] : []),
    ...sharedIntegratedHolders.filter((holder) => isSharedManagedTreeHolder(holder, worktree?.branch, worktree?.path))
  ]
  if (integratedHolders.length) {
    if (options?.maxIntegratedIdleMs === undefined) return true
    const idleBases = integratedHolders
      .map((holder) => holder.endedAt ?? holder.createdAt)
      .filter((ts): ts is number => Number.isFinite(ts))
    const idleBase = idleBases.length ? Math.max(...idleBases) : NaN
    const now = options.now ?? Date.now()
    return Number.isFinite(idleBase) ? now - idleBase < Math.max(0, options.maxIntegratedIdleMs) : true
  }
  if (!ownerTaskId.startsWith('.agentdeck-merge-')) return false
  const root = path.resolve(repoDir)
  return tasks.some((task) => (task.status === 'queued' || task.status === 'running' || task.gitOperation !== undefined) && [task.worktree?.repoDir, task.workdir].some((candidate) => {
    if (!candidate) return false
    const resolved = path.resolve(candidate)
    // 根目录等值按别名折叠判定：别名写法恰好等于根目录时 isWithin 会因 relative==='' 漏判，
    // 裸 === 又大小写敏感——merge 脚手架的在跑任务会被误放行给清扫（误拒保留）
    return sameWorktreePath(resolved, root) || isWithin(root, resolved)
  }))
}

function snapshotFailure(scope: TaskGitSnapshot['scope'], state: 'error' | 'unavailable', reason: string): GitSnapshotResult {
  return { diff: '', stat: '', snapshot: { scope, state, reason, capturedAt: Date.now() } }
}

function snapshotSuccess(scope: TaskGitSnapshot['scope'], diff: string, stat: string): GitSnapshotResult {
  return {
    diff: diff.slice(0, 200_000),
    stat: stat.slice(0, 10_000),
    snapshot: {
      scope, state: diff.trim() || stat.trim() ? 'available' : 'clean', capturedAt: Date.now(),
      truncated: diff.length > 200_000 || stat.length > 10_000
    }
  }
}

export async function snapshotGitAfter(workdir: string): Promise<GitSnapshotResult> {
  if (!workdir) return snapshotFailure('workspace', 'unavailable', '此任务未绑定工作目录。')
  // Let Git resolve worktrees, ceilings and filesystem boundaries itself.
  // Fix only this probe's diagnostic language; do not change the host locale.
  const probeEnv: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C', GIT_OPTIONAL_LOCKS: '0' }
  const repo = await runGit(workdir, ['rev-parse', '--is-inside-work-tree'], 15000, probeEnv)
  if (!repo.ok) {
    return repo.code === 128 && /^fatal: not a git repository \(or any\b/m.test(repo.stderr)
      ? snapshotFailure('workspace', 'unavailable', '工作目录不是 Git 仓库。')
      : snapshotFailure('workspace', 'error', gitError(repo))
  }
  if (repo.stdout.trim() !== 'true') return snapshotFailure('workspace', 'unavailable', '工作目录不是 Git 工作区。')
  const statusTimeout = await planGitOpTimeout(workdir, 'status')
  // Include both index and working-tree changes, including an unborn HEAD.
  const [diff, stat, stagedDiff, stagedStat, untracked] = await Promise.all([
    runGit(workdir, [...gitPerfArgs(), 'diff', '--no-ext-diff', '--no-textconv'], statusTimeout, probeEnv, true),
    runGit(workdir, [...gitPerfArgs(), 'diff', '--no-ext-diff', '--no-textconv', '--stat'], statusTimeout, probeEnv, true),
    runGit(workdir, [...gitPerfArgs(), 'diff', '--cached', '--no-ext-diff', '--no-textconv'], statusTimeout, probeEnv, true),
    runGit(workdir, [...gitPerfArgs(), 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--stat'], statusTimeout, probeEnv, true),
    runGit(workdir, ['ls-files', '--others', '--exclude-standard', '-z'], statusTimeout, probeEnv, true)
  ])
  const failed = [diff, stat, stagedDiff, stagedStat, untracked].find((result) => !result.ok)
  if (failed) return snapshotFailure('workspace', 'error', gitError(failed))
  const paths = untracked.stdout.split('\0').filter(Boolean)
  const untrackedBlock = paths.length ? '# 未跟踪文件:\n' + paths.map((file) => `+ ${JSON.stringify(file)}`).join('\n') : ''
  return snapshotSuccess('workspace',
    [diff.stdout.trim(), stagedDiff.stdout.trim(), untrackedBlock].filter(Boolean).join('\n'),
    [stat.stdout.trim(), stagedStat.stdout.trim(), paths.length ? `未跟踪: ${paths.length} 个文件` : ''].filter(Boolean).join('\n'))
}

// ---- 单文件未提交 diff（编辑详情：渲染层右侧只读代码分页） ----

/** 展示用 diff 文本上限（字符，256KB）：超出按行截断并置 truncated；± 行数仍按全量 numstat 统计。 */
export const FILE_DIFF_MAX_CHARS = 256 * 1024

const FILE_DIFF_TIMEOUT_MS = 15000
/** core.quotepath=false：中文文件名不转义成 \346\226\207 八进制串，渲染层直接可读。
 *  --no-ext-diff：用户全局配置的外部 diff 驱动（difftastic 等）不劫持输出。 */
const FILE_DIFF_PREFIX = ['-c', 'core.quotepath=false'] as const
const FILE_DIFF_OPTS = ['--no-ext-diff', '--unified=3'] as const

/** 统一失败形状：渲染层永远拿到完整字段，不必处理 reject。 */
export function fileDiffFailure(file: string, code: FileDiffErrorCode, error: string): FileDiffResult {
  return { ok: false, file, additions: 0, deletions: 0, diff: '', binary: false, truncated: false, code, error }
}

function fileDiffClean(file: string): FileDiffResult {
  return { ok: true, file, additions: 0, deletions: 0, diff: '', binary: false, truncated: false, note: 'clean' }
}

/** 仓库相对路径归一化：反斜杠转正斜杠；拒绝绝对路径/盘符/`..` 逃逸。
 *  IPC 边界已校验一次，这里再兜一层（本函数也被非 IPC 调用方复用）。 */
export function normalizeRepoFilePath(file: string): string | null {
  const raw = String(file ?? '').trim().replace(/\\/g, '/')
  if (!raw || raw.includes('\0')) return null
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null
  const segments: string[] = []
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') return null
    segments.push(segment)
  }
  return segments.length ? segments.join('/') : null
}

/** 解析 `--numstat`：`<+>\t<->\t<path>`；二进制行是 `-\t-`（行数不可数，只置 binary）。 */
function parseNumstat(stdout: string): { additions: number; deletions: number; binary: boolean; entries: number } {
  let additions = 0
  let deletions = 0
  let binary = false
  let entries = 0
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    entries++
    const [added, removed] = line.split('\t')
    if (added === '-' || removed === '-') { binary = true; continue }
    const plus = Number.parseInt(added ?? '', 10)
    const minus = Number.parseInt(removed ?? '', 10)
    if (Number.isInteger(plus)) additions += plus
    if (Number.isInteger(minus)) deletions += minus
  }
  return { additions, deletions, binary, entries }
}

function isBinaryDiff(text: string): boolean {
  return /(^|\n)Binary files /.test(text) || text.includes('GIT binary patch')
}

/** 多段 diff 按序拼接（未暂存在前、已暂存在后），每段补齐结尾换行。 */
function joinDiffSections(sections: string[]): string {
  return sections
    .filter((text) => text.trim() !== '')
    .map((text) => (text.endsWith('\n') ? text : `${text}\n`))
    .join('')
}

/** 超限按行截断（保留结尾换行，避免半行）。 */
function truncateDiff(text: string): { diff: string; truncated: boolean } {
  if (text.length <= FILE_DIFF_MAX_CHARS) return { diff: text, truncated: false }
  const head = text.slice(0, FILE_DIFF_MAX_CHARS)
  const boundary = head.lastIndexOf('\n')
  return { diff: boundary >= 0 ? head.slice(0, boundary + 1) : head, truncated: true }
}

/** 单文件未提交改动的统一 diff（git 权威，只读，不改索引）。
 *  - 未暂存段 `git diff --unified=3 -- <file>`：索引 → 工作区
 *  - 已暂存段 `git diff --cached --unified=3 -- <file>`：HEAD → 索引
 *  两段按序拼接（未跟踪新文件改走 `--no-index`，git 退出码 1 = 有差异，属正常）。
 *  失败一律返回 fileDiffFailure（带 code），不抛异常。 */
export async function fileDiff(workdir: string, file: string): Promise<FileDiffResult> {
  const relative = normalizeRepoFilePath(file)
  if (!relative) return fileDiffFailure(String(file ?? ''), 'bad-request', '文件路径必须是仓库相对路径')
  if (!workdir) return fileDiffFailure(relative, 'no-workdir', '任务没有绑定工作目录')
  let stat: fs.Stats | null = null
  try { stat = fs.statSync(workdir) } catch { stat = null }
  if (!stat?.isDirectory()) return fileDiffFailure(relative, 'no-workdir', `工作目录不存在或不是目录: ${workdir}`)
  if (!(await isGitRepo(workdir))) return fileDiffFailure(relative, 'not-a-repo', '工作目录不是 Git 仓库')

  const tracked = (await runGit(workdir, ['ls-files', '--error-unmatch', '--', relative], FILE_DIFF_TIMEOUT_MS)).ok
  if (!tracked) {
    let exists = false
    try { exists = fs.statSync(path.resolve(workdir, relative)).isFile() } catch { exists = false }
    if (!exists) return fileDiffFailure(relative, 'file-missing', `文件不存在: ${relative}`)
    // 未跟踪新文件不在 `git diff` 视野内：用 --no-index 对 /dev/null 生成「新增整文件」diff
    // （注意用相对路径，否则 git 会把绝对路径写进 +++ 头）
    const [text, numstat] = await Promise.all([
      runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', '--no-index', ...FILE_DIFF_OPTS, '--', '/dev/null', relative], FILE_DIFF_TIMEOUT_MS),
      runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', '--no-index', '--numstat', '--', '/dev/null', relative], FILE_DIFF_TIMEOUT_MS)
    ])
    const failed = [text, numstat].find((result) => !result.ok && result.code !== 1)
    if (failed) return fileDiffFailure(relative, 'git-failed', gitError(failed))
    const counts = parseNumstat(numstat.stdout)
    const binary = counts.binary || isBinaryDiff(text.stdout)
    const { diff, truncated } = truncateDiff(binary ? '' : joinDiffSections([text.stdout]))
    return { ok: true, file: relative, additions: counts.additions, deletions: counts.deletions, diff, binary, truncated }
  }

  const [unstaged, staged, unstagedStat, stagedStat] = await Promise.all([
    runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', ...FILE_DIFF_OPTS, '--', relative], FILE_DIFF_TIMEOUT_MS),
    runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', '--cached', ...FILE_DIFF_OPTS, '--', relative], FILE_DIFF_TIMEOUT_MS),
    // numstat 与 diff 分开取：截断只影响展示文本，± 行数始终是全量真值
    runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', '--numstat', '--', relative], FILE_DIFF_TIMEOUT_MS),
    runGit(workdir, [...FILE_DIFF_PREFIX, 'diff', '--cached', '--numstat', '--', relative], FILE_DIFF_TIMEOUT_MS)
  ])
  const failed = [unstaged, staged, unstagedStat, stagedStat].find((result) => !result.ok)
  if (failed) return fileDiffFailure(relative, 'git-failed', gitError(failed))
  const unstagedCounts = parseNumstat(unstagedStat.stdout)
  const stagedCounts = parseNumstat(stagedStat.stdout)
  // 文件存在但没有未提交改动：交渲染层回退事件里的 +/- 参数快照
  if (unstagedCounts.entries + stagedCounts.entries === 0) return fileDiffClean(relative)
  const binary = unstagedCounts.binary || stagedCounts.binary || isBinaryDiff(unstaged.stdout) || isBinaryDiff(staged.stdout)
  const { diff, truncated } = truncateDiff(binary ? '' : joinDiffSections([unstaged.stdout, staged.stdout]))
  return {
    ok: true,
    file: relative,
    additions: unstagedCounts.additions + stagedCounts.additions,
    deletions: unstagedCounts.deletions + stagedCounts.deletions,
    diff,
    binary,
    truncated
  }
}

// ---- Squad worktree 支持 ----

function gitFail(workdir: string, args: string[]): Promise<{ ok: false; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-C', workdir, ...args], { timeout: 30000, windowsHide: true }, (err, _out, stderr) => {
      resolve({ ok: false as const, stderr: (stderr || String(err)).slice(0, 500) })
    })
  })
}

/** 当前分支名；detached 时返回空 */
export async function currentBranch(workdir: string): Promise<string> {
  const result = await probeCurrentBranch(workdir)
  return result.ok ? result.branch : ''
}

function commonGitDir(repoDir: string, gcd?: string) {
  return gcd ? path.resolve(repoDir, gcd) : path.join(repoDir, '.git')
}

async function repositoryRoot(repoDir: string): Promise<string | null> {
  if (!(await isGitRepo(repoDir))) return null
  const gcd = (await git(repoDir, ['rev-parse', '--git-common-dir'])).trim()
  return path.dirname(commonGitDir(repoDir, gcd))
}

type WorktreeAvailabilityResult = { available: boolean; repoDir?: string; reason?: string }
const WORKTREE_AVAILABILITY_TTL_MS = 5_000
const WORKTREE_AVAILABILITY_MAX_ENTRIES = 64
const worktreeAvailabilityCache = new Map<string, { value: WorktreeAvailabilityResult; at: number }>()
const worktreeAvailabilityInFlight = new Map<string, Promise<WorktreeAvailabilityResult>>()

/** Capability probe used by callers that need an explicit non-Git downgrade. */
export async function worktreeAvailability(workdir: string): Promise<WorktreeAvailabilityResult> {
  if (!workdir) return { available: false, reason: 'No workspace configured; using the shared process workspace' }
  const key = worktreePathKey(workdir)
  const now = Date.now()
  const hit = worktreeAvailabilityCache.get(key)
  if (hit && now - hit.at < WORKTREE_AVAILABILITY_TTL_MS) {
    return hit.value
  }
  const existingFlight = worktreeAvailabilityInFlight.get(key)
  if (existingFlight) return existingFlight
  const promise = (async (): Promise<WorktreeAvailabilityResult> => {
    const probe = await probeGitRepository(workdir)
    if (probe.status === 'error') {
      return { available: false, reason: `Could not verify Git workspace isolation; refusing shared-workspace dispatch: ${probe.reason}` }
    }
    if (probe.status === 'not-repo') return { available: false, reason: 'Workspace is not a Git worktree; using the shared workspace' }
    const common = await runGit(workdir, ['rev-parse', '--git-common-dir'])
    if (!common.ok || !common.stdout.trim()) {
      return { available: false, reason: `Could not resolve Git workspace root; refusing shared-workspace dispatch: ${gitError(common)}` }
    }
    const result: WorktreeAvailabilityResult = { available: true, repoDir: path.dirname(commonGitDir(workdir, common.stdout.trim())) }
    if (worktreeAvailabilityCache.size >= WORKTREE_AVAILABILITY_MAX_ENTRIES) {
      const oldest = worktreeAvailabilityCache.keys().next().value
      if (oldest !== undefined) worktreeAvailabilityCache.delete(oldest)
    }
    worktreeAvailabilityCache.set(key, { value: result, at: Date.now() })
    return result
  })().finally(() => {
    worktreeAvailabilityInFlight.delete(key)
  })
  worktreeAvailabilityInFlight.set(key, promise)
  return promise
}

function managedRoot(repoDir: string) {
  return path.join(repoDir, '.agentdeck-worktrees')
}

function metadataRoot(repoDir: string) {
  return path.join(managedRoot(repoDir), WORKTREE_METADATA_DIR)
}

function metadataFile(repoDir: string, name: string) {
  return path.join(metadataRoot(repoDir), `${name}.json`)
}

function isWithin(root: string, target: string) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function validWorktreeName(name: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && name !== WORKTREE_METADATA_DIR
}

interface RegisteredWorktree {
  path: string
  registrationPath: string
  head?: string
  branch?: string
  locked?: boolean
  lockedReason?: string
  lockedMtimeMs?: number
}

function listManagedWorktreeRegistrations(repoDir: string, gitDir: string): Map<string, RegisteredWorktree> {
  const result = new Map<string, RegisteredWorktree>()
  const registrationsDir = path.join(gitDir, 'worktrees')
  let entries: fs.Dirent[] = []
  try { entries = fs.readdirSync(registrationsDir, { withFileTypes: true }) } catch { return result }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const registrationPath = path.join(registrationsDir, entry.name)
    try {
      const gitFile = path.resolve(registrationPath, fs.readFileSync(path.join(registrationPath, 'gitdir'), 'utf8').trim())
      if (path.basename(gitFile).toLowerCase() !== '.git') continue
      const worktreePath = path.dirname(gitFile)
      if (!isWithin(managedRoot(repoDir), worktreePath)) continue
      let head: string | undefined
      try { head = fs.readFileSync(path.join(registrationPath, 'HEAD'), 'utf8').trim() } catch {}
      const branch = head ? /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] : undefined
      let locked = false
      let lockedReason: string | undefined
      let lockedMtimeMs: number | undefined
      const lockedFile = path.join(registrationPath, 'locked')
      try {
        const lstat = fs.statSync(lockedFile)
        locked = true
        lockedMtimeMs = lstat.mtimeMs
        lockedReason = fs.readFileSync(lockedFile, 'utf8').trim()
      } catch {}
      result.set(path.basename(worktreePath), {
        path: worktreePath,
        registrationPath,
        ...(head !== undefined ? { head } : {}),
        ...(branch ? { branch } : {}),
        ...(locked ? { locked: true, lockedReason, lockedMtimeMs } : {})
      })
    } catch {}
  }
  return result
}

/** 按 worktree 路径查 Git 注册表：键名匹配与路径键同一套别名折叠（win32），
 *  别名写法的树名段在注册表按字面量键查不到会让世代核验误判「注册不在案」。
 *  登记查找前置规范化：basename 先吃原始串会把 `..`/`.` 段别名写法算成「..」之类
 *  的伪树名（注册表按伪树名查不到登记，世代核验误判「注册不在案」，别名路径走不到
 *  detach 守卫，「no longer detached」拒收落空）——先按路径键同款 resolve 折叠别名
 *  再取树名，别名写法与标准路径同因走到同一条拒收路径。 */
function registeredWorktreeForPath(registrations: Map<string, RegisteredWorktree>, wtPath: string): RegisteredWorktree | undefined {
  const name = path.basename(path.resolve(wtPath))
  if (process.platform !== 'win32') return registrations.get(name)
  const folded = name.toLowerCase()
  for (const [key, value] of registrations) if (key.toLowerCase() === folded) return value
  return undefined
}

function writeMetadata(metadata: WorktreeInfo) {
  const file = metadataFile(metadata.repoDir, path.basename(metadata.path))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(metadata, null, 2))
  fs.renameSync(tmp, file)
}

function removeMetadata(repoDir: string, name: string) {
  try { fs.rmSync(metadataFile(repoDir, name), { force: true }) } catch {}
}

function readMetadataFile(file: string): WorktreeInfo | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<WorktreeInfo>
    if (typeof value.ownerTaskId !== 'string' || typeof value.repoDir !== 'string' || typeof value.path !== 'string'
      || typeof value.branch !== 'string' || typeof value.baseSha !== 'string' || typeof value.createdAt !== 'number'
      || !['active', 'removed', 'retained', 'failed', 'pooled'].includes(value.cleanupStatus ?? '')) return null
    return value as WorktreeInfo
  } catch {
    return null
  }
}

/** 枚举 `.metadata/*.json` 的原始文件名（不校验 JSON 内容）：损坏/错位的陈旧侧车也要能被清扫/巡检看见。 */
function listMetadataFileNames(repoDir: string): string[] {
  const root = metadataRoot(repoDir)
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name.slice(0, -'.json'.length))
      .filter((name) => name.length > 0)
  } catch {
    return []
  }
}

export function listWorktreeMetadata(repoDir: string): WorktreeInfo[] {
  const root = metadataRoot(repoDir)
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => readMetadataFile(path.join(root, entry.name)))
      .filter((item): item is WorktreeInfo => !!item)
  } catch {
    return []
  }
}

function updateMetadata(metadata: WorktreeInfo, patch: Partial<WorktreeInfo>) {
  const next = { ...metadata, ...patch }
  writeMetadata(next)
  return next
}

const WORKTREE_GENERATION_FILE = 'agentdeck-generation'

/** 路径键统一规范化：与 sameWorktreePath 同一套等价判定（resolve + Windows 大小写折叠）。
 *  锁键/池键/池成员检查必须与路径等价判定同源——否则同一棵树按大小写/盘符别名两种
 *  写法会拿到两把锁、两份池登记，互斥失效、池成员检查漏命中（fix：路径键专项）。
 *  导出给 store/delegate/runner/ipc 等模块复用：路径键与等价判定全库只此一份实现。 */
export function worktreePathKey(candidate: string): string {
  const resolved = path.resolve(candidate)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Windows 路径别名（大小写/盘符拼写差异）下的同一路径等价判定；POSIX 退化为字面量相等。 */
export function sameWorktreePath(left: string, right: string): boolean {
  return worktreePathKey(left) === worktreePathKey(right)
}

/** 路径集合按 worktreePathKey 折叠去重：同一目录的别名写法只留一个元素，且保留首个
 *  解析写法供真实文件系统调用（POSIX 上退化为 resolve 去重，行为不变）。启动/手动
 *  清扫的仓库集合等遍历入口共用：否则同一仓库的别名写法会重复清扫、并发重扫同一现场。 */
export function uniquePathsByKey(dirs: Iterable<string | undefined | null>): string[] {
  const unique = new Map<string, string>()
  for (const dir of dirs) {
    if (!dir) continue
    const resolved = path.resolve(dir)
    const key = worktreePathKey(resolved)
    if (!unique.has(key)) unique.set(key, resolved)
  }
  return [...unique.values()]
}

/** 托管 merge 脚手架的树名标记：临时合并目录 `.agentdeck-merge-*` 与其 detach 变体
 *  `.agentdeck-merge-detach-*`。树名标记判断按平台路径语义识别——win32 目录名大小写
 *  不敏感，同一棵脚手架以别名写法（大小写差异）报进核验/清扫时，字面量 startsWith
 *  判不中：detach 守卫（重挂分支的树必须拒绝回收）与 crashLeftover 强制回收豁免会
 *  全部落空。非 win32 目录名大小写敏感，别名写法即另一棵树，维持精确比较。 */
const MERGE_SCAFFOLD_MARKER = '.agentdeck-merge-'
const MERGE_DETACH_SCAFFOLD_MARKER = '.agentdeck-merge-detach-'

function hasMergeScaffoldMarker(treeName: string, marker: typeof MERGE_SCAFFOLD_MARKER | typeof MERGE_DETACH_SCAFFOLD_MARKER): boolean {
  return process.platform === 'win32' ? treeName.toLowerCase().startsWith(marker) : treeName.startsWith(marker)
}

function worktreeAdminDir(wtPath: string, commonDir: string): string | null {
  const worktreesDir = path.join(commonDir, 'worktrees')
  try {
    const pointer = fs.readFileSync(path.join(wtPath, '.git'), 'utf8')
    const match = /^gitdir:\s*(.+?)\s*$/im.exec(pointer)
    if (match) {
      const adminDir = path.resolve(wtPath, match[1])
      if (isWithin(worktreesDir, adminDir)) return adminDir
    }
  } catch {}
  try {
    for (const entry of fs.readdirSync(worktreesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const adminDir = path.join(worktreesDir, entry.name)
      const registeredGitFile = path.resolve(adminDir, fs.readFileSync(path.join(adminDir, 'gitdir'), 'utf8').trim())
      if (sameWorktreePath(registeredGitFile, path.join(wtPath, '.git'))) return adminDir
    }
  } catch {}
  return null
}

function readWorktreeGeneration(wtPath: string, commonDir: string): string | null {
  const adminDir = worktreeAdminDir(wtPath, commonDir)
  if (!adminDir) return null
  try { return fs.readFileSync(path.join(adminDir, WORKTREE_GENERATION_FILE), 'utf8').trim() || null }
  catch { return null }
}

type WriteWorktreeGenerationResult =
  | { ok: true; generationId: string; adminDir: string }
  | { ok: false; code: 'no-admin-dir' | 'already-exists' | 'io-error'; reason: string }

function writeWorktreeGenerationDetailed(wtPath: string, commonDir: string): WriteWorktreeGenerationResult {
  const adminDir = worktreeAdminDir(wtPath, commonDir)
  if (!adminDir) {
    return { ok: false, code: 'no-admin-dir', reason: '无法解析 worktree Git 注册目录' }
  }
  const generationId = randomUUID()
  try {
    fs.writeFileSync(path.join(adminDir, WORKTREE_GENERATION_FILE), `${generationId}\n`, { flag: 'wx' })
    return { ok: true, generationId, adminDir }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EEXIST') {
      return { ok: false, code: 'already-exists', reason: 'worktree Git 注册已存在不同代际标记（现场可能已被替换）' }
    }
    return { ok: false, code: 'io-error', reason: `代际标记写入失败：${err instanceof Error ? err.message : String(err)}` }
  }
}

function writeWorktreeGeneration(wtPath: string, commonDir: string): string | null {
  const res = writeWorktreeGenerationDetailed(wtPath, commonDir)
  return res.ok ? res.generationId : null
}

async function verifyWorktreeGeneration(
  repoDir: string,
  wtPath: string,
  generationId: string,
  expectedBranch?: string
): Promise<string | null> {
  // 入口前置规范化：`..`/`.` 段别名写法不先 resolve，.git 指针会指去错误层级、树名
  // 标记判定（detach 守卫）会拿到伪树名——先折叠成规范写法，登记查找/守卫/指针核验
  // 全吃同一份（与 registeredWorktreeForPath 的自规范化互为两道防线）
  wtPath = path.resolve(wtPath)
  const common = await runGit(repoDir, ['rev-parse', '--git-common-dir'])
  if (!common.ok || !common.stdout.trim()) return 'Git worktree registration could not be verified'
  const commonDir = commonGitDir(repoDir, common.stdout.trim())
  const registrations = listManagedWorktreeRegistrations(repoDir, commonDir)
  const registration = registeredWorktreeForPath(registrations, wtPath)
  if (!registration || !sameWorktreePath(registration.path, wtPath)) return 'current Git worktree registration could not be found'
  let pointer: string
  try {
    const gitFile = path.join(wtPath, '.git')
    if (!fs.lstatSync(gitFile).isFile()) return 'current worktree .git pointer is missing or invalid'
    pointer = fs.readFileSync(gitFile, 'utf8')
  } catch {
    return 'current worktree .git pointer is missing or invalid'
  }
  const match = /^gitdir:\s*(.+?)\s*$/im.exec(pointer)
  if (!match) return 'current worktree .git pointer is missing or invalid'
  const adminDir = path.resolve(wtPath, match[1])
  if (!isWithin(path.join(commonDir, 'worktrees'), adminDir)) return 'current worktree .git pointer is outside its common-dir'
  if (!fs.existsSync(adminDir)) return 'current Git worktree registration metadata could not be verified'
  if (!sameWorktreePath(adminDir, registration.registrationPath)) return 'current Git worktree registration metadata does not match its common-dir entry'
  const detachedHead = !!registration.head && /^[0-9a-f]{40,64}$/i.test(registration.head)
  const attachedHead = !!registration.head && /^ref: refs\/heads\/.+/.test(registration.head) && !!registration.branch
  if (!detachedHead && !attachedHead) return 'current Git worktree registration is incomplete (missing HEAD)'
  if (attachedHead && !(await branchExists(repoDir, registration.branch!))) return 'current Git worktree registration is incomplete (missing HEAD target)'
  // 树名取自解析后的真实路径：同树别名写法（`x\..` 片段等）折叠到同一目录名后再判
  // 标记——basename 吃原始写法时，别名拼写的 detach 守卫会落空，重挂的脚手架被连
  // 目录强删；win32 大小写折叠仍由 hasMergeScaffoldMarker 按平台语义处理
  if (hasMergeScaffoldMarker(path.basename(path.resolve(wtPath)), MERGE_DETACH_SCAFFOLD_MARKER)) {
    if (!detachedHead) return 'detached merge worktree is no longer detached'
  } else if (expectedBranch && registration.branch !== expectedBranch) {
    return 'current Git worktree branch does not match its metadata'
  }
  let actualGenerationId: string
  try { actualGenerationId = fs.readFileSync(path.join(adminDir, WORKTREE_GENERATION_FILE), 'utf8').trim() }
  catch { return 'current Git worktree generation marker is missing' }
  if (!actualGenerationId) return 'current Git worktree generation marker is missing'
  if (actualGenerationId !== generationId) return 'current Git worktree belongs to a different generation'
  return null
}

/** Git 注册在案判定（与 verifyWorktreeGeneration 同一折叠查找语义）：缺目录补清的
 *  证据门槛用——注册已被 prune 移除的旧记录视为不可核验。 */
async function managedWorktreeRegistrationPresent(repoDir: string, wtDir: string): Promise<boolean> {
  const common = await runGit(repoDir, ['rev-parse', '--git-common-dir'])
  if (!common.ok || !common.stdout.trim()) return false
  const commonDir = commonGitDir(repoDir, common.stdout.trim())
  const registrations = listManagedWorktreeRegistrations(repoDir, commonDir)
  return !!registeredWorktreeForPath(registrations, path.resolve(wtDir))
}

async function registerWorktreeGeneration(repoDir: string, wtPath: string): Promise<string | null> {  const common = await runGit(repoDir, ['rev-parse', '--git-common-dir'])
  if (!common.ok || !common.stdout.trim()) return null
  return writeWorktreeGeneration(wtPath, commonGitDir(repoDir, common.stdout.trim()))
}

async function currentWorktreeGeneration(repoDir: string, wtPath: string): Promise<string | null> {
  const common = await runGit(repoDir, ['rev-parse', '--git-common-dir'])
  if (!common.ok || !common.stdout.trim()) return null
  return readWorktreeGeneration(wtPath, commonGitDir(repoDir, common.stdout.trim()))
}

// ---- worktree add 超时自适应（规模档位） ----

/** worktree add 超时自适应：完整 checkout 耗时随仓库文件数与总字节体量共同放大——那台
 *  10.4 万文件 / 88.4 GiB Unity 仓（7300+ 大纹理）在 NVMe SLC 缓存耗尽后持续写入仅 ~3.5-4.5 GiB/min，
 *  单看文件数的 960s（16 分钟）档位仍会在 87% 进度处击穿成 locked=initializing 残尸。
 *  文件数维度：60s 基线 + 每 1 万文件 +90s；体量维度：60s 基线 + 每 1 GiB +20s（取两者较大值），
 *  基础档位上限封顶 30 分钟；配合进度活性看门狗（有单调 `Updating files:` 推进时可平滑续期至 60 分钟，
 *  无进展停滞 3 分钟才击杀），createWorktree 与集成/合并链路的建树共用；其他 git 调用不动。 */
export const WORKTREE_ADD_BASE_TIMEOUT_MS = 60_000
export const WORKTREE_ADD_TIMEOUT_PER_10K_FILES_MS = 90_000
export const WORKTREE_ADD_TIMEOUT_PER_GIB_MS = 20_000
export const WORKTREE_ADD_MAX_TIMEOUT_MS = 30 * 60_000
/** 检出进度活性看门狗：超过基础超时后连续无单调进度推进的停滞判定窗口（3 分钟） */
export const WORKTREE_ADD_PROGRESS_STALL_MS = 180_000
/** 检出进度活性看门狗：有持续单调进展时允许延长的绝对硬封顶（60 分钟） */
export const WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS = 60 * 60_000
/** 每仓库文件计数缓存 TTL：派单重试/连续派单不重复 ls-files 数一遍 */
export const WORKTREE_FILE_COUNT_TTL_MS = 10 * 60_000

export function worktreeAddTimeoutFor(fileCount: number, totalBytes = 0): number {
  // 每**满** 1 万文件加一档（floor）：几十个文件的小仓不吃 90s 额外加档，维持基线
  const fileTiers = Math.floor(Math.max(0, fileCount) / 10_000)
  const byFiles = WORKTREE_ADD_BASE_TIMEOUT_MS + fileTiers * WORKTREE_ADD_TIMEOUT_PER_10K_FILES_MS
  const gibTiers = Math.floor(Math.max(0, totalBytes) / (1024 * 1024 * 1024))
  const byBytes = gibTiers > 0
    ? WORKTREE_ADD_BASE_TIMEOUT_MS + gibTiers * WORKTREE_ADD_TIMEOUT_PER_GIB_MS
    : WORKTREE_ADD_BASE_TIMEOUT_MS
  return Math.min(Math.max(byFiles, byBytes), WORKTREE_ADD_MAX_TIMEOUT_MS)
}

function checkoutProgressWatch(
  baseTimeoutMs: number,
  enabled: boolean,
  onProgress?: (progress: GitCheckoutProgress) => void,
  extra?: { monitor?: WorktreeBuildMonitorContext; controller?: WorktreeBuildController; phaseLabel?: string }
): GitProgressWatchOptions | undefined {
  if (!enabled && !extra?.controller && !extra?.monitor) return undefined
  return {
    maxTimeoutMs: Math.max(baseTimeoutMs, WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS),
    stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
    ...(onProgress ? { onProgress } : {}),
    ...(!enabled ? { fixedTimeout: true } : {}),
    ...(extra?.monitor ? { monitor: extra.monitor } : {}),
    ...(extra?.controller ? { controller: extra.controller } : {}),
    ...(extra?.phaseLabel ? { phaseLabel: extra.phaseLabel } : {})
  }
}

// ---- worktree 检出并行化（大仓建树提速） ----

/** 检出并行 worker 配置（git checkout.workers）：worktree add 内部检出、池化复用的
 *  switch/reset 差异重写同走 unpack_trees 并行通道，海量小文件仓（Unity 8 万文件）收益
 *  最明显。默认按 CPU 取保守档（≥2 才启用：8 核→2、16 核→4，封顶 4），机械盘/网络盘
 *  可能负优化——AGENTDECK_CHECKOUT_WORKERS=<n> 显式覆盖（≤1 或非法值 = 关闭，回退 git
 *  顺序检出）。超时树杀不受影响：checkout--worker 是 git 子进程，taskkill /T 按树可达。 */
export const WORKTREE_CHECKOUT_WORKERS_ENV = 'AGENTDECK_CHECKOUT_WORKERS'

export function checkoutWorkersArgs(cpus = os.cpus().length, env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[WORKTREE_CHECKOUT_WORKERS_ENV]
  const workers = raw === undefined ? Math.min(4, Math.floor(cpus / 4)) : Number.parseInt(raw, 10)
  return Number.isFinite(workers) && workers > 1 ? ['-c', `checkout.workers=${workers}`] : []
}

export interface LargeRepoHint {
  repoDir: string
  fileCount: number
  /** HEAD 追踪文件总字节数（ls-tree -r -l 估算；无法获取或空提交时省略） */
  totalBytes?: number
  topDirs: Array<{ dir: string; files: number; bytes?: number }>
}

export function gitOpTimeoutFor(fileCount: number, kind: 'status' | 'merge' | 'remove', totalBytes = 0): number {
  const tiers = Math.floor(Math.max(0, fileCount) / 10_000)
  const gibTiers = Math.floor(Math.max(0, totalBytes) / (1024 * 1024 * 1024))
  if (kind === 'status') return Math.min(30_000 + tiers * 15_000, 5 * 60_000)
  if (kind === 'merge') {
    const byFiles = 60_000 + tiers * 30_000
    const byBytes = gibTiers > 0 ? 60_000 + gibTiers * 5_000 : 60_000
    return Math.min(Math.max(byFiles, byBytes), gibTiers > 0 ? 15 * 60_000 : 10 * 60_000)
  }
  const byFiles = 60_000 + tiers * 45_000
  const byBytes = gibTiers > 0 ? 60_000 + gibTiers * 10_000 : 60_000
  return Math.min(Math.max(byFiles, byBytes), gibTiers > 0 ? 20 * 60_000 : 15 * 60_000)
}

function isLargeRepoScale(fileCount: number, totalBytes = 0): boolean {
  return fileCount >= WORKTREE_LARGE_REPO_FILE_THRESHOLD || totalBytes >= WORKTREE_LARGE_REPO_BYTES_THRESHOLD
}

interface WorktreeScaleCacheEntry {
  count: number
  totalBytes?: number
  at: number
  topDirs?: Array<{ dir: string; files: number; bytes?: number }>
}

const worktreeFileCountCache = new Map<string, WorktreeScaleCacheEntry>()
const worktreeFileCountInFlight = new Map<string, Promise<{ count: number; totalBytes?: number; topDirs: Array<{ dir: string; files: number; bytes?: number }> } | null>>()

/** 测试/故障排查出口：清空每仓计数缓存 */
export function clearWorktreeFileCountCache(): void {
  worktreeFileCountCache.clear()
  worktreeFileCountInFlight.clear()
}

function parseLsTreeSizes(lsTreeStdout: string): { totalBytes: number; prefixBytes: Map<string, number> } {
  let totalBytes = 0
  const prefixBytes = new Map<string, number>()
  if (!lsTreeStdout) return { totalBytes, prefixBytes }
  for (const entry of lsTreeStdout.split('\0')) {
    if (!entry) continue
    const tab = entry.indexOf('\t')
    if (tab < 0) continue
    const space = entry.lastIndexOf(' ', tab - 1)
    if (space < 0) continue
    const size = Number.parseInt(entry.slice(space + 1, tab), 10)
    if (!Number.isFinite(size) || size <= 0) continue
    totalBytes += size
    const rel = entry.slice(tab + 1)
    const parts = rel.split('/')
    if (parts.length < 2) continue
    let prefix = ''
    const maxDepth = Math.min(3, parts.length - 1)
    for (let depth = 0; depth < maxDepth; depth++) {
      prefix = prefix ? `${prefix}/${parts[depth]}` : parts[depth]
      prefixBytes.set(prefix, (prefixBytes.get(prefix) ?? 0) + size)
    }
  }
  return { totalBytes, prefixBytes }
}

function computeTopDirsFromTracked(
  trackedStdout: string,
  totalTracked: number,
  prefixBytes?: Map<string, number>
): Array<{ dir: string; files: number; bytes?: number }> {
  if (!totalTracked) return []
  const prefixCounts = new Map<string, number>()
  const childrenByParent = new Map<string, Set<string>>()
  for (const rel of trackedStdout.split('\0')) {
    if (!rel) continue
    const parts = rel.split('/')
    if (parts.length < 2) continue
    let prefix = ''
    const maxDepth = Math.min(3, parts.length - 1)
    for (let depth = 0; depth < maxDepth; depth++) {
      const next = prefix ? `${prefix}/${parts[depth]}` : parts[depth]
      prefixCounts.set(next, (prefixCounts.get(next) ?? 0) + 1)
      let children = childrenByParent.get(prefix)
      if (!children) {
        children = new Set<string>()
        childrenByParent.set(prefix, children)
      }
      children.add(next)
      prefix = next
    }
  }
  const drillThreshold = Math.max(2_000, Math.floor(totalTracked * 0.35))
  const collected: Array<{ dir: string; files: number; bytes?: number }> = []
  const visit = (parent: string, depth: number) => {
    const children = childrenByParent.get(parent)
    if (!children) return
    for (const child of children) {
      const files = prefixCounts.get(child) ?? 0
      const grandChildren = childrenByParent.get(child)
      if (depth < 3 && files >= drillThreshold && grandChildren && grandChildren.size > 1) {
        visit(child, depth + 1)
      } else {
        const bytes = prefixBytes?.get(child)
        collected.push({ dir: child, files, ...(bytes && bytes > 0 ? { bytes } : {}) })
      }
    }
  }
  visit('', 1)
  return collected.sort((a, b) => b.files - a.files || (b.bytes ?? 0) - (a.bytes ?? 0)).slice(0, 8)
}

async function estimateWorktreeFileCountDetailed(
  workdir: string
): Promise<{ count: number; totalBytes?: number; topDirs: Array<{ dir: string; files: number; bytes?: number }> } | null> {
  const root = (await repositoryRoot(workdir)) ?? workdir
  const key = worktreePathKey(root)
  const inflight = worktreeFileCountInFlight.get(key)
  if (inflight) return inflight
  const promise = (async () => {
    const roEnv = readOnlyGitEnv()
    const [tracked, untracked, treeSizes] = await Promise.all([
      runGitWithLockRetry(root, ['ls-files', '-z'], 30_000, roEnv, true),
      runGitWithLockRetry(root, ['ls-files', '--others', '--exclude-standard', '-z'], 30_000, roEnv, true),
      runGitWithLockRetry(root, ['ls-tree', '-r', '-l', '-z', 'HEAD'], 30_000, roEnv, true)
    ])
    if (!tracked.ok) return null
    const trackedCount = tracked.stdout.split('\0').filter(Boolean).length
    const untrackedCount = untracked.ok ? untracked.stdout.split('\0').filter(Boolean).length : 0
    const parsedSizes = treeSizes.ok ? parseLsTreeSizes(treeSizes.stdout) : undefined
    return {
      count: trackedCount + untrackedCount,
      ...(parsedSizes && parsedSizes.totalBytes > 0 ? { totalBytes: parsedSizes.totalBytes } : {}),
      topDirs: computeTopDirsFromTracked(tracked.stdout, trackedCount, parsedSizes?.prefixBytes)
    }
  })().finally(() => {
    worktreeFileCountInFlight.delete(key)
  })
  worktreeFileCountInFlight.set(key, promise)
  return promise
}

/** 建树体量估计：ls-files 计数（已跟踪 + 可回放未跟踪，即 ignore 掉的依赖目录不计）。
 *  调用目录先经 repositoryRoot() 归一到仓库根：领队 workdir 可能指在仓库子目录上，
 *  ls-files 从子目录数只见子目录文件 → 低估 → 60s 基线撞大仓超时（子目录调用与根调用
 *  必须同值）。走树杀通道：execFile 默认 1MB maxBuffer 装不下大仓全量 ls-files 输出。
 *  计数全失败返回 null（调用方回落 60s 基线，不缓存失败值）；仅未跟踪盘点失败按已跟踪计。 */
export async function estimateWorktreeFileCount(workdir: string): Promise<number | null> {
  const detailed = await estimateWorktreeFileCountDetailed(workdir)
  return detailed ? detailed.count : null
}

/** 解析 worktree add 超时：TTL 内吃缓存，否则计数并缓存（注入的估计器同样走缓存，供 smoke 断言）。
 *  计数起点与缓存键都先归一到仓库根：否则子目录调用的低值会以根为键缓存 10 分钟，
 *  重派继续撞超时——归一后子目录调用与根调用同键同值。缓存键再走 worktreePathKey
 *  折叠别名：同一仓库按别名写法调用必须命中同一份缓存，绝不重复计数。 */
async function planWorktreeAddTimeout(
  repoRoot: string,
  countFrom: string,
  injected?: (repoRoot: string) => Promise<number>
): Promise<{ timeoutMs: number; fileCount?: number; totalBytes?: number }> {
  const root = (await repositoryRoot(countFrom || repoRoot)) ?? path.resolve(repoRoot)
  const key = worktreePathKey(root)
  const now = Date.now()
  const hit = worktreeFileCountCache.get(key)
  if (hit && now - hit.at < WORKTREE_FILE_COUNT_TTL_MS) {
    return {
      timeoutMs: worktreeAddTimeoutFor(hit.count, hit.totalBytes),
      fileCount: hit.count,
      ...(hit.totalBytes !== undefined ? { totalBytes: hit.totalBytes } : {})
    }
  }
  if (injected) {
    const count = await injected(path.resolve(root))
    if (count === null) return { timeoutMs: worktreeAddTimeoutFor(0) }
    worktreeFileCountCache.set(key, { count, at: now })
    return { timeoutMs: worktreeAddTimeoutFor(count), fileCount: count }
  }
  const detailed = await estimateWorktreeFileCountDetailed(root)
  if (!detailed) return { timeoutMs: worktreeAddTimeoutFor(0) }
  worktreeFileCountCache.set(key, {
    count: detailed.count,
    ...(detailed.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {}),
    at: now,
    topDirs: detailed.topDirs
  })
  return {
    timeoutMs: worktreeAddTimeoutFor(detailed.count, detailed.totalBytes),
    fileCount: detailed.count,
    ...(detailed.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {})
  }
}

async function planGitOpTimeout(workdir: string, kind: 'status' | 'merge' | 'remove'): Promise<number> {
  const root = await repositoryRoot(workdir)
  if (!root) return gitOpTimeoutFor(0, kind)
  const key = worktreePathKey(root)
  const now = Date.now()
  const hit = worktreeFileCountCache.get(key)
  if (hit && now - hit.at < WORKTREE_FILE_COUNT_TTL_MS) return gitOpTimeoutFor(hit.count, kind, hit.totalBytes)
  const detailed = await estimateWorktreeFileCountDetailed(root)
  if (!detailed) return gitOpTimeoutFor(0, kind)
  worktreeFileCountCache.set(key, {
    count: detailed.count,
    ...(detailed.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {}),
    at: now,
    topDirs: detailed.topDirs
  })
  return gitOpTimeoutFor(detailed.count, kind, detailed.totalBytes)
}

export async function isLargeRepo(workdir: string): Promise<boolean> {
  if (!workdir) return false
  const root = await repositoryRoot(workdir)
  if (!root) return false
  const key = worktreePathKey(root)
  const now = Date.now()
  const hit = worktreeFileCountCache.get(key)
  if (hit && now - hit.at < WORKTREE_FILE_COUNT_TTL_MS) {
    return isLargeRepoScale(hit.count, hit.totalBytes)
  }
  const detailed = await estimateWorktreeFileCountDetailed(root)
  if (!detailed) return false
  worktreeFileCountCache.set(key, {
    count: detailed.count,
    ...(detailed.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {}),
    at: now,
    topDirs: detailed.topDirs
  })
  return isLargeRepoScale(detailed.count, detailed.totalBytes)
}

export async function inspectLargeRepoHint(workdir: string): Promise<LargeRepoHint | null> {
  if (!workdir) return null
  const root = await repositoryRoot(workdir)
  if (!root) return null
  const key = worktreePathKey(root)
  const now = Date.now()
  let hit = worktreeFileCountCache.get(key)
  if (!hit || now - hit.at >= WORKTREE_FILE_COUNT_TTL_MS) {
    const detailed = await estimateWorktreeFileCountDetailed(root)
    if (!detailed) return null
    hit = {
      count: detailed.count,
      ...(detailed.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {}),
      at: now,
      topDirs: detailed.topDirs
    }
    worktreeFileCountCache.set(key, hit)
  } else if (isLargeRepoScale(hit.count, hit.totalBytes) && hit.topDirs === undefined) {
    const detailed = await estimateWorktreeFileCountDetailed(root)
    hit = {
      ...hit,
      ...(detailed?.totalBytes !== undefined ? { totalBytes: detailed.totalBytes } : {}),
      topDirs: detailed?.topDirs ?? []
    }
    worktreeFileCountCache.set(key, hit)
  }
  if (!isLargeRepoScale(hit.count, hit.totalBytes)) return null
  return {
    repoDir: root,
    fileCount: hit.count,
    ...(hit.totalBytes !== undefined ? { totalBytes: hit.totalBytes } : {}),
    topDirs: hit.topDirs ?? []
  }
}

export interface WorktreeCreateOptions {
  /** 调用方注入的仓库文件数估计（smoke 断言/特殊调用）；缺省走 ls-files 实测 + TTL 缓存 */
  estimateFileCount?: (repoRoot: string) => Promise<number>
  /** 强制指定 worktree add 超时（ms），跳过规模估计——测试与紧急止损用 */
  addTimeoutMs?: number
  /** 无法核验归属的失败现场时间线出口（runner 接 store.noteWorktreeCleanupFailure） */
  onCleanupResidue?: (failure: { name: string; reason: string; ownerTaskId?: string }) => void
  /** 取池未命中原因出口（归池可观测性）：池内有条目但全部不可复用、或池空，逐次带回
   *  具名原因（runner 落时间线注记，让「这次为什么没省时间」可查） */
  onPoolMiss?: (reason: string) => void
  /** 大仓冷检出进度回调（仅在 git 进度单调推进时触发，供调用方按需节流落时间线） */
  onCheckoutProgress?: (progress: GitCheckoutProgress) => void
  runAddForTest?: (run: () => Promise<GitCommandResult>) => Promise<GitCommandResult>
  /** 稀疏检出的目录前缀列表（cone 模式，`/` 分隔）：§6.2 三步建树（add --no-checkout →
   *  set --cone → checkout）。任一目录在基线中不存在、或设置/检出失败 → 回落全量并在结果
   *  sparse 字段附原因（调用方落注记），绝不因稀疏问题拒单；缺省 = 全量，行为零变化 */
  sparseDirs?: string[]
  /** 统一监测器上下文（M7：接宿主 MonitorManager('worktree-build')、四阶段可见事件与取消/失活中止） */
  monitor?: WorktreeBuildMonitorContext
  /** 监测器触发中止（取消/失活/降级/关停）时通知调用方停止外层重试循环 */
  onAborted?: (decision: WorktreeBuildAbortDecision) => void
}

/** Residue inventory observed after a failed worktree add. */
interface WorktreeAddResidueResult {
  directoryRemoved: boolean
  registrationPruned: boolean
  branchDeleted: boolean
  /** 部分失败残留清单（含残留分支名）：随拒单文案/时间线落盘，不静默 */
  residue: string[]
}

/** Failed-add residue inventory: failure alone does not prove ownership.
 *  Potential directory, registration, and branch residues are inspected only.
 *  "branch already exists"这类秒败里既存分支/目录是外部资产，删了会夷平别人现场、
 *  还会让内置重试意外成功改变派单语义）。全部 best-effort，失败不掩盖主失败原因，
 *  但不再静默——失败步骤进 residue 供时间线/拒单文案可见。 */
function pathEntryExists(candidate: string): boolean {
  try { fs.lstatSync(candidate); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT' }
}

async function inspectWorktreeAddResidue(repoDir: string, gitDir: string, wtPath: string, branch: string, includeBranch: boolean, includeDirectory = true): Promise<WorktreeAddResidueResult> {
  const residue: string[] = []
  // Failed add has no durable ownership proof; retain every possible residue.
  let directoryRemoved = true
  if (includeDirectory) {
    directoryRemoved = !pathEntryExists(wtPath)
    if (!directoryRemoved) residue.push(`目录 ${wtPath}（留待启动清扫兜底）`)
  }
  const registrationPath = path.join(gitDir, 'worktrees', path.basename(wtPath))
  const registrationPruned = !pathEntryExists(registrationPath)
  if (!registrationPruned) residue.push(`git 注册 ${registrationPath}`)
  let branchDeleted = true
  if (includeBranch && (await branchExists(repoDir, branch))) {
    branchDeleted = false
    residue.push(`分支 ${branch}`)
  }
  return { directoryRemoved, registrationPruned, branchDeleted, residue }
}

/** 「目录确已就绪」核验（吞错封死的容错窄门）：合法仓库 + 检出在预期分支 + 无 index.lock 残留。
 *  目录看着像 worktree 但锁还在（孤儿/竞态写手）时绝不放行——放行了，子 agent 的基线回放
 *  就会撞上仍在刷新的 index.lock 活锁（那台机锁连环的第二环）。 */
// ---- worktree 池化复用（大仓派单提速） ----

/** 每仓库池容量。8 万文件级 Unity 仓全量 checkout 要 4-6 分钟；池化后派单只重写基线间
 *  差异文件（秒级）。容量 2 覆盖「同任务并行双队员」常态，第三个起现建，避免长尾占盘。 */
export const WORKTREE_POOL_MAX_PER_REPO = 2
/** 池条目的 owner 标记（非真实任务 id）：元数据/清扫据此识别池资产 */
export const WORKTREE_POOL_OWNER = '.agentdeck-pool'

interface WorktreePoolEntry {
  path: string
  pooledAt: number
  /** 入池时锁定的权威代际凭据（取池/逐出必须与内存凭据一致，绝不反信盘面 sidecar） */
  generationId: string
  /** 入池时锁定的本进程身份凭据 */
  poolProcess: NonNullable<WorktreeInfo['poolProcess']>
}

/** 进程内池：仓库规范键 → (树路径规范键 → { 树真实路径, 入池时间戳 })。会话级资产——重启即空，
 *  留盘池条目由启动清扫按 WORKTREE_POOL_OWNER 归属回收，不依赖任务册记录。
 *  双层键与 worktreePathKey 同源规范化：别名写法读写同一份登记。 */
const worktreePoolByRepo = new Map<string, Map<string, WorktreePoolEntry>>()
const worktreePathLocks = new Map<string, Promise<void>>()

/** 测试出口：路径锁计数探针（并发夹具证明别名路径写法串行化的观测面）。
 *  'acquire' 在锁真正到手后发出，'release' 在临界区退出时发出——键为规范化路径键。 */
export type WorktreePathLockProbe = (event: 'acquire' | 'release', key: string) => void
let worktreePathLockProbe: WorktreePathLockProbe | undefined

export function setWorktreePathLockProbeForTest(probe?: WorktreePathLockProbe): void {
  worktreePathLockProbe = probe
}

async function withWorktreePathLock<T>(wtPath: string, operation: () => Promise<T>): Promise<T> {
  const key = worktreePathKey(wtPath)
  const previous = worktreePathLocks.get(key)
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  worktreePathLocks.set(key, current)
  if (previous) await previous
  try {
    worktreePathLockProbe?.('acquire', key)
    return await operation()
  } finally {
    worktreePathLockProbe?.('release', key)
    release()
    if (worktreePathLocks.get(key) === current) worktreePathLocks.delete(key)
  }
}

/** 仓库级归池锁（见 releaseWorktreeToPool）：串行化同仓并发归还的容量判定与登记。
 *  键为仓库根规范化路径键（与路径等价判定同源）。实现与 withWorktreePathLock 同构。 */
const repoRepoolLocks = new Map<string, Promise<void>>()

async function withRepoRepoolLock<T>(repoRoot: string, operation: () => Promise<T>): Promise<T> {
  const key = worktreePathKey(repoRoot)
  const previous = repoRepoolLocks.get(key)
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  repoRepoolLocks.set(key, current)
  if (previous) await previous
  try { return await operation() }
  finally {
    release()
    if (repoRepoolLocks.get(key) === current) repoRepoolLocks.delete(key)
  }
}

const repoCheckoutGates = new Map<string, Promise<void>>()

async function safeVerifiedWorktreeRollback(opts: {
  repoDir: string
  root: string
  gitDir: string
  wtPath: string
  branch: string
  generationId?: string
  unwrittenCode?: 'no-admin-dir' | 'already-exists' | 'io-error'
  allowBranchDelete: boolean
  expectedBranchTipSha?: string
  treeKillConfirmed?: boolean
  reasonPrefix: string
  controller: WorktreeBuildController
  onCleanupResidue?: (failure: { name: string; reason: string; ownerTaskId?: string }) => void
  ownerTaskId?: string
  name: string
}): Promise<{ cleaned: boolean; ownership: 'owned' | 'foreign' | 'unverifiable'; residue: string[]; summary: string }> {
  const { repoDir, root, gitDir, wtPath, branch, generationId, unwrittenCode, allowBranchDelete, expectedBranchTipSha, treeKillConfirmed, reasonPrefix, controller, onCleanupResidue, ownerTaskId, name } = opts
  const notifyResidue = (summary: string, residue: string[]) => {
    if (!residue.length) return
    try { onCleanupResidue?.({ name, reason: summary, ownerTaskId }) } catch { /* 观测回调失败不掩盖主失败 */ }
  }
  // 红线 1：进程树未确认完全终止时绝不清理目录/分支，防止并发写锁竞争或误删现场
  if (treeKillConfirmed === false) {
    const inspected = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
    const summary = `${reasonPrefix}，且进程树未能确认完全终止，保留现场禁止清理${inspected.residue.length ? `：${inspected.residue.join('、')}` : ''}`
    const report = { cleaned: false, ownership: 'unverifiable' as const, residue: inspected.residue, summary }
    controller.reportCleanupVerification(report)
    notifyResidue(summary, inspected.residue)
    return report
  }
  // 红线 2：未成功写入本人代际标记时绝不强删目录、注册或分支（I16 fail-closed）
  if (!generationId) {
    const inspected = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
    const ownership = unwrittenCode === 'already-exists' ? 'foreign' as const : 'unverifiable' as const
    const ownershipText = ownership === 'foreign' ? '代际标记已存在（现场可能属非本人/已被替换）' : '无法写入并核验代际归属'
    const summary = inspected.residue.length
      ? `${reasonPrefix}（${ownershipText}），拒绝强删并保留现场：${inspected.residue.join('、')}`
      : `${reasonPrefix}（${ownershipText}），未发现残留且未执行清理`
    const report = { cleaned: false, ownership, residue: inspected.residue, summary }
    controller.reportCleanupVerification(report)
    notifyResidue(summary, inspected.residue)
    return report
  }
  // 红线 3：删除前必须重验当前注册与代际标记；不符则零删除（目录、注册、分支全部保留）
  const genProblem = await verifyWorktreeGeneration(root, wtPath, generationId, branch)
  if (genProblem) {
    const inspected = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
    const residue = inspected.residue.length ? inspected.residue : [`目录 ${wtPath}`, ...(allowBranchDelete ? [`分支 ${branch}`] : [])]
    const summary = `${reasonPrefix}但代际核验不符（${genProblem}），拒绝清理非本人资源并保留现场`
    const report = { cleaned: false, ownership: 'foreign' as const, residue, summary }
    controller.reportCleanupVerification(report)
    notifyResidue(summary, residue)
    return report
  }
  // 红线 4：目录删除确认停写 + 分支独立原子条件删除（checkout 守卫 + update-ref -d <expectedSha>）
  const branchHeadBefore = allowBranchDelete && expectedBranchTipSha
    ? await branchHead(root, branch)
    : null
  const branchAuthorized = Boolean(allowBranchDelete && expectedBranchTipSha && branchHeadBefore === expectedBranchTipSha)
  const rmGuard = () => verifyWorktreeGeneration(root, wtPath, generationId, branch)
  const rmRes = await removeWorktreeDir(root, wtPath, { force: true, beforeAttempt: rmGuard })
  if (rmRes.guardBlocked) {
    const inspected = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
    const residue = inspected.residue.length ? inspected.residue : [`目录 ${wtPath}`]
    const summary = `${reasonPrefix}后重试清理前代际核验不符（${rmRes.guardBlocked}），停止删除并保留现场：${residue.join('、')}`
    const report = { cleaned: false, ownership: 'foreign' as const, residue, summary }
    controller.reportCleanupVerification(report)
    notifyResidue(summary, residue)
    return report
  }
  if (rmRes.treeKillConfirmed === false) {
    const inspected = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
    const residue = inspected.residue.length ? inspected.residue : [`目录 ${wtPath}`, ...(allowBranchDelete ? [`分支 ${branch}`] : [])]
    const summary = `${reasonPrefix}后目录清理进程树终止未确认，停止分支删除并保留现场：${residue.join('、')}`
    const report = { cleaned: false, ownership: 'unverifiable' as const, residue, summary }
    controller.reportCleanupVerification(report)
    notifyResidue(summary, residue)
    return report
  }
  let branchPreservedReason: string | undefined
  if (allowBranchDelete) {
    if (branchAuthorized && expectedBranchTipSha) {
      const del = await deleteBranchAtExpectedSha(root, branch, expectedBranchTipSha)
      if (!del.ok && (await branchExists(repoDir, branch))) {
        branchPreservedReason = `分支 ${branch} 已偏离新建基线、被检出或条件删除被拒（${del.reason ?? '保留'}），已保留`
      }
    } else if (await branchExists(repoDir, branch)) {
      branchPreservedReason = `分支 ${branch} 已偏离新建基线或无权删除，已保留`
    }
  }
  const post = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, allowBranchDelete, true)
  const residue = branchPreservedReason && !post.residue.some((item) => item.includes(branch))
    ? [...post.residue, branchPreservedReason]
    : post.residue
  const cleaned = residue.length === 0
  const summary = cleaned
    ? `${reasonPrefix}，已核验本人归属并清理工作树，无残留`
    : `${reasonPrefix}，已核验本人归属并尝试清理，仍有残留：${residue.join('、')}`
  const report = { cleaned, ownership: 'owned' as const, residue, summary }
  controller.reportCleanupVerification(report)
  notifyResidue(summary, residue)
  return report
}

type RepoCheckoutGateResult<T> =
  | { ok: true; value: T }
  | { ok: false; aborted: true; abortReason: string }

/** 大仓检出串行门闩：
 *  - 支持排队期间响应监测器中止（取消/失活/降级/关停）立即退出而不阻塞整个前驱；
 *  - 队列退出后把本节点的 release 链接到前驱 promise，严保后继仍等待前驱完成（零越过、零并发写穿）；
 *  - 全部钩子与清理均在 try/finally 保护内，任一异常绝不死锁后续队列。 */
async function withRepoCheckoutGate<T>(
  repoRoot: string,
  isHeavy: boolean,
  operation: () => Promise<T>,
  hooks?: {
    onWaitStart?: () => void
    onAcquired?: () => void
    controller?: WorktreeBuildController
  }
): Promise<RepoCheckoutGateResult<T>> {
  const controller = hooks?.controller
  if (controller?.aborted) {
    return { ok: false, aborted: true, abortReason: controller.abortDecision?.reasonCode ?? 'user-stop' }
  }
  if (!isHeavy) {
    return { ok: true, value: await operation() }
  }
  const key = worktreePathKey(repoRoot)
  const previous = repoCheckoutGates.get(key)
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  repoCheckoutGates.set(key, current)
  let released = false
  let chainedToPrevious = false
  const releaseOnce = () => {
    if (released) return
    released = true
    release()
    if (repoCheckoutGates.get(key) === current) repoCheckoutGates.delete(key)
  }
  const handoffToPrevious = () => {
    if (!previous || chainedToPrevious || released) return
    chainedToPrevious = true
    void previous.finally(releaseOnce)
  }
  try {
    if (previous) {
      let abortedWhileWaiting = false
      let abortReason = 'user-stop'
      let unsubscribe: (() => void) | undefined
      try {
        hooks?.onWaitStart?.()
        if (controller?.aborted) {
          abortedWhileWaiting = true
          abortReason = controller.abortDecision?.reasonCode ?? 'user-stop'
        } else if (controller) {
          await new Promise<void>((resolve) => {
            let done = false
            const finishWait = () => { if (!done) { done = true; resolve() } }
            unsubscribe = controller.subscribeAbort((decision) => {
              abortedWhileWaiting = true
              abortReason = decision.reasonCode
              finishWait()
            })
            void previous.finally(finishWait)
          })
        } else {
          await previous
        }
      } catch (err) {
        handoffToPrevious()
        throw err
      } finally {
        try { unsubscribe?.() } catch {}
      }
      if (abortedWhileWaiting || controller?.aborted) {
        handoffToPrevious()
        return { ok: false, aborted: true, abortReason: controller?.abortDecision?.reasonCode ?? abortReason }
      }
      hooks?.onAcquired?.()
      if (controller?.aborted) {
        return { ok: false, aborted: true, abortReason: controller.abortDecision?.reasonCode ?? 'user-stop' }
      }
    }
    return { ok: true, value: await operation() }
  } finally {
    if (!chainedToPrevious) releaseOnce()
  }
}

function poolFor(repoRoot: string): Map<string, WorktreePoolEntry> {
  const key = worktreePathKey(repoRoot)
  let pool = worktreePoolByRepo.get(key)
  if (!pool) {
    pool = new Map<string, WorktreePoolEntry>()
    worktreePoolByRepo.set(key, pool)
  }
  return pool
}

/** 测试出口：清空进程内池 */
export function clearWorktreePool(): void {
  worktreePoolByRepo.clear()
}

/** 测试出口：指定仓库当前池内条目快照（只读，树真实路径）——并发归池容量守卫的观测面。
 *  仓库参数按规范化键查找：别名写法命中的是同一个池。 */
export function worktreePoolEntriesForTest(repoDir: string): string[] {
  const pool = worktreePoolByRepo.get(worktreePathKey(repoDir))
  return pool ? [...pool.values()].map((entry) => entry.path) : []
}

/** 树当前是否为活跃池条目（进程内池登记为准，路径键折叠别名）：delegate 集成段判断
 *  「子单终态已提前归池」的权威依据——登记先于 store 落盘，store 里的 cleanupStatus
 *  可能带着崩溃窗的滞后，池登记本身就是 releaseWorktreeToPool 的同一事实源。 */
export function worktreeInPool(repoDir: string, wtDir: string): boolean {
  const pool = worktreePoolByRepo.get(worktreePathKey(repoDir))
  return !!pool && pool.has(worktreePathKey(wtDir))
}

/** 树当前 sidecar 元数据登记的 owner 任务 id（缺失/非托管路径返回 null）：delegate 集成段
 *  判断「这棵树仍归属本单」用——归池前移后子单的 workdir 可能已指向被后续派单复用的树
 *  （池复用改写 owner），此时对本单的任何落盘/回收动作都必须让位。 */
export async function worktreeOwnerTaskId(wtDir: string): Promise<string | null> {
  const resolved = await resolveManagedWorktree(wtDir)
  return resolved?.metadata?.ownerTaskId ?? null
}

/** 归还入池：detach HEAD（同提交零文件重写，解除分支检出占用——否则调用方随后的
 *  分支删除会被 "used by worktree" 拒绝）。分支删除不在此做：归调用方决策（集成完成
 *  路径自行 deleteBranch 并跟踪失败；集成分支等保留分支不受影响）→ 元数据改挂池
 *  owner 并登记路径。目录与 git 注册保留。任何一步失败返回 false，调用方回落常规
 *  移除路径——归池是加速捷径，不改变回收语义。
 *  容量判定（check-then-add）整体持仓库级归池锁：同仓不同树的并发 reclaim(repool)
 *  各自只持自己的路径锁，若 check 不在仓级互斥，三棵并发归还都会在彼此 detach 的
 *  await 窗口里读到 pool.size < 上限而全部入池，击穿 WORKTREE_POOL_MAX_PER_REPO。
 *  锁序恒为 worktree 路径锁 → 仓库归池锁（本锁只在已持路径锁的 reclaim 上下文获取，
 *  持锁期间不再等任何路径锁；acquire 侧的 pool.delete 只缩不涨，不参与本锁），
 *  无反向等待不成死锁环。失败路径（容量满/detach 失败/元数据写失败）都不登记池条目
 *  ——无预占即无需回滚，不占死容量，后续归还与复用照常。 */
async function releaseWorktreeToPool(repoDir: string, wtDir: string, branch: string, metadata?: WorktreeInfo | null, detachTimeoutMs = 30000): Promise<'pooled' | 'fallback' | 'unconfirmed-kill'> {
  const root = path.resolve(repoDir)
  return withRepoRepoolLock(root, async () => {
    // 稀疏树入池（二期）：生效范围已记录在元数据（sparseDirs）才可入池——池条目记录稀疏
    // 范围，复用侧按范围匹配（同范围秒级换基线/异范围重设增量物化）；范围未知的稀疏树
    // （一期遗留/异常路径形态）一律不入池走常规回收（一期护栏保留为兜底）
    const sparse = await isSparseWorktree(wtDir)
    if (sparse && !metadata?.sparseDirs?.length) return 'fallback'
    const pool = poolFor(root)
    if (pool.size >= WORKTREE_POOL_MAX_PER_REPO || pool.has(worktreePathKey(wtDir)) || !metadata?.generationId) return 'fallback'
    const detached = await runGitWithLockRetry(wtDir, [...gitPerfArgs(false), 'switch', '--detach'], detachTimeoutMs, undefined, true)
    if (detached.treeKillConfirmed === false) return 'unconfirmed-kill'
    if (!detached.ok) return 'fallback'
    const now = Date.now()
    const poolProcess = currentProcessIdentity()
    try {
      writeMetadata({
        ownerTaskId: WORKTREE_POOL_OWNER,
        poolProcess,
        generationId: metadata.generationId,
        repoDir: root,
        path: wtDir,
        branch,
        baseSha: metadata?.baseSha ?? '',
        createdAt: now,
        cleanupStatus: 'pooled',
        cleanupReason: 'idle in worktree pool awaiting reuse',
        // 稀疏生效范围随条目入池（复用侧范围匹配的唯一依据）
        ...(sparse && metadata.sparseDirs?.length ? { sparseDirs: metadata.sparseDirs } : {})
      })
    } catch { return 'fallback' }
    pool.set(worktreePathKey(wtDir), { path: wtDir, pooledAt: now, generationId: metadata.generationId, poolProcess })
    return 'pooled'
  })
}

/** 池条目取用前置身份与代际核验（I16）：
 *  以入池内存凭据（generationId + poolProcess）为准，同时核对磁盘 sidecar 的 WORKTREE_POOL_OWNER、
 *  cleanupStatus==='pooled'、路径一致性、盘面 generation 标记及 HEAD 仍处于 detached 态；
 *  原地换代/换主时 canMarkSidecarFailed=false，严禁覆写新主 sidecar 或对新树执行 clean/evict。 */
async function verifyPoolEntryForAcquisition(
  root: string,
  entry: WorktreePoolEntry
): Promise<{
  ok: boolean
  metadata: WorktreeInfo | null
  generationId?: string
  canMarkSidecarFailed: boolean
  reason?: string
}> {
  const wtPath = entry.path
  const poolMetadata = readMetadataFile(metadataFile(root, path.basename(wtPath)))
  if (!poolMetadata) {
    return { ok: false, metadata: null, canMarkSidecarFailed: false, reason: '池条目元数据缺失' }
  }
  const sameOwnerAndGen = poolMetadata.ownerTaskId === WORKTREE_POOL_OWNER
    && poolMetadata.generationId === entry.generationId
    && sameWorktreePath(poolMetadata.repoDir, root)
    && sameWorktreePath(poolMetadata.path, wtPath)
  if (!sameOwnerAndGen) {
    return {
      ok: false,
      metadata: poolMetadata,
      canMarkSidecarFailed: false,
      reason: `池条目归属或代际已变更（期望 ${WORKTREE_POOL_OWNER}/${entry.generationId}，实际 ${poolMetadata.ownerTaskId}/${poolMetadata.generationId || 'none'}）`
    }
  }
  if (poolMetadata.cleanupStatus !== 'pooled') {
    return {
      ok: false,
      metadata: poolMetadata,
      canMarkSidecarFailed: false,
      reason: `池条目状态已偏离 pooled（当前 ${poolMetadata.cleanupStatus ?? 'unknown'}）`
    }
  }
  const proc = poolMetadata.poolProcess
  if (!proc
    || proc.pid !== entry.poolProcess.pid
    || proc.instance !== entry.poolProcess.instance) {
    return {
      ok: false,
      metadata: poolMetadata,
      canMarkSidecarFailed: false,
      reason: '池条目所属进程身份与入池凭据不一致'
    }
  }
  const generationProblem = await verifyWorktreeGeneration(root, wtPath, entry.generationId)
  if (generationProblem) {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: generationProblem }
  }
  const branchProbe = await probeCurrentBranch(wtPath)
  if (!branchProbe.ok) {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: `池条目 HEAD 状态不可核验：${branchProbe.reason ?? 'unknown'}` }
  }
  if (branchProbe.branch && branchProbe.branch !== 'HEAD') {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: `池条目已附着分支 ${branchProbe.branch}（非 detached 池态），保留现场` }
  }
  return { ok: true, metadata: poolMetadata, generationId: entry.generationId, canMarkSidecarFailed: true }
}

/** 零 await 同步终检：在出池与首次写操作（git clean）之间零异步窗口复核磁盘 sidecar、代际标记、HEAD detached 状态与仓库归属，
 *  彻底封堵异步探测（probeCurrentBranch / isSparseWorktree）期间原地 G1→detached G2 换代导致的误清未跟踪文件。 */
function verifyPoolEntryDiskSync(
  root: string,
  entry: WorktreePoolEntry
): { ok: boolean; metadata: WorktreeInfo | null; generationId?: string; canMarkSidecarFailed: boolean; reason?: string } {
  const wtPath = entry.path
  const poolMetadata = readMetadataFile(metadataFile(root, path.basename(wtPath)))
  if (!poolMetadata) {
    return { ok: false, metadata: null, canMarkSidecarFailed: false, reason: '池条目元数据缺失' }
  }
  const sameOwnerAndGen = poolMetadata.ownerTaskId === WORKTREE_POOL_OWNER
    && poolMetadata.generationId === entry.generationId
    && sameWorktreePath(poolMetadata.repoDir, root)
    && sameWorktreePath(poolMetadata.path, wtPath)
  if (!sameOwnerAndGen) {
    return {
      ok: false,
      metadata: poolMetadata,
      canMarkSidecarFailed: false,
      reason: `池条目归属或代际已变更（期望 ${WORKTREE_POOL_OWNER}/${entry.generationId}，实际 ${poolMetadata.ownerTaskId}/${poolMetadata.generationId || 'none'}）`
    }
  }
  if (poolMetadata.cleanupStatus !== 'pooled') {
    return {
      ok: false,
      metadata: poolMetadata,
      canMarkSidecarFailed: false,
      reason: `池条目状态已偏离 pooled（当前 ${poolMetadata.cleanupStatus ?? 'unknown'}）`
    }
  }
  const proc = poolMetadata.poolProcess
  if (!proc || proc.pid !== entry.poolProcess.pid || proc.instance !== entry.poolProcess.instance) {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: false, reason: '池条目所属进程身份与入池凭据不一致' }
  }
  const expectedRepoGitDir = resolveWorktreeGitDirSync(root)
  const wtGitDir = resolveWorktreeGitDirSync(wtPath)
  if (!expectedRepoGitDir || !wtGitDir) {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: '池条目缺少有效 .git 指针' }
  }
  if (!isWithin(path.join(expectedRepoGitDir, 'worktrees'), wtGitDir)) {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: false, reason: '池条目 .git 管理目录超出当前仓库范围' }
  }
  try {
    const commonRaw = fs.readFileSync(path.join(wtGitDir, 'commondir'), 'utf8').trim()
    if (!commonRaw) {
      return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: '池条目缺少有效 commondir 实盘证据' }
    }
    const resolvedCommon = path.resolve(wtGitDir, commonRaw)
    if (!sameWorktreePath(resolvedCommon, expectedRepoGitDir)) {
      return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: false, reason: '池条目 .git 指向已偏离当前仓库' }
    }
  } catch {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: '池条目 commondir 不可核验' }
  }
  try {
    const actualGen = fs.readFileSync(path.join(wtGitDir, WORKTREE_GENERATION_FILE), 'utf8').trim()
    if (!actualGen || actualGen !== entry.generationId) {
      return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: false, reason: `池条目磁盘代际已变更（期望 ${entry.generationId}，实际 ${actualGen || 'none'}）` }
    }
  } catch {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: '池条目磁盘代际文件不可读' }
  }
  try {
    const headRaw = fs.readFileSync(path.join(wtGitDir, 'HEAD'), 'utf8').trim()
    if (!/^[0-9a-f]{40,64}$/i.test(headRaw)) {
      return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: `池条目 HEAD 非有效 detached OID（${headRaw || 'empty'}），保留现场` }
    }
  } catch {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: '池条目 HEAD 不可读' }
  }
  return { ok: true, metadata: poolMetadata, generationId: entry.generationId, canMarkSidecarFailed: true }
}

/** 池条目换基线/切分支未成功时的现场保护检查：
 *  若热树已附着未经本次成功创建证明的分支、存在未提交改动或代际变化，严禁 force 逐出删目录，必须脱池保留现场。 */
async function probePoolSwitchFailurePreservation(root: string, wtPath: string, generationId: string): Promise<string | null> {
  const genProblem = await verifyWorktreeGeneration(root, wtPath, generationId)
  if (genProblem) return genProblem
  const branchProbe = await probeCurrentBranch(wtPath)
  if (!branchProbe.ok) return `无法核验当前分支状态（${branchProbe.reason ?? 'unknown'}）`
  if (branchProbe.branch && branchProbe.branch !== 'HEAD') return `热树已附着未经本次成功创建证明的分支 ${branchProbe.branch}`
  const dirt = await worktreeDirty(wtPath)
  if (!dirt.ok) return '无法核验热树工作区干净状态'
  if (dirt.dirty) return '热树存在未提交改动'
  return null
}

/** 池损坏条目脱池留痕：代际校验失败（或元数据缺世代）的原目录不再静默出池——
 *  sidecar 元数据改挂 failed + 待人工处置原因（重启清扫按既有 pooled-owner 流程
 *  识别，failed 记录随 failed 清单上报并附处置记录），目录与注册一律不动
 *  （fail-closed 保留现场，绝不代人工强删）；时间线出口即时通知派单方
 *  （noteOwnerTaskId = 触发复用的请求方任务，损坏发生在它的派单路径上）。 */
async function retainUnverifiablePoolEntry(
  root: string,
  wtPath: string,
  metadata: WorktreeInfo | null,
  problem: string,
  noteOwnerTaskId: string | undefined,
  notify?: (failure: { name: string; reason: string; ownerTaskId?: string }) => void,
  expectedEntry?: Pick<WorktreePoolEntry, 'generationId' | 'poolProcess'>
): Promise<void> {
  const reason = `池条目复用时代际校验失败脱池待人工处置：${problem}；目录与注册保留现场`
  if (metadata) {
    // H3（I16）：落盘前重读磁盘最新 sidecar，确认仍属于原池 owner、pooled 状态、入池 generationId 与 poolProcess；
    // 若 switch 执行期间已被原地换代为 G2，绝不用缓存的 G1 metadata 覆写 G2 侧车，仅走外部审计通知。
    const expectedGen = expectedEntry?.generationId ?? metadata.generationId
    const expectedProc = expectedEntry?.poolProcess ?? metadata.poolProcess
    const live = readMetadataFile(metadataFile(root, path.basename(wtPath)))
    const liveStillSamePoolEntry = Boolean(
      live
      && live.ownerTaskId === WORKTREE_POOL_OWNER
      && live.cleanupStatus === 'pooled'
      && expectedGen
      && live.generationId === expectedGen
      && sameWorktreePath(live.repoDir, root)
      && sameWorktreePath(live.path, wtPath)
      && (!expectedProc || (
        live.poolProcess
        && live.poolProcess.pid === expectedProc.pid
        && live.poolProcess.instance === expectedProc.instance
      ))
    )
    if (liveStillSamePoolEntry && live) {
      try { updateMetadata(live, { cleanupStatus: 'failed', cleanupReason: reason }) } catch { /* 标记失败不掩盖主失败，时间线照发 */ }
    }
  }
  try { notify?.({ name: path.basename(wtPath), reason: `${reason}（仓库 ${root}）`, ownerTaskId: noteOwnerTaskId }) } catch { /* 出口失败不掩盖主流程 */ }
}

/** 稀疏范围等价（池条目匹配用）：分隔符与首尾斜杠归一后按集合比较（顺序无关）。
 *  parseSparseAttr 已在协议层归一，这里兜底同一语义，防元数据手改形态漏匹配。 */
function sameSparseDirs(a: readonly string[], b: readonly string[]): boolean {
  const key = (dirs: readonly string[]) => [...dirs]
    .map((d) => d.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .sort()
    .join('\n')
  return key(a) === key(b)
}

/** 池条目当前 cone 清单（`sparse-checkout list`，cone 模式逐目录一行）；读取失败返回 null
 *  ——调用方按「实际 cone 未知」处理（重设到请求范围）。 */
async function sparseCheckoutList(wtPath: string): Promise<string[] | null> {
  const list = await runGit(wtPath, ['sparse-checkout', 'list'], 15000, readOnlyGitEnv())
  if (!list.ok) return null
  return list.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
}

async function runSparseSetCone(
  wtPath: string,
  dirs: readonly string[],
  timeoutMs: number,
  progressWatch?: GitProgressWatchOptions
): Promise<GitCommandResult> {
  if (progressWatch?.controller?.aborted) {
    return {
      ok: false,
      stdout: '',
      stderr: 'sparse-checkout set aborted before spawn',
      code: null,
      aborted: true,
      abortReason: progressWatch.controller.abortDecision?.reasonCode ?? 'user-stop',
      treeKillConfirmed: true
    }
  }
  const withSparseIndex = await runGit(wtPath, [...gitPerfArgs(false), 'sparse-checkout', 'set', '--cone', '--sparse-index', '--', ...dirs], timeoutMs, undefined, true, progressWatch)
  if (withSparseIndex.ok || withSparseIndex.timedOut || withSparseIndex.aborted || progressWatch?.controller?.aborted) return withSparseIndex
  const detail = `${withSparseIndex.stderr}\n${withSparseIndex.stdout}`
  if (!/unknown option|sparse-index/i.test(detail)) return withSparseIndex
  return runGit(wtPath, [...gitPerfArgs(false), 'sparse-checkout', 'set', '--cone', '--', ...dirs], timeoutMs, undefined, true, progressWatch)
}

/** 从池里取一棵复用：clean -ffdx（保留系统目录）→ switch -c <新分支> <基线>（只重写差异文件）
 *  → status 自洽核验（脏则 reset --hard 兜底一次）。任何一步失败都逐出该条目并返回 null，
 *  调用方回落全量 worktree add——池永远是加速捷径而非正确性依赖，复用失败不改变派单语义。
 *  switch/reset 沿用建树的规模自适应超时与进程树击杀通道（病态大差异下同样受控）。
 *  代际校验失败的条目走 retainUnverifiablePoolEntry 留痕后返回 null，不参与复用。
 *  onPoolMiss（归池可观测性）：池空/条目逐出都带具名原因回传，供调用方落时间线。
 *  稀疏感知（二期）：requestedSparseDirs 声明本单范围——同范围条目秒级 switch -c 换基线
 *  （cone 原样生效）；范围漂移/异范围条目换基线后 `sparse-checkout set` 重设并增量物化
 *  （秒-分钟级）；稀疏↔全量永不混用（全量条目不交稀疏单、稀疏条目不交全量单，范围未知
 *  的稀疏条目按一期护栏逐出）。 */
type PoolAcquireOutcome =
  | { status: 'reused'; result: WorktreeCreateResult }
  | { status: 'miss'; tried?: boolean }
  | { status: 'aborted'; reason: string }

type PoolBranchAcquireOutcome =
  | { status: 'reused'; result: WorktreeCreateResult }
  | { status: 'miss'; tried?: boolean; stopScanning?: boolean }
  | { status: 'occupied'; reason: string }
  | { status: 'aborted'; reason: string }

const BRANCH_CHECKED_OUT_ERR_RE = /already used by worktree|already checked out/i

async function acquirePooledWorktree(
  repoDir: string,
  name: string,
  branch: string,
  baseSha: string,
  ownerTaskId: string,
  timeoutMs: number,
  notifyUnverifiable?: (failure: { name: string; reason: string; ownerTaskId?: string }) => void,
  onPoolMiss?: (reason: string) => void,
  requestedSparseDirs?: readonly string[],
  controller?: WorktreeBuildController
): Promise<PoolAcquireOutcome> {
  if (controller?.aborted) {
    return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
  }
  const root = path.resolve(repoDir)
  const sparseRequest = !!requestedSparseDirs?.length
  const pool = worktreePoolByRepo.get(worktreePathKey(root))
  if (!pool || !pool.size) {
    onPoolMiss?.('池内无空闲树')
    return { status: 'miss', tried: false }
  }
  const misses: string[] = []
  const removeTimeout = await planGitOpTimeout(root, 'remove')
  const statusTimeout = await planGitOpTimeout(root, 'status')
  if (controller?.aborted) {
    return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
  }
  for (const poolEntry of [...pool.values()]) {
    if (controller?.aborted) {
      return { status: 'aborted', reason: `池复用已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
    }
    const wtPath = poolEntry.path
    const entryKey = worktreePathKey(wtPath)
    const outcome = await withWorktreePathLock<PoolAcquireOutcome>(wtPath, async () => {
      if (controller?.aborted) {
        return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      if (!pool.has(entryKey)) return { status: 'miss' }
      const verified = await verifyPoolEntryForAcquisition(root, poolEntry)
      if (!verified.ok || !verified.generationId || !verified.metadata) {
        pool.delete(entryKey)
        await retainUnverifiablePoolEntry(
          root,
          wtPath,
          verified.canMarkSidecarFailed ? verified.metadata : null,
          verified.reason ?? '池条目身份或代际校验失败',
          ownerTaskId,
          notifyUnverifiable
        )
        misses.push(`${path.basename(wtPath)} ${verified.reason ?? '代际校验失败'}`)
        return { status: 'miss' }
      }
      const poolMetadata = verified.metadata
      const generationId = verified.generationId
      const evict = async (deleteRequestedBranch = false, forceEvict = true): Promise<{ cleaned: boolean; ownership: 'owned' | 'foreign' | 'unverifiable'; residue: string[] }> => {
        // 项1 + I16 归属拒收即停：逐出先核验本人池归属与入池代际并回收目录；若代际/归属拒收或回收未成功（!rec.ok），
        // 立即停止并绝不补删请求分支；仅归属确认回收成功且确由本次创建分支时，走带预期 baseSha 的原子条件删除（含 checkout 守卫）。
        const rec = await reclaimWorktreeUnlocked(wtPath, { force: forceEvict, expectedOwnerTaskId: WORKTREE_POOL_OWNER, expectedGenerationId: generationId })
          .catch((): WorktreeCleanupResult => ({ ok: false, status: 'failed', path: wtPath, reason: 'reclaim threw', residue: [`目录 ${wtPath}`] }))
        if (!rec.ok) {
          const ownershipMismatch = rec.status === 'retained' && /generation|owner|pointer|detached|mismatch/i.test(rec.reason ?? '')
          const residue = [...(rec.residue ?? [`目录 ${wtPath}`])]
          if (deleteRequestedBranch && (await branchExists(root, branch))) {
            residue.push(`分支 ${branch}（目录归属/回收未确认，分支保留）`)
          }
          return { cleaned: false, ownership: ownershipMismatch ? 'foreign' : 'unverifiable', residue }
        }
        const residue = [...(rec.residue ?? [])]
        if (deleteRequestedBranch) {
          const del = await deleteBranchAtExpectedSha(root, branch, baseSha)
          if (!del.ok && (await branchExists(root, branch))) residue.push(`分支 ${branch}`)
        }
        return { cleaned: residue.length === 0, ownership: 'owned', residue }
      }
      const handleAbortedStep = async (stepName: string, stepRes: GitCommandResult, branchCreated: boolean, preserveCheckOnUnprovenSwitch = false): Promise<PoolAcquireOutcome> => {
        const why = stepRes.timedOut ? '超时' : `中止（${stepRes.abortReason ?? controller?.abortDecision?.reasonCode ?? 'user-stop'}）`
        if (stepRes.treeKillConfirmed === false) {
          await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `${stepName}${why}后进程树未能确认完全终止，保留现场禁止逐出`, ownerTaskId, notifyUnverifiable)
          controller?.reportCleanupVerification({
            cleaned: false,
            ownership: 'unverifiable',
            residue: [`目录 ${wtPath}`, ...(branchCreated && (await branchExists(root, branch)) ? [`分支 ${branch}`] : [])],
            summary: `复用池${stepName}${why}但进程树未能确认完全终止，保留现场禁止逐出或回落`
          })
          return { status: 'aborted', reason: `复用池${stepName}${why}且进程树未确认终止` }
        }
        if (preserveCheckOnUnprovenSwitch && !branchCreated) {
          const preserveReason = await probePoolSwitchFailurePreservation(root, wtPath, generationId)
          if (preserveReason) {
            await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `${stepName}${why}时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId, notifyUnverifiable)
            controller?.reportCleanupVerification({
              cleaned: false,
              ownership: 'foreign',
              residue: [`目录 ${wtPath}`, ...(await branchExists(root, branch) ? [`分支 ${branch}`] : [])],
              summary: `复用池${stepName}${why}时现场已附着未证明分支或存在未提交改动（${preserveReason}），保留目录与分支`
            })
            return { status: 'aborted', reason: `复用池${stepName}${why}（现场已变动，保留目录）` }
          }
        }
        const ev = await evict(branchCreated, !preserveCheckOnUnprovenSwitch || branchCreated)
        controller?.reportCleanupVerification({
          cleaned: ev.cleaned,
          ownership: ev.ownership,
          residue: ev.residue,
          summary: ev.ownership !== 'owned'
            ? `复用池${stepName}${why}后归属核验拒收，停止删除并保留现场：${ev.residue.join('、')}`
            : ev.cleaned
              ? `复用池${stepName}${why}后已核验本人归属并回收工作树，无残留`
              : `复用池${stepName}${why}后已尝试回收，仍有残留：${ev.residue.join('、')}`
        })
        return { status: 'aborted', reason: `复用池${stepName}${why}` }
      }
      if (!(await isGitRepo(wtPath))) { pool.delete(entryKey); await evict(); misses.push(`${path.basename(wtPath)} 非 Git 仓库`); return { status: 'miss' } }
      // 稀疏感知匹配：稀疏↔全量不混用；但稀疏请求遇到全量热树时保留该全量热树在池内，
      // 不把 68 GiB 全量热树白白删掉；全量请求遇到稀疏树或范围未知稀疏树照旧逐出。
      const entrySparse = await isSparseWorktree(wtPath)
      const entryDirs = poolMetadata?.sparseDirs?.length ? poolMetadata.sparseDirs : undefined
      if (sparseRequest && !entrySparse) {
        misses.push(`${path.basename(wtPath)} 为全量树，本单声明稀疏（保留全量热树）`)
        return { status: 'miss' }
      }
      if (controller?.aborted) {
        return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      pool.delete(entryKey)
      if (!sparseRequest) {
        if (entrySparse) {
          await evict()
          misses.push(`${path.basename(wtPath)} 带稀疏配置（${entryDirs ? `范围 ${entryDirs.join('、')}` : '范围未知'}，本单全量——稀疏↔全量不混用）`)
          return { status: 'miss' }
        }
      } else if (!entryDirs) {
        await evict()
        misses.push(`${path.basename(wtPath)} 稀疏范围未记录，本单声明稀疏（稀疏↔全量不混用）`)
        return { status: 'miss' }
      }
      // 项5：清理豁免只保托管资产（managedAssetPathspecExcludes）——共享同一父 controller，零双裁决者
      const cleanWatch = controller ? checkoutProgressWatch(removeTimeout, false, undefined, { controller, phaseLabel: '复用池清理旧文件' }) : undefined
      const cleaned = await runGit(wtPath, [...gitPerfArgs(false), 'clean', '-ffd', '-x', '--', ...managedAssetPathspecExcludes()], removeTimeout, undefined, true, cleanWatch)
      if (cleaned.timedOut || cleaned.aborted || controller?.aborted) {
        return handleAbortedStep('清理', cleaned, false)
      }
      if (!cleaned.ok) { await evict(); misses.push(`${path.basename(wtPath)} 清理失败`); return { status: 'miss' } }
      try {
        fs.rmSync(path.join(wtPath, REPORTS_DIR_NAME), { recursive: true, force: true })
        fs.mkdirSync(path.join(wtPath, REPORTS_DIR_NAME), { recursive: true })
      } catch { /* 非阻塞：clean 已兜底带走旧内容 */ }
      if (controller?.aborted) {
        const ev = await evict(false)
        controller.reportCleanupVerification({
          cleaned: ev.cleaned,
          ownership: 'owned',
          residue: ev.residue,
          summary: ev.cleaned ? '复用池换基线前中止，已回收热树且无残留' : `复用池换基线前中止，仍有残留：${ev.residue.join('、')}`
        })
        return { status: 'aborted', reason: `池复用已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      const switched = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'switch', '--progress', '-c', branch, baseSha], timeoutMs, undefined, true, checkoutProgressWatch(timeoutMs, true, undefined, { controller, phaseLabel: '复用池切换基线' }))
      // I16 分支创建证据：检出状态不等于创建权（并发方可能在同一热树创建并检出同基线同名分支）；
      // switch -c 超时、中止或失败时无独立创建凭据，一律保守保留分支（branchCreated=false）；
      // 仅当本次 switch -c 正常 exit 0 成功创建分支后，后续撤权/失败才允许按预期 baseSha 原子回收分支。
      const switchSucceeded = switched.ok && !switched.timedOut && !switched.aborted
      if (switched.timedOut || switched.aborted || controller?.aborted) {
        return handleAbortedStep('换基线', switched, switchSucceeded, true)
      }
      if (!switched.ok) {
        // I16 失败切换目录保护：若热树已附着未经本次成功创建证明的分支或存在未提交改动，严禁 force 逐出删目录，脱池保留现场
        const preserveReason = await probePoolSwitchFailurePreservation(root, wtPath, generationId)
        if (preserveReason) {
          await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `换基线失败时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId, notifyUnverifiable)
          misses.push(`${path.basename(wtPath)} 换基线失败且现场已变动（保留目录）`)
          return { status: 'miss' }
        }
        await evict(false, false)
        misses.push(`${path.basename(wtPath)} 换基线失败`)
        return { status: 'miss' }
      }
      // 稀疏条目：换基线后 cone 对表请求范围——共享同一父 controller
      if (sparseRequest) {
        const current = await sparseCheckoutList(wtPath)
        if (controller?.aborted) return handleAbortedStep('稀疏范围检查', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true }, true)
        if (!current || !sameSparseDirs(current, requestedSparseDirs!)) {
          const set = await runSparseSetCone(wtPath, requestedSparseDirs!, removeTimeout, controller ? checkoutProgressWatch(removeTimeout, false, undefined, { controller, phaseLabel: '复用池重设稀疏范围' }) : undefined)
          if (set.timedOut || set.aborted || controller?.aborted) {
            return handleAbortedStep('重设稀疏范围', set, true)
          }
          if (!set.ok) { await evict(true); misses.push(`${path.basename(wtPath)} 稀疏范围重设失败`); return { status: 'miss' } }
        }
      }
      let settled = await runGit(wtPath, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
      if (controller?.aborted) return handleAbortedStep('状态自洽核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true }, true)
      if (!settled.ok || settled.stdout.trim()) {
        const resetRes = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'reset', '--hard', baseSha], timeoutMs, undefined, true, checkoutProgressWatch(timeoutMs, true, undefined, { controller, phaseLabel: '复用池重置工作树' }))
        if (resetRes.timedOut || resetRes.aborted || controller?.aborted) {
          return handleAbortedStep('重置工作树', resetRes, true)
        }
        if (!resetRes.ok) {
          await evict(true)
          misses.push(`${path.basename(wtPath)} 换基线后重置失败`)
          return { status: 'miss' }
        }
        settled = await runGit(wtPath, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
        if (controller?.aborted) return handleAbortedStep('重置后状态核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true }, true)
        if (!settled.ok || settled.stdout.trim()) { await evict(true); misses.push(`${path.basename(wtPath)} 换基线后状态不自洽`); return { status: 'miss' } }
      }
      if (controller?.aborted) return handleAbortedStep('元数据落盘前', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true }, true)
      const metadata: WorktreeInfo = {
        ownerTaskId,
        generationId,
        repoDir: root,
        path: wtPath,
        branch,
        baseSha,
        createdAt: Date.now(),
        cleanupStatus: 'active',
        ...(sparseRequest ? { sparseDirs: [...requestedSparseDirs!] } : {})
      }
      try { writeMetadata(metadata) } catch { await evict(true); misses.push(`${path.basename(wtPath)} 元数据写入失败`); return { status: 'miss' } }
      return {
        status: 'reused',
        result: {
          path: wtPath,
          branch,
          metadata,
          pooled: true,
          ...(controller ? { monitorId: controller.monitorId } : {}),
          ...(sparseRequest ? { sparse: { status: 'applied' as const, dirs: [...requestedSparseDirs!] } } : {})
        }
      }
    })
    if (outcome.status === 'reused' || outcome.status === 'aborted') return outcome
  }
  onPoolMiss?.(`池内 ${misses.length} 条均不可复用：${misses.join('；')}`)
  return { status: 'miss', tried: true }
}

/** 逐出超过空闲 TTL 的进程内池条目：释放磁盘而不删上一任务待集成分支 */
export async function evictIdlePoolEntries(
  normalMaxIdleMs = WORKTREE_POOL_IDLE_TTL_MS,
  largeRepoMaxIdleMs = WORKTREE_POOL_LARGE_REPO_IDLE_TTL_MS,
  now = Date.now()
): Promise<{ evicted: string[]; failed: string[] }> {
  const evicted: string[] = []
  const failed: string[] = []
  for (const [, pool] of [...worktreePoolByRepo.entries()]) {
    for (const [entryKey, entry] of [...pool.entries()]) {
      const wtPath = entry.path
      const outcome = await withWorktreePathLock(wtPath, async () => {
        const current = pool.get(entryKey)
        if (!current) return 'skip' as const
        const resolved = await resolveManagedWorktree(wtPath)
        const repoDir = resolved?.repoDir
        const large = repoDir ? await isLargeRepo(repoDir) : false
        const ttl = large ? largeRepoMaxIdleMs : normalMaxIdleMs
        if (ttl > 0 && now - current.pooledAt < ttl) return 'skip' as const
        pool.delete(entryKey)
        if (!repoDir) return 'failed' as const
        // H2（I16）：TTL 逐出复用完整池身份守卫（owner/pooled/poolProcess/入池 generationId/detached HEAD），
        // 并在 removeWorktreeDir 每次尝试前维持该约束；已附着分支、含未提交改动或身份变化时脱池保留绝不强删。
        const verified = await verifyPoolEntryForAcquisition(repoDir, current)
        if (!verified.ok) {
          await retainUnverifiablePoolEntry(
            repoDir,
            wtPath,
            verified.canMarkSidecarFailed ? verified.metadata : null,
            verified.reason ?? 'TTL 逐出前池条目身份或状态已变化',
            undefined,
            undefined,
            current
          )
          return 'failed' as const
        }
        const reclaimed = await reclaimWorktreeUnlocked(wtPath, {
          force: false,
          expectedOwnerTaskId: WORKTREE_POOL_OWNER,
          expectedGenerationId: current.generationId,
          beforeRemoveAttempt: async () => {
            const again = await verifyPoolEntryForAcquisition(repoDir, current)
            return again.ok ? null : (again.reason ?? 'pool entry identity or detached state changed before TTL eviction')
          }
        })
        return reclaimed.ok ? 'evicted' as const : 'failed' as const
      })
      if (outcome === 'evicted') evicted.push(wtPath)
      else if (outcome === 'failed') failed.push(wtPath)
    }
  }
  return { evicted, failed }
}

/** 清空全部（或指定仓库的）进程内空闲池并回收目录（绝不删上一任务成果分支） */
export async function drainWorktreePool(repoDir?: string): Promise<{ evicted: string[]; failed: string[] }> {
  if (!repoDir) return evictIdlePoolEntries(0, 0)
  const root = (await repositoryRoot(repoDir)) ?? path.resolve(repoDir)
  const pool = worktreePoolByRepo.get(worktreePathKey(root))
  if (!pool || !pool.size) return { evicted: [], failed: [] }
  const evicted: string[] = []
  const failed: string[] = []
  for (const [entryKey, entry] of [...pool.entries()]) {
    const wtPath = entry.path
    const outcome = await withWorktreePathLock(wtPath, async () => {
      const current = pool.get(entryKey)
      if (!current) return 'skip' as const
      pool.delete(entryKey)
      // H2（I16）：手动排空复用完整池身份守卫（owner/pooled/poolProcess/入池 generationId/detached HEAD），
      // 并在 removeWorktreeDir 每次尝试前维持该约束；已附着分支、含未提交改动或身份变化时脱池保留绝不强删。
      const verified = await verifyPoolEntryForAcquisition(root, current)
      if (!verified.ok) {
        await retainUnverifiablePoolEntry(
          root,
          wtPath,
          verified.canMarkSidecarFailed ? verified.metadata : null,
          verified.reason ?? '排空池前池条目身份或状态已变化',
          undefined,
          undefined,
          current
        )
        return 'failed' as const
      }
      const reclaimed = await reclaimWorktreeUnlocked(wtPath, {
        force: false,
        expectedOwnerTaskId: WORKTREE_POOL_OWNER,
        expectedGenerationId: current.generationId,
        beforeRemoveAttempt: async () => {
          const again = await verifyPoolEntryForAcquisition(root, current)
          return again.ok ? null : (again.reason ?? 'pool entry identity or detached state changed before drain')
        }
      })
      return reclaimed.ok ? 'evicted' as const : 'failed' as const
    })
    if (outcome === 'evicted') evicted.push(wtPath)
    else if (outcome === 'failed') failed.push(wtPath)
  }
  return { evicted, failed }
}

async function acquirePooledTreeForBranch(
  root: string,
  branch: string,
  baseSha: string,
  ownerTaskId: string,
  timeoutMs: number,
  controller?: WorktreeBuildController
): Promise<PoolBranchAcquireOutcome> {
  if (controller?.aborted) {
    return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
  }
  const checked = await isBranchCheckedOut(root, branch)
  if (controller?.aborted) {
    return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
  }
  if (checked.ok && checked.checkedOut) {
    return { status: 'occupied', reason: `分支 ${branch} 已被其他工作树检出` }
  }
  if (!checked.ok) return { status: 'miss' }
  const pool = worktreePoolByRepo.get(worktreePathKey(root))
  if (!pool || !pool.size) return { status: 'miss' }
  const removeTimeout = await planGitOpTimeout(root, 'remove')
  const statusTimeout = await planGitOpTimeout(root, 'status')
  if (controller?.aborted) {
    return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
  }
  for (const entry of [...pool.values()]) {
    if (controller?.aborted) {
      return { status: 'aborted', reason: `池复用已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
    }
    const wtPath = entry.path
    const entryKey = worktreePathKey(wtPath)
    const outcome = await withWorktreePathLock<PoolBranchAcquireOutcome>(wtPath, async () => {
      if (controller?.aborted) {
        return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      if (!pool.has(entryKey)) return { status: 'miss' }
      const verified = await verifyPoolEntryForAcquisition(root, entry)
      if (!verified.ok || !verified.generationId || !verified.metadata) {
        pool.delete(entryKey)
        await retainUnverifiablePoolEntry(root, wtPath, verified.canMarkSidecarFailed ? verified.metadata : null, verified.reason ?? '池条目身份或代际校验失败', ownerTaskId)
        return { status: 'miss' }
      }
      const poolMetadata = verified.metadata
      const generationId = verified.generationId
      if (!(await isGitRepo(wtPath))) return { status: 'miss' }
      if (await isSparseWorktree(wtPath)) return { status: 'miss' }
      if (controller?.aborted) {
        return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      const preWriteVerified = pool.has(entryKey)
        ? await verifyPoolEntryForAcquisition(root, entry)
        : { ok: false, metadata: null, canMarkSidecarFailed: false, reason: '池条目已在写前移出' }
      if (controller?.aborted) {
        return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      const syncVerified = preWriteVerified.ok && pool.has(entryKey)
        ? verifyPoolEntryDiskSync(root, entry)
        : preWriteVerified
      if (!syncVerified.ok || !syncVerified.generationId || !syncVerified.metadata) {
        pool.delete(entryKey)
        await retainUnverifiablePoolEntry(root, wtPath, syncVerified.canMarkSidecarFailed ? syncVerified.metadata : null, syncVerified.reason ?? '写前池代际复验失败', ownerTaskId)
        return { status: 'miss' }
      }
      pool.delete(entryKey)
      const evict = async (forceEvict = true): Promise<{ cleaned: boolean; residue: string[] }> => {
        const rec = await reclaimWorktreeUnlocked(wtPath, { force: forceEvict, expectedOwnerTaskId: WORKTREE_POOL_OWNER, expectedGenerationId: generationId }).catch(() => ({ ok: false, residue: [`目录 ${wtPath}`] }))
        const residue = [...(rec.residue ?? (!rec.ok ? [`目录 ${wtPath}`] : []))]
        return { cleaned: residue.length === 0, residue }
      }
      const handleAbortedStep = async (stepName: string, stepRes: GitCommandResult, preserveCheckOnFailedSwitch = false): Promise<PoolBranchAcquireOutcome> => {
        const why = stepRes.timedOut ? '超时' : `中止（${stepRes.abortReason ?? controller?.abortDecision?.reasonCode ?? 'user-stop'}）`
        if (stepRes.treeKillConfirmed === false) {
          await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `${stepName}${why}后进程树未能确认完全终止，保留现场禁止逐出`, ownerTaskId)
          controller?.reportCleanupVerification({
            cleaned: false,
            ownership: 'unverifiable',
            residue: [`目录 ${wtPath}`],
            summary: `复用池${stepName}${why}但进程树未能确认完全终止，保留现场禁止逐出或回落`
          })
          return { status: 'aborted', reason: `复用池${stepName}${why}且进程树未确认终止` }
        }
        if (preserveCheckOnFailedSwitch && !(stepRes.ok && !stepRes.timedOut && !stepRes.aborted)) {
          const preserveReason = await probePoolSwitchFailurePreservation(root, wtPath, generationId)
          if (preserveReason) {
            await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `${stepName}${why}时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId)
            controller?.reportCleanupVerification({
              cleaned: false,
              ownership: 'foreign',
              residue: [`目录 ${wtPath}`],
              summary: `复用池${stepName}${why}时现场已变动（${preserveReason}），保留目录`
            })
            return { status: 'aborted', reason: `复用池${stepName}${why}（现场已变动，保留目录）` }
          }
        }
        const ev = await evict(!preserveCheckOnFailedSwitch)
        controller?.reportCleanupVerification({
          cleaned: ev.cleaned,
          ownership: 'owned',
          residue: ev.residue,
          summary: ev.cleaned
            ? `复用池${stepName}${why}后已核验本人归属并回收工作树，无残留`
            : `复用池${stepName}${why}后已尝试回收，仍有残留：${ev.residue.join('、')}`
        })
        return { status: 'aborted', reason: `复用池${stepName}${why}` }
      }
      const cleanWatch = controller ? checkoutProgressWatch(removeTimeout, false, undefined, { controller, phaseLabel: '复用池清理旧文件' }) : undefined
      const cleaned = await runGit(wtPath, [...gitPerfArgs(false), 'clean', '-ffd', '-x', '--', ...managedAssetPathspecExcludes()], removeTimeout, undefined, true, cleanWatch)
      if (cleaned.timedOut || cleaned.aborted || controller?.aborted) return handleAbortedStep('清理', cleaned)
      if (!cleaned.ok) { await evict(); return { status: 'miss' } }
      try {
        fs.rmSync(path.join(wtPath, REPORTS_DIR_NAME), { recursive: true, force: true })
        fs.mkdirSync(path.join(wtPath, REPORTS_DIR_NAME), { recursive: true })
      } catch {}
      const switched = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'switch', '--progress', branch], timeoutMs, undefined, true, checkoutProgressWatch(timeoutMs, true, undefined, { controller, phaseLabel: '复用池切换分支' }))
      if (switched.timedOut || switched.aborted || controller?.aborted) return handleAbortedStep('切换分支', switched, true)
      if (!switched.ok) {
        const preserveReason = await probePoolSwitchFailurePreservation(root, wtPath, generationId)
        if (preserveReason) {
          await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `切换分支失败时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId)
          controller?.reportCleanupVerification({
            cleaned: false,
            ownership: 'foreign',
            residue: [`目录 ${wtPath}`],
            summary: `复用池切换分支失败时现场已变动（${preserveReason}），保留目录`
          })
        } else {
          const ev = await evict(false)
          controller?.reportCleanupVerification({
            cleaned: ev.cleaned,
            ownership: 'owned',
            residue: ev.residue,
            summary: ev.cleaned
              ? '复用池切换分支失败后已核验本人归属并回收工作树，无残留'
              : `复用池切换分支失败后已尝试回收，仍有残留：${ev.residue.join('、')}`
          })
        }
        if (controller?.aborted) {
          return { status: 'aborted', reason: `复用池切换分支后已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
        }
        const rechecked = await isBranchCheckedOut(root, branch)
        if (controller?.aborted) {
          return { status: 'aborted', reason: `复用池切换分支复查后已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
        }
        const stderrOccupied = BRANCH_CHECKED_OUT_ERR_RE.test(`${switched.stderr}\n${switched.stdout}`)
        if ((rechecked.ok && rechecked.checkedOut) || stderrOccupied) {
          return { status: 'occupied', reason: `分支 ${branch} 已被其他工作树检出` }
        }
        if (!rechecked.ok) {
          return { status: 'miss', stopScanning: true }
        }
        return { status: 'miss' }
      }
      let settled = await runGit(wtPath, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
      if (controller?.aborted) return handleAbortedStep('状态自洽核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
      if (!settled.ok || settled.stdout.trim()) {
        const resetRes = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'reset', '--hard', baseSha], timeoutMs, undefined, true, checkoutProgressWatch(timeoutMs, true, undefined, { controller, phaseLabel: '复用池重置分支' }))
        if (resetRes.timedOut || resetRes.aborted || controller?.aborted) return handleAbortedStep('重置分支', resetRes)
        if (!resetRes.ok) { await evict(); return { status: 'miss' } }
        settled = await runGit(wtPath, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
        if (controller?.aborted) return handleAbortedStep('重置后状态核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
        if (!settled.ok || settled.stdout.trim()) { await evict(); return { status: 'miss' } }
      }
      if (controller?.aborted) return handleAbortedStep('元数据落盘前', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
      const finalGenProblem = await verifyWorktreeGeneration(root, wtPath, generationId, branch)
      if (finalGenProblem) {
        await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `复用池交接前代际校验失败（${finalGenProblem}），脱池保留目录禁止强删`, ownerTaskId)
        return { status: 'miss', stopScanning: true }
      }
      if (controller?.aborted) return handleAbortedStep('交接前代际核验后', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
      const metadata: WorktreeInfo = {
        ownerTaskId,
        generationId,
        repoDir: root,
        path: wtPath,
        branch,
        baseSha,
        createdAt: Date.now(),
        cleanupStatus: 'active'
      }
      try { writeMetadata(metadata) } catch { await evict(); return { status: 'miss' } }
      return {
        status: 'reused',
        result: { path: wtPath, branch, metadata, pooled: true, ...(controller ? { monitorId: controller.monitorId } : {}) }
      }
    })
    if (outcome.status === 'reused' || outcome.status === 'aborted' || outcome.status === 'occupied' || (outcome.status === 'miss' && outcome.stopScanning)) return outcome
  }
  return { status: 'miss' }
}

// ---- worktree 稀疏检出（大仓建树提速：范围交队长界定，§6.2 三步） ----

/** 稀疏目录存在性校验：cone 模式对不存在的目录**静默接受**（实测 exit 0），圈错目录会被
 *  吞掉只建出半棵树——设稀疏范围前必须对基线树逐个核验。只认目录（tree 对象），路径
 *  指到文件同样拒。任一目录不存在 → 整单回落全量（§6.1），由调用方落注记，绝不拒单。 */
async function validateSparseDirs(repoDir: string, baseSha: string, dirs: string[]): Promise<{ ok: true; dirs: string[] } | { ok: false; reason: string }> {
  const rejected: string[] = []
  const roEnv = readOnlyGitEnv()
  for (const dir of dirs) {
    const probe = await runGit(repoDir, ['cat-file', '-t', `${baseSha}:${dir}`], 30000, roEnv)
    if (!probe.ok || probe.stdout.trim() !== 'tree') rejected.push(dir)
  }
  if (!rejected.length) return { ok: true, dirs }
  return { ok: false, reason: `稀疏检出目录在基线中不存在或不是目录（${rejected.join('、')}）` }
}

/** worktree 是否启用了稀疏检出：core.sparseCheckout 按 worktree 隔离存于 config.worktree，
 *  config 读取即探测、不碰 index。池化复用的安全闸——稀疏树换基线（switch/reset）会沿用
 *  旧稀疏配置物化出新基线的子集，交给全量单=缺文件、交给异范围稀疏单=错误范围。 */
async function isSparseWorktree(wtPath: string): Promise<boolean> {
  const probe = await runGit(wtPath, ['config', '--bool', 'core.sparseCheckout'], 15000, readOnlyGitEnv())
  return probe.ok && probe.stdout.trim() === 'true'
}

/** §6.2 三步的后两步：cone 模式设稀疏范围 → 正常检出（照常注入 checkout.workers）。
 *  任一步失败 → 回落全量：sparse-checkout disable 恢复全目录物化，reset --hard 兜底；
 *  回落也失败时 recovered=false，调用方按建树失败清残肢。 */
async function runSparseCheckoutSteps(
  wtPath: string,
  dirs: string[],
  checkoutTimeoutMs: number,
  progressWatch?: GitProgressWatchOptions
): Promise<{ ok: true } | { ok: false; recovered: boolean; reason: string; timedOut?: boolean; aborted?: boolean; treeKillConfirmed?: boolean }> {
  const stepWatch = progressWatch?.controller
    ? { ...progressWatch, fixedTimeout: true, phaseLabel: '设置稀疏检出范围' }
    : progressWatch
  const set = await runSparseSetCone(wtPath, dirs, checkoutTimeoutMs, stepWatch)
  if (set.timedOut || set.aborted || progressWatch?.controller?.aborted) {
    const reason = `git sparse-checkout set ${set.timedOut ? '超时' : '已中止'}：${(set.stderr || set.stdout).trim().slice(0, 300) || `exit ${set.code}`}`
    return { ok: false, recovered: false, reason, timedOut: set.timedOut, aborted: set.aborted || progressWatch?.controller?.aborted, treeKillConfirmed: set.treeKillConfirmed }
  }
  let checkout: GitCommandResult | null = null
  if (set.ok) {
    checkout = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'checkout', '--progress'], checkoutTimeoutMs, undefined, true, progressWatch)
    if (!checkout.timedOut && !checkout.aborted && checkout.ok) return { ok: true }
  }
  const reason = !set.ok
    ? `git sparse-checkout set 失败：${(set.stderr || set.stdout).trim().slice(0, 300) || `exit ${set.code}`}`
    : `稀疏检出${checkout!.timedOut ? `超时（${Math.round(checkoutTimeoutMs / 1000)}s）` : checkout!.aborted ? '已中止' : '失败'}：${(checkout!.stderr || checkout!.stdout).trim().slice(0, 300) || `exit ${checkout!.code}`}`
  if (checkout?.timedOut || checkout?.aborted || progressWatch?.controller?.aborted) {
    return {
      ok: false,
      recovered: false,
      reason,
      timedOut: checkout?.timedOut,
      aborted: checkout?.aborted || progressWatch?.controller?.aborted,
      treeKillConfirmed: checkout?.treeKillConfirmed
    }
  }
  const disableWatch = progressWatch?.controller
    ? { ...progressWatch, fixedTimeout: true, phaseLabel: '稀疏回落全量（disable）' }
    : progressWatch
  const disabled = await runGit(wtPath, [...gitPerfArgs(false), 'sparse-checkout', 'disable'], checkoutTimeoutMs, undefined, true, disableWatch)
  if (disabled.timedOut || disabled.aborted || progressWatch?.controller?.aborted) {
    return {
      ok: false,
      recovered: false,
      reason: `${reason}；回落 disable ${disabled.timedOut ? '超时' : '已中止'}`,
      timedOut: disabled.timedOut,
      aborted: disabled.aborted || progressWatch?.controller?.aborted,
      treeKillConfirmed: disabled.treeKillConfirmed
    }
  }
  const recoveredRun = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'reset', '--hard'], checkoutTimeoutMs, undefined, true, progressWatch)
  if (recoveredRun.timedOut || recoveredRun.aborted || progressWatch?.controller?.aborted) {
    return {
      ok: false,
      recovered: false,
      reason: `${reason}；回落 reset ${recoveredRun.timedOut ? '超时' : '已中止'}`,
      timedOut: recoveredRun.timedOut,
      aborted: recoveredRun.aborted || progressWatch?.controller?.aborted,
      treeKillConfirmed: recoveredRun.treeKillConfirmed
    }
  }
  return { ok: false, recovered: recoveredRun.ok, reason }
}

/** 为 worker 创建隔离 worktree（含独立分支）；失败返回 null（调用方 fail-closed 拒单，
 *  不再降级共享工作区——降级会让队员在旧基线上白写、并行队员互相踩）。onError（可选）
 *  逐次带回失败现场的 git 错误细节，供具名拒单文案使用。
 *  worktree add 走规模自适应超时 + 进程树击杀（worktreeAddTimeoutFor/killProcessTree）；
 *  超时（killed/SIGTERM）一律判失败并就地清残肢，绝不走「目录像合法 worktree 就当成功」容错
 *  任一失败时，归属无法核验的目录/注册/分支均保留并具名报告。 */
function preflightMonitorRejectReason(monitor?: WorktreeBuildMonitorContext): string | undefined {
  if (!monitor) return undefined
  if (monitor.manager?.isDisposed()) return 'disposed'
  if (monitor.signal?.aborted) return 'user-stop'
  if (monitor.isCallerActive) {
    let active = true
    try { active = monitor.isCallerActive() } catch { active = true }
    if (!active) return 'caller-inactive'
  }
  return undefined
}

function preflightAbortDecision(reason: string): WorktreeBuildAbortDecision {
  if (reason === 'caller-inactive') {
    return { exit: 'inactive', reasonCode: 'caller-inactive', endedBy: 'ownership', elapsedMs: 0, timedOut: false }
  }
  if (reason === 'user-stop') {
    return { exit: 'released', reasonCode: 'user-stop', endedBy: 'caller', elapsedMs: 0, timedOut: false }
  }
  return { exit: 'released', reasonCode: 'disposed', endedBy: 'manager', elapsedMs: 0, timedOut: false }
}

async function createWorktreeUnlocked(
  repoDir: string,
  name: string,
  baseBranch?: string,
  ownerTaskId = '',
  onError?: (message: string) => void,
  options: WorktreeCreateOptions = {}
): Promise<WorktreeCreateResult | null> {
  const fail = (message: string) => { try { onError?.(message) } catch {} }
  if (options.monitor?.manager?.isDisposed()) {
    try { options.onAborted?.(preflightAbortDecision('disposed')) } catch {}
    fail('建工作树在启动前已中止（disposed）')
    return null
  }
  if (!(await isGitRepo(repoDir)) || !validWorktreeName(name)) { fail(`非 git 仓库或 worktree 名非法（${name}）`); return null }
  const branch = `agentdeck/${name}`
  const gcd = (await git(repoDir, ['rev-parse', '--git-common-dir'])).trim()
  const gitDir = commonGitDir(repoDir, gcd)
  const root = path.dirname(gitDir)
  const worktreeDir = managedRoot(root)
  const wtPath = path.join(worktreeDir, name)
  if (!isWithin(worktreeDir, wtPath)) { fail(`worktree 路径越界（${wtPath}）`); return null }
  const baseSha = (await git(repoDir, ['rev-parse', baseBranch || 'HEAD'])).trim()
  if (!baseSha) { fail(`无法解析基线 ${baseBranch || 'HEAD'} 的提交`); return null }
  fs.mkdirSync(worktreeDir, { recursive: true })
  // 归属前置盘点：失败清理只回收本次尝试自己创建的资产。既存同名分支/目录是外部资产
  // （用户残留、预置分支、上一轮现场），删了等于替别人清场，且会让内置重试从"秒败拒单"
  // 变成"意外建树成功"——派单语义被静默改写（锁专项③回归的教训）
  const branchPreexisting = await branchExists(repoDir, branch)
  const dirPreexisting = pathEntryExists(wtPath)
  const rejectOccupiedTarget = (branchExistsNow: boolean, directoryExistsNow: boolean) => {
    if (!branchExistsNow && !directoryExistsNow) return false
    const occupiedLabel = branchExistsNow ? `托管分支已存在（${branch}）` : `worktree 目录已存在（${wtPath}）`
    fail(occupiedLabel)
    if (options.monitor?.onMonitorEvent) {
      emitWorktreeCleanupVerificationEvent({
        manager: options.monitor.manager,
        onMonitorEvent: options.monitor.onMonitorEvent,
        targetId: options.monitor.targetId ?? name,
        targetLabel: options.monitor.targetLabel ?? name,
        runId: options.monitor.identity?.runId,
        cause: 'preexisting-foreign',
        report: {
          cleaned: false,
          ownership: 'foreign',
          residue: [branchExistsNow ? `分支 ${branch}` : `目录 ${wtPath}`],
          summary: `${occupiedLabel}，属非本人或既存资产，拒绝接管且未执行清理`
        }
      })
    }
    return true
  }
  if (rejectOccupiedTarget(branchPreexisting, dirPreexisting)) {
    return null
  }
  const planned = options.addTimeoutMs !== undefined
    ? { timeoutMs: options.addTimeoutMs, fileCount: undefined as number | undefined, totalBytes: undefined as number | undefined }
    : await planWorktreeAddTimeout(root, repoDir, options.estimateFileCount)
  if (rejectOccupiedTarget(await branchExists(repoDir, branch), pathEntryExists(wtPath))) return null

  // 全程唯一建树监测控制器（池复用 + 稀疏三步 + 全量检出共享同一 owner，零双裁决者）
  const buildController = openWorktreeBuildMonitor({
    baseTimeoutMs: planned.timeoutMs,
    allowProgressExtension: options.addTimeoutMs === undefined,
    maxTimeoutMs: WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
    stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
    deferEndEvent: true
  }, {
    targetId: name,
    targetLabel: name,
    ...(options.monitor ?? {})
  })
  let buildOutcome: 'succeeded' | 'failed' | 'aborted' = 'failed'
  let buildDetail: string | undefined
  let abortedNotified = false
  const notifyIfAborted = () => {
    if (abortedNotified) return
    if (buildController.aborted && buildController.abortDecision) {
      abortedNotified = true
      try { options.onAborted?.(buildController.abortDecision) } catch {}
    }
  }

  // 建树成功的收尾尾段（代际/撤权裁决/系统目录排除/元数据/结果装配）：全量 add 与稀疏三步共用同一出口
  const finalizeCreatedWorktree = async (
    controller: WorktreeBuildController,
    extra: { sparse?: WorktreeSparseOutcome; sparseDirs?: string[]; existingGenerationId?: string } = {}
  ): Promise<WorktreeCreateResult | null> => {
    let generationId: string
    if (extra.existingGenerationId) {
      if (controller.aborted) {
        buildOutcome = 'aborted'
        buildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
        await safeVerifiedWorktreeRollback({
          repoDir, root, gitDir, wtPath, branch,
          generationId: extra.existingGenerationId,
          allowBranchDelete: !branchPreexisting,
          expectedBranchTipSha: baseSha,
          reasonPrefix: `建树收尾前已中止（${buildDetail}）`,
          controller,
          onCleanupResidue: options.onCleanupResidue,
          ownerTaskId,
          name
        })
        notifyIfAborted()
        fail(`建工作树在收尾前已中止（${buildDetail}）`)
        return null
      }
      const verifyProblem = await verifyWorktreeGeneration(root, wtPath, extra.existingGenerationId, branch)
      if (verifyProblem) {
        fail(`worktree 代际归属核验失败：${verifyProblem}`)
        await safeVerifiedWorktreeRollback({
          repoDir, root, gitDir, wtPath, branch,
          generationId: extra.existingGenerationId,
          allowBranchDelete: !branchPreexisting,
          expectedBranchTipSha: baseSha,
          reasonPrefix: '建树收尾阶段代际校验不符',
          controller,
          onCleanupResidue: options.onCleanupResidue,
          ownerTaskId,
          name
        })
        return null
      }
      generationId = extra.existingGenerationId
    } else {
      // 全量 add 已 exit 0：先以 wx 独占写入代际标记确认本目录确无既有代际（EEXIST 即 fail-closed 保留），
      // 再做下方同步撤权裁决，确保建树瞬间取消仍能凭本代凭据安全回收本人刚建出的目录与分支。
      const genRes = writeWorktreeGenerationDetailed(wtPath, gitDir)
      if (!genRes.ok) {
        // I16 Blocker 防线：代际标记写入失败（含 EEXIST 已有不同代际标记）绝不强删目录或分支，fail-closed 保留现场
        fail(`worktree Git 注册代际标记写入失败（${genRes.reason}）`)
        await safeVerifiedWorktreeRollback({
          repoDir, root, gitDir, wtPath, branch,
          unwrittenCode: genRes.code,
          allowBranchDelete: !branchPreexisting,
          expectedBranchTipSha: baseSha,
          reasonPrefix: '代际标记写入失败',
          controller,
          onCleanupResidue: options.onCleanupResidue,
          ownerTaskId,
          name
        })
        return null
      }
      generationId = genRes.generationId
    }
    // 代际核验/写标后、元数据落盘前再次同步裁决撤权：已撤权/中止绝不写入 sidecar 或交接成功
    if (controller.aborted) {
      buildOutcome = 'aborted'
      buildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
      await safeVerifiedWorktreeRollback({
        repoDir, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: !branchPreexisting,
        expectedBranchTipSha: baseSha,
        reasonPrefix: `建树落盘前已中止（${buildDetail}）`,
        controller,
        onCleanupResidue: options.onCleanupResidue,
        ownerTaskId,
        name
      })
      notifyIfAborted()
      fail(`建工作树在落盘前已中止（${buildDetail}）`)
      return null
    }
    // 把 worktree 目录从主仓库状态里排除，避免污染主目录的 status
    appendGitExcludes(gitDir, SYSTEM_SIDECAR_DIRS)
    const metadata: WorktreeInfo = {
      ownerTaskId,
      generationId,
      repoDir: root,
      path: wtPath,
      branch,
      baseSha,
      createdAt: Date.now(),
      cleanupStatus: 'active',
      // 稀疏生效范围落进元数据（回落全量不记）：子单失败回灌的扩圈提示据此发射（§7.2）
      ...(extra.sparseDirs?.length ? { sparseDirs: extra.sparseDirs } : {})
    }
    try { writeMetadata(metadata) } catch (e) {
      fail(`worktree 元数据写入失败: ${e instanceof Error ? e.message : String(e)}`)
      await safeVerifiedWorktreeRollback({
        repoDir, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: !branchPreexisting,
        expectedBranchTipSha: baseSha,
        reasonPrefix: '元数据写入失败',
        controller,
        onCleanupResidue: options.onCleanupResidue,
        ownerTaskId,
        name
      })
      return null
    }
    return {
      path: wtPath,
      branch,
      metadata,
      addTimeoutMs: planned.timeoutMs,
      monitorId: controller.monitorId,
      ...(planned.fileCount !== undefined ? { fileCount: planned.fileCount } : {}), ...(planned.totalBytes !== undefined ? { totalBytes: planned.totalBytes } : {}),
      ...(extra.sparse ? { sparse: extra.sparse } : {})
    }
  }

  try {
    if (buildController.aborted) {
      buildOutcome = 'aborted'
      buildDetail = buildController.abortDecision?.reasonCode ?? 'disposed'
      notifyIfAborted()
      fail(`建工作树在启动前已中止（${buildDetail}）`)
      return null
    }

    // 稀疏检出一批（§6.2 三步）：共享同一 buildController，取消/中止绝不回落全量
    let sparseOutcome: WorktreeSparseOutcome | undefined
    if (options.sparseDirs?.length) {
      const check = await validateSparseDirs(repoDir, baseSha, options.sparseDirs)
      if (buildController.aborted) {
        buildOutcome = 'aborted'
        buildDetail = buildController.abortDecision?.reasonCode ?? 'user-stop'
        notifyIfAborted()
        fail(`建工作树在稀疏校验后已中止（${buildDetail}）`)
        return null
      }
      if (check.ok) {
        const pooledSparse = await acquirePooledWorktree(root, name, branch, baseSha, ownerTaskId, planned.timeoutMs, options.onCleanupResidue, options.onPoolMiss, check.dirs, buildController)
        if (pooledSparse.status === 'reused') {
          buildOutcome = 'succeeded'
          return pooledSparse.result
        }
        if (pooledSparse.status === 'aborted') {
          buildOutcome = 'aborted'
          buildDetail = pooledSparse.reason
          notifyIfAborted()
          fail(pooledSparse.reason)
          return null
        }
        const runSparseAdd = () => runGit(
          repoDir,
          [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', '--no-checkout', '-b', branch, wtPath, ...(baseBranch ? [baseBranch] : [])],
          planned.timeoutMs,
          undefined,
          true,
          checkoutProgressWatch(planned.timeoutMs, options.addTimeoutMs === undefined, options.onCheckoutProgress, { controller: buildController, phaseLabel: '创建稀疏工作树骨架' })
        )
        const sparseAdded = options.runAddForTest ? await options.runAddForTest(runSparseAdd) : await runSparseAdd()
        if (sparseAdded.timedOut || sparseAdded.aborted || !sparseAdded.ok) {
          const cleaned = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, !branchPreexisting, !dirPreexisting)
          const killWarn = sparseAdded.treeKillConfirmed === false ? '（进程树终止未确认）' : ''
          buildController.reportCleanupVerification({
            cleaned: false,
            ownership: 'unverifiable',
            residue: cleaned.residue,
            summary: cleaned.residue.length
              ? `稀疏建树${sparseAdded.timedOut ? '超时' : sparseAdded.aborted ? '中止' : '失败'}${killWarn}后归属无法核验，保留现场未执行清理：${cleaned.residue.join('、')}`
              : `未发现可确认归属的残留，未执行清理${killWarn}`
          })
          if (cleaned.residue.length) {
            try { options.onCleanupResidue?.({ name, reason: `稀疏建树${sparseAdded.timedOut ? '超时' : sparseAdded.aborted ? '中止' : '失败'}${killWarn}后归属无法核验，保留现场：${cleaned.residue.join('、')}`, ownerTaskId }) } catch { /* 时间线出口失败不掩盖主失败 */ }
          }
          const detail = (sparseAdded.stderr || sparseAdded.stdout).trim().slice(0, 300) || `git worktree add --no-checkout exit ${sparseAdded.code}`
          buildOutcome = (sparseAdded.timedOut || sparseAdded.aborted || buildController.aborted) ? 'aborted' : 'failed'
          buildDetail = detail
          notifyIfAborted()
          fail(sparseAdded.timedOut
            ? `git worktree add --no-checkout 超时（${Math.round(planned.timeoutMs / 1000)}s）${cleaned.residue.length ? `；归属无法核验，现场保留：${cleaned.residue.join('、')}` : '；未发现可确认归属的残留，未执行清理'}；请重派`
            : `${detail}${cleaned.residue.length ? `；归属无法核验，现场保留：${cleaned.residue.join('、')}` : ''}`)
          return null
        }
        // 骨架已建成功：立即写入本次唯一代际归属凭据；若写入失败（如注册已存在代际标记）立刻 fail-closed 保留现场
        const skeletonGen = writeWorktreeGenerationDetailed(wtPath, gitDir)
        if (!skeletonGen.ok) {
          buildDetail = skeletonGen.reason
          fail(`稀疏骨架代际标记写入失败（${skeletonGen.reason}）`)
          await safeVerifiedWorktreeRollback({
            repoDir, root, gitDir, wtPath, branch,
            unwrittenCode: skeletonGen.code,
            allowBranchDelete: !branchPreexisting,
            expectedBranchTipSha: baseSha,
            reasonPrefix: '稀疏骨架代际标记写入失败',
            controller: buildController,
            onCleanupResidue: options.onCleanupResidue,
            ownerTaskId,
            name
          })
          return null
        }
        const sparseRun = await runSparseCheckoutSteps(
          wtPath,
          check.dirs,
          planned.timeoutMs,
          checkoutProgressWatch(planned.timeoutMs, options.addTimeoutMs === undefined, options.onCheckoutProgress, { controller: buildController, phaseLabel: '稀疏检出工作树' })
        )
        if (!sparseRun.ok && !sparseRun.recovered) {
          // 凭骨架成功时写入的代际标记重验本人归属：核验通过且树杀已确认才清理本人目录与未偏离基线的分支；
          // 现场若被替换或树杀未确认则严格 fail-closed 保留
          const rollback = await safeVerifiedWorktreeRollback({
            repoDir, root, gitDir, wtPath, branch,
            generationId: skeletonGen.generationId,
            allowBranchDelete: !branchPreexisting,
            expectedBranchTipSha: baseSha,
            treeKillConfirmed: sparseRun.treeKillConfirmed,
            reasonPrefix: sparseRun.aborted || sparseRun.timedOut ? '稀疏检出中止/超时' : '稀疏检出失败且回落全量失败',
            controller: buildController,
            onCleanupResidue: options.onCleanupResidue,
            ownerTaskId,
            name
          })
          buildOutcome = (buildController.aborted || sparseRun.aborted || sparseRun.timedOut) ? 'aborted' : 'failed'
          buildDetail = sparseRun.reason
          notifyIfAborted()
          fail(`稀疏检出失败且回落全量失败：${sparseRun.reason}${rollback.residue.length ? `；${rollback.summary}` : ''}`)
          return null
        }
        const created = await finalizeCreatedWorktree(buildController, {
          sparse: sparseRun.ok ? { status: 'applied', dirs: check.dirs } : { status: 'fallback', reason: sparseRun.reason },
          ...(sparseRun.ok ? { sparseDirs: check.dirs } : {}),
          existingGenerationId: skeletonGen.generationId
        })
        if (created) buildOutcome = 'succeeded'
        return created
      }
      sparseOutcome = { status: 'fallback', reason: check.reason }
    }

    // 池化复用先行：共享同一 buildController；中止/取消绝不当 pool miss 回落全量
    const pooled = await acquirePooledWorktree(root, name, branch, baseSha, ownerTaskId, planned.timeoutMs, options.onCleanupResidue, options.onPoolMiss, undefined, buildController)
    if (pooled.status === 'reused') {
      buildOutcome = 'succeeded'
      return sparseOutcome ? { ...pooled.result, sparse: sparseOutcome } : pooled.result
    }
    if (pooled.status === 'aborted') {
      buildOutcome = 'aborted'
      buildDetail = pooled.reason
      notifyIfAborted()
      fail(pooled.reason)
      return null
    }
    // 池非空经历异步复用尝试后才重查分支；池为空时入口刚核验过且零 await，避免在极短超时前多起一次 git 子进程
    const postPoolBranch = pooled.tried ? await branchExists(repoDir, branch) : false
    const postPoolDir = pathEntryExists(wtPath)
    if (postPoolBranch || postPoolDir) {
      const occupiedLabel = postPoolBranch ? `托管分支已存在（${branch}）` : `worktree 目录已存在（${wtPath}）`
      fail(occupiedLabel)
      buildController.reportCleanupVerification({
        cleaned: false,
        ownership: 'foreign',
        residue: [postPoolBranch ? `分支 ${branch}` : `目录 ${wtPath}`],
        summary: `${occupiedLabel}，属非本人或既存资产，拒绝接管且未执行清理`
      })
      buildDetail = occupiedLabel
      return null
    }

    const heavyFullCheckout = isLargeRepoScale(planned.fileCount ?? 0, planned.totalBytes)
    const runAdd = () => runGit(
      repoDir,
      [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', '-b', branch, wtPath, ...(baseBranch ? [baseBranch] : [])],
      planned.timeoutMs,
      undefined,
      true,
      checkoutProgressWatch(planned.timeoutMs, options.addTimeoutMs === undefined, options.onCheckoutProgress, { controller: buildController, phaseLabel: '检出隔离工作树' })
    )
    const gated = await withRepoCheckoutGate(
      root,
      heavyFullCheckout,
      () => options.runAddForTest ? options.runAddForTest(runAdd) : runAdd(),
      { onWaitStart: () => buildController.pause(), onAcquired: () => buildController.resume(), controller: buildController }
    )
    if (!gated.ok) {
      buildController.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: [],
        summary: `建树在检出排队门闩等待期间中止（${gated.abortReason}），未启动 git 检出且无残留`
      })
      buildOutcome = 'aborted'
      buildDetail = gated.abortReason
      notifyIfAborted()
      fail(`git worktree add 在检出队列中已中止（${gated.abortReason}）`)
      return null
    }
    const out = gated.value
    if (out.timedOut) {
      const cleaned = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, !branchPreexisting, !dirPreexisting)
      const killWarn = out.treeKillConfirmed === false ? '（进程树终止未确认）' : ''
      buildController.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: cleaned.residue,
        summary: cleaned.residue.length
          ? `建树超时${killWarn}后归属无法核验，保留现场未执行清理：${cleaned.residue.join('、')}`
          : `未发现可确认归属的残留，未执行清理${killWarn}`
      })
      if (cleaned.residue.length) {
        try { options.onCleanupResidue?.({ name, reason: `建树超时${killWarn}后归属无法核验，保留现场：${cleaned.residue.join('、')}`, ownerTaskId }) } catch { /* 时间线出口失败不掩盖主失败 */ }
      }
      const cleanupNote = cleaned.residue.length
        ? `；归属无法核验，现场保留：${cleaned.residue.join('、')}`
        : '；未发现可确认归属的残留，未执行清理'
      buildOutcome = 'aborted'
      notifyIfAborted()
      fail(`git worktree add 超时（${Math.round(Math.max(planned.timeoutMs, out.elapsedMs ?? 0) / 1000)}s${out.lastProgress ? `，停滞于 ${out.lastProgress.percent}% (${out.lastProgress.done}/${out.lastProgress.total})` : ''}）${cleanupNote}；请重派`)
      return null
    }
    if (out.aborted) {
      const cleaned = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, !branchPreexisting, !dirPreexisting)
      const killWarn = out.treeKillConfirmed === false ? '（进程树终止未确认）' : ''
      buildController.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: cleaned.residue,
        summary: cleaned.residue.length
          ? `建树中止（${out.abortReason ?? 'user-stop'}${killWarn}）后归属无法核验，保留现场未执行清理：${cleaned.residue.join('、')}`
          : `建树中止后未发现可确认归属的残留，未执行清理${killWarn}`
      })
      if (cleaned.residue.length) {
        try { options.onCleanupResidue?.({ name, reason: `建树中止${killWarn}后归属无法核验，保留现场：${cleaned.residue.join('、')}`, ownerTaskId }) } catch { /* 时间线出口失败不掩盖主失败 */ }
      }
      buildOutcome = 'aborted'
      buildDetail = out.abortReason ?? 'user-stop'
      notifyIfAborted()
      fail(`git worktree add 已中止（${out.abortReason ?? 'user-stop'}）${cleaned.residue.length ? `；归属无法核验，现场保留：${cleaned.residue.join('、')}` : '；未发现可确认归属的残留，未执行清理'}`)
      return null
    }
    if (!out.ok) {
      const cleaned = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, !branchPreexisting, !dirPreexisting)
      buildController.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: cleaned.residue,
        summary: cleaned.residue.length
          ? `建树失败后归属无法核验，保留现场未执行清理：${cleaned.residue.join('、')}`
          : '未发现可确认归属的残留，未执行清理'
      })
      if (cleaned.residue.length) {
        try { options.onCleanupResidue?.({ name, reason: `建树失败后归属无法核验，保留现场：${cleaned.residue.join('、')}`, ownerTaskId }) } catch { /* 时间线出口失败不掩盖主失败 */ }
      }
      const detail = (out.stderr || out.stdout).trim().slice(0, 300) || `git worktree add exit ${out.code}`
      buildDetail = detail
      fail(`${detail}${cleaned.residue.length ? `；归属无法核验，现场保留：${cleaned.residue.join('、')}` : ''}`)
      return null
    }
    const created = await finalizeCreatedWorktree(buildController, sparseOutcome ? { sparse: sparseOutcome } : {})
    if (created) buildOutcome = 'succeeded'
    return created
  } finally {
    notifyIfAborted()
    buildController.finish(buildOutcome, buildDetail)
  }
}

export async function createWorktree(
  repoDir: string,
  name: string,
  baseBranch?: string,
  ownerTaskId = '',
  onError?: (message: string) => void,
  options: WorktreeCreateOptions = {}
): Promise<WorktreeCreateResult | null> {
  if (options.monitor?.manager?.isDisposed()) {
    try { options.onAborted?.(preflightAbortDecision('disposed')) } catch {}
    try { onError?.('建工作树在启动前已中止（disposed）') } catch {}
    return null
  }
  if (!(await isGitRepo(repoDir)) || !validWorktreeName(name)) {
    return createWorktreeUnlocked(repoDir, name, baseBranch, ownerTaskId, onError, options)
  }
  const gcd = (await git(repoDir, ['rev-parse', '--git-common-dir'])).trim()
  const root = path.dirname(commonGitDir(repoDir, gcd))
  const targetPath = path.join(managedRoot(root), name)
  return withWorktreePathLock(targetPath, () => createWorktreeUnlocked(repoDir, name, baseBranch, ownerTaskId, onError, options))
}

/** 为领队创建检出**既有分支**（集成分支）的托管 worktree——不建新分支。
 *  与 createWorktree 同一登记/回收渠道（owner metadata + 删任务连带回收 + 启动清扫）；
 *  元数据写失败回滚 worktree 但**绝不删分支**：集成分支承载集成结果。
 *  同名目录已存在（上一轮集成建过）时，仅当它恰好检出目标分支才复用；失败返回 null。 */
export async function createWorktreeAtBranch(
  repoDir: string,
  name: string,
  branch: string,
  ownerTaskId = '',
  options: { allowPoolReuse?: boolean; monitor?: WorktreeBuildMonitorContext } = {}
): Promise<WorktreeCreateResult | null> {
  if (options.monitor?.manager?.isDisposed()) return null
  if (!(await isGitRepo(repoDir)) || !validWorktreeName(name) || !branch) return null
  const gcd = (await git(repoDir, ['rev-parse', '--git-common-dir'])).trim()
  const gitDir = commonGitDir(repoDir, gcd)
  const root = path.dirname(gitDir)
  const worktreeDir = managedRoot(root)
  const wtPath = path.join(worktreeDir, name)
  if (!isWithin(worktreeDir, wtPath)) return null
  const baseSha = (await git(root, ['rev-parse', '--verify', '--quiet', branch], 15000, readOnlyGitEnv())).trim()
  if (!baseSha) return null
  fs.mkdirSync(worktreeDir, { recursive: true })
  // 集成建树与 worker 建树同一规模档位：8 万文件仓 60s 固定超时必被检出击穿（残尸现场
  // 见 locked=initializing + index.lock），小仓维持 60s 基线不变
  const planned = await planWorktreeAddTimeout(root, root)
  const heavyCheckout = isLargeRepoScale(planned.fileCount ?? 0, planned.totalBytes)
  const controller = openWorktreeBuildMonitor({
    baseTimeoutMs: planned.timeoutMs,
    allowProgressExtension: true,
    maxTimeoutMs: WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
    stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
    deferEndEvent: true
  }, {
    targetId: name,
    targetLabel: `集成分支 ${branch}`,
    ...(options.monitor ?? {})
  })
  let outcome: 'succeeded' | 'failed' | 'aborted' = 'failed'
  let detail: string | undefined
  try {
    if (controller.aborted) {
      outcome = 'aborted'
      detail = controller.abortDecision?.reasonCode ?? 'disposed'
      return null
    }
    if (options.allowPoolReuse) {
      const pooled = await acquirePooledTreeForBranch(root, branch, baseSha, ownerTaskId, planned.timeoutMs, controller)
      if (pooled.status === 'reused') {
        outcome = 'succeeded'
        return pooled.result
      }
      if (pooled.status === 'occupied') {
        outcome = 'failed'
        detail = pooled.reason
        return null
      }
      if (pooled.status === 'aborted') {
        outcome = 'aborted'
        detail = pooled.reason
        return null
      }
    }
    const gated = await withRepoCheckoutGate(
      root,
      heavyCheckout,
      () => runGit(
        root,
        [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', wtPath, branch],
        planned.timeoutMs,
        undefined,
        true,
        checkoutProgressWatch(planned.timeoutMs, true, undefined, { controller, phaseLabel: `检出分支 ${branch}` })
      ),
      { onWaitStart: () => controller.pause(), onAcquired: () => controller.resume(), controller }
    )
    if (!gated.ok) {
      controller.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: [],
        summary: `集成工作树在检出排队门闩等待期间中止（${gated.abortReason}），未启动 git 检出且无残留`
      })
      outcome = 'aborted'
      detail = gated.abortReason
      return null
    }
    const added = gated.value
    if (added.timedOut || added.aborted) {
      const cleaned = await inspectWorktreeAddResidue(root, gitDir, wtPath, branch, false)
      const killWarn = added.treeKillConfirmed === false ? '（进程树终止未确认）' : ''
      controller.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: cleaned.residue,
        summary: cleaned.residue.length
          ? `集成工作树${added.timedOut ? '超时' : '中止'}${killWarn}后归属无法核验，保留现场未执行清理：${cleaned.residue.join('、')}`
          : `未发现可确认归属的残留，未执行清理${killWarn}`
      })
      if (cleaned.residue.length) console.warn(`[git] 集成 worktree ${added.timedOut ? '超时' : '中止'}${killWarn}后归属无法核验，保留现场（${wtPath}）：${cleaned.residue.join('、')}`)
      outcome = 'aborted'
      return null
    }
    if (!added.ok) {
      const retained = await inspectWorktreeAddResidue(root, gitDir, wtPath, branch, false)
      controller.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: retained.residue,
        summary: retained.residue.length
          ? `集成工作树建立失败后归属无法核验，保留现场未执行清理：${retained.residue.join('、')}`
          : '未发现可确认归属的残留，未执行清理'
      })
      if (retained.residue.length) console.warn(`[git] 集成 worktree 建立失败，归属无法核验，保留现场（${wtPath}）：${retained.residue.join('、')}`)
      detail = (added.stderr || added.stdout).trim().slice(0, 240)
      return null
    }
    const genRes = writeWorktreeGenerationDetailed(wtPath, gitDir)
    if (!genRes.ok) {
      // I16 Blocker 防线：代际标记写入失败绝不强删目录，fail-closed 保留现场
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        unwrittenCode: genRes.code,
        allowBranchDelete: false,
        reasonPrefix: '集成工作树代际标记写入失败',
        controller,
        ownerTaskId,
        name
      })
      detail = genRes.reason
      return null
    }
    const generationId = genRes.generationId
    if (controller.aborted) {
      outcome = 'aborted'
      detail = controller.abortDecision?.reasonCode ?? 'user-stop'
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: false,
        reasonPrefix: `集成工作树元数据落盘前已中止（${detail}）`,
        controller,
        ownerTaskId,
        name
      })
      return null
    }
    appendGitExcludes(gitDir, SYSTEM_SIDECAR_DIRS)
    const metadata: WorktreeInfo = {
      ownerTaskId,
      generationId,
      repoDir: root,
      path: wtPath,
      branch,
      baseSha,
      createdAt: Date.now(),
      cleanupStatus: 'active'
    }
    try { writeMetadata(metadata) } catch {
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: false,
        reasonPrefix: '集成工作树元数据写入失败',
        controller,
        ownerTaskId,
        name
      })
      return null
    }
    outcome = 'succeeded'
    return { path: wtPath, branch, metadata, monitorId: controller.monitorId }
  } finally {
    controller.finish(outcome, detail)
  }
}

export interface WorktreeReopenOptions {
  /** 子单原始生效的稀疏目录范围（保留 cone 一致性） */
  sparseDirs?: string[]
  /** 子单原始领队基线回放摘要（随元数据延续，集成注记口径不断裂） */
  replay?: WorktreeInfo['replay']
  /** true = 后端 resumeSessionId 强绑定原 cwd（如 claude）：原路径被他单占用时必须诚实拒绝 */
  requireSamePath?: boolean
  /** 统一监测器上下文（M7：接宿主 MonitorManager('worktree-build') 与四阶段可见状态） */
  monitor?: WorktreeBuildMonitorContext
}

export type WorktreeReopenResult =
  | { ok: true; path: string; branch: string; metadata: WorktreeInfo; reusedSamePath: boolean; pooled: boolean; monitorId?: string }
  | { ok: false; reason: string; occupiedByOther?: boolean }

async function addWorktreeAtExistingBranch(
  root: string,
  gitDir: string,
  wtPath: string,
  branch: string,
  effectiveBaseSha: string,
  ownerTaskId: string,
  planned: { timeoutMs: number; fileCount?: number; totalBytes?: number },
  sparseDirs?: string[],
  replay?: WorktreeInfo['replay'],
  controllerOrMonitor?: WorktreeBuildController | WorktreeBuildMonitorContext
): Promise<{ ok: true; path: string; branch: string; metadata: WorktreeInfo; monitorId?: string } | { ok: false; reason: string }> {
  const heavyCheckout = !sparseDirs?.length && isLargeRepoScale(planned.fileCount ?? 0, planned.totalBytes)
  const addArgs = sparseDirs?.length
    ? [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', '--no-checkout', wtPath, branch]
    : [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', wtPath, branch]
  const isParentController = !!controllerOrMonitor && typeof (controllerOrMonitor as WorktreeBuildController).finish === 'function'
  const ownedController = isParentController
    ? undefined
    : openWorktreeBuildMonitor({
        baseTimeoutMs: planned.timeoutMs,
        allowProgressExtension: true,
        maxTimeoutMs: WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
        stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
        deferEndEvent: true
      }, {
        targetId: path.basename(wtPath),
        targetLabel: `重开工作树 ${branch}`,
        ...((controllerOrMonitor as WorktreeBuildMonitorContext | undefined) ?? {})
      })
  const controller = isParentController ? (controllerOrMonitor as WorktreeBuildController) : ownedController!
  let outcome: 'succeeded' | 'failed' | 'aborted' = 'failed'
  let detail: string | undefined
  try {
    if (controller.aborted) {
      outcome = 'aborted'
      detail = controller.abortDecision?.reasonCode ?? 'disposed'
      return { ok: false, reason: `重开子单工作树已中止（${detail}）` }
    }
    const gated = await withRepoCheckoutGate(
      root,
      heavyCheckout,
      () => runGit(
        root,
        addArgs,
        planned.timeoutMs,
        undefined,
        true,
        checkoutProgressWatch(planned.timeoutMs, true, undefined, { controller, phaseLabel: sparseDirs?.length ? '重开稀疏工作树骨架' : `重开工作树 ${branch}` })
      ),
      { onWaitStart: () => controller.pause(), onAcquired: () => controller.resume(), controller }
    )
    if (!gated.ok) {
      controller.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: [],
        summary: `重开子单工作树在检出排队门闩等待期间中止（${gated.abortReason}），未启动 git 检出且无残留`
      })
      outcome = 'aborted'
      detail = gated.abortReason
      return { ok: false, reason: `重开子单工作树已中止（${gated.abortReason}）` }
    }
    const added = gated.value
    if (added.timedOut || added.aborted || !added.ok) {
      const cleaned = await inspectWorktreeAddResidue(root, gitDir, wtPath, branch, false)
      const killWarn = added.treeKillConfirmed === false ? '（进程树终止未确认）' : ''
      controller.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: cleaned.residue,
        summary: cleaned.residue.length
          ? `重开子单工作树${added.timedOut ? '超时' : added.aborted ? '中止' : '失败'}${killWarn}后归属无法核验，保留现场：${cleaned.residue.join('、')}`
          : `未发现可确认归属的残留，未执行清理${killWarn}`
      })
      detail = added.timedOut
        ? `git worktree add 超时（${Math.round(Math.max(planned.timeoutMs, added.elapsedMs ?? 0) / 1000)}s${added.lastProgress ? `，停滞于 ${added.lastProgress.percent}% (${added.lastProgress.done}/${added.lastProgress.total})` : ''}）`
        : added.aborted
          ? `git worktree add 已中止（${added.abortReason ?? 'user-stop'}）`
          : ((added.stderr || added.stdout).trim().slice(0, 240) || `git worktree add exit ${added.code}`)
      outcome = (added.timedOut || added.aborted) ? 'aborted' : 'failed'
      return { ok: false, reason: `重开子单工作树失败：${detail}${cleaned.residue.length ? `（残留：${cleaned.residue.join('、')}）` : ''}` }
    }
    let appliedSparse: string[] | undefined
    let skeletonGenerationId: string | undefined
    if (sparseDirs?.length) {
      const skelGen = writeWorktreeGenerationDetailed(wtPath, gitDir)
      if (!skelGen.ok) {
        await safeVerifiedWorktreeRollback({
          repoDir: root, root, gitDir, wtPath, branch,
          unwrittenCode: skelGen.code,
          allowBranchDelete: false,
          reasonPrefix: '重开稀疏骨架代际标记写入失败',
          controller,
          ownerTaskId,
          name: path.basename(wtPath)
        })
        detail = skelGen.reason
        return { ok: false, reason: `重开稀疏工作树失败：${skelGen.reason}` }
      }
      skeletonGenerationId = skelGen.generationId
      const sparseRun = await runSparseCheckoutSteps(wtPath, sparseDirs, planned.timeoutMs, checkoutProgressWatch(planned.timeoutMs, true, undefined, { controller, phaseLabel: '重开稀疏检出' }))
      if (!sparseRun.ok && !sparseRun.recovered) {
        await safeVerifiedWorktreeRollback({
          repoDir: root, root, gitDir, wtPath, branch,
          generationId: skeletonGenerationId,
          allowBranchDelete: false,
          treeKillConfirmed: sparseRun.treeKillConfirmed,
          reasonPrefix: sparseRun.aborted || sparseRun.timedOut ? '重开稀疏检出中止/超时' : '重开稀疏工作树失败且回落全量失败',
          controller,
          ownerTaskId,
          name: path.basename(wtPath)
        })
        outcome = (controller.aborted || sparseRun.aborted || sparseRun.timedOut) ? 'aborted' : 'failed'
        detail = sparseRun.reason
        return { ok: false, reason: `重开稀疏工作树失败且回落全量失败：${sparseRun.reason}` }
      }
      if (sparseRun.ok) appliedSparse = [...sparseDirs]
    }
    if (controller.aborted) {
      outcome = 'aborted'
      detail = controller.abortDecision?.reasonCode ?? 'user-stop'
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        generationId: skeletonGenerationId,
        allowBranchDelete: false,
        reasonPrefix: `重开工作树收尾前已中止（${detail}）`,
        controller,
        ownerTaskId,
        name: path.basename(wtPath)
      })
      return { ok: false, reason: `重开子单工作树已中止（${detail}）` }
    }
    appendGitExcludes(gitDir, SYSTEM_SIDECAR_DIRS)
    let generationId: string
    if (skeletonGenerationId) {
      const verifyProblem = await verifyWorktreeGeneration(root, wtPath, skeletonGenerationId, branch)
      if (verifyProblem) {
        await safeVerifiedWorktreeRollback({
          repoDir: root, root, gitDir, wtPath, branch,
          generationId: skeletonGenerationId,
          allowBranchDelete: false,
          reasonPrefix: '重开工作树收尾代际核验不符',
          controller,
          ownerTaskId,
          name: path.basename(wtPath)
        })
        return { ok: false, reason: `重开子单工作树失败：代际核验不符（${verifyProblem}）` }
      }
      generationId = skeletonGenerationId
    } else {
      const genRes = writeWorktreeGenerationDetailed(wtPath, gitDir)
      if (!genRes.ok) {
        // I16 Blocker 防线：代际标记写入失败绝不强删目录，fail-closed 保留现场
        await safeVerifiedWorktreeRollback({
          repoDir: root, root, gitDir, wtPath, branch,
          unwrittenCode: genRes.code,
          allowBranchDelete: false,
          reasonPrefix: '重开工作树无法写入世代标记',
          controller,
          ownerTaskId,
          name: path.basename(wtPath)
        })
        detail = genRes.reason
        return { ok: false, reason: `重开子单工作树失败：${genRes.reason}` }
      }
      generationId = genRes.generationId
    }
    if (controller.aborted) {
      outcome = 'aborted'
      detail = controller.abortDecision?.reasonCode ?? 'user-stop'
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: false,
        reasonPrefix: `重开工作树元数据落盘前已中止（${detail}）`,
        controller,
        ownerTaskId,
        name: path.basename(wtPath)
      })
      return { ok: false, reason: `重开子单工作树已中止（${detail}）` }
    }
    const metadata: WorktreeInfo = {
      ownerTaskId,
      generationId,
      repoDir: root,
      path: wtPath,
      branch,
      baseSha: effectiveBaseSha,
      createdAt: Date.now(),
      cleanupStatus: 'active',
      ...(appliedSparse?.length ? { sparseDirs: appliedSparse } : {}),
      ...(replay ? { replay } : {})
    }
    try {
      writeMetadata(metadata)
    } catch (e) {
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: false,
        reasonPrefix: '重开工作树元数据写入失败',
        controller,
        ownerTaskId,
        name: path.basename(wtPath)
      })
      return { ok: false, reason: `重开子单工作树失败：元数据写入异常（${e instanceof Error ? e.message : String(e)}）` }
    }
    outcome = 'succeeded'
    return { ok: true, path: wtPath, branch, metadata, monitorId: controller.monitorId }
  } finally {
    ownedController?.finish(outcome, detail)
  }
}

/**
 * 为领队追问既有隔离 worktree 子单重新检出该子单的工作分支：
 * 0. 原路径仍归属本子单且已检出该分支 → 就地复用（零检出开销，cwd 不变）；
 * 1. 原路径正在同仓复用池内空闲 → 原路秒级 switch 回该分支（cwd 不变，保护 Claude 等按 cwd 索引会话的后端）；
 * 2. 原路径目录已不存在（如池满被回收） → 在原路径重新 `worktree add` 该分支（cwd 仍不变）；
 * 3. 原路径已被同轮其他派单占用 → `requireSamePath=true` 时诚实拒绝；否则另开托管目录（优先复用池）检出该分支。
 * 全程保留子单初始 `baseSha`（以及 `sparseDirs`/`replay`），确保累计 diff 摘录与最终集成口径一致。
 */
export async function reopenWorktreeForBranch(
  repoDir: string,
  preferredPath: string,
  branch: string,
  originalBaseSha: string,
  ownerTaskId: string,
  options: WorktreeReopenOptions = {}
): Promise<WorktreeReopenResult> {
  if (options.monitor?.manager?.isDisposed()) {
    return { ok: false, reason: '重开子单工作树在启动前已中止（disposed）' }
  }
  if (!(await isGitRepo(repoDir))) return { ok: false, reason: '仓库目录不是有效的 Git 仓库' }
  if (!branch?.trim() || !ownerTaskId?.trim() || !preferredPath?.trim()) {
    return { ok: false, reason: '缺少重开工作树必需的分支、路径或归属任务标识' }
  }
  const gcd = (await git(repoDir, ['rev-parse', '--git-common-dir'])).trim()
  if (!gcd) return { ok: false, reason: '无法定位仓库公共 .git 目录' }
  const gitDir = commonGitDir(repoDir, gcd)
  const root = path.dirname(gitDir)
  const worktreeDir = managedRoot(root)
  const resolvedPreferred = path.resolve(preferredPath)
  if (!isWithin(worktreeDir, resolvedPreferred)) {
    return { ok: false, reason: '原工作树路径不在托管工作树目录内，拒绝重开' }
  }
  const branchTipSha = (await git(root, ['rev-parse', '--verify', '--quiet', branch], 15000, readOnlyGitEnv())).trim()
  if (!branchTipSha) {
    return { ok: false, reason: `子单工作分支 ${branch} 已不存在或已清理，无法在原分支上继续追问` }
  }
  const effectiveBaseSha = originalBaseSha?.trim() || branchTipSha
  const sparseDirs = options.sparseDirs?.length ? [...options.sparseDirs] : undefined
  const sparseRequest = !!sparseDirs?.length
  fs.mkdirSync(worktreeDir, { recursive: true })
  const planned = await planWorktreeAddTimeout(root, root)
  const removeTimeout = await planGitOpTimeout(root, 'remove')
  const statusTimeout = await planGitOpTimeout(root, 'status')

  const preferredOutcome = await withWorktreePathLock(resolvedPreferred, async (): Promise<WorktreeReopenResult | 'occupied'> => {
    const entryKey = worktreePathKey(resolvedPreferred)
    const pool = worktreePoolByRepo.get(worktreePathKey(root))
    const inPool = !!pool?.has(entryKey)
    const preferredName = path.basename(resolvedPreferred)

    // Path 0：原路径仍归属本子单、未入池且检出目标分支 → 就地复用
    if (!inPool && fs.existsSync(resolvedPreferred)) {
      const existingMeta = readMetadataFile(metadataFile(root, preferredName))
      if (
        existingMeta
        && existingMeta.ownerTaskId === ownerTaskId
        && existingMeta.branch === branch
        && existingMeta.generationId
        && !(await verifyWorktreeGeneration(root, resolvedPreferred, existingMeta.generationId, branch))
      ) {
        const curBranch = await currentBranch(resolvedPreferred)
        if (curBranch === branch) {
          const rejectReason = preflightMonitorRejectReason(options.monitor)
          if (rejectReason) {
            return { ok: false, reason: `重开子单工作树在就地刷新前已中止（${rejectReason}）` }
          }
          const refreshed: WorktreeInfo = {
            ...existingMeta,
            ownerTaskId,
            repoDir: root,
            path: resolvedPreferred,
            branch,
            baseSha: effectiveBaseSha,
            cleanupStatus: 'active',
            cleanupReason: undefined,
            cleanedAt: undefined,
            ...(sparseDirs ? { sparseDirs } : {}),
            ...(options.replay ? { replay: options.replay } : {})
          }
          try {
            writeMetadata(refreshed)
            return { ok: true, path: resolvedPreferred, branch, metadata: refreshed, reusedSamePath: true, pooled: false }
          } catch (e) {
            return { ok: false, reason: `原工作树元数据刷新失败：${e instanceof Error ? e.message : String(e)}` }
          }
        }
      }
    }

    // 进入需写盘检出路径：在 Path 1/2/3 内共享单一 controller（零双裁决者）
    let reopenController: WorktreeBuildController | undefined
    const ensureReopenController = () => {
      if (!reopenController) {
        reopenController = openWorktreeBuildMonitor({
          baseTimeoutMs: planned.timeoutMs,
          allowProgressExtension: true,
          maxTimeoutMs: WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
          stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
          deferEndEvent: true
        }, {
          targetId: preferredName,
          targetLabel: `重开工作树 ${branch}`,
          ...(options.monitor ?? {})
        })
      }
      return reopenController
    }
    let preferredBuildOutcome: 'succeeded' | 'failed' | 'aborted' = 'failed'
    let preferredBuildDetail: string | undefined
    try {
      // Path 1：原路径正在池内空闲 → 原路秒级 switch 回目标分支（cwd 不变）
      if (inPool && pool) {
        const controller = ensureReopenController()
        if (controller.aborted) {
          preferredBuildOutcome = 'aborted'
          preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'disposed'
          return { ok: false, reason: `重开子单工作树在启动前已中止（${preferredBuildDetail}）` }
        }
        const branchOccupied = await isBranchCheckedOut(root, branch)
        if (controller.aborted) {
          preferredBuildOutcome = 'aborted'
          preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
          return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
        }
        if (branchOccupied.ok && branchOccupied.checkedOut) {
          preferredBuildOutcome = 'failed'
          preferredBuildDetail = `分支 ${branch} 已被其他工作树检出`
          return { ok: false, reason: `重开子单工作树失败：${preferredBuildDetail}` }
        }
        if (!branchOccupied.ok) {
          preferredBuildOutcome = 'failed'
          preferredBuildDetail = `无法核验分支 ${branch} 检出状态`
          return { ok: false, reason: `重开子单工作树失败：${preferredBuildDetail}` }
        }
        const poolEntry = pool.get(entryKey)
        const verified = poolEntry ? await verifyPoolEntryForAcquisition(root, poolEntry) : { ok: false, metadata: null, canMarkSidecarFailed: false, reason: '池条目已移出' }
        const validRepo = verified.ok && !!verified.generationId && !!verified.metadata && (await isGitRepo(resolvedPreferred))
        if (!validRepo || !verified.generationId || !verified.metadata) {
          pool.delete(entryKey)
          if (poolEntry) {
            await retainUnverifiablePoolEntry(root, resolvedPreferred, verified.canMarkSidecarFailed ? verified.metadata : null, verified.reason || '非 Git 仓库', ownerTaskId)
          }
        } else {
          const entrySparse = await isSparseWorktree(resolvedPreferred)
          if (controller.aborted) {
            preferredBuildOutcome = 'aborted'
            preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
            return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
          }
          // 首次写操作（git clean）前零额外异步窗口复验入池凭据（含零 await 磁盘同步终检），阻断探测期代际换手误清他人未跟踪文件
          const preWriteVerified = pool.has(entryKey)
            ? await verifyPoolEntryForAcquisition(root, poolEntry!)
            : { ok: false, metadata: null, canMarkSidecarFailed: false, reason: '池条目已在写前移出' }
          if (controller.aborted) {
            preferredBuildOutcome = 'aborted'
            preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
            return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
          }
          const syncVerified = preWriteVerified.ok && pool.has(entryKey)
            ? verifyPoolEntryDiskSync(root, poolEntry!)
            : preWriteVerified
          if (!syncVerified.ok || !syncVerified.generationId || !syncVerified.metadata) {
            pool.delete(entryKey)
            await retainUnverifiablePoolEntry(root, resolvedPreferred, syncVerified.canMarkSidecarFailed ? syncVerified.metadata : null, syncVerified.reason || '写前池代际复验失败', ownerTaskId)
            preferredBuildOutcome = 'failed'
            preferredBuildDetail = syncVerified.reason || '写前池代际复验失败'
            return { ok: false, reason: `重开子单工作树失败：${preferredBuildDetail}` }
          }
          const poolMetadata = syncVerified.metadata
          const generationId = syncVerified.generationId
          pool.delete(entryKey)
          const evictPoolTree = async (forceEvict = true): Promise<{ cleaned: boolean; residue: string[] }> => {
            const rec = await reclaimWorktreeUnlocked(resolvedPreferred, { force: forceEvict, expectedOwnerTaskId: WORKTREE_POOL_OWNER, expectedGenerationId: generationId }).catch(() => ({ ok: false, residue: [`目录 ${resolvedPreferred}`] }))
            const residue = [...(rec.residue ?? (!rec.ok ? [`目录 ${resolvedPreferred}`] : []))]
            return { cleaned: residue.length === 0, residue }
          }
          const abortPath1 = async (stepName: string, stepRes: GitCommandResult, preserveCheckOnFailedSwitch = false): Promise<WorktreeReopenResult> => {
            const why = stepRes.timedOut ? '超时' : `中止（${stepRes.abortReason ?? controller.abortDecision?.reasonCode ?? 'user-stop'}）`
            preferredBuildOutcome = 'aborted'
            preferredBuildDetail = `${stepName}${why}`
            if (stepRes.treeKillConfirmed === false) {
              await retainUnverifiablePoolEntry(root, resolvedPreferred, poolMetadata, `重开池${stepName}${why}后进程树未能确认完全终止，保留现场禁止逐出`, ownerTaskId)
              controller.reportCleanupVerification({
                cleaned: false,
                ownership: 'unverifiable',
                residue: [`目录 ${resolvedPreferred}`],
                summary: `重开工作树${stepName}${why}但进程树未能确认完全终止，保留现场禁止逐出或回落`
              })
              return { ok: false, reason: `重开子单工作树${stepName}${why}且进程树未确认终止` }
            }
            if (preserveCheckOnFailedSwitch && !(stepRes.ok && !stepRes.timedOut && !stepRes.aborted)) {
              const preserveReason = await probePoolSwitchFailurePreservation(root, resolvedPreferred, generationId)
              if (preserveReason) {
                await retainUnverifiablePoolEntry(root, resolvedPreferred, poolMetadata, `重开池${stepName}${why}时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId)
                controller.reportCleanupVerification({
                  cleaned: false,
                  ownership: 'foreign',
                  residue: [`目录 ${resolvedPreferred}`],
                  summary: `重开工作树${stepName}${why}时现场已变动（${preserveReason}），保留目录`
                })
                return { ok: false, reason: `重开子单工作树${stepName}${why}（现场已变动，保留目录）` }
              }
            }
            const ev = await evictPoolTree(!preserveCheckOnFailedSwitch)
            controller.reportCleanupVerification({
              cleaned: ev.cleaned,
              ownership: 'owned',
              residue: ev.residue,
              summary: ev.cleaned
                ? `重开工作树${stepName}${why}后已核验本人归属并回收目录，无残留`
                : `重开工作树${stepName}${why}后仍有残留：${ev.residue.join('、')}`
            })
            return { ok: false, reason: `重开子单工作树${stepName}${why}` }
          }
          if (entrySparse !== sparseRequest) {
            await evictPoolTree()
          } else {
            const cleanWatch = checkoutProgressWatch(removeTimeout, false, undefined, { controller, phaseLabel: '复用池清理原路径' })
            const cleaned = await runGit(resolvedPreferred, [...gitPerfArgs(false), 'clean', '-ffd', '-x', '--', ...managedAssetPathspecExcludes()], removeTimeout, undefined, true, cleanWatch)
            if (cleaned.timedOut || cleaned.aborted || controller.aborted) return abortPath1('清理', cleaned)
            if (!cleaned.ok) {
              await evictPoolTree()
            } else {
              try {
                fs.rmSync(path.join(resolvedPreferred, REPORTS_DIR_NAME), { recursive: true, force: true })
                fs.mkdirSync(path.join(resolvedPreferred, REPORTS_DIR_NAME), { recursive: true })
              } catch {}
              const switched = await runGit(resolvedPreferred, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'switch', '--progress', branch], planned.timeoutMs, undefined, true, checkoutProgressWatch(planned.timeoutMs, true, undefined, { controller, phaseLabel: '复用池检回原分支' }))
              if (switched.timedOut || switched.aborted || controller.aborted) return abortPath1('检回原分支', switched, true)
              if (!switched.ok) {
                const preserveReason = await probePoolSwitchFailurePreservation(root, resolvedPreferred, generationId)
                if (preserveReason) {
                  await retainUnverifiablePoolEntry(root, resolvedPreferred, poolMetadata, `重开池检回原分支失败时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId)
                  controller.reportCleanupVerification({
                    cleaned: false,
                    ownership: 'foreign',
                    residue: [`目录 ${resolvedPreferred}`],
                    summary: `重开工作树检回原分支失败时现场已变动（${preserveReason}），保留目录`
                  })
                } else {
                  const ev = await evictPoolTree(false)
                  controller.reportCleanupVerification({
                    cleaned: ev.cleaned,
                    ownership: 'owned',
                    residue: ev.residue,
                    summary: ev.cleaned
                      ? '重开工作树检回原分支失败后已核验本人归属并回收目录，无残留'
                      : `重开工作树检回原分支失败后仍有残留：${ev.residue.join('、')}`
                  })
                }
                if (controller.aborted) {
                  preferredBuildOutcome = 'aborted'
                  preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
                  return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
                }
                const rechecked = await isBranchCheckedOut(root, branch)
                if (controller.aborted) {
                  preferredBuildOutcome = 'aborted'
                  preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
                  return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
                }
                const stderrOccupied = BRANCH_CHECKED_OUT_ERR_RE.test(`${switched.stderr}\n${switched.stdout}`)
                if ((rechecked.ok && rechecked.checkedOut) || stderrOccupied) {
                  preferredBuildOutcome = 'failed'
                  preferredBuildDetail = `分支 ${branch} 已被其他工作树检出`
                  return { ok: false, reason: `重开子单工作树失败：${preferredBuildDetail}` }
                }
                if (!rechecked.ok) {
                  preferredBuildOutcome = 'failed'
                  preferredBuildDetail = `无法核验分支 ${branch} 检出状态`
                  return { ok: false, reason: `重开子单工作树失败：${preferredBuildDetail}` }
                }
              } else {
                let sparseOk = true
                if (sparseRequest && sparseDirs) {
                  const current = await sparseCheckoutList(resolvedPreferred)
                  if (controller.aborted) return abortPath1('稀疏范围检查', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                  if (!current || !sameSparseDirs(current, sparseDirs)) {
                    const set = await runSparseSetCone(resolvedPreferred, sparseDirs, removeTimeout, checkoutProgressWatch(removeTimeout, false, undefined, { controller, phaseLabel: '复用池重设稀疏范围' }))
                    if (set.timedOut || set.aborted || controller.aborted) return abortPath1('重设稀疏范围', set)
                    if (!set.ok) sparseOk = false
                  }
                }
                let settled = sparseOk
                  ? await runGit(resolvedPreferred, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
                  : null
                if (controller.aborted) return abortPath1('状态自洽核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                if (sparseOk && (!settled?.ok || settled.stdout.trim())) {
                  const resetRes = await runGit(resolvedPreferred, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'reset', '--hard', branchTipSha], planned.timeoutMs, undefined, true, checkoutProgressWatch(planned.timeoutMs, true, undefined, { controller, phaseLabel: '复用池重置原分支' }))
                  if (resetRes.timedOut || resetRes.aborted || controller.aborted) return abortPath1('重置原分支', resetRes)
                  if (!resetRes.ok) {
                    sparseOk = false
                  } else {
                    settled = await runGit(resolvedPreferred, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
                    if (controller.aborted) return abortPath1('重置后状态核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                  }
                }
                if (controller.aborted) return abortPath1('状态自洽核验后', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                if (!sparseOk || !settled?.ok || settled.stdout.trim()) {
                  await evictPoolTree()
                } else {
                  if (controller.aborted) return abortPath1('元数据落盘前', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                  const finalGenProblem = await verifyWorktreeGeneration(root, resolvedPreferred, generationId, branch)
                  if (finalGenProblem) {
                    await retainUnverifiablePoolEntry(root, resolvedPreferred, poolMetadata, `重开池交接前代际校验失败（${finalGenProblem}），脱池保留目录禁止强删`, ownerTaskId)
                    preferredBuildOutcome = 'failed'
                    preferredBuildDetail = finalGenProblem
                    return { ok: false, reason: `重开子单工作树失败：${finalGenProblem}` }
                  }
                  if (controller.aborted) return abortPath1('交接前代际核验后', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                  const metadata: WorktreeInfo = {
                    ownerTaskId,
                    generationId,
                    repoDir: root,
                    path: resolvedPreferred,
                    branch,
                    baseSha: effectiveBaseSha,
                    createdAt: Date.now(),
                    cleanupStatus: 'active',
                    ...(sparseDirs ? { sparseDirs } : {}),
                    ...(options.replay ? { replay: options.replay } : {})
                  }
                  try {
                    writeMetadata(metadata)
                    preferredBuildOutcome = 'succeeded'
                    return { ok: true, path: resolvedPreferred, branch, metadata, reusedSamePath: true, pooled: true, monitorId: controller.monitorId }
                  } catch {
                    await evictPoolTree()
                  }
                }
              }
            }
          }
        }
      }

      // Path 2：原路径目录当前空闲（池满已回收或刚逐出） → 原路径重建，共享同一 controller
      if (!pathEntryExists(resolvedPreferred)) {
        const controller = ensureReopenController()
        if (controller.aborted) {
          preferredBuildOutcome = 'aborted'
          preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'disposed'
          return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
        }
        const added = await addWorktreeAtExistingBranch(root, gitDir, resolvedPreferred, branch, effectiveBaseSha, ownerTaskId, planned, sparseDirs, options.replay, controller)
        if (!added.ok) {
          preferredBuildOutcome = controller.aborted ? 'aborted' : 'failed'
          preferredBuildDetail = added.reason
          return added
        }
        preferredBuildOutcome = 'succeeded'
        return { ok: true, path: added.path, branch: added.branch, metadata: added.metadata, reusedSamePath: true, pooled: false, monitorId: controller.monitorId }
      }

      // Path 3：原路径正被他单占用
      return 'occupied'
    } finally {
      reopenController?.finish(preferredBuildOutcome, preferredBuildDetail)
    }
  })

  if (preferredOutcome !== 'occupied') return preferredOutcome

  if (options.requireSamePath) {
    return {
      ok: false,
      occupiedByOther: true,
      reason: '原工作树目录已被同轮其他派单占用，当前后端不支持切换工作目录恢复会话；请改用 agentdeck_dispatch_worker 派发新单，或在下一轮单独追问。'
    }
  }

  // 非 cwd 强绑定后端：另开托管目录（全量复用池 + 备用目录新建共享同一 altController，零双裁决者）
  const altName = `${path.basename(resolvedPreferred).slice(0, 64)}_f${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`
  const altPath = path.join(worktreeDir, altName)
  if (!validWorktreeName(altName) || !isWithin(worktreeDir, altPath)) {
    return { ok: false, reason: '无法生成合法的备用工作树路径' }
  }
  const altController = openWorktreeBuildMonitor({
    baseTimeoutMs: planned.timeoutMs,
    allowProgressExtension: true,
    maxTimeoutMs: WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
    stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
    deferEndEvent: true
  }, {
    targetId: altName,
    targetLabel: `备用重开工作树 ${branch}`,
    ...(options.monitor ?? {})
  })
  let altOutcome: 'succeeded' | 'failed' | 'aborted' = 'failed'
  let altDetail: string | undefined
  try {
    if (altController.aborted) {
      altOutcome = 'aborted'
      altDetail = altController.abortDecision?.reasonCode ?? 'disposed'
      return { ok: false, reason: `重开备用工作树在启动前已中止（${altDetail}）` }
    }
    if (!sparseRequest) {
      const pooledAlt = await acquirePooledTreeForBranch(root, branch, branchTipSha, ownerTaskId, planned.timeoutMs, altController)
      if (pooledAlt.status === 'occupied') {
        altOutcome = 'failed'
        altDetail = pooledAlt.reason
        return { ok: false, reason: `重开备用工作树失败：${pooledAlt.reason}` }
      }
      if (pooledAlt.status === 'aborted') {
        altOutcome = 'aborted'
        altDetail = pooledAlt.reason
        return { ok: false, reason: `重开备用工作树失败：${pooledAlt.reason}` }
      }
      if (pooledAlt.status === 'reused') {
        const metadata: WorktreeInfo = {
          ...pooledAlt.result.metadata,
          baseSha: effectiveBaseSha,
          ...(options.replay ? { replay: options.replay } : {})
        }
        if (altController.aborted) {
          altOutcome = 'aborted'
          altDetail = altController.abortDecision?.reasonCode ?? 'user-stop'
          await reclaimWorktree(pooledAlt.result.path, { force: true, expectedOwnerTaskId: ownerTaskId, expectedGenerationId: pooledAlt.result.metadata.generationId }).catch(() => {})
          return { ok: false, reason: `重开备用工作树在落盘前已中止（${altDetail}）` }
        }
        try {
          writeMetadata(metadata)
          altOutcome = 'succeeded'
          return { ok: true, path: pooledAlt.result.path, branch, metadata, reusedSamePath: false, pooled: true, monitorId: altController.monitorId }
        } catch {
          await reclaimWorktree(pooledAlt.result.path, { force: true, expectedOwnerTaskId: ownerTaskId, expectedGenerationId: pooledAlt.result.metadata.generationId }).catch(() => {})
        }
      }
    }
    return await withWorktreePathLock(altPath, async () => {
      const added = await addWorktreeAtExistingBranch(root, gitDir, altPath, branch, effectiveBaseSha, ownerTaskId, planned, sparseDirs, options.replay, altController)
      if (!added.ok) {
        altOutcome = altController.aborted ? 'aborted' : 'failed'
        altDetail = added.reason
        return added
      }
      altOutcome = 'succeeded'
      return { ok: true, path: added.path, branch: added.branch, metadata: added.metadata, reusedSamePath: false, pooled: false, monitorId: altController.monitorId }
    })
  } finally {
    altController.finish(altOutcome, altDetail)
  }
}

/** 计算两次提交之间的简洁改动统计（供子单追问回灌展示本轮增量改动） */
export async function gitRangeStat(
  wtDir: string,
  fromRef: string,
  toRef = 'HEAD',
  maxLines = 30,
  maxChars = 800
): Promise<{ ok: boolean; stat: string; truncated: boolean }> {
  if (!wtDir || !fromRef) return { ok: false, stat: '', truncated: false }
  const statusTimeout = await planGitOpTimeout(wtDir, 'status')
  const res = await runGit(wtDir, [...gitPerfArgs(), 'diff', '--no-ext-diff', '--no-textconv', '--stat', `${fromRef}..${toRef}`], statusTimeout, readOnlyGitEnv(), true)
  if (!res.ok) return { ok: false, stat: '', truncated: false }
  const lines = res.stdout.replace(/\n$/, '').split('\n').filter((line) => line.trim() !== '')
  if (!lines.length) return { ok: true, stat: '', truncated: false }
  const kept: string[] = []
  let used = 0
  let truncated = false
  for (const line of lines) {
    if (kept.length >= maxLines || used + line.length + 1 > maxChars) {
      truncated = kept.length < lines.length
      break
    }
    kept.push(line)
    used += line.length + 1
  }
  return { ok: true, stat: kept.join('\n'), truncated }
}

export interface DiffNameOnlyResult {
  ok: boolean
  paths: string[]
  reason?: string
}

/** 只读计算两个提交之间的全部改动文件路径（仓库相对正斜杠路径；禁用重命名检测使重命名天然拆成新旧两条路径）。
 *  用于 C v1 回灌越界清单实算（baseSha → branchHead），沿用只读命令的 fscache 约定与 NUL 严格校验。 */
export async function diffNameOnlyBetween(
  repoDir: string,
  baseSha: string,
  headSha: string
): Promise<DiffNameOnlyResult> {
  const dir = repoDir?.trim()
  const base = baseSha?.trim()
  const head = headSha?.trim()
  if (!dir || !base || !head) {
    return { ok: false, paths: [], reason: '缺少仓库路径或对比提交 SHA' }
  }
  if (base.startsWith('-') || head.startsWith('-')) {
    return { ok: false, paths: [], reason: '提交引用格式非法' }
  }
  const timeout = await planGitOpTimeout(dir, 'status')
  const res = await runGitWithLockRetry(
    dir,
    [
      ...gitPerfArgs(true),
      'diff',
      '--no-relative',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      '--name-only',
      '-z',
      base,
      head,
      '--'
    ],
    timeout,
    readOnlyGitEnv(),
    true
  )
  if (!res.ok) {
    return { ok: false, paths: [], reason: gitError(res) }
  }
  if (res.stdout !== '' && !res.stdout.endsWith('\0')) {
    return { ok: false, paths: [], reason: 'git diff 输出未以 NUL 正常结束，疑似截断' }
  }
  if (res.stdout.includes('\ufffd')) {
    return { ok: false, paths: [], reason: 'git diff 路径包含无法解码的字符' }
  }
  const paths = res.stdout === '' ? [] : res.stdout.slice(0, -1).split('\0').filter(Boolean)
  return { ok: true, paths }
}

// ---- 队员终态回灌的改动摘录（只读；集成期 commitAll 在循环后才跑，反馈时全是未提交改动） ----

export interface WorktreeChangeDigest {
  ok: boolean
  branch: string
  /** diff 基线（worktree 创建点的 baseSha；缺失时退回 HEAD） */
  baseSha: string
  stat: string
  statTruncated: boolean
  /** `--name-status` 改动清单：A/M/D/R 逐文件一行，二进制文件也占一行——diff 摘录
   *  被文本改动挤掉时，二进制/删除等改动仍凭这份清单可见 */
  nameStatus: string
  nameStatusTruncated: boolean
  diff: string
  diffTruncated: boolean
  untracked: string[]
  untrackedTruncated: boolean
  reason?: string
}

export interface WorktreeChangeDigestBudgets {
  /** diff 摘要字符预算（超限按行截断并留标记） */
  diffChars: number
  /** 文件清单行数上限 */
  statLines: number
  /** 文件清单字符预算（超长路径的清单也要截） */
  statChars: number
  /** 未跟踪文件名数量上限 */
  untrackedNames: number
  /** name-status 清单行数上限（缺省 40） */
  nameStatusLines?: number
}

/** 对 worktree 基线 sha 做 `git diff`（覆盖已暂存+未暂存的已跟踪改动）并列出未跟踪文件。
 *  全程只读；任何 git 失败都降级为 ok:false——回灌绝不因摘录失败而阻塞。 */
export async function worktreeChangeDigest(
  wtDir: string,
  meta: Pick<WorktreeInfo, 'branch' | 'baseSha'>,
  budgets: WorktreeChangeDigestBudgets
): Promise<WorktreeChangeDigest> {
  const empty = (reason: string): WorktreeChangeDigest => ({
    ok: false, branch: meta?.branch ?? '', baseSha: meta?.baseSha ?? '',
    stat: '', statTruncated: false, nameStatus: '', nameStatusTruncated: false,
    diff: '', diffTruncated: false, untracked: [], untrackedTruncated: false, reason
  })
  if (!wtDir) return empty('no workdir')
  const baseRef = meta?.baseSha || 'HEAD'
  const statusTimeout = await planGitOpTimeout(wtDir, 'status')
  const roEnv = readOnlyGitEnv()
  const perf = gitPerfArgs()
  const [stat, diff, nameStatus, untracked] = await Promise.all([
    runGit(wtDir, [...perf, 'diff', '--no-ext-diff', '--no-textconv', '--stat', baseRef], statusTimeout, roEnv, true),
    runGit(wtDir, [...perf, 'diff', '--no-ext-diff', '--no-textconv', baseRef], statusTimeout, roEnv, true),
    runGit(wtDir, [...perf, 'diff', '--no-ext-diff', '--no-textconv', '--name-status', baseRef], statusTimeout, roEnv, true),
    runGit(wtDir, [...perf, 'ls-files', '--others', '--exclude-standard', '-z'], statusTimeout, roEnv, true)
  ])
  if (!stat.ok || !diff.ok || !nameStatus.ok) return empty(gitError(!stat.ok ? stat : !diff.ok ? diff : nameStatus))
  const untrackedPaths = untracked.ok ? untracked.stdout.split('\0').filter(Boolean) : []
  const cutLines = (text: string, maxLines: number, maxChars: number): { text: string; truncated: boolean } => {
    const lines = text.replace(/\n$/, '').split('\n').filter((line) => line.trim() !== '')
    const kept: string[] = []
    let used = 0
    let truncated = false
    for (const line of lines) {
      if (kept.length >= maxLines || used + line.length + 1 > maxChars) {
        truncated = kept.length < lines.length
        break
      }
      kept.push(line)
      used += line.length + 1
    }
    return { text: kept.join('\n'), truncated }
  }
  const cutDiff = (text: string): { text: string; truncated: boolean } => {
    if (text.length <= budgets.diffChars) return { text: text.replace(/\n$/, ''), truncated: false }
    const head = text.slice(0, budgets.diffChars)
    const boundary = head.lastIndexOf('\n')
    return { text: (boundary > 0 ? head.slice(0, boundary) : head).replace(/\n$/, ''), truncated: true }
  }
  const statCut = cutLines(stat.stdout, budgets.statLines, budgets.statChars)
  const nameStatusCut = cutLines(nameStatus.stdout, budgets.nameStatusLines ?? 40, Number.MAX_SAFE_INTEGER)
  const diffCut = cutDiff(diff.stdout)
  return {
    ok: true,
    branch: meta?.branch ?? '',
    baseSha: baseRef,
    stat: statCut.text,
    statTruncated: statCut.truncated,
    nameStatus: nameStatusCut.text,
    nameStatusTruncated: nameStatusCut.truncated,
    diff: diffCut.text,
    diffTruncated: diffCut.truncated,
    untracked: untrackedPaths.slice(0, budgets.untrackedNames),
    untrackedTruncated: untrackedPaths.length > budgets.untrackedNames
  }
}

/** commitAll 的可观测形态：failed 把「git 操作层失败」从「无改动」（committed/failed 双
 *  false）里分离出来并带原因——调用方据此落具名时间线注记与报告标记，绝不静默丢成果。 */
export interface CommitAllResult {
  /** true = 有改动且提交成功 */
  committed: boolean
  /** true = 提交尝试失败（非仓库/status 盘点/add/暂存/commit 任一步 git 失败）；false 且 committed=false = 无可提交改动 */
  failed: boolean
  /** failed 时的失败原因（时间线注记/报告标记文案） */
  reason: string
}

/** 常见生成物的排除规则。首字母写成 [x] 通配：字面路径命中 .gitignore 时 `git add` 会以 exit 1 拒绝，
 *  导致装过依赖的隔离树无法落盘；通配形式不触发该检查，排除范围不变。 */
export const GENERATED_EXCLUDES: readonly string[] = [
  ...['[_]_pycache__', '[n]ode_modules', '[d]ist', '[b]uild'].flatMap(name => [`:(exclude,glob)${name}`, `:(exclude,glob)${name}/**`]),
  ':(exclude)*.pyc'
]

/** 把 workdir 里所有改动（含未跟踪）提交到当前分支；agent 身份。
 *  稀疏树必须 `add -A --sparse`：cone 外的队员成果会被 skip-worktree 位拦下——git 2.49
 *  实测不带该旗标整个 add 以 exit 1 拒收（范围内改动也一起进不了提交，调用方再无视
 *  返回值就是「队员写出 scope 外文件 → 成果全丢」）；`--sparse` 全收且不扩 cone
 *  （sparse-checkout list 复验不变）。非稀疏树不加旗标，行为与旧版逐字节一致。 */
export async function commitAllDetailed(workdir: string, taskId: string, expected?: WorktreeInfo): Promise<CommitAllResult> {
  return withWorktreePathLock(workdir, () => commitManagedChanges(workdir, taskId, expected))
}

async function commitManagedChanges(workdir: string, taskId: string, expected?: WorktreeInfo): Promise<CommitAllResult> {
  if (!(await isGitRepo(workdir))) return { committed: false, failed: true, reason: 'not a git repository' }
  const managed = await resolveManagedWorktree(workdir)
  const metadata = managed?.metadata
  const branch = await probeCurrentBranch(workdir)
  if (!metadata || !sameWorktreePath(metadata.path, workdir) || !branch.ok || !branch.branch?.startsWith(MANAGED_BRANCH_PREFIX) || branch.branch !== metadata.branch) {
    return { committed: false, failed: true, reason: '拒绝在非托管工作分支自动提交' }
  }
  const ref = `refs/heads/${metadata.branch}`
  if (expected && (metadata.ownerTaskId !== (expected.ownerTaskId || taskId) || expected.branch !== metadata.branch
    || !sameWorktreePath(expected.path, workdir) || (expected.generationId && expected.generationId !== metadata.generationId))) {
    return { committed: false, failed: true, reason: '工作树归属或代际已变化，拒绝自动提交' }
  }
  const before = await branchHead(workdir, ref)
  if (!before) return { committed: false, failed: true, reason: '无法确认隔离分支基线' }
  const statusTimeout = await planGitOpTimeout(workdir, 'status')
  const perf = gitPerfArgs()
  // 三态彻底化：status 盘点走可检查退出状态的结果通道——git() 失败返空串在旧写法里
  // 与「无改动」不可区分（索引锁竞争/磁盘故障被静默当成零改动跳过提交=成果滞留现场），
  // 盘点失败一律归入 failed 三态带原因上报，绝不冒充「无可提交改动」
  const statusProbe = await runGitWithLockRetry(workdir, [...perf, 'status', '--porcelain'], statusTimeout, readOnlyGitEnv(), true)
  if (!statusProbe.ok) return { committed: false, failed: true, reason: gitError(statusProbe) }
  if (!statusProbe.stdout.trim()) return { committed: false, failed: false, reason: '' }
  const sparse = await isSparseWorktree(workdir)
  // 排除常见生成物（worker 运行时产生的缓存/构建产物）；此 git 不支持 :! 简写，用长格式
  const added = await runGit(workdir, ['add', '-A', ...(sparse ? ['--sparse'] : []), '--', '.', ...GENERATED_EXCLUDES], statusTimeout, undefined, true)
  let addedFinal = added
  if (!addedFinal.ok && isGitLockError(addedFinal)) {
    addedFinal = await runGitWithLockRetry(workdir, ['add', '-A', ...(sparse ? ['--sparse'] : []), '--', '.', ...GENERATED_EXCLUDES], statusTimeout, undefined, true)
  }
  if (!addedFinal.ok) return { committed: false, failed: true, reason: gitError(addedFinal) }
  const staged = await runGitWithLockRetry(workdir, [...perf, 'diff', '--cached', '--name-only'], statusTimeout, readOnlyGitEnv(), true)
  if (!staged.ok) return { committed: false, failed: true, reason: gitError(staged) }
  if (!staged.stdout.trim()) return { committed: false, failed: false, reason: '' }
  const commitTimeout = await planGitOpTimeout(workdir, 'merge')
  const tree = await runGitWithLockRetry(workdir, ['write-tree'], commitTimeout, undefined, true)
  if (!tree.ok) return { committed: false, failed: true, reason: gitError(tree) }
  const message = /^t_[a-z0-9]+_[a-f0-9]{12}$/.test(taskId) ? `agentdeck: snapshot ${taskId}` : 'agentdeck: snapshot'
  const snapshot = await runGitWithLockRetry(workdir, [...AGENT_GIT_IDENTITY, 'commit-tree', tree.stdout.trim(), '-p', before, '-m', message], commitTimeout, undefined, true)
  if (!snapshot.ok) return { committed: false, failed: true, reason: gitError(snapshot) }
  const committed = await runGitWithLockRetry(workdir, ['update-ref', '--no-deref', ref, snapshot.stdout.trim(), before], commitTimeout, undefined, true)
  if (!committed.ok) return { committed: false, failed: true, reason: gitError(committed) }
  return { committed: true, failed: false, reason: '' }
}

/** 把 workdir 里所有改动（含未跟踪）提交到当前分支；agent 身份；无改动返回 false。
 *  布尔形态供既有消费方（smoke 直连契约冻结）；需要区分失败原因的调用方走 commitAllDetailed。 */
export async function commitAll(workdir: string, message: string): Promise<boolean> {
  return (await commitAllDetailed(workdir, message)).committed
}

// ---- 队员报告全文副本（主仓库根 .agentdeck-reports/，摘要回灌之外的持久全文通道） ----

/** 报告副本目录名（统一落主仓库根；info/exclude 忽略，不污染 status） */
export const REPORTS_DIR_NAME = '.agentdeck-reports'

/** 主仓库根解析（worktree 内外一致；非仓库返回 null） */
export async function resolveRepositoryRoot(workdir: string): Promise<string | null> {
  if (!workdir) return null
  return repositoryRoot(workdir)
}

/** 把一份队员报告全文写进主仓库根的报告目录；返回副本绝对路径，失败返回 null（best-effort，
 *  绝不阻塞回灌主链路）。worktree 内写入同样归位主仓库根（git-common-dir 解析）——
 *  领队续链切到托管 worktree 后副本不再散落在随时可能被回收的 worktree 里。
 *  同名单被后到的终态覆盖，文件头自带 runId 防串轮。 */
export async function writeReportCopy(leaderWorkdir: string, childId: string, markdown: string, turnSuffix = ''): Promise<string | null> {
  if (!leaderWorkdir || !childId || !markdown.trim()) return null
  try {
    const root = (await repositoryRoot(leaderWorkdir)) ?? leaderWorkdir
    if (await isGitRepo(root)) {
      const gcd = (await git(root, ['rev-parse', '--git-common-dir'])).trim()
      if (gcd) appendGitExcludes(commonGitDir(root, gcd), SYSTEM_SIDECAR_DIRS)
    }
    const dir = path.join(root, REPORTS_DIR_NAME)
    fs.mkdirSync(dir, { recursive: true })
    const safeSuffix = /^__t\d+$/.test(turnSuffix) ? turnSuffix : ''
    const file = path.join(dir, `${childId}${safeSuffix}.md`)
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, markdown)
    fs.renameSync(tmp, file)
    return file
  } catch {
    return null
  }
}

/** 按领队 cwd 重算副本相对指引（worktree 内的领队拿到 `../.agentdeck-reports/<id>.md` 形态） */
export function reportCopyRelPath(leaderWorkdir: string, copyAbsPath: string): string {
  return path.relative(path.resolve(leaderWorkdir), path.resolve(copyAbsPath)).split(path.sep).join('/')
}

/** 报告副本 GC（挂线一/二共用）：按任务 id 清掉对应副本文件（含追问轮次后缀 `__tN.md`）；幂等，缺失忽略。返回删除的绝对路径。
 *  仓库集合按 uniquePathsByKey 折叠去重：同一仓库的别名写法不重复遍历、不重复删除。 */
export function deleteReportCopies(repoDirs: readonly (string | undefined | null)[], taskIds: readonly string[]): string[] {
  const removed: string[] = []
  const idSet = new Set(taskIds.filter(Boolean))
  if (!idSet.size) return removed
  for (const root of uniquePathsByKey(repoDirs)) {
    const dir = path.join(root, REPORTS_DIR_NAME)
    let entries: fs.Dirent[] = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const baseId = entry.name.slice(0, -3).replace(/__t\d+$/, '')
      if (!idSet.has(baseId)) continue
      const file = path.join(dir, entry.name)
      try { fs.unlinkSync(file); removed.push(file) } catch { /* 缺失或不可删：幂等跳过 */ }
    }
  }
  return removed
}

/** 报告副本 GC（挂线三：启动清扫）：孤儿副本（任务已不在册）删除，在册副本保留（兼容 `__tN` 追问轮次后缀）。
 *  repoDir 可以是主仓库根或任一 worktree（统一归位主仓库根解析）。 */
export async function sweepReportCopies(
  repoDir: string,
  keepTaskId: (taskId: string) => boolean
): Promise<{ removed: string[]; kept: number }> {
  const root = (await resolveRepositoryRoot(repoDir)) ?? repoDir
  const dir = path.join(root, REPORTS_DIR_NAME)
  let entries: fs.Dirent[] = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return { removed: [], kept: 0 } }
  const removed: string[] = []
  let kept = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const id = entry.name.slice(0, -3).replace(/__t\d+$/, '')
    if (!id || keepTaskId(id)) { kept++; continue }
    try { fs.unlinkSync(path.join(dir, entry.name)); removed.push(entry.name) } catch { /* 不可删留下轮 */ }
  }
  return { removed, kept }
}

// ---- 子单基线回放（B：领队未提交增量进子单，multica「工作区即状态」不变量的移植） ----

/** 回放增量体量闸：文件数与总体积上限（对齐 multica 的 untracked replayable 检查） */
export const REPLAY_MAX_FILES = 2000
export const REPLAY_MAX_BYTES = 200 * 1024 * 1024

export interface BaselineReplayResult {
  /** applied = 已回放并改写子分支基线；skipped = 领队无未提交增量（零开销路径）；
   *  refused = 采集/应用失败或体量超限（调用方具名拒建单，不静默） */
  status: 'applied' | 'skipped' | 'refused'
  /** applied 时的回放提交（子分支新 tip，digest/集成以它为基线） */
  commitSha: string
  /** 回放增量文件数（已跟踪改动 + 未跟踪；UI 说明「含领队回放基线 N 文件」用） */
  files: number
  /** 计入体量闸的新增 blob 总字节（未跟踪文件及发生变化的原暂存新增文件） */
  bytes: number
  reason: string
  /** true = 回放期间检测到非预期并发提交或代际变化，已 fail-closed 保留工作树与分支现场（调用方严禁 force 强删） */
  scenePreserved?: boolean
}

export interface BaselineReplayTestHooks {
  postSoftResetStatusResult?: (result: GitCommandResult) => GitCommandResult
}

export interface BaselineReplayOptions {
  /** 子单稀疏检出的生效范围（cone 目录前缀；调用方仅在建树侧 applied 时传入）：
   *  §6.3 关键点——范围外路径在稀疏树里带 skip-worktree 位，回放增量触达时 cherry-pick
   *  会留「index 已改、工作树未物化」暗坑；回放前把增量触达目录与范围取并集重设 cone。
   *  缺省（全量单）不进并集路径，行为零变化。 */
  sparseDirs?: string[]
  /** 建树返回的独立出生归属凭据（托管路径必传，I16）：
   *  回放首个子侧写操作（含 sparse-checkout set）与每一次 CAS 前严格按出生凭据核验，
   *  绝不从现场已切走的分支或篡改后的 sidecar 反向生成授权。 */
  expectedWorktree?: {
    repoDir: string
    branch: string
    generationId: string
    ownerTaskId: string
  }
}

/** §6.3 回放并集：增量触达路径里稀疏范围未覆盖的部分，取所在目录（cone 目录前缀）补进
 *  范围——返回并集后的完整 cone 清单（sparse-checkout set 语义是整体替换，必须传全量）；
 *  全部已覆盖时返回 undefined（不重设）。覆盖判定：根文件 cone 恒物化；路径在范围目录内、
 *  或所在目录是某范围目录的祖先（cone 模式把祖先目录的直接文件恒物化）都算已覆盖。 */
function sparseUnionDirs(changedRelPaths: Iterable<string>, sparseDirs: string[]): string[] | undefined {
  const additions = new Set<string>()
  for (const rel of changedRelPaths) {
    const cut = rel.lastIndexOf('/')
    if (cut < 0) continue
    const dir = rel.slice(0, cut)
    if (sparseDirs.some((d) => dir === d || dir.startsWith(`${d}/`) || d.startsWith(`${dir}/`))) continue
    additions.add(dir)
  }
  if (!additions.size) return undefined
  return [...new Set([...sparseDirs, ...additions])]
}

const replayRefused = (reason: string, scenePreserved = false): BaselineReplayResult => ({
  status: 'refused',
  commitSha: '',
  files: 0,
  bytes: 0,
  reason,
  ...(scenePreserved ? { scenePreserved: true } : {})
})
const replaySkipped = (reason: string): BaselineReplayResult => ({ status: 'skipped', commitSha: '', files: 0, bytes: 0, reason })

function splitUntracked(stdout: string): string[] {
  return stdout.split('\0').filter(Boolean).filter((rel) => !SYSTEM_SIDECAR_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`) || rel.startsWith(`${dir}\\`)))
}

function replayParentIssue(workdir: string, rel: string, allowMissing: boolean): string | undefined {
  const components = rel.split('/')
  if (components.some((component) => !component || component === '.' || component === '..')) return `回放路径格式异常（${rel}），拒绝回放`
  let parent = workdir
  for (const component of components.slice(0, -1)) {
    parent = path.join(parent, component)
    let info: fs.Stats
    try { info = fs.lstatSync(parent) }
    catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      return `无法核验回放路径父目录（${rel}），拒绝回放`
    }
    if (info.isSymbolicLink()) return `回放增量含软链父目录（${rel}），拒绝回放`
    if (!info.isDirectory()) return `回放路径父级不是目录（${rel}），拒绝回放`
  }
  return undefined
}

function pathspecExcludes(): string[] {
  // glob 形态：直接点名被忽略目录本身会触发 git 的 ignored-paths 报错（exit 1），
  // glob 深度形态不会——与 multica 的 snapshot excludes 同一写法
  return SYSTEM_SIDECAR_DIRS.flatMap((dir) => [`:(exclude,glob)**/${dir}/**`])
}

/** 池复用清理的 pathspec 豁免只保托管资产（.agentdeck-worktrees 嵌套托管树）——
 *  报告目录（.agentdeck-reports）不豁免：换基线复用即换任务，上一任务的报告内容
 *  必须随 clean -x 离场（目录本身由复用路径清后重建保约定），旧任务文件不得泄入
 *  新子单目录。 */
function managedAssetPathspecExcludes(): string[] {
  return SYSTEM_SIDECAR_DIRS.filter((dir) => dir !== REPORTS_DIR_NAME).flatMap((dir) => [`:(exclude,glob)**/${dir}/**`])
}

function gitBlobSizes(workdir: string, objectIds: string[], env: NodeJS.ProcessEnv): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    const child = execFile('git', ['-C', workdir, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
      { timeout: 30000, windowsHide: true, env }, (error, stdout, stderr) => {
        resolve({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? error?.message ?? ''), code: !error ? 0 : typeof error.code === 'number' ? error.code : -1 })
      })
    child.stdin?.on('error', () => {})
    child.stdin?.end(`${objectIds.join('\n')}\n`)
  })
}

/**
 * 把领队工作区的未提交增量（已跟踪改动 + 未提交文件）回放进刚建好的子 worktree：
 * 私有临时 index（GIT_INDEX_FILE 指向副本）上 add -A → write-tree → commit-tree
 * （parent = 子基线 sha）→ 子 worktree cherry-pick --no-commit 应用 → reset --soft
 * 推进子分支到回放提交。全程不碰领队 index/工作区/refs，零 stash 零 reset 用户区。
 *
 * 锁加固：全部 git 调用注入 GIT_OPTIONAL_LOCKS=0（只读命令不再 opportunistic 拿
 * index 锁，领队侧持有 index.lock 时盘点照常），且任何步骤撞 index.lock /
 * Another git process 都退避重试（400-900ms 抖动 × 2）而非立即拒单；重试耗尽才拒，
 * 拒单文案指明「领队 git 并发写冲突，请稍后重派」。子侧应用段另有陈锁清除：
 * 重试耗尽仍是锁错时，子 worktree 的 index.lock（rev-parse --git-path 定位）mtime
 * 距今超 5s 视为建树竞态残留（子 worktree 刚建、agent 未启动、无并发写者），删锁后
 * 追加最后一次尝试；锁新鲜、锁路径越出子 worktree 自己的 gitdir 容器（env 污染
 * GIT_DIR 指向主仓时会解析到主仓锁——容器校验防误删领队/主仓锁）或删除失败按重试
 * 耗尽处理；领队侧锁一律不删。
 *
 * 回放提交即子分支起始提交（子分支 tip = 回放提交）：此后 digest/集成都以它为基线，
 * 领队的改动不算子产出、不进子 git 小节。失败一律 refused + 具名原因，由调用方拒建单。
 * 体量闸先行：未跟踪文件数 >2000、总体积 >200MiB 或含软链 → 拒（gitignore 掉的依赖
 * 目录本就不在增量里；子单需要完整依赖时领队应先提交 lockfile——文档写明的边界）。
 * 未跟踪盘点（ls-files）超时即拒单：大仓盘点限时 15s（含锁退避重试），宁可拒建单
 * 回灌原因让领队改派，也不拿残缺增量当基线静默回放。
 * 稀疏单（options.sparseDirs，§6.3 关键点）：回放清单与稀疏范围取并集——子树 cone 外
 * 路径带 skip-worktree 位，cherry-pick 触达时留下「index 已改、工作树未物化」暗坑；
 * 回放前把增量触达目录补进 cone 再应用，并集重设失败回落全量（加速捷径不是正确性
 * 依赖），连回落都失败才拒单；回放后再逐路径核验物化，缺一件即拒单回滚，绝不交一棵
 * 「index 有、文件无」的树给子 agent。
 */
export async function replayLeaderBaseline(leaderWorkdir: string, childWorkdir: string, childBaseSha: string, testHooks?: BaselineReplayTestHooks, options?: BaselineReplayOptions): Promise<BaselineReplayResult> {
  if (!leaderWorkdir || !childWorkdir || !childBaseSha) return replayRefused('回放前置缺失：workdir 或子基线为空')
  // 全程禁 opportunistic index 锁：只读盘点在领队侧 index.lock 存在时也照常执行
  const lockEnv: NodeJS.ProcessEnv = { ...repoProbeEnv(), GIT_OPTIONAL_LOCKS: '0' }
  // 体量闸先行（只读）：未跟踪清单 + 已跟踪改动一次盘明，零增量直接走零开销路径；
  // 未跟踪盘点（ls-files）超时即拒单——不拿残缺清单当基线回放
  const [list, quiet, trackedNames, originalDiff] = await Promise.all([
    runGitWithLockRetry(leaderWorkdir, ['ls-files', '--others', '--exclude-standard', '-z'], 15000, lockEnv),
    runGitWithLockRetry(leaderWorkdir, ['diff', '--quiet', 'HEAD'], 15000, lockEnv),
    runGitWithLockRetry(leaderWorkdir, ['diff', '--name-only', '-z', 'HEAD'], 15000, lockEnv),
    runGitWithLockRetry(leaderWorkdir, ['diff', '--cached', '--raw', '--no-renames', '--no-abbrev', '-z', 'HEAD'], 15000, lockEnv)
  ])
  if (!list.ok) return replayRefused(`无法盘点领队未跟踪文件：${gitError(list)}${lockConflictSuffix(list)}`)
  if (!quiet.ok && quiet.code !== 1) return replayRefused(`无法对比领队工作区与 HEAD：${gitError(quiet)}${lockConflictSuffix(quiet)}`)
  if (!trackedNames.ok) return replayRefused(`无法列出领队已跟踪改动：${gitError(trackedNames)}${lockConflictSuffix(trackedNames)}`)
  if (!originalDiff.ok) return replayRefused(`无法核验领队原有暂存文件：${gitError(originalDiff)}${lockConflictSuffix(originalDiff)}`)
  const untracked = splitUntracked(list.stdout)
  const trackedPaths = trackedNames.stdout.split('\0').filter(Boolean)
  const trackedCount = trackedPaths.length
  const originalEntries = originalDiff.stdout.split('\0')
  if (originalEntries.pop() !== '') return replayRefused('领队原有暂存清单不完整，拒绝回放')
  const originalStaged = new Map<string, string>()
  const originalTracked = new Map<string, { mode: string; oid: string; status: string }>()
  for (let index = 0; index < originalEntries.length; index += 2) {
    const match = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])$/.exec(originalEntries[index] ?? '')
    const rel = originalEntries[index + 1]
    if (!match || !rel || originalStaged.has(rel) || originalTracked.has(rel)) return replayRefused('领队原有暂存清单格式异常，拒绝回放')
    if (match[4] === 'A' && match[1] === '000000') originalStaged.set(rel, match[3])
    else if (match[1] !== '000000' && ['M', 'D', 'T'].includes(match[4])) originalTracked.set(rel, { mode: match[2], oid: match[3], status: match[4] })
    else return replayRefused(`领队原有暂存状态不支持安全回放（${rel}），拒绝回放`)
  }
  for (const rel of new Set([...trackedPaths, ...originalTracked.keys()])) {
    const issue = replayParentIssue(leaderWorkdir, rel, true)
    if (issue) return replayRefused(issue)
  }
  for (const rel of originalStaged.keys()) {
    const issue = replayParentIssue(leaderWorkdir, rel, false)
    if (issue) return replayRefused(issue)
    try { fs.lstatSync(path.join(leaderWorkdir, rel)) }
    catch { return replayRefused(`原有暂存新增文件在采集前消失（${rel}），拒绝回放，请重派`) }
  }
  if (!trackedCount && !untracked.length && !originalStaged.size && !originalTracked.size) {
    const cachedQuiet = await runGitWithLockRetry(leaderWorkdir, ['diff', '--cached', '--quiet', 'HEAD'], 15000, lockEnv)
    if (!cachedQuiet.ok && cachedQuiet.code !== 1) return replayRefused(`无法核验领队暂存状态：${gitError(cachedQuiet)}${lockConflictSuffix(cachedQuiet)}`)
    if (!cachedQuiet.ok) return replayRefused('领队暂存增量与工作区不一致，拒绝跳过回放，请检查暂存文件后重派')
    return replaySkipped('领队无未提交增量，子单零开销跳过回放')
  }

  // lstat 体量闸：只针对未跟踪部分（已跟踪改动体量天然受仓库约束）
  let files = 0
  let bytes = 0
  const symlinks: string[] = []
  const symlinkParentCache = new Map<string, boolean>()
  for (const rel of untracked) {
    let parent = leaderWorkdir
    let hasSymlinkParent = false
    const components = rel.split('/')
    for (const component of components.slice(0, -1)) {
      parent = path.join(parent, component)
      let isSymlink = symlinkParentCache.get(parent)
      if (isSymlink === undefined) {
        try { isSymlink = fs.lstatSync(parent).isSymbolicLink() }
        catch { return replayRefused(`无法核验未跟踪路径的父目录（${rel}），拒绝回放`) }
        symlinkParentCache.set(parent, isSymlink)
      }
      if (isSymlink) { hasSymlinkParent = true; break }
    }
    if (hasSymlinkParent) { symlinks.push(rel); continue }
    let info: fs.Stats
    try { info = fs.lstatSync(path.join(leaderWorkdir, rel)) }
    catch { return replayRefused(`无法核验未跟踪文件（${rel}），拒绝回放`) }
    if (info.isSymbolicLink()) { symlinks.push(rel); continue }
    if (!info.isFile()) continue
    files++
    bytes += info.size
    if (files > REPLAY_MAX_FILES || bytes > REPLAY_MAX_BYTES) {
      return replayRefused(`回放增量超限：未跟踪 ${files} 个文件 / ${Math.ceil(bytes / 1024 / 1024)}MiB（上限 ${REPLAY_MAX_FILES} 个 / ${REPLAY_MAX_BYTES / 1024 / 1024}MiB）——请 gitignore 或先提交`)
    }
  }
  if (symlinks.length) {
    return replayRefused(`回放增量含软链（${symlinks[0]}${symlinks.length > 1 ? ` 等 ${symlinks.length} 个` : ''}），回放不追随软链——请 gitignore、先提交或将软链移出领队工作区后重派`)
  }

  // 私有 index 采集：副本播种失败不可怕，read-tree 重建只是冷缓存
  const headResult = await runGitWithLockRetry(leaderWorkdir, ['rev-parse', 'HEAD'], 15000, lockEnv)
  const head = headResult.ok ? headResult.stdout.trim() : ''
  if (!head) return replayRefused(`领队工作区无 HEAD（空仓库），无法回放${headResult.ok ? '' : `：${gitError(headResult)}${lockConflictSuffix(headResult)}`}`)
  const tmpIndex = path.join(os.tmpdir(), `agentdeck-replay-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.index`)
  const env: NodeJS.ProcessEnv = { ...lockEnv, GIT_INDEX_FILE: tmpIndex }
  const addArgs = ['add', '-A', '--', '.', ...pathspecExcludes()]
  try {
    let seeded = false
    try {
      const indexPath = await runGit(leaderWorkdir, ['rev-parse', '--git-path', 'index'], 15000, lockEnv)
      const rel = indexPath.ok ? indexPath.stdout.trim() : ''
      if (rel) {
        const src = path.isAbsolute(rel) ? rel : path.join(leaderWorkdir, rel)
        fs.copyFileSync(src, tmpIndex)
        seeded = true
      }
    } catch {}
    for (const rel of new Set([...trackedPaths, ...originalTracked.keys()])) {
      const issue = replayParentIssue(leaderWorkdir, rel, true)
      if (issue) return replayRefused(issue)
    }
    for (const rel of originalStaged.keys()) {
      const issue = replayParentIssue(leaderWorkdir, rel, false)
      if (issue) return replayRefused(issue)
      try { fs.lstatSync(path.join(leaderWorkdir, rel)) }
      catch { return replayRefused(`原有暂存新增文件在采集期间消失（${rel}），拒绝回放，请重派`) }
    }
    let added = await runGitWithLockRetry(leaderWorkdir, addArgs, 60000, env)
    if (!added.ok && seeded) {
      const rebuilt = await runGitWithLockRetry(leaderWorkdir, ['read-tree', head], 30000, env)
      if (rebuilt.ok) added = await runGitWithLockRetry(leaderWorkdir, addArgs, 60000, env)
    }
    if (!added.ok) return replayRefused(`私有 index 采集失败：${gitError(added)}${lockConflictSuffix(added)}`)
    const changed = await runGitWithLockRetry(leaderWorkdir, ['diff', '--cached', '--raw', '--no-renames', '--no-abbrev', '-z', 'HEAD'], 30000, env)
    if (!changed.ok) return replayRefused(`无法核验实际回放路径：${gitError(changed)}${lockConflictSuffix(changed)}`)
    const changedEntries = changed.stdout.split('\0')
    if (changedEntries.pop() !== '') return replayRefused('实际回放路径清单不完整，拒绝回放')
    const changedPaths = new Map<string, { mode: string; oid: string; status: string }>()
    for (let index = 0; index < changedEntries.length; index += 2) {
      const match = /^:[0-7]{6} ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])$/.exec(changedEntries[index] ?? '')
      const rel = changedEntries[index + 1]
      if (!match || !rel || changedPaths.has(rel)) return replayRefused('实际回放路径清单格式异常，拒绝回放')
      changedPaths.set(rel, { mode: match[1], oid: match[2], status: match[3] })
      const issue = replayParentIssue(leaderWorkdir, rel, match[3] === 'D')
      if (issue) return replayRefused(issue)
    }
    for (const [rel, original] of originalTracked) {
      const actual = changedPaths.get(rel)
      if (!actual || actual.mode !== original.mode || actual.oid !== original.oid || actual.status !== original.status) {
        return replayRefused(`领队原有暂存已跟踪改动与工作区不一致（${rel}），拒绝回放——请检查暂存文件后重派`)
      }
    }
    const staged = await runGitWithLockRetry(leaderWorkdir, ['diff', '--cached', '--raw', '--diff-filter=A', '--no-renames', '--no-abbrev', '-z', 'HEAD'], 30000, env)
    if (!staged.ok) return replayRefused(`无法核验实际暂存文件：${gitError(staged)}${lockConflictSuffix(staged)}`)
    const entries = staged.stdout.split('\0')
    if (entries.pop() !== '') return replayRefused('实际暂存清单不完整，拒绝回放')
    const untrackedPaths = new Set(untracked)
    const stagedUntrackedPaths = new Set<string>()
    const stagedForLimit: string[] = []
    const stagedPaths = new Set<string>()
    for (let index = 0; index < entries.length; index += 2) {
      const match = /^:000000 ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) A$/.exec(entries[index] ?? '')
      const rel = entries[index + 1]
      if (!match || !rel) return replayRefused('实际暂存清单格式异常，拒绝回放')
      if (stagedPaths.has(rel)) return replayRefused('实际暂存清单含重复路径，拒绝回放')
      stagedPaths.add(rel)
      if (match[1] !== '100644' && match[1] !== '100755') return replayRefused(`实际暂存增量含软链或非普通文件（${rel}），拒绝回放`)
      let parent = leaderWorkdir
      try {
        for (const component of rel.split('/').slice(0, -1)) {
          parent = path.join(parent, component)
          if (fs.lstatSync(parent).isSymbolicLink()) return replayRefused(`回放增量含软链父目录（${rel}），拒绝回放`)
        }
        if (!fs.lstatSync(path.join(leaderWorkdir, rel)).isFile()) return replayRefused(`暂存后文件类型变化（${rel}），拒绝回放`)
      } catch { return replayRefused(`暂存后无法核验未跟踪文件（${rel}），拒绝回放`) }
      const originalOid = originalStaged.get(rel)
      if (originalOid !== undefined) {
        if (originalOid !== match[2]) stagedForLimit.push(match[2])
        continue
      }
      if (!untrackedPaths.has(rel)) return replayRefused(`盘点后新增未跟踪文件（${rel}），拒绝回放，请重派`)
      stagedUntrackedPaths.add(rel)
      stagedForLimit.push(match[2])
    }
    for (const rel of originalStaged.keys()) {
      if (!stagedPaths.has(rel)) return replayRefused(`原有暂存新增文件在采集期间消失（${rel}），拒绝回放，请重派`)
    }
    if (stagedUntrackedPaths.size !== untracked.length || untracked.some((rel) => !stagedUntrackedPaths.has(rel))) {
      return replayRefused('盘点后未跟踪文件发生变化，拒绝回放，请重派')
    }
    files = stagedUntrackedPaths.size
    bytes = 0
    if (stagedForLimit.length) {
      const sizes = await gitBlobSizes(leaderWorkdir, stagedForLimit, env)
      if (!sizes.ok) return replayRefused(`无法核验实际暂存体积：${gitError(sizes)}`)
      const lines = sizes.stdout.trimEnd().split('\n')
      if (lines.length !== stagedForLimit.length) return replayRefused('实际暂存体积清单不完整，拒绝回放')
      for (let index = 0; index < lines.length; index++) {
        const match = /^([0-9a-f]+) blob (\d+)$/.exec(lines[index].trim())
        if (!match || match[1] !== stagedForLimit[index]) return replayRefused('实际暂存对象类型或体积异常，拒绝回放')
        const blobBytes = Number(match[2])
        if (!Number.isSafeInteger(blobBytes)) return replayRefused('实际暂存对象体积超出可核验范围，拒绝回放')
        bytes += blobBytes
        if (stagedForLimit.length > REPLAY_MAX_FILES || bytes > REPLAY_MAX_BYTES) {
          return replayRefused(`回放增量超限：实际暂存新增 ${stagedForLimit.length} 个文件 / ${Math.ceil(bytes / 1024 / 1024)}MiB（上限 ${REPLAY_MAX_FILES} 个 / ${REPLAY_MAX_BYTES / 1024 / 1024}MiB）——请 gitignore 或先提交`)
        }
      }
    }
    const treeResult = await runGitWithLockRetry(leaderWorkdir, ['write-tree'], 60000, env)
    const tree = treeResult.stdout.trim()
    if (!treeResult.ok || !tree) return replayRefused(`write-tree 未产出树对象：${gitError(treeResult)}${lockConflictSuffix(treeResult)}`)
    const committed = await runGitWithLockRetry(leaderWorkdir, [...AGENT_GIT_IDENTITY, 'commit-tree', tree, '-p', childBaseSha, '-m', 'agentdeck: baseline'], 30000, env)
    if (!committed.ok) return replayRefused(`commit-tree 失败：${gitError(committed)}${lockConflictSuffix(committed)}`)
    const replaySha = committed.stdout.trim()
    if (!replaySha) return replayRefused('commit-tree 未产出提交')

    // B1（I16）：在首个子侧写操作（含 sparse-checkout set / cherry-pick / update-ref）之前先锁定并核验独立出生归属凭据，
    // 严禁从现场当前检出分支反向生成授权（防止同基线异分支 Y 切换后把回放提交写入非本人分支 Y）。
    const expectedWt = options?.expectedWorktree
    let childRepoDir: string | undefined
    let childBranch = ''
    let childGenerationId: string | undefined
    let childOwnerTaskId: string | undefined
    let managedStrict = false
    if (expectedWt) {
      if (!expectedWt.repoDir || !expectedWt.branch || !expectedWt.generationId || !expectedWt.ownerTaskId) {
        return replayRefused('回放缺少完整出生归属凭据（repoDir/branch/generationId/ownerTaskId），拒绝写入并保留现场', true)
      }
      childRepoDir = path.resolve(expectedWt.repoDir)
      childBranch = expectedWt.branch
      childGenerationId = expectedWt.generationId
      childOwnerTaskId = expectedWt.ownerTaskId
      managedStrict = true
    } else {
      const childResolved = await resolveManagedWorktree(childWorkdir)
      if (childResolved) {
        const meta = childResolved.metadata
        if (!meta || !meta.branch.trim() || !meta.generationId || !meta.ownerTaskId.trim()
          || !sameWorktreePath(meta.repoDir, childResolved.repoDir)
          || !sameWorktreePath(meta.path, childWorkdir)) {
          return replayRefused('托管子工作树缺少可靠 owner/branch/generation 元数据，拒绝回放并保留现场', true)
        }
        // 兼容独立 smoke 调用：托管目录仍以 sidecar 记载的出生分支为准，绝不以现场已切走的 HEAD 分支反推预期分支
        childRepoDir = childResolved.repoDir
        childBranch = meta.branch
        childGenerationId = meta.generationId
        childOwnerTaskId = meta.ownerTaskId
        managedStrict = true
      } else {
        const childBranchProbe = await probeCurrentBranch(childWorkdir)
        if (!childBranchProbe.ok || !childBranchProbe.branch || childBranchProbe.branch === 'HEAD') {
          return replayRefused(`无法确认子工作树检出分支（${childBranchProbe.ok ? 'detached HEAD' : childBranchProbe.reason}），拒绝回放`, true)
        }
        childBranch = childBranchProbe.branch
      }
    }
    const verifyChildReplayIdentity = async (): Promise<string | null> => {
      if (managedStrict) {
        if (!childRepoDir || !childGenerationId || !childOwnerTaskId) {
          return 'missing expected managed worktree identity'
        }
        const liveMeta = readMetadataFile(metadataFile(childRepoDir, path.basename(path.resolve(childWorkdir))))
        if (!liveMeta
          || liveMeta.ownerTaskId !== childOwnerTaskId
          || liveMeta.generationId !== childGenerationId
          || liveMeta.branch !== childBranch
          || liveMeta.cleanupStatus === 'pooled'
          || !sameWorktreePath(liveMeta.repoDir, childRepoDir)
          || !sameWorktreePath(liveMeta.path, childWorkdir)) {
          return `child worktree sidecar ownership/branch/generation mismatch (expected ${childOwnerTaskId}/${childBranch}/${childGenerationId})`
        }
        const genMismatch = await verifyWorktreeGeneration(childRepoDir, childWorkdir, childGenerationId, childBranch)
        if (genMismatch) return genMismatch
      }
      const cur = await probeCurrentBranch(childWorkdir)
      if (!cur.ok || cur.branch !== childBranch) {
        return `child worktree branch changed (expected ${childBranch}, got ${cur.ok ? (cur.branch || 'detached') : cur.reason ?? 'unknown'})`
      }
      return null
    }
    const preApplyIssue = await verifyChildReplayIdentity()
    if (preApplyIssue) {
      return replayRefused(`回放应用前子工作树归属/代际核验失败（${preApplyIssue}），保留现场`, true)
    }
    const preHead = await runGitWithLockRetry(childWorkdir, ['rev-parse', 'HEAD'], 15000, lockEnv)
    if (!preHead.ok || preHead.stdout.trim() !== childBaseSha) {
      return replayRefused(`回放应用前子分支已偏离基线（期望 ${childBaseSha.slice(0, 8)}，当前 ${preHead.ok ? preHead.stdout.trim().slice(0, 8) : gitError(preHead)}），保留现场`, true)
    }

    // §6.3 回放并集（稀疏单）：必须在上方归属与代际核验通过后才执行子侧写操作；
    // 回放前把增量触达目录补进 cone。重设失败回落全量（disable 恢复全目录物化），连回落都失败才拒单。
    let sparseReplayVerified = false
    if (options?.sparseDirs?.length) {
      const sparseProbe = await runGit(childWorkdir, ['config', '--bool', 'core.sparseCheckout'], 15000, lockEnv)
      if (sparseProbe.ok && sparseProbe.stdout.trim() === 'true') {
        sparseReplayVerified = true
        const union = sparseUnionDirs(changedPaths.keys(), options.sparseDirs)
        if (union) {
          const preSparseIssue = await verifyChildReplayIdentity()
          if (preSparseIssue) {
            return replayRefused(`稀疏范围重设前子工作树归属/代际变化（${preSparseIssue}），保留现场`, true)
          }
          const set = await runGit(childWorkdir, ['sparse-checkout', 'set', '--cone', '--', ...union], 60000, lockEnv)
          if (!set.ok) {
            const preDisableIssue = await verifyChildReplayIdentity()
            if (preDisableIssue) {
              return replayRefused(`稀疏回落前子工作树归属/代际变化（${preDisableIssue}），保留现场`, true)
            }
            const disable = await runGit(childWorkdir, ['sparse-checkout', 'disable'], 60000, lockEnv)
            if (!disable.ok) return replayRefused(`回放前稀疏范围并集重设失败且无法回落全量：${gitError(set)}`)
            sparseReplayVerified = false
          }
        }
      }
    }

    // 子 worktree 应用：parent==子基线 ⇒ cherry-pick 就是精确增量；
    // --quit 清理 sequencer 残留；分支指针推进走带期望旧值 childBaseSha 的原子 CAS（update-ref），
    // 绝不无条件 reset --soft/--hard 覆盖并发新提交；失败回滚同样先 CAS 退回再仅重置 index/worktree。
    const prePickIssue = await verifyChildReplayIdentity()
    if (prePickIssue) {
      return replayRefused(`cherry-pick 前子工作树归属/代际变化（${prePickIssue}），保留现场`, true)
    }
    const pick = await runChildApplyGit(childWorkdir, ['cherry-pick', '--no-commit', replaySha], 60000, lockEnv, verifyChildReplayIdentity)
    if (pick.guardBlocked) {
      return replayRefused(`子单回放应用重试前归属/代际变化（${pick.guardBlocked}），保留现场`, true)
    }
    if (!pick.ok) {
      const abortIssue = await verifyChildReplayIdentity()
      if (!abortIssue) {
        await runGit(childWorkdir, ['cherry-pick', '--abort'], 15000, lockEnv)
      }
      return replayRefused(`子单回放应用失败：${gitError(pick)}${lockConflictSuffix(pick)}`, Boolean(abortIssue))
    }
    const quitIssue = await verifyChildReplayIdentity()
    if (quitIssue) {
      return replayRefused(`cherry-pick --quit 前子工作树归属/代际变化（${quitIssue}），保留现场`, true)
    }
    await runGit(childWorkdir, ['cherry-pick', '--quit'], 15000, lockEnv)
    const casAdvance = await runGitWithLockRetry(
      childWorkdir,
      ['update-ref', `refs/heads/${childBranch}`, replaySha, childBaseSha],
      30000,
      lockEnv,
      false,
      verifyChildReplayIdentity
    )
    if (!casAdvance.ok) {
      const rollback = await rollbackChildReplay(childWorkdir, childBaseSha, lockEnv, {
        expectedBranch: childBranch,
        expectedCurrentSha: childBaseSha,
        repoDir: childRepoDir,
        generationId: childGenerationId,
        verifyIdentity: verifyChildReplayIdentity
      })
      return replayRefused(
        `子分支推进到回放提交失败：${gitError(casAdvance)}${lockConflictSuffix(casAdvance)}；${rollback.reason}`,
        Boolean(casAdvance.guardBlocked || rollback.scenePreserved)
      )
    }
    const status = await runChildApplyGit(childWorkdir, ['status', '--porcelain'], 15000, lockEnv)
    const clean = testHooks?.postSoftResetStatusResult?.(status) ?? status
    if (!clean.ok || clean.stdout.trim()) {
      const cause = clean.ok
        ? '回放后子 worktree 状态不自洽（status 非空）'
        : `回放后无法核验子 worktree 状态：${gitError(clean)}${lockConflictSuffix(clean)}`
      const rollback = await rollbackChildReplay(childWorkdir, childBaseSha, lockEnv, {
        expectedBranch: childBranch,
        expectedCurrentSha: replaySha,
        repoDir: childRepoDir,
        generationId: childGenerationId,
        verifyIdentity: verifyChildReplayIdentity
      })
      return replayRefused(`${cause}；${rollback.reason}`, Boolean(rollback.scenePreserved))
    }
    // 稀疏单回放后的物化核验（§6.3 暗坑的最后一道闸）：并集应让每个非删除路径真实落在
    // 工作树里；git 版本行为差异若仍把路径按 skip-worktree 藏起来，宁可拒单回滚也不交
    // 「index 有、文件无」的树给子 agent（status 因 skip-worktree 位看不出来，只能逐路径验）
    if (sparseReplayVerified) {
      for (const [rel, info] of changedPaths) {
        if (info.status === 'D') continue
        if (!pathEntryExists(path.join(childWorkdir, rel))) {
          const rollback = await rollbackChildReplay(childWorkdir, childBaseSha, lockEnv, {
            expectedBranch: childBranch,
            expectedCurrentSha: replaySha,
            repoDir: childRepoDir,
            generationId: childGenerationId,
            verifyIdentity: verifyChildReplayIdentity
          })
          return replayRefused(`回放后增量路径未物化（${rel}，稀疏范围并集未生效）；${rollback.reason}`, Boolean(rollback.scenePreserved))
        }
      }
    }
    // H2（I16）：交接前末次核验必须同时满足「出生归属/代际一致」与「HEAD === replaySha」；
    // 任一失配（含回放推进到 R 后并发方提交 B 且工作区保持干净的情形）一律拒收交接并保留现场，绝不宣告 applied。
    const finalIdentityIssue = await verifyChildReplayIdentity()
    if (finalIdentityIssue) {
      return replayRefused(`回放交接前子工作树归属/代际变化（${finalIdentityIssue}），拒绝交接并保留现场`, true)
    }
    const finalHead = await runGitWithLockRetry(childWorkdir, ['rev-parse', 'HEAD'], 15000, lockEnv)
    if (!finalHead.ok || finalHead.stdout.trim() !== replaySha) {
      return replayRefused(
        `回放交接前子分支 HEAD 已偏离回放提交（期望 ${replaySha.slice(0, 8)}，当前 ${finalHead.ok ? finalHead.stdout.trim().slice(0, 8) : gitError(finalHead)}），拒绝交接并保留现场`,
        true
      )
    }
    // 子 worktree 元数据的 baseSha 同步改写：digest/集成的基线指向回放提交（防双算）
    const resolved = await resolveManagedWorktree(childWorkdir)
    if (resolved?.metadata) {
      if ((childGenerationId && resolved.metadata.generationId !== childGenerationId)
        || (childOwnerTaskId && resolved.metadata.ownerTaskId !== childOwnerTaskId)) {
        return replayRefused('回放写元数据前子工作树归属或代际已变更，拒绝交接并保留现场', true)
      }
      try { updateMetadata(resolved.metadata, { baseSha: replaySha }) } catch {}
    }
    return { status: 'applied', commitSha: replaySha, files: trackedCount + files, bytes, reason: '' }
  } finally {
    try { fs.unlinkSync(tmpIndex) } catch {}
  }
}

/** 集成分支 vs 基线分支的总 diff（leader 任务展示用） */
export async function branchDiffSummary(
  repoDir: string,
  baseBranch: string,
  integrationBranch: string
): Promise<GitSnapshotResult> {
  const statusTimeout = await planGitOpTimeout(repoDir, 'status')
  const roEnv = readOnlyGitEnv()
  const perf = gitPerfArgs()
  const [stat, diff, head] = await Promise.all([
    runGit(repoDir, [...perf, 'diff', '--no-ext-diff', '--no-textconv', '--stat', `${baseBranch}...${integrationBranch}`], statusTimeout, roEnv, true),
    runGit(repoDir, [...perf, 'diff', '--no-ext-diff', '--no-textconv', `${baseBranch}...${integrationBranch}`], statusTimeout, roEnv, true),
    branchHead(repoDir, integrationBranch)
  ])
  const failed = [stat, diff].find((result) => !result.ok)
  if (failed) return snapshotFailure('integration', 'error', gitError(failed))
  const result = snapshotSuccess('integration', diff.stdout, stat.stdout.trim())
  // 记录采集时点的分支 HEAD：finalizer 据此直接观测「集成分支没动」，不从工作副本干净推断
  result.snapshot.headSha = head || undefined
  return result
}

function metadataForPath(repoDir: string, wtDir: string) {
  const name = path.basename(path.resolve(wtDir))
  const metadata = readMetadataFile(metadataFile(repoDir, name))
  return { name, metadata }
}

async function resolveManagedWorktree(wtDir: string): Promise<{ repoDir: string; name: string; metadata: WorktreeInfo | null } | null> {
  if (!wtDir) return null
  const absolute = path.resolve(wtDir)
  const marker = `${path.sep}.agentdeck-worktrees${path.sep}`
  // 标记段切分与路径键同一套别名等价判定（win32 折叠大小写后定位，切片仍用原始写法）：
  // 否则全路径别名（托管目录标记段大小写不同）会在切分处误判「不在托管目录内」，
  // 让锁/池已收口的别名写法在入口处漏液
  const probe = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  const normalized = `${probe}${path.sep}`
  const markerIndex = normalized.indexOf(marker)
  if (markerIndex < 0) return null
  const root = absolute.slice(0, markerIndex)
  const managed = path.join(root, '.agentdeck-worktrees')
  if (!isWithin(managed, absolute)) return null
  const relative = path.relative(managed, absolute)
  if (relative === WORKTREE_METADATA_DIR || relative.startsWith(`${WORKTREE_METADATA_DIR}${path.sep}`)) return null
  const repoDir = await repositoryRoot(root) ?? root
  const { name, metadata } = metadataForPath(repoDir, absolute)
  return { repoDir, name, metadata }
}

const IGNORED_ARTIFACT_SEGMENTS = new Set(['__pycache__', 'node_modules', 'dist', 'build'])

function isExcludedUntrackedArtifact(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized) return false
  if (normalized.endsWith('.pyc')) return true
  return normalized.split('/').some((part) => IGNORED_ARTIFACT_SEGMENTS.has(part))
}

async function worktreeDirty(wtDir: string): Promise<{ ok: boolean; dirty: boolean; artifactsOnly: boolean }> {
  if (!fs.existsSync(wtDir)) return { ok: true, dirty: false, artifactsOnly: false }
  const statusTimeout = await planGitOpTimeout(wtDir, 'status')
  const perf = gitPerfArgs()
  const result = await runGitWithLockRetry(
    wtDir,
    [...perf, 'status', '--porcelain', '--untracked-files=all', '-z'],
    statusTimeout,
    readOnlyGitEnv(),
    true
  )
  if (!result.ok) return { ok: false, dirty: false, artifactsOnly: false }
  if (!result.stdout) return { ok: true, dirty: false, artifactsOnly: false }
  const tokens = result.stdout.split('\0')
  let sawArtifact = false
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    if (!entry) continue
    const x = entry[0] ?? ' '
    const y = entry[1] ?? ' '
    if (x === '?' && y === '?') {
      const rel = entry.slice(3)
      if (isExcludedUntrackedArtifact(rel)) {
        sawArtifact = true
        continue
      }
      return { ok: true, dirty: true, artifactsOnly: false }
    }
    return { ok: true, dirty: true, artifactsOnly: false }
  }
  return { ok: true, dirty: false, artifactsOnly: sawArtifact }
}

/** 列出目录树内的全部链接（含 Windows 目录联接），不进入链接目标。 */
async function findLinksInTree(root: string): Promise<string[]> {
  const links: string[] = []
  const pending = [root]
  while (pending.length) {
    const batch = pending.splice(0, 32)
    const found = await Promise.all(batch.map(async (dir) => {
      try {
        return { dir, entries: await fs.promises.readdir(dir, { withFileTypes: true }) }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') return { dir, entries: [] }
        throw error
      }
    }))
    for (const { dir, entries } of found) {
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isSymbolicLink()) links.push(full)
        else if (entry.isDirectory()) pending.push(full)
      }
    }
  }
  return links
}

/** Windows 版 git worktree remove 会穿过目录联接，删掉联接目标里的文件（例如指向主仓库的
 *  node_modules）。移除前先摘掉树内的链接本身，目标内容不动。任何一步无法确认都返回
 *  失败原因，调用方不得继续移除。 */
async function detachWorktreeLinks(
  wtDir: string,
  force: boolean,
  beforeAttempt?: () => Promise<string | null>
): Promise<{ guardBlocked?: string; failure?: string }> {
  if (process.platform !== 'win32') return {}
  try {
    const links = await findLinksInTree(wtDir)
    if (!links.length) return {}
    const blocked = await beforeAttempt?.()
    if (blocked) return { guardBlocked: blocked }
    let removable = links
    if (!force) {
      const listed = await runGit(wtDir, ['ls-files', '-s', '-z'], 30000, readOnlyGitEnv(), true)
      if (!listed.ok) return { failure: `无法核对工作树内的链接，保留现场（${gitError(listed)}）` }
      // 普通回收要求工作树干净：已跟踪的符号链接留给 git 自己删，提前摘掉会让工作树变脏
      const tracked = new Set(listed.stdout.split('\0')
        .filter(line => line.startsWith('120000 '))
        .map(line => worktreePathKey(path.join(wtDir, line.slice(line.indexOf('\t') + 1)))))
      removable = links.filter(link => !tracked.has(worktreePathKey(link)))
      if (!removable.length) return {}
      const status = await runGit(wtDir, ['status', '--porcelain', '-z'], 30000, readOnlyGitEnv(), true)
      if (!status.ok) return { failure: `无法核对工作树状态，保留现场（${gitError(status)}）` }
      if (status.stdout) return { failure: '工作树有未提交改动且包含目录链接，保留现场' }
    }
    for (const link of removable) {
      try {
        await fs.promises.unlink(link)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return {}
  } catch (error) {
    return { failure: `无法安全解除工作树内的目录链接，保留现场（${error instanceof Error ? error.message : String(error)}）` }
  }
}

async function removeWorktreeDir(
  repoDir: string,
  wtDir: string,
  options: { force?: boolean; unlockLocked?: boolean; beforeAttempt?: () => Promise<string | null> } = {}
): Promise<GitCommandResult> {
  const timeout = await planGitOpTimeout(repoDir, 'remove')
  const forceFlags = options.unlockLocked ? ['--force', '--force'] : options.force ? ['--force'] : []
  const args = ['worktree', 'remove', ...forceFlags, wtDir]
  const attempt = async (): Promise<GitCommandResult> => {
    const detached = await detachWorktreeLinks(wtDir, forceFlags.length > 0, options.beforeAttempt)
    if (detached.guardBlocked || detached.failure) {
      return {
        ok: false, stdout: '', stderr: detached.guardBlocked ?? detached.failure ?? '', code: null,
        ...(detached.guardBlocked ? { guardBlocked: detached.guardBlocked } : {})
      }
    }
    const removed = await runGitWithLockRetry(repoDir, args, timeout, undefined, true, options.beforeAttempt)
    if (!removed.ok || process.platform !== 'win32') return removed
    const listing = await runGit(repoDir, ['worktree', 'list', '--porcelain', '-z'], 15000, readOnlyGitEnv())
    if (!listing.ok) return { ...removed, ok: false, guardBlocked: '无法核验工作树移除结果，保留现场' }
    const registered = listing.stdout.split('\0').some(line => line.startsWith('worktree ') && sameWorktreePath(line.slice(9), wtDir))
    if (!registered && !fs.existsSync(wtDir)) return removed
    const reason = '工作树移除后仍有目录或 Git 注册，保留现场等待清理'
    return { ...removed, ok: false, stderr: reason, ...(!registered || !options.beforeAttempt ? { guardBlocked: reason } : {}) }
  }
  let result = await attempt()
  if (result.ok || result.treeKillConfirmed === false || result.guardBlocked) return result
  for (const delay of [500, 1500]) {
    await new Promise((resolve) => setTimeout(resolve, delay))
    result = await attempt()
    if (result.ok || result.treeKillConfirmed === false || result.guardBlocked) return result
  }
  return result
}

/** 回收原子性（fix4）：失败步骤重试一次——Windows 句柄滞后/瞬时 EBUSY 的窗口期常是秒级，
 *  重试仍败才交残留清单上报（调用方记时间线），不再静默。 */
const CLEANUP_RETRY_DELAY_MS = 500

async function deleteBranchWithRetry(workdir: string, name: string): Promise<boolean> {
  if (await deleteBranch(workdir, name)) return true
  const checked = await isBranchCheckedOut(workdir, name)
  if (!checked.ok || checked.checkedOut) return false
  await new Promise((resolve) => setTimeout(resolve, CLEANUP_RETRY_DELAY_MS))
  return deleteBranch(workdir, name)
}

/** I16 原子条件删分支：
 *  1. 每一次实际删除尝试前都重新执行 isBranchCheckedOut 检出守卫（绝不在通用锁重试内部绕过检出复验）；
 *  2. 以 `git update-ref -d refs/heads/<name> <expectedSha>` 原子比对并删除，杜绝读后删 TOCTOU 误删新提交；
 *  3. 仅在瞬时锁错且未发生 treeKillConfirmed===false 时退避重试。 */
async function deleteBranchAtExpectedSha(workdir: string, name: string, expectedSha: string): Promise<{ ok: boolean; reason?: string }> {
  if (!workdir || !name || !expectedSha) return { ok: false, reason: 'missing branch or expected SHA' }
  const ref = `refs/heads/${name}`
  let lastResult: GitCommandResult | undefined
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? CLEANUP_RETRY_DELAY_MS : lockRetryDelayMs()))
    }
    const checked = await isBranchCheckedOut(workdir, name)
    if (!checked.ok || checked.checkedOut) {
      return { ok: false, reason: checked.ok ? `branch ${name} is checked out by a worktree` : `could not verify checkout status of ${name}` }
    }
    const symbolic = await runGit(workdir, ['symbolic-ref', '--quiet', ref], 15000, readOnlyGitEnv())
    if (symbolic.code !== 1) return { ok: false, reason: 'cannot safely delete symbolic or unknown branch' }
    const res = await runGit(workdir, ['update-ref', '--no-deref', '-d', ref, expectedSha], 15000, undefined, true)
    lastResult = res
    if (res.ok) return { ok: true }
    if (res.treeKillConfirmed === false) return { ok: false, reason: 'process-tree termination unconfirmed during branch delete' }
    if (!isGitLockError(res)) return { ok: false, reason: gitError(res) }
  }
  return { ok: false, reason: lastResult ? gitError(lastResult) : 'branch delete failed' }
}

/** Reclaim an isolated worktree with structured fail-closed status.
 *  repool: true 时（且非 force、工作区干净、管理分支）优先归还复用池而非移除——
 *  目录与 git 注册保留、HEAD detach 解绑分支占用（分支生命周期由调用方决定）、元数据挂池标记，下一次派单换基线秒级复用。 */
export async function reclaimWorktree(
  wtDir: string,
  options: { force?: boolean; deleteBranch?: boolean; expectedBranchTipSha?: string; repool?: boolean; repoolTimeoutMs?: number; unlockLocked?: boolean; expectedOwnerTaskId?: string; expectedGenerationId?: string; expectedBranch?: string; allowDetached?: boolean; beforeReclaim?: (wtDir: string) => Promise<boolean>; beforeRemoveAttempt?: () => Promise<string | null> } = {}
): Promise<WorktreeCleanupResult> {
  return withWorktreePathLock(wtDir, () => reclaimWorktreeUnlocked(wtDir, options))
}

async function reclaimWorktreeUnlocked(
  wtDir: string,
  options: {
    force?: boolean
    deleteBranch?: boolean
    expectedBranchTipSha?: string
    repool?: boolean
    repoolTimeoutMs?: number
    unlockLocked?: boolean
    expectedOwnerTaskId?: string
    expectedGenerationId?: string
    expectedBranch?: string
    /** 允许树处于分离 HEAD；调用方须在 beforeRemoveAttempt 中自行核对检出状态 */
    allowDetached?: boolean
    beforeReclaim?: (wtDir: string) => Promise<boolean>
    beforeRemoveAttempt?: () => Promise<string | null>
  } = {}
): Promise<WorktreeCleanupResult> {
  const resolved = await resolveManagedWorktree(wtDir)
  if (!resolved) return { ok: false, status: 'failed', path: wtDir, reason: 'path is outside .agentdeck-worktrees' }
  const { repoDir, name, metadata } = resolved
  if (!metadata
    || !metadata.ownerTaskId.trim()
    || !metadata.branch.trim()
    || !sameWorktreePath(metadata.repoDir, repoDir)
    || !sameWorktreePath(metadata.path, wtDir)) {
    return { ok: false, status: 'retained', path: wtDir, reason: 'worktree owner metadata is missing or invalid' }
  }
  if (hasMergeScaffoldMarker(name, MERGE_SCAFFOLD_MARKER) && options.expectedOwnerTaskId === undefined && !options.expectedGenerationId) {
    return { ok: false, status: 'retained', path: wtDir, reason: 'merge scaffold reclaim requires explicit expectedOwnerTaskId or expectedGenerationId' }
  }
  if (options.expectedOwnerTaskId !== undefined && metadata?.ownerTaskId !== options.expectedOwnerTaskId) {
    return { ok: false, status: 'retained', path: wtDir, reason: 'worktree ownership changed' }
  }
  if (metadata && !metadata.generationId) {
    return { ok: false, status: 'retained', path: wtDir, reason: 'legacy worktree metadata has no generation identity' }
  }
  if (options.expectedGenerationId && metadata?.generationId && options.expectedGenerationId !== metadata.generationId) {
    return { ok: false, status: 'retained', path: wtDir, reason: 'worktree generation metadata changed' }
  }
  if (options.expectedBranch && metadata?.branch !== options.expectedBranch) {
    return { ok: false, status: 'retained', path: wtDir, reason: 'worktree branch metadata changed' }
  }
  const expectedGenerationId = options.expectedGenerationId ?? metadata?.generationId
  // 项4：目录已被外力清掉（崩溃竞态/手工删除）时不因代际核验失败跳过分支处理——
  // 核验盘的是目录内的 .git 指针/admin 标记，目录不在则必败，托管分支会因此永久
  // 滞留（重派撞 already exists 连环的源头之一）。归属证据已由前置检查把门（元数据
  // repoDir/path 严格一致 + expectedOwnerTaskId/expectedGenerationId 匹配 + 池活跃
  // 拒收），盘面代际核验只对「目录还在的树」做；目录不在时走下方受检 prune +
  // 调用方决策的分支删除（集成/非托管分支照旧不动），不强删、可核验、留审计。
  if (expectedGenerationId && fs.existsSync(wtDir)) {
    const generationMismatch = await verifyWorktreeGeneration(
      repoDir,
      wtDir,
      expectedGenerationId,
      metadata?.cleanupStatus === 'pooled' || options.allowDetached ? undefined : metadata?.branch || undefined
    )
    if (generationMismatch) return { ok: false, status: 'retained', path: wtDir, reason: generationMismatch }
  }
  if (metadata?.ownerTaskId === WORKTREE_POOL_OWNER && worktreePoolByRepo.get(worktreePathKey(repoDir))?.has(worktreePathKey(wtDir))) {
    return { ok: false, status: 'retained', path: wtDir, reason: 'worktree is active in the reuse pool' }
  }
  // Reliable owner sidecar metadata is required above; branch is guaranteed non-empty.
  const branch = metadata.branch
  // 残留清单：目录已回收但 git 注册/分支仍在的部分成功残肢，随结果上报不静默
  const residue: string[] = []
  if (metadata?.manualKeep) {
    try { updateMetadata(metadata, { cleanupStatus: 'retained', cleanupReason: 'manual keep requested' }) } catch {}
    return { ok: false, status: 'retained', path: wtDir, branch, reason: 'manual keep requested' }
  }
  if (options.beforeReclaim) {
    let released = false
    try { released = await options.beforeReclaim(wtDir) } catch {}
    if (!released) {
      const reason = 'backend session is still active or could not be released; worktree retained'
      try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'failed', cleanupReason: reason }) } catch {}
      return { ok: false, status: 'failed', path: wtDir, branch, reason }
    }
  }
  // 项4 证据门槛：目录不在时的补清以 Git 注册仍在案为界——sidecar 独证不足（注册
  // 已被此前 prune 移除的旧记录无法核验树曾在案，同名分支可能是外置资产），保留
  // 分支并按 failed 持续报告；注册在案（可核验）才走下方受检 prune + 分支补清。
  if (expectedGenerationId && !fs.existsSync(wtDir)) {
    const registrationPresent = await managedWorktreeRegistrationPresent(repoDir, wtDir)
    if (!registrationPresent) {
      return { ok: false, status: 'failed', path: wtDir, branch, reason: `current Git worktree registration could not be found${branch ? `; branch ${branch} retained` : ''}` }
    }
  }
  let forceRemove = !!options.force
  if (fs.existsSync(wtDir)) {
    const cleanliness = await worktreeDirty(wtDir)
    if (!options.force && !cleanliness.ok) {
      try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'failed', cleanupReason: 'could not determine worktree status' }) } catch {}
      return { ok: false, status: 'failed', path: wtDir, branch, reason: 'could not determine worktree status' }
    }
    if (!options.force && cleanliness.dirty) {
      try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'retained', cleanupReason: 'uncommitted changes' }) } catch {}
      return { ok: false, status: 'retained', path: wtDir, branch, reason: 'uncommitted changes' }
    }
    if (cleanliness.artifactsOnly) forceRemove = true
    // 归池优先（仅限非 force 且干净的管理分支 worktree）：detach 解绑分支占用 + 挂池标记（不删分支），
    // 目录与注册留给下一次派单换基线复用；归还失败回落常规移除路径，回收语义不变
    if (options.repool && !options.force && cleanliness.ok && !cleanliness.dirty && branch.startsWith(MANAGED_BRANCH_PREFIX)) {
      const repoolState = await releaseWorktreeToPool(repoDir, wtDir, branch, metadata, options.repoolTimeoutMs)
      if (repoolState === 'pooled') {
        return { ok: true, status: 'pooled', path: wtDir, branch, reason: 'returned to worktree pool for reuse' }
      }
      if (repoolState === 'unconfirmed-kill') {
        const reason = 'repool switch --detach process-tree termination unconfirmed; worktree and branch preserved fail-closed'
        try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'failed', cleanupReason: reason }) } catch {}
        return { ok: false, status: 'failed', path: wtDir, branch, reason }
      }
    }
  }
  if (!fs.existsSync(wtDir)) {
    // 目录已被外力清掉（崩溃竞态/手工删除）：prune 从顺手一带变为受检步骤——
    // 失败即 .git/worktrees/<name> 注册残留，重试一次仍败进残留清单；树杀未确认则立刻停写保留分支
    let pruned = await runGitWithLockRetry(repoDir, ['worktree', 'prune'], 30000, undefined, true)
    if (!pruned.ok && pruned.treeKillConfirmed !== false) {
      await new Promise((resolve) => setTimeout(resolve, CLEANUP_RETRY_DELAY_MS))
      pruned = await runGitWithLockRetry(repoDir, ['worktree', 'prune'], 30000, undefined, true)
    }
    if (pruned.treeKillConfirmed === false) {
      const reason = `worktree prune process-tree termination unconfirmed; branch and registration preserved (${gitError(pruned)})`
      try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'failed', cleanupReason: reason }) } catch {}
      return { ok: false, status: 'failed', path: wtDir, branch, reason }
    }
    if (!pruned.ok) residue.push(`git 注册 ${path.join(repoDir, '.git', 'worktrees', name)}`)
  } else {
    const removeGuard = (expectedGenerationId || options.beforeRemoveAttempt)
      ? async () => {
          if (expectedGenerationId) {
            const g = await verifyWorktreeGeneration(
              repoDir,
              wtDir,
              expectedGenerationId,
              metadata?.cleanupStatus === 'pooled' || options.allowDetached ? undefined : metadata?.branch || undefined
            )
            if (g) return g
          }
          if (options.beforeRemoveAttempt) return options.beforeRemoveAttempt()
          return null
        }
      : undefined
    const releaseDeleteLock = acquireWorktreeDeleteLock(wtDir)
    let removed: GitCommandResult
    try {
      removed = await removeWorktreeDir(repoDir, wtDir, { force: forceRemove, unlockLocked: options.unlockLocked, beforeAttempt: removeGuard })
    } finally {
      releaseDeleteLock()
    }
    if (removed.guardBlocked) {
      return { ok: false, status: 'retained', path: wtDir, branch, reason: removed.guardBlocked }
    }
    if (!removed.ok) {
      const reason = gitError(removed)
      if (metadata) updateMetadata(metadata, { cleanupStatus: 'failed', cleanupReason: reason })
      return { ok: false, status: 'failed', path: wtDir, branch, reason }
    }
  }
  if (options.deleteBranch && branch && branch.startsWith(MANAGED_BRANCH_PREFIX)) {
    const present = await branchExists(repoDir, branch)
    if (present) {
      if (options.expectedBranchTipSha) {
        const del = await deleteBranchAtExpectedSha(repoDir, branch, options.expectedBranchTipSha)
        if (!del.ok && (await branchExists(repoDir, branch))) {
          residue.push(`分支 ${branch}（已偏离预期基线或受保护：${del.reason ?? '保留'}）`)
        }
      } else {
        const deleted = await deleteBranchWithRetry(repoDir, branch)
        if (!deleted && (await branchExists(repoDir, branch))) residue.push(`分支 ${branch}`)
      }
    }
  }
  if (residue.length) {
    const reason = `worktree 目录已回收但存在残留：${residue.join('、')}`
    try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'retained', cleanupReason: reason }) } catch {}
    return { ok: false, status: 'retained', path: wtDir, branch, reason, residue }
  }
  try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'removed', cleanedAt: Date.now(), cleanupReason: undefined }) } catch {
    return { ok: false, status: 'failed', path: wtDir, branch, reason: 'cleanup metadata could not be persisted' }
  }
  return { ok: true, status: 'removed', path: wtDir, branch }
}

/** Persist a user-visible keep marker without touching the worktree itself. */
export async function setWorktreeManualKeep(wtDir: string, manualKeep = true): Promise<boolean> {
  const resolved = await resolveManagedWorktree(wtDir)
  if (!resolved?.metadata) return false
  try {
    updateMetadata(resolved.metadata, {
      manualKeep,
      cleanupStatus: manualKeep ? 'retained' : resolved.metadata.cleanupStatus,
      cleanupReason: manualKeep ? 'manual keep requested' : undefined
    })
  } catch { return false }
  return true
}

/** 改绑核验的任务侧证据（全部取自任务登记，绝不拿磁盘现场自证）。 */
export interface WorktreeOwnerExpectation {
  /** 任务登记里固化的世代 id——缺失即拒绝核实（同名删树重建后旧残单不得凭磁盘自证翻面） */
  generationId?: string
  /** 出生时的磁盘 owner（建单时挂在领队名下）；绑定-翻面之间崩溃的恢复重入按目标 owner 放行 */
  ownerTaskId?: string
  /** 出生分支——池化复用会换分支，世代不变，靠它挡「旧任务携原世代认领换branch后的树」 */
  branch?: string
}

/**
 * 磁盘归属核实+改绑（建单门禁翻面前的唯一绑定出口）。核验+写入整体持同一路径锁
 * （与池化复用/回收的临界区互斥，池化复用给新任务不能插进核验与写入之间）。
 * 全部条件过才允许改绑：
 * ① 任务侧独立证据齐备——世代/出生 owner/出生分支三项都取自任务登记；缺任一即
 *    拒绝核实（世代绝不退回 sidecar 元数据自带值自证：同名删树重建后磁盘是棵
 *    陌生新树，自证等于替别人认领）；
 * ② 目录存在——被外力清掉的目录（崩溃竞态/手工删除）一律 false，不认「元数据还在」；
 * ③ 身份对应——sidecar 元数据的 repoDir/path 与目标路径一致（同名不同位的登记不认），
 *    且元数据世代与任务证据世代严格相等；
 * ④ 树处于可绑定状态——未归池（owner 非池标记、状态非 pooled、不在进程内池登记）、
 *    磁盘 owner 恰为出生 owner（正常建单交接）或已是目标 owner（绑定-翻面之间崩溃
 *    的恢复重入）；池化复用已把树交给新任务时，旧任务携原世代调用必须 false 且
 *    新 owner 不被改写；
 * ⑤ Git 注册在案+分支一致+世代一致——verifyWorktreeGeneration 盘 .git 指针、admin
 *    目录、Git 注册表，分支以任务证据为准（不用元数据自带分支自证）。
 * 任一步不满足返回 false（fail-closed）：调用方保持门禁走具名终态，绝不把子单
 * 派发到不存在/不属于自己的树上。
 */
export async function setWorktreeOwner(wtDir: string, ownerTaskId: string, expected: WorktreeOwnerExpectation = {}): Promise<boolean> {
  if (!ownerTaskId.trim()) return false
  const generationId = expected.generationId?.trim()
  if (!generationId) return false
  const expectedOwner = expected.ownerTaskId?.trim()
  if (!expectedOwner) return false
  const expectedBranch = expected.branch?.trim()
  if (!expectedBranch) return false
  return withWorktreePathLock(wtDir, async () => {
    if (!fs.existsSync(wtDir)) return false
    const resolved = await resolveManagedWorktree(wtDir)
    if (!resolved?.metadata) return false
    const { repoDir, metadata } = resolved
    if (!sameWorktreePath(metadata.repoDir, repoDir) || !sameWorktreePath(metadata.path, wtDir)) return false
    if (!metadata.generationId || metadata.generationId !== generationId) return false
    if (metadata.ownerTaskId === WORKTREE_POOL_OWNER || metadata.cleanupStatus === 'pooled') return false
    if (worktreePoolByRepo.get(worktreePathKey(repoDir))?.has(worktreePathKey(wtDir))) return false
    if (metadata.ownerTaskId !== expectedOwner && metadata.ownerTaskId !== ownerTaskId.trim()) return false
    if (await verifyWorktreeGeneration(repoDir, wtDir, generationId, expectedBranch)) return false
    try { updateMetadata(metadata, { ownerTaskId: ownerTaskId.trim() }) } catch { return false }
    return true
  })
}

/** Update cleanup provenance when a secondary branch operation fails. */
export async function markWorktreeCleanup(
  wtDir: string,
  cleanupStatus: WorktreeCleanupStatus,
  cleanupReason?: string
): Promise<boolean> {
  const resolved = await resolveManagedWorktree(wtDir)
  if (!resolved?.metadata) return false
  try {
    updateMetadata(resolved.metadata, {
      cleanupStatus,
      cleanupReason,
      ...(cleanupStatus === 'removed' ? { cleanedAt: Date.now() } : {})
    })
  } catch { return false }
  return true
}

/** Backward-compatible boolean wrapper. It is fail-closed for dirty/manual-kept trees. */
export async function removeWorktree(wtDir: string, expectedOwnerTaskId?: string, beforeReclaim?: (wtDir: string) => Promise<boolean>): Promise<boolean> {
  const result = await reclaimWorktree(wtDir, { deleteBranch: true, beforeReclaim, ...(expectedOwnerTaskId !== undefined ? { expectedOwnerTaskId } : {}) })
  return result.ok
}

/** 删除分支（best-effort）。用 -D：跨 worktree 场景 -d 的"是否已合并"判定不可靠，由调用方保证内容已合入集成分支。 */
export async function deleteBranch(workdir: string, name: string): Promise<boolean> {
  if (!workdir || !name) return false
  return (await runGit(workdir, ['branch', '-D', name], 15000)).ok
}

/** 清扫带可靠 owner metadata 的遗留 worktree。缺失归属的目录或 Git 注册仅报告并保留；
 *  keepTask 第二参传入该目录的 owner metadata：续链集成 worktree 的保留判定需要它。 */
export async function pruneWorktrees(
  repoDir: string,
  keepTask: (taskId: string, worktree?: WorktreeInfo) => boolean = () => false,
  options: {
    maxAgeMs?: number
    initializingCorpseMinAgeMs?: number
    now?: number
    claimWorktree?: (taskId: string, mergeWorktree: boolean) => WorktreePruneLease | undefined
    beforeReclaim?: (wtDir: string) => Promise<boolean>
  } = {}
): Promise<WorktreePruneResult> {
  const root = await repositoryRoot(repoDir)
  const result: WorktreePruneResult = { repoDir: root ?? repoDir, scanned: 0, removed: [], retained: [], failed: [] }
  if (!root) return result
  const worktreeDir = managedRoot(root)
  let entries: fs.Dirent[] = []
  try { entries = fs.readdirSync(worktreeDir, { withFileTypes: true }) } catch {}
  const names = new Set(entries.filter((entry) => entry.isDirectory() && entry.name !== WORKTREE_METADATA_DIR).map((entry) => entry.name))
  for (const metadata of listWorktreeMetadata(root)) names.add(path.basename(metadata.path))
  for (const name of listMetadataFileNames(root)) names.add(name)
  const common = await runGit(root, ['rev-parse', '--git-common-dir'])
  const gitDir = common.ok && common.stdout.trim() ? commonGitDir(root, common.stdout.trim()) : ''
  const registrations = gitDir ? listManagedWorktreeRegistrations(root, gitDir) : new Map<string, RegisteredWorktree>()
  for (const name of registrations.keys()) names.add(name)
  const localBranches = await listLocalBranches(root)
  const hasBranch = async (branch: string) => localBranches ? localBranches.has(branch) : await branchExists(root, branch)
  const now = options.now ?? Date.now()
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_WORKTREE_MAX_AGE_MS)
  const initializingCorpseMinAgeMs = Math.max(0, options.initializingCorpseMinAgeMs ?? WORKTREE_INITIALIZING_CORPSE_MIN_AGE_MS)
  // 遍历按路径键去重：磁盘目录（真实写法）与 sidecar/Git 注册表记录的别名写法是同一棵树，
  // 折叠后重复计数会把同一现场扫两遍（第二遍因第一遍已收场误报「元数据缺失」）
  const scannedKeys = new Set<string>()
  for (const name of names) {
    const scanKey = worktreePathKey(path.join(worktreeDir, name))
    if (scannedKeys.has(scanKey)) continue
    scannedKeys.add(scanKey)
    const wtPath = path.join(worktreeDir, name)
    const sidecarPath = metadataFile(root, name)
    const metadata = readMetadataFile(sidecarPath)
    result.scanned++
    // 登记查找与世代核验同一套折叠语义（registeredWorktreeForPath）：磁盘目录名与
    // Git 注册表键仅大小写不同（别名写法落盘的 gitdir）时，字面量键取不到登记。
    // I16 反归属自证红线：无独立 sidecar 凭据的 .agentdeck-merge-* 绝不读取现场 agentdeck-generation 自证归属，一律保留并上报 failed。
    const registration = registeredWorktreeForPath(registrations, wtPath)
    const reliableMetadata = metadata
      // 元数据 repoDir/path 与现场的一致性按别名折叠判定：另一进程按别名写法落盘的
      // 元数据不得被误判「不匹配」而拒绝清扫（漏回收），也不得放过真正错位的登记
      && sameWorktreePath(metadata.repoDir, root)
      && sameWorktreePath(metadata.path, wtPath)
      && !!metadata.ownerTaskId.trim()
    if (!metadata || !reliableMetadata) {
      // I16 合并脚手架优先拒收门禁：缺少可靠独立 owner sidecar 的 .agentdeck-merge-* 绝不得走 initializing 残尸或空目录例外强删
      if (hasMergeScaffoldMarker(name, MERGE_SCAFFOLD_MARKER)) {
        const registeredBranchExists = registration?.branch ? await hasBranch(registration.branch) : false
        const evidence = [
          fs.existsSync(wtPath) ? `目录 ${wtPath}` : '',
          registration ? `git 注册 ${registration.registrationPath}${registration.head ? '' : ' (missing HEAD)'}` : '',
          registeredBranchExists ? `分支 ${registration?.branch}` : ''
        ].filter(Boolean).join('；')
        result.failed.push({
          name,
          reason: `merge 脚手架缺少可靠 owner 元数据，现场保留且未尝试清理${evidence ? `：${evidence}` : ''}`
        })
        continue
      }
      // 磁盘目录与 Git 注册都已彻底不存在的坏/陈旧 sidecar：安全回收侧车文件本身（不删分支），
      // 不再作为无主残留误报进 failed 清单。
      if (!fs.existsSync(wtPath) && !registration) {
        removeMetadata(root, name)
        continue
      }
      const isInitializingCorpse = !metadata
        && !fs.existsSync(sidecarPath)
        && !!registration?.locked
        && registration.lockedReason === 'initializing'
      if (isInitializingCorpse) {
        const inPool = worktreePoolByRepo.get(worktreePathKey(root))?.has(worktreePathKey(wtPath)) ?? false
        const dirStat = (() => { try { return fs.statSync(wtPath) } catch { return null } })()
        const corpseStamp = registration.lockedMtimeMs ?? dirStat?.mtimeMs ?? dirStat?.birthtimeMs ?? now
        if (inPool) {
          result.retained.push({ name, reason: 'worktree is active in the reuse pool' })
          continue
        }
        if (initializingCorpseMinAgeMs > 0 && now - corpseStamp < initializingCorpseMinAgeMs) {
          result.retained.push({ name, reason: 'initializing worktree is within grace window' })
          continue
        }
        if (keepTask(name, {
          ownerTaskId: name,
          generationId: '',
          repoDir: root,
          path: wtPath,
          branch: registration.branch ?? '',
          baseSha: '',
          createdAt: corpseStamp,
          cleanupStatus: 'active'
        })) {
          result.retained.push({ name, reason: 'initializing worktree belongs to active task' })
          continue
        }
        const lease = options.claimWorktree?.(name, true)
        if (!lease) {
          result.retained.push({ name, reason: 'cleanup ownership could not be established' })
          continue
        }
        try {
          const outcome = await withWorktreePathLock(wtPath, async () => {
            if (readMetadataFile(sidecarPath)) return { status: 'retained' as const, reason: 'owner metadata appeared concurrently' }
            if (worktreePoolByRepo.get(worktreePathKey(root))?.has(worktreePathKey(wtPath))) {
              return { status: 'retained' as const, reason: 'worktree entered reuse pool concurrently' }
            }
            if (options.beforeReclaim && !(await options.beforeReclaim(wtPath))) {
              return { status: 'retained' as const, reason: 'worktree session release was aborted before cleanup' }
            }
            if (fs.existsSync(wtPath)) {
              const removed = await removeWorktreeDir(root, wtPath, { force: true, unlockLocked: true })
              if (!removed.ok) return { status: 'failed' as const, reason: gitError(removed) }
              return { status: 'removed' as const }
            }
            try { fs.rmSync(path.join(registration.registrationPath, 'locked'), { force: true }) } catch {}
            const pruned = await runGitWithLockRetry(root, ['worktree', 'prune'], 30000, undefined, true)
            if (!pruned.ok) return { status: 'failed' as const, reason: gitError(pruned) }
            return { status: 'removed' as const }
          })
          if (outcome.status === 'removed') result.removed.push(name)
          else if (outcome.status === 'retained') result.retained.push({ name, reason: outcome.reason ?? 'retained' })
          else result.failed.push({ name, reason: outcome.reason ?? 'cleanup failed' })
          continue
        } finally {
          lease.release()
        }
      }
      // 项8：无主空树残骸回收——三方归属证据全空（无 sidecar 元数据、无 Git 注册）
      // 且目录本身为空：识别为建树中断残骸回收。rmdir 只接受空目录，天然不误删
      // 有内容的树；有任何证据（注册/分支/元数据错位）的现场仍走下方 failed 清单
      // 保留（证据清单可见），绝不凭「看起来没主」动有内容的树。
      const ownerlessEmpty = !metadata && !registration && (() => {
        try { return fs.existsSync(wtPath) && fs.readdirSync(wtPath).length === 0 } catch { return false }
      })()
      if (ownerlessEmpty) {
        try { fs.rmdirSync(wtPath); result.removed.push(name); continue } catch { /* rmdir 失败（竞态占用等）落回 failed 清单 */ }
      }
      const registeredBranchExists = registration?.branch ? await hasBranch(registration.branch) : false
      const evidence = [
        fs.existsSync(wtPath) ? `目录 ${wtPath}` : '',
        registration ? `git 注册 ${registration.registrationPath}${registration.head ? '' : ' (missing HEAD)'}` : '',
        registeredBranchExists ? `分支 ${registration?.branch}` : ''
      ].filter(Boolean).join('；')
      result.failed.push({
        name,
        reason: `owner 元数据缺失或不匹配，现场保留且未尝试清理${evidence ? `：${evidence}` : ''}`
      })
      continue
    }
    // merge 临时目录（.agentdeck-merge-* / .agentdeck-merge-detach-*）是施工脚手架非成果载体：
    // 集成结果都落在分支上，owner 存续（哪怕在册且检出同一集成分支）不构成保留理由——
    // crashLeftover 判定先于 keepTask，直接进回收流程（租约照拿，拿不到 retain 待下轮）；
    // isIntegrationBranch 守卫照旧：只删目录与侧车，集成分支仅删任务的显式路径可带走。
    const crashLeftover = hasMergeScaffoldMarker(name, MERGE_SCAFFOLD_MARKER)
    const owner = metadata.ownerTaskId
    const pooledEntry = metadata?.ownerTaskId === WORKTREE_POOL_OWNER
    if (pooledEntry && worktreePoolByRepo.get(worktreePathKey(root))?.has(worktreePathKey(wtPath))) {
      result.retained.push({ name, reason: 'worktree is active in the reuse pool' })
      continue
    }
    if (pooledEntry && processOwnerState(metadata?.poolProcess) !== 'dead') {
      result.retained.push({ name, reason: 'pool owner process is live or cannot be verified dead' })
      continue
    }
    if (!crashLeftover && owner && owner !== WORKTREE_POOL_OWNER && keepTask(owner, metadata ?? undefined)) {
      result.retained.push({ name, reason: 'owner task or Git operation is still active' })
      continue
    }
    if (metadata?.cleanupStatus === 'removed' && !fs.existsSync(wtPath)
      && metadata.branch.startsWith(MANAGED_BRANCH_PREFIX) && !(await hasBranch(metadata.branch))) {
      if (registration) {
        result.failed.push({ name, reason: `worktree directory and branch are gone but Git registration remains: ${registration.registrationPath}`, ...(owner && owner !== name ? { ownerTaskId: owner } : {}) })
      }
      continue
    }
    if (!metadata.generationId) {
      result.failed.push({ name, reason: 'legacy worktree metadata has no generation identity', ...(owner && owner !== name ? { ownerTaskId: owner } : {}) })
      continue
    }
    const generationMismatch = await verifyWorktreeGeneration(
      root,
      wtPath,
      metadata.generationId,
      metadata.cleanupStatus === 'pooled' ? undefined : metadata.branch || undefined
    )
    // 项4：目录已消失的条目不再被盘面代际核验失败拦在 failed 清单外——核验依赖
    // 目录内指针/标记，目录不在必败；放行到下游（removed 状态的既有收场流程 /
    // reclaimWorktreeUnlocked 的受检 prune + 证据核验分支删除）。目录还在的树
    // 照旧 fail-closed。
    if (generationMismatch && fs.existsSync(wtPath)) {
      // 池损坏条目的脱池留痕（retainUnverifiablePoolEntry 标记的 failed 记录）随清扫
      // 上报一并可见：重启清扫可凭处置记录识别「这是复用时代际校验失败脱池的现场」
      const recordedDisposal = metadata.cleanupStatus === 'failed' && metadata.cleanupReason
        ? `；处置记录：${metadata.cleanupReason}`
        : ''
      const reason = `${generationMismatch}${metadata.branch ? `; branch ${metadata.branch} retained` : ''}${recordedDisposal}`
      result.failed.push({ name, reason, ...(owner && owner !== name ? { ownerTaskId: owner } : {}) })
      continue
    }
    if (metadata?.cleanupStatus === 'removed' && !fs.existsSync(wtPath)) {
      if (metadata.branch.startsWith(MANAGED_BRANCH_PREFIX) && !(await hasBranch(metadata.branch))) {
        // Already fully reclaimed; retain the sidecar as an audit record.
        continue
      }
      if (isIntegrationBranch(metadata.branch)) {
        result.retained.push({ name, reason: 'integration branch is only deletable via explicit task deletion' })
      } else {
        // I16：历史 removed 审计侧车在目录与注册已清空后不具备删除同名重建/保留分支的独立归属凭据，一律保留分支
        result.retained.push({ name, reason: 'worktree already removed; audit sidecar cannot authorize deleting a recreated or kept branch' })
      }
      continue
    }
    if (metadata?.manualKeep) {
      result.retained.push({ name, reason: 'manual keep requested' })
      continue
    }
    const stat = (() => { try { return fs.statSync(wtPath) } catch { return null } })()
    const createdAt = metadata?.createdAt ?? stat?.birthtimeMs ?? stat?.mtimeMs ?? now
    if (!crashLeftover && maxAgeMs > 0 && now - createdAt < maxAgeMs) {
      result.retained.push({ name, reason: 'within retention window' })
      continue
    }
    const lease = pooledEntry ? undefined : options.claimWorktree?.(owner, crashLeftover)
    if (!lease && !pooledEntry) {
      result.retained.push({ name, reason: 'cleanup ownership could not be established' })
      continue
    }
    try {
      // 集成分支与死亡复用池条目对清扫路径只减目录、不减分支：
      // 集成分支结果落在分支上；复用池条目归池时已 detach，旧侧车所记分支可能已被外力重建，绝不凭旧池目录代际授权删枝。
      // 施工脚手架对脏判定豁免（force）：租约已确保无在途 Git 操作、仓库任务全部终态，
      // 崩溃残留的冲突/半成品状态不构成保留理由。
      const reclaimOptions = {
        ...(crashLeftover ? { force: true } : {}),
        deleteBranch: !pooledEntry && !isIntegrationBranch(metadata?.branch),
        expectedOwnerTaskId: metadata.ownerTaskId,
        expectedGenerationId: metadata.generationId,
        beforeReclaim: options.beforeReclaim
      }
      const reclaimed = await reclaimWorktree(wtPath, reclaimOptions)
      if (reclaimed.ok) result.removed.push(name)
      else if (reclaimed.residue?.length) {
        // 部分成功（目录已回收、分支/注册残留）映射进 failed：启动清扫的接线
        // （index.ts/system.ts → noteWorktreeCleanupFailure）据此把残留记上时间线，
        // 不再混进 retained 静默——这是「重派 branch already exists」连环的可见化出口。
        result.failed.push({ name, reason: reclaimed.reason ?? 'partial cleanup', ...(owner && owner !== name ? { ownerTaskId: owner } : {}) })
      }
      else if (reclaimed.status === 'retained') result.retained.push({ name, reason: reclaimed.reason ?? 'retained by policy' })
      else result.failed.push({ name, reason: reclaimed.reason ?? 'cleanup failed', ...(owner && owner !== name ? { ownerTaskId: owner } : {}) })
    } finally {
      lease?.release()
    }
  }
  return result
}

/** Startup wrapper（maxAgeMs 默认 0）：返回完整报告而非仅 removed 名单——启动清扫据此把
 *  回收失败（含 merge 尸体占用）记上时间线，不再静默丢弃。 */
export async function sweepWorktrees(
  repoDir: string,
  keepTask: (taskId: string, worktree?: WorktreeInfo) => boolean,
  options: {
    maxAgeMs?: number
    initializingCorpseMinAgeMs?: number
    now?: number
    claimWorktree?: (taskId: string, mergeWorktree: boolean) => WorktreePruneLease | undefined
    beforeReclaim?: (wtDir: string) => Promise<boolean>
  } = {}
): Promise<WorktreePruneResult> {
  // Ownerless worktrees remain fail-closed even when clean; callers receive them in failed.
  const report = await pruneWorktrees(repoDir, keepTask, {
    ...options,
    maxAgeMs: options.maxAgeMs ?? 0
  })
  await retireDeliveredSnapshots(repoDir, options.now ?? Date.now()).catch(() => {})
  return report
}

const DIR_SIZE_MAX_DEPTH = 32
const DIR_SIZE_TIME_BUDGET_MS = 1500

async function measureDirSizeBytes(dir: string, deadlineMs: number, depth = 0): Promise<{ bytes: number; truncated: boolean }> {
  if (!fs.existsSync(dir)) return { bytes: 0, truncated: false }
  if (depth > DIR_SIZE_MAX_DEPTH || Date.now() > deadlineMs) return { bytes: 0, truncated: true }
  let bytes = 0
  let truncated = false
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch {
    return { bytes: 0, truncated: true }
  }
  for (const entry of entries) {
    if (Date.now() > deadlineMs) {
      truncated = true
      break
    }
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      const sub = await measureDirSizeBytes(full, deadlineMs, depth + 1)
      bytes += sub.bytes
      if (sub.truncated) truncated = true
    } else if (entry.isFile()) {
      try {
        const st = await fs.promises.stat(full)
        bytes += st.size
      } catch {}
    }
  }
  return { bytes, truncated }
}

/** 盘点指定仓库下 `.agentdeck-worktrees` 的占盘与状态分类（只读扫描，不触发清理或解锁）。 */
export async function inspectWorktrees(
  repoDir: string,
  tasks: readonly Task[],
  options: {
    maxAgeMs?: number
    maxIntegratedIdleMs?: number
    initializingCorpseMinAgeMs?: number
    now?: number
    /** Git 工作台只读取归属和状态，跳过递归容量统计。清理页面默认保留统计。 */
    measureSize?: boolean
    recycleStaleMetadata?: boolean
  } = {}
): Promise<WorktreeInspectItem[]> {
  const root = await repositoryRoot(repoDir)
  if (!root) return []
  const worktreeDir = managedRoot(root)
  let entries: fs.Dirent[] = []
  try { entries = fs.readdirSync(worktreeDir, { withFileTypes: true }) } catch {}
  const names = new Set(entries.filter((entry) => entry.isDirectory() && entry.name !== WORKTREE_METADATA_DIR).map((entry) => entry.name))
  for (const metadata of listWorktreeMetadata(root)) names.add(path.basename(metadata.path))
  for (const name of listMetadataFileNames(root)) names.add(name)
  const common = await runGit(root, ['rev-parse', '--git-common-dir'], 15000, readOnlyGitEnv())
  const gitDir = common.ok && common.stdout.trim() ? commonGitDir(root, common.stdout.trim()) : ''
  const registrations = gitDir ? listManagedWorktreeRegistrations(root, gitDir) : new Map<string, RegisteredWorktree>()
  for (const name of registrations.keys()) names.add(name)
  const localBranches = await listLocalBranches(root)

  const now = options.now ?? Date.now()
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_WORKTREE_MAX_AGE_MS)
  const initializingCorpseMinAgeMs = Math.max(0, options.initializingCorpseMinAgeMs ?? WORKTREE_INITIALIZING_CORPSE_MIN_AGE_MS)
  const pool = worktreePoolByRepo.get(worktreePathKey(root))
  const scannedKeys = new Set<string>()
  const items: WorktreeInspectItem[] = []

  for (const name of names) {
    const wtPath = path.join(worktreeDir, name)
    const scanKey = worktreePathKey(wtPath)
    if (scannedKeys.has(scanKey)) continue
    scannedKeys.add(scanKey)

    const sidecarPath = metadataFile(root, name)
    const metadata = readMetadataFile(sidecarPath)
    const registration = registeredWorktreeForPath(registrations, wtPath)
    const existsOnDisk = fs.existsSync(wtPath)

    const reliableMetadata = metadata
      && sameWorktreePath(metadata.repoDir, root)
      && sameWorktreePath(metadata.path, wtPath)
      && !!metadata.ownerTaskId.trim()

    // 磁盘目录与 Git 注册都不存在的孤立侧车：无论 cleanupStatus 或元数据是否有效/错位，
    // 巡检一律忽略（不再产出幽灵条目）。仅在 recycleStaleMetadata 开关打开时回收侧车文件本身；
    // 严禁触碰任何 Git 分支（I16：审计侧车绝不授权删枝）。
    if (!existsOnDisk && !registration) {
      if (options.recycleStaleMetadata === true) {
        const metadataOwnerId = metadata?.ownerTaskId
        const activeHolder = !!metadataOwnerId
          && tasks.some((task) => task.id === metadataOwnerId
            && (task.status === 'running' || task.status === 'queued' || task.gitOperation !== undefined))
        const staleAgeMs = metadata ? Math.max(0, now - metadata.createdAt) : undefined
        if (!activeHolder && (!metadata || !reliableMetadata || metadata.cleanupStatus !== 'removed' || (staleAgeMs !== undefined && staleAgeMs >= maxAgeMs))) {
          removeMetadata(root, name)
        }
      }
      continue
    }
    if (!existsOnDisk && reliableMetadata && metadata?.cleanupStatus === 'removed') {
      const hasLiveBranch = Boolean(metadata.branch
        && metadata.branch.startsWith(MANAGED_BRANCH_PREFIX)
        && (localBranches ? localBranches.has(metadata.branch) : await branchExists(root, metadata.branch)))
      if (!hasLiveBranch) {
        if (registration) {
          items.push({
            repoDir: root,
            name,
            path: wtPath,
            ...(metadata.branch ? { branch: metadata.branch } : {}),
            ...(metadata.ownerTaskId !== WORKTREE_POOL_OWNER ? { ownerTaskId: metadata.ownerTaskId } : {}),
            kind: 'failed',
            createdAt: metadata.createdAt,
            ageMs: Math.max(0, now - metadata.createdAt),
            sizeBytes: 0,
            sizeEstimated: false,
            reclaimable: false,
            reason: `worktree directory and branch are gone but Git registration remains: ${registration.registrationPath}`
          })
        }
        continue
      }
      items.push({
        repoDir: root,
        name,
        path: wtPath,
        branch: metadata.branch,
        ...(metadata.ownerTaskId !== WORKTREE_POOL_OWNER ? { ownerTaskId: metadata.ownerTaskId } : {}),
        kind: registration ? 'failed' : 'retained',
        createdAt: metadata.createdAt,
        ageMs: Math.max(0, now - metadata.createdAt),
        sizeBytes: 0,
        sizeEstimated: false,
        reclaimable: false,
        reason: registration
          ? `worktree already removed with residual Git registration (${registration.registrationPath}); branch retained (audit sidecar cannot authorize branch deletion)`
          : (isIntegrationBranch(metadata.branch)
            ? 'integration branch is only deletable via explicit task deletion'
            : 'worktree already removed; branch retained (audit sidecar cannot authorize branch deletion)')
      })
      continue
    }
    // 安全不变量（M1 / 14b-ii）：目录消失但 Git 注册残留时绝不能忽略。
    // 可靠 removed 侧车已在上一分支上报 failed；其余元数据状态在这里兜底为不可回收 failed。
    if (!existsOnDisk && registration && !(reliableMetadata && metadata?.cleanupStatus === 'removed')) {
      const branch = metadata?.branch || registration.branch
      items.push({
        repoDir: root,
        name,
        path: wtPath,
        ...(branch ? { branch } : {}),
        ...(metadata?.ownerTaskId && metadata.ownerTaskId !== WORKTREE_POOL_OWNER ? { ownerTaskId: metadata.ownerTaskId } : {}),
        kind: 'failed',
        ...(metadata?.createdAt !== undefined ? { createdAt: metadata.createdAt, ageMs: Math.max(0, now - metadata.createdAt) } : {}),
        sizeBytes: 0,
        sizeEstimated: false,
        reclaimable: false,
        reason: `worktree directory is gone but Git registration remains: ${registration.registrationPath}`
      })
      continue
    }

    const size = existsOnDisk && options.measureSize !== false
      ? await measureDirSizeBytes(wtPath, Date.now() + DIR_SIZE_TIME_BUDGET_MS)
      : { bytes: 0, truncated: existsOnDisk }
    const stat = existsOnDisk ? (() => { try { return fs.statSync(wtPath) } catch { return null } })() : null

    if (!metadata || !reliableMetadata) {
      // I16 合并脚手架优先拒收门禁：与 pruneWorktrees 同口径，无可靠独立 sidecar 的 merge 目录绝不标为可回收残尸
      if (hasMergeScaffoldMarker(name, MERGE_SCAFFOLD_MARKER)) {
        const stamp = stat?.birthtimeMs ?? stat?.mtimeMs
        items.push({
          repoDir: root,
          name,
          path: wtPath,
          ...(registration?.branch ? { branch: registration.branch } : {}),
          kind: 'orphan',
          ...(stamp !== undefined ? { createdAt: stamp, ageMs: Math.max(0, now - stamp) } : {}),
          sizeBytes: size.bytes,
          sizeEstimated: size.truncated,
          reclaimable: false,
          reason: 'merge scaffold missing reliable owner metadata'
        })
        continue
      }
      const isInitCorpse = !metadata && !fs.existsSync(sidecarPath) && !!registration?.locked && registration.lockedReason === 'initializing'
      if (isInitCorpse) {
        const corpseStamp = registration.lockedMtimeMs ?? stat?.mtimeMs ?? stat?.birthtimeMs ?? now
        const ageMs = Math.max(0, now - corpseStamp)
        const inGrace = initializingCorpseMinAgeMs > 0 && ageMs < initializingCorpseMinAgeMs
        items.push({
          repoDir: root,
          name,
          path: wtPath,
          ...(registration.branch ? { branch: registration.branch } : {}),
          kind: inGrace ? 'retained' : 'corpse',
          createdAt: corpseStamp,
          ageMs,
          sizeBytes: size.bytes,
          sizeEstimated: size.truncated,
          reclaimable: !inGrace && !(pool?.has(scanKey) ?? false),
          reason: inGrace ? 'initializing worktree is within grace window' : 'locked initializing corpse'
        })
        continue
      }
      const ownerlessEmpty = !metadata && !registration && (() => {
        try { return existsOnDisk && fs.readdirSync(wtPath).length === 0 } catch { return false }
      })()
      if (ownerlessEmpty) {
        const stamp = stat?.birthtimeMs ?? stat?.mtimeMs
        items.push({
          repoDir: root,
          name,
          path: wtPath,
          kind: 'corpse',
          ...(stamp !== undefined ? { createdAt: stamp, ageMs: Math.max(0, now - stamp) } : {}),
          sizeBytes: size.bytes,
          sizeEstimated: size.truncated,
          reclaimable: true,
          reason: 'empty orphan directory'
        })
        continue
      }
      const stamp = stat?.birthtimeMs ?? stat?.mtimeMs
      items.push({
        repoDir: root,
        name,
        path: wtPath,
        ...(registration?.branch ? { branch: registration.branch } : {}),
        kind: 'orphan',
        ...(stamp !== undefined ? { createdAt: stamp, ageMs: Math.max(0, now - stamp) } : {}),
        sizeBytes: size.bytes,
        sizeEstimated: size.truncated,
        reclaimable: false,
        reason: 'owner metadata missing or invalid'
      })
      continue
    }

    const owner = tasks.find((t) => t.id === metadata.ownerTaskId)
    const branch = metadata.branch || registration?.branch
    const createdAt = metadata.createdAt ?? stat?.birthtimeMs ?? stat?.mtimeMs
    const ageMs = createdAt !== undefined ? Math.max(0, now - createdAt) : undefined
    const pooledEntry = metadata.ownerTaskId === WORKTREE_POOL_OWNER
    const crashLeftover = hasMergeScaffoldMarker(name, MERGE_SCAFFOLD_MARKER)

    let kind: WorktreeInspectKind
    let reclaimable = false
    let reason = ''
    if (crashLeftover) {
      const genMismatch = !metadata.generationId
        ? 'legacy worktree metadata has no generation identity'
        : existsOnDisk
          ? await verifyWorktreeGeneration(root, wtPath, metadata.generationId, metadata.branch || undefined)
          : null
      if (genMismatch) {
        kind = 'failed'
        reclaimable = false
        reason = genMismatch
      } else {
        const kept = shouldKeepTaskWorktree(tasks, root, metadata.ownerTaskId, metadata, { now })
        kind = 'corpse'
        reclaimable = !kept
        reason = kept ? 'active merge scaffold' : 'merge scaffold leftover'
      }
    } else if (pooledEntry) {
      const inLivePool = pool?.has(scanKey) ?? false
      const deadProc = processOwnerState(metadata.poolProcess) === 'dead'
      kind = 'pooled'
      reclaimable = !inLivePool && deadProc
      reason = inLivePool
        ? 'active in reuse pool (drainable via deep clean)'
        : deadProc
          ? 'stale pool entry from dead process'
          : 'pool owner process is live or cannot be verified dead'
    } else if (metadata.cleanupStatus === 'failed') {
      kind = 'failed'
      reclaimable = !shouldKeepTaskWorktree(tasks, root, metadata.ownerTaskId, metadata, { maxIntegratedIdleMs: options.maxIntegratedIdleMs, now }) && (maxAgeMs === 0 || (ageMs !== undefined && ageMs >= maxAgeMs))
      reason = metadata.cleanupReason ?? 'previous cleanup failed'
    } else if (
      (owner && owner.integration?.branch && owner.integration.branch === metadata.branch && owner.status !== 'cancelled' && !isDismissedIntegration(owner.integration?.mode))
      || tasks.some((t) => t.id !== metadata.ownerTaskId && isSharedManagedTreeHolder(t, metadata.branch, metadata.path) && sameWorktreePath(t.worktree?.path || t.workdir, metadata.path) && t.status !== 'cancelled')
    ) {
      const kept = shouldKeepTaskWorktree(tasks, root, metadata.ownerTaskId, metadata, { maxIntegratedIdleMs: options.maxIntegratedIdleMs, now })
      const anyActiveHolder = (owner && (owner.status === 'running' || owner.status === 'queued'))
        || tasks.some((t) => t.id !== metadata.ownerTaskId && sameWorktreePath(t.worktree?.path || t.workdir, metadata.path) && (t.status === 'running' || t.status === 'queued'))
      kind = anyActiveHolder ? 'active' : 'integrated'
      reclaimable = !kept
      reason = kept
        ? (kind === 'integrated' ? 'integrated branch checkout (reclaimable via deep clean)' : 'owner or handoff task is active')
        : 'idle integrated worktree directory'
    } else if (shouldKeepTaskWorktree(tasks, root, metadata.ownerTaskId, metadata, { maxIntegratedIdleMs: options.maxIntegratedIdleMs, now })) {
      kind = owner?.status === 'cancelled' || metadata.manualKeep ? 'retained' : 'active'
      reclaimable = false
      reason = owner?.status === 'cancelled' ? 'cancelled task preserved' : 'owner task or Git operation is still active'
    } else if (metadata.manualKeep) {
      kind = 'retained'
      reclaimable = false
      reason = 'manual keep requested'
    } else if (maxAgeMs > 0 && ageMs !== undefined && ageMs < maxAgeMs) {
      kind = 'retained'
      reclaimable = false
      reason = 'within retention window'
    } else {
      kind = 'retained'
      reclaimable = true
      reason = 'expired terminal worktree'
    }

    items.push({
      repoDir: root,
      name,
      path: wtPath,
      ...(branch ? { branch } : {}),
      kind,
      ...(metadata.ownerTaskId !== WORKTREE_POOL_OWNER ? { ownerTaskId: metadata.ownerTaskId } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(ageMs !== undefined ? { ageMs } : {}),
      sizeBytes: size.bytes,
      sizeEstimated: size.truncated,
      reclaimable,
      reason
    })
  }
  return items
}

function isBranchOccupiedByDetachedStateSync(wtPath: string, branch: string): boolean {
  const wtGitDir = resolveWorktreeGitDirSync(wtPath)
  if (!wtGitDir) return false
  const fullRef = `refs/heads/${branch}`
  // Git rebase（merge/apply）与 bisect 在 detached HEAD 期间仍锁定目标分支（无视本地化语言）
  for (const rel of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
    try {
      const val = fs.readFileSync(path.join(wtGitDir, rel), 'utf8').trim()
      if (val === fullRef || val === branch) return true
    } catch {}
  }
  try {
    const bisect = fs.readFileSync(path.join(wtGitDir, 'BISECT_START'), 'utf8').trim()
    if (bisect === branch || bisect === fullRef) return true
  } catch {}
  return false
}

export async function isBranchCheckedOut(repoDir: string, branch: string): Promise<{ ok: boolean; checkedOut: boolean }> {
  const probe = await runGitWithLockRetry(repoDir, ['worktree', 'list', '--porcelain', '-z'], 30000, readOnlyGitEnv(), true)
  if (!probe.ok) return { ok: false, checkedOut: true }
  const needle = `branch refs/heads/${branch}`
  let currentWtPath = ''
  let currentDetached = false
  const flushEntry = (): boolean => {
    const occupied = Boolean(currentWtPath && currentDetached && isBranchOccupiedByDetachedStateSync(currentWtPath, branch))
    currentWtPath = ''
    currentDetached = false
    return occupied
  }
  for (const token of probe.stdout.split('\0')) {
    if (!token) {
      if (flushEntry()) return { ok: true, checkedOut: true }
      continue
    }
    if (token.startsWith('worktree ')) {
      if (flushEntry()) return { ok: true, checkedOut: true }
      currentWtPath = token.slice('worktree '.length)
    } else if (token === needle) {
      return { ok: true, checkedOut: true }
    } else if (token === 'detached') {
      currentDetached = true
    }
  }
  if (flushEntry()) return { ok: true, checkedOut: true }
  return { ok: true, checkedOut: false }
}

async function mergeBranchesObjectDb(
  repoDir: string,
  targetBranch: string,
  sourceBranch: string,
  expectedTargetHead?: string
): Promise<{ ok: boolean; conflict: boolean; unsupported: boolean; advanced: boolean; head?: string; message: string }> {
  const targetHead = await branchHead(repoDir, targetBranch)
  const sourceHead = await branchHead(repoDir, sourceBranch)
  if (expectedTargetHead && targetHead !== expectedTargetHead) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: 'target branch changed before detached merge' }
  }
  if (!targetHead || !sourceHead) {
    return {
      ok: false,
      conflict: false,
      unsupported: false,
      advanced: false,
      message: `cannot resolve branch heads (${targetBranch}=${targetHead || 'missing'}, ${sourceBranch}=${sourceHead || 'missing'})`
    }
  }
  if (await isBranchAncestor(repoDir, sourceHead, targetHead)) {
    return { ok: true, conflict: false, unsupported: false, advanced: false, head: targetHead, message: '' }
  }
  const mergeTimeout = await planGitOpTimeout(repoDir, 'merge')
  const mt = await runGitWithLockRetry(repoDir, ['merge-tree', '--write-tree', '--messages', targetHead, sourceHead], mergeTimeout, undefined, true)
  const combinedErr = `${mt.stderr}\n${mt.stdout}`
  if (!mt.ok && mt.code !== 1 && /unknown option|usage: git merge-tree/i.test(combinedErr)) {
    return { ok: false, conflict: false, unsupported: true, advanced: false, message: gitError(mt) }
  }
  if (mt.code === 1) {
    const lines = mt.stdout.split(/\r?\n/).filter((l) => l.trim())
    const rest = lines.length > 1 && /^[0-9a-f]{40,64}$/i.test(lines[0].trim()) ? lines.slice(1).join('\n') : mt.stdout
    const detail = `${mt.stderr}\n${rest}`.trim()
    return { ok: false, conflict: true, unsupported: false, advanced: false, message: `merge conflict: ${detail.slice(0, 400)}` }
  }
  if (!mt.ok) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: gitError(mt) }
  }
  const treeOid = (mt.stdout.split(/\r?\n/)[0] ?? '').trim()
  if (!/^[0-9a-f]{40,64}$/i.test(treeOid)) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: `unexpected merge-tree output: ${mt.stdout.slice(0, 200)}` }
  }
  const committed = await runGitWithLockRetry(
    repoDir,
    [...AGENT_GIT_IDENTITY, 'commit-tree', treeOid, '-p', targetHead, '-p', sourceHead, '-m', 'agentdeck: integration'],
    30000,
    undefined,
    true
  )
  if (!committed.ok) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: `commit-tree failed: ${gitError(committed)}` }
  }
  const newCommitOid = committed.stdout.trim()
  if (!/^[0-9a-f]{40,64}$/i.test(newCommitOid)) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: `unexpected commit-tree output: ${committed.stdout.slice(0, 200)}` }
  }
  const moved = await runGitWithLockRetry(repoDir, ['update-ref', '--no-deref', `refs/heads/${targetBranch}`, newCommitOid, targetHead], 15000, undefined, true)
  if (!moved.ok) {
    return { ok: false, conflict: false, unsupported: false, advanced: false, message: `update-ref failed: ${gitError(moved)}` }
  }
  return { ok: true, conflict: false, unsupported: false, advanced: true, head: newCommitOid, message: '' }
}

/** Structured merge implementation. 优先在对象库（git merge-tree --write-tree）零检出合并，
 *  不创建临时 worktree；仅目标分支已在别处检出或旧版 Git 不支持 --write-tree 时回落临时 worktree。 */
export async function mergeBranchInto(
  repoDir: string,
  targetBranch: string,
  sourceBranch: string
): Promise<{ ok: boolean; conflict: boolean; message: string; cleanupWarning?: string }> {
  if (!isIntegrationBranch(targetBranch)) return { ok: false, conflict: false, message: '拒绝向业务分支写入内部集成提交' }
  const root = await repositoryRoot(repoDir)
  if (!root) return { ok: false, conflict: false, message: 'cannot resolve merge repository root' }
  const exists = await runGitWithLockRetry(root, ['rev-parse', '--verify', targetBranch], 15000, readOnlyGitEnv())
  if (!exists.ok || !exists.stdout.trim()) {
    const created = await runGitWithLockRetry(root, ['branch', targetBranch], 30000, undefined, true)
    if (!created.ok) return { ok: false, conflict: false, message: `cannot create integration branch ${targetBranch}: ${gitError(created)}` }
  }
  const checkedOut = await isBranchCheckedOut(root, targetBranch)
  if (checkedOut.ok && !checkedOut.checkedOut) {
    const objRes = await mergeBranchesObjectDb(root, targetBranch, sourceBranch)
    if (!objRes.unsupported) {
      return { ok: objRes.ok, conflict: objRes.conflict, message: objRes.message }
    }
  }
  const tmpName = `.agentdeck-merge-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`
  const wtPath = path.join(managedRoot(root), tmpName)
  fs.mkdirSync(managedRoot(root), { recursive: true })
  // 合并建树与 worker 建树同一规模档位（60s 固定超时在大仓必被检出击穿）
  const planned = await planWorktreeAddTimeout(root, repoDir)
  const heavyCheckout = isLargeRepoScale(planned.fileCount ?? 0, planned.totalBytes)
  const gated = await withRepoCheckoutGate(root, heavyCheckout, () =>
    runGit(root, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', wtPath, targetBranch], planned.timeoutMs, undefined, true, checkoutProgressWatch(planned.timeoutMs, true))
  )
  if (!gated.ok) return { ok: false, conflict: false, message: `cannot create merge worktree: aborted (${gated.abortReason})` }
  const added = gated.value
  if (!added.ok) return { ok: false, conflict: false, message: `cannot create merge worktree: ${gitError(added)}` }
  const generationId = await registerWorktreeGeneration(root, wtPath)
  if (!generationId) {
    // I16 fail-closed：代际标记写入失败（含已有不同代际标记）绝不强删目录，保留现场待人工/启动核验
    return { ok: false, conflict: false, message: 'cannot mark merge worktree generation (scene preserved)', cleanupWarning: `${tmpName}: generation marker could not be written; directory preserved` }
  }
  const verifyMergeGen = () => verifyWorktreeGeneration(root, wtPath, generationId, targetBranch)
  try {
    writeMetadata({
      ownerTaskId: tmpName,
      generationId,
      repoDir: root,
      path: wtPath,
      branch: targetBranch,
      baseSha: (await branchHead(root, targetBranch)) ?? '',
      createdAt: Date.now(),
      cleanupStatus: 'active'
    })
  } catch (error) {
    const message = `cannot persist merge worktree ownership metadata: ${error instanceof Error ? error.message : String(error)}`
    const removed = await removeWorktreeDir(root, wtPath, { force: true, unlockLocked: true, beforeAttempt: verifyMergeGen })
    if (removed.guardBlocked) {
      return { ok: false, conflict: false, message, cleanupWarning: `${tmpName}: generation mismatch (${removed.guardBlocked}); directory preserved` }
    }
    return { ok: false, conflict: false, message, ...(!removed.ok ? { cleanupWarning: `${tmpName}: ${gitError(removed)}` } : {}) }
  }
  // finally 兜不住（目录被占用等）→ 留痕不静默：目录名+原因进返回值（调用方记时间线），
  // 同时 console.warn 留现场；尸体由下轮启动清扫的 crashLeftover 通道兜底回收。
  let cleanupWarning: string | undefined
  const withWarning = <T extends { ok: boolean; conflict: boolean; message: string }>(result: T): T =>
    cleanupWarning ? { ...result, cleanupWarning } : result
  let outcome = { ok: false, conflict: false, message: 'merge did not complete' }
  let mergeTreeKillUnconfirmed = false
  const mergeTimeout = await planGitOpTimeout(root, 'merge')
  try {
    const merged = await runGitWithLockRetry(wtPath, [...gitPerfArgs(false), ...AGENT_GIT_IDENTITY, 'merge', '--no-ff', '-m', 'agentdeck: integration', sourceBranch], mergeTimeout, undefined, true, verifyMergeGen)
    if (merged.treeKillConfirmed === false) mergeTreeKillUnconfirmed = true
    const detail = `${merged.stderr}\n${merged.stdout}`.trim()
    const conflict = !mergeTreeKillUnconfirmed && !merged.guardBlocked && /conflict|automatic merge failed/i.test(detail)
    if (merged.guardBlocked) {
      cleanupWarning = `${tmpName}: generation verification failed before merge (${merged.guardBlocked}); directory preserved fail-closed`
      outcome = { ok: false, conflict: false, message: `merge aborted due to generation mismatch: ${merged.guardBlocked}` }
    } else if (mergeTreeKillUnconfirmed) {
      outcome = { ok: false, conflict: false, message: `merge timed out/aborted with unconfirmed process-tree kill: ${detail.slice(0, 300)}` }
    } else if (conflict) {
      const aborted = await runGitWithLockRetry(wtPath, ['merge', '--abort'], mergeTimeout, undefined, true, verifyMergeGen)
      if (aborted.guardBlocked) {
        cleanupWarning = `${tmpName}: generation verification failed before merge --abort (${aborted.guardBlocked}); directory preserved fail-closed`
      } else if (aborted.treeKillConfirmed === false) {
        mergeTreeKillUnconfirmed = true
      }
      outcome = { ok: false, conflict: true, message: `merge conflict: ${detail.slice(0, 400)}` }
    } else if (!merged.ok) {
      outcome = { ok: false, conflict: false, message: detail.slice(0, 400) || `git exit ${merged.code ?? 'unknown'}` }
    } else {
      outcome = { ok: true, conflict: false, message: '' }
    }
  } finally {
    if (mergeTreeKillUnconfirmed) {
      cleanupWarning = `${tmpName}: merge process-tree termination unconfirmed; directory preserved fail-closed`
      console.warn(`[git] merge 临时 worktree 进程树终止未确认（保留现场，禁止强删）：${tmpName}`)
    } else {
      const removed = await removeWorktreeDir(root, wtPath, { force: true, unlockLocked: true, beforeAttempt: verifyMergeGen })
      if (removed.guardBlocked) {
        cleanupWarning = `${tmpName}: generation verification failed (${removed.guardBlocked}); directory preserved fail-closed`
        console.warn(`[git] merge 临时 worktree 代际核验不符（保留现场，禁止强删）：${tmpName} — ${removed.guardBlocked}`)
      } else {
        if (removed.ok) removeMetadata(root, tmpName)
        if (!removed.ok && fs.existsSync(wtPath)) {
          cleanupWarning = `${tmpName}: ${gitError(removed)}`
          console.warn(`[git] merge 临时 worktree 清理失败（保留现场，待下轮清扫兜底）：${tmpName} — ${gitError(removed)}`)
        }
      }
    }
  }
  return withWarning(outcome)
}

/** 就地把 sourceBranch merge 进托管 worktree 当前检出的分支（续链二次集成：
 *  领队 worktree 已检出集成分支，临时 worktree 再检出同一分支会被 git 拒绝）。
 *  只接受 `.agentdeck-worktrees` 下的托管目录——绝不就地改用户工作副本。
 *  前置校验（fail-closed，问题显式回报而非静默合并）：
 *  ① owner metadata 存在且（传入 expectedOwner 时）归属一致，目录的 git-common-dir
 *    确实落在声称的主仓库下——防外来仓库伪装托管路径；
 *  ② status --porcelain 干净——领队留在托管 worktree 的未提交改动不该被卷进合并。
 *  冲突即 abort，返回形状与 mergeBranchInto 一致。 */
export async function mergeIntoManagedWorktree(
  wtDir: string,
  sourceBranch: string,
  expectedOwner = ''
): Promise<{ ok: boolean; conflict: boolean; message: string; cleanupWarning?: string }> {
  const refuse = (message: string) => ({ ok: false, conflict: false, message })
  const resolved = await resolveManagedWorktree(wtDir)
  if (!resolved) return refuse('refusing in-place merge outside .agentdeck-worktrees')
  const { repoDir, metadata } = resolved
  if (!metadata) return refuse('refusing in-place merge: worktree has no owner metadata')
  const activeBranch = await probeCurrentBranch(wtDir)
  if (!metadata.branch.startsWith(MANAGED_BRANCH_PREFIX) || !activeBranch.ok || activeBranch.branch !== metadata.branch) return refuse('managed branch changed')
  if (expectedOwner && metadata.ownerTaskId !== expectedOwner) {
    return refuse(`refusing in-place merge: worktree owner ${metadata.ownerTaskId} does not match ${expectedOwner}`)
  }
  const gcd = await runGit(wtDir, ['rev-parse', '--git-common-dir'], 15000)
  if (!gcd.ok) return refuse(`refusing in-place merge: cannot resolve git dir: ${gitError(gcd)}`)
  const gitDir = path.resolve(wtDir, gcd.stdout.trim())
  // 根目录归属按别名折叠判定：别名写法的 gitDir 恰为仓库 .git 时 isWithin 因 relative==='' 漏判、
  // 裸 === 大小写敏感——原位合并会被误拒
  const repoGitDir = path.resolve(repoDir, '.git')
  if (!(sameWorktreePath(gitDir, repoGitDir) || isWithin(repoGitDir, gitDir))) {
    return refuse(`refusing in-place merge: worktree does not belong to ${repoDir}`)
  }
  const cleanliness = await worktreeDirty(wtDir)
  if (!cleanliness.ok) return refuse('refusing in-place merge: could not determine worktree status')
  if (cleanliness.dirty) {
    return refuse('refusing in-place merge: managed worktree has uncommitted changes (commit or clean first); scene preserved')
  }
  if (await isBranchAncestor(wtDir, sourceBranch, 'HEAD')) {
    return { ok: true, conflict: false, message: '' }
  }
  const verifyManagedGen = async (): Promise<string | null> => {
    if (!metadata.generationId) return 'legacy worktree metadata has no generation identity'
    return verifyWorktreeGeneration(repoDir, wtDir, metadata.generationId, metadata.branch || undefined)
  }
  const mergeTimeout = await planGitOpTimeout(repoDir, 'merge')
  const merged = await runGitWithLockRetry(wtDir, [...gitPerfArgs(false), ...AGENT_GIT_IDENTITY, 'merge', '--no-ff', '-m', 'agentdeck: integration', sourceBranch], mergeTimeout, undefined, true, verifyManagedGen)
  if (merged.guardBlocked) {
    return {
      ok: false,
      conflict: false,
      message: `refusing in-place merge: ${merged.guardBlocked}; scene preserved`,
      cleanupWarning: `${resolved.name}: generation verification failed before merge (${merged.guardBlocked}); scene preserved`
    }
  }
  const detail = `${merged.stderr}\n${merged.stdout}`.trim()
  if (merged.treeKillConfirmed === false) {
    return { ok: false, conflict: false, message: `merge timed out/aborted with unconfirmed process-tree kill: ${detail.slice(0, 300)}` }
  }
  const conflict = /conflict|automatic merge failed/i.test(detail)
  if (conflict) {
    const aborted = await runGitWithLockRetry(wtDir, ['merge', '--abort'], mergeTimeout, undefined, true, verifyManagedGen)
    if (aborted.guardBlocked) {
      return {
        ok: false,
        conflict: true,
        message: `merge conflict: ${detail.slice(0, 400)}`,
        cleanupWarning: `${resolved.name}: generation verification failed before merge --abort (${aborted.guardBlocked}); scene preserved`
      }
    }
    const abortWarning = aborted.treeKillConfirmed === false
      ? `${resolved.name}: merge --abort process-tree termination unconfirmed; scene preserved`
      : !aborted.ok
        ? `${resolved.name}: merge --abort failed (${gitError(aborted)})`
        : undefined
    return {
      ok: false,
      conflict: true,
      message: `merge conflict: ${detail.slice(0, 400)}`,
      ...(abortWarning ? { cleanupWarning: abortWarning } : {})
    }
  }
  if (!merged.ok) return { ok: false, conflict: false, message: detail.slice(0, 400) || `git exit ${merged.code ?? 'unknown'}` }
  return { ok: true, conflict: false, message: '' }
}

/** porcelain 脏列分类：?? 或工作副本列（第二列）有改动 = 真脏；仅暂存列（第一列）= index 陈旧形态 */
function classifyPorcelainDirt(stdout: string, nulSeparated = false): { stagedOnly: boolean; realDirty: boolean } {
  let stagedOnly = false
  let realDirty = false
  const lines = nulSeparated ? stdout.split('\0') : stdout.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    const x = line[0]
    const y = line[1]
    if (x === '?' && y === '?') {
      if (nulSeparated && isExcludedUntrackedArtifact(line.slice(3))) continue
      realDirty = true
      continue
    }
    if (nulSeparated && (x === 'R' || x === 'C' || y === 'R' || y === 'C')) i++
    if (y && y !== ' ') { realDirty = true; continue }
    if (x && x !== ' ') stagedOnly = true
  }
  return { stagedOnly, realDirty }
}

async function hasUnsafeCheckoutOverlap(wtDir: string, fromTree: string, toTree: string, timeout: number, env = readOnlyGitEnv()): Promise<boolean> {
  const others = (...flags: string[]) => runGitWithLockRetry(wtDir,
    ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', ...flags, '--', ':/'], timeout, env, true)
  const results = await Promise.all([
    runGitWithLockRetry(wtDir, ['diff', '--no-relative', '--no-renames', '--ignore-submodules=none', '--name-only', '--diff-filter=AMT', '-z', fromTree, toTree, '--'], timeout, env, true),
    others('--ignored'), others(), others('--ignored', '--directory'), others('--directory')
  ])
  if (results.some((result) => !result.ok || result.stderr.trim() || (result.stdout !== '' && !result.stdout.endsWith('\0')) || result.stdout.includes('\ufffd'))) return true
  const paths = results.map((result) => result.stdout.split('\0').filter(Boolean).map((value) => value.replace(/\/$/, '').toLowerCase()))
  const local = new Set(paths.slice(1).flat())
  for (const changed of paths[0]) {
    if (local.has(changed)) return true
    let parent = changed
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'))
      if (local.has(parent)) return true
    }
  }
  const changedPaths = new Set(paths[0])
  for (const file of local) {
    let parent = file
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'))
      if (changedPaths.has(parent)) return true
    }
  }
  return false
}

/**
 * 幻影暂存守卫下的干净副本对齐：把托管 worktree 的 index/工作副本对齐到其检出分支当前 HEAD。
 * 判脏后先 `update-index --refresh` 再重判——刷新成功且残余脏仅在暂存列（index 陈旧，
 * 典型如 update-ref 回指后分支前进而副本停在旧提交）才考虑 `reset --hard` 对齐；
 * 提供旧 HEAD 时必须证明 index tree 与旧提交树相同，否则保留现场；
 * 未跟踪或工作副本列有改动 = 领队真实未落盘改动，fail-closed 拒绝对齐；
 * refresh 撞 index.lock（并发）按锁退避重试（400-900ms 抖动 × 2），耗尽 fail-closed。
 */
export async function realignCleanWorktreeToHead(wtDir: string, expectedOldHeadSha?: string): Promise<{ ok: boolean; reason?: string }> {
  if (!wtDir || !fs.existsSync(wtDir)) return { ok: false, reason: 'worktree directory missing' }
  const statusTimeout = await planGitOpTimeout(wtDir, 'status')
  const roEnv = readOnlyGitEnv()
  const perf = gitPerfArgs()
  const statusOnce = async () => runGitWithLockRetry(wtDir, [...perf, 'status', '--porcelain', '--untracked-files=all', '-z'], statusTimeout, roEnv, true)
  let status = await statusOnce()
  if (!status.ok) return { ok: false, reason: 'could not determine worktree status' }
  const firstPass = classifyPorcelainDirt(status.stdout, true)
  if (!firstPass.stagedOnly && !firstPass.realDirty) return { ok: true }
  // 幻影暂存守卫：先刷新 index 的 stat 缓存再重判，stat 陈旧造成的幻影暂存就地消解
  const refreshed = await runGitWithLockRetry(wtDir, [...perf, 'update-index', '--refresh'], statusTimeout, undefined, true)
  if (!refreshed.ok) return { ok: false, reason: `index refresh failed: ${gitError(refreshed)}` }
  status = await statusOnce()
  if (!status.ok) return { ok: false, reason: 'could not re-determine worktree status' }
  const { stagedOnly, realDirty } = classifyPorcelainDirt(status.stdout, true)
  if (!stagedOnly && !realDirty) return { ok: true }
  if (realDirty || !stagedOnly) {
    return { ok: false, reason: 'worktree has real uncommitted changes (fail-closed); scene preserved' }
  }
  const mergeTimeout = await planGitOpTimeout(wtDir, 'merge')
  const indexTree = await runGitWithLockRetry(wtDir, [...perf, 'write-tree'], statusTimeout, undefined, true)
  if (!indexTree.ok || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(indexTree.stdout.trim())) return { ok: false, reason: 'index tree verification failed; scene preserved' }
  if (expectedOldHeadSha !== undefined) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(expectedOldHeadSha)) {
      return { ok: false, reason: 'invalid previous HEAD; scene preserved' }
    }
    const oldTree = await runGitWithLockRetry(wtDir, ['rev-parse', '--verify', '--quiet', `${expectedOldHeadSha}^{tree}`], 15000, roEnv)
    if (!oldTree.ok || !oldTree.stdout.trim() || oldTree.stdout.trim() !== indexTree.stdout.trim()) {
      return { ok: false, reason: 'index differs from previous HEAD or tree verification failed (fail-closed); scene preserved' }
    }
  }
  const headTree = await branchHead(wtDir, 'HEAD^{tree}')
  if (!headTree || await hasUnsafeCheckoutOverlap(wtDir, indexTree.stdout.trim(), headTree, statusTimeout)) {
    return { ok: false, reason: 'checkout paths overlap local files or cannot be verified; scene preserved' }
  }
  const [currentHeadTree, currentIndex] = await Promise.all([
    branchHead(wtDir, 'HEAD^{tree}'), runGitWithLockRetry(wtDir, [...perf, 'write-tree'], statusTimeout, undefined, true)
  ])
  if (currentHeadTree !== headTree || !currentIndex.ok || currentIndex.stdout !== indexTree.stdout) {
    return { ok: false, reason: 'HEAD or index changed during verification; scene preserved' }
  }
  const reset = await runGitWithLockRetry(wtDir, [...gitPerfArgs(false), 'reset', '--hard', 'HEAD'], mergeTimeout, undefined, true)
  if (!reset.ok) return { ok: false, reason: `reset failed: ${gitError(reset)}` }
  const verify = await statusOnce()
  if (!verify.ok) return { ok: false, reason: 'worktree not clean after realignment' }
  const after = classifyPorcelainDirt(verify.stdout, true)
  if (after.stagedOnly || after.realDirty) return { ok: false, reason: 'worktree not clean after realignment' }
  return { ok: true }
}

/**
 * 临时 worktree 通道（同分支双检出）：托管 worktree 已检出集成分支、就地合并又被拒
 * （非冲突）时的退路——优先在对象库 `git merge-tree --write-tree` 合并后 `update-ref`
 * 回指，仅在不支持时退回 `--detach` 临时 worktree，最后按幻影暂存守卫
 * （realignCleanWorktreeToHead）把托管副本对齐到新 HEAD。
 * 归属校验与 mergeIntoManagedWorktree 同源；冲突即 abort；合并已落在分支上但对齐失败时
 * 返回 ok:false 并说明（分支结果保留，现场 fail-closed 留给排查）。
 */
export async function mergeIntoManagedWorktreeDetached(
  wtDir: string,
  sourceBranch: string,
  expectedOwner = ''
): Promise<{ ok: boolean; conflict: boolean; message: string; cleanupWarning?: string }> {
  const refuse = (message: string) => ({ ok: false, conflict: false, message })
  const resolved = await resolveManagedWorktree(wtDir)
  if (!resolved) return refuse('refusing detached merge outside .agentdeck-worktrees')
  const { repoDir, metadata } = resolved
  if (!metadata) return refuse('refusing detached merge: worktree has no owner metadata')
  if (expectedOwner && metadata.ownerTaskId !== expectedOwner) {
    return refuse(`refusing detached merge: worktree owner ${metadata.ownerTaskId} does not match ${expectedOwner}`)
  }
  const branch = metadata.branch
  if (!branch?.startsWith(MANAGED_BRANCH_PREFIX)) return refuse('refusing detached merge: no managed branch in owner metadata')
  const head = await branchHead(repoDir, branch)
  if (!head) return refuse(`refusing detached merge: branch ${branch} has no head`)
  const managedBranch = await probeCurrentBranch(wtDir)
  const oldHead = await branchHead(wtDir, 'HEAD')
  if (!managedBranch.ok || managedBranch.branch !== branch || !oldHead || oldHead !== head) {
    return refuse('refusing detached merge: managed worktree HEAD or branch does not match owner metadata')
  }
  const cleanliness = await worktreeDirty(wtDir)
  if (!cleanliness.ok || cleanliness.dirty) {
    return refuse('managed copy realignment failed: worktree has uncommitted changes or status is unavailable (fail-closed); scene preserved')
  }

  const objRes = await mergeBranchesObjectDb(repoDir, branch, sourceBranch, head)
  if (!objRes.unsupported) {
    if (!objRes.ok) return { ok: false, conflict: objRes.conflict, message: objRes.message }
    const realignBranch = await probeCurrentBranch(wtDir)
    if (!realignBranch.ok || realignBranch.branch !== branch) return refuse('managed worktree branch changed before realignment; scene preserved')
    const realigned = await realignCleanWorktreeToHead(wtDir, oldHead)
    if (!realigned.ok) {
      return { ok: false, conflict: false, message: `merged into ${branch} via detached worktree, but managed copy realignment failed: ${realigned.reason ?? 'unknown'}` }
    }
    return { ok: true, conflict: false, message: '' }
  }

  const tmpName = `.agentdeck-merge-detach-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`
  const wtPath = path.join(managedRoot(repoDir), tmpName)
  // 合并建树与 worker 建树同一规模档位（60s 固定超时在大仓必被检出击穿）
  const planned = await planWorktreeAddTimeout(repoDir, repoDir)
  const heavyCheckout = isLargeRepoScale(planned.fileCount ?? 0, planned.totalBytes)
  const gated = await withRepoCheckoutGate(repoDir, heavyCheckout, () =>
    runGit(repoDir, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', '--detach', wtPath, head], planned.timeoutMs, undefined, true, checkoutProgressWatch(planned.timeoutMs, true))
  )
  if (!gated.ok) return refuse(`cannot create detached merge worktree: aborted (${gated.abortReason})`)
  const added = gated.value
  if (!added.ok) return refuse(`cannot create detached merge worktree: ${gitError(added)}`)
  const generationId = await registerWorktreeGeneration(repoDir, wtPath)
  if (!generationId) {
    // I16 fail-closed：代际标记写入失败绝不强删目录，保留现场
    return { ...refuse('cannot mark detached merge worktree generation (scene preserved)'), cleanupWarning: `${tmpName}: generation marker could not be written; directory preserved` }
  }
  const verifyDetachedGen = () => verifyWorktreeGeneration(repoDir, wtPath, generationId)
  try {
    writeMetadata({
      ownerTaskId: tmpName,
      generationId,
      repoDir,
      path: wtPath,
      branch,
      baseSha: head,
      createdAt: Date.now(),
      cleanupStatus: 'active'
    })
  } catch (error) {
    const message = `cannot persist detached merge worktree ownership metadata: ${error instanceof Error ? error.message : String(error)}`
    const removed = await removeWorktreeDir(repoDir, wtPath, { force: true, unlockLocked: true, beforeAttempt: verifyDetachedGen })
    if (removed.guardBlocked) {
      return { ...refuse(message), cleanupWarning: `${tmpName}: generation mismatch (${removed.guardBlocked}); directory preserved` }
    }
    return { ...refuse(message), ...(!removed.ok ? { cleanupWarning: `${tmpName}: ${gitError(removed)}` } : {}) }
  }
  // finally 兜不住（目录被占用等）→ 留痕不静默：目录名+原因进返回值（调用方记时间线），
  // 同时 console.warn 留现场；尸体由下轮启动清扫的 crashLeftover 通道兜底回收。
  let cleanupWarning: string | undefined
  const withWarning = <T extends { ok: boolean; conflict: boolean; message: string }>(result: T): T =>
    cleanupWarning ? { ...result, cleanupWarning } : result
  let outcome = { ok: false, conflict: false, message: 'merge did not complete' }
  let mergedOk = false
  let mergeTreeKillUnconfirmed = false
  const mergeTimeout = await planGitOpTimeout(repoDir, 'merge')
  try {
    const merged = await runGitWithLockRetry(wtPath, [...gitPerfArgs(false), ...AGENT_GIT_IDENTITY, 'merge', '--no-ff', '-m', 'agentdeck: integration', sourceBranch], mergeTimeout, undefined, true, verifyDetachedGen)
    if (merged.treeKillConfirmed === false) mergeTreeKillUnconfirmed = true
    const detail = `${merged.stderr}\n${merged.stdout}`.trim()
    const conflict = !mergeTreeKillUnconfirmed && !merged.guardBlocked && /conflict|automatic merge failed/i.test(detail)
    if (merged.guardBlocked) {
      cleanupWarning = `${tmpName}: generation verification failed before merge (${merged.guardBlocked}); directory preserved fail-closed`
      outcome = { ok: false, conflict: false, message: `detached merge aborted due to generation mismatch: ${merged.guardBlocked}` }
    } else if (mergeTreeKillUnconfirmed) {
      outcome = { ok: false, conflict: false, message: `detached merge timed out/aborted with unconfirmed process-tree kill: ${detail.slice(0, 300)}` }
    } else if (conflict) {
      const aborted = await runGitWithLockRetry(wtPath, ['merge', '--abort'], mergeTimeout, undefined, true, verifyDetachedGen)
      if (aborted.guardBlocked) {
        cleanupWarning = `${tmpName}: generation verification failed before merge --abort (${aborted.guardBlocked}); directory preserved fail-closed`
      } else if (aborted.treeKillConfirmed === false) {
        mergeTreeKillUnconfirmed = true
      }
      outcome = { ok: false, conflict: true, message: `merge conflict: ${detail.slice(0, 400)}` }
    } else if (!merged.ok) {
      outcome = { ok: false, conflict: false, message: detail.slice(0, 400) || `git exit ${merged.code ?? 'unknown'}` }
    } else {
      // 回指集成分支前及每一次 update-ref 尝试前都复验本代归属：防合并期间或退避期间脚手架换代后把异树 HEAD 回指进集成分支
      const preRefGen = await verifyDetachedGen()
      if (preRefGen) {
        cleanupWarning = `${tmpName}: generation verification failed before update-ref (${preRefGen}); directory preserved fail-closed`
        outcome = { ok: false, conflict: false, message: `detached merge worktree generation changed before update-ref: ${preRefGen}` }
      } else {
        const mergedHead = await branchHead(wtPath, 'HEAD')
        if (!mergedHead) {
          outcome = { ok: false, conflict: false, message: 'detached merge produced no head' }
        } else {
          const moved = await runGitWithLockRetry(repoDir, ['update-ref', `refs/heads/${branch}`, mergedHead, head], 15000, undefined, true, verifyDetachedGen)
          if (moved.treeKillConfirmed === false) mergeTreeKillUnconfirmed = true
          if (moved.guardBlocked) {
            cleanupWarning = `${tmpName}: generation verification failed before update-ref (${moved.guardBlocked}); directory preserved fail-closed`
            outcome = { ok: false, conflict: false, message: `detached merge worktree generation changed before update-ref: ${moved.guardBlocked}` }
          } else if (!moved.ok) outcome = { ok: false, conflict: false, message: `update-ref failed: ${gitError(moved)}` }
          else mergedOk = true
        }
      }
    }
  } finally {
    if (mergeTreeKillUnconfirmed) {
      cleanupWarning = `${tmpName}: detached merge process-tree termination unconfirmed; directory preserved fail-closed`
      console.warn(`[git] merge 临时 worktree 进程树终止未确认（保留现场，禁止强删）：${tmpName}`)
    } else {
      const removed = await removeWorktreeDir(repoDir, wtPath, { force: true, unlockLocked: true, beforeAttempt: verifyDetachedGen })
      if (removed.guardBlocked) {
        cleanupWarning = `${tmpName}: generation verification failed (${removed.guardBlocked}); directory preserved fail-closed`
        console.warn(`[git] merge 临时 worktree 代际核验不符（保留现场，禁止强删）：${tmpName} — ${removed.guardBlocked}`)
      } else {
        if (removed.ok) removeMetadata(repoDir, tmpName)
        if (!removed.ok && fs.existsSync(wtPath)) {
          cleanupWarning = `${tmpName}: ${gitError(removed)}`
          console.warn(`[git] merge 临时 worktree 清理失败（保留现场，待下轮清扫兜底）：${tmpName} — ${gitError(removed)}`)
        }
      }
    }
  }
  if (!mergedOk) return withWarning(outcome)
  // 回指后托管副本停在旧提交（index 陈旧形态）：幻影暂存守卫下对齐干净副本
  const realignBranch = await probeCurrentBranch(wtDir)
  if (!realignBranch.ok || realignBranch.branch !== branch) {
    return withWarning(refuse('managed worktree branch changed before realignment; scene preserved'))
  }
  const realigned = await realignCleanWorktreeToHead(wtDir, oldHead)
  if (!realigned.ok) {
    return withWarning({ ok: false, conflict: false, message: `merged into ${branch} via detached worktree, but managed copy realignment failed: ${realigned.reason ?? 'unknown'}` })
  }
  return withWarning({ ok: true, conflict: false, message: '' })
}

export interface WorkdirMergeResult {
  deliverySha?: string
  ok: boolean
  advanced: boolean
  conflict: boolean
  dirty: boolean
  stale?: boolean
  abortFailed?: boolean
  keptConflict?: boolean
  conflictFiles?: string[]
  /** dirty 时与本次交付重叠的本地改动路径；为空表示整体状态不允许应用 */
  overlapFiles?: string[]
  targetBranch?: string
  headSha?: string
  message: string
}

/** 交付路径与本地改动的重叠：同名（忽略大小写）或互为父子目录 */
function overlappingPaths(touched: readonly string[], local: readonly string[]): string[] {
  const key = (name: string) => name.replace(/\/$/, '').toLowerCase()
  const parents = (name: string) => {
    const out: string[] = []
    for (let at = name.lastIndexOf('/'); at > 0; at = name.lastIndexOf('/', at - 1)) out.push(name.slice(0, at))
    return out
  }
  const exact = new Set(touched.map(key))
  const above = new Set([...exact].flatMap(parents))
  return [...new Set(local)].filter(name => {
    const value = key(name)
    return exact.has(value) || above.has(value) || parents(value).some(parent => exact.has(parent))
  })
}

async function publishDelivery(root: string, raw: string, patch: string, env: NodeJS.ProcessEnv, timeout: number, validate: () => Promise<WorkdirMergeResult | undefined>): Promise<string | undefined> {
  const gitDir = (await git(root, ['rev-parse', '--absolute-git-dir'], 15000, readOnlyGitEnv())).trim()
  if (!gitDir || !raw.endsWith('\0') || raw.includes('\ufffd')) return '无法核对工作树文件清单'
  const journal = await fs.promises.mkdtemp(path.join(gitDir, 'agentdeck-recovery-'))
  const staging = path.join(journal, 'next')
  const entries: Array<{ name: string; file: string; backup: string; next: string; existed: boolean; deleted: boolean; digest?: string; moved?: boolean; published?: boolean }> = []
  const digest = async (file: string) => {
    const hash = createHash('sha256')
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
    return hash.digest('hex')
  }
  let retain = false
  try {
    await fs.promises.mkdir(staging)
    const records = raw.split('\0')
    for (let index = 0; index < records.length - 1; index += 2) {
      const name = records[index + 1]
      const modes = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ [AMD]$/.exec(records[index])
      if (!modes || !name || normalizeRepoFilePath(name) !== name || /(^|\/)\.git(\/|$)/i.test(name)
        || ![modes[1], modes[2]].every(mode => ['000000', '100644', '100755'].includes(mode))) return '文件类型或路径无法安全写入，已保留来源'
      const file = path.join(root, name)
      const next = path.join(staging, name)
      const backup = path.join(journal, 'original', name)
      const existed = modes[1] !== '000000'
      const deleted = modes[2] === '000000'
      let parent = path.dirname(file)
      while (parent !== root && !sameWorktreePath(parent, root)) {
        if (!isWithin(root, parent) || parent === path.dirname(parent)) throw new Error('文件路径越界')
        const info = await fs.promises.lstat(parent).catch(error => { if (error.code !== 'ENOENT') throw error })
        if (info && !info.isDirectory()) throw new Error('文件父目录已变化')
        parent = path.dirname(parent)
      }
      if (existed) {
        if (!(await fs.promises.lstat(file)).isFile()) throw new Error('来源文件类型已变化')
        await fs.promises.mkdir(path.dirname(next), { recursive: true })
        await fs.promises.mkdir(path.dirname(backup), { recursive: true })
        await fs.promises.copyFile(file, next, fs.constants.COPYFILE_EXCL)
      }
      entries.push({ name, file, backup, next, existed, deleted, digest: existed ? await digest(next) : undefined })
    }
    const stagingEnv = { ...env, GIT_DIR: gitDir, GIT_WORK_TREE: staging }
    const refreshed = await runGit(staging, ['update-index', '--ignore-missing', '--refresh'], timeout, stagingEnv, true)
    if (!refreshed.ok) return gitError(refreshed)
    const applied = await runGit(staging, [...gitPerfArgs(false), 'apply', '--index', '--whitespace=nowarn', '--', patch], timeout, stagingEnv, true)
    if (!applied.ok) return gitError(applied)
    await fs.promises.writeFile(path.join(journal, 'files.json'), JSON.stringify(entries), { flag: 'wx' })
    const invalid = await validate()
    if (invalid) return invalid.message
    for (const entry of entries) {
      if (entry.existed) {
        await fs.promises.rename(entry.file, entry.backup)
        entry.moved = true
        if (!(await fs.promises.lstat(entry.backup)).isFile() || await digest(entry.backup) !== entry.digest) throw new Error(`文件已被修改 ${entry.name}`)
      }
      if (!entry.deleted) {
        await fs.promises.mkdir(path.dirname(entry.file), { recursive: true })
        await fs.promises.link(entry.next, entry.file)
        entry.published = true
      }
    }
    return undefined
  } catch (error) {
    for (const entry of entries.reverse()) {
      try {
        if (entry.published) {
          const [live, expected] = await Promise.all([fs.promises.lstat(entry.file), fs.promises.lstat(entry.next)])
          if (live.ino !== expected.ino || live.dev !== expected.dev) throw new Error('文件已变化')
          await fs.promises.rename(entry.file, path.join(journal, `interrupted-${crypto.randomUUID()}`))
          retain = true
        }
        if (entry.moved) await fs.promises.link(entry.backup, entry.file)
      } catch { retain = true }
    }
    return `交付中止，来源已保留。${String(error)}${retain ? `。恢复目录 ${journal}` : ''}`
  } finally {
    if (!retain) await fs.promises.rm(journal, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

async function retireDeliveredSnapshots(root: string, now: number): Promise<void> {
  const env = readOnlyGitEnv()
  const snapshots = await runGit(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(tree)%00%(committerdate:unix)%00%(subject)%00%(symref)', 'refs/agentdeck/staging/'], 15000, env)
  if (!snapshots.ok || !snapshots.stdout.trim()) return
  const history = await runGit(root, ['log', '--first-parent', '-256', '--format=%T', 'HEAD', '--'], 15000, env)
  if (!history.ok) return
  const committed = new Set(history.stdout.trim().split(/\r?\n/))
  for (const record of snapshots.stdout.split(/\r?\n/)) {
    const [ref, oid, tree, timestamp, subject, symbolic] = record.split('\0')
    if (!/^refs\/agentdeck\/staging\/[a-f0-9]{64}$/.test(ref) || symbolic !== '' || subject !== 'agentdeck: workspace snapshot') continue
    if (!committed.has(tree) || !/^\d+$/.test(timestamp) || now - Number(timestamp) * 1000 < 30 * 86400000) continue
    await runGit(root, ['update-ref', '--no-deref', '-d', ref, oid], 15000, env)
  }
}

function deliveryRef(root: string, branch: string, head: string, taskId: string): string {
  const key = createHash('sha256').update(JSON.stringify([root, branch, head, taskId])).digest('hex')
  return `refs/agentdeck/staging/${key}`
}

export async function matchesWorkspaceDelivery(dir: string, branch: string, head: string, taskId: string): Promise<boolean> {
  const root = (await git(dir, ['rev-parse', '--show-toplevel'], 15000, readOnlyGitEnv())).trim()
  if (!root || !branch || !head || !taskId) return false
  const saved = await branchHead(root, deliveryRef(root, branch, head, taskId))
  if (!saved) return false
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agentdeck-preview-'))
  const env = { ...readOnlyGitEnv(), GIT_INDEX_FILE: path.join(directory, 'index') }
  try {
    if (!(await runGit(root, ['read-tree', saved], 30000, env)).ok) return false
    const refreshed = await runGit(root, ['update-index', '-q', '--refresh'], 30000, env)
    if (!refreshed.ok && refreshed.code !== 1) return false
    // 只核对本交付涉及的路径，其他 issue 或用户的改动不影响结论
    const [delivered, changed, extra] = await Promise.all([
      runGit(root, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', head, saved, '--'], 30000, env),
      runGit(root, ['diff-files', '--no-ext-diff', '--name-only', '-z', '--'], 30000, env),
      runGit(root, ['ls-files', '--others', '--exclude-standard', '-z'], 30000, env)
    ])
    if (!delivered.ok || !changed.ok || !extra.ok) return false
    const names = (raw: string) => raw.split('\0').filter(Boolean)
    const touched = names(delivered.stdout)
    return touched.length > 0 && !overlappingPaths(touched, [...names(changed.stdout), ...names(extra.stdout)]).length
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

export async function mergeBranchIntoWorkdir(
  targetDir: string,
  sourceBranch: string,
  options: { expectedBranch?: string; expectedSourceSha?: string; expectedTargetSha?: string; keepConflict?: boolean; taskId?: string; replayBaseSha?: string; managedTarget?: WorktreeInfo } = {}
): Promise<WorkdirMergeResult> {
  const refuse = (
    message: string,
    extra: Partial<WorkdirMergeResult> = {}
  ): WorkdirMergeResult => ({
    ok: false,
    advanced: false,
    conflict: false,
    dirty: false,
    ...extra,
    message
  })
  if (!targetDir || !fs.existsSync(targetDir)) return refuse('目标工作目录不存在')
  if (!sourceBranch.trim()) return refuse('源分支名为空')
  return withWorktreePathLock(targetDir, async () => {
    const branchProbe = await probeCurrentBranch(targetDir)
    if (!branchProbe.ok || !branchProbe.branch || branchProbe.branch === 'HEAD') {
      return refuse(branchProbe.ok ? '目标工作区处于 detached HEAD 状态，无法自动合入分支' : `目标工作区分支不可用：${branchProbe.reason}`)
    }
    const targetBranch = branchProbe.branch
    if (options.expectedBranch && targetBranch !== options.expectedBranch) {
      return refuse(`当前分支已切换为 ${targetBranch}（期望 ${options.expectedBranch}），停止合入避免合错分支`, { targetBranch, ...(options.expectedTargetSha !== undefined ? { stale: true } : {}) })
    }
    const sourceRef = `refs/heads/${sourceBranch}`
    const sourceHead = await branchHead(targetDir, sourceRef)
    if (!sourceHead) {
      return refuse(`源分支不存在：${sourceBranch}`, { targetBranch, ...(options.expectedSourceSha !== undefined ? { stale: true } : {}) })
    }
    const headBefore = await branchHead(targetDir, 'HEAD')
    if (!headBefore) return refuse('无法读取目标工作区 HEAD', { targetBranch })
    if ((options.expectedSourceSha !== undefined && sourceHead !== options.expectedSourceSha)
      || (options.expectedTargetSha !== undefined && headBefore !== options.expectedTargetSha)) {
      return refuse('源分支或目标分支已变化，请刷新后重新审查', { targetBranch, stale: true, headSha: headBefore })
    }
    const mergeHeadCheck = await runGitWithLockRetry(targetDir, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], 15000, readOnlyGitEnv())
    if (!mergeHeadCheck.ok && mergeHeadCheck.code !== 1) {
      return refuse('无法核验目标工作区的 MERGE_HEAD，请检查后重试', { targetBranch, dirty: true })
    }
    if (mergeHeadCheck.ok && mergeHeadCheck.stdout.trim()) {
      return refuse(`目标工作区（${targetBranch}）存在未完成的合并（MERGE_HEAD），请先处理后再合入`, { targetBranch, dirty: true, conflict: true })
    }
    const refsStillCurrent = async () => {
      const [branch, source, target] = await Promise.all([
        probeCurrentBranch(targetDir), branchHead(targetDir, sourceRef), branchHead(targetDir, 'HEAD')
      ])
      return branch.ok && branch.branch === targetBranch && source === sourceHead && target === headBefore
    }
    if (await isBranchAncestor(targetDir, sourceHead, headBefore)) {
      if (!(await refsStillCurrent())) return refuse('源分支或目标分支已变化，请刷新后重新审查', { targetBranch, stale: true })
      return { ok: true, advanced: false, conflict: false, dirty: false, targetBranch, headSha: headBefore, message: '' }
    }
    const root = (await git(targetDir, ['rev-parse', '--show-toplevel'], 15000, readOnlyGitEnv())).trim()
    if (!root) return refuse('无法定位目标工作树', { targetBranch })
    const timeout = await planGitOpTimeout(root, 'merge')
    const ref = deliveryRef(root, targetBranch, headBefore, options.taskId ?? '')
    const saved = await branchHead(root, ref)
    let previous = saved || headBefore
    const managed = options.managedTarget
    const ownsTarget = async () => {
      if (!managed) return !isIntegrationBranch(targetBranch)
      const metadata = (await resolveManagedWorktree(root))?.metadata
      return isIntegrationBranch(targetBranch) && managed.branch === targetBranch && sameWorktreePath(managed.path, root)
        && !!metadata && metadata.branch === targetBranch && metadata.ownerTaskId === managed.ownerTaskId
        && !!managed.generationId && metadata.generationId === managed.generationId
    }
    if (!await ownsTarget()) return refuse('无法确认集成工作树归属，已保留来源', { targetBranch, stale: true })
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'agentdeck-apply-'))
    const env = { ...readOnlyGitEnv(), GIT_INDEX_FILE: path.join(directory, 'index') }
    const privateGit = (args: string[]) => runGit(root, [...gitPerfArgs(false), ...args], timeout, env, true)
    const dirty = (files: string[] = []) => refuse(files.length
      ? `工作区中 ${files.slice(0, 5).join('、')}${files.length > 5 ? ` 等 ${files.length} 个文件` : ''} 有未提交改动，与本次交付重叠，已停止应用`
      : '工作区或暂存区有其他改动，已停止应用', { targetBranch, dirty: true, ...(files.length ? { overlapFiles: files } : {}) })
    const names = (raw: string) => raw.split('\0').filter(Boolean)
    // 本次交付要写的路径。普通工作区只要求这些路径没有别人的改动，托管集成树仍要求整体干净。
    let touched: string[] = []
    try {
      const current = async () => {
        const [staged, merge, unchanged] = await Promise.all([
          runGit(root, ['diff', '--cached', '--no-ext-diff', '--no-renames', '--name-only', '-z', headBefore, '--'], timeout, readOnlyGitEnv()),
          runGit(root, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], 15000, readOnlyGitEnv()),
          refsStillCurrent()
        ])
        if (!unchanged || !await ownsTarget() || (await branchHead(root, ref)) !== saved) {
          return refuse('来源、目标或交付快照已变化，请重新审查', { targetBranch, stale: true })
        }
        if (merge.code !== 1) return refuse('检测到其他合并操作，请检查工作区', { targetBranch, stale: true })
        if (!staged.ok) return dirty()
        const stagedPaths = names(staged.stdout)
        if (managed) return stagedPaths.length ? dirty(stagedPaths) : undefined
        const overlap = overlappingPaths(touched, stagedPaths)
        return overlap.length ? dirty(overlap) : undefined
      }
      const localChanges = async (): Promise<string[] | undefined> => {
        const refreshed = await privateGit(['update-index', '-q', '--refresh'])
        if (!refreshed.ok && refreshed.code !== 1) return undefined
        const [changed, untracked] = await Promise.all([
          privateGit(['diff-files', '--no-ext-diff', '--name-only', '-z', '--']),
          privateGit(['ls-files', '--others', '--exclude-standard', '-z'])
        ])
        if (!changed.ok || !untracked.ok) return undefined
        return [...names(changed.stdout), ...names(untracked.stdout).filter(name => !isExcludedUntrackedArtifact(name))]
      }
      const initialFailure = await current()
      if (initialFailure) return initialFailure
      if (!(await privateGit(['read-tree', previous])).ok) return dirty()
      let local = await localChanges()
      if (!local) return dirty()
      if (local.length && saved) {
        // 上次交付已被用户整体还原：改以 HEAD 为起点
        const clean = await worktreeDirty(root)
        if (clean.ok && !clean.dirty) {
          previous = headBefore
          if (!(await privateGit(['read-tree', previous])).ok) return dirty()
          local = await localChanges()
          if (!local) return dirty()
        }
      }
      if (managed && local.length) return dirty(local)
      if (await isBranchAncestor(root, sourceHead, previous)) {
        return { ok: true, advanced: false, conflict: false, dirty: false, targetBranch, headSha: headBefore, deliverySha: previous, message: '' }
      }
      const replay = options.replayBaseSha
      if (replay && (!/^[0-9a-f]{40,64}$/.test(replay) || !await isBranchAncestor(root, replay, sourceHead))) return refuse('子单回放基线已变化', { stale: true })
      const resolvedAgainstSnapshot = replay && saved && previous === saved && await isBranchAncestor(root, previous, sourceHead)
      const merged = await privateGit(['merge-tree', '--write-tree', '--name-only', '-z', ...(replay && !resolvedAgainstSnapshot ? [`--merge-base=${replay}`] : []), previous, sourceHead])
      const [tree, ...records] = merged.stdout.split('\0')
      const conflictFiles = records.slice(0, records.indexOf('')).filter(Boolean)
      const conflict = merged.code === 1
      const mergeFailure = await current()
      if (mergeFailure) return mergeFailure
      if (conflict && !options.keepConflict) return refuse(`应用冲突：${conflictFiles.join('、')}`, { targetBranch, conflict, conflictFiles })
      if ((!merged.ok && !conflict) || !/^[0-9a-f]{40,64}$/.test(tree)) return refuse(gitError(merged), { targetBranch })
      if (conflict) {
        const markers = await privateGit(['grep', '-I', '-l', '-z', '-e', '^<<<<<<< ', tree, '--'])
        const paths = new Set(markers.stdout.split('\0').map(name => name.slice(tree.length + 1)))
        if (!markers.ok || !conflictFiles.length || conflictFiles.some(name => !paths.has(name))) {
          return refuse('冲突无法完整表示为文本标记，已保留来源', { targetBranch, conflict, conflictFiles })
        }
      }
      const beforeTree = await branchHead(root, `${previous}^{tree}`)
      const modes = await privateGit(['diff-tree', '--raw', '--no-renames', '--ignore-submodules=none', '-r', '-z', beforeTree, tree, '--'])
      if (!modes.ok || /(?:^|\0):(?:160000 |\d{6} 160000 )/.test(modes.stdout)) {
        return refuse('无法安全应用子模块指针或核对文件类型，已保留来源', { targetBranch, stale: true })
      }
      touched = modes.stdout.split('\0').filter((_, index) => index % 2 === 1)
      const overlap = overlappingPaths(touched, local)
      if (overlap.length) return dirty(overlap)
      if (!beforeTree || await hasUnsafeCheckoutOverlap(root, beforeTree, tree, timeout, env)) return dirty()
      const changed = tree !== beforeTree
      const patch = path.join(directory, 'delivery.patch')
      if (changed) {
        const diff = await privateGit(['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', `--output=${patch}`, beforeTree, tree, '--'])
        if (!diff.ok) return refuse(gitError(diff), { targetBranch })
      }
      const snapshot = await privateGit([...AGENT_GIT_IDENTITY, 'commit-tree', tree, '-p', previous, '-p', sourceHead, '-m', 'agentdeck: workspace snapshot'])
      if (!snapshot.ok) return refuse(gitError(snapshot), { targetBranch })
      const deliverySha = snapshot.stdout.trim()
      const writeFailure = await current()
      if (writeFailure) return writeFailure
      if (managed && !conflict) {
        const updated = await runGit(root, ['read-tree', '-m', '-u', headBefore, tree], timeout, undefined, true)
        if (!updated.ok || !await ownsTarget() || !await refsStillCurrent()) return refuse('集成工作树更新失败，已保留来源', { targetBranch, stale: true })
        const moved = await privateGit(['update-ref', '--no-deref', `refs/heads/${targetBranch}`, deliverySha, headBefore])
        if (!moved.ok) return refuse('集成分支已变化，已保留来源', { targetBranch, stale: true })
        return { ok: true, advanced: changed, conflict: false, dirty: false, targetBranch, headSha: deliverySha, deliverySha, message: '' }
      }
      if (changed) {
        const failure = await publishDelivery(root, modes.stdout, patch, env, timeout, current)
        if (failure) return refuse(failure, { targetBranch, stale: true })
      }
      if (conflict) return refuse('已按请求将冲突内容写入工作区，未提交', { targetBranch, conflict, conflictFiles, keptConflict: true })
      const result = await privateGit(['write-tree'])
      if (!result.ok || result.stdout.trim() !== tree || await current()) return refuse('应用后校验失败，请检查工作区，来源已保留', { targetBranch, stale: true })
      const recorded = await privateGit(['update-ref', '--no-deref', ref, deliverySha, saved || '0'.repeat(headBefore.length)])
      if (!recorded.ok) return refuse('工作区已应用，但恢复记录写入失败，来源已保留', { targetBranch, stale: true })
      return { ok: true, advanced: changed, conflict: false, dirty: false, targetBranch, headSha: headBefore, deliverySha, message: '' }
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    }
  })
}
