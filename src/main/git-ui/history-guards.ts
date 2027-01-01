import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { deliveryCleanupFor } from '../../shared/delivery-archive'
import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import type { HistoryReason } from '../../shared/git-ui/types-history'
import type { IntegrationInfo, Task, WorktreeInfo } from '../../shared/types'
import { isWorktreeLockedForDelete } from '../git/locks'
import { isWithin, managedRoot, metadataFile, sameWorktreePath, worktreePathKey } from '../git/paths'
import { WORKTREE_POOL_OWNER, worktreeInPool } from '../git/pool-state'
import { isLegacyMislabeledIntegrationBranch } from '../git/repo'
import { readMetadataFile, WORKTREE_GENERATION_FILE } from '../git/worktree-metadata'
import { git, OID, oid } from './delivery'
import type { HistoryDeps } from './history-contract'

export const historyGit = (root: string, args: string[]) => git(root, args, { env: { GIT_NO_LAZY_FETCH: '1' } })

export interface HistoryRepo {
  root: string
  gitDir: string
  common: string
  identity: string
  branch: string
  headSha: string
}

export interface HistoryBlock { reason: HistoryReason; detail: string }
export const block = (reason: HistoryReason, detail: string): HistoryBlock => ({ reason, detail })

export function digest(value: unknown): string {
  const stable = JSON.stringify(value, (_key, object: unknown) => {
    if (!object || typeof object !== 'object' || Array.isArray(object)) return object
    return Object.fromEntries(Object.entries(object).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1))
  })
  return createHash('sha256').update(stable).digest('hex')
}

function realDirectory(dir: string): boolean {
  return !!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    && sameWorktreePath(dir, fs.realpathSync.native(dir))
}

function directoryIdentity(dir: string): string {
  if (!realDirectory(dir)) throw new Error('目录不存在或经过链接')
  const stat = fs.statSync(dir, { bigint: true })
  return [worktreePathKey(dir), stat.dev, stat.ino, stat.birthtimeNs].join('\0')
}

function repoIdentity(root: string, gitDir: string, common: string): string {
  return digest([directoryIdentity(root), directoryIdentity(gitDir), directoryIdentity(common)])
}

export async function readHistoryRepo(root: string): Promise<HistoryRepo> {
  const [layout, head, checkout] = await Promise.all([
    historyGit(root, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']),
    historyGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']),
    historyGit(root, ['rev-parse', '--symbolic-full-name', 'HEAD'])
  ])
  const [top, gitDir, common, ...extra] = layout.stdout.trimEnd().split(/\r?\n/)
  if (extra.length || !path.isAbsolute(top) || !path.isAbsolute(gitDir ?? '') || !path.isAbsolute(common ?? '')
    || !sameWorktreePath(root, top)) throw new Error('无法确认 Git 仓库身份')
  const ref = checkout.stdout.trim()
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ''
  return { root, gitDir, common, identity: repoIdentity(root, gitDir, common), branch, headSha: oid(head.stdout.trim()) }
}

function control(file: string): string | undefined {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || !sameWorktreePath(file, fs.realpathSync.native(file))) return
  return fs.readFileSync(file, 'utf8').trim()
}

function branchTip(common: string, branch: string): string | undefined {
  const ref = `refs/heads/${branch}`
  const loose = path.join(common, ref)
  if (!isWithin(path.join(common, 'refs', 'heads'), loose)
    || fs.lstatSync(`${loose}.lock`, { throwIfNoEntry: false })) return
  if (fs.lstatSync(loose, { throwIfNoEntry: false })) return control(loose)
  const packed = control(path.join(common, 'packed-refs'))
  return packed?.split(/\r?\n/).find(line => line.endsWith(` ${ref}`))?.split(' ', 1)[0]
}

function gitBusy(gitDir: string) {
  return ['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START'].some(name => fs.existsSync(path.join(gitDir, name)))
}

// The last release guard runs synchronously. The verified release path reuses it after its async
// Git probes, immediately before detaching, retrying removal, or persisting the pool registration.
export function targetStillMatches(repo: HistoryRepo): boolean {
  const { root, gitDir, common, branch, headSha, identity } = repo
  return !!branch && repoIdentity(root, gitDir, common) === identity && !gitBusy(gitDir)
    && !fs.existsSync(path.join(common, 'packed-refs.lock'))
    && control(path.join(gitDir, 'HEAD')) === `ref: refs/heads/${branch}`
    && branchTip(common, branch) === headSha
}

