import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const tempRoot = fs.realpathSync(os.tmpdir())
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(tempRoot, 'agentdeck-git-guard-')))
if (path.dirname(tmp) !== tempRoot || !path.basename(tmp).startsWith('agentdeck-git-guard-')) throw new Error('unsafe temporary directory')
const outfile = path.join(root, 'out', 'smoke-git-realign-guard', 'bundle.cjs')
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
for (const key of Object.keys(gitEnv)) {
  if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|NAMESPACE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT)$/i.test(key)) delete gitEnv[key]
}
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text, 'utf8')
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const gate = () => {
  let open
  const promise = new Promise((resolve) => { open = resolve })
  return { promise, open }
}
const hasMergeHead = (dir) => {
  try { return Boolean(git(dir, 'rev-parse', '--verify', '-q', 'MERGE_HEAD')) } catch { return false }
}
const clean = (dir) => assert.equal(git(dir, 'status', '--porcelain'), '')
const initRepo = (name) => {
  const dir = path.join(tmp, name)
  fs.mkdirSync(dir)
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.name', 'Smoke Test')
  git(dir, 'config', 'user.email', 'smoke@example.test')
  git(dir, 'config', 'commit.gpgsign', 'false')
  git(dir, 'config', 'core.autocrlf', 'false')
  git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'))
  write(dir, 'file.txt', 'base\n')
  git(dir, 'add', 'file.txt')
  git(dir, 'commit', '-m', 'base')
  return dir
}
const commitFile = (dir, file, content, message) => {
  write(dir, file, content)
  git(dir, 'add', file)
  git(dir, 'commit', '-m', message)
  return git(dir, 'rev-parse', 'HEAD')
}
const makeConflict = (name) => {
  const dir = initRepo(name)
  git(dir, 'checkout', '-b', 'feature')
  const source = commitFile(dir, 'file.txt', 'theirs\n', 'theirs')
  git(dir, 'checkout', 'main')
  const target = commitFile(dir, 'file.txt', 'ours\n', 'ours')
  return { dir, source, target }
}
const makePorts = (dir, branches = ['feature']) => {
  const task = {
    id: 'task', status: 'done', workdir: dir,
    integration: { branch: branches[0], targetBranch: 'main', mode: 'fallback_conflict', pendingBranches: branches }
  }
  const store = {
    matches: TaskStore.prototype.matches,
    get: (id) => id === task.id ? task : undefined,
    list: () => [task],
    claimGitOperation: () => {
      if (task.gitOperation) return undefined
      task.gitOperation = { token: 'smoke' }
      return task.gitOperation
    },
    releaseGitOperation: () => { delete task.gitOperation },
    updateIf: (id, expected, patch) => {
      if (id !== task.id) return undefined
      Object.assign(task, patch)
      return task
    }
  }
  return { task, store, ports: { store, pushTask: () => {}, note: () => {} } }
}

