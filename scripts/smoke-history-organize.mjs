import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const tempParent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(tempParent, 'agentdeck-history-organize-')))
assert.equal(path.dirname(temp), tempParent)
assert.match(path.basename(temp), /^agentdeck-history-organize-[a-z0-9]+$/i)
const repo = path.join(temp, 'repo')
const project = path.resolve(import.meta.dirname, '..')
const bundle = path.join(temp, 'history.cjs')
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
}).trimEnd()
const put = (dir, name, bytes) => fs.writeFileSync(path.join(dir, name), bytes)
const head = dir => git(dir, 'rev-parse', 'HEAD')
const gitIndex = dir => fs.readFileSync(git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index'))

try {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  Object.assign(process.env, {
    HOME: temp, USERPROFILE: temp, XDG_CONFIG_HOME: temp, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    TEMP: temp, TMP: temp, TMPDIR: temp
  })
  await build({
    stdin: { resolveDir: project, contents: `
      export { createWorktree } from './src/main/git'
      export { TaskStore } from './src/main/store'
      export { previewHistory, organizeHistory } from './src/main/git-ui/delivery-history'
      export { verifyDelivery } from './src/main/git-ui/delivery-archive'
      export { inspectDelivery } from './src/main/git-ui/delivery'
      export { GitWorkbenchService } from './src/main/git-ui'
    ` },
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: bundle
  })
  const { createWorktree, TaskStore, previewHistory, organizeHistory, verifyDelivery, inspectDelivery, GitWorkbenchService } =
    createRequire(import.meta.url)(bundle)
  fs.mkdirSync(repo)
  assert.equal(path.dirname(fs.realpathSync(repo)), temp)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'History Smoke')
  git(repo, 'config', 'user.email', 'history-smoke@example.com')
  git(repo, 'config', 'core.autocrlf', 'false')
  put(repo, 'base.txt', 'base\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'base')
  const originalBase = head(repo)
  const storeDir = path.join(temp, 'store')
  const store = new TaskStore(storeDir)
  const createTask = (name, parentTaskId) => store.create({
    title: name, prompt: 'fixture', workdir: repo, backend: 'fake', agentId: 'worker', parentTaskId
  })
  const finish = (task, patch = {}) => store.update(task.id, { status: 'done', runId: `run-${task.id}`, ...patch })
  const leader = finish(createTask('leader'))
  const child = async (name, { empty = false, status = 'done' } = {}) => {
    const task = createTask(name, leader.id)
    const created = await createWorktree(repo, name, 'main', task.id)
    assert.ok(created, name)
    const tree = created.metadata
    assert.equal(path.dirname(path.dirname(tree.path)), repo)
    const file = `${name}.txt`
    if (!empty) {
      put(tree.path, file, `delivery ${name}\n`)
      git(tree.path, 'add', file)
      git(tree.path, 'commit', '-qm', name)
    }
    const sha = head(tree.path)
    finish(task, { status, workdir: tree.path, worktree: tree, delegateSourceRunId: leader.runId })
    return { id: task.id, file, branch: tree.branch, path: tree.path, sha }
  }
  const landed = await child('landed')
  const empty = await child('empty', { empty: true })
  const removal = await child('removal')
  const sessionFailure = await child('session-failure')
  const old = await child('old')
  const lateChange = await child('late-change')
  const applied = await child('applied')
  const rewritten = await child('rewritten')
  const held = await child('held', { status: 'failed' })
  const manual = await child('manual')
  const external = await child('external')
  const partial = await child('partial')
  put(partial.path, 'omitted.txt', 'still missing\n')
  git(partial.path, 'add', 'omitted.txt')
  git(partial.path, 'commit', '-qm', 'second part')
  partial.sha = head(partial.path)
  const running = await child('running', { status: 'running' })
  const orphan = await createWorktree(repo, 'orphan', 'main', 'missing-owner')
  assert.ok(orphan)
  const malformed = path.join(repo, '.agentdeck-worktrees', 'missing-sidecar')
  fs.mkdirSync(malformed)
  for (const source of [landed, removal, sessionFailure, old, lateChange, rewritten, manual, external]) {
    assert.equal(git(repo, 'rev-parse', source.branch), source.sha)
    git(repo, 'cherry-pick', source.sha)
  }
  put(repo, rewritten.file, 'changed independently after cherry-pick\n')
  put(repo, partial.file, fs.readFileSync(path.join(partial.path, partial.file)))
  git(repo, 'add', rewritten.file, partial.file)
  git(repo, 'commit', '-qm', 'rewrite')
  put(repo, applied.file, fs.readFileSync(path.join(applied.path, applied.file)))

  const pending = [landed, empty, removal, sessionFailure, old, lateChange, applied, rewritten, manual, external, partial]
  const proof = (source, decision) => ({
    sourceSha: source.sha, snapshotSha: source.sha, baseSha: originalBase, targetBranch: 'main', targetSha: originalBase,
    ...(decision ? { decision } : {})
  })
  const unaffectedDecision = proof(manual, { childTaskId: manual.id })
  store.update(leader.id, { integration: {
    mode: 'fallback_dirty', runId: leader.runId, branch: landed.branch, targetBranch: 'main',
    pendingBranches: pending.map(source => source.branch),
    retryHeads: Object.fromEntries(pending.map(source => [source.branch, source.sha])),
    workspaceApplied: { [landed.branch]: proof(landed), [applied.branch]: proof(applied), [manual.branch]: unaffectedDecision },
    heldBranches: [{ branch: held.branch, reason: 'failed', taskId: held.id }]
  } })
  store.update(landed.id, { deliveryReview: {
    verdict: 'pass', childRunId: store.get(landed.id).runId, reviewerRunId: leader.runId,
    at: Date.now(), targetBranch: 'main', sources: { [landed.branch]: landed.sha, [held.branch]: held.sha }
  } })
  const unrelated = finish(createTask('unrelated'))
  store.update(unrelated.id, { integration: { mode: 'fallback_dirty', targetBranch: 'main', pendingBranches: [external.branch] } })
  git(repo, 'pack-refs', '--all')

  const sessions = []
  const pushed = []
  const deps = { store, runner: {
    hasPendingRetry: () => false,
    pushTask: id => pushed.push(id),
    releaseWorktreeSessions: async dir => {
      sessions.push(dir)
      if (dir === lateChange.path) put(repo, lateChange.file, 'changed after confirmation\n')
      return dir !== sessionFailure.path
    }
  } }
  const inspect = async (source, targetSha) => {
    assert.equal(source.root, repo)
    assert.equal(source.baseSha, originalBase)
    const indexTreeSha = git(repo, 'rev-parse', `${source.sourceSha}^{tree}`)
    const dirty = !!git(source.worktreePath, 'status', '--porcelain', '--untracked-files=all')
    const report = dirty
      ? { verdict: 'pending', baseSha: source.baseSha, snapshotSha: source.sourceSha, files: [], includesUncommitted: true }
      : await inspectDelivery({ ...source, targetSha })
    const hash = createHash('sha256')
    for (const { path: file } of report.files) {
      const targetFile = path.join(repo, file)
      hash.update(file).update('\0')
      hash.update(fs.existsSync(targetFile) ? fs.readFileSync(targetFile) : '[absent]')
    }
    return { report, indexTreeSha, rawTreeSha: dirty ? undefined : indexTreeSha, dirty, workspaceDigest: hash.digest('hex') }
  }
  const refs = () => git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')
  const objects = () => git(repo, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
  const archiveRefs = () => git(repo, 'for-each-ref', '--format=%(refname)', 'refs/agentdeck/deliveries')
  const find = (preview, source) => {
    const item = preview.items.find(item => item.path === source.path)
    assert.ok(item, JSON.stringify(source))
    return item
  }
  const input = (preview, versions) => ({
    dir: repo, expectedHeadSha: preview.headSha, expectedBranch: preview.branch, confirmed: true, versions
  })
  const organize = async (preview, versions) => {
    const result = await organizeHistory(deps, repo, input(preview, versions), inspect)
    assert.ok(result.ok, JSON.stringify(result))
    return result.data.results
  }
  const before = { refs: refs(), objects: objects(), index: gitIndex(repo), childIndex: gitIndex(landed.path),
    tasks: JSON.stringify(store.list()), archives: archiveRefs() }
  const service = new GitWorkbenchService({ ...deps, userData: storeDir, recentDirs: () => [repo], issueStore: { get: () => undefined } })
  const livePreview = async () => {
    const result = await service.previewDeliveryHistory(repo)
    assert.ok(result.ok, JSON.stringify(result))
    return result.data
  }
  const live = await livePreview()
  assert.ok(live.items.length >= 10)
  assert.equal(find(live, partial).evidence, 'partial')
  assert.equal(find(live, running).reason, 'busy')
  assert.equal(find(live, applied).evidence, 'workspace')
  assert.equal(find(live, rewritten).action, 'retain')
  const preview = await previewHistory(deps, repo, inspect)
  const again = await previewHistory(deps, repo, inspect)
  assert.deepEqual(again, preview)
  assert.equal(before.refs, refs())
  assert.equal(before.objects, objects())
  assert.deepEqual(before.index, gitIndex(repo))
  assert.deepEqual(before.childIndex, gitIndex(landed.path))
  assert.equal(before.tasks, JSON.stringify(store.list()))
  assert.equal(before.archives, archiveRefs())
  assert.deepEqual(sessions, [])
  assert.deepEqual(pushed, [])
  assert.equal(find(preview, landed).evidence, 'landed')
  assert.equal(find(preview, landed).action, 'release')
  assert.equal(find(preview, empty).evidence, 'empty')
  assert.equal(find(preview, empty).action, 'release')
  assert.equal(find(preview, applied).evidence, 'workspace')
  assert.equal(find(preview, rewritten).evidence, 'uncertain')
  for (const [source, reason] of [
    [orphan, 'ownership'], [{ path: malformed }, 'ownership'], [held, 'protected'],
    [manual, 'protected'], [external, 'dependency'], [rewritten, 'incomplete'], [applied, 'uncommitted']
  ]) {
    assert.equal(find(preview, source).action, 'retain')
    assert.equal(find(preview, source).reason, reason)
  }
  console.log('OK read-only stable preview lists orphan/failed trees and retains worktree-only, rewritten, manual and externally referenced deliveries')

  const version = source => find(preview, source).version
  for (const [versions, confirmed] of [
    [[], true], [[version(landed), version(landed)], true], [new Array(1), true],
    [[version(landed).toUpperCase()], true], [[version(landed)], false],
    [Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, '0')), true]
  ]) {
    assert.equal((await organizeHistory(deps, repo, { ...input(preview, versions), confirmed }, inspect)).code, 'bad-request')
  }
  assert.deepEqual(sessions, [])
  put(old.path, 'untracked.txt', 'dirty after preview\n')
  const order = [old, applied, sessionFailure, landed, lateChange, empty, removal]
  const selected = order.map(source => find(live, source).version)
  const actual = await service.organizeDeliveryHistory(input(live, selected))
  assert.ok(actual.ok, JSON.stringify(actual))
  const result = actual.data.results
  assert.deepEqual(result.map(row => [row.status, row.reason]), [
    ['skipped', 'stale'], ['skipped', 'uncommitted'], ['failed', 'cleanup'], ['pooled', undefined],
    ['skipped', 'stale'], ['pooled', undefined], ['removed', undefined]
  ], JSON.stringify(result))
  assert.deepEqual(result.map(row => row.version), selected)
  assert.deepEqual(sessions, [sessionFailure, landed, lateChange, empty, removal].map(source => source.path))
  const finalLeader = store.get(leader.id)
  const released = [landed, empty, removal]
  const remaining = pending.filter(source => !released.includes(source))
  assert.deepEqual(finalLeader.integration.pendingBranches, remaining.map(source => source.branch))
  assert.equal(finalLeader.integration.branch, remaining[0].branch)
  assert.deepEqual(finalLeader.integration.retryHeads, Object.fromEntries(remaining.map(source => [source.branch, source.sha])))
  assert.deepEqual(finalLeader.integration.workspaceApplied, { [applied.branch]: proof(applied), [manual.branch]: unaffectedDecision })
  assert.deepEqual(finalLeader.integration.heldBranches, [{ branch: held.branch, reason: 'failed', taskId: held.id }])
  assert.deepEqual(store.get(landed.id).deliveryReview.sources, { [held.branch]: held.sha })
  assert.deepEqual(store.get(unrelated.id).integration.pendingBranches, [external.branch])
  assert.equal(before.refs, refs())
  const reloaded = new TaskStore(storeDir)
  assert.deepEqual(reloaded.get(leader.id).integration, finalLeader.integration)
  for (const source of [...released, lateChange]) {
    const task = reloaded.get(source.id)
    assert.equal(task.gitOperation, undefined)
    const row = task.deliveryCleanup.find(row => row.branch === source.branch)
    assert.ok(row?.archive, source.branch)
    assert.equal(row.archive.sourceSha, source.sha)
    assert.ok(archiveRefs().split(/\r?\n/).includes(row.archive.ref))
    await verifyDelivery(repo, row.archive)
  }
  for (const source of [old, sessionFailure, lateChange, applied, manual]) {
    assert.equal(head(source.path), source.sha)
    assert.equal(git(source.path, 'branch', '--show-current'), source.branch)
  }
  assert.equal(git(landed.path, 'branch', '--show-current'), '')
  assert.equal(git(empty.path, 'branch', '--show-current'), '')
  assert.equal(fs.existsSync(removal.path), false)
  assert.equal(store.list().some(task => task.gitOperation), false)
  assert.ok(pushed.includes(leader.id))
  console.log('OK two pool returns and one targeted removal have verified archives after TaskStore reload, preserve branch refs, and settle only successful sources')
  console.log('OK stale content, session failure and target worktree drift preserve source and pending entries')

  const replay = await organize(preview, released.map(version))
  assert.ok(replay.every(row => row.status === 'skipped' && row.reason === 'stale'))
  const fresh = await previewHistory(deps, repo, inspect)
  for (const source of released) assert.ok(!fresh.items.some(item => item.path === source.path))
  fs.unlinkSync(path.join(repo, applied.file))
  const after = await livePreview()
  assert.equal(find(after, applied).evidence, 'pending')
  assert.equal(find(after, applied).action, 'retain')
  const saved = after.recoveries.find(item => item.taskId === removal.id)
  assert.ok(saved?.version)
  const restored = await service.restoreDeliveryArchive({ dir: repo, taskId: removal.id, version: saved.version, confirmed: true })
  assert.ok(restored.ok, JSON.stringify(restored))
  assert.equal(path.dirname(fs.realpathSync(restored.data.path)), temp)
  assert.equal(fs.readFileSync(path.join(restored.data.path, removal.file), 'utf8'), 'delivery removal\n')
  assert.equal(fs.existsSync(removal.path), false)
  assert.deepEqual(before.index, gitIndex(repo))
  assert.equal(before.refs, refs())
  assert.equal(store.list().some(task => task.gitOperation), false)
  console.log('PASS real GitWorkbenchService mixed entries', live.items.length, 'partial / rewritten / in use / undo / restore', result.map(item => item.status))
  await service.dispose()
  git(repo, 'commit', '--allow-empty', '-qm', 'move target')
  assert.deepEqual((await organize(fresh, [find(fresh, manual).version])).map(row => [row.status, row.reason]), [['skipped', 'stale']])
  console.log('OK consumed versions, pool slots, removed trees and changed target are rejected')
} finally {
  assert.equal(path.dirname(fs.realpathSync(temp)), tempParent)
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
