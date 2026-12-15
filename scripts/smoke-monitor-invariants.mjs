import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const temp = await mkdtemp(path.join(os.tmpdir(), 'agentdeck-monitor-'))
const entry = path.resolve('src/main/execution/monitor/index.ts')
async function bundle(name, plugins = []) {
  const outfile = path.join(temp, `${name}.mjs`)
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile, plugins, logLevel: 'silent' })
  return import(`${pathToFileURL(outfile).href}?${Date.now()}`)
}
const tests = []
const test = (id, mutants, run) => tests.push({ id, mutants, run })
const setup = (m, extra = {}) => {
  const clock = m.createManualMonitorClock()
  let next = 0
  const manager = new m.MonitorManager({ clock, hostInstanceId: 'host', mode: { default: 'enforce' }, ids: () => `m${++next}`, ...extra })
  return { clock, manager, open: (options = {}) => manager.open({ kind: 'turn', identity: { taskId: 'task', runId: 'run', turnId: 'turn', generation: 1 }, target: { type: 'turn', id: 'target' }, ...options }) }
}
const send = (manager, handle, fields = {}) => manager.port.deliver({ kind: 'progress', identity: { taskId: 'task', runId: 'run', turnId: 'turn', generation: 1 }, monitorId: handle.monitorId, fingerprint: 'one', ...fields })

