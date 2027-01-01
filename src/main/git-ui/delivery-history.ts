import fs from 'node:fs'
import path from 'node:path'
import type { DeliveryArchive } from '../../shared/delivery-archive'
import type { DeliveryHistoryItem, DeliveryHistoryResult, HistoryEvidence } from '../../shared/git-ui/types-history'
import type { IntegrationInfo, Task, WorktreeInfo } from '../../shared/types'
import type { ArchiveSource } from '../delivery-archive-contract'
import { releaseDeliveryTree } from '../delivery-cleanup'
import { managedRoot, metadataRoot, sameWorktreePath, validWorktreeName, worktreePathKey } from '../git/paths'
import { DIFF, message, OID } from './delivery'
import type { HistoryDeps, InspectHistorySource, OrganizeHistory, PreviewHistory } from './history-contract'
import {
  block, checkAuthority, deliveryBase, digest, existingTreeBlock, historyGit, historyMetadata, integrationSource,
  isHistoryPoolSlot, readHistoryRepo, sourceIdentity, sourceTaskState, targetStillMatches, treeMatches,
  type HistoryBlock, type HistoryRepo
} from './history-guards'
import { mapLimited } from './leader-delivery'

type Inspection = Awaited<ReturnType<InspectHistorySource>>
type ItemResult = DeliveryHistoryResult['results'][number]

interface Registration {
  dir: string
  branch: string
  sha: string
  locked: boolean
  prunable: boolean
}

interface Candidate {
  dir: string
  entries?: Registration[]
  tasks?: Task[]
}

interface Eligible {
  owner: Task
  leader: Task
  source: ArchiveSource
  state: string
  inspection: Inspection
}

interface HistoryRow {
  item: DeliveryHistoryItem
  eligible?: Eligible
}

async function registrations(root: string): Promise<Map<string, Registration[]>> {
  const listing = await historyGit(root, ['worktree', 'list', '--porcelain', '-z'])
  const found = new Map<string, Registration[]>()
  for (const chunk of listing.stdout.split('\0\0').filter(Boolean)) {
    const [worktree, ...fields] = chunk.split('\0').filter(Boolean)
    if (!worktree.startsWith('worktree ')) throw new Error('无法解析 Git 工作树登记')
    const reported = worktree.slice('worktree '.length)
    if (!path.isAbsolute(reported) || !sameWorktreePath(path.dirname(reported), managedRoot(root))) continue
    const dir = path.resolve(reported)
    const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) ?? ''
    const sha = fields.find(field => field.startsWith('HEAD '))?.slice('HEAD '.length) ?? ''
    const key = worktreePathKey(dir)
    const entry = { dir, branch, sha, locked: fields.some(field => /^locked(?: |$)/.test(field)),
      prunable: fields.some(field => /^prunable(?: |$)/.test(field)) }
    found.set(key, [...(found.get(key) ?? []), entry])
  }
  return found
}

function directoryEntries(dir: string): fs.Dirent[] {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()
    || !sameWorktreePath(dir, fs.realpathSync.native(dir))) return []
  return fs.readdirSync(dir, { withFileTypes: true })
}

async function candidates(root: string, tasks: readonly Task[]): Promise<Candidate[]> {
  const result = new Map<string, Candidate>()
  for (const [key, entries] of await registrations(root)) result.set(key, { dir: entries[0].dir, entries })
  const managed = managedRoot(root)
  const add = (dir: string) => {
    const key = worktreePathKey(dir)
    const entry = result.get(key) ?? { dir }
    result.set(key, entry)
    return entry
  }
  for (const entry of directoryEntries(managed)) {
    if (validWorktreeName(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())) add(path.join(managed, entry.name))
  }
  for (const entry of directoryEntries(metadataRoot(root))) {
    const name = entry.name.slice(0, -'.json'.length)
    if (!entry.name.endsWith('.json') || !validWorktreeName(name)) continue
    const dir = path.join(managed, name)
    if (historyMetadata(root, dir)?.cleanupStatus !== 'removed') add(dir)
  }
  for (const task of tasks) {
    const tree = task.worktree
    if (!tree || !sameWorktreePath(tree.repoDir, root) || !path.isAbsolute(tree.path)
      || !sameWorktreePath(path.dirname(tree.path), managed)) continue
    const prior = result.get(worktreePathKey(tree.path))
    if (!prior && ['pooled', 'removed'].includes(tree.cleanupStatus)) continue
    const entry = prior ?? add(tree.path)
    entry.tasks = [...(entry.tasks ?? []), task]
  }
  return [...result.values()].sort((a, b) => worktreePathKey(a.dir).localeCompare(worktreePathKey(b.dir)))
}

