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
  // enforce 下裁决权必须显式给出（缺省即拒绝），这里统一显式声明为 owner
  return { clock, manager, open: (options = {}) => manager.open({ kind: 'turn', identity: { taskId: 'task', runId: 'run', turnId: 'turn', generation: 1 }, target: { type: 'turn', id: 'target' }, authority: 'owner', ...options }) }
}
const RUN = { taskId: 'task', runId: 'run', turnId: 'turn', generation: 1 }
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
  const handle = open({ authority: 'observer', budgets: { totalMs: 5, heartbeatMs: 2 }, onEnded: () => calls++, onHeartbeat: () => calls++ })
  clock.advance(10)
  // 没有运行归属的宿主只能观察：管理器裁决不结束观察记录、不回调，只留一条「本该裁决」的预测
  assert.equal(calls, 0); assert.equal(handle.snapshot().lifecycle, 'open'); assert.equal(handle.snapshot().end, undefined)
  const trace = manager.drainTrace(); assert.equal(trace.filter((item) => item.type === 'would-end').length, 1); assert.equal(trace.filter((item) => item.type === 'ended').length, 0)
  // 目标真的到终态时观察记录照常结束，但仍不回调
  manager.settleTarget(handle.monitorId, 'succeeded'); assert.equal(handle.snapshot().end.exit, 'settled'); assert.equal(calls, 0)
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
  // 失败即报警的回调装在下面真正会结束的那条记录上
  const explicit = manager.open({ kind: 'turn', identity: { taskId: 'other' }, target: { type: 'turn', id: 'other' }, authority: 'owner', budgets: { totalMs: 1, heartbeatMs: 1 }, onEnded: () => ended++, onHeartbeat: () => ended++ })
  const identity = { taskId: 'lazy' }; const target = { type: 'turn', id: 'lazy', attempt: 1 }
  manager.port.deliver({ kind: 'control', control: 'armed', identity, target }); assert.equal(manager.list().length, 2)
  // 没有区分键（只有 taskId）的信号定位不到任何记录，也不能凭空建观察记录
  const keyless = { identity: { taskId: 'keyless' }, target: { type: 'turn', id: 'keyless' } }
  manager.port.deliver({ kind: 'control', control: 'armed', ...keyless }); manager.port.deliver({ kind: 'verdict', verdict: { exit: 'idle-expired', reasonCode: 'idle-budget' }, ...keyless })
  assert.equal(manager.list().length, 2)
  manager.port.deliver({ kind: 'control', control: 'armed', identity: { taskId: 'directed' }, monitorId: 'directed-monitor' })
  assert.equal(manager.get('directed-monitor').authority, 'observer')
  // verdict 信号结束观察记录，来源说明（sweep = 被取消 / 立即发送借道，不是真超时）留在结束记录上，不必回查 trace
  manager.port.deliver({ kind: 'verdict', identity, target, verdict: { exit: 'idle-expired', reasonCode: 'idle-budget', detail: 'sweep' } })
  const lazy = manager.findByIdentity(identity)[0]; assert.equal(lazy.end.exit, 'idle-expired'); assert.equal(lazy.end.detail, 'sweep')
  manager.port.deliver({ kind: 'verdict', monitorId: explicit.monitorId, identity: { taskId: 'other' }, verdict: { exit: 'idle-expired', reasonCode: 'idle-budget', detail: 'timer' } })
  assert.equal(explicit.snapshot().end.exit, 'idle-expired'); assert.equal(explicit.snapshot().end.detail, 'timer')
  clock.advance(100)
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
// ---- 独立复核（审码判官）指出缺口后补的断言 ----
test('identity-attribution', ['attribution'], (m) => {
  const { manager, open } = setup(m)
  const first = open({ target: { type: 'turn', id: 'target', attempt: 1 } }); manager.release(first.monitorId, 'superseded')
  const second = open({ target: { type: 'turn', id: 'target', attempt: 2 } })
  // 只带运行身份、不带 attempt 的旧终态：定位不到任何记录（宁可丢弃，也不猜它属于哪一次武装）
  manager.port.deliver({ kind: 'terminal', outcome: 'succeeded', identity: RUN, target: { type: 'turn', id: 'target' } })
  assert.equal(second.snapshot().lifecycle, 'open'); assert.equal(first.snapshot().lateTargetOutcome, undefined)
  // 带旧 attempt 的终态只落到旧记录，成为迟到结果，不碰新记录
  manager.port.deliver({ kind: 'terminal', outcome: 'succeeded', identity: RUN, target: { type: 'turn', id: 'target', attempt: 1 } })
  assert.equal(second.snapshot().lifecycle, 'open'); assert.equal(first.snapshot().end.exit, 'released'); assert.equal(first.snapshot().lateTargetOutcome, 'succeeded')
  // 目标终态只属于一个目标：按身份结算必须给出目标键，不会写给同一运行的其他监测
  const child = open({ kind: 'child-task', target: { type: 'child-task', id: 'child' } }); const turn = open({ target: { type: 'turn', id: 'another' } })
  manager.settleTarget({ identity: RUN, target: { type: 'child-task', id: 'child' } }, 'succeeded')
  assert.equal(child.snapshot().end.targetOutcome, 'succeeded'); assert.equal(turn.snapshot().lifecycle, 'open')
  // 按身份释放同理：只有 taskId 释放不了任何记录
  manager.release({ taskId: 'task' }, 'user-stop'); assert.equal(turn.snapshot().lifecycle, 'open')
  manager.release(RUN, 'user-stop'); assert.equal(turn.snapshot().end.reasonCode, 'user-stop')
})
test('owner-uniqueness-fail-closed', [], (m) => {
  const { manager, open } = setup(m)
  open({ identity: { taskId: 'task', generation: 1 }, target: { type: 'turn', id: 'target', attempt: 1 } })
  // 缺字段的记录不能靠省略字段成为同一目标的第二个裁决者：缺 generation、缺 attempt 都算「可能是同一目标」
  assert.throws(() => open({ identity: { taskId: 'task' }, target: { type: 'turn', id: 'target', attempt: 1 } }), /owner/)
  assert.throws(() => open({ identity: { taskId: 'task', generation: 1 }, target: { type: 'turn', id: 'target' } }), /owner/)
  assert.throws(() => open({ identity: { taskId: 'task' }, target: { type: 'turn', id: 'target', attempt: undefined } }), /owner/)
  // 两边都给出 attempt 且不同，才是不同目标
  assert.equal(open({ identity: { taskId: 'task' }, target: { type: 'turn', id: 'target', attempt: 2 } }).snapshot().lifecycle, 'open')
  // 监测种类与目标类型必须一致；enforce 下裁决权必须显式给出
  assert.throws(() => manager.open({ kind: 'turn', identity: { taskId: 'task' }, target: { type: 'child-task', id: 'x' }, authority: 'owner' }), /does not match kind/)
  assert.throws(() => manager.open({ kind: 'turn', identity: { taskId: 'task' }, target: { type: 'turn', id: 'y' } }), /explicit/)
  // 切到 enforce 时同样检查：两个可能是同一目标的 owner 不能同时存在
  const switched = setup(m, { mode: { default: 'shadow' } })
  switched.open({ identity: { taskId: 'task', generation: 1 }, target: { type: 'turn', id: 'target' } }); switched.open({ identity: { taskId: 'task' }, target: { type: 'turn', id: 'target' } })
  assert.throws(() => switched.manager.setMode({ default: 'enforce' }), /owner/)
})
test('budget-consistency-no-spin', [], (m) => {
  // 策略排出的截止到了却没有任何状态会变：求值与调度必须用同一份有效预算，且不得零延迟空转
  const { manager, clock, open } = setup(m)
  const handle = open({ strategy: { ...m.turnStrategy, budgets: () => ({ quietMs: 1 }) } }); send(manager, handle)
  clock.advance(50); assert.equal(handle.snapshot().lifecycle, 'open'); assert.equal(handle.snapshot().progress, 'quiet'); assert.equal(clock.pending(), 0)
  // 非有限预算按未配置处理，不会排进调度器
  const soft = setup(m); const invalid = soft.open({ budgets: { unknownMs: NaN, totalMs: Infinity, idleMs: -1 } }); soft.clock.advance(100)
  assert.equal(invalid.snapshot().lifecycle, 'open'); assert.equal(soft.clock.pending(), 0); assert.deepEqual(invalid.snapshot().budgets, { idleMs: 0 })
})
test('schedule-fault-keeps-end', [], (m) => {
  // 调度异常不能吞掉已提交的结束，也不能传回业务调用栈
  const manual = m.createManualMonitorClock(); let broken = false; let errors = 0
  const clock = { monotonicNow: () => manual.monotonicNow(), wallNow: () => manual.wallNow(), schedule: (delay, callback) => { if (broken) throw Error('clock'); return manual.schedule(delay, callback) } }
  const { manager, open } = setup(m, { clock, onError: () => errors++ }); let calls = 0; let resolved = false
  const other = open({ target: { type: 'turn', id: 'other' }, budgets: { totalMs: 30 } })
  const handle = open({ budgets: { totalMs: 20 }, onEnded: () => calls++ }); handle.ended.then(() => { resolved = true })
  broken = true
  // 结束之后的重排会去碰会抛错的时钟：结束事实与回调已先交付，异常只进 onError，不传回调用栈，也不影响另一条记录
  assert.doesNotThrow(() => manager.release(handle.monitorId, 'user-stop'))
  assert.equal(calls, 1); assert.equal(handle.snapshot().end.reasonCode, 'user-stop'); assert.equal(errors, 1); assert.equal(other.snapshot().lifecycle, 'open')
  assert.doesNotThrow(() => manager.release(other.monitorId, 'disposed')); assert.equal(other.snapshot().end.reasonCode, 'disposed')
  return handle.ended.then(() => assert.equal(resolved, true))
})
test('evidence-gate', ['evidence-gate'], (m) => {
  // R5/I05 是内核硬约束：策略把心跳解释成进展、或进展信号带着非证据的种类，一律不算
  const { manager, open } = setup(m)
  const selfRenewing = { ...m.turnStrategy, interpret: (signal, snapshot) => signal.kind === 'heartbeat' ? { progress: { fingerprint: `beat:${snapshot.heartbeatCount}` }, evidence: 'tool-phase' } : m.turnStrategy.interpret(signal, snapshot) }
  const custom = open({ strategy: selfRenewing, budgets: { unknownMs: 50 } })
  send(manager, custom, { kind: 'heartbeat' }); send(manager, custom, { kind: 'transport', evidence: 'tool-phase' })
  assert.equal(custom.snapshot().lastProgressAt, undefined); assert.equal(custom.snapshot().lastEvidenceAt, undefined); assert.equal(custom.snapshot().liveness, 'unknown')
  const builtIn = open({ target: { type: 'turn', id: 'flagged' } })
  send(manager, builtIn, { kind: 'progress', evidence: 'platform-heartbeat', fingerprint: 'self' })
  assert.equal(builtIn.snapshot().lastProgressAt, undefined); assert.equal(builtIn.snapshot().signalsIgnored, 1)
  // 只计数信号的租约时间戳照常保留
  const lease = open({ kind: 'child-task', target: { type: 'child-task', id: 'child' }, budgets: { totalMs: 100 } })
  send(manager, lease, { kind: 'lease', evidence: 'lease' }); assert.equal(lease.snapshot().lastLeaseAt, 0); assert.equal(lease.snapshot().lastEvidenceAt, undefined)
})
test('real-terminal-over-sample', ['dead-blocks-success', 'lost-reason'], (m) => {
  // 采样得到的 dead 是推断：随后的真实终态照常写入并结束，不会拖到上限
  const { manager, open } = setup(m)
  const child = open({ kind: 'child-task', target: { type: 'child-task', id: 'child' }, read: () => ({ ownerState: 'dead' }), budgets: { idleMs: 100 } })
  assert.equal(child.snapshot().liveness, 'dead')
  manager.settleTarget(child.monitorId, 'succeeded'); assert.equal(child.snapshot().end.exit, 'settled'); assert.equal(child.snapshot().end.targetOutcome, 'succeeded')
  // lost 的定性：查无此单 → target-lost；确认死亡且无结果 → target-dead
  const missing = open({ kind: 'child-task', target: { type: 'child-task', id: 'missing' } }); manager.settleTarget(missing.monitorId, 'lost'); assert.equal(missing.snapshot().end.reasonCode, 'target-lost')
  const dead = open({ kind: 'child-task', target: { type: 'child-task', id: 'dead' }, read: () => ({ ownerState: 'dead' }), budgets: { idleMs: 100 } })
  manager.settleTarget(dead.monitorId, 'lost'); assert.equal(dead.snapshot().end.reasonCode, 'target-dead')
})
test('same-instant-priority', ['idle-success'], (m) => {
  // 同一虚拟毫秒的排列：真实终态 → 截止；截止 → 真实终态；唤醒 → 截止；截止 → 唤醒；取消 → 旧终态 → 新记录
  const terminalFirst = setup(m); const a = terminalFirst.open({ budgets: { totalMs: 5 } })
  terminalFirst.manager.settleTarget(a.monitorId, 'succeeded'); terminalFirst.clock.advance(5)
  assert.equal(a.snapshot().end.exit, 'settled'); assert.equal(terminalFirst.manager.markDelivered(a.monitorId), true)
  const capFirst = setup(m); const b = capFirst.open({ budgets: { totalMs: 5 } })
  capFirst.clock.advance(5); assert.equal(capFirst.manager.markDelivered(b.monitorId), false)
  capFirst.manager.settleTarget(b.monitorId, 'succeeded')
  assert.equal(b.snapshot().end.exit, 'capped'); assert.equal(b.snapshot().end.targetOutcome, 'unknown'); assert.equal(b.snapshot().lateTargetOutcome, 'succeeded')
  const wakeFirst = setup(m); const c = wakeFirst.open({ budgets: { totalMs: 5 } })
  send(wakeFirst.manager, c, { kind: 'control', control: 'wake' }); wakeFirst.clock.advance(5)
  assert.equal(c.snapshot().end.exit, 'woken'); assert.equal(c.snapshot().end.reasonCode, 'wake-condition')
  const capBeforeWake = setup(m); const d = capBeforeWake.open({ budgets: { totalMs: 5 } })
  capBeforeWake.clock.advance(5); send(capBeforeWake.manager, d, { kind: 'control', control: 'wake' })
  assert.equal(d.snapshot().end.exit, 'capped')
  const rearm = setup(m); const old = rearm.open({ target: { type: 'turn', id: 'target', attempt: 1 } }); rearm.manager.release(old.monitorId, 'user-stop')
  const fresh = rearm.open({ target: { type: 'turn', id: 'target', attempt: 2 } })
  rearm.manager.port.deliver({ kind: 'terminal', outcome: 'failed', identity: RUN, target: { type: 'turn', id: 'target', attempt: 1 } })
  assert.equal(fresh.snapshot().lifecycle, 'open'); assert.equal(old.snapshot().end.reasonCode, 'user-stop'); assert.equal(old.snapshot().lateTargetOutcome, 'failed')
})
test('observer-predictions-complete', ['observer-predictions'], (m) => {
  // 观察记录不被裁决结束，但每个到期的裁决都要留下预测：不被先到的一个遮住，totalMs: 0 也不能一次都不求值
  const { manager, clock, open } = setup(m); let calls = 0
  const handle = open({ authority: 'observer', budgets: { totalMs: 5, unknownMs: 10 }, onEnded: () => calls++, onHeartbeat: () => calls++ })
  const immediate = open({ authority: 'observer', target: { type: 'turn', id: 'zero' }, budgets: { totalMs: 0 } })
  const predictions = (id) => manager.drainTrace().filter((item) => item.monitorId === id && item.type === 'would-end').map((item) => item.detail).sort()
  assert.deepEqual(predictions(immediate.monitorId), ['total-cap'])
  clock.advance(10)
  assert.equal(handle.snapshot().lifecycle, 'open'); assert.equal(handle.snapshot().end, undefined); assert.equal(calls, 0)
  assert.deepEqual(predictions(handle.monitorId), ['total-cap', 'unknown-budget'])
})
test('dispose-reentrancy', ['dispose-single-phase'], (m) => {
  // 关机时前一条结束回调里去结算别的记录、或把模式降级，改不掉其余记录的 released 出口，回调仍各一次
  const { manager, open } = setup(m); const exits = []; let second
  open({ target: { type: 'turn', id: 'first' }, budgets: { totalMs: 50 }, onEnded: () => { exits.push('first'); manager.settleTarget(second.monitorId, 'succeeded'); manager.setMode({ default: 'shadow' }) } })
  second = open({ target: { type: 'turn', id: 'second' }, budgets: { totalMs: 50 }, onEnded: (end) => exits.push(`second:${end.exit}`) })
  manager.dispose('shutdown')
  assert.deepEqual(exits, ['first', 'second:released']); assert.equal(second.snapshot().end.reasonCode, 'shutdown')
  // TraceSink 落 ended 时同步降级：不沿用旧的裁决权判断，业务回调不再投递
  let downgraded = 0; let downgrader
  const sink = { write(entry) { if (entry.type === 'ended') downgrader.setMode({ default: 'shadow' }) } }
  const pair = setup(m, { traceSink: sink }); downgrader = pair.manager
  const handle = pair.open({ budgets: { totalMs: 5 }, onEnded: () => downgraded++ }); pair.clock.advance(5)
  assert.equal(handle.snapshot().end.exit, 'capped'); assert.equal(downgraded, 0)
})
test('owner-changed-and-entry-check', ['entry-check'], (m) => {
  // 归属换手：监测随调用方失活而结束（没有归属的宿主只能观察，不能裁决）
  const { manager, open } = setup(m); const handle = open()
  send(manager, handle, { kind: 'control', control: 'owner-changed' })
  assert.equal(handle.snapshot().end.exit, 'inactive'); assert.equal(handle.snapshot().end.reasonCode, 'caller-inactive'); assert.equal(handle.snapshot().end.endedBy, 'ownership')
  // 入口即判定：调用方已失活或目标已终态，open 当场结束，不进入等待
  const gone = setup(m); const inactive = gone.open({ read: () => ({ callerActive: false }), budgets: { heartbeatMs: 1 }, onHeartbeat: () => { throw Error('must not wait') } })
  assert.equal(inactive.snapshot().end.exit, 'inactive'); assert.equal(gone.clock.pending(), 0)
  const done = setup(m); const settled = done.open({ read: () => ({ terminal: true, outcome: 'succeeded' }) })
  assert.equal(settled.snapshot().end.exit, 'settled'); assert.equal(settled.snapshot().end.targetOutcome, 'succeeded')
})
test('fingerprint-replay', ['fingerprint-replay'], (m) => {
  // 指纹去重不只比上一条：A → B → 重放 A 不算新进展
  const { manager, clock, open } = setup(m); const handle = open({ budgets: { totalMs: 100 } })
  clock.advance(3); send(manager, handle, { fingerprint: 'A' }); clock.advance(2); send(manager, handle, { fingerprint: 'B' }); clock.advance(2)
  send(manager, handle, { fingerprint: 'A' })
  assert.equal(handle.snapshot().lastProgressAt, 5); assert.equal(handle.snapshot().signalsIgnored, 1)
})

