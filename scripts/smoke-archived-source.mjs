import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-archived-source-')))
const root = path.join(tmp, 'repo')
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
const g = (...args) => git(root, ...args)
const put = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text)
const exists = name => fs.existsSync(path.join(root, name))
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.data }

try {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  const gitConfig = path.join(tmp, 'gitconfig')
  fs.writeFileSync(gitConfig, '')
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })
  const outfile = path.join(tmp, 'archived-source.cjs')
  await build({
    stdin: { resolveDir: path.resolve(import.meta.dirname, '..'), contents: `
      export { createWorktree, createWorktreeAtBranch } from './src/main/git'
      export { TaskStore } from './src/main/store'
      export { applyDelivery } from './src/main/git-ui/delivery-apply'
      export { pinDelivery } from './src/main/git-ui/delivery-archive'
      export { guardDirectory } from './src/main/git-ui/guard'
      export { getIntegrations, countPendingIntegrations, reconcileIntegrationRecords, inspectLeaderDelivery, mergeIntegration } from './src/main/git-ui/integration'
      export { GitOutput } from './src/main/git-ui/output'
    ` },
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile
  })
  const { createWorktree, createWorktreeAtBranch, TaskStore, applyDelivery, pinDelivery, guardDirectory,
    getIntegrations, countPendingIntegrations, reconcileIntegrationRecords, inspectLeaderDelivery, mergeIntegration,
    GitOutput } = createRequire(import.meta.url)(outfile)

  fs.mkdirSync(root)
  g('init', '-b', 'main')
  g('config', 'user.name', 'Archive Test')
  g('config', 'user.email', 'archive-test@example.com')
  g('config', 'core.autocrlf', 'false')
  put(root, '.gitignore', '.agentdeck-worktrees/\n')
  put(root, 'layered.txt', 'base value\n')
  put(root, 'removed.txt', 'remove me\n')
  g('add', '.')
  g('commit', '-m', 'base')
  const targetSha = g('rev-parse', 'HEAD')
  const storeDir = path.join(tmp, 'tasks')
  let store = new TaskStore(storeDir)
  const leader = store.create({ title: 'lead', prompt: 'p', workdir: root, backend: 'x' })
  const child = store.create({ title: 'child', prompt: 'p', workdir: root, backend: 'x', parentTaskId: leader.id })
  const name = 'archived_c1'
  const wt = await createWorktree(root, name, 'main', child.id)
  assert.ok(wt)
  const { branch, path: sourcePath } = wt
  const w = (...args) => git(sourcePath, ...args)
  put(sourcePath, 'replay-only.txt', 'leader baseline\n')
  w('add', 'replay-only.txt')
  w('commit', '-m', 'agentdeck: baseline')
  const baseSha = w('rev-parse', 'HEAD')
  const sourceSha = baseSha
  put(sourcePath, 'layered.txt', 'staged value\n')
  w('add', 'layered.txt')
  put(sourcePath, 'layered.txt', 'worktree value\n')
  put(sourcePath, 'added.txt', 'untracked value\n')
  fs.unlinkSync(path.join(sourcePath, 'removed.txt'))

  const archive = await pinDelivery({ root, branch, baseSha, sourceSha, worktreePath: sourcePath })
  assert.equal(archive.dirty, true)
  assert.notEqual(archive.snapshotSha, sourceSha)
  assert.notEqual(archive.indexTreeSha, archive.rawTreeSha)
  assert.equal(g('show', `${archive.indexTreeSha}:layered.txt`), 'staged value')
  assert.equal(g('show', `${archive.snapshotSha}:layered.txt`), 'worktree value')
  const cleanup = { branch, repoDir: root, generationId: wt.metadata.generationId, poolLeaseId: wt.metadata.poolLeaseId,
    runId: 'child-run', status: 'pinned', archive, updatedAt: Date.now() }
  const retry = { [branch]: sourceSha }
  const integration = { branch, targetBranch: 'main', mode: 'fallback_conflict', pendingBranches: [branch], retryHeads: retry }
  store.update(leader.id, { status: 'done', runId: 'leader-run', workVersion: 'leader-version', integration })
  store.update(child.id, { status: 'done', runId: cleanup.runId, workVersion: 'child-version', delegateOwnerRunId: 'leader-run',
    workdir: sourcePath, worktree: { ...wt.metadata, replay: { commitSha: baseSha, files: 1, at: Date.now() } },
    deliveryCleanup: [cleanup] })
  const deps = { get store() { return store }, issueStore: { get: () => undefined }, output: new GitOutput(tmp), runner: {} }
  const gitDir = path.join(root, '.git')
  const item = async mode => {
    const row = ok(await getIntegrations(deps, root, mode)).items.find(row => row.branch === branch)
    assert.ok(row, '归档来源仍出现在列表')
    return row
  }
  const count = () => countPendingIntegrations(root, gitDir, store.list())
  const callback = []
  const reconcile = (ports = deps) => reconcileIntegrationRecords(ports, root, [leader.id, legacy.id], (task, source, proof) => {
    assert.deepEqual(store.get(task.id).integration.workspaceApplied[source], proof, '回收候选必须已持久化')
    callback.push(source)
  })
  const state = () => store.get(leader.id).integration
  const probe = (patch = {}) => inspectLeaderDelivery({
    root, tasks: store.list().map(task => task.id === leader.id ? { ...task, status: 'running' } : task),
    leaderTaskId: leader.id, leaderRunId: 'leader-run', childTaskId: child.id, branch,
    sourceSha, targetBranch: 'main', ...patch
  })
  const writeWorkspace = () => {
    put(root, 'layered.txt', 'worktree value\n')
    put(root, 'added.txt', 'untracked value\n')
    fs.unlinkSync(path.join(root, 'removed.txt'))
  }
  const undoWorkspace = () => {
    g('restore', '--', 'layered.txt', 'removed.txt')
    fs.unlinkSync(path.join(root, 'added.txt'))
  }
  const legacy = store.create({ title: 'legacy', prompt: 'p', workdir: root, backend: 'x' })
  store.update(legacy.id, { status: 'done', integration: {
    branch: 'agentdeck/legacy-missing', targetBranch: 'main', mode: 'fallback_conflict', pendingBranches: ['agentdeck/legacy-missing']
  } })

  // 当真实来源仍在时，即使归档引用失效，也以现场为准。
  g('update-ref', archive.ref, targetSha, archive.snapshotSha)
  assert.equal((await item()).delivery.snapshotSha, archive.snapshotSha)
  g('update-ref', archive.ref, archive.snapshotSha, targetSha)
  writeWorkspace()
  let reads = 0
  const racingStore = {
    get: id => store.get(id), updateIf: (...args) => store.updateIf(...args),
    list: () => {
      if (++reads === 2) store.update(child.id, { workVersion: 'changed-during-reconcile' })
      return store.list()
    }
  }
  assert.ok((await reconcile({ store: racingStore })).has(branch))
  assert.deepEqual(callback, [], '陈旧来源不产生回收候选')
  await reconcile()
  assert.deepEqual(callback, [branch], '真实且稳定的工作树才产生回收候选')
  const measured = state().workspaceApplied[branch]
  store.update(leader.id, { integration: { ...state(), workspaceApplied: { [branch]: {
    ...measured, decision: { kind: 'resolved', reason: 'manual review', at: Date.now(), leaderTaskId: leader.id,
      leaderRunId: 'leader-run', childTaskId: child.id, childRunId: cleanup.runId,
      version: 'a'.repeat(64), workspaceDigest: 'b'.repeat(64) }
  } } } })
  await reconcile()
  assert.deepEqual(callback, [branch], '人工处置记录不产生回收候选')
  undoWorkspace()
  store.update(leader.id, { integration })
  store.flush()
  g('worktree', 'remove', '--force', sourcePath)
  assert.equal(g('rev-parse', `refs/heads/${branch}`), sourceSha)
  assert.ok(!fs.existsSync(sourcePath))
  store = new TaskStore(storeDir)
  assert.equal(store.get(child.id).deliveryCleanup[0].status, 'pinned', '撤树后崩溃由 pinned 覆盖')
  assert.equal(store.get(legacy.id).integration.mode, 'merged_to_base', '无恢复记录的历史缺分支沿用旧销账规则')

  const pending = await item()
  assert.equal(pending.sourceSha, sourceSha)
  assert.equal(pending.worktreePath, undefined)
  assert.equal(pending.delivery.baseSha, baseSha)
  assert.equal(pending.delivery.snapshotSha, archive.snapshotSha)
  assert.equal(pending.delivery.verdict, 'pending')
  assert.equal(pending.delivery.includesUncommitted, true)
  assert.deepEqual(pending.changedFiles.map(file => file.path).sort(), ['added.txt', 'layered.txt', 'removed.txt'])
  assert.equal((await item('summary')).delivery.snapshotSha, archive.snapshotSha)
  assert.equal(await count(), 1)
  assert.deepEqual((await probe()).paths, ['added.txt', 'layered.txt', 'removed.txt'])
  console.log('OK pinned 撤树重启，列表、摘要、统计和领队核对均使用回放基线到归档快照')

  g('branch', 'agentdeck/reused-slot', targetSha)
  const reused = await createWorktreeAtBranch(root, name, 'agentdeck/reused-slot', 'different-owner')
  assert.ok(reused)
  assert.equal(reused.path, sourcePath)
  put(reused.path, 'layered.txt', 'different owner change\n')
  assert.equal((await item()).delivery.snapshotSha, archive.snapshotSha)
  assert.equal((await probe()).status, 'pending')

  const ctx = await guardDirectory(deps, root, store.list(), false)
  const input = { taskId: child.id, dir: root, branch, mode: 'merge', files: ['layered.txt'],
    expectedBaseSha: baseSha, expectedSnapshotSha: archive.snapshotSha }
  const apply = (patch = {}, ports = deps) => applyDelivery(ports, ctx, { ...input, ...patch })
  const blockedApply = async (patch, code = 'stale-ref') => {
    const result = await apply(patch)
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.code, code)
  }
  await blockedApply({ expectedSnapshotSha: sourceSha })
  store.update(child.id, { status: 'running' })
  await blockedApply({}, 'locked-by-task')
  store.update(child.id, { status: 'done' })
  const changingOutput = { record: entry => deps.output.record(entry), backup: async (...args) => {
    const saved = await deps.output.backup(...args)
    store.update(child.id, { workVersion: 'changed-after-backup' })
    return saved
  } }
  const raced = await apply({}, { ...deps, output: changingOutput })
  assert.equal(raced.code, 'stale-ref', JSON.stringify(raced))
  assert.equal(fs.readFileSync(path.join(root, 'layered.txt'), 'utf8'), 'base value\n')
  const index = g('write-tree')
  const applied = ok(await apply())
  assert.deepEqual(applied.applied, ['layered.txt'])
  assert.ok(applied.backupPath && fs.existsSync(applied.backupPath))
  assert.equal(fs.readFileSync(path.join(root, 'layered.txt'), 'utf8'), 'worktree value\n')
  assert.equal(g('write-tree'), index)
  assert.equal(exists('added.txt'), false)
  assert.deepEqual((await probe()).paths, ['added.txt', 'removed.txt'])
  g('worktree', 'remove', '--force', reused.path)
  g('branch', '-d', reused.branch)
  put(root, 'added.txt', 'untracked value\n')
  fs.unlinkSync(path.join(root, 'removed.txt'))
  assert.equal((await probe()).status, 'applied')
  assert.equal((await item('summary')).delivery.workspaceApplied, true)
  assert.equal(await count(), 0)
  assert.ok((await reconcile()).has(branch))
  assert.deepEqual(state().pendingBranches, [branch])
  assert.equal(state().workspaceApplied[branch].snapshotSha, archive.snapshotSha)
  assert.equal(state().workspaceApplied[branch].sourceSha, sourceSha)
  assert.equal(state().retryHeads, undefined)
  assert.deepEqual(callback, [branch], '归档实测不产生回收候选')
  undoWorkspace()
  assert.ok((await reconcile()).has(branch), '真实归档待办也抑制基于 tip 的重试')
  assert.equal(state().workspaceApplied, undefined)
  assert.deepEqual(state().pendingBranches, [branch])
  assert.equal(await count(), 1)
  console.log('OK 复用槽位不影响归档，逐文件应用与撤销更新工作区证据并保留待办')

  const assertUnavailable = async label => {
    const row = await item()
    assert.equal(row.delivery.verdict, 'unknown', label)
    assert.equal(row.needsMerge, true, label)
    assert.equal(row.archived, false, label)
    assert.equal(await count(), 1, label)
    assert.ok((await reconcile()).has(branch), label)
    assert.deepEqual(state().pendingBranches, [branch], label)
    assert.equal(state().retryHeads, undefined, label)
    assert.equal(state().workspaceApplied, undefined, label)
    await blockedApply()
    await assert.rejects(probe(), Error, label)
  }
  g('update-ref', archive.ref, targetSha, archive.snapshotSha)
  await assertUnavailable('恢复引用篡改')
  g('update-ref', archive.ref, archive.snapshotSha, targetSha)
  store.update(child.id, { deliveryCleanup: [{ ...cleanup, archive: undefined }] })
  await assertUnavailable('恢复凭据缺失')
  store.update(child.id, { deliveryCleanup: [cleanup, { ...cleanup, archive: { ...archive, ref: archive.ref + '-other' } }] })
  await assertUnavailable('恢复凭据有歧义')
  store.update(child.id, { deliveryCleanup: [{ ...cleanup, poolLeaseId: 'wrong-lease' }] })
  await assertUnavailable('槽位租约失效')
  store.update(child.id, { deliveryCleanup: [{ ...cleanup, repoDir: tmp }] })
  await assertUnavailable('仓库不匹配')
  const originalTree = store.get(child.id).worktree
  store.update(child.id, { deliveryCleanup: [cleanup], worktree: { ...originalTree, repoDir: tmp } })
  await assertUnavailable('有效 owner 离开原仓库后仍保留原仓库的待办')
  store.update(child.id, { deliveryCleanup: [cleanup], worktree: { ...originalTree, replay: { ...originalTree.replay, commitSha: targetSha } } })
  await assertUnavailable('回放基线不匹配')
  store.update(child.id, { worktree: { ...originalTree, branch: 'agentdeck/another-run' } })
  await assertUnavailable('旧凭据仍能阻断其所属分支在工作树改挂后退回 tip')
  store.update(child.id, { worktree: originalTree, delegateOwnerRunId: 'other-leader-run' })
  await assertUnavailable('有效领队归属失效')
  store.update(child.id, { delegateOwnerRunId: 'leader-run' })
  store.update(child.id, { deliveryCleanup: [cleanup], runId: 'new-run' })
  await assertUnavailable('运行版本失效')
  store.update(child.id, { runId: cleanup.runId })
  g('update-ref', `refs/heads/${branch}`, targetSha, sourceSha)
  await assertUnavailable('分支漂移')
  assert.equal((await item()).sourceSha, sourceSha)
  g('branch', '-D', branch)
  await assertUnavailable('分支缺失仍保留待办')
  g('branch', branch, sourceSha)
  const foreignCheckout = await createWorktreeAtBranch(root, name, branch, 'different-owner')
  assert.ok(foreignCheckout)
  await assertUnavailable('同一分支已检出到复用后的外部所有者')
  g('worktree', 'remove', '--force', foreignCheckout.path)
  let wrote = false
  const merge = await mergeIntegration({ ...deps, runner: { mergeTaskToBase: async (_taskId, options) => {
    await options.beforeMerge()
    wrote = true
    return { ok: true }
  } } }, { taskId: leader.id, expectedSourceBranch: branch, expectedSourceSha: sourceSha, expectedTargetSha: targetSha }, async () => {})
  assert.equal(merge.code, 'stale-ref', JSON.stringify(merge))
  assert.equal(wrote, false)
  console.log('OK 篡改、凭据缺失、歧义、租约和运行换代、分支漂移与删除均保留待办并阻止应用')

  writeWorkspace()
  g('add', '-A')
  g('commit', '-m', 'land archived source contents')
  assert.equal((await probe()).status, 'landed')
  assert.equal((await item()).delivery.verdict, 'landed')
  await reconcile()
  assert.equal(state().mode, 'merged_to_base')
  assert.equal(state().pendingBranches, undefined)
  assert.equal(g('rev-parse', `refs/heads/${branch}`), sourceSha)
  assert.deepEqual(callback, [branch])
  console.log('OK 只有归档快照的内容实际进入目标提交后才销账')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