function stateOf(deps: HistoryDeps, repo: HistoryRepo, tasks: readonly Task[], source: ArchiveSource,
  owner: Task, leader: Task, disk: WorktreeInfo, token?: string, duringRelease = false, pinned?: DeliveryArchive): string {
  const { branch, sourceSha, worktreePath: dir } = source
  const tree = owner.worktree
  if (!targetStillMatches(repo)) throw new Error('目标分支、提交或仓库身份已变化，或者 Git 正在操作')
  if (!dir || !tree || tree.branch !== branch || !sameWorktreePath(owner.workdir, dir)
    || !treeMatches(repo, owner.id, dir, tree, disk) || isHistoryPoolSlot(repo.root, dir, disk)) {
    throw new Error('工作树归属、世代、租约或来源已变化')
  }
  const denied = existingTreeBlock(tree, disk) ?? checkAuthority(deps, tasks, owner, leader, tree, repo, sourceSha, token)
  if (denied) throw new Error(denied.detail)
  // Exclude just the receipt this attempt is expected to add. Older durable receipts stay bound.
  const receipts = (owner.deliveryCleanup ?? []).filter(row => row?.branch === branch && row.archive && row.archive.ref !== pinned?.ref)
  return digest([tree, disk, sourceIdentity(repo, dir, tree, sourceSha, duringRelease),
    sourceTaskState(owner, branch), sourceTaskState(leader, branch), receipts])
}

function readState(deps: HistoryDeps, repo: HistoryRepo, entry: Eligible, token?: string, duringRelease = false, pinned?: DeliveryArchive) {
  const tasks = deps.store.list()
  const owner = tasks.find(task => task.id === entry.owner.id)
  const leader = tasks.find(task => task.id === entry.leader.id)
  const disk = historyMetadata(repo.root, entry.source.worktreePath!)
  if (!owner || !leader || !disk) throw new Error('任务或来源登记已不存在')
  return stateOf(deps, repo, tasks, entry.source, owner, leader, disk, token, duringRelease, pinned)
}

function inspectionBlock(source: ArchiveSource, info: Inspection): HistoryBlock & { evidence: HistoryEvidence } | undefined {
  const { report, indexTreeSha, rawTreeSha, dirty, workspaceDigest } = info
  if (!OID.test(indexTreeSha) || (rawTreeSha !== undefined && !OID.test(rawTreeSha))
    || typeof dirty !== 'boolean' || typeof workspaceDigest !== 'string' || !workspaceDigest) {
    return { ...block('unknown', '来源索引、磁盘或目标工作区盘点不完整'), evidence: 'unknown' }
  }
  if (report.decision) return { ...block('protected', '交付有人工处置记录，保留来源'), evidence: 'uncertain' }
  if (report.verdict === 'unknown') return { ...block('unknown', report.reason || '交付内容无法核对'), evidence: 'unknown' }
  if (dirty || report.includesUncommitted || report.workspaceApplied) {
    return { ...block('uncommitted', dirty || report.includesUncommitted ? '来源包含未提交的索引或磁盘改动'
      : '交付只应用到目标工作区，尚未提交'), evidence: 'workspace' }
  }
  if (report.baseSha !== source.baseSha || report.snapshotSha !== source.sourceSha) {
    return { ...block('unknown', '核对结果与来源基线或提交不对应'), evidence: 'unknown' }
  }
  if (report.verdict === 'empty' && !report.files.length) return
  if (report.verdict === 'landed' && report.files.length && report.files.every(file => file.state === 'identical')) return
  const evidence = report.verdict === 'pending' || report.verdict === 'partial' ? report.verdict : 'uncertain'
  return { ...block('incomplete', evidence === 'uncertain' ? '仅有行匹配、历史版本或无法确证当前提交的证据'
    : '交付内容尚未完整落在当前目标提交'), evidence }
}

