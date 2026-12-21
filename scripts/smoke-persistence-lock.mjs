import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import ts from 'typescript'

const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-lock-'))
const bundle = path.join(tmp, 'persistence.cjs')
const children = []
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function occupant(lock, identity) {
  fs.mkdirSync(lock)
  const nonce = randomUUID()
  const file = `owner-${nonce}.json`
  fs.writeFileSync(path.join(lock, file), JSON.stringify({ ...identity, nonce }))
  return file
}

const childCode = String.raw`
  const fs = require('node:fs')
  const path = require('node:path')
  const [bundle, lock, role, release, oldOwner] = process.argv.slice(1)
  const { withFileLock } = require(bundle)
  const wait = (file) => {
    const end = Date.now() + 10000
    while (!fs.existsSync(file)) {
      if (Date.now() >= end) throw new Error('fixture release timeout')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
  if (role === 'reaper') {
    const unlink = fs.unlinkSync
    let paused = false
    fs.unlinkSync = (file, ...args) => {
      if (!paused && file === path.join(lock, oldOwner)) {
        paused = true
        process.send({ kind: 'observed' })
        wait(release)
      }
      return unlink(file, ...args)
    }
  }
  try {
    withFileLock(lock, () => {
      process.send({ kind: 'entered' })
      if (role === 'reaper') throw new Error('stale reaper acquired a live lock')
      wait(release)
    }, { timeoutMs: role === 'reaper' ? 500 : 2000 })
    process.send({ kind: 'released' })
  } catch (error) {
    if (role !== 'reaper' || !String(error).includes('Timed out acquiring')) throw error
    process.send({ kind: 'blocked' })
  }
  process.disconnect()
`

function child(lock, role, release, oldOwner = '') {
  const proc = spawn(process.execPath, ['-e', childCode, bundle, lock, role, release, oldOwner], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true })
  const messages = []
  let stderr = ''
  proc.stderr.on('data', (chunk) => { stderr += chunk })
  proc.on('message', (message) => messages.push(message))
  const exited = new Promise((resolve) => proc.once('exit', (code) => resolve(code)))
  const result = { proc, exited, messages, async wait(kind) {
    const deadline = Date.now() + 12000
    while (!messages.some((message) => message.kind === kind)) {
      if (proc.exitCode !== null || proc.signalCode !== null || Date.now() > deadline) throw new Error(`${role} did not send ${kind}: ${stderr}`)
      await sleep(5)
    }
  } }
  children.push(result)
  return result
}

