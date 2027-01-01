import { realpath } from 'node:fs/promises'
import { effectiveDelegateOwner } from '../shared/dispatch-identity'
import { authorizedSources, confirmLocked, deliveredToLeader, leaderFor } from './confirm-delivery'
import type { ConfirmDeliveryContext } from './delivery-confirmation'
import { readReviewSources } from './delivery-merge'
import type { ApplyRequest, ApplyResult, BatchSource, DeliverySelection, InspectRequest, InspectResult } from './delivery-tools'
import { feedbackDigest, taskReportVersion } from './execution/feedback-journal'
import { git, message, oid } from './git-ui/delivery'
import { prepareBatch } from './git-ui/delivery-batch'
import { readDeliveryContent } from './git-ui/delivery-content'
import { writeDeliveryBatch } from './git-ui/delivery-write'
import { mapLimited, resolveLeaderSource, sourceVersion } from './git-ui/leader-delivery'
import { withRepoWriteLock } from './git-ui/lock'
import { deliveryConfirmationGeneration } from './merge-tracker'
import type { GitOperationClaim } from './store'

const stale = () => new Error('交付、授权或工作区版本已变化，请重新检查')
const denied = (error: unknown) => ({ ok: false as const, error: message(error) })

/** 自己取得的租约也必须仍在全部参与任务上。仅在调用原有权属检查时剔除自己的锁。 */
function snapshot(ctx: ConfirmDeliveryContext, claim?: GitOperationClaim) {
  const tasks = ctx.ports.store.list()
  if (claim) for (const id of claim.taskIds) {
    const index = tasks.findIndex(task => task.id === id)
    if (tasks[index]?.gitOperation?.token !== claim.token) throw stale()
    tasks[index] = { ...tasks[index], gitOperation: undefined }
  }
  const leader = leaderFor(ctx, tasks)
  if (!leader || leader.teamCollab || leader.teamCollabRef) throw stale()
  return { tasks, leader }
}

function participants(ctx: ConfirmDeliveryContext, selections: DeliverySelection[], claim?: GitOperationClaim) {
  const { tasks, leader } = snapshot(ctx, claim)
  const { tracker, ports: { store } } = ctx
  if (!selections.length || selections.length > 20 || new Set(selections.map(s => s.childId)).size !== selections.length
    || new Set(selections.map(s => s.seq)).size !== selections.length) throw new Error('交付单号缺失、重复或超出上限')
  const children = selections.map(({ seq, childId, expected }) => {
    const child = tasks.find(t => t.id === childId)
    if (!child?.runId || !expected?.runId || child.runId !== expected.runId || !store.matches(childId, expected)
      || child.parentTaskId !== leader.id || effectiveDelegateOwner(child) !== tracker.runId
      || (child.delegateSourceRunId && child.delegateSourceRunId !== tracker.runId)
      || child.status !== 'done' || child.gitOperation || child.teamCollab || child.teamCollabRef
      || child.deliveryHandoff || child.deliveryTransferToTaskId || child.deliveryIntegrationNeedsReview
      || child.investigation || child.council || child.consult || child.borrow?.mode === 'readonly'
      || child.worktree?.mergedIntoBranch || tracker.mergedChildIds.has(childId) || tracker.needsReview.has(childId)
      || ctx.ports.hasPendingRetry?.(childId)
      || !deliveredToLeader(leader, child, expected.reportVersionDigest, taskReportVersion(child))) throw stale()
    const approval = tracker.approved.get(childId)
    const review = child.deliveryReview
    const approved = approval?.seq === seq && review?.verdict === 'pass' && review.childRunId === child.runId
      && review.reviewerRunId === tracker.runId && store.matches(childId, approval.expected)
    if ((review || approval) && !approved) throw stale()
    return { seq, child, approved }
  })
  const identity = feedbackDigest([leader.id, leader.runId, leader.workdir, leader.workVersion, leader.integration,
    children.map(({ seq, child, approved }) => [seq, approved, deliveryConfirmationGeneration(child), child.worktree, child.deliveryCleanup])])
  return { tasks, leader, children, identity }
}