test('R1-once', ['identity'], (m) => {
  const { manager, open } = setup(m); let count = 0
  const handle = open({ onEnded: () => count++ })
  send(manager, handle, { kind: 'terminal', outcome: 'failed', identity: { taskId: 'old' } }); assert.equal(count, 0)
  send(manager, handle, { kind: 'terminal', outcome: 'succeeded' })
  send(manager, handle, { kind: 'terminal', outcome: 'failed' })
  manager.release(handle.monitorId, 'user-stop'); manager.dispose('disposed')
  assert.equal(count, 1); assert.equal(handle.snapshot().end.targetOutcome, 'succeeded')
})
test('R2-identity', ['identity', 'revision'], (m) => {
  const { manager, open } = setup(m); const handle = open({ ownerToken: 'owner' })
  for (const identity of [{ taskId: 'other' }, { taskId: 'task', runId: 'old' }, { taskId: 'task', turnId: 'old' }, { taskId: 'task', generation: 2 }]) send(manager, handle, { kind: 'terminal', outcome: 'failed', identity })
  send(manager, handle, { kind: 'terminal', outcome: 'failed', ownerToken: 'wrong' })
  send(manager, handle, { kind: 'terminal', outcome: 'failed', target: { type: 'turn', id: 'other' } })
  assert.equal(handle.snapshot().lifecycle, 'open')
  send(manager, handle, { kind: 'terminal', outcome: 'succeeded', ownerToken: 'owner' })
  assert.equal(handle.snapshot().end.targetOutcome, 'succeeded')
  const manual = m.createManualMonitorClock(); const callbacks = []; let offset = 0
  const clock = { monotonicNow: () => manual.monotonicNow() + offset, wallNow: () => manual.wallNow(), schedule: (delay, callback) => { callbacks.push(callback); return manual.schedule(delay, callback) } }
  const isolated = setup(m, { clock }); isolated.open({ budgets: { totalMs: 20 } }); const stale = callbacks[0]
  const successor = isolated.open({ target: { type: 'turn', id: 'successor' }, budgets: { totalMs: 10 } })
  offset = 100; stale(); assert.equal(successor.snapshot().lifecycle, 'open')
})
test('R3-total-cap', ['heartbeat'], (m) => {
  const { manager, clock, open } = setup(m); const handle = open({ budgets: { totalMs: 20, unknownMs: 15 } })
  clock.advance(10); send(manager, handle); clock.advance(9); assert.equal(handle.snapshot().lifecycle, 'open')
  send(manager, handle, { kind: 'heartbeat' }); assert.equal(handle.snapshot().lastProgressAt, 10)
  clock.advance(1); assert.equal(handle.snapshot().end.reasonCode, 'total-cap')
})
test('R4-fingerprint', [], (m) => {
  const { manager, clock, open } = setup(m); const handle = open()
  clock.advance(3); send(manager, handle); clock.advance(2); send(manager, handle)
  assert.equal(handle.snapshot().lastProgressAt, 3); assert.equal(handle.snapshot().signalsIgnored, 1)
  send(manager, handle, { fingerprint: 'two' }); assert.equal(handle.snapshot().lastProgressAt, 5)
  send(manager, handle, { kind: 'evidence', evidence: 'tool-phase', detail: 'call:started' }); clock.advance(2)
  send(manager, handle, { kind: 'evidence', evidence: 'tool-phase', detail: 'call:started' }); assert.equal(handle.snapshot().lastEvidenceAt, 5); assert.equal(handle.snapshot().signalsIgnored, 2)
})
test('R5-no-self-evidence', ['heartbeat'], (m) => {
  const { manager, clock, open } = setup(m); const handle = open({ budgets: { unknownMs: 10 } })
  clock.advance(5); send(manager, handle, { kind: 'heartbeat' }); send(manager, handle, { kind: 'transport' }); send(manager, handle, { kind: 'lease' })
  assert.equal(handle.snapshot().lastEvidenceAt, undefined); assert.equal(handle.snapshot().lastProgressAt, undefined)
  clock.advance(5); assert.equal(handle.snapshot().end.reasonCode, 'unknown-budget')
})
test('R6-unknown-outcome', ['unknown-dead', 'idle-success'], (m) => {
  const { manager, clock, open } = setup(m); const handle = open({ budgets: { unknownMs: 5 } })
  assert.equal(handle.snapshot().liveness, 'unknown'); clock.advance(5)
  assert.equal(handle.snapshot().end.exit, 'idle-expired'); assert.equal(handle.snapshot().end.liveness, 'unknown'); assert.equal(handle.snapshot().end.targetOutcome, 'unknown'); assert.equal(manager.markDelivered(handle.monitorId), false)
})
test('R7-delivery', ['delivery-running', 'idle-success'], (m) => {
  const { manager, open } = setup(m); const handle = open()
  assert.equal(manager.markDelivered(handle.monitorId), false)
  manager.settleTarget(handle.monitorId, 'running'); assert.equal(manager.markDelivered(handle.monitorId), false)
  manager.settleTarget(handle.monitorId, 'failed'); assert.equal(manager.markDelivered(handle.monitorId), true); assert.equal(manager.markDelivered(handle.monitorId), false)
  const bare = new m.Monitor({ monitorId: 'bare', kind: 'turn', hostInstanceId: 'host', identity: { taskId: 'bare' }, target: { type: 'turn', id: 'bare' }, startedAt: 0, authority: 'owner', budgets: {} })
  bare.state.targetOutcome = 'running'; bare.end({ exit: 'released', reasonCode: 'disposed', endedBy: 'caller', evidenceKind: 'none' }, { monotonic: 0, wall: 0 })
  assert.equal(bare.markDelivered(0), false)
  const expired = setup(m); const waiting = expired.open({ budgets: { unknownMs: 1 } }); expired.clock.advance(1)
  assert.equal(expired.manager.markDelivered(waiting.monitorId), false)
})
test('R8-late', [], (m) => {
  const { manager, clock, open } = setup(m); const handle = open({ budgets: { totalMs: 5 } })
  clock.advance(5); assert.equal(manager.takeLateDelivery(handle.monitorId), undefined)
  manager.settleTarget(handle.monitorId, 'succeeded'); assert.equal(manager.takeLateDelivery(handle.monitorId), 'succeeded'); assert.equal(manager.takeLateDelivery(handle.monitorId), undefined)
  assert.equal(manager.markDelivered(handle.monitorId), true)
})
test('R9-observer', [], (m) => {
  const { manager, clock, open } = setup(m); let calls = 0
  const handle = open({ authority: 'observer', budgets: { totalMs: 5 }, onEnded: () => calls++, onHeartbeat: () => calls++ })
  clock.advance(5); assert.equal(calls, 0); assert.equal(handle.snapshot().end.exit, 'capped'); assert(manager.drainTrace().some((item) => item.type === 'would-end'))
})
test('R10-dispose', [], (m) => {
  const { manager, clock, open } = setup(m); let calls = 0
  const first = open({ budgets: { totalMs: 5 }, onEnded: () => calls++ }); const second = open({ target: { type: 'turn', id: 'second' }, budgets: { totalMs: 10 }, onEnded: () => calls++ })
  assert.equal(clock.pending(), 1); manager.dispose('shutdown'); manager.dispose('disposed'); clock.advance(20)
  assert.equal(calls, 2); assert.equal(clock.pending(), 0); assert.equal(first.snapshot().end.reasonCode, 'shutdown'); assert.equal(second.snapshot().end.exit, 'released')
})
test('R11-priority', [], (m) => {
  const { clock, open } = setup(m); const handle = open({ budgets: { totalMs: 5, unknownMs: 5 }, read: () => ({ terminal: true, outcome: 'succeeded', callerActive: false }) })
  clock.advance(5); assert.equal(handle.snapshot().end.exit, 'inactive')
  const next = setup(m); const terminal = next.open({ budgets: { totalMs: 5 }, read: () => ({ terminal: true, outcome: 'succeeded' }) })
  next.clock.advance(5); assert.equal(terminal.snapshot().end.exit, 'settled')
  const signalCase = setup(m); const signalHandle = signalCase.open({ read: () => ({ callerActive: false }) })
  send(signalCase.manager, signalHandle, { kind: 'terminal', outcome: 'succeeded' }); assert.equal(signalHandle.snapshot().end.exit, 'inactive')
  const wakeCase = setup(m); const wakeHandle = wakeCase.open({ read: () => ({ terminal: true, outcome: 'succeeded' }) })
  send(wakeCase.manager, wakeHandle, { kind: 'control', control: 'wake' }); assert.equal(wakeHandle.snapshot().end.exit, 'settled')
})
test('scheduler-one-and-revision', ['revision'], (m) => {
  const real = m.createManualMonitorClock(); const callbacks = []; let offset = 0
  const clock = { monotonicNow: () => real.monotonicNow() + offset, wallNow: () => real.wallNow(), schedule: (delay, callback) => { callbacks.push(callback); return real.schedule(delay, callback) } }
  const { manager, open } = setup(m, { clock }); let count = 0
  const first = open({ budgets: { totalMs: 20 }, onEnded: () => count++ }); const old = callbacks[0]
  const second = open({ target: { type: 'turn', id: 'second' }, budgets: { totalMs: 10 }, onEnded: () => count++ }); assert.equal(real.pending(), 1); assert(first.snapshot().revision >= 2)
  const scheduled = real.scheduleCount; offset = 100; old(); offset = 0; assert.equal(real.scheduleCount, scheduled); assert.equal(count, 0); assert.equal(real.pending(), 1); assert.equal(second.snapshot().lifecycle, 'open')
  real.advance(10); assert.equal(second.snapshot().end.exit, 'capped'); assert.equal(first.snapshot().lifecycle, 'open'); assert.equal(real.pending(), 1)
  real.advance(10); assert.equal(count, 2); assert.equal(real.pending(), 0); manager.dispose('disposed')
})
test('shadow-lazy-verdict', [], (m) => {
  const { manager, clock } = setup(m, { mode: { default: 'shadow' } }); let ended = 0
  manager.open({ kind: 'turn', identity: { taskId: 'other' }, target: { type: 'turn', id: 'other' }, budgets: { totalMs: 1, heartbeatMs: 1 }, onEnded: () => ended++, onHeartbeat: () => ended++ })
  const identity = { taskId: 'lazy' }; const target = { type: 'turn', id: 'lazy' }
  manager.port.deliver({ kind: 'control', control: 'armed', identity, target }); assert.equal(manager.list().length, 2)
  manager.port.deliver({ kind: 'control', control: 'armed', identity: { taskId: 'directed' }, monitorId: 'directed-monitor' })
  assert.equal(manager.get('directed-monitor').authority, 'observer')
  manager.port.deliver({ kind: 'verdict', identity, target, verdict: { exit: 'idle-expired', reasonCode: 'idle-budget' } })
  assert.equal(manager.findByIdentity(identity)[0].end.exit, 'idle-expired'); clock.advance(100)
  assert.equal(clock.scheduleCount, 0); assert.equal(ended, 0); assert.equal(manager.isIdle(), true)
})
test('fault-isolation', [], (m) => {
  const run = (broken) => {
    const business = []; let errors = 0
    const { manager, open } = setup(m, { mode: { default: 'shadow' }, ringCapacity: broken ? 1 : 20, traceSink: { write() { if (broken) throw Error('sink') } }, onError: () => errors++ })
    const handle = open({ onEnded: () => business.push('ended'), onHeartbeat: () => business.push('heartbeat') })
    business.push('before'); assert.doesNotThrow(() => { send(manager, handle); send(manager, handle); send(manager, handle) }); business.push('after')
    if (broken) { assert(errors > 0); assert(handle.snapshot().traceDropped > 0) }
    return business
  }
  assert.deepEqual(run(true), run(false))
})
test('waitsOn-no-liveness', [], (m) => {
  const { manager, open } = setup(m); const child = open(); const parent = open({ target: { type: 'turn', id: 'parent' }, waitsOn: child.monitorId })
  send(manager, child, { kind: 'evidence', evidence: 'attributed-message' }); assert.equal(child.snapshot().liveness, 'alive')
  assert.equal(parent.snapshot().liveness, 'unknown'); assert.equal(manager.listWaitingOn(child.monitorId)[0].monitorId, parent.monitorId)
})
test('dispatch-ack-cap-does-not-cancel', [], (m) => {
  const { clock, open } = setup(m); let resolved = false
  const pending = Promise.resolve().then(() => { resolved = true })
  const handle = open({ kind: 'dispatch-ack', target: { type: 'dispatch-ack', id: 'dispatch' }, budgets: { totalMs: 5 } })
  clock.advance(5); assert.equal(handle.snapshot().end.exit, 'capped'); assert.equal(resolved, false)
  return pending.then(() => assert.equal(resolved, true))
})
test('pause-freezes', [], (m) => {
  const { manager, clock, open } = setup(m); const handle = open({ budgets: { totalMs: 10 } })
  clock.advance(3); manager.pause(handle.monitorId); clock.advance(100); assert.equal(handle.snapshot().lifecycle, 'paused')
  manager.resume(handle.monitorId); clock.advance(6); assert.equal(handle.snapshot().lifecycle, 'open'); clock.advance(1); assert.equal(handle.snapshot().end.exit, 'capped')
})
test('off-snapshots-and-authority', [], (m) => {
  const off = setup(m, { mode: { default: 'off' } })
  assert.equal(off.open(), undefined); off.manager.port.deliver({ kind: 'heartbeat', identity: { taskId: 'ignored' } })
  assert.equal(off.clock.scheduleCount, 0); assert.deepEqual(off.manager.list(), []); assert.deepEqual(off.manager.drainTrace(), [])
  const active = setup(m); const handle = active.open()
  assert.throws(() => active.open(), /owner/)
  const snap = handle.snapshot(); assert(Object.isFrozen(snap)); assert(Object.isFrozen(snap.identity)); assert(Object.isFrozen(snap.target)); assert(Object.isFrozen(snap.budgets))
  const tap = m.createMonitorTap({ deliver() { throw Error('port') } })
  assert.doesNotThrow(() => tap.signal({ kind: 'heartbeat', identity: { taskId: 'task' } }))
  assert.equal(m.createMonitorTap(), m.createMonitorTap())
})
test('shadow-promise-isolation', [], async (m) => {
  const { manager, open } = setup(m, { mode: { default: 'shadow' } }); let called = false
  const handle = open(); handle.ended.then(() => { called = true }); manager.release(handle.monitorId, 'disposed')
  await Promise.resolve(); assert.equal(called, false)
})
test('mode-switch-isolation', [], (m) => {
  const { manager, clock, open } = setup(m); let calls = 0
  const handle = open({ budgets: { totalMs: 5 }, onEnded: () => calls++ })
  assert.equal(clock.pending(), 1); manager.setMode({ default: 'shadow' }); assert.equal(clock.pending(), 0)
  clock.advance(10); manager.release(handle.monitorId, 'disposed'); assert.equal(calls, 0)
  manager.setMode({ default: 'off' }); assert.equal(clock.pending(), 0)
})
test('background-evidence-and-strategies', [], (m) => {
  const { manager, clock, open } = setup(m)
  const background = open({ kind: 'background-task', target: { type: 'background-task', id: 'background' }, budgets: { evidenceTtlMs: 20 } })
  send(manager, background, { kind: 'evidence', evidence: 'target-status', fingerprint: 'running' })
  clock.advance(5); send(manager, background, { kind: 'evidence', evidence: 'target-status', fingerprint: 'running' })
  assert.equal(background.snapshot().lastEvidenceAt, 0)
  send(manager, background, { kind: 'transport', evidence: 'transport' }); assert.equal(background.snapshot().lastEvidenceAt, 0)
  clock.advance(1); send(manager, background, { kind: 'evidence', evidence: 'target-query' }); assert.equal(background.snapshot().lastEvidenceAt, 6)
  clock.advance(20); assert.equal(background.snapshot().liveness, 'unknown')
  const tool = open({ kind: 'tool-call', target: { type: 'tool-call', id: 'call' } })
  send(manager, tool, { kind: 'evidence', evidence: 'tool-phase', detail: 'other:started' }); assert.equal(tool.snapshot().lastEvidenceAt, undefined)
  send(manager, tool, { kind: 'evidence', evidence: 'tool-phase', detail: 'call:started' }); assert.equal(tool.snapshot().liveness, 'alive')
  send(manager, tool, { kind: 'evidence', evidence: 'tool-phase', detail: 'call:result' }); assert.equal(tool.snapshot().end.targetOutcome, 'succeeded')
})

