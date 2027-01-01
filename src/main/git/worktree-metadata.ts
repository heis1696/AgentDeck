// 托管 worktree 的登记、侧车元数据、代际凭据与归属判定。
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Task, WorktreeInfo } from '../../shared/types'
import { isUnresolvedTransferredDelivery } from '../delivery-handoff'
import { runGit } from './exec'
import { sameWorktreePath, isWithin, managedRoot, metadataFile, metadataRoot, WORKTREE_METADATA_DIR } from './paths'
import { commonGitDir, branchExists, repositoryRoot, isIntegrationBranch } from './repo'

/** Preserve live task worktrees and every repository with an in-flight Git reservation.
 *  `worktree` 传入了待清理目录的 owner metadata（pruneWorktrees 注入）：续链集成 worktree
 *  （task-<id>-integrated 检出集成分支）持有用户尚未 merge 的唯一集成结果，owner 任务还在
 *  看板上就不算遗留目录——只按 owner.integration.branch 认归属，不要求 task.workdir 仍指向
 *  它（放弃窗口/用户改绑工作目录都不构成丢弃集成分支的理由；删除任务仍走连带回收）。
 *  owner 任务在册且终态 cancelled 的 worktree 同样保留（现场原样留待人工排查/删任务统一回收）。 */
export const isDismissedIntegration = (mode: string | undefined) => mode === 'dismissed'

/** 判定共享托管集成目录的后继持有者：既覆盖继承了同集成分支记录的后继，
 *  也覆盖前序手动合回失败转为 fallback_* 后仅继承托管 worktree 引用的 continuesFrom 后继。 */
