import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-release-proof-')))
const root = path.join(tmp, 'repo')
const data = path.join(tmp, 'store')
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
const put = (dir, name, content) => fs.writeFileSync(path.join(dir, name), content)
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8')
try {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  Object.assign(process.env, { TEMP: tmp, TMP: tmp, TMPDIR: tmp, HOME: tmp, USERPROFILE: tmp, GIT_CONFIG_NOSYSTEM: '1' })
  const file = path.join(tmp, 'queue.cjs')
  await build({
    stdin: { resolveDir: path.resolve(import.meta.dirname, '..'), contents: [
      'export { TaskStore } from "./src/main/store"',
      'export { createWorktree, commitAllDetailed } from "./src/main/git"',
      'export { MergeQueue } from "./src/main/merge-queue"',
      'export { returnSettledChildWorktree } from "./src/main/worktree-return"',
      'export { checkChildFollowUp } from "./src/main/runner/mcp-binding/follow-up"',
      'export { restoreDelivery } from "./src/main/git-ui/delivery-archive"',
      'export { pendingDeliveryBranches } from "./src/shared/workspace-delivery"'
    ].join('\n') },
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: file
  })
  const { TaskStore, createWorktree, commitAllDetailed, MergeQueue, returnSettledChildWorktree, checkChildFollowUp, restoreDelivery,
    pendingDeliveryBranches } = createRequire(import.meta.url)(file)
  fs.mkdirSync(root)
  git(root, 'init', '-qb', 'main')
  git(root, 'config', 'user.name', 'Queue Test')
  git(root, 'config', 'user.email', 'queue@example.com')
  git(root, 'config', 'core.autocrlf', 'false')
  put(root, 'file.txt', 'base\n')
  put(root, 'delete.txt', 'delete\n')
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'base')
  const base = git(root, 'rev-parse', 'HEAD')
  let store = new TaskStore(data)
  const input = { title: 'delivery', prompt: 'test', workdir: root, backend: 'fake' }
  const leader = store.create(input)
  store.update(leader.id, { status: 'running', runId: 'lead' })
  const create = async name => {
    const child = store.create({ ...input, parentTaskId: leader.id })
    const wt = await createWorktree(root, name, 'main', child.id)
    assert.ok(wt)
    return store.update(child.id, { status: 'done', runId: name, delegateOwnerRunId: 'lead', sessionId: name,
      workdir: wt.path, worktree: wt.metadata })
  }
  const host = { releaseWorktreeSessions: async () => true }
  const early = (child, db = store) => returnSettledChildWorktree({ store: db, host, active: () => true }, child)
  const clean = await create('clean_c1')
  const cleanResult = await early(clean)
  assert.equal(cleanResult.result.status, 'pooled', JSON.stringify(cleanResult))
  const cleanArchive = store.get(clean.id).deliveryCleanup.at(-1).archive
  assert.equal(git(root, 'rev-parse', cleanArchive.ref), base)
  const child = await create('dirty_c2')
  assert.equal(child.workdir, clean.workdir)
  assert.notEqual(child.worktree.poolLeaseId, clean.worktree.poolLeaseId)
  const { branch } = child.worktree
  const dir = child.workdir
  put(dir, 'file.txt', 'index\n')
  git(dir, 'add', 'file.txt')
  put(dir, 'file.txt', 'disk\n')
  fs.unlinkSync(path.join(dir, 'delete.txt'))
  put(dir, 'new.txt', 'untracked\n')
  const landed = await commitAllDetailed(dir, child.id, child.worktree)
  assert.equal(landed.failed, true, '提前自动落盘不能覆盖暂存版本')
  assert.equal(git(dir, 'rev-parse', 'HEAD'), base)
  assert.equal((await early(child)).result.status, 'retained')
  assert.equal(git(dir, 'show', ':file.txt'), 'index')
  console.log('PASS verified clean pin before pooling, same slot reused, dirty tree kept before review')

  const broken = await create('failed_c3')
  const blocked = await early(broken, new Proxy(store, { get(target, key) {
    if (key === 'transaction') return () => { throw new Error('injected index write failure') }
    const value = target[key]
    return typeof value === 'function' ? value.bind(target) : value
  } }))
  assert.equal(blocked.result.ok, false)
  assert.match(blocked.result.reason, /injected index write failure/)
  assert.equal(git(broken.workdir, 'branch', '--show-current'), broken.worktree.branch)
  assert.equal(store.get(broken.id).gitOperation, undefined)
  console.log('PASS persistence failure leaves the original tree attached and releases the claim')

  store.update(leader.id, { status: 'done', integration: { mode: 'fallback_conflict', targetBranch: 'main',
    pendingBranches: [branch], branch, retryHeads: { [branch]: base } } })
  put(root, 'file.txt', 'disk\n')
  fs.unlinkSync(path.join(root, 'delete.txt'))
  put(root, 'new.txt', 'untracked\n')
  let replay = 0
  const run = async () => {
    const queue = new MergeQueue({ store, cleanup: { store, host }, enabled: () => true,
      merge: async () => { replay++; return { ok: false } } })
    await queue.run()
    await queue.dispose()
    assert.equal(replay, 0)
  }
  const record = () => store.get(leader.id).integration
  await run()
  const row = store.get(child.id).deliveryCleanup.at(-1)
  assert.equal(row.status, 'removed', JSON.stringify(row))
  assert.equal(row.archive.dirty, true)
  assert.equal(fs.existsSync(dir), false)
  assert.equal(git(root, 'rev-parse', 'refs/heads/' + branch), base)
  assert.equal(git(root, 'diff', '--cached', '--name-only'), '')
  assert.equal(record().workspaceApplied[branch].snapshotSha, row.archive.snapshotSha)
  assert.deepEqual(pendingDeliveryBranches(record()), [])
  store.flush()
  store = new TaskStore(data)
  await run()
  assert.deepEqual(pendingDeliveryBranches(record()), [])
  assert.equal(store.get(child.id).deliveryCleanup.at(-1).archive.ref, row.archive.ref)
  const gate = checkChildFollowUp(store, new Map([['fake', { supportsResume: true }]]), store.get(child.id))
  assert.equal(gate.ok, false)
  assert.match(gate.reason, /归档/)
  put(root, 'file.txt', 'undo\n')
  await run()
  assert.deepEqual(pendingDeliveryBranches(record()), [branch])
  assert.equal(record().retryHeads?.[branch], undefined)
  assert.equal(read(root, 'file.txt'), 'undo\n')
  const restored = await restoreDelivery(root, row.archive)
  assert.equal(path.dirname(restored.path), tmp)
  assert.equal(git(restored.path, 'show', ':file.txt'), 'index')
  assert.equal(read(restored.path, 'file.txt'), 'disk\n')
  assert.equal(read(restored.path, 'new.txt'), 'untracked\n')
  assert.equal(fs.existsSync(path.join(restored.path, 'delete.txt')), false)
  assert.equal(read(root, 'file.txt'), 'undo\n')
  assert.equal(git(root, 'rev-parse', 'HEAD'), base)
  console.log('PASS full dirty archive after reconciliation, restart, undo without replay, separate index and disk recovery')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
}
