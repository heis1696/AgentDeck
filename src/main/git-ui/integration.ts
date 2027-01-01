import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  parsePorcelainV2Z,
  sanitizeGitOutput,
  type GitApplyDeliveryInput,
  type GitDeliveryReport,
  type GitDismissIntegrationData,
  type GitDismissIntegrationInput,
  type GitIntegrationWorktreeItem,
  type GitIntegrationsData,
  type GitMergeIntegrationData,
  type GitMergeIntegrationInput,
  type GitUiErrorCode,
  type GitUiResult,
  type ParsedPorcelainV2
} from '../../shared/git-ui'
import { sharedPathKey } from '../../shared/path-key'
import type { readPorcelain } from './status'
import type { IntegrationInfo, Task, WorkspaceDelivery } from '../../shared/types'
import {
  acquireWorktreeDeleteLock,
  isBranchCheckedOut,
  inspectWorktrees,
  isIntegrationBranch,
  listWorktreeMetadata,
  matchesWorkspaceDelivery,
  reclaimWorktree,
  WORKTREE_POOL_OWNER,
  worktreeInPool,
  worktreeOwnerTaskId,
  worktreePathKey
} from '../git'
import type { TaskMergeToBaseOptions } from '../auto-merge'
import type { IssueStore } from '../issue-store'
import type { TaskRunner } from '../runner'
import type { TaskStore } from '../store'
import { deliverySnapshot, deliveryStatus, inspectDeliveryDetailed, type Evidence, type InspectDeliveryInput } from './delivery'
import { MANUAL_DELIVERY_REASON } from '../delivery-handoff'
import { runGitStream } from './exec'
import {
  busy,
  commonDirKey,
  filterRepoTasks,
  gitRead,
  hasRepoConflict,
  inspectLeaderDelivery,
  isActiveTask,
  isDirty,
  isTaskRejected,
  managedBranch,
  mapLimited,
  measureWorkspaceDigest,
  OID_PATTERN,
  parseBranches,
  pendingSources,
  ReadError,
  resolveValidDecision,
  resolveDeliverySource,
  sourceVersion,
  sources,
  taskRecency,
  taskReferencesBranch,
  verifyArchivedSource,
  verifyLiveSnapshot,
  type History,
  type Source
} from './leader-delivery'
import { simulateMergeTree } from './merge-preview'
import type { GitOutput } from './output'

export { inspectLeaderDelivery }

type Preflight = Pick<GitIntegrationWorktreeItem, 'preflight' | 'preflightReason' | 'preflightConflicts' | 'mergeBaseSha'>
const PREFLIGHT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const PREFLIGHT_TIMEOUT_MS = 5000
const PREFLIGHT_MAX_BYTES = 1024 * 1024
const SQUASH_MAX_BYTES = 2 * 1024 * 1024
const SQUASH_MAX_COMMITS = 50
const CHERRY_LINE_PATTERN = /^([-+]) ([0-9a-f]{40}|[0-9a-f]{64})$/i
const PATCH_ID_LINE_PATTERN = /^([0-9a-f]{40}|[0-9a-f]{64}) /i

async function hasNoMergesInRange(root: string, target: string, source: string): Promise<boolean> {
  const merges = await runGitStream(root, ['rev-list', '--merges', '--count', `${target}..${source}`], {
    timeoutMs: PREFLIGHT_TIMEOUT_MS,
    maxBytes: PREFLIGHT_MAX_BYTES
  })
  return merges.ok && !merges.truncated && merges.stdout.trim() === '0'
}

async function checkCherryEquivalent(root: string, target: string, source: string): Promise<boolean> {
  if (!PREFLIGHT_OID.test(target) || !PREFLIGHT_OID.test(source)) return false
  const cherry = await runGitStream(root, ['cherry', target, source], {
    timeoutMs: PREFLIGHT_TIMEOUT_MS,
    maxBytes: PREFLIGHT_MAX_BYTES
  })
  if (!cherry.ok || cherry.truncated) return false
  const rawLines = cherry.stdout.split(/\r?\n/)
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop()
  if (!rawLines.length) return false
  let minusCount = 0
  let plusCount = 0
  for (const line of rawLines) {
    const match = CHERRY_LINE_PATTERN.exec(line)
    if (!match) return false
    if (match[1] === '-') minusCount++
    else plusCount++
  }
  if (minusCount < 1 || plusCount !== 0) return false
  return hasNoMergesInRange(root, target, source)
}

async function checkSquashEquivalent(root: string, target: string, source: string, mergeBaseSha: string): Promise<boolean> {
  try {
    if (!(await hasNoMergesInRange(root, target, source))) return false
    const diffOpts = { timeoutMs: PREFLIGHT_TIMEOUT_MS, maxBytes: SQUASH_MAX_BYTES, captureBuffer: true }
    const [sourceDiff, targetLog] = await Promise.all([
      runGitStream(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', mergeBaseSha, source], diffOpts),
      runGitStream(
        root,
        ['log', '--no-merges', `--max-count=${SQUASH_MAX_COMMITS}`, '-p', '--no-ext-diff', '--no-textconv', '--no-color', '--format=commit %H', `${mergeBaseSha}..${target}`],
        diffOpts
      )
    ])
    if (!sourceDiff.ok || sourceDiff.truncated || !sourceDiff.stdoutBuffer?.length) return false
    if (!targetLog.ok || targetLog.truncated || !targetLog.stdoutBuffer?.length) return false
    const patchOpts = { timeoutMs: PREFLIGHT_TIMEOUT_MS, maxBytes: SQUASH_MAX_BYTES }
    const [sourcePatch, targetPatches] = await Promise.all([
      runGitStream(root, ['patch-id', '--stable'], { ...patchOpts, input: sourceDiff.stdoutBuffer }),
      runGitStream(root, ['patch-id', '--stable'], { ...patchOpts, input: targetLog.stdoutBuffer })
    ])
    if (!sourcePatch.ok || sourcePatch.truncated || !targetPatches.ok || targetPatches.truncated) return false
    const sourceMatch = PATCH_ID_LINE_PATTERN.exec(sourcePatch.stdout.trim())
    if (!sourceMatch) return false
    const sourcePatchId = sourceMatch[1].toLowerCase()
    for (const line of targetPatches.stdout.split(/\r?\n/)) {
      const match = PATCH_ID_LINE_PATTERN.exec(line.trim())
      if (match && match[1].toLowerCase() === sourcePatchId) return true
    }
    return false
  } catch {
    return false
  }
}

/** Runs merge-tree in a disposable object store, with no repository or user merge drivers. */
export async function inspectIntegrationHistory(root: string, target: string, source: string): Promise<Preflight> {
  const unknown: Preflight = { preflight: 'unknown', preflightReason: '无法可靠预检该合并' }
  if (!PREFLIGHT_OID.test(target) || !PREFLIGHT_OID.test(source)) return unknown
  const options = { timeoutMs: PREFLIGHT_TIMEOUT_MS, maxBytes: PREFLIGHT_MAX_BYTES }
  const base = await runGitStream(root, ['merge-base', '--all', target, source], options)
  const bases = base.ok && !base.truncated ? base.stdout.trim().split(/\s+/) : []
  if (bases.length !== 1 || !PREFLIGHT_OID.test(bases[0])) return unknown
  const mergeBaseSha = bases[0].toLowerCase()
  const ancestor = await runGitStream(root, ['merge-base', '--is-ancestor', source, target], options)
  if (ancestor.ok) return { preflight: 'merged', mergeBaseSha }
  if (ancestor.code !== 1 || ancestor.truncated) return { ...unknown, mergeBaseSha }
  if (await checkCherryEquivalent(root, target, source)) {
    return { preflight: 'equivalent', mergeBaseSha, preflightReason: '所有独有提交均已通过等价补丁同步到目标分支' }
  }
  const trees = await Promise.all([target, source].map(ref => runGitStream(root, ['rev-parse', `${ref}^{tree}`], options)))
  if (trees.some(result => !result.ok || result.truncated || !PREFLIGHT_OID.test(result.stdout.trim()))) return { ...unknown, mergeBaseSha }
  if (trees[0].stdout.trim() === trees[1].stdout.trim()) return { preflight: 'identical', mergeBaseSha, preflightReason: '源与目标树相同，但提交历史尚未合入' }
  const simulation = await simulateMergeTree(args => runGitStream(root, args, options), target, source, mergeBaseSha)
  if (simulation.outcome === 'unknown') {
    return { ...unknown, mergeBaseSha, ...(simulation.reason ? { preflightReason: simulation.reason } : {}) }
  }
  if (simulation.outcome === 'clean') {
    return simulation.treeSha === trees[0].stdout.trim()
      ? { preflight: 'identical', mergeBaseSha, preflightReason: '模拟合并结果与目标树相同，但提交历史尚未合入' }
      : { preflight: 'clean', mergeBaseSha }
  }
  if (await checkSquashEquivalent(root, target, source, mergeBaseSha)) {
    return { preflight: 'equivalent', mergeBaseSha, preflightReason: '分支累计变更已通过等价提交同步到目标分支' }
  }
  return { preflight: 'conflict', mergeBaseSha, preflightConflicts: simulation.conflictFiles }
}

export interface IntegrationDeps {
  store: Pick<TaskStore, 'list' | 'get'> & Partial<Pick<TaskStore, 'update' | 'claimGitOperation' | 'releaseGitOperation' | 'transaction'>>
  issueStore: Pick<IssueStore, 'get'>
  runner: Pick<TaskRunner, 'mergeTaskToBase'> & Partial<Pick<TaskRunner, 'pushTask' | 'releaseWorktreeSessions'>>
  output: GitOutput
}

const READ_LIMIT = 32 * 1024 * 1024

async function hasMergeHead(_deps: IntegrationDeps, repoDir: string): Promise<boolean> {
  const result = await runGitStream(repoDir, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], {
    repoDir, maxBytes: READ_LIMIT
  })
  if (result.truncated || (!result.ok && result.code !== 1)) {
    const detail = result.truncated ? 'Git 输出超出安全限制' : result.stderr.trim() || '无法检查合并状态'
    throw new ReadError(sanitizeGitOutput(detail), /timed?\s*out|timeout/i.test(detail) ? 'timeout' : 'git-failed', result.outputId)
  }
  return result.ok && !!result.stdout.trim()
}

