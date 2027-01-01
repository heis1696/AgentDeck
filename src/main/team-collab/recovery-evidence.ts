import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import type { TeamCollab, TeamCollabIntent } from '../../shared/team-collab'
import type { Task, WorktreeInfo } from '../../shared/types'
import { isIntegrationBranch, sameWorktreePath, verifyManagedIntegrationWorktreeSync } from '../git'
import { deliveryRef, matchesWorkspaceDelivery } from '../git/apply-delivery'
import { gitError, readOnlyGitEnv, runGit } from '../git/exec'
import { planGitOpTimeout } from '../git/scale'
import { validateTrustedChildTeamCollabRef } from './dispatch'
import { checkTeamCollabHead, cleanManagedHead } from './evidence'
import { currentReview, unresolvedChildren } from './policy'
import { checkTeamCollabMergedTree, checkTeamCollabSource, reviewProjectionMatches } from './review'

type IntentProof = { kind: 'integrate'; integratedSha: string } | { kind: 'deliver'; deliverySha: string }
type RecoveryState = TeamCollab & Required<Pick<TeamCollab, 'baseline' | 'plan'>>

export class TeamCollabRecoveryEvidenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'TeamCollabRecoveryEvidenceError'
  }
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const evidenceEnv = () => ({ ...readOnlyGitEnv(), GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' })

function requireEvidence(condition: unknown, message: string): asserts condition {
  if (!condition) throw new TeamCollabRecoveryEvidenceError(message)
}

function sameIntent(a: TeamCollabIntent, b: TeamCollabIntent): boolean {
  return a.kind === b.kind && a.planVersion === b.planVersion && a.ownerTaskId === b.ownerTaskId
    && a.ownerRunId === b.ownerRunId && a.sourceTaskId === b.sourceTaskId && a.sourceSha === b.sourceSha
    && a.targetSha === b.targetSha && a.baseSha === b.baseSha
}

async function gitOutput(dir: string, args: string[], message: string): Promise<string> {
  const result = await runGit(dir, args, 15000, evidenceEnv())
  requireEvidence(result.ok, `${message}（${gitError(result)}）`)
  return result.stdout.trim()
}

async function ancestor(dir: string, base: string, head: string): Promise<boolean> {
  requireEvidence(oid.test(base) && oid.test(head), '提交或基线 SHA 格式无效')
  const result = await runGit(dir, ['merge-base', '--is-ancestor', base, head], 15000, evidenceEnv())
  requireEvidence(result.ok || result.code === 1, `无法核对提交祖先（${gitError(result)}）`)
  return result.ok
}

async function commitEvidence(dir: string, sha: string) {
  requireEvidence(oid.test(sha), '提交 SHA 格式无效')
  const objectType = await gitOutput(dir, ['cat-file', '-t', sha], '无法读取提交对象类型')
  requireEvidence(objectType === 'commit', '凭证对象不是 Git 提交')
  const commit = await gitOutput(dir, ['cat-file', 'commit', sha], '无法读取提交证据')
  const headers = commit.split('\n\n', 1)[0].split('\n')
  const tree = headers[0].slice('tree '.length)
  const parents = headers.filter(line => line.startsWith('parent ')).map(line => line.slice('parent '.length))
  requireEvidence(headers[0].startsWith('tree ') && oid.test(tree) && parents.every(parent => oid.test(parent)),
    '提交树或父链格式无效')
  return { tree, parents }
}

async function expectedTree(dir: string, intent: TeamCollabIntent, replay: boolean): Promise<string> {
  // merge-tree writes objects, even on conflict. Give it an external object directory.
  const original = await gitOutput(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], '无法定位 Git 对象库')
  requireEvidence(path.isAbsolute(original) && !/[\r\n\ufffd]/.test(original), '无法安全读取 Git 对象库路径')
  const drivers = await runGit(dir, ['config', '--get-regexp', '^merge\\..*\\.driver$'], 15000, evidenceEnv())
  requireEvidence(drivers.code === 1, '无法在只读恢复中核对自定义合并驱动')
  const timeout = await planGitOpTimeout(dir, 'merge')
  const objects = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdeck-recovery-evidence-'))
  try {
    await fs.mkdir(path.join(objects, 'info'))
    await fs.writeFile(path.join(objects, 'info', 'alternates'), `${original}\n`)
    const result = await runGit(dir, ['merge-tree', '--write-tree', '--name-only', '-z',
      ...(replay ? [`--merge-base=${intent.baseSha}`] : []), intent.targetSha, intent.sourceSha],
    timeout, { ...evidenceEnv(), GIT_OBJECT_DIRECTORY: objects }, true)
    const [tree] = result.stdout.split('\0', 1)
    requireEvidence(result.ok && oid.test(tree), `无法重现无冲突的合并树（${gitError(result)}）`)
    return tree
  } finally {
    await fs.rm(objects, { recursive: true, force: true, maxRetries: 3 })
  }
}

function managedTree(task: Task, repo: string): WorktreeInfo {
  const tree = task.worktree
  requireEvidence(tree && tree.ownerTaskId === task.id && sameWorktreePath(tree.path, task.workdir)
    && sameWorktreePath(tree.repoDir, repo) && verifyManagedIntegrationWorktreeSync(tree),
  '工作树仓库、归属、代际或检出分支已变化')
  return tree
}

async function noMergeInProgress(dir: string): Promise<void> {
  const merge = await runGit(dir, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], 15000, evidenceEnv())
  requireEvidence(merge.code === 1, '无法确认工作树没有未完成的合并')
}