export function historyMetadata(root: string, dir: string) {
  const file = metadataFile(root, path.basename(dir))
  if (!realDirectory(path.dirname(file)) || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null
  return readMetadataFile(file)
}

export function isHistoryPoolSlot(root: string, dir: string, metadata: WorktreeInfo | null) {
  return worktreeInPool(root, dir) || metadata?.ownerTaskId === WORKTREE_POOL_OWNER || metadata?.cleanupStatus === 'pooled'
}

export const deliveryBase = (tree: WorktreeInfo) => tree.replay?.commitSha || tree.baseSha

export function treeMatches(repo: HistoryRepo, id: string, dir: string, recorded?: WorktreeInfo, disk?: WorktreeInfo | null): boolean {
  return !!recorded && !!disk && recorded.ownerTaskId === id && disk.ownerTaskId === id
    && !!recorded.generationId?.trim() && recorded.generationId === disk.generationId
    && (recorded.poolLeaseId === undefined || !!recorded.poolLeaseId.trim()) && recorded.poolLeaseId === disk.poolLeaseId
    && disk.branch === recorded.branch && deliveryBase(disk) === deliveryBase(recorded)
    && sameWorktreePath(recorded.repoDir, repo.root) && sameWorktreePath(disk.repoDir, repo.root)
    && sameWorktreePath(recorded.path, dir) && sameWorktreePath(disk.path, dir)
}

export function sourceIdentity(repo: HistoryRepo, dir: string, tree: WorktreeInfo, sourceSha: string, locked = false): string {
  const { root, common } = repo
  const { branch, generationId } = tree
  if (!sameWorktreePath(managedRoot(root), path.dirname(dir))) throw new Error('来源不在托管目录内')
  const pointer = /^gitdir: (.+)$/.exec(control(path.join(dir, '.git')) ?? '')
  const admin = pointer && path.resolve(dir, pointer[1])
  if (!admin || !sameWorktreePath(path.dirname(admin), path.join(common, 'worktrees'))
    || !realDirectory(admin) || !realDirectory(path.dirname(admin))
    || !realDirectory(managedRoot(root)) || !realDirectory(dir)) throw new Error('工作树登记目录缺失或经过链接')
  const commonPointer = control(path.join(admin, 'commondir'))
  const backlink = control(path.join(admin, 'gitdir'))
  if (!commonPointer || !backlink || !sameWorktreePath(path.resolve(admin, commonPointer), common)
    || !sameWorktreePath(path.resolve(admin, backlink), path.join(dir, '.git'))
    || control(path.join(admin, WORKTREE_GENERATION_FILE)) !== generationId
    || !fs.lstatSync(path.join(admin, 'index'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('工作树 Git 登记或世代已变化')
  }
  const head = control(path.join(admin, 'HEAD'))
  // A guarded pool return checks again after Git has detached HEAD at the verified commit.
  if ((head !== `ref: refs/heads/${branch}` && !(locked && head === sourceSha)) || branchTip(common, branch) !== sourceSha) {
    throw new Error('来源分支或提交已变化')
  }
  if (gitBusy(admin) || fs.existsSync(path.join(admin, 'locked')) || (!locked && isWorktreeLockedForDelete(dir))) {
    throw new Error('工作树已锁定或有 Git 操作未完成')
  }
  return digest([directoryIdentity(dir), directoryIdentity(admin), pointer[1], commonPointer, backlink])
}

export function integrationSource(record: IntegrationInfo | undefined, branch: string) {
  return {
    pending: record?.pendingBranches?.includes(branch) === true,
    primary: record?.branch === branch && !record.pendingBranches?.length
      && (record.mode !== 'merged_to_base' || isLegacyMislabeledIntegrationBranch(record)),
    head: record?.retryHeads?.[branch],
    applied: record?.workspaceApplied?.[branch],
    held: record?.heldBranches?.filter(item => item.branch === branch) ?? []
  }
}

function usesPath(task: Task, dir: string) {
  return [task.worktree?.path, task.workdir].some(candidate =>
    !!candidate && (sameWorktreePath(candidate, dir) || isWithin(dir, candidate)))
}

function pendingOrPrimary(record: ReturnType<typeof integrationSource>) {
  return record.pending || record.primary || !!record.head || !!record.applied || !!record.held.length
}

function isOccupant(task: Task, tree: WorktreeInfo) {
  if (!usesPath(task, tree.path)) return false
  const old = task.worktree
  return !(task.status === 'done' && !task.gitOperation && old && old.branch !== tree.branch
    && ['removed', 'pooled'].includes(old.cleanupStatus) && sameWorktreePath(task.workdir, old.path))
}

function isProtected(task: Task) {
  return task.deliveryHandoff || task.deliveryTransferToTaskId || task.deliveryIntegrationNeedsReview || task.transfer
    || task.teamCollab || task.teamCollabRef || task.investigation || task.borrow?.mode === 'readonly'
    || task.consult || task.worktree?.manualKeep
}

export function sourceTaskState(task: Task, branch: string) {
  const record = task.integration
  const source = integrationSource(record, branch)
  const related = pendingOrPrimary(source) || record?.branch === branch
  const review = task.deliveryReview
  return [task.id, task.runId, task.status, task.attempt, task.workVersion, task.workdir, task.phaseIndex,
    task.startedAt, task.endedAt, task.parentTaskId, effectiveDelegateOwner(task), task.executionOwner,
    task.dispatchHold, task.backgroundRunning, task.backgroundWait, isProtected(task),
    source, related ? [record?.mode, record?.runId, record?.targetBranch, record?.dismissedAt] : undefined,
    review && [review.verdict, review.childRunId, review.reviewerRunId, review.at, review.targetBranch, review.sources?.[branch]]]
}

export function checkAuthority(deps: HistoryDeps, tasks: readonly Task[], owner: Task, leader: Task,
  tree: WorktreeInfo, target: HistoryRepo, sourceSha: string, token?: string): HistoryBlock | undefined {
  const { branch } = tree
  const participants = owner.id === leader.id ? [owner] : [owner, leader]
  for (const task of participants) {
    if (task.gitOperation?.token !== token || task.executionOwner || task.status === 'running' || task.status === 'queued'
      || task.dispatchHold || task.backgroundRunning || task.backgroundWait || deps.runner.hasPendingRetry(task.id)) {
      return block('busy', '来源任务或领队仍在运行、重试或持有操作租约')
    }
    if (task.status !== 'done' || isProtected(task)) return block('protected', '来源任务或领队处于失败、保留、只读或转接状态')
    if (!task.runId?.trim()) return block('ownership', '无法确认来源任务或领队的运行版本')
    if (task.id !== owner.id && (isOccupant(task, tree) || task.worktree?.branch === branch || task.deliveryReview?.sources?.[branch])) {
      return block('dependency', '领队仍持有独立的来源引用')
    }
    const rec = task.integration
    const link = integrationSource(rec, branch)
    const related = pendingOrPrimary(link) || rec?.branch === branch
    if (rec?.mode === 'dismissed' && (task.id === owner.id || related)) return block('protected', '来源已人工弃用或撤销')
    if (related && rec?.mode === 'failed') return block('protected', '来源仍处于失败待办')
    if (related && rec?.runId && rec.runId !== task.runId) return block('ownership', '待办属于另一轮运行')
    if (related && ((rec?.targetBranch && rec.targetBranch !== target.branch)
      || (rec?.mode === 'merged_to_base' && rec.branch && !rec.branch.startsWith('agentdeck/') && rec.branch !== target.branch))) {
      return block('incomplete', '待办登记的目标分支与当前目标不同')
    }
    if (link.head && link.head !== sourceSha) return block('ownership', '当前来源提交与待办登记不同')
    if (link.applied && (link.applied.sourceSha !== sourceSha || link.applied.snapshotSha !== sourceSha
      || link.applied.baseSha !== deliveryBase(tree) || link.applied.targetBranch !== target.branch)) {
      return block('protected', '原工作区落地记录指向不同来源或目标')
    }
  }
  const review = owner.deliveryReview
  if (review && (review.verdict !== 'pass' || review.childRunId !== owner.runId || review.reviewerRunId !== leader.runId
    || (review.targetBranch && review.targetBranch !== target.branch)
    || (review.sources?.[branch] && review.sources[branch] !== sourceSha))) {
    return block('protected', '审核失败、失效或对应其他目标或版本')
  }
  if (owner.id !== leader.id && (owner.parentTaskId !== leader.id
    || (effectiveDelegateOwner(owner) ?? review?.reviewerRunId) !== leader.runId)) {
    return block('ownership', '来源运行未绑定到领队当前运行')
  }
  if (tree.mergedIntoBranch && tree.mergedIntoBranch !== target.branch && tree.mergedIntoBranch !== leader.integration?.branch) {
    return block('incomplete', '来源登记的集成目标与当前目标不同')
  }
  if (deliveryCleanupFor(owner, branch)?.archive?.dirty) return block('protected', '已有归档显示来源交付包含未提交内容')

  for (const task of tasks) {
    const rec = task.integration
    const link = integrationSource(rec, branch)
    const manual = Object.values(rec?.workspaceApplied ?? {}).some(proof =>
      proof?.decision && (proof.decision.childTaskId === owner.id || proof.decision.participants?.[owner.id]))
    if (manual || link.applied?.decision || link.held.length) return block('protected', '仍有人工决定或失败、退回来源的保留记录')
    if (task.id === owner.id || task.id === leader.id) continue
    const holder = task.worktree
    const liveBase = holder && !['removed', 'pooled'].includes(holder.cleanupStatus)
      && (holder.baseSha === sourceSha || holder.replay?.commitSha === sourceSha)
      && sourceSha !== deliveryBase(tree) && sameWorktreePath(holder.repoDir, target.root)
    if (pendingOrPrimary(link) || rec?.branch === branch || task.deliveryReview?.sources?.[branch]
      || holder?.branch === branch || isOccupant(task, tree) || liveBase) {
      return block('dependency', '其他任务仍引用来源分支、提交或工作树')
    }
  }
}

export function existingTreeBlock(tree: WorktreeInfo, disk: WorktreeInfo): HistoryBlock | undefined {
  if (tree.manualKeep || disk.manualKeep) return block('protected', '工作树已标记为人工保留')
  if ([tree, disk].some(item => item.cleanupStatus === 'removed' || item.cleanupStatus === 'pooled')) {
    return block('ownership', '工作树登记显示现场已释放')
  }
  if ([tree, disk].some(item => item.cleanupStatus === 'failed')) {
    return block('cleanup', tree.cleanupReason || disk.cleanupReason || '此前工作树清理失败')
  }
  if (!OID.test(deliveryBase(tree))) return block('unknown', '缺少可验证的交付基线')
}