try {
  const clean = await bundle('clean')
  for (const item of tests) { await item.run(clean); console.log(`PASS ${item.id}`) }
  const kernelFile = path.join(temp, 'kernel.cjs')
  await build({ entryPoints: [path.resolve('src/main/execution/execution-kernel.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: kernelFile, logLevel: 'silent' })
  const kernelModule = await import(pathToFileURL(kernelFile).href)
  const runKernel = async (throws) => {
    const clock = clean.createManualMonitorClock(); const signals = []; const business = []
    const previous = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now }
    globalThis.setTimeout = (callback, delay) => clock.schedule(delay, callback)
    globalThis.clearTimeout = (handle) => handle?.cancel()
    Date.now = () => clock.wallNow()
    let sweep, timer
    try {
      const kernel = new kernelModule.default.ExecutionKernel({ turnBudgetMs: () => 5, status: () => 'running', toolGraceEnabled: () => true, monitorSignal(signal) { signals.push(signal); if (throws) throw Error('observer') } })
      sweep = kernel.idleSentinel('sweep', (budget) => business.push(['sweep', budget]))
      kernel.observeWatchdogTool('sweep', { phase: 'started', toolId: 'tool' })
      kernel.sweepTaskExecutionState('sweep', { watchdog: 'expire' })
      timer = kernel.idleSentinel('timer', (budget) => business.push(['timer', budget])); clock.advance(5)
      assert.equal(clock.pending(), 0)
    } finally { globalThis.setTimeout = previous.setTimeout; globalThis.clearTimeout = previous.clearTimeout; Date.now = previous.now }
    const results = await Promise.all([sweep.timeout, timer.timeout])
    assert(signals.some((signal) => signal.control === 'armed' && signal.detail.includes('budgetMs=5')))
    assert(signals.some((signal) => signal.kind === 'transport' && signal.evidence === 'transport'))
    assert(signals.some((signal) => signal.evidence === 'tool-phase' && signal.detail === 'tool:started'))
    assert.deepEqual(signals.filter((signal) => signal.kind === 'verdict').map((signal) => signal.detail), ['sweep', 'timer'])
    return { business, results }
  }
  assert.deepEqual(await runKernel(true), await runKernel(false))
  console.log('PASS watchdog-observer-isolation')
  const mutants = [
    { id: 'identity', file: 'monitor-manager.ts', find: `if (!matches(state.identity, signal.identity) || (signal.monitorId !== undefined && signal.monitorId !== state.monitorId) || (state.ownerToken !== undefined && signal.ownerToken !== undefined && state.ownerToken !== signal.ownerToken))`, replacement: 'if (false)' },
    { id: 'unknown-dead', file: 'monitor.ts', find: `lifecycle: 'open', liveness: 'unknown', progress: 'quiet'`, replacement: `lifecycle: 'open', liveness: 'dead', progress: 'quiet'` },
    { id: 'idle-success', file: 'monitor.ts', find: `partial.exit === 'capped' || partial.exit === 'idle-expired' ? (state.targetOutcome === 'running' ? 'running' : 'unknown')`, replacement: `partial.exit === 'capped' || partial.exit === 'idle-expired' ? 'succeeded'` },
    { id: 'heartbeat', file: 'monitor-manager.ts', find: `if (signal.kind === 'heartbeat') state.heartbeatCount++`, replacement: `if (signal.kind === 'heartbeat') { state.heartbeatCount++; state.lastProgressAt = now; state.lastEvidenceAt = now }` },
    { id: 'delivery-running', file: 'monitor.ts', find: '(!isTerminalOutcome(state.end?.targetOutcome) && !isTerminalOutcome(state.lateTargetOutcome))', replacement: `(!isTerminalOutcome(state.end?.targetOutcome) && state.end?.targetOutcome !== 'running' && !isTerminalOutcome(state.lateTargetOutcome))` },
    { id: 'revision', file: 'monitor-manager.ts', find: 'if (revision !== this.revision) return', replacement: 'void revision' }
  ]
  for (const mutant of mutants) {
    const plugin = { name: `mutate-${mutant.id}`, setup(builder) {
      builder.onLoad({ filter: /monitor.*[.]ts$/ }, async (args) => {
        if (path.basename(args.path) !== mutant.file) return undefined
        const source = await readFile(args.path, 'utf8')
        const parts = source.split(mutant.find)
        if (parts.length !== 2) throw Error(`\u53d8\u5f02\u8fc7\u671f: ${mutant.id} (${parts.length - 1} matches)`)
        return { contents: parts.join(mutant.replacement), loader: 'ts' }
      })
    } }
    const module = await bundle(`mutant-${mutant.id}`, [plugin])
    const failed = []
    for (const item of tests.filter((candidate) => candidate.mutants.includes(mutant.id))) {
      try { await item.run(module) } catch { failed.push(item.id) }
    }
    assert(failed.length > 0, `${mutant.id}: no invariant went red`)
    console.log(`MUTATION ${mutant.id} -> ${failed.join(', ')}`)
  }
  console.log('deferred: usage-before-close \u2192 M6 turn-events\uff1bdispatch-ack cancel \u2192 M2\uff1bslot-restore \u2192 M2 child-wait')
} finally {
  await rm(temp, { recursive: true, force: true })
}
