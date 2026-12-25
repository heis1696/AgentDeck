#!/usr/bin/env node
// Pure offline regression: no user configuration, network, or installer access.
import assert from 'node:assert/strict'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const bundle = await build({ entryPoints: [path.join(root, 'src/main/runtime-updates.ts')], bundle: true, platform: 'node', format: 'cjs', write: false })
const require = createRequire(import.meta.url)
const Module = require('node:module')
const loaded = new Module('runtime-updates-smoke')
loaded._compile(bundle.outputFiles[0].text, 'runtime-updates-smoke.cjs')
const { compareRuntimeVersions: cmp, isEligibleRuntimeTarget: eligible } = loaded.exports
const validationBundle = await build({ entryPoints: [path.join(root, 'src/main/ipc-validation.ts')], bundle: true, platform: 'node', format: 'cjs', write: false })
const validation = new Module('runtime-validation-smoke')
validation._compile(validationBundle.outputFiles[0].text, 'runtime-validation-smoke.cjs')
assert.equal(validation.exports.parseRuntimeInstallBackend('codex'), 'codex')
for (const input of ['other', '../codex', { backend: 'codex', command: 'ignored' }, null]) {
  assert.throws(() => validation.exports.parseRuntimeInstallBackend(input), 'IPC rejects invalid backend input')
}
for (const [a, b, result] of [
  ['1.10.0', '1.9.9', 1], ['1.0.0', '1.0.0-rc.1', 1],
  ['1.0.0-alpha.2', '1.0.0-alpha.10', -1], ['1.0.0-alpha', '1.0.0-alpha.1', -1],
  ['1.0.0-alpha.1', '1.0.0-alpha.beta', -1], ['1.0.0+one', '1.0.0+two', 0],
  ['9007199254740993.0.0', '9007199254740992.0.0', 1], ['1.0', '1.0.0', undefined],
  ['1.0.0-01', '1.0.0', undefined]
]) assert.equal(cmp(a, b), result, `${a} vs ${b}`)
assert.equal(eligible('opencode', '1.99.0'), true)
assert.equal(eligible('opencode', '2.0.0'), false)
assert.equal(eligible('opencode', '1.2.0+build-name'), true)
assert.equal(eligible('opencode', '1.2.0-beta.1'), false)
assert.equal(eligible('codex', '0.101.0'), true)
console.log('runtime update version checks passed')

const { createRuntimeUpdateService } = loaded.exports
let current = '1.0.0'
let running = false
let calls = 0
let fail = false
let networkFail = false
let concurrent = 0
let maxConcurrent = 0
const fakeSource = async (backend) => ({ version: current, root: '/mock', npm: { command: 'mock', prefixArgs: [] }, snapshot: { id: backend, backend, label: backend, kind: 'local', health: 'online', detail: '', version: current, activeTaskCount: 0, checkedAt: 1 } })
const service = createRuntimeUpdateService({ backends: () => [], tasks: () => [], dshPath: () => '' }, {
  source: fakeSource,
  busy: () => running,
  versions: async (backend) => { concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent); await new Promise((resolve) => setTimeout(resolve, 2)); concurrent--; if (networkFail) throw new Error('offline'); return backend === 'opencode' ? ['1.9.0', '2.0.0', '1.10.0-beta.1'] : ['1.1.0'] },
  install: async (_source, _pkg, version) => { calls++; if (fail) throw new Error('mock install failure'); current = version }
})
const check = service.checkUpdates()
assert.equal(service.checkUpdates(), check, 'overlapping settings windows share the same check')
let results = await check
assert(maxConcurrent <= 3, 'registry concurrency is bounded')
assert.equal(results.find((item) => item.backend === 'codex').status, 'available')
assert.equal(results.find((item) => item.backend === 'pi').status, 'available')
assert.equal(results.find((item) => item.backend === 'opencode').target, '1.9.0')
assert.equal(results.find((item) => item.backend === 'zcode').status, 'manual')
running = true
assert.match((await service.update('codex')).error, /运行中/)
assert.equal(calls, 0)
running = false
fail = true
assert.match((await service.update('codex')).error, /mock install failure/)
assert.equal(calls, 1)
fail = false
await service.checkUpdates()
const success = await service.update('codex')
assert.equal(success.ok, true)
assert.equal(success.snapshot.version, '1.1.0')
assert.equal((await service.checkUpdates()).find((item) => item.backend === 'codex').status, 'latest')
networkFail = true
results = await service.checkUpdates()
assert.equal(results.find((item) => item.backend === 'codex').status, 'error')
assert.match(results.find((item) => item.backend === 'codex').detail, /offline/)
assert.equal((await service.update('codex')).ok, false)
assert.equal(calls, 2)
let installed = 0
let sourceVersion = '1.0.0'
let releaseInstall
const delayed = createRuntimeUpdateService({ backends: () => [], tasks: () => [], dshPath: () => '' }, {
  source: async (backend) => ({ ...(await fakeSource(backend)), version: sourceVersion }),
  busy: () => false,
  versions: async () => ['1.1.0'],
  install: async () => { installed++; await new Promise((resolve) => { releaseInstall = resolve }) }
})
await delayed.checkUpdates()
sourceVersion = '1.0.1'
assert.match((await delayed.update('codex')).error, /已变化/)
assert.equal(installed, 0, 'changed source must not be installed')
sourceVersion = '1.0.0'
const first = delayed.update('codex')
while (!releaseInstall) await new Promise((resolve) => setTimeout(resolve, 0))
assert.match((await delayed.update('claude')).error, /正在安装或更新/)
releaseInstall()
assert.match((await first).error, /无法确认新版本生效/, 'unchanged version is not reported as success')
const manual = createRuntimeUpdateService({ backends: () => [], tasks: () => [], dshPath: () => '' }, {
  source: async () => 'unknown source',
  versions: async () => { throw new Error('must not access network') }
})
assert.equal((await manual.checkUpdates()).find((item) => item.backend === 'codex').status, 'manual')
assert.equal((await manual.checkUpdates()).find((item) => item.backend === 'pi').status, 'manual')
console.log('runtime update service offline mock checks passed')
