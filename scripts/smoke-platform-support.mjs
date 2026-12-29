import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const { outputFiles } = await build({
  stdin: { contents: `
    export * from './src/shared/platform-support'
    export { Scheduler } from './src/main/scheduler'
    export { parseSettingsPatch } from './src/main/ipc-validation'
    export { probeRuntimes } from './src/main/runtime'
    export { DelegateLedger } from './src/main/execution/delegate-ledger'
  `, resolveDir: process.cwd() },
  platform: 'node', format: 'cjs', bundle: true, write: false
})
const mod = { exports: {} }
new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, require)
const { platformSupport, agyParallel, Scheduler, probeRuntimes, parseSettingsPatch, DelegateLedger } = mod.exports
for (const os of ['win32', 'darwin', 'linux']) {
  const codex = { os, backend: 'codex', version: '0.177.4', action: 'approval' }
  const approval = { policy: 'on-request', sandbox: 'readOnly', reviewer: 'user' }
  assert.equal(platformSupport(codex).status, 'unverified')
  assert.equal(platformSupport({ ...codex, approval }).status, 'verified')
  for (const version of [undefined, 'dev', '1.2.3-rc.1', '0.1', '1.2.3garbage']) {
    assert.notEqual(platformSupport({ ...codex, approval, version }).status, 'verified')
    assert.equal(agyParallel(os, version), false)
  }
  for (const action of ['launch', 'resume', 'fork', 'process', 'discovery', 'usage', 'enqueue', 'withdraw', 'question']) {
    assert.notEqual(platformSupport({ ...codex, approval, action }).status, 'verified')
  }
  for (const invalid of [{ reviewer: 'auto' }, { policy: 'never' }, { sandbox: 'dangerFullAccess' }]) {
    assert.equal(platformSupport({ ...codex, approval: { ...approval, ...invalid } }).status, 'unsupported')
  }
  for (const version of ['1.5.17','1.5.22','1.5.23','1.5.24-rc.1']) assert.equal(agyParallel(os, version), false)
  assert.equal(agyParallel(os, '1.5.24'), true)
  assert.equal(platformSupport({ os, backend: 'agy', action: 'parallel', version: '1.5.24' }).status, 'unverified')
}
assert.equal(agyParallel('unknown', '1.6.0'), false)
for (const shim of ['discovered', 'rejected', 'node', 'native']) {
  const decision = platformSupport({ os: 'win32', action: 'shim', backend: 'cli', shim })
  assert.equal(decision.status === 'verified', ['native', 'node'].includes(shim))
}
assert.throws(() => parseSettingsPatch({ codexControlled: 'true' }))
assert.deepEqual(parseSettingsPatch({ codexControlled: false }), { codexControlled: false })
const [snapshot] = await probeRuntimes([{ id: 'agy', label: 'test', probe: async () => ({ ok: true, detail: 'agy 1.5.24-rc.1' }) }], [])
assert.equal(snapshot.platform, process.platform)
assert.equal(agyParallel(snapshot.platform, snapshot.version), false)
const tasks = ['agy', 'agy', 'pi'].map((backend,i) => ({ id: String(i), backend, createdAt: i, status: 'queued' }))
const started = []
const scheduler = new Scheduler(() => tasks, () => ({ concurrency: 3 }), id => {
  started.push(id)
  tasks[Number(id)].status = 'running'
  return new Promise(() => {})
})
scheduler.enqueue()
assert.deepEqual(started, ['0','2'], 'unknown agy versions serialize without blocking Pi')
for (const outcome of ['confirmed', 'failed', 'replaced', 'protected']) {
  const child = { id: 'child', title: 'worker', runId: 'old', status: 'running' }
  const notes = []
  let calls = 0
  const ledger = new DelegateLedger({
    taskOf: () => child, note: (_, line) => notes.push(line),
    shouldPreserveOnLeaderFailure: () => outcome === 'protected',
    cancelTask: async () => {
      calls++
      if (outcome === 'failed') throw Error('lost reply')
      child.status = 'cancelled'
      if (outcome === 'replaced') return { ok: false }
      return { ok: true }
    }
  })
  ledger.recordExternalSpawn('lead', { to: 'A', prompt: 'P' }, child.id)
  ledger.abandonEarlySpawns('lead')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, outcome === 'protected' ? 0 : 1)
  assert.match(notes.at(-1), outcome === 'protected' ? /保留/ : outcome === 'confirmed' ? /已通过任务取消协议取消/ : /待核对/)
}
console.log('PASS platform capabilities, settings, runtime version, scheduling and cancellation receipts')