async function exactCommittedProof(repo: HistoryRepo, source: ArchiveSource, info: Inspection) {
  const names = info.report.files.map(file => file.path)
  const filesAt = async (left: string, right: string, paths: string[] = []) => (await historyGit(repo.root, [
    '--literal-pathspecs', 'diff', ...DIFF, '--name-only', '-z', left, right, '--', ...paths
  ])).stdout.split('\0').filter(Boolean)
  const actual = new Set(await filesAt(source.baseSha, source.sourceSha))
  if (names.length !== actual.size || new Set(names).size !== actual.size || names.some(name => !actual.has(name))) return false
  if (!names.length) return true
  if (names.join(' ').length < 8000) return (await filesAt(source.sourceSha, repo.headSha, names)).length === 0
  // Avoid command-line limits on large deliveries. A directory/file transition can affect an ancestor or descendant path.
  const changed = new Set(await filesAt(source.sourceSha, repo.headSha))
  const intersects = (file: string, paths: Set<string>): boolean => {
    for (let name = file; name; name = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '') {
      if (paths.has(name)) return true
    }
    return false
  }
  return !names.some(name => intersects(name, changed)) && ![...changed].some(name => intersects(name, actual))
}

async function evaluate(deps: HistoryDeps, repo: HistoryRepo, candidate: Candidate,
  inspect: InspectHistorySource, token?: string): Promise<HistoryRow | undefined> {
  const { dir, entries, tasks: hintedTasks } = candidate
  let branch = entries?.[0]?.branch || hintedTasks?.[0]?.worktree?.branch || ''
  let owner: Task | undefined
  let disk: WorktreeInfo | null = null
  let versionData: unknown
  const row = (evidence: HistoryEvidence, denied?: HistoryBlock): HistoryRow => ({
    item: {
      version: digest(['delivery-history-v1', repo.identity, repo.branch, repo.headSha, worktreePathKey(dir), branch,
        entries, disk, owner?.id, versionData, evidence, denied]),
      branch, path: dir, taskId: owner?.id, title: owner?.title, evidence,
      ...(denied ? { action: 'retain', ...denied } : {
        action: 'release', detail: evidence === 'empty' ? '工作树干净，基线后没有交付变更' : '工作树干净，交付已完整落在当前目标提交'
      })
    }
  })
  try {
    disk = historyMetadata(repo.root, dir)
    if (isHistoryPoolSlot(repo.root, dir, disk)) return
    branch ||= disk?.branch ?? ''
    const tasks = deps.store.list()
    owner = tasks.find(task => task.id === disk?.ownerTaskId) ?? hintedTasks?.[0]
    const tree = owner?.worktree
    const entry = entries?.[0]
    const leader = owner?.parentTaskId ? tasks.find(task => task.id === owner?.parentTaskId) : owner
    versionData = [tree, owner && [sourceTaskState(owner, branch), owner.gitOperation],
      leader && [sourceTaskState(leader, branch), leader.gitOperation]]
    if (!disk || !owner || !tree) return row('unknown', block('ownership', '无主工作树、侧车缺失或来源任务已不存在'))
    if (!entry || entries?.length !== 1 || entry.prunable || !OID.test(entry.sha) || !validWorktreeName(path.basename(dir))
      || !branch.startsWith('agentdeck/') || tree.branch !== branch || !treeMatches(repo, owner.id, dir, tree, disk)
      || !sameWorktreePath(owner.workdir, dir)) return row('unknown', block('ownership', '来源路径、分支、世代、租约或 Git 登记无法确认'))
    if (entry.locked || branch === repo.branch) return row('unknown', block('busy', '来源工作树已锁定或是当前目标工作树'))
    const prevTree = existingTreeBlock(tree, disk)
    if (prevTree) return row('unknown', prevTree)
    if (!leader) return row('unknown', block('ownership', '来源的领队任务已不存在'))
    const source = { root: repo.root, branch, sourceSha: entry.sha, baseSha: deliveryBase(tree), worktreePath: dir }
    const denied = checkAuthority(deps, tasks, owner, leader, tree, repo, entry.sha, token)
    if (denied) return row('unknown', denied)
    if (!targetStillMatches(repo)) return row('unknown', block('stale', '当前目标分支或提交无法确认，或者 Git 正在操作'))
    const state = stateOf(deps, repo, tasks, source, owner, leader, disk, token)
    versionData = state
    for (const task of owner.id === leader.id ? [owner] : [owner, leader]) {
      const proof = integrationSource(task.integration, branch).applied
      if (proof && (!OID.test(proof.targetSha) || !await isAncestor(repo, proof.targetSha))) {
        return row('uncertain', block('protected', '旧工作区证据对应的目标提交与当前目标历史不一致'))
      }
    }
    const inspection = await inspect(source, repo.headSha)
    const eligible = { owner, leader, source, state, inspection }
    if (readState(deps, repo, eligible, token) !== state) return row('unknown', block('stale', '盘点期间来源归属已变化'))
    versionData = [state, inspectionKey(inspection)]
    const blocked = inspectionBlock(source, inspection)
    if (blocked) return row(blocked.evidence, blocked)
    if (!await exactCommittedProof(repo, source, inspection)) {
      return row('uncertain', block('incomplete', '当前目标提交中的交付文件与来源版本不完全一致'))
    }
    if (readState(deps, repo, eligible, token) !== state) return row('unknown', block('stale', '核验期间来源归属已变化'))
    return { ...row(inspection.report.verdict === 'empty' ? 'empty' : 'landed'), eligible }
  } catch (error) {
    return row('unknown', block('unknown', message(error)))
  }
}