export function isSharedManagedTreeHolder(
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

/** 任务记录上仍未消费的交付与审核来源分支（清扫保留判定与保留期清退共用同一份口径）：
 *  非 dismissed 集成携带的 pendingBranches（撤销恢复权）、heldBranches（待人工决定去留）、
 *  workspaceApplied/retryHeads（尚未消费或撤销后待重新核对的审核来源）；dismissed 是用户
 *  显式弃用，不构成保留理由。deliveryCleanup 未收口（pinned=已固化待专用回收；
 *  retained/failed=归档或清理失败保留）与 deliveryReview.sources（领队收尾即清，还留着
 *  说明领队在合入前中断）独立于集成模式，一律视为未决。 */
export function unconsumedDeliveryBranches(
  task: Pick<Task, 'integration' | 'deliveryReview' | 'deliveryCleanup'>
): string[] {
  const out: string[] = []
  const integration = task.integration
  if (integration && !isDismissedIntegration(integration.mode)) {
    for (const branch of integration.pendingBranches ?? []) if (branch) out.push(branch)
    for (const held of integration.heldBranches ?? []) if (held?.branch) out.push(held.branch)
    for (const branch of Object.keys(integration.workspaceApplied ?? {})) if (branch) out.push(branch)
    for (const branch of Object.keys(integration.retryHeads ?? {})) if (branch) out.push(branch)
  }
  for (const entry of task.deliveryCleanup ?? []) {
    if (entry?.branch && (entry.status === 'pinned' || entry.status === 'retained' || entry.status === 'failed')) out.push(entry.branch)
  }
  for (const branch of Object.keys(task.deliveryReview?.sources ?? {})) if (branch) out.push(branch)
  return out
}

export function shouldKeepTaskWorktree(
  tasks: readonly Task[],
  repoDir: string,
  ownerTaskId: string,
  worktree?: Pick<WorktreeInfo, 'path' | 'branch'> & Partial<Pick<WorktreeInfo, 'cleanupStatus' | 'mergedIntoBranch' | 'mergedAt'>>,
  options?: { maxIntegratedIdleMs?: number; now?: number }
): boolean {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const owner = tasks.find((task) => task.id === ownerTaskId)
  const branch = worktree?.branch
  if (branch) {
    // 待清分支仍是任何在册任务的未决交付或唯一恢复索引时，自动清扫和过期清退不得带走。
    if (tasks.some((task) => unconsumedDeliveryBranches(task).includes(branch))) return true
    // 转接待核对：交付处置仍在待审/已批/隔离（或已接受但版本未对上），源分支是核对与撤销的唯一来源。
    if (tasks.some((task) => task.worktree?.branch === branch && isUnresolvedTransferredDelivery(task))) return true
    // 人工保留：任务登记上的 manualKeep 是独立于磁盘 sidecar 的保留凭据，两者任一成立都保留。
    if (tasks.some((task) => task.worktree?.manualKeep === true
      && (worktree?.path ? sameWorktreePath(task.worktree.path, worktree.path) : task.id === ownerTaskId))) return true
  }
  // 联合攻坚依赖：攻坚根未收口（teamCollab.status 非 delivered）时，攻坚根本身、被根的
  // intents/reviews 点名的来源单、仍挂在该根下的成员单，其树都是待集成交付——普通维护
  // 不得替联合攻坚收口回收。
  const openCollabRootIds = new Set(tasks.filter((task) => task.teamCollab && task.teamCollab.status !== 'delivered').map((task) => task.id))
  if (openCollabRootIds.size > 0) {
    if (openCollabRootIds.has(ownerTaskId)) return true
    const collabDependent = tasks.some((task) => task.id === ownerTaskId && !!task.teamCollabRef?.rootTaskId && openCollabRootIds.has(task.teamCollabRef.rootTaskId))
      || tasks.some((task) => !!task.teamCollab && openCollabRootIds.has(task.id) && (
        task.teamCollab.intents.some((intent) => intent.sourceTaskId === ownerTaskId)
        || task.teamCollab.reviews.some((review) => review.childTaskId === ownerTaskId)))
    if (collabDependent) return true
  }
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
  // 仍有交付的普通子树：owner 抓取过 git 交付凭证（gitDiff/gitStat/gitSnapshot）、树仍在盘上
  // （登记状态非 pooled/removed）、分支不是清扫本就不删的集成分支，且任务登记没有合入落点
  // （mergedIntoBranch/mergedAt 即「已证明可清」）——独立归档/专用回收接手前，普通维护不得删成果。
  const deliveredWorktree = owner?.worktree
  if (owner && deliveredWorktree && !!(owner.gitDiff || owner.gitStat || owner.gitSnapshot)
    && !ownerTaskId.startsWith('.agentdeck-merge-')
    && (deliveredWorktree.cleanupStatus === 'active' || deliveredWorktree.cleanupStatus === 'retained' || deliveredWorktree.cleanupStatus === 'failed')
    && !deliveredWorktree.mergedIntoBranch && !deliveredWorktree.mergedAt
    && worktree?.path && sameWorktreePath(deliveredWorktree.path, worktree.path)
    && !isIntegrationBranch(worktree.branch)) return true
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

export interface RegisteredWorktree {
  path: string
  registrationPath: string
  head?: string
  branch?: string
  locked?: boolean
  lockedReason?: string
  lockedMtimeMs?: number
}

export function listManagedWorktreeRegistrations(repoDir: string, gitDir: string): Map<string, RegisteredWorktree> {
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
export function registeredWorktreeForPath(registrations: Map<string, RegisteredWorktree>, wtPath: string): RegisteredWorktree | undefined {
  const name = path.basename(path.resolve(wtPath))
  if (process.platform !== 'win32') return registrations.get(name)
  const folded = name.toLowerCase()
  for (const [key, value] of registrations) if (key.toLowerCase() === folded) return value
  return undefined
}

export function writeMetadata(metadata: WorktreeInfo) {
  const file = metadataFile(metadata.repoDir, path.basename(metadata.path))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(metadata, null, 2))
  fs.renameSync(tmp, file)
}

export function removeMetadata(repoDir: string, name: string) {
  try { fs.rmSync(metadataFile(repoDir, name), { force: true }) } catch {}
}

export function readMetadataFile(file: string): WorktreeInfo | null {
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
export function listMetadataFileNames(repoDir: string): string[] {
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

export function updateMetadata(metadata: WorktreeInfo, patch: Partial<WorktreeInfo>) {
  const next = { ...metadata, ...patch }
  writeMetadata(next)
  return next
}

export const WORKTREE_GENERATION_FILE = 'agentdeck-generation'

/** 托管 merge 脚手架的树名标记：临时合并目录 `.agentdeck-merge-*` 与其 detach 变体
 *  `.agentdeck-merge-detach-*`。树名标记判断按平台路径语义识别——win32 目录名大小写
 *  不敏感，同一棵脚手架以别名写法（大小写差异）报进核验/清扫时，字面量 startsWith
 *  判不中：detach 守卫（重挂分支的树必须拒绝回收）与 crashLeftover 强制回收豁免会
 *  全部落空。非 win32 目录名大小写敏感，别名写法即另一棵树，维持精确比较。 */
export const MERGE_SCAFFOLD_MARKER = '.agentdeck-merge-'
const MERGE_DETACH_SCAFFOLD_MARKER = '.agentdeck-merge-detach-'

export function hasMergeScaffoldMarker(treeName: string, marker: typeof MERGE_SCAFFOLD_MARKER | typeof MERGE_DETACH_SCAFFOLD_MARKER): boolean {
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

export function writeWorktreeGenerationDetailed(wtPath: string, commonDir: string): WriteWorktreeGenerationResult {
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

const POINTER_INVALID = 'current worktree .git pointer is missing or invalid'
const POINTER_OUTSIDE = 'current worktree .git pointer is outside its common-dir'
const GENERATION_MISSING = 'current Git worktree generation marker is missing'
const GENERATION_DIFFERENT = 'current Git worktree belongs to a different generation'
const IDENTITY_MISMATCHES: ReadonlySet<string> = new Set([POINTER_INVALID, POINTER_OUTSIDE, GENERATION_MISSING, GENERATION_DIFFERENT])

/** 世代核验失败是否说明树已不是原来那棵；其余原因只是登记不全或无法核验。 */
export function isWorktreeIdentityMismatch(reason: string): boolean {
  return IDENTITY_MISMATCHES.has(reason)
}

export async function verifyWorktreeGeneration(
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
    if (!fs.lstatSync(gitFile).isFile()) return POINTER_INVALID
    pointer = fs.readFileSync(gitFile, 'utf8')
  } catch {
    return POINTER_INVALID
  }
  const match = /^gitdir:\s*(.+?)\s*$/im.exec(pointer)
  if (!match) return POINTER_INVALID
  const adminDir = path.resolve(wtPath, match[1])
  if (!isWithin(path.join(commonDir, 'worktrees'), adminDir)) return POINTER_OUTSIDE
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
  catch { return GENERATION_MISSING }
  if (!actualGenerationId) return GENERATION_MISSING
  if (actualGenerationId !== generationId) return GENERATION_DIFFERENT
  return null
}

/** Git 注册在案判定（与 verifyWorktreeGeneration 同一折叠查找语义）：缺目录补清的
 *  证据门槛用——注册已被 prune 移除的旧记录视为不可核验。 */
export async function managedWorktreeRegistrationPresent(repoDir: string, wtDir: string): Promise<boolean> {
  const common = await runGit(repoDir, ['rev-parse', '--git-common-dir'])
  if (!common.ok || !common.stdout.trim()) return false
  const commonDir = commonGitDir(repoDir, common.stdout.trim())
  const registrations = listManagedWorktreeRegistrations(repoDir, commonDir)
  return !!registeredWorktreeForPath(registrations, path.resolve(wtDir))
}

export async function registerWorktreeGeneration(repoDir: string, wtPath: string): Promise<string | null> {  const common = await runGit(repoDir, ['rev-parse', '--git-common-dir'])
  if (!common.ok || !common.stdout.trim()) return null
  return writeWorktreeGeneration(wtPath, commonGitDir(repoDir, common.stdout.trim()))
}

export async function currentWorktreeGeneration(repoDir: string, wtPath: string): Promise<string | null> {
  const common = await runGit(repoDir, ['rev-parse', '--git-common-dir'])
  if (!common.ok || !common.stdout.trim()) return null
  return readWorktreeGeneration(wtPath, commonGitDir(repoDir, common.stdout.trim()))
}

function metadataForPath(repoDir: string, wtDir: string) {
  const name = path.basename(path.resolve(wtDir))
  const metadata = readMetadataFile(metadataFile(repoDir, name))
  return { name, metadata }
}

export async function resolveManagedWorktree(wtDir: string): Promise<{ repoDir: string; name: string; metadata: WorktreeInfo | null } | null> {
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
