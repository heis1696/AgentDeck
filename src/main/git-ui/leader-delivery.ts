import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { deliveryCleanupFor, type DeliveryCleanup } from '../../shared/delivery-archive'
import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import {
  parsePorcelainV2Z,
  sanitizeGitOutput,
  type GitDeliveryReport,
  type GitUiErrorCode,
  type ParsedPorcelainV2
} from '../../shared/git-ui'
import { isManagedWorktreePath, sharedPathKey } from '../../shared/path-key'
import type { Task, WorkspaceDelivery, WorktreeInfo } from '../../shared/types'
import type { DeliveryDecision } from '../../shared/workspace-delivery'
import type { InspectLeaderDelivery, LeaderDeliveryProbe } from '../delivery-confirmation'
import { resolveManagedWorktree, verifyWorktreeGeneration } from '../git/worktree-metadata'
import {
  isIntegrationBranch,
  isLegacyMislabeledIntegrationBranch,
  listWorktreeMetadata,
  sameWorktreePath,
  WORKTREE_POOL_OWNER,
  worktreeInPool,
  worktreeOwnerTaskId,
  worktreePathKey
} from '../git'
import { detectConflictMarkers } from './conflict'
import {
  binary,
  deliverySnapshot,
  deliveryStatus,
  inspectDeliveryDetailed,
  parseScopedIndex,
  readWorkspace,
  regular,
  scopedIndex,
  git,
  type DiskFile,
  type Entry,
  type Evidence,
  type InspectDeliveryInput,
  type Plan
} from './delivery'
import { verifyDelivery } from './delivery-archive'
import { runGitStream } from './exec'
import type { readPorcelain } from './status'

export const READ_LIMIT = 32 * 1024 * 1024
export const CONCURRENCY = 4
export const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/i
const MAX_PENDING_PATHS = 64
const IGNORED_UNTRACKED_SEGMENTS = new Set(['__pycache__', 'node_modules', 'dist', 'build'])

export class ReadError extends Error {
  constructor(message: string, readonly code: GitUiErrorCode, readonly outputId?: string) {
    super(message)
  }
}

export async function mapLimited<Input, Output>(
  values: readonly Input[],
  transform: (value: Input) => Promise<Output>
): Promise<Output[]> {
  const results = new Array<Output>(values.length)
  let next = 0
  let failed = false
  let failure: unknown
  const workers = Array.from({ length: Math.min(CONCURRENCY, values.length) }, async () => {
    while (!failed && next < values.length) {
      const index = next++
      try {
        results[index] = await transform(values[index])
      } catch (error) {
        if (!failed) {
          failed = true
          failure = error
        }
      }
    }
  })
  await Promise.all(workers)
  if (failed) throw failure
  return results
}

export async function gitRead(
  repoDir: string,
  cwd: string,
  args: string[],
  pending?: ReturnType<typeof readPorcelain>
): Promise<string> {
  const result = await (pending ?? runGitStream(cwd, args, { repoDir, maxBytes: READ_LIMIT }))
  if (!result.ok || result.truncated) {
    const detail = result.truncated ? 'Git 输出超出安全限制' : result.stderr.trim() || result.stdout.trim() || 'Git 命令失败'
    const code: GitUiErrorCode = /not a git repository/i.test(detail) ? 'not-a-repo'
      : /timed?\s*out|timeout/i.test(detail) ? 'timeout' : 'git-failed'
    throw new ReadError(sanitizeGitOutput(detail), code, result.outputId)
  }
  return result.stdout
}

export async function commonDirKey(cwd: string): Promise<string | undefined> {
  const result = await runGitStream(cwd, ['rev-parse', '--git-common-dir'])
  if (!result.ok || result.truncated || !result.stdout.trim()) return undefined
  try {
    return sharedPathKey(await realpath(path.resolve(cwd, result.stdout.trim())))
  } catch {
    return undefined
  }
}

export function parseBranches(raw: string): Map<string, string> {
  const branches = new Map<string, string>()
  for (const line of raw.split('\n')) {
    if (!line) continue
    const fields = line.replace(/\r$/, '').split('\0')
    if (fields.length !== 2 || !fields[0] || !OID_PATTERN.test(fields[1])) {
      throw new ReadError('无法解析本地分支列表', 'git-failed')
    }
    branches.set(fields[0], fields[1].toLowerCase())
  }
  return branches
}

function ignoredUntracked(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return normalized.endsWith('.pyc') || normalized.split('/').some((segment) => IGNORED_UNTRACKED_SEGMENTS.has(segment))
}

export function isDirty(status: ParsedPorcelainV2): boolean {
  return status.staged.length > 0 || status.unstaged.length > 0
    || status.untracked.some((entry) => !ignoredUntracked(entry.path))
}

export function isActiveTask(task: Task | undefined): boolean {
  return task?.status === 'running' || task?.status === 'queued'
}

export function taskRecency(task: Task): number {
  const withUpdated = task as Task & { updatedAt?: number }
  return withUpdated.updatedAt ?? task.endedAt ?? task.startedAt ?? task.createdAt ?? 0
}

function isPreferredIntegrationTask(candidate: Task, current: Task): boolean {
  const candidateActive = isActiveTask(candidate)
  const currentActive = isActiveTask(current)
  if (candidateActive !== currentActive) return candidateActive
  const candidatePhase = candidate.phaseIndex ?? -1
  const currentPhase = current.phaseIndex ?? -1
  if (candidatePhase !== currentPhase) return candidatePhase > currentPhase
  const candidateTime = taskRecency(candidate)
  const currentTime = taskRecency(current)
  if (candidateTime !== currentTime) return candidateTime > currentTime
  return candidate.continuesFrom === current.id && current.continuesFrom !== candidate.id
}

export function pendingSources(task: Task): string[] {
  const record = task.integration
  if (!record || record.mode === 'dismissed') return []
  if (record.mode === 'merged_to_base' && !isLegacyMislabeledIntegrationBranch(record) && !record.pendingBranches?.length) return []
  if (record.pendingBranches?.length) return record.pendingBranches.filter(Boolean)
  return record.branch && isIntegrationBranch(record.branch) ? [record.branch] : []
}