async function isAncestor(repo: HistoryRepo, sha: string) {
  if (sha === repo.headSha) return true
  try {
    const result = await historyGit(repo.root, ['merge-base', sha, repo.headSha])
    return result.stdout.trim() === sha
  } catch {
    return false
  }
}

function inspectionKey({ report, indexTreeSha, rawTreeSha, dirty, workspaceDigest }: Inspection) {
  return [report.baseSha, report.snapshotSha, report.includesUncommitted, report.verdict, report.workspaceApplied, report.decision,
    report.files.map(({ path, status, state }) => [path, status, state]), indexTreeSha, rawTreeSha, dirty, workspaceDigest]
}

async function scan(deps: HistoryDeps, repo: HistoryRepo, inspect: InspectHistorySource) {
  const found = await candidates(repo.root, deps.store.list())
  const rows = await mapLimited(found, candidate => evaluate(deps, repo, candidate, inspect))
  return rows.filter((row): row is HistoryRow => !!row)
}

export const previewHistory: PreviewHistory = async (deps, root, inspect) => {
  const repo = await readHistoryRepo(root)
  const rows = await scan(deps, repo, inspect)
  return { repoDir: root, headSha: repo.headSha, branch: repo.branch, items: rows.map(row => row.item) }
}

function versionList(versions: unknown): versions is string[] {
  if (!Array.isArray(versions) || versions.length < 1 || versions.length > 100) return false
  const unique = new Set<string>()
  for (const version of versions) {
    if (typeof version !== 'string' || !/^[0-9a-f]{64}$/.test(version) || unique.has(version)) return false
    unique.add(version)
  }
  return true
}

function leaseExpectation(task: Task) {
  return {
    status: task.status, runId: task.runId, workVersion: task.workVersion, workdir: task.workdir, attempt: task.attempt,
    executionOwner: task.executionOwner, phaseIndex: task.phaseIndex, startedAt: task.startedAt, endedAt: task.endedAt,
    deliveryTransferToTaskId: task.deliveryTransferToTaskId
  }
}

