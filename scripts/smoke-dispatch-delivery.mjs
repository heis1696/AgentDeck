// Run with node scripts/smoke-dispatch-delivery.mjs. All backends are in-process fakes.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const crash = process.argv[2] === '--crash'
const tmp = crash ? process.argv[3] : fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-dispatch-delivery-'))
const bundleDir = crash ? process.argv[4] : path.join(tmp, 'bundles')
const probePlugin = {
  name: 'dispatch-delivery-probe',
  setup(builder) {
    builder.onLoad({ filter: /git-probe-cache\.ts$/ }, ({ path: file }) => {
      const anchor = 'export async function gitRepositoryProbe(dir: string): Promise<GitRepositoryProbeResult> {'
      const raw = fs.readFileSync(file, 'utf8')
      assert(raw.includes(anchor))
      return { loader: 'ts', contents: raw.replace(anchor, `${anchor}\n  const override = await (globalThis as any).__deliveryProbe?.(dir)\n  if (override) return override`) }
    })
  }
}
const modules = await Promise.all([
  ['src/main/store.ts', 'store'], ['src/main/task-service.ts', 'task-service'],
  ['src/main/runner.ts', 'runner'], ['src/shared/dispatch-identity.ts', 'identity']
].map(async ([source, name]) => {
  const outfile = path.join(bundleDir, name + '.cjs')
  if (!crash) await build({ entryPoints: [path.join(root, source)], outfile, bundle: true,
    platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], plugins: [probePlugin], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}))
const [{ TaskStore }, { TaskService }, { TaskRunner, setDispatchAckWindowForTest }, identity] = modules
const tool = 'agentdeck_dispatch_worker'
const fixedId = 'delivery-crash-probe'
const crashCall = { to: 'Worker', prompt: 'Preserve the original receipt', deliveryId: fixedId }
const team = [
  { id: 'lead', name: 'Lead', backend: 'lead', subordinates: ['worker', 'other'] },
  { id: 'worker', name: 'Worker', backend: 'worker' },
  { id: 'other', name: 'Other', backend: 'worker' }
]

function latch() {
  let release
  const promise = new Promise((resolve) => { release = resolve })
  return { promise, release }
}
function finish(ctx, turn = ctx.turn, report = 'ready') {
  ctx.events.onEvent({ ts: Date.now(), kind: 'final', text: report }, turn)
  ctx.events.onTurnEnd({ ok: true, response: report }, turn)
}
async function until(read) {
  const end = Date.now() + 20_000
  while (Date.now() < end) {
    const result = read()
    if (result) return result
    await wait(30)
  }
  throw new Error('Timed out waiting for fake run')
}
function rig(dir) {
  const store = new TaskStore(dir)
  const service = new TaskService({ store })
  const ready = []
  const executions = []
  const feedback = []
  const leader = {
    id: 'lead', label: 'Fake leader', systemPromptMode: 'native', delegationTransport: 'mcp', supportsResume: true,
    async probe() { return { ok: true, detail: 'fake' } },
    async start(ctx) {
      ready.push(ctx)
      return {
        sessionId: 'fake-leader', turnScoped: true,
        async send(content, turn) {
          feedback.push(content)
          queueMicrotask(() => finish(ctx, turn))
        },
        async stop() {}, async close() {}
      }
    }
  }
  const worker = {
    id: 'worker', label: 'Fake worker', supportsResume: false,
    async probe() { return { ok: true, detail: 'fake' } },
    async start(ctx) {
      executions.push(ctx.taskId)
      queueMicrotask(() => finish(ctx, ctx.turn, `worker-report:${ctx.taskId}`))
      return { sessionId: 'fake-worker', turnScoped: true, async send() {}, async stop() {}, async close() {} }
    }
  }
  const runner = new TaskRunner(store, new Map([['lead', leader], ['worker', worker]]),
    () => ({ concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false }))
  runner.attachTeam(() => team)
  runner.attachTaskCreator(service)
  const create = (workdir = '') => service.create({ title: 'Leader', prompt: 'Project', workdir, backend: 'lead', agentId: 'lead' })
  const children = (id) => store.list().filter((task) => task.parentTaskId === id)
  const records = (id) => store.get(id).dispatchLedger?.records ?? []
  const done = (id) => until(() => {
    const task = store.get(id)
    return ['done', 'failed', 'cancelled'].includes(task?.status) && task
  })
  return { store, service, runner, create, children, records, executions, feedback, done, next: () => until(() => ready.shift()) }
}

let rpcId = 0
async function rpc(ctx, method, params) {
  const { url, token } = ctx.mcpEndpoint
  assert.equal(new URL(url).hostname, '127.0.0.1')
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id: ++rpcId })
  })
  assert.equal(response.status, 200)
  const message = await response.json()
  assert.equal(message.error, undefined, JSON.stringify(message.error))
  return message.result
}
async function call(ctx, args) {
  const result = await rpc(ctx, 'tools/call', { name: tool, arguments: args })
  return { ...JSON.parse(result.content[0].text), isError: result.isError }
}
const receipt = ({ deliveryId, payloadFingerprint, attemptId, dispatchId, requestSpanId }) =>
  ({ deliveryId, payloadFingerprint, attemptId, dispatchId, requestSpanId })
