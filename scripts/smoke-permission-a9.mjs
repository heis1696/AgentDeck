import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
const outfile = path.resolve('out/smoke-permission-a9.cjs')
await build({ entryPoints: ['src/main/permission-broker.ts'], outfile, bundle: true, platform: 'node', format: 'cjs' })
const { PermissionBroker } = await import(pathToFileURL(outfile).href)
const req = () => ({ requestId: 'same', toolName: 'Write', reason: 'test', riskLevel: 'high', input: { path: 'a' }, options: [{ optionId: 'yes', name: 'yes', response: { decision: 'allow' } }] })
const reply = ({ brokerId, requestToken }, decision = { decision: 'allow', optionId: 'yes' }) => ({ brokerId, requestToken, decision })
let version = 'writable/run1/owner1'
const realNow = Date.now
Date.now = () => 1700000000000 // Same request ID and clock, including across broker restarts.
const create = () => new PermissionBroker(() => {}, 1000, () => version)
let broker = create()
let pending = broker.ask('task', req())
let card = broker.pendingFor('task')[0]
version = 'readonly/run1/owner1'
assert.equal(broker.resolve(reply(card)).ok, false)
assert.equal((await pending).decision, 'deny')
version = 'writable/run1/owner1'
pending = broker.ask('task', req())
card = broker.pendingFor('task')[0]
version = 'writable/run2/owner2'
assert.equal(broker.resolve(reply(card)).ok, false)
assert.equal((await pending).decision, 'deny')
version = 'writable/run1/owner1'
const original = req()
pending = broker.ask('task', original)
card = broker.pendingFor('task')[0]
original.options[0].response.decision = 'deny'
assert.equal(broker.resolve(reply(card)).ok, false)
assert.equal((await pending).decision, 'deny')
broker.shutdown()
broker = create()
pending = broker.ask('task', req())
assert.equal(broker.resolve(reply(card)).ok, false)
assert.equal(broker.resolve('same', 'yes', 'allow').ok, false)
broker.cancelTask('task')
await pending
const expiring = broker.ask('task', req())
const expiringCard = broker.pendingFor('task')[0]
Date.now = () => expiringCard.expiresAt
assert.equal(broker.resolve(reply(expiringCard)).ok, false)
assert.equal((await expiring).decision, 'deny')
Date.now = realNow

