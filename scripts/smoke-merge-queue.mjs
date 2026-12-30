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

try {
  const outfile = path.join(temp, 'bundle.cjs')
  await build({
    stdin: {
      contents: [
        "export { TaskStore } from './src/main/store'",
        "export { MergeQueue } from './src/main/merge-queue'",
        "export { mergeBranchIntoWorkdir } from './src/main/git'",
        "export { RunBaseMergeTracker, carryPendingIntegration, mergeTaskIntegrationToBase } from './src/main/auto-merge'",
        "export { buildOpenDeliveriesNotice } from './src/main/prompts/host'"
      ].join('\n'),
      resolveDir: root, loader: 'ts'
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent'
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
    console.log('OK 新一轮不覆盖旧清单，队长续聊能看到完整清单')
  }
  console.log('MERGE QUEUE SMOKE PASSED')
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