function assertReceipt(result, original) {
  assert.match(result.deliveryId, /\S/)
  assert.match(result.payloadFingerprint, /^[a-f0-9]{64}$/)
  assert.match(result.attemptId, /^att_/)
  assert.match(result.dispatchId, /^dsp_/)
  assert.match(result.requestSpanId, /^rsp_/)
  if (original) assert.deepEqual(receipt(result), receipt(original))
}

if (crash) {
  const test = rig(path.join(tmp, 'state'))
  const task = test.create()
  const mode = process.argv[5]
  test.runner.attachTaskCreator({
    createChildTask(input) {
      const accepted = test.records(task.id).find((row) => row.dispatchId === input.dispatchId)
      assert.equal(accepted?.deliveryId, fixedId)
      assert.equal(accepted?.state, 'accepted')
      assert.equal(test.children(task.id).length, 0)
      if (mode === 'after-child') {
        const child = test.service.createChildTask(input)
        assert(test.store.updateIf(child.id, { dispatchHold: true }, { dispatchHold: undefined }))
      }
      process.exit(76)
    }
  })
  test.runner.enqueue(task)
  const turn = await test.next()
  await call(turn, crashCall)
  throw new Error('Crash fixture returned without stopping at the selected commit boundary')
}

async function verifyConcurrentDelivery() {
  const test = rig(path.join(tmp, 'concurrent'))
  const workdir = fs.mkdtempSync(path.join(tmp, 'workspace-'))
  const blocked = latch()
  const entered = latch()
  let probes = 0
  globalThis.__deliveryProbe = async (dir) => {
    if (dir !== workdir) return
    if (probes++ === 0) {
      entered.release()
      await blocked.promise
    }
    return { status: 'not-repo' }
  }
  try {
    setDispatchAckWindowForTest(100)
    const task = test.create(workdir)
    test.runner.enqueue(task)
    const ctx = await test.next()
    const toolsBefore = await rpc(ctx, 'tools/list', {})
    const schema = toolsBefore.tools.find((definition) => definition.name === tool).inputSchema
    assert.equal(schema.properties.deliveryId.minLength, 1)
    assert.equal(schema.properties.deliveryId.maxLength, identity.DISPATCH_DELIVERY_ID_MAX_LENGTH)
    assert(!schema.required.includes('deliveryId'))
    for (const deliveryId of ['', '   ', '\nID', 'x'.repeat(identity.DISPATCH_DELIVERY_ID_MAX_LENGTH + 1), null, 1]) {
      assert.equal((await call(ctx, { ...crashCall, deliveryId })).accepted, false)
    }
    const args = {
      to: 'Worker', prompt: 'Perform one isolated delivery', deliveryId: 'fixed',
      background: 'PRIVATE-BACKGROUND', taskType: 'feature', summary: true, reason: 'PRIMARY-REASON', thinking: 'high',
      sparse: ['src/main/', 'docs'], writeScope: ['src/a.ts', './src/b.ts'], leaderWriteScope: ['docs/'],
      attachments: [{ id: 'PRIVATE-ARTIFACT', version: 'v1' }, { id: 'other-artifact', version: 'v2' }]
    }
    const first = call(ctx, args)
    await Promise.race([entered.promise, wait(5000).then(() => assert.fail('Building did not reach the offline probe'))])
    const normalized = { ...args, to: 'worker', sparse: ['docs', './src/main'], writeScope: ['src/b.ts', './src/a.ts'],
      thinking: ' HIGH ', attachments: [...args.attachments].reverse() }
    const duplicate = call(ctx, normalized)
    const [pending, pendingDup] = await Promise.all([first, duplicate])
    assert(pending.accepted && pending.pending && pendingDup.accepted && pendingDup.pending)
    assertReceipt(pendingDup, pending)
    assert.equal(test.children(task.id).length, 0)
    assert.equal(test.records(task.id).length, 1)
    assert.equal(test.records(task.id)[0].state, 'accepted')
    assertReceipt(test.records(task.id)[0], pending)
    for (const changed of [
      { background: 'new context' }, { taskType: 'test' }, { thinking: 'low' }, { summary: false },
      { reason: 'new reason' }, { sparse: ['src'] }, { writeScope: ['src/z.ts'] }, { leaderWriteScope: ['src/'] },
      { attachments: [{ id: 'PRIVATE-ARTIFACT', version: 'v2' }, args.attachments[1]] }, { to: 'Other' }
    ]) {
      const conflict = await call(ctx, { ...args, ...changed })
      assert.equal(conflict.accepted, false, JSON.stringify(changed))
      assert.match(conflict.error, /deliveryId/)
      assert.equal(conflict.dispatchId, undefined)
    }
    team[1].sharedWorkspace = true
    try {
      assert.equal((await call(ctx, args)).accepted, false)
    } finally {
      delete team[1].sharedWorkspace
    }
    blocked.release()
    const original = await until(() => test.records(task.id).find((row) => row.deliveryId === args.deliveryId && row.state !== 'accepted'))
    assert.equal(original.state, 'linked', original.failReason)
    const [replay, independent] = await Promise.all([call(ctx, normalized), call(ctx, { ...args, deliveryId: 'independent' })])
    assertReceipt(replay, pending)
    assert.equal(replay.childTaskId, original.childTaskId)
    assert.equal(replay.deduplicated, true)
    assertReceipt(independent)
    assert.notEqual(independent.dispatchId, original.dispatchId)
    const legacyArgs = { to: 'Worker', prompt: args.prompt, background: 'implicit' }
    const [implicit, implicitDup, another] = await Promise.all([
      call(ctx, legacyArgs), call(ctx, legacyArgs), call(ctx, { ...legacyArgs, background: 'different implicit' })
    ])
    assertReceipt(implicitDup, implicit)
    assert.notEqual(implicit.dispatchId, another.dispatchId)
    assertReceipt(await call(ctx, { ...legacyArgs, deliveryId: implicit.deliveryId }), implicit)
    const rows = test.records(task.id)
    assert.equal(rows.length, 4)
    assert.equal(new Set(rows.map((row) => row.requestKey)).size, 1)
    assert.equal(new Set(rows.map((row) => row.attemptId)).size, 4)
    for (const text of ['PRIVATE-BACKGROUND', 'PRIVATE-ARTIFACT', 'PRIMARY-REASON']) assert(!JSON.stringify(rows).includes(text))
    const clean = identity.normalizeDispatchLedger(JSON.parse(JSON.stringify(test.store.get(task.id).dispatchLedger)))
    assertReceipt(clean.records[0], pending)
    assert.deepEqual(await rpc(ctx, 'tools/list', {}), toolsBefore)
    finish(ctx)
    assert.equal((await test.done(task.id)).status, 'done')
    assert.equal(test.children(task.id).length, 4)
    assert.equal(new Set(test.executions).size, 4)
    assert.equal(test.executions.length, 4)
    for (const child of test.children(task.id)) {
      assert.equal(test.feedback.join('\n').split(`worker-report:${child.id}`).length, 2)
      assert(test.store.get(child.id).delegateDeliveredAt)
    }
    console.log('Concurrent MCP, normalized parameters, stable tooling, distinct and implicit IDs, one report per child')
  } finally {
    blocked.release()
    delete globalThis.__deliveryProbe
    await test.runner.shutdown()
    setDispatchAckWindowForTest(8_000)
  }
}

