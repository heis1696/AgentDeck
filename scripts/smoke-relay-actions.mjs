import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-relay-actions-'))
const bundle = path.join(dir, 'test.cjs')
await build({
  stdin: {
    contents: `export * from './src/main/relay-actions'
      export { TaskStore } from './src/main/store'
      export { createTurnEvents } from './src/main/execution/turn-events'
      export { TurnLifecycle } from './src/main/turn-lifecycle'
      export { SessionTurnRouter } from './src/main/execution/session-turn-router'`,
    resolveDir: root,
    loader: 'ts'
  },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent'
})
const {
  TaskStore, createRelayActionKey, classifyRelayTool, executeRelayAction, findRelayAction,
  listRelayActions, verifyRelayAction, createTurnEvents, TurnLifecycle, SessionTurnRouter
} = await import(pathToFileURL(bundle).href)

let store = new TaskStore(path.join(dir, 'data'))
const owner = { pid: process.pid, instance: 'smoke', token: 'owner-token' }
const makeTask = (fields = {}) => store.create({ title: 'simulated task', prompt: 'test', workdir: '', backend: 'zcode', ...fields })
const activate = (task, runId) => {
  store.update(task.id, { status: 'running', runId, executionOwner: owner })
  return { taskId: task.id, runId, owner }
}
const action = (input, kind = 'message') => ({ kind, scope: 'workspace-private', target: 'recipient-private', input })
const fake = { writes: new Map(), calls: 0 }
const send = (key, receipt = `receipt-${key}`) => async () => {
  fake.calls++
  fake.writes.set(key, receipt)
  return { outcome: 'confirmed', receipt }
}
const perform = (claim, item, execute, extra = {}) => executeRelayAction(store, {
  claim, action: item, authorize: () => true, execute, ...extra
})

function bridge(claim, askPermission = async () => ({ decision: 'allow' })) {
  const life = new TurnLifecycle({ taskId: claim.taskId, initialStatus: 'running' })
  const token = life.begin()
  const router = new SessionTurnRouter()
  const stamp = { id: `turn-${claim.runId}`, taskId: claim.taskId, runId: claim.runId, seq: router.nextSeq() }
  const noop = () => {}
  const events = createTurnEvents({
    relayStore: store,
    stagePendingEvents: (...args) => store.stagePendingEvents(...args),
    appendEvents: (...args) => store.appendEvents(...args),
    clearPendingEvents: (...args) => store.clearPendingEvents(...args),
    taskOf: id => store.get(id), updateIf: (...args) => store.updateIf(...args),
    lifecycle: () => life,
    isCurrentRun: () => store.get(claim.taskId)?.runId === claim.runId,
    claimOf: () => claim,
    touchWatchdog: noop, sniffDelegates: noop, observeToolCall: noop, pushEvent: noop, pushTask: noop,
    askPermission, isCancelling: () => false, isShuttingDown: () => false,
    register: noop, revoke: batcher => batcher.dispose(), forget: noop
  })({ taskId: claim.taskId, router, claim, token, stamp })
  router.openTurn({ taskId: claim.taskId, seq: stamp.seq, stamp, generation: token.generation, claim, token, events })
  return { events, life, router, stamp }
}

const permission = (toolName, input) => ({
  requestId: 'request', toolName, input, reason: 'simulated', riskLevel: 'high', options: []
})
const start = (name, args, id) => ({ kind: 'tool', text: name, data: { phase: 'started', args, toolId: id } })
const end = id => ({ kind: 'tool', data: { phase: 'result', ok: true, toolId: id } })