async function resolveBatch(ctx: ConfirmDeliveryContext, selections: DeliverySelection[], writing: boolean, claim?: GitOperationClaim) {
  const { tasks, leader, children, identity } = participants(ctx, selections, claim)
  const { tracker } = ctx
  const root = await realpath((await git(leader.workdir, ['rev-parse', '--show-toplevel'])).stdout.trimEnd())
  const targetBranch = (await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trimEnd()
  const targetSha = oid((await git(root, ['rev-parse', '--verify', 'HEAD'])).stdout.trim())
  const authorized = authorizedSources(ctx, tasks, leader)
  const ids = new Set([leader.id])
  const requests: Array<{ seq: number; childTaskId: string; branch: string; sourceSha: string }> = []
  let approved = true
  const aggregate = authorized.find(source => source.participants)
  const members = children.filter(item => tracker.aggregatedChildIds.has(item.child.id))
  if (members.length && (!aggregate?.participants || members.length !== Object.keys(aggregate.participants).length
    || members.some(item => !aggregate.participants?.[item.child.id]))) throw new Error('聚合交付须一起选择本轮全部参与单号')
  const readings = await mapLimited(children, ({ child, seq }) =>
    readReviewSources(ctx.ports.store, tracker, { childId: child.id, leaderTaskId: leader.id, seq }))
  for (const [i, item] of children.entries()) {
    const { child, seq } = item
    ids.add(child.id)
    const aggregated = members.includes(item)
    if (aggregated && item !== members[0]) continue
    const grants = aggregated ? [aggregate!] : authorized.filter(a => !a.participants && a.childTaskId === child.id)
    const read = readings[i]
    const refs = aggregated ? { [aggregate!.branch]: aggregate!.sourceSha }
      : Object.keys(read.sources).length ? read.sources : read.heads
    if (!Object.keys(refs).length) throw new Error('没有可核对的来源分支，请检查子单和归档状态')
    if (!item.approved || grants.length !== Object.keys(refs).length) approved = false
    for (const [branch, sourceSha] of Object.entries(refs)) {
      const grant = grants.find(a => a.branch === branch)
      if (requests.some(s => s.branch === branch) || tracker.settledBranches.has(branch)
        || leader.integration?.workspaceApplied?.[branch]?.decision || tracker.confirmed.get(branch)?.proof.decision) throw stale()
      if (!grant) approved = false
      if (grant && (grant.sourceSha !== sourceSha || grant.targetBranch !== targetBranch)) throw stale()
      if (grant) for (const id of Object.keys(grant.generations)) ids.add(id)
      const owner = tasks.find(task => task.worktree?.branch === branch && task.worktree.ownerTaskId === task.id)
      if (owner && owner.id !== child.id && owner.id !== leader.id && !grant?.generations[owner.id]) throw stale()
      requests.push({ seq, childTaskId: grant?.childTaskId ?? child.id, branch, sourceSha })
    }
  }
  if (writing && !approved) throw new Error('应用前必须逐单审核通过并重新检查来源版本')
  const resolved = await mapLimited(requests, request => resolveLeaderSource({
    ...request, root, tasks, leaderTaskId: leader.id, leaderRunId: tracker.runId, targetBranch
  }, writing ? 'apply' : 'inspect'))
  const sources: BatchSource[] = resolved.map(({ inspection }, i) => ({
    ...inspection, seq: requests[i].seq, branch: requests[i].branch
  }))
  if (sources.some(source => source.targetSha !== targetSha)) throw stale()
  const stamps = resolved.map(item => item.version)
  const origins = resolved.map(item => item.source)
  const batch = await prepareBatch(sources)
  const current = participants(ctx, selections, claim)
  if (current.identity !== identity || origins.some((source, i) => sourceVersion(source, current.tasks) !== stamps[i])) throw stale()
  const binding = feedbackDigest([identity, targetSha, targetBranch, stamps, approved, batch.sourceDigest])
  const version = feedbackDigest([binding, batch.digest])
  return { root, targetSha, targetBranch, leader, tasks, ids, approved, identity, binding, version, batch, origins, stamps, requests }
}

type Resolved = Awaited<ReturnType<typeof resolveBatch>>
function selected(batch: Resolved['batch'], files?: string[]) {
  if (!files) return batch.files
  const found = batch.files.filter(file => files.includes(file.info.path))
  if (!files.length || files.length > 100 || found.length !== files.length) throw new Error('文件清单必须是当前交付中的唯一相对路径')
  return found
}
const blocked = (file: Resolved['batch']['files'][number]) => ['conflict', 'blocked'].includes(file.info.action)

async function locked<T>(ctx: ConfirmDeliveryContext, action: () => Promise<T>) {
  return ctx.tracker.enqueue(async () => {
    const { leader } = snapshot(ctx)
    return withRepoWriteLock(leader.workdir, async () => {
      if (snapshot(ctx).leader.workdir !== leader.workdir) throw stale()
      return action()
    })
  })
}

export async function inspectDeliveries(ctx: ConfirmDeliveryContext, request: InspectRequest): Promise<InspectResult> {
  try {
    return await locked<InspectResult>(ctx, async () => {
      const { selections, files, view = 'summary', offset = 0 } = request
      const { batch, version, targetBranch, targetSha, approved } = await resolveBatch(ctx, selections, false)
      if ((offset || request.version) && request.version !== version) return { ...denied(stale()), stale: true }
      const rows = selected(batch, files)
      const detail = view !== 'summary'
      const limit = request.limit ?? (detail ? 20000 : 100)
      const page = detail ? rows : rows.slice(offset, offset + limit)
      const count = page.reduce((sum, file) => sum + file.contributions.length, 0)
      if (detail && (!files || count > 100 || limit * count > 128000)) throw new Error('请指定更少的文件或减小每份内容的 limit')
      const content = detail ? await readDeliveryContent(page, view, offset, limit) : undefined
      return { ok: true, version, targetBranch, targetSha, sources: batch.sources, total: rows.length,
        files: page.map(file => file.info), content,
        ...(!detail && offset + limit < rows.length ? { nextOffset: offset + limit } : {}),
        ...(approved ? { apply: { seqs: selections.map(item => item.seq), version,
          mode: batch.files.some(blocked) ? 'partial' as const : 'safe' as const } } : {}) }
    })
  } catch (error) { return denied(error) }
}

/** 写入后先保留所有来源并撤销整支重试资格，再逐支用原有核对器签发落地证据。 */
function retainSources(ctx: ConfirmDeliveryContext, state: Resolved, claim: GitOperationClaim) {
  const { tracker, ports: { store } } = ctx
  const { leader, targetBranch, batch } = state
  const previous = leader.integration
  const pending = new Set(previous?.pendingBranches)
  const retry = { ...previous?.retryHeads }
  const applied = { ...previous?.workspaceApplied }
  for (const { branch } of batch.sources) {
    pending.add(branch)
    delete retry[branch]
    delete applied[branch]
  }
  store.transaction(tx => {
    const current = tx.get(leader.id)
    if (!ctx.isActive() || !current || feedbackDigest([current.integration]) !== feedbackDigest([previous])
      || claim.taskIds.some(id => tx.get(id)?.gitOperation?.token !== claim.token)) throw stale()
    if (!tx.update(leader.id, {
      integration: { ...previous, runId: tracker.runId, targetBranch,
        branch: previous?.branch && pending.has(previous.branch) ? previous.branch : batch.sources[0].branch,
        mode: previous?.mode === 'fallback_conflict' ? 'fallback_conflict' : 'fallback_dirty',
        pendingBranches: [...pending], retryHeads: Object.keys(retry).length ? retry : undefined,
        workspaceApplied: Object.keys(applied).length ? applied : undefined }
    }, { ...ctx.expectedLeader, gitOperationToken: claim.token, workVersion: leader.workVersion })) throw stale()
  })
  tracker.baseBranch = targetBranch
  for (const { branch, sourceSha } of batch.sources) {
    tracker.pendingBranches.add(branch)
    tracker.retryHeads.delete(branch)
    tracker.revokeConfirmation(branch)
    const childId = state.requests.find(item => item.branch === branch)!.childTaskId
    const child = state.tasks.find(t => t.id === childId)!
    tracker.revokedConfirmations.set(branch, { childId, childRunId: child.runId!, sourceSha })
    tracker.deferReasons.set(branch, '已按文件处理，剩余改动须重新核对')
  }
}

async function applyLocked(ctx: ConfirmDeliveryContext, request: ApplyRequest): Promise<ApplyResult> {
  const { selections, mode, files, version } = request
  if (!['safe', 'partial', 'files'].includes(mode) || (mode === 'files') !== !!files) throw new Error('应用模式或路径无效')
  const state = await resolveBatch(ctx, selections, true)
  if (state.version !== version) return { ...denied(stale()), stale: true }
  const { root, tasks, ids, batch, leader } = state
  const rows = selected(batch, files)
  const unsafe = rows.filter(blocked)
  if (mode !== 'partial' && unsafe.length) {
    throw new Error('存在冲突或无法安全写入的路径，未写入任何文件：' + unsafe.slice(0, 5).map(row => row.info.path).join('、'))
  }
  const plans = rows.filter(row => !blocked(row) && row.info.action !== 'applied').map(row => row.plan)
  const skipped = batch.files.filter(row => blocked(row) || (!rows.includes(row) && row.info.action !== 'applied'))
    .map(row => row.info)
  const { store } = ctx.ports
  const claim = store.claimGitOperation(tasks.filter(task => ids.has(task.id)).map(task => ({
    id: task.id, expected: { status: task.status, runId: task.runId, attempt: task.attempt,
      workVersion: task.workVersion, workdir: task.workdir, executionOwner: task.executionOwner,
      deliveryTransferToTaskId: task.deliveryTransferToTaskId }
  })))
  if (!claim) throw stale()
  let written: Awaited<ReturnType<typeof writeDeliveryBatch>>
  try {
    let first = true
    written = await writeDeliveryBatch(root, plans, async paths => {
      if (first || paths.length === plans.length) {
        const current = await resolveBatch(ctx, selections, true, claim)
        if (current.binding !== state.binding || (first && current.version !== version)) throw stale()
        first = false
      } else {
        const [head, branch] = await Promise.all([
          git(root, ['rev-parse', '--verify', 'HEAD']), git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
        ])
        if (head.stdout.trim() !== state.targetSha || branch.stdout.trim() !== state.targetBranch) throw stale()
      }
      const current = participants(ctx, selections, claim)
      if (current.identity !== state.identity ||
        state.origins.some((source, i) => sourceVersion(source, current.tasks) !== state.stamps[i])) throw stale()
    }, () => retainSources(ctx, state, claim))
    if (!written.ok) return written
  } finally { store.releaseGitOperation(claim) }

  const confirmations = []
  for (const { seq, branch } of batch.sources) {
    try {
      const result = await confirmLocked(ctx, { branch, disposition: 'applied' }, leader.workdir, '', false)
      confirmations.push({ seq, branch, result: result ?? denied(stale()) })
    } catch (error) { confirmations.push({ seq, branch, result: denied(error) }) }
  }
  ctx.ports.pushTask(leader.id)
  ctx.ports.note(leader.id, '按文件应用交付 ' + selections.map(s => '#' + s.seq).join('、')
    + '，写入 ' + written.applied.length + ' 个文件，跳过 ' + skipped.length + ' 个。未暂存、未提交。', ctx.expectedLeader)
  return { ...written, skipped, confirmations }
}

export async function applyDeliveries(ctx: ConfirmDeliveryContext, request: ApplyRequest): Promise<ApplyResult> {
  try { return await locked(ctx, () => applyLocked(ctx, request)) } catch (error) { return denied(error) }
}