let api, TaskStore
try {
  await build({
    stdin: {
      contents: [
        `export * as git from './src/main/git'`,
        `export * as merge from './src/main/auto-merge'`,
        `export * as delivery from './src/main/delivery-merge'`,
        `export * as lock from './src/main/git-ui/lock'`,
        `export { GitWorkbenchService } from './src/main/git-ui'`,
        `export { TaskStore } from './src/main/store'`,
        `export { TaskRunner } from './src/main/runner'`
      ].join('\n'),
      resolveDir: root,
      sourcefile: 'smoke-git-realign-entry.ts',
      loader: 'ts'
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent'
  })
  const loaded = await import(pathToFileURL(outfile).href)
  api = loaded.git
  TaskStore = loaded.TaskStore
  const { merge, delivery, lock, TaskRunner, GitWorkbenchService } = loaded

  {
    const dir = initRepo('mixed-fallback')
    const branch = 'agentdeck/task-task'
    git(dir, 'checkout', '-b', branch)
    commitFile(dir, 'applied.txt', 'delivered\n', 'aggregate')
    git(dir, 'checkout', 'main')
    const { ports, task } = makePorts(dir)
    const tracker = new merge.RunBaseMergeTracker(task.id, 'run')
    tracker.baseBranch = 'main'
    tracker.pendingBranches.add(branch).add('agentdeck/replay')
    tracker.aggregatedChildIds.add('direct')
    tracker.fallbackDirtyChildIds.add('direct').add('replay')
    const result = await merge.retryPendingIntegrationBranchToBase(ports, tracker, { leaderTaskId: task.id, expectedLeader: {}, isActive: () => true })
    assert.equal(result, true)
    assert.deepEqual([...tracker.mergedChildIds], ['direct'])
    task.integration = merge.buildAutoMergeIntegrationInfo(tracker)
    assert.deepEqual(task.integration.pendingBranches, ['agentdeck/replay'])
    assert.equal(api.shouldKeepTaskWorktree([task], dir, 'replay', { path: dir, branch: 'agentdeck/replay' }), true)
    assert.equal(read(dir, 'applied.txt'), 'delivered\n')
    assert.equal(await api.matchesWorkspaceDelivery(dir, 'main', git(dir, 'rev-parse', 'HEAD'), task.id), true)
    write(dir, 'applied.txt', 'edited\n')
    assert.equal(await api.matchesWorkspaceDelivery(dir, 'main', git(dir, 'rev-parse', 'HEAD'), task.id), false)
    const future = Date.now() + 31 * 86400000
    await api.sweepWorktrees(dir, () => true, { now: future })
    assert.ok(git(dir, 'for-each-ref', 'refs/agentdeck/staging/'))
    commitFile(dir, 'applied.txt', 'delivered\n', 'user commit')
    await api.sweepWorktrees(dir, () => true)
    assert.ok(git(dir, 'for-each-ref', 'refs/agentdeck/staging/'))
    await api.sweepWorktrees(dir, () => true, { now: future })
    assert.equal(git(dir, 'for-each-ref', 'refs/agentdeck/staging/'), '')
  }

  {
    const dir = initRepo('managed-delivery')
    const head = git(dir, 'rev-parse', 'HEAD')
    git(dir, 'branch', 'agentdeck/task-managed')
    git(dir, 'checkout', '-b', 'worker')
    commitFile(dir, 'file.txt', 'managed\n', 'worker')
    git(dir, 'checkout', 'main')
    const wt = await api.createWorktreeAtBranch(dir, 'task-managed-integrated', 'agentdeck/task-managed', 'managed')
    const delivered = await api.mergeBranchIntoWorkdir(wt.path, 'worker', { managedTarget: wt.metadata })
    assert.equal(delivered.ok, true, delivered.message)
    assert.equal(git(dir, 'show', 'agentdeck/task-managed:file.txt'), 'managed')
    clean(wt.path)
    assert.equal(read(dir, 'file.txt'), 'base\n')
    const applied = await api.mergeBranchIntoWorkdir(dir, 'agentdeck/task-managed')
    assert.equal(applied.ok, true, applied.message)
    assert.equal(read(dir, 'file.txt'), 'managed\n')
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
    assert.equal(git(dir, 'diff', '--cached', '--name-only'), '')
    git(dir, 'restore', 'file.txt')
    git(dir, 'checkout', '-b', 'second')
    commitFile(dir, 'second.txt', 'independent\n', 'second')
    git(dir, 'checkout', 'main')
    const again = await api.mergeBranchIntoWorkdir(dir, 'second')
    assert.equal(again.ok, true, again.message)
    assert.equal(read(dir, 'file.txt'), 'base\n')
  }

  {
    const dir = initRepo('interrupted-delivery')
    git(dir, 'checkout', '-b', 'worker')
    commitFile(dir, 'file.txt', 'changed\n', 'edit')
    commitFile(dir, 'second.txt', 'incoming\n', 'add')
    git(dir, 'checkout', 'main')
    const originalLink = fs.promises.link
    fs.promises.link = async (source, destination) => {
      if (destination === path.join(dir, 'second.txt')) write(dir, 'second.txt', 'user save\n')
      return originalLink(source, destination)
    }
    try {
      const applied = await api.mergeBranchIntoWorkdir(dir, 'worker')
      assert.equal(applied.ok, false)
      assert.equal(read(dir, 'file.txt'), 'base\n')
      assert.equal(read(dir, 'second.txt'), 'user save\n')
      assert.equal(git(dir, 'diff', '--cached', '--name-only'), '')
    } finally { fs.promises.link = originalLink }
  }
  console.log('OK mixed pending sources, managed delivery, discarded snapshot and interrupted writes')

  {
    const dir = initRepo('nested-replay')
    const branch = 'agentdeck/replay-child'
    const head = git(dir, 'rev-parse', 'HEAD')
    git(dir, 'checkout', '-b', branch)
    const replay = commitFile(dir, 'private.txt', 'private baseline\n', 'baseline')
    const childHead = commitFile(dir, 'feature.txt', 'child edit\n', 'child work')
    git(dir, 'checkout', 'main')
    const { ports, task, store } = makePorts(dir)
    const child = { id: 'child', parentTaskId: task.id, status: 'done', integration: { mode: 'fallback_dirty', pendingBranches: [branch] } }
    const worker = { id: 'worker', parentTaskId: child.id, status: 'done', worktree: { branch, ownerTaskId: 'worker', replay: { commitSha: replay } } }
    store.list = () => [task, child, worker]
    store.get = id => store.list().find(item => item.id === id)
    const tracker = new merge.RunBaseMergeTracker(task.id, 'run')
    const input = { leaderTaskId: task.id, childId: child.id, seq: 1, expectedLeader: {}, isActive: () => true }
    write(dir, 'file.txt', 'local edit\n')
    write(dir, 'feature.txt', 'user draft\n')
    const deferred = await merge.mergeChildToBase(ports, tracker, { ...input, })
    assert.equal(deferred.status, 'fallback_dirty', deferred.message)
    assert.ok(tracker.pendingBranches.has(branch))
    assert.equal(read(dir, 'feature.txt'), 'user draft\n')
    fs.rmSync(path.join(dir, 'feature.txt'))
    const retried = await merge.mergeChildToBase(ports, tracker, input)
    assert.equal(retried.status, 'merged', retried.message)
    assert.equal(read(dir, 'feature.txt'), 'child edit\n')
    assert.equal(read(dir, 'file.txt'), 'local edit\n')
    assert.equal(fs.existsSync(path.join(dir, 'private.txt')), false)
    assert.equal(git(dir, 'rev-parse', branch), childHead, '缺少目录归属的旧记录不可删枝')
    assert.equal(git(dir, 'rev-parse', 'HEAD'), head)
    assert.equal(tracker.pendingBranches.size, 0)
    console.log('OK nested replay retry delivers child edit without baseline or business commit')
  }

  // 应用交付只核对涉及的文件，出错或超时不冒充「有未提交改动」
  const watchGit = async (fn, fail) => {
    const original = childProcess.spawn
    const calls = []
    childProcess.spawn = function (command, args, options) {
      if (command === 'git') {
        calls.push(args)
        if (fail?.(args)) args = ['-C', args[1], 'not-a-git-command']
      }
      return original.call(this, command, args, options)
    }
    try { return { result: await fn(), calls } } finally { childProcess.spawn = original }
  }
  {
    const dir = initRepo('scoped-apply')
    commitFile(dir, 'gone.txt', 'kept\n', 'gone')
    commitFile(dir, 'other.txt', 'other\n', 'other')
    git(dir, 'checkout', '-b', 'worker')
    commitFile(dir, 'file.txt', 'worker\n', 'edit')
    commitFile(dir, 'new[1].txt', 'new\n', 'add')
    git(dir, 'checkout', 'main')
    write(dir, 'other.txt', 'user edit\n')
    const failed = await watchGit(() => api.mergeBranchIntoWorkdir(dir, 'worker'), args => args.includes('merge-tree'))
    assert.equal(failed.result.ok, false)
    assert.equal(failed.result.incomplete, true)
    assert.equal(failed.result.dirty, false)
    assert.match(failed.result.message, /计算合并结果时 Git 出错/)
    const late = await api.mergeBranchIntoWorkdir(dir, 'worker', { deadline: Date.now() - 1 })
    assert.equal(late.incomplete, true)
    assert.match(late.message, /超过时限.*工作区未改动/)
    assert.equal(read(dir, 'file.txt'), 'base\n')
    const { result, calls } = await watchGit(() => api.mergeBranchIntoWorkdir(dir, 'worker', { taskId: 'scoped', deadline: Date.now() + 60000 }))
    assert.equal(result.ok, true, result.message)
    assert.ok(result.elapsedMs >= 0 && result.slowestStep)
    assert.equal(calls.some(args => args.includes('--others') || (args.includes('update-index') && args.includes('-q')) || args.includes('ls-tree')), false, '不得扫描全仓库')
    assert.deepEqual([read(dir, 'file.txt'), read(dir, 'new[1].txt'), read(dir, 'other.txt')], ['worker\n', 'new\n', 'user edit\n'])

    // 交付文件整体还原后以 HEAD 重新开始，其他文件的改动不影响
    git(dir, 'restore', 'file.txt')
    fs.rmSync(path.join(dir, 'new[1].txt'))
    const again = await api.mergeBranchIntoWorkdir(dir, 'worker', { taskId: 'scoped' })
    assert.equal(again.ok, true, again.message)
    assert.equal(again.advanced, true)
    assert.equal(read(dir, 'file.txt'), 'worker\n')

    git(dir, 'checkout', '-q', '-b', 'edits-gone', 'main')
    commitFile(dir, 'gone.txt', 'worker\n', 'edit gone')
    git(dir, 'checkout', '-q', 'main')
    fs.rmSync(path.join(dir, 'gone.txt'))
    const deleted = await api.mergeBranchIntoWorkdir(dir, 'edits-gone', { taskId: 'deleted' })
    assert.equal(deleted.dirty, true)
    assert.deepEqual(deleted.overlapFiles, ['gone.txt'])
    assert.equal(fs.existsSync(path.join(dir, 'gone.txt')), false)
  }
  {
    const dir = initRepo('managed-ignored')
    commitFile(dir, '.gitignore', 'secret\n', 'ignore')
    git(dir, 'branch', 'agentdeck/task-ign')
    git(dir, 'checkout', '-b', 'worker')
    write(dir, 'secret', 'tracked\n')
    git(dir, 'add', '-f', 'secret')
    git(dir, 'commit', '-m', 'track secret')
    git(dir, 'checkout', 'main')
    const wt = await api.createWorktreeAtBranch(dir, 'task-ign-integrated', 'agentdeck/task-ign', 'ign')
    write(wt.path, 'secret', 'local\n')
    const result = await api.mergeBranchIntoWorkdir(wt.path, 'worker', { managedTarget: wt.metadata })
    assert.equal(result.dirty, true)
    assert.equal(read(wt.path, 'secret'), 'local\n')
  }
  {
    // 没跑完的合入：重复审核直接返回上次结果；排队过久也先答复
    const dir = initRepo('review-limit')
    const branch = 'agentdeck/slow-child'
    git(dir, 'checkout', '-b', branch)
    const source = commitFile(dir, 'file.txt', 'child\n', 'child')
    git(dir, 'checkout', 'main')
    const { ports, task, store } = makePorts(dir)
    const child = { id: 'child', parentTaskId: task.id, status: 'done', worktree: { branch, ownerTaskId: 'child' } }
    store.list = () => [task, child]
    store.get = id => store.list().find(item => item.id === id)
    const tracker = new merge.RunBaseMergeTracker(task.id, 'run')
    const input = { leaderTaskId: task.id, childId: child.id, seq: 1, expectedLeader: {}, isActive: () => true }
    const first = await watchGit(() => merge.mergeChildToBase(ports, tracker, input), args => args.includes('merge-tree'))
    assert.equal(first.result.status, 'failed', first.result.message)
    assert.match(first.result.message, /计算合并结果.*无需重复操作/)
    const repeat = await watchGit(() => merge.mergeChildToBase(ports, tracker, input))
    assert.equal(repeat.result.message, first.result.message)
    assert.equal(repeat.calls.some(args => args.includes('merge-tree')), false, '重复合入不重跑')
    const info = merge.buildAutoMergeIntegrationInfo(tracker)
    assert.deepEqual([info.pendingBranches, info.retryHeads], [[branch], { [branch]: source }], '留给待合入队列重试')
    assert.equal(read(dir, 'file.txt'), 'base\n')

    const queued = new merge.RunBaseMergeTracker(task.id, 'run-2')
    const hold = gate()
    const blocker = lock.withRepoWriteLock(dir, () => hold.promise)
    store.matches = () => true
    const [{ outcome: answer }] = await delivery.mergeDeliveries(ports, queued, { leaderTaskId: task.id, expectedLeader: {}, isActive: () => true, items: [{ childId: child.id, seq: 1 }], totalLimitMs: 150 })
    assert.equal(answer.status, 'failed')
    assert.match(answer.message, /仓库正被其他 Git 操作占用/)
    assert.match(task.integration.note, /仓库正被其他 Git 操作占用/, '没合入的原因写进任务记录')
    assert.deepEqual(task.integration.retryHeads, { [branch]: source })
    hold.open()
    await blocker
    await queued.enqueue(async () => {})
    assert.equal(read(dir, 'file.txt'), 'base\n', '答复之后不得再改工作区')
    assert.ok(queued.pendingBranches.has(branch))
    console.log('OK 只核对涉及的文件，超时与出错如实说明，重复合入不重跑')
  }

  for (const mode of ['merge', 'realign']) {
    for (const shape of ['same', 'local-parent', 'local-child']) {
      const dir = initRepo(['ignored', mode, shape].join('-'))
      write(dir, '.gitignore', 'protected\nprotected/\n')
      git(dir, 'add', '.gitignore')
      git(dir, 'commit', '-m', 'ignore local data')
      const oldHead = git(dir, 'rev-parse', 'HEAD')
      git(dir, 'checkout', '-b', 'feature')
      const tracked = shape === 'local-parent' ? 'protected/child' : 'protected'
      if (tracked.includes('/')) fs.mkdirSync(path.join(dir, 'protected'))
      write(dir, tracked, 'tracked data\n')
      git(dir, 'add', '-f', tracked)
      git(dir, 'commit', '-m', 'track protected')
      const source = git(dir, 'rev-parse', 'HEAD')
      git(dir, 'checkout', 'main')
      if (mode === 'merge') commitFile(dir, 'target.txt', 'diverged\n', 'diverge')
      const local = shape === 'local-child' ? 'protected/child' : 'protected'
      if (local.includes('/')) fs.mkdirSync(path.join(dir, 'protected'), { recursive: true })
      const bytes = Buffer.from([0, 255, 13, 10, 128, 42])
      fs.writeFileSync(path.join(dir, local), bytes)
      if (mode === 'realign') git(dir, 'update-ref', 'refs/heads/main', source, oldHead)
      const result = mode === 'merge'
        ? await api.mergeBranchIntoWorkdir(dir, 'feature')
        : await api.realignCleanWorktreeToHead(dir, oldHead)
      assert.equal(result.ok, false, mode + ' ' + shape)
      assert.deepEqual(fs.readFileSync(path.join(dir, local)), bytes)
      assert.equal(hasMergeHead(dir), false)
    }
  }
  console.log('OK ignored bytes and both parent/child conflicts survive merge and realign')

  {
    const dir = initRepo('replay-protection')
    const target = git(dir, 'rev-parse', 'HEAD')
    git(dir, 'switch', '-c', 'feature')
    const replayBaseSha = commitFile(dir, 'user.txt', 'discarded user edit\n', 'replay')
    commitFile(dir, 'file.txt', 'worker edit\n', 'worker edit')
    const source = commitFile(dir, 'result.bin', Buffer.from([0, 1, 255, 10]), 'worker')
    git(dir, 'switch', 'main')
    fs.writeFileSync(path.join(dir, 'file.txt'), 'user staged\n')
    git(dir, 'add', 'file.txt')
    fs.appendFileSync(path.join(dir, 'file.txt'), 'user unstaged\n')
    const index = fs.readFileSync(path.join(dir, '.git', 'index'))
    const options = { expectedTargetSha: target, expectedSourceSha: source, replayBaseSha }
    const rejected = await api.mergeBranchIntoWorkdir(dir, 'feature', options)
    assert.equal(rejected.dirty, true)
    assert.deepEqual(fs.readFileSync(path.join(dir, '.git', 'index')), index)
    assert.equal(read(dir, 'file.txt'), 'user staged\nuser unstaged\n')
    assert.equal(fs.existsSync(path.join(dir, 'result.bin')), false)
    const forbidden = await api.commitAllDetailed(dir, 'private C:/Users/testing/secret')
    assert.equal(forbidden.failed, true)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target)
    git(dir, 'restore', '--staged', '--worktree', 'file.txt')
    const delivered = await api.mergeBranchIntoWorkdir(dir, 'feature', options)
    assert.equal(delivered.ok, true, delivered.message)
    assert.equal(fs.existsSync(path.join(dir, 'user.txt')), false)
    assert.deepEqual(fs.readFileSync(path.join(dir, 'result.bin')), Buffer.from([0, 1, 255, 10]))
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target)
    assert.equal(git(dir, 'diff', '--cached', '--name-only'), '')
    console.log('OK preserves staged and unstaged edits, refuses business commits and excludes discarded replay content')
  }

  {
    const dir = initRepo('realign')
    const oldHead = git(dir, 'rev-parse', 'HEAD')
    git(dir, 'checkout', '-b', 'future')
    const newHead = commitFile(dir, 'file.txt', 'future\n', 'future')
    git(dir, 'checkout', 'main')
    git(dir, 'update-ref', 'refs/heads/main', newHead, oldHead)
    assert.equal((await api.realignCleanWorktreeToHead(dir, oldHead)).ok, true)
    assert.equal(read(dir, 'file.txt'), 'future\n')
    clean(dir)

    git(dir, 'reset', '--hard', oldHead)
    write(dir, 'file.txt', 'real staged data\n')
    git(dir, 'add', 'file.txt')
    const stagedTree = git(dir, 'write-tree')
    git(dir, 'update-ref', 'refs/heads/main', newHead, oldHead)
    const refused = await api.realignCleanWorktreeToHead(dir, oldHead)
    assert.equal(refused.ok, false)
    assert.match(refused.reason, /index differs|tree verification failed/)
    assert.equal(git(dir, 'write-tree'), stagedTree)
    assert.equal(git(dir, 'show', ':file.txt'), 'real staged data')
    assert.equal(read(dir, 'file.txt'), 'real staged data\n')
    assert.equal((await api.realignCleanWorktreeToHead(dir, 'invalid')).ok, false)
    console.log('OK real index preserved; phantom index realigned')
  }

  for (const staged of [false, true]) {
    const dir = initRepo(`managed-${staged}`)
    const worktree = await api.createWorktree(dir, `guard_${staged}`, 'main', 'owner')
    assert.ok(worktree)
    git(dir, 'checkout', '-b', 'feature')
    commitFile(dir, 'feature.txt', 'feature\n', 'feature')
    git(dir, 'checkout', 'main')
    if (staged) {
      write(worktree.path, 'file.txt', 'manual\n')
      git(worktree.path, 'add', 'file.txt')
    }
    const result = await api.mergeIntoManagedWorktreeDetached(worktree.path, 'feature', 'owner')
    if (staged) {
      assert.equal(result.ok, false)
      assert.match(result.message, /realignment failed/)
      assert.equal(git(worktree.path, 'show', ':file.txt'), 'manual')
      assert.equal(read(worktree.path, 'file.txt'), 'manual\n')
    } else {
      assert.equal(result.ok, true, result.message)
      assert.equal(read(worktree.path, 'feature.txt'), 'feature\n')
      clean(worktree.path)
    }
  }
  console.log('OK detached managed merges pass previous HEAD into the guard')

  {
    const dir = initRepo('managed-branch-mismatch')
    const worktree = await api.createWorktree(dir, 'guard_mismatch', 'main', 'owner')
    assert.ok(worktree)
    git(dir, 'checkout', '-b', 'feature')
    commitFile(dir, 'feature.txt', 'feature\n', 'feature')
    git(dir, 'checkout', 'main')
    const target = git(dir, 'rev-parse', worktree.branch)
    git(worktree.path, 'checkout', '--detach')
    const result = await api.mergeIntoManagedWorktreeDetached(worktree.path, 'feature', 'owner')
    assert.equal(result.ok, false)
    assert.match(result.message, /does not match owner metadata/)
    assert.equal(git(dir, 'rev-parse', worktree.branch), target)
    clean(worktree.path)
    console.log('OK mismatched managed checkout cannot redirect realignment')
  }

  {
    const dir = initRepo('drift')
    const base = git(dir, 'rev-parse', 'HEAD')
    git(dir, 'checkout', '-b', 'feature')
    const reviewed = commitFile(dir, 'feature.txt', 'first\n', 'first')
    const advanced = commitFile(dir, 'feature.txt', 'second\n', 'second')
    git(dir, 'checkout', 'main')
    const target = commitFile(dir, 'target.txt', 'target\n', 'target')
    const sourceStale = await api.mergeBranchIntoWorkdir(dir, 'feature', { expectedSourceSha: reviewed, expectedTargetSha: target })
    assert.equal(sourceStale.stale, true)
    const targetStale = await api.mergeBranchIntoWorkdir(dir, 'feature', { expectedSourceSha: advanced, expectedTargetSha: base })
    assert.equal(targetStale.stale, true)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target)
    assert.equal(hasMergeHead(dir), false)
    clean(dir)
    git(dir, 'checkout', '--detach')
    const detached = await api.mergeBranchIntoWorkdir(dir, 'feature', { expectedSourceSha: advanced, expectedTargetSha: target })
    assert.equal(detached.ok, false)
    assert.match(detached.message, /detached HEAD/)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target)
    clean(dir)
    console.log('OK source and target drift are rejected before mutation')
  }

  {
    const dir = initRepo('pinned-source')
    git(dir, 'checkout', '-b', 'feature')
    const reviewed = commitFile(dir, 'feature.txt', 'reviewed\n', 'reviewed')
    const advanced = commitFile(dir, 'feature.txt', 'unreviewed\n', 'unreviewed')
    git(dir, 'checkout', 'main')
    const target = commitFile(dir, 'target.txt', 'target\n', 'target')
    git(dir, 'update-ref', 'refs/heads/feature', reviewed, advanced)
    const hook = path.join(dir, '.git', 'hooks', 'pre-merge-commit')
    fs.writeFileSync(hook, `#!/bin/sh\ngit update-ref refs/heads/feature ${advanced} ${reviewed}\n`)
    fs.chmodSync(hook, 0o755)
    const result = await api.mergeBranchIntoWorkdir(dir, 'feature', { expectedSourceSha: reviewed, expectedTargetSha: target })
    assert.equal(result.ok, true, result.message)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target)
    assert.equal(git(dir, 'rev-parse', 'feature'), reviewed)
    assert.equal(read(dir, 'feature.txt'), 'reviewed\n')
    assert.equal(git(dir, 'diff', '--cached', '--name-only'), '')
    assert.equal(git(dir, 'status', '--porcelain'), '?? feature.txt')
    const again = await api.mergeBranchIntoWorkdir(dir, 'feature')
    assert.equal(again.ok, true)
    assert.equal(again.advanced, false)
    console.log('OK private delivery preserves HEAD and index, skips merge hooks and repeats safely')
  }

  for (const keep of [false, true]) {
    const { dir, source, target } = makeConflict(`conflict-${keep}`)
    const result = await api.mergeBranchIntoWorkdir(dir, 'feature', { expectedSourceSha: source, expectedTargetSha: target, keepConflict: keep })
    assert.equal(result.ok, false)
    assert.equal(result.conflict, true)
    assert.deepEqual(result.conflictFiles, ['file.txt'])
    assert.equal(Boolean(result.abortFailed), false)
    assert.equal(Boolean(result.keptConflict), keep)
    assert.equal(hasMergeHead(dir), false)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target)
    assert.equal(git(dir, 'diff', '--cached', '--name-only'), '')
    if (keep) {
      assert.match(read(dir, 'file.txt'), /<<<<<<< /)
      git(dir, 'restore', 'file.txt')
    }
    assert.equal(hasMergeHead(dir), false)
    clean(dir)
  }
  console.log('OK retained conflicts and default abort have correct MERGE_HEAD state')

  for (const drift of ['head', 'branch']) {
    const { dir, source, target } = makeConflict('abort-postcondition-' + drift)
    const changedHead = git(dir, 'commit-tree', git(dir, 'rev-parse', 'HEAD^{tree}'), '-p', target, '-m', 'external advance')
    git(dir, 'branch', 'other', target)
    const originalSpawn = childProcess.spawn
    let injected = false
    childProcess.spawn = function (command, args, options) {
      const child = originalSpawn.call(this, command, args, options)
      if (command === 'git' && args.includes('merge-tree')) {
        child.once('close', (code) => {
          if (code !== 1) return
          if (drift === 'head') git(dir, 'update-ref', 'refs/heads/main', changedHead, target)
          else git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/other')
          injected = true
        })
      }
      return child
    }
    try {
      const result = await api.mergeBranchIntoWorkdir(dir, 'feature', { expectedSourceSha: source, expectedTargetSha: target })
      assert.equal(injected, true)
      assert.equal(result.stale, true)
      assert.equal(hasMergeHead(dir), false)
      clean(dir)
    } finally {
      childProcess.spawn = originalSpawn
    }
  }
  console.log('OK conflict preflight detects HEAD and branch drift')

  {
    const { dir, source, target } = makeConflict('abort-foreign-merge')
    const originalSpawn = childProcess.spawn
    let injected = false
    childProcess.spawn = function (command, args, options) {
      const child = originalSpawn.call(this, command, args, options)
      if (command === 'git' && args.includes('merge-tree')) {
        child.once('close', () => {
          fs.writeFileSync(path.join(dir, '.git', 'MERGE_HEAD'), target + '\n')
          injected = true
        })
      }
      return child
    }
    try {
      const result = await api.mergeBranchIntoWorkdir(dir, 'feature')
      assert.equal(injected, true)
      assert.equal(result.stale, true)
      assert.equal(git(dir, 'rev-parse', 'MERGE_HEAD'), target)
    } finally {
      childProcess.spawn = originalSpawn
      fs.writeFileSync(path.join(dir, '.git', 'MERGE_HEAD'), source + '\n')
      git(dir, 'merge', '--abort')
    }
    clean(dir)
    console.log('OK foreign MERGE_HEAD is not aborted')
  }

  {
    const { dir } = makeConflict('existing-merge')
    try { git(dir, 'merge', '--no-ff', 'feature') } catch {}
    assert.equal(hasMergeHead(dir), true)
    const result = await api.mergeBranchIntoWorkdir(dir, 'main')
    assert.equal(result.ok, false)
    assert.equal(result.conflict, true)
    assert.equal(hasMergeHead(dir), true)
    git(dir, 'merge', '--abort')
    clean(dir)
    console.log('OK existing merge state is checked before ancestor short-circuit')
  }

  {
    const { dir, source, target } = makeConflict('protected-index')
    const { ports, task } = makePorts(dir)
    const index = path.join(dir, '.git', 'index')
    const before = fs.readFileSync(index)
    const result = await merge.mergeTaskIntegrationToBase(ports, task.id, { expectedSourceSha: source, expectedTargetSha: target })
    assert.equal(result.conflict, true)
    assert.equal(task.gitOperation, undefined)
    assert.equal(hasMergeHead(dir), false)
    assert.deepEqual(fs.readFileSync(index), before)
    clean(dir)
    console.log('OK conflict detection leaves user index byte-identical')
  }

  {
    const first = initRepo('lock-first')
    const second = initRepo('lock-second')
    const sibling = path.join(tmp, 'linked-worktree')
    git(first, 'worktree', 'add', '-b', 'linked', sibling)
    const alias = path.join(tmp, 'repo-alias')
    let hasAlias = false
    try {
      fs.symlinkSync(first, alias, process.platform === 'win32' ? 'junction' : 'dir')
      hasAlias = true
    } catch {}
    const entered = gate()
    const release = gate()
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_COMMON_DIR: process.env.GIT_COMMON_DIR }
    process.env.GIT_DIR = path.join(second, '.git')
    process.env.GIT_WORK_TREE = second
    process.env.GIT_COMMON_DIR = path.join(second, '.git')
    let siblingEntered = false
    let aliasEntered = false
    let otherEntered = false
    let firstLock
    let siblingLock
    let aliasLock
    let otherLock
    try {
      firstLock = lock.withRepoWriteLock(first, async () => { entered.open(); await release.promise })
      await entered.promise
      siblingLock = lock.withRepoWriteLock(sibling, async () => { siblingEntered = true })
      if (hasAlias) aliasLock = lock.withRepoWriteLock(alias, async () => { aliasEntered = true })
      otherLock = lock.withRepoWriteLock(second, async () => { otherEntered = true })
      await Promise.race([otherLock, sleep(3000)])
      await sleep(200)
      assert.equal(otherEntered, true)
      assert.equal(siblingEntered, false)
      assert.equal(aliasEntered, false)
    } finally {
      release.open()
      await Promise.all([firstLock, siblingLock, aliasLock, otherLock].filter(Boolean))
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    assert.equal(siblingEntered, true)
    if (hasAlias) assert.equal(aliasEntered, true)
    await assert.rejects(lock.withRepoWriteLock(first, async () => { throw new Error('lock callback failure') }), /lock callback failure/)
    await assert.rejects(lock.withRepoWriteLock('', async () => {}), /repository directory is required/)
    await lock.withRepoWriteLock(sibling, async () => {})
    console.log('OK common-dir lock serializes worktrees, isolates repos, and ignores redirect env')
  }

  for (const retry of [false, true]) {
    const dir = initRepo(`background-lock-${retry}`)
    const { task, ports, store } = makePorts(dir)
    const tracker = new merge.RunBaseMergeTracker(task.id, 'run')
    tracker.baseBranch = 'main'
    const branch = retry ? `agentdeck/task-${task.id}` : 'agentdeck/task_c1'
    git(dir, 'branch', branch)
    tracker.pendingBranches.add(branch)
    const child = { id: 'child', status: 'done', worktree: { branch } }
    store.get = id => id === task.id ? task : child
    let claims = 0
    store.claimGitOperation = () => { claims++; return undefined }
    const input = { leaderTaskId: task.id, childId: child.id, seq: 1, expectedLeader: {}, isActive: () => true }
    let queued
    await lock.withRepoWriteLock(dir, async () => {
      queued = retry ? merge.retryPendingIntegrationBranchToBase(ports, tracker, input) : merge.mergeChildToBase(ports, tracker, input)
      await sleep(1000)
      assert.equal(claims, 0)
    })
    await queued
    assert.equal(claims, 1)
  }

  {
    const { dir, source, target } = makeConflict('workbench-review')
    const { task, ports, store } = makePorts(dir, ['feature', 'alias'])
    git(dir, 'branch', 'alias', source)
    git(dir, 'branch', 'foreign', source)
    git(dir, 'branch', 'same-target', target)
    const queued = []
    let otherWriter, entered = false
    const service = new GitWorkbenchService({
      store, issueStore: { get: () => undefined }, userData: tmp, recentDirs: () => [dir],
      runner: { mergeTaskToBase: (id, opts) => merge.mergeTaskIntegrationToBase(ports, id, opts) },
      ai: {
        agents: [{ id: 'dev', backend: 'codex' }, { id: 'chosen', backend: 'codex' }], presets: [],
        createTask: input => ({ ...input, id: 'resolver' }),
        enqueueTask: async created => {
          otherWriter = lock.withRepoWriteLock(dir, async () => { entered = true })
          await sleep(300)
          queued.push({ created, entered, mergeHead: hasMergeHead(dir) })
        }
      }
    })
    const review = { taskId: task.id, expectedSourceBranch: 'feature', expectedSourceSha: source,
      expectedTargetBranch: 'main', expectedTargetSha: target, strategy: 'keep-conflict-for-agent', conflictAgentId: 'chosen' }
    try {
      git(dir, 'switch', 'same-target')
      assert.equal((await service.mergeIntegration(review)).code, 'stale-ref')
      git(dir, 'switch', 'main')
      for (const invalid of [{ expectedSourceBranch: 'foreign' }, { expectedSourceSha: target }, { expectedTargetSha: source }]) {
        assert.equal((await service.mergeIntegration({ ...review, ...invalid })).code, 'stale-ref')
      }
      assert.equal(hasMergeHead(dir), false)
      const failed = await service.mergeIntegration({ ...review, conflictAgentId: 'missing' })
      assert.equal(failed.ok, true, failed.error)
      assert.match(failed.data.dispatchError, /冲突现场已保留.*重试派发/)
      assert.equal(queued.length, 0)
      assert.equal(hasMergeHead(dir), false)
      git(dir, 'restore', 'file.txt')
      const result = await service.mergeIntegration(review)
      assert.equal(result.ok, true, result.error)
      assert.equal(result.data.dispatchedTaskId, 'resolver')
      assert.equal(result.data.dispatchedTaskTitle, queued[0].created.title)
      assert.equal(queued.length, 1)
      assert.equal(queued[0].created.agentId, 'chosen')
      assert.equal(queued[0].created.workdir, dir)
      assert.equal(queued[0].mergeHead, false)
      assert.equal(queued[0].entered, false)
      await otherWriter
      assert.equal(entered, true)
      git(dir, 'restore', 'file.txt')
    } finally { service.dispose() }
    console.log('OK branch and SHA review, background locks and in-lock conflict dispatch')
  }

  {
    const { dir, source, target } = makeConflict('runner-keep')
    const { ports, task } = makePorts(dir)
    const entered = gate()
    const release = gate()
    const held = lock.withRepoWriteLock(dir, async () => { entered.open(); await release.promise })
    await entered.promise
    let checked = false
    const pending = TaskRunner.prototype.mergeTaskToBase.call({ autoMergePorts: () => ports }, task.id, {
      expectedSourceSha: source,
      expectedTargetSha: target,
      strategy: 'keep-conflict-for-agent',
      beforeMerge: async () => {
        assert.equal(task.gitOperation, undefined)
        checked = true
      }
    })
    await sleep(200)
    assert.equal(checked, false)
    release.open()
    await held
    const result = await pending
    assert.equal(checked, true)
    assert.equal(result.keptConflictForAgent, true)
    assert.deepEqual(result.conflictFiles, ['file.txt'])
    assert.equal(hasMergeHead(dir), false)
    assert.equal(task.gitOperation, undefined)
    git(dir, 'restore', 'file.txt')
    clean(dir)
    console.log('OK runner holds repository lock and forwards callback and conflict strategy')
  }

  {
    const { dir, source, target } = makeConflict('callback-drift')
    const { ports, task } = makePorts(dir)
    const tree = git(dir, 'rev-parse', 'HEAD^{tree}')
    const advanced = git(dir, 'commit-tree', tree, '-p', target, '-m', 'external advance')
    const result = await merge.mergeTaskIntegrationToBase(ports, task.id, {
      expectedSourceSha: source,
      expectedTargetSha: target,
      beforeMerge: async () => { git(dir, 'update-ref', 'refs/heads/main', advanced, target) }
    })
    assert.equal(result.stale, true)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), advanced)
    assert.equal(hasMergeHead(dir), false)
    assert.equal(task.gitOperation, undefined)
    clean(dir)
    console.log('OK final ownership callback cannot bypass target SHA verification')
  }

  {
    const { dir, source, target } = makeConflict('callback-source-drift')
    const { ports, task } = makePorts(dir)
    const tree = git(dir, 'rev-parse', 'feature^{tree}')
    const advanced = git(dir, 'commit-tree', tree, '-p', source, '-m', 'external source advance')
    const result = await merge.mergeTaskIntegrationToBase(ports, task.id, {
      expectedSourceSha: source,
      expectedTargetSha: target,
      beforeMerge: async () => { git(dir, 'update-ref', 'refs/heads/feature', advanced, source) }
    })
    assert.equal(result.stale, true)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target)
    assert.equal(git(dir, 'rev-parse', 'feature'), advanced)
    assert.equal(task.gitOperation, undefined)
    assert.equal(hasMergeHead(dir), false)
    clean(dir)
    console.log('OK final ownership callback cannot bypass source SHA verification')
  }

  {
    const { dir, source, target } = makeConflict('callback-reject')
    const { ports, task } = makePorts(dir)
    await assert.rejects(merge.mergeTaskIntegrationToBase(ports, task.id, {
      expectedSourceSha: source,
      expectedTargetSha: target,
      beforeMerge: async () => { throw new Error('ownership rejected') }
    }), /ownership rejected/)
    assert.equal(task.gitOperation, undefined)
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target)
    assert.equal(hasMergeHead(dir), false)
    await lock.withRepoWriteLock(dir, async () => {})
    clean(dir)
    console.log('OK rejected ownership callback leaves task and repository unlocked')
  }

  {
    const dir = initRepo('auto-source-moves')
    git(dir, 'checkout', '-b', 'feature')
    const source = commitFile(dir, 'feature.txt', 'reviewed\n', 'reviewed')
    const advanced = commitFile(dir, 'feature.txt', 'unreviewed\n', 'unreviewed')
    git(dir, 'checkout', 'main')
    const target = commitFile(dir, 'target.txt', 'target\n', 'target')
    git(dir, 'update-ref', 'refs/heads/feature', source, advanced)
    const { ports, task } = makePorts(dir)
    const originalSpawn = childProcess.spawn
    let moved = false
    childProcess.spawn = function (command, args, options) {
      const child = originalSpawn.call(this, command, args, options)
      if (args.includes('update-ref') && args.some(arg => arg.startsWith('refs/agentdeck/staging/'))) {
        child.once('close', () => {
          git(dir, 'update-ref', 'refs/heads/feature', advanced, source)
          moved = true
        })
      }
      return child
    }
    try {
      const result = await merge.mergeTaskIntegrationToBase(ports, task.id, { expectedSourceSha: source, expectedTargetSha: target })
      assert.equal(result.ok, true, result.error)
      assert.equal(moved, true)
      assert.equal(git(dir, 'rev-parse', 'HEAD'), target)
      assert.equal(git(dir, 'rev-parse', 'feature'), advanced)
      assert.deepEqual(task.integration.pendingBranches, ['feature'])
      assert.equal(read(dir, 'feature.txt'), 'reviewed\n')
    } finally { childProcess.spawn = originalSpawn }
    console.log('OK source advancement during application is retained as pending work')
  }

  {
    const dir = initRepo('multi-source')
    git(dir, 'checkout', '-b', 'first')
    commitFile(dir, 'first.txt', 'first\n', 'first')
    git(dir, 'checkout', 'main')
    git(dir, 'checkout', '-b', 'second')
    const source = commitFile(dir, 'second.txt', 'second\n', 'second')
    git(dir, 'checkout', 'main')
    const target = git(dir, 'rev-parse', 'HEAD')
    const { ports, task } = makePorts(dir, ['first', 'second'])
    const result = await merge.mergeTaskIntegrationToBase(ports, task.id, { expectedSourceSha: source, expectedTargetSha: target })
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(result.sourceBranches, ['second'])
    assert.deepEqual(task.integration.pendingBranches, ['first'])
    assert.equal(fs.existsSync(path.join(dir, 'first.txt')), false)
    assert.equal(read(dir, 'second.txt'), 'second\n')
    assert.ok(git(dir, 'rev-parse', '--verify', 'first'))
    assert.equal(git(dir, 'rev-parse', 'HEAD'), target)
    assert.equal(git(dir, 'status', '--porcelain'), '?? second.txt')
    console.log('OK SHA-bound merge leaves other pending branches untouched')
  }

  const makeWorkbench = (dir, initialTasks = [], taskStore) => {
    const tasks = [...initialTasks]
    const store = taskStore ?? {
      get: (id) => tasks.find((t) => t.id === id),
      list: () => [...tasks],
      claimGitOperation: (claims) => {
        const targets = claims.map((c) => tasks.find((t) => t.id === c.id))
        if (targets.some((t) => !t || t.gitOperation)) return undefined
        const op = { token: 'smoke', owner: { pid: process.pid, instance: 'smoke', token: 'smoke' }, createdAt: Date.now() }
        for (const t of targets) t.gitOperation = op
        return op
      },
      releaseGitOperation: (op) => {
        for (const t of tasks) {
          if (t.gitOperation?.token === op?.token) delete t.gitOperation
        }
      },
      updateIf: (id, expected, patch) => {
        const t = tasks.find((item) => item.id === id)
        if (!t) return undefined
        if (expected?.gitOperationToken && t.gitOperation?.token !== expected.gitOperationToken) return undefined
        Object.assign(t, patch)
        return t
      }
    }
    const ports = { store, pushTask: () => {}, note: () => {} }
    const service = new GitWorkbenchService({
      store,
      issueStore: { get: () => undefined },
      userData: tmp,
      recentDirs: () => [dir],
      runner: { mergeTaskToBase: (id, opts) => merge.mergeTaskIntegrationToBase(ports, id, opts) },
      ai: { agents: [], presets: [], createTask: (input) => input, enqueueTask: async () => {} }
    })
    return { tasks, store, ports, service }
  }

  {
    const dir = initRepo('integrations-zombie-merged')
    git(dir, 'checkout', '-b', 'agentdeck/task-merged')
    commitFile(dir, 'merged.txt', 'merged\n', 'merged commit')
    git(dir, 'checkout', 'main')
    git(dir, 'merge', '--no-ff', '-m', 'merge task-merged', 'agentdeck/task-merged')
    const { service } = makeWorkbench(dir, [
      {
        id: 'deleted', title: 'deleted zombie', status: 'done', workdir: dir, createdAt: 100,
        integration: { branch: 'agentdeck/task-deleted', targetBranch: 'main', mode: 'integration_branch' }
      },
      {
        id: 'merged', title: 'clean merged', status: 'done', workdir: dir, createdAt: 200,
        integration: { branch: 'agentdeck/task-merged', targetBranch: 'main', mode: 'integration_branch' }
      }
    ])
    try {
      const listed = await service.integrations(dir)
      assert.equal(listed.ok, true, listed.error)
      // 已合入但分支仍在：归入可清理，不计入待合入；分支已不存在的记录不列出
      assert.deepEqual(listed.data.items.map(item => [item.branch, item.archived, item.archiveReason, item.needsMerge]),
        [['agentdeck/task-merged', true, 'merged', false]])
      const repos = await service.repos([dir])
      assert.equal(repos.ok, true, repos.error)
      const repo = repos.data.find((item) => item.repoDir === dir)
      assert.ok(repo)
      assert.equal(repo.pendingIntegrationCount, 0)
    } finally {
      service.dispose()
    }
    console.log('OK zombie missing branches are hidden and clean merged branches are archived without pending count')
  }

  {
    const dir = initRepo('integrations-relay-dedupe')
    git(dir, 'checkout', '-b', 'agentdeck/task-relay')
    commitFile(dir, 'relay.txt', 'relay work\n', 'relay commit')
    git(dir, 'checkout', 'main')
    const wt = await api.createWorktreeAtBranch(dir, 'task-relay-integrated', 'agentdeck/task-relay', 'relay-1')
    assert.ok(wt)
    const { service } = makeWorkbench(dir, [
      {
        id: 'relay-1', title: 'stage 1', status: 'done', workdir: wt.path, worktree: wt.metadata,
        phaseIndex: 0, createdAt: 100,
        integration: { branch: 'agentdeck/task-relay', targetBranch: 'main', mode: 'integration_branch' }
      },
      {
        id: 'relay-2', title: 'stage 2', status: 'done', workdir: wt.path, worktree: { ...wt.metadata },
        continuesFrom: 'relay-1', phaseIndex: 1, createdAt: 200,
        integration: { branch: 'agentdeck/task-relay', note: '沿用上一阶段集成分支' }
      }
    ])
    try {
      const listed = await service.integrations(dir)
      assert.equal(listed.ok, true, listed.error)
      assert.equal(listed.data.items.length, 1)
      const [item] = listed.data.items
      assert.equal(item.kind, 'integration')
      assert.equal(item.taskId, 'relay-2')
      assert.equal(item.branch, 'agentdeck/task-relay')
      assert.equal(item.worktreePath, wt.path)
      assert.equal(item.needsMerge, true)
      assert.ok(item.aheadCount > 0)
      assert.ok(item.changedFiles.some((file) => file.path === 'relay.txt'))
      const repos = await service.repos([dir])
      assert.equal(repos.ok, true, repos.error)
      assert.equal(repos.data.find((repo) => repo.repoDir === dir)?.pendingIntegrationCount, 1)
    } finally {
      service.dispose()
    }
    console.log('OK multi-stage relay tasks and integrated worktree merge into a single integration item')
  }

  {
    const dir = initRepo('integrations-dirty-integrated')
    git(dir, 'checkout', '-b', 'agentdeck/task-dirtywt')
    commitFile(dir, 'landed.txt', 'already landed\n', 'dirtywt commit')
    git(dir, 'checkout', 'main')
    git(dir, 'merge', '--no-ff', '-m', 'merge dirtywt', 'agentdeck/task-dirtywt')
    const wt = await api.createWorktreeAtBranch(dir, 'task-dirtywt-integrated', 'agentdeck/task-dirtywt', 'dirtywt')
    assert.ok(wt)
    write(wt.path, 'dirty.txt', 'uncommitted wip\n')
    const { service } = makeWorkbench(dir, [
      {
        id: 'dirtywt', title: 'dirty integrated tree', status: 'done', workdir: wt.path, worktree: wt.metadata,
        createdAt: 100,
        integration: { branch: 'agentdeck/task-dirtywt', targetBranch: 'main', mode: 'integration_branch' }
      }
    ])
    try {
      const listed = await service.integrations(dir)
      assert.equal(listed.ok, true, listed.error)
      assert.equal(listed.data.items.length, 1)
      const [item] = listed.data.items
      assert.equal(item.kind, 'integration')
      assert.equal(item.aheadCount, 0)
      // 工作树里未提交的内容也算交付，不能因分支已合入就被漏掉
      assert.equal(item.needsMerge, true)
      assert.equal(item.delivery.includesUncommitted, true)
      assert.equal(item.worktreePath, wt.path)
      assert.deepEqual(item.changedFiles.map((file) => file.path), ['dirty.txt'])
    } finally {
      service.dispose()
    }
    console.log('OK merged integration branch with dirty integrated worktree keeps uncommitted work visible in one item')
  }

  {
    const dir = initRepo('merge-integration-cleanup')
    git(dir, 'checkout', '-b', 'agentdeck/task-clean')
    const sourceSha = commitFile(dir, 'clean.txt', 'clean feature\n', 'clean feature')
    git(dir, 'checkout', 'main')
    const targetSha = git(dir, 'rev-parse', 'HEAD')
    const realStore = new TaskStore(path.join(tmp, 'relay-store'))
    const first = realStore.create({ title: 'clean stage 1', prompt: 'fixture', backend: 'mock', workdir: dir, phaseIndex: 0 })
    const wt = await api.createWorktreeAtBranch(dir, 'task-clean-integrated', 'agentdeck/task-clean', first.id)
    assert.ok(wt)
    realStore.update(first.id, { status: 'done', workdir: wt.path, worktree: wt.metadata,
      integration: { branch: wt.branch, targetBranch: 'main', mode: 'integration_branch' } })
    const next = realStore.create({ title: 'clean stage 2', prompt: 'fixture', backend: 'mock', workdir: wt.path, phaseIndex: 1 })
    const nextState = { status: 'done', worktree: { ...wt.metadata }, integration: { branch: wt.branch, note: '沿用集成分支' } }
    realStore.update(next.id, nextState)
    const { service } = makeWorkbench(dir, [], realStore)
    try {
      const refused = await service.mergeIntegration({ taskId: next.id, expectedSourceBranch: wt.branch, expectedSourceSha: sourceSha,
        expectedTargetBranch: 'main', expectedTargetSha: targetSha })
      assert.equal(refused.ok, false, '没有接力关系的任务不能接管他人的工作树')
      assert.equal(fs.existsSync(path.join(dir, 'clean.txt')), false)
      assert.equal(git(wt.path, 'rev-parse', 'HEAD'), sourceSha)
      realStore.update(next.id, { ...nextState, continuesFrom: first.id })
      const before = await service.integrations(dir)
      assert.equal(before.ok, true, before.error)
      assert.equal(before.data.items.length, 1)
      const item = before.data.items[0]
      assert.equal(item.taskId, next.id)
      const merged = await service.mergeIntegration({
        taskId: item.taskId,
        expectedSourceBranch: item.branch,
        expectedSourceSha: item.sourceSha,
        expectedTargetBranch: item.targetBranch,
        expectedTargetSha: item.targetSha
      })
      assert.equal(merged.ok, true, merged.error)
      assert.equal(item.sourceSha, sourceSha)
      assert.equal(item.targetSha, targetSha)
      assert.equal(read(dir, 'clean.txt'), 'clean feature\n')
      assert.equal(git(dir, 'branch', '--list', 'agentdeck/task-clean'), '')
      assert.equal(realStore.get(next.id).integration?.mode, 'merged_to_base')
      assert.equal(realStore.get(first.id).integration?.mode, 'merged_to_base')
      assert.equal(realStore.get(next.id).worktree, undefined)
      assert.equal(realStore.get(first.id).worktree, undefined)
      assert.ok(realStore.get(first.id).deliveryCleanup?.some(row => row.archive?.sourceSha === sourceSha))
      assert.equal(realStore.list().some(t => t.gitOperation), false)
      const after = await service.integrations(dir)
      assert.equal(after.ok, true, after.error)
      assert.equal(after.data.items.length, 0)
      const recovery = await service.previewDeliveryHistory(dir)
      assert.ok(recovery.ok && recovery.data.recoveries.some(row => row.taskId === first.id && row.version))
      const repos = await service.repos([dir])
      assert.equal(repos.ok, true, repos.error)
      assert.equal(repos.data.find((repo) => repo.repoDir === dir)?.pendingIntegrationCount, 0)
      assert.equal(git(dir, 'rev-parse', 'HEAD'), targetSha)
      assert.equal(git(dir, 'status', '--porcelain'), '?? clean.txt')
    } finally {
      service.dispose()
    }
    console.log('OK SHA-bound mergeIntegration atomically deletes source branch and clears workbench items')
  }

  console.log('git realign/merge guard smoke passed')
} finally {
  api?.clearWorktreePool?.()
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