function forget<T>(values: Record<string, T> | undefined, key: string): Record<string, T> | undefined {
  if (!values || !Object.hasOwn(values, key)) return values
  const { [key]: _drop, ...rest } = values
  return Object.keys(rest).length ? rest : undefined
}

function settleIntegration(record: IntegrationInfo | undefined, branch: string, target: string): IntegrationInfo | undefined {
  if (!record) return
  const source = integrationSource(record, branch)
  if (!source.pending && !source.primary && !source.head && !source.applied) return record
  const remaining = record.pendingBranches?.filter(item => item !== branch)
  const next = { ...record, retryHeads: forget(record.retryHeads, branch), workspaceApplied: forget(record.workspaceApplied, branch) }
  if (source.pending) next.pendingBranches = remaining?.length ? remaining : undefined
  if (record.branch === branch) next.branch = remaining?.[0] ?? target
  if (!remaining?.length && next.branch === target && !Object.keys(next.retryHeads ?? {}).length
    && !Object.keys(next.workspaceApplied ?? {}).length && !next.heldBranches?.length) next.mode = 'merged_to_base'
  return next
}

function settlePending(deps: HistoryDeps, participants: Task[], entry: Eligible, repo: HistoryRepo, token: string) {
  const { branch } = entry.source
  deps.store.transaction(tx => {
    const current = participants.map(previous => {
      const task = tx.get(previous.id)
      if (!task || task.gitOperation?.token !== token
        || digest(sourceTaskState(task, branch)) !== digest(sourceTaskState(previous, branch))) {
        throw new Error('归档完成后待办已变化，保留原待办')
      }
      return task
    })
    for (const task of current) {
      const integration = settleIntegration(task.integration, branch, repo.branch)
      const review = task.id === entry.owner.id ? task.deliveryReview : undefined
      const sources = forget(review?.sources, branch)
      const reviewChanged = !!review && sources !== review.sources
      if (integration === task.integration && !reviewChanged) continue
      if (!tx.update(task.id, { ...(integration !== task.integration ? { integration } : {}),
        ...(reviewChanged ? { deliveryReview: { ...review, sources } } : {}) },
      { ...leaseExpectation(task), gitOperationToken: token })) throw new Error('无法保存本来源的待办更新')
    }
  })
}

const skipped = (version: string, issue: HistoryBlock): ItemResult => ({ version, status: 'skipped', ...issue })
const stale = (version: string, detail = '预览版本已失效，请重新预览'): ItemResult => skipped(version, block('stale', detail))