function integrationRecordCoversBranch(task: Task, branch: string): boolean {
  const rec = task.integration
  if (!rec) return false
  if (rec.branch === branch) return true
  if (rec.pendingBranches?.includes(branch)) return true
  const sameBranchContext = task.worktree?.branch === branch
    || (isIntegrationBranch(branch) && branch === `agentdeck/task-${task.id}`)
  if (!sameBranchContext) return false
  if (rec.branch && rec.branch !== branch && rec.branch.startsWith('agentdeck/')) return false
  if (rec.mode === 'dismissed') return true
  return rec.mode === 'merged_to_base' && !isIntegrationBranch(rec.branch)
}

export function taskReferencesBranch(task: Task, branch: string): boolean {
  if (!branch) return false
  if (task.integration?.pendingBranches?.includes(branch)) return true
  if (task.integration?.branch === branch) return true
  if (task.worktree?.branch === branch) return true
  return isIntegrationBranch(branch) && branch === `agentdeck/task-${task.id}`
}

function pickPreferredTask(tasks: readonly Task[]): Task | undefined {
  let preferred: Task | undefined
  for (const task of tasks) {
    if (!preferred || isPreferredIntegrationTask(task, preferred)) preferred = task
  }
  return preferred
}

interface BranchCandidateResolution {
  task?: Task
  pending: boolean
  dismissed: boolean
}

function resolveBranchCandidate(branch: string, repoTasks: readonly Task[]): BranchCandidateResolution | undefined {
  const associated = repoTasks.filter((task) => taskReferencesBranch(task, branch))
  if (!associated.length) return undefined
  const integrationTasks = associated.filter((task) => integrationRecordCoversBranch(task, branch))
  const pendingTasks = associated.filter((task) => pendingSources(task).includes(branch))
  const preferredIntegration = pickPreferredTask(integrationTasks)
  const preferredPending = pickPreferredTask(pendingTasks)
  const preferredAssociated = pickPreferredTask(associated)
  const dismissed = Boolean(
    preferredIntegration?.integration?.mode === 'dismissed'
    || (integrationTasks.length > 0 && integrationTasks.every((task) => task.integration?.mode === 'dismissed'))
  )
  const closedByPreferred = Boolean(preferredIntegration && !pendingSources(preferredIntegration).includes(branch))
  const pending = !dismissed && !closedByPreferred && Boolean(preferredPending)
  const task = dismissed
    ? (preferredIntegration?.integration?.mode === 'dismissed' ? preferredIntegration : preferredAssociated)
    : pending
      ? preferredPending
      : (preferredIntegration ?? preferredAssociated)
  return { task, pending, dismissed }
}

export async function filterRepoTasks(tasks: readonly Task[], rootKey: string, commonKey: string): Promise<Map<string, Task>> {
  const dirs = [...new Set(tasks.map((task) => task.worktree?.repoDir || task.workdir).filter(Boolean))]
  const memberships = await mapLimited(dirs, async (dir) => {
    const actual = await realpath(dir).catch(() => undefined)
    return !!actual && (sharedPathKey(actual) === rootKey || await commonDirKey(actual) === commonKey)
  })
  const repoDirs = new Map(dirs.map((dir, index) => [dir, memberships[index]]))
  return new Map(tasks.filter((task) => repoDirs.get(task.worktree?.repoDir || task.workdir)).map((task) => [task.id, task]))
}

export const managedBranch = (name?: string): name is string => !!name && /^agentdeck\/.+/.test(name)
export const busy = (task: Task) => isActiveTask(task) || task.gitOperation !== undefined
export const isTaskRejected = (task: Task | undefined): boolean =>
  task?.deliveryReview?.verdict === 'fail' && (!task.runId || !task.deliveryReview.childRunId || task.deliveryReview.childRunId === task.runId)

export interface Source {
  branch: string
  sourceSha: string
  worktreePath?: string
  owner?: string
  liveTree?: WorktreeInfo
  hasRecoveryRecord?: boolean
  recovery?: { cleanup?: DeliveryCleanup; tip: string; error?: string }
  taskId: string
  task?: Task
  related: Task[]
  dismissed: boolean
  pending: boolean
}

export function holdsSource(task: Task, source: Pick<Source, 'owner' | 'branch' | 'worktreePath'>) {
  return task.id === source.owner || taskReferencesBranch(task, source.branch)
    || !!task.integration?.heldBranches?.some(held => held.branch === source.branch)
    || !!task.deliveryCleanup?.some(row => row?.branch === source.branch)
    || !!(source.worktreePath && [task.worktree?.path, task.workdir].some(dir => dir && worktreePathKey(dir) === worktreePathKey(source.worktreePath!)))
}

function recoveryRows(task: Task, branch: string) {
  return task.deliveryCleanup?.filter(row => row?.branch === branch) ?? []
}

