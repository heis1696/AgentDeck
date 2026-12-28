import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
const outfile = path.resolve('out/smoke-permission-a9.cjs')
await build({ entryPoints: ['src/main/permission-broker.ts'], outfile, bundle: true, platform: 'node', format: 'cjs' })
const { PermissionBroker } = await import(pathToFileURL(outfile).href)
const req = () => ({ requestId: 'same', toolName: 'Write', reason: 'test', riskLevel: 'high', input: { path: 'a' }, options: [{ optionId: 'yes', name: 'yes', response: { decision: 'allow' } }] })
let version = 'writable/run1/owner1'
const realNow = Date.now
Date.now = () => 1700000000000 // Same request ID and clock, including across broker restarts.
const create = () => new PermissionBroker(() => {}, 1000, () => version, true)
let broker = create()
let pending = broker.ask('task', req())
let token = broker.pendingFor('task')[0].requestToken
version = 'readonly/run1/owner1'
assert.equal(broker.resolve('same', 'yes', 'allow', undefined, token).ok, false)
assert.equal((await pending).decision, 'deny')
version = 'writable/run1/owner1'
pending = broker.ask('task', req())
token = broker.pendingFor('task')[0].requestToken
version = 'writable/run2/owner2'
assert.equal(broker.resolve('same', 'yes', 'allow', undefined, token).ok, false)
assert.equal((await pending).decision, 'deny')
version = 'writable/run1/owner1'
const original = req()
pending = broker.ask('task', original)
token = broker.pendingFor('task')[0].requestToken
original.options[0].response.decision = 'deny'
assert.equal(broker.resolve('same', 'yes', 'allow', undefined, token).ok, false)
assert.equal((await pending).decision, 'deny')
broker.shutdown()
broker = create()
pending = broker.ask('task', req())
assert.equal(broker.resolve('same', 'yes', 'allow', undefined, token).ok, false)
assert.equal(broker.resolve('same', 'yes', 'allow').ok, false)
broker.cancelTask('task')
await pending
Date.now = realNow
const versionOut = path.resolve('out/smoke-permission-work-version.cjs')
await build({ entryPoints: ['src/main/runner/permission-work-version.ts'], outfile: versionOut, bundle: true, platform: 'node', format: 'cjs' })
const { permissionWorkVersion, permissionFinalDecision, permissionPolicy, askExternalPermission } = await import(pathToFileURL(versionOut).href)
const task = { title: 'same', prompt: 'same', workdir: '/test', backend: 'fake', status: 'running', runId: 'r1', executionOwner: { token: 'owner1' }, relayProgress: { requirementVersion: 1 } }
const host = { workspaceKind: 'isolated-worktree', workspaceKey: '/test', readOnlyWorkspace: false, roleKind: 'worker', activeRules: [] }
const fingerprint = () => permissionWorkVersion(task, host, { runId: task.runId }, { mode: 'default' })
const base = fingerprint()
host.readOnlyWorkspace = true
assert.notEqual(fingerprint(), base)
host.readOnlyWorkspace = false
task.runId = 'r2'
assert.notEqual(fingerprint(), base)
task.runId = 'r1'
task.executionOwner.token = 'owner2'
assert.notEqual(fingerprint(), base)
task.executionOwner.token = 'owner1'
task.relayProgress.requirementVersion++
assert.notEqual(fingerprint(), base)
const operation = req()
const saved = JSON.stringify(operation)
assert.equal(permissionFinalDecision({ decision: 'allow' }, 'v1', () => 'v2', operation, saved).decision, 'deny')
operation.input.path = 'outside'
assert.equal(permissionFinalDecision({ decision: 'allow' }, 'v1', () => 'v1', operation, saved).decision, 'deny')

// A scoped dispatch still permits approvals, but a scope change invalidates one.
const parent = { id: 'parent', runId: 'p1', status: 'running', dispatchLedger: { records: [{ childTaskId: 'child', writeScope: ['src/'] }] }, relayProgress: { state: 'active', requirementVersion: 1 } }
const child = { ...task, id: 'child', parentTaskId: 'parent', dispatchId: 'd1', relayProgress: undefined }
const policyHost = { ...host, readOnlyWorkspace: false }
const tasks = { parent, child }
const ports = { getTask: (id) => tasks[id], host: () => policyHost, claim: () => ({ runId: 'r1' }), options: () => ({}), begin() {}, end() {} }
ports.broker = new PermissionBroker(() => {}, 1000, (id) => permissionPolicy(id, ports).version, true)
let external = askExternalPermission('child', req(), ports)
let active = ports.broker.pendingFor('child')[0]
assert.ok(active, 'declared scope must not block an approval')
assert.equal(ports.broker.resolve(active.requestId, 'yes', 'allow', undefined, active.requestToken).ok, true)
assert.equal((await external).decision, 'allow')
external = askExternalPermission('child', req(), ports)
active = ports.broker.pendingFor('child')[0]
parent.dispatchLedger.records[0].writeScope = ['other/']
ports.broker.refreshPending()
assert.equal((await external).decision, 'deny')
assert.equal(ports.broker.resolve(active.requestId, 'yes', 'allow', undefined, active.requestToken).ok, false)
external = askExternalPermission('child', req(), ports)
parent.relayProgress.requirementVersion++
ports.broker.refreshPending()
assert.equal((await external).decision, 'deny')
external = askExternalPermission('child', req(), ports)
parent.runId = 'p2'
ports.broker.refreshPending()
assert.equal((await external).decision, 'deny')
external = askExternalPermission('child', req(), ports)
parent.relayControl = 'pause'
ports.broker.refreshPending()
assert.equal((await external).decision, 'deny')
assert.equal((await askExternalPermission('child', req(), ports)).decision, 'deny')
parent.relayControl = 'resume'
policyHost.readOnlyWorkspace = true
assert.equal((await askExternalPermission('child', req(), ports)).decision, 'deny')
const read = { ...req(), toolName: 'Read' }
external = askExternalPermission('child', read, ports)
active = ports.broker.pendingFor('child')[0]
assert.ok(active, 'known read request must remain available in readonly mode')
assert.equal(ports.broker.resolve(active.requestId, 'yes', 'allow', undefined, active.requestToken).ok, true)
assert.equal((await external).decision, 'allow')
assert.equal((await askExternalPermission('child', { ...req(), toolName: 'Bash' }, ports)).decision, 'deny')
child.backend = 'dsh'
assert.equal((await askExternalPermission('child', { ...req(), toolName: 'Read' }, ports)).decision, 'deny', 'a free-form ACP title is not a read-only tool identity')
ports.broker.shutdown()
console.log('permission A9 broker simulations passed')