async function organizeOne(deps: HistoryDeps, repo: HistoryRepo, row: HistoryRow, inspect: InspectHistorySource): Promise<ItemResult> {
  const { item, eligible } = row
  const { version } = item
  if (!eligible) return skipped(version, block(item.reason ?? 'unknown', item.detail))
  const { owner, leader, source, state, inspection } = eligible
  const participants = owner.id === leader.id ? [owner] : [owner, leader]
  try {
    if (readState(deps, repo, eligible) !== state) return stale(version)
  } catch (error) {
    return stale(version, message(error))
  }
  const lease = deps.store.claimGitOperation(participants.map(task => ({ id: task.id, expected: leaseExpectation(task) })))
  if (!lease) return skipped(version, block('busy', '任务或领队操作租约已被占用'))
  const { token } = lease
  const active = () => participants.every(task => deps.store.get(task.id)?.gitOperation?.token === token)
  let publish = false
  try {
    const now = (await registrations(repo.root)).get(worktreePathKey(source.worktreePath!))
    const current = await evaluate(deps, repo, { dir: source.worktreePath!, entries: now }, inspect, token)
    if (current?.item.version !== version || !current.eligible) return stale(version, current?.item.detail)

    let blocked: string | undefined
    let sessionsReleased = false
    let archiveVerified = false
    const guard = (pinned?: DeliveryArchive) => {
      try {
        // The removal path calls the same guard once more to record its completed deletion.
        // All pre-mutation calls independently require the live Git registration and directory.
        if (pinned && archiveVerified && !fs.lstatSync(source.worktreePath!, { throwIfNoEntry: false })) return null
        if (readState(deps, repo, eligible, token, true, pinned) === state) return null
        throw new Error('来源现场或任务权属已变化')
      } catch (error) {
        blocked = message(error)
        return blocked
      }
    }
    publish = true
    const result = await releaseDeliveryTree({
      store: deps.store, owner, leaderId: leader.id, token, active,
      host: {
        hasPendingRetry: id => deps.runner.hasPendingRetry(id),
        releaseWorktreeSessions: async dir => {
          sessionsReleased = await deps.runner.releaseWorktreeSessions(dir)
          return sessionsReleased
        }
      }
    }, source.sourceSha, undefined, {
      guard,
      verify: async archive => {
        if (archive.indexTreeSha !== inspection.indexTreeSha
          || (inspection.rawTreeSha !== undefined && archive.rawTreeSha !== inspection.rawTreeSha) || archive.dirty) {
          blocked = '已归档的索引或磁盘与预览版本不一致'
          throw new Error(blocked)
        }
        try {
          const refreshed = await inspect(source, repo.headSha)
          if (digest(inspectionKey(refreshed)) !== digest(inspectionKey(inspection))) {
            throw new Error('来源内容、索引或目标工作区已变化')
          }
        } catch (error) {
          blocked = message(error)
          throw new Error(blocked)
        }
        const issue = guard(archive)
        if (issue) throw new Error(issue)
        archiveVerified = true
      }
    })
    if (blocked) return stale(version, blocked)
    if (result.code) return skipped(version, block('stale', result.reason || '底层工作树核验未通过'))
    if (!result.ok || result.residue?.length || (result.status !== 'pooled' && result.status !== 'removed')) {
      return { version, status: 'failed', reason: sessionsReleased && !archiveVerified ? 'archive' : 'cleanup',
        detail: result.residue?.join('、') || result.reason || '工作树释放未完成' }
    }
    if (!targetStillMatches(repo)) {
      return { version, status: 'failed', reason: 'stale', detail: '工作树已归档释放，目标在释放时变化，保留待办' }
    }
    settlePending(deps, participants, eligible, repo, token)
    return { version, status: result.status, detail: result.status === 'pooled'
      ? '交付已归档，工作树已归池' : '交付已归档，工作树目录已移除' }
  } finally {
    deps.store.releaseGitOperation(lease)
    if (publish) for (const task of participants) deps.runner.pushTask(task.id)
  }
}

export const organizeHistory: OrganizeHistory = async (deps, root, input, inspect) => {
  if (input?.confirmed !== true || !versionList(input.versions)
    || typeof input.expectedHeadSha !== 'string' || !OID.test(input.expectedHeadSha)
    || typeof input.expectedBranch !== 'string' || !input.expectedBranch.trim()) {
    return { ok: false, code: 'bad-request', error: '请确认整理，并提供 1 至 100 个无重复的预览版本及目标提交' }
  }
  const versions = [...input.versions]
  const results: ItemResult[] = []
  try {
    const repo = await readHistoryRepo(root)
    if (repo.branch !== input.expectedBranch || repo.headSha !== input.expectedHeadSha || !targetStillMatches(repo)) {
      return { ok: true, data: { results: versions.map(version => stale(version, '当前目标分支或提交已变化')) } }
    }
    const rows = new Map((await scan(deps, repo, inspect)).map(row => [row.item.version, row]))
    for (const version of versions) {
      const row = rows.get(version)
      if (!row) { results.push(stale(version)); continue }
      try {
        if (!targetStillMatches(repo)) results.push(stale(version, '当前目标分支或提交已变化'))
        else results.push(await organizeOne(deps, repo, row, inspect))
      } catch (error) {
        results.push({ version, status: 'failed', reason: 'cleanup', detail: message(error) })
      }
    }
    return { ok: true, data: { results } }
  } catch (error) {
    return { ok: false, code: 'git-failed', error: message(error) }
  }
}