try {
  const clean = await bundle('clean')
  for (const item of tests) { await item.run(clean); console.log(`PASS ${item.id}`) }
  const kernelFile = path.join(temp, 'kernel.cjs')
  await build({ entryPoints: [path.resolve('src/main/execution/execution-kernel.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: kernelFile, logLevel: 'silent' })
  const kernelModule = await import(pathToFileURL(kernelFile).href)
  // 端口缺省 / 正常 / deliver 抛错 / deliver 读取即抛 四种情况：业务结果与业务探针（toolGraceEnabled）的调用次数完全一致，
  // 信号只在有端口时才构造——端口缺省零开销，观察异常不外传
  const runKernel = async (portMode) => {
    const clock = clean.createManualMonitorClock(); const signals = []; const business = []; let graceCalls = 0
    const previous = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now }
    globalThis.setTimeout = (callback, delay) => clock.schedule(delay, callback)
    globalThis.clearTimeout = (handle) => handle?.cancel()
    Date.now = () => clock.wallNow()
    const port = portMode === 'getter' ? { get deliver() { throw Error('getter') } } : { deliver(signal) { signals.push(signal); if (portMode === 'throws') throw Error('observer') } }
    let sweep, timer
    try {
      const kernel = new kernelModule.default.ExecutionKernel({ turnBudgetMs: () => 5, status: () => 'running', toolGraceEnabled: () => { graceCalls++; return true }, ...(portMode === 'absent' ? {} : { monitorSignal: port }) })
      sweep = kernel.idleSentinel('sweep', (budget) => business.push(['sweep', budget]))
      kernel.observeWatchdogTool('sweep', { phase: 'started', toolId: 'tool' })
      kernel.sweepTaskExecutionState('sweep', { watchdog: 'expire' })
      timer = kernel.idleSentinel('timer', (budget) => business.push(['timer', budget])); clock.advance(5)
      assert.equal(clock.pending(), 0)
    } finally { globalThis.setTimeout = previous.setTimeout; globalThis.clearTimeout = previous.clearTimeout; Date.now = previous.now }
    const results = await Promise.all([sweep.timeout, timer.timeout])
    if (portMode === 'ok' || portMode === 'throws') {
      assert(signals.some((signal) => signal.control === 'armed' && signal.detail.includes('budgetMs=5')))
      assert(signals.some((signal) => signal.kind === 'transport' && signal.evidence === 'transport'))
      assert(signals.some((signal) => signal.evidence === 'tool-phase' && signal.detail === 'tool:started'))
      assert.deepEqual(signals.filter((signal) => signal.kind === 'verdict').map((signal) => signal.detail), ['sweep', 'timer'])
    }
    // getter 端口的 deliver 读取即抛，信号根本送不出去，只能比对业务面
    return { business, results, graceCalls, ...(portMode === 'getter' ? {} : { signalCount: signals.length }) }
  }
  const normal = await runKernel('ok')
  assert.deepEqual(await runKernel('throws'), normal)
  assert.deepEqual(await runKernel('getter'), { business: normal.business, results: normal.results, graceCalls: normal.graceCalls })
  const absent = await runKernel('absent')
  assert.deepEqual(absent.business, normal.business); assert.deepEqual(absent.results, normal.results); assert.equal(absent.graceCalls, normal.graceCalls); assert.equal(absent.signalCount, 0)
  console.log('PASS watchdog-observer-isolation')
  // 同一任务重新武装看门狗：shadow 观察记录不得相撞，正常解除后也不得一直挂着；管理器全程零定时器
  {
    const clock = clean.createManualMonitorClock(); const managerClock = clean.createManualMonitorClock()
    const manager = new clean.MonitorManager({ clock: managerClock, hostInstanceId: 'host', mode: { default: 'shadow' } })
    const previous = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now }
    globalThis.setTimeout = (callback, delay) => clock.schedule(delay, callback)
    globalThis.clearTimeout = (handle) => handle?.cancel()
    Date.now = () => clock.wallNow()
    let first, second
    try {
      const kernel = new kernelModule.default.ExecutionKernel({ turnBudgetMs: () => 5, status: () => 'running', monitorSignal: manager.port })
      first = kernel.idleSentinel('same'); first.cancel()
      kernel.touchWatchdog('same')
      second = kernel.idleSentinel('same'); clock.advance(5)
    } finally { globalThis.setTimeout = previous.setTimeout; globalThis.clearTimeout = previous.clearTimeout; Date.now = previous.now }
    await second.timeout
    const records = manager.findByIdentity({ taskId: 'same' })
    assert.equal(records.length, 2)
    assert.equal(records[0].end.exit, 'released'); assert.equal(records[0].end.reasonCode, 'disposed')
    assert.equal(records[1].end.exit, 'idle-expired'); assert.ok(records[1].target.attempt > records[0].target.attempt)
    assert.equal(managerClock.scheduleCount, 0)
  }
  console.log('PASS watchdog-rearm-observation')
  // mustFail：指定的测试必须变红才算红证——只看「有测试失败」会把无关异常也算成变异被杀死
  // 匹配串不带换行：工作区是 CRLF 检出，跨行匹配会失效
  const terminalComment = '    // 真实终态是事实，采样得到的 dead 只是推断：终态一律写入（记录已结束时在上方就已忽略，不会改写已定的结果）'
  const mutants = [
    { id: 'identity', file: 'monitor-manager.ts', mustFail: ['R1-once', 'R2-identity'], find: `if (identityDiffers(state.identity, signal.identity) || (signal.monitorId !== undefined && signal.monitorId !== state.monitorId) || !attributable(signal, state) || differs(state.ownerToken, signal.ownerToken))`, replacement: 'if (false)' },
    { id: 'attribution', file: 'monitor-manager.ts', mustFail: ['identity-attribution'], find: `if (differs(source.monitorId, state.monitorId)) return false`, replacement: `if (differs(source.monitorId, state.monitorId)) return false\n  if (source.identity.taskId === state.identity.taskId) return true` },
    { id: 'unknown-dead', file: 'monitor.ts', mustFail: ['R6-unknown-outcome'], find: `lifecycle: 'open', liveness: 'unknown', progress: 'quiet'`, replacement: `lifecycle: 'open', liveness: 'dead', progress: 'quiet'` },
    { id: 'idle-success', file: 'monitor.ts', mustFail: ['R6-unknown-outcome', 'R7-delivery', 'same-instant-priority'], find: `partial.exit === 'capped' || partial.exit === 'idle-expired' ? (state.targetOutcome === 'running' ? 'running' : 'unknown')`, replacement: `partial.exit === 'capped' || partial.exit === 'idle-expired' ? 'succeeded'` },
    { id: 'heartbeat', file: 'monitor-manager.ts', mustFail: ['R3-total-cap', 'R5-no-self-evidence'], find: `if (signal.kind === 'heartbeat') state.heartbeatCount++`, replacement: `if (signal.kind === 'heartbeat') { state.heartbeatCount++; state.lastProgressAt = now; state.lastEvidenceAt = now }` },
    { id: 'evidence-gate', file: 'monitor-manager.ts', mustFail: ['evidence-gate'], find: `if (!effect || (!countedSignalKinds.has(signal.kind) && (signal.evidence === undefined || !nonEvidenceKinds.has(signal.evidence)))) return effect`, replacement: 'return effect' },
    { id: 'dead-blocks-success', file: 'monitor.ts', mustFail: ['real-terminal-over-sample'], find: terminalComment, replacement: `${terminalComment}\n    if (state.liveness === 'dead' && effect.terminal?.outcome === 'succeeded') return 'ignored'\n` },
    { id: 'lost-reason', file: 'monitor-manager.ts', mustFail: ['real-terminal-over-sample'], find: `outcome !== 'lost' ? 'all-terminal' : wasDead ? 'target-dead' : 'target-lost'`, replacement: `outcome !== 'lost' ? 'all-terminal' : 'target-dead'` },
    { id: 'observer-predictions', file: 'monitor-manager.ts', mustFail: ['observer-predictions-complete'], find: `{ this.verdict(entry, 'capped', 'total-cap'); if (this.ended(entry)) return }`, replacement: `{ this.verdict(entry, 'capped', 'total-cap'); return }` },
    // 只比上一条也能挡住相邻重复（R4），所以这项变异只要求针对重放的断言变红
    { id: 'fingerprint-replay', file: 'monitor.ts', mustFail: ['fingerprint-replay'], find: `if (this.seenFingerprints.has(fingerprint)) return 'ignored'`, replacement: `if (fingerprint === state.progressFingerprint) return 'ignored'` },
    { id: 'dispose-single-phase', file: 'monitor-manager.ts', mustFail: ['dispose-reentrancy'], find: `if (result) ended.push({ entry, result }) }`, replacement: `if (result) this.notify(entry, result) }` },
    { id: 'entry-check', file: 'monitor-manager.ts', mustFail: ['owner-changed-and-entry-check'], find: `if (mode === 'enforce') { this.evaluate(entry); this.reschedule() }`, replacement: `if (mode === 'enforce') this.reschedule()` },
    { id: 'delivery-running', file: 'monitor.ts', mustFail: ['R7-delivery'], find: '(!isTerminalOutcome(state.end?.targetOutcome) && !isTerminalOutcome(state.lateTargetOutcome))', replacement: `(!isTerminalOutcome(state.end?.targetOutcome) && state.end?.targetOutcome !== 'running' && !isTerminalOutcome(state.lateTargetOutcome))` },
    { id: 'revision', file: 'monitor-manager.ts', mustFail: ['R2-identity', 'scheduler-one-and-revision'], find: 'if (revision !== this.revision) return', replacement: 'void revision' }
  ]
  for (const mutant of mutants) for (const id of mutant.mustFail) assert(tests.some((item) => item.id === id), `${mutant.id}: unknown mustFail test ${id}`)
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
    const missed = mutant.mustFail.filter((id) => !failed.includes(id))
    assert(missed.length === 0, `${mutant.id}: expected invariants did not go red: ${missed.join(', ')}`)
    console.log(`MUTATION ${mutant.id} -> ${failed.join(', ')}`)
  }
  console.log('deferred: usage-before-close \u2192 M6 turn-events\uff1bdispatch-ack cancel \u2192 M2\uff1bslot-restore \u2192 M2 child-wait')
} finally {
  await rm(temp, { recursive: true, force: true })
}