/** 异步读取期间核对归属、任务运行版本、分支相关的待办和恢复凭据是否仍相同。 */
export function sourceVersion(source: Pick<Source, 'owner' | 'branch' | 'worktreePath'>, tasks: readonly Task[]): string {
  const { branch } = source
  return JSON.stringify(tasks.filter(task => holdsSource(task, source)).map(task => {
    const record = task.integration
    return [task.id, task.status, task.runId, task.attempt, task.workVersion, task.workdir, task.worktree,
      task.parentTaskId, effectiveDelegateOwner(task), task.gitOperation, task.deliveryHandoff,
      task.deliveryTransferToTaskId, task.deliveryIntegrationNeedsReview, task.deliveryReview?.verdict,
      task.deliveryReview?.childRunId, task.teamCollab, task.teamCollabRef,
      record?.mode, record?.branch, record?.targetBranch, record?.pendingBranches?.includes(branch),
      record?.heldBranches?.filter(h => h.branch === branch), record?.retryHeads?.[branch], record?.workspaceApplied?.[branch],
      recoveryRows(task, branch)]
  }).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
}

function archivedOwner(branch: string, related: readonly Task[]) {
  const claimants = related.filter(task => recoveryRows(task, branch).length)
  if (!claimants.length) return undefined
  const treeOwners = new Set(related.flatMap(task =>
    task.worktree?.branch === branch ? [task.worktree.ownerTaskId] : []))
  const candidates = claimants.flatMap(owner => {
    const cleanup = deliveryCleanupFor(owner, branch)
    return cleanup && (!treeOwners.size || (treeOwners.size === 1 && treeOwners.has(owner.id)))
      ? [{ owner, cleanup }] : []
  })
  if (candidates.length !== 1) return { error: '没有唯一且属于当前任务版本的交付恢复记录' }
  const { owner, cleanup } = candidates[0]
  const currentRows = recoveryRows(owner, branch).filter(row => row.runId === cleanup.runId
    && row.generationId === cleanup.generationId && row.poolLeaseId === cleanup.poolLeaseId)
  if (currentRows.some(row => JSON.stringify(row.archive) !== JSON.stringify(cleanup.archive))) {
    return { error: '当前来源存在多份不同的交付恢复凭据' }
  }
  return { owner, cleanup }
}

/** 缺分支时只额外列出带恢复记录的开放来源。旧历史仍由对账按缺分支处理。 */
export async function sources(root: string, tasks: readonly Task[]) {
  const [refs, registrations, common] = await Promise.all([
    gitRead(root, root, ['for-each-ref', '--format=%(refname:strip=2)%00%(objectname)', 'refs/heads/agentdeck/']),
    gitRead(root, root, ['worktree', 'list', '--porcelain', '-z']),
    gitRead(root, root, ['rev-parse', '--git-common-dir'])
  ])
  const branches = parseBranches(refs)
  const commonKey = sharedPathKey(await realpath(path.resolve(root, common.trim())))
  const canonicalRoot = await realpath(root)
  const managed = path.join(canonicalRoot, '.agentdeck-worktrees')
  const metadata = new Map(listWorktreeMetadata(root)
    .filter(m => worktreePathKey(m.repoDir) === worktreePathKey(canonicalRoot))
    .map(m => [worktreePathKey(m.path), m]))
  const trees: Pick<Source, 'branch' | 'sourceSha' | 'worktreePath' | 'owner' | 'liveTree'>[] = []
  const checkedOut = new Set<string>()
  for (const record of registrations.split('\0\0')) {
    const lines = record.split('\0')
    const dir = lines[0].slice('worktree '.length)
    if (!dir) continue
    const branch = lines.find(line => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) ?? ''
    const inManagedDir = worktreePathKey(path.dirname(dir)) === worktreePathKey(managed)
    if (!inManagedDir && !managedBranch(branch)) continue
    const actual = await realpath(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
      return ''
    })
    if (!actual) continue
    checkedOut.add(branch)
    if (!inManagedDir || worktreePathKey(actual) !== worktreePathKey(dir)) continue
    const sourceSha = lines.find(line => line.startsWith('HEAD '))?.slice(5) ?? ''
    const liveTree = metadata.get(worktreePathKey(dir))
    const owner = liveTree?.ownerTaskId
    if (owner === WORKTREE_POOL_OWNER || worktreeInPool(root, dir)) {
      branches.delete(branch)
      continue
    }
    if (!owner || (branch && liveTree?.branch !== branch)) continue
    trees.push({ branch, sourceSha, worktreePath: actual, owner, liveTree })
    branches.delete(branch)
  }
  for (const [branch, sourceSha] of branches) trees.push({ branch, sourceSha })
  const present = new Set(trees.map(tree => tree.branch))
  const open = new Set(tasks.flatMap(task => [...pendingSources(task), ...(task.integration?.heldBranches ?? []).map(row => row.branch)]))
  const recoveryBranches = new Set(tasks.flatMap(task => (task.deliveryCleanup ?? [])
    .map(row => row?.branch).filter(branch => managedBranch(branch) && (present.has(branch) || open.has(branch)))))
  const relevant = tasks.filter(task => trees.some(tree => holdsSource(task, tree))
    || [...recoveryBranches].some(branch => !present.has(branch) && holdsSource(task, { branch })))
  const repoMembership = await filterRepoTasks(relevant, sharedPathKey(canonicalRoot), commonKey)
  const repoTasks = [...repoMembership.values()]
  const movedClaims = new Set(relevant.filter(task => !repoMembership.has(task.id)).flatMap(task =>
    (task.deliveryCleanup ?? []).filter(row => row && recoveryBranches.has(row.branch) && typeof row.repoDir === 'string'
      && sameWorktreePath(row.repoDir, canonicalRoot)).map(row => row.branch)))
  for (const branch of recoveryBranches) {
    if (!present.has(branch)
      && (movedClaims.has(branch) || repoTasks.some(task => recoveryRows(task, branch).length))
      && repoTasks.some(task => pendingSources(task).includes(branch) || task.integration?.heldBranches?.some(h => h.branch === branch))) {
      trees.push({ branch, sourceSha: '' })
    }
  }
  const items: Source[] = trees.map(tree => {
    const related = repoTasks.filter(task => holdsSource(task, tree))
    const resolved = resolveBranchCandidate(tree.branch, related)
    const task = pickPreferredTask(related.filter(isActiveTask)) ?? resolved?.task ?? pickPreferredTask(related)
    const taskId = task?.id ?? tree.owner ?? tree.branch.replace(/^agentdeck\/(?:task-)?/, '')
    const archived = movedClaims.has(tree.branch) ? { error: '记录恢复凭据的任务已离开当前仓库' } : archivedOwner(tree.branch, related)
    const foreign = !!tree.worktreePath && !!archived
      && !related.some(owner => owner.id === tree.owner && owner.worktree?.branch === tree.branch && recoveryRows(owner, tree.branch).length)
    const recoveryError = foreign ? '来源分支已由其他工作树所有者检出'
      : checkedOut.has(tree.branch) ? '来源分支仍有无法核对归属的工作树' : undefined
    const recovery = archived && (!tree.worktreePath || foreign) ? {
      cleanup: archived.cleanup,
      tip: tree.sourceSha,
      error: archived.error ?? recoveryError
    } : undefined
    const archivedSourceSha = recovery?.cleanup?.archive?.sourceSha
    return {
      ...tree, sourceSha: archivedSourceSha && OID_PATTERN.test(archivedSourceSha) ? archivedSourceSha : tree.sourceSha,
      owner: tree.owner ?? archived?.owner?.id, hasRecoveryRecord: !!archived, recovery, taskId, task, related, pending: !!resolved?.pending,
      dismissed: resolved?.dismissed ?? task?.integration?.mode === 'dismissed'
    }
  })
  return { items, commonKey }
}

