#!/usr/bin/env node
// 交付保护与维护回写定点验证（临时真实 Git 仓库，零注入）：
// 1) shouldKeepTaskWorktree 交付保护——merged_to_base 携带的 pendingBranches/heldBranches/
//    workspaceApplied/retryHeads、deliveryCleanup 未收口（pinned/retained/failed）、转接待核对
//    （deliveryHandoff pending_review）→ 清扫一律保留分支与现场；
//    dismissed / 无信号正常过期 / 死亡池条目照旧回收（对照）。
// 2) cleanRepoWorktrees 维护回写——事务内重读最新任务并严格核对 owner/仓库/路径/分支/世代/
//    poolLeaseId：同世代不同租约的复用槽位不串写旧单，清扫期间并发改绑不覆盖；
//    自有清理状态照常回写（正常对照）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-delivery-maintenance-'))

const load = async (file, name) => {
  const outfile = path.join(temp, `${name}.cjs`)
  await build({ entryPoints: [path.join(root, file)], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}

const [git, { TaskStore }, maintenance, { IssueStore }, { TaskService }, { sweepExpiredIssues }] = await Promise.all([
  load('src/main/git.ts', 'git'),
  load('src/main/store.ts', 'store'),
  load('src/main/worktree-maintenance.ts', 'maintenance'),
  load('src/main/issue-store.ts', 'issues'),
  load('src/main/task-service.ts', 'service'),
  load('src/main/retention.ts', 'retention')
])

const runGit = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim()
const sidecarFile = (repo, name) => path.join(repo, '.agentdeck-worktrees', '.metadata', `${name}.json`)
const writeSidecar = (repo, name, metadata) => {
  fs.mkdirSync(path.dirname(sidecarFile(repo, name)), { recursive: true })
  fs.writeFileSync(sidecarFile(repo, name), JSON.stringify(metadata, null, 2))
}
const readSidecar = (repo, name) => JSON.parse(fs.readFileSync(sidecarFile(repo, name), 'utf8'))

/** 独立临时仓库 + 真实 TaskStore；基线提交一枚，分支名避开 agentdeck/task-*（排除 isIntegrationBranch 兜底干扰）。 */
const fixture = (name) => {
  const repo = path.join(temp, name, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  runGit(repo, 'init', '-q', '-b', 'main')
  runGit(repo, 'config', 'user.email', 'smoke@example.com')
  runGit(repo, 'config', 'user.name', 'AgentDeck Smoke')
  fs.writeFileSync(path.join(repo, 'result.txt'), 'base\n')
  runGit(repo, 'add', '.')
  runGit(repo, 'commit', '-qm', 'base')
  const store = new TaskStore(path.join(temp, name, 'data'))
  return { repo, store }
}

const createTask = (store, title, repo, parentTaskId) =>
  store.create({ title, prompt: 'work', workdir: repo, backend: 'fake', agentId: 'w', ...(parentTaskId ? { parentTaskId } : {}) })
const finishTask = (store, id, patch = {}) => store.update(id, { status: 'done', attempt: 1, result: 'delivered', ...patch })

/** 建一棵带独立交付提交的托管树：返回 { name, path, branch, head, metadata }。 */
const deliveredTree = async (repo, name, ownerTaskId) => {
  const created = await git.createWorktree(repo, name, 'main', ownerTaskId)
  assert.ok(created, `fixture tree ${name} created`)
  fs.writeFileSync(path.join(created.path, 'result.txt'), `delivered ${name}\n`)
  runGit(created.path, 'add', '-A')
  runGit(created.path, 'commit', '-qm', `deliver ${name}`)
  return { name, path: created.path, branch: created.branch, head: runGit(created.path, 'rev-parse', 'HEAD'), metadata: created.metadata }
}

const cleanWith = (repo, store, sweep, options = {}) => maintenance.cleanRepoWorktrees(
  { store, releaseWorktreeSessions: async () => true },
  repo, sweep, options
)
/** 启动/定时维护语义：sweepWorktrees（maxAgeMs 默认 0）。 */
const maintenanceSweep = (repo, store) => cleanWith(repo, store, git.sweepWorktrees)

try {
  // ---- 1. 交付保护：merged_to_base 携带 pendingBranches + workspaceApplied（撤销恢复权）----
  {
    const { repo, store } = fixture('mtb-pending')
    const child = createTask(store, 'child', repo)
    const tree = await deliveredTree(repo, 'mtb_pending_c1', child.id)
    finishTask(store, child.id, { workdir: tree.path, worktree: tree.metadata })
    const leader = createTask(store, 'leader', repo)
    // 冲突后领队手工落地：workspaceApplied 只证明工作区有交付，pendingBranches 保留撤销恢复权
    finishTask(store, leader.id, {
      integration: { mode: 'merged_to_base', targetBranch: 'main', branch: 'main', pendingBranches: [tree.branch],
        workspaceApplied: { [tree.branch]: { sourceSha: tree.head, snapshotSha: tree.head, baseSha: tree.metadata.baseSha, targetBranch: 'main', targetSha: tree.head } } }
    })
    const kept = git.shouldKeepTaskWorktree(store.list(), repo, child.id, tree.metadata)
    assert.equal(kept, true, 'T1 merged_to_base 携带 pendingBranches 时 keep 判定必须为 true')
    const report = await maintenanceSweep(repo, store)
    assert.equal(report.removed.includes(tree.name), false, 'T1 待撤销恢复的分支树不得被维护清扫移除')
    assert.equal(await git.branchExists(repo, tree.branch), true, 'T1 撤销恢复权所在的源分支必须保留')
    console.log('PASS T1 merged_to_base pendingBranches/workspaceApplied 撤销恢复权保留')
  }

  // ---- 2. 交付保护：heldBranches 待人工决定去留（merged_to_base 也会携带）----
  {
    const { repo, store } = fixture('mtb-held')
    const child = createTask(store, 'child', repo)
    const tree = await deliveredTree(repo, 'held_pending_c2', child.id)
    finishTask(store, child.id, { workdir: tree.path, worktree: tree.metadata })
    const leader = createTask(store, 'leader', repo)
    finishTask(store, leader.id, {
      integration: { mode: 'merged_to_base', targetBranch: 'main', branch: 'main',
        heldBranches: [{ branch: tree.branch, reason: 'rejected', taskId: child.id }] }
    })
    const report = await maintenanceSweep(repo, store)
    assert.equal(report.removed.includes(tree.name), false, 'T2 待人工决定去留的 held 分支树不得被清扫移除')
    assert.equal(await git.branchExists(repo, tree.branch), true, 'T2 held 分支必须保留')
    console.log('PASS T2 heldBranches 待决定去留保留')
  }

  // ---- 3. 交付保护：retryHeads 审核来源（可自动重试合入的分支）----
  {
    const { repo, store } = fixture('mtb-retry')
    const child = createTask(store, 'child', repo)
    const tree = await deliveredTree(repo, 'retry_source_c3', child.id)
    finishTask(store, child.id, { workdir: tree.path, worktree: tree.metadata })
    const leader = createTask(store, 'leader', repo)
    finishTask(store, leader.id, {
      integration: { mode: 'merged_to_base', targetBranch: 'main', branch: 'main', retryHeads: { [tree.branch]: tree.head } }
    })
    const report = await maintenanceSweep(repo, store)
    assert.equal(report.removed.includes(tree.name), false, 'T3 可自动重试合入的审核来源树不得被清扫移除')
    assert.equal(await git.branchExists(repo, tree.branch), true, 'T3 审核来源分支必须保留')
    console.log('PASS T3 retryHeads 审核来源保留')
  }

  // ---- 4. 交付保护：deliveryCleanup 未收口（pinned/retained/failed 保留，removed/pooled 放行）----
  {
    const { repo, store } = fixture('archive-cleanup')
    const now = Date.now()
    const childPin = createTask(store, 'pin', repo)
    const pinned = await deliveredTree(repo, 'archive_pin_c4', childPin.id)
    finishTask(store, childPin.id, { workdir: pinned.path, worktree: pinned.metadata,
      deliveryCleanup: [{ branch: pinned.branch, status: 'pinned', updatedAt: now }] })
    const childFail = createTask(store, 'fail', repo)
    const failed = await deliveredTree(repo, 'archive_fail_c4', childFail.id)
    finishTask(store, childFail.id, { workdir: failed.path, worktree: failed.metadata,
      deliveryCleanup: [{ branch: failed.branch, status: 'failed', reason: 'archive write failed', updatedAt: now }] })
    const childDone = createTask(store, 'done', repo)
    const removed = await deliveredTree(repo, 'archive_done_c4', childDone.id)
    finishTask(store, childDone.id, { workdir: removed.path, worktree: removed.metadata,
      deliveryCleanup: [{ branch: removed.branch, status: 'removed', updatedAt: now }] })
    const report = await maintenanceSweep(repo, store)
    assert.equal(report.removed.includes(pinned.name), false, 'T4 pinned 归档凭据未收口的树不得被清扫移除')
    assert.equal(await git.branchExists(repo, pinned.branch), true, 'T4 pinned 分支必须保留')
    assert.equal(report.removed.includes(failed.name), false, 'T4 归档失败保留（failed）的树不得被清扫移除')
    assert.equal(await git.branchExists(repo, failed.branch), true, 'T4 failed 分支必须保留')
    assert.equal(report.removed.includes(removed.name), true, 'T4 已收口（removed）的交付记录不再阻挡正常回收')
    assert.equal(await git.branchExists(repo, removed.branch), false, 'T4 已收口分支随树正常删除')
    console.log('PASS T4 deliveryCleanup 未收口保留、已收口放行')
  }

  // ---- 5. 交付保护：转接待核对（deliveryHandoff pending_review 的源分支）----
  {
    const { repo, store } = fixture('transfer-review')
    const fromLeader = createTask(store, 'from-leader', repo)
    finishTask(store, fromLeader.id)
    const child = createTask(store, 'child', repo, fromLeader.id)
    const tree = await deliveredTree(repo, 'xfer_review_c5', child.id)
    finishTask(store, child.id, { workdir: tree.path, worktree: tree.metadata,
      deliveryHandoff: { ownerTaskId: fromLeader.id, fromTaskId: child.id, childRunId: 'run_c5', childVersion: 'a'.repeat(64), transferredAt: Date.now(), state: 'pending_review' } })
    const report = await maintenanceSweep(repo, store)
    assert.equal(report.removed.includes(tree.name), false, 'T5 转接待核对的源树不得被清扫移除')
    assert.equal(await git.branchExists(repo, tree.branch), true, 'T5 待核对源分支必须保留')
    console.log('PASS T5 转接待核对源分支保留')
  }

  // ---- 6. 对照：dismissed 显式弃用 + 无信号正常过期照旧回收 ----
  {
    const { repo, store } = fixture('dismissed-expiry')
    const childPlain = createTask(store, 'plain', repo)
    const plain = await deliveredTree(repo, 'plain_c6', childPlain.id)
    finishTask(store, childPlain.id, { workdir: plain.path, worktree: plain.metadata })
    const childDrop = createTask(store, 'drop', repo)
    const dropped = await deliveredTree(repo, 'dismissed_c6', childDrop.id)
    finishTask(store, childDrop.id, { workdir: dropped.path, worktree: dropped.metadata })
    const leader = createTask(store, 'leader', repo)
    finishTask(store, leader.id, {
      integration: { mode: 'dismissed', dismissedAt: Date.now(), targetBranch: 'main', branch: 'main',
        pendingBranches: [dropped.branch], workspaceApplied: { [dropped.branch]: { sourceSha: dropped.head, snapshotSha: dropped.head, baseSha: dropped.metadata.baseSha, targetBranch: 'main', targetSha: dropped.head } } }
    })
    const report = await maintenanceSweep(repo, store)
    assert.equal(report.removed.includes(plain.name), true, 'T6 无任何交付信号的终态树按正常过期回收')
    assert.equal(await git.branchExists(repo, plain.branch), false, 'T6 无信号终态分支随树删除')
    assert.equal(report.removed.includes(dropped.name), true, 'T6 dismissed 弃用的集成记录不构成保留理由')
    assert.equal(await git.branchExists(repo, dropped.branch), false, 'T6 dismissed 后源分支正常回收')
    console.log('PASS T6 dismissed 与无信号正常过期照旧回收')
  }

  // ---- 7. 对照：死亡池条目照旧回收（只减目录不删分支），回写跳过池条目 ----
  {
    const { repo, store } = fixture('dead-pool')
    const child = createTask(store, 'child', repo)
    const tree = await deliveredTree(repo, 'pool_dead_c7', child.id)
    finishTask(store, child.id)
    // 模拟上一进程死亡后的池侧车：owner=池标记、pooled、池属主进程已死
    const deadChild = spawn(process.execPath, ['-e', ''])
    await new Promise((resolve) => deadChild.on('exit', resolve))
    const deadInstance = process.platform === 'win32' ? '9000000000000000000' : 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:1234'
    writeSidecar(repo, tree.name, { ...tree.metadata, ownerTaskId: git.WORKTREE_POOL_OWNER, cleanupStatus: 'pooled', poolProcess: { pid: deadChild.pid, instance: deadInstance } })
    const report = await maintenanceSweep(repo, store)
    assert.equal(report.removed.includes(tree.name), true, 'T7 死亡池条目照旧回收目录')
    assert.equal(fs.existsSync(tree.path), false, 'T7 死亡池目录已移除')
    assert.equal(await git.branchExists(repo, tree.branch), true, 'T7 池条目回收不删上一任务的待集成分支')
    assert.equal(store.list().some((task) => task.worktree?.cleanupStatus === 'pooled'), false, 'T7 回写不把池条目元数据写进任何任务')
    console.log('PASS T7 死亡池照旧回收且回写跳过池条目')
  }

  // ---- 8. 回写：同世代不同租约的复用槽位不串写旧单 ----
  {
    const { repo, store } = fixture('lease-reuse')
    const nextOwner = createTask(store, 'next', repo)   // 后建单先建树：让旧路径配对解析到旧单（复现串写方向）
    const oldOwner = createTask(store, 'old', repo)
    const slot = await deliveredTree(repo, 'reuse_slot_c8', nextOwner.id)
    const reused = { ...slot.metadata, ownerTaskId: nextOwner.id, poolLeaseId: 'lease-reuse-2', cleanupStatus: 'active', createdAt: Date.now() }
    writeSidecar(repo, slot.name, reused)
    finishTask(store, nextOwner.id, { workdir: slot.path, worktree: reused })
    // 旧单登记停在复用前的旧凭据（无 poolLeaseId、cleanupStatus retained）
    finishTask(store, oldOwner.id, { worktree: { ...slot.metadata, ownerTaskId: oldOwner.id, cleanupStatus: 'retained', cleanupReason: 'stale' } })
    const report = await cleanWith(repo, store, git.pruneWorktrees, { maxAgeMs: 24 * 60 * 60 * 1000 })
    const oldAfter = store.get(oldOwner.id)
    assert.equal(oldAfter.worktree.poolLeaseId ?? undefined, undefined, 'T8 旧单不得被写入复用槽位的新租约')
    assert.equal(oldAfter.worktree.cleanupStatus, 'retained', 'T8 旧单登记保持原样')
    assert.equal(oldAfter.worktree.ownerTaskId, oldOwner.id, 'T8 旧单 owner 不被复用槽位元数据改写')
    const nextAfter = store.get(nextOwner.id)
    assert.equal(nextAfter.worktree.poolLeaseId, 'lease-reuse-2', 'T8 新主登记保持原样')
    assert.equal(report.removed.length, 0, 'T8 保留窗口内无树被移除（仅验证回写）')
    console.log('PASS T8 同世代不同租约不串写旧单')
  }

  // ---- 9. 回写：自有清理状态照常同步（严格核对不误伤正常回写）----
  {
    const { repo, store } = fixture('writeback-sync')
    const child = createTask(store, 'child', repo)
    const tree = await deliveredTree(repo, 'sync_c9', child.id)
    finishTask(store, child.id, { workdir: tree.path, worktree: tree.metadata })
    fs.writeFileSync(path.join(tree.path, 'dirty.txt'), 'uncommitted\n')  // 脏树 → 清扫保留并留痕
    const report = await maintenanceSweep(repo, store)
    assert.equal(report.removed.includes(tree.name), false, 'T9 脏树保留')
    const after = store.get(child.id)
    assert.equal(after.worktree.cleanupStatus, 'retained', 'T9 磁盘清理状态回写到任务登记')
    assert.equal(after.worktree.cleanupReason, 'uncommitted changes', 'T9 回写带保留原因')
    assert.equal(after.worktree.generationId, tree.metadata.generationId, 'T9 回写不改变世代凭据')
    console.log('PASS T9 自有清理状态照常回写')
  }

  // ---- 10. 回写：清扫期间并发改绑不覆盖（重读最新任务）----
  {
    const { repo, store } = fixture('concurrent-rebind')
    const child = createTask(store, 'child', repo)
    const tree = await deliveredTree(repo, 'rebind_c10', child.id)
    finishTask(store, child.id, { workdir: tree.path, worktree: tree.metadata })
    fs.writeFileSync(path.join(tree.path, 'dirty.txt'), 'uncommitted\n')
    // 清扫是异步窗口：sweep 启动前另一流程把该树改绑到新分支（重写任务登记）
    const wrappedSweep = async (repoDir, keepTask, opts) => {
      const current = store.get(child.id)
      store.update(child.id, { worktree: { ...current.worktree, branch: 'agentdeck/rebind_new_c10' } })
      return git.sweepWorktrees(repoDir, keepTask, opts)
    }
    await cleanWith(repo, store, wrappedSweep, {})
    const after = store.get(child.id)
    assert.equal(after.worktree.branch, 'agentdeck/rebind_new_c10', 'T10 清扫窗口内的并发改绑不被回写覆盖')
    assert.equal(after.worktree.cleanupStatus, 'active', 'T10 并发改绑后的登记不被旧磁盘状态回写')
    console.log('PASS T10 清扫中并发改绑不覆盖')

  // ---- 11. 仍有交付的普通子单：无合入落点记录则保留，已记录 mergedIntoBranch 即证明可清 ----
  {
    const { repo, store } = fixture('delivered-plain')
    const childPin = createTask(store, 'pin', repo)
    const pinned = await deliveredTree(repo, 'deliv_pin_c11', childPin.id)
    finishTask(store, childPin.id, { workdir: pinned.path, worktree: pinned.metadata, gitDiff: 'diff --git a/result.txt', gitStat: ' 1 file changed' })
    const childMerged = createTask(store, 'merged', repo)
    const merged = await deliveredTree(repo, 'deliv_merged_c11', childMerged.id)
    finishTask(store, childMerged.id, { workdir: merged.path, worktree: { ...merged.metadata, mergedIntoBranch: 'main', mergedAt: Date.now() }, gitDiff: 'diff --git a/result.txt' })
    const report = await maintenanceSweep(repo, store)
    assert.equal(report.removed.includes(pinned.name), false, 'T11 有交付凭证且无合入落点的普通子树不得被普通维护移除')
    assert.equal(await git.branchExists(repo, pinned.branch), true, 'T11 未证明可清的交付分支必须保留')
    assert.equal(report.removed.includes(merged.name), true, 'T11 登记已有 mergedIntoBranch 落点的子树按正常过期回收')
    assert.equal(await git.branchExists(repo, merged.branch), false, 'T11 已证明可清的分支随树删除')
    console.log('PASS T11 仍有交付的普通子单保留、已合入落点放行')
  }

  // ---- 12. 人工保留：任务登记 manualKeep 独立于磁盘 sidecar 生效，解除后照常回收 ----
  {
    const { repo, store } = fixture('manual-keep')
    const child = createTask(store, 'child', repo)
    const tree = await deliveredTree(repo, 'manual_keep_c12', child.id)
    finishTask(store, child.id, { workdir: tree.path, worktree: { ...tree.metadata, manualKeep: true } })
    const first = await maintenanceSweep(repo, store)
    assert.equal(first.removed.includes(tree.name), false, 'T12 任务登记 manualKeep 保留现场')
    assert.equal(fs.existsSync(tree.path), true, 'T12 现场仍在盘上')
    store.update(child.id, { worktree: { ...store.get(child.id).worktree, manualKeep: false } })
    const second = await maintenanceSweep(repo, store)
    assert.equal(second.removed.includes(tree.name), true, 'T12 解除人工保留后照常回收')
    console.log('PASS T12 人工保留凭据生效与解除')
  }

  // ---- 13. 未消费审核来源：deliveryReview.sources 键在即保留，领队消费（清空）后放行 ----
  {
    const { repo, store } = fixture('review-sources')
    const child = createTask(store, 'child', repo)
    const tree = await deliveredTree(repo, 'review_src_c13', child.id)
    finishTask(store, child.id, { workdir: tree.path, worktree: tree.metadata })
    const leader = createTask(store, 'leader', repo)
    finishTask(store, leader.id, {
      deliveryReview: { verdict: 'pass', childRunId: 'run_c13', reviewerRunId: 'run_lead', at: Date.now(), sources: { [tree.branch]: tree.head }, targetBranch: 'main' }
    })
    const first = await maintenanceSweep(repo, store)
    assert.equal(first.removed.includes(tree.name), false, 'T13 未消费审核来源的源树不得被清扫移除')
    assert.equal(await git.branchExists(repo, tree.branch), true, 'T13 未消费来源分支必须保留')
    store.update(leader.id, { deliveryReview: { verdict: 'pass', childRunId: 'run_c13', reviewerRunId: 'run_lead', at: Date.now(), sources: {}, targetBranch: 'main' } })
    const second = await maintenanceSweep(repo, store)
    assert.equal(second.removed.includes(tree.name), true, 'T13 来源被消费（清空）后照常回收')
    console.log('PASS T13 deliveryReview.sources 未消费保留、已消费放行')
  }

  // ---- 14. 联合攻坚依赖：攻坚根未收口保留成员/来源树，收口（delivered）后放行 ----
  {
    const { repo, store } = fixture('collab-guard')
    const root = createTask(store, 'collab-root', repo)
    finishTask(store, root.id)
    const source = createTask(store, 'source', repo, root.id)
    const sourceTree = await deliveredTree(repo, 'collab_src_c14', source.id)
    finishTask(store, source.id, { workdir: sourceTree.path, worktree: sourceTree.metadata })
    const worker = createTask(store, 'worker', repo, root.id)
    const workerTree = await deliveredTree(repo, 'collab_worker_c14', worker.id)
    finishTask(store, worker.id, { workdir: workerTree.path, worktree: workerTree.metadata,
      teamCollabRef: { rootTaskId: root.id, groupId: 'cap1', planVersion: 1, role: 'worker' } })
    finishTask(store, root.id, {
      teamCollab: { version: 1, mode: { mode: 'manual', captainIds: ['cap1'], plan: { groups: [], coordinatorScope: [], sharedFiles: [] } },
        captainIds: ['cap1'], planVersion: 1, groups: [], reviews: [], status: 'active',
        intents: [{ kind: 'integrate', ownerTaskId: root.id, ownerRunId: 'run_root', sourceTaskId: source.id, sourceSha: sourceTree.head, targetSha: sourceTree.head, baseSha: sourceTree.metadata.baseSha }] }
    })
    const first = await maintenanceSweep(repo, store)
    assert.equal(first.removed.includes(sourceTree.name), false, 'T14 攻坚根 intents 点名的来源树不得被清扫移除')
    assert.equal(first.removed.includes(workerTree.name), false, 'T14 未收口攻坚根下的成员树不得被清扫移除')
    assert.equal(git.shouldKeepTaskWorktree(store.list(), repo, root.id, sourceTree.metadata), true, 'T14 攻坚根本身的树保留')
    store.update(root.id, { teamCollab: { ...store.get(root.id).teamCollab, status: 'delivered' } })
    const second = await maintenanceSweep(repo, store)
    assert.equal(second.removed.includes(sourceTree.name), true, 'T14 攻坚收口后来源树照常回收')
    assert.equal(second.removed.includes(workerTree.name), true, 'T14 攻坚收口后成员树照常回收')
    console.log('PASS T14 联合攻坚依赖保留与收口放行')
  }

  // ---- 15. 过期清退（sweepExpiredIssues）：heldBranches / 未收口 deliveryCleanup / 他单未消费来源引用挡清退，无信号过期照旧 ----
  {
    const { repo, store } = fixture('retention-guard')
    const issues = new IssueStore(path.join(temp, 'retention-guard', 'data'))
    const service = new TaskService({ store, issueStore: issues })
    const DAY = 86_400_000
    const expiredAt = Date.now() - 40 * DAY
    const makeExpired = (title, patch = {}) => {
      const task = createTask(store, title, repo)
      store.update(task.id, { status: 'done', attempt: 1, result: 'ok', createdAt: expiredAt, endedAt: expiredAt + 1000, ...patch })
      return store.get(task.id)
    }
    const plainExpired = makeExpired('plain-expired')
    const heldExpired = makeExpired('held-expired', {
      integration: { mode: 'merged_to_base', targetBranch: 'main', branch: 'main', heldBranches: [{ branch: 'agentdeck/held_elsewhere', reason: 'rejected', taskId: 't_held_child' }] }
    })
    const cleanupExpired = makeExpired('cleanup-expired', {
      deliveryCleanup: [{ branch: 'agentdeck/pinned_elsewhere', status: 'pinned', updatedAt: Date.now() }]
    })
    const sourceChild = makeExpired('source-child', { worktree: { ownerTaskId: 'pending', generationId: 'gen-t15', repoDir: repo, path: path.join(repo, '.agentdeck-worktrees', 'src_c15'), branch: 'agentdeck/src_c15', baseSha: '0'.repeat(40), createdAt: expiredAt, cleanupStatus: 'active' } })
    const freshLeader = createTask(store, 'fresh-leader', repo)
    store.update(freshLeader.id, { status: 'done', attempt: 1, result: 'ok', createdAt: Date.now() - 2 * DAY, endedAt: Date.now() - 2 * DAY,
      deliveryReview: { verdict: 'pass', childRunId: 'run_c15', reviewerRunId: 'run_lead', at: Date.now(), sources: { [sourceChild.worktree.branch]: sourceChild.worktree.baseSha }, targetBranch: 'main' } })
    const report = await sweepExpiredIssues({
      store, issueStore: issues, taskService: service,
      activeGoalIssueIds: () => new Set(), activeMeetingIssueIds: () => new Set(),
      forget: () => {}, eventLog: { append: () => {} }
    }, 30)
    assert.equal(store.get(plainExpired.id), undefined, 'T15 无信号过期任务按原约定清退')
    assert.ok(store.get(heldExpired.id), 'T15 携带 heldBranches 的过期任务不得清退')
    assert.ok(store.get(cleanupExpired.id), 'T15 未收口 deliveryCleanup（pinned）的过期任务不得清退')
    assert.ok(store.get(sourceChild.id), 'T15 他单未消费审核来源仍引用其分支：唯一恢复索引不得清退')
    assert.ok(store.get(freshLeader.id), 'T15 未过期领队不受影响')
    assert.equal(report.deletedTasks, 1, 'T15 仅无信号任务被清退')
    assert.ok(fs.existsSync(path.join(temp, 'retention-guard', 'data', 'tasks', heldExpired.id)), 'T15 被保护任务记录完整保留')
    console.log('PASS T15 过期清退交付保护与无信号照旧清退')
  }
  }

  console.log('PASS smoke-delivery-maintenance 全部通过')
} catch (error) {
  console.error('FAIL smoke-delivery-maintenance:', error)
  console.error(`(临时现场保留：${temp})`)
  process.exitCode = 1
} finally {
  if (!process.exitCode) fs.rmSync(temp, { recursive: true, force: true })
}
// 冒烟末尾显式退出：断言全过后挂起的句柄（TaskStore flush 计时器等）不得阻塞进程
process.exit(process.exitCode || 0)