try {
  console.log('[1] Stable identity, secret-free ledger and chain isolation')
  const top = makeTask({ issueId: 'issue-one', familyId: 'family-one' })
  const child = makeTask({ parentTaskId: top.id })
  const next = makeTask({ issueId: 'issue-one', continuesFrom: top.id, familyId: 'family-one' })
  const other = makeTask({ issueId: 'other-issue', familyId: 'family-one', forkedFromTaskId: top.id })
  const firstClaim = activate(child, 'run-child')
  const nextClaim = activate(next, 'run-next')
  const otherClaim = activate(other, 'run-other')
  const item = action({ message: 'private message body', token: 'top-secret-123', destination: 'private-destination', headers: { 'x-api-key': 'first-key' } })
  const first = await perform(firstClaim, item, send('once'))
  assert.equal(first.state, 'confirmed')
  const rotated = action({ destination: 'private-destination', token: 'another-secret', message: 'private message body', headers: { 'x-api-key': 'second-key' } })
  assert.equal(createRelayActionKey(item).id, createRelayActionKey(rotated).id)
  const again = await perform(nextClaim, rotated, send('once'))
  assert.equal(again.state, 'reused')
  assert.equal(fake.calls, 1)
  assert.equal((await perform(otherClaim, item, send('other'))).state, 'confirmed', 'fork is isolated')
  assert.equal(fake.calls, 2)
  const serialized = JSON.stringify(listRelayActions(store, next.id).actions)
  for (const secret of ['top-secret-123', 'private message body', 'private-destination', 'recipient-private', 'workspace-private', 'receipt-once']) {
    assert.ok(!serialized.includes(secret), `ledger leaked ${secret}`)
  }
  assert.ok(listRelayActions(store, next.id).actions.some(entry => entry.taskId === child.id))
  assert.equal(classifyRelayTool('mcp__github__get_file_contents', { path: 'x' }), undefined)
  assert.equal(classifyRelayTool('Bash', { command: 'git status' }), undefined)
  assert.equal(classifyRelayTool('Bash', { command: 'echo git push origin main' }), undefined)
  assert.equal(classifyRelayTool('Bash', { command: 'printf "npm publish"' }), undefined)
  assert.equal(classifyRelayTool('Bash', { command: 'echo "local; git push origin main"' }), undefined)
  assert.ok(classifyRelayTool('Bash', { command: 'cd src && git -C . push origin main' }))
  assert.equal(classifyRelayTool('mcp__agentdeck__send_message', { channel: 'local', text: 'local' }), undefined)
  assert.equal(classifyRelayTool('fetch', { method: 'GET', url: 'https://example.invalid/' }), undefined)
  assert.equal(classifyRelayTool('Bash', { command: 'git push origin main' }).id,
    classifyRelayTool('Bash', 'git push origin main', true).id)
  const cutCommand = JSON.stringify({ command: `git push origin ${'x'.repeat(250)}` }).slice(0, 200)
  assert.equal(classifyRelayTool('Bash', cutCommand, true)?.kind, 'push')
  assert.equal(classifyRelayTool('Bash', cutCommand, true)?.partial, true)
  assert.ok(classifyRelayTool('mcp__github__create_release', { tag: 'v1' }))
  assert.ok(classifyRelayTool('Bash', { command: 'npx prisma migrate deploy' }))

  console.log('[2] Disconnect after write, restart, authoritative verification and 429')
  const lost = action({ message: 'disconnect' })
  const disconnect = await perform(nextClaim, lost, async () => {
    fake.calls++
    fake.writes.set('disconnect', 'simulated-receipt')
    throw new Error('disconnected after server write')
  })
  assert.equal(disconnect.state, 'unknown')
  assert.equal((await perform(nextClaim, lost, send('wrong'))).state, 'blocked')
  store.flush()
  store = new TaskStore(path.join(dir, 'data'))
  assert.equal(findRelayAction(store, next.id, createRelayActionKey(lost)).state, 'unresolved')
  const verified = await perform(nextClaim, lost, send('wrong'), {
    verify: async () => ({ outcome: 'confirmed', receipt: fake.writes.get('disconnect') })
  })
  assert.equal(verified.state, 'reused')
  assert.ok(!fake.writes.has('wrong'))
  const limited = action({ message: 'rate limited' })
  assert.equal((await perform(nextClaim, limited, async () => { throw new Error('HTTP 429') })).state, 'unknown')
  assert.equal((await perform(nextClaim, limited, send('limited'), { verify: async () => ({ outcome: 'unknown' }) })).state, 'blocked')
  assert.equal(fake.writes.has('limited'), false)
  const retried = await perform(nextClaim, limited, send('limited'), { verify: async () => ({ outcome: 'not_executed', receipt: 'server-terminal-rejection' }) })
  assert.equal(retried.state, 'confirmed')
  assert.equal((await perform(nextClaim, limited, send('limited'))).state, 'reused')

  console.log('[3] Concurrent submission, late completion and authorization revocation')
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const concurrent = action({ message: 'slow delivery' })
  const run = perform(nextClaim, concurrent, async () => { fake.calls++; return pending })
  await new Promise(resolve => setImmediate(resolve))
  const pendingEntry = findRelayAction(store, next.id, createRelayActionKey(concurrent)).action
  assert.equal(verifyRelayAction(store, next.id, pendingEntry.id, { outcome: 'not_executed' }), undefined)
  const duplicate = await perform(nextClaim, concurrent, send('duplicate'), { verify: async () => ({ outcome: 'not_executed' }) })
  assert.equal(duplicate.state, 'blocked')
  finish({ outcome: 'confirmed', receipt: 'late-terminal-receipt' })
  assert.equal((await run).state, 'confirmed')
  assert.equal((await perform(nextClaim, concurrent, send('duplicate'))).state, 'reused')
  assert.equal(fake.writes.has('duplicate'), false)
  const staleTask = makeTask({ issueId: 'stale-issue' })
  const staleClaim = activate(staleTask, 'run-stale')
  let checks = 0
  const revoked = await perform(staleClaim, action({ message: 'revoked' }), send('revoked'), {
    authorize: () => { if (++checks === 2) store.update(staleTask.id, { runId: 'new-run' }); return true }
  })
  assert.equal(revoked.state, 'blocked')
  assert.equal(revoked.action?.state, 'not_executed')
  assert.equal(fake.writes.has('revoked'), false)
  const broken = makeTask({ issueId: 'broken', continuesFrom: 'missing-predecessor' })
  const brokenClaim = activate(broken, 'run-broken')
  assert.equal((await perform(brokenClaim, action({ message: 'broken' }), send('broken'))).reason, 'missing_lineage')
  const corrupted = makeTask({ issueId: 'corrupted' })
  const corruptClaim = activate(corrupted, 'corrupt-run')
  store.update(corrupted.id, { relayActions: { invalid: true } })
  assert.equal((await perform(corruptClaim, action({ message: 'corrupted' }), send('corrupted'))).reason, 'missing_lineage')

  console.log('[4] Real turn events and permission callback, including duplicate and late callbacks')
  const task = makeTask({ issueId: 'event-issue' })
  const claim = activate(task, 'event-run')
  let prompts = 0
  const { events } = bridge(claim, async () => { prompts++; return { decision: 'allow' } })
  const tool = 'mcp__slack__send_message'
  const args = { channel: 'room-private', text: 'hello-private', token: 'secret-event' }
  const req = permission(tool, args)
  assert.equal((await events.onPermission(req)).decision, 'allow')
  const approvedAttempt = store.get(task.id).relayActions[0]
  assert.equal(verifyRelayAction(store, task.id, approvedAttempt.id, { outcome: 'not_executed' }), undefined,
    'a permitted backend call may still execute')
  assert.equal((await events.onPermission(req)).decision, 'deny')
  assert.equal(prompts, 1)
  events.onEvent(start(tool, JSON.stringify(args), 'tool-1'))
  events.onEvent(start(tool, JSON.stringify(args), 'tool-1'))
  let ledger = store.get(task.id).relayActions
  assert.equal(ledger.length, 1, 'approval and started event refer to the same attempt')
  assert.equal(ledger[0].state, 'inflight')
  events.onEvent(end('tool-1'))
  ledger = store.get(task.id).relayActions
  assert.equal(ledger[0].state, 'unknown', 'generic ok does not confirm external effect')
  assert.equal((await events.onPermission(req)).decision, 'deny')
  assert.ok(verifyRelayAction(store, task.id, ledger[0].id, { outcome: 'confirmed', receipt: 'authoritative receipt' }))
  assert.equal((await events.onPermission(req)).decision, 'deny')
  assert.equal((await perform(claim, classifyRelayTool(tool, args), send('cross-path-duplicate'))).state, 'reused')
  assert.equal(fake.writes.has('cross-path-duplicate'), false)
  assert.equal((await events.onPermission(permission('Bash', { command: 'git status' }))).decision, 'allow')
  assert.equal(store.get(task.id).relayActions.length, 1)
  events.onEvent(start(tool, JSON.stringify(args), 'tool-1'))
  events.onEvent(end('tool-1'))
  ledger = store.get(task.id).relayActions
  assert.equal(ledger.length, 2, 'a bypassed duplicate is recorded instead of hidden')
  assert.equal(ledger[0].state, 'confirmed')
  assert.equal(ledger[1].state, 'unknown')
  assert.equal(findRelayAction(store, task.id, classifyRelayTool(tool, args)).state, 'unresolved')

  const hostTask = makeTask({ issueId: 'host-and-tool-issue' })
  const hostClaim = activate(hostTask, 'host-run')
  const hostArgs = { channel: 'host-room', text: 'host action' }
  assert.equal((await perform(hostClaim, classifyRelayTool(tool, hostArgs), send('host'))).state, 'confirmed')
  const hostBridge = bridge(hostClaim)
  assert.equal((await hostBridge.events.onPermission(permission(tool, hostArgs))).decision, 'deny')

  const disposalTask = makeTask({ issueId: 'dispose-issue' })
  const disposalClaim = activate(disposalTask, 'dispose-run')
  const disposalBridge = bridge(disposalClaim)
  assert.equal((await disposalBridge.events.onPermission(permission(tool, { channel: 'room', text: 'dispose' }))).decision, 'allow')
  const disposalAction = store.get(disposalTask.id).relayActions[0]
  assert.equal(verifyRelayAction(store, disposalTask.id, disposalAction.id, { outcome: 'not_executed' }), undefined)
  disposalBridge.events.onTurnEnd({ ok: true, response: '' })
  assert.equal(verifyRelayAction(store, disposalTask.id, disposalAction.id, { outcome: 'not_executed', receipt: 'terminal-cancelled' })?.state, 'not_executed')

  const oldTask = makeTask({ issueId: 'late-issue' })
  const oldClaim = activate(oldTask, 'old-run')
  let resolveApproval
  const waitApproval = new Promise(resolve => { resolveApproval = resolve })
  const oldBridge = bridge(oldClaim, () => waitApproval)
  const waiting = oldBridge.events.onPermission(permission('mcp__github__create_release', { repo: 'repo', tag: 'v1' }))
  store.update(oldTask.id, { runId: 'replacement-run' })
  resolveApproval({ decision: 'allow' })
  assert.equal((await waiting).decision, 'deny')
  assert.equal(store.get(oldTask.id).relayActions?.length ?? 0, 0)

  const changedTask = makeTask({ issueId: 'changed-issue' })
  const changedClaim = activate(changedTask, 'changed-run')
  let resolveChanged
  const changedBridge = bridge(changedClaim, () => new Promise(resolve => { resolveChanged = resolve }))
  const changedApproval = changedBridge.events.onPermission(permission(tool, { channel: 'room', text: 'pending' }))
  store.update(changedTask.id, { prompt: 'changed while waiting for approval' })
  resolveChanged({ decision: 'allow' })
  assert.equal((await changedApproval).decision, 'deny')
  assert.equal(store.get(changedTask.id).relayActions?.length ?? 0, 0)

  const raceTask = makeTask({ issueId: 'approval-race' })
  const raceClaim = activate(raceTask, 'race-run')
  const resolvers = []
  const raceBridge = bridge(raceClaim, () => new Promise(resolve => resolvers.push(resolve)))
  const raceRequest = permission(tool, { channel: 'room', text: 'racing approval' })
  const one = raceBridge.events.onPermission(raceRequest)
  const two = raceBridge.events.onPermission(raceRequest)
  resolvers.forEach(resolve => resolve({ decision: 'allow' }))
  assert.deepEqual((await Promise.all([one, two])).map(result => result.decision).sort(), ['allow', 'deny'])
  assert.equal(store.get(raceTask.id).relayActions.length, 1)

  const lateTask = makeTask({ issueId: 'late-result-issue' })
  const lateClaim = activate(lateTask, 'late-run')
  const lateBridge = bridge(lateClaim)
  lateBridge.events.onEvent(start(tool, JSON.stringify(args), 'late-tool'))
  assert.equal(store.get(lateTask.id).relayActions[0].state, 'inflight')
  store.update(lateTask.id, { runId: 'next-run' })
  lateBridge.events.onEvent(end('late-tool'))
  assert.equal(store.get(lateTask.id).relayActions[0].state, 'inflight', 'late old-run result cannot change the ledger')

  const observed = makeTask({ issueId: 'observed-issue' })
  const observedClaim = activate(observed, 'observe-run')
  const observedBridge = bridge(observedClaim)
  const truncated = JSON.stringify({ channel: 'room', text: 'x'.repeat(250) }).slice(0, 200)
  observedBridge.events.onEvent(start(tool, truncated, 'truncated-tool'))
  observedBridge.events.onEvent(end('truncated-tool'))
  const partial = store.get(observed.id).relayActions[0]
  assert.equal(partial.state, 'unknown')
  assert.equal((await observedBridge.events.onPermission(permission(tool, { channel: 'another', text: 'other' }))).decision, 'deny')
  assert.ok(verifyRelayAction(store, observed.id, partial.id, { outcome: 'not_executed', receipt: 'terminal-cancelled' }))
  assert.equal((await observedBridge.events.onPermission(permission(tool, { channel: 'another', text: 'other' }))).decision, 'allow')

  store.flush()
  console.log('RELAY ACTIONS SMOKE PASSED')
} finally {
  try { store.flush() } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}