export interface History { aheadCount: number; mergeBaseSha: string; baseSha: string }
const historyCache = new Map<string, History>()

async function sourceHistory(root: string, source: Source, target: string, refresh: boolean, archivedBaseSha?: string): Promise<History> {
  const sha = source.sourceSha
  if (!OID_PATTERN.test(sha) || !OID_PATTERN.test(target)) throw new Error('缺少来源或目标提交')
  const integration = isIntegrationBranch(source.branch)
  const records = integration || archivedBaseSha ? [] : source.related
    .filter(t => t.worktree && (source.branch ? t.worktree.branch === source.branch : holdsSource(t, source)))
    .sort((a, b) => a.createdAt - b.createdAt || (a.phaseIndex ?? 0) - (b.phaseIndex ?? 0))
  const candidates = [...new Set(records.map(t => t.worktree!.replay?.commitSha || t.worktree!.baseSha))]
  const key = JSON.stringify([root, sha, target, integration, candidates, archivedBaseSha])
  const cached = historyCache.get(key)
  if (cached && !refresh) return cached
  const [common, count] = await Promise.all([
    gitRead(root, root, ['--no-replace-objects', 'merge-base', '--all', target, sha]),
    gitRead(root, root, ['--no-replace-objects', 'rev-list', '--count', `${target}..${sha}`])
  ])
  if (!OID_PATTERN.test(common.trim()) || !/^\d+$/.test(count.trim())) throw new Error('无法确定唯一的共同祖先')
  const mergeBaseSha = common.trim()
  let baseSha = archivedBaseSha ?? mergeBaseSha
  if (records.length) {
    baseSha = ''
    for (const candidate of candidates) {
      if (!OID_PATTERN.test(candidate)) continue
      const probe = await runGitStream(root, ['--no-replace-objects', 'merge-base', '--is-ancestor', candidate, sha], { timeoutMs: 15000 })
      if (probe.truncated || probe.timedOut || (!probe.ok && probe.code !== 1)) throw new Error('无法核实任务基线')
      if (probe.ok) { baseSha = candidate; break }
    }
    if (!baseSha) throw new Error('没有仍为交付祖先的任务基线')
  } else if (!archivedBaseSha && !integration && mergeBaseSha !== sha) {
    const log = await gitRead(root, root, ['--no-replace-objects', 'log', '--reverse', '--topo-order', '--format=%H %s', `${mergeBaseSha}..${sha}`])
    const first = log.split('\n').find(line => /^[a-f0-9]+ agentdeck: (?:baseline$|领队未提交基线回放)/.test(line))
    if (first) baseSha = first.split(' ')[0]
  }
  const history = { aheadCount: Number(count), mergeBaseSha, baseSha }
  historyCache.set(key, history)
  if (historyCache.size > 512) historyCache.delete(historyCache.keys().next().value!)
  return history
}

async function verifyTree(source: Source, root: string, commonKey: string, recheckGeneration = false, batch = false) {
  const dir = source.worktreePath
  if (!dir) return
  const actual = (await resolveManagedWorktree(dir))?.metadata
  if (await commonDirKey(dir) !== commonKey || worktreeInPool(root, dir) || !actual || actual.ownerTaskId !== source.owner) {
    throw new Error('托管工作树归属已变化')
  }
  const registered = source.liveTree
  const recorded = source.related.find(task => task.id === source.owner)?.worktree
  if ((registered && (registered.branch !== actual.branch || registered.generationId !== actual.generationId || registered.poolLeaseId !== actual.poolLeaseId))
    || (recorded?.branch === source.branch && (recorded.ownerTaskId !== source.owner || !sameWorktreePath(recorded.path, dir)
      || (recorded.generationId !== undefined && recorded.generationId !== actual.generationId)
      || recorded.poolLeaseId !== actual.poolLeaseId))) {
    throw new Error('来源工作树世代或租约已变化')
  }
  if ((source.hasRecoveryRecord || recheckGeneration) && actual.generationId
    && await verifyWorktreeGeneration(root, dir, actual.generationId, source.branch)) {
    throw new Error('来源工作树的 Git 登记世代已变化')
  }
  // 批量预演的 inspectLive 统一检查 HEAD、索引与状态，先拒绝不支持的过滤器。
  if (batch) return
  const status = await deliveryStatus(dir)
  if (status.headSha !== source.sourceSha || status.branch !== source.branch) throw new Error('工作树检出状态已变化')
  return status
}

