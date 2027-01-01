// 待合入队列：两个 issue 互不阻挡、重叠解除后自动合入、内容核对销账、分支变化不自动合入。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-merge-queue-'))
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text)
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8')
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

try {
  const outfile = path.join(temp, 'bundle.cjs')
  // 模拟 Git 探测超时：普通查询此时返回空串，看起来像分支不存在
  const probeGate = {
    name: 'probe-gate',
    setup(builder) {
      const source = path.join(root, 'src/main/git.ts')
      builder.onResolve({ filter: /^\.\/git$/ }, args => /[\\/]auto-merge\.ts$/.test(args.importer) ? { path: 'git', namespace: 'probe-gate' } : undefined)
      builder.onResolve({ filter: /.*/, namespace: 'probe-gate' }, () => ({ path: source }))
      builder.onLoad({ filter: /.*/, namespace: 'probe-gate' }, () => ({ loader: 'js', contents: `
        import * as real from ${JSON.stringify(source)}
        export * from ${JSON.stringify(source)}
        export const branchExists = async (dir, name) => globalThis.__probeDown === name ? false : real.branchExists(dir, name)
        export const probeBranchExists = async (dir, name) => globalThis.__probeDown === name ? { ok: false, reason: 'probe timed out' } : real.probeBranchExists(dir, name)
      ` }))
    }
  }
  await build({
    stdin: {
      contents: [
        "export { TaskStore } from './src/main/store'",
        "export { visibleIntegration, pendingDeliveryBranches } from './src/shared/workspace-delivery'",
        "export { MergeQueue } from './src/main/merge-queue'",
        "export { openDeliveriesNotice } from './src/main/runner/open-deliveries'",
        "export { mergeBranchIntoWorkdir } from './src/main/git'",
        "export { RunBaseMergeTracker, carryPendingIntegration, mergeTaskIntegrationToBase, retryPendingIntegrationBranchToBase } from './src/main/auto-merge'",
        "export { mergeDeliveries, readReviewSources, childSources } from './src/main/delivery-merge'",
        "export { deliveryVersion } from './src/main/delivery-handoff'",
        "export { withRepoWriteLock } from './src/main/git-ui/lock'",
        "export { dismissIntegration } from './src/main/git-ui/integration'",
        "export { countPendingIntegrations, reconcileIntegrationRecords } from './src/main/git-ui/integration'",
        "export { buildOpenDeliveriesNotice } from './src/main/prompts/host'"
      ].join('\n'),
      resolveDir: root, loader: 'ts'
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent', plugins: [probeGate]
  })
  const api = createRequire(import.meta.url)(outfile)

  let seq = 0
  const fixture = () => {
    const base = path.join(temp, `case-${++seq}`)
    const repo = path.join(base, 'repo')
    fs.mkdirSync(repo, { recursive: true })
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'config', 'user.email', 'smoke@agentdeck.local')
    git(repo, 'config', 'user.name', 'Smoke')
    git(repo, 'config', 'core.autocrlf', 'false')
    for (const file of ['a.txt', 'b.txt', 'c.txt']) write(repo, file, 'base\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'base')
    const store = new api.TaskStore(path.join(base, 'data'))
    const calls = []
    let enabled = true
    const ports = { store, pushTask() {}, note() {} }
    const queue = new api.MergeQueue({
      store, enabled: () => enabled,
      merge: (id, options) => { calls.push(id); return api.mergeTaskIntegrationToBase(ports, id, options) }
    })
    const branch = (name, files) => {
      git(repo, 'checkout', '-q', '-b', name)
      for (const [file, text] of Object.entries(files)) write(repo, file, text)
      git(repo, 'add', '-A')
      git(repo, 'commit', '-qm', name)
      git(repo, 'checkout', '-q', 'main')
      return git(repo, 'rev-parse', name)
    }
    const task = (title, integration) => {
      const created = store.create({ title, prompt: title, workdir: repo, backend: 'smoke' })
      store.update(created.id, { status: 'done', endedAt: Date.now(), integration: { targetBranch: 'main', mode: 'fallback_dirty', ...integration } })
      return created.id
    }
    return { repo, store, queue, calls, branch, task, setEnabled: value => { enabled = value } }
  }
  const exists = (repo, name) => git(repo, 'branch', '--list', name) !== ''

  {
    const { repo, branch } = fixture()
    branch('agentdeck/one', { 'a.txt': 'one\n' })
    branch('agentdeck/two', { 'b.txt': 'two\n' })
    branch('agentdeck/three', { 'a.txt': 'three\n' })
    write(repo, 'c.txt', 'staged by user\n')
    git(repo, 'add', 'c.txt')
    assert.equal((await api.mergeBranchIntoWorkdir(repo, 'agentdeck/one', { taskId: 'issue-1' })).ok, true)
    const second = await api.mergeBranchIntoWorkdir(repo, 'agentdeck/two', { taskId: 'issue-2' })
    assert.equal(second.ok, true, second.message)
    assert.deepEqual([read(repo, 'a.txt'), read(repo, 'b.txt'), read(repo, 'c.txt')], ['one\n', 'two\n', 'staged by user\n'])
    assert.equal(git(repo, 'diff', '--cached', '--name-only'), 'c.txt')
    const third = await api.mergeBranchIntoWorkdir(repo, 'agentdeck/three', { taskId: 'issue-3' })
    assert.equal(third.dirty, true)
    assert.deepEqual(third.overlapFiles, ['a.txt'])
    assert.equal(read(repo, 'a.txt'), 'one\n')
    console.log('OK 不重叠的 issue 依次合入，暂存区原样保留，同文件才停下')
  }

  {
    const { repo, store, queue, calls, branch, task } = fixture()
    const name = 'agentdeck/wait'
    const id = task('wait', { branch: name, pendingBranches: [name], retryHeads: { [name]: branch(name, { 'a.txt': 'delivered\n' }) } })
    write(repo, 'a.txt', 'other issue\n')
    await queue.run()
    assert.equal(read(repo, 'a.txt'), 'other issue\n')
    assert.deepEqual(store.get(id).integration.pendingBranches, [name])
    const tried = calls.length
    await queue.run()
    assert.equal(calls.length, tried, '仓库未变化时不重复尝试')
    git(repo, 'restore', 'a.txt')
    await queue.run()
    assert.equal(read(repo, 'a.txt'), 'delivered\n')
    assert.equal(store.get(id).integration.mode, 'merged_to_base')
    assert.equal(exists(repo, name), false)
    console.log('OK 重叠解除后自动合入并清理分支')
  }

  {
    const { repo, store, queue, calls, branch, task, setEnabled } = fixture()
    const moved = 'agentdeck/moved', landed = 'agentdeck/landed', held = 'agentdeck/held', off = 'agentdeck/off'
    const old = branch(moved, { 'a.txt': 'v1\n' })
    git(repo, 'checkout', '-q', moved)
    write(repo, 'a.txt', 'v2\n')
    git(repo, 'commit', '-qam', 'later')
    git(repo, 'checkout', '-q', 'main')
    const movedId = task('moved', { branch: moved, pendingBranches: [moved], retryHeads: { [moved]: old } })
    const landedHead = branch(landed, { 'b.txt': 'landed\n' })
    write(repo, 'b.txt', 'landed\n')
    git(repo, 'commit', '-qam', 'user commit')
    const landedId = task('landed', { branch: landed, pendingBranches: [landed], retryHeads: { [landed]: landedHead } })
    const goneId = task('gone', { branch: 'agentdeck/gone', pendingBranches: ['agentdeck/gone'] })
    branch(held, { 'c.txt': 'rejected\n' })
    const heldId = task('held', { mode: 'merged_to_base', branch: 'main', heldBranches: [{ branch: held, reason: 'rejected', taskId: 'x' }] })
    await queue.run()
    assert.deepEqual(store.get(movedId).integration.pendingBranches, [moved])
    assert.equal(read(repo, 'a.txt'), 'base\n')
    for (const id of [landedId, goneId]) {
      assert.equal(store.get(id).integration.mode, 'merged_to_base')
      assert.equal(store.get(id).integration.pendingBranches, undefined)
    }
    assert.equal(exists(repo, landed), true, '销账不删除分支')
    assert.equal(store.get(heldId).integration.heldBranches.length, 1)
    assert.equal(read(repo, 'c.txt'), 'base\n')
    console.log('OK 审核后又变化的分支不自动合入，已落地和已删除的销账，退回的单保留')

    setEnabled(false)
    const before = calls.length
    const offId = task('off', { branch: off, pendingBranches: [off], retryHeads: { [off]: branch(off, { 'c.txt': 'off\n' }) } })
    await queue.run()
    assert.equal(calls.length, before)
    assert.deepEqual(store.get(offId).integration.pendingBranches, [off])
    console.log('OK 关闭自动合入时只核对不重试')
  }

  {
    const { repo, store, queue, branch, task } = fixture()
    const old = 'agentdeck/old-target', fresh = 'agentdeck/new-target', back = 'agentdeck/rejected'
    const oldHead = branch(old, { 'a.txt': 'for release\n' })
    const freshHead = branch(fresh, { 'b.txt': 'for main\n' })
    const backHead = branch(back, { 'c.txt': 'rejected\n' })
    const id = task('leader', { mode: 'failed', branch: old, targetBranch: 'release', pendingBranches: [old], retryHeads: { [old]: oldHead } })
    const leader = store.get(id)
    const child = (name, sources, verdict) => {
      const made = store.create({ title: name, prompt: 'p', workdir: repo, backend: 'x', parentTaskId: id })
      store.update(made.id, { status: 'done', runId: name, delegateOwnerRunId: 'lead-run',
        deliveryReview: { verdict, childRunId: name, reviewerRunId: 'lead-run', at: 1, sources, targetBranch: 'main' } })
      return made.id
    }
    child('fresh', { [fresh]: freshHead }, 'pass')
    child('back', { [back]: backHead }, 'fail')
    await queue.run()
    const record = store.get(leader.id).integration
    assert.equal(record.targetBranch, 'release', '旧来源的目标不被改写')
    assert.deepEqual(record.pendingBranches, [old, fresh])
    assert.deepEqual(record.retryHeads, { [old]: oldHead }, '目标不同的来源只列出，不自动合入')
    for (const file of ['a.txt', 'b.txt', 'c.txt']) assert.equal(read(repo, file), 'base\n')
    console.log('OK 中断接手不改投旧来源的目标分支，退回的来源不接手')
  }

  {
    const tracker = new api.RunBaseMergeTracker('t', 'r')
    tracker.settledBranches.add('agentdeck/done')
    const result = api.carryPendingIntegration(
      { mode: 'fallback_dirty', targetBranch: 'main', branch: 'agentdeck/old', pendingBranches: ['agentdeck/old', 'agentdeck/done'],
        retryHeads: { 'agentdeck/old': 'x' }, heldBranches: [{ branch: 'agentdeck/bad', reason: 'failed', taskId: 'c' }] },
      { mode: 'merged_to_base', targetBranch: 'main', branch: 'main', note: '已应用' }, tracker)
    assert.deepEqual(result.pendingBranches, ['agentdeck/old'])
    assert.equal(result.mode, 'fallback_dirty')
    assert.deepEqual(result.retryHeads, { 'agentdeck/old': 'x' })
    assert.equal(result.heldBranches.length, 1)
    const notice = api.buildOpenDeliveriesNotice([{ title: 'T', pending: ['agentdeck/old'], held: [{ branch: 'agentdeck/bad', reason: 'failed' }] }], 2)
    assert.match(notice, /agentdeck\/old/)
    assert.match(notice, /执行失败/)
    assert.match(notice, /另有 2 份/)
    assert.equal(api.buildOpenDeliveriesNotice([], 0), '')
    const applied = {
      id: 'current', title: '已处理', workdir: root, issueId: 'issue',
      integration: { targetBranch: 'main', pendingBranches: ['agentdeck/applied'],
        workspaceApplied: { 'agentdeck/applied': { sourceSha: 'a', baseSha: 'b', snapshotSha: 'a', targetSha: 'c', targetBranch: 'main' } } }
    }
    const other = { ...applied, id: 'other', issueId: 'elsewhere' }
    assert.equal(api.openDeliveriesNotice(applied, [applied, other]), '', '续聊不重复提醒已落地的自己或同仓库其他任务')
    const mixed = { ...applied.integration, pendingBranches: ['agentdeck/applied', 'agentdeck/open'] }
    const filtered = api.openDeliveriesNotice(applied, [applied, { ...applied, id: 'family', title: '部分', integration: mixed },
      { ...other, integration: mixed }, { ...applied, id: 'held', title: '保留', integration: result }])
    assert.doesNotMatch(filtered, /已处理|agentdeck\/applied/)
    assert.match(filtered, /部分：待合入 agentdeck\/open/)
    assert.match(filtered, /另有 1 份/)
    assert.match(filtered, /agentdeck\/bad（执行失败）/)
    console.log('OK 新一轮不覆盖旧清单，队长续聊能看到完整清单')
  }

  // 6. 跨目标接手：目标不同的新来源不得残留 retryHeads（否则待合入队列会把它们按旧目标自动合入）
  {
    const tracker = new api.RunBaseMergeTracker('t-cross', 'r-cross')
    const carried = api.carryPendingIntegration(
      { mode: 'failed', targetBranch: 'release', branch: 'agentdeck/old', pendingBranches: ['agentdeck/old'] },
      { mode: 'failed', targetBranch: 'main', branch: 'agentdeck/new', pendingBranches: ['agentdeck/new'], retryHeads: { 'agentdeck/new': 'sha-new' }, note: '本轮未合入' },
      tracker)
    assert.equal(carried.targetBranch, 'release', '旧来源的目标不被改写')
    assert.deepEqual(carried.pendingBranches, ['agentdeck/new', 'agentdeck/old'])
    assert.equal(carried.retryHeads?.['agentdeck/new'], undefined, '目标不同的新来源不得残留 retryHeads')
    console.log('OK 跨目标接手剔除新来源的 retryHeads，只写回过滤结果')
  }

  // 7. 手动合并写回剩余来源：本次目标与原记录不同时，旧 retryHeads 不随迁（remaining 与 deferredSources 两处）
  {
    const { repo, store, branch, task } = fixture()
    const stuckHead = branch('agentdeck/stuck-w2', { 'b.txt': 'stuck\n' })
    branch('agentdeck/keep-w2', { 'a.txt': 'keep\n' })
    write(repo, 'b.txt', 'main side\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'main diverge b')
    const id = task('w2', { branch: 'agentdeck/keep-w2', targetBranch: 'release', mode: 'failed', pendingBranches: ['agentdeck/keep-w2', 'agentdeck/stuck-w2'], retryHeads: { 'agentdeck/stuck-w2': stuckHead } })
    const res = await api.mergeTaskIntegrationToBase({ store, pushTask() {}, note() {} }, id)
    assert.equal(res.ok, false, JSON.stringify(res))
    assert.equal(res.conflict, true, '冲突来源软失败保留')
    assert.equal(read(repo, 'a.txt'), 'keep\n', '干净来源先行合入')
    const record = store.get(id).integration
    assert.deepEqual(record.pendingBranches, ['agentdeck/stuck-w2'])
    assert.equal(record.targetBranch, 'main')
    assert.equal(record.retryHeads, undefined, '目标与原记录不同，剩余来源的旧 retryHeads 不随迁')
    console.log('OK 手动合并写回剩余来源时不随迁旧目标的 retryHeads（remaining）')
  }
  {
    const { repo, store, branch, task } = fixture()
    const keepHead = branch('agentdeck/keep-w3', { 'a.txt': 'keep\n' })
    const stuckHead = branch('agentdeck/stuck-w3', { 'b.txt': 'stuck\n' })
    write(repo, 'b.txt', 'main side\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'main diverge b')
    const id = task('w3', { branch: 'agentdeck/keep-w3', targetBranch: 'release', mode: 'failed', pendingBranches: ['agentdeck/keep-w3', 'agentdeck/stuck-w3'], retryHeads: { 'agentdeck/stuck-w3': stuckHead } })
    const res = await api.mergeTaskIntegrationToBase({ store, pushTask() {}, note() {} }, id, { expectedSourceSha: keepHead })
    assert.equal(res.ok, true, JSON.stringify(res))
    const record = store.get(id).integration
    assert.deepEqual(record.pendingBranches, ['agentdeck/stuck-w3'], '审查外的来源列为待应用')
    assert.equal(record.retryHeads, undefined, '目标与原记录不同，deferred 来源不继承旧 retryHeads')
    console.log('OK 审查合入写回 deferred 来源时不随迁旧目标的 retryHeads（deferredSources）')
  }

  // 8. 排队中的集成分支重试不得绕过人工核对：转接交付降级后 needsReview=true 时不自动重试
  {
    const { repo, store, branch, task } = fixture()
    const id = task('hold', {})
    const name = `agentdeck/task-${id}`
    const head = branch(name, { 'a.txt': 'queued aggregate\n' })
    store.update(id, { integration: { branch: name, targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: [name], retryHeads: { [name]: head } }, deliveryIntegrationNeedsReview: true })
    const tracker = new api.RunBaseMergeTracker(id, 'run-hold')
    tracker.baseBranch = 'main'
    tracker.pendingBranches.add(name)
    const result = await api.retryPendingIntegrationBranchToBase({ store, pushTask() {}, note() {} }, tracker, { leaderTaskId: id, expectedLeader: {}, isActive: () => true })
    assert.equal(result, false, '转接交付需人工核对时集成分支不自动重试')
    assert.equal(read(repo, 'a.txt'), 'base\n', 'needsReview 未解除前集成分支不合入主工作区')
    console.log('OK 集成分支重试在领取租约前核对 deliveryIntegrationNeedsReview')
  }

  // 9. 排队等到仓库锁时已超过时限：领取租约前放弃，不再合并
  {
    const { repo, store, branch, task } = fixture()
    const id = task('slow', {})
    const name = `agentdeck/task-${id}`
    branch(name, { 'a.txt': 'slow aggregate\n' })
    store.update(id, { integration: { branch: name, targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: [name] } })
    const tracker = new api.RunBaseMergeTracker(id, 'run-slow')
    tracker.baseBranch = 'main'
    tracker.pendingBranches.add(name)
    let locked = false
    let releaseLock
    const gate = new Promise((resolve) => { releaseLock = resolve })
    const holder = api.withRepoWriteLock(repo, async () => { locked = true; await gate })
    for (let i = 0; i < 100 && !locked; i++) await wait(20)
    assert.equal(locked, true, '仓库锁已被占住')
    const result = await api.retryPendingIntegrationBranchToBase({ store, pushTask() {}, note() {} }, tracker, { leaderTaskId: id, expectedLeader: {}, isActive: () => true, limitMs: 400 })
    assert.equal(result, false, '排队超过时限先答复 false')
    releaseLock()
    await holder
    assert.equal(read(repo, 'a.txt'), 'base\n', '等到锁时已过时限：不再合并，留给收尾')
    console.log('OK 集成分支重试在锁后核对时限，过时限不再合并')
  }

  // 10. 转接交付的来源分支已被删除：合入失败也要留下原因，且不进自动重试
  {
    const { repo, store } = fixture()
    const leaderId = store.create({ title: '领队转接', prompt: 'p', workdir: repo, backend: 'x' }).id
    store.update(leaderId, { status: 'done', endedAt: Date.now() })
    const childId = store.create({ title: '转接子单', prompt: 'p', workdir: repo, backend: 'x', parentTaskId: leaderId }).id
    store.update(childId, { status: 'done', runId: 'run-c-f5', worktree: { branch: 'agentdeck/gone-f5', ownerTaskId: childId, path: repo, repoDir: repo, baseSha: '0'.repeat(64) } })
    const childVersion = api.deliveryVersion(store.get(childId))
    store.update(childId, { deliveryHandoff: { ownerTaskId: leaderId, fromTaskId: 'elsewhere', childRunId: 'run-c-f5', childVersion, transferredAt: Date.now(), state: 'approved', ownerRunId: 'run-l-f5', sourceHead: 'a'.repeat(40), targetBranch: 'main', targetHead: git(repo, 'rev-parse', 'HEAD') } })
    const tracker = new api.RunBaseMergeTracker(leaderId, 'run-l-f5')
    tracker.baseBranch = 'main'
    tracker.approved.set(childId, { seq: 1, expected: { status: 'done', runId: 'run-c-f5' } })
    const notes = []
    const results = await api.mergeDeliveries({ store, pushTask() {}, note: (tid, text) => notes.push(text) }, tracker, {
      leaderTaskId: leaderId, expectedLeader: {}, isActive: () => true,
      items: [{ childId, seq: 1, expectedChild: { deliveryVersion: childVersion } }]
    })
    assert.equal(results[0].outcome.status, 'failed', `转接交付因源分支已变化而失败（${results[0].outcome.message}）`)
    assert.match(results[0].outcome.message, /源分支已变化/)
    const record = store.get(leaderId).integration
    assert.ok(record, '领队留有集成记录')
    assert.match(record.note ?? '', /源分支已变化/, `失败原因写入领队集成记录（${record?.note ?? ''}）`)
    assert.equal(record.pendingBranches, undefined, '来源分支已删，不进自动重试清单')
    assert.equal(record.retryHeads, undefined, '不写自动重试提交')
    assert.ok(notes.some(text => text.includes('源分支已变化')), '时间线留原因')
    console.log('OK 转接交付来源分支被删时合入失败也留原因，不依赖分支存在')
  }

  // 11. childSources 统一包含降级继承来源：审核登记覆盖它们
  {
    const { repo, store, branch, task } = fixture()
    const id = task('聚合领队', {})
    const childId = store.create({ title: '聚合子单', prompt: 'p', workdir: repo, backend: 'x', parentTaskId: id }).id
    const nestedHead = branch('agentdeck/nested-g7', { 'a.txt': 'nested\n' })
    const ownHead = branch('agentdeck/own-g7', { 'b.txt': 'own\n' })
    store.update(childId, { status: 'done', runId: 'run-c-g7', worktree: { branch: 'agentdeck/own-g7', ownerTaskId: childId, path: repo, repoDir: repo, baseSha: '0'.repeat(64) }, integration: { branch: 'agentdeck/task-g7', targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: ['agentdeck/nested-g7'] } })
    const tracker = new api.RunBaseMergeTracker(id, 'run-l-g7')
    tracker.baseBranch = 'main'
    const sources = await api.readReviewSources(store, tracker, { leaderTaskId: id, childId, seq: 1 })
    assert.equal(sources.heads['agentdeck/nested-g7'], nestedHead, '审核来源覆盖降级继承的下级分支')
    assert.equal(sources.sources['agentdeck/nested-g7'], nestedHead, '继承来源计入待合入')
    assert.equal(sources.heads['agentdeck/own-g7'], ownHead)
    assert.equal(sources.targetBranch, 'main')
    assert.deepEqual(api.childSources(store.get(childId), id, 1).sort(), ['agentdeck/nested-g7', 'agentdeck/own-g7', `agentdeck/task-${childId}`].sort(), 'childSources 统一包含继承来源')
    console.log('OK childSources 统一包含继承来源，readReviewSources 直接复用')
  }

  // 12. 弃用或标记已人工同步：清空最后一个待处理来源时同步清除 deliveryIntegrationNeedsReview
  {
    const { repo, store, branch, task } = fixture()
    const deps = { store, issueStore: { get: () => undefined }, runner: { mergeTaskToBase: async () => ({ ok: true }) }, output: { record() {} } }
    const id = task('弃用核对', {})
    const name = `agentdeck/task-${id}`
    const head = branch(name, { 'a.txt': 'dismiss aggregate\n' })
    store.update(id, { integration: { branch: name, targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: [name], retryHeads: { [name]: head } }, deliveryIntegrationNeedsReview: true })
    const res = await api.dismissIntegration(deps, repo, { taskId: id, branch: name })
    assert.equal(res.ok, true, JSON.stringify(res.error ?? res))
    assert.equal(store.get(id).integration?.mode, 'dismissed')
    assert.equal(store.get(id).deliveryIntegrationNeedsReview, undefined, '弃用清空最后来源后同步清除人工核对标记')

    const id2 = task('部分弃用', {})
    const name2 = `agentdeck/task-${id2}`
    store.update(id2, { integration: { branch: name2, targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: [name2, 'agentdeck/other-src'] }, deliveryIntegrationNeedsReview: true })
    await api.dismissIntegration(deps, repo, { taskId: id2, branch: 'agentdeck/other-src' })
    assert.equal(store.get(id2).deliveryIntegrationNeedsReview, true, '仍有剩余来源时保留人工核对标记')
    assert.deepEqual(store.get(id2).integration?.pendingBranches, [name2])
    console.log('OK 弃用清空最后待处理来源时同步清除 deliveryIntegrationNeedsReview')
  }

  // 13. 人工成功应用领队集成分支后：sourceHead 确为其提交祖先的隔离转接交付销账为 merged
  {
    const { repo, store } = fixture()
    const leaderId = store.create({ title: '人工合入领队', prompt: 'p', workdir: repo, backend: 'x' }).id
    store.update(leaderId, { status: 'done', endedAt: Date.now() })
    const integBr = `agentdeck/task-${leaderId}`
    git(repo, 'checkout', '-qb', 'agentdeck/child6-src')
    write(repo, 'c6.txt', 'child6\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'child6 work')
    const childHead = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'checkout', '-qb', integBr)
    write(repo, 'agg.txt', 'aggregated\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'aggregate base')
    git(repo, 'merge', '-q', '--no-ff', '-m', 'aggregate child', 'agentdeck/child6-src')
    const integHead = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'checkout', '-q', 'main')
    const makeHandoffChild = (title, sourceHead) => {
      const made = store.create({ title, prompt: 'p', workdir: repo, backend: 'x', parentTaskId: leaderId })
      store.update(made.id, { status: 'done', runId: `run-${made.id}` })
      const childVersion = api.deliveryVersion(store.get(made.id))
      store.update(made.id, { deliveryHandoff: { ownerTaskId: leaderId, fromTaskId: 'elsewhere', childRunId: `run-${made.id}`, childVersion, transferredAt: Date.now(), state: 'quarantined', sourceHead } })
      return made.id
    }
    const confirmedId = makeHandoffChild('已确认子单', childHead)
    const uncertainId = makeHandoffChild('存疑子单', 'f'.repeat(40))
    store.update(leaderId, { integration: { branch: integBr, targetBranch: 'main', mode: 'integration_branch', pendingBranches: [integBr] } })
    const res = await api.mergeTaskIntegrationToBase({ store, pushTask() {}, note() {} }, leaderId)
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(store.get(confirmedId).deliveryHandoff?.state, 'merged', '确认随集成分支落地的隔离交付销账为 merged')
    assert.equal(store.get(uncertainId).deliveryHandoff?.state, 'quarantined', '无法确认祖先的保持 quarantined')
    console.log('OK 人工应用领队集成分支后按提交祖先销账隔离转接交付')
  }

  // 14. 查询来源分支失败不等于没有改动：来源留在记录里并写明原因，分支不删
  {
    const { repo, store, branch, task } = fixture()
    const id = task('探测失败', { mode: undefined })
    const source = 'agentdeck/probe-down'
    branch(source, { 'a.txt': 'probe\n' })
    const childId = store.create({ title: '子单', prompt: 'p', workdir: repo, backend: 'x', parentTaskId: id }).id
    store.update(childId, { status: 'done', runId: 'run-probe', worktree: { branch: source, ownerTaskId: childId, path: path.join(repo, 'gone'), repoDir: repo, baseSha: git(repo, 'rev-parse', 'main'), cleanupStatus: 'removed' } })
    const tracker = new api.RunBaseMergeTracker(id, 'run-l-probe')
    const merge = () => api.mergeDeliveries({ store, pushTask() {}, note() {} }, tracker, { leaderTaskId: id, expectedLeader: {}, isActive: () => true, items: [{ childId, seq: 1 }] })
    globalThis.__probeDown = source
    const [first] = await merge()
    delete globalThis.__probeDown
    assert.equal(first.outcome.status, 'failed', JSON.stringify(first))
    assert.deepEqual(store.get(id).integration?.pendingBranches, [source], '查询失败的来源留在待合入清单')
    assert.match(store.get(id).integration.note, /probe timed out/)
    assert.equal(tracker.mergedChildIds.has(childId), false)
    assert.equal(exists(repo, source), true)
    const [second] = await merge()
    assert.equal(second.outcome.status, 'merged', JSON.stringify(second))
    assert.equal(read(repo, 'a.txt'), 'probe\n')
    console.log('OK Git 查询失败时保留来源和原因，恢复后可正常合入')
  }

  // 15. 队长手工落地未提交：核对写入 workspaceApplied 证据，统计不再计数，队列排除重试，反复触发无自旋
  {
    const { repo, store, queue, calls, branch, task } = fixture()
    const name = 'agentdeck/applied'
    const sha = branch(name, { 'a.txt': 'applied\n' })
    const id = task('applied', { branch: name, pendingBranches: [name], retryHeads: { [name]: sha } })
    const before = await api.countPendingIntegrations(repo, '', store.list())
    assert.equal(before, 1, '尚未落地的来源计入待合入')
    write(repo, 'a.txt', 'applied\n')
    assert.equal(await api.countPendingIntegrations(repo, '', store.list()), 0, '无需等后台队列就能识别手工落地')
    await queue.run()
    const record = store.get(id).integration
    const proof = record.workspaceApplied?.[name]
    assert.ok(proof, '落地证据已写入 integration.workspaceApplied')
    assert.equal(proof.sourceSha, sha)
    assert.equal(proof.targetBranch, 'main')
    assert.equal(proof.targetSha, git(repo, 'rev-parse', 'HEAD'))
    assert.equal(proof.baseSha, git(repo, 'merge-base', 'main', name))
    assert.deepEqual(record.pendingBranches, [name], '原始待合入清单保留')
    assert.equal(record.mode, 'fallback_dirty', '未提交不销账')
    assert.deepEqual(api.pendingDeliveryBranches(record), [])
    assert.match(api.visibleIntegration(record).note, /1 份交付已应用到 main 工作区，尚未提交/)
    assert.deepEqual(api.pendingDeliveryBranches({ ...record, targetBranch: 'release' }), [name])
    assert.deepEqual(api.pendingDeliveryBranches({ ...record, pendingBranches: [name, 'agentdeck/other'] }), ['agentdeck/other'])
    assert.equal(record.retryHeads?.[name], sha, '重试头保留，供提交后正常销账')
    assert.deepEqual(calls, [], '已应用来源排除出自动重试')
    assert.equal(await api.countPendingIntegrations(repo, '', store.list()), 0, '统计与 needsMerge 采用同一判断')
    const snapshot = JSON.stringify(store.get(id).integration)
    await queue.run()
    await queue.run()
    assert.equal(JSON.stringify(store.get(id).integration), snapshot, '内容未变化时反复触发不重写记录、无自旋')
    assert.deepEqual(calls, [], '无自旋：不产生重复合并')
    console.log('OK 手工落地未提交：写证据、统计抑制、排除重试、无自旋')
  }

  // 16. 多来源：一份已应用一份未应用，只重试未应用来源，已应用来源不被二次应用
  {
    const { repo, store, queue, calls, branch, task } = fixture()
    const first = 'agentdeck/multi-a', second = 'agentdeck/multi-b'
    const shaA = branch(first, { 'a.txt': 'multi-a\n' })
    branch(second, { 'b.txt': 'multi-b\n' })
    const id = task('multi', { branch: first, pendingBranches: [first, second], retryHeads: { [first]: shaA, [second]: git(repo, 'rev-parse', second) } })
    write(repo, 'a.txt', 'multi-a\n')
    await queue.run()
    assert.equal(read(repo, 'b.txt'), 'multi-b\n', '未应用来源正常自动重试')
    assert.equal(read(repo, 'a.txt'), 'multi-a\n', '已应用来源不被二次应用')
    assert.equal(calls.length, 1, '只对未应用来源发起一次合并')
    assert.deepEqual(store.get(id).integration.pendingBranches, [first], '已应用来源留在原始清单')
    await queue.run()
    assert.equal(calls.length, 1, '重试完成后不重复合并')
    console.log('OK 多来源只重试未应用来源，已应用来源有证据不重放')
  }

  // 17. 相同路径 M→M 同尺寸内容变化要能触发核对：识别为手工撤销，剔除证据与 retryHeads，不立即自动重放
  {
    const { repo, store, queue, calls, branch, task } = fixture()
    const name = 'agentdeck/mm'
    const sha = branch(name, { 'a.txt': 'MMMMMMMM\n' })
    const id = task('mm', { branch: name, pendingBranches: [name], retryHeads: { [name]: sha } })
    write(repo, 'a.txt', 'MMMMMMMM\n')
    await queue.run()
    await queue.run()
    assert.ok(store.get(id).integration.workspaceApplied?.[name], '前置：证据已写入')
    write(repo, 'a.txt', 'NNNNNNNN\n')
    assert.equal(await api.countPendingIntegrations(repo, '', store.list()), 1, '陈旧证据不能遮住工作区撤销')
    await queue.run()
    let record = store.get(id).integration
    assert.equal(record.workspaceApplied, undefined, 'M→M 内容变化触发核对后证据被剔除')
    assert.equal(record.retryHeads, undefined, '手工撤销剔除该来源 retryHeads，禁止立即自动重放')
    assert.deepEqual(record.pendingBranches, [name], '待办恢复保留')
    assert.deepEqual(calls, [], '撤销后不自动重放')
    write(repo, 'a.txt', 'MMMMMMMM\n')
    await queue.run()
    record = store.get(id).integration
    assert.ok(record.workspaceApplied?.[name], '重新落地后证据恢复')
    assert.equal(record.retryHeads, undefined, '被撤销过的来源不恢复自动重放资格')
    assert.deepEqual(calls, [], '重放资格不恢复：不自动合并')
    console.log('OK M→M 同尺寸内容变化触发核对，撤销恢复待办且不立即重放')
  }

  // 18. 手工撤销（git restore）后队列重启不重放；重新落地并提交后沿用既有销账并去掉证据
  {
    const { repo, store, queue, branch, task } = fixture()
    const name = 'agentdeck/commit-cycle'
    const sha = branch(name, { 'a.txt': 'cycle\n' })
    const id = task('cycle', { branch: name, pendingBranches: [name], retryHeads: { [name]: sha } })
    write(repo, 'a.txt', 'cycle\n')
    await queue.run()
    assert.ok(store.get(id).integration.workspaceApplied?.[name])
    await queue.dispose()
    store.flush()
    store.reload()
    assert.equal(store.get(id).integration.workspaceApplied?.[name]?.sourceSha, sha, '落地证据在任务存储重载后仍然存在')
    git(repo, 'restore', 'a.txt')
    const calls = []
    const restarted = new api.MergeQueue({
      store, enabled: () => true,
      merge: (mid, options) => { calls.push(mid); return api.mergeTaskIntegrationToBase({ store, pushTask() {}, note() {} }, mid, options) }
    })
    await restarted.run()
    let record = store.get(id).integration
    assert.equal(record.workspaceApplied, undefined, '队列重启后撤销仍被识别，证据剔除')
    assert.equal(record.retryHeads, undefined, '撤销来源不保留重试头')
    assert.deepEqual(calls, [], '队列重启不重放撤销来源')
    write(repo, 'a.txt', 'cycle\n')
    git(repo, 'add', 'a.txt')
    git(repo, 'commit', '-qm', 'user commit applied work')
    await restarted.run()
    record = store.get(id).integration
    assert.equal(record.mode, 'merged_to_base', '提交完成后沿用既有销账')
    assert.equal(record.pendingBranches, undefined)
    assert.equal(record.workspaceApplied, undefined, '销账同时去掉证据')
    assert.equal(record.retryHeads, undefined)
    assert.equal(exists(repo, name), true, '销账不删除分支')
    assert.deepEqual(calls, [], '全程未发生自动合并')
    console.log('OK 撤销后队列重启不重放，提交后销账并清证据')
  }

  // 19. 换分支 / 来源换代不能误认：证据剔除但 retryHeads 保留，不误合入也不误销账
  {
    const { repo, store, queue, calls, branch, task } = fixture()
    const name = 'agentdeck/switch'
    const sha = branch(name, { 'c.txt': 'switch\n' })
    const id = task('switch', { branch: name, pendingBranches: [name], retryHeads: { [name]: sha } })
    write(repo, 'c.txt', 'switch\n')
    await queue.run()
    assert.ok(store.get(id).integration.workspaceApplied?.[name], '前置：证据已写入')
    git(repo, 'checkout', '-qb', 'release')
    await queue.run()
    const record = store.get(id).integration
    assert.equal(record.workspaceApplied, undefined, '换分支后证据剔除，不误认已应用')
    assert.equal(record.retryHeads?.[name], sha, '换分支不误杀重试资格')
    assert.deepEqual(record.pendingBranches, [name])
    assert.equal(read(repo, 'c.txt'), 'switch\n', '不把来源合入非目标分支')
    assert.ok(calls.every(mid => mid === id), '仅尝试拒绝（目标分支不符），不产生实际合入')
    git(repo, 'checkout', '-q', 'main')
    console.log('OK 换分支证据剔除、retryHeads 保留、不合错分支')

    const fresh = fixture()
    const other = 'agentdeck/nextgen'
    const oldSha = fresh.branch(other, { 'a.txt': 'gen1\n' })
    const freshId = fresh.task('nextgen', { branch: other, pendingBranches: [other], retryHeads: { [other]: oldSha } })
    git(fresh.repo, 'checkout', '-q', other)
    write(fresh.repo, 'a.txt', 'gen2\n')
    git(fresh.repo, 'commit', '-qam', 'next generation')
    git(fresh.repo, 'checkout', '-q', 'main')
    write(fresh.repo, 'a.txt', 'gen2\n')
    const headBefore = git(fresh.repo, 'rev-parse', 'HEAD')
    await fresh.queue.run()
    const freshRecord = fresh.store.get(freshId).integration
    assert.equal(freshRecord.workspaceApplied, undefined, '来源换代后旧证据不延续、新版本未复核不写证据')
    assert.equal(freshRecord.retryHeads?.[other], oldSha, '换代保留旧重试头，新版本不自动合入')
    assert.equal(git(fresh.repo, 'rev-parse', 'HEAD'), headBefore, '换代来源不自动重放：主分支未前进')
    assert.equal(read(fresh.repo, 'a.txt'), 'gen2\n', '工作区内容保持原样')
    git(fresh.repo, 'commit', '-qam', 'new generation landed')
    await fresh.queue.run()
    assert.deepEqual(fresh.store.get(freshId).integration.pendingBranches, [other], '来源换代后新内容即使已提交也不替旧版本销账')
    console.log('OK 来源换代不误认：不写新证据、不自动重放')
  }

  // 20. 弃用同步剔除相应证据：整体弃用清空，部分弃用只剔对应来源
  {
    const { repo, store, queue, branch, task } = fixture()
    const deps = { store, issueStore: { get: () => undefined }, runner: { mergeTaskToBase: async () => ({ ok: true }) }, output: { record() {} } }
    const name = 'agentdeck/dismiss-proof'
    const sha = branch(name, { 'a.txt': 'proof\n' })
    const id = task('dismiss-proof', { branch: name, pendingBranches: [name], retryHeads: { [name]: sha } })
    write(repo, 'a.txt', 'proof\n')
    await queue.run()
    assert.ok(store.get(id).integration.workspaceApplied?.[name], '前置：证据已写入')
    const res = await api.dismissIntegration(deps, repo, { taskId: id, branch: name })
    assert.equal(res.ok, true, JSON.stringify(res.error ?? res))
    const record = store.get(id).integration
    assert.equal(record.mode, 'dismissed')
    assert.equal(record.workspaceApplied, undefined, '弃用同步剔除证据')

    const partId = task('dismiss-part', {})
    const keep = 'agentdeck/part-keep', drop = 'agentdeck/part-drop'
    const keepSha = branch(keep, { 'b.txt': 'keep\n' })
    branch(drop, { 'c.txt': 'drop\n' })
    store.update(partId, { integration: { branch: keep, targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: [keep, drop], retryHeads: { [keep]: keepSha }, workspaceApplied: { [drop]: { sourceSha: git(repo, 'rev-parse', drop), snapshotSha: git(repo, 'rev-parse', drop), baseSha: git(repo, 'merge-base', 'main', drop), targetBranch: 'main', targetSha: git(repo, 'rev-parse', 'HEAD') } } } })
    const res2 = await api.dismissIntegration(deps, repo, { taskId: partId, branch: drop })
    assert.equal(res2.ok, true, JSON.stringify(res2.error ?? res2))
    const partRecord = store.get(partId).integration
    assert.deepEqual(partRecord.pendingBranches, [keep], '剩余来源保留')
    assert.equal(partRecord.workspaceApplied?.[drop], undefined, '部分弃用剔除对应证据')
    assert.deepEqual(partRecord.workspaceApplied, undefined, '证据只登记在待重试来源上')
    console.log('OK 弃用同步剔除相应证据')
  }

  // 21. 同一路径从手工解决中变为已应用，Git 状态仍然是 M。
  {
    const { repo, store, queue, branch, task } = fixture()
    const name = 'agentdeck/joint'
    const sha = branch(name, { 'a.txt': 'joint\n' })
    const id = task('joint', { branch: name, pendingBranches: [name], retryHeads: { [name]: sha } })
    write(repo, 'a.txt', 'other\n')
    await queue.run()
    assert.equal(store.get(id).integration.workspaceApplied, undefined)
    const before = git(repo, 'status', '--porcelain=v2')
    write(repo, 'a.txt', 'joint\n')
    assert.equal(git(repo, 'status', '--porcelain=v2'), before)
    await queue.run()
    const record = store.get(id).integration
    assert.ok(record.workspaceApplied?.[name], '真实 inspectDelivery 信号应驱动证据写入')
    assert.equal(await api.countPendingIntegrations(repo, '', store.list()), 0, '真实信号下统计抑制')
    console.log('OK M→M 首次手工落地驱动证据写入与统计抑制')
  }
  console.log('MERGE QUEUE SMOKE PASSED')
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