const offers = [
  { optionId: 'yes', response: { decision: 'once' } },
  { optionId: 'no', response: { decision: 'reject' } },
  { optionId: 'remember', response: { decision: 'allow', scope: 'project' }, capability: { decision: 'always', scope: 'project' } },
  { optionId: 'ask', response: { decision: 'answer' }, capability: { decision: 'answer', questions: [
    { id: 'q1', prompt: 'Select', choices: ['a', 'b'], private: 'extra' }, { id: 'q2', prompt: 'Text' }
  ] } },
  { optionId: 'plan', response: { decision: 'approve_plan' }, capability: { decision: 'approve_plan', digest: 'd', version: 'v', summary: 'plan' } },
  { optionId: 'native', response: { decision: 'leave' }, capability: { decision: 'leave', handler: 'client' } }
].map(option => ({ ...option, name: option.optionId, response: { ...option.response, private: 'extra' } }))
const choices = [
  { decision: 'allow', optionId: 'yes' },
  { decision: 'deny', optionId: 'no', reason: 'no' },
  { decision: 'always', optionId: 'remember', scope: 'project' },
  { decision: 'answer', optionId: 'ask', answers: { q1: 'a', q2: 'text' } },
  { decision: 'approve_plan', optionId: 'plan', digest: 'd', version: 'v' },
  { decision: 'leave', optionId: 'native' }
]
const connection = new AbortController()
const extended = () => ({
  ...req(), requestId: 42, connectionId: 'provider', connectionSignal: connection.signal,
  private: 'extra', options: structuredClone(offers)
})
const forged = [
  ...choices.slice(2).map(({ optionId }) => ({ decision: 'allow', optionId })),
  { ...choices[2], scope: 'global' }, { ...choices[2], optionId: 'yes' },
  { ...choices[3], answers: { q1: 'a' } }, { ...choices[3], answers: { q1: 'c', q2: 'text' } },
  { ...choices[3], answers: { ...choices[3].answers, extra: 'x' } },
  { ...choices[4], digest: 'other' }, { ...choices[4], version: 'other' },
  { ...choices[5], optionId: 'yes' }, { decision: 'deny', optionId: 'yes' }
]
for (const choice of choices) {
  const request = extended()
  const pending = broker.ask('task', request)
  const published = broker.pendingFor('task')[0]
  assert.deepEqual(Object.keys(published).sort(), ['brokerId', 'requestToken', 'requestedAt', 'expiresAt', 'toolName', 'reason', 'riskLevel', 'input', 'options'].sort())
  assert.ok(!JSON.stringify(published).includes('private'))
  published.options[0].response.decision = 'deny'
  for (const decision of forged) assert.equal(broker.resolve(reply(published, decision)).ok, false)
  assert.equal(broker.resolve(reply(published, choice)).ok, true)
  assert.deepEqual(await pending, choice)
}
for (const choice of choices.slice(2)) {
  const request = extended()
  const option = request.options.find(item => item.optionId === choice.optionId)
  delete option.capability
  const pending = broker.ask('task', request)
  const published = broker.pendingFor('task')[0]
  assert.ok(!published.options.some(item => item.optionId === choice.optionId))
  assert.equal(broker.resolve(reply(published, choice)).ok, false)
  broker.cancelTask('task')
  assert.equal((await pending).decision, 'deny')
}
for (const option of [
  { ...offers[0], response: { decision: 'allow', scope: 'project' } },
  { ...offers[0], capability: { decision: 'unknown' } },
  { ...offers[0], capability: null },
  { ...offers[2], response: { decision: 'always' }, capability: undefined }
]) {
  assert.equal((await broker.ask('task', { ...req(), options: [option] })).decision, 'deny')
  assert.equal(broker.pendingFor('task').length, 0)
}
broker.shutdown()
const versionOut = path.resolve('out/smoke-permission-work-version.cjs')
await build({ entryPoints: ['src/main/runner/permission-work-version.ts'], outfile: versionOut, bundle: true, platform: 'node', format: 'cjs' })
const { permissionWorkVersion, permissionFinalDecision, permissionPolicy, askExternalPermission, automaticPermission } = await import(pathToFileURL(versionOut).href)
assert.equal(automaticPermission({ ...req(), options: offers.slice(2) }).decision, 'deny')
assert.deepEqual(automaticPermission({ ...req(), options: offers }), choices[0])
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
ports.broker = new PermissionBroker(() => {}, 1000, (id) => permissionPolicy(id, ports).version)
for (const decision of choices.filter(choice => choice.decision !== 'deny')) {
  const request = extended()
  const external = askExternalPermission('child', request, ports)
  const active = ports.broker.pendingFor('child')[0]
  request.input.path = 'other'
  assert.equal(ports.broker.resolve(reply(active, decision)).ok, false)
  assert.equal((await external).decision, 'deny')
  const next = askExternalPermission('child', request, ports)
  assert.equal(ports.broker.resolve(reply(ports.broker.pendingFor('child')[0], decision)).ok, true)
  request.input.path = 'late mutation'
  assert.equal((await next).decision, 'deny')
}
const disconnected = new AbortController()
const disconnecting = askExternalPermission('child', { ...req(), connectionSignal: disconnected.signal }, ports)
assert.equal(ports.broker.resolve(reply(ports.broker.pendingFor('child')[0])).ok, true)
disconnected.abort()
assert.equal((await disconnecting).decision, 'deny')
const changedSignal = { ...req(), connectionSignal: connection.signal }
const changing = askExternalPermission('child', changedSignal, ports)
changedSignal.connectionSignal = new AbortController().signal
assert.equal(ports.broker.resolve(reply(ports.broker.pendingFor('child')[0])).ok, false)
assert.equal((await changing).decision, 'deny')
let external = askExternalPermission('child', req(), ports)
let active = ports.broker.pendingFor('child')[0]
assert.ok(active, 'declared scope must not block an approval')
assert.equal(ports.broker.resolve(reply(active)).ok, true)
assert.equal((await external).decision, 'allow')
external = askExternalPermission('child', req(), ports)
active = ports.broker.pendingFor('child')[0]
parent.dispatchLedger.records[0].writeScope = ['other/']
ports.broker.refreshPending()
assert.equal((await external).decision, 'deny')
assert.equal(ports.broker.resolve(reply(active)).ok, false)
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
assert.equal(ports.broker.resolve(reply(active)).ok, true)
assert.equal((await external).decision, 'allow')
assert.equal((await askExternalPermission('child', { ...req(), toolName: 'Bash' }, ports)).decision, 'deny')
child.backend = 'dsh'
assert.equal((await askExternalPermission('child', { ...req(), toolName: 'Read' }, ports)).decision, 'deny', 'a free-form ACP title is not a read-only tool identity')
ports.broker.shutdown()
console.log('permission A9 broker simulations passed')
