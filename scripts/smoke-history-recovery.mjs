import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-history-recovery-')))
const root = path.join(temp, '主区 repo')
const other = path.join(temp, 'other repo')
const sourcePath = path.join(temp, '旧 worktree')
const userData = path.join(temp, 'userData')
const bundle = path.join(temp, 'recovery.cjs')
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
const text = (cwd, ...args) => git(cwd, ...args).toString().trimEnd()
const put = (cwd, name, bytes) => fs.writeFileSync(path.join(cwd, name), bytes)
const read = (cwd, name) => fs.readFileSync(path.join(cwd, name))

/** 目录内全部文件的内容与修改时间，用于证明没有任何写入。 */
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map(name => {
    const file = path.join(dir, name)
    const info = fs.statSync(file)
    return info.isFile() ? [name, info.mtimeMs, fs.readFileSync(file).toString('base64')] : [name]
  })
}

try {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  Object.assign(process.env, {
    HOME: temp, USERPROFILE: temp, XDG_CONFIG_HOME: temp, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    TEMP: temp, TMP: temp, TMPDIR: temp
  })
  await build({
    stdin: { resolveDir: path.resolve(import.meta.dirname, '..'), contents: `
      export * from './src/main/git-ui/history-recovery'
      export { pinDelivery } from './src/main/git-ui/delivery-archive'
      export { TaskStore } from './src/main/store'
    ` },
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: bundle, logLevel: 'error'
  })
  const { listRecoveries, restoreHistory, pinDelivery, TaskStore } = createRequire(import.meta.url)(bundle)

  for (const repo of [root, other]) {
    fs.mkdirSync(repo)
    git(repo, 'init', '-qb', 'main')
    git(repo, 'config', 'user.name', 'Recovery Test')
    git(repo, 'config', 'user.email', 'recovery@example.com')
    git(repo, 'config', 'core.autocrlf', 'false')
    put(repo, 'layered.txt', 'base\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'base')
  }
  const baseSha = text(root, 'rev-parse', 'HEAD')
  const branch = 'agentdeck/old-source'
  git(root, 'worktree', 'add', '-q', '-b', branch, sourcePath, 'HEAD')
  put(sourcePath, 'committed.txt', 'committed\n')
  git(sourcePath, 'add', '.')
  git(sourcePath, 'commit', '-qm', 'source')
  const sourceSha = text(sourcePath, 'rev-parse', 'HEAD')
  put(sourcePath, 'layered.txt', 'staged\n')
  git(sourcePath, 'add', 'layered.txt')
  const disk = Buffer.from('disk\r\nmixed\n')
  put(sourcePath, 'layered.txt', disk)
  put(sourcePath, 'untracked.bin', Buffer.from([0, 255, 13, 10]))
  const archive = await pinDelivery({ root, branch, baseSha, sourceSha, worktreePath: sourcePath })
  git(root, 'worktree', 'remove', '--force', sourcePath)
  git(root, 'branch', '-qD', branch)
  git(root, 'reflog', 'expire', '--expire=now', '--all')
  git(root, 'gc', '-q', '--prune=now')

  const store = new TaskStore(userData)
  const make = (title, patch) => {
    const task = store.create({ title, prompt: title, workdir: root, backend: 'claude' })
    return store.update(task.id, { status: 'done', runId: 'run-new', ...patch })
  }
  const row = { branch, repoDir: root, runId: 'run-old', status: 'removed', archive, updatedAt: 1000 }
  const good = make('旧运行', { deliveryCleanup: [row] })
  let retrying = false
  const deps = { store, runner: { hasPendingRetry: () => retrying } }
  const restore = (version, patch = {}, dir = root) =>
    restoreHistory(deps, dir, { dir, taskId: good.id, version, confirmed: true, ...patch })
  const temps = () => fs.readdirSync(temp).filter(name => name.startsWith('agentdeck-restored-'))
  const setRows = rows => store.update(good.id, { deliveryCleanup: rows })
  const refused = async (result, code) => {
    const value = await result
    assert.equal(value.ok, false)
    assert.equal(value.code, code, value.error)
    assert.equal(temps().length, restoredCount)
    assert.equal(store.get(good.id).gitOperation, undefined)
    return value
  }
  let restoredCount = 0

  store.flush?.()
  const before = [snapshot(root), snapshot(userData), temps()]
  const listed = await listRecoveries(deps, root)
  assert.deepEqual([snapshot(root), snapshot(userData), temps()], before)
  assert.equal(listed.length, 1)
  const [item] = listed
  assert.deepEqual([item.taskId, item.branch, item.status, item.dirty, item.snapshotSha],
    [good.id, branch, 'removed', true, archive.snapshotSha])
  assert.match(item.version, /^[0-9a-f]{64}$/)
  assert.deepEqual(await listRecoveries(deps, other), [])
  console.log('PASS historical run is listed after tree and branch removal, without writes')

  const restored = await restore(item.version)
  assert.equal(restored.ok, true, restored.error)
  restoredCount = 1
  const target = restored.data.path
  assert.equal(path.dirname(target), temp)
  assert.equal(text(target, 'rev-parse', 'HEAD'), sourceSha)
  assert.equal(text(target, 'show', ':layered.txt'), 'staged')
  assert.deepEqual(read(target, 'layered.txt'), disk)
  assert.deepEqual(read(target, 'untracked.bin'), Buffer.from([0, 255, 13, 10]))
  assert.equal(read(root, 'layered.txt').toString(), 'base\n')
  assert.equal(store.get(good.id).gitOperation, undefined)
  assert.deepEqual(store.get(good.id).deliveryCleanup, [row])
  console.log('PASS restore recovers staged, disk and untracked content into a new directory and releases the lease')

  await refused(restore(item.version, { confirmed: false }), 'bad-request')
  await refused(restore(item.version, { confirmed: undefined }), 'bad-request')
  await refused(restore('../../x'), 'bad-request')
  await refused(restore('0'.repeat(64)), 'stale-ref')
  await refused(restore(item.version, {}, other), 'stale-ref')
  await refused(restore(item.version, { taskId: 'missing' }), 'not-found')
  retrying = true
  await refused(restore(item.version), 'locked-by-task')
  retrying = false
  store.update(good.id, { status: 'running' })
  await refused(restore(item.version), 'locked-by-task')
  store.update(good.id, { status: 'done' })
  const claim = store.claimGitOperation([{ id: good.id, expected: {} }])
  const busy = await restore(item.version)
  assert.equal(busy.code, 'locked-by-task')
  assert.equal(store.get(good.id).gitOperation.token, claim.token)
  store.releaseGitOperation(claim)
  // 预检通过后、取得租约前记录换代。
  const racing = { ...deps, store: {
    get: id => store.get(id), list: () => store.list(), transaction: action => store.transaction(action),
    releaseGitOperation: value => store.releaseGitOperation(value),
    claimGitOperation: records => {
      const value = store.claimGitOperation(records)
      setRows([{ ...row, updatedAt: 2000 }])
      return value
    }
  } }
  await refused(restoreHistory(racing, root, { dir: root, taskId: good.id, version: item.version, confirmed: true }), 'stale-ref')
  console.log('PASS refuses missing confirmation, forged version, other repo, busy task and concurrent replacement')

  setRows([{ ...row, archive: { ...archive, snapshotSha: sourceSha } }])
  await refused(restore(item.version), 'stale-ref')
  const [tampered] = await listRecoveries(deps, root)
  assert.deepEqual([tampered.version, tampered.reason], [undefined, 'archive'])
  assert(tampered.detail)

  setRows([null, { ...row, branch: 'agentdeck/mismatch' }, { ...row, repoDir: 7 }, row])
  const mixed = await listRecoveries(deps, root)
  assert.equal(mixed.length, 4)
  assert.equal(mixed.filter(entry => entry.version).length, 1)
  assert.equal(mixed.find(entry => entry.version).version, item.version)

  setRows([row])
  const copy = make('复制凭据', { deliveryCleanup: [row] })
  const shared = await listRecoveries(deps, root)
  assert.deepEqual(shared.map(entry => [entry.version, entry.reason]), [[undefined, 'ownership'], [undefined, 'ownership']])
  await refused(restore(item.version), 'stale-ref')
  store.delete(copy.id)

  store.update(good.id, { worktree: { repoDir: other, path: sourcePath, branch, cleanupStatus: 'removed' } })
  const [moved] = await listRecoveries(deps, root)
  assert.deepEqual([moved.version, moved.reason], [undefined, 'ownership'])
  await refused(restore(item.version), 'stale-ref')
  store.update(good.id, { worktree: undefined })

  // 记录声称属于另一个仓库时，那边没有恢复引用，不得给出版本。
  setRows([{ ...row, repoDir: other }])
  const [foreign] = await listRecoveries(deps, other)
  assert.deepEqual([foreign.version, foreign.reason], [undefined, 'archive'])

  setRows([{ branch, repoDir: root, status: 'retained', reason: '其他任务仍持有该工作树', updatedAt: 1 }])
  const [kept] = await listRecoveries(deps, root)
  assert.deepEqual([kept.version, kept.reason], [undefined, 'dependency'])

  setRows([row])
  git(root, 'update-ref', '-d', archive.ref)
  await refused(restore(item.version), 'git-failed')
  const [lost] = await listRecoveries(deps, root)
  assert.deepEqual([lost.version, lost.reason], [undefined, 'archive'])
  console.log('PASS isolates damaged, replaced, shared, moved and lost credentials')
  store.flush?.()
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
process.exit(0)