export async function verifyArchivedSource(root: string, commonKey: string, source: Source) {
  const recovery = source.recovery
  if (!recovery) return undefined
  if (recovery.error) throw new Error(recovery.error)
  const cleanup = recovery.cleanup
  const archive = cleanup?.archive
  const owner = source.related.find(task => task.id === source.owner)
  if (!cleanup || !archive || !owner) throw new Error('来源工作树已撤走，缺少当前交付恢复凭据')
  const tree = owner.worktree?.branch === source.branch ? owner.worktree : undefined
  if (archive.branch !== source.branch || archive.sourceSha !== recovery.tip) {
    throw new Error('归档来源分支已删除或当前提交与恢复凭据不符')
  }
  if (!path.isAbsolute(cleanup.repoDir) || await commonDirKey(cleanup.repoDir) !== commonKey) {
    throw new Error('交付恢复凭据不属于当前仓库')
  }
  if (tree ? (tree.ownerTaskId !== owner.id || !tree.generationId || !sameWorktreePath(tree.path, owner.workdir)
    || archive.baseSha !== (tree.replay?.commitSha || tree.baseSha))
    : (!taskReferencesBranch(owner, source.branch) || archive.rawTreeSha !== undefined
      || cleanup.generationId !== undefined || cleanup.poolLeaseId !== undefined)) {
    throw new Error('交付恢复凭据与来源归属、世代、租约或回放基线不符')
  }
  const parent = source.related.find(task => task.id === owner.parentTaskId && pendingSources(task).includes(source.branch))
  const ownerRun = effectiveDelegateOwner(owner)
  if ((parent && ownerRun && ownerRun !== parent.runId) || owner.gitOperation
    || owner.deliveryTransferToTaskId || owner.deliveryIntegrationNeedsReview || owner.deliveryHandoff || isTaskRejected(owner)) {
    throw new Error('交付恢复凭据的任务归属已变化或需要重新审查')
  }
  if (tree) {
    const slot = listWorktreeMetadata(root).find(item => sameWorktreePath(item.path, tree.path))
    const occupied = await lstat(tree.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    })
    if (occupied && (!slot || (slot.ownerTaskId === owner.id && slot.generationId === tree.generationId
      && slot.poolLeaseId === tree.poolLeaseId))) {
      throw new Error('原槽位仍存在，无法确认来源工作树的检出状态')
    }
  }
  await verifyDelivery(root, archive)
  const ref = `refs/heads/${source.branch}`
  const symbolic = await runGitStream(root, ['symbolic-ref', '--quiet', ref])
  if (symbolic.code !== 1 || symbolic.timedOut || symbolic.truncated
    || (await git(root, ['show-ref', '--verify', '--hash', ref])).stdout.trim() !== archive.sourceSha) {
    throw new Error('归档来源分支已删除、移动或不再是直接引用')
  }
  return archive
}

export async function resolveDeliverySource(root: string, commonKey: string, source: Source, targetSha: string, refresh = false, batch = false) {
  const archive = await verifyArchivedSource(root, commonKey, source)
  const status = await verifyTree(source, root, commonKey, batch, batch)
  const history = await sourceHistory(root, source, targetSha, refresh, archive?.baseSha)
  const inspection: InspectDeliveryInput = {
    root, targetSha, baseSha: history.baseSha, sourceSha: source.sourceSha,
    worktreePath: source.worktreePath, archivedSnapshotSha: archive?.snapshotSha
  }
  return { status, history, inspection }
}

export async function verifyLiveSnapshot(root: string, commonKey: string, source: Source, snapshotSha: string) {
  const status = await verifyTree(source, root, commonKey, true)
  if (!source.worktreePath || await deliverySnapshot(source.sourceSha, source.worktreePath, status) !== snapshotSha) {
    throw new Error('核对期间来源工作树快照已变化')
  }
}