async function verifyLedgerFailureAndVersion() {
  const test = rig(path.join(tmp, 'disk-failure'))
  try {
    const task = test.create()
    test.runner.enqueue(task)
    const ctx = await test.next()
    const mutate = test.store.mutateDispatchLedger.bind(test.store)
    let block = true
    let writes = 0
    test.store.mutateDispatchLedger = (id, reducer, expected) => mutate(id, (ledger, current) => {
      const next = reducer(ledger, current)
      if (block && next?.records.some((row) => row.deliveryId === fixedId) && !ledger?.records.some((row) => row.deliveryId === fixedId)) {
        writes++
        throw new Error('injected durable write failure')
      }
      return next
    }, expected)
    const failed = await call(ctx, crashCall)
    assert.equal(failed.accepted, false)
    assert.equal(failed.deliveryId, undefined)
    assert.equal(test.children(task.id).length, 0)
    assert.equal(test.records(task.id).length, 0)
    assert(writes >= 2)
    block = false
    const settled = await call(ctx, crashCall)
    assertReceipt(settled)
    test.store.update(task.id, { workVersion: 'next-requirement' })
    assert.equal((await call(ctx, crashCall)).accepted, false)
    const { deliveryId, ...withoutId } = crashCall
    const first = await call(ctx, withoutId)
    test.store.update(task.id, { workVersion: 'another-requirement' })
    const second = await call(ctx, withoutId)
    assert.notEqual(first.payloadFingerprint, second.payloadFingerprint)
    assert.notEqual(first.dispatchId, second.dispatchId)
    assert.equal(test.children(task.id).length, 3)
    let createAttempts = 0
    test.runner.attachTaskCreator({
      createChildTask() {
        createAttempts++
        throw new Error('injected child creation failure')
      }
    })
    const failedArgs = { ...crashCall, deliveryId: 'accepted-then-failed' }
    const buildFailed = await call(ctx, failedArgs)
    assert.equal(buildFailed.accepted, true)
    assert.equal(buildFailed.isError, true)
    assertReceipt(buildFailed)
    const replayedFailure = await call(ctx, failedArgs)
    assertReceipt(replayedFailure, buildFailed)
    assert.equal(replayedFailure.deliveryState, 'build_failed')
    assert.equal(createAttempts, 1)
    assert.equal(test.children(task.id).length, 3)
    finish(ctx)
    assert.equal((await test.done(task.id)).status, 'done')
    console.log('Failed durable write, same-ID retry, version changes in one Run')
  } finally {
    await test.runner.shutdown()
  }
}