async function proveIntegration(root: Task, state: RecoveryState, tasks: readonly Task[], intent: TeamCollabIntent,
  owner: Task, rootTree: WorktreeInfo): Promise<IntentProof> {
  requireEvidence(state.status === 'active' || state.status === 'needs_check', '当前计划状态不允许确认合入')
  const child = tasks.find(task => task.id === intent.sourceTaskId)
  requireEvidence(child && child.id !== owner.id && !child.teamCollab && child.status === 'done'
    && !child.deliveryHandoff && !child.deliveryTransferToTaskId, '来源不是可合入的已完成子单')
  const review = currentReview(state, owner, child)
  requireEvidence(review?.verdict === 'pass' && !review.integratedSha && reviewProjectionMatches(child, review)
    && review.sourceSha === intent.sourceSha && review.baseSha === intent.baseSha, '当前审核账本、子单审核投影或来源 SHA/基线不符')

  const rootMerge = owner.id === root.id
  if (!rootMerge) {
    requireEvidence(!owner.teamCollab && owner.teamCollabRef?.role === 'captain' && owner.parentTaskId === root.id
      && effectiveDelegateOwner(owner) === root.runId, '队长不属于当前根运行')
  }
  // Admission checks the active-plan shape. Recovery independently gates the persisted status above.
  const planRoot = { ...root, teamCollab: { ...state, status: 'active' as const } }
  const trusted = validateTrustedChildTeamCollabRef({
    parent: rootMerge ? planRoot : owner, childAgentId: child.agentId, teamCollabRef: child.teamCollabRef,
    isExemptInternal: !!child.officeAgentId || !!child.meetingId, isInvestigation: !!child.investigation,
    isConsult: !!child.consult, isCouncil: !!child.council, isBorrow: !!child.borrow,
    getTask: id => id === root.id ? planRoot : tasks.find(task => task.id === id)
  })
  requireEvidence(trusted.ok, trusted.ok ? '' : trusted.reason)
  const ref = trusted.ref
  requireEvidence(ref?.writeScope?.length, '来源没有冻结的写入范围')
  const definition = state.plan.groups.find(group => group.captainId === ref.groupId)
  const group = state.groups.find(group => group.groupId === ref.groupId)
  const captain = ref.role === 'captain' ? child : rootMerge ? undefined : owner
  if (captain) {
    requireEvidence(definition && group && group.status !== 'blocked' && group.status !== 'integrated'
      && (!group.taskId || group.taskId === captain.id) && (!group.runId || group.runId === captain.runId),
    '队长和分组进度不属于同一个可合入的当前运行')
  }
  requireEvidence(ref.role !== 'captain' || !unresolvedChildren(state, child, tasks).length, '来源队长仍有未解决的队员交付')

  const repo = state.baseline.repoDir
  const source = managedTree(child, repo)
  const target = rootMerge ? rootTree : managedTree(owner, repo)
  requireEvidence(source.baseSha === intent.baseSha && isIntegrationBranch(target.branch)
    && source.branch !== target.branch && !sameWorktreePath(source.path, target.path), '来源基线或目标工作树与合入意图不符')
  const dir = target.path
  const replayBaseSha = state.baseline.replayBaseSha
  const [sourceHead, integratedSha] = await Promise.all([cleanManagedHead(child), cleanManagedHead(owner)])
  requireEvidence(sourceHead === intent.sourceSha && await ancestor(dir, target.baseSha, intent.targetSha)
    && await ancestor(dir, replayBaseSha, intent.targetSha) && await ancestor(dir, intent.targetSha, integratedSha)
    && await ancestor(dir, replayBaseSha, intent.baseSha) && await ancestor(dir, intent.baseSha, sourceHead)
    && await ancestor(dir, sourceHead, integratedSha) && (!rootMerge || await ancestor(dir, intent.baseSha, intent.targetSha)),
  '来源 HEAD 或旧目标与实际合入提交的祖先关系不符')
  const delivery = { root, parent: owner, child, state, group, source, target, rootTree, review, replayBaseSha,
    planScope: definition?.writeScope ?? state.plan.coordinatorScope, childScope: ref.writeScope }
  await checkTeamCollabSource(delivery, sourceHead, 'pass')

  if (integratedSha !== intent.targetSha) {
    const { tree, parents } = await commitEvidence(dir, integratedSha)
    requireEvidence(parents.length === 2 && parents[0] === intent.targetSha && parents[1] === sourceHead
      && !await ancestor(dir, sourceHead, intent.targetSha), '当前 HEAD 不是意图对应的双父合入提交')
    requireEvidence(tree === await expectedTree(dir, intent, !rootMerge), '实际合入树与登记来源和目标的合并结果不符')
    await checkTeamCollabMergedTree(delivery, intent.targetSha, tree)
  }
  await Promise.all([noMergeInProgress(source.path), noMergeInProgress(dir)])
  const heads = await Promise.all([cleanManagedHead(child), cleanManagedHead(owner)])
  requireEvidence(heads[0] === sourceHead && heads[1] === integratedSha, '核验期间来源或目标 HEAD 已变化')
  return { kind: 'integrate', integratedSha }
}

