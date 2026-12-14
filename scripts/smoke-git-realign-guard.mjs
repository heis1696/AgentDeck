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

try {
  await build({
    stdin: {
      contents: [
        `export * as git from './src/main/git'`,
        `export * as merge from './src/main/auto-merge'`,
        `export * as lock from './src/main/git-ui/lock'`,
        `export { GitWorkbenchService } from './src/main/git-ui'`,
        `export { TaskRunner } from './src/main/runner'`
      ].join('\n'),
      resolveDir: root,
      sourcefile: 'smoke-git-realign-entry.ts',
      loader: 'ts'
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent'
  })
  const { git: api, merge, lock, TaskRunner, GitWorkbenchService } = await import(pathToFileURL(outfile).href)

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
    assert.deepEqual(git(dir, 'show', '-s', '--format=%P', 'HEAD').split(' '), [target, reviewed])
    assert.equal(git(dir, 'rev-parse', 'feature'), advanced)
    assert.equal(read(dir, 'feature.txt'), 'reviewed\n')
    clean(dir)
    console.log('OK merge uses reviewed OID even if branch moves during merge')
  }

  for (const keep of [false, true]) {
    const { dir, source, target } = makeConflict(`conflict-${keep}`)
    const result = await api.mergeBranchIntoWorkdir(dir, 'feature', { expectedSourceSha: source, expectedTargetSha: target, keepConflict: keep })
    assert.equal(result.ok, false)
    assert.equal(result.conflict, true)
    assert.deepEqual(result.conflictFiles, ['file.txt'])
    assert.equal(Boolean(result.abortFailed), false)
    assert.equal(Boolean(result.keptConflict), keep)
    assert.equal(hasMergeHead(dir), keep)
    if (keep) {
      assert.match(read(dir, 'file.txt'), /<<<<<<< HEAD/)
      git(dir, 'merge', '--abort')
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
      if (command === 'git' && args.includes('--abort')) {
        child.once('close', (code) => {
          if (code !== 0) return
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
      assert.equal(result.abortFailed, true)
      assert.equal(hasMergeHead(dir), false)
      clean(dir)
    } finally {
      childProcess.spawn = originalSpawn
    }
  }
  console.log('OK abort postconditions detect HEAD and branch drift')

  {
    const { dir, source, target } = makeConflict('abort-foreign-merge')
    const originalSpawn = childProcess.spawn
    let injected = false
    childProcess.spawn = function (command, args, options) {
      const child = originalSpawn.call(this, command, args, options)
      if (command === 'git' && args.includes('--no-overwrite-ignore')) {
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
      assert.equal(result.abortFailed, true)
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
    const { dir, source, target } = makeConflict('abort-failure')
    const { ports, task } = makePorts(dir)
    const gitDir = path.join(dir, '.git')
    const indexLock = path.join(gitDir, 'index.lock')
    let blocked = false
    const poll = setInterval(() => {
      if (!blocked && fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) {
        try {
          fs.writeFileSync(indexLock, 'external lock', { flag: 'wx' })
          blocked = true
        } catch {}
      }
    }, 1)
    try {
      const result = await merge.mergeTaskIntegrationToBase(ports, task.id, { expectedSourceSha: source, expectedTargetSha: target })
      assert.equal(blocked, true)
      assert.equal(result.conflict, true)
      assert.equal(result.abortFailed, true)
      assert.match(result.error, /中止失败/)
      assert.equal(task.gitOperation, undefined)
      assert.equal(hasMergeHead(dir), true)
    } finally {
      clearInterval(poll)
      if (blocked) fs.rmSync(indexLock, { force: true })
      if (hasMergeHead(dir)) git(dir, 'merge', '--abort')
    }
    assert.equal(hasMergeHead(dir), false)
    clean(dir)
    console.log('OK failed abort is reported and leaves conflict evidence')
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
    const input = { leaderTaskId: task.id, childId: child.id, seq: 1, trigger: 'review_pass', expectedLeader: {}, isActive: () => true }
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
          queued.push({ created, entered, mergeHead: git(dir, 'rev-parse', 'MERGE_HEAD') })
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
      assert.equal(hasMergeHead(dir), true)
      git(dir, 'merge', '--abort')
      const result = await service.mergeIntegration(review)
      assert.equal(result.ok, true, result.error)
      assert.equal(result.data.dispatchedTaskId, 'resolver')
      assert.equal(result.data.dispatchedTaskTitle, queued[0].created.title)
      assert.equal(queued.length, 1)
      assert.equal(queued[0].created.agentId, 'chosen')
      assert.equal(queued[0].created.workdir, dir)
      assert.equal(queued[0].mergeHead, source)
      assert.equal(queued[0].entered, false)
      await otherWriter
      assert.equal(entered, true)
      git(dir, 'merge', '--abort')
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
    assert.equal(hasMergeHead(dir), true)
    assert.equal(task.gitOperation, undefined)
    git(dir, 'merge', '--abort')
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
    const hook = path.join(dir, '.git', 'hooks', 'pre-merge-commit')
    fs.writeFileSync(hook, `#!/bin/sh\ngit update-ref refs/heads/feature ${advanced} ${source}\n`)
    fs.chmodSync(hook, 0o755)
    const { ports, task } = makePorts(dir)
    const result = await merge.mergeTaskIntegrationToBase(ports, task.id, { expectedSourceSha: source, expectedTargetSha: target })
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(git(dir, 'show', '-s', '--format=%P', 'HEAD').split(' '), [target, source])
    assert.equal(git(dir, 'rev-parse', 'feature'), advanced)
    assert.deepEqual(task.integration.pendingBranches, ['feature'])
    assert.equal(read(dir, 'feature.txt'), 'reviewed\n')
    clean(dir)
    console.log('OK source advancement during merge is retained as pending work')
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
    clean(dir)
    console.log('OK SHA-bound merge leaves other pending branches untouched')
  }

  console.log('git realign/merge guard smoke passed')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