async function verifyUnconfirmedAck() {
  const test = rig(path.join(tmp, 'unconfirmed'))
  const gate = latch()
  try {
    setDispatchAckWindowForTest(100)
    const reconcile = test.runner.dispatchRecovery.reconcileOwnershipDispatch.bind(test.runner.dispatchRecovery)
    test.runner.dispatchRecovery.reconcileOwnershipDispatch = async (input) => {
      await gate.promise
      return reconcile(input)
    }
    const task = test.create()
    test.runner.enqueue(task)
    const ctx = await test.next()
    const pending = await call(ctx, crashCall)
    assert.equal(pending.pending, true)
    assert.equal(pending.accepted, false)
    assert.equal(pending.dispatchId, undefined)
    assert.equal(pending.deliveryId, undefined)
    assert.equal(test.records(task.id).length, 0)
    assert.equal(test.children(task.id).length, 0)
    gate.release()
    const committed = await until(() => test.records(task.id).find((record) => record.state === 'linked'))
    assertReceipt(await call(ctx, crashCall), committed)
    finish(ctx)
    assert.equal((await test.done(task.id)).status, 'done')
    assert.equal(test.children(task.id).length, 1)
    console.log('The quick reply before acceptance carries no receipt and makes no acceptance claim')
  } finally {
    gate.release()
    await test.runner.shutdown()
    setDispatchAckWindowForTest(8_000)
  }
}