async function proveDelivery(root: Task, state: RecoveryState, tasks: readonly Task[], intent: TeamCollabIntent,
  rootTree: WorktreeInfo): Promise<IntentProof> {
  const { repoDir, targetBranch, targetSha, replayBaseSha } = state.baseline
  const proof = state.verification
  const integration = root.integration
  requireEvidence((state.status === 'ready' || state.status === 'needs_check') && state.intents.length === 1
    && intent.ownerTaskId === root.id && intent.sourceTaskId === root.id && intent.targetSha === targetSha
    && intent.baseSha === replayBaseSha && proof && proof.runId === root.runId && proof.planVersion === state.planVersion
    && proof.sha === intent.sourceSha && proof.evidence.trim() && !root.deliveryIntegrationNeedsReview
    && integration?.mode === 'integration_branch' && integration.branch === rootTree.branch
    && integration.targetBranch === targetBranch && !integration.pendingBranches?.some(branch => branch !== rootTree.branch),
  '交付意图、验收记录或目标基线与当前根运行不符')

  // The verification gate normally runs before the intent is saved. Only this delivery may be pending.
  const verifiedRoot = { ...root, teamCollab: { ...state, status: 'ready' as const, intents: [] } }
  await checkTeamCollabHead(verifiedRoot, tasks, intent.sourceSha)
  const dir = await gitOutput(repoDir, ['rev-parse', '--show-toplevel'], '无法定位交付目标工作区')
  requireEvidence(sameWorktreePath(dir, repoDir) && !isIntegrationBranch(targetBranch)
    && !sameWorktreePath(dir, rootTree.path), '目标不是登记的主工作区')
  const checkTarget = async () => {
    const [head, branch] = await Promise.all([
      gitOutput(dir, ['rev-parse', '--verify', 'HEAD'], '无法读取交付目标 HEAD'),
      gitOutput(dir, ['symbolic-ref', '--quiet', 'HEAD'], '无法读取交付目标分支'),
      noMergeInProgress(dir)
    ])
    requireEvidence(branch === `refs/heads/${targetBranch}` && head === targetSha, '主工作区目标分支或 HEAD 已变化')
  }
  await checkTarget()
  requireEvidence(await ancestor(dir, replayBaseSha, intent.sourceSha), '交付来源不包含登记的 B0')
  if (targetSha !== replayBaseSha) {
    const { parents } = await commitEvidence(dir, replayBaseSha)
    requireEvidence(parents.length === 1 && parents[0] === targetSha, 'B0 不是从登记的目标提交回放')
  }
  const ref = deliveryRef(dir, targetBranch, targetSha, root.id)
  const readSnapshot = () => gitOutput(dir, ['rev-parse', '--verify', ref], '缺少准确的交付 staging 快照')
  const deliverySha = await readSnapshot()
  const { tree, parents } = await commitEvidence(dir, deliverySha)
  requireEvidence(parents.length === 2 && parents[0] === targetSha && parents[1] === intent.sourceSha
    && !await ancestor(dir, intent.sourceSha, targetSha), '交付 staging 快照的来源或目标父链不符')
  requireEvidence(tree === await expectedTree(dir, intent, true), '交付 staging 快照与 B0 之后的净差异树不符')
  requireEvidence(await matchesWorkspaceDelivery(dir, targetBranch, targetSha, root.id, deliverySha),
    '主工作区交付文件与 staging 快照不一致，或交付路径的暂存区已变化')
  await checkTarget()
  requireEvidence(await readSnapshot() === deliverySha && await cleanManagedHead(root) === intent.sourceSha,
    '核验期间交付快照或来源 HEAD 已变化')
  return { kind: 'deliver', deliverySha }
}