/** 仅查仓库级 Git 冲突状态（进行中操作标记与未合并索引项），不扫描工作区无关文件。 */
export async function hasRepoConflict(root: string, gitDir: string): Promise<string | undefined> {
  const markers: [string, 'dir' | 'file'][] = [
    ['rebase-merge', 'dir'],
    ['rebase-apply', 'dir'],
    ['MERGE_HEAD', 'file'],
    ['CHERRY_PICK_HEAD', 'file'],
    ['REVERT_HEAD', 'file']
  ]
  for (const [name, expectedType] of markers) {
    try {
      const info = await lstat(path.join(gitDir, name))
      if (expectedType === 'dir' ? info.isDirectory() : info.isFile()) {
        return `工作区存在未完成的 Git 操作（${name}）`
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const unmerged = await gitRead(root, root, ['ls-files', '-u', '-z'])
  if (unmerged) return '工作区存在未解决的合并冲突'
  return undefined
}

/** 仅对本次交付涉及路径计算稳定的内容/存在性/模式摘要，同时阻断不安全路径与真实冲突标记。 */
export async function measureWorkspaceDigest(
  root: string,
  rows: readonly Evidence[],
  preloaded?: { plans?: readonly Plan[]; tracked?: ReadonlyMap<string, Entry>; unsafe?: ReadonlySet<string> }
): Promise<string> {
  for (const row of rows) {
    if (!regular(row.change.before) || !regular(row.change.after) || !regular(row.target)) {
      throw new Error('交付包含符号链接或子模块，无法安全核对')
    }
  }
  let tracked = preloaded?.tracked
  let unsafe = preloaded?.unsafe
  if ((!tracked || !unsafe) && rows.length) {
    const parsed = parseScopedIndex(await scopedIndex(root, rows), true)
    tracked = parsed.tracked
    unsafe = parsed.unsafe
  }
  const planByPath = new Map((preloaded?.plans ?? []).map(p => [p.file.path, p]))
  const sorted = [...rows].sort((a, b) => (a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : 0))
  const hash = createHash('sha256')
  hash.update('agentdeck-workspace-digest-v1\0')
  let totalBytes = 0
  for (const row of sorted) {
    const name = row.file.path
    const parts = name.split('/')
    if (parts.some((_, i) => unsafe?.has(parts.slice(0, i + 1).join('/')))) {
      throw new Error(`交付路径 ${name} 包含稀疏跳过、子模块或未合并索引项`)
    }
    const plan = planByPath.get(name)
    if (plan?.file.merge === 'unknown') {
      throw new Error(plan.skip || `交付路径 ${name} 无法安全读取`)
    }
    const disk: DiskFile = plan ? plan.original : await readWorkspace(root, name)
    if (disk.bytes !== undefined) {
      totalBytes += disk.bytes.length
      if (totalBytes > READ_LIMIT) throw new Error('交付相关工作区文件总大小超出核对上限')
      if (!binary(disk.bytes) && detectConflictMarkers(disk.bytes.toString('utf8'))) {
        throw new Error(`工作区文件 ${name} 包含未解决的冲突标记`)
      }
      const mode = process.platform === 'win32'
        ? (tracked?.get(name)?.mode ?? '100644')
        : ((disk.mode ?? 0) & 0o100 ? '100755' : '100644')
      const contentSha256 = createHash('sha256').update(disk.bytes).digest('hex')
      hash.update(JSON.stringify([name, { exists: true, mode, contentSha256 }]) + '\n')
    } else {
      hash.update(JSON.stringify([name, { exists: false }]) + '\n')
    }
  }
  return hash.digest('hex')
}

function isOwnedDeliveryChild(
  tasksById: ReadonlyMap<string, Task>,
  leaderTaskId: string,
  leaderRunId: string,
  child: Task,
  branch: string
): boolean {
  if (child.id === leaderTaskId) return false
  if (child.parentTaskId === leaderTaskId) {
    const owner = effectiveDelegateOwner(child)
    return !owner || owner === leaderRunId
  }
  // 允许继承自已完工子领队 fallback_dirty 队列的后代分支
  let cursor: Task | undefined = child
  const seen = new Set<string>([child.id])
  for (let depth = 0; depth < 8 && cursor?.parentTaskId; depth++) {
    const parent = tasksById.get(cursor.parentTaskId)
    if (!parent || seen.has(parent.id)) return false
    seen.add(parent.id)
    if (parent.id === leaderTaskId) {
      const owner = effectiveDelegateOwner(cursor)
      return !owner || owner === leaderRunId
    }
    if (parent.status !== 'done' || busy(parent) || parent.deliveryTransferToTaskId
      || parent.deliveryIntegrationNeedsReview || parent.deliveryHandoff || isTaskRejected(parent)) {
      return false
    }
    if (parent.integration?.mode !== 'fallback_dirty' && !parent.integration?.pendingBranches?.includes(branch)) {
      return false
    }
    cursor = parent
  }
  return false
}

function childRelatesToSource(
  child: Task,
  leaderTaskId: string,
  source: Pick<Source, 'owner' | 'branch'>
): boolean {
  if (source.owner && child.id === source.owner) return true
  if (taskReferencesBranch(child, source.branch)) return true
  if (child.worktree?.mergedIntoBranch === source.branch) return true
  if (typeof child.workerIndex === 'number' && source.branch === `agentdeck/${leaderTaskId}_c${child.workerIndex}`) return true
  return isIntegrationBranch(source.branch) && source.branch === `agentdeck/task-${leaderTaskId}` && child.parentTaskId === leaderTaskId
}

/** 常规列表与对账共用：按版本、子单代次、目标与当前相关路径摘要复核人工处置决定。 */
export async function resolveValidDecision(params: {
  root: string
  gitDir: string
  current: string
  tasksById: ReadonlyMap<string, Task>
  source: Source
  delivery: GitDeliveryReport
  rows: readonly Evidence[]
  repoConflictKnown?: string | null
}): Promise<DeliveryDecision | undefined> {
  const { root, gitDir, current, tasksById, source, delivery, rows } = params
  if (source.dismissed || !current) return undefined
  if (delivery.verdict === 'unknown' || delivery.verdict === 'landed' || delivery.verdict === 'empty') return undefined
  if (delivery.files.some(f => f.merge === 'unknown')) return undefined

  const disqualified = source.related.some(task => {
    const record = task.integration
    const expected = record?.retryHeads?.[source.branch]
    return busy(task) || task.deliveryIntegrationNeedsReview || task.deliveryTransferToTaskId
      || task.deliveryHandoff || record?.heldBranches?.some(h => h.branch === source.branch)
      || (task.worktree?.branch === source.branch && (task.status !== 'done' || isTaskRejected(task)))
      || (record?.pendingBranches?.includes(source.branch) && record.targetBranch !== current)
      || (expected && expected.toLowerCase() !== source.sourceSha.toLowerCase())
  })
  if (disqualified) return undefined

  const leaderTask = source.task
  const record = leaderTask?.integration
  if (!leaderTask || !record || record.mode === 'dismissed' || !record.pendingBranches?.includes(source.branch)) return undefined
  const proof = record.workspaceApplied?.[source.branch]
  const decision = proof?.decision
  if (!proof || !decision) return undefined
  if ((decision.kind !== 'resolved' && decision.kind !== 'superseded')
    || typeof decision.reason !== 'string' || !decision.reason.trim() || decision.reason.length > 1000
    || typeof decision.at !== 'number' || !Number.isFinite(decision.at) || decision.at <= 0
    || decision.leaderTaskId !== leaderTask.id
    || typeof decision.leaderRunId !== 'string' || !decision.leaderRunId.trim()
    || typeof decision.childTaskId !== 'string' || !decision.childTaskId.trim()
    || typeof decision.childRunId !== 'string' || !decision.childRunId.trim()
    || typeof decision.version !== 'string' || !/^[0-9a-f]{64}$/.test(decision.version)
    || typeof decision.workspaceDigest !== 'string' || !DIGEST_HEX_PATTERN.test(decision.workspaceDigest)) {
    return undefined
  }
  if (proof.targetBranch !== current || record.targetBranch !== current) return undefined
  if (record.heldBranches?.some(h => h.branch === source.branch || h.taskId === decision.childTaskId)) return undefined
  if (!OID_PATTERN.test(source.sourceSha) || !OID_PATTERN.test(delivery.snapshotSha) || !OID_PATTERN.test(delivery.baseSha)) return undefined
  if (proof.sourceSha.toLowerCase() !== source.sourceSha.toLowerCase()
    || proof.snapshotSha.toLowerCase() !== delivery.snapshotSha.toLowerCase()
    || proof.baseSha.toLowerCase() !== delivery.baseSha.toLowerCase()) {
    return undefined
  }
  if (record.retryHeads?.[source.branch] && record.retryHeads[source.branch].toLowerCase() !== source.sourceSha.toLowerCase()) {
    return undefined
  }

  const child = tasksById.get(decision.childTaskId)
  for (const [id, runId] of Object.entries(decision.participants ?? {})) {
    const member = tasksById.get(id)
    if (!member || member.runId !== runId || member.status !== 'done' || busy(member) || member.deliveryHandoff
      || member.deliveryTransferToTaskId || member.deliveryIntegrationNeedsReview || isTaskRejected(member)
      || member.parentTaskId !== leaderTask.id || effectiveDelegateOwner(member) !== decision.leaderRunId) return undefined
  }
  if (!child || child.status !== 'done' || child.runId !== decision.childRunId) return undefined
  if (child.investigation || child.council || child.consult || child.borrow?.mode === 'readonly') return undefined
  if (busy(child) || child.deliveryTransferToTaskId || child.deliveryIntegrationNeedsReview || child.deliveryHandoff || isTaskRejected(child)) {
    return undefined
  }
  if (!isOwnedDeliveryChild(tasksById, leaderTask.id, decision.leaderRunId, child, source.branch)) return undefined
  if (!childRelatesToSource(child, leaderTask.id, source)) return undefined

  const conflict = params.repoConflictKnown !== undefined ? params.repoConflictKnown : await hasRepoConflict(root, gitDir).catch(() => 'conflict')
  if (conflict) return undefined
  try {
    const digest = await measureWorkspaceDigest(root, rows)
    return digest.toLowerCase() === decision.workspaceDigest.toLowerCase() ? decision : undefined
  } catch {
    return undefined
  }
}

/** 运行中领队专用只读证据核对入口：只允许指定领队自身运行中，其余活跃占用/转接/退回/未知/不安全路径/冲突标记一律拒绝。 */
/** 共用权属检查，批量预演只取来源坐标，避免提前向真实对象库写入脏树快照。 */
export async function resolveLeaderSource(input: LeaderDeliveryProbe, purpose: 'inspect' | 'apply' | 'confirm' = 'confirm') {
  if (!input || typeof input !== 'object') throw new Error('核对参数不能为空')
  const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
  if (!nonEmpty(input.root) || !nonEmpty(input.leaderTaskId) || !nonEmpty(input.leaderRunId)
    || !nonEmpty(input.childTaskId) || !nonEmpty(input.branch) || !nonEmpty(input.sourceSha)
    || !nonEmpty(input.targetBranch) || !Array.isArray(input.tasks)) {
    throw new Error('领队交付核对参数不完整')
  }
  if (!OID_PATTERN.test(input.sourceSha)) throw new Error('来源提交编号无效')
  const expectedSourceSha = input.sourceSha.toLowerCase()
  if (input.leaderTaskId === input.childTaskId) throw new Error('领队与子任务标识不能相同')
  if (input.branch === input.targetBranch || managedBranch(input.targetBranch)) {
    throw new Error('目标分支不能是托管交付分支')
  }

  const canonicalRoot = await realpath(path.resolve(input.root)).catch(() => '')
  if (!canonicalRoot || isManagedWorktreePath(canonicalRoot)) {
    throw new Error('核对根目录必须是有效的 Git 主仓库根目录')
  }
  const probe = await gitRead(canonicalRoot, canonicalRoot, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir'
  ])
  const lines = probe.replace(/\r?\n$/, '').split(/\r?\n/)
  if (lines.length !== 3 || !lines.every(item => path.isAbsolute(item))) throw new Error('无法定位 Git 仓库目录')
  const [toplevel, commonDir, gitDir] = await Promise.all(lines.map(item => realpath(item)))
  const rootKey = sharedPathKey(canonicalRoot)
  const commonKey = sharedPathKey(commonDir)
  if (sharedPathKey(toplevel) !== rootKey || sharedPathKey(gitDir) !== commonKey) {
    throw new Error('只允许在主仓库根目录执行领队交付核对')
  }

  const readTargetState = async () => {
    const conflict = await hasRepoConflict(canonicalRoot, gitDir)
    if (conflict) throw new Error(conflict)
    const headSha = (await gitRead(canonicalRoot, canonicalRoot, ['rev-parse', '--verify', 'HEAD'])).trim().toLowerCase()
    if (!OID_PATTERN.test(headSha)) throw new Error('无法确认目标分支当前提交')
    const currentBranch = (await gitRead(canonicalRoot, canonicalRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim()
    if (!currentBranch || currentBranch !== input.targetBranch) {
      throw new Error(`当前目标分支为 ${currentBranch || '(detached)'}，与请求的 ${input.targetBranch} 不符`)
    }
    return { headSha, currentBranch }
  }

  const { headSha: targetShaBefore } = await readTargetState()

  const tasksById = new Map<string, Task>(input.tasks.map(t => [t.id, t]))
  const leader = tasksById.get(input.leaderTaskId)
  if (!leader) throw new Error('领队任务不存在')
  if (leader.status !== 'running' || leader.runId !== input.leaderRunId) {
    throw new Error('只允许本人正在运行的领队执行交付核对')
  }
  if (leader.gitOperation !== undefined) throw new Error('领队任务正被其他 Git 操作占用')
  if (leader.deliveryTransferToTaskId || leader.deliveryIntegrationNeedsReview) {
    throw new Error('领队交付已转接或待重新审查，拒绝核对')
  }
  const leaderDir = leader.worktree?.repoDir || leader.workdir
  if (!leaderDir || await commonDirKey(leaderDir) !== commonKey) {
    throw new Error('领队任务未绑定当前 Git 仓库')
  }
  if (leader.integration?.mode === 'dismissed' && integrationRecordCoversBranch(leader, input.branch)) {
    throw new Error('该来源分支已标记弃用')
  }
  if (leader.integration?.heldBranches?.some(h => h.branch === input.branch || h.taskId === input.childTaskId)) {
    throw new Error('该来源分支已被退回或列为保留')
  }
  if (leader.integration?.pendingBranches?.includes(input.branch)) {
    if (leader.integration.targetBranch && leader.integration.targetBranch !== input.targetBranch) {
      throw new Error('待合入记录的目标分支与请求不一致')
    }
    const recordedHead = leader.integration.retryHeads?.[input.branch]
    if (recordedHead && recordedHead.toLowerCase() !== expectedSourceSha) {
      throw new Error('来源分支提交与待合入记录版本不符')
    }
  }

  const child = tasksById.get(input.childTaskId)
  if (!child) throw new Error('目标子任务不存在')
  if (child.investigation || child.council || child.consult || child.borrow?.mode === 'readonly') {
    throw new Error('只读调查或咨询任务没有可交付的代码分支')
  }
  if (child.status !== 'done') throw new Error(`目标子任务状态为 ${child.status}，尚未完成`)
  if (child.gitOperation !== undefined) throw new Error('目标子任务正被 Git 操作占用')
  if (child.deliveryTransferToTaskId || child.deliveryIntegrationNeedsReview || child.deliveryHandoff) {
    throw new Error('转接交付或待重新审查的子任务不允许由此入口核对')
  }
  if (isTaskRejected(child)) throw new Error('已被审核退回（fail）的交付不允许核对放行')
  if (!isOwnedDeliveryChild(tasksById, leader.id, input.leaderRunId, child, input.branch)) {
    throw new Error('目标子任务不属于当前运行的领队')
  }

  // 检查同仓库中是否有其他正在占用主工作区或持有 gitOperation 锁的任务
  const potentiallyOccupying = input.tasks.filter(t =>
    t.id !== leader.id && (t.gitOperation !== undefined || (t.status === 'running' && (!t.worktree || sameWorktreePath(t.worktree.path, canonicalRoot))))
  )
  if (purpose !== 'inspect' && potentiallyOccupying.length) {
    const repoOccupying = await filterRepoTasks(potentiallyOccupying, rootKey, commonKey)
    if (repoOccupying.size > 0) throw new Error('当前仓库或主工作区正被其他活跃任务占用')
  }

  const { items } = await sources(canonicalRoot, input.tasks)
  const matches = items.filter(s => s.branch === input.branch)
  if (matches.length !== 1) throw new Error(`未找到唯一的交付来源分支 ${input.branch}`)
  const source = matches[0]
  if (source.sourceSha.toLowerCase() !== expectedSourceSha) {
    throw new Error('来源分支当前提交与请求版本不符')
  }
  if (source.dismissed) throw new Error('该来源分支已标记弃用')
  if (source.owner && source.owner !== child.id && source.owner !== leader.id) {
    throw new Error('来源工作树归属与目标子任务不符')
  }
  if (!childRelatesToSource(child, leader.id, source)) {
    throw new Error('目标子任务与交付来源分支不匹配')
  }

  for (const t of source.related) {
    if (t.id === leader.id) continue
    if (busy(t)) throw new Error('来源仍被其他活跃或 Git 操作中的任务持有')
    if (t.deliveryTransferToTaskId || t.deliveryIntegrationNeedsReview || t.deliveryHandoff) {
      throw new Error('来源存在未完成转接，拒绝核对')
    }
    if (t.integration?.heldBranches?.some(h => h.branch === input.branch)) {
      throw new Error('来源已被退回或列为保留')
    }
    if (t.worktree?.branch === input.branch && (t.status !== 'done' || isTaskRejected(t))) {
      throw new Error('来源关联任务未完成或已被审核退回')
    }
    if (t.integration?.pendingBranches?.includes(input.branch)) {
      if (t.integration.targetBranch && t.integration.targetBranch !== input.targetBranch) {
        throw new Error('关联待合入记录的目标分支与当前目标不一致')
      }
      const expected = t.integration.retryHeads?.[input.branch]
      if (expected && expected.toLowerCase() !== expectedSourceSha) {
        throw new Error('关联待合入记录的来源版本已变化')
      }
    }
  }

  const version = sourceVersion(source, input.tasks)
  const { inspection, status } = await resolveDeliverySource(canonicalRoot, commonKey, source, targetShaBefore, true, purpose !== 'confirm')
  return { inspection, status, version, canonicalRoot, commonKey, targetShaBefore, readTargetState, source, expectedSourceSha }
}

export const inspectLeaderDelivery: InspectLeaderDelivery = async (input: LeaderDeliveryProbe) => {
  const { inspection, status, version, canonicalRoot, commonKey, targetShaBefore, readTargetState, source, expectedSourceSha } =
    await resolveLeaderSource(input)
  const details = await inspectDeliveryDetailed(inspection, status)
  const { report, rows, plans, appliedPaths, tracked, unsafe } = details
  if (report.verdict === 'unknown') {
    throw new Error(report.reason || '无法可靠核对交付状态')
  }
  if (report.files.some(f => f.merge === 'unknown')) {
    throw new Error('交付路径包含不安全路径或无法安全核对的文件')
  }

  const digestBefore = await measureWorkspaceDigest(
    canonicalRoot,
    rows,
    plans && tracked && unsafe ? { plans, tracked, unsafe } : undefined
  )

  // 异步核对完成后复验来源、目标、快照与工作区相关路径稳定，防止并发竞态产生脏结论
  const { headSha: targetShaAfter } = await readTargetState()
  if (targetShaAfter !== targetShaBefore) throw new Error('核对期间目标分支提交已变化')
  const latestBranchTip = (await gitRead(canonicalRoot, canonicalRoot, ['show-ref', '--verify', '--hash', `refs/heads/${input.branch}`])).trim().toLowerCase()
  if (latestBranchTip !== expectedSourceSha) throw new Error('核对期间来源分支提交已变化')
  if (source.worktreePath) {
    await verifyLiveSnapshot(canonicalRoot, commonKey, source, report.snapshotSha)
  } else if (source.recovery) {
    const latest = (await sources(canonicalRoot, input.tasks)).items.filter(s => s.branch === input.branch)
    if (latest.length !== 1 || latest[0].owner !== source.owner
      || (await verifyArchivedSource(canonicalRoot, commonKey, latest[0]))?.snapshotSha !== report.snapshotSha) {
      throw new Error('核对期间交付恢复凭据已变化')
    }
  }
  const digestAfter = await measureWorkspaceDigest(canonicalRoot, rows)
  if (digestAfter !== digestBefore) throw new Error('核对期间工作区相关交付文件已变化')
  if (sourceVersion(source, input.tasks) !== version) throw new Error('核对期间来源任务版本已变化')

  const proof: WorkspaceDelivery = {
    sourceSha: source.sourceSha,
    snapshotSha: report.snapshotSha,
    baseSha: report.baseSha,
    targetBranch: input.targetBranch,
    targetSha: targetShaBefore
  }

  if (report.verdict === 'landed' || report.verdict === 'empty') {
    return { status: 'landed', proof }
  }
  if (report.workspaceApplied === true) {
    return { status: 'applied', proof }
  }

  const applied = appliedPaths ?? new Set<string>()
  const remaining = rows
    .map(r => r.file.path)
    .filter(filePath => !applied.has(filePath))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (!remaining.length) {
    throw new Error('未能确认剩余待核对路径')
  }
  return {
    status: 'pending',
    proof,
    workspaceDigest: digestAfter,
    paths: remaining.slice(0, MAX_PENDING_PATHS)
  }
}