async function verifyRestart(mode) {
  const dir = fs.mkdtempSync(path.join(tmp, 'crash-'))
  const child = spawnSync(process.execPath, [process.argv[1], '--crash', dir, bundleDir, mode], {
    encoding: 'utf8', timeout: 25_000, windowsHide: true
  })
  assert.equal(child.status, 76, child.stderr || child.stdout || child.error?.message)
  const test = rig(path.join(dir, 'state'))
  try {
    const leader = test.store.list().find((task) => !task.parentTaskId)
    const before = test.records(leader.id)[0]
    assertReceipt(before)
    assert.equal(before.state, 'accepted')
    const oldChild = test.children(leader.id)[0]
    assert.equal(Boolean(oldChild), mode === 'after-child')
    // Preserve the interrupted receipt and emulate reopening the leader after the dead Run is cleared.
    test.store.update(leader.id, { status: 'done', executionOwner: undefined, endedAt: Date.now() })
    const resumed = test.runner.followUp(leader.id, 'Resume the same requirement')
    const ctx = await test.next()
    const replay = await call(ctx, crashCall)
    assertReceipt(replay, before)
    if (oldChild) {
      assert.equal(replay.childTaskId, oldChild.id)
      assert.equal(test.store.get(oldChild.id).delegateOwnerRunId, oldChild.delegateOwnerRunId)
      assert.equal(test.store.get(oldChild.id).delegateSourceRunId, oldChild.delegateSourceRunId)
      // Simulate a settled record being evicted from the span projection.
      test.store.mutateDispatchLedger(leader.id, (ledger) => identity.pruneDispatchLedger(
        identity.recordDispatchLinked(ledger, { dispatchId: before.dispatchId, childTaskId: oldChild.id, linkedAt: Date.now() }),
        { maxRecords: 0 }
      ))
      assert.equal(test.records(leader.id).length, 0)
      assertReceipt(new TaskStore(path.join(dir, 'state')).get(leader.id).dispatchLedger.archivedDeliveries[0], before)
      assertReceipt(await call(ctx, crashCall), before)
    } else {
      assert.equal(replay.deliveryState, 'uncertain')
      assert.equal(replay.accepted, true)
      assert.equal(replay.isError, true)
      assert.equal(replay.childTaskId, undefined)
      assert.equal(test.records(leader.id).length, 1)
    }
    assert.equal((await call(ctx, { ...crashCall, prompt: 'different after crash' })).accepted, false)
    assert.equal(test.children(leader.id).length, oldChild ? 1 : 0)
    finish(ctx)
    assert((await resumed).ok)
    assert.equal((await test.done(leader.id)).status, 'done')
    assert.equal(test.executions.length, 0)
    assert.equal(test.feedback.length, 0)
    console.log(`Process exit ${mode}, restart receipt replay without creating, changing owners or reporting again`)
  } finally {
    await test.runner.shutdown()
  }
}

try {
  await verifyConcurrentDelivery()
  await verifyLedgerFailureAndVersion()
  await verifyUnconfirmedAck()
  await verifyRestart('before-child')
  await verifyRestart('after-child')
  console.log('DISPATCH DELIVERY SMOKE PASSED')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