try {
  const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile)
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root)
  const program = ts.createProgram([path.join(root, 'scripts/fixtures/persistence-sync-types.ts')], { ...parsed.options, noEmit: true })
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map((item) => ts.flattenDiagnosticMessageText(item.messageText, '\n')), [])
  await build({ entryPoints: [path.join(root, 'src/main/persistence.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
  const { withFileLock, withStorageTransaction, atomicWriteJson, currentProcessIdentity, processOwnerState } = await import(pathToFileURL(bundle).href)
  const own = currentProcessIdentity()
  const oldInstance = own.instance.slice(0, -1) + (own.instance.endsWith('0') ? '1' : '0')
  assert.equal(processOwnerState(own), 'live')
  assert.equal(processOwnerState({ ...own, instance: oldInstance }), 'dead')
  assert.equal(processOwnerState({ ...own, instance: 'corrupt-process-identity' }), 'unknown')
  assert.equal(processOwnerState({ pid: own.pid }), 'unknown')
  assert.equal(processOwnerState(own, () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) }), 'unknown')
  assert.equal(processOwnerState(own, () => ({ state: 'alive' })), 'unknown')

  const storage = path.join(tmp, 'data')
  withStorageTransaction(storage, (token) => {
    assert.equal(withStorageTransaction(storage, () => 42, token), 42)
    assert.throws(() => withStorageTransaction(storage, () => {}), /transaction token/)
    withFileLock(path.join(storage, 'events.lock'), () => {
      assert.throws(() => withStorageTransaction(storage, () => {}, token), /Lock order violation/)
    }, { kind: 'event' })
  })
  assert.throws(() => withStorageTransaction(storage, () => Promise.resolve()), /synchronous/)
  let asyncEntered = false
  let asyncEffect = false
  assert.throws(() => withStorageTransaction(storage, async () => {
    asyncEntered = true
    await Promise.resolve()
    asyncEffect = true
  }), /synchronous/)
  await Promise.resolve()
  assert.equal(asyncEntered, false)
  assert.equal(asyncEffect, false)
  console.log('PASS identity, explicit transaction reentry and lock order')

  const lock = path.join(tmp, 'unknown.lock')
  for (const state of ['malformed', 'missing', 'unknown', 'denied', 'live']) {
    const file = occupant(lock, state === 'missing' ? { pid: own.pid } : { ...own, leaseExpiresAt: 0 })
    if (state === 'malformed') fs.writeFileSync(path.join(lock, file), '{invalid')
    const before = fs.readFileSync(path.join(lock, file))
    const probe = state === 'unknown' ? () => ({ state: 'unknown' }) : state === 'denied' ? () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) } : () => ({ state: 'alive', instance: own.instance })
    assert.throws(() => withFileLock(lock, () => assert.fail('must not enter'), { timeoutMs: 30, probe }), /Timed out acquiring/)
    assert.deepEqual(fs.readFileSync(path.join(lock, file)), before)
    fs.unlinkSync(path.join(lock, file))
    fs.rmdirSync(lock)
  }
  occupant(lock, { ...own, instance: oldInstance })
  assert.equal(withFileLock(lock, () => 'recovered'), 'recovered')
  fs.writeFileSync(lock, 'legacy file lock')
  assert.throws(() => withFileLock(lock, () => {}, { timeoutMs: 30 }), /Timed out acquiring/)
  assert.equal(fs.readFileSync(lock, 'utf8'), 'legacy file lock')
  fs.unlinkSync(lock)
  console.log('PASS live/unknown owners are preserved; confirmed PID reuse recovers')

  const json = path.join(tmp, 'durable.json')
  atomicWriteJson(json, { value: 'before' })
  for (const method of ['writeFileSync', 'fsyncSync', 'renameSync']) {
    const original = fs[method]
    fs[method] = () => { throw new Error(`injected ${method}`) }
    try { assert.throws(() => atomicWriteJson(json, { value: 'after' }), /injected/) }
    finally { fs[method] = original }
    assert.deepEqual(JSON.parse(fs.readFileSync(json, 'utf8')), { value: 'before' })
    assert.equal(fs.readdirSync(tmp).filter((name) => name.startsWith('durable.json.') && name.endsWith('.tmp')).length, 0)
  }
  atomicWriteJson(json, { value: 'after' })
  assert.deepEqual(JSON.parse(fs.readFileSync(json, 'utf8')), { value: 'after' })
  console.log('PASS write/fsync/rename failures preserve previous JSON; retry succeeds')

  // Windows 瞬态占用（杀毒 / 索引器 / 并发读取正拿着目标文件或刚写完的 tmp）：rename 报
  // EPERM / EACCES / EBUSY / ENOTEMPTY 时短退避重试，占用释放后写入成功；
  // 非瞬态错误不重试；重试用尽才抛出，且目标文件保持原样、tmp 被清掉
  const errno = (code) => Object.assign(new Error(`injected ${code}`), { code })
  const realRenameSync = fs.renameSync
  const renameAttempts = []
  const withRename = async (impl, run) => {
    fs.renameSync = (from, to) => { renameAttempts.push(from); return impl(from, to) }
    try { return await run() } finally { fs.renameSync = realRenameSync }
  }
  const occupied = path.join(tmp, 'occupied.json')
  atomicWriteJson(occupied, { value: 'before' })
  let transientLeft = 2
  await withRename((from, to) => {
    if (transientLeft-- > 0) throw errno('EPERM')
    return realRenameSync(from, to)
  }, () => atomicWriteJson(occupied, { value: 'after' }))
  assert.deepEqual(JSON.parse(fs.readFileSync(occupied, 'utf8')), { value: 'after' })
  assert.equal(renameAttempts.length, 3)
  console.log('PASS transient EPERM on rename is retried and the write lands')

  for (const code of ['EACCES', 'EBUSY', 'ENOTEMPTY']) {
    renameAttempts.length = 0
    await withRename(() => { throw errno(code) }, () => assert.throws(() => atomicWriteJson(occupied, { value: 'never' }), new RegExp(code)))
    assert.equal(renameAttempts.length, 1 + 5)
    assert.deepEqual(JSON.parse(fs.readFileSync(occupied, 'utf8')), { value: 'after' })
    assert.equal(fs.readdirSync(tmp).filter((name) => name.startsWith('occupied.json.') && name.endsWith('.tmp')).length, 0)
  }
  console.log('PASS persistent EACCES/EBUSY/ENOTEMPTY gives up after the backoff series; previous JSON intact, tmp removed')

  for (const error of [new Error('injected no-code'), errno('EXDEV'), errno('ENOENT')]) {
    renameAttempts.length = 0
    await withRename(() => { throw error }, () => assert.throws(() => atomicWriteJson(occupied, { value: 'never' }), /injected/))
    assert.equal(renameAttempts.length, 1)
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(occupied, 'utf8')), { value: 'after' })
  console.log('PASS non-transient rename errors are not retried')

  const crashLock = path.join(tmp, 'crash.lock')
  const killed = child(crashLock, 'holder', path.join(tmp, 'never-release'))
  await killed.wait('entered')
  const deadOwnerFile = fs.readdirSync(crashLock)[0]
  const deadIdentity = JSON.parse(fs.readFileSync(path.join(crashLock, deadOwnerFile), 'utf8'))
  killed.proc.kill()
  await killed.exited
  assert.equal(withFileLock(crashLock, () => 'after death'), 'after death')
  console.log('PASS real crashed holder recovery')

  const abaLock = path.join(tmp, 'aba.lock')
  const oldOwner = occupant(abaLock, deadIdentity)
  const resumeReaper = path.join(tmp, 'resume-reaper')
  const releaseHolder = path.join(tmp, 'release-holder')
  const c1 = child(abaLock, 'reaper', resumeReaper, oldOwner)
  await c1.wait('observed')
  const c2 = child(abaLock, 'holder', releaseHolder)
  await c2.wait('entered')
  const newOwner = fs.readdirSync(abaLock)[0]
  const liveBytes = fs.readFileSync(path.join(abaLock, newOwner))
  fs.writeFileSync(resumeReaper, '')
  await c1.wait('blocked')
  assert.equal(await c1.exited, 0)
  assert.deepEqual(fs.readFileSync(path.join(abaLock, newOwner)), liveBytes)
  fs.writeFileSync(releaseHolder, '')
  assert.equal(await c2.exited, 0)
  assert.equal(fs.existsSync(abaLock), false)
  console.log('PASS paused stale reaper cannot remove a successor owner (real processes)')

  // P-1 派单账双实例交错写入无丢失：同一数据目录的两个 TaskStore 实例在单事务内交替追加受理、尝试、拒因
  const storeBundle = path.join(tmp, 'store.cjs')
  const identityBundle = path.join(tmp, 'dispatch-identity.cjs')
  await build({ entryPoints: [path.join(root, 'src/main/store.ts')], outfile: storeBundle, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'] })
  await build({ entryPoints: [path.join(root, 'src/shared/dispatch-identity.ts')], outfile: identityBundle, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
  const { TaskStore } = await import(pathToFileURL(storeBundle).href)
  const { openRequestSpan, recordDispatchAccepted, recordDispatchAttempt, recordDispatchRejection } = await import(pathToFileURL(identityBundle).href)
  const ledgerDir = path.join(tmp, 'ledger-lock-data')
  const store1 = new TaskStore(ledgerDir)
  const store2 = new TaskStore(ledgerDir)
  const task = store1.create({ title: 'dual-ledger', prompt: 'p', workdir: '', backend: 'zcode' })
  store1.mutateDispatchLedger(task.id, (cur) => openRequestSpan(cur, { id: 'rsp_lock_1', segmentId: `seg_${task.id}`, origin: 'create', openedAt: 100, leaderCapable: true }))
  store2.mutateDispatchLedger(task.id, (cur) => recordDispatchAccepted(cur, {
    dispatchId: 'dsp_lock_1', requestSpanId: 'rsp_lock_1', batchId: 'bat_1', originRunId: 'run_1',
    requestKey: 'rk_1', channel: 'mcp', to: 'W1', promptDigest: '0123456789abcdef', promptExcerpt: 'a', acceptedAt: 101
  }))
  store1.mutateDispatchLedger(task.id, (cur) => recordDispatchRejection(cur, { requestSpanId: 'rsp_lock_1', code: 'guard', reason: 'r1', at: 102 }))
  store2.mutateDispatchLedger(task.id, (cur) => recordDispatchAttempt(cur, { dispatchId: 'dsp_lock_1', childTaskId: 't_child_1', childRunId: 'crun_1', kind: 'initial', startedAt: 103 }))
  store1.mutateDispatchLedger(task.id, (cur) => recordDispatchAccepted(cur, {
    dispatchId: 'dsp_lock_2', requestSpanId: 'rsp_lock_1', batchId: 'bat_1', originRunId: 'run_1',
    requestKey: 'rk_2', channel: 'mcp', to: 'W2', promptDigest: 'fedcba9876543210', promptExcerpt: 'b', acceptedAt: 104
  }))
  const verified = new TaskStore(ledgerDir).get(task.id)?.dispatchLedger
  assert.equal(verified?.records.length, 2)
  assert.equal(verified?.records.find((r) => r.dispatchId === 'dsp_lock_1')?.attempts?.first?.childRunId, 'crun_1')
  assert.equal(verified?.spans[0]?.rejections?.count, 1)
  console.log('PASS two TaskStore instances interleave dispatchLedger mutations without lost updates')

  console.log('PERSISTENCE LOCK SMOKE PASSED')
} finally {
  for (const { proc } of children) if (proc.exitCode === null && proc.signalCode === null) proc.kill()
  await Promise.all(children.map((item) => item.exited))
  assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()))
  fs.rmSync(tmp, { recursive: true, force: true })
}
