import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-permission.cjs')
await build({ entryPoints: [path.join(root, 'src/main/permission-broker.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { PermissionBroker } = await import(pathToFileURL(outfile).href)
const request = (id) => ({ requestId: id, toolName: 'Shell', reason: 'test', riskLevel: 'low', options: [{ optionId: 'allow', name: 'Allow', response: { decision: 'allow' } }] })
const reply = ({ brokerId, requestToken }, decision = { decision: 'allow', optionId: 'allow' }) => ({ brokerId, requestToken, decision })
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sent = []
const broker = new PermissionBroker((taskId, req) => sent.push({ taskId, req }), 30)

const first = broker.ask('task-a', request('one'))
if (sent.length !== 1) throw new Error('permission request was not published')
const pendingSnapshot = broker.pendingFor('task-a')
if (pendingSnapshot.length !== 1 || !pendingSnapshot[0].requestedAt || pendingSnapshot[0].expiresAt - pendingSnapshot[0].requestedAt !== 30) throw new Error('pending snapshot lacks authoritative timing')
if (!broker.resolve(reply(pendingSnapshot[0])).ok) throw new Error('permission response was not accepted')
if ((await first).decision !== 'allow') throw new Error('permission response did not resolve')
if (broker.pendingFor('task-a').length || sent.at(-1).req.resolution !== 'answered') throw new Error('resolved request was not removed and published')

const duplicate = broker.ask('task-b', request('two'))
const replaced = broker.pendingFor('task-b')[0]
const replacement = broker.ask('task-b', request('two'))
const expiring = broker.pendingFor('task-b')[0]
assert.equal(broker.resolve(reply(replaced)).ok, false)
if ((await duplicate).decision !== 'deny') throw new Error('duplicate request was not denied')
if ((await replacement).decision !== 'deny') throw new Error('replacement request did not time out')
await Promise.resolve()
if (sent.at(-1).req.resolution !== 'expired') throw new Error('timeout was not published to the UI')

assert.equal(broker.resolve(reply(expiring)).ok, false)
const cancelled = broker.ask('task-c', request('three'))
const cancelledCard = broker.pendingFor('task-c')[0]
broker.cancelTask('task-c')
if ((await cancelled).decision !== 'deny') throw new Error('task cancellation did not deny request')

assert.equal(broker.resolve(reply(cancelledCard)).ok, false)

// Changing task content invalidates an outstanding approval snapshot.
const versioned = broker.ask('task-v', request('versioned'), 'v1')
const stale = broker.pendingFor('task-v')[0]
broker.setWorkVersion('task-v', 'v2')
if ((await versioned).decision !== 'deny') throw new Error('workVersion change did not deny stale request')
if (broker.resolve(reply(stale)).ok) throw new Error('stale workVersion approval was accepted')
const crossTask = broker.ask('task-x', request('shared-id'), 'v1')
const otherTask = broker.ask('task-y', request('shared-id'), 'v1')
const [x] = broker.pendingFor('task-x')
const [y] = broker.pendingFor('task-y')
assert.notEqual(x.brokerId, y.brokerId)
assert.equal(broker.resolve('shared-id', 'allow', 'allow').ok, false)
assert.equal(broker.resolve(reply({ ...x, requestToken: y.requestToken })).ok, false)
assert.equal(broker.resolve(reply(y)).ok, true)
assert.equal((await otherTask).decision, 'allow')
assert.equal(broker.resolve(reply(x, { decision: 'deny' })).ok, true)
assert.equal((await crossTask).decision, 'deny')
assert.equal(broker.resolve(reply(y)).ok, false)

const scoped = new PermissionBroker(() => {}, 1000)
const scope = { runId: 'run', turnId: 'turn', source: 'provider' }
const connection = new AbortController()
const firstConnection = scoped.ask('task', { ...request(1), connectionId: 'a', connectionSignal: connection.signal }, 'v', scope)
const sameId = scoped.ask('task', { ...request(1), connectionId: 'b' }, 'v', scope)
const stringId = scoped.ask('task', { ...request('1'), connectionId: 'b' }, 'v', scope)
const otherTurn = scoped.ask('task', { ...request(1), connectionId: 'b' }, 'v', { ...scope, turnId: 'turn2' })
const otherRun = scoped.ask('task', { ...request(1), connectionId: 'b' }, 'v', { ...scope, runId: 'run2' })
const cards = scoped.pendingFor('task')
assert.equal(new Set(cards.map(card => card.brokerId)).size, 5)
assert.equal(getEventListeners(connection.signal, 'abort').length, 1)
connection.abort()
assert.equal((await firstConnection).decision, 'deny')
assert.equal(scoped.resolve(reply(cards[0])).ok, false)
assert.equal(getEventListeners(connection.signal, 'abort').length, 0)
assert.equal((await scoped.ask('task', { ...request(1), connectionSignal: connection.signal })).decision, 'deny')
for (const card of cards.slice(1)) assert.equal(scoped.resolve(reply(card)).ok, true)
assert.deepEqual((await Promise.all([sameId, stringId, otherTurn, otherRun])).map(value => value.decision), Array(4).fill('allow'))
assert.equal(scoped.pendingFor('task').length, 0)
scoped.shutdown()
const tokenBroker = new PermissionBroker(() => {}, 1000)
const oldRequest = tokenBroker.ask('token-task', request('same-id'))
const oldCard = tokenBroker.pendingFor('token-task')[0]
const newRequest = tokenBroker.ask('token-task', request('same-id'))
const newCard = tokenBroker.pendingFor('token-task')[0]
assert.notEqual(newCard.brokerId, oldCard.brokerId)
assert.notEqual(newCard.requestToken, oldCard.requestToken)
assert.equal(tokenBroker.resolve(reply(oldCard)).ok, false)
assert.equal(tokenBroker.resolve({ ...reply(newCard), requestToken: undefined }).ok, false)
assert.equal(tokenBroker.resolve(reply(newCard), 'extra').ok, false)
if ((await oldRequest).decision !== 'deny') throw new Error('replaced permission was not denied')
if (tokenBroker.resolve(reply({ ...newCard, requestToken: oldCard.requestToken })).ok) throw new Error('old request token authorized its replacement')
if (tokenBroker.resolve(reply(newCard, { decision: 'allow', optionId: 'missing' })).ok) throw new Error('unknown approval option was accepted')
if (tokenBroker.pendingFor('token-task').length !== 1) throw new Error('invalid answer removed a pending approval')
if (!tokenBroker.resolve(reply(newCard, { decision: 'deny', optionId: '__agentdeck_deny__' })).ok || (await newRequest).decision !== 'deny') throw new Error('explicit denial without a provider deny option failed')
tokenBroker.shutdown()
// One reminder per task until the last pending request settles, including replacements.
const reminders = []
const grouped = new PermissionBroker(() => {}, 1000, undefined, undefined, (id) => {
  reminders.push(id)
  if (id === 'b') throw new Error('notification unavailable')
})
const approvals = [grouped.ask('a', request('1')), grouped.ask('a', request('1')), grouped.ask('a', request('2')), grouped.ask('b', request('3'))]
await Promise.resolve()
grouped.cancelTask('a')
approvals.push(grouped.ask('a', request('4')))
grouped.shutdown()
await Promise.all(approvals)
if (reminders.join(',') !== 'a,b,a') throw new Error('permission reminders were duplicated or suppressed across batches')
// Exercise the actual adapter order: acquiring a replacement aborts its predecessor before broker.ask.
{
  const gateFile = path.join(root, 'out', 'smoke-permission-connection.cjs')
  await build({ entryPoints: ['src/main/backends/permission-connection.ts'], outfile: gateFile, bundle: true, platform: 'node', format: 'cjs' })
  const { bindPermissionConnection } = await import(pathToFileURL(gateFile).href)
  const gate = bindPermissionConnection({})
  const notices = []
  const pending = new PermissionBroker(() => {}, 1000, undefined, undefined, id => notices.push(id))
  const authorize = () => {
    const slot = gate.acquire(7)
    const operation = { ...request(7), connectionId: gate.connectionId, connectionSignal: slot.requestSignal }
    return pending.ask('replace', operation, 'v1', scope).then(choice => slot.reply(() => assert.equal(choice.decision, 'allow')))
  }
  const original = authorize()
  const oldCard = pending.pendingFor('replace')[0]
  const next = authorize()
  assert.equal(pending.resolve(reply(oldCard)).ok, false)
  assert.equal(pending.resolve(reply(pending.pendingFor('replace')[0])).ok, true)
  assert.deepEqual(await Promise.all([original, next]), [false, true])
  assert.deepEqual(notices, ['replace'])
  gate.close()
  pending.shutdown()
}

const closingBroker = new PermissionBroker((_id, pending) => { if (pending.resolution) throw new Error('renderer closed') }, 1000)
const closeA = closingBroker.ask('closing-a', request('closing-a'))
const closeB = closingBroker.ask('closing-b', request('closing-b'))
closingBroker.shutdown()
if ((await closeA).decision !== 'deny' || (await closeB).decision !== 'deny') throw new Error('renderer teardown interrupted permission settlement')
const unavailableBroker = new PermissionBroker(() => { throw new Error('renderer closed') }, 1000)
let askRejected = false
const unavailable = unavailableBroker.ask('unavailable', request('unavailable')).catch(() => { askRejected = true })
await Promise.resolve()
if (askRejected || unavailableBroker.pendingFor('unavailable').length !== 1) throw new Error('first notification failure broke a recoverable pending request')
unavailableBroker.resolve(reply(unavailableBroker.pendingFor('unavailable')[0], { decision: 'deny', optionId: '__agentdeck_deny__' }))
if ((await unavailable)?.decision !== 'deny') throw new Error('unavailable renderer request could not be settled through snapshot recovery')
unavailableBroker.shutdown()

let reentrant
let triggered = false
const reentrantBroker = new PermissionBroker((_id, value) => {
  if (value.resolution === 'invalidated' && !triggered) {
    triggered = true
    reentrant = reentrantBroker.ask('reentrant', request('reused'))
  }
}, 25)
const original = reentrantBroker.ask('reentrant', request('reused'))
const outer = reentrantBroker.ask('reentrant', request('reused'))
if ((await original).decision !== 'deny') throw new Error('original replacement was not denied')
const reentrantResult = await Promise.race([
  Promise.all([outer, reentrant]),
  wait(150).then(() => { throw new Error('reentrant permission replacement hung') })
])
if (!reentrantResult.every((value) => value?.decision === 'deny') || reentrantBroker.pendingFor('reentrant').length) throw new Error('reentrant replacement left an orphan request')
let duringShutdown
const shutdownBroker = new PermissionBroker((_id, value) => {
  if (value.resolution) duringShutdown = shutdownBroker.ask('shutdown', request('again'))
}, 1000)
const beforeShutdown = shutdownBroker.ask('shutdown', request('before'))
shutdownBroker.shutdown()
await beforeShutdown
await Promise.resolve()
if ((await duringShutdown)?.decision !== 'deny' || shutdownBroker.pendingFor('shutdown').length) throw new Error('shutdown observer revived a request')
await wait(5)
console.log('✓ response, duplicate, timeout, cancellation, workVersion and task binding boundaries')
console.log('✅ PERMISSION SMOKE PASSED')