/** Read-only reconciliation. The caller owns the repository lock, owner liveness and transactional bookkeeping. */
export async function proveTeamCollabIntent(root: Task, tasks: readonly Task[], intent: TeamCollabIntent): Promise<IntentProof> {
  try {
    const state = root.teamCollab
    requireEvidence(state?.version === 1 && state.plan && state.baseline && state.planVersion === intent.planVersion
      && Number.isSafeInteger(state.planVersion) && state.planVersion > 0 && root.runId && root.agentId
      && !root.parentTaskId && !root.teamCollabRef && !root.deliveryHandoff && !root.deliveryTransferToTaskId,
    '根任务、当前计划或基线不符')
    requireEvidence(state.intents.filter(item => sameIntent(item, intent)).length === 1
      && state.intents.filter(item => item.ownerTaskId === intent.ownerTaskId || item.sourceTaskId === intent.sourceTaskId).length === 1,
    '意图未持久化或存在重复、冲突的意图')
    requireEvidence([intent.sourceSha, intent.targetSha, intent.baseSha, state.baseline.targetSha, state.baseline.replayBaseSha]
      .every(sha => oid.test(sha)), '意图或根基线 SHA 格式无效')
    const owner = intent.ownerTaskId === root.id ? root : tasks.find(task => task.id === intent.ownerTaskId)
    requireEvidence(owner && (owner.status === 'failed' || owner.status === 'done') && owner.runId === intent.ownerRunId
      && !owner.deliveryHandoff && !owner.deliveryTransferToTaskId, '意图所有者不是保留原 run 的中断任务')
    const rootTree = managedTree(root, state.baseline.repoDir)
    requireEvidence(rootTree.branch === `agentdeck/task-${root.id}`, '根任务集成分支已变化')
    const current = { ...state, baseline: state.baseline, plan: state.plan }
    if (intent.kind === 'integrate') return await proveIntegration(root, current, tasks, intent, owner, rootTree)
    requireEvidence(intent.kind === 'deliver', '未知的联合攻坚恢复意图')
    return await proveDelivery(root, current, tasks, intent, rootTree)
  } catch (error) {
    if (error instanceof TeamCollabRecoveryEvidenceError) throw error
    throw new TeamCollabRecoveryEvidenceError(error instanceof Error ? error.message : String(error), { cause: error })
  }
}