function taskDetails(deps: IntegrationDeps, task: Task | undefined, taskId: string): Pick<GitIntegrationWorktreeItem, 'taskId' | 'issueId' | 'issueIdentifier' | 'taskTitle' | 'taskStatus'> {
  const issue = task?.issueId ? deps.issueStore.get(task.issueId) : undefined
  return {
    taskId,
    ...(task?.issueId ? { issueId: task.issueId } : {}),
    ...(issue?.identifier ? { issueIdentifier: issue.identifier } : {}),
    taskTitle: task?.title || taskId,
    taskStatus: task?.status || 'unknown'
  }
}

/** 找出实际完成改动的子任务和发起它的顶层任务，让同一任务的多份交付能区分开 */
function deliveryOrigin(tasks: ReadonlyMap<string, Task>, source: Pick<Source, 'branch' | 'taskId' | 'owner' | 'related'>): Pick<GitIntegrationWorktreeItem, 'worker' | 'rootTask'> {
  const workers = source.related.filter(task => task.parentTaskId && (task.id === source.owner || (source.branch && task.worktree?.branch === source.branch)))
    .sort((a, b) => Number(b.status === 'done') - Number(a.status === 'done') || taskRecency(b) - taskRecency(a))
  const worker = workers[0]
  // 子单分支名是「顶层任务 ID + _c序号」，任务记录已删时仍能认出来源
  let root = tasks.get(worker?.id ?? source.taskId) ?? tasks.get(source.taskId.replace(/_c\d+$/, ''))
  for (let depth = 0; root?.parentTaskId && depth < 8; depth++) {
    const parent = tasks.get(root.parentTaskId)
    if (!parent) break
    root = parent
  }
  return {
    ...(worker ? { worker: { taskId: worker.id, title: worker.title, status: worker.status, ...(worker.endedAt ? { endedAt: worker.endedAt } : {}) } } : {}),
    ...(root && root.id !== source.taskId ? { rootTask: { taskId: root.id, title: root.title } } : {})
  }
}

type SummaryProbe = ReturnType<typeof readPorcelain>

export async function deliverySourceForApply(deps: IntegrationDeps, root: string, input: GitApplyDeliveryInput):
  Promise<GitUiResult<{
    inspection: InspectDeliveryInput
    locked: (token?: string) => boolean
    relatedTaskIds: string[]
    deliveryTaskIds: string[]
    archiveCurrent?: () => boolean
    revalidateArchive?: () => Promise<boolean>
  }>> {
  const initial = deps.store.list()
  const { items, commonKey } = await sources(root, initial)
  const matches = items.filter(s => (s.taskId === input.taskId || s.related.some(t => t.id === input.taskId))
    && (input.branch === undefined || s.branch === input.branch)
    && (!input.worktreePath || (s.worktreePath && worktreePathKey(s.worktreePath) === worktreePathKey(input.worktreePath))))
  if (matches.length !== 1) return { ok: false, code: 'stale-ref', error: '交付来源已变化，请刷新后重试' }
  const source = matches[0]
  const locked = (token?: string) => {
    const tasks = deps.store.list()
    const requested = tasks.find(t => t.id === input.taskId)
    if (requested?.deliveryTransferToTaskId) return true
    if (source.related.some(r => {
      const current = tasks.find(t => t.id === r.id)
      const handoff = current?.deliveryHandoff
      const manual = handoff?.state === 'quarantined' && handoff.reason === MANUAL_DELIVERY_REASON
      const owner = handoff && tasks.find(t => t.id === handoff.ownerTaskId)
      return !!handoff && ((!manual && handoff.state !== 'approved') || handoff.childRunId !== current?.runId
        || handoff.ownerTaskId !== r.deliveryHandoff?.ownerTaskId || !owner
        || busy(owner) && !(token && owner.gitOperation?.token === token && !isActiveTask(owner)))
    })) return true
    return tasks.some(t => busy(t) && !(token && t.gitOperation?.token === token && !isActiveTask(t)) && (t.id === input.taskId || source.related.some(r => r.id === t.id)
      || (!!source.worktreePath && t.worktree?.path && worktreePathKey(t.worktree.path) === worktreePathKey(source.worktreePath))
      || (t.worktree?.repoDir && worktreePathKey(t.worktree.repoDir) === worktreePathKey(root) && taskReferencesBranch(t, source.branch))))
  }
  if (locked()) return { ok: false, code: 'locked-by-task', error: '来源任务正在运行或执行 Git 操作' }
  const targetSha = (await gitRead(root, root, ['rev-parse', '--verify', 'HEAD'])).trim()
  let inspection: InspectDeliveryInput
  try {
    inspection = (await resolveDeliverySource(root, commonKey, source, targetSha, true)).inspection
  } catch (error) {
    return { ok: false, code: 'stale-ref', error: sanitizeGitOutput(String(error)) }
  }
  const version = source.recovery ? sourceVersion(source, initial) : undefined
  const archiveCurrent = () => sourceVersion(source, deps.store.list()) === version
  if (source.recovery && !archiveCurrent()) return { ok: false, code: 'stale-ref', error: '归档来源任务版本已变化，请刷新后重试' }
  const revalidateArchive = async () => {
    if (!archiveCurrent()) return false
    const latest = (await sources(root, deps.store.list())).items.filter(s => s.branch === source.branch)
    if (latest.length !== 1 || !latest[0].recovery || latest[0].owner !== source.owner) return false
    const current = (await resolveDeliverySource(root, commonKey, latest[0], targetSha, true)).inspection
    return archiveCurrent() && current.sourceSha === inspection.sourceSha
      && current.baseSha === inspection.baseSha && current.archivedSnapshotSha === inspection.archivedSnapshotSha
  }
  const relatedTaskIds = [...new Set([input.taskId, ...source.related.map(t => t.id),
    ...source.related.flatMap(t => t.deliveryHandoff ? [t.deliveryHandoff.ownerTaskId] : [])])]
  const deliveryTaskIds = source.related.filter(t => t.deliveryHandoff).map(t => t.id)
  return { ok: true, data: { locked, relatedTaskIds, deliveryTaskIds, inspection,
    ...(source.recovery ? { archiveCurrent, revalidateArchive } : {}) } }
}

