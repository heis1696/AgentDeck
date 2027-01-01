import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-delivery-reclaim-')))
const repo = path.join(sandbox, 'repo')
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
const sidecar = tree => path.join(repo, '.agentdeck-worktrees', '.metadata', path.basename(tree.path) + '.json')
const sidecarText = tree => fs.readFileSync(sidecar(tree), 'utf8')
const linkType = process.platform === 'win32' ? 'junction' : 'dir'

try {
  const outfile = path.join(sandbox, 'delivery-reclaim.cjs')
  await build({
    stdin: {
      contents: [
        'export { reclaimDeliveryTree } from "./src/main/git/delivery-reclaim"',
        'export { commitAllDetailed, createWorktree, createWorktreeAtBranch, reopenWorktreeForBranch, acquireWorktreeDeleteLock, isWorktreeLockedForDelete,',
        '  setWorktreePathLockProbeForTest, setWorktreeManualKeep, worktreeInPool } from "./src/main/git"'
      ].join('\n'),
      resolveDir: path.resolve(import.meta.dirname, '..')
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18'
  })
  const {
    reclaimDeliveryTree, commitAllDetailed, createWorktree, createWorktreeAtBranch, reopenWorktreeForBranch, acquireWorktreeDeleteLock, isWorktreeLockedForDelete,
    setWorktreePathLockProbeForTest, setWorktreeManualKeep, worktreeInPool
  } = await import(pathToFileURL(outfile).href)
  fs.mkdirSync(repo)
  git(repo, 'init', '-qb', 'main')
  git(repo, 'config', 'user.name', 'AgentDeck Smoke')
  git(repo, 'config', 'user.email', 'smoke@example.com')
  git(repo, 'config', 'core.autocrlf', 'false')
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n')
  git(repo, 'add', 'base.txt')
  git(repo, 'commit', '-qm', 'base')
  const sourceSha = git(repo, 'rev-parse', 'HEAD')
  const treeOid = git(repo, 'rev-parse', 'HEAD^{tree}')
  const create = async name => {
    const result = await createWorktree(repo, name, 'main', 'smoke-owner')
    assert.ok(result?.metadata, name)
    return result.metadata
  }
  const attached = tree => assert.equal(git(tree.path, 'symbolic-ref', '--short', 'HEAD'), tree.branch)
  const retained = (result, reason, status = 'retained') => {
    assert.equal(result.ok, false)
    assert.equal(result.status, status)
    assert.match(result.reason, reason)
  }
  const assertBranch = (tree, sha = sourceSha) => assert.equal(git(repo, 'rev-parse', '--verify', `refs/heads/${tree.branch}`), sha)
  const request = (tree, overrides = {}) => {
    const events = []
    const expectedSha = overrides.sourceSha ?? sourceSha
    const archive = {
      ref: 'refs/agentdeck/deliveries/injected', branch: tree.branch, sourceSha: expectedSha,
      baseSha: sourceSha, snapshotSha: expectedSha, indexTreeSha: treeOid, dirty: false, createdAt: Date.now()
    }
    const run = () => reclaimDeliveryTree({
      tree, sourceSha: expectedSha, allowDirty: false,
      guard: () => {
        events.push('guard')
        return overrides.guard ? overrides.guard() : null
      },
      releaseSessions: async dir => {
        events.push('release')
        assert.equal(dir, tree.path)
        assert.equal(isWorktreeLockedForDelete(dir), true)
        return overrides.releaseSessions ? overrides.releaseSessions() : true
      },
      prepare: async () => {
        events.push('prepare')
        assert.equal(isWorktreeLockedForDelete(tree.path), true)
        return overrides.prepare ? overrides.prepare(archive) : archive
      },
      verify: async value => {
        events.push('verify')
        assert.equal(isWorktreeLockedForDelete(tree.path), true)
        if (overrides.verify) await overrides.verify(value)
      },
      ...(overrides.allowDirty ? { allowDirty: true } : {})
    })
    return { events, run }
  }
  const callbacks = events => events.filter(event => event !== 'guard')
  const dirty = await create('dirty')
  const failures = await create('failures')
  const newOwner = await create('new-owner')
  const changedSource = await create('changed-source')
  const duringDetach = await create('during-detach')
  const linked = await create('linked')
  const disappear = await create('disappear')
  const duplicate = await create('duplicate')
  const fallback = await create('fallback')
  const secondSlot = await create('second-slot')
  const clean = await create('clean')

  const original = sidecarText(failures)
  for (const [overrides, reason, status, expected] of [
    [{ releaseSessions: () => false }, /session/, 'failed', ['release']],
    [{ releaseSessions: () => { throw new Error('release failed') } }, /release failed/, 'failed', ['release']],
    [{ prepare: () => { throw new Error('prepare failed') } }, /prepare failed/, 'failed', ['release', 'prepare']],
    [{ verify: () => { throw new Error('verify failed') } }, /verify failed/, 'retained', ['release', 'prepare', 'verify']]
  ]) {
    const attempt = request(failures, overrides)
    retained(await attempt.run(), reason, status)
    assert.deepEqual(callbacks(attempt.events), expected)
    assert.equal(sidecarText(failures), original)
    assert.equal(isWorktreeLockedForDelete(failures.path), false)
    attached(failures)
  }
  let verificationRan = false
  const blocked = request(failures, {
    guard: () => verificationRan ? 'task reopened before mutation' : null,
    verify: () => { verificationRan = true }
  })
  retained(await blocked.run(), /task reopened/)
  assert.deepEqual(callbacks(blocked.events), ['release', 'prepare', 'verify'])
  attached(failures)
  assert.equal(sidecarText(failures), original)
  console.log('OK release, prepare, verify and post-verify guard failures preserve the tree and sidecar')

  assert.equal(await setWorktreeManualKeep(failures.path), true)
  let attempt = request(failures)
  retained(await attempt.run(), /manual keep/)
  assert.deepEqual(callbacks(attempt.events), [])
  assert.equal(await setWorktreeManualKeep(failures.path, false), true)
  git(repo, 'worktree', 'lock', failures.path)
  attempt = request(failures)
  retained(await attempt.run(), /locked/)
  assert.deepEqual(callbacks(attempt.events), [])
  assert.ok(git(repo, 'worktree', 'list', '--porcelain').includes('locked'))
  git(repo, 'worktree', 'unlock', failures.path)
  const release = acquireWorktreeDeleteLock(failures.path)
  try {
    attempt = request(failures)
    retained(await attempt.run(), /deletion lock/)
    assert.deepEqual(callbacks(attempt.events), [])
  } finally {
    release()
  }
  console.log('OK manual keep, Git lock and existing deletion lock block session release')

  const nextOwner = JSON.stringify({ ...newOwner, ownerTaskId: 'subsequent-owner' })
  const changed = await request(newOwner, { verify: () => fs.writeFileSync(sidecar(newOwner), nextOwner) }).run()
  retained(changed, /ownership changed/)
  assert.equal(changed.code, 'owner-changed')
  assert.equal(sidecarText(newOwner), nextOwner)
  attached(newOwner)
  const drifted = await request(changedSource, { verify: () => git(changedSource.path, 'commit', '--allow-empty', '-qm', 'new version') }).run()
  retained(drifted, /source SHA changed/)
  assert.equal(drifted.code, 'branch-drifted')
  assertBranch(changedSource, git(changedSource.path, 'rev-parse', 'HEAD'))
  attached(changedSource)
  const changedAfterDetach = JSON.stringify({ ...duringDetach, ownerTaskId: 'owner-after-detach' })
  let beforeDetachVerified = false
  const detached = await request(duringDetach, {
    verify: () => { beforeDetachVerified = true },
    guard: () => {
      if (beforeDetachVerified && git(duringDetach.path, 'rev-parse', '--abbrev-ref', 'HEAD') === 'HEAD') {
        fs.writeFileSync(sidecar(duringDetach), changedAfterDetach)
      }
      return null
    }
  }).run()
  retained(detached, /ownership changed/)
  assert.equal(sidecarText(duringDetach), changedAfterDetach)
  assert.equal(worktreeInPool(repo, duringDetach.path), false)
  assertBranch(duringDetach)
  console.log('OK a changed owner or source SHA cannot fall back to deletion or overwrite the sidecar')

  const outside = path.join(sandbox, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'survives\n')
  const relocated = path.join(sandbox, 'relocated')
  fs.renameSync(linked.path, relocated)
  fs.symlinkSync(outside, linked.path, linkType)
  try {
    attempt = request(linked)
    retained(await attempt.run(), /linked/)
    assert.deepEqual(callbacks(attempt.events), [])
    assert.equal(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8'), 'survives\n')
  } finally {
    fs.unlinkSync(linked.path)
  }
  const admin = git(duplicate.path, 'rev-parse', '--absolute-git-dir')
  const duplicateAdmin = admin + '-duplicate'
  fs.cpSync(admin, duplicateAdmin, { recursive: true })
  attempt = request(duplicate)
  retained(await attempt.run(), /unique/)
  assert.deepEqual(callbacks(attempt.events), [])
  fs.rmSync(duplicateAdmin, { recursive: true })
  fs.rmSync(disappear.path, { recursive: true })
  attempt = request(disappear)
  retained(await attempt.run(), /missing/)
  assert.deepEqual(callbacks(attempt.events), [])
  assert.ok(git(repo, 'worktree', 'list', '--porcelain').includes('prunable'))
  console.log('OK a linked, duplicate-registration or missing target is rejected before release')

  const link = path.join(dirty.path, 'node_modules')
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\nnode_modules/\n')
  fs.symlinkSync(outside, link, linkType)
  fs.writeFileSync(path.join(dirty.path, 'base.txt'), 'staged\n')
  git(dirty.path, 'add', 'base.txt')
  fs.writeFileSync(path.join(dirty.path, 'base.txt'), 'unstaged\n')
  fs.writeFileSync(path.join(dirty.path, 'untracked.txt'), 'untracked\n')
  const stagedOid = git(dirty.path, 'rev-parse', ':base.txt')
  const verifyDirty = () => {
    assert.equal(git(dirty.path, 'rev-parse', ':base.txt'), stagedOid)
    assert.equal(fs.readFileSync(path.join(dirty.path, 'base.txt'), 'utf8'), 'unstaged\n')
    assert.equal(fs.readFileSync(path.join(dirty.path, 'untracked.txt'), 'utf8'), 'untracked\n')
  }
  attempt = request(dirty)
  retained(await attempt.run(), /uncommitted/)
  assert.deepEqual(callbacks(attempt.events), ['release'])
  const dirtyOptions = { allowDirty: true, prepare: archive => ({ ...archive, dirty: true, rawTreeSha: treeOid }), verify: verifyDirty }
  retained(await request(dirty, { ...dirtyOptions, prepare: archive => ({ ...archive, dirty: true }) }).run(), /complete worktree/)
  retained(await request(dirty, {
    ...dirtyOptions, verify: () => { verifyDirty(); throw new Error('dirty archive rejected') }
  }).run(), /dirty archive rejected/)
  const untracked = path.join(dirty.path, 'untracked.txt')
  retained(await request(dirty, {
    ...dirtyOptions,
    prepare: archive => {
      fs.writeFileSync(untracked, 'new untracked content\n')
      return dirtyOptions.prepare(archive)
    },
    verify: () => {
      if (fs.readFileSync(untracked, 'utf8') !== 'untracked\n') throw new Error('untracked content changed after prepare')
    }
  }).run(), /untracked content changed/)
  assert.equal(fs.readFileSync(untracked, 'utf8'), 'new untracked content\n')
  fs.writeFileSync(untracked, 'untracked\n')
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true)
  verifyDirty()
  const removed = await request(dirty, dirtyOptions).run()
  assert.equal(removed.status, 'removed', JSON.stringify(removed))
  assert.equal(removed.ok, true)
  assert.equal(fs.existsSync(dirty.path), false)
  assert.equal(JSON.parse(sidecarText(dirty)).cleanupStatus, 'removed')
  assert.equal(fs.readFileSync(path.join(outside, 'sentinel.txt'), 'utf8'), 'survives\n')
  assertBranch(dirty)
  console.log('OK staged, unstaged and untracked changes need complete verification; removal preserves the linked target')

  git(repo, 'branch', 'submodule-source', 'main')
  const submodule = await createWorktreeAtBranch(repo, 'submodule', 'submodule-source', 'smoke-owner')
  assert.ok(submodule?.metadata)
  git(submodule.path, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', repo, 'nested')
  git(submodule.path, 'commit', '-qm', 'add initialized submodule')
  const submoduleSha = git(submodule.path, 'rev-parse', 'HEAD')
  let removeAttempts = 0
  attempt = request(submodule.metadata, {
    sourceSha: submoduleSha,
    verify: () => { removeAttempts++ },
    guard: () => removeAttempts > 1 ? 'task changed before removal retry' : null
  })
  retained(await attempt.run(), /before removal retry/)
  assert.equal(removeAttempts, 2)
  attached(submodule.metadata)
  assert.equal(fs.readFileSync(path.join(submodule.path, 'nested', 'base.txt'), 'utf8'), 'base\n')
  assertBranch(submodule.metadata, submoduleSha)
  console.log('OK Git refuses a normal removal with a submodule; the retry rechecks the business guard')

  const pathEvents = []
  setWorktreePathLockProbeForTest(event => pathEvents.push(event))
  attempt = request(clean, { prepare: archive => {
    assert.deepEqual(pathEvents, ['acquire'])
    return archive
  } })
  const pooled = await attempt.run()
  setWorktreePathLockProbeForTest()
  assert.deepEqual(pathEvents, ['acquire', 'release'])
  assert.equal(pooled.status, 'pooled', JSON.stringify(pooled))
  assert.deepEqual(callbacks(attempt.events), ['release', 'prepare', 'verify'])
  assert.equal(attempt.events[0], 'guard')
  assert.equal(worktreeInPool(repo, clean.path), true)
  assert.equal(git(clean.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD')
  assertBranch(clean)
  const poolRecord = JSON.parse(sidecarText(clean))
  attempt = request(poolRecord)
  retained(await attempt.run(), /identity/)
  assert.deepEqual(callbacks(attempt.events), [])
  const pooledSidecar = sidecarText(clean)
  fs.writeFileSync(sidecar(clean), JSON.stringify(clean))
  attempt = request(clean)
  retained(await attempt.run(), /already pooled/)
  assert.deepEqual(callbacks(attempt.events), [])
  fs.writeFileSync(sidecar(clean), pooledSidecar)
  const reopen = tree => reopenWorktreeForBranch(repo, tree.path, tree.branch, tree.baseSha, tree.ownerTaskId)
  const first = await reopen(clean)
  assert.ok(first.ok && first.pooled && first.reusedSamePath, JSON.stringify(first))
  assert.equal(first.metadata.generationId, clean.generationId)
  assert.ok(first.metadata.poolLeaseId)
  assert.equal(JSON.parse(sidecarText(first.metadata)).poolLeaseId, first.metadata.poolLeaseId)
  attempt = request(clean)
  retained(await attempt.run(), /pool lease changed/)
  assert.deepEqual(callbacks(attempt.events), [])
  assert.equal((await request(first.metadata).run()).status, 'pooled')
  const second = await reopen(first.metadata)
  assert.ok(second.ok && second.pooled && second.reusedSamePath)
  assert.equal(second.metadata.generationId, clean.generationId)
  assert.notEqual(second.metadata.poolLeaseId, first.metadata.poolLeaseId)
  attempt = request(first.metadata)
  retained(await attempt.run(), /pool lease changed/)
  assert.deepEqual(callbacks(attempt.events), [])
  attached(second.metadata)
  const staleReopen = await reopenWorktreeForBranch(repo, second.path, second.metadata.branch, clean.baseSha, clean.ownerTaskId,
    { expectedTree: first.metadata })
  assert.equal(staleReopen.ok, false)
  assert.match(staleReopen.reason, /租约/)
  assert.equal(JSON.parse(sidecarText(second.metadata)).poolLeaseId, second.metadata.poolLeaseId)
  const lateFile = path.join(second.path, 'current-lease.txt')
  fs.writeFileSync(lateFile, 'new owner\n')
  const staleCommit = await commitAllDetailed(second.path, first.metadata.ownerTaskId, first.metadata)
  assert.equal(staleCommit.failed, true, '旧租约不得落盘新树的改动')
  assertBranch(second.metadata)
  assert.equal(git(second.path, 'diff', '--cached', '--name-only'), '')
  assert.equal(fs.readFileSync(lateFile, 'utf8'), 'new owner\n')
  fs.unlinkSync(lateFile)
  console.log('OK clean tree pools after verification; reopening the same owner, branch and path invalidates prior leases')

  assert.equal((await request(second.metadata).run()).status, 'pooled')
  assert.equal((await request(secondSlot).run()).status, 'pooled')
  const cleanRemoved = await request(fallback).run()
  assert.equal(cleanRemoved.status, 'removed', JSON.stringify(cleanRemoved))
  assert.equal(fs.existsSync(fallback.path), false)
  assertBranch(fallback)
  assert.ok(git(repo, 'worktree', 'list', '--porcelain').includes('prunable'), 'targeted removal preserves unrelated stale Git registration')
  const occupied = path.join(repo, '.agentdeck-worktrees', 'occupied')
  fs.mkdirSync(occupied)
  const alt = await reopenWorktreeForBranch(repo, occupied, clean.branch, clean.baseSha, clean.ownerTaskId)
  assert.ok(alt.ok && alt.pooled && !alt.reusedSamePath, JSON.stringify(alt))
  assert.ok(alt.metadata.poolLeaseId)
  assert.notEqual(alt.metadata.poolLeaseId, second.metadata.poolLeaseId)
  assert.equal(JSON.parse(sidecarText(alt.metadata)).poolLeaseId, alt.metadata.poolLeaseId)
  const handoff = await create('handoff')
  assert.ok(handoff.poolLeaseId && handoff.poolLeaseId !== alt.metadata.poolLeaseId)
  assert.ok([clean.generationId, secondSlot.generationId].includes(handoff.generationId))
  assert.equal(JSON.parse(sidecarText(handoff)).poolLeaseId, handoff.poolLeaseId)
  console.log('OK full pool uses targeted removal; alternate reopen and fresh dispatch issue durable leases')
} finally {
  // sandbox is the exact directory returned by mkdtemp; all fixtures and junction targets stay inside it.
  fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