async function listDeliveries(root: string, tasks: readonly Task[], targetSha: string, summary: boolean,
  current: string, candidates?: ReadonlySet<string>, collectLiveProofs = false) {
  const { items: all, commonKey } = await sources(root, tasks)
  const items = candidates ? all.filter(item => candidates.has(item.branch)) : all
  const tasksById = new Map(tasks.map(task => [task.id, task]))
  const hasCandidateDecision = items.some(item => !!item.task?.integration?.workspaceApplied?.[item.branch]?.decision)
  // 已合入的分支可以一次证明 source 就是 merge-base。无单独基线、无工作树时也就没有交付差异。
  const mergedTips = new Set<string>()
  let resolvedGitDir = ''
  let repoConflictKnown: string | null | undefined
  if (items.length && OID_PATTERN.test(targetSha)) {
    const merged = await gitRead(root, root, ['--no-replace-objects', 'for-each-ref', `--merged=${targetSha}`,
      '--format=%(objectname)', 'refs/heads/agentdeck/'])
    for (const line of merged.trim().split(/\r?\n/)) if (OID_PATTERN.test(line)) mergedTips.add(line)
  }
  if (hasCandidateDecision) {
    try {
      resolvedGitDir = (await gitRead(root, root, ['rev-parse', '--path-format=absolute', '--absolute-git-dir'])).trim()
      repoConflictKnown = (await hasRepoConflict(root, resolvedGitDir)) ?? null
    } catch {
      repoConflictKnown = 'conflict'
    }
  }
  return mapLimited(items, async source => {
    const version = sourceVersion(source, tasks)
    let status: ParsedPorcelainV2 | undefined
    let history: History | undefined
    let delivery: GitDeliveryReport
    let rows: Evidence[] = []
    let liveProof = false
    try {
      if (source.related.some(isActiveTask)) throw new Error('任务仍在运行，暂不核对')
      const { sourceSha, worktreePath, branch } = source
      const useCommonBase = isIntegrationBranch(branch) || !source.related.some(t => t.worktree?.branch === branch)
      if (!source.recovery && !worktreePath && useCommonBase && mergedTips.has(sourceSha)) {
        history = { aheadCount: 0, baseSha: sourceSha, mergeBaseSha: sourceSha }
        delivery = { verdict: 'empty', baseSha: sourceSha, snapshotSha: sourceSha, includesUncommitted: false, files: [] }
      } else {
        const resolved = await resolveDeliverySource(root, commonKey, source, targetSha)
        status = resolved.status
        history = resolved.history
        const detailed = await inspectDeliveryDetailed({ ...resolved.inspection, summary }, status)
        delivery = detailed.report
        rows = detailed.rows
        if (candidates && source.recovery && (delivery.workspaceApplied || delivery.verdict === 'landed' || delivery.verdict === 'empty')) {
          await verifyArchivedSource(root, commonKey, source)
        }
        if (delivery.workspaceApplied && (collectLiveProofs && worktreePath || candidates && source.recovery)) {
          if (worktreePath) await verifyLiveSnapshot(root, commonKey, source, delivery.snapshotSha)
          const { plans, tracked, unsafe } = detailed
          const measured = await measureWorkspaceDigest(root, rows, { plans, tracked, unsafe })
          if (await measureWorkspaceDigest(root, rows) !== measured) throw new Error('核对期间工作区交付内容已变化')
          liveProof = !!worktreePath
        }
      }
      if (source.worktreePath && (worktreeInPool(root, source.worktreePath) || await worktreeOwnerTaskId(source.worktreePath) !== source.owner)) {
        throw new Error('工作树归属已变化，请刷新后重试')
      }
    } catch (error) {
      delivery = { baseSha: history?.baseSha ?? '', snapshotSha: source.recovery ? '' : source.sourceSha, includesUncommitted: false,
        files: [], verdict: 'unknown', reason: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
    }
    const merged = history?.aheadCount === 0 && !delivery.includesUncommitted
    const proven = delivery.verdict === 'landed' || delivery.verdict === 'empty'
    const archiveReason = source.dismissed ? 'dismissed' : proven ? merged ? 'merged' : 'equivalent' : undefined
    const disqualified = source.dismissed || !current || source.related.some(task => {
      const record = task.integration
      const expected = record?.retryHeads?.[source.branch]
      return busy(task) || task.deliveryIntegrationNeedsReview || task.deliveryTransferToTaskId
        || task.deliveryHandoff || record?.heldBranches?.some(h => h.branch === source.branch)
        || (task.worktree?.branch === source.branch && (task.status !== 'done' || isTaskRejected(task)))
        || (record?.pendingBranches?.includes(source.branch) && record.targetBranch !== current)
        || (expected && expected !== source.sourceSha)
    })
    // 摘要和详情都只使用本次实测的证据。旧记录不能遮住已撤销的交付或另一个目标分支。
    if (delivery.workspaceApplied && disqualified) delete delivery.workspaceApplied
    if (!disqualified && !proven && delivery.verdict !== 'unknown'
      && source.task?.integration?.workspaceApplied?.[source.branch]?.decision) {
      const validDecision = await resolveValidDecision({
        root, gitDir: resolvedGitDir, current, tasksById, source, delivery, rows, repoConflictKnown
      })
      if (validDecision) {
        delivery.workspaceApplied = true
        delivery.decision = validDecision
      }
    }
    const needsMerge = !source.dismissed && !delivery.workspaceApplied
      && (delivery.verdict === 'partial' || delivery.verdict === 'pending'
        || (delivery.verdict === 'unknown' && !!source.hasRecoveryRecord && source.related.some(task => pendingSources(task).includes(source.branch))))
    return { source, status, history, delivery, archiveReason, needsMerge, version, liveProof } as const
  })
}

export async function countPendingIntegrations(root: string, _common: string, tasks: readonly Task[]): Promise<number | undefined> {
  try {
    const target = await runGitStream(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { maxBytes: 1024 })
    if (target.truncated || (!target.ok && target.code !== 1)) return undefined
    if (!target.ok) return 0
    const branch = await runGitStream(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { maxBytes: 4096 })
    return (await listDeliveries(root, tasks, target.stdout.trim(), true, branch.ok ? branch.stdout.trim() : '')).filter(row => row.needsMerge).length
  } catch { return undefined }
}

export async function getIntegrations(deps: IntegrationDeps, repoDir: string, mode?: 'summary', summary?: SummaryProbe | (() => SummaryProbe)): Promise<GitUiResult<GitIntegrationsData>> {
  if (summary && typeof summary !== 'function') void summary.catch(() => undefined)
  if (typeof repoDir !== 'string' || !repoDir.trim()) return { ok: false, code: 'bad-request', error: '仓库目录不能为空' }
  try {
    const tasks = deps.store.list()
    const root = path.resolve(repoDir)
    const brief = mode === 'summary'
    const pending = brief ? (typeof summary === 'function' ? summary() : summary) : undefined
    const [statusText, merging] = await Promise.all([
      gitRead(root, root, ['status', '--porcelain=v2', '--branch', '-z', brief ? '--untracked-files=normal' : '--untracked-files=all'], pending),
      hasMergeHead(deps, root)
    ])
    const main = parsePorcelainV2Z(statusText, Number.MAX_SAFE_INTEGER)
    if (!main.branch && !main.detached) throw new ReadError('无法读取当前分支状态', 'git-failed')
    const targetSha = main.headSha.toLowerCase()
    const rows = await listDeliveries(root, tasks, targetSha, brief, main.branch || '')
    const matches = new Map<string, Promise<boolean>>()
    const tasksById = new Map(tasks.map(task => [task.id, task]))
    const items = await mapLimited(rows, async ({ source, status, history, delivery, archiveReason, needsMerge }): Promise<GitIntegrationWorktreeItem> => {
      const { task, taskId, branch, sourceSha, worktreePath } = source
      const scope = task?.issueId || taskId
      if (needsMerge && !source.recovery && source.pending && main.branch && isDirty(main) && !merging && !main.staged.length && !main.conflictFiles.length && !matches.has(scope)) {
        matches.set(scope, matchesWorkspaceDelivery(root, main.branch, targetSha, scope).catch(() => false))
      }
      const conflicts = delivery.files.filter(f => f.merge === 'conflict').map(f => f.path)
      const preflight: Preflight = brief || archiveReason === 'dismissed' ? {} : {
        mergeBaseSha: history?.mergeBaseSha,
        preflight: archiveReason ?? (delivery.verdict === 'unknown' || delivery.files.some(f => f.merge === 'unknown')
          ? 'unknown' : conflicts.length ? 'conflict' : 'clean'),
        ...(conflicts.length ? { preflightConflicts: conflicts } : {}),
        ...(delivery.reason ? { preflightReason: delivery.reason } : {})
      }
      return {
        kind: !worktreePath || isIntegrationBranch(branch) ? 'integration' : 'worktree',
        ...taskDetails(deps, task, taskId), ...deliveryOrigin(tasksById, source), branch, sourceSha, targetSha, targetBranch: main.branch,
        aheadCount: history?.aheadCount ?? 0, delivery, ...preflight,
        changedFiles: delivery.files.map(({ path, status }) => ({ path, status })),
        ...(worktreePath ? { worktreePath, worktreeDirty: !!status && (isDirty(status) || !!status.conflictFiles.length) } : {}),
        ...(status?.conflictFiles.length ? { conflictFiles: status.conflictFiles } : {}),
        ...(task?.integration?.mode ? { mode: task.integration.mode } : {}),
        ...(task?.integration?.note ? { note: task.integration.note } : {}),
        ...(!source.recovery && await matches.get(scope) ? { matchesDelivery: true } : {}),
        needsMerge, archived: !!archiveReason, ...(archiveReason ? { archiveReason } : {}), readOnly: true
      }
    })
    items.sort((a, b) => Number(a.archived) - Number(b.archived) || Number(b.needsMerge) - Number(a.needsMerge)
      || a.taskId.localeCompare(b.taskId) || a.branch.localeCompare(b.branch))
    return { ok: true, data: {
      repoDir: root, currentBranch: main.branch, currentHeadSha: targetSha, mainDirty: merging || isDirty(main),
      ...(brief ? { summaryOnly: true } : {}), items: items.filter(item => !item.worktreePath || !worktreeInPool(root, item.worktreePath))
    } }
  } catch (error) {
    if (error instanceof ReadError) return { ok: false, code: error.code, error: error.message, outputId: error.outputId }
    return { ok: false, code: 'git-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
  }
}

/** 按内容核对本仓库的待合入记录。带恢复记录的来源须核验凭据，历史缺分支沿用旧约定。
 *  已在工作区、尚未提交的来源改写 workspaceApplied 落地证据并排除出待重试清单，原始 pendingBranches 保留；
 *  手工撤销（或换分支、来源换代、结论不确定）后剔除证据恢复待办，撤销的来源同时剔除 retryHeads，不立即自动重放。
 *  返回本轮不能自动重试的来源，包括疑似已合入及需要快照的来源。本函数由调用方持仓库写锁。 */
export async function reconcileIntegrationRecords(
  deps: { store: Pick<TaskStore, 'list' | 'get' | 'updateIf'>; pushTask?: (taskId: string) => void },
  root: string,
  taskIds: readonly string[],
  /** 仅收集本次实测候选。回收前须再与成功落盘的任务版本比对。 */
  onVerified?: (leader: Task, branch: string, proof: WorkspaceDelivery) => void
): Promise<Set<string>> {
  const readRefs = () => Promise.all([
    gitRead(root, root, ['for-each-ref', '--format=%(refname:strip=2)%00%(objectname)', 'refs/heads/agentdeck/']),
    gitRead(root, root, ['rev-parse', '--verify', 'HEAD']),
    runGitStream(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { maxBytes: 4096 })
  ])
  const [refs, head, target] = await readRefs()
  const existing = parseBranches(refs)
  const current = target.ok ? target.stdout.trim() : ''
  const headSha = head.trim().toLowerCase()
  const initial = new Map(taskIds.map(id => [id, deps.store.get(id)]))
  const candidates = new Set([...initial.values()].flatMap(r =>
    [...(r?.integration?.pendingBranches ?? []), ...(r?.integration?.heldBranches ?? []).map(h => h.branch)]))
  const initialTasks = deps.store.list()
  const rows = new Map((await listDeliveries(root, initialTasks, headSha, true, current, candidates, !!onVerified))
    .map(row => [row.source.branch, row]))
  // 仓库锁只互斥平台内部操作。预演期间外部 Git 仍可能切分支或推进来源。
  const [latestRefs, latestHead, latestTarget] = await readRefs()
  if (head !== latestHead || !target.ok || !latestTarget.ok || target.stdout !== latestTarget.stdout) return candidates
  const latest = parseBranches(latestRefs)
  if ([...candidates].some(branch => existing.get(branch) !== latest.get(branch))) return candidates
  const currentTasks = deps.store.list()
  const changed = new Set([...candidates].filter(branch => {
    const row = rows.get(branch)
    return row ? sourceVersion(row.source, currentTasks) !== row.version
      : sourceVersion({ branch }, currentTasks) !== sourceVersion({ branch }, initialTasks)
  }))
  const blocksTipRetry = (row: ReturnType<typeof rows.get>) => !!row?.source.hasRecoveryRecord
    && (row.delivery.verdict === 'unknown' || row.source.recovery?.cleanup?.archive?.dirty === true)
  const uncertain = new Set([...changed, ...[...rows].filter(([, row]) => blocksTipRetry(row)
    || row.delivery.verdict === 'likely-landed' || row.delivery.verdict === 'unknown' || row.delivery.workspaceApplied).map(([branch]) => branch)])
  for (const id of taskIds) {
    const task = deps.store.get(id)
    const record = task?.integration
    const start = initial.get(id)
    if (!task || !record || !start || busy(task) || task.deliveryTransferToTaskId || task.deliveryIntegrationNeedsReview
      || record.mode === 'dismissed' || task.status !== start.status || task.runId !== start.runId
      || task.workVersion !== start.workVersion || JSON.stringify(record) !== JSON.stringify(start.integration)) {
      for (const branch of record?.pendingBranches ?? []) uncertain.add(branch)
      continue
    }
    const settled = (branch: string) => {
      const row = rows.get(branch)
      if (changed.has(branch)) return false
      if (!existing.has(branch)) return !row?.source.recovery
      if (!row || (record.retryHeads?.[branch] && record.retryHeads[branch] !== row.source.sourceSha)) return false
      return row.source.dismissed || (!!current && current === record.targetBranch
        && (row.delivery.verdict === 'landed' || row.delivery.verdict === 'empty'))
    }
    const pending = record.pendingBranches ?? []
    const held = record.heldBranches ?? []
    const nextPending = pending.filter(branch => !settled(branch))
    const nextHeld = held.filter(item => !settled(item.branch))
    // 逐来源复核工作区落地证据：与 needsMerge/统计同一判断（目标同分支、源版本有效）
    const sameTarget = !!record.targetBranch && !!current && current === record.targetBranch
    const nextProofs: Record<string, WorkspaceDelivery> = {}
    const undone = new Set<string>()
    const verified: [string, WorkspaceDelivery][] = []
    for (const branch of nextPending) {
      const proof = record.workspaceApplied?.[branch]
      const row = rows.get(branch)
      if (changed.has(branch)) {
        if (proof) nextProofs[branch] = proof
        continue
      }
      const verdict = row?.delivery.verdict
      const sourceSha = row?.source.sourceSha ?? ''
      const reportApplied = !!row && !row.source.dismissed && row.delivery.workspaceApplied === true
        && existing.get(branch) === sourceSha && verdict !== 'unknown'
      const versionOk = OID_PATTERN.test(sourceSha)
        && (!record.retryHeads?.[branch] || record.retryHeads?.[branch] === sourceSha)
      const snapshotOk = !!row && OID_PATTERN.test(row.delivery.snapshotSha) && OID_PATTERN.test(row.delivery.baseSha)
      if (row && reportApplied && sameTarget
        && !held.some(item => item.branch === branch) && versionOk && snapshotOk) {
        const fresh: WorkspaceDelivery = {
          sourceSha, snapshotSha: row.delivery.snapshotSha, baseSha: row.delivery.baseSha,
          targetBranch: record.targetBranch!, targetSha: headSha,
          ...(row.delivery.decision ? { decision: row.delivery.decision } : {})
        }
        nextProofs[branch] = fresh
        if (row.liveProof && !fresh.decision
          && !row.source.related.some(related => related.integration?.workspaceApplied?.[branch]?.decision)) {
          verified.push([branch, fresh])
        }
      } else if (proof) {
        // 同一目标和来源的证据失效时，保守撤销重试资格，避免覆盖用户的还原。
        if (!!row && !row.source.dismissed && sameTarget
          && versionOk && proof.sourceSha === sourceSha) {
          undone.add(branch)
        }
      }
    }
    const sameProofs = sameDeliveryProofs(record.workspaceApplied, nextProofs)
    const retryHeads = record.retryHeads
    const heads = Object.entries(retryHeads ?? {}).filter(([branch]) => nextPending.includes(branch)
      && !undone.has(branch) && (changed.has(branch) || !blocksTipRetry(rows.get(branch))))
    if (nextPending.length === pending.length && nextHeld.length === held.length
      && sameProofs && heads.length === Object.keys(retryHeads ?? {}).length) {
      for (const [branch, proof] of verified) onVerified?.(task, branch, proof)
      continue
    }
    const { pendingBranches: _pending, heldBranches: _held, retryHeads: _retry, workspaceApplied: _applied, ...rest } = record
    const next: IntegrationInfo = {
      ...rest,
      ...(nextPending.length ? {
        branch: rest.branch && nextPending.includes(rest.branch) ? rest.branch : nextPending[0],
        pendingBranches: nextPending
      } : pending.length && rest.mode !== 'dismissed' ? {
        branch: rest.targetBranch ?? current,
        mode: 'merged_to_base' as const,
        note: '待合入来源已核对，内容已在目标分支或分支已清理'
      } : {}),
      ...(nextHeld.length ? { heldBranches: nextHeld } : {}),
      ...(heads.length ? { retryHeads: Object.fromEntries(heads) } : {}),
      ...(Object.keys(nextProofs).length ? { workspaceApplied: nextProofs } : {})
    }
    if (deps.store.updateIf(id, { status: task.status, runId: task.runId, workVersion: task.workVersion,
      gitOperationToken: undefined, attempt: task.attempt, workdir: task.workdir }, { integration: next })) {
      for (const [branch, proof] of verified) onVerified?.(task, branch, proof)
      deps.pushTask?.(id)
    }
  }
  return uncertain
}

/** 证据键始终取自 pendingBranches，销账来源的证据随清单一并剔除 */
function sameDeliveryProofs(before: Record<string, WorkspaceDelivery> | undefined, after: Record<string, WorkspaceDelivery>): boolean {
  const beforeKeys = Object.keys(before ?? {})
  const afterKeys = Object.keys(after)
  if (beforeKeys.length !== afterKeys.length) return false
  return afterKeys.every(branch => JSON.stringify(before?.[branch]) === JSON.stringify(after[branch]))
}

/** 与分支列表/历史图使用的 heads、remotes、tags 隔离。创建和裁剪共用一次引用事务。 */
async function saveTrash(root: string, sha: string) {
  if (!OID_PATTERN.test(sha)) throw new Error('无法确认要保存的提交')
  const prefix = 'refs/agentdeck/trash/'
  const refs = await gitRead(root, root, ['for-each-ref', '--sort=-refname', '--format=%(refname) %(objectname)', prefix])
  const lines = refs.split(/\r?\n/).filter(Boolean)
  const commands = [`create ${prefix}${Date.now()}-${randomUUID()} ${sha}`]
  for (const line of lines.slice(49)) {
    const [ref, old] = line.split(' ')
    if (!ref.startsWith(prefix) || !OID_PATTERN.test(old)) throw new Error('无法核实恢复记录')
    commands.push(`delete ${ref} ${old}`)
  }
  const saved = await runGitStream(root, ['update-ref', '--no-deref', '--stdin'], {
    input: commands.join('\n') + '\n', readOnly: false, timeoutMs: 15000
  })
  if (!saved.ok || saved.truncated) throw new Error('保存恢复快照失败')
}

export async function dismissIntegration(
  deps: IntegrationDeps,
  repoDir: string,
  input: GitDismissIntegrationInput
): Promise<GitUiResult<GitDismissIntegrationData>> {
  if (typeof repoDir !== 'string' || !repoDir.trim() || !input || typeof input !== 'object') {
    return { ok: false, code: 'bad-request', error: '仓库目录或弃用参数不能为空' }
  }
  const taskId = typeof input.taskId === 'string' && input.taskId.trim() ? input.taskId.trim() : undefined
  const branch = typeof input.branch === 'string' && input.branch.trim() ? input.branch.trim() : undefined
  const worktreePath = typeof input.worktreePath === 'string' && input.worktreePath.trim() ? input.worktreePath.trim() : undefined
  if (!taskId && !branch && !worktreePath) {
    return { ok: false, code: 'bad-request', error: '至少需要提供任务 ID、分支名或工作树路径之一' }
  }
  const cleanup = input.cleanup === true
  if (branch && cleanup && !managedBranch(branch)) {
    return { ok: false, code: 'bad-request', error: '仅允许清理托管分支（agentdeck/*），严禁删除普通分支' }
  }

  const root = path.resolve(repoDir)
  const canonicalRoot = await realpath(root).catch(() => root)
  const rootKey = sharedPathKey(canonicalRoot)
  const commonKey = await commonDirKey(canonicalRoot)
  if (!commonKey) {
    return { ok: false, code: 'not-a-repo', error: '当前目录不是有效的 Git 仓库' }
  }

  const managedRootDir = path.join(canonicalRoot, '.agentdeck-worktrees')
  const resolveCanonicalOrParent = async (targetPath: string): Promise<string> => {
    return realpath(targetPath).catch(async () => {
      const resolved = path.resolve(targetPath)
      const parentResolved = await realpath(path.dirname(resolved)).catch(() => path.dirname(resolved))
      return path.join(parentResolved, path.basename(resolved))
    })
  }
  const isValidManagedWorktreeChild = async (candidatePath: string): Promise<{ valid: boolean; resolvedPath: string }> => {
    const resolved = await resolveCanonicalOrParent(candidatePath)
    const rel = path.relative(managedRootDir, resolved)
    const isDirectChild = Boolean(
      rel && rel !== '.' && rel !== '..'
      && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
      && !rel.includes(path.sep) && !rel.includes('/')
      && path.basename(resolved) !== '.metadata'
    )
    if (!isDirectChild) return { valid: false, resolvedPath: resolved }
    const exists = await stat(resolved).then((s) => s.isDirectory(), () => false)
    if (exists) {
      const wtCommon = await commonDirKey(resolved)
      if (wtCommon && wtCommon !== commonKey) return { valid: false, resolvedPath: resolved }
    }
    return { valid: true, resolvedPath: resolved }
  }

  if (worktreePath && cleanup) {
    const wtCheck = await isValidManagedWorktreeChild(worktreePath)
    if (!wtCheck.valid) {
      return { ok: false, code: 'bad-request', error: '工作树路径不在当前仓库 .agentdeck-worktrees 托管目录内，已拒绝清理' }
    }
  }

  const outputId = randomUUID()
  const started = Date.now()
  const record = (ok: boolean, message: string, finished = true) => {
    deps.output.record({
      id: outputId,
      repoDir: canonicalRoot,
      ts: started,
      cmd: `AgentDeck dismiss-integration ${JSON.stringify({ taskId, branch, worktreePath, cleanup })}`,
      durationMs: Date.now() - started,
      ok,
      code: finished ? (ok ? 0 : 1) : null,
      stdout: ok ? message : '',
      stderr: ok ? '' : message
    })
  }
  record(false, '', false)

  const allTasks = deps.store.list()
  const repoTaskMap = await filterRepoTasks(
    allTasks.filter((task) => Boolean(task.worktree?.repoDir || task.workdir)),
    rootKey,
    commonKey
  )
  const repoTasks = [...repoTaskMap.values()]

  const pathKeyCache = new Map<string, string>()
  const resolvePathKey = async (targetPath: string): Promise<string> => {
    let key = pathKeyCache.get(targetPath)
    if (!key) {
      key = sharedPathKey(await resolveCanonicalOrParent(targetPath))
      pathKeyCache.set(targetPath, key)
    }
    return key
  }

  const seedTask = taskId ? repoTaskMap.get(taskId) : undefined
  let matchBranch = branch
  if (!matchBranch && seedTask) {
    if (seedTask.integration?.branch && managedBranch(seedTask.integration.branch)) {
      matchBranch = seedTask.integration.branch
    } else if (seedTask.worktree?.branch && managedBranch(seedTask.worktree.branch)) {
      matchBranch = seedTask.worktree.branch
    }
  }
  const effectiveTargetBranch = branch || matchBranch
  let matchWtKey = worktreePath ? await resolvePathKey(worktreePath) : undefined
  if (!matchWtKey && seedTask?.worktree?.path && (!branch || seedTask.worktree.branch === branch)) {
    matchWtKey = await resolvePathKey(seedTask.worktree.path)
  }

  const matchedTasks: Task[] = []
  for (const task of repoTasks) {
    if (taskId && task.id === taskId) {
      matchedTasks.push(task)
      continue
    }
    if (branch) {
      if (taskReferencesBranch(task, branch)) {
        matchedTasks.push(task)
      }
      continue
    }
    if (matchBranch && taskReferencesBranch(task, matchBranch)) {
      matchedTasks.push(task)
      continue
    }
    if (matchWtKey && task.worktree?.path && await resolvePathKey(task.worktree.path) === matchWtKey) {
      matchedTasks.push(task)
    }
  }

  if (matchedTasks.some((task) => isActiveTask(task) || task.gitOperation !== undefined)) {
    const error = '关联任务仍在运行或执行 Git 操作，暂不可弃用或清理'
    record(false, error, true)
    return { ok: false, code: 'locked-by-task', error, outputId }
  }

  interface CandidateWorktreeCleanup {
    path: string
    expectedOwnerTaskId?: string
    expectedGenerationId?: string
    expectedBranch?: string
  }
  const candidateWorktrees = new Map<string, CandidateWorktreeCleanup>()
  const registerCandidate = async (wtPath: string, expected: Omit<CandidateWorktreeCleanup, 'path'>) => {
    const key = await resolvePathKey(wtPath)
    const prev = candidateWorktrees.get(key)
    candidateWorktrees.set(key, {
      path: prev?.path ?? wtPath,
      expectedOwnerTaskId: prev?.expectedOwnerTaskId ?? expected.expectedOwnerTaskId,
      expectedGenerationId: prev?.expectedGenerationId ?? expected.expectedGenerationId,
      expectedBranch: prev?.expectedBranch ?? expected.expectedBranch
    })
  }
  if (cleanup) {
    if (worktreePath) {
      const explicitKey = await resolvePathKey(worktreePath)
      let explicitHolder: Task | undefined
      for (const task of matchedTasks) {
        if (task.worktree?.path && (await resolvePathKey(task.worktree.path)) === explicitKey) {
          explicitHolder = task
          break
        }
      }
      await registerCandidate(worktreePath, {
        expectedOwnerTaskId: explicitHolder?.worktree?.ownerTaskId || explicitHolder?.id,
        expectedGenerationId: explicitHolder?.worktree?.generationId,
        expectedBranch: branch ?? explicitHolder?.worktree?.branch
      })
    }
    for (const task of matchedTasks) {
      if (
        task.worktree?.path
        && task.worktree.cleanupStatus !== 'removed'
        && task.worktree.cleanupStatus !== 'pooled'
        && (!effectiveTargetBranch || task.worktree.branch === effectiveTargetBranch)
      ) {
        await registerCandidate(task.worktree.path, {
          expectedOwnerTaskId: task.worktree.ownerTaskId || task.id,
          expectedGenerationId: task.worktree.generationId,
          expectedBranch: task.worktree.branch
        })
      }
    }
    if (!candidateWorktrees.size && matchBranch && managedBranch(matchBranch)) {
      const inspected = await inspectWorktrees(canonicalRoot, allTasks, { measureSize: false })
      for (const item of inspected) {
        if (item.branch === matchBranch && item.kind !== 'pooled' && !worktreeInPool(canonicalRoot, item.path)) {
          await registerCandidate(item.path, {
            expectedOwnerTaskId: item.ownerTaskId,
            expectedBranch: item.branch
          })
        }
      }
    }
    for (const cand of candidateWorktrees.values()) {
      const check = await isValidManagedWorktreeChild(cand.path)
      if (!check.valid) continue
      const diskOwner = await worktreeOwnerTaskId(check.resolvedPath)
      if (diskOwner && diskOwner !== WORKTREE_POOL_OWNER) {
        const ownerTask = deps.store.get(diskOwner)
        if (isActiveTask(ownerTask) || ownerTask?.gitOperation !== undefined) {
          const error = '关联任务仍在运行或执行 Git 操作，暂不可弃用或清理'
          record(false, error, true)
          return { ok: false, code: 'locked-by-task', error, outputId }
        }
      }
    }
  }

  const now = Date.now()
  const dismissNote = input.note?.trim() || '已标记弃用 / 已人工同步'
  const updatedTaskIds: string[] = []
  for (const task of matchedTasks) {
    const existing = task.integration && { ...task.integration }
    if (existing?.heldBranches) {
      const held = branch ? existing.heldBranches.filter(item => item.branch !== branch) : []
      if (held.length) existing.heldBranches = held
      else delete existing.heldBranches
    }
    // 弃用同步剔除对应来源的落地证据，避免已弃用来源继续压住待合入提示
    if (existing?.workspaceApplied) {
      const applied = branch
        ? Object.fromEntries(Object.entries(existing.workspaceApplied).filter(([item]) => item !== branch))
        : {}
      if (Object.keys(applied).length) existing.workspaceApplied = applied
      else delete existing.workspaceApplied
    }
    const existingPending = (existing?.pendingBranches ?? []).filter(Boolean)
    const nextPending = branch ? existingPending.filter((item) => item !== branch) : []
    let nextIntegration: IntegrationInfo
    if (nextPending.length > 0) {
      const fallbackBranch = existing?.branch && existing.branch !== branch ? existing.branch : nextPending[0]
      nextIntegration = {
        ...existing,
        branch: fallbackBranch,
        pendingBranches: nextPending
      }
    } else {
      const { pendingBranches: _dropped, ...rest } = existing ?? {}
      // 清空最后一个待处理来源时，显式记录实际弃用的分支，避免保留 branch:'main' 误覆盖共享树上的其他分支
      const dismissedBranch = branch || rest.branch || matchBranch
      nextIntegration = {
        ...rest,
        ...(dismissedBranch ? { branch: dismissedBranch } : {}),
        mode: 'dismissed',
        dismissedAt: now,
        note: dismissNote
      }
    }
    if (deps.store.update) {
      // 弃用或标记已人工同步清空最后一个待处理来源时，同步清除转接交付的人工核对标记，不挡下一次接力
      deps.store.update(task.id, {
        integration: nextIntegration,
        ...(nextPending.length === 0 && task.deliveryIntegrationNeedsReview === true ? { deliveryIntegrationNeedsReview: undefined } : {})
      })
      updatedTaskIds.push(task.id)
    }
    deps.runner.pushTask?.(task.id)
  }

  const warnings: string[] = []
  const saved = new Set<string>()
  let savedTip: string | undefined
  let detachedTree = false
  let removedWorktree: boolean | undefined
  let deletedBranch: boolean | undefined
  let effectiveBranch = branch ?? matchBranch

  if (cleanup) {
    removedWorktree = false
    deletedBranch = false
    const matchedIdSet = new Set(matchedTasks.map((t) => t.id))

    for (const [wtKey, cand] of candidateWorktrees) {
      const check = await isValidManagedWorktreeChild(cand.path)
      if (!check.valid) {
        warnings.push(`跳过非托管工作树路径：${cand.path}`)
        continue
      }
      const wtResolved = check.resolvedPath
      if (worktreeInPool(canonicalRoot, wtResolved)) {
        warnings.push(`工作树已进入复用池，跳过清理：${path.basename(wtResolved)}`)
        continue
      }
      const diskMetas = listWorktreeMetadata(canonicalRoot)
      const diskMeta = diskMetas.find((m) => sharedPathKey(path.resolve(m.path)) === wtKey)
      const diskOwner = diskMeta?.ownerTaskId || (await worktreeOwnerTaskId(wtResolved))
      if (diskOwner === WORKTREE_POOL_OWNER) {
        warnings.push(`工作树已进入复用池，跳过清理：${path.basename(wtResolved)}`)
        continue
      }
      if (cand.expectedOwnerTaskId && diskOwner && diskOwner !== cand.expectedOwnerTaskId) {
        warnings.push(`工作树归属已变化，跳过清理：${path.basename(wtResolved)}`)
        continue
      }
      if (!cand.expectedOwnerTaskId && diskOwner) {
        const diskOwnerTask = deps.store.get(diskOwner)
        if (diskOwnerTask && !matchedIdSet.has(diskOwnerTask.id)) {
          warnings.push(`工作树正归属其他任务，跳过清理：${path.basename(wtResolved)}`)
          continue
        }
      }
      const expectedBranch = cand.expectedBranch ?? effectiveTargetBranch
      if (expectedBranch && diskMeta?.branch && diskMeta.branch !== expectedBranch) {
        warnings.push(`工作树检出分支 ${diskMeta.branch} 与待清理分支 ${expectedBranch} 不符，跳过清理：${path.basename(wtResolved)}`)
        continue
      }
      const expectedOwnerTaskId = cand.expectedOwnerTaskId ?? diskMeta?.ownerTaskId
      const expectedGenerationId = cand.expectedGenerationId ?? diskMeta?.generationId
      const branchForHolderCheck = expectedBranch ?? diskMeta?.branch
      const wtTargetKeys = new Set<string>([wtKey, worktreePathKey(wtResolved), worktreePathKey(cand.path)])
      try { wtTargetKeys.add(sharedPathKey(realpathSync(wtResolved))) } catch {}
      try { wtTargetKeys.add(worktreePathKey(realpathSync(wtResolved))) } catch {}
      const matchesTargetDirSync = (candidate?: string): boolean => {
        if (!candidate) return false
        if (wtTargetKeys.has(sharedPathKey(path.resolve(candidate))) || wtTargetKeys.has(worktreePathKey(candidate))) return true
        try {
          const rp = realpathSync(candidate)
          return wtTargetKeys.has(sharedPathKey(rp)) || wtTargetKeys.has(worktreePathKey(rp))
        } catch {
          return false
        }
      }
      const collectDirHoldersSync = (candidates: readonly Task[]): Task[] => {
        // Rebuild for each check to preserve TOCTOU protection, but resolve
        // shared historical paths only once within that check.
        const matches = new Map<string, boolean>()
        const matchesOnce = (dir?: string): boolean => {
          if (!dir) return false
          if (!matches.has(dir)) matches.set(dir, matchesTargetDirSync(dir))
          return matches.get(dir)!
        }
        return candidates.filter(liveTask => Boolean(
          (diskOwner && liveTask.id === diskOwner)
          || matchesOnce(liveTask.worktree?.path)
          || matchesOnce(liveTask.workdir)
        ))
      }
      const hasBlockingHolderSync = (ownGitOpToken?: string): boolean => {
        // Filter by state before filesystem lookup, retaining finished tasks
        // that still hold a Git operation.
        const potentiallyBlocking = deps.store.list().filter(liveTask =>
          isActiveTask(liveTask)
          || (liveTask.gitOperation !== undefined && liveTask.gitOperation.token !== ownGitOpToken)
          || Boolean(branchForHolderCheck && pendingSources(liveTask).includes(branchForHolderCheck))
          || Boolean(!matchedIdSet.has(liveTask.id) && liveTask.worktree?.ownerTaskId && liveTask.worktree.ownerTaskId === diskOwner
            && liveTask.integration?.mode !== 'dismissed' && liveTask.integration?.mode !== 'merged_to_base'
            && (!branchForHolderCheck || liveTask.worktree.branch !== branchForHolderCheck))
        )
        return collectDirHoldersSync(potentiallyBlocking).length > 0
      }
      // 先占住跨模块共享的目录删除互斥锁：此后任意已有/新增持有者的 claimRun 与目录继承绑定均被原子拒绝
      const releaseDeleteLock = acquireWorktreeDeleteLock(wtResolved, cand.path)
      let reclaimed: Awaited<ReturnType<typeof reclaimWorktree>> | undefined
      try {
        if (hasBlockingHolderSync()) {
          warnings.push(`工作树仍有未处置或活跃持有者，跳过清理：${path.basename(wtResolved)}`)
          continue
        }
        // 与任务运行权（TaskStore.claimRun）双重互斥：占住已知持有者的持久 gitOperation 锁后再异步释放会话并回收目录
        const holderTargets = collectDirHoldersSync(deps.store.list())
        let wtGitOp: ReturnType<NonNullable<TaskStore['claimGitOperation']>> | undefined
        if (holderTargets.length > 0 && deps.store.claimGitOperation && deps.store.releaseGitOperation) {
          wtGitOp = deps.store.claimGitOperation(holderTargets.map((t) => ({
            id: t.id,
            expected: {
              status: t.status,
              runId: t.runId,
              executionOwner: t.executionOwner,
              workdir: t.workdir,
              workVersion: t.workVersion
            }
          })))
          if (!wtGitOp) {
            warnings.push(`工作树关联任务状态已变化或进入运行，跳过清理：${path.basename(wtResolved)}`)
            continue
          }
        }
        try {
          reclaimed = await reclaimWorktree(wtResolved, {
            force: true,
            deleteBranch: false,
            ...(expectedOwnerTaskId ? { expectedOwnerTaskId } : {}),
            ...(expectedGenerationId ? { expectedGenerationId } : {}),
            ...(expectedBranch ? { expectedBranch } : {}),
            ...(!branch ? { allowDetached: true } : {}),
            beforeReclaim: async (w) => {
              if (hasBlockingHolderSync(wtGitOp?.token)) return false
              if (deps.runner.releaseWorktreeSessions) {
                const released = await deps.runner.releaseWorktreeSessions(w)
                if (!released) return false
              }
              if (hasBlockingHolderSync(wtGitOp?.token)) return false
              return true
            },
            beforeRemoveAttempt: async () => {
              if (hasBlockingHolderSync(wtGitOp?.token)) return 'worktree has active or pending holder'
              try {
                const status = await deliveryStatus(wtResolved)
                const detached = !branch && status.detached
                if ((!detached && status.branch !== expectedBranch) || await commonDirKey(wtResolved) !== commonKey) return '工作树检出状态已变化'
                const sha = await deliverySnapshot(status.headSha, wtResolved, status)
                if (!saved.has(sha)) await saveTrash(canonicalRoot, sha)
                saved.add(sha)
                if (detached) detachedTree = true
                else savedTip = status.headSha
              } catch (error) {
                return `无法保存恢复快照，已保留工作树：${sanitizeGitOutput(String(error))}`
              }
              return hasBlockingHolderSync(wtGitOp?.token) ? 'worktree has active or pending holder' : null
            }
          })
        } finally {
          if (wtGitOp) deps.store.releaseGitOperation?.(wtGitOp)
        }
      } finally {
        releaseDeleteLock()
      }
      if (!reclaimed) continue
      if (reclaimed.ok) {
        removedWorktree = true
        if (!effectiveBranch && reclaimed.branch && managedBranch(reclaimed.branch)) {
          effectiveBranch = reclaimed.branch
        }
        for (const task of matchedTasks) {
          if (task.worktree?.path && await resolvePathKey(task.worktree.path) === wtKey) {
            if (deps.store.update) {
              deps.store.update(task.id, {
                worktree: {
                  ...task.worktree,
                  cleanupStatus: 'removed',
                  cleanedAt: Date.now(),
                  cleanupReason: 'dismissed'
                }
              })
            }
            deps.runner.pushTask?.(task.id)
          }
        }
      } else {
        warnings.push(`清理工作树失败（${path.basename(wtResolved)}）：${reclaimed.reason || reclaimed.status}`)
      }
    }

    if (effectiveBranch && managedBranch(effectiveBranch) && !warnings.length && !detachedTree) {
      const ref = `refs/heads/${effectiveBranch}`
      const tip = await runGitStream(canonicalRoot, ['show-ref', '--verify', '--hash', ref], { maxBytes: 1024 })
      if (tip.ok && !tip.truncated && OID_PATTERN.test(tip.stdout.trim())) {
        const sha = tip.stdout.trim()
        try {
          if (savedTip && savedTip !== sha) throw new Error('分支已变化')
          if (!savedTip) {
            await saveTrash(canonicalRoot, sha)
            saved.add(sha)
          }
          const checked = await isBranchCheckedOut(canonicalRoot, effectiveBranch)
          const symbolic = await runGitStream(canonicalRoot, ['symbolic-ref', '--quiet', ref])
          if (!checked.ok || checked.checkedOut || symbolic.code !== 1 || symbolic.timedOut || symbolic.truncated) throw new Error('分支已检出或无法核实分支状态')
          if (deps.store.list().some(t => busy(t) && matchedIdSet.has(t.id))) throw new Error('关联任务已开始运行')
          // 以已保存的分支头为条件删除，拒绝丢弃并发更新。
          const deleted = await runGitStream(canonicalRoot, ['update-ref', '--no-deref', '-d', ref, sha], { readOnly: false, lockRetryDelaysMs: [] })
          if (!deleted.ok || deleted.truncated) throw new Error('分支已变化或无法删除')
          deletedBranch = true
        } catch (error) {
          warnings.push(`已保留分支 ${effectiveBranch}：${sanitizeGitOutput(String(error))}`)
        }
      } else if (tip.truncated || tip.timedOut || !/not a valid ref/i.test(tip.stderr)) {
        warnings.push(`无法核实分支 ${effectiveBranch}，跳过删除`)
      }
    }
  }

  if (matchedTasks.length === 0) {
    if (!cleanup || (!removedWorktree && !deletedBranch)) {
      const error = warnings.length ? warnings.join('；') : '未找到匹配的集成任务、集成分支或托管工作树'
      record(false, error, true)
      return { ok: false, code: warnings.length ? 'git-failed' : 'not-found', error, outputId }
    }
  }

  const parts: string[] = []
  if (updatedTaskIds.length) parts.push(`已将 ${updatedTaskIds.length} 个关联任务标记为已处理`)
  if (removedWorktree) parts.push('已清理托管工作树')
  if (deletedBranch && effectiveBranch) parts.push(`已删除分支 ${effectiveBranch}`)
  if (saved.size) parts.push(`可恢复提交 ${[...saved].map(sha => sha.slice(0, 12)).join('、')}`)
  if (warnings.length) parts.push(`警告：${warnings.join('；')}`)
  const message = parts.join('；') || '已完成弃用处理'
  record(true, message, true)
  return {
    ok: true,
    data: {
      ...(taskId ? { taskId } : matchedTasks[0] ? { taskId: matchedTasks[0].id } : {}),
      ...(effectiveBranch ? { branch: effectiveBranch } : {}),
      updatedTaskIds,
      ...(cleanup ? { removedWorktree, deletedBranch } : {}),
      ...(warnings.length ? { warnings } : {}),
      message
    },
    outputId
  }
}

export async function mergeIntegration(
  deps: IntegrationDeps,
  input: GitMergeIntegrationInput,
  beforeMerge: () => Promise<void>,
  onKeptConflict?: TaskMergeToBaseOptions['onKeptConflict']
): Promise<GitUiResult<GitMergeIntegrationData>> {
  if (!input || typeof input.taskId !== 'string' || !input.taskId.trim()
    || typeof input.expectedSourceSha !== 'string' || !OID_PATTERN.test(input.expectedSourceSha)
    || typeof input.expectedTargetSha !== 'string' || !OID_PATTERN.test(input.expectedTargetSha)
    || (input.strategy !== undefined && input.strategy !== 'abort-on-conflict' && input.strategy !== 'keep-conflict-for-agent')
    || typeof beforeMerge !== 'function') {
    return { ok: false, code: 'bad-request', error: '任务、源提交、目标提交或合入策略无效' }
  }
  const task = deps.store.get(input.taskId)
  if (!task) return { ok: false, code: 'not-found', error: '任务不存在' }
  const candidateDir = task.worktree?.repoDir || task.workdir
  let outputDir = candidateDir
  if (candidateDir) {
    const common = await runGitStream(candidateDir, ['rev-parse', '--git-common-dir'])
    if (common.ok && !common.truncated && common.stdout.trim()) outputDir = path.dirname(path.resolve(candidateDir, common.stdout.trim()))
  }
  const outputId = outputDir ? randomUUID() : undefined
  const started = Date.now()
  const record = (ok: boolean, message: string, finished: boolean) => {
    if (!outputId) return
    deps.output.record({
      id: outputId,
      repoDir: outputDir,
      ts: started,
      cmd: `AgentDeck merge-integration ${JSON.stringify(input.taskId)}`,
      durationMs: Date.now() - started,
      ok,
      code: finished ? (ok ? 0 : 1) : null,
      stdout: ok ? message : '',
      stderr: ok ? '' : message
    })
  }
  record(false, '', false)
  let result: Awaited<ReturnType<IntegrationDeps['runner']['mergeTaskToBase']>>
  try {
    result = await deps.runner.mergeTaskToBase(input.taskId, {
      expectedSourceSha: input.expectedSourceSha.toLowerCase(),
      expectedTargetSha: input.expectedTargetSha.toLowerCase(),
      expectedSourceBranch: input.expectedSourceBranch,
      expectedTargetBranch: input.expectedTargetBranch,
      onKeptConflict,
      ...(input.strategy ? { strategy: input.strategy } : {}),
      beforeMerge: async () => {
        await beforeMerge()
        const root = task.worktree?.repoDir || outputDir
        const tasks = deps.store.list()
        const candidateBranches = input.expectedSourceBranch ? [input.expectedSourceBranch] : pendingSources(task)
        if (!root || !tasks.some(t => t.deliveryCleanup?.some(row => candidateBranches.includes(row.branch)))) return
        const sha = input.expectedSourceSha.toLowerCase()
        const { items, commonKey } = await sources(root, tasks)
        for (const source of items) {
          if (!source.hasRecoveryRecord || !candidateBranches.includes(source.branch)
            || (!input.expectedSourceBranch && (source.recovery?.tip ?? source.sourceSha) !== sha)) continue
          const version = sourceVersion(source, tasks)
          try {
            await resolveDeliverySource(root, commonKey, source, input.expectedTargetSha.toLowerCase(), true)
          } catch (error) {
            throw new ReadError(sanitizeGitOutput(String(error)), 'stale-ref')
          }
          if (sourceVersion(source, deps.store.list()) !== version || source.recovery?.cleanup?.archive?.dirty) {
            throw new ReadError('归档交付含工作树变更或来源版本已变化，请重新核对交付文件', 'stale-ref')
          }
        }
      }
    })
  } catch (error) {
    record(false, sanitizeGitOutput(error instanceof Error ? error.message : String(error)), true)
    if (error instanceof ReadError) return { ok: false, code: error.code, error: error.message, outputId }
    throw error
  }
  const message = sanitizeGitOutput(result.note || result.error || (result.ok ? '合入完成' : '合入失败'))
  record(result.ok || result.keptConflictForAgent === true, message, true)
  if (result.ok || result.keptConflictForAgent) {
    return {
      ok: true,
      data: {
        taskId: input.taskId,
        mergedCount: result.mergedCount ?? 0,
        targetBranch: result.targetBranch || '',
        ...(result.headSha ? { headSha: result.headSha } : {}),
        ...(result.conflict ? { conflict: true } : {}),
        ...(result.conflictFiles?.length ? { conflictFiles: result.conflictFiles } : {}),
        ...(result.dirty ? { dirty: true } : {}),
        ...(result.keptConflictForAgent ? { keptConflictForAgent: true } : {}),
        message
      },
      ...(outputId ? { outputId } : {})
    }
  }
  const code: GitUiErrorCode = result.stale ? 'stale-ref' : result.conflict ? 'conflict' : result.dirty ? 'dirty-worktree' : 'git-failed'
  const error = result.abortFailed && !/中止失败|abort.*fail/i.test(message)
    ? `${message}；合并中止失败，请立即检查工作区` : message
  return {
    ok: false,
    code,
    error,
    ...(result.conflictFiles?.length ? { conflictFiles: result.conflictFiles } : {}),
    ...(outputId ? { outputId } : {})
  }
}
