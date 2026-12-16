import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const temp = await mkdtemp(path.join(os.tmpdir(), 'agentdeck-monitor-'))
const entry = path.resolve('src/main/execution/monitor/index.ts')
const m2EntrySource = [
  "export * from './src/main/execution/monitor/index.ts'",
  "export * from './src/main/execution/child-wait.ts'",
  "export * from './src/main/execution/dispatch-ack.ts'"
].join('\n')
async function bundle(name, plugins = []) {
  const outfile = path.join(temp, `${name}.mjs`)
  await build({
    stdin: { contents: m2EntrySource, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['electron'],
    outfile,
    plugins,
    logLevel: 'silent'
  })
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
  assert.equal(handle.snapshot().end.exit, 'idle-expired'); assert.equal(handle.snapshot().end.liveness, 'unknown'); assert.equal(handle.snapshot().end.targetOutcome, 'unknown')
  assert.equal(manager.claimDelivery(handle.monitorId), undefined); assert.equal(manager.markDelivered(handle.monitorId), false)
})
test('R7-delivery', ['delivery-running', 'idle-success', 'delivery-bypass', 'delivery-run-mismatch', 'confirm-undef-allows-run', 'late-retry-lost'], (m) => {
  const { manager, open } = setup(m); const handle = open()
  assert.equal(manager.claimDelivery(handle.monitorId), undefined); assert.equal(manager.markDelivered(handle.monitorId), false)
  manager.settleTarget(handle.monitorId, 'running'); assert.equal(manager.claimDelivery(handle.monitorId), undefined); assert.equal(manager.markDelivered(handle.monitorId), false)
  manager.settleTarget(handle.monitorId, 'failed', 'child-run-1')
  // H2：无凭据、伪造凭据、不匹配 targetRunId 一律不得绕过实际送达盖章
  assert.equal(manager.markDelivered(handle.monitorId), false)
  assert.equal(manager.confirmDelivery({ monitorId: handle.monitorId, token: 'forged', target: handle.snapshot().target, targetRunId: 'child-run-1', outcome: 'failed', late: false }), false)
  assert.equal(manager.claimDelivery(handle.monitorId, 'other-run'), undefined)
  // H2：领取 → 并发互斥 → 目标换代拒签 → 发送失败释放 → 重领成功确认 → 至多一次
  const firstClaim = manager.claimDelivery(handle.monitorId, 'child-run-1')
  assert.ok(firstClaim && firstClaim.outcome === 'failed' && firstClaim.targetRunId === 'child-run-1' && firstClaim.late === false)
  assert.equal(manager.claimDelivery(handle.monitorId, 'child-run-1'), undefined)
  assert.equal(manager.confirmDelivery(firstClaim, { currentTargetRunId: 'child-run-2' }), false)
  assert.equal(manager.releaseDelivery(firstClaim), true)
  assert.equal(manager.confirmDelivery(firstClaim, { currentTargetRunId: 'child-run-1' }), false)
  const retryClaim = manager.claimDelivery(handle.monitorId, 'child-run-1')
  assert.ok(retryClaim && retryClaim.token !== firstClaim.token)
  assert.equal(manager.markDelivered(handle.monitorId, retryClaim, { currentTargetRunId: 'child-run-1' }), true)
  assert.equal(manager.markDelivered(handle.monitorId, retryClaim, { currentTargetRunId: 'child-run-1' }), false)
  assert.equal(manager.claimDelivery(handle.monitorId, 'child-run-1'), undefined)
  const bare = new m.Monitor({ monitorId: 'bare', kind: 'turn', hostInstanceId: 'host', identity: { taskId: 'bare' }, target: { type: 'turn', id: 'bare' }, startedAt: 0, authority: 'owner', budgets: {} })
  bare.state.targetOutcome = 'running'; bare.end({ exit: 'released', reasonCode: 'disposed', endedBy: 'caller', evidenceKind: 'none' }, { monotonic: 0, wall: 0 })
  assert.equal(bare.claimDelivery('tok'), undefined); assert.equal(bare.markDelivered(0), false)
  const expired = setup(m); const waiting = expired.open({ budgets: { unknownMs: 1 } }); expired.clock.advance(1)
  assert.equal(expired.manager.claimDelivery(waiting.monitorId), undefined); assert.equal(expired.manager.markDelivered(waiting.monitorId), false)
  // 门 4：无 runId 的终态回执（如未启动即取消）双向严格判等——人工重跑产生了新 runId 时必须拒领、拒签
  const unstarted = setup(m)
  const uHandle = unstarted.open({ kind: 'child-task', target: { type: 'child-task', id: 'unstarted-c' } })
  unstarted.manager.settleTarget(uHandle.monitorId, 'failed')
  assert.equal(unstarted.manager.claimDelivery(uHandle.monitorId, 'manual-run-1'), undefined, '无 runId 终态记录不得被带新 runId 的请求领取')
  const uClaim = unstarted.manager.claimDelivery(uHandle.monitorId, undefined)
  assert.ok(uClaim && uClaim.targetRunId === undefined)
  assert.equal(unstarted.manager.confirmDelivery(uClaim, { currentTargetRunId: 'manual-run-1' }), false, '无 runId 凭据不得对人工重跑的新 runId 确认送达')
  assert.equal(unstarted.manager.confirmDelivery(uClaim, { currentTargetRunId: undefined }), true)
})
test('R8-late', ['delivery-run-mismatch', 'late-retry-lost'], (m) => {
  const { manager, clock, open } = setup(m); const handle = open({ budgets: { totalMs: 5 } })
  clock.advance(5); assert.equal(manager.takeLateDelivery(handle.monitorId), undefined)
  manager.settleTarget(handle.monitorId, 'succeeded', 'late-run-1')
  const first = manager.takeLateDelivery(handle.monitorId)
  assert.ok(first && first.outcome === 'succeeded' && first.late === true && first.targetRunId === 'late-run-1')
  // 并发互斥：未释放前不能被重复领取
  assert.equal(manager.takeLateDelivery(handle.monitorId), undefined)
  // 发送失败释放后可重新领取重试，不再永久丢结果
  assert.equal(manager.releaseDelivery(first), true)
  const retry = manager.takeLateDelivery(handle.monitorId)
  assert.ok(retry && retry.outcome === 'succeeded' && retry.token !== first.token)
  // 目标换代后拒绝盖章，原 run 核验通过才盖章且只盖一次
  assert.equal(manager.confirmDelivery(retry, { currentTargetRunId: 'late-run-2' }), false)
  assert.equal(manager.confirmDelivery(retry, { currentTargetRunId: 'late-run-1' }), true)
  assert.equal(manager.confirmDelivery(retry, { currentTargetRunId: 'late-run-1' }), false)
  assert.equal(manager.takeLateDelivery(handle.monitorId), undefined)
})
test('R9-observer', [], (m) => {
  const { manager, clock, open } = setup(m); let calls = 0
  const handle = open({ authority: 'observer', budgets: { totalMs: 5, heartbeatMs: 2 }, onEnded: () => calls++, onHeartbeat: () => calls++ })
  clock.advance(10)
  // 没有运行归属的宿主只能观察：管理器裁决不结束观察记录、不回调，只留一条「本该裁决」的预测
  assert.equal(calls, 0); assert.equal(handle.snapshot().lifecycle, 'open'); assert.equal(handle.snapshot().end, undefined)
  const trace = manager.drainTrace(); assert.equal(trace.filter((item) => item.type === 'would-end').length, 1); assert.equal(trace.filter((item) => item.type === 'ended').length, 0)
  // 目标真的到终态时观察记录照常结束，但仍不回调且不得签发送达凭据
  manager.settleTarget(handle.monitorId, 'succeeded'); assert.equal(handle.snapshot().end.exit, 'settled'); assert.equal(calls, 0)
  assert.equal(manager.claimDelivery(handle.monitorId), undefined)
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
test('mode-switch-isolation', ['setmode-reschedules-unrelated', 'shadow-promotion-bypass', 'open-shadow-promotes', 'shadow-steals-late-terminal'], (m) => {
  const { manager, clock, open } = setup(m); let calls = 0
  const handle = open({ budgets: { totalMs: 5 }, onEnded: () => calls++ })
  assert.equal(clock.pending(), 1); manager.setMode({ default: 'shadow' }); assert.equal(clock.pending(), 0)
  clock.advance(10); manager.release(handle.monitorId, 'disposed'); assert.equal(calls, 0)
  manager.setMode({ default: 'off' }); assert.equal(clock.pending(), 0)
  // 门 5a：在途已签发的送达凭据，发送期间降级仍允许按实确认送达（防已发报告漏盖戳重发），但降级后禁止签发新凭据
  {
    const { manager: mgr, open: openD } = setup(m)
    const inv = openD({ kind: 'child-task', target: { type: 'child-task', id: 'c-down', runId: 'r-down' }, deliveryObligation: true })
    mgr.settleTarget(inv.monitorId, 'succeeded', 'r-down')
    const inFlightReceipt = mgr.claimDelivery(inv.monitorId, 'r-down')
    assert.ok(inFlightReceipt)
    mgr.setMode({ default: 'shadow' })
    assert.equal(mgr.confirmDelivery(inFlightReceipt, { currentTargetRunId: 'r-down' }), true, '降级前已签发的在途凭据在发送成功后必须仍可确认')
    assert.equal(mgr.get(inv.monitorId).delivered, true)
    const inv2 = openD({ kind: 'child-task', target: { type: 'child-task', id: 'c-down-2' } })
    assert.equal(mgr.claimDelivery(inv2.monitorId), undefined, '降级后不得签发新凭据')
  }
  // 门 5c / H3：shadow 下创建的显式 owner 记录即使随后 setMode 升权到 enforce，也绝不得追溯获得领证/确认/绑定权
  {
    const { manager: mgr, open: openS } = setup(m, { mode: { default: 'shadow' } })
    const shadowOwner = openS({ kind: 'child-task', target: { type: 'child-task', id: 'c-promo', runId: 'r-promo' }, authority: 'owner', deliveryObligation: true })
    mgr.settleTarget(shadowOwner.monitorId, 'succeeded', 'r-promo')
    mgr.setMode({ default: 'enforce' })
    assert.equal(mgr.isAuthoritativeOwner(shadowOwner.monitorId), false, 'shadow 下创建的记录升权后绝不得成为授权业务 owner')
    assert.equal(mgr.claimDelivery(shadowOwner.monitorId, 'r-promo'), undefined, '历史 shadow owner 升权后绝不得领证')
    assert.equal(mgr.takeLateDelivery(shadowOwner.monitorId, 'r-promo'), undefined)
  }
  // 门 5d / H3-R（open-shadow-owner-promotion）：在途（open）历史 shadow owner 升权到 enforce 后，
  // 绝不得占据 owner 名额、启动业务定时器、采样/心跳/回调或抢走同目标真实 owner 的信号
  {
    const { manager: mgr, clock: clk } = setup(m, { mode: { default: 'shadow' } })
    const callbacks = []
    const shadowOpen = mgr.open({
      kind: 'child-task',
      identity: { taskId: 'lead-p', runId: 'r-lead' },
      target: { type: 'child-task', id: 'c-open-promo', runId: 'r-real' },
      authority: 'owner',
      budgets: { pollMs: 5, heartbeatMs: 5, totalMs: 10 },
      read: () => { callbacks.push('read'); return { callerActive: true, settled: false, outcome: 'running' } },
      onHeartbeat: () => callbacks.push('heartbeat'),
      onEnded: (end) => callbacks.push(end.reasonCode)
    })
    mgr.setMode({ default: 'enforce' })
    assert.equal(mgr.isAuthoritativeOwner(shadowOpen.monitorId), false)
    assert.equal(mgr.isIdle(), true, '历史在途 shadow owner 升权后不计忙')
    assert.equal(clk.pending(), 0, '历史在途 shadow owner 升权后不得启动业务定时器')
    clk.advance(50)
    assert.deepEqual(callbacks, [], '历史在途 shadow owner 升权后不得执行 read/heartbeat/onEnded 任何业务回调')
    // 同目标创建真实 enforce+owner 必须成功不被历史 shadow 阻断，且非定向信号准确投递给真实 owner
    const realOwner = mgr.open({
      kind: 'child-task',
      identity: { taskId: 'lead-p', runId: 'r-lead' },
      target: { type: 'child-task', id: 'c-open-promo', runId: 'r-real' },
      authority: 'owner',
      deliveryObligation: true,
      budgets: { totalMs: 100 }
    })
    assert.equal(mgr.isAuthoritativeOwner(realOwner.monitorId), true)
    assert.throws(() => mgr.open({
      kind: 'child-task',
      identity: { taskId: 'lead-p', runId: 'r-lead' },
      target: { type: 'child-task', id: 'c-open-promo' },
      authority: 'owner'
    }), /owner/)
    mgr.port.deliver({
      kind: 'terminal',
      identity: { taskId: 'lead-p', runId: 'r-lead' },
      target: { type: 'child-task', id: 'c-open-promo', runId: 'r-real' },
      outcome: 'succeeded',
      evidence: 'target-result'
    })
    assert.equal(realOwner.snapshot().end?.exit, 'settled', '同目标信号必须投递给真实 enforce owner 而非历史 shadow 记录')
    assert.equal(shadowOpen.snapshot().lifecycle, 'open')
  }
  // 门 4 / 门 5（shadow-does-not-steal-late-terminal）：历史在途 Shadow 绝不得抢走已触顶业务监测的迟到终态（四组对照）
  {
    const runLateControl = (variant) => {
      const { manager: mgr, clock: clk } = setup(m, { mode: { default: variant === 'no-shadow' ? 'enforce' : 'shadow' } })
      const identity = { taskId: 'lead-late', runId: 'r-lead' }
      const target = { type: 'child-task', id: 'c-late-steal', attempt: 1, runId: 'r-late' }
      let shadowOpen
      if (variant !== 'no-shadow') {
        shadowOpen = mgr.open({ kind: 'child-task', identity, target, authority: 'owner', deliveryObligation: true, budgets: { totalMs: 500 } })
        mgr.setMode({ default: 'enforce' })
      }
      const business = mgr.open({ kind: 'child-task', identity, target, authority: 'owner', deliveryObligation: true, budgets: { totalMs: 10 } })
      clk.advance(10)
      assert.equal(business.snapshot().end?.exit, 'capped')
      if (variant === 'directed-monitorId') {
        mgr.port.deliver({ kind: 'terminal', monitorId: business.monitorId, identity, target, outcome: 'succeeded', evidence: 'target-result', targetRunId: 'r-late' })
      } else if (variant === 'settleTarget') {
        mgr.settleTarget(business.monitorId, 'succeeded', 'r-late')
      } else {
        mgr.port.deliver({ kind: 'terminal', identity, target, outcome: 'succeeded', evidence: 'target-result', targetRunId: 'r-late' })
      }
      assert.equal(business.snapshot().lateTargetOutcome, 'succeeded', `${variant}: 真实业务监测必须收到迟到终态`)
      const receipt = mgr.takeLateDelivery(business.monitorId, 'r-late')
      assert.ok(receipt && receipt.late === true && receipt.targetRunId === 'r-late', `${variant}: 必须能领取迟到凭据`)
      assert.equal(mgr.confirmDelivery(receipt, { currentTargetRunId: 'r-late' }), true, `${variant}: 必须能确认迟到送达`)
      assert.equal(mgr.takeLateDelivery(business.monitorId, 'r-late'), undefined, `${variant}: 迟到送达至多一次`)
      if (shadowOpen) assert.equal(shadowOpen.snapshot().lifecycle, 'open', `${variant}: 历史 Shadow 不得截胡迟到终态`)
    }
    runLateControl('no-shadow')
    runLateControl('with-shadow-undirected')
    runLateControl('directed-monitorId')
    runLateControl('settleTarget')
  }
  // 门 5b：切换其他无关种类的 off↔shadow 绝不得取消或重挂仍在 enforce 的快答定时器
  {
    const baseClock = m.createManualMonitorClock()
    let cancelCount = 0
    const spyClock = {
      monotonicNow: () => baseClock.monotonicNow(),
      wallNow: () => baseClock.wallNow(),
      schedule(delayMs, cb) {
        const h = baseClock.schedule(delayMs, cb)
        return { cancel() { cancelCount++; h.cancel() } }
      }
    }
    const mgr = new m.MonitorManager({
      clock: spyClock,
      hostInstanceId: 'mix-timer',
      mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce' } }
    })
    const ack = mgr.open({
      kind: 'dispatch-ack',
      identity: { taskId: 'lead', runId: 'r1' },
      target: { type: 'dispatch-ack', id: 'da-1', attempt: 1 },
      authority: 'owner',
      deferInitialBudgets: true,
      budgets: { totalMs: 50 }
    })
    assert.equal(baseClock.scheduleCount, 1); assert.equal(cancelCount, 0)
    mgr.setMode({ default: 'shadow', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce' } })
    mgr.port.deliver({ kind: 'control', control: 'armed', identity: { taskId: 'lead', runId: 'r1' }, target: { type: 'turn', id: 'lead', attempt: 1 } })
    mgr.setMode({ default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce' } })
    assert.equal(baseClock.scheduleCount, 1, '切换其他种类的 off↔shadow 不得重挂仍在 enforce 的快答定时器')
    assert.equal(cancelCount, 0, '切换其他种类的 off↔shadow 不得取消仍在 enforce 的快答定时器')
    baseClock.advance(50)
    assert.equal(ack.snapshot().end?.exit, 'capped')
  }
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
  // 历史 shadow 记录切到 enforce 时不追溯升权（H3-R），不阻断新建真实 owner；但再建第二个真实 owner 必拒
  const switched = setup(m, { mode: { default: 'shadow' } })
  switched.open({ identity: { taskId: 'task', generation: 1 }, target: { type: 'turn', id: 'target' } })
  switched.open({ identity: { taskId: 'task' }, target: { type: 'turn', id: 'target' } })
  switched.manager.setMode({ default: 'enforce' })
  assert.equal(switched.clock.pending(), 0)
  const real1 = switched.open({ identity: { taskId: 'task', generation: 1 }, target: { type: 'turn', id: 'target' } })
  assert.equal(switched.manager.isAuthoritativeOwner(real1.monitorId), true)
  assert.throws(() => switched.open({ identity: { taskId: 'task' }, target: { type: 'turn', id: 'target' } }), /owner/)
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
  const aReceipt = terminalFirst.manager.claimDelivery(a.monitorId)
  assert.equal(a.snapshot().end.exit, 'settled'); assert.ok(aReceipt); assert.equal(terminalFirst.manager.confirmDelivery(aReceipt), true)
  const capFirst = setup(m); const b = capFirst.open({ budgets: { totalMs: 5 } })
  capFirst.clock.advance(5); assert.equal(capFirst.manager.claimDelivery(b.monitorId), undefined); assert.equal(capFirst.manager.markDelivered(b.monitorId), false)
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
// ---- M2 前置收口与交权不变量（干净包 + 假时钟）----
test('eviction-and-isIdle', ['shadow-evicts-business'], (m) => {
  const { manager, clock, open } = setup(m, { endedRetentionLimit: 2, endedRetentionMs: 100 })
  assert.equal(manager.isIdle(), true); assert.equal(manager.activeOwnerCount(), 0)
  // observer 在 enforce 下不计忙；owner 在 open / paused 均计忙，ended 归零
  const observer = open({ authority: 'observer', target: { type: 'turn', id: 'obs' }, budgets: { totalMs: 50 } })
  assert.equal(manager.isIdle(), true); assert.equal(manager.activeOwnerCount(), 0)
  const owner = open({ target: { type: 'turn', id: 'own' }, budgets: { totalMs: 50 } })
  assert.equal(manager.isIdle(), false); assert.equal(manager.activeOwnerCount(), 1)
  manager.pause(owner.monitorId); assert.equal(manager.isIdle(), false); assert.equal(manager.activeOwnerCount(), 1)
  manager.resume(owner.monitorId); manager.release(owner.monitorId, 'user-stop')
  assert.equal(manager.isIdle(), true); assert.equal(manager.activeOwnerCount(), 0)
  manager.release(observer.monitorId, 'disposed')
  // 淘汰保护：仅明确登记送达义务（deliveryObligation）的未送达记录与在途领取凭据受普通容量淘汰保护，且零额外定时器
  const waitingLate = open({ target: { type: 'turn', id: 'late-protected' }, deliveryObligation: true, budgets: { totalMs: 5 } })
  clock.advance(5); assert.equal(waitingLate.snapshot().end.exit, 'capped')
  const claimed = open({ target: { type: 'turn', id: 'claimed-protected' } })
  manager.settleTarget(claimed.monitorId, 'succeeded', 'r-claimed')
  const receipt = manager.claimDelivery(claimed.monitorId, 'r-claimed')
  assert.ok(receipt); assert.equal(manager.forget(claimed.monitorId), false)
  const d1 = open({ target: { type: 'turn', id: 'd1' } }); manager.release(d1.monitorId, 'disposed')
  const d2 = open({ target: { type: 'turn', id: 'd2' } }); manager.release(d2.monitorId, 'disposed')
  const d3 = open({ target: { type: 'turn', id: 'd3' } }); manager.release(d3.monitorId, 'disposed')
  assert.ok(manager.get(waitingLate.monitorId), 'capped 待迟到记录受淘汰保护')
  assert.ok(manager.get(claimed.monitorId), '在途送达凭据记录受淘汰保护')
  assert.equal(manager.get(owner.monitorId), undefined, '最老可回收记录已被淘汰')
  assert.equal(clock.pending(), 0, '惰性淘汰不建立额外定时器')
  // 确认送达并越过保留时长后，可回收记录在 prune 时清理
  assert.equal(manager.confirmDelivery(receipt, { currentTargetRunId: 'r-claimed' }), true)
  clock.advance(200)
  const pruned = manager.prune()
  assert.ok(pruned >= 1); assert.equal(manager.get(claimed.monitorId), undefined)
  assert.ok(manager.get(waitingLate.monitorId), '未送达迟到记录即使过期仍受保护直至送达或硬上限')
  // M1：容量=1 时，17 条无送达义务的 capped 快答绝不得挤掉 1 条登记了送达义务的未送达调查记录
  const m1 = setup(m, { endedRetentionLimit: 1, endedRetentionMs: 1000 })
  const inv = m1.open({ kind: 'child-task', target: { type: 'child-task', id: 'inv-1' }, deliveryObligation: true, budgets: { totalMs: 5 } })
  m1.clock.advance(5); assert.equal(inv.snapshot().end.exit, 'capped')
  for (let i = 0; i < 17; i++) {
    const ack = m1.open({ kind: 'dispatch-ack', target: { type: 'dispatch-ack', id: `ack-${i}` }, budgets: { totalMs: 5 } })
    m1.clock.advance(5); assert.equal(ack.snapshot().end.exit, 'capped')
  }
  assert.ok(m1.manager.get(inv.monitorId), '17 条无送达义务的快答记录不得挤掉未送达调查记录')
  // H5 / M1：混合模式（default:shadow + child-task:enforce）容量=1 时，shadow 观察记录绝不得挤掉未送达的正常 settled 调查或普通业务记录
  for (const bgMode of ['off', 'shadow']) {
    const hm = setup(m, { mode: { default: bgMode, kinds: { 'child-task': 'enforce' } }, endedRetentionLimit: 1, endedRetentionMs: 1000 })
    const settledInv = hm.open({ kind: 'child-task', target: { type: 'child-task', id: 'inv-settled', runId: 'r-s1' }, deliveryObligation: true })
    hm.manager.settleTarget(settledInv.monitorId, 'succeeded', 'r-s1')
    const plainBiz = hm.open({ kind: 'child-task', target: { type: 'child-task', id: 'plain-biz' }, budgets: { totalMs: 5 } })
    hm.clock.advance(5)
    for (let i = 0; i < 5; i++) {
      const id = { taskId: `obs-${i}`, runId: `obs-r-${i}` }
      const tgt = { type: 'turn', id: `obs-${i}`, attempt: i + 1 }
      hm.manager.port.deliver({ kind: 'control', control: 'armed', identity: id, target: tgt })
      hm.manager.port.deliver({ kind: 'verdict', identity: id, target: tgt, verdict: { exit: 'idle-expired', reasonCode: 'idle-budget', detail: 'timer' } })
    }
    assert.ok(hm.manager.get(settledInv.monitorId), `${bgMode}: 正常 settled 且登记送达义务的调查不得被淘汰`)
    assert.ok(hm.manager.get(plainBiz.monitorId), `${bgMode}: shadow 观察记录不得挤掉业务桶记录`)
    const r = hm.manager.claimDelivery(settledInv.monitorId, 'r-s1')
    assert.ok(r, `${bgMode}: 未送达调查在观察风暴后仍可正常领证`)
    assert.equal(hm.manager.confirmDelivery(r, { currentTargetRunId: 'r-s1' }), true)
  }
})
test('pause-freezes-all-budgets', [], (m) => {
  // 2026-12-16 用户拍板 + M2：暂停期间冻结预算时间，暂停中结束不含暂停时长，暂停中写入证据恢复后不飘到未来
  const { manager, clock, open } = setup(m)
  let callerActive = true
  const polled = open({ kind: 'child-task', target: { type: 'child-task', id: 'p1' }, budgets: { totalMs: 20, pollMs: 5 }, read: () => ({ callerActive, settled: false, outcome: 'running' }) })
  clock.advance(5); manager.pause(polled.monitorId)
  clock.advance(100); assert.equal(polled.snapshot().lifecycle, 'paused')
  callerActive = false
  manager.resume(polled.monitorId); clock.advance(5)
  assert.equal(polled.snapshot().end.exit, 'inactive')
  // M2-a：暂停中结束，elapsedMs 不计入暂停时长（5ms 暂停后等 100ms 结算，elapsedMs 须为 5 而非 105）
  const pausedEnd = setup(m)
  const term = pausedEnd.open({ target: { type: 'turn', id: 'p2' }, budgets: { totalMs: 20 } })
  pausedEnd.clock.advance(5); pausedEnd.manager.pause(term.monitorId); pausedEnd.clock.advance(100)
  pausedEnd.manager.settleTarget(term.monitorId, 'succeeded')
  assert.equal(term.snapshot().end.exit, 'settled')
  assert.equal(term.snapshot().end.elapsedMs, 5, '暂停中结束耗时不得累计暂停时长')
  assert.equal(term.snapshot().pausedTotalMs, 100)
  // M2-b：暂停中收到证据，恢复时时间戳不得平移到未来（t=5 暂停，t=25 写证据，t=27 恢复 → lastEvidenceAt 须为 27 而非 47）
  const pausedEvidence = setup(m)
  const ev = pausedEvidence.open({ target: { type: 'turn', id: 'p3' }, budgets: { totalMs: 100 } })
  pausedEvidence.clock.advance(5); pausedEvidence.manager.pause(ev.monitorId)
  pausedEvidence.clock.advance(20) // t=25
  send(pausedEvidence.manager, ev, { kind: 'evidence', evidence: 'attributed-message' })
  pausedEvidence.clock.advance(2) // t=27
  pausedEvidence.manager.resume(ev.monitorId)
  assert.equal(ev.snapshot().lastEvidenceAt, 27, '暂停中写入的证据恢复后应冻结在当前时刻，不得飘到未来')
})
test('poll-wake-and-multi-monitor-isolation', [], (m) => {
  // 单定时器服务多监测：短超时触发时绝不误轮询长周期监测；B2：多轮询与总上限同时间域不互相饿死，早醒重挂不提前到期
  const { manager, clock, open } = setup(m)
  let reads = 0
  const slow = open({ kind: 'child-task', target: { type: 'child-task', id: 'slow' }, budgets: { pollMs: 500, totalMs: 5000 }, read: () => { reads++; return { callerActive: true, settled: false, outcome: 'running' } } })
  assert.equal(reads, 1)
  const fast = open({ kind: 'dispatch-ack', target: { type: 'dispatch-ack', id: 'fast' }, budgets: { totalMs: 10 } })
  clock.advance(10)
  assert.equal(fast.snapshot().end.exit, 'capped')
  assert.equal(slow.snapshot().lifecycle, 'open')
  assert.equal(reads, 1, '快答窗口到期不得提前误轮询 500ms 的子任务等待')
  clock.advance(490)
  assert.equal(reads, 2, '到 500ms 才准确轮询一次')
  manager.release(slow.monitorId, 'disposed')
  // B2-a：5ms 与 7ms 两个轮询 + 20ms 上限，不饿死长轮询也不饿死自身上限
  const b2 = setup(m)
  let r5 = 0; let r7 = 0
  const m5 = b2.open({ kind: 'child-task', target: { type: 'child-task', id: 'm5' }, budgets: { pollMs: 5, totalMs: 20 }, read: () => { r5++; return { callerActive: true, settled: false, outcome: 'running' } } })
  const m7 = b2.open({ kind: 'child-task', target: { type: 'child-task', id: 'm7' }, budgets: { pollMs: 7, totalMs: 20 }, read: () => { r7++; return { callerActive: true, settled: false, outcome: 'running' } } })
  b2.clock.advance(5); assert.deepEqual([r5, r7], [2, 1])
  b2.clock.advance(2); assert.deepEqual([r5, r7], [2, 2])
  b2.clock.advance(3); assert.deepEqual([r5, r7], [3, 2])
  b2.clock.advance(4); assert.deepEqual([r5, r7], [3, 3])
  b2.clock.advance(1); assert.deepEqual([r5, r7], [4, 3])
  b2.clock.advance(5)
  assert.equal(m5.snapshot().end.exit, 'capped'); assert.equal(m7.snapshot().end.exit, 'capped')
  assert.equal(m5.snapshot().end.elapsedMs, 20); assert.equal(m7.snapshot().end.elapsedMs, 20)
  // B2-b：系统钟早醒（定时器在到期前回调）不得误判到期，应重挂直至单调时钟真正到点
  let now = 0; let scheduledCb; let scheduleCount = 0
  const earlyClock = {
    monotonicNow: () => now, wallNow: () => now,
    schedule: (_delay, cb) => { scheduleCount++; scheduledCb = cb; return { cancel: () => { if (scheduledCb === cb) scheduledCb = undefined } } }
  }
  const early = setup(m, { clock: earlyClock })
  let earlyReads = 0
  const em = early.open({ kind: 'child-task', target: { type: 'child-task', id: 'early' }, budgets: { pollMs: 10, totalMs: 20 }, read: () => { earlyReads++; return { callerActive: true, settled: false, outcome: 'running' } } })
  assert.equal(earlyReads, 1)
  now = 9.6; scheduledCb(); assert.equal(earlyReads, 1, '早醒不得提前轮询'); assert.equal(em.snapshot().lifecycle, 'open'); assert.ok(scheduledCb, '早醒后须重挂定时器')
  now = 10; scheduledCb(); assert.equal(earlyReads, 2, '单调时钟到 10ms 才真正轮询')
  now = 19.5; scheduledCb(); assert.equal(em.snapshot().lifecycle, 'open', '早醒不得提前触顶')
  now = 20; scheduledCb(); assert.equal(em.snapshot().end.exit, 'capped')
  // R11 采样优先级：settled 压过 wake，wake 压过 capped
  const settleBeatsWake = setup(m)
  let phase = 'wait'
  const sw = settleBeatsWake.open({ kind: 'child-task', target: { type: 'child-task', id: 'sw' }, budgets: { pollMs: 5, totalMs: 5 }, read: () => phase === 'wait' ? { callerActive: true, settled: false } : { callerActive: true, settled: true, outcome: 'succeeded', wake: 'wake-condition' } })
  phase = 'both'; settleBeatsWake.clock.advance(5)
  assert.equal(sw.snapshot().end.exit, 'settled')
  const wakeBeatsCap = setup(m)
  let wakeNow = false
  const wc = wakeBeatsCap.open({ kind: 'child-task', target: { type: 'child-task', id: 'wc' }, budgets: { pollMs: 5, totalMs: 5 }, read: () => ({ callerActive: true, settled: false, ...(wakeNow ? { wake: 'wake-condition' } : {}) }) })
  wakeNow = true; wakeBeatsCap.clock.advance(5)
  assert.equal(wc.snapshot().end.exit, 'woken')
})
test('late-terminal-evidence-gate', ['late-evidence-gate', 'inflight-anon-terminal', 'target-run-differs', 'retry-cancel-anon-success'], (m) => {
  // 门 1 / 门 3：已绑定 target.runId 的在途监测同样拒绝匿名（缺少 targetRunId）终态信号，不得提前裁成 settled 或签发凭据；
  // 且异代 target.runId 的控制信号（wake / release / owner-changed）、目标键 release() 与冲突参数的 settleTarget() 一律拒绝（B1）
  {
    const { manager, open } = setup(m)
    const live = open({ kind: 'child-task', target: { type: 'child-task', id: 'c-inflight', attempt: 1, runId: 'r-bound' }, deliveryObligation: true, budgets: { totalMs: 50 } })
    const id = live.snapshot().identity
    manager.port.deliver({ kind: 'terminal', identity: id, target: { type: 'child-task', id: 'c-inflight', attempt: 1 }, outcome: 'succeeded', evidence: 'target-result' })
    assert.equal(live.snapshot().lifecycle, 'open', '已绑定 runId 的在途监测不得接受匿名终态')
    assert.equal(live.snapshot().end, undefined)
    assert.equal(manager.claimDelivery(live.monitorId), undefined)
    // B1：异代 control:wake / control:release / control:owner-changed / targetKey release() / 冲突 settleTarget() 全部拒绝
    manager.port.deliver({ kind: 'control', control: 'wake', identity: id, target: { type: 'child-task', id: 'c-inflight', attempt: 1, runId: 'r-old' } })
    assert.equal(live.snapshot().lifecycle, 'open', '异代 control:wake 不得唤醒当前监测')
    manager.port.deliver({ kind: 'control', control: 'release', releaseReason: 'user-stop', identity: id, target: { type: 'child-task', id: 'c-inflight', attempt: 1, runId: 'r-old' } })
    assert.equal(live.snapshot().lifecycle, 'open', '异代 control:release 不得结束当前监测')
    manager.port.deliver({ kind: 'control', control: 'owner-changed', identity: id, target: { type: 'child-task', id: 'c-inflight', attempt: 1, runId: 'r-old' } })
    assert.equal(live.snapshot().lifecycle, 'open', '异代 control:owner-changed 不得结束当前监测')
    manager.port.deliver({ kind: 'control', control: 'wake', identity: id, target: { type: 'child-task', id: 'c-inflight', attempt: 1 }, targetRunId: 'r-old' })
    assert.equal(live.snapshot().lifecycle, 'open', '带异代 targetRunId 的控制信号不得结束当前监测')
    manager.release({ identity: id, target: { type: 'child-task', id: 'c-inflight', attempt: 1, runId: 'r-old' } }, 'user-stop')
    assert.equal(live.snapshot().lifecycle, 'open', '异代目标键 release() 不得结束当前监测')
    manager.settleTarget({ identity: id, target: { type: 'child-task', id: 'c-inflight', attempt: 1, runId: 'r-old' } }, 'succeeded', 'r-bound')
    assert.equal(live.snapshot().lifecycle, 'open', '异代目标键配当前第三参数 settleTarget() 必须拒绝冲突')
    manager.port.deliver({ kind: 'terminal', identity: id, target: { type: 'child-task', id: 'c-inflight', attempt: 1 }, outcome: 'succeeded', evidence: 'target-result', targetRunId: 'r-bound' })
    assert.equal(live.snapshot().end?.exit, 'settled')
    assert.equal(live.snapshot().settledTargetRunId, 'r-bound')
  }
  // H1-R（verified-failure-vs-anonymous-success）：明确请求失败结算或重试排队取消结算，绝不得把匿名成功采样认领为原运行成功
  {
    for (const mode of ['settleTarget', 'settleCancelledRetry']) {
      const { manager, open } = setup(m)
      let sampled = { callerActive: true, settled: false, outcome: 'running', targetRunId: 'r1' }
      const h = open({
        kind: 'child-task',
        target: { type: 'child-task', id: `c-anon-succ-${mode}` },
        deliveryObligation: true,
        budgets: { pollMs: 50, totalMs: 500 },
        read: () => sampled
      })
      assert.equal(h.snapshot().target.runId, 'r1', '首次采样已绑定 r1')
      // 后续采样变成匿名 succeeded（无 targetRunId）
      sampled = { callerActive: true, status: 'done' }
      if (mode === 'settleTarget') {
        manager.settleTarget(h.monitorId, 'failed', 'r1')
      } else {
        assert.equal(manager.settleCancelledRetry(h.monitorId, 'r1'), false)
      }
      assert.equal(h.snapshot().end?.exit, 'released', `${mode}: 匿名成功采样绝不得在失败结算下变成 settled/succeeded`)
      assert.equal(h.snapshot().end?.reasonCode, 'superseded')
      assert.equal(manager.claimDelivery(h.monitorId), undefined, `${mode}: 绝不得产生可领证的成功凭据`)
      assert.equal(manager.claimDelivery(h.monitorId, 'r1'), undefined)
    }
    // 对照：采样结果与取消一致（匿名 cancelled/failed）时，专用 settleCancelledRetry 精确结算为 failed + r1
    const { manager: mgr2, open: open2 } = setup(m)
    let sampled2 = { callerActive: true, settled: false, outcome: 'running', targetRunId: 'r1' }
    const h2 = open2({
      kind: 'child-task',
      target: { type: 'child-task', id: 'c-retry-cancel-ok' },
      deliveryObligation: true,
      budgets: { pollMs: 50, totalMs: 500 },
      read: () => sampled2
    })
    sampled2 = { callerActive: true, status: 'cancelled' }
    assert.equal(mgr2.settleCancelledRetry(h2.monitorId, 'r1'), true)
    assert.equal(h2.snapshot().end?.exit, 'settled')
    assert.equal(h2.snapshot().end?.reasonCode, 'all-terminal')
    assert.equal(h2.snapshot().end?.targetOutcome, 'failed')
    assert.equal(h2.snapshot().settledTargetRunId, 'r1')
  }
  // H2：迟到终态必须过 R5/I05 证据门禁并核验 targetRunId；非证据标签不得伪造迟到终态或领取凭据
  const { manager, clock, open } = setup(m)
  const capped = open({ kind: 'child-task', target: { type: 'child-task', id: 'c-late', runId: 'r-expected' }, deliveryObligation: true, budgets: { totalMs: 5 } })
  clock.advance(5); assert.equal(capped.snapshot().end.exit, 'capped')
  send(manager, capped, { kind: 'terminal', outcome: 'succeeded', evidence: 'platform-heartbeat', targetRunId: 'r-expected' })
  assert.equal(capped.snapshot().lateTargetOutcome, undefined, 'platform-heartbeat 终态不得写入迟到结果')
  assert.equal(manager.claimDelivery(capped.monitorId, 'r-expected'), undefined)
  send(manager, capped, { kind: 'terminal', outcome: 'succeeded', evidence: 'target-result', targetRunId: 'r-wrong' })
  assert.equal(capped.snapshot().lateTargetOutcome, undefined, 'targetRunId 不符不得写入迟到结果')
  send(manager, capped, { kind: 'terminal', outcome: 'succeeded', evidence: 'target-result', targetRunId: 'r-expected' })
  assert.equal(capped.snapshot().lateTargetOutcome, 'succeeded')
  const receipt = manager.takeLateDelivery(capped.monitorId, 'r-expected')
  assert.ok(receipt && receipt.targetRunId === 'r-expected')
  // B1：目标消失（currentTargetRunId: undefined）不得被当成免核验放行
  assert.equal(manager.confirmDelivery(receipt, { currentTargetRunId: undefined }), false, '已绑定 targetRunId 的凭据不得接受 undefined 绕过核验')
  assert.equal(manager.confirmDelivery(receipt, { currentTargetRunId: 'r-expected' }), true)
})
test('child-wait-all-exits-and-slots', ['slot-restore', 'release-reentry'], async (m) => {
  // 干净包 + 假时钟覆盖 child-wait 全部出口：入口快返不调 onWaiting，进入等待后每个出口恰好释放一次槽位（onWaiting(0)）
  const makeMgr = () => {
    const clock = m.createManualMonitorClock()
    const manager = new m.MonitorManager({ clock, hostInstanceId: 'cw', mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce' } } })
    return { clock, manager }
  }
  const makeTask = (id, status, runId = `run_${id}`) => ({ id, status, runId })
  const isSettled = (task) => task.status === 'done' || task.status === 'failed' || task.status === 'cancelled'
  // 1) 入口即 inactive / settled（含查无此单）：零次 onWaiting
  {
    const { clock, manager } = makeMgr(); const calls = []
    const r1 = await m.waitForChildTasks({ ids: () => ['a'], get: () => makeTask('a', 'running'), isSettled, active: () => false, onWaiting: (n) => calls.push(n) }, { pollMs: 5, totalCapMs: 50, monitor: { manager, identity: { taskId: 'lead', runId: 'r1' }, targetId: 't1' } })
    const r2 = await m.waitForChildTasks({ ids: () => ['a'], get: () => makeTask('a', 'done'), isSettled, active: () => true, onWaiting: (n) => calls.push(n) }, { pollMs: 5, totalCapMs: 50, monitor: { manager, identity: { taskId: 'lead', runId: 'r1' }, targetId: 't2' } })
    const r3 = await m.waitForChildTasks({ ids: () => ['missing'], get: () => undefined, isSettled, active: () => true, onWaiting: (n) => calls.push(n) }, { pollMs: 5, totalCapMs: 50, monitor: { manager, identity: { taskId: 'lead', runId: 'r1' }, targetId: 't3' } })
    assert.deepEqual([r1, r2, r3], ['inactive', 'settled', 'settled'])
    assert.deepEqual(calls, []); assert.equal(manager.isIdle(), true); assert.equal(clock.pending(), 0)
  }
  // 2) 等待后 settled（缩减 2 -> 1 -> 0）+ 单子单送达凭据闭环
  {
    const { clock, manager } = makeMgr(); const calls = []; let monId
    const map = new Map([['a', makeTask('a', 'running', 'ra1')], ['b', makeTask('b', 'running', 'rb1')]])
    const p = m.waitForChildTasks({ ids: () => [...map.keys()], get: (id) => map.get(id), isSettled, active: () => true, onWaiting: (n) => calls.push(n) }, { pollMs: 5, totalCapMs: 100, monitor: { manager, identity: { taskId: 'lead', runId: 'r1' }, targetId: 'batch', onOpened: (id) => { monId = id } } })
    assert.equal(manager.isIdle(), false); assert.deepEqual(calls, [2])
    map.set('b', makeTask('b', 'done', 'rb1')); clock.advance(5); assert.deepEqual(calls, [2, 1])
    map.set('a', makeTask('a', 'done', 'ra1')); clock.advance(5)
    assert.equal(await p, 'settled'); assert.deepEqual(calls, [2, 1, 0])
    assert.equal(manager.isIdle(), true); assert.equal(clock.pending(), 0); assert.ok(monId)
  }
  // 3) 等待后 woken / capped / inactive / shutdown 各出口均恰好释放一次槽位，且同毫秒优先级不误发多余心跳
  for (const mode of ['woken', 'capped', 'inactive', 'shutdown']) {
    const { clock, manager } = makeMgr(); const calls = []; const beats = []; let active = true; let wake = false; let monId
    const map = new Map([['c', makeTask('c', 'running', 'rc1')]])
    const p = m.waitForChildTasks({
      ids: () => ['c'], get: (id) => map.get(id), isSettled, active: () => active,
      wakeIf: () => wake, onWaiting: (n) => calls.push(n), onHeartbeat: (info) => beats.push(info.elapsedMs)
    }, { pollMs: 5, totalCapMs: 20, heartbeatMs: 20, monitor: { manager, identity: { taskId: 'lead', runId: `r_${mode}` }, targetId: `c_${mode}`, onOpened: (id) => { monId = id } } })
    assert.equal(manager.isIdle(), false)
    if (mode === 'woken') { wake = true; clock.advance(5) }
    else if (mode === 'capped') { clock.advance(20) }
    else if (mode === 'inactive') { active = false; clock.advance(5) }
    else { manager.dispose('shutdown') }
    const exit = await p
    assert.equal(exit, mode === 'shutdown' ? 'inactive' : mode)
    assert.deepEqual(calls, [1, 0], `${mode}: onWaiting 必须为 [1, 0] 恰好释放一次`)
    assert.equal(calls.filter((n) => n === 0).length, 1, `${mode}: 槽位恰好释放一次`)
    assert.equal(manager.isIdle(), true); assert.equal(clock.pending(), 0)
    if (mode === 'capped') {
      assert.deepEqual(beats, [], '触顶当轮不发多余心跳')
      assert.equal(manager.claimDelivery(monId), undefined, '触顶不生成送达凭据')
    }
  }
  // 4) 单子单终态自动绑定 targetRunId → H2 凭据核验闭环；以及 capped 后迟到终态补记与 NaN 预算防御
  {
    const { clock, manager } = makeMgr(); let monId
    const map = new Map([['inv', makeTask('inv', 'running', 'inv_run_1')]])
    const p = m.waitForChildTasks({ ids: () => ['inv'], get: (id) => map.get(id), isSettled, active: () => true }, { pollMs: 5, totalCapMs: Number.NaN, monitor: { manager, identity: { taskId: 'lead', runId: 'r_inv' }, targetId: 'inv', onOpened: (id) => { monId = id } } })
    map.set('inv', makeTask('inv', 'done', 'inv_run_1')); clock.advance(5)
    assert.equal(await p, 'settled')
    const receipt = manager.claimDelivery(monId, 'inv_run_1')
    assert.ok(receipt && receipt.targetRunId === 'inv_run_1')
    assert.equal(manager.confirmDelivery(receipt, { currentTargetRunId: 'inv_run_2' }), false)
    assert.equal(manager.confirmDelivery(receipt, { currentTargetRunId: 'inv_run_1' }), true)
    // B3：运行中自动绑定首个实际子运行 runId，触顶后独立换代 runId 不得补记/领证；仅明确自动重试换绑可承接
    let capId
    const pCap = m.waitForChildTasks({ ids: () => ['slow'], get: () => makeTask('slow', 'running', 'slow_run_1'), isSettled, active: () => true }, { pollMs: 5, totalCapMs: 10, monitor: { manager, identity: { taskId: 'lead', runId: 'r_cap' }, targetId: 'slow', deliveryObligation: true, onOpened: (id) => { capId = id } } })
    clock.advance(10); assert.equal(await pCap, 'capped')
    assert.equal(manager.get(capId).target.runId, 'slow_run_1', '运行中首次观察到的子运行必须绑定到 target.runId')
    manager.settleTarget(capId, 'succeeded')
    assert.equal(manager.get(capId).lateTargetOutcome, undefined, '已绑定 target.runId 的监测拒绝匿名（undefined）迟到终态')
    manager.settleTarget(capId, 'succeeded', 'independent_replacement')
    assert.equal(manager.get(capId).lateTargetOutcome, undefined, '独立换代 runId 不得补记到已绑定 original 的旧监测')
    assert.equal(manager.claimDelivery(capId, 'independent_replacement'), undefined)
    assert.equal(manager.rebindTargetRunId(capId, 'wrong_prev', 'slow_run_retry'), false)
    assert.equal(manager.rebindTargetRunId(capId, 'slow_run_1', 'slow_run_retry'), true)
    manager.settleTarget(capId, 'succeeded', 'slow_run_retry')
    const lateReceipt = manager.claimDelivery(capId, 'slow_run_retry')
    assert.ok(lateReceipt && lateReceipt.late === true && lateReceipt.targetRunId === 'slow_run_retry')
    assert.equal(manager.confirmDelivery(lateReceipt, { currentTargetRunId: 'slow_run_retry' }), true)
    assert.equal(manager.forget(capId), true)
    // 委派批量等待（targetId 为批次键而非具体子单 id）：单队员自动重试换 runId 不得误判 superseded
    let batchRun = 'worker_run_1'; let batchStatus = 'running'
    const pBatch = m.waitForChildTasks(
      { ids: () => ['worker_1'], get: () => makeTask('worker_1', batchStatus, batchRun), isSettled, active: () => true },
      { pollMs: 5, totalCapMs: 100, monitor: { manager, identity: { taskId: 'lead', runId: 'r_batch' }, targetId: 'delegate-wait:lead' } }
    )
    batchRun = 'worker_run_2'; clock.advance(5)
    batchStatus = 'done'; clock.advance(5)
    assert.equal(await pBatch, 'settled', '委派批量等待不得把单队员 runId 绑定到批次监测并误触 superseded')
  }
  // 5) H3 / H4：采样异常零递归重入、首次 onWaiting(1) 部分生效抛错仍归零、心跳异常、onOpened 异常与在途降级均归槽
  {
    // 心跳回调抛错 → 立刻退出并归槽
    const { clock, manager } = makeMgr(); const calls = []
    const beatErr = new Error('heartbeat-boom')
    const pBeat = m.waitForChildTasks({
      ids: () => ['h'], get: () => makeTask('h', 'running'), isSettled, active: () => true,
      onWaiting: (n) => calls.push(n), onHeartbeat: () => { throw beatErr }
    }, { pollMs: 5, heartbeatMs: 5, totalCapMs: 1000, monitor: { manager, identity: { taskId: 'lead', runId: 'r_hb' }, targetId: 'h' } })
    clock.advance(5)
    let caught
    try { await pBeat } catch (err) { caught = err }
    assert.equal(caught, beatErr); assert.deepEqual(calls, [1, 0]); assert.equal(manager.isIdle(), true); assert.equal(clock.pending(), 0)
    // H4-a：read/wakeIf 抛错 → 立刻终止且零递归重入（不得触发 >2 次读取或 RangeError），并归槽
    const r2 = makeMgr(); const calls2 = []; let shouldThrow = false; let idReads = 0
    const readErr = new Error('wake-boom')
    const pRead = m.waitForChildTasks({
      ids: () => { idReads++; return ['r'] }, get: () => makeTask('r', 'running'), isSettled, active: () => true,
      wakeIf: () => { if (shouldThrow) throw readErr; return false }, onWaiting: (n) => calls2.push(n)
    }, { pollMs: 5, totalCapMs: 1000, monitor: { manager: r2.manager, identity: { taskId: 'lead', runId: 'r_rd' }, targetId: 'r' } })
    shouldThrow = true; r2.clock.advance(5)
    let caught2
    try { await pRead } catch (err) { caught2 = err }
    assert.equal(caught2, readErr); assert.equal(idReads, 2, '异常释放不得递归重入 read()'); assert.deepEqual(calls2, [1, 0]); assert.equal(r2.manager.isIdle(), true); assert.equal(r2.clock.pending(), 0)
    // H4-a2：内核级重入守卫直测——不依赖 child-wait 适配层，read() 内同步调用 handle.release() 也不得递归重入
    {
      const errors = []; const clockDir = m.createManualMonitorClock()
      const mgrDir = new m.MonitorManager({ clock: clockDir, hostInstanceId: 'reentry', mode: { default: 'enforce' }, onError: (e) => errors.push(e) })
      let directReads = 0; let dirHandle
      dirHandle = mgrDir.open({
        kind: 'child-task', identity: { taskId: 'lead', runId: 'r_dir' }, target: { type: 'child-task', id: 'dir' }, authority: 'owner',
        budgets: { pollMs: 5, totalMs: 100 },
        read: () => { directReads++; if (directReads === 2) { dirHandle.release('disposed'); throw new Error('direct-boom') } return { callerActive: true, settled: false, outcome: 'running' } }
      })
      clockDir.advance(5)
      assert.equal(directReads, 2, '内核 release() 在 evaluate 回调内不得递归重入 runEvaluation')
      assert.equal(dirHandle.snapshot().end?.exit, 'released')
      assert.equal(errors.some((e) => e instanceof RangeError), false, '不得出现栈溢出 RangeError')
    }
    // H4-b：首次 onWaiting(1) 部分生效后抛错 → finally 必须回调 onWaiting(0) 归零，且保留原始异常
    const r2b = makeMgr(); const calls2b = []
    const partialErr = new Error('partial-suspend')
    let caught2b
    try {
      await m.waitForChildTasks({
        ids: () => ['p'], get: () => makeTask('p', 'running'), isSettled, active: () => true,
        onWaiting: (n) => { calls2b.push(n); if (n === 1) throw partialErr }
      }, { pollMs: 5, totalCapMs: 1000, monitor: { manager: r2b.manager, identity: { taskId: 'lead', runId: 'r_p' }, targetId: 'p' } })
    } catch (err) { caught2b = err }
    assert.equal(caught2b, partialErr); assert.deepEqual(calls2b, [1, 0], '首次 onWaiting(1) 抛错也必须回调 0 归槽'); assert.equal(r2b.manager.isIdle(), true); assert.equal(r2b.clock.pending(), 0)
    // onOpened 抛错 → 句柄在 finally 清理，不遗留活跃监测；降级到局部管理器时不向宿主回传局部 ID（H6）
    const r3 = makeMgr(); const calls3 = []
    const openErr = new Error('opened-boom')
    let caught3
    try {
      await m.waitForChildTasks({ ids: () => ['o'], get: () => makeTask('o', 'running'), isSettled, active: () => true, onWaiting: (n) => calls3.push(n) },
        { pollMs: 5, totalCapMs: 1000, monitor: { manager: r3.manager, identity: { taskId: 'lead', runId: 'r_op' }, targetId: 'o', onOpened: () => { throw openErr } } })
    } catch (err) { caught3 = err }
    assert.equal(caught3, openErr); assert.deepEqual(calls3, []); assert.equal(r3.manager.isIdle(), true); assert.equal(r3.clock.pending(), 0)
    // H6：外部管理器处于 off/shadow 降级时，局部 fallback 不得把内部 ID 传给 onOpened
    r3.manager.setMode({ default: 'off' })
    let leakedId
    const fallbackExit = await m.waitForChildTasks({ ids: () => ['f'], get: () => makeTask('f', 'done'), isSettled, active: () => true },
      { pollMs: 5, totalCapMs: 100, clock: r3.clock, monitor: { manager: r3.manager, identity: { taskId: 'lead', runId: 'r_fb' }, targetId: 'f', onOpened: (id) => { leakedId = id } } })
    assert.equal(fallbackExit, 'settled'); assert.equal(leakedId, undefined, '局部 fallback 不得把内部 ID 泄漏给宿主 onOpened')
    // 在途降级 setMode→shadow → 立刻解除等待并归槽（不挂死到关机）
    const r4 = makeMgr(); const calls4 = []
    const pDown = m.waitForChildTasks({
      ids: () => ['d'], get: () => makeTask('d', 'running'), isSettled, active: () => true, onWaiting: (n) => calls4.push(n)
    }, { pollMs: 5, totalCapMs: 1000, monitor: { manager: r4.manager, identity: { taskId: 'lead', runId: 'r_dn' }, targetId: 'd' } })
    assert.deepEqual(calls4, [1])
    r4.manager.setMode({ default: 'shadow' })
    assert.equal(await pDown, 'inactive')
    assert.deepEqual(calls4, [1, 0]); assert.equal(r4.manager.isIdle(), true); assert.equal(r4.clock.pending(), 0)
  }
})
test('dispatch-ack-monitor-contract', ['dispatch-ack-cancel'], async (m) => {
  // 干净包 + 假时钟覆盖 dispatch-ack 全部契约：含 M3 零窗口兼容、超窗绝不取消原执行、迟到终态归原记录
  const clock = m.createManualMonitorClock()
  const manager = new m.MonitorManager({ clock, hostInstanceId: 'da', mode: { default: 'off', kinds: { 'dispatch-ack': 'enforce' } } })
  // 1) 窗口内 resolve（含 null）与 reject 原样返回，不留定时器
  assert.equal(await m.raceDispatchAck(Promise.resolve('child-1'), 20, { manager, identity: { taskId: 'lead', runId: 'r1' }, targetId: 'd1' }), 'child-1')
  assert.equal(await m.raceDispatchAck(Promise.resolve(null), 20, { manager, identity: { taskId: 'lead', runId: 'r1' }, targetId: 'd2' }), null)
  const boom = new Error('boom')
  let caught
  try { await m.raceDispatchAck(Promise.reject(boom), 20, { manager, identity: { taskId: 'lead', runId: 'r1' }, targetId: 'd3' }) } catch (err) { caught = err }
  assert.equal(caught, boom); assert.equal(manager.isIdle(), true); assert.equal(clock.pending(), 0)
  // 1b) M3：windowMs=0 时已兑现 / 已拒绝 Promise 仍原样返回与抛出；未决 Promise 才按宏任务定时触顶
  assert.equal(await m.raceDispatchAck(Promise.resolve(42), 0, { manager, identity: { taskId: 'lead', runId: 'r0' }, targetId: 'd0-ok' }), 42)
  const zeroErr = new Error('zero-reject')
  let zeroCaught
  try { await m.raceDispatchAck(Promise.reject(zeroErr), 0, { manager, identity: { taskId: 'lead', runId: 'r0' }, targetId: 'd0-err' }) } catch (err) { zeroCaught = err }
  assert.equal(zeroCaught, zeroErr)
  const zeroPending = m.raceDispatchAck(new Promise(() => {}), 0, { manager, identity: { taskId: 'lead', runId: 'r0' }, targetId: 'd0-cap' })
  clock.advance(0)
  assert.equal(await zeroPending, undefined)
  // 2) 超窗返回 undefined 且绝不取消原执行（含可取消柄探测）；事后完成记为迟到终态
  let finishWork; let abortWork; let workCompleted = false; let workCancelled = false; let monId
  const slowWork = new Promise((resolve, reject) => { finishWork = resolve; abortWork = reject }).then((v) => { workCompleted = true; return v })
  slowWork.cancel = () => { workCancelled = true; abortWork(new Error('work-aborted-by-ack-timeout')) }
  const pendingAck = m.raceDispatchAck(slowWork, 15, { manager, identity: { taskId: 'lead', runId: 'r1' }, targetId: 'd4', onOpened: (id) => { monId = id } })
  assert.equal(manager.isIdle(), false)
  clock.advance(15)
  assert.equal(await pendingAck, undefined)
  assert.equal(workCancelled, false, '快答触顶绝不得取消原建单工作')
  assert.equal(workCompleted, false)
  assert.equal(manager.isIdle(), true); assert.equal(clock.pending(), 0)
  assert.equal(manager.get(monId).end.exit, 'capped'); assert.equal(manager.get(monId).end.reasonCode, 'total-cap')
  assert.equal(manager.claimDelivery(monId), undefined)
  finishWork('created-late')
  assert.equal(await slowWork, 'created-late')
  assert.equal(workCompleted, true)
  assert.equal(manager.get(monId).lateTargetOutcome, 'succeeded')
  // 3) 关机释放快答窗口返回 undefined，零残留定时器
  const never = new Promise(() => {})
  const shutdownAck = m.raceDispatchAck(never, 100, { manager, identity: { taskId: 'lead', runId: 'r1' }, targetId: 'd5' })
  manager.dispose('shutdown')
  assert.equal(await shutdownAck, undefined); assert.equal(clock.pending(), 0)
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
  // M4 / B1 / H1：真实 TaskRunner 端到端闭环——拒领禁发禁盖戳、目标换代/消失拒签、发送失败释放后可重试且不写假「已回灌」、父运行换代不劫持新运行挂起
  {
    const runnerOut = path.join(temp, 'runner.cjs')
    const storeOut = path.join(temp, 'store.cjs')
    const serviceOut = path.join(temp, 'service.cjs')
    await Promise.all([
      build({ entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: runnerOut, logLevel: 'silent' }),
      build({ entryPoints: [path.resolve('src/main/store.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: storeOut, logLevel: 'silent' }),
      build({ entryPoints: [path.resolve('src/main/task-service.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: serviceOut, logLevel: 'silent' })
    ])
    const { TaskRunner } = (await import(pathToFileURL(runnerOut).href)).default
    const { TaskStore } = (await import(pathToFileURL(storeOut).href)).default
    const { TaskService } = (await import(pathToFileURL(serviceOut).href)).default
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    const waitUntil = async (label, pred, ms = 6000, debug) => {
      const t0 = Date.now()
      while (Date.now() - t0 < ms) { const v = pred(); if (v) return v; await sleep(5) }
      throw new Error(`Runner E2E timeout: ${label}${debug ? ' | ' + debug() : ''}`)
    }
    const makeEnv = async (onTurn) => {
      const dir = await mkdtemp(path.join(temp, 'runner-e2e-'))
      const store = new TaskStore(dir)
      const service = new TaskService({ store })
      const sent = []
      const backend = {
        id: 'fake', label: 'fake', supportsResume: true,
        async probe() { return { ok: true, detail: '' } },
        async start({ prompt, resumeSessionId, events: raw, turn }) {
          let active = turn
          if (resumeSessionId) sent.push(prompt)
          const fire = (text, ok = true, error) => {
            if (ok) raw.onEvent({ ts: Date.now(), kind: 'final', text }, active)
            raw.onTurnEnd(ok ? { ok: true, response: text } : { ok: false, response: '', error: error ?? 'turn-failed' }, active)
          }
          setTimeout(() => onTurn({ kind: resumeSessionId ? 'send' : 'start', prompt, fire, sent }), 5)
          return {
            sessionId: `sess_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true,
            async send(content, nextTurn) {
              active = nextTurn; sent.push(content)
              setTimeout(() => onTurn({ kind: 'send', prompt: content, fire, sent }), 5)
            },
            async stop() {}, async close() {}
          }
        }
      }
      const runner = new TaskRunner(store, new Map([['fake', backend]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
      runner.attachTeam(() => [
        { id: 'lead', name: 'Lead', backend: 'fake', role: '领队', subordinates: ['sub'] },
        { id: 'sub', name: 'Sub', backend: 'fake', role: '队员' }
      ])
      runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
      return { dir, store, service, runner, sent }
    }
    // 1) 发送失败释放凭据且不写「调查结果已回灌」，随后 followUp 重试成功并盖戳；并发占证时 followUp 拒发拒盖戳
    {
      let failFirstFeedback = true
      const env = await makeEnv(({ kind, prompt, fire }) => {
        if (kind === 'start' && prompt.includes('只读调查')) { fire('E2E_REPORT_BODY'); return }
        if (kind === 'start') { fire('<investigate to="Sub">inspect</investigate>'); return }
        if (failFirstFeedback && prompt.includes('E2E_REPORT_BODY')) { failFirstFeedback = false; fire('', false, 'injected-send-failure'); return }
        fire('LEADER_ACK_OK')
      })
      env.runner.attachInvestigate(env.runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 5000 }))
      const lead = env.service.create({ title: 'b1-retry', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      env.runner.enqueue(lead)
      await waitUntil('first run failed on sendTurn error', () => env.store.get(lead.id)?.status === 'failed')
      const child = env.store.list().find((t) => t.parentTaskId === lead.id)
      assert.ok(child && child.status === 'done')
      assert.equal(child.delegateDeliveredAt, undefined, '回灌发送失败绝不得盖送达戳')
      assert.equal(env.store.readEvents(lead.id).some((e) => (e.text ?? '').includes('调查结果已回灌')), false, '回灌发送失败绝不得落「调查结果已回灌」留痕')
      const mon = env.runner.monitorManager.list('child-task').find((s) => s.target.id === child.id)
      assert.ok(mon && mon.delivered === false && mon.deliveryClaimed === false, '发送失败后凭据必须已释放可重试')
      // 先人为抢占凭据，验证 followUp 领证被拒时既不发迟到正文也不盖送达戳
      const stolen = env.runner.monitorManager.claimDelivery(mon.monitorId, child.runId)
      assert.ok(stolen)
      const blockedFollow = await env.runner.followUp(lead.id, 'check-while-claimed')
      assert.equal(blockedFollow.ok, true)
      assert.equal(env.sent.at(-1).includes('E2E_REPORT_BODY'), false, '领证被拒时禁止发送迟到正文')
      assert.equal(env.store.get(child.id)?.delegateDeliveredAt, undefined, '领证被拒时禁止写持久送达戳')
      // 释放凭据后下一次 followUp 成功补送并盖戳
      assert.equal(env.runner.monitorManager.releaseDelivery(stolen), true)
      const okFollow = await env.runner.followUp(lead.id, 'retry-after-release')
      assert.equal(okFollow.ok, true)
      assert.equal(env.sent.at(-1).includes('E2E_REPORT_BODY'), true, '释放凭据后下次追问成功补送')
      assert.equal(typeof env.store.get(child.id)?.delegateDeliveredAt, 'number', '补送成功后盖送达戳')
      assert.equal(env.runner.monitorManager.get(mon.monitorId)?.delivered, true)
      await env.runner.shutdown()
    }
    // 2) B1 目标换代/消失：回灌发送期间子单 runId 变化或记录被删 → confirmDelivery 拒签、绝不把旧报告盖到新运行上
    {
      let childIdForMutate
      const env = await makeEnv(({ kind, prompt, fire }) => {
        if (kind === 'start' && prompt.includes('只读调查')) { fire('SWAP_REPORT_V1'); return }
        if (kind === 'start') { fire('<investigate to="Sub">swap</investigate>'); return }
        // 模拟发送回灌期间子单被续聊成新 runId
        if (childIdForMutate) env.store.update(childIdForMutate, { runId: 'run_child_v2_new' })
        fire('LEADER_DONE_AFTER_SWAP')
      })
      env.runner.attachInvestigate(env.runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 5000 }))
      const lead = env.service.create({ title: 'b1-swap', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      env.runner.enqueue(lead)
      await waitUntil('child created', () => {
        const c = env.store.list().find((t) => t.parentTaskId === lead.id)
        if (c) childIdForMutate = c.id
        return c
      })
      await waitUntil('leader done', () => env.store.get(lead.id)?.status === 'done')
      assert.equal(env.store.get(childIdForMutate)?.runId, 'run_child_v2_new')
      assert.equal(env.store.get(childIdForMutate)?.delegateDeliveredAt, undefined, '目标换代后绝不得把旧报告盖章到新 runId')
      assert.equal(env.store.readEvents(lead.id).some((e) => (e.text ?? '').includes('调查结果已回灌')), false, '核验拒签后不得写「调查结果已回灌」')
      await env.runner.shutdown()
    }
    // 2b) B1 目标消失：回灌发送期间子单被删除（latestRunId=undefined）→ confirmDelivery 必须拒签，不得当免核验放行
    {
      let childIdToDelete
      const env = await makeEnv(({ kind, prompt, fire }) => {
        if (kind === 'start' && prompt.includes('只读调查')) { fire('VANISH_REPORT'); return }
        if (kind === 'start') { fire('<investigate to="Sub">vanish</investigate>'); return }
        if (childIdToDelete) env.store.delete(childIdToDelete)
        fire('LEADER_DONE_AFTER_DELETE')
      })
      env.runner.attachInvestigate(env.runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 5000 }))
      const lead = env.service.create({ title: 'b1-delete', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      env.runner.enqueue(lead)
      await waitUntil('child created for delete', () => {
        const c = env.store.list().find((t) => t.parentTaskId === lead.id)
        if (c) childIdToDelete = c.id
        return c
      })
      await waitUntil('leader done after delete', () => env.store.get(lead.id)?.status === 'done')
      const mon = env.runner.monitorManager.list('child-task').find((s) => s.target.id === childIdToDelete)
      assert.ok(mon && mon.delivered === false && mon.deliveryClaimed === false, '目标消失（undefined）不得绕过核验盖章，且凭据必须释放')
      assert.equal(env.store.readEvents(lead.id).some((e) => (e.text ?? '').includes('调查结果已回灌')), false, '目标消失拒签后不得写「调查结果已回灌」')
      await env.runner.shutdown()
    }
    // 3) H1 父运行换代：建单返回期间父任务已换新运行，旧调查绝不借新运行挂起/写回执
    {
      const env = await makeEnv(({ prompt, fire }) => {
        if (prompt.includes('只读调查')) return // 保持运行
        // 父运行保持运行，等待测试主动换代
      })
      let releaseSpawn
      const origSpawn = env.runner.spawnInvestigateChild.bind(env.runner)
      env.runner.spawnInvestigateChild = async (tid, call) => {
        await new Promise((r) => { releaseSpawn = r })
        return origSpawn(tid, call)
      }
      const lead = env.service.create({ title: 'h1-parent-swap', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      env.runner.enqueue(lead)
      await waitUntil('lead running', () => env.store.get(lead.id)?.status === 'running')
      const handler = env.runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 5000 })
      const stalePromise = handler({ sourceTaskId: lead.id, call: { to: 'Sub', prompt: 'check' }, depth: 0 })
      await waitUntil('spawn entered', () => !!releaseSpawn)
      // 取消旧运行并拉起新运行（换代）
      await env.runner.cancel(lead.id)
      const secondRun = env.runner.followUp(lead.id, 'new-generation', { wait: false })
      await waitUntil('second run running', () => env.store.get(lead.id)?.status === 'running')
      releaseSpawn()
      const staleReceipt = await stalePromise
      assert.equal(staleReceipt, null, '建单期间父运行换代，旧调查必须以 null 退出')
      assert.equal(env.store.get(lead.id)?.suspended, undefined, '旧调查绝不得借新运行挂起')
      await env.runner.cancel(lead.id); await secondRun; await env.runner.shutdown()
    }
    // 4) B3：调查原运行触顶后，独立换代的新运行绝不得借旧监测补记终态、领证发送或盖戳
    {
      let finishOriginalChild
      const env = await makeEnv(({ kind, prompt, fire }) => {
        if (kind === 'start' && prompt.includes('只读调查')) { finishOriginalChild = fire; return }
        if (kind === 'start') { fire('<investigate to="Sub">cap-then-replace</investigate>'); return }
        fire('LEADER_DONE')
      })
      env.runner.attachInvestigate(env.runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 25 }))
      const lead = env.service.create({ title: 'b3-replace', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      env.runner.enqueue(lead)
      await waitUntil('b3 capped leader done', () => env.store.get(lead.id)?.status === 'done')
      const child = env.store.list().find((t) => t.parentTaskId === lead.id)
      assert.ok(child && child.runId)
      const originalRunId = child.runId
      const mon = env.runner.monitorManager.list('child-task').find((s) => s.target.id === child.id)
      assert.ok(mon && mon.end?.exit === 'capped' && mon.target.runId === originalRunId, '触顶监测必须已绑定首个实际子运行')
      // 模拟原运行被独立新运行替换并产出新结果
      env.store.update(child.id, { status: 'done', runId: 'run_independent_replacement', result: 'STOLEN_REPLACEMENT_REPORT', endedAt: Date.now() })
      const fu = await env.runner.followUp(lead.id, 'after-replacement')
      assert.equal(fu.ok, true)
      assert.equal(env.sent.at(-1).includes('STOLEN_REPLACEMENT_REPORT'), false, '旧监测绝不得认领并发送独立换代运行的结果')
      assert.equal(env.store.get(child.id)?.delegateDeliveredAt, undefined, '独立换代运行绝不得被旧监测盖戳')
      assert.equal(env.runner.monitorManager.get(mon.monitorId)?.delivered, false)
      void finishOriginalChild
      await env.runner.shutdown()
    }
    // 5) B4：followUp 异步分诊期间子单被删除或换代，发前复验必须拦住旧正文、绝不发给后端
    {
      let childFire
      const dir = await mkdtemp(path.join(temp, 'runner-b4-'))
      const store = new TaskStore(dir)
      const service = new TaskService({ store })
      const sent = []
      const backend = {
        id: 'fake', label: 'fake', supportsResume: true, thinkingSwitchMode: 'per-turn',
        async probe() { return { ok: true, detail: '' } },
        async start({ prompt, resumeSessionId, events: raw, turn }) {
          let active = turn
          if (resumeSessionId) sent.push(prompt)
          const fire = (text) => { raw.onEvent({ ts: Date.now(), kind: 'final', text }, active); raw.onTurnEnd({ ok: true, response: text }, active) }
          setTimeout(() => {
            if (!resumeSessionId && prompt.includes('只读调查')) { childFire = fire; return }
            if (!resumeSessionId) { fire('<investigate to="Sub">triage-race</investigate>'); return }
            fire('RESUMED_OK')
          }, 5)
          return {
            sessionId: `sess_b4_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true,
            async send(content, nextTurn) { active = nextTurn; sent.push(content); setTimeout(() => fire('SENT_OK'), 5) },
            async stop() {}, async close() {}
          }
        }
      }
      const runner = new TaskRunner(store, new Map([['fake', backend]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
      runner.attachTeam(() => [
        { id: 'lead', name: 'Lead', backend: 'fake', role: '领队', thinking: 'auto', subordinates: ['sub'] },
        { id: 'sub', name: 'Sub', backend: 'fake', role: '队员' }
      ])
      runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
      runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 25 }))
      const lead = service.create({ title: 'b4-triage', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      runner.enqueue(lead)
      await waitUntil('b4 capped leader done', () => store.get(lead.id)?.status === 'done')
      const child = store.list().find((t) => t.parentTaskId === lead.id)
      assert.ok(child && childFire)
      childFire('LATE_STALE_REPORT_BEFORE_TRIAGE')
      await waitUntil('b4 child done', () => store.get(child.id)?.status === 'done')
      // 分诊异步期间将子单换代，验证 send 前同步复验拦截旧正文
      runner.attachTriage(async () => {
        store.update(child.id, { runId: 'run_swapped_during_triage' })
        return { ok: true, decision: { level: 'medium', reason: 'test' } }
      })
      const fu = await runner.followUp(lead.id, 'continue-after-triage')
      assert.equal(fu.ok, true)
      assert.equal(sent.at(-1).includes('LATE_STALE_REPORT_BEFORE_TRIAGE'), false, '分诊期间换代后，发前复验必须拦住旧迟到正文')
      assert.equal(store.get(child.id)?.delegateDeliveredAt, undefined)
      await runner.shutdown()
    }
    // 6) H6：宿主管理器降级为 off/shadow 后，局部 fallback 不泄漏 ID，完整 Runner 调查回灌照常送达不被吞
    {
      const env = await makeEnv(({ kind, prompt, fire }) => {
        if (kind === 'start' && prompt.includes('只读调查')) { fire('DOWNGRADED_OK_REPORT'); return }
        if (kind === 'start') { fire('<investigate to="Sub">downgraded</investigate>'); return }
        fire('LEADER_USED_DOWNGRADED_REPORT')
      })
      env.runner.monitorManager.setMode({ default: 'off' })
      env.runner.attachInvestigate(env.runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 5000 }))
      const lead = env.service.create({ title: 'h6-downgrade', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      env.runner.enqueue(lead)
      await waitUntil('h6 leader done', () => env.store.get(lead.id)?.status === 'done')
      const child = env.store.list().find((t) => t.parentTaskId === lead.id)
      assert.equal(env.store.get(lead.id)?.result, 'LEADER_USED_DOWNGRADED_REPORT', '降级后正常调查回灌不得被吞')
      assert.equal(env.sent.some((p) => p.includes('DOWNGRADED_OK_REPORT')), true)
      assert.equal(typeof child?.delegateDeliveredAt, 'number')
      await env.runner.shutdown()
    }
    // 7) B3 合法自动重试 E2E：调查子单首跑 429 瞬态失败 → 自动重试换绑 target.runId → 重试成功报告照常送达领队
    {
      let childAttempts = 0
      const dir = await mkdtemp(path.join(temp, 'runner-b3-retry-'))
      const store = new TaskStore(dir)
      const service = new TaskService({ store })
      const sent = []
      const backend = {
        id: 'fake', label: 'fake', supportsResume: true,
        async probe() { return { ok: true, detail: '' } },
        async start({ prompt, resumeSessionId, events: raw, turn }) {
          let active = turn
          const fire = (ok, text, err) => {
            if (ok) raw.onEvent({ ts: Date.now(), kind: 'final', text }, active)
            raw.onTurnEnd(ok ? { ok: true, response: text } : { ok: false, response: '', error: err }, active)
          }
          setTimeout(() => {
            if (prompt.includes('只读调查') || resumeSessionId) {
              if (prompt.includes('只读调查') || childAttempts === 1) {
                childAttempts++
                if (childAttempts === 1) { fire(false, '', '429 Too Many Requests'); return }
                fire(true, 'RETRY_SUCCEEDED_REPORT'); return
              }
            }
            if (!resumeSessionId) { fire(true, '<investigate to="Sub">transient-retry</investigate>'); return }
            fire(true, 'RESUMED')
          }, 5)
          return {
            sessionId: `sess_retry_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true,
            async send(content, nextTurn) { active = nextTurn; sent.push(content); setTimeout(() => fire(true, 'LEADER_GOT_RETRY_REPORT'), 5) },
            async stop() {}, async close() {}
          }
        }
      }
      const runner = new TaskRunner(store, new Map([['fake', backend]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 1, retryBackoffMs: 10 }))
      runner.attachTeam(() => [
        { id: 'lead', name: 'Lead', backend: 'fake', role: '领队', subordinates: ['sub'] },
        { id: 'sub', name: 'Sub', backend: 'fake', role: '队员' }
      ])
      runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
      runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 5000 }))
      const lead = service.create({ title: 'b3-auto-retry', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      runner.enqueue(lead)
      await waitUntil('b3 auto-retry leader done', () => store.get(lead.id)?.status === 'done')
      const child = store.list().find((t) => t.parentTaskId === lead.id)
      assert.equal(childAttempts, 2, '调查子单应经历首次失败与一次自动重试')
      assert.equal(store.get(lead.id)?.result, 'LEADER_GOT_RETRY_REPORT', '自动重试换绑后的调查报告必须正常送达领队')
      assert.equal(sent.some((p) => p.includes('RETRY_SUCCEEDED_REPORT')), true)
      assert.equal(typeof child?.delegateDeliveredAt, 'number')
      await runner.shutdown()
    }
    // 8) H5 / H6 混合模式 shadow/observer 零干扰：shadow 下的 child-task 观察记录不得阻断 followUp 迟到回灌
    {
      let childFire
      const env = await makeEnv(({ kind, prompt, fire }) => {
        if (kind === 'start' && prompt.includes('只读调查')) { childFire = fire; return }
        if (kind === 'start') { fire('<investigate to="Sub">shadow-observer</investigate>'); return }
        fire('LEADER_AFTER_SHADOW')
      })
      env.runner.monitorManager.setMode({ default: 'shadow' })
      env.runner.attachInvestigate(env.runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 25 }))
      const lead = env.service.create({ title: 'h5-shadow-late', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      env.runner.enqueue(lead)
      await waitUntil('h5 shadow capped leader done', () => env.store.get(lead.id)?.status === 'done')
      const child = env.store.list().find((t) => t.parentTaskId === lead.id)
      assert.ok(child && childFire)
      // 注入一条针对同一 child 的 shadow 观察记录，确认它绝不会吞掉或拦截后续迟到回灌
      env.runner.monitorManager.open({
        kind: 'child-task',
        identity: { taskId: lead.id, runId: lead.runId },
        target: { type: 'child-task', id: child.id },
        authority: 'observer'
      })
      childFire('SHADOW_NON_BLOCKED_LATE_REPORT')
      await waitUntil('h5 shadow child done', () => env.store.get(child.id)?.status === 'done')
      const fu = await env.runner.followUp(lead.id, 'continue-under-shadow')
      assert.equal(fu.ok, true)
      assert.equal(env.sent.at(-1).includes('SHADOW_NON_BLOCKED_LATE_REPORT'), true, 'shadow 观察记录绝不得吞掉迟到调查回灌')
      assert.equal(typeof env.store.get(child.id)?.delegateDeliveredAt, 'number')
      await env.runner.shutdown()
    }
    // 9) 门 4 反例：排队未启动子单触顶→取消（无 runId 失败回执）→ 发送期间人工重跑 → 旧凭据拒签，绝不给新运行盖送达戳
    {
      const dir = await mkdtemp(path.join(temp, 'runner-g4-unstarted-'))
      const store = new TaskStore(dir)
      const service = new TaskService({ store })
      let releaseFeedbackSend
      let feedbackSendEntered
      const feedbackReady = new Promise((r) => { feedbackSendEntered = r })
      const backend = {
        id: 'fake', label: 'fake', supportsResume: true,
        async probe() { return { ok: true, detail: '' } },
        async start({ prompt, events: raw, turn }) {
          let active = turn
          const fire = (text) => { raw.onEvent({ ts: Date.now(), kind: 'final', text }, active); raw.onTurnEnd({ ok: true, response: text }, active) }
          setTimeout(() => {
            if (prompt === 'HOLD_WORKER_SLOT' || prompt.includes('只读调查')) return
            fire('<investigate to="Sub">queued-cancel-race</investigate>')
          }, 5)
          return {
            sessionId: `sess_g4_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true,
            async send(_content, nextTurn) {
              active = nextTurn
              feedbackSendEntered()
              await new Promise((r) => { releaseFeedbackSend = r })
              fire('LEADER_AFTER_UNSTARTED_FAIL')
            },
            async stop() {}, async close() {}
          }
        }
      }
      // workerConcurrency: 1 被在途子单占满，使调查子单真实停留在 queued（runId=undefined）
      const runner = new TaskRunner(store, new Map([['fake', backend]]), () => ({ concurrency: 2, workerConcurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
      runner.attachTeam(() => [
        { id: 'lead', name: 'Lead', backend: 'fake', role: '领队', subordinates: ['sub'] },
        { id: 'sub', name: 'Sub', backend: 'fake', role: '队员' }
      ])
      runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
      const lead = service.create({ title: 'g4-unstarted-cancel', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      // 占住唯一的 worker 槽位，使调查子单真实停留在 queued（runId=undefined）
      const blocker = service.createChildTask({ title: 'slot-blocker', prompt: 'HOLD_WORKER_SLOT', workdir: '', backend: 'fake', agentId: 'sub', parentTaskId: lead.id, workerIndex: 99 })
      runner.enqueue(blocker)
      await waitUntil('blocker running', () => store.get(blocker.id)?.status === 'running')
      runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 5000, totalCapMs: 5000 }))
      runner.enqueue(lead)
      await waitUntil('g4 inv child queued', () => {
        const inv = store.list().find((t) => t.investigation === true && t.parentTaskId === lead.id)
        return !!inv && runner.monitorManager.list('child-task').some((s) => s.target.id === inv.id)
      })
      const invChild = store.list().find((t) => t.investigation === true && t.parentTaskId === lead.id)
      assert.equal(invChild.status, 'queued')
      assert.equal(invChild.runId, undefined)
      // 取消排队未启动子单 → 形成无 runId 失败回执并进入 completeInvestigates.send
      await runner.cancel(invChild.id)
      await feedbackReady
      const beforeRestart = store.get(invChild.id)
      assert.equal(beforeRestart.status, 'cancelled')
      assert.equal(beforeRestart.runId, undefined)
      // 发送期间人工重跑：子单获得新 runId 并完成
      runner.sealInvestigationTask(invChild.id)
      store.update(invChild.id, { status: 'done', runId: 'run_manual_after_cancel', endedAt: Date.now() + 100, result: 'MANUAL_NEW_REPORT' })
      releaseFeedbackSend()
      await waitUntil('g4 leader done', () => store.get(lead.id)?.status === 'done')
      assert.equal(store.get(invChild.id)?.delegateDeliveredAt, undefined, '无 runId 旧取消回执绝不得给发送期间人工重跑的新运行盖送达戳')
      await runner.cancel(blocker.id)
      await runner.shutdown()
    }
    // 10) B3 反例：触顶前取消（含 runner.cancel 与看板 tasks:move 走 sealInvestigationTask）并在下次轮询前人工重跑，绝不得把人工运行当首跑绑定
    {
      for (const via of ['runner-cancel', 'kanban-move']) {
        const dir = await mkdtemp(path.join(temp, `runner-b3-precap-${via}-`))
        const store = new TaskStore(dir)
        const service = new TaskService({ store })
        const backend = {
          id: 'fake', label: 'fake', supportsResume: true,
          async probe() { return { ok: true, detail: '' } },
          async start({ prompt, events: raw, turn }) {
            let active = turn
            const fire = (text) => { raw.onEvent({ ts: Date.now(), kind: 'final', text }, active); raw.onTurnEnd({ ok: true, response: text }, active) }
            setTimeout(() => {
              if (prompt === 'HOLD_WORKER_SLOT') return
              if (prompt.includes('只读调查')) { fire('MANUAL_RESTART_REPORT'); return }
              fire('<investigate to="Sub">precap-cancel</investigate>')
            }, 5)
            return {
              sessionId: `sess_pc_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true,
              async send(_c, nextTurn) { active = nextTurn; setTimeout(() => fire('LEADER_DONE'), 5) },
              async stop() {}, async close() {}
            }
          }
        }
        const runner = new TaskRunner(store, new Map([['fake', backend]]), () => ({ concurrency: 2, workerConcurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
        runner.attachTeam(() => [
          { id: 'lead', name: 'Lead', backend: 'fake', role: '领队', subordinates: ['sub'] },
          { id: 'sub', name: 'Sub', backend: 'fake', role: '队员' }
        ])
        runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
        const lead = service.create({ title: `b3-precap-${via}`, prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
        const blocker = service.createChildTask({ title: 'slot-blocker', prompt: 'HOLD_WORKER_SLOT', workdir: '', backend: 'fake', agentId: 'sub', parentTaskId: lead.id, workerIndex: 99 })
        runner.enqueue(blocker)
        await waitUntil('precap blocker running', () => store.get(blocker.id)?.status === 'running')
        // 长轮询 5000ms，确保取消发生在触顶与下次轮询之前
        runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 5000, totalCapMs: 5000 }))
        runner.enqueue(lead)
        await waitUntil('child spawned queued', () => {
          const inv = store.list().find((t) => t.investigation === true && t.parentTaskId === lead.id)
          return !!inv && runner.monitorManager.list('child-task').some((s) => s.target.id === inv.id)
        })
        const invChild = store.list().find((t) => t.investigation === true && t.parentTaskId === lead.id)
        assert.equal(invChild.status, 'queued')
        assert.equal(invChild.runId, undefined)
        const mon = runner.monitorManager.list('child-task').find((s) => s.target.id === invChild.id)
        assert.equal(mon.lifecycle, 'open')
        if (via === 'runner-cancel') {
          await runner.cancel(invChild.id)
        } else {
          store.update(invChild.id, { status: 'cancelled', endedAt: Date.now() })
          runner.sealInvestigationTask(invChild.id, { settleCancelled: true })
        }
        assert.equal(runner.monitorManager.get(mon.monitorId).lifecycle, 'ended', `${via}: 触顶前取消必须立即封口在途未绑定监测`)
        // 释放 blocker 槽位，并在下次轮询前立即人工移回排队重跑（attempt 重置为 undefined，同 tasks:retry）
        await runner.cancel(blocker.id)
        const requeued = store.update(invChild.id, { status: 'queued', startedAt: undefined, endedAt: undefined, attempt: undefined, runId: undefined, executionOwner: undefined })
        runner.sealInvestigationTask(invChild.id)
        runner.enqueue(requeued)
        await waitUntil('manual restart child done', () => store.get(invChild.id)?.status === 'done')
        await waitUntil('leader done', () => store.get(lead.id)?.status === 'done')
        assert.equal(runner.monitorManager.get(mon.monitorId).target.runId, undefined, `${via}: 人工重跑绝不得绑定到旧调查监测`)
        await runner.shutdown()
      }
    }
    // 11) B4 反例：sendTurn 转入 startIsolatedTurn 时，在异步 close/建连期间子单换代，发前同步复验必须拦住旧迟到正文
    {
      let childFire
      const dir = await mkdtemp(path.join(temp, 'runner-b4-iso-'))
      const store = new TaskStore(dir)
      const service = new TaskService({ store })
      const startedPrompts = []
      let childIdForSwap
      let swappedDuringClose = false
      const backend = {
        id: 'fake', label: 'fake', supportsResume: true,
        async probe() { return { ok: true, detail: '' } },
        async start({ prompt, resumeSessionId, events: raw, turn }) {
          let active = turn
          if (resumeSessionId) startedPrompts.push(prompt)
          const fire = (text) => { raw.onEvent({ ts: Date.now(), kind: 'final', text }, active); raw.onTurnEnd({ ok: true, response: text }, active) }
          setTimeout(() => {
            if (!resumeSessionId && prompt.includes('只读调查')) { childFire = fire; return }
            if (!resumeSessionId) { fire('<investigate to="Sub">iso-race</investigate>'); return }
            fire('ISOLATED_OK')
          }, 5)
          return {
            sessionId: `sess_iso_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true,
            async send(_c, nextTurn) { active = nextTurn; setTimeout(() => fire('LIVE_OK'), 5) },
            async stop() {},
            async close() {
              await new Promise((r) => setTimeout(r, 10))
              if (childIdForSwap && !swappedDuringClose) {
                swappedDuringClose = true
                store.update(childIdForSwap, { runId: 'run_swapped_during_isolated_close' })
              }
            }
          }
        }
      }
      const runner = new TaskRunner(store, new Map([['fake', backend]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
      runner.attachTeam(() => [
        { id: 'lead', name: 'Lead', backend: 'fake', role: '领队', subordinates: ['sub'] },
        { id: 'sub', name: 'Sub', backend: 'fake', role: '队员' }
      ])
      runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
      runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 25 }))
      const lead = service.create({ title: 'b4-isolated', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      runner.enqueue(lead)
      await waitUntil('b4-iso leader done', () => store.get(lead.id)?.status === 'done')
      const child = store.list().find((t) => t.parentTaskId === lead.id)
      assert.ok(child && childFire)
      childFire('STALE_REPORT_BEFORE_ISOLATED_CLOSE')
      await waitUntil('b4-iso child done', () => store.get(child.id)?.status === 'done')
      childIdForSwap = child.id
      let forcedIsolated = false
      const origMayOpen = runner.sessionMayOpenNewTurn.bind(runner)
      runner.sessionMayOpenNewTurn = (s) => {
        if (!forcedIsolated && origMayOpen(s)) {
          if (new Error().stack?.includes('sendTurn')) { forcedIsolated = true; return false }
        }
        return origMayOpen(s)
      }
      const fu = await runner.followUp(lead.id, 'continue-isolated')
      assert.equal(fu.ok, true)
      assert.equal(swappedDuringClose, true, '必须实际触发 startIsolatedTurn 异步关闭期间换代')
      assert.ok(startedPrompts.length >= 1)
      assert.equal(startedPrompts.at(-1).includes('STALE_REPORT_BEFORE_ISOLATED_CLOSE'), false, 'startIsolatedTurn 必须在异步建连后同步复验并拦截旧迟到正文')
      assert.equal(store.get(child.id)?.delegateDeliveredAt, undefined)
      await runner.shutdown()
    }
    // 12) 门 5a 反例：已领证发出的迟到报告在发送期间遭遇模式降级，发送成功后仍确认盖戳，后续追问不再重发
    {
      let childFire
      let downgradeOnSend = false
      const env = await makeEnv(({ kind, prompt, fire }) => {
        if (kind === 'start' && prompt.includes('只读调查')) { childFire = fire; return }
        if (kind === 'start') { fire('<investigate to="Sub">mid-send-downgrade</investigate>'); return }
        if (downgradeOnSend) {
          downgradeOnSend = false
          env.runner.monitorManager.setMode({ default: 'shadow' })
        }
        fire('LEADER_RECEIVED_ONCE')
      })
      env.runner.attachInvestigate(env.runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 25 }))
      const lead = env.service.create({ title: 'g5a-mid-send-downgrade', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      env.runner.enqueue(lead)
      await waitUntil('g5a leader done', () => env.store.get(lead.id)?.status === 'done')
      const child = env.store.list().find((t) => t.parentTaskId === lead.id)
      assert.ok(child && childFire)
      childFire('DELIVER_EXACTLY_ONCE_DESPITE_DOWNGRADE')
      await waitUntil('g5a child done', () => env.store.get(child.id)?.status === 'done')
      downgradeOnSend = true
      const fu1 = await env.runner.followUp(lead.id, 'first-followup')
      assert.equal(fu1.ok, true)
      assert.equal(env.sent.at(-1).includes('DELIVER_EXACTLY_ONCE_DESPITE_DOWNGRADE'), true)
      assert.equal(typeof env.store.get(child.id)?.delegateDeliveredAt, 'number', '发送期间降级后已发报告必须照常确认并盖送达戳')
      const fu2 = await env.runner.followUp(lead.id, 'second-followup')
      assert.equal(fu2.ok, true)
      assert.equal(env.sent.at(-1).includes('DELIVER_EXACTLY_ONCE_DESPITE_DOWNGRADE'), false, '已确认报告在后续追问中绝不得重发')
      await env.runner.shutdown()
    }
    // 13) 四轮 B2 反例（late-batch-skip-starvation）：前 5 条异代拒领记录绝不得饿死第 6 条有效迟到报告，且拒领记录仍不盖戳
    const runLateBatchStarvation = async (RunnerCtor) => {
      const dir = await mkdtemp(path.join(temp, 'runner-b2-starve-'))
      const store = new TaskStore(dir)
      const service = new TaskService({ store })
      const sent = []
      const backend = {
        id: 'fake', label: 'fake', supportsResume: true,
        async probe() { return { ok: true, detail: '' } },
        async start({ prompt, resumeSessionId, events: raw, turn }) {
          let active = turn
          if (resumeSessionId) sent.push(prompt)
          const fire = (text) => { raw.onEvent({ ts: Date.now(), kind: 'final', text }, active); raw.onTurnEnd({ ok: true, response: text }, active) }
          setTimeout(() => fire('LEAD_OK'), 5)
          return {
            sessionId: `sess_b2_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true,
            async send(content, nextTurn) { active = nextTurn; sent.push(content); setTimeout(() => fire('FU_OK'), 5) },
            async stop() {}, async close() {}
          }
        }
      }
      const runner = new RunnerCtor(store, new Map([['fake', backend]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
      runner.attachTeam(() => [
        { id: 'lead', name: 'Lead', backend: 'fake', role: '领队', subordinates: ['sub'] },
        { id: 'sub', name: 'Sub', backend: 'fake', role: '队员' }
      ])
      runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
      const lead = service.create({ title: 'b2-starvation', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      runner.enqueue(lead)
      await waitUntil('b2 lead done', () => store.get(lead.id)?.status === 'done')
      const baseTs = Date.now() - 10_000
      const mismatchIds = []
      // 构造 5 条较早创建、已换代（与历史监测 boundRunId 不符）的拒领记录
      for (let i = 0; i < 5; i++) {
        const c = service.createChildTask({ title: `stale-${i}`, prompt: 'p', workdir: '', backend: 'fake', agentId: 'sub', parentTaskId: lead.id, workerIndex: i + 1, suppressIssue: true, trigger: 'meeting', investigation: true })
        store.update(c.id, { status: 'done', runId: `run_replaced_${i}`, result: `MISMATCH_REPORT_${i}`, createdAt: baseTs + i, endedAt: baseTs + i + 1 })
        const h = runner.monitorManager.open({ kind: 'child-task', identity: { taskId: lead.id, runId: lead.runId }, target: { type: 'child-task', id: c.id, runId: `run_orig_${i}` }, authority: 'owner', deliveryObligation: true, budgets: { totalMs: 1 } })
        runner.monitorManager.release(h.monitorId, 'disposed')
        mismatchIds.push(c.id)
      }
      // 第 6 条：合法未送达报告（监测绑定的 runId 与当前 runId 一致）
      const validChild = service.createChildTask({ title: 'valid-6th', prompt: 'p', workdir: '', backend: 'fake', agentId: 'sub', parentTaskId: lead.id, workerIndex: 6, suppressIssue: true, trigger: 'meeting', investigation: true })
      store.update(validChild.id, { status: 'done', runId: 'run_valid_6', result: 'VALID_SIXTH_REPORT', createdAt: baseTs + 100, endedAt: baseTs + 101 })
      const hv = runner.monitorManager.open({ kind: 'child-task', identity: { taskId: lead.id, runId: lead.runId }, target: { type: 'child-task', id: validChild.id, runId: 'run_valid_6' }, authority: 'owner', deliveryObligation: true, budgets: { totalMs: 1 } })
      runner.monitorManager.settleTarget(hv.monitorId, 'succeeded', 'run_valid_6')
      const fu1 = await runner.followUp(lead.id, 'round-1')
      assert.equal(fu1.ok, true)
      assert.equal(sent.at(-1).includes('VALID_SIXTH_REPORT'), true, '前 5 条拒领记录绝不得饿死第 6 条有效迟到报告')
      for (let i = 0; i < 5; i++) {
        assert.equal(sent.at(-1).includes(`MISMATCH_REPORT_${i}`), false)
        assert.equal(store.get(mismatchIds[i])?.delegateDeliveredAt, undefined, '拒领记录绝不得被盖送达戳')
      }
      assert.equal(typeof store.get(validChild.id)?.delegateDeliveredAt, 'number', '第 6 条有效报告必须被确认并盖戳')
      const fu2 = await runner.followUp(lead.id, 'round-2')
      assert.equal(fu2.ok, true)
      assert.equal(sent.at(-1).includes('VALID_SIXTH_REPORT'), false, '第 6 条有效报告不得在下次追问中重发')
      await runner.shutdown()
    }
    await runLateBatchStarvation(TaskRunner)
    // 14) 四轮 H1 反例（retry-requeued-cancel）：自动重试已重新排队、尚未启动新运行即取消 → 父调查收到如实取消回执而非静默 superseded，且后续人工重跑不冒领
    {
      const dir = await mkdtemp(path.join(temp, 'runner-h1-retry-cancel-'))
      const store = new TaskStore(dir)
      const service = new TaskService({ store })
      const sent = []
      let childAttempts = 0
      let blockRetrySlot = false
      const backend = {
        id: 'fake', label: 'fake', supportsResume: true,
        async probe() { return { ok: true, detail: '' } },
        async start({ prompt, events: raw, turn }) {
          let active = turn
          const fire = (ok, text, err) => {
            if (ok) raw.onEvent({ ts: Date.now(), kind: 'final', text }, active)
            raw.onTurnEnd(ok ? { ok: true, response: text } : { ok: false, response: '', error: err }, active)
          }
          setTimeout(() => {
            if (prompt === 'HOLD_RETRY_SLOT') return
            if (prompt.includes('只读调查')) {
              childAttempts++
              if (childAttempts === 1) {
                // 在首次瞬态失败前先占住 worker 槽位，确保自动重试重新入队后停留在 queued(runId=undefined)
                blockRetrySlot = true
                const blocker = service.createChildTask({ title: 'retry-slot-blocker', prompt: 'HOLD_RETRY_SLOT', workdir: '', backend: 'fake', agentId: 'sub', parentTaskId: lead.id, workerIndex: 88 })
                runner.enqueue(blocker)
                setTimeout(() => fire(false, '', '429 Too Many Requests'), 15)
                return
              }
              fire(true, 'MANUAL_AFTER_RETRY_CANCEL'); return
            }
            fire(true, '<investigate to="Sub">retry-cancel-race</investigate>')
          }, 5)
          return {
            sessionId: `sess_h1rc_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true,
            async send(content, nextTurn) { active = nextTurn; sent.push(content); setTimeout(() => fire(true, 'LEADER_GOT_RETRY_CANCEL_NOTICE'), 5) },
            async stop() {}, async close() {}
          }
        }
      }
      const runner = new TaskRunner(store, new Map([['fake', backend]]), () => ({ concurrency: 2, workerConcurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 1, retryBackoffMs: 10 }))
      runner.attachTeam(() => [
        { id: 'lead', name: 'Lead', backend: 'fake', role: '领队', subordinates: ['sub'] },
        { id: 'sub', name: 'Sub', backend: 'fake', role: '队员' }
      ])
      runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
      runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 5000, totalCapMs: 5000 }))
      const lead = service.create({ title: 'h1-retry-requeued-cancel', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      runner.enqueue(lead)
      // 等自动重试把调查子单重新放回 queued（attempt=1, runId=undefined），且 worker 槽被 blocker 占满
      await waitUntil('inv child requeued for retry', () => {
        const inv = store.list().find((t) => t.investigation === true && t.parentTaskId === lead.id)
        return blockRetrySlot && inv?.status === 'queued' && inv.runId === undefined && (inv.attempt ?? 0) >= 1
      })
      const invChild = store.list().find((t) => t.investigation === true && t.parentTaskId === lead.id)
      const mon = runner.monitorManager.list('child-task').find((s) => s.target.id === invChild.id)
      assert.ok(mon && mon.target.runId, '监测必须已绑定首跑 r1')
      const originRunId = mon.target.runId
      await runner.cancel(invChild.id)
      await waitUntil('h1 leader done with notice', () => store.get(lead.id)?.status === 'done')
      assert.equal(runner.monitorManager.get(mon.monitorId).end?.reasonCode, 'all-terminal', '自动重试排队取消不得误判为 superseded')
      assert.equal(runner.monitorManager.get(mon.monitorId).delivered, true, '取消失败通知必须被领队确认送达')
      assert.equal(store.get(lead.id)?.result, 'LEADER_GOT_RETRY_CANCEL_NOTICE')
      assert.equal(sent.some((p) => p.includes('cancelled')), true, '父任务必须收到如实取消回执而非静默吞掉')
      assert.equal(typeof store.get(invChild.id)?.delegateDeliveredAt, 'number')
      // 释放 blocker 并验证后续人工重跑无法绑定到原监测
      const blocker = store.list().find((t) => t.prompt === 'HOLD_RETRY_SLOT')
      if (blocker) await runner.cancel(blocker.id)
      const manualRequeued = store.update(invChild.id, { status: 'queued', startedAt: undefined, endedAt: undefined, attempt: undefined, runId: undefined, executionOwner: undefined })
      runner.sealInvestigationTask(invChild.id)
      runner.enqueue(manualRequeued)
      await waitUntil('manual run done', () => store.get(invChild.id)?.status === 'done')
      assert.equal(runner.monitorManager.get(mon.monitorId).target.runId, originRunId, '后续人工重跑不得改写或冒领已结案的原监测')
      await runner.shutdown()
    }
    // 15) 四轮 H2 反例（lost-notice-without-stamp）：已绑定调查目标运行中从库中消失 → 监测记 target-lost，领队必须收到消失失败通知且不盖送达戳
    {
      const env = await makeEnv(({ kind, prompt, fire }) => {
        if (kind === 'start' && prompt.includes('只读调查')) return // 保持运行待删
        if (kind === 'start') { fire('<investigate to="Sub">vanish-target</investigate>'); return }
        fire('LEADER_GOT_LOST_NOTICE')
      })
      env.runner.attachInvestigate(env.runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 5000 }))
      const lead = env.service.create({ title: 'h2-lost-notice', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      env.runner.enqueue(lead)
      await waitUntil('h2 child running and bound', () => {
        const inv = env.store.list().find((t) => t.investigation === true && t.parentTaskId === lead.id)
        return !!inv?.runId && env.runner.monitorManager.list('child-task').some((s) => s.target.id === inv.id && s.target.runId === inv.runId)
      })
      const invChild = env.store.list().find((t) => t.investigation === true && t.parentTaskId === lead.id)
      const boundRunId = invChild.runId
      const mon = env.runner.monitorManager.list('child-task').find((s) => s.target.id === invChild.id)
      env.store.delete(invChild.id)
      await waitUntil('h2 leader done', () => env.store.get(lead.id)?.status === 'done')
      assert.equal(env.runner.monitorManager.get(mon.monitorId).end?.reasonCode, 'target-lost')
      assert.equal(env.runner.monitorManager.get(mon.monitorId).settledTargetRunId, boundRunId)
      assert.equal(env.runner.monitorManager.get(mon.monitorId).delivered, false, '目标消失事实通知不得给原监测盖报告送达戳')
      assert.equal(env.sent.some((p) => p.includes('调查任务已消失')), true, '领队必须收到目标消失的失败事实通知')
      assert.equal(env.store.get(lead.id)?.result, 'LEADER_GOT_LOST_NOTICE')
      await env.runner.shutdown()
    }
    // 16) 四轮 H3 反例（shadow-owner-promotion）：shadow 下创建的显式 owner 升权到 enforce 后，绝不得导致迟到报告重复回灌
    {
      let childFire
      const env = await makeEnv(({ kind, prompt, fire }) => {
        if (kind === 'start' && prompt.includes('只读调查')) { childFire = fire; return }
        if (kind === 'start') { fire('<investigate to="Sub">shadow-promo</investigate>'); return }
        fire('LEADER_AFTER_PROMO')
      })
      env.runner.monitorManager.setMode({ default: 'shadow' })
      env.runner.attachInvestigate(env.runner.createInvestigateHandler({ pollMs: 5, totalCapMs: 25 }))
      const lead = env.service.create({ title: 'h3-shadow-promo', prompt: 'go', workdir: '', backend: 'fake', agentId: 'lead' })
      env.runner.enqueue(lead)
      await waitUntil('h3 leader done', () => env.store.get(lead.id)?.status === 'done')
      const child = env.store.list().find((t) => t.parentTaskId === lead.id)
      assert.ok(child && childFire)
      const shadowOwner = env.runner.monitorManager.open({
        kind: 'child-task',
        identity: { taskId: lead.id, runId: lead.runId },
        target: { type: 'child-task', id: child.id, runId: child.runId },
        authority: 'owner',
        deliveryObligation: true
      })
      childFire('PROMO_DELIVER_ONCE_REPORT')
      await waitUntil('h3 child done', () => env.store.get(child.id)?.status === 'done')
      env.runner.monitorManager.settleTarget(shadowOwner.monitorId, 'succeeded', child.runId)
      // 反向升权到 enforce：历史 shadow owner 记录不得领证失败循环重发，业务兜底恰好送一次并盖戳
      env.runner.monitorManager.setMode({ default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce' } })
      const fu1 = await env.runner.followUp(lead.id, 'after-promo-1')
      assert.equal(fu1.ok, true)
      assert.equal(env.sent.at(-1).includes('PROMO_DELIVER_ONCE_REPORT'), true)
      assert.equal(typeof env.store.get(child.id)?.delegateDeliveredAt, 'number', '首次送达后必须盖戳')
      const fu2 = await env.runner.followUp(lead.id, 'after-promo-2')
      assert.equal(fu2.ok, true)
      assert.equal(env.sent.at(-1).includes('PROMO_DELIVER_ONCE_REPORT'), false, '历史 shadow owner 升权绝不得引起重复回灌')
      await env.runner.shutdown()
    }
    console.log('PASS runner-h1-b1-e2e')
    // 真实源码变异红证（runner.ts）：验证把 B2 改回先 slice(0, 5) 必然让 late-batch-skip-starvation 变红
    {
      const runnerMutOut = path.join(temp, 'runner-mut-b2.cjs')
      const b2Plugin = {
        name: 'mutate-late-batch-starvation',
        setup(builder) {
          builder.onLoad({ filter: /runner[.]ts$/ }, async (args) => {
            if (path.basename(args.path) !== 'runner.ts') return undefined
            const src = (await readFile(args.path, 'utf8')).replace(/\r\n/g, '\n')
            const find = '      for (const child of freshLate) {'
            const parts = src.split(find)
            if (parts.length !== 2) throw new Error(`变异过期: late-batch-starvation (${parts.length - 1} matches)`)
            return { contents: parts.join('      for (const child of freshLate.slice(0, LATE_INVESTIGATION_MAX_REPORTS)) {'), loader: 'ts' }
          })
        }
      }
      await build({ entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: runnerMutOut, plugins: [b2Plugin], logLevel: 'silent' })
      const { TaskRunner: MutatedRunner } = (await import(pathToFileURL(runnerMutOut).href)).default
      let failedMsg = ''
      try { await runLateBatchStarvation(MutatedRunner) } catch (err) { failedMsg = err instanceof Error ? err.message : String(err) }
      assert.equal(failedMsg.includes('前 5 条拒领记录绝不得饿死第 6 条有效迟到报告'), true, `late-batch-starvation: expected starvation assertion failure, got: ${failedMsg}`)
      console.log('MUTATION late-batch-starvation -> runner-h1-b1-e2e')
    }
    // ---- M3 可见性、后台台账持久化与重启对账 E2E 闭环（I05 / I10 / I15）与真实源码变异红证 ----
    {
      const bgStoreOut = path.join(temp, 'm3-bg-store.cjs')
      const handoffOut = path.join(temp, 'm3-handoff.cjs')
      const monitorEventsOut = path.join(temp, 'm3-monitor-events.cjs')
      const turnModelOut = path.join(temp, 'm3-turn-model.cjs')
      const sharedTypesOut = path.join(temp, 'm3-shared-types.cjs')
      const reactStub = {
        name: 'stub-react',
        setup(builder) {
          builder.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-stub' }))
          builder.onLoad({ filter: /.*/, namespace: 'react-stub' }, () => ({
            contents: [
              'let slot = null;',
              'export const useRef = (v) => { if (!slot) slot = { current: v }; return slot; };',
              'export const useMemo = (fn) => fn();',
              'export const __resetReactStub = () => { slot = null; };',
              'globalThis.__resetM3ReactStub = __resetReactStub;'
            ].join('\n'),
            loader: 'js'
          }))
        }
      }
      const observerOut = path.join(temp, 'm3-bg-observer.cjs')
      const sidecarOut = path.join(temp, 'm3-sidecar.cjs')
      const claudeOut = path.join(temp, 'm3-claude.cjs')
      await Promise.all([
        build({ entryPoints: [path.resolve('src/main/background-task-store.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: bgStoreOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/handoff.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: handoffOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/execution/monitor-events.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: monitorEventsOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/execution/background-observer.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: observerOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/sidecar-runtime.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: sidecarOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/backends/claude.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: claudeOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/renderer/src/hooks/turnModel.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: turnModelOut, plugins: [reactStub], logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/shared/types.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: sharedTypesOut, logLevel: 'silent' })
      ])
      const bgStoreMod = (await import(pathToFileURL(bgStoreOut).href)).default
      const handoffMod = (await import(pathToFileURL(handoffOut).href)).default
      const monitorEventsMod = (await import(pathToFileURL(monitorEventsOut).href)).default
      const observerMod = (await import(pathToFileURL(observerOut).href)).default
      const sidecarMod = (await import(pathToFileURL(sidecarOut).href)).default
      const claudeMod = (await import(pathToFileURL(claudeOut).href)).default
      const turnModelMod = (await import(pathToFileURL(turnModelOut).href)).default
      const sharedTypesMod = (await import(pathToFileURL(sharedTypesOut).href)).default

      // M3-I05：独立宿主 monitor 写入口 + onMonitorSignal 绝不续命看门狗、绝不触发委派嗅探、绝不计工具、高频心跳不落盘
      const runM3I05 = async (RunnerCtor) => {
        const dir = await mkdtemp(path.join(temp, 'm3-i05-'))
        const store = new TaskStore(dir)
        const backgroundTaskStore = new bgStoreMod.BackgroundTaskStore(dir)
        const service = new TaskService({ store })
        const onTaskEvents = []
        let timer
        let signalTicks = 0
        const backend = {
          id: 'fake', label: 'fake', supportsResume: true,
          async probe() { return { ok: true, detail: '' } },
          async start({ events: raw, turn }) {
            const startedAt = Date.now()
            setTimeout(() => {
              raw.onMonitorSignal?.({
                type: 'background-task',
                observation: {
                  event: 'registered',
                  providerTaskId: 'bg_i05',
                  kind: 'bash',
                  label: '<delegate to="Sub">FAKE_IN_MONITOR</delegate>',
                  startedAt,
                  lastActivityAt: startedAt,
                  inTurn: true
                }
              }, turn)
              timer = setInterval(() => {
                signalTicks++
                raw.onMonitorSignal?.({
                  type: 'background-task',
                  observation: {
                    event: 'updated',
                    providerTaskId: 'bg_i05',
                    kind: 'bash',
                    label: '<delegate to="Sub">FAKE_IN_MONITOR</delegate>',
                    startedAt,
                    lastActivityAt: Date.now(),
                    inTurn: true
                  }
                }, turn)
              }, 25)
            }, 10)
            return {
              sessionId: 'sess_i05', turnScoped: true,
              async send() {},
              async stop() { if (timer) { clearInterval(timer); timer = undefined } },
              async close() { if (timer) { clearInterval(timer); timer = undefined } }
            }
          }
        }
        const runner = new RunnerCtor(
          store,
          new Map([['fake', backend]]),
          () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0, turnIdleTimeoutMs: 140 }),
          undefined,
          { backgroundTaskStore, onTaskEvent: (tid, ev) => onTaskEvents.push({ tid, ev }) }
        )
        runner.attachTeam(() => [
          { id: 'lead', name: 'Lead', backend: 'fake', role: '领队', subordinates: ['sub'] },
          { id: 'sub', name: 'Sub', backend: 'fake', role: '队员' }
        ])
        runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
        try {
          const task = service.create({ title: 'm3-i05', prompt: 'go', workdir: dir, backend: 'fake', agentId: 'lead' })
          runner.enqueue(task)
          await waitUntil('m3-i05 started monitor', () => store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER).some((e) => e.kind === 'monitor'))
          // 直接经独立宿主入口追加带伪造委派标签的 monitor 事件，也不得续命或建子单
          runner.emitHostMonitorEvent(task.id, monitorEventsMod.buildMonitorTaskEvent({
            monitorId: 'host:i05:extra',
            phase: 'changed',
            text: '<delegate to="Sub">SHOULD_NEVER_SNIFF</delegate>',
            ts: Date.now(),
            liveness: 'alive',
            progress: 'quiet',
            evidenceKind: 'none',
            elapsedMs: 10,
            targetId: 'bg_i05',
            transitionSeq: 99
          }))
          // 140ms 看门狗必须在 500ms 内触发超时；若 onMonitorSignal 违规续命则会一直活过 500ms
          let timedOut = false
          try {
            await waitUntil('m3-i05 watchdog timeout', () => store.get(task.id)?.status === 'failed', 500)
            timedOut = true
          } catch {}
          assert.equal(timedOut, true, 'I05 违例：monitor 信号不得续命看门狗，回合必须按预算超时')
          assert.equal(store.get(task.id)?.error?.includes('回合超时'), true, 'I05：超时原因必须落盘为回合超时')
          assert.equal(store.list().length, 1, 'I05：monitor 事件文案绝不得触发委派嗅探建单')
          assert.equal(onTaskEvents.some(({ ev }) => ev.kind === 'monitor'), false, 'I05：独立宿主 monitor 写入口绝不得走 onTaskEvent/工具计数组件')
          const bgMonitorEvents = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor' && e.data?.target?.id === 'bg_i05' && e.data?.monitorId?.startsWith('bg:'))
          assert.equal(bgMonitorEvents.length, 1, 'I05：重复无变化高频心跳 updated 不得落盘刷屏（仅留 1 条 started）')
          assert.equal(bgMonitorEvents[0].data.phase, 'started')
          assert.ok(signalTicks >= 2, 'I05：测试期间必须实际发送多次高频心跳信号')
        } finally {
          if (timer) { clearInterval(timer); timer = undefined }
          await runner.shutdown()
          backgroundTaskStore.dispose()
        }
        // MonitorEventThrottle 节流锚点：被节流拦下的真实变化不得破坏锚点，窗口到期后必须放行；存活轴变化立即放行
        {
          let clockNow = 1000
          const throttle = new monitorEventsMod.MonitorEventThrottle({ throttleMs: 5000, now: () => clockNow })
          const base = {
            schema: 1, monitorId: 'm-th', monitorKind: 'background-task', phase: 'started',
            target: { type: 'background-task', id: 'bg1', label: 'job' },
            liveness: 'alive', progress: 'advancing', evidenceKind: 'target-status', elapsedMs: 0
          }
          assert.equal(throttle.shouldPersist('m-th', base, clockNow), true)
          clockNow += 1000
          assert.equal(throttle.shouldPersist('m-th', { ...base, phase: 'changed', elapsedMs: 1000 }, clockNow), false, '高频心跳不得落盘')
          assert.equal(throttle.shouldPersist('m-th', { ...base, phase: 'changed', elapsedMs: 1000, fileClue: { outputPath: '/tmp/a', exists: true, bytes: 100 } }, clockNow), false, '节流窗内文件变化暂缓')
          clockNow += 5000
          assert.equal(throttle.shouldPersist('m-th', { ...base, phase: 'changed', elapsedMs: 6000, fileClue: { outputPath: '/tmp/a', exists: true, bytes: 100 } }, clockNow), true, '节流窗到期后未落盘的真实变化必须放行（锚点未被覆盖）')
          clockNow += 100
          assert.equal(throttle.shouldPersist('m-th', { ...base, phase: 'changed', elapsedMs: 6100, liveness: 'unknown', fileClue: { outputPath: '/tmp/a', exists: true, bytes: 100 } }, clockNow), true, '存活轴变化必须立即放行')
          assert.equal(throttle.shouldPersist('m-th', { ...base, phase: 'changed', elapsedMs: 6200, liveness: 'unknown', fileClue: { outputPath: '/tmp/a', exists: true, bytes: 100 } }, clockNow + 100), false, '相同存活态必须去重')
        }
      }

      // M3-I10：后台任务回合内登记即观察（phase='in-turn', canCompleteNow=false, 禁提前跳过）→ post-turn 切换可跳过 → 终态收尾 & turnModel 连续性
      const runM3I10 = async (RunnerCtor, buildTimelineFn) => {
        const dir = await mkdtemp(path.join(temp, 'm3-i10-'))
        const outPath = path.join(dir, 'zcode-bg.log')
        await writeFile(outPath, 'initial log bytes\n', 'utf8')
        const store = new TaskStore(dir)
        const backgroundTaskStore = new bgStoreMod.BackgroundTaskStore(dir)
        const service = new TaskService({ store })
        let stepPostTurn
        let stepFinish
        let escapeCalled = 0
        const backend = {
          id: 'zcode', label: 'ZCode', supportsResume: true,
          async probe() { return { ok: true, detail: '' } },
          async start({ events: raw, turn }) {
            const startedAt = Date.now()
            setTimeout(() => {
              raw.onEvent({ ts: Date.now(), kind: 'text', type: 'text.delta', text: '正在执行前段' }, turn)
              raw.onMonitorSignal?.({
                type: 'background-task',
                observation: {
                  event: 'registered',
                  providerTaskId: 'bg_inturn_1',
                  kind: 'bash',
                  label: 'Bash',
                  outputPath: outPath,
                  outputBytes: 18,
                  startedAt,
                  lastActivityAt: startedAt,
                  inTurn: true
                }
              }, turn)
              raw.onEvent({ ts: Date.now(), kind: 'text', type: 'text.delta', text: '与后段连续正文' }, turn)
              // 补发更详细的标签更新，验证 backgroundWait 与台账同步刷新
              setTimeout(() => {
                raw.onMonitorSignal?.({
                  type: 'background-task',
                  observation: {
                    event: 'updated',
                    providerTaskId: 'bg_inturn_1',
                    kind: 'bash',
                    label: 'npm run build:watch',
                    outputPath: outPath,
                    outputBytes: 64,
                    startedAt,
                    lastActivityAt: Date.now(),
                    inTurn: true
                  }
                }, turn)
              }, 10)
            }, 5)
            stepPostTurn = () => {
              raw.onBackgroundWait?.({
                since: startedAt,
                lastActivityAt: Date.now(),
                canCompleteNow: true,
                tasks: [{ taskId: 'bg_inturn_1', label: 'npm run build:watch', kind: 'bash', startedAt, lastActivityAt: Date.now() }]
              }, turn)
            }
            stepFinish = () => {
              raw.onMonitorSignal?.({
                type: 'background-task',
                observation: {
                  event: 'terminal',
                  providerTaskId: 'bg_inturn_1',
                  kind: 'bash',
                  label: 'npm run build:watch',
                  outputPath: outPath,
                  outputBytes: 128,
                  startedAt,
                  lastActivityAt: Date.now(),
                  status: 'completed',
                  outcome: 'succeeded',
                  inTurn: false
                }
              }, turn)
              raw.onBackgroundWait?.(null, turn)
              raw.onEvent({ ts: Date.now(), kind: 'final', text: '正在执行前段与后段连续正文' }, turn)
              raw.onTurnEnd({ ok: true, response: '正在执行前段与后段连续正文' }, turn)
            }
            return {
              sessionId: 'sess_i10', turnScoped: true,
              async send() {},
              async stop() {},
              async close() {},
              async completeBackgroundWait() {
                escapeCalled++
                return { ok: true }
              }
            }
          }
        }
        const runner = new RunnerCtor(
          store,
          new Map([['zcode', backend]]),
          () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }),
          undefined,
          { backgroundTaskStore }
        )
        try {
          const task = service.create({ title: 'm3-i10', prompt: 'run bg', workdir: dir, backend: 'zcode' })
          runner.enqueue(task)
          // Phase 1: 回合内登记即观察（且等待标签更新落地）
          await waitUntil('m3-i10 in-turn backgroundWait updated', () => store.get(task.id)?.backgroundWait?.tasks?.[0]?.label === 'npm run build:watch')
          const inTurnTask = store.get(task.id)
          assert.equal(inTurnTask.backgroundWait?.phase, 'in-turn', 'I10：回合内登记必须立即投影 phase=in-turn')
          assert.equal(inTurnTask.backgroundWait?.canCompleteNow, false, 'I10：回合内等待必须禁提前跳过（canCompleteNow=false）')
          assert.equal(inTurnTask.backgroundWait?.tasks?.[0]?.outputPath, outPath, 'I10：回合内快照必须携带 outputPath')
          // 验证持久化台账已落盘且带 executionOwner 与刷新后的 label
          backgroundTaskStore.flush()
          const ledgerRec = backgroundTaskStore.findByProviderTask('zcode', task.id, inTurnTask.runId, 'bg_inturn_1')
          assert.ok(ledgerRec && ledgerRec.lastKnownStatus === 'running', 'I10：台账必须立即持久登记为 running')
          assert.equal(ledgerRec.outputPath, outPath)
          assert.equal(ledgerRec.label, 'npm run build:watch', 'I10：台账标签随 updated 同步刷新')
          assert.ok(ledgerRec.executionOwner?.pid && ledgerRec.executionOwner?.instance, 'I10：台账必须记录执行宿主身份')
          // 验证回合内调用 completeBackgroundWait 必须被拒
          const inTurnSkip = await runner.completeBackgroundWait(task.id)
          assert.equal(inTurnSkip.ok, false, 'I10：回合内严禁允许跳过后台等待')
          assert.equal(escapeCalled, 0, 'I10：回合内被拒不得触达后端逃生舱')
          // 验证时间线已落结构化 kind:'monitor' 事件，带真实 execution.runId 与 execution.turnId
          const midEvents = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER)
          const startedEv = midEvents.find((e) => e.kind === 'monitor' && e.data?.phase === 'started')
          assert.ok(startedEv && startedEv.eventId?.startsWith('monitor:'), 'I10：时间线必须立即落结构化 monitor started 事件')
          assert.equal(startedEv.data?.schema, 1)
          assert.equal(startedEv.execution?.runId, inTurnTask.runId)
          assert.ok(typeof startedEv.execution?.turnId === 'string' && startedEv.execution.turnId.length > 0)
          // Phase 2: 进入回合后回调等待（post-turn）→ 合并 outputPath，允许跳过
          stepPostTurn()
          await waitUntil('m3-i10 post-turn wait', () => store.get(task.id)?.backgroundWait?.phase === 'post-turn')
          const postTurnTask = store.get(task.id)
          assert.equal(postTurnTask.backgroundWait?.canCompleteNow, true, 'I10：post-turn 保留适配器 canCompleteNow=true')
          assert.equal(postTurnTask.backgroundWait?.tasks?.[0]?.outputPath, outPath, 'I10：post-turn 快照合并台账 outputPath')
          const postSkip = await runner.completeBackgroundWait(task.id)
          assert.equal(postSkip.ok, true, 'I10：post-turn 允许调用跳过逃生舱')
          assert.equal(escapeCalled, 1)
          // Phase 3: 真实终态收尾
          stepFinish()
          await waitUntil('m3-i10 done', () => store.get(task.id)?.status === 'done')
          assert.equal(store.get(task.id)?.backgroundWait, undefined, 'I10：回合完成后必须清空非孤儿 backgroundWait')
          const endedRec = backgroundTaskStore.findByProviderTask('zcode', task.id, inTurnTask.runId, 'bg_inturn_1')
          assert.equal(endedRec?.lastKnownStatus, 'completed')
          assert.equal(endedRec?.outcome, 'succeeded')
          const finalEvents = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER)
          const endedEv = finalEvents.find((e) => e.kind === 'monitor' && e.data?.phase === 'ended')
          assert.ok(endedEv && endedEv.data?.targetOutcome === 'succeeded' && endedEv.data?.exit === 'settled')
          // 渲染层 turnModel 连续性：monitor 事件不切断流式文本、同 monitorId 折叠成 1 组、不新开回合
          const syntheticStream = [
            { seq: 1, ts: 1, kind: 'user', text: 'run bg' },
            { seq: 2, ts: 2, kind: 'text', text: '正在执行前段' },
            { ...startedEv, seq: 3 },
            { seq: 4, ts: 4, kind: 'text', text: '与后段连续正文' },
            { ...endedEv, seq: 5 }
          ]
          const timeline = buildTimelineFn(syntheticStream, 'run bg')
          assert.equal(timeline.turns.length, 1, 'turnModel：monitor 事件不得开启新回合')
          const textItems = timeline.turns[0].items.filter((item) => item.type === 'text')
          assert.equal(textItems.length, 1, 'turnModel：monitor 事件绝不得切断正在流式生成的文本气泡')
          assert.equal(textItems[0].text, '正在执行前段与后段连续正文')
          assert.equal(timeline.turns[0].monitors?.length, 1, 'turnModel：同一 monitorId 的 started/ended 必须折叠为 1 组')
          assert.equal(timeline.turns[0].monitors[0].entries.length, 2)
        } finally {
          await runner.shutdown()
          backgroundTaskStore.dispose()
        }
      }

      // M3-I15：重启后后台台账恢复（存活原宿主只读不接管 / 未知原宿主跳过 / 已死原宿主标 orphaned/unknown + ZCode 文件尾线索分离 + 幂等对账 + 人工处置 + store 白名单清洗）
      const validInstance = (n) => process.platform === 'win32'
        ? `13350000000000000${n}`
        : `00000000-0000-0000-0000-00000000000${n}:100`
      const runM3I15 = async (BgStoreMod, HandoffMod, RunnerCtor) => {
        // Case A + B: 存活原宿主只读观察不接管；未知原宿主保守跳过
        {
          const dir = await mkdtemp(path.join(temp, 'm3-i15-live-'))
          const store = new TaskStore(dir, { recoverRunning: false })
          const bgStore = new BgStoreMod.BackgroundTaskStore(dir)
          const liveInst = validInstance(1)
          const unkInst = validInstance(2)
          const liveOwner = { pid: 41001, instance: liveInst, token: 'tok-live', host: 'h' }
          const unknownOwner = { pid: 41002, instance: unkInst, token: 'tok-unk', host: 'h' }
          const tLive = store.create({ title: 'live-host', prompt: 'p', workdir: dir, backend: 'zcode' })
          store.update(tLive.id, { status: 'running', runId: 'run_live_1', executionOwner: liveOwner })
          const tUnk = store.create({ title: 'unk-host', prompt: 'p', workdir: dir, backend: 'zcode' })
          store.update(tUnk.id, { status: 'running', runId: 'run_unk_1', executionOwner: unknownOwner })
          bgStore.register({ backend: 'zcode', taskId: tLive.id, runId: 'run_live_1', executionOwner: liveOwner, providerTaskId: 'bg_live', kind: 'bash', label: 'live job' })
          bgStore.register({ backend: 'zcode', taskId: tUnk.id, runId: 'run_unk_1', executionOwner: unknownOwner, providerTaskId: 'bg_unk', kind: 'bash', label: 'unk job' })
          const probe = (pid) => pid === 41001 ? { state: 'alive', instance: liveInst } : { state: 'unknown' }
          const res = BgStoreMod.reconcileBackgroundTasksOnStartup({
            store,
            backgroundStore: bgStore,
            hostInstanceId: 'electron-restart',
            probe,
            pushEvent: () => {},
            notifyTaskChanged: () => {}
          })
          assert.equal(res.observedLive.length, 1, 'I15：原宿主存活时必须只读观察不接管')
          assert.equal(res.skippedUnknown.length, 1, 'I15：原宿主身份未知时必须保守跳过')
          assert.equal(res.reconciledOrphaned.length, 0, 'I15：无死亡证据时绝不得标 orphaned')
          assert.equal(bgStore.findByProviderTask('zcode', tLive.id, 'run_live_1', 'bg_live')?.lastKnownStatus, 'running')
          assert.equal(store.readEvents(tLive.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor').length, 0)
          bgStore.dispose()
        }
        // Case C + D + E: 原宿主已死 → orphaned/unknown + ZCode outputPath 文件尾线索分离 + 幂等 + 人工处置 + store 落盘与清洗
        {
          const dir = await mkdtemp(path.join(temp, 'm3-i15-dead-'))
          const outFile = path.join(dir, 'bg-output.log')
          await writeFile(outFile, 'step 1\nserver listening on :3000\n', 'utf8')
          const store = new TaskStore(dir, { recoverRunning: false })
          const bgStore = new BgStoreMod.BackgroundTaskStore(dir)
          const deadOwner = { pid: 999999, instance: validInstance(9), token: 'tok-dead', host: 'h' }
          const tDead = store.create({ title: 'dead-host', prompt: 'p', workdir: dir, backend: 'zcode' })
          store.update(tDead.id, { status: 'running', runId: 'run_dead_1', executionOwner: deadOwner })
          // 同时建一个已完成的任务挂过期 in-turn backgroundWait，验证 reload 白名单清洗
          const tDone = store.create({ title: 'done-clean', prompt: 'p', workdir: dir, backend: 'zcode' })
          store.update(tDone.id, {
            status: 'done',
            backgroundWait: { since: 1, lastActivityAt: 1, canCompleteNow: false, phase: 'in-turn', tasks: [{ taskId: 'stale', label: 'stale', kind: 'bash', startedAt: 1, lastActivityAt: 1 }] }
          })
          bgStore.register({
            backend: 'zcode',
            taskId: tDead.id,
            runId: 'run_dead_1',
            turnId: 'turn_old_1',
            executionOwner: deadOwner,
            providerTaskId: 'bg_dead_1',
            kind: 'bash',
            label: 'npm run dev',
            outputPath: outFile,
            lastOutputBytes: 6
          })
          const deadProbe = () => ({ state: 'dead' })
          const pushed = []
          const res1 = await HandoffMod.reconcileStartupTasks({
            store,
            backgroundTaskStore: bgStore,
            hostInstanceId: 'electron-restart',
            probeProcess: deadProbe,
            pushEvent: (_tid, ev) => pushed.push(ev),
            enqueue: () => {},
            notifyTaskChanged: () => {}
          })
          assert.equal(res1.backgroundReconciled?.reconciledOrphaned.length, 1, 'I15：原宿主已死必须对账为 orphaned')
          const rec = bgStore.findByProviderTask('zcode', tDead.id, 'run_dead_1', 'bg_dead_1')
          assert.equal(rec?.lastKnownStatus, 'orphaned')
          assert.equal(rec?.liveness, 'unknown', 'I15/I06：重启孤儿存活态必须为 unknown，绝不伪造 dead')
          assert.equal(rec?.outcome, 'unknown', 'I15/I06：重启孤儿结果必须为 unknown，绝不伪造 succeeded 或 failed')
          assert.equal(rec?.fileClue?.exists, true, 'I15：必须采集 ZCode outputPath 文件尾线索')
          assert.equal(rec?.fileClue?.hasNewOutput, true, 'I15：字节增长必须标 hasNewOutput=true')
          assert.equal(rec?.fileClue?.tailPreview?.includes('server listening on :3000'), true, 'I15：文件尾预览必须保留最新线索')
          // 验证落盘的 kind:'monitor' 对账事件不捏造 execution.turnId 且结构完整
          const eventsAfter1 = store.readEvents(tDead.id, 0, Number.MAX_SAFE_INTEGER)
          const monEvents1 = eventsAfter1.filter((e) => e.kind === 'monitor')
          assert.equal(monEvents1.length, 1)
          const monData = sharedTypesMod.extractMonitorEventData(monEvents1[0])
          assert.ok(monData && monData.reconciled === true && monData.orphaned === true && monData.liveness === 'unknown')
          assert.equal(monData.fileClue?.exists, true)
          assert.equal(monEvents1[0].execution?.runId, 'run_dead_1')
          assert.equal(monEvents1[0].execution?.turnId, undefined, 'I15：重启对账事件无回合身份，绝不得捏造 execution.turnId')
          // 验证 turnModel 把重启对账事件放进 detachedMonitors，不归入最新回合
          const tl = turnModelMod.buildTurnTimeline(eventsAfter1, 'p')
          assert.equal(tl.detachedMonitors.length, 1, 'I15：重启对账 monitor 必须留在 detachedMonitors')
          assert.equal(tl.detachedMonitors[0].group.orphaned, true)
          // 验证再次对账幂等（零重复事件）
          const res2 = await HandoffMod.reconcileStartupTasks({
            store,
            backgroundTaskStore: bgStore,
            hostInstanceId: 'electron-restart-2',
            probeProcess: deadProbe,
            pushEvent: () => {},
            enqueue: () => {},
            notifyTaskChanged: () => {}
          })
          assert.equal(res2.backgroundReconciled?.reconciledOrphaned.length, 0)
          assert.equal(store.readEvents(tDead.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor').length, 1, 'I15：重复重启对账必须幂等，不得追加重复事件')
          // 验证 Task.backgroundWait 在 reload 后保留 orphaned 投影，且 done 任务上过期 in-turn 被清洗
          const reloadedStore = new TaskStore(dir, { recoverRunning: false })
          const reloadedDead = reloadedStore.get(tDead.id)
          assert.equal(reloadedDead?.backgroundWait?.phase, 'orphaned', 'I15：orphaned backgroundWait 必须随 tasks/index.json 持久保留')
          assert.equal(reloadedDead?.backgroundWait?.canCompleteNow, false)
          assert.equal(reloadedDead?.backgroundWait?.tasks?.[0]?.liveness, 'unknown')
          assert.equal(reloadedDead?.backgroundWait?.tasks?.[0]?.orphaned, true)
          assert.equal(reloadedDead?.backgroundWait?.tasks?.[0]?.fileClue?.tailPreview?.includes('server listening on :3000'), true)
          assert.equal(reloadedStore.get(tDone.id)?.backgroundWait, undefined, 'store 清洗：非运行态任务的非 orphaned backgroundWait 必须在读入时清掉')
          // 人工确认并收起孤儿提示（复用 completeBackgroundWait，非运行态可用，绝不伪造成功/死亡）
          const runner = new RunnerCtor(reloadedStore, new Map(), () => ({ concurrency: 1, mode: 'yolo', notify: false }), undefined, { backgroundTaskStore: bgStore })
          try {
            const dismiss1 = await runner.completeBackgroundWait(tDead.id)
            assert.equal(dismiss1.ok, true, 'I15：failed 任务的 orphaned 后台提示必须允许人工确认收起')
            assert.equal(reloadedStore.get(tDead.id)?.backgroundWait, undefined, 'I15：人工确认后清空 backgroundWait')
            const dismissedRec = bgStore.findByProviderTask('zcode', tDead.id, 'run_dead_1', 'bg_dead_1')
            assert.equal(dismissedRec?.notificationState, 'dismissed')
            assert.equal(dismissedRec?.liveness, 'unknown')
            assert.equal(dismissedRec?.outcome, 'unknown')
            const monEventsDismiss = reloadedStore.readEvents(tDead.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor')
            assert.equal(monEventsDismiss.length, 2)
            const dismissEv = monEventsDismiss[1]
            assert.equal(dismissEv.eventId?.startsWith('monitor:'), true)
            assert.equal(dismissEv.execution?.turnId, undefined, 'I15：人工处置事件绝不得捏造 execution.turnId')
            assert.equal(dismissEv.data?.liveness, 'unknown')
            assert.equal(dismissEv.data?.targetOutcome, 'unknown')
            assert.equal(dismissEv.data?.reasonCode, 'manual-complete')
            const dismiss2 = await runner.completeBackgroundWait(tDead.id)
            assert.equal(dismiss2.ok, false, 'I15：已收起后再次点击不得重复操作')
            assert.equal(reloadedStore.readEvents(tDead.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor').length, 2)
          } finally {
            await runner.shutdown()
            bgStore.dispose()
          }
        }
      }

      await runM3I05(TaskRunner)
      console.log('PASS m3-i05-no-self-evidence-and-throttle')
      await runM3I10(TaskRunner, turnModelMod.buildTurnTimeline)
      console.log('PASS m3-i10-inturn-observe-and-postturn-transition')
      await runM3I15(bgStoreMod, handoffMod, TaskRunner)
      console.log('PASS m3-i15-restart-reconcile-and-clue-separation')

      // M3 真实源码变异红证（5 项：每项精确命中目标不变量断言，不把任意异常算红证）
      const makeSingleFileMutator = (id, fileName, find, replacement) => ({
        name: `mutate-${id}`,
        setup(builder) {
          builder.onLoad({ filter: /[.]ts$/ }, async (args) => {
            const norm = args.path.replace(/\\/g, '/')
            const matched = fileName.includes('/') ? norm.endsWith(`/${fileName}`) : path.basename(args.path) === fileName
            if (!matched) return undefined
            const src = (await readFile(args.path, 'utf8')).replace(/\r\n/g, '\n')
            const parts = src.split(find)
            if (parts.length !== 2) throw new Error(`变异过期: ${id} (${parts.length - 1} matches in ${fileName})`)
            return { contents: parts.join(replacement), loader: 'ts' }
          })
        }
      })
      // 变异 1：turn-events.ts onMonitorSignal 违规调用 touchWatchdog → 必须触发 I05 看门狗红证
      {
        const out = path.join(temp, 'm3-mut-watchdog.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm3-monitor-touches-watchdog',
            'turn-events.ts',
            '      onMonitorSignal: (signal: BackendMonitorSignal) => {\n        if (!active()) return\n        deps.onMonitorSignal?.(taskId, signal, claim, stamp)\n      },',
            '      onMonitorSignal: (signal: BackendMonitorSignal) => {\n        if (!active()) return\n        deps.touchWatchdog(taskId)\n        deps.onMonitorSignal?.(taskId, signal, claim, stamp)\n      },'
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM3I05(MutRunner) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('I05 违例：monitor 信号不得续命看门狗'), true, `m3-monitor-touches-watchdog expected I05 failure, got: ${msg}`)
        console.log('MUTATION m3-monitor-touches-watchdog -> m3-i05-no-self-evidence-and-throttle')
      }
      // 变异 2a：background-tasks.ts 取消 in-turn/orphaned 的 canCompleteNow=false 护栏 → 必须触发 I10 快照红证
      {
        const out = path.join(temp, 'm3-mut-inturn-snapshot.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm3-inturn-snapshot-can-complete',
            'background-tasks.ts',
            "canCompleteNow: opts.phase === 'in-turn' || opts.phase === 'orphaned' ? false : opts.canCompleteNow,",
            'canCompleteNow: true,'
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM3I10(MutRunner, turnModelMod.buildTurnTimeline) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('I10：回合内等待必须禁提前跳过'), true, `m3-inturn-snapshot-can-complete expected I10 failure, got: ${msg}`)
        console.log('MUTATION m3-inturn-snapshot-can-complete -> m3-i10-inturn-observe-and-postturn-transition')
      }
      // 变异 2b：runner.ts completeBackgroundWait 去掉回合内跳过禁令 → 必须触发 I10 服务端护栏红证
      {
        const out = path.join(temp, 'm3-mut-inturn-skip.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm3-inturn-allows-skip',
            'runner.ts',
            "if (wait?.phase === 'in-turn' || this.backgroundObserver.isInTurnWait(taskId)) {",
            'if (false) {'
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM3I10(MutRunner, turnModelMod.buildTurnTimeline) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('I10：回合内严禁允许跳过后台等待'), true, `m3-inturn-allows-skip expected I10 failure, got: ${msg}`)
        console.log('MUTATION m3-inturn-allows-skip -> m3-i10-inturn-observe-and-postturn-transition')
      }
      // 变异 3：background-task-store.ts markOrphaned 伪造 liveness:'dead' / outcome:'failed' → 必须触发 I15 红证
      {
        const bgOut = path.join(temp, 'm3-mut-orphan-dead-bg.cjs')
        const hOut = path.join(temp, 'm3-mut-orphan-dead-handoff.cjs')
        const mut = makeSingleFileMutator(
          'm3-orphan-fabricates-dead',
          'background-task-store.ts',
          "        lastKnownStatus: 'orphaned',\n        liveness: 'unknown',\n        outcome: 'unknown',",
          "        lastKnownStatus: 'orphaned',\n        liveness: 'dead',\n        outcome: 'failed',"
        )
        await Promise.all([
          build({ entryPoints: [path.resolve('src/main/background-task-store.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: bgOut, logLevel: 'silent', plugins: [mut] }),
          build({ entryPoints: [path.resolve('src/main/handoff.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: hOut, logLevel: 'silent', plugins: [mut] })
        ])
        const mutBg = (await import(pathToFileURL(bgOut).href)).default
        const mutHandoff = (await import(pathToFileURL(hOut).href)).default
        let msg = ''
        try { await runM3I15(mutBg, mutHandoff, TaskRunner) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('I15/I06：重启孤儿存活态必须为 unknown'), true, `m3-orphan-fabricates-dead expected I15 failure, got: ${msg}`)
        console.log('MUTATION m3-orphan-fabricates-dead -> m3-i15-restart-reconcile-and-clue-separation')
      }
      // 变异 4：background-task-store.ts 对账跳过原宿主存活只读判断 → 必须触发 I15 原宿主存活红证
      {
        const bgOut = path.join(temp, 'm3-mut-live-host-bg.cjs')
        const hOut = path.join(temp, 'm3-mut-live-host-handoff.cjs')
        const mut = makeSingleFileMutator(
          'm3-reconcile-ignores-live-host',
          'background-task-store.ts',
          "    if (ownerState === 'live') {\n      observedLive.push(record)\n      continue\n    }",
          "    if (false) {\n      observedLive.push(record)\n      continue\n    }"
        )
        await Promise.all([
          build({ entryPoints: [path.resolve('src/main/background-task-store.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: bgOut, logLevel: 'silent', plugins: [mut] }),
          build({ entryPoints: [path.resolve('src/main/handoff.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: hOut, logLevel: 'silent', plugins: [mut] })
        ])
        const mutBg = (await import(pathToFileURL(bgOut).href)).default
        const mutHandoff = (await import(pathToFileURL(hOut).href)).default
        let msg = ''
        try { await runM3I15(mutBg, mutHandoff, TaskRunner) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('I15：原宿主存活时必须只读观察不接管'), true, `m3-reconcile-ignores-live-host expected I15 failure, got: ${msg}`)
        console.log('MUTATION m3-reconcile-ignores-live-host -> m3-i15-restart-reconcile-and-clue-separation')
      }
      // 变异 5：turnModel.ts 收到 monitor 事件时调用 closeText(current) 切断流式文本 → 必须触发 turnModel 连续性红证
      {
        const out = path.join(temp, 'm3-mut-split-text.cjs')
        await build({
          entryPoints: [path.resolve('src/renderer/src/hooks/turnModel.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [reactStub, makeSingleFileMutator(
            'm3-monitor-splits-text',
            'turnModel.ts',
            "    if (event.kind === 'monitor') {\n      const data = extractMonitorEventData(event)",
            "    if (event.kind === 'monitor') {\n      if (current) closeText(current)\n      const data = extractMonitorEventData(event)"
          )]
        })
        const mutTurnModel = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM3I10(TaskRunner, mutTurnModel.buildTurnTimeline) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('turnModel：monitor 事件绝不得切断正在流式生成的文本气泡'), true, `m3-monitor-splits-text expected turnModel continuity failure, got: ${msg}`)
        console.log('MUTATION m3-monitor-splits-text -> m3-i10-inturn-observe-and-postturn-transition')
      }

      // ---- M3 红队反例回归（覆盖审码判官与 Astra 大人全部 Blocker/High/Medium 反例）----
      const runM3RedTeamObserverAndCas = async (ObserverCtor) => {
        const dir = await mkdtemp(path.join(temp, 'm3-rt-obs-'))
        const store = new TaskStore(dir, { recoverRunning: false })
        const bgStore = new bgStoreMod.BackgroundTaskStore(dir)
        const task = store.create({ title: 'rt-obs', prompt: 'p', workdir: dir, backend: 'zcode' })
        const owner = { pid: 999998, instance: validInstance(8), token: 'tok-rt', host: 'h' }
        store.update(task.id, { status: 'running', runId: 'run_rt_1', executionOwner: owner })
        const claim = { taskId: task.id, runId: 'run_rt_1', owner }
        const emitted = []
        let clockNow = 10_000
        const observer = new ObserverCtor({
          backgroundStore: bgStore,
          taskOf: (id) => store.get(id),
          isCurrentRun: (c) => c.runId === claim.runId,
          updateIf: (id, exp, patch) => store.updateIf(id, exp, patch),
          emitHostMonitorEvent: (id, ev, exp) => {
            const full = store.appendEvent(id, ev, exp)
            if (full) emitted.push(full)
            return full
          },
          pushTask: () => {},
          now: () => clockNow
        })
        try {
          // 1) Blocker-1: 不确定终态（无 status/outcome，如 AGY 启发式弹出 / ZCode phase:stopped）绝不捏造 succeeded 或写 completed 进台账
          observer.onMonitorSignal(task.id, {
            type: 'background-task',
            observation: { event: 'registered', providerTaskId: 'bg_uncertain', kind: 'bash', label: 'job-a', startedAt: clockNow, lastActivityAt: clockNow, inTurn: true }
          }, claim, { seq: 1, id: 'turn_1' })
          // 重复 registered 幂等不重复发 started（Judge High-3）
          observer.onMonitorSignal(task.id, {
            type: 'background-task',
            observation: { event: 'registered', providerTaskId: 'bg_uncertain', kind: 'bash', label: 'job-a', startedAt: clockNow, lastActivityAt: clockNow + 10, inTurn: true }
          }, claim, { seq: 1, id: 'turn_1' })
          assert.equal(emitted.filter((e) => e.data?.target?.id === 'bg_uncertain' && e.data?.phase === 'started').length, 1, '重复 registered 绝不得重复发 started 事件')
          // 跨回合到达的终态（turn_2 ≠ 登记回合 turn_1）绝不贴新回合 turnId（Judge High-2）
          clockNow += 200
          observer.onMonitorSignal(task.id, {
            type: 'background-task',
            observation: { event: 'terminal', providerTaskId: 'bg_uncertain', kind: 'bash', label: 'job-a', startedAt: 10_000, lastActivityAt: clockNow, inTurn: false }
          }, claim, { seq: 2, id: 'turn_2' })
          const unconfEnd = emitted.at(-1)
          assert.equal(unconfEnd.data?.liveness, 'unknown', '不确定终态 liveness 必须为 unknown')
          assert.equal(unconfEnd.data?.targetOutcome, 'unknown', '不确定终态 targetOutcome 必须为 unknown，绝不捏造 succeeded')
          assert.equal(unconfEnd.execution?.turnId, undefined, '跨回合终态绝不得贴上新回合 turnId')
          assert.equal(bgStore.findByProviderTask('zcode', task.id, 'run_rt_1', 'bg_uncertain')?.lastKnownStatus, 'running', '不确定终态绝不得在台账伪造 completed')

          // 2) Blocker-1 / §11.4: lost 终态 liveness 保持 unknown（绝不判 dead）且同 run 重现 eventId 单调不撞车
          observer.onMonitorSignal(task.id, {
            type: 'background-task',
            observation: { event: 'registered', providerTaskId: 'bg_lost', kind: 'bash', label: 'job-lost', startedAt: clockNow, lastActivityAt: clockNow, inTurn: true }
          }, claim, { seq: 2, id: 'turn_2' })
          const firstStartId = emitted.at(-1).eventId
          clockNow += 100
          observer.onMonitorSignal(task.id, {
            type: 'background-task',
            observation: { event: 'terminal', providerTaskId: 'bg_lost', kind: 'bash', label: 'job-lost', startedAt: clockNow - 100, lastActivityAt: clockNow, status: 'lost', outcome: 'lost', inTurn: true }
          }, claim, { seq: 2, id: 'turn_2' })
          const lostEnd = emitted.at(-1)
          assert.equal(lostEnd.data?.liveness, 'unknown', 'lost 终态 liveness 必须为 unknown（§11.4 查无目标≠确认死亡）')
          assert.equal(lostEnd.data?.reasonCode, 'target-lost')
          assert.equal(bgStore.findByProviderTask('zcode', task.id, 'run_rt_1', 'bg_lost')?.liveness, 'unknown')
          // 同 run 同 ID 终态后再次出现 updated：transitionSeq 必须单调递增，不回退撞车旧 eventId
          clockNow += 6000
          observer.onMonitorSignal(task.id, {
            type: 'background-task',
            observation: { event: 'updated', providerTaskId: 'bg_lost', kind: 'bash', label: 'job-lost-reappear', startedAt: clockNow, lastActivityAt: clockNow, inTurn: true }
          }, claim, { seq: 2, id: 'turn_2' })
          assert.notEqual(emitted.at(-1).eventId, firstStartId, '同 run 同 ID 终态后重现不得复用旧 transitionSeq 撞车')

          // 3) Judge High-2: post-turn 期间收到 onMonitorSignal(updated) 立即合并到 backgroundWait
          observer.onAdapterBackgroundWait(task.id, {
            since: clockNow, lastActivityAt: clockNow, canCompleteNow: true,
            tasks: [{ taskId: 'bg_post', label: 'initial', kind: 'bash', startedAt: clockNow, lastActivityAt: clockNow }]
          }, claim, { seq: 2, id: 'turn_2' })
          observer.onMonitorSignal(task.id, {
            type: 'background-task',
            observation: { event: 'updated', providerTaskId: 'bg_post', kind: 'bash', label: 'detailed-name', outputPath: path.join(dir, 'post.log'), outputBytes: 512, startedAt: clockNow, lastActivityAt: clockNow + 50, inTurn: false }
          }, claim, { seq: 2, id: 'turn_2' })
          const postWaitItem = store.get(task.id)?.backgroundWait?.tasks?.find((t) => t.taskId === 'bg_post')
          assert.equal(postWaitItem?.label, 'detailed-name', 'post-turn 期间 updated 必须立即合并 label 进等待栏')
          assert.equal(postWaitItem?.outputPath, path.join(dir, 'post.log'), 'post-turn 期间 updated 必须立即合并 outputPath 进等待栏')

          // 4) Blocker-2 / Astra High-3: dismissOrphaned 遇到台账 CAS 冲突绝不假成功、绝不发假确认事件、绝不误清横幅
          const tCas = store.create({ title: 'rt-cas', prompt: 'p', workdir: dir, backend: 'zcode' })
          const recCas = bgStore.register({ backend: 'zcode', taskId: tCas.id, runId: 'run_cas_1', executionOwner: owner, providerTaskId: 'bg_cas', kind: 'bash', label: 'cas job' }).record
          const orphCas = bgStore.markOrphaned(recCas.backgroundRecordId, { reconciledAt: clockNow, reconciledHost: 'h1', expectedRevision: recCas.revision })
          store.update(tCas.id, { status: 'failed', runId: 'run_cas_1', backgroundWait: bgStoreMod.buildOrphanedBackgroundWait([orphCas]) })
          // 构造并发 CAS 冲突（markNotificationState 因 revision 过时返回 undefined）
          const casConflictStore = {
            list: (f) => bgStore.list(f),
            markNotificationState: () => undefined
          }
          const casEmitted = []
          const casObserver = new ObserverCtor({
            backgroundStore: casConflictStore,
            taskOf: (id) => store.get(id),
            isCurrentRun: () => false,
            updateIf: (id, exp, patch) => store.updateIf(id, exp, patch),
            emitHostMonitorEvent: (id, ev, exp) => { const f = store.appendEvent(id, ev, exp); if (f) casEmitted.push(f); return f },
            pushTask: () => {},
            now: () => clockNow
          })
          const casRes = casObserver.dismissOrphaned(tCas.id)
          assert.equal(casRes.ok, false, 'CAS 冲突：markNotificationState 失败时 dismissOrphaned 必须返回 ok=false')
          assert.equal(casEmitted.length, 0, 'CAS 冲突：未提交成功绝不得发人工确认 monitor 事件')
          assert.equal(store.get(tCas.id)?.backgroundWait?.phase, 'orphaned', 'CAS 冲突：绝不得假清空 orphaned 横幅')
        } finally {
          bgStore.dispose()
        }
      }

      const runM3RedTeamCrossRunDismiss = async (RunnerCtor) => {
        const dir = await mkdtemp(path.join(temp, 'm3-rt-crossrun-'))
        const store = new TaskStore(dir)
        const bgStore = new bgStoreMod.BackgroundTaskStore(dir)
        let escapeCalls = 0
        let finishTurn
        const backend = {
          id: 'zcode', label: 'ZCode', supportsResume: true,
          async probe() { return { ok: true, detail: '' } },
          async start({ events: raw, turn }) {
            const startedAt = Date.now()
            setTimeout(() => {
              raw.onBackgroundWait?.({
                since: startedAt, lastActivityAt: startedAt, canCompleteNow: true,
                tasks: [{ taskId: 'bg_new', label: 'new run job', kind: 'bash', startedAt, lastActivityAt: startedAt }]
              }, turn)
            }, 5)
            finishTurn = () => {
              raw.onBackgroundWait?.(null, turn)
              raw.onEvent({ ts: Date.now(), kind: 'final', text: 'OK' }, turn)
              raw.onTurnEnd({ ok: true, response: 'OK' }, turn)
            }
            return {
              sessionId: 'sess_cross', turnScoped: true,
              async send() {}, async stop() {}, async close() {},
              async completeBackgroundWait() { escapeCalls++; return { ok: true } }
            }
          }
        }
        const runner = new RunnerCtor(store, new Map([['zcode', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }), undefined, { backgroundTaskStore: bgStore })
        try {
          const task = store.create({ title: 'cross-run-dismiss', prompt: 'go', workdir: dir, backend: 'zcode' })
          runner.enqueue(task)
          await waitUntil('cross-run post-turn wait', () => store.get(task.id)?.backgroundWait?.phase === 'post-turn')
          // 旧 orphaned 横幅迟到点击「已知晓，收起提示」：绝不得误触新运行的 post-turn 跳过/取消逃生舱
          const staleClick = await runner.completeBackgroundWait(task.id, { action: 'dismiss-orphaned', runId: 'run_old_dead', since: 1 })
          assert.equal(staleClick.ok, false, '跨运行守卫：旧 dismiss-orphaned 请求绝不得误触新运行的跳过/取消')
          assert.equal(escapeCalls, 0, '跨运行守卫：后端逃生舱调用次数必须为 0')
          // 带当前 runId + since 的合法 skip 仍放行
          const cur = store.get(task.id)
          const validSkip = await runner.completeBackgroundWait(task.id, { action: 'skip', runId: cur.runId, since: cur.backgroundWait.since })
          assert.equal(validSkip.ok, true)
          assert.equal(escapeCalls, 1)
          finishTurn()
          await waitUntil('cross-run done', () => store.get(task.id)?.status === 'done')
        } finally {
          await runner.shutdown()
          bgStore.dispose()
        }
      }

      const runM3RedTeamReconcileAndSidecar = async () => {
        // 1) Blocker-2: markOrphaned 已提交但 events.jsonl 尚未写即崩溃 → 下次启动对账必须补写审计事件且幂等
        {
          const dir = await mkdtemp(path.join(temp, 'm3-rt-crash-replay-'))
          const store = new TaskStore(dir, { recoverRunning: false })
          const bgStore = new bgStoreMod.BackgroundTaskStore(dir)
          const t = store.create({ title: 'crash-mid-reconcile', prompt: 'p', workdir: dir, backend: 'zcode' })
          const deadOwner = { pid: 999997, instance: validInstance(7), token: 'tok-cr', host: 'h' }
          store.update(t.id, { status: 'failed', runId: 'run_cr_1', executionOwner: deadOwner })
          const reg = bgStore.register({ backend: 'zcode', taskId: t.id, runId: 'run_cr_1', executionOwner: deadOwner, providerTaskId: 'bg_cr_1', kind: 'bash', label: 'crashed orphan' }).record
          // 模拟：markOrphaned 已落盘 background-tasks.json，但随后在写 events.jsonl 前进程崩溃（事件数为 0）
          bgStore.markOrphaned(reg.backgroundRecordId, { reconciledAt: Date.now() - 1000, reconciledHost: 'prev-boot', expectedRevision: reg.revision })
          assert.equal(store.readEvents(t.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor').length, 0)
          bgStoreMod.reconcileBackgroundTasksOnStartup({
            store, backgroundStore: bgStore, hostInstanceId: 'next-boot', probe: () => ({ state: 'dead' })
          })
          const afterReplay = store.readEvents(t.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor')
          assert.equal(afterReplay.length, 1, '崩溃补写红证：台账已 orphaned 但事件缺失时，下次重启对账必须补齐审计事件')
          assert.equal(afterReplay[0].eventId, `monitor:reconcile:${reg.backgroundRecordId}:orphaned`)
          assert.equal(store.get(t.id)?.backgroundWait?.phase, 'orphaned')
          // 再跑一次必须幂等不重复写
          bgStoreMod.reconcileBackgroundTasksOnStartup({
            store, backgroundStore: bgStore, hostInstanceId: 'next-boot-2', probe: () => ({ state: 'dead' })
          })
          assert.equal(store.readEvents(t.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor').length, 1)
          bgStore.dispose()
        }
        // 2) Judge High-1: 缺 owner 的旧 run 记录绝不借新 run 的已死 owner；锁内绝不调用 probe（并发新 owner 锁外探测后重试）
        {
          const dir = await mkdtemp(path.join(temp, 'm3-rt-lockprobe-'))
          const store = new TaskStore(dir, { recoverRunning: false })
          const bgStore = new bgStoreMod.BackgroundTaskStore(dir)
          const deadOwnerNew = { pid: 999996, instance: validInstance(6), token: 'tok-new', host: 'h' }
          const t = store.create({ title: 'owner-mismatch', prompt: 'p', workdir: dir, backend: 'zcode' })
          store.update(t.id, { status: 'failed', runId: 'run_new_2', executionOwner: deadOwnerNew })
          // 注册一条缺 executionOwner 的旧 run_old_1 记录
          bgStore.register({ backend: 'zcode', taskId: t.id, runId: 'run_old_1', providerTaskId: 'bg_old', kind: 'bash', label: 'old run job' })
          const resMismatch = bgStoreMod.reconcileBackgroundTasksOnStartup({
            store, backgroundStore: bgStore, hostInstanceId: 'h', probe: () => ({ state: 'dead' })
          })
          assert.equal(resMismatch.skippedUnknown.length, 1, 'High-1：缺 owner 的旧 run 记录绝不得借用不同 runId 的新 run owner 判死')
          assert.equal(resMismatch.reconciledOrphaned.length, 0)

          // 锁内零探活校验：在首次 transaction 内模拟另一宿主并发写入一个未预热的新 running owner
          const tConc = store.create({ title: 'conc-owner', prompt: 'p', workdir: dir, backend: 'zcode' })
          const oldDead = { pid: 999995, instance: validInstance(5), token: 'tok-old', host: 'h' }
          const newLive = { pid: 41099, instance: validInstance(4), token: 'tok-live-new', host: 'h' }
          store.update(tConc.id, { status: 'failed', runId: 'run_c_1', executionOwner: oldDead })
          bgStore.register({ backend: 'zcode', taskId: tConc.id, runId: 'run_c_1', executionOwner: oldDead, providerTaskId: 'bg_c_1', kind: 'bash', label: 'conc job' })
          let inTx = false
          let injectedConcurrent = false
          let probedInLock = false
          const wrappedStore = {
            list: () => store.list(),
            get: (id) => store.get(id),
            transaction: (fn) => {
              inTx = true
              try {
                return store.transaction((tx) => {
                  if (!injectedConcurrent) {
                    injectedConcurrent = true
                    tx.update(tConc.id, { status: 'running', runId: 'run_c_1', executionOwner: newLive })
                  }
                  return fn(tx)
                })
              } finally {
                inTx = false
              }
            }
          }
          bgStoreMod.reconcileBackgroundTasksOnStartup({
            store: wrappedStore,
            backgroundStore: bgStore,
            hostInstanceId: 'h',
            probe: (pid) => {
              if (inTx) probedInLock = true
              return pid === 41099 ? { state: 'alive', instance: newLive.instance } : { state: 'dead' }
            }
          })
          assert.equal(probedInLock, false, 'High-1：store.transaction 锁内严禁执行同步 processOwnerState 探活')
          assert.equal(store.get(tConc.id)?.backgroundWait, undefined, '并发出现活跃新 owner 后，锁外探活确认存活，不得覆盖其 backgroundWait')
          bgStore.dispose()
        }
        // 3) Judge Medium-2: SidecarRuntime.takeoverRuns 独立组合根重启对账闭环
        {
          const dir = await mkdtemp(path.join(temp, 'm3-rt-sidecar-'))
          const prepStore = new TaskStore(dir, { recoverRunning: false })
          const prepBg = new bgStoreMod.BackgroundTaskStore(dir)
          const deadOwner = { pid: 999994, instance: validInstance(3), token: 'tok-sc', host: 'h' }
          const tSc = prepStore.create({ title: 'sidecar-takeover-orphan', prompt: 'p', workdir: dir, backend: 'zcode' })
          prepStore.update(tSc.id, { status: 'running', runId: 'run_sc_1', executionOwner: deadOwner })
          prepBg.register({ backend: 'zcode', taskId: tSc.id, runId: 'run_sc_1', executionOwner: deadOwner, providerTaskId: 'bg_sc_1', kind: 'bash', label: 'sidecar job' })
          prepBg.dispose()
          const sidecar = new sidecarMod.SidecarRuntime(dir)
          try {
            const adopted = sidecar.takeoverRuns([tSc.id])
            assert.equal(adopted.length, 1, 'Sidecar takeoverRuns 必须接管已死任务')
            assert.equal(sidecar.store.get(tSc.id)?.status, 'queued')
            assert.equal(sidecar.store.get(tSc.id)?.backgroundWait?.phase, 'orphaned', 'Sidecar takeoverRuns 必须同步产出 orphaned 等待投影')
            assert.equal(sidecar.backgroundTaskStore.findByProviderTask('zcode', tSc.id, 'run_sc_1', 'bg_sc_1')?.lastKnownStatus, 'orphaned')
            assert.equal(sidecar.store.readEvents(tSc.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor').length, 1)
          } finally {
            await sidecar.close()
          }
        }
        // 4) Real Claude adapter wiring: background_tasks_changed 补 output_file 发 updated + 缺失/未知 task_notification.status 绝不捏造 succeeded/failed
        {
          const dir = await mkdtemp(path.join(temp, 'm3-rt-claude-'))
          const fakeBinDir = path.join(dir, 'bin')
          const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-cl-cli')
          const fsSync = await import('node:fs')
          fsSync.mkdirSync(fakePkgDir, { recursive: true })
          const outFile = path.join(dir, 'claude-bg.log')
          await writeFile(outFile, 'hello', 'utf8')
          const mockCli = path.join(fakePkgDir, 'claude.js')
          await writeFile(mockCli, [
            '#!/usr/bin/env node',
            `const outFile = ${JSON.stringify(outFile)};`,
            `const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');`,
            `process.stdin.resume();`,
            `process.stdin.on('end', () => {`,
            `  emit({ type: 'system', subtype: 'init', session_id: 'sess_cl_rt' });`,
            `  emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'cl_1', task_type: 'local_bash', description: 'step1' }] });`,
            `  emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'cl_1', task_type: 'local_bash', description: 'step1', output_file: outFile }] });`,
            `  emit({ type: 'system', subtype: 'task_notification', task_id: 'cl_1' });`,
            `  emit({ type: 'system', subtype: 'task_started', task_id: 'cl_2', task_type: 'local_bash', description: 'step2' });`,
            `  emit({ type: 'system', subtype: 'task_notification', task_id: 'cl_2', status: 'weird_custom' });`,
            `  emit({ type: 'system', subtype: 'task_started', task_id: 'cl_3', task_type: 'local_bash', description: 'step3' });`,
            `  emit({ type: 'system', subtype: 'task_notification', task_id: 'cl_3', status: 'completed' });`,
            `  emit({ type: 'result', subtype: 'success', result: 'CLAUDE_OK' });`,
            `});`
          ].join('\n'), 'utf8')
          if (process.platform === 'win32') {
            await writeFile(path.join(fakeBinDir, 'claude.cmd'), '@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-cl-cli\\claude.js" %*\r\n', 'utf8')
          } else {
            await writeFile(path.join(fakeBinDir, 'claude'), `#!/bin/sh\nexec node "${mockCli}" "$@"\n`, { mode: 0o755 })
          }
          const prevPath = process.env.PATH ?? ''
          process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`
          try {
            const claude = claudeMod.createClaudeBackend()
            const signals = []
            let doneRes = null
            const session = await claude.start({
              prompt: 'test', workdir: dir, mode: 'yolo', turn: { seq: 1, id: 't1' },
              events: {
                onEvent: () => {},
                onHeartbeat: () => {},
                onMonitorSignal: (sig) => signals.push(sig),
                onTurnEnd: (r) => { doneRes = r }
              }
            })
            await waitUntil('real claude done', () => doneRes !== null)
            await session.close()
            const cl1 = signals.filter((s) => s.observation.providerTaskId === 'cl_1').map((s) => s.observation)
            assert.equal(cl1[0]?.event, 'registered')
            assert.equal(cl1[1]?.event, 'updated', '真实 Claude 适配器：background_tasks_changed 补齐 output_file 必须发 updated')
            assert.equal(cl1[1]?.outputPath, outFile)
            assert.equal(cl1[2]?.event, 'terminal')
            assert.equal(cl1[2]?.outcome, undefined, '真实 Claude 适配器：缺失 status 的 task_notification 绝不得捏造 succeeded')
            const cl2Term = signals.find((s) => s.observation.providerTaskId === 'cl_2' && s.observation.event === 'terminal')?.observation
            assert.equal(cl2Term?.outcome, undefined, '真实 Claude 适配器：未识别 status 绝不得捏造 failed')
            const cl3Term = signals.find((s) => s.observation.providerTaskId === 'cl_3' && s.observation.event === 'terminal')?.observation
            assert.equal(cl3Term?.outcome, 'succeeded', '真实 Claude 适配器：显式 status=completed 准确映射 succeeded')
          } finally {
            process.env.PATH = prevPath
          }
        }
      }

      const runM3RedTeamTurnModelCache = (mod) => {
        globalThis.__resetM3ReactStub?.()
        const base = [
          { seq: 1, ts: 1, kind: 'user', text: 'Q1' },
          { seq: 2, ts: 2, kind: 'monitor', text: '启动', data: { schema: 1, monitorId: 'mon-c', monitorKind: 'background-task', phase: 'started', target: { type: 'background-task', id: 'bg-c' }, liveness: 'alive', progress: 'advancing', evidenceKind: 'target-status', elapsedMs: 0 } },
          { seq: 3, ts: 3, kind: 'text', text: '正文' }
        ]
        const first = mod.useTurnTimeline(base, 'p')
        assert.equal(first.turns[0].monitors?.length, 1)
        const replaced = [
          base[0],
          { seq: 2, ts: 2, kind: 'monitor', text: '重启对账', data: { schema: 1, monitorId: 'mon-c', monitorKind: 'background-task', phase: 'changed', target: { type: 'background-task', id: 'bg-c' }, liveness: 'unknown', progress: 'quiet', evidenceKind: 'process-identity', elapsedMs: 0, reconciled: true, orphaned: true } },
          base[2]
        ]
        const second = mod.useTurnTimeline(replaced, 'p')
        const full = mod.buildTurnTimeline(replaced, 'p')
        assert.deepEqual(second, full, '缓存一致性：同 seq 等长中间事件替换绝不得返回过时旧模型')
        assert.equal(second.detachedMonitors.length, 1)
      }

      await runM3RedTeamObserverAndCas(observerMod.BackgroundTaskObserver)
      await runM3RedTeamCrossRunDismiss(TaskRunner)
      await runM3RedTeamReconcileAndSidecar()
      runM3RedTeamTurnModelCache(turnModelMod)
      console.log('PASS m3-redteam-counterexamples')

      // 变异 6：background-observer.ts dismissOrphaned 忽略 markNotificationState CAS 失败 → 必须触发 CAS 冲突红证
      {
        const out = path.join(temp, 'm3-mut-dismiss-cas.cjs')
        await build({
          entryPoints: [path.resolve('src/main/execution/background-observer.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm3-dismiss-ignores-cas',
            'background-observer.ts',
            '      if (!committed) {\n        failedCount++\n        continue\n      }',
            '      if (!committed) committed = record'
          )]
        })
        const { BackgroundTaskObserver: MutObserver } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM3RedTeamObserverAndCas(MutObserver) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('CAS 冲突：markNotificationState 失败时 dismissOrphaned 必须返回 ok=false'), true, `m3-dismiss-ignores-cas expected CAS failure, got: ${msg}`)
        console.log('MUTATION m3-dismiss-ignores-cas -> m3-redteam-counterexamples')
      }
      // 变异 7：runner.ts completeBackgroundWait 去掉 dismiss-orphaned 跨运行守卫 → 必须触发跨运行误触红证
      {
        const out = path.join(temp, 'm3-mut-stale-dismiss.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm3-stale-dismiss-triggers-skip',
            'runner.ts',
            "    if (expected?.action === 'dismiss-orphaned') {",
            '    if (false) {'
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM3RedTeamCrossRunDismiss(MutRunner) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('跨运行守卫：旧 dismiss-orphaned 请求绝不得误触新运行的跳过/取消'), true, `m3-stale-dismiss-triggers-skip expected cross-run failure, got: ${msg}`)
        console.log('MUTATION m3-stale-dismiss-triggers-skip -> m3-redteam-counterexamples')
      }
      // 变异 8：turnModel.ts useTurnTimeline 退回仅比首尾引用 → 必须触发中间替换缓存分歧红证
      {
        const out = path.join(temp, 'm3-mut-cache-interior.cjs')
        await build({
          entryPoints: [path.resolve('src/renderer/src/hooks/turnModel.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [reactStub, makeSingleFileMutator(
            'm3-turnmodel-cache-skips-interior',
            'turnModel.ts',
            '        for (let i = 0; i < prev.eventLength; i++) {\n          if (events[i] !== prev.events[i]) {\n            prefixIntact = false\n            break\n          }\n        }',
            '        prefixIntact = events[0] === prev.events[0] && events[prev.eventLength - 1] === prev.events[prev.eventLength - 1]'
          )]
        })
        const mutTurnModel = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { runM3RedTeamTurnModelCache(mutTurnModel) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('缓存一致性：同 seq 等长中间事件替换绝不得返回过时旧模型'), true, `m3-turnmodel-cache-skips-interior expected cache parity failure, got: ${msg}`)
        console.log('MUTATION m3-turnmodel-cache-skips-interior -> m3-redteam-counterexamples')
      }

      // ---- M4 后台静默裁决与 I06/I07/§9/§19.2 运行路径级回归与真实源码变异红证 ----
      const zcodeOut = path.join(temp, 'm4-zcode.cjs')
      const zcodeTransportOut = path.join(temp, 'm4-zcode-transport.cjs')
      const agyOut = path.join(temp, 'm4-agy.cjs')
      const bgWaitMonOut = path.join(temp, 'm4-bg-wait-monitor.cjs')
      await Promise.all([
        build({ entryPoints: [path.resolve('src/main/backends/zcode.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: zcodeOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/backends/zcode-transport.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: zcodeTransportOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/backends/agy.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: agyOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/execution/background-wait-monitor.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: bgWaitMonOut, logLevel: 'silent' })
      ])
      const zcodeMod = (await import(pathToFileURL(zcodeOut).href)).default
      const zcodeTransportMod = (await import(pathToFileURL(zcodeTransportOut).href)).default
      const agyMod = (await import(pathToFileURL(agyOut).href)).default
      const bgWaitMonMod = (await import(pathToFileURL(bgWaitMonOut).href)).default
      const fsSyncForM4 = await import('node:fs')

      const makeMultiFileMutator = (id, fileName, replacements) => ({
        name: `mutate-${id}`,
        setup(builder) {
          builder.onLoad({ filter: /[.]ts$/ }, async (args) => {
            if (path.basename(args.path) !== fileName) return undefined
            let src = (await readFile(args.path, 'utf8')).replace(/\r\n/g, '\n')
            for (const [find, replacement] of replacements) {
              const parts = src.split(find)
              if (parts.length !== 2) throw new Error(`变异过期: ${id} (${parts.length - 1} matches in ${fileName})`)
              src = parts.join(replacement)
            }
            return { contents: src, loader: 'ts' }
          })
        }
      })

      // 构造可控 ZCode 假 app-server（记录全部 RPC，支持真实子进程存活验活、backgroundBashOutput 畸形/正常查询、回调触发与排水窗竞速）
      const writeM4FakeZcodeServer = async (dir) => {
        const file = path.join(dir, 'fake-zcode-m4.mjs')
        await writeFile(file, [
          'import fs from "node:fs"',
          'import readline from "node:readline"',
          'import { spawn } from "node:child_process"',
          'const logFile = process.env.M4_RPC_LOG',
          'const mode = process.env.M4_ZCODE_MODE || "silent"',
          'const childPidFile = process.env.M4_CHILD_PID_FILE',
          'const controlFile = process.env.M4_CONTROL_FILE',
          'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n")',
          'const record = (method, params) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify({ method, params }) + "\\n", "utf8") }',
          'let spawnedChild = null',
          'const ensureChild = () => {',
          '  if (!childPidFile || spawnedChild) return',
          '  spawnedChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true })',
          '  fs.writeFileSync(childPidFile, String(spawnedChild.pid), "utf8")',
          '}',
          'let sendCount = 0',
          'const rl = readline.createInterface({ input: process.stdin })',
          'rl.on("line", (line) => {',
          '  if (!line.trim()) return',
          '  const msg = JSON.parse(line)',
          '  record(msg.method, msg.params)',
          '  if (msg.method === "session/create") {',
          '    write({ id: msg.id, result: { session: { sessionId: "sess_m4_1" } } })',
          '    return',
          '  }',
          '  if (msg.method === "session/subscribe" || msg.method === "session/setModel" || msg.method === "session/close") {',
          '    write({ id: msg.id, result: {} })',
          '    return',
          '  }',
          '  if (msg.method === "session/cancelBackgroundTask") {',
          '    write({ id: msg.id, result: { cancelled: true, status: "cancelled", taskId: msg.params?.taskId || "" } })',
          '    return',
          '  }',
          '  if (msg.method === "v4/conversation/backgroundBashOutput") {',
          '    if (mode === "query-hang") return',
          '    if (mode === "query-malformed") {',
          '      if (msg.params?.workId === "exec_m4_bad_workid") {',
          '        write({ id: msg.id, result: { kind: "output", workId: "other_task_id", status: "running", output: "" } })',
          '        return',
          '      }',
          '      if (msg.params?.workId === "exec_m4_no_output") {',
          '        write({ id: msg.id, result: { kind: "output", workId: "exec_m4_no_output", status: "running" } })',
          '        return',
          '      }',
          '    }',
          '    if (mode === "query-running" && msg.params?.workId === "exec_m4_bash") {',
          '      write({ id: msg.id, result: { kind: "output", workId: "exec_m4_bash", status: "running", output: "", truncated: false, outputPath: "/tmp/exec_m4_bash.log" } })',
          '      return',
          '    }',
          '    write({ id: msg.id, result: { kind: "unavailable", workId: msg.params?.workId || "" } })',
          '    return',
          '  }',
          '  if (msg.method === "session/send") {',
          '    sendCount++',
          '    write({ id: msg.id, result: {} })',
          '    if (mode === "delegate-leader-capped" && sendCount === 1) {',
          '      write({ method: "session/event", params: { type: "model.streaming", payload: { kind: "text_delta", delta: "FIRST_LEADER_REPLY <delegate to=\\"worker\\">run work</delegate>" } } })',
          '      write({ method: "session/event", params: { type: "turn.completed", payload: { response: "FIRST_LEADER_REPLY <delegate to=\\"worker\\">run work</delegate>", usage: { inputTokens: 10, outputTokens: 5 } } } })',
          '      return',
          '    }',
          '    ensureChild()',
          '    if (mode === "drain-fallback-repop") {',
          '      write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_drain_1", toolCallId: "tc_1", toolName: "Bash", taskKind: "bash", status: "running", description: "Drain job 1" } } })',
          '      setTimeout(() => {',
          '        write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_drain_1", toolName: "Bash", taskKind: "bash", status: "completed", description: "Drain job 1" } } })',
          '      }, 120)',
          '      setTimeout(() => {',
          '        write({ method: "session/event", params: { type: "tool.updated", payload: { kind: "result", toolCallId: "tc_2", toolName: "Bash", result: { success: true, content: "Command moved to the background with ID: exec_m4_fallback_2" } } } })',
          '      }, 340)',
          '    } else if (mode === "query-running") {',
          '      write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_bash", toolCallId: "tc_1", toolName: "Bash", taskKind: "bash", status: "running", description: "Silent bash watcher", outputPath: "/tmp/exec_m4_bash.log" } } })',
          '      write({ method: "session/event", params: { type: "session.updated", payload: { agentId: "agent_m4_sub", background: true, description: "Silent subagent" } } })',
          '    } else if (mode === "query-malformed") {',
          '      write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_bad_workid", toolCallId: "tc_1", toolName: "Bash", taskKind: "bash", status: "running", description: "Bad workId bash" } } })',
          '      write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_no_output", toolCallId: "tc_2", toolName: "Bash", taskKind: "bash", status: "running", description: "No output field bash" } } })',
          '    } else if (mode === "silent-429-child") {',
          '      write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_silent", toolCallId: "tc_1", toolName: "Bash", taskKind: "bash", status: "running", description: "Quiet background job 429 rate_limit timeout" } } })',
          '    } else if (mode === "drain-handover") {',
          '      write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_drain", toolCallId: "tc_1", toolName: "Bash", taskKind: "bash", status: "running", description: "Drain handover job" } } })',
          '      setTimeout(() => {',
          '        write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_drain", toolName: "Bash", taskKind: "bash", status: "completed", description: "Drain handover job" } } })',
          '      }, 140)',
          '      setTimeout(() => {',
          '        write({ method: "session/event", params: { type: "turn.started", payload: { backgroundSource: "exec_m4_drain" } } })',
          '        write({ method: "session/event", params: { type: "model.streaming", payload: { kind: "text_delta", delta: "CALLBACK-WON" } } })',
          '        write({ method: "session/event", params: { type: "turn.completed", payload: { response: "CALLBACK-WON", usage: { inputTokens: 12, outputTokens: 6 } } } })',
          '      }, 340)',
          '    } else if (mode === "controlled-callback") {',
          '      write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_ctrl", toolCallId: "tc_1", toolName: "Bash", taskKind: "bash", status: "running", description: "Controlled callback job" } } })',
          '      const poll = setInterval(() => {',
          '        if (controlFile && fs.existsSync(controlFile)) {',
          '          clearInterval(poll)',
          '          write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_ctrl", toolName: "Bash", taskKind: "bash", status: "completed", description: "Controlled callback job" } } })',
          '          write({ method: "session/event", params: { type: "turn.started", payload: { backgroundSource: "exec_m4_ctrl" } } })',
          '          write({ method: "session/event", params: { type: "model.streaming", payload: { kind: "text_delta", delta: "CALLBACK-DONE" } } })',
          '          write({ method: "session/event", params: { type: "turn.completed", payload: { response: "CALLBACK-DONE", usage: { inputTokens: 12, outputTokens: 6 } } } })',
          '        }',
          '      }, 15)',
          '    } else {',
          '      write({ method: "session/event", params: { type: "session.updated", payload: { taskId: "exec_m4_silent", toolCallId: "tc_1", toolName: "Bash", taskKind: "bash", status: "running", description: "Quiet background job" } } })',
          '    }',
          '    write({ method: "session/event", params: { type: "model.streaming", payload: { kind: "text_delta", delta: "STARTED_HALFWAY" } } })',
          '    write({ method: "session/event", params: { type: "turn.completed", payload: { response: "STARTED_HALFWAY", usage: { inputTokens: 10, outputTokens: 5 } } } })',
          '    return',
          '  }',
          '  write({ id: msg.id, result: {} })',
          '})'
        ].join('\n'), 'utf8')
        return file
      }

      const withBgEnv = async (patch, body) => {
        const keys = [
          'AGENTDECK_BG_STALE_CAP_MS', 'AGENTDECK_BG_QUIET_MS', 'AGENTDECK_BG_WAIT_CAP_MS',
          'AGENTDECK_BG_KEEPALIVE_MS', 'AGENTDECK_BG_QUERY_POLL_MS', 'AGENTDECK_BG_DRAIN_GRACE_MS',
          'M4_RPC_LOG', 'M4_ZCODE_MODE', 'M4_CHILD_PID_FILE', 'M4_CONTROL_FILE'
        ]
        const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
        for (const k of keys) delete process.env[k]
        Object.assign(process.env, patch)
        try { return await body() } finally {
          for (const k of keys) {
            if (prev[k] === undefined) delete process.env[k]
            else process.env[k] = prev[k]
          }
        }
      }

      const isPidAlive = (pid) => {
        if (!Number.isFinite(pid) || pid <= 0) return false
        try { process.kill(pid, 0); return true } catch { return false }
      }
      const killPidQuietly = (pid) => {
        if (!Number.isFinite(pid) || pid <= 0) return
        try { process.kill(pid, 'SIGKILL') } catch {}
      }

      // M4-1：真实 TaskRunner + ZCode 静默不误杀、不按成功收尾、总上限 capped（真实子进程仍存活、isIdle=true、含 429 标签零自动重试、重启 I15 孤儿对账 + dismiss 全链路）
      const runM4SilentAndCapped = async (RunnerCtor, createZcode) => {
        const dir = await mkdtemp(path.join(temp, 'm4-silent-'))
        const rpcLog = path.join(dir, 'rpc.jsonl')
        const childPidFile = path.join(dir, 'child.pid')
        const server = await writeM4FakeZcodeServer(dir)
        const store = new TaskStore(dir)
        const bgStore = new bgStoreMod.BackgroundTaskStore(dir)
        const zcode = createZcode(() => ({ nodePath: process.execPath, zcodePath: server }))
        const runner = new RunnerCtor(store, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 10 }), undefined, { backgroundTaskStore: bgStore })
        const readRpcs = () => {
          try { return fsSyncForM4.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
        }
        let childPid = 0
        await withBgEnv({
          M4_RPC_LOG: rpcLog,
          M4_ZCODE_MODE: 'silent-429-child',
          M4_CHILD_PID_FILE: childPidFile,
          AGENTDECK_BG_QUIET_MS: '80',
          AGENTDECK_BG_STALE_CAP_MS: '180',
          AGENTDECK_BG_WAIT_CAP_MS: '550',
          AGENTDECK_BG_KEEPALIVE_MS: '1000',
          AGENTDECK_BG_QUERY_POLL_MS: '60000'
        }, async () => {
          try {
            const task = store.create({ title: 'm4-silent', prompt: 'run bg', workdir: dir, backend: 'zcode' })
            runner.enqueue(task)
            await waitUntil('m4 stalled progress', () => {
              const t = store.get(task.id)
              return t?.status === 'running' && t.backgroundWait?.phase === 'post-turn' && t.backgroundWait?.progress === 'stalled'
            }, 4000)
            childPid = Number(fsSyncForM4.readFileSync(childPidFile, 'utf8').trim())
            assert.equal(isPidAlive(childPid), true, 'M4 前置：测试子进程必须已启动存活')
            // 跨过 stallMs 后：严禁取消、严禁提前收尾
            assert.equal(readRpcs().filter((r) => r.method === 'session/cancelBackgroundTask').length, 0, 'I06 违例：静默期绝不得发 cancelBackgroundTask')
            assert.equal(store.get(task.id)?.status, 'running', 'I06 违例：静默期绝不得提前结束任务')
            assert.equal(runner.monitorManager.activeOwnerCount() >= 1, true, 'M4：等待期宿主 MonitorManager 必须持有在途 owner 记录')

            // 等待到达总上限 bgWaitCapMs
            await waitUntil('m4 capped terminal', () => {
              const st = store.get(task.id)?.status
              return st === 'failed' || st === 'done'
            }, 6000)
            // 等待超过 retryBackoffMs（10ms）与短窗口，验证不自动重试且不树杀后台子进程
            await new Promise((r) => setTimeout(r, 120))
            const finalTask = store.get(task.id)
            assert.equal(finalTask?.status, 'failed', 'I07 违例：总上限到期绝不得按 ok=true 伪造成功')
            assert.equal((finalTask?.error ?? '').includes('达到总上限'), true, 'I07：总上限错误文案必须明确指出达到总上限')
            assert.equal((finalTask?.error ?? '').includes('结果尚未确认'), true, 'I07：总上限错误文案必须标明结果尚未确认')
            assert.equal(finalTask?.failure?.retryable, false, 'I07 违例：含 429/timeout 文案标签的后台触顶绝不得标为 retryable')
            assert.equal(finalTask?.failure?.code === 'rate_limit', false, 'I07 违例：任务标签含 429 不得误归类为 rate_limit')
            assert.equal(finalTask?.attempt ?? 0, 0, 'I07 违例：含 429 标签的总上限触顶绝不得触发自动重试')
            assert.equal(readRpcs().filter((r) => r.method === 'session/cancelBackgroundTask').length, 0, '§19.2 违例：总上限到期绝不得取消后台任务')
            assert.equal(readRpcs().filter((r) => r.method === 'session/close').length, 0, 'Blocker 违例：ZCode 触顶绝不得 closeSession 杀 app-server')
            assert.equal(isPidAlive(childPid), true, 'Blocker 违例：ZCode 触顶后 app-server 进程树内的后台子进程必须保持存活')
            assert.equal(runner.isIdle(), true, 'M4：ZCode 触顶保留活会话后 runner.isIdle() 仍必须为 true（不泄漏运行槽）')

            const events = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER)
            assert.equal(events.some((e) => e.kind === 'final'), false, 'I07：总上限到期绝不得把首回合半截回复发成 final')
            const monEvents = events.filter((e) => e.kind === 'monitor' && e.data?.target?.id === 'exec_m4_silent')
            assert.equal(monEvents.some((e) => e.data?.phase === 'changed' && e.data?.progress === 'stalled'), true, 'I06：静默必须落盘 progress=stalled 结构化 monitor 事件')
            assert.equal(monEvents.some((e) => e.data?.liveness === 'dead'), false, 'I06：静默与总上限全过程绝不得将 liveness 判为 dead')
            const endMon = monEvents.find((e) => e.data?.phase === 'ended')
            assert.equal(endMon?.data?.exit, 'capped', 'I07：结束 monitor 事件 exit 必须为 capped')
            assert.equal(endMon?.data?.reasonCode, 'total-cap')
            assert.equal(endMon?.data?.endedBy, 'manager')
            assert.equal(endMon?.data?.targetOutcome, 'unknown', 'I07：无主动查询证实 running 时 targetOutcome 必须为 unknown')
            // 台账绝不伪造 completed/failed/dead
            const ledgerRec = bgStore.list({ taskId: task.id })[0]
            assert.equal(ledgerRec?.lastKnownStatus, 'running', 'I07/I15：总上限截断绝不得把台账记录伪造为 completed/failed')
            assert.equal(runner.monitorManager.activeOwnerCount(), 0, 'I13：总上限收尾后宿主 MonitorManager 在途 owner 必须归零')

            // M4 → 重启 → I15 孤儿对账 → dismiss-orphaned 全链路验证
            await runner.shutdown()
            bgStore.dispose()
            killPidQuietly(childPid)
            childPid = 0
            const restartStore = new TaskStore(dir, { recoverRunning: false })
            const restartBgStore = new bgStoreMod.BackgroundTaskStore(dir)
            const restartRunner = new RunnerCtor(restartStore, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { backgroundTaskStore: restartBgStore })
            try {
              const recRes = bgStoreMod.reconcileBackgroundTasksOnStartup({
                store: restartStore,
                backgroundStore: restartBgStore,
                hostInstanceId: 'electron-m4-restarted',
                probe: () => ({ state: 'dead' }),
                pushEvent: () => {},
                notifyTaskChanged: () => {}
              })
              assert.equal(recRes.reconciledOrphaned.length, 1, 'M4→I15：capped 后重启必须将未确认 running 台账对账为 orphaned')
              assert.equal(restartStore.get(task.id)?.backgroundWait?.phase, 'orphaned', 'M4→I15：重启后任务必须呈现 orphaned 等待态')
              const dismiss = await restartRunner.completeBackgroundWait(task.id, { action: 'dismiss-orphaned' })
              assert.equal(dismiss.ok, true, 'M4→I15：人工 dismiss-orphaned 必须成功收口')
              assert.equal(restartStore.get(task.id)?.backgroundWait, undefined, 'M4→I15：dismiss-orphaned 后必须清空 backgroundWait')
            } finally {
              await restartRunner.shutdown()
              restartBgStore.dispose()
            }
          } finally {
            killPidQuietly(childPid)
            await runner.shutdown().catch(() => {})
            try { bgStore.dispose() } catch {}
          }
        })
      }

      // M4-2：ZCode 同实例主动查询（v4/conversation/backgroundBashOutput）+ 双向跨任务 liveness/running 严格隔离 + 终态查询撤销旧 running + 畸形回包拒认 + 传输层超时/取消零 pending 泄漏
      const runM4ZcodeQueryAndIsolation = async (RunnerCtor, createZcode, bgWaitMod = bgWaitMonMod) => {
        // 2a) 真实 TaskRunner + ZCode 同实例主动查询与单任务隔离
        {
          const dir = await mkdtemp(path.join(temp, 'm4-query-'))
          const rpcLog = path.join(dir, 'rpc.jsonl')
          const server = await writeM4FakeZcodeServer(dir)
          const store = new TaskStore(dir)
          const bgStore = new bgStoreMod.BackgroundTaskStore(dir)
          const zcode = createZcode(() => ({ nodePath: process.execPath, zcodePath: server }))
          const runner = new RunnerCtor(store, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { backgroundTaskStore: bgStore })
          const readRpcs = () => {
            try { return fsSyncForM4.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
          }
          await withBgEnv({
            M4_RPC_LOG: rpcLog,
            M4_ZCODE_MODE: 'query-running',
            AGENTDECK_BG_QUIET_MS: '90',
            AGENTDECK_BG_STALE_CAP_MS: '200',
            AGENTDECK_BG_WAIT_CAP_MS: '600',
            AGENTDECK_BG_KEEPALIVE_MS: '1000',
            AGENTDECK_BG_QUERY_POLL_MS: '60'
          }, async () => {
            try {
              const task = store.create({ title: 'm4-query', prompt: 'run both', workdir: dir, backend: 'zcode' })
              runner.enqueue(task)
              await waitUntil('m4 query stalled', () => {
                const t = store.get(task.id)
                return t?.status === 'running' && t.backgroundWait?.phase === 'post-turn' && t.backgroundWait?.progress === 'stalled'
              }, 4000)
              const rpcsNow = readRpcs()
              assert.equal(rpcsNow.some((r) => r.method === 'v4/conversation/backgroundBashOutput' && r.params?.workId === 'exec_m4_bash'), true, '§19.2：enforce 模式必须对 bash 任务发起同实例 backgroundBashOutput 查询')
              assert.equal(rpcsNow.some((r) => r.method === 'v4/conversation/backgroundBashOutput' && r.params?.workId === 'agent_m4_sub'), false, '§19.2：非 bash 子代理不得发 backgroundBashOutput')
              const waitSnap = store.get(task.id)?.backgroundWait
              assert.equal(waitSnap?.progress, 'stalled', '§19.2 违例：无输出变化的主动查询绝不得刷新 progress 掩盖 stalled')
              const bashItem = waitSnap?.tasks.find((t) => t.taskId === 'exec_m4_bash')
              const subItem = waitSnap?.tasks.find((t) => t.taskId === 'agent_m4_sub')
              assert.equal(bashItem?.liveness, 'alive', '§19.2：主动查询确认 running 的 bash 任务 liveness 必须为 alive')
              assert.equal(subItem?.liveness, 'unknown', '§16 违例：单任务存活绝不得传染给同回合其他未证实任务')

              await waitUntil('m4 query capped', () => {
                const st = store.get(task.id)?.status
                return st === 'failed' || st === 'done'
              }, 6000)
              const finalTask = store.get(task.id)
              assert.equal(finalTask?.status, 'failed', 'I07 违例：总上限到期绝不得按 ok=true 伪造成功')
              assert.equal((finalTask?.error ?? '').includes('仍在运行、被预算截断'), true, '§19.2：主动查询证实 running 时 capped 文案必须写明「仍在运行、被预算截断」')
              assert.equal(readRpcs().filter((r) => r.method === 'session/cancelBackgroundTask').length, 0, '§19.2 违例：总上限到期绝不得取消后台任务')
              const events = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER)
              const bashEnd = events.find((e) => e.kind === 'monitor' && e.data?.phase === 'ended' && e.data?.target?.id === 'exec_m4_bash')
              const subEnd = events.find((e) => e.kind === 'monitor' && e.data?.phase === 'ended' && e.data?.target?.id === 'agent_m4_sub')
              assert.equal(bashEnd?.data?.targetOutcome, 'running', '§19.2：bash 任务 capped 结束 targetOutcome 必须为 running')
              assert.equal(bashEnd?.data?.liveness, 'alive')
              assert.equal(subEnd?.data?.targetOutcome, 'unknown', '§16 违例：单任务存活绝不得传染给同回合其他未证实任务')
              assert.equal(subEnd?.data?.liveness, 'unknown')
              assert.equal(runner.monitorManager.activeOwnerCount(), 0)
            } finally {
              await runner.shutdown()
              bgStore.dispose()
            }
          })
        }
        // 2b) 畸形 backgroundBashOutput 回包（workId 串任务 / 缺 output 字段）绝不得误判 running
        {
          const dir = await mkdtemp(path.join(temp, 'm4-malformed-'))
          const server = await writeM4FakeZcodeServer(dir)
          const store = new TaskStore(dir)
          const zcode = createZcode(() => ({ nodePath: process.execPath, zcodePath: server }))
          const runner = new RunnerCtor(store, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
          await withBgEnv({
            M4_ZCODE_MODE: 'query-malformed',
            AGENTDECK_BG_QUIET_MS: '70',
            AGENTDECK_BG_STALE_CAP_MS: '150',
            AGENTDECK_BG_WAIT_CAP_MS: '420',
            AGENTDECK_BG_KEEPALIVE_MS: '1000',
            AGENTDECK_BG_QUERY_POLL_MS: '50'
          }, async () => {
            try {
              const task = store.create({ title: 'm4-malformed', prompt: 'run malformed', workdir: dir, backend: 'zcode' })
              runner.enqueue(task)
              await waitUntil('m4 malformed capped', () => store.get(task.id)?.status === 'failed', 4000)
              const events = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER)
              const endMons = events.filter((e) => e.kind === 'monitor' && e.data?.phase === 'ended')
              assert.equal(endMons.length >= 2, true)
              assert.equal(endMons.every((e) => e.data?.targetOutcome === 'unknown'), true, '协议严谨性：workId 不匹配或缺失 output 字段绝不得判定为 running')
            } finally {
              await runner.shutdown()
            }
          })
        }
        // 2c) 双向跨任务存活/running 隔离 + 终态查询撤销旧 running 证据（假时钟确定性验证）
        {
          // 方向 A：A 终态时无 taskId 调用 noteProgress，已过 TTL 的 B 绝不得被传染为 alive
          const mcA = clean.createManualMonitorClock()
          const mgrA = new clean.MonitorManager({ clock: mcA, hostInstanceId: 'm4-iso-a', mode: { default: 'enforce' } })
          let activeTasksA = [
            { taskId: 'task_A', label: 'A', kind: 'bash', startedAt: mcA.wallNow(), lastActivityAt: mcA.wallNow() },
            { taskId: 'task_B', label: 'B', kind: 'bash', startedAt: mcA.wallNow(), lastActivityAt: mcA.wallNow() }
          ]
          const updatesA = []
          const capsA = []
          const ctrlA = bgWaitMod.openBackgroundWaitMonitor({
            since: mcA.wallNow(),
            tasks: () => activeTasksA,
            onStateChange: (u) => updatesA.push(u),
            onCapped: (d) => capsA.push(d)
          }, { manager: mgrA, identity: { taskId: 't_iso_a', runId: 'r_iso_a' }, targetId: 'bg-wait', attempt: 1, quietMs: 80, stallMs: 160, evidenceTtlMs: 100, totalMs: 300 })
          mcA.advance(160) // A 和 B 均已过 TTL（100ms）且 stalled
          assert.equal(updatesA.at(-1)?.taskLiveness?.task_B, 'unknown')
          // A 终态移除，B 仍挂起，不带 taskId 喂集合进展
          activeTasksA = [activeTasksA[1]]
          ctrlA.noteProgress('terminal:task_A', 'target-status')
          assert.equal(updatesA.at(-1)?.taskLiveness?.task_B, 'unknown', '方向A跨任务传染违例：A 终态无 ID noteProgress 绝不得将已过 TTL 的 B 刷为 alive')
          assert.equal(updatesA.at(-1)?.liveness, 'unknown', '方向A跨任务传染违例：仅剩已过 TTL 的 B 时聚合 liveness 必须保持 unknown')
          mcA.advance(140)
          assert.equal(capsA.length, 1)
          assert.equal(capsA[0].taskLiveness.task_B, 'unknown')
          assert.equal(capsA[0].liveness, 'unknown')
          assert.equal(capsA[0].targetOutcome, 'unknown')
          mgrA.dispose('disposed')

          // 方向 B：A 曾被查出 running 后过期，B 有普通进展 → 触顶时 runningTaskIds=[] 且 targetOutcome='unknown'
          const mcB = clean.createManualMonitorClock()
          const mgrB = new clean.MonitorManager({ clock: mcB, hostInstanceId: 'm4-iso-b', mode: { default: 'enforce' } })
          const activeTasksB = [
            { taskId: 'task_A', label: 'A', kind: 'bash', startedAt: mcB.wallNow(), lastActivityAt: mcB.wallNow() },
            { taskId: 'task_B', label: 'B', kind: 'bash', startedAt: mcB.wallNow(), lastActivityAt: mcB.wallNow() }
          ]
          let allowARunning = true
          const capsB = []
          const ctrlB = bgWaitMod.openBackgroundWaitMonitor({
            since: mcB.wallNow(),
            tasks: () => activeTasksB,
            queryTask: async (id) => {
              if (id === 'task_A' && allowARunning) return { kind: 'output', status: 'running', outputBytes: 0, outputSignature: '0||running' }
              return { kind: 'unavailable' }
            },
            onCapped: (d) => capsB.push(d)
          }, { manager: mgrB, identity: { taskId: 't_iso_b', runId: 'r_iso_b' }, targetId: 'bg-wait', attempt: 1, quietMs: 120, stallMs: 180, evidenceTtlMs: 100, queryPollMs: 40, totalMs: 220 })
          mcB.advance(40)
          await new Promise((r) => setImmediate(r))
          allowARunning = false
          mcB.advance(100) // t=140：A 的 running 查询证据已过 TTL(100ms)；此时给 B 喂普通进展
          ctrlB.noteProgress('b:progress', 'target-status', 'task_B')
          mcB.advance(80) // t=220 触顶
          assert.equal(capsB.length, 1)
          assert.deepEqual(capsB[0].runningTaskIds, [], '方向B违例：A 证据已过期后触顶 runningTaskIds 必须为空')
          assert.equal(capsB[0].targetOutcome, 'unknown', '方向B违例：A 过期 + B 仅普通进展时触顶 targetOutcome 绝不得沿用旧 running')
          mgrB.dispose('disposed')

          // 终态查询撤销矛盾的旧 running 缓存（TTL 内查到 completed → 立刻撤销 running，不抢回调但触顶不得报 running）
          const mcC = clean.createManualMonitorClock()
          const mgrC = new clean.MonitorManager({ clock: mcC, hostInstanceId: 'm4-iso-c', mode: { default: 'enforce' } })
          let queryPhase = 0
          const capsC = []
          bgWaitMod.openBackgroundWaitMonitor({
            since: mcC.wallNow(),
            tasks: () => [{ taskId: 'task_C', label: 'C', kind: 'bash', startedAt: mcC.wallNow(), lastActivityAt: mcC.wallNow() }],
            queryTask: async () => {
              queryPhase++
              if (queryPhase === 1) return { kind: 'output', status: 'running', outputBytes: 0, outputSignature: '0||running' }
              return { kind: 'output', status: 'completed', outputBytes: 4, outputSignature: '4|done|completed' }
            },
            onCapped: (d) => capsC.push(d)
          }, { manager: mgrC, identity: { taskId: 't_iso_c', runId: 'r_iso_c' }, targetId: 'bg-wait', attempt: 1, quietMs: 200, stallMs: 300, evidenceTtlMs: 500, queryPollMs: 40, totalMs: 120 })
          mcC.advance(40); await new Promise((r) => setImmediate(r))
          mcC.advance(40); await new Promise((r) => setImmediate(r))
          assert.equal(queryPhase, 2, '终态查询前置：两次 poll 均须完成')
          mcC.advance(40)
          assert.equal(capsC.length, 1)
          assert.deepEqual(capsC[0].runningTaskIds, [], '终态查询必须撤销矛盾的旧 running 缓存')
          assert.equal(capsC[0].targetOutcome, 'unknown', '终态查询撤销后触顶绝不得误报仍在运行')
          mgrC.dispose('disposed')

          // 同任务普通状态/进展绝不得给历史查询的 running 证据续期（判官/Astra 第 2 轮反例）
          const mcD = clean.createManualMonitorClock()
          const mgrD = new clean.MonitorManager({ clock: mcD, hostInstanceId: 'm4-iso-d', mode: { default: 'enforce' } })
          let allowDRunning = true
          const capsD = []
          const ctrlD = bgWaitMod.openBackgroundWaitMonitor({
            since: mcD.wallNow(),
            tasks: () => [{ taskId: 'task_R', label: 'R', kind: 'bash', startedAt: mcD.wallNow(), lastActivityAt: mcD.wallNow() }],
            queryTask: async () => allowDRunning
              ? { kind: 'output', status: 'running', outputBytes: 0, outputSignature: '0||running' }
              : { kind: 'unavailable' },
            onCapped: (d) => capsD.push(d)
          }, { manager: mgrD, identity: { taskId: 't_iso_d', runId: 'r_iso_d' }, targetId: 'bg-wait', attempt: 1, quietMs: 200, stallMs: 300, evidenceTtlMs: 60, queryPollMs: 20, totalMs: 135 })
          mcD.advance(20); await new Promise((r) => setImmediate(r))
          allowDRunning = false
          mcD.advance(50) // t=70（距 t=20 仅 50 < 60，普通进展只刷 livenessAt，绝不刷 runningVerifiedAt）
          ctrlD.noteProgress('status-70', 'target-status', 'task_R')
          ctrlD.noteEvidence('target-status', 'ev-70', 'task_R')
          mcD.advance(50) // t=120（距 t=20 已 100 >= 60）
          ctrlD.noteProgress('status-120', 'target-status', 'task_R')
          mcD.advance(15) // t=135 触顶
          assert.equal(capsD.length, 1)
          assert.equal(capsD[0].taskLiveness.task_R, 'alive', '普通进展应继续维持同任务存活态')
          assert.deepEqual(capsD[0].runningTaskIds, [], '同任务续期违例：普通状态/进展绝不得给历史查询 running 证据续期')
          assert.equal(capsD[0].targetOutcome, 'unknown', '同任务续期违例：查询 running 过期后触顶 targetOutcome 必须归 unknown')
          mgrD.dispose('disposed')
        }
        // 2d) ZcodeConnection.request 超时与 AbortSignal 立即摘除 pending，防查询无响应导致 pending 泄漏
        {
          const dir = await mkdtemp(path.join(temp, 'm4-rpc-leak-'))
          const server = await writeM4FakeZcodeServer(dir)
          const conn = new zcodeTransportMod.ZcodeConnection(process.execPath, server, dir, { M4_ZCODE_MODE: 'query-hang' })
          try {
            await conn.request('session/create', {})
            assert.equal(conn.pendingCount(), 0)
            let timedOutErr = null
            try { await conn.request('v4/conversation/backgroundBashOutput', { sessionId: 's', workId: 'w' }, { timeoutMs: 40 }) } catch (e) { timedOutErr = e }
            assert.equal(Boolean(timedOutErr), true, 'RPC 超时必须 reject')
            assert.equal(conn.pendingCount(), 0, '传输层超时必须立即摘除 pending，零泄漏')
            const ac = new AbortController()
            const p = conn.request('v4/conversation/backgroundBashOutput', { sessionId: 's', workId: 'w2' }, { signal: ac.signal })
            assert.equal(conn.pendingCount(), 1)
            ac.abort()
            let abortedErr = null
            try { await p } catch (e) { abortedErr = e }
            assert.equal(Boolean(abortedErr), true, 'AbortSignal 取消必须 reject')
            assert.equal(conn.pendingCount(), 0, '传输层取消必须立即摘除 pending，零泄漏')
          } finally {
            await conn.kill().catch(() => {})
          }
        }
      }

      // M4-3：真实 TaskRunner + ZCode 的 background-task off vs shadow（含 sink-throw/ring-full/duplicate-signal）全量业务差分 + 假时钟契约 + 人工跳过
      const runM4ShadowOffDiffAndManual = async (RunnerCtor, createZcode, bgWaitMod = bgWaitMonMod) => {
        // 3a) 真实 TaskRunner + ZCode：off vs shadow + 3 故障注入，业务事件/RPC/调度次数逐字节一致
        const runModeCase = async (mode, fault) => {
          const dir = await mkdtemp(path.join(temp, `m4-diff-${mode}-${fault ?? 'clean'}-`))
          const rpcLog = path.join(dir, 'rpc.jsonl')
          const controlFile = path.join(dir, 'continue.flag')
          const server = await writeM4FakeZcodeServer(dir)
          const store = new TaskStore(dir)
          let schedules = 0
          let sinkWrites = 0
          let monoNow = 0
          const spyClock = {
            monotonicNow: () => monoNow,
            wallNow: () => Date.now(),
            schedule() { schedules++; throw new Error(`background-task ${mode} must not schedule timers`) }
          }
          const hostManager = new clean.MonitorManager({
            clock: spyClock,
            hostInstanceId: `m4-diff-${mode}`,
            mode: { default: mode },
            ...(fault === 'ring-full' ? { ringCapacity: 2 } : {}),
            traceSink: {
              write() {
                sinkWrites++
                if (fault === 'sink-throw') throw new Error('injected shadow sink failure')
              }
            }
          })
          const zcode = createZcode(() => ({ nodePath: process.execPath, zcodePath: server }))
          const runner = new RunnerCtor(store, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: hostManager })
          const readRpcs = () => {
            try { return fsSyncForM4.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
          }
          return await withBgEnv({
            M4_RPC_LOG: rpcLog,
            M4_ZCODE_MODE: 'controlled-callback',
            M4_CONTROL_FILE: controlFile,
            AGENTDECK_BG_QUIET_MS: '40',
            AGENTDECK_BG_STALE_CAP_MS: '90',
            AGENTDECK_BG_WAIT_CAP_MS: '180',
            AGENTDECK_BG_KEEPALIVE_MS: '1000',
            AGENTDECK_BG_QUERY_POLL_MS: '35'
          }, async () => {
            try {
              const task = store.create({ title: 'm4-diff', prompt: 'run bg', workdir: dir, backend: 'zcode' })
              runner.enqueue(task)
              await waitUntil(`m4 diff ${mode} post-turn`, () => store.get(task.id)?.backgroundWait?.phase === 'post-turn', 4000)
              // 故意跨过 quiet(40)/stall(90)/totalCap(180) 后再投递回调：off 与 shadow 都绝不得触发本地 capped/stalled/query
              monoNow += 250
              await new Promise((r) => setTimeout(r, 240))
              assert.equal(store.get(task.id)?.status, 'running', `§9 违例：${mode} 模式下绝不得触发后台触顶或改写运行状态`)
              assert.equal(store.get(task.id)?.backgroundWait?.progress, undefined, `§9 违例：${mode} 模式下绝不得向业务快照写入 stalled/quiet`)
              const waitSnapshotDuringRun = store.get(task.id)?.backgroundWait
              const normalizedWaitSnap = waitSnapshotDuringRun
                ? {
                    phase: waitSnapshotDuringRun.phase,
                    canCompleteNow: waitSnapshotDuringRun.canCompleteNow,
                    progress: waitSnapshotDuringRun.progress,
                    tasks: waitSnapshotDuringRun.tasks.map((t) => ({ taskId: t.taskId, label: t.label, kind: t.kind, liveness: t.liveness }))
                  }
                : null
              if (fault === 'duplicate-signal') {
                // 重复交付同监控信号验证 shadow 幂等不伤业务
                for (const rec of hostManager.list('background-task')) {
                  hostManager.port.deliver({ kind: 'progress', identity: rec.identity, monitorId: rec.monitorId, target: rec.target, evidence: 'target-status', fingerprint: 'dup-fp' })
                  hostManager.port.deliver({ kind: 'progress', identity: rec.identity, monitorId: rec.monitorId, target: rec.target, evidence: 'target-status', fingerprint: 'dup-fp' })
                }
              }
              fsSyncForM4.writeFileSync(controlFile, 'go', 'utf8')
              await waitUntil(`m4 diff ${mode} done`, () => store.get(task.id)?.status === 'done', 4000)
              const rpcs = readRpcs()
              const trace = hostManager.drainTrace()
              // 全字段比对正式事件流（仅剥离非确定性 ts / eventId / runId / turnId / monitorId / elapsedMs）
              const stripVolatile = (obj) => {
                if (!obj || typeof obj !== 'object') return obj
                if (Array.isArray(obj)) return obj.map(stripVolatile)
                const out = {}
                for (const [k, v] of Object.entries(obj)) {
                  if (['ts', 'eventId', 'runId', 'turnId', 'monitorId', 'elapsedMs', 'since', 'lastActivityAt', 'startedAt'].includes(k)) continue
                  out[k] = stripVolatile(v)
                }
                return out
              }
              const normalizedEvents = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER).map(stripVolatile)
              return {
                status: store.get(task.id)?.status,
                result: store.get(task.id)?.result,
                schedules,
                sinkWrites,
                traceCount: trace.length,
                queryRpcCount: rpcs.filter((r) => r.method === 'v4/conversation/backgroundBashOutput').length,
                cancelRpcCount: rpcs.filter((r) => r.method === 'session/cancelBackgroundTask').length,
                waitSnapJson: JSON.stringify(normalizedWaitSnap),
                eventsJson: JSON.stringify(normalizedEvents)
              }
            } finally {
              await runner.shutdown()
              hostManager.dispose('disposed')
            }
          })
        }

        const offRes = await runModeCase('off')
        const shadowClean = await runModeCase('shadow')
        const shadowSinkThrow = await runModeCase('shadow', 'sink-throw')
        const shadowRingFull = await runModeCase('shadow', 'ring-full')
        const shadowDup = await runModeCase('shadow', 'duplicate-signal')

        assert.equal(offRes.schedules, 0, '§9 违例：off 模式绝不得调度监测定时器')
        assert.equal(offRes.queryRpcCount, 0, '§9 违例：off 模式严禁发起主动查询')
        assert.equal(offRes.traceCount, 0)
        for (const [label, res] of [['shadow', shadowClean], ['shadow/sink-throw', shadowSinkThrow], ['shadow/ring-full', shadowRingFull], ['shadow/duplicate-signal', shadowDup]]) {
          assert.equal(res.schedules, 0, `§9 违例：${label} 绝不得调度监测定时器`)
          assert.equal(res.queryRpcCount, 0, `§9 违例：${label} 严禁发起主动查询`)
          assert.equal(res.cancelRpcCount, 0)
          assert.equal(res.status, 'done')
          assert.equal(res.result, 'CALLBACK-DONE')
          assert.equal(res.waitSnapJson, offRes.waitSnapJson, `§9 违例：${label} 与 off 等待期任务快照必须一致`)
          assert.equal(res.eventsJson, offRes.eventsJson, `§9 违例：${label} 与 off 正式事件流必须逐项全字段一致（零业务副作用）`)
          assert.equal(res.sinkWrites > 0, true, `${label} 必须真实写入 shadow trace`)
        }
        assert.equal(shadowClean.traceCount > 0, true)

        // 3b) 假时钟：quiet→stalled、重复指纹不恢复、新指纹恢复但不延后 totalMs、manual-complete 与 capped 同毫秒只裁决一次
        {
          const mc = clean.createManualMonitorClock()
          const hostManager = new clean.MonitorManager({ clock: mc, hostInstanceId: 'm4-mc', mode: { default: 'enforce' } })
          const states = []
          const caps = []
          const ctrl = bgWaitMod.openBackgroundWaitMonitor({
            since: mc.wallNow(),
            tasks: () => [{ taskId: 'bg_mc', label: 'mc-job', kind: 'bash', startedAt: mc.wallNow(), lastActivityAt: mc.wallNow() }],
            onStateChange: (u) => states.push(u),
            onCapped: (d) => caps.push(d)
          }, { manager: hostManager, identity: { taskId: 't_mc', runId: 'r_mc', turnId: 'turn_1' }, targetId: 'bg-wait', attempt: 1, quietMs: 100, stallMs: 250, totalMs: 500 })
          ctrl.noteProgress('fp-1', 'target-status', 'bg_mc')
          mc.advance(100)
          assert.equal(states.at(-1)?.progress, 'quiet')
          mc.advance(150)
          assert.equal(states.at(-1)?.progress, 'stalled')
          assert.equal(caps.length, 0, 'I06：stalled 绝不触发 capped')
          ctrl.noteProgress('fp-1', 'target-status', 'bg_mc')
          assert.equal(states.at(-1)?.progress, 'stalled', 'I04：重放相同进展指纹绝不得把 stalled 伪装成 advancing')
          ctrl.noteProgress('fp-2', 'target-status', 'bg_mc')
          assert.equal(states.at(-1)?.progress, 'advancing')
          mc.advance(250)
          assert.equal(caps.length, 1, 'I03：新进展绝不得刷新绝对总上限 totalMs')
          assert.equal(caps[0].exit, 'capped')
          assert.equal(caps[0].targetOutcome, 'unknown')
          assert.equal(hostManager.activeOwnerCount(), 0)

          let cap2 = 0
          const ctrl2 = bgWaitMod.openBackgroundWaitMonitor({
            since: mc.wallNow(),
            tasks: () => [{ taskId: 'bg_mc2', label: 'mc-job-2', kind: 'bash', startedAt: mc.wallNow(), lastActivityAt: mc.wallNow() }],
            onCapped: () => { cap2++ }
          }, { manager: hostManager, identity: { taskId: 't_mc2', runId: 'r_mc2', turnId: 'turn_2' }, targetId: 'bg-wait', attempt: 2, quietMs: 100, stallMs: 200, totalMs: 400 })
          ctrl2.finish('manual-complete')
          mc.advance(500)
          assert.equal(cap2, 0, 'I01/I14：manual-complete 后绝不得再触发 capped')
          const snap2 = hostManager.list('background-task').find((s) => s.identity.taskId === 't_mc2')
          assert.equal(snap2?.end?.exit, 'woken')
          assert.equal(snap2?.end?.reasonCode, 'manual-complete')
          assert.equal(snap2?.end?.endedBy, 'caller')
          hostManager.dispose('disposed')
        }

        // 3c) 真实 TaskRunner + 人工跳过 completeBackgroundWait（post-turn）：允许跳过并写 manual-complete 事件
        {
          const dir = await mkdtemp(path.join(temp, 'm4-manual-'))
          const rpcLog = path.join(dir, 'rpc.jsonl')
          const server = await writeM4FakeZcodeServer(dir)
          const store = new TaskStore(dir)
          const bgStore = new bgStoreMod.BackgroundTaskStore(dir)
          const zcode = createZcode(() => ({ nodePath: process.execPath, zcodePath: server }))
          const runner = new RunnerCtor(store, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { backgroundTaskStore: bgStore })
          const readRpcs = () => {
            try { return fsSyncForM4.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
          }
          await withBgEnv({
            M4_RPC_LOG: rpcLog,
            M4_ZCODE_MODE: 'silent',
            AGENTDECK_BG_QUIET_MS: '5000',
            AGENTDECK_BG_STALE_CAP_MS: '10000',
            AGENTDECK_BG_WAIT_CAP_MS: '20000'
          }, async () => {
            try {
              const task = store.create({ title: 'm4-manual', prompt: 'run bg', workdir: dir, backend: 'zcode' })
              runner.enqueue(task)
              await waitUntil('m4 manual post-turn', () => store.get(task.id)?.backgroundWait?.phase === 'post-turn', 4000)
              const skip = await runner.completeBackgroundWait(task.id, { action: 'skip', runId: store.get(task.id)?.runId, since: store.get(task.id)?.backgroundWait?.since })
              assert.equal(skip.ok, true, '人工 post-turn 跳过必须成功')
              await waitUntil('m4 manual done', () => store.get(task.id)?.status === 'done', 4000)
              assert.equal(readRpcs().some((r) => r.method === 'session/cancelBackgroundTask' && r.params?.taskId === 'exec_m4_silent'), true, '人工跳过仍尝试清理残留任务')
              const manualEnd = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER).find((e) => e.kind === 'monitor' && e.data?.phase === 'ended' && e.data?.reasonCode === 'manual-complete')
              assert.equal(manualEnd?.data?.exit, 'woken')
              assert.equal(manualEnd?.data?.endedBy, 'caller')
              assert.equal(manualEnd?.data?.targetOutcome, 'unknown')
              assert.equal(runner.monitorManager.activeOwnerCount(), 0)
            } finally {
              await runner.shutdown()
              bgStore.dispose()
            }
          })
        }
      }

      // M4-4：在途降级（setMode enforce→shadow）与宿主已 dispose 拒接开单：绝不泄漏运行槽、绝不杀后台子进程、绝不自动重试
      const runM4InflightDowngrade = async (RunnerCtor, createZcode, bgWaitMod = bgWaitMonMod) => {
        // 4a) 真实 TaskRunner + ZCode 在途降级
        const dir = await mkdtemp(path.join(temp, 'm4-downgrade-'))
        const rpcLog = path.join(dir, 'rpc.jsonl')
        const childPidFile = path.join(dir, 'child.pid')
        const server = await writeM4FakeZcodeServer(dir)
        const store = new TaskStore(dir)
        const zcode = createZcode(() => ({ nodePath: process.execPath, zcodePath: server }))
        const runner = new RunnerCtor(store, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 10 }))
        const readRpcs = () => {
          try { return fsSyncForM4.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
        }
        let childPid = 0
        await withBgEnv({
          M4_RPC_LOG: rpcLog,
          M4_ZCODE_MODE: 'silent-429-child',
          M4_CHILD_PID_FILE: childPidFile,
          AGENTDECK_BG_QUIET_MS: '5000',
          AGENTDECK_BG_STALE_CAP_MS: '10000',
          AGENTDECK_BG_WAIT_CAP_MS: '30000',
          AGENTDECK_BG_KEEPALIVE_MS: '200'
        }, async () => {
          try {
            const task = store.create({ title: 'm4-downgrade', prompt: 'run bg', workdir: dir, backend: 'zcode' })
            runner.enqueue(task)
            await waitUntil('m4 downgrade post-turn', () => store.get(task.id)?.backgroundWait?.phase === 'post-turn', 4000)
            childPid = Number(fsSyncForM4.readFileSync(childPidFile, 'utf8').trim())
            assert.equal(isPidAlive(childPid), true)
            assert.equal(runner.monitorManager.activeOwnerCount() >= 1, true)
            // 在途强制降级 enforce → shadow
            runner.monitorManager.setMode({ default: 'shadow' })
            await waitUntil('m4 downgrade exits wait', () => store.get(task.id)?.status === 'failed', 1500)
            const finalTask = store.get(task.id)
            assert.equal((finalTask?.error ?? '').includes('降级'), true, '降级退出必须明确提示监测降级/释放')
            assert.equal(finalTask?.failure?.retryable, false, '降级退出绝不得触发自动重试')
            assert.equal(finalTask?.attempt ?? 0, 0)
            assert.equal(runner.monitorManager.activeOwnerCount(), 0)
            assert.equal(runner.isIdle(), true, 'High 违例：在途降级后必须释放运行槽（runner.isIdle()===true）')
            assert.equal(readRpcs().filter((r) => r.method === 'session/cancelBackgroundTask').length, 0)
            assert.equal(isPidAlive(childPid), true, '在途降级退出不得树杀仍在跑的后台子进程')
          } finally {
            killPidQuietly(childPid)
            await runner.shutdown()
          }
        })

        // 4b) 宿主管理器已 dispose 时开单：必须经 onReleased 退场，不得静默挂死
        const mc = clean.createManualMonitorClock()
        const disposedMgr = new clean.MonitorManager({ clock: mc, hostInstanceId: 'm4-disposed', mode: { default: 'enforce' } })
        disposedMgr.dispose('disposed')
        const releasedReasons = []
        bgWaitMod.openBackgroundWaitMonitor({
          since: mc.wallNow(),
          tasks: () => [{ taskId: 'bg_d', label: 'd', kind: 'bash', startedAt: mc.wallNow(), lastActivityAt: mc.wallNow() }],
          onCapped: () => {},
          onReleased: (reason) => releasedReasons.push(reason)
        }, { manager: disposedMgr, identity: { taskId: 't_d', runId: 'r_d' }, targetId: 'bg-wait', attempt: 1 })
        await new Promise((r) => setTimeout(r, 20))
        assert.deepEqual(releasedReasons, ['disposed'], '宿主已 dispose 拒接开单时必须异步通知 onReleased 退场')

        // 4c) opened traceSink 同步 dispose 重入：BackgroundTaskObserver 绝不把已结束句柄登记进 activeWaits，且适配器异步收到 onReleased
        {
          const mcSync = clean.createManualMonitorClock()
          let syncMgr
          syncMgr = new clean.MonitorManager({
            clock: mcSync,
            hostInstanceId: 'm4-sync-dispose',
            mode: { default: 'enforce' },
            traceSink: {
              write(entry) {
                if (entry.type === 'opened') syncMgr.dispose('disposed')
              }
            }
          })
          const dirSync = await mkdtemp(path.join(temp, 'm4-sync-disp-'))
          const stSync = new TaskStore(dirSync, { recoverRunning: false })
          const tSync = stSync.create({ title: 'sync-disp', prompt: 'p', workdir: dirSync, backend: 'zcode' })
          const claimSync = { taskId: tSync.id, runId: 'run_sync_1' }
          const obsSync = new observerMod.BackgroundTaskObserver({
            monitorManager: syncMgr,
            taskOf: (id) => stSync.get(id),
            isCurrentRun: () => true,
            updateIf: (id, exp, patch) => stSync.updateIf(id, exp, patch),
            emitHostMonitorEvent: (id, ev, exp) => stSync.appendEvent(id, ev, exp),
            pushTask: () => {}
          })
          const syncAdapterReleased = []
          obsSync.onBackgroundWaitStart(tSync.id, {
            since: mcSync.wallNow(),
            tasks: () => [{ taskId: 'bg_sync', label: 'sync', kind: 'bash', startedAt: mcSync.wallNow(), lastActivityAt: mcSync.wallNow() }],
            onCapped: () => {},
            onReleased: (r) => syncAdapterReleased.push(r)
          }, claimSync, { seq: 1, id: 'turn_sync' })
          // 同步返回瞬间 activeWaits 不得留有已结束句柄（且 adapter onReleased 延后到微任务，不发生同步重入）
          assert.equal(obsSync.activeWaits.size, 0, 'High 违例：opened traceSink 同步 dispose 后观察器绝不得登记已结束句柄')
          assert.equal(syncAdapterReleased.length, 0, '同步初始化期间 onReleased 必须延后至微任务，防适配器同步重入')
          await new Promise((r) => setImmediate(r))
          assert.deepEqual(syncAdapterReleased, ['disposed'], '微任务后适配器必须收到 onReleased')
        }

        // 4d) 在途查询不响应 AbortSignal 时降级：Promise.race 立即随 abort 兑现并清理 3s 计时器（零悬空定时器）
        {
          const mcQ = clean.createManualMonitorClock()
          const mgrQ = new clean.MonitorManager({ clock: mcQ, hostInstanceId: 'm4-abort-q', mode: { default: 'enforce' } })
          let observedSignal = null
          const relQ = []
          const origSetTimeout = globalThis.setTimeout
          const origClearTimeout = globalThis.clearTimeout
          const liveQueryTimers = new Set()
          globalThis.setTimeout = function patchedSetTimeout(fn, ms, ...args) {
            const handle = origSetTimeout.call(globalThis, fn, ms, ...args)
            if (ms === 3000) liveQueryTimers.add(handle)
            return handle
          }
          globalThis.clearTimeout = function patchedClearTimeout(handle) {
            liveQueryTimers.delete(handle)
            return origClearTimeout.call(globalThis, handle)
          }
          try {
            bgWaitMod.openBackgroundWaitMonitor({
              since: mcQ.wallNow(),
              tasks: () => [{ taskId: 'bg_hang', label: 'hang', kind: 'bash', startedAt: mcQ.wallNow(), lastActivityAt: mcQ.wallNow() }],
              queryTask: (_id, sig) => {
                observedSignal = sig
                return new Promise(() => {}) // 故意忽略 abort 永不 resolve
              },
              onCapped: () => {},
              onReleased: (r) => relQ.push(r)
            }, { manager: mgrQ, identity: { taskId: 't_hq', runId: 'r_hq' }, targetId: 'bg-wait', attempt: 1, quietMs: 200, stallMs: 400, queryPollMs: 30, totalMs: 1000 })
            mcQ.advance(30)
            await new Promise((r) => setImmediate(r))
            assert.equal(Boolean(observedSignal) && !observedSignal.aborted, true, '前置：不响应 abort 的查询必须已在途')
            assert.equal(liveQueryTimers.size, 1, '前置：3s 查询超时计时器已武装')
            mgrQ.setMode({ default: 'shadow' })
            await new Promise((r) => setImmediate(r))
            assert.equal(observedSignal.aborted, true, '降级必须立即中止在途查询 AbortSignal')
            assert.deepEqual(relQ, ['disposed'])
            assert.equal(liveQueryTimers.size, 0, 'High 违例：不响应 abort 的查询在降级后仍必须立即清理 3s 超时计时器')
            assert.equal(mgrQ.activeOwnerCount(), 0)
          } finally {
            globalThis.setTimeout = origSetTimeout
            globalThis.clearTimeout = origClearTimeout
            mgrQ.dispose('disposed')
          }
        }
      }

      // M4-5：Claude 静默 capped + 排水窗重非空撤销 + 进程提前退出有未决任务；AGY 静默 capped + 进程提前退出有未决任务
      const runM4ClaudeAndAgyPaths = async (claudeBackendMod, agyBackendMod) => {
        const dir = await mkdtemp(path.join(temp, 'm4-cl-agy-'))
        const fakeBinDir = path.join(dir, 'bin')
        const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-m4-cli')
        fsSyncForM4.mkdirSync(fakePkgDir, { recursive: true })
        const claudeCli = path.join(fakePkgDir, 'claude.js')
        await writeFile(claudeCli, [
          '#!/usr/bin/env node',
          `const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');`,
          `let buf = ''; process.stdin.setEncoding('utf8');`,
          `process.stdin.on('data', (c) => { buf += c });`,
          `process.stdin.on('end', () => {`,
          `  const prompt = buf.trim();`,
          `  emit({ type: 'system', subtype: 'init', session_id: 'sess_cl_m4', claude_code_version: '2.1.286', model: 'fake-m4' });`,
          `  emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'HALFWAY_CLAUDE' }] } });`,
          `  emit({ type: 'system', subtype: 'task_started', task_id: 'cl_bg_1', task_type: 'local_bash', description: 'silent claude job', is_backgrounded: true });`,
          `  emit({ type: 'result', result: 'HALFWAY_CLAUDE', is_error: false, duration_ms: 30, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 40, output_tokens: 8 } });`,
          `  if (prompt === 'CLAUDE_DRAIN_REPOP') {`,
          `    setTimeout(() => emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }), 20);`,
          `    setTimeout(() => emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'cl_bg_2', task_type: 'local_bash', description: 'repopulated job', status: 'running' }] }), 45);`,
          `    setTimeout(() => process.exit(0), 5000);`,
          `    return;`,
          `  }`,
          `  if (prompt === 'CLAUDE_EARLY_EXIT') {`,
          `    setTimeout(() => process.exit(0), 50);`,
          `    return;`,
          `  }`,
          `  if (prompt === 'CLAUDE_EMPTY_DRAIN_HANDOVER') {`,
          `    setTimeout(() => emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }), 120);`,
          `    setTimeout(() => {`,
          `      emit({ type: 'system', subtype: 'init', session_id: 'sess_cl_m4', claude_code_version: '2.1.286', model: 'fake-m4' });`,
          `      emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'CLAUDE_DRAIN_WON' }] } });`,
          `      emit({ type: 'result', result: 'CLAUDE_DRAIN_WON', is_error: false, duration_ms: 40, num_turns: 2, total_cost_usd: 0.02, usage: { input_tokens: 20, output_tokens: 6 } });`,
          `      process.exit(0);`,
          `    }, 320);`,
          `    return;`,
          `  }`,
          `  if (prompt === 'CLAUDE_NONTERMINAL_NOTIF') {`,
          `    setTimeout(() => emit({ type: 'system', subtype: 'task_notification', task_id: 'cl_bg_1', status: 'running' }), 30);`,
          `    setTimeout(() => emit({ type: 'system', subtype: 'task_notification', task_id: 'cl_bg_1', status: 'completed' }), 70);`,
          `    setTimeout(() => {`,
          `      emit({ type: 'system', subtype: 'init', session_id: 'sess_cl_m4', claude_code_version: '2.1.286', model: 'fake-m4' });`,
          `      emit({ type: 'result', result: 'NOTIF_DONE', is_error: false, duration_ms: 40, num_turns: 2, total_cost_usd: 0.02, usage: { input_tokens: 20, output_tokens: 6 } });`,
          `      process.exit(0);`,
          `    }, 100);`,
          `    return;`,
          `  }`,
          `  setTimeout(() => process.exit(0), 5000);`,
          `});`
        ].join('\n'), 'utf8')
        const agyCli = path.join(fakePkgDir, 'agy.js')
        await writeFile(agyCli, [
          '#!/usr/bin/env node',
          `import readline from 'node:readline';`,
          `const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');`,
          `const su = (payload) => emit({ event: 'step_update', step_update: payload });`,
          `const rl = readline.createInterface({ input: process.stdin });`,
          `rl.on('line', (line) => {`,
          `  if (!line.trim()) return;`,
          `  const msg = JSON.parse(line);`,
          `  const content = String(msg?.message?.content ?? '');`,
          `  emit({ event: 'init', conversation_id: 'conv_agy_m4', init: { model: 'gemini-fake' } });`,
          `  su({ conversation_id: 'conv_agy_m4', step_index: 2, state: 'ACTIVE', step_type: 'subagent', tool_name: 'invoke_subagent', tool_info: { name: 'invoke_subagent', parameters: { Role: 'SilentWorker' } } });`,
          `  su({ conversation_id: 'conv_agy_m4', step_index: 2, state: 'DONE', step_type: 'subagent', duration_seconds: 0.1, tool_info: { name: 'invoke_subagent', parameters: { Role: 'SilentWorker' }, output: 'launched' } });`,
          `  su({ conversation_id: 'conv_agy_m4', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'HALFWAY_AGY' });`,
          `  su({ conversation_id: 'conv_agy_m4', step_index: 3, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 30, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 35 } });`,
          `  if (content.startsWith('AGY_EARLY_EXIT')) {`,
          `    setTimeout(() => process.exit(0), 50);`,
          `    return;`,
          `  }`,
          `  setTimeout(() => process.exit(0), 5000);`,
          `});`
        ].join('\n'), 'utf8')
        for (const name of ['claude', 'agy']) {
          if (process.platform === 'win32') {
            await writeFile(path.join(fakeBinDir, `${name}.cmd`), `@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-m4-cli\\${name}.js" %*\r\n`, 'utf8')
          } else {
            await writeFile(path.join(fakeBinDir, name), `#!/bin/sh\nexec node "${path.join(fakePkgDir, `${name}.js`)}" "$@"\n`, { mode: 0o755 })
          }
        }
        const prevPath = process.env.PATH ?? ''
        process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`
        try {
          const claude = claudeBackendMod.createClaudeBackend()
          const agy = agyBackendMod.createAgyBackend()
          // 5a) Claude 静默 capped
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '60', AGENTDECK_BG_STALE_CAP_MS: '140', AGENTDECK_BG_WAIT_CAP_MS: '420', AGENTDECK_BG_KEEPALIVE_MS: '800' }, async () => {
            const events = [], waits = [], turnEnds = []
            let caught = null
            try {
              await claude.start({
                prompt: 'SILENT_CLAUDE', workdir: dir, mode: 'yolo', turn: { seq: 1, id: 'cl-m4' },
                events: { onEvent: (e) => events.push(e), onHeartbeat: () => {}, onBackgroundWait: (w) => waits.push(w), onTurnEnd: (r) => turnEnds.push(r) }
              })
            } catch (err) { caught = err }
            assert.equal(turnEnds.length, 1)
            assert.equal(turnEnds[0].ok, false, 'I06/I07 违例：Claude 总上限到期绝不得按 ok=true 伪造成功')
            assert.equal(turnEnds[0].endReason, 'background-wait-capped')
            assert.equal(caught?.endReason, 'background-wait-capped')
            assert.equal(waits.some((w) => w && w.progress === 'stalled'), true)
            assert.equal(events.some((e) => e.kind === 'usage'), true)
            assert.equal(events.some((e) => e.kind === 'final'), false)
            assert.equal(waits.at(-1), null)
          })
          // 5b) Claude 排水窗在 background_tasks_changed [] → [newTask] 后必须撤销，绝不提前按 ok=true 收尾
          await withBgEnv({ AGENTDECK_BG_DRAIN_GRACE_MS: '90', AGENTDECK_BG_QUIET_MS: '120', AGENTDECK_BG_STALE_CAP_MS: '220', AGENTDECK_BG_WAIT_CAP_MS: '480', AGENTDECK_BG_KEEPALIVE_MS: '800' }, async () => {
            const events = [], waits = [], turnEnds = []
            let caught = null
            try {
              await claude.start({
                prompt: 'CLAUDE_DRAIN_REPOP', workdir: dir, mode: 'yolo', turn: { seq: 2, id: 'cl-drain' },
                events: { onEvent: (e) => events.push(e), onHeartbeat: () => {}, onBackgroundWait: (w) => waits.push(w), onTurnEnd: (r) => turnEnds.push(r) }
              })
            } catch (err) { caught = err }
            assert.equal(turnEnds.length, 1)
            assert.equal(turnEnds[0].ok, false, 'High 违例：Claude 列表重非空后旧 drainTimer 绝不得绕过唯一裁决者判成功')
            assert.equal(turnEnds[0].endReason, 'background-wait-capped')
            assert.equal(Boolean(caught), true)
            assert.equal(events.some((e) => e.kind === 'final'), false)
          })
          // 5c) Claude 进程提前退出但仍有未决后台任务：绝不复用首段 result 伪造 ok=true 或发 final（保留 usage）
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '5000', AGENTDECK_BG_STALE_CAP_MS: '10000', AGENTDECK_BG_WAIT_CAP_MS: '20000' }, async () => {
            const events = [], turnEnds = []
            let caught = null
            try {
              await claude.start({
                prompt: 'CLAUDE_EARLY_EXIT', workdir: dir, mode: 'yolo', turn: { seq: 3, id: 'cl-exit' },
                events: { onEvent: (e) => events.push(e), onHeartbeat: () => {}, onBackgroundWait: () => {}, onTurnEnd: (r) => turnEnds.push(r) }
              })
            } catch (err) { caught = err }
            assert.equal(turnEnds.length, 1)
            assert.equal(turnEnds[0].ok, false, 'High 违例：Claude 有未决后台任务时进程提前退出绝不得按 ok=true 伪造成功')
            assert.equal(Boolean(caught), true)
            assert.equal(events.some((e) => e.kind === 'usage'), true, 'Claude 提前退出仍须保留已累加 usage')
            assert.equal(events.some((e) => e.kind === 'final'), false, 'High 违例：Claude 有未决后台任务提前退出绝不得发 final')
          })
          // 5d) AGY 静默 capped
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '60', AGENTDECK_BG_STALE_CAP_MS: '140', AGENTDECK_BG_WAIT_CAP_MS: '420', AGENTDECK_BG_KEEPALIVE_MS: '800' }, async () => {
            const events = [], waits = [], turnEnds = []
            let caught = null
            try {
              await agy.start({
                prompt: 'AGY_SILENT_CAP', workdir: dir, mode: 'yolo', turn: { seq: 4, id: 'agy-cap' },
                events: { onEvent: (e) => events.push(e), onHeartbeat: () => {}, onBackgroundWait: (w) => waits.push(w), onTurnEnd: (r) => turnEnds.push(r) }
              })
            } catch (err) { caught = err }
            assert.equal(turnEnds.length, 1)
            assert.equal(turnEnds[0].ok, false, 'I06/I07 违例：AGY 总上限到期绝不得按 ok=true 伪造成功')
            assert.equal(turnEnds[0].endReason, 'background-wait-capped')
            assert.equal(caught?.endReason, 'background-wait-capped')
            assert.equal(waits.some((w) => w && w.progress === 'stalled'), true)
            assert.equal(events.some((e) => e.kind === 'usage'), true)
            assert.equal(events.some((e) => e.kind === 'final'), false)
            assert.equal(waits.at(-1), null)
          })
          // 5e) AGY 进程提前退出 code=0 但仍有未决后台任务：绝不按已流出文本伪造 ok=true 或发 final（保留 usage）
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '5000', AGENTDECK_BG_STALE_CAP_MS: '10000', AGENTDECK_BG_WAIT_CAP_MS: '20000' }, async () => {
            const events = [], turnEnds = []
            let caught = null
            try {
              await agy.start({
                prompt: 'AGY_EARLY_EXIT', workdir: dir, mode: 'yolo', turn: { seq: 5, id: 'agy-exit' },
                events: { onEvent: (e) => events.push(e), onHeartbeat: () => {}, onBackgroundWait: () => {}, onTurnEnd: (r) => turnEnds.push(r) }
              })
            } catch (err) { caught = err }
            assert.equal(turnEnds.length, 1)
            assert.equal(turnEnds[0].ok, false, 'High 违例：AGY 有未决后台任务时进程提前退出绝不得按 ok=true 伪造成功')
            assert.equal(Boolean(caught), true)
            assert.equal(events.some((e) => e.kind === 'usage'), true, 'AGY 提前退出仍须保留步骤 usage')
            assert.equal(events.some((e) => e.kind === 'final'), false, 'High 违例：AGY 有未决后台任务提前退出绝不得发 final')
          })
          // 5f) Claude background_tasks_changed 空列表原子交权给排水窗，不被 totalMs 抢跑判失败
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '5000', AGENTDECK_BG_STALE_CAP_MS: '10000', AGENTDECK_BG_WAIT_CAP_MS: '240', AGENTDECK_BG_DRAIN_GRACE_MS: '600', AGENTDECK_BG_KEEPALIVE_MS: '1000' }, async () => {
            const turnEnds = []
            const session = await claude.start({
              prompt: 'CLAUDE_EMPTY_DRAIN_HANDOVER', workdir: dir, mode: 'yolo', turn: { seq: 6, id: 'cl-empty-drain' },
              events: { onEvent: () => {}, onHeartbeat: () => {}, onBackgroundWait: () => {}, onTurnEnd: (r) => turnEnds.push(r) }
            })
            await session.close()
            assert.equal(turnEnds.length, 1)
            assert.equal(turnEnds[0].ok, true, 'High 违例：Claude 空列表交权排水窗后不得被原 totalMs 抢跑判失败')
            assert.equal(turnEnds[0].response, 'CLAUDE_DRAIN_WON')
          })
          // 5g) Claude 非终态 task_notification（status:'running'）不得提前锁死 terminal 吞掉后续真实 completed
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '5000', AGENTDECK_BG_STALE_CAP_MS: '10000', AGENTDECK_BG_WAIT_CAP_MS: '5000' }, async () => {
            const signals = []
            const turnEnds = []
            const session = await claude.start({
              prompt: 'CLAUDE_NONTERMINAL_NOTIF', workdir: dir, mode: 'yolo', turn: { seq: 7, id: 'cl-nonterm' },
              events: { onEvent: () => {}, onHeartbeat: () => {}, onBackgroundWait: () => {}, onMonitorSignal: (s) => signals.push(s), onTurnEnd: (r) => turnEnds.push(r) }
            })
            await session.close()
            assert.equal(turnEnds[0]?.ok, true)
            const terminals = signals.filter((s) => s.observation.providerTaskId === 'cl_bg_1' && s.observation.event === 'terminal')
            assert.equal(terminals.length, 1, 'Medium 违例：非终态 task_notification 绝不得提前发 terminal 吞掉真实 completed')
            assert.equal(terminals[0].observation.outcome, 'succeeded', '真实 completed 通知必须准确映射为 succeeded')
          })
        } finally {
          process.env.PATH = prevPath
        }
      }

      // M4-6：ZCode 排水窗交权 + 排水窗内 tool.updated 兜底登记重挂（扣减剩余 totalMs，防永久占槽或无限续预算）
      const runM4ZcodeDrainHandover = async (RunnerCtor, createZcode) => {
        // 6a) 最后一个后台任务终态后原子交权给排水窗，绝不被紧随其后的 bgWaitCapMs 抢跑判成 capped
        {
          const dir = await mkdtemp(path.join(temp, 'm4-drain-handover-'))
          const server = await writeM4FakeZcodeServer(dir)
          const store = new TaskStore(dir)
          const zcode = createZcode(() => ({ nodePath: process.execPath, zcodePath: server }))
          const runner = new RunnerCtor(store, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
          await withBgEnv({
            M4_ZCODE_MODE: 'drain-handover',
            AGENTDECK_BG_QUIET_MS: '5000',
            AGENTDECK_BG_STALE_CAP_MS: '10000',
            AGENTDECK_BG_WAIT_CAP_MS: '260',
            AGENTDECK_BG_DRAIN_GRACE_MS: '500',
            AGENTDECK_BG_KEEPALIVE_MS: '1000'
          }, async () => {
            try {
              const task = store.create({ title: 'm4-drain', prompt: 'run drain', workdir: dir, backend: 'zcode' })
              runner.enqueue(task)
              await waitUntil('m4 drain terminal', () => {
                const st = store.get(task.id)?.status
                return st === 'done' || st === 'failed'
              }, 4000)
              const finalTask = store.get(task.id)
              assert.equal(finalTask?.status, 'done', 'Medium 违例：最后后台任务已终态交权给排水窗后，不得被 totalMs 抢跑判成 capped 失败')
              assert.equal(finalTask?.result, 'CALLBACK-WON')
              assert.equal(runner.monitorManager.activeOwnerCount(), 0)
            } finally {
              await runner.shutdown()
            }
          })
        }
        // 6b) 排水窗内仅经 tool.updated/result 兜底登记新后台任务：必须撤销排水窗、按单调剩余总预算重挂唯一监测器并在原总上限内 capped
        // （总上限 520ms，340ms 兜底重挂剩余仅 ~180ms；若错重置满 520ms 将拖到 ~860ms+，受 <720ms 严格拦截）
        {
          const dir = await mkdtemp(path.join(temp, 'm4-drain-fallback-'))
          const server = await writeM4FakeZcodeServer(dir)
          const store = new TaskStore(dir)
          const zcode = createZcode(() => ({ nodePath: process.execPath, zcodePath: server }))
          const runner = new RunnerCtor(store, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
          await withBgEnv({
            M4_ZCODE_MODE: 'drain-fallback-repop',
            AGENTDECK_BG_QUIET_MS: '5000',
            AGENTDECK_BG_STALE_CAP_MS: '10000',
            AGENTDECK_BG_WAIT_CAP_MS: '520',
            AGENTDECK_BG_DRAIN_GRACE_MS: '350',
            AGENTDECK_BG_KEEPALIVE_MS: '1000'
          }, async () => {
            try {
              const task = store.create({ title: 'm4-drain-fb', prompt: 'run drain fallback', workdir: dir, backend: 'zcode' })
              runner.enqueue(task)
              await waitUntil('m4 drain fallback enter post-turn', () => store.get(task.id)?.backgroundWait?.phase === 'post-turn', 4000)
              const tPostTurn = performance.now()
              await waitUntil('m4 drain fallback capped', () => {
                const st = store.get(task.id)?.status
                return st === 'failed' || st === 'done'
              }, 2000)
              const elapsed = performance.now() - tPostTurn
              const finalTask = store.get(task.id)
              assert.equal(finalTask?.status, 'failed', 'High 违例：排水窗内 tool.updated 兜底登记新任务必须重新挂载监测器并按 capped 退出')
              assert.equal((finalTask?.error ?? '').includes('达到总上限'), true)
              assert.equal(elapsed < 720, true, `M2 违例：重挂必须按原截止点扣减剩余总预算，重置满预算必超 720ms（elapsed=${Math.round(elapsed)}ms）`)
              assert.equal(runner.monitorManager.activeOwnerCount(), 0)
              assert.equal(runner.isIdle(), true)
            } finally {
              await runner.shutdown()
            }
          })
        }
      }

      // M4-7：第 2 轮红队端到端闭环（事件批提交失败保禁杀/禁重试 + 委派回灌触顶禁伪造 done）
      const runM4BatcherFailAndDelegateCapped = async (RunnerCtor, createZcode) => {
        // 7a) Blocker：ZCode 触顶后事件批 batcher.close() 落盘失败，绝不得丢 endReason 升级为 closeSession 树杀子进程或自动重试
        {
          const dir = await mkdtemp(path.join(temp, 'm4-batcher-fail-'))
          const rpcLog = path.join(dir, 'rpc.jsonl')
          const childPidFile = path.join(dir, 'child.pid')
          const server = await writeM4FakeZcodeServer(dir)
          const store = new TaskStore(dir)
          const origAppendEvents = store.appendEvents.bind(store)
          let failWrites = false
          store.appendEvents = (id, events, expected) => {
            if (failWrites) throw new Error('injected EIO disk failure')
            return origAppendEvents(id, events, expected)
          }
          const zcode = createZcode(() => ({ nodePath: process.execPath, zcodePath: server }))
          const runner = new RunnerCtor(store, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 10 }))
          const readRpcs = () => {
            try { return fsSyncForM4.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
          }
          let childPid = 0
          await withBgEnv({
            M4_RPC_LOG: rpcLog,
            M4_ZCODE_MODE: 'silent-429-child',
            M4_CHILD_PID_FILE: childPidFile,
            AGENTDECK_BG_QUIET_MS: '60',
            AGENTDECK_BG_STALE_CAP_MS: '140',
            AGENTDECK_BG_WAIT_CAP_MS: '350',
            AGENTDECK_BG_KEEPALIVE_MS: '1000',
            AGENTDECK_BG_QUERY_POLL_MS: '60000'
          }, async () => {
            try {
              const task = store.create({ title: 'm4-batcher-fail', prompt: 'run bg', workdir: dir, backend: 'zcode' })
              runner.enqueue(task)
              await waitUntil('m4 batcher post-turn', () => store.get(task.id)?.backgroundWait?.phase === 'post-turn', 4000)
              childPid = Number(fsSyncForM4.readFileSync(childPidFile, 'utf8').trim())
              assert.equal(isPidAlive(childPid), true)
              // 注入磁盘写入失败，使触顶时的 batcher.close() 返回 committed=false
              failWrites = true
              await waitUntil('m4 batcher failed terminal', () => store.get(task.id)?.status === 'failed', 8000)
              await new Promise((r) => setTimeout(r, 120))
              const finalTask = store.get(task.id)
              assert.equal(finalTask?.status, 'failed')
              assert.equal(finalTask?.failure?.retryable, false, 'Blocker 违例：触顶后事件落盘失败仍必须保持禁重试')
              assert.equal(finalTask?.attempt ?? 0, 0)
              assert.equal(readRpcs().filter((r) => r.method === 'session/close').length, 0, 'Blocker 违例：触顶后事件落盘失败绝不得恢复 closeSession')
              assert.equal(isPidAlive(childPid), true, 'Blocker 违例：触顶后事件落盘失败绝不得树杀 app-server 下的后台子进程')
              assert.equal(runner.isIdle(), true)
            } finally {
              failWrites = false
              killPidQuietly(childPid)
              await runner.shutdown()
            }
          })
        }
        // 7b) High：领队首轮成功→委派子单完成→报告回灌轮进入后台等待触顶：绝不得吞错落 done 伪造成功，且保留子进程存活
        {
          const dir = await mkdtemp(path.join(temp, 'm4-delegate-capped-'))
          const rpcLog = path.join(dir, 'rpc.jsonl')
          const childPidFile = path.join(dir, 'child.pid')
          const server = await writeM4FakeZcodeServer(dir)
          const store = new TaskStore(dir)
          const service = new TaskService({ store })
          const zcode = { ...createZcode(() => ({ nodePath: process.execPath, zcodePath: server })), delegationTransport: 'prompt' }
          const fakeWorkerBackend = {
            id: 'fake-worker',
            label: 'FakeWorker',
            supportsResume: false,
            async start({ events, turn }) {
              setTimeout(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'WORKER_OK' }, turn)
                events.onTurnEnd({ ok: true, response: 'WORKER_OK' }, turn)
              }, 10)
              return {
                sessionId: 'wk_1',
                turnScoped: true,
                async send() {},
                async stop() {},
                async close() {}
              }
            }
          }
          const team = [
            { id: 'ag_leader', name: 'Leader', backend: 'zcode', role: '领队', subordinates: ['ag_worker'] },
            { id: 'ag_worker', name: 'worker', backend: 'fake-worker', role: '队员' }
          ]
          const runner = new RunnerCtor(
            store,
            new Map([['zcode', zcode], ['fake-worker', fakeWorkerBackend]]),
            () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0, autoMergeToBase: false })
          )
          runner.attachTeam(() => team)
          runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
          const readRpcs = () => {
            try { return fsSyncForM4.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
          }
          let childPid = 0
          await withBgEnv({
            M4_RPC_LOG: rpcLog,
            M4_ZCODE_MODE: 'delegate-leader-capped',
            M4_CHILD_PID_FILE: childPidFile,
            AGENTDECK_BG_QUIET_MS: '60',
            AGENTDECK_BG_STALE_CAP_MS: '140',
            // waitTotalCapMs() 共用 AGENTDECK_BG_WAIT_CAP_MS：取 >=1100ms 给委派 waitForChildTasks 至少两轮轮询，避免 Windows git 探测抖动在 500ms 首轮误触 capped
            AGENTDECK_BG_WAIT_CAP_MS: '1100',
            AGENTDECK_BG_KEEPALIVE_MS: '1000',
            AGENTDECK_BG_QUERY_POLL_MS: '60000'
          }, async () => {
            try {
              const leaderTask = store.create({ title: 'm4-del-leader', prompt: 'delegate then wait', workdir: dir, backend: 'zcode', agentId: 'ag_leader' })
              runner.enqueue(leaderTask)
              await waitUntil('m4 delegate feedback post-turn', () => store.get(leaderTask.id)?.backgroundWait?.phase === 'post-turn', 6000, () => JSON.stringify({ status: store.get(leaderTask.id)?.status, error: store.get(leaderTask.id)?.error, bgWait: store.get(leaderTask.id)?.backgroundWait, rpcs: readRpcs().map((r) => r.method) }))
              childPid = Number(fsSyncForM4.readFileSync(childPidFile, 'utf8').trim())
              assert.equal(isPidAlive(childPid), true)
              await waitUntil('m4 delegate leader terminal', () => {
                const st = store.get(leaderTask.id)?.status
                return st === 'failed' || st === 'done'
              }, 6000)
              const finalLeader = store.get(leaderTask.id)
              assert.equal(finalLeader?.status, 'failed', 'High 违例：委派回灌轮后台触顶绝不得被 delegate catch 吞掉落成 done')
              assert.equal(finalLeader?.failure?.retryable, false)
              assert.equal(readRpcs().filter((r) => r.method === 'session/close').length, 0)
              assert.equal(isPidAlive(childPid), true, '委派回灌触顶仍须保留后台子进程存活')
              assert.equal(runner.isIdle(), true)
            } finally {
              killPidQuietly(childPid)
              await runner.shutdown()
            }
          })
        }
      }

      // M4-8：第 3 轮红队全项闭环（回灌触顶×留痕EIO、Claude/AGY 真实子进程树存活、MonitorEnd/onCapped/事件三者一致与严格 running 枚举、totalMs=0 同步 capped 零死句柄、单调+暂停冻结+墙钟跳变免疫）
      const runM4Round3Closure = async (RunnerCtor, createZcode, claudeBackendMod, agyBackendMod, bgWaitMod, observerModOverride, monitorModOverride) => {
        const obsMod = observerModOverride ?? observerMod
        const monMod = monitorModOverride ?? clean

        // R3-1 (Blocker)：委派回灌轮触顶 + note()/addIssueComment() 注入 EIO，绝不得覆盖 endReason 恢复 closeSession 树杀或自动重试
        {
          const dir = await mkdtemp(path.join(temp, 'm4-r3-delegate-eio-'))
          const rpcLog = path.join(dir, 'rpc.jsonl')
          const childPidFile = path.join(dir, 'child.pid')
          const server = await writeM4FakeZcodeServer(dir)
          const store = new TaskStore(dir)
          const service = new TaskService({ store })
          const origAppendEvent = store.appendEvent.bind(store)
          let failNoteEvent = false
          store.appendEvent = (id, event, expected) => {
            if (failNoteEvent && event?.kind === 'status' && typeof event.text === 'string' && event.text.includes('回灌失败')) {
              throw new Error('injected note EIO failure')
            }
            return origAppendEvent(id, event, expected)
          }
          const zcode = { ...createZcode(() => ({ nodePath: process.execPath, zcodePath: server })), delegationTransport: 'prompt' }
          const fakeWorkerBackend = {
            id: 'fake-worker',
            label: 'FakeWorker',
            supportsResume: false,
            async start({ events, turn }) {
              setTimeout(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'WORKER_OK' }, turn)
                events.onTurnEnd({ ok: true, response: 'WORKER_OK' }, turn)
              }, 10)
              return { sessionId: 'wk_r3', turnScoped: true, async send() {}, async stop() {}, async close() {} }
            }
          }
          const team = [
            { id: 'ag_leader', name: 'Leader', backend: 'zcode', role: '领队', subordinates: ['ag_worker'] },
            { id: 'ag_worker', name: 'worker', backend: 'fake-worker', role: '队员' }
          ]
          const runner = new RunnerCtor(
            store,
            new Map([['zcode', zcode], ['fake-worker', fakeWorkerBackend]]),
            () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 10, autoMergeToBase: false })
          )
          runner.attachTeam(() => team)
          runner.attachTaskService({
            createChildTask: (input) => service.createChildTask(input),
            addIssueComment: () => { throw new Error('injected issue comment EIO failure') }
          })
          const readRpcs = () => {
            try { return fsSyncForM4.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
          }
          let childPid = 0
          await withBgEnv({
            M4_RPC_LOG: rpcLog,
            M4_ZCODE_MODE: 'delegate-leader-capped',
            M4_CHILD_PID_FILE: childPidFile,
            AGENTDECK_BG_QUIET_MS: '60',
            AGENTDECK_BG_STALE_CAP_MS: '140',
            AGENTDECK_BG_WAIT_CAP_MS: '1100',
            AGENTDECK_BG_KEEPALIVE_MS: '1000',
            AGENTDECK_BG_QUERY_POLL_MS: '60000'
          }, async () => {
            try {
              const leaderTask = store.create({ title: 'm4-r3-del-eio', prompt: 'delegate then wait', workdir: dir, backend: 'zcode', agentId: 'ag_leader', issueId: 'iss_r3_eio' })
              runner.enqueue(leaderTask)
              await waitUntil('m4 r3 delegate post-turn', () => store.get(leaderTask.id)?.backgroundWait?.phase === 'post-turn', 6000, () => JSON.stringify({ status: store.get(leaderTask.id)?.status, error: store.get(leaderTask.id)?.error, bgWait: store.get(leaderTask.id)?.backgroundWait, rpcs: readRpcs().map((r) => r.method) }))
              childPid = Number(fsSyncForM4.readFileSync(childPidFile, 'utf8').trim())
              assert.equal(isPidAlive(childPid), true)
              failNoteEvent = true
              await waitUntil('m4 r3 delegate terminal', () => {
                const st = store.get(leaderTask.id)?.status
                return st === 'failed' || st === 'done'
              }, 6000)
              await new Promise((r) => setTimeout(r, 120))
              const finalLeader = store.get(leaderTask.id)
              assert.equal(finalLeader?.status, 'failed')
              assert.equal(finalLeader?.failure?.retryable, false, 'R3-Blocker 违例：委派回灌留痕 EIO 绝不得覆盖 endReason 恢复自动重试')
              assert.equal(finalLeader?.attempt ?? 0, 0)
              assert.equal(readRpcs().filter((r) => r.method === 'session/close').length, 0, 'R3-Blocker 违例：委派回灌留痕 EIO 绝不得恢复 closeSession')
              assert.equal(isPidAlive(childPid), true, 'R3-Blocker 违例：委派回灌留痕 EIO 绝不得树杀在跑后台子进程')
              assert.equal(runner.isIdle(), true)
            } finally {
              failNoteEvent = false
              killPidQuietly(childPid)
              await runner.shutdown()
            }
          })
        }
        // R3-1b (B1 读异常闭环)：委派回灌触顶后，store.matches() 与构建 Issue 兜底摘要的 store.get(childId) 遇一次性读 EIO，
        // 绝不得用读异常覆盖原始 endReason 恢复 closeSession 树杀或自动重试
        {
          const dir = await mkdtemp(path.join(temp, 'm4-r3-delegate-read-eio-'))
          const rpcLog = path.join(dir, 'rpc.jsonl')
          const childPidFile = path.join(dir, 'child.pid')
          const server = await writeM4FakeZcodeServer(dir)
          const store = new TaskStore(dir)
          const service = new TaskService({ store })
          const origGet = store.get.bind(store)
          const origMatches = store.matches.bind(store)
          let armedReadEio = false
          let injectedChildGetEio = false
          let injectedMatchesEio = false
          let leaderIdRef = ''
          store.matches = (id, expected) => {
            if (armedReadEio && !injectedMatchesEio && id === leaderIdRef) {
              injectedMatchesEio = true
              throw new Error('injected one-shot store.matches EIO')
            }
            return origMatches(id, expected)
          }
          store.get = (id) => {
            if (armedReadEio && !injectedChildGetEio && id !== leaderIdRef) {
              injectedChildGetEio = true
              throw new Error('injected one-shot store.get(childId) EIO')
            }
            return origGet(id)
          }
          const zcode = { ...createZcode(() => ({ nodePath: process.execPath, zcodePath: server })), delegationTransport: 'prompt' }
          const fakeWorkerBackend = {
            id: 'fake-worker',
            label: 'FakeWorker',
            supportsResume: false,
            async start({ events, turn }) {
              setTimeout(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'WORKER_OK' }, turn)
                events.onTurnEnd({ ok: true, response: 'WORKER_OK' }, turn)
              }, 10)
              return { sessionId: 'wk_r3_read', turnScoped: true, async send() {}, async stop() {}, async close() {} }
            }
          }
          const team = [
            { id: 'ag_leader', name: 'Leader', backend: 'zcode', role: '领队', subordinates: ['ag_worker'] },
            { id: 'ag_worker', name: 'worker', backend: 'fake-worker', role: '队员' }
          ]
          const runner = new RunnerCtor(
            store,
            new Map([['zcode', zcode], ['fake-worker', fakeWorkerBackend]]),
            () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 10, autoMergeToBase: false })
          )
          runner.attachTeam(() => team)
          runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
          const readRpcs = () => {
            try { return fsSyncForM4.readFileSync(rpcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
          }
          let childPid = 0
          await withBgEnv({
            M4_RPC_LOG: rpcLog,
            M4_ZCODE_MODE: 'delegate-leader-capped',
            M4_CHILD_PID_FILE: childPidFile,
            AGENTDECK_BG_QUIET_MS: '60',
            AGENTDECK_BG_STALE_CAP_MS: '140',
            AGENTDECK_BG_WAIT_CAP_MS: '1100',
            AGENTDECK_BG_KEEPALIVE_MS: '1000',
            AGENTDECK_BG_QUERY_POLL_MS: '60000'
          }, async () => {
            try {
              const leaderTask = store.create({ title: 'm4-r3-del-read-eio', prompt: 'delegate then wait', workdir: dir, backend: 'zcode', agentId: 'ag_leader', issueId: 'iss_r3_read_eio' })
              leaderIdRef = leaderTask.id
              // 在入队前挂载 sendTurn 包装，确保反馈回合 sendTurn 返回 capped 瞬间武装一次性读 EIO：
              // 1) checkActive(store.matches) 命中读 EIO 后仍抛 structuredTurnErr 进入 catch；
              // 2) catch 内构建 Issue 兜底摘要调用 store.get(childId) 命中读 EIO 后被隔离，最终原样重抛 endReason
              const origSendTurn = runner.sendTurn.bind(runner)
              runner.sendTurn = async (...args) => {
                const res = await origSendTurn(...args)
                if (!res.ok && res.endReason === 'background-wait-capped') armedReadEio = true
                return res
              }
              runner.enqueue(leaderTask)
              await waitUntil('m4 r3 read-eio post-turn', () => origGet(leaderTask.id)?.backgroundWait?.phase === 'post-turn', 6000, () => JSON.stringify({ status: origGet(leaderTask.id)?.status, error: origGet(leaderTask.id)?.error, bgWait: origGet(leaderTask.id)?.backgroundWait, rpcs: readRpcs().map((r) => r.method) }))
              childPid = Number(fsSyncForM4.readFileSync(childPidFile, 'utf8').trim())
              assert.equal(isPidAlive(childPid), true)
              await waitUntil('m4 r3 read-eio terminal', () => {
                const st = origGet(leaderTask.id)?.status
                return st === 'failed' || st === 'done'
              }, 6000)
              await new Promise((r) => setTimeout(r, 120))
              const finalLeader = origGet(leaderTask.id)
              assert.equal(injectedMatchesEio && injectedChildGetEio, true, '前置：store.matches 与 store.get(childId) 两次读 EIO 均须实际命中')
              assert.equal(finalLeader?.status, 'failed')
              assert.equal(finalLeader?.failure?.retryable, false, 'R3-B1-Read 违例：委派回灌读 EIO 绝不得覆盖 endReason 恢复自动重试')
              assert.equal(finalLeader?.attempt ?? 0, 0)
              assert.equal(readRpcs().filter((r) => r.method === 'session/close').length, 0, 'R3-B1-Read 违例：委派回灌读 EIO 绝不得恢复 closeSession')
              assert.equal(isPidAlive(childPid), true, 'R3-B1-Read 违例：委派回灌读 EIO 绝不得树杀后台子进程')
              assert.equal(runner.isIdle(), true)
            } finally {
              armedReadEio = false
              killPidQuietly(childPid)
              await runner.shutdown()
            }
          })
        }

        // R3-2 (Blocker)：Claude 与 AGY 在真实 TaskRunner 下触顶（capped）与降级（degraded）均不得树杀真实孙进程，同时释放运行槽
        {
          const dir = await mkdtemp(path.join(temp, 'm4-r3-cli-tree-'))
          const fakeBinDir = path.join(dir, 'bin')
          const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-r3-cli')
          fsSyncForM4.mkdirSync(fakePkgDir, { recursive: true })
          const claudeScript = path.join(fakePkgDir, 'claude.js')
          await writeFile(claudeScript, [
            '#!/usr/bin/env node',
            `const fs = require('node:fs');`,
            `const { spawn } = require('node:child_process');`,
            `const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');`,
            `let buf = ''; process.stdin.setEncoding('utf8');`,
            `process.stdin.on('data', (c) => { buf += c });`,
            `process.stdin.on('end', () => {`,
            `  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(0), 30000)'], { stdio: 'ignore', windowsHide: true });`,
            `  if (process.env.M4_R3_PIDS_FILE) fs.writeFileSync(process.env.M4_R3_PIDS_FILE, JSON.stringify({ cliPid: process.pid, childPid: child.pid }), 'utf8');`,
            `  emit({ type: 'system', subtype: 'init', session_id: 'sess_r3_cl', claude_code_version: '2.1.286', model: 'fake-r3' });`,
            `  emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'CLAUDE_BG_STARTED' }] } });`,
            `  emit({ type: 'system', subtype: 'task_started', task_id: 'cl_r3_bg', task_type: 'local_bash', description: 'long claude bg 429', is_backgrounded: true });`,
            `  emit({ type: 'result', result: 'CLAUDE_BG_STARTED', is_error: false, duration_ms: 25, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 15, output_tokens: 5 } });`,
            `  setTimeout(() => process.exit(0), 30000);`,
            `});`
          ].join('\n'), 'utf8')
          const agyScript = path.join(fakePkgDir, 'agy.js')
          await writeFile(agyScript, [
            '#!/usr/bin/env node',
            `import fs from 'node:fs';`,
            `import readline from 'node:readline';`,
            `import { spawn } from 'node:child_process';`,
            `const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');`,
            `const su = (payload) => emit({ event: 'step_update', step_update: payload });`,
            `const rl = readline.createInterface({ input: process.stdin });`,
            `rl.on('line', (line) => {`,
            `  if (!line.trim()) return;`,
            `  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(0), 30000)'], { stdio: 'ignore', windowsHide: true });`,
            `  if (process.env.M4_R3_PIDS_FILE) fs.writeFileSync(process.env.M4_R3_PIDS_FILE, JSON.stringify({ cliPid: process.pid, childPid: child.pid }), 'utf8');`,
            `  emit({ event: 'init', conversation_id: 'conv_r3_agy', init: { model: 'gemini-fake' } });`,
            `  su({ conversation_id: 'conv_r3_agy', step_index: 2, state: 'ACTIVE', step_type: 'subagent', tool_name: 'invoke_subagent', tool_info: { name: 'invoke_subagent', parameters: { Role: 'LongAgyBg' } } });`,
            `  su({ conversation_id: 'conv_r3_agy', step_index: 2, state: 'DONE', step_type: 'subagent', duration_seconds: 0.1, tool_info: { name: 'invoke_subagent', parameters: { Role: 'LongAgyBg' }, output: 'launched' } });`,
            `  su({ conversation_id: 'conv_r3_agy', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'AGY_BG_STARTED' });`,
            `  su({ conversation_id: 'conv_r3_agy', step_index: 3, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 20, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 25 } });`,
            `  setTimeout(() => process.exit(0), 30000);`,
            `});`
          ].join('\n'), 'utf8')
          for (const name of ['claude', 'agy']) {
            if (process.platform === 'win32') {
              await writeFile(path.join(fakeBinDir, `${name}.cmd`), `@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-r3-cli\\${name}.js" %*\r\n`, 'utf8')
            } else {
              await writeFile(path.join(fakeBinDir, name), `#!/bin/sh\nexec node "${path.join(fakePkgDir, `${name}.js`)}" "$@"\n`, { mode: 0o755 })
            }
          }
          const prevPath = process.env.PATH ?? ''
          process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`
          try {
            const runCliTreeCase = async (backendId, backendInstance, modeKind) => {
              const caseDir = await mkdtemp(path.join(dir, `${backendId}-${modeKind}-`))
              const pidsFile = path.join(caseDir, 'pids.json')
              const store = new TaskStore(caseDir)
              const runner = new RunnerCtor(store, new Map([[backendId, backendInstance]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 10 }))
              const prevPidsEnv = process.env.M4_R3_PIDS_FILE
              process.env.M4_R3_PIDS_FILE = pidsFile
              let cliPid = 0
              let childPid = 0
              try {
                await withBgEnv({
                  AGENTDECK_BG_QUIET_MS: modeKind === 'capped' ? '60' : '5000',
                  AGENTDECK_BG_STALE_CAP_MS: modeKind === 'capped' ? '140' : '10000',
                  AGENTDECK_BG_WAIT_CAP_MS: modeKind === 'capped' ? '340' : '15000',
                  AGENTDECK_BG_KEEPALIVE_MS: '1000'
                }, async () => {
                  const task = store.create({ title: `r3-${backendId}-${modeKind}`, prompt: `run ${backendId}`, workdir: caseDir, backend: backendId })
                  runner.enqueue(task)
                  await waitUntil(`${backendId} ${modeKind} post-turn`, () => store.get(task.id)?.backgroundWait?.phase === 'post-turn' && fsSyncForM4.existsSync(pidsFile), 6000)
                  const pids = JSON.parse(fsSyncForM4.readFileSync(pidsFile, 'utf8'))
                  cliPid = Number(pids.cliPid)
                  childPid = Number(pids.childPid)
                  assert.equal(isPidAlive(childPid), true, `前置：${backendId} 孙进程必须已启动`)
                  if (modeKind === 'degraded') {
                    runner.monitorManager.setMode({ default: 'shadow' })
                  }
                  await waitUntil(`${backendId} ${modeKind} failed`, () => store.get(task.id)?.status === 'failed', 6000)
                  await new Promise((r) => setTimeout(r, 450))
                  const finalTask = store.get(task.id)
                  assert.equal(finalTask?.status, 'failed')
                  assert.equal(finalTask?.failure?.retryable, false)
                  assert.equal(finalTask?.attempt ?? 0, 0)
                  assert.equal(runner.isIdle(), true, `${backendId} ${modeKind} 必须释放运行槽`)
                  assert.equal(runner.monitorManager.activeOwnerCount(), 0)
                  assert.equal(isPidAlive(cliPid) && isPidAlive(childPid), true, `R3-Blocker 违例：${backendId} ${modeKind} 绝不得经 runner.kill()/taskkill 树杀在跑后台孙进程（cliPid=${cliPid}, childPid=${childPid}）`)
                })
              } finally {
                if (prevPidsEnv === undefined) delete process.env.M4_R3_PIDS_FILE
                else process.env.M4_R3_PIDS_FILE = prevPidsEnv
                killPidQuietly(childPid)
                killPidQuietly(cliPid)
                await runner.shutdown()
              }
            }
            const claude = claudeBackendMod.createClaudeBackend()
            const agy = agyBackendMod.createAgyBackend()
            await runCliTreeCase('claude', claude, 'capped')
            await runCliTreeCase('claude', claude, 'degraded')
            await runCliTreeCase('agy', agy, 'capped')
            await runCliTreeCase('agy', agy, 'degraded')
          } finally {
            process.env.PATH = prevPath
          }
        }

        // R3-3 (High + Medium)：MonitorEnd、onCapped 决策与持久化 kind:'monitor' 事件三者 100% 一致 + 严格 running 枚举（queued 绝不算 running）
        {
          const runThreeWayCase = async (caseName, opts) => {
            const mc = monMod.createManualMonitorClock(1000, 1000)
            const mgr = new monMod.MonitorManager({
              clock: mc,
              hostInstanceId: `r3-3way-${caseName}`,
              mode: { default: 'enforce' },
              ...(opts.onTrace ? { traceSink: { write: (ev) => opts.onTrace(ev, mc) } } : {})
            })
            const persisted = []
            const obs = new obsMod.BackgroundTaskObserver({
              isCurrentRun: opts.isCurrentRun ?? (() => true),
              taskOf: () => ({ id: 't_3way', runId: 'r_3way', status: 'running' }),
              updateIf: () => true,
              pushTask: () => {},
              emitHostMonitorEvent: (_taskId, ev) => { persisted.push(ev); return true },
              monitorManager: mgr,
              now: () => mc.wallNow()
            })
            let capturedEnd = null
            let capturedDecision = null
            const origOpen = mgr.open.bind(mgr)
            mgr.open = (openReq) => {
              const h = origOpen(openReq)
              void h.ended.then((end) => { capturedEnd = end })
              return h
            }
            const ctrl = obs.onBackgroundWaitStart(
              't_3way',
              {
                since: mc.wallNow(),
                totalMs: opts.totalMs,
                tasks: () => [{ taskId: 'bg_1', label: 'job 1', kind: 'bash', startedAt: 1000, lastActivityAt: 1000 }],
                queryTask: opts.queryTask,
                onCapped: (d) => { capturedDecision = d }
              },
              { runId: 'r_3way' },
              { seq: 1, id: 'turn_3way' }
            )
            return { mc, mgr, obs, ctrl, persisted, getEnd: () => capturedEnd, getDecision: () => capturedDecision }
          }
          // 3-a: running → completed → capped：三者均为 unknown/unknown
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '60', AGENTDECK_BG_STALE_CAP_MS: '120', AGENTDECK_BG_QUERY_POLL_MS: '40', AGENTDECK_BG_WAIT_CAP_MS: '200' }, async () => {
            let phase = 0
            const c = await runThreeWayCase('run-to-completed', {
              totalMs: 200,
              queryTask: async () => {
                phase++
                if (phase === 1) return { kind: 'output', status: 'running', outputBytes: 0, outputSignature: 's0' }
                return { kind: 'output', status: 'completed', outputBytes: 5, outputSignature: 's1' }
              }
            })
            try {
              c.mc.advance(40)
              await new Promise((r) => setImmediate(r))
              c.mc.advance(40)
              await new Promise((r) => setImmediate(r))
              c.mc.advance(120)
              await new Promise((r) => setImmediate(r))
              const end = c.getEnd()
              const dec = c.getDecision()
              const endedEv = c.persisted.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
              assert.equal(Boolean(end && dec && endedEv), true, '前置：running→completed→capped 必须产出三份结束记录')
              assert.equal(dec.targetOutcome, 'unknown')
              assert.equal(dec.liveness, 'unknown')
              assert.equal(end.targetOutcome, 'unknown', `R3-H1 违例：running→completed 后 MonitorEnd.targetOutcome 必须同步撤销为 unknown，实际 ${end.targetOutcome}`)
              assert.equal(end.liveness, 'unknown', `R3-H1 违例：running→completed 后 MonitorEnd.liveness 必须同步撤销为 unknown，实际 ${end.liveness}`)
              assert.equal(endedEv.data.targetOutcome, end.targetOutcome)
              assert.equal(endedEv.data.liveness, end.liveness)
            } finally {
              c.mgr.dispose('disposed')
            }
          })
          // 3-e (复裁第 2 轮残余 High)：40ms running → 80ms read() 冻结 running 后异步查询回报 completed 撤销 Monitor running →
          // 90ms 触顶求值时 isCallerActive() 注入一次性读 EIO：绝不得复用 80ms 旧 lastReadEval，三方必须一致落 unknown/unknown
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '100', AGENTDECK_BG_STALE_CAP_MS: '200', AGENTDECK_BG_QUERY_POLL_MS: '40', AGENTDECK_BG_WAIT_CAP_MS: '90' }, async () => {
            let phase = 0
            let throwOnActiveCheck = false
            let injectedActiveEio = false
            const c = await runThreeWayCase('read-eio-no-stale-eval', {
              totalMs: 90,
              isCurrentRun: () => {
                if (throwOnActiveCheck) {
                  throwOnActiveCheck = false
                  injectedActiveEio = true
                  throw new Error('injected one-shot isCallerActive read EIO')
                }
                return true
              },
              queryTask: async () => {
                phase++
                if (phase === 1) return { kind: 'output', status: 'running', outputBytes: 0, outputSignature: 's0' }
                return { kind: 'output', status: 'completed', outputBytes: 4, outputSignature: 's1' }
              }
            })
            try {
              c.mc.advance(40) // 40ms: query 1 -> running
              await new Promise((r) => setImmediate(r))
              c.mc.advance(40) // 80ms: read() freezes running, then async query 2 returns completed & revokes Monitor running
              await new Promise((r) => setImmediate(r))
              // 90ms 触顶前武装一次性验身读 EIO
              throwOnActiveCheck = true
              c.mc.advance(10)
              await new Promise((r) => setImmediate(r))
              const end = c.getEnd()
              const dec = c.getDecision()
              const endedEv = c.persisted.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
              assert.equal(injectedActiveEio, true, '前置：90ms 触顶求值必须实际命中 isCallerActive 读 EIO')
              assert.equal(Boolean(end && dec && endedEv), true)
              assert.equal(end.targetOutcome, 'unknown')
              assert.equal(end.liveness, 'unknown')
              assert.equal(dec.targetOutcome, 'unknown', `R3-H1-ReadEio 违例：当次 read() 抛异常绝不得复用历史 lastReadEval 报 running（dec=${dec.targetOutcome}）`)
              assert.equal(dec.liveness, 'unknown')
              assert.deepEqual(dec.runningTaskIds, [])
              assert.equal(endedEv.data.targetOutcome, 'unknown')
              assert.equal(endedEv.data.liveness, 'unknown')
            } finally {
              c.mgr.dispose('disposed')
            }
          })
          // 3-b: running → unavailable + 普通进展续存活，旧 running 过 TTL 后触顶：三者均为 targetOutcome:'unknown', liveness:'alive'
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '60', AGENTDECK_BG_STALE_CAP_MS: '120', AGENTDECK_BG_QUERY_POLL_MS: '40', AGENTDECK_BG_WAIT_CAP_MS: '150' }, async () => {
            let phase = 0
            const c = await runThreeWayCase('run-to-unavail-progress', {
              totalMs: 150,
              queryTask: async () => {
                phase++
                if (phase === 1) return { kind: 'output', status: 'running', outputBytes: 0, outputSignature: 's0' }
                return { kind: 'unavailable' }
              }
            })
            try {
              c.mc.advance(40)
              await new Promise((r) => setImmediate(r))
              c.mc.advance(50)
              await new Promise((r) => setImmediate(r))
              c.ctrl.noteProgress('ord-prog-1090', 'target-status', 'bg_1')
              c.mc.advance(60)
              await new Promise((r) => setImmediate(r))
              const end = c.getEnd()
              const dec = c.getDecision()
              const endedEv = c.persisted.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
              assert.equal(Boolean(end && dec && endedEv), true)
              assert.equal(dec.targetOutcome, 'unknown')
              assert.equal(dec.liveness, 'alive')
              assert.equal(end.targetOutcome, 'unknown', `R3-H1 违例：普通进展续存活后旧 running 过期，MonitorEnd.targetOutcome 必须降回 unknown，实际 ${end.targetOutcome}`)
              assert.equal(end.liveness, 'alive')
              assert.equal(endedEv.data.targetOutcome, 'unknown')
              assert.equal(endedEv.data.liveness, 'alive')
            } finally {
              c.mgr.dispose('disposed')
            }
          })
          // 3-c: queued / pending / starting / started 绝不得进入 runningTaskIds 或产出 targetOutcome:'running'
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '60', AGENTDECK_BG_STALE_CAP_MS: '120', AGENTDECK_BG_QUERY_POLL_MS: '30', AGENTDECK_BG_WAIT_CAP_MS: '110' }, async () => {
            const c = await runThreeWayCase('queued-not-running', {
              totalMs: 110,
              queryTask: async () => ({ kind: 'output', status: 'queued', outputBytes: 0, outputSignature: 'q0' })
            })
            try {
              c.mc.advance(30)
              await new Promise((r) => setImmediate(r))
              c.mc.advance(30)
              await new Promise((r) => setImmediate(r))
              c.mc.advance(50)
              await new Promise((r) => setImmediate(r))
              const end = c.getEnd()
              const dec = c.getDecision()
              const endedEv = c.persisted.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
              assert.equal(Boolean(end && dec && endedEv), true)
              assert.deepEqual(dec.runningTaskIds, [], 'R3-Medium 违例：queued 状态绝不得进入 runningTaskIds')
              assert.equal(dec.targetOutcome, 'unknown', 'R3-Medium 违例：queued 状态绝不得产出 targetOutcome=running')
              assert.equal(end.targetOutcome, 'unknown', 'R3-Medium 违例：MonitorEnd 对 queued 不得记为 running')
              assert.equal(endedEv.data.targetOutcome, 'unknown')
            } finally {
              c.mgr.dispose('disposed')
            }
          })
          // 3-d (H1 TTL 跨界竞态闭环)：40ms 确认 running（TTL=80ms→120ms 过期）→ 80ms unavailable → 119ms 触顶，
          // 期间同步 ended trace 推进时钟 +2ms 至 121ms 跨过 TTL 边界：onEnded 必须消费与 MonitorEnd 同源的冻结快照（三者均为 running/alive）
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '60', AGENTDECK_BG_STALE_CAP_MS: '100', AGENTDECK_BG_QUERY_POLL_MS: '40', AGENTDECK_BG_WAIT_CAP_MS: '119' }, async () => {
            let phase = 0
            let traceAdvanced = false
            const c = await runThreeWayCase('ttl-boundary-freeze', {
              totalMs: 119,
              queryTask: async () => {
                phase++
                if (phase === 1) return { kind: 'output', status: 'running', outputBytes: 0, outputSignature: 's0' }
                return { kind: 'unavailable' }
              },
              onTrace: (ev, clock) => {
                if (ev.type === 'ended' && !traceAdvanced) {
                  traceAdvanced = true
                  // 模拟 Monitor.end() 与 onEnded 之间同步写 trace 耗时 2ms（119→121ms，跨越 120ms TTL 边界）
                  clock.advance(2)
                }
              }
            })
            try {
              c.mc.advance(40) // t=1040: query 1 -> running (TTL=80 -> 1120)
              await new Promise((r) => setImmediate(r))
              c.mc.advance(40) // t=1080: query 2 -> unavailable
              await new Promise((r) => setImmediate(r))
              c.mc.advance(39) // t=1119: capped! read() freezes running (age=79<80), trace advances +2ms to 1121 (age=81>=80)
              await new Promise((r) => setImmediate(r))
              const end = c.getEnd()
              const dec = c.getDecision()
              const endedEv = c.persisted.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
              assert.equal(traceAdvanced, true, '前置：同步 ended trace 必须确实推进了时钟跨过 TTL 边界')
              assert.equal(Boolean(end && dec && endedEv), true)
              assert.equal(end.targetOutcome, 'running')
              assert.equal(end.liveness, 'alive')
              assert.equal(dec.targetOutcome, end.targetOutcome, `R3-H1-Freeze 违例：onCapped 必须复用冻结快照，绝不得二次取时跨 TTL 分裂（end=${end.targetOutcome}, dec=${dec.targetOutcome}）`)
              assert.equal(dec.liveness, end.liveness)
              assert.equal(endedEv.data.targetOutcome, end.targetOutcome)
              assert.equal(endedEv.data.liveness, end.liveness)
            } finally {
              c.mgr.dispose('disposed')
            }
          })
          // 3-e (复裁第 2 轮残余 High)：40ms running → 80ms read() 冻结 running 后异步查询回报 completed 撤销 Monitor running →
          // 90ms 触顶求值时 isCallerActive() 注入一次性读 EIO：绝不得复用 80ms 旧 lastReadEval，三方必须一致落 unknown/unknown
          await withBgEnv({ AGENTDECK_BG_QUIET_MS: '100', AGENTDECK_BG_STALE_CAP_MS: '200', AGENTDECK_BG_QUERY_POLL_MS: '40', AGENTDECK_BG_WAIT_CAP_MS: '90' }, async () => {
            let phase = 0
            let throwOnActiveCheck = false
            let injectedActiveEio = false
            const c = await runThreeWayCase('read-eio-no-stale-eval', {
              totalMs: 90,
              isCurrentRun: () => {
                if (throwOnActiveCheck) {
                  throwOnActiveCheck = false
                  injectedActiveEio = true
                  throw new Error('injected one-shot isCallerActive read EIO')
                }
                return true
              },
              queryTask: async () => {
                phase++
                if (phase === 1) return { kind: 'output', status: 'running', outputBytes: 0, outputSignature: 's0' }
                return { kind: 'output', status: 'completed', outputBytes: 4, outputSignature: 's1' }
              }
            })
            try {
              c.mc.advance(40) // 40ms: query 1 -> running
              await new Promise((r) => setImmediate(r))
              c.mc.advance(40) // 80ms: read() freezes running, then async query 2 returns completed & revokes Monitor running
              await new Promise((r) => setImmediate(r))
              // 90ms 触顶前武装一次性验身读 EIO
              throwOnActiveCheck = true
              c.mc.advance(10)
              await new Promise((r) => setImmediate(r))
              const end = c.getEnd()
              const dec = c.getDecision()
              const endedEv = c.persisted.find((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped')
              assert.equal(injectedActiveEio, true, '前置：90ms 触顶求值必须实际命中 isCallerActive 读 EIO')
              assert.equal(Boolean(end && dec && endedEv), true)
              assert.equal(end.targetOutcome, 'unknown')
              assert.equal(end.liveness, 'unknown')
              assert.equal(dec.targetOutcome, 'unknown', `R3-H1-ReadEio 违例：当次 read() 抛异常绝不得复用历史 lastReadEval 报 running（dec=${dec.targetOutcome}）`)
              assert.equal(dec.liveness, 'unknown')
              assert.deepEqual(dec.runningTaskIds, [])
              assert.equal(endedEv.data.targetOutcome, 'unknown')
              assert.equal(endedEv.data.liveness, 'unknown')
            } finally {
              c.mgr.dispose('disposed')
            }
          })
        }

        // R3-4 (High / M1 + H2 重入)：totalMs=0 同步触顶零死句柄 + onSettled 严格一次性且同步重入同 runId 新等待不被旧句柄误删
        {
          const mc = monMod.createManualMonitorClock(5000, 5000)
          const mgr = new monMod.MonitorManager({ clock: mc, hostInstanceId: 'r3-zero-cap', mode: { default: 'enforce' } })
          const persisted = []
          const obs = new obsMod.BackgroundTaskObserver({
            isCurrentRun: () => true,
            taskOf: () => ({ id: 't_zero', runId: 'r_zero', status: 'running' }),
            updateIf: () => true,
            pushTask: () => {},
            emitHostMonitorEvent: (_taskId, ev) => { persisted.push(ev); return true },
            monitorManager: mgr,
            now: () => mc.wallNow()
          })
          let cappedCount = 0
          obs.onBackgroundWaitStart(
            't_zero',
            {
              since: mc.wallNow(),
              totalMs: 0,
              tasks: () => [{ taskId: 'bg_z', label: 'zero-budget job', kind: 'bash', startedAt: 5000, lastActivityAt: 5000 }],
              onCapped: () => {
                cappedCount++
                obs.onTurnEnd('t_zero', { runId: 'r_zero' })
              }
            },
            { runId: 'r_zero' },
            { seq: 1, id: 'turn_zero' }
          )
          assert.equal(cappedCount, 1, 'totalMs=0 必须同步触发一次 capped')
          assert.equal(mgr.activeOwnerCount(), 0, 'totalMs=0 同步 capped 后活跃 owner 必须归 0')
          assert.equal(obs.activeWaits.size, 0, `R3-H2 违例：totalMs=0 同步 capped 后绝不得反插死句柄进 activeWaits（size=${obs.activeWaits.size}）`)
          assert.equal(persisted.some((e) => e.data?.phase === 'ended' && e.data?.exit === 'capped'), true)

          // 4b) 严格一次性 onSettled + 同步重入同 runId 新等待：旧控制器退栈绝不得误删新控制器登记
          let settled1Calls = 0
          let cappedFirst = 0
          let cappedSecond = 0
          bgWaitMod.openBackgroundWaitMonitor({
            since: mc.wallNow(),
            totalMs: 0,
            tasks: () => [{ taskId: 'bg_oneshot', label: 'oneshot', kind: 'bash', startedAt: 5000, lastActivityAt: 5000 }],
            onCapped: () => {}
          }, {
            manager: mgr,
            identity: { taskId: 't_oneshot', runId: 'r_oneshot' },
            targetId: 'bg-wait',
            attempt: 1,
            onSettled: () => { settled1Calls++ }
          })
          assert.equal(settled1Calls, 1, `R3-H2-OneShot 违例：同步 capped 的 onSettled 必须严格一次性（actual=${settled1Calls}）`)

          obs.onBackgroundWaitStart(
            't_reenter',
            {
              since: mc.wallNow(),
              totalMs: 0,
              tasks: () => [{ taskId: 'bg_re1', label: 'first sync cap', kind: 'bash', startedAt: 5000, lastActivityAt: 5000 }],
              onCapped: () => {
                cappedFirst++
                // 同步重入开启同一 taskId + 同一 runId 的新等待
                obs.onBackgroundWaitStart(
                  't_reenter',
                  {
                    since: mc.wallNow(),
                    totalMs: 500,
                    tasks: () => [{ taskId: 'bg_re2', label: 'second reentered wait', kind: 'bash', startedAt: 5000, lastActivityAt: 5000 }],
                    onCapped: () => { cappedSecond++ }
                  },
                  { runId: 'r_reenter' },
                  { seq: 2, id: 'turn_re2' }
                )
              }
            },
            { runId: 'r_reenter' },
            { seq: 1, id: 'turn_re1' }
          )
          assert.equal(cappedFirst, 1)
          assert.equal(obs.activeWaits.size, 1, 'R3-H2-Reenter 违例：旧句柄同步退栈绝不得误删同 runId 新重入的 activeWait')
          assert.equal(mgr.activeOwnerCount(), 1)
          mc.advance(500)
          assert.equal(cappedSecond, 1, '同 runId 重入的新等待必须正常到达其总上限')
          assert.equal(obs.activeWaits.size, 0)
          mgr.dispose('disposed')
        }

        // R3-5 (Medium / M2)：单调时钟 + pause()/resume() 冻结 + Date.now() 墙钟跳变免疫（remainingTotalMs 精确按单调有效耗时扣减）
        {
          const mc = monMod.createManualMonitorClock(2000, 2000)
          const mgr = new monMod.MonitorManager({ clock: mc, hostInstanceId: 'r3-mono-pause', mode: { default: 'enforce' } })
          const origDateNow = Date.now
          try {
            let capped1 = 0
            let capped2 = 0
            const ctrl1 = bgWaitMod.openBackgroundWaitMonitor({
              since: mc.wallNow(),
              totalMs: 500,
              tasks: () => [{ taskId: 'bg_m1', label: 'mono 1', kind: 'bash', startedAt: 2000, lastActivityAt: 2000 }],
              onCapped: () => { capped1++ }
            }, { manager: mgr, identity: { taskId: 't_mono', runId: 'r_mono' }, targetId: 'bg-wait', attempt: 1, quietMs: 200, stallMs: 400 })
            mc.advance(150)
            assert.equal(ctrl1.remainingTotalMs(), 350)
            const monitorId1 = mgr.list()[0].monitorId
            mgr.pause(monitorId1)
            mc.advance(1000)
            assert.equal(ctrl1.remainingTotalMs(), 350, 'pause 期间 remainingTotalMs 必须冻结')
            mgr.resume(monitorId1)
            mc.advance(50)
            assert.equal(ctrl1.remainingTotalMs(), 300)
            assert.equal(capped1, 0)
            Date.now = () => origDateNow() + 3_600_000
            const remAtDrain = ctrl1.remainingTotalMs()
            const drainStartMono = ctrl1.monotonicNow()
            ctrl1.finish('settled')
            mc.advance(100)
            const drainElapsed = ctrl1.monotonicNow() - drainStartMono
            const nextBudget = Math.max(0, remAtDrain - drainElapsed)
            assert.equal(nextBudget, 200, '排水窗重挂必须按单调时钟扣减剩余预算且免疫 Date.now() 墙钟跳变')
            bgWaitMod.openBackgroundWaitMonitor({
              since: Date.now(),
              totalMs: nextBudget,
              tasks: () => [{ taskId: 'bg_m2', label: 'mono 2', kind: 'bash', startedAt: Date.now(), lastActivityAt: Date.now() }],
              onCapped: () => { capped2++ }
            }, { manager: mgr, identity: { taskId: 't_mono', runId: 'r_mono' }, targetId: 'bg-wait', attempt: 2, quietMs: 80, stallMs: 160 })
            mc.advance(199)
            assert.equal(capped2, 0, '重挂后 199ms 尚未到达精确剩余截止点 200ms')
            mc.advance(1)
            assert.equal(capped2, 1, '重挂后必须在精确剩余截止点 200ms 触发 capped')
          } finally {
            Date.now = origDateNow
            mgr.dispose('disposed')
          }
        }

        // R3-5b (M2 Claude 重复空列表幂等)：非空 → [] → [] → 非空 绝不得重置排水锚点延长总预算截止点
        // （总上限 520ms：60ms 首次 []、340ms 二次重复 []、380ms 新任务重挂；正确剩余 ~140ms 在 ~520ms 触顶，若二次 [] 重置锚点将延至 ~800ms+）
        {
          const dir = await mkdtemp(path.join(temp, 'm4-r3-cl-dup-empty-'))
          const fakeBinDir = path.join(dir, 'bin')
          const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-r3-dup-cli')
          fsSyncForM4.mkdirSync(fakePkgDir, { recursive: true })
          await writeFile(path.join(fakePkgDir, 'claude.js'), [
            '#!/usr/bin/env node',
            `const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');`,
            `let buf = ''; process.stdin.setEncoding('utf8');`,
            `process.stdin.on('data', (c) => { buf += c });`,
            `process.stdin.on('end', () => {`,
            `  emit({ type: 'system', subtype: 'init', session_id: 'sess_cl_dup', claude_code_version: '2.1.286', model: 'fake-dup' });`,
            `  emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'DUP_EMPTY_START' }] } });`,
            `  emit({ type: 'system', subtype: 'task_started', task_id: 'cl_dup_1', task_type: 'local_bash', description: 'dup empty job 1', is_backgrounded: true });`,
            `  emit({ type: 'result', result: 'DUP_EMPTY_START', is_error: false, duration_ms: 20, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 4 } });`,
            `  setTimeout(() => emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }), 60);`,
            `  setTimeout(() => emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }), 340);`,
            `  setTimeout(() => emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'cl_dup_2', task_type: 'local_bash', description: 'dup empty job 2', status: 'running' }] }), 380);`,
            `  setTimeout(() => process.exit(0), 5000);`,
            `});`
          ].join('\n'), 'utf8')
          if (process.platform === 'win32') {
            await writeFile(path.join(fakeBinDir, 'claude.cmd'), `@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-r3-dup-cli\\claude.js" %*\r\n`, 'utf8')
          } else {
            await writeFile(path.join(fakeBinDir, 'claude'), `#!/bin/sh\nexec node "${path.join(fakePkgDir, 'claude.js')}" "$@"\n`, { mode: 0o755 })
          }
          const prevPath = process.env.PATH ?? ''
          process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`
          try {
            const claude = claudeBackendMod.createClaudeBackend()
            await withBgEnv({
              AGENTDECK_BG_QUIET_MS: '5000',
              AGENTDECK_BG_STALE_CAP_MS: '10000',
              AGENTDECK_BG_WAIT_CAP_MS: '520',
              AGENTDECK_BG_DRAIN_GRACE_MS: '450',
              AGENTDECK_BG_KEEPALIVE_MS: '1000'
            }, async () => {
              let tEnterWait = 0
              const turnEnds = []
              let caught = null
              try {
                await claude.start({
                  prompt: 'CLAUDE_DUP_EMPTY',
                  workdir: dir,
                  mode: 'yolo',
                  turn: { seq: 1, id: 'cl-dup-empty' },
                  events: {
                    onEvent: () => {},
                    onHeartbeat: () => {},
                    onBackgroundWait: (w) => { if (w && !tEnterWait) tEnterWait = performance.now() },
                    onTurnEnd: (r) => turnEnds.push(r)
                  }
                })
              } catch (err) { caught = err }
              const elapsed = performance.now() - tEnterWait
              assert.equal(turnEnds.length, 1)
              assert.equal(turnEnds[0].ok, false)
              assert.equal(turnEnds[0].endReason, 'background-wait-capped')
              assert.equal(caught?.endReason, 'background-wait-capped')
              assert.equal(elapsed < 700, true, `R3-M2-DupEmpty 违例：Claude 重复空列表绝不得重置排水锚点延长原截止点（elapsed=${Math.round(elapsed)}ms）`)
            })
          } finally {
            process.env.PATH = prevPath
          }
        }
      }

      await runM4SilentAndCapped(TaskRunner, zcodeMod.createZcodeBackend)
      console.log('PASS m4-i06-silent-no-kill-and-capped-contract')
      await runM4ZcodeQueryAndIsolation(TaskRunner, zcodeMod.createZcodeBackend, bgWaitMonMod)
      console.log('PASS m4-zcode-query-and-per-task-isolation')
      await runM4ShadowOffDiffAndManual(TaskRunner, zcodeMod.createZcodeBackend, bgWaitMonMod)
      console.log('PASS m4-shadow-no-query-and-manual-complete')
      await runM4InflightDowngrade(TaskRunner, zcodeMod.createZcodeBackend, bgWaitMonMod)
      console.log('PASS m4-inflight-downgrade-and-host-rejection')
      await runM4ClaudeAndAgyPaths(claudeMod, agyMod)
      console.log('PASS m4-claude-agy-drain-and-premature-exit')
      await runM4ZcodeDrainHandover(TaskRunner, zcodeMod.createZcodeBackend)
      console.log('PASS m4-zcode-drain-handover-no-cap-race')
      await runM4BatcherFailAndDelegateCapped(TaskRunner, zcodeMod.createZcodeBackend)
      console.log('PASS m4-r2-batcher-fail-and-delegate-capped')
      await runM4Round3Closure(TaskRunner, zcodeMod.createZcodeBackend, claudeMod, agyMod, bgWaitMonMod)
      console.log('PASS m4-r3-redteam-closure')

      // M4 真实源码变异红证（15 项：覆盖全部 Blocker/High/Medium 及 I06/I07/§9/§16/§19.2 断言）
      // 变异 M4-1：zcode.ts 静默进入 stalled 时违规调用 cancelResidualBackgroundTasks
      {
        const out = path.join(temp, 'm4-mut-zcode-silent-cancel.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/zcode.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-zcode-silent-cancels',
            'zcode.ts',
            "            if (update.progress === 'stalled' && prevProgress !== 'stalled') {",
            "            if (update.progress === 'stalled' && prevProgress !== 'stalled') {\n              cancelResidualBackgroundTasks(bgLedger.list().map((entry) => entry.taskId))"
          )]
        })
        const mutZcode = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4SilentAndCapped(TaskRunner, mutZcode.createZcodeBackend) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('I06 违例：静默期绝不得发 cancelBackgroundTask'), true, `m4-zcode-silent-cancels expected I06 cancel failure, got: ${msg}`)
        console.log('MUTATION m4-zcode-silent-cancels -> m4-i06-silent-no-kill-and-capped-contract')
      }
      // 变异 M4-2：zcode.ts 总上限 capped 时把 ok:false 篡改为 ok:true
      {
        const out = path.join(temp, 'm4-mut-zcode-capped-ok.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/zcode.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-zcode-capped-ok-true',
            'zcode.ts',
            "            finalizeLogicalTurn({\n              response: prev?.response ?? currentText,\n              ok: false,\n              error: capError,\n              endReason: 'background-wait-capped',",
            "            finalizeLogicalTurn({\n              response: prev?.response ?? currentText,\n              ok: true,\n              error: undefined,\n              endReason: 'background-wait-capped',"
          )]
        })
        const mutZcode = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4SilentAndCapped(TaskRunner, mutZcode.createZcodeBackend) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('I07 违例：总上限到期绝不得按 ok=true 伪造成功'), true, `m4-zcode-capped-ok-true expected I07 failure, got: ${msg}`)
        console.log('MUTATION m4-zcode-capped-ok-true -> m4-i06-silent-no-kill-and-capped-contract')
      }
      // 变异 M4-3：zcode.ts 总上限 capped 时违规取消后台任务
      {
        const out = path.join(temp, 'm4-mut-zcode-capped-cancel.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/zcode.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-zcode-capped-cancels',
            'zcode.ts',
            "            emit({ kind: 'status', text: `⚠ ${capError}` })\n            const prev = lastTurnEnd",
            "            cancelResidualBackgroundTasks(entries.map((entry) => entry.taskId))\n            emit({ kind: 'status', text: `⚠ ${capError}` })\n            const prev = lastTurnEnd"
          )]
        })
        const mutZcode = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4SilentAndCapped(TaskRunner, mutZcode.createZcodeBackend) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('§19.2 违例：总上限到期绝不得取消后台任务'), true, `m4-zcode-capped-cancels expected §19.2 failure, got: ${msg}`)
        console.log('MUTATION m4-zcode-capped-cancels -> m4-i06-silent-no-kill-and-capped-contract')
      }
      // 变异 M4-4：runner.ts 触顶时仍走 closeSession → 必杀 app-server 进程树内的后台子进程（Blocker 红证）
      {
        const out = path.join(temp, 'm4-mut-capped-kills-session.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-zcode-capped-kills-session',
            'runner.ts',
            "          const preserveBgSession = endReason === 'background-wait-capped' || endReason === 'background-wait-degraded'\n          if (preserveBgSession) {\n            // M4 I06/I07",
            "          const preserveBgSession = false\n          if (preserveBgSession) {\n            // M4 I06/I07"
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4SilentAndCapped(MutRunner, zcodeMod.createZcodeBackend) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('Blocker 违例：ZCode 触顶'), true, `m4-zcode-capped-kills-session expected Blocker process-kill failure, got: ${msg}`)
        console.log('MUTATION m4-zcode-capped-kills-session -> m4-i06-silent-no-kill-and-capped-contract')
      }
      // 变异 M4-5：runner.ts 触顶时让展示文案参与分类并允许自动重试（429 标签触发自动重试红证）
      {
        const out = path.join(temp, 'm4-mut-capped-retries-429.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-capped-retries-429-label',
            'runner.ts',
            "          if (this.failTask(taskId, r.error || '回合失败', claim, endReason ? { endReason } : undefined)) {\n            if (!preserveBgSession) this.maybeAutoRetry(taskId, claim)",
            "          if (this.failTask(taskId, r.error || '回合失败', claim)) {\n            this.maybeAutoRetry(taskId, claim)"
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4SilentAndCapped(MutRunner, zcodeMod.createZcodeBackend) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('I07 违例：含 429') || msg.includes('I07 违例：任务标签含 429') || msg.includes('I07 违例：总上限到期'), true, `m4-capped-retries-429-label expected retry failure, got: ${msg}`)
        console.log('MUTATION m4-capped-retries-429-label -> m4-i06-silent-no-kill-and-capped-contract')
      }
      // 变异 M4-6：background-wait-monitor.ts 在途降级不通知 request.onReleased → 永久泄漏运行槽
      {
        const out = path.join(temp, 'm4-mut-downgrade-leaks.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-downgrade-leaks-slot',
            'background-wait-monitor.ts',
            "    try { options.onReleased?.(reason) } catch {}\n    const notifyAdapter = () => {\n      try { request.onReleased?.(reason) } catch {}\n    }",
            "    try { options.onReleased?.(reason) } catch {}\n    const notifyAdapter = () => {}"
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4InflightDowngrade(MutRunner, zcodeMod.createZcodeBackend, bgWaitMonMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('m4 downgrade exits wait') || msg.includes('High 违例'), true, `m4-downgrade-leaks-slot expected downgrade failure, got: ${msg}`)
        console.log('MUTATION m4-downgrade-leaks-slot -> m4-inflight-downgrade-and-host-rejection')
      }
      // 变异 M4-7：background-wait-monitor.ts 绕过 shadow 纯旁听分支并退回局部 enforce 管理器（复现红队 1 轮缺陷）
      {
        const out = path.join(temp, 'm4-mut-shadow-query.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeMultiFileMutator('m4-shadow-runs-query', 'background-wait-monitor.ts', [
            ["  if (external && externalMode === 'shadow') {", "  if (false && external && externalMode === 'shadow') {"],
            ["  const useExternal = !!external", "  const useExternal = !!external && externalMode === 'enforce'"]
          ])]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ShadowOffDiffAndManual(MutRunner, zcodeMod.createZcodeBackend, bgWaitMonMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('§9 违例') || msg.includes('must not schedule'), true, `m4-shadow-runs-query expected §9 failure, got: ${msg}`)
        console.log('MUTATION m4-shadow-runs-query -> m4-shadow-no-query-and-manual-complete')
      }
      // 变异 M4-8：background-wait-monitor.ts 绕过宿主显式 off 分支并退回局部 enforce 管理器（复现红队 1 轮缺陷）
      {
        const out = path.join(temp, 'm4-mut-off-query.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeMultiFileMutator('m4-off-allows-query', 'background-wait-monitor.ts', [
            ["  if (external && externalMode === 'off') {\n    return NOOP_CONTROLLER\n  }", "  if (false && external && externalMode === 'off') {\n    return NOOP_CONTROLLER\n  }"],
            ["  const useExternal = !!external", "  const useExternal = !!external && externalMode === 'enforce'"]
          ])]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ShadowOffDiffAndManual(MutRunner, zcodeMod.createZcodeBackend, bgWaitMonMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('§9 违例') || msg.includes('must not schedule'), true, `m4-off-allows-query expected §9 off failure, got: ${msg}`)
        console.log('MUTATION m4-off-allows-query -> m4-shadow-no-query-and-manual-complete')
      }
      // 变异 M4-9：background-wait-monitor.ts 无输出变化的 target-query 误刷 progress 掩盖 stalled
      {
        const out = path.join(temp, 'm4-mut-query-progress.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-query-resets-progress',
            'background-wait-monitor.ts',
            "                manager.port.deliver({\n                  kind: 'evidence',\n                  identity,\n                  monitorId: handle?.monitorId,\n                  target,\n                  ownerToken: options.ownerToken,\n                  evidence: 'target-query',\n                  outcome: 'running'\n                })",
            "                manager.port.deliver({\n                  kind: 'progress',\n                  identity,\n                  monitorId: handle?.monitorId,\n                  target,\n                  ownerToken: options.ownerToken,\n                  evidence: 'target-query',\n                  fingerprint: `fake-prog:${Date.now()}:${Math.random()}`,\n                  outcome: 'running'\n                })"
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ZcodeQueryAndIsolation(MutRunner, zcodeMod.createZcodeBackend, bgWaitMonMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('m4 query stalled') || msg.includes('§19.2 违例：无输出变化的主动查询绝不得刷新 progress 掩盖 stalled'), true, `m4-query-resets-progress expected stalled failure, got: ${msg}`)
        console.log('MUTATION m4-query-resets-progress -> m4-zcode-query-and-per-task-isolation')
      }
      // 变异 M4-10：background-wait-monitor.ts 跨任务传染存活态（把 bash 的 alive 传染给未查证 subagent）
      {
        const out = path.join(temp, 'm4-mut-liveness-leak.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-liveness-leaks-across-tasks',
            'background-wait-monitor.ts',
            "      } else {\n        taskLiveness[task.taskId] = 'unknown'\n        taskOutcomes[task.taskId] = 'unknown'\n      }",
            "      } else {\n        taskLiveness[task.taskId] = 'alive'\n        taskOutcomes[task.taskId] = 'running'\n      }"
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ZcodeQueryAndIsolation(MutRunner, zcodeMod.createZcodeBackend, bgWaitMonMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('§16 违例：单任务存活绝不得传染给同回合其他未证实任务'), true, `m4-liveness-leaks-across-tasks expected §16 failure, got: ${msg}`)
        console.log('MUTATION m4-liveness-leaks-across-tasks -> m4-zcode-query-and-per-task-isolation')
      }
      // 变异 M4-11：background-wait-monitor.ts 无 taskId 的 noteProgress 刷新全部剩余任务存活（方向 A 传染红证）
      {
        const out = path.join(temp, 'm4-mut-noteprogress-contaminates.cjs')
        await build({
          entryPoints: [path.resolve('src/main/execution/background-wait-monitor.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-noteprogress-contaminates-others',
            'background-wait-monitor.ts',
            "      if (taskId) {\n        const prev = taskEvidence.get(taskId)\n        taskEvidence.set(taskId, {\n          liveness: 'alive',\n          livenessAt: at,\n          runningVerifiedAt: prev?.runningVerifiedAt ?? -Infinity\n        })\n      }\n      manager.port.deliver({\n        kind: 'progress',",
            "      if (taskId) {\n        const prev = taskEvidence.get(taskId)\n        taskEvidence.set(taskId, { liveness: 'alive', livenessAt: at, runningVerifiedAt: prev?.runningVerifiedAt ?? -Infinity })\n      } else {\n        for (const task of request.tasks()) {\n          const prev = taskEvidence.get(task.taskId)\n          taskEvidence.set(task.taskId, { liveness: 'alive', livenessAt: at, runningVerifiedAt: prev?.runningVerifiedAt ?? -Infinity })\n        }\n      }\n      manager.port.deliver({\n        kind: 'progress',"
          )]
        })
        const mutBgMon = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ZcodeQueryAndIsolation(TaskRunner, zcodeMod.createZcodeBackend, mutBgMon) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('方向A跨任务传染违例'), true, `m4-noteprogress-contaminates-others expected Direction A failure, got: ${msg}`)
        console.log('MUTATION m4-noteprogress-contaminates-others -> m4-zcode-query-and-per-task-isolation')
      }
      // 变异 M4-12：claude.ts 总上限 capped 时把 finish(false, ...) 篡改为 finish(true, ...)
      {
        const out = path.join(temp, 'm4-mut-claude-capped-ok.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/claude.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-claude-capped-ok-true',
            'claude.ts',
            "            finish(false, latestResult?.response ?? '', capError, { suppressFinal: true, waitOutcome: 'released', endReason: 'background-wait-capped' })",
            "            finish(true, latestResult?.response ?? '', undefined, { suppressFinal: true, waitOutcome: 'released', endReason: 'background-wait-capped' })"
          )]
        })
        const mutClaude = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ClaudeAndAgyPaths(mutClaude, agyMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('I06/I07 违例：Claude 总上限到期绝不得按 ok=true 伪造成功'), true, `m4-claude-capped-ok-true expected I06/I07 failure, got: ${msg}`)
        console.log('MUTATION m4-claude-capped-ok-true -> m4-claude-agy-drain-and-premature-exit')
      }
      // 变异 M4-13：claude.ts background_tasks_changed 重非空不撤 drainTimer 且回调不复查台账（退化回旧缺陷）
      {
        const out = path.join(temp, 'm4-mut-claude-drain.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/claude.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeMultiFileMutator('m4-claude-drain-not-cleared', 'claude.ts', [
            ["          if (bgTasks.size > 0) {\n            clearDrainTimer()\n          }", "          if (false) {\n            clearDrainTimer()\n          }"],
            ["        if (settled || bgTasks.size > 0 || myGen !== drainGen) return", "        if (settled) return"]
          ])]
        })
        const mutClaude = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ClaudeAndAgyPaths(mutClaude, agyMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('High 违例：Claude 列表重非空后旧 drainTimer 绝不得绕过唯一裁决者判成功'), true, `m4-claude-drain-not-cleared expected drain failure, got: ${msg}`)
        console.log('MUTATION m4-claude-drain-not-cleared -> m4-claude-agy-drain-and-premature-exit')
      }
      // 变异 M4-14：claude.ts 进程退出时忽略 bgTasks.size > 0 复用首段 result 成功
      {
        const out = path.join(temp, 'm4-mut-claude-exit-pending.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/claude.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-claude-exit-pending-ok',
            'claude.ts',
            "        if (bgTasks.size > 0) {\n          // I06/I07：仍有未决后台任务时进程提前退出",
            "        if (false && bgTasks.size > 0) {\n          // I06/I07：仍有未决后台任务时进程提前退出"
          )]
        })
        const mutClaude = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ClaudeAndAgyPaths(mutClaude, agyMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('High 违例：Claude 有未决后台任务时进程提前退出绝不得按 ok=true 伪造成功'), true, `m4-claude-exit-pending-ok expected exit failure, got: ${msg}`)
        console.log('MUTATION m4-claude-exit-pending-ok -> m4-claude-agy-drain-and-premature-exit')
      }
      // 变异 M4-15：agy.ts 总上限 capped 时把 finish(false, ...) 篡改为 finish(true, ...)
      {
        const out = path.join(temp, 'm4-mut-agy-capped-ok.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/agy.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-agy-capped-ok-true',
            'agy.ts',
            "            finish(false, response, capError, streamed.length ? streamed.join('\\n') : undefined, totalTokens, 'background-wait-capped')",
            "            finish(true, response, undefined, streamed.length ? streamed.join('\\n') : undefined, totalTokens, 'background-wait-capped')"
          )]
        })
        const mutAgy = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ClaudeAndAgyPaths(claudeMod, mutAgy) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('I06/I07 违例：AGY 总上限到期绝不得按 ok=true 伪造成功'), true, `m4-agy-capped-ok-true expected I06/I07 failure, got: ${msg}`)
        console.log('MUTATION m4-agy-capped-ok-true -> m4-claude-agy-drain-and-premature-exit')
      }
      // 变异 M4-16：turn-events.ts batcher.close 失败分支丢弃 endReason → 恢复 closeSession 树杀子进程（第 2 轮 Blocker 红证）
      {
        const out = path.join(temp, 'm4-mut-batcher-drops-reason.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-batcher-fail-drops-endreason',
            'turn-events.ts',
            "              const effectiveEndReason = r.endReason ?? bgWaitEndReason",
            "              const effectiveEndReason = undefined"
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4BatcherFailAndDelegateCapped(MutRunner, zcodeMod.createZcodeBackend) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('Blocker 违例：触顶后事件落盘失败'), true, `m4-batcher-fail-drops-endreason expected Blocker failure, got: ${msg}`)
        console.log('MUTATION m4-batcher-fail-drops-endreason -> m4-r2-batcher-fail-and-delegate-capped')
      }
      // 变异 M4-17：delegate.ts 回灌 catch 吞掉结构化退场原因 break 落 done（第 2 轮 High 红证）
      {
        const out = path.join(temp, 'm4-mut-delegate-swallows.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-delegate-swallows-capped',
            'delegate.ts',
            "      // 后台等待触顶/监测降级必须原样重抛（读写 EIO 绝不得覆盖 endReason），禁止 break 回退旧回复进而 finalizeDone 伪造整单成功\n      if (endReason) throw e",
            "      // 后台等待触顶/监测降级必须原样重抛（读写 EIO 绝不得覆盖 endReason），禁止 break 回退旧回复进而 finalizeDone 伪造整单成功\n      void endReason"
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4BatcherFailAndDelegateCapped(MutRunner, zcodeMod.createZcodeBackend) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('High 违例：委派回灌轮后台触顶绝不得被 delegate catch 吞掉落成 done'), true, `m4-delegate-swallows-capped expected delegate failure, got: ${msg}`)
        console.log('MUTATION m4-delegate-swallows-capped -> m4-r2-batcher-fail-and-delegate-capped')
      }
      // 变异 M4-18：background-wait-monitor.ts 同任务普通进展续期历史查询 running 证据（第 2 轮 High 红证）
      {
        const out = path.join(temp, 'm4-mut-progress-renews-running.cjs')
        await build({
          entryPoints: [path.resolve('src/main/execution/background-wait-monitor.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-progress-renews-running',
            'background-wait-monitor.ts',
            "        taskEvidence.set(taskId, {\n          liveness: 'alive',\n          livenessAt: at,\n          runningVerifiedAt: prev?.runningVerifiedAt ?? -Infinity\n        })\n      }\n      manager.port.deliver({\n        kind: 'progress',",
            "        taskEvidence.set(taskId, {\n          liveness: 'alive',\n          livenessAt: at,\n          runningVerifiedAt: prev && at - prev.runningVerifiedAt < evidenceTtlMs ? at : -Infinity\n        })\n      }\n      manager.port.deliver({\n        kind: 'progress',"
          )]
        })
        const mutBgMon = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ZcodeQueryAndIsolation(TaskRunner, zcodeMod.createZcodeBackend, mutBgMon) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('同任务续期违例'), true, `m4-progress-renews-running expected renewal failure, got: ${msg}`)
        console.log('MUTATION m4-progress-renews-running -> m4-zcode-query-and-per-task-isolation')
      }
      // 变异 M4-19：claude.ts background_tasks_changed 清空列表时不释放 owner，原 totalMs 抢跑排水窗（第 2 轮 High 红证）
      {
        const out = path.join(temp, 'm4-mut-claude-empty-cap.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/claude.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeMultiFileMutator('m4-claude-empty-list-keeps-cap', 'claude.ts', [
            ["              // 幂等守卫：重复收到空列表时绝不重置已有排水锚点与注入时钟，防止反复空列表延长原总预算截止点\n              const ctrl = bgWaitController\n              bgWaitController = undefined", "              // 幂等守卫：重复收到空列表时绝不重置已有排水锚点与注入时钟，防止反复空列表延长原总预算截止点\n              const ctrl = undefined"],
            ["        onCapped: () => {\n          if (settled || !bgWaiting) return\n          if (bgTasks.size === 0) {\n            // 兜底防线：台账已空时触顶绝不得静默吞掉导致 CLI/宿主看门狗永久冻结\n            exitBgWait('released')\n            finishWithLatest(false)\n            return\n          }", "        onCapped: () => {\n          if (settled || !bgWaiting) return"]
          ])]
        })
        const mutClaude = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ClaudeAndAgyPaths(mutClaude, agyMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('High 违例：Claude 空列表交权排水窗后不得被原 totalMs 抢跑判失败') || msg.includes('达到总上限'), true, `m4-claude-empty-list-keeps-cap expected drain handover failure, got: ${msg}`)
        console.log('MUTATION m4-claude-empty-list-keeps-cap -> m4-claude-agy-drain-and-premature-exit')
      }
      // 变异 M4-20：zcode.ts tool.updated/result 兜底登记遗漏重挂监测器（第 2 轮 High 红证）
      {
        const out = path.join(temp, 'm4-mut-zcode-fb-miss.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/zcode.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-zcode-fallback-misses-reattach',
            'zcode.ts',
            "                onWaitingBgLedgerPopulated(bgId, `${bgId}:tool-result`, true)",
            "                void bgId"
          )]
        })
        const mutZcode = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ZcodeDrainHandover(TaskRunner, mutZcode.createZcodeBackend) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('m4 drain fallback capped') || msg.includes('High 违例'), true, `m4-zcode-fallback-misses-reattach expected fallback reattach failure, got: ${msg}`)
        console.log('MUTATION m4-zcode-fallback-misses-reattach -> m4-zcode-drain-handover-no-cap-race')
      }
      // 变异 M4-21：delegate.ts 回灌 catch 退回裸 note()，留痕 EIO 覆盖 endReason 恢复 closeSession 树杀与自动重试（第 3 轮 Blocker 红证）
      {
        const out = path.join(temp, 'm4-mut-delegate-note-eio.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-delegate-note-eio-clobbers-endreason',
            'delegate.ts',
            "      if (!checkActive(endReason ? e : undefined)) return abandoned()\n      safeNote(`⚠ 回灌失败: ${e instanceof Error ? e.message : String(e)}`)",
            "      if (!checkActive(endReason ? e : undefined)) return abandoned()\n      note(`⚠ 回灌失败: ${e instanceof Error ? e.message : String(e)}`)"
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4Round3Closure(MutRunner, zcodeMod.createZcodeBackend, claudeMod, agyMod, bgWaitMonMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('R3-Blocker 违例：委派回灌留痕 EIO'), true, `m4-delegate-note-eio-clobbers-endreason expected R3-Blocker failure, got: ${msg}`)
        console.log('MUTATION m4-delegate-note-eio-clobbers-endreason -> m4-r3-redteam-closure')
      }
      // 变异 M4-22：claude.ts 触顶退回 runner.kill() 树杀真实后台孙进程（第 3 轮 Blocker 红证）
      {
        const out = path.join(temp, 'm4-mut-claude-kills-tree.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/claude.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-claude-capped-kills-tree',
            'claude.ts',
            "            finish(false, latestResult?.response ?? '', capError, { suppressFinal: true, waitOutcome: 'released', endReason: 'background-wait-capped' })\n          } finally {\n            runner.detach()",
            "            finish(false, latestResult?.response ?? '', capError, { suppressFinal: true, waitOutcome: 'released', endReason: 'background-wait-capped' })\n          } finally {\n            void runner.kill().catch(() => {})"
          )]
        })
        const mutClaude = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4Round3Closure(TaskRunner, zcodeMod.createZcodeBackend, mutClaude, agyMod, bgWaitMonMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('R3-Blocker 违例：claude capped 绝不得经 runner.kill()/taskkill 树杀'), true, `m4-claude-capped-kills-tree expected R3-Blocker failure, got: ${msg}`)
        console.log('MUTATION m4-claude-capped-kills-tree -> m4-r3-redteam-closure')
      }
      // 变异 M4-23：agy.ts 触顶退回 runner.kill() 树杀真实后台孙进程（第 3 轮 Blocker 红证）
      {
        const out = path.join(temp, 'm4-mut-agy-kills-tree.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/agy.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-agy-capped-kills-tree',
            'agy.ts',
            "            finish(false, response, capError, streamed.length ? streamed.join('\\n') : undefined, totalTokens, 'background-wait-capped')\n          } finally {\n            runner.detach()",
            "            finish(false, response, capError, streamed.length ? streamed.join('\\n') : undefined, totalTokens, 'background-wait-capped')\n          } finally {\n            void runner.kill().catch(() => {})"
          )]
        })
        const mutAgy = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4Round3Closure(TaskRunner, zcodeMod.createZcodeBackend, claudeMod, mutAgy, bgWaitMonMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('R3-Blocker 违例：agy capped 绝不得经 runner.kill()/taskkill 树杀'), true, `m4-agy-capped-kills-tree expected R3-Blocker failure, got: ${msg}`)
        console.log('MUTATION m4-agy-capped-kills-tree -> m4-r3-redteam-closure')
      }
      // 变异 M4-24：monitor-manager.ts 与 monitor.ts 去掉权威态收敛，导致 MonitorEnd 残留旧 running 与 onCapped 分裂（第 3 轮 High 红证）
      {
        const outObs = path.join(temp, 'm4-mut-stale-mon-obs.cjs')
        const outMon = path.join(temp, 'm4-mut-stale-mon-core.cjs')
        const mutPlugin = {
          name: 'm4-monitor-end-stale-running',
          setup(builder) {
            builder.onLoad({ filter: /(monitor-manager|monitor)\.ts$/ }, async (args) => {
              const base = path.basename(args.path)
              if (base !== 'monitor-manager.ts' && base !== 'monitor.ts') return undefined
              const source = (await readFile(args.path, 'utf8')).replace(/\r\n/g, '\n')
              if (base === 'monitor-manager.ts') {
                const find = '  private syncAuthoritativeState(state: MonitorState, classification: MonitorClassification): void {\n    if (!classification.authoritativeState) return'
                const parts = source.split(find)
                if (parts.length !== 2) throw new Error(`变异过期: m4-monitor-end-stale-running(manager) (${parts.length - 1} matches)`)
                return { contents: parts.join('  private syncAuthoritativeState(_state: MonitorState, _classification: MonitorClassification): void {\n    return'), loader: 'ts' }
              }
              const find = '    if (effect.syncState) {'
              const parts = source.split(find)
              if (parts.length !== 2) throw new Error(`变异过期: m4-monitor-end-stale-running(monitor) (${parts.length - 1} matches)`)
              return { contents: parts.join('    if (false && effect.syncState) {'), loader: 'ts' }
            })
          }
        }
        await build({ entryPoints: [path.resolve('src/main/execution/background-observer.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: outObs, logLevel: 'silent', plugins: [mutPlugin] })
        await build({ entryPoints: [path.resolve('src/main/execution/monitor/index.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: outMon, logLevel: 'silent', plugins: [mutPlugin] })
        const mutObs = (await import(pathToFileURL(outObs).href)).default
        const mutMon = (await import(pathToFileURL(outMon).href)).default
        let msg = ''
        try { await runM4Round3Closure(TaskRunner, zcodeMod.createZcodeBackend, claudeMod, agyMod, bgWaitMonMod, mutObs, mutMon) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('R3-H1 违例'), true, `m4-monitor-end-stale-running expected R3-H1 failure, got: ${msg}`)
        console.log('MUTATION m4-monitor-end-stale-running -> m4-r3-redteam-closure')
      }
      // 变异 M4-25：background-wait-monitor.ts 放宽 isRunningQueryStatus 把 queued 认作 running（第 3 轮 Medium 红证）
      {
        const outObs = path.join(temp, 'm4-mut-queued-running.cjs')
        await build({
          entryPoints: [path.resolve('src/main/execution/background-observer.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: outObs, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-queued-counts-as-running',
            'background-wait-monitor.ts',
            "const isRunningQueryStatus = (status: string): boolean => status === 'running'",
            "const isRunningQueryStatus = (status: string): boolean => status === 'running' || status === 'queued'"
          )]
        })
        const mutObs = (await import(pathToFileURL(outObs).href)).default
        let msg = ''
        try { await runM4Round3Closure(TaskRunner, zcodeMod.createZcodeBackend, claudeMod, agyMod, bgWaitMonMod, mutObs, clean) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('R3-Medium 违例：queued 状态绝不得'), true, `m4-queued-counts-as-running expected R3-Medium failure, got: ${msg}`)
        console.log('MUTATION m4-queued-counts-as-running -> m4-r3-redteam-closure')
      }
      // 变异 M4-26：background-observer.ts 去掉 handleBeforeCapped/onSettled 的 waitReleased=true 导致 totalMs=0 反插死句柄（第 3 轮 High 红证）
      {
        const outObs = path.join(temp, 'm4-mut-zero-cap-leak.cjs')
        await build({
          entryPoints: [path.resolve('src/main/execution/background-observer.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: outObs, logLevel: 'silent',
          plugins: [makeMultiFileMutator('m4-sync-capped-leaks-activewait', 'background-observer.ts', [
            ["    const handleBeforeCapped = (decision: BackgroundWaitCappedDecision) => {\n      waitReleased = true", "    const handleBeforeCapped = (decision: BackgroundWaitCappedDecision) => {"],
            ["      onSettled: () => {\n        waitReleased = true", "      onSettled: () => {"]
          ])]
        })
        const mutObs = (await import(pathToFileURL(outObs).href)).default
        let msg = ''
        try { await runM4Round3Closure(TaskRunner, zcodeMod.createZcodeBackend, claudeMod, agyMod, bgWaitMonMod, mutObs, clean) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('R3-H2 违例：totalMs=0 同步 capped 后绝不得反插死句柄'), true, `m4-sync-capped-leaks-activewait expected R3-H2 failure, got: ${msg}`)
        console.log('MUTATION m4-sync-capped-leaks-activewait -> m4-r3-redteam-closure')
      }
      // 变异 M4-27：zcode.ts 排水窗重挂重置满额 bgWaitCapMs() 而非扣减单调剩余总预算（第 3 轮 Medium 红证）
      {
        const out = path.join(temp, 'm4-mut-reattach-resets-budget.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/zcode.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-reattach-resets-budget',
            'zcode.ts',
            "          since: bgWaitSince,\n          totalMs: remainingTotalMs,",
            "          since: bgWaitSince,\n          totalMs: bgWaitCapMs(),"
          )]
        })
        const mutZcode = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4ZcodeDrainHandover(TaskRunner, mutZcode.createZcodeBackend) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('M2 违例：重挂必须按原截止点扣减剩余总预算'), true, `m4-reattach-resets-budget expected M2 failure, got: ${msg}`)
        console.log('MUTATION m4-reattach-resets-budget -> m4-zcode-drain-handover-no-cap-race')
      }
      // 变异 M4-28：delegate.ts 撤掉 Issue 兜底摘要 store.get(childId) 的读异常隔离，使读 EIO 覆盖 endReason（第 3 轮复裁 B1 读异常红证）
      {
        const out = path.join(temp, 'm4-mut-delegate-read-eio.cjs')
        await build({
          entryPoints: [path.resolve('src/main/runner.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-delegate-read-eio-clobbers-endreason',
            'delegate.ts',
            "        } catch (err) {\n          console.error('[Delegate] fallback excerpt build failed', err)\n        }",
            "        } catch (err) {\n          throw err\n        }"
          )]
        })
        const { TaskRunner: MutRunner } = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4Round3Closure(MutRunner, zcodeMod.createZcodeBackend, claudeMod, agyMod, bgWaitMonMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('R3-B1-Read 违例'), true, `m4-delegate-read-eio-clobbers-endreason expected R3-B1-Read failure, got: ${msg}`)
        console.log('MUTATION m4-delegate-read-eio-clobbers-endreason -> m4-r3-redteam-closure')
      }
      // 变异 M4-29：background-wait-monitor.ts 在 onEnded(capped) 二次取时重算，跨 TTL 边界与 MonitorEnd 分裂（第 3 轮复裁 H1 冻结红证）
      {
        const outObs = path.join(temp, 'm4-mut-capped-recomputes.cjs')
        await build({
          entryPoints: [path.resolve('src/main/execution/background-observer.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: outObs, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-capped-recomputes-after-freeze',
            'background-wait-monitor.ts',
            "          const frozen = lastReadEval ?? (() => {",
            "          const frozen = (() => {"
          )]
        })
        const mutObs = (await import(pathToFileURL(outObs).href)).default
        let msg = ''
        try { await runM4Round3Closure(TaskRunner, zcodeMod.createZcodeBackend, claudeMod, agyMod, bgWaitMonMod, mutObs, clean) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('R3-H1-Freeze 违例'), true, `m4-capped-recomputes-after-freeze expected R3-H1-Freeze failure, got: ${msg}`)
        console.log('MUTATION m4-capped-recomputes-after-freeze -> m4-r3-redteam-closure')
      }
      // 变异 M4-30：claude.ts 重复收到空列表时重置 bgWaitDrainStartedMono 延长原截止点（第 3 轮复裁 M2 幂等红证）
      {
        const out = path.join(temp, 'm4-mut-claude-dup-empty.cjs')
        await build({
          entryPoints: [path.resolve('src/main/backends/claude.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-claude-dup-empty-resets-drain',
            'claude.ts',
            "              } else if (bgWaitRemainingBudgetMs !== undefined && bgWaitDrainStartedMono === undefined) {\n                bgWaitDrainStartedMono = bgWaitDrainClock ? bgWaitDrainClock() : performance.now()\n              }",
            "              } else if (bgWaitRemainingBudgetMs !== undefined) {\n                bgWaitDrainStartedMono = performance.now()\n              }"
          )]
        })
        const mutClaude = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await runM4Round3Closure(TaskRunner, zcodeMod.createZcodeBackend, mutClaude, agyMod, bgWaitMonMod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('R3-M2-DupEmpty 违例'), true, `m4-claude-dup-empty-resets-drain expected R3-M2-DupEmpty failure, got: ${msg}`)
        console.log('MUTATION m4-claude-dup-empty-resets-drain -> m4-r3-redteam-closure')
      }
      // 变异 M4-31：background-wait-monitor.ts read() 入口不清除上一轮 lastReadEval，当次验身 EIO 后复用旧 running 与 MonitorEnd 分裂（第 3 轮复裁第 2 轮 High 红证）
      {
        const outObs = path.join(temp, 'm4-mut-read-eio-stale-eval.cjs')
        await build({
          entryPoints: [path.resolve('src/main/execution/background-observer.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: outObs, logLevel: 'silent',
          plugins: [makeSingleFileMutator(
            'm4-read-throw-reuses-stale-eval',
            'background-wait-monitor.ts',
            "        lastReadEval = undefined\n        const callerActive = options.isCallerActive ? options.isCallerActive() : true",
            "        const callerActive = options.isCallerActive ? options.isCallerActive() : true"
          )]
        })
        const mutObs = (await import(pathToFileURL(outObs).href)).default
        let msg = ''
        try { await runM4Round3Closure(TaskRunner, zcodeMod.createZcodeBackend, claudeMod, agyMod, bgWaitMonMod, mutObs, clean) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes('R3-H1-ReadEio 违例'), true, `m4-read-throw-reuses-stale-eval expected R3-H1-ReadEio failure, got: ${msg}`)
        console.log('MUTATION m4-read-throw-reuses-stale-eval -> m4-r3-redteam-closure')
      }

      // ===== M5 业务层等待与送达确认（§5.5 / §11.2 / §11.4 / §13 M5 / §17.2）：运行路径回归 + 12 项真实源码变异红证 =====
      {
      const consultOut = path.join(temp, 'm5-consult-service.cjs')
      const councilOut = path.join(temp, 'm5-inner-council.cjs')
      const sessionsOut = path.join(temp, 'm5-agent-sessions.cjs')
      const ledgerOut = path.join(temp, 'm5-delegate-ledger.cjs')
      const delegateOut = path.join(temp, 'm5-delegate.cjs')
      const childWaitOut = path.join(temp, 'm5-child-wait.cjs')
      const mcpServerOut = path.join(temp, 'm5-mcp-server.cjs')
      const autoMergeOut = path.join(temp, 'm5-auto-merge.cjs')
      await Promise.all([
        build({ entryPoints: [path.resolve('src/main/consult-service.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: consultOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/inner-council.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: councilOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/agent-sessions.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: sessionsOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/execution/delegate-ledger.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: ledgerOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/delegate.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: delegateOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/execution/child-wait.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: childWaitOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/mcp-delegation-server.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: mcpServerOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/auto-merge.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: autoMergeOut, logLevel: 'silent' })
      ])
      const consultMod = (await import(pathToFileURL(consultOut).href)).default
      const councilMod = (await import(pathToFileURL(councilOut).href)).default
      const sessionsMod = (await import(pathToFileURL(sessionsOut).href)).default
      const ledgerMod = (await import(pathToFileURL(ledgerOut).href)).default
      const delegateMod = (await import(pathToFileURL(delegateOut).href)).default
      const childWaitMod = (await import(pathToFileURL(childWaitOut).href)).default
      const mcpServerMod = (await import(pathToFileURL(mcpServerOut).href)).default
      const autoMergeMod = (await import(pathToFileURL(autoMergeOut).href)).default
      const flushMicrotasks = async (n = 12) => {
        for (let i = 0; i < n; i++) await Promise.resolve()
      }

      // M5-1：咨询（ConsultService）统一等待出口——撤除 10 分钟硬截止、触顶零取消零假成功 + kind:'monitor'、调用方失活/续轮触顶/关机闭环
      const runM5ConsultUnifiedWait = async (ConsultMod) => {
        const prevCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
        delete process.env.AGENTDECK_BG_WAIT_CAP_MS
        const dir = await mkdtemp(path.join(temp, 'm5-consult-'))
        try {
          const store = new TaskStore(dir)
          const parent = store.create({ title: 'consult-parent', prompt: 'p', workdir: '', backend: 'mock', agentId: 'lead' })
          store.update(parent.id, { status: 'running', runId: 'run_parent_1' })
          const team = [
            { id: 'lead', name: 'Lead', backend: 'mock', consultants: ['spec'] },
            { id: 'spec', name: 'Spec', backend: 'mock', sharedWorkspace: true }
          ]
          // 1a) 超过 10 分钟（15 分钟）仍正常等待不误杀，第 16 分钟完成后正常拿回真实结果
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-consult-a', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const cancelled = []
            let createdChildId = ''
            const cStore = new ConsultMod.ConsultStore(path.join(dir, 'c-15m'))
            const svc = new ConsultMod.ConsultService({
              store: cStore,
              taskStore: store,
              getAgents: () => team,
              createConsultTask: (input) => {
                const t = store.create({ ...input, status: 'running' })
                store.update(t.id, { status: 'running', runId: 'run_c_15m', sessionId: 'sess_c_15m' })
                createdChildId = t.id
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: async () => ({ ok: true, finalText: 'unused' }),
              cancelTask: async (id) => { cancelled.push(id) },
              supportsResume: () => true,
              pollIntervalMs: 1000,
              monitorManager: mgr,
              clock
            })
            let resolved = false
            const batchPromise = svc.executeBatch({
              sourceTaskId: parent.id,
              sourceRunId: 'run_parent_1',
              sourceAgentId: 'lead',
              isCallerActive: () => true,
              consultMode: 'auto',
              calls: [{ to: 'Spec', prompt: 'deep review' }]
            }).then((ans) => { resolved = true; return ans })
            await flushMicrotasks()
            assert.ok(createdChildId, 'consult child task created')
            assert.equal(mgr.isIdle(), false, 'consult wait active on host MonitorManager')
            // 推进 15 分钟（900_000ms > 旧 10 分钟固定上限）：绝不得超时或取消
            clock.advance(15 * 60 * 1000)
            await flushMicrotasks()
            assert.equal(resolved, false, 'M5-Consult-No10m 违例：活跃咨询超过 10 分钟仍必须继续等待，不得被 10 分钟硬截止打断')
            assert.equal(cancelled.length, 0, 'M5-Consult-No10m 违例：超过 10 分钟不得取消在跑咨询子单')
            // 第 16 分钟子单真实完成
            store.update(createdChildId, { status: 'done', result: 'DEEP_CONSULT_ANSWER_16M', endedAt: Date.now() })
            clock.advance(1000)
            await flushMicrotasks()
            const answers = await batchPromise
            assert.equal(answers.length, 1)
            assert.equal(answers[0].skipped, undefined)
            assert.equal(answers[0].text.includes('DEEP_CONSULT_ANSWER_16M'), true, '16 分钟后完成的咨询必须返回真实答复')
            assert.equal(cancelled.length, 0)
            assert.equal(mgr.isIdle(), true, 'M5-Consult-Slot 违例：咨询结束后必须释放监测占位')
            mgr.dispose('shutdown')
          }
          // 1b) 触顶（4 小时总上限）：绝不取消子单、绝不伪造 done、落 kind:'monitor' 结束事件、释放占位
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-consult-cap', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const cancelled = []
            const emitted = []
            let createdChildId = ''
            const cStore = new ConsultMod.ConsultStore(path.join(dir, 'c-cap'))
            const svc = new ConsultMod.ConsultService({
              store: cStore,
              taskStore: store,
              getAgents: () => team,
              createConsultTask: (input) => {
                const t = store.create({ ...input })
                store.update(t.id, { status: 'running', runId: 'run_c_cap', sessionId: 'sess_c_cap' })
                createdChildId = t.id
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: async () => new Promise(() => {}),
              cancelTask: async (id) => { cancelled.push(id) },
              supportsResume: () => true,
              pollIntervalMs: 1000,
              monitorManager: mgr,
              clock,
              emitMonitorEvent: (tid, ev) => emitted.push({ tid, ev })
            })
            const batchPromise = svc.executeBatch({
              sourceTaskId: parent.id,
              sourceRunId: 'run_parent_1',
              sourceAgentId: 'lead',
              isCallerActive: () => true,
              consultMode: 'auto',
              calls: [{ to: 'Spec', prompt: 'very slow consult' }]
            })
            await flushMicrotasks()
            clock.advance(4 * 60 * 60 * 1000)
            await flushMicrotasks()
            const answers = await batchPromise
            assert.equal(cancelled.length, 0, 'M5-Consult-Cap-NoKill 违例：咨询等待触顶绝不得取消仍在运行的子单')
            assert.equal(store.get(createdChildId)?.status, 'running', 'M5-Consult-Cap-NoKill 违例：触顶后咨询子单必须仍保持 running')
            const rec = cStore.list(parent.id)[0]
            assert.equal(rec?.status, 'failed', 'M5-Consult-Cap-NoFakeDone 违例：触顶咨询绝不得标为 done')
            assert.equal(rec?.rounds[0]?.status, 'failed', 'M5-Consult-Cap-NoFakeDone 违例：触顶咨询轮次绝不得标为 done')
            assert.equal(rec?.rounds[0]?.answer, undefined, 'M5-Consult-Cap-NoFakeDone 违例：触顶咨询绝不得伪造答复')
            assert.equal(answers[0]?.skipped, true)
            assert.equal(answers[0]?.text.includes('未被取消'), true)
            assert.equal(emitted.length, 1, '触顶必须发射 1 条结构化 kind:monitor 事件')
            const mData = sharedTypesMod.extractMonitorEventData(emitted[0].ev)
            assert.ok(mData && mData.monitorKind === 'child-task' && mData.phase === 'ended' && mData.exit === 'capped' && mData.reasonCode === 'total-cap' && mData.endedBy === 'manager' && mData.targetOutcome === 'running', 'kind:monitor 载荷必须严格符合 §10/§11.4 契约')
            assert.equal(mgr.isIdle(), true, '触顶退出后 MonitorManager 必须空闲')
            // 1c) 第 2 轮续聊同样走统一等待出口：15 分钟不中断，触顶零取消零假成功
            const cStore2 = new ConsultMod.ConsultStore(path.join(dir, 'c-r2'))
            const seedChild = store.create({ title: 'r2-child', prompt: 'p', workdir: '', backend: 'mock', parentTaskId: parent.id })
            store.update(seedChild.id, { status: 'done', sessionId: 'sess_r2', result: 'R1_OK' })
            cStore2.upsert({
              id: 'cns_r2_cap',
              parentTaskId: parent.id,
              sourceAgentName: 'Lead',
              targetAgentId: 'spec',
              targetAgentName: 'Spec',
              targetBackend: 'mock',
              targetColor: '#0ea5e9',
              status: 'done',
              childTaskId: seedChild.id,
              rounds: [{ round: 1, question: 'q1', answer: 'R1_OK', status: 'done', startedAt: 1, endedAt: 2 }],
              createdAt: 1,
              updatedAt: 2,
              endedAt: 2
            })
            const emitted2 = []
            const svc2 = new ConsultMod.ConsultService({
              store: cStore2,
              taskStore: store,
              getAgents: () => team,
              createConsultTask: () => seedChild,
              enqueueTask: () => {},
              followUpTask: () => new Promise(() => {}),
              cancelTask: async (id) => { cancelled.push(id) },
              supportsResume: () => true,
              pollIntervalMs: 1000,
              monitorManager: mgr,
              clock,
              emitMonitorEvent: (tid, ev) => emitted2.push({ tid, ev })
            })
            let r2Done = false
            const r2Promise = svc2.executeBatch({
              sourceTaskId: parent.id,
              sourceRunId: 'run_parent_1',
              sourceAgentId: 'lead',
              isCallerActive: () => true,
              consultMode: 'auto',
              calls: [{ to: 'Spec', consultId: 'cns_r2_cap', prompt: 'round 2 hang' }]
            }).then((r) => { r2Done = true; return r })
            await flushMicrotasks()
            clock.advance(15 * 60 * 1000)
            await flushMicrotasks()
            assert.equal(r2Done, false, 'M5-Consult-No10m 违例：第 2 轮续聊超过 10 分钟仍不得被硬截止打断')
            clock.advance(4 * 60 * 60 * 1000)
            await flushMicrotasks()
            const r2Ans = await r2Promise
            assert.equal(cancelled.length, 0, 'M5-Consult-Cap-NoKill 违例：续聊触顶绝不得取消子单')
            assert.equal(r2Ans[0]?.skipped, true)
            assert.equal(cStore2.get('cns_r2_cap')?.rounds[1]?.status, 'failed', 'M5-Consult-Cap-NoFakeDone 违例：续聊触顶第 2 轮绝不得标为 done')
            assert.equal(emitted2.length, 1)
            assert.equal(mgr.isIdle(), true)
            // 1d) 调用方失活（isCallerActive=false）：不取消子单、不伪造 done、立即释放监测
            let active = true
            let inactiveChildId = ''
            const cStore3 = new ConsultMod.ConsultStore(path.join(dir, 'c-inactive'))
            const svc3 = new ConsultMod.ConsultService({
              store: cStore3,
              taskStore: store,
              getAgents: () => team,
              createConsultTask: (input) => {
                const t = store.create({ ...input })
                store.update(t.id, { status: 'running', runId: 'run_c_inact' })
                inactiveChildId = t.id
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: async () => ({ ok: true, finalText: '' }),
              cancelTask: async (id) => { cancelled.push(id) },
              supportsResume: () => true,
              pollIntervalMs: 500,
              monitorManager: mgr,
              clock
            })
            const inactPromise = svc3.executeBatch({
              sourceTaskId: parent.id,
              sourceRunId: 'run_parent_1',
              sourceAgentId: 'lead',
              isCallerActive: () => active,
              consultMode: 'auto',
              calls: [{ to: 'Spec', prompt: 'caller goes inactive' }]
            })
            await flushMicrotasks()
            active = false
            clock.advance(500)
            await flushMicrotasks()
            const inactAns = await inactPromise
            assert.equal(cancelled.length, 0, '调用方失活（非用户显式取消）不得直接取消子单')
            assert.equal(store.get(inactiveChildId)?.status, 'running')
            assert.equal(inactAns[0]?.skipped, true)
            assert.equal(cStore3.list(parent.id)[0]?.status, 'cancelled')
            assert.equal(mgr.isIdle(), true)
            mgr.dispose('shutdown')
          }
        } finally {
          if (prevCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
          else process.env.AGENTDECK_BG_WAIT_CAP_MS = prevCap
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }

      // M5-2：脑内会议（InnerCouncilService）统一等待出口——撤除 10 分钟硬截止、第 1/2 轮触顶零取消零假成功 + kind:'monitor'、awaitCouncil 优先级与关机释放
      const runM5CouncilUnifiedWait = async (CouncilMod) => {
        const prevCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
        delete process.env.AGENTDECK_BG_WAIT_CAP_MS
        const dir = await mkdtemp(path.join(temp, 'm5-council-'))
        try {
          const store = new TaskStore(dir)
          const parent = store.create({ title: 'council-parent', prompt: 'p', workdir: '', backend: 'claude', agentId: 'lead' })
          store.update(parent.id, { status: 'running', runId: 'run_council_p1' })
          const team = [{ id: 'lead', name: 'Lead', backend: 'claude', subordinates: ['w1'] }]
          // 2a) 第 1 轮超过 10 分钟（15 分钟）仍继续等待，第 16 分钟完成后正常收尾 done
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-council-a', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const cancelled = []
            const cStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'cl-15m'))
            const svc = new CouncilMod.InnerCouncilService({
              store: cStore,
              taskStore: store,
              getAgents: () => team,
              listBackends: () => ['mock', 'claude'],
              createCouncilMemberTask: (input) => {
                const t = store.create(input)
                store.update(t.id, { status: 'running', runId: `run_${t.id}`, sessionId: `sess_${t.id}` })
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: async () => ({ ok: true, finalText: 'r2' }),
              cancelTask: async (id) => { cancelled.push(id) },
              supportsResume: () => true,
              pollIntervalMs: 1000,
              monitorManager: mgr,
              clock
            })
            const started = svc.startCouncil({
              parentTaskId: parent.id,
              parentRunId: 'run_council_p1',
              request: { topic: 'long analysis', rounds: 1, members: [{ name: 'A', prompt: 'pA' }, { name: 'B', prompt: 'pB' }] }
            })
            assert.equal(started.ok, true)
            let awaited = false
            const awaitP = svc.awaitCouncil(started.council.id, () => true).then((r) => { awaited = true; return r })
            await flushMicrotasks()
            assert.equal(mgr.isIdle(), false)
            clock.advance(15 * 60 * 1000)
            await flushMicrotasks()
            assert.equal(awaited, false, 'M5-Council-No10m 违例：脑内会议第 1 轮超过 10 分钟仍必须继续等待')
            assert.equal(cancelled.length, 0, 'M5-Council-No10m 违例：超过 10 分钟不得取消参会成员任务')
            for (const m of started.council.members) {
              store.update(m.taskId, { status: 'done', result: `OPINION_${m.name}`, endedAt: Date.now() })
            }
            clock.advance(1000)
            await flushMicrotasks()
            const rec = await awaitP
            assert.equal(rec?.status, 'done')
            assert.equal(rec?.summaryText?.includes('OPINION_A') && rec?.summaryText?.includes('OPINION_B'), true)
            assert.equal(cancelled.length, 0)
            assert.equal(mgr.isIdle(), true)
            mgr.dispose('shutdown')
          }
          // 2b) 第 1 轮触顶（成员 A 已完成、成员 B 仍在运行）：绝不取消 B、会议整体绝不标 done、保留 A 观点、落 kind:'monitor'
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-council-cap', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const cancelled = []
            const emitted = []
            const cStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'cl-cap'))
            const svc = new CouncilMod.InnerCouncilService({
              store: cStore,
              taskStore: store,
              getAgents: () => team,
              listBackends: () => ['mock', 'claude'],
              createCouncilMemberTask: (input) => {
                const t = store.create(input)
                store.update(t.id, { status: 'running', runId: `run_${t.id}`, sessionId: `sess_${t.id}` })
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: async () => ({ ok: true, finalText: 'should-not-run' }),
              cancelTask: async (id) => { cancelled.push(id) },
              supportsResume: () => true,
              pollIntervalMs: 1000,
              monitorManager: mgr,
              clock,
              emitMonitorEvent: (tid, ev) => emitted.push({ tid, ev })
            })
            const started = svc.startCouncil({
              parentTaskId: parent.id,
              parentRunId: 'run_council_p1',
              request: { topic: 'partial cap', rounds: 2, members: [{ name: 'A', prompt: 'pA' }, { name: 'B', prompt: 'pB' }] }
            })
            assert.equal(started.ok, true)
            const awaitP = svc.awaitCouncil(started.council.id, () => true)
            await flushMicrotasks()
            const [mA, mB] = started.council.members
            store.update(mA.taskId, { status: 'done', result: 'MEMBER_A_REAL_OPINION', endedAt: Date.now() })
            clock.advance(4 * 60 * 60 * 1000)
            await flushMicrotasks()
            const rec = await awaitP
            assert.equal(cancelled.length, 0, 'M5-Council-Cap-NoKill 违例：脑内会议第 1 轮触顶绝不得取消仍在运行的参会任务')
            assert.equal(store.get(mB.taskId)?.status, 'running', 'M5-Council-Cap-NoKill 违例：未完成参会任务 B 必须保持 running')
            assert.equal(rec?.status, 'failed', 'M5-Council-Cap-NoFakeDone 违例：触顶脑内会议即便已有部分成员产出也绝不得标为 done')
            assert.equal(rec?.members.find((m) => m.name === 'B')?.status, 'failed')
            assert.equal(rec?.members.find((m) => m.name === 'B')?.rounds[1]?.status, 'skipped')
            assert.equal(rec?.summaryText?.includes('MEMBER_A_REAL_OPINION'), true, '已完成成员 A 的真实观点仍须保留在纪要中')
            assert.equal(emitted.length, 1, '触顶必须发射 1 条 kind:monitor 事件')
            const mData = sharedTypesMod.extractMonitorEventData(emitted[0].ev)
            assert.ok(mData && mData.monitorKind === 'child-task' && mData.exit === 'capped' && mData.reasonCode === 'total-cap' && mData.targetOutcome === 'running')
            assert.equal(mgr.isIdle(), true)
            mgr.dispose('shutdown')
          }
          // 2c) 第 2 轮触顶：绝不取消成员任务、不标 done、迟到 resolve 不覆盖已落盘记录
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-council-r2cap', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const cancelled = []
            const emitted = []
            const r2Resolvers = []
            const cStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'cl-r2cap'))
            const svc = new CouncilMod.InnerCouncilService({
              store: cStore,
              taskStore: store,
              getAgents: () => team,
              listBackends: () => ['mock', 'claude'],
              createCouncilMemberTask: (input) => {
                const t = store.create(input)
                store.update(t.id, { status: 'done', runId: `run_${t.id}`, sessionId: `sess_${t.id}`, result: `R1_${input.council.memberName}`, endedAt: Date.now() })
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: () => new Promise((resolve) => { r2Resolvers.push(resolve) }),
              cancelTask: async (id) => { cancelled.push(id) },
              supportsResume: () => true,
              pollIntervalMs: 1000,
              monitorManager: mgr,
              clock,
              emitMonitorEvent: (tid, ev) => emitted.push({ tid, ev })
            })
            const started = svc.startCouncil({
              parentTaskId: parent.id,
              parentRunId: 'run_council_p1',
              request: { topic: 'r2 cap', rounds: 2, members: [{ name: 'A', prompt: 'pA' }, { name: 'B', prompt: 'pB' }] }
            })
            const awaitP = svc.awaitCouncil(started.council.id, () => true)
            await flushMicrotasks()
            assert.equal(r2Resolvers.length, 2, '第 2 轮应并发向 2 位成员发起续聊')
            clock.advance(4 * 60 * 60 * 1000)
            await flushMicrotasks()
            const rec = await awaitP
            assert.equal(cancelled.length, 0, '第 2 轮触顶绝不得取消成员任务')
            assert.equal(rec?.status, 'failed', '第 2 轮触顶整体绝不得标为 done')
            assert.equal(emitted.length, 1)
            // 迟到 resolve 不得覆写已封口的会议记录
            for (const res of r2Resolvers) res({ ok: true, finalText: 'LATE_R2_SHOULD_NOT_OVERWRITE' })
            await flushMicrotasks()
            assert.equal(cStore.get(started.council.id)?.status, 'failed')
            assert.equal(cStore.get(started.council.id)?.members.some((m) => m.rounds[1]?.response?.includes('LATE_R2')), false)
            assert.equal(mgr.isIdle(), true)
            mgr.dispose('shutdown')
          }
          // 2d) shutdown() 立刻释放等待且不取消成员任务；用户手动 cancelCouncil 时活跃父仍拿到已中止纪要
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-council-life', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const cancelled = []
            const cStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'cl-life'))
            const svc = new CouncilMod.InnerCouncilService({
              store: cStore,
              taskStore: store,
              getAgents: () => team,
              listBackends: () => ['mock', 'claude'],
              createCouncilMemberTask: (input) => {
                const t = store.create(input)
                store.update(t.id, { status: 'running', runId: `run_${t.id}` })
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: async () => ({ ok: true, finalText: '' }),
              cancelTask: async (id) => { cancelled.push(id); store.update(id, { status: 'cancelled', endedAt: Date.now() }) },
              supportsResume: () => true,
              pollIntervalMs: 1000,
              monitorManager: mgr,
              clock
            })
            const c1 = svc.startCouncil({ parentTaskId: parent.id, parentRunId: 'run_council_p1', request: { topic: 'manual cancel', rounds: 1, members: [{ name: 'X', prompt: 'pX' }] } })
            const await1 = svc.awaitCouncil(c1.council.id, () => true)
            await flushMicrotasks()
            await svc.cancelCouncil(c1.council.id)
            await flushMicrotasks()
            const rec1 = await await1
            assert.equal(rec1?.status, 'cancelled', '用户手动 cancelCouncil 时活跃父任务应立即收到 cancelled 会议纪要')
            assert.equal(mgr.isIdle(), true)
            const c2 = svc.startCouncil({ parentTaskId: parent.id, parentRunId: 'run_council_p1', request: { topic: 'shutdown release', rounds: 1, members: [{ name: 'Y', prompt: 'pY' }] } })
            const await2 = svc.awaitCouncil(c2.council.id, () => true)
            await flushMicrotasks()
            const cancelsBeforeShutdown = cancelled.length
            svc.shutdown()
            await flushMicrotasks()
            const rec2 = await await2
            assert.equal(rec2, null, 'shutdown() 必须立即释放 awaitCouncil')
            assert.equal(cancelled.length, cancelsBeforeShutdown, 'shutdown() 不得通过 cancelTask 强杀任务')
            assert.equal(mgr.isIdle(), true)
            mgr.dispose('shutdown')
          }
        } finally {
          if (prevCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
          else process.env.AGENTDECK_BG_WAIT_CAP_MS = prevCap
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }

      // M5-3：办公室/会议会话（AgentSessionRegistry）统一等待出口——撤除 10 分钟硬截止、触顶零取消 + 锁释放 + kind:'monitor'、shadow 零正式事件
      const runM5OfficeUnifiedWait = async (SessionsMod) => {
        const prevCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
        delete process.env.AGENTDECK_BG_WAIT_CAP_MS
        const dir = await mkdtemp(path.join(temp, 'm5-office-'))
        try {
          const store = new TaskStore(dir)
          const service = new TaskService({ store })
          const agents = [{ id: 'cap1', name: 'Cap1', backend: 'claude', role: '队长' }]
          // 3a) 默认省略 waitTimeoutMs：15 分钟不超时，16 分钟完成后正常返回
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-office-a', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            let bootTaskId = ''
            const reg = new SessionsMod.AgentSessionRegistry({
              store,
              taskService: service,
              runner: {
                enqueue: (t) => { bootTaskId = t.id; store.update(t.id, { status: 'running', runId: 'run_off_1' }) },
                followUp: async () => ({ ok: true, finalText: 'ok' })
              },
              getAgents: () => agents,
              waitPollMs: 1000,
              monitorManager: mgr,
              clock
            })
            let settled = false
            let rejectedErr = null
            const p = reg.ensure('cap1', { meetingId: 'mtg_15m' }).then(
              (t) => { settled = true; return t },
              (e) => { settled = true; rejectedErr = e; return null }
            )
            await flushMicrotasks()
            assert.ok(bootTaskId)
            assert.equal(mgr.isIdle(), false)
            clock.advance(15 * 60 * 1000)
            await flushMicrotasks()
            assert.equal(settled, false, `M5-Office-No10m 违例：办公室/会议首回合超过 10 分钟仍必须继续等待，不得被 10 分钟硬截止打断（err=${rejectedErr?.message ?? 'none'}）`)
            store.update(bootTaskId, { status: 'done', sessionId: 'sess_off_1', endedAt: Date.now() })
            clock.advance(1000)
            await flushMicrotasks()
            const task = await p
            assert.equal(rejectedErr, null)
            assert.equal(task?.status, 'done')
            assert.equal(mgr.isIdle(), true)
            mgr.dispose('shutdown')
          }
          // 3b) 触顶（4 小时）：不取消任务、发射 kind:'monitor'、释放锁与监测器
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-office-cap', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const emitted = []
            let bootTaskId = ''
            const reg = new SessionsMod.AgentSessionRegistry({
              store,
              taskService: service,
              runner: {
                enqueue: (t) => { bootTaskId = t.id; store.update(t.id, { status: 'running', runId: 'run_off_cap' }) },
                followUp: async () => ({ ok: true, finalText: 'after-cap-ok' })
              },
              getAgents: () => agents,
              waitPollMs: 1000,
              monitorManager: mgr,
              clock,
              emitMonitorEvent: (tid, ev) => emitted.push({ tid, ev })
            })
            let errMsg = ''
            const p = reg.followUp('cap1', 'hello', { meetingId: 'mtg_cap' }).catch((e) => { errMsg = e instanceof Error ? e.message : String(e) })
            await flushMicrotasks()
            clock.advance(4 * 60 * 60 * 1000)
            await flushMicrotasks()
            await p
            assert.equal(errMsg.includes('总上限') && errMsg.includes('未被取消'), true, `办公室首回合触顶文案应如实告知未取消，实得：${errMsg}`)
            assert.equal(store.get(bootTaskId)?.status, 'running', '办公室触顶绝不得取消仍在运行的会话任务')
            assert.equal(emitted.length, 1, '办公室触顶必须发射 1 条 kind:monitor 事件')
            const mData = sharedTypesMod.extractMonitorEventData(emitted[0].ev)
            assert.ok(mData && mData.monitorKind === 'child-task' && mData.exit === 'capped' && mData.reasonCode === 'total-cap')
            assert.equal(mgr.isIdle(), true, '触顶后 MonitorManager 必须释放')
            // 验证锁已释放：完成后再次 followUp 立即成功
            store.update(bootTaskId, { status: 'done', sessionId: 'sess_off_cap', endedAt: Date.now() })
            const next = await reg.followUp('cap1', 'after', { meetingId: 'mtg_cap' })
            assert.equal(next.ok && next.finalText === 'after-cap-ok', true, '触顶后会话锁必须已释放，后续 followUp 可正常进入')
            mgr.dispose('shutdown')
          }
          // 3c) shadow 模式下触顶绝不发射正式 kind:'monitor' 事件（§9 约束），且 dispose() 立即释放等待
          {
            const clock = clean.createManualMonitorClock()
            const shadowMgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-office-shadow', mode: { default: 'shadow' } })
            const emitted = []
            const reg = new SessionsMod.AgentSessionRegistry({
              store,
              taskService: service,
              runner: {
                enqueue: (t) => { store.update(t.id, { status: 'running', runId: 'run_off_shadow' }) },
                followUp: async () => ({ ok: true, finalText: 'ok' })
              },
              getAgents: () => agents,
              waitPollMs: 1000,
              monitorManager: shadowMgr,
              clock,
              emitMonitorEvent: (tid, ev) => emitted.push({ tid, ev })
            })
            let shadowErr = ''
            const p = reg.ensure('cap1', { meetingId: 'mtg_shadow' }).catch((e) => { shadowErr = e instanceof Error ? e.message : String(e) })
            await flushMicrotasks()
            clock.advance(4 * 60 * 60 * 1000)
            await flushMicrotasks()
            await p
            assert.equal(shadowErr.includes('总上限'), true)
            assert.equal(emitted.length, 0, 'M5-Office-Shadow-Event 违例：shadow 模式下绝不得写入任何正式 kind:monitor 事件')
            // dispose() 立即释放等待
            let dispErr = ''
            const p2 = reg.ensure('cap1', { meetingId: 'mtg_dispose' }).catch((e) => { dispErr = e instanceof Error ? e.message : String(e) })
            await flushMicrotasks()
            reg.dispose()
            await flushMicrotasks()
            await p2
            assert.equal(dispErr.includes('关闭'), true, 'dispose() 必须立即释放等待中的办公室首回合')
            shadowMgr.dispose('shutdown')
          }
        } finally {
          if (prevCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
          else process.env.AGENTDECK_BG_WAIT_CAP_MS = prevCap
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }

      // M5-4：真实 TaskRunner + ConsultService / InnerCouncilService 端到端闭环（触顶释放 suspended 与槽位、kind:'monitor' 落盘且零误杀）
      const runM5RunnerBusinessWaitE2E = async (RunnerCtor, ConsultMod, CouncilMod) => {
        const dir = await mkdtemp(path.join(temp, 'm5-runner-biz-'))
        try {
          const store = new TaskStore(dir)
          const service = new TaskService({ store })
          const team = [
            { id: 'lead', name: 'Lead', backend: 'mock', role: '领队', subordinates: ['worker'], consultants: ['spec'] },
            { id: 'spec', name: 'Spec', backend: 'mock', role: '顾问', sharedWorkspace: true },
            { id: 'worker', name: 'Worker', backend: 'mock', role: '队员' }
          ]
          const leaderReplies = []
          const mockBackend = {
            id: 'mock',
            label: 'Mock',
            supportsResume: true,
            delegationTransport: 'prompt',
            async probe() { return { ok: true, detail: 'ok' } },
            async start({ taskId, events, turn }) {
              const t = store.get(taskId)
              if (t?.consult || t?.council) {
                // 保持咨询/会议子任务一直运行，触发统一等待总上限
                return { sessionId: `s_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
              }
              queueMicrotask(() => {
                const txt = '<consult to="Spec">slow check</consult>'
                events.onEvent({ ts: Date.now(), kind: 'final', text: txt }, turn)
                events.onTurnEnd({ ok: true, response: txt }, turn)
              })
              return {
                sessionId: `s_${taskId}`,
                turnScoped: true,
                async send(content, nextTurn) {
                  leaderReplies.push(content)
                  queueMicrotask(() => {
                    events.onEvent({ ts: Date.now(), kind: 'final', text: 'LEADER_CONTINUED_AFTER_CAPPED_CONSULT' }, nextTurn)
                    events.onTurnEnd({ ok: true, response: 'LEADER_CONTINUED_AFTER_CAPPED_CONSULT' }, nextTurn)
                  })
                },
                async stop() {},
                async close() {}
              }
            }
          }
          const runner = new RunnerCtor(
            store,
            new Map([['mock', mockBackend]]),
            () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, consultMode: 'auto', maxConsultsPerTask: 3, maxCouncilsPerTask: 2 }),
            undefined,
            { send: () => {} }
          )
          runner.attachTeam(() => team)
          runner.attachTaskService(service)
          const cStore = new ConsultMod.ConsultStore(path.join(dir, 'consults'))
          const consultSvc = new ConsultMod.ConsultService({
            store: cStore,
            taskStore: store,
            getAgents: () => team,
            createConsultTask: (input) => service.createTask({ ...input }, 'meeting'),
            enqueueTask: (t) => runner.enqueue(t),
            followUpTask: (id, content, opts) => runner.followUp(id, content, opts),
            cancelTask: (id) => runner.cancel(id),
            supportsResume: () => true,
            pollIntervalMs: 20,
            roundTimeoutMs: 80,
            monitorManager: runner.monitorManager,
            hasPendingRetry: (id) => runner.hasPendingRetry(id),
            emitMonitorEvent: (tid, ev) => { runner.emitHostMonitorEvent(tid, ev) }
          })
          runner.attachConsultService(consultSvc)
          const lead = service.createTask({ title: 'm5-e2e-consult-cap', prompt: 'start', workdir: '', backend: 'mock', agentId: 'lead' })
          runner.enqueue(lead)
          await waitUntil('m5 runner lead done after capped consult', () => store.get(lead.id)?.status === 'done')
          const finLead = store.get(lead.id)
          assert.equal(finLead?.result, 'LEADER_CONTINUED_AFTER_CAPPED_CONSULT')
          assert.equal(finLead?.suspended, undefined, 'I13 违例：咨询触顶退出后必须清除父任务 suspended 挂起态')
          assert.equal(leaderReplies[0]?.includes('未被取消'), true)
          const consultChild = store.list().find((t) => t.parentTaskId === lead.id && t.consult)
          assert.equal(consultChild?.status, 'running', 'I07 违例：真实 Runner E2E 下咨询触顶绝不得取消子任务')
          const leadEvents = store.readEvents(lead.id, 0, Number.MAX_SAFE_INTEGER)
          const monEv = leadEvents.find((e) => e.kind === 'monitor' && e.data?.exit === 'capped')
          assert.ok(monEv && sharedTypesMod.extractMonitorEventData(monEv)?.monitorKind === 'child-task', '真实 Runner E2E 咨询触顶必须落盘 kind:monitor 事件')
          // 验证 CouncilService 接入同一宿主 MonitorManager + emitHostMonitorEvent 也正常走完
          const clStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'councils'))
          const councilSvc = new CouncilMod.InnerCouncilService({
            store: clStore,
            taskStore: store,
            getAgents: () => team,
            listBackends: () => ['mock'],
            createCouncilMemberTask: (input) => service.createTask({ ...input }, 'meeting'),
            enqueueTask: (t) => runner.enqueue(t),
            followUpTask: (id, content, opts) => runner.followUp(id, content, opts),
            cancelTask: (id) => runner.cancel(id),
            supportsResume: () => true,
            pollIntervalMs: 20,
            roundTimeoutMs: 80,
            monitorManager: runner.monitorManager,
            hasPendingRetry: (id) => runner.hasPendingRetry(id),
            emitMonitorEvent: (tid, ev) => { runner.emitHostMonitorEvent(tid, ev) }
          })
          const clStart = councilSvc.startCouncil({ parentTaskId: lead.id, request: { topic: 'e2e cap', rounds: 1, members: [{ name: 'Red', prompt: 'audit' }] } })
          assert.equal(clStart.ok, true)
          const clFin = await councilSvc.awaitCouncil(clStart.council.id, () => true)
          assert.equal(clFin?.status, 'failed')
          assert.equal(store.get(clStart.council.members[0].taskId)?.status, 'running', 'I07 违例：真实 Runner E2E 脑内会议触顶绝不得取消参会子单')
          const monEventsAfter = store.readEvents(lead.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor' && e.data?.exit === 'capped')
          assert.equal(monEventsAfter.length, 2, '咨询与脑内会议两次触顶应各落盘一条结构化 kind:monitor 事件')
          consultSvc.shutdown()
          councilSvc.shutdown()
          await runner.shutdown()
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }

      // M5-5：收紧 delegateDeliveredAt 送达确认语义（§11.2 / §17.2，零新增字段）：
      // 恢复清单、发中完结 TOCTOU、发中换代、发送失败、DelegateLedger.acknowledgeDelegateReceipts 与 TaskStore 迁移全链路验证
      const runM5DeliveryTightening = async (RunnerCtor, StoreCtor, LedgerCtor) => {
        const dir = await mkdtemp(path.join(temp, 'm5-delivery-'))
        try {
          const store = new StoreCtor(dir)
          const team = [
            { id: 'lead', name: 'Lead', backend: 'mock', role: '领队', subordinates: ['w1'] },
            { id: 'w1', name: 'Worker', backend: 'mock', role: '队员' }
          ]
          const receivedPrompts = []
          let onLeadSendHook = null
          let failNextTurn = false
          const mockBackend = {
            id: 'mock',
            label: 'Mock',
            supportsResume: true,
            async probe() { return { ok: true, detail: 'ok' } },
            async start({ prompt, events, turn }) {
              receivedPrompts.push(prompt)
              if (onLeadSendHook) { const fn = onLeadSendHook; onLeadSendHook = null; fn() }
              const shouldFail = failNextTurn
              failNextTurn = false
              queueMicrotask(() => {
                if (shouldFail) {
                  events.onTurnEnd({ ok: false, response: '', error: 'send failed' }, turn)
                } else {
                  events.onEvent({ ts: Date.now(), kind: 'final', text: 'ACK_OK' }, turn)
                  events.onTurnEnd({ ok: true, response: 'ACK_OK' }, turn)
                }
              })
              return {
                sessionId: 'sess_lead_m5',
                turnScoped: true,
                async send(content, nextTurn) {
                  receivedPrompts.push(content)
                  if (onLeadSendHook) { const fn = onLeadSendHook; onLeadSendHook = null; fn() }
                  const shouldFail2 = failNextTurn
                  failNextTurn = false
                  queueMicrotask(() => {
                    if (shouldFail2) {
                      events.onTurnEnd({ ok: false, response: '', error: 'send failed' }, nextTurn)
                    } else {
                      events.onEvent({ ts: Date.now(), kind: 'final', text: 'ACK_OK' }, nextTurn)
                      events.onTurnEnd({ ok: true, response: 'ACK_OK' }, nextTurn)
                    }
                  })
                },
                async stop() {},
                async close() {}
              }
            }
          }
          const runner = new RunnerCtor(store, new Map([['mock', mockBackend]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
          runner.attachTeam(() => team)

          const parent = store.create({ title: 'lead-m5', prompt: 'go', workdir: '', backend: 'mock', agentId: 'lead' })
          store.update(parent.id, { status: 'done', runId: 'run_lead_old', sessionId: 'sess_lead_m5', endedAt: Date.now() })
          const mkChild = (title, status, patch = {}) => {
            const c = store.create({ title, prompt: 'p', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_lead_old' })
            store.update(c.id, { status, ...patch })
            return store.get(c.id)
          }
          const cDone = mkChild('done-child', 'done', { runId: 'r_done_1', result: 'DONE_RESULT_1', endedAt: 1001 })
          const cRunning = mkChild('running-child', 'running', { runId: 'r_running_1' })
          const cQueued = mkChild('queued-child', 'queued')
          const cMidTurn = mkChild('midturn-child', 'running', { runId: 'r_mid_1' })
          const cSwapped = mkChild('swapped-child', 'done', { runId: 'r_swap_v1', result: 'SWAP_V1_RESULT', endedAt: 1002 })

          // 5a) 发送失败绝不盖送达戳
          failNextTurn = true
          const failedFu = await runner.followUp(parent.id, 'first-fail')
          assert.equal(failedFu.ok, false)
          assert.equal(store.get(cDone.id)?.delegateDeliveredAt, undefined, '发送失败时绝不得盖 delegateDeliveredAt')

          // 5b) 成功追问：恢复清单含终态与在途单；发中 cMidTurn 变成 done 且 cSwapped 换成 v2
          onLeadSendHook = () => {
            store.update(cMidTurn.id, { status: 'done', result: 'MIDTURN_REAL_RESULT', endedAt: 2001 })
            store.update(cSwapped.id, { status: 'done', runId: 'r_swap_v2', result: 'SWAP_V2_RESULT', endedAt: 2002 })
          }
          const fu1 = await runner.followUp(parent.id, 'recover-round-1')
          assert.equal(fu1.ok, true)
          const p1 = receivedPrompts.at(-1)
          assert.equal(p1.includes('DONE_RESULT_1') && p1.includes(cRunning.id) && p1.includes(cQueued.id), true, '第 1 次恢复对账应包含终态与在途状态行')
          assert.equal(typeof store.get(cDone.id)?.delegateDeliveredAt, 'number', '已送出真实终局结果的 cDone 必须盖送达戳')
          assert.equal(store.get(cRunning.id)?.delegateDeliveredAt, undefined, 'M5-Delivery-Recovery-InFlight 违例：仍在 running 的子单绝不得被恢复对账误盖 delegateDeliveredAt')
          assert.equal(store.get(cQueued.id)?.delegateDeliveredAt, undefined, 'M5-Delivery-Recovery-InFlight 违例：仍在 queued 的子单绝不得被恢复对账误盖 delegateDeliveredAt')
          assert.equal(store.get(cMidTurn.id)?.delegateDeliveredAt, undefined, 'M5-Delivery-Recovery-MidTurn 违例：组装对账时仍在 running、发中才完结的子单绝不得被旧状态行误盖送达戳')
          assert.equal(store.get(cSwapped.id)?.delegateDeliveredAt, undefined, 'M5-Delivery-Recovery-MidTurn 违例：发送期间已换代成 r_swap_v2 的子单绝不得被 v1 对账误盖送达戳')

          // 5c) cRunning 迟到完成后再次追问：cRunning / cMidTurn / cSwapped(v2) 的真实终局结果都必须顺利补送并盖戳，cDone 不重复送
          store.update(cRunning.id, { status: 'done', result: 'LATE_RUNNING_DONE_RESULT', endedAt: 3001 })
          const fu2 = await runner.followUp(parent.id, 'recover-round-2')
          assert.equal(fu2.ok, true)
          const p2 = receivedPrompts.at(-1)
          assert.equal(p2.includes('LATE_RUNNING_DONE_RESULT'), true, '原在途子单完结后必须能经后续对账补送真实结果')
          assert.equal(p2.includes('MIDTURN_REAL_RESULT'), true, '发中完结子单的真实终局结果必须能补送')
          assert.equal(p2.includes('SWAP_V2_RESULT'), true, '换代后的 v2 真实终局结果必须能补送')
          assert.equal(p2.includes('DONE_RESULT_1'), false, '已确认送达的 cDone 不得重复回灌')
          assert.equal(typeof store.get(cRunning.id)?.delegateDeliveredAt, 'number')
          assert.equal(typeof store.get(cMidTurn.id)?.delegateDeliveredAt, 'number')
          assert.equal(typeof store.get(cSwapped.id)?.delegateDeliveredAt, 'number')
          assert.equal(store.get(cQueued.id)?.delegateDeliveredAt, undefined, '仍处于 queued 的子单仍不得被盖送达戳')

          // 5d) DelegateLedger.acknowledgeDelegateReceipts 直接调用硬约束验证（绝不盲信调用方名单）
          {
            const retryingIds = new Set()
            const ledger = new LedgerCtor({
              taskOf: (id) => store.get(id),
              updateIf: (id, expected, patch) => store.updateIf(id, expected, patch),
              claimOf: (id) => (id === parent.id ? { taskId: parent.id, runId: 'run_ledger_1', owner: { pid: 1, instance: 'i', token: 't', startedAt: 1 } } : undefined),
              note: () => {},
              cancelTask: () => {},
              pushTask: () => {},
              spawnDelegateChild: async () => null,
              listChildTasks: (pid) => store.list().filter((t) => t.parentTaskId === pid),
              hasPendingRetry: (id) => retryingIds.has(id)
            })
            const mkL = (title, status, extra = {}) => {
              const t = store.create({ title, prompt: 'p', workdir: '', backend: 'mock', parentTaskId: parent.id, delegateSourceRunId: 'run_ledger_1' })
              store.update(t.id, { status, ...extra })
              return store.get(t.id)
            }
            const lRun = mkL('l-run', 'running', { runId: 'lr_1' })
            const lQ = mkL('l-q', 'queued')
            const lRetry = mkL('l-retry', 'failed', { runId: 'lr_2', error: '429' })
            retryingIds.add(lRetry.id)
            const lWrongRun = store.create({ title: 'l-wrong', prompt: 'p', workdir: '', backend: 'mock', parentTaskId: parent.id, delegateSourceRunId: 'other_run' })
            store.update(lWrongRun.id, { status: 'done', runId: 'lr_3' })
            const lDone = mkL('l-done', 'done', { runId: 'lr_4', endedAt: 4001 })
            const lSwap = mkL('l-swap', 'done', { runId: 'lr_5_new', endedAt: 4002 })

            ledger.acknowledgeDelegateReceipts(parent.id, 'run_ledger_1', [lRun.id, lQ.id, lRetry.id, lWrongRun.id, lDone.id])
            assert.equal(store.get(lRun.id)?.delegateDeliveredAt, undefined, 'M5-Delivery-Ledger-InFlight 违例：DelegateLedger 严禁给 running 子单盖 delegateDeliveredAt')
            assert.equal(store.get(lQ.id)?.delegateDeliveredAt, undefined, 'M5-Delivery-Ledger-InFlight 违例：DelegateLedger 严禁给 queued 子单盖 delegateDeliveredAt')
            assert.equal(store.get(lRetry.id)?.delegateDeliveredAt, undefined, 'M5-Delivery-Ledger-InFlight 违例：DelegateLedger 严禁给挂自动重试退避的 failed 子单盖 delegateDeliveredAt')
            assert.equal(store.get(lWrongRun.id)?.delegateDeliveredAt, undefined, 'delegateSourceRunId 不匹配不得盖戳')
            assert.equal(typeof store.get(lDone.id)?.delegateDeliveredAt, 'number', '已终局且归属匹配的 lDone 必须成功盖戳')

            // 显式 expectedByChild 版本不匹配或非终态期望必须拒签
            const badExpected = new Map([
              [lSwap.id, { status: 'done', runId: 'lr_5_old', endedAt: 4000 }],
              [lRun.id, { status: 'running', runId: 'lr_1' }]
            ])
            ledger.acknowledgeDelegateReceipts(parent.id, 'run_ledger_1', [lSwap.id, lRun.id], badExpected)
            assert.equal(store.get(lSwap.id)?.delegateDeliveredAt, undefined, 'expectedByChild 的 runId 不匹配必须拒签')
            const goodExpected = new Map([[lSwap.id, { status: 'done', runId: 'lr_5_new', endedAt: 4002 }]])
            ledger.acknowledgeDelegateReceipts(parent.id, 'run_ledger_1', [lSwap.id], goodExpected)
            assert.equal(typeof store.get(lSwap.id)?.delegateDeliveredAt, 'number', '匹配终态版本期望时必须成功盖戳')
          }

          // 5e) TaskStore.migrateTaskRecord 清洗在途态残留的非法 delegateDeliveredAt
          {
            const migDir = await mkdtemp(path.join(temp, 'm5-store-mig-'))
            try {
              const tasksDir = path.join(migDir, 'tasks')
              const fsSync = await import('node:fs')
              fsSync.mkdirSync(tasksDir, { recursive: true })
              fsSync.writeFileSync(path.join(tasksDir, 'tasks.json'), JSON.stringify({
                schemaVersion: 1,
                tasks: [
                  { id: 't_q_bad', title: 'q', prompt: 'p', workdir: '', backend: 'mock', status: 'queued', createdAt: 1, eventCount: 0, delegateDeliveredAt: 12345 },
                  { id: 't_r_bad', title: 'r', prompt: 'p', workdir: '', backend: 'mock', status: 'running', createdAt: 2, eventCount: 0, delegateDeliveredAt: 23456 },
                  { id: 't_d_ok', title: 'd', prompt: 'p', workdir: '', backend: 'mock', status: 'done', createdAt: 3, eventCount: 0, delegateDeliveredAt: 34567 }
                ]
              }))
              const migStore = new StoreCtor(migDir)
              assert.equal(migStore.get('t_q_bad')?.delegateDeliveredAt, undefined, 'M5-Delivery-Store-Migrate 违例：queued 任务残留的非法 delegateDeliveredAt 必须在加载迁移时剥除')
              assert.equal(migStore.get('t_r_bad')?.delegateDeliveredAt, undefined, 'M5-Delivery-Store-Migrate 违例：running 任务残留的非法 delegateDeliveredAt 必须在加载迁移时剥除')
              assert.equal(migStore.get('t_d_ok')?.delegateDeliveredAt, 34567, '终态 done 任务的合法 delegateDeliveredAt 必须完整保留')
            } finally {
              await rm(migDir, { recursive: true, force: true }).catch(() => {})
            }
          }

          await runner.shutdown()
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }

      // M5-6：红队闭环（ccl_mxq5k1j5_d74f62 全部 High + Medium 发现端到端回归）
      const runM5RedteamClosure = async ({
        RunnerCtor = TaskRunner,
        DelegateMod = delegateMod,
        ConsultMod = consultMod,
        CouncilMod = councilMod,
        SessionsMod = sessionsMod,
        ChildWaitMod = childWaitMod
      } = {}) => {
        const dir = await mkdtemp(path.join(temp, 'm5-rt-'))
        try {
          // RT-H1a：恢复正文严格按状态取值——子单 v1 曾成功保留旧 result，追问 v2 失败/取消或在途绝不得把旧答案当本代交付
          {
            const store = new TaskStore(path.join(dir, 'h1a'))
            const team = [
              { id: 'lead', name: 'Lead', backend: 'mock', role: '领队', subordinates: ['w1'] },
              { id: 'w1', name: 'Worker', backend: 'mock', role: '队员' }
            ]
            const sentPrompts = []
            const mockBackend = {
              id: 'mock', label: 'Mock', supportsResume: true,
              async probe() { return { ok: true, detail: 'ok' } },
              async start({ prompt, events, turn }) {
                sentPrompts.push(prompt)
                queueMicrotask(() => {
                  events.onEvent({ ts: Date.now(), kind: 'final', text: 'OK' }, turn)
                  events.onTurnEnd({ ok: true, response: 'OK' }, turn)
                })
                return {
                  sessionId: 'sess_h1a', turnScoped: true,
                  async send(content, nextTurn) {
                    sentPrompts.push(content)
                    queueMicrotask(() => {
                      events.onEvent({ ts: Date.now(), kind: 'final', text: 'OK' }, nextTurn)
                      events.onTurnEnd({ ok: true, response: 'OK' }, nextTurn)
                    })
                  },
                  async stop() {}, async close() {}
                }
              }
            }
            const runner = new RunnerCtor(store, new Map([['mock', mockBackend]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
            runner.attachTeam(() => team)
            const parent = store.create({ title: 'h1a-lead', prompt: 'p', workdir: '', backend: 'mock', agentId: 'lead' })
            store.update(parent.id, { status: 'done', runId: 'run_h1a_p', sessionId: 'sess_h1a', endedAt: 100 })
            const cFail = store.create({ title: 'c-fail-after-v1', prompt: 'p', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_h1a_p' })
            store.update(cFail.id, { status: 'failed', runId: 'r_v2_fail', result: 'STALE_V1_SUCCESS_RESULT', error: 'V2_REAL_FAILURE_REASON', endedAt: 200 })
            const cCancel = store.create({ title: 'c-cancel-after-v1', prompt: 'p', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_h1a_p' })
            store.update(cCancel.id, { status: 'cancelled', runId: 'r_v2_cancel', result: 'STALE_V1_CANCEL_RESULT', error: 'V2_USER_STOPPED', endedAt: 201 })
            const cRun = store.create({ title: 'c-running-after-v1', prompt: 'p', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_h1a_p' })
            store.update(cRun.id, { status: 'running', runId: 'r_v2_run', result: 'STALE_V1_RUNNING_RESULT' })
            const fu = await runner.followUp(parent.id, 'check-recovery')
            assert.equal(fu.ok, true)
            const prompt = sentPrompts.at(-1) ?? ''
            assert.equal(prompt.includes('STALE_V1_SUCCESS_RESULT'), false, 'M5-RT-H1a-OldResult 违例：追问失败的子单恢复对账绝不得复用上一代成功 result')
            assert.equal(prompt.includes('STALE_V1_CANCEL_RESULT'), false, 'M5-RT-H1a-OldResult 违例：追问取消的子单恢复对账绝不得复用上一代成功 result')
            assert.equal(prompt.includes('STALE_V1_RUNNING_RESULT'), false, 'M5-RT-H1a-OldResult 违例：在途重跑中的子单恢复对账绝不得复用上一代成功 result')
            assert.equal(prompt.includes('V2_REAL_FAILURE_REASON'), true, 'M5-RT-H1a-OldResult 违例：追问失败的子单必须如实上报本次失败原因')
            assert.equal(typeof store.get(cFail.id)?.delegateDeliveredAt, 'number')
            assert.equal(typeof store.get(cCancel.id)?.delegateDeliveredAt, 'number')
            assert.equal(store.get(cRun.id)?.delegateDeliveredAt, undefined)
            await runner.shutdown()
          }

          // RT-H1b：委派循环总结/全文跨代污染——子单 A 产出 v1 总结后、等待 B 总结期间被重跑至 v2，绝不得发 v1 摘要或给 v2 盖送达戳
          {
            const store = new TaskStore(path.join(dir, 'h1b'))
            const parent = store.create({ title: 'h1b-lead', prompt: 'p', workdir: '', backend: 'mock', agentId: 'lead' })
            store.update(parent.id, { status: 'running', runId: 'run_h1b_p' })
            const longA1 = 'A_V1_LONG_BODY_'.repeat(220)
            const longB1 = 'B_V1_LONG_BODY_'.repeat(220)
            const childA = store.create({ title: 'child-A', prompt: 'do A', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_h1b_p' })
            const childB = store.create({ title: 'child-B', prompt: 'do B', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_h1b_p' })
            store.update(childA.id, { status: 'done', runId: 'r_a_v1', result: longA1, endedAt: 1000 })
            store.update(childB.id, { status: 'done', runId: 'r_b_v1', result: longB1, endedAt: 1001 })
            const ledger = new ledgerMod.DelegateLedger({
              taskOf: (id) => store.get(id),
              updateIf: (id, expected, patch) => store.updateIf(id, expected, patch),
              claimOf: (id) => (id === parent.id ? { taskId: parent.id, runId: 'run_h1b_p', owner: { pid: 1, instance: 'i', token: 't', startedAt: 1 } } : undefined),
              note: () => {},
              cancelTask: () => {},
              pushTask: () => {},
              spawnDelegateChild: async () => null,
              listChildTasks: (pid) => store.list().filter((t) => t.parentTaskId === pid)
            })
            const sentFeedbacks = []
            let capturedMcpReports = []
            const initialResponse = '<delegate to="W1" summary="true">do A</delegate>\n<delegate to="W1" summary="true">do B</delegate>'
            let earlyTaken = false
            const fakeRunner = {
              async takeEarlySpawns() {
                if (earlyTaken) return { entries: [], seenKeys: new Set(['W1\ndo A', 'W1\ndo B']) }
                earlyTaken = true
                return {
                  entries: [
                    { childId: childA.id, call: { to: 'W1', prompt: 'do A', summary: true } },
                    { childId: childB.id, call: { to: 'W1', prompt: 'do B', summary: true } }
                  ],
                  seenKeys: new Set(['W1\ndo A', 'W1\ndo B'])
                }
              },
              async spawnDelegateChild() { return null },
              recordDelegateRejection() {},
              peekDelegateRejections() { return [] },
              acknowledgeDelegateRejections() {},
              acknowledgeDelegateReceipts(tid, rid, ids, expectedByChild) {
                ledger.acknowledgeDelegateReceipts(tid, rid, ids, expectedByChild)
              },
              async sendTurn(_tid, _sess, prompt) {
                const resolved = typeof prompt === 'function' ? prompt() : prompt
                sentFeedbacks.push(resolved ?? '')
                return { ok: true, response: 'ALL_DONE' }
              }
            }
            const res = await DelegateMod.runDelegationLoop(
              parent.id,
              { sessionId: 's_p', send: async () => {}, stop: async () => {}, close: async () => {} },
              { ok: true, response: initialResponse },
              { status: 'running', runId: 'run_h1b_p' },
              {
                store,
                runner: fakeRunner,
                getTeam: () => [
                  { id: 'lead', name: 'Lead', backend: 'mock', role: '领队', subordinates: ['w1'] },
                  { id: 'w1', name: 'W1', backend: 'mock', role: '队员' }
                ],
                opts: () => ({ mode: 'yolo', notify: false, maxParallel: 4, maxRounds: 2, maxTotalRounds: 4, maxDepth: 2 }),
                pushTask: () => {},
                pushEvent: () => {},
                setMcpActiveReports: (reports) => { capturedMcpReports = reports },
                sendChildSummaryTurn: async (cid) => {
                  if (cid === childA.id) return { ok: true, response: 'STALE_V1_SUMMARY_FOR_A' }
                  // 在 B 做总结期间，A 被重跑并完成了 v2！
                  store.update(childA.id, { status: 'done', runId: 'r_a_v2', result: 'FRESH_V2_ANSWER_FOR_A', endedAt: 2000, delegateDeliveredAt: undefined })
                  return { ok: true, response: 'VALID_V1_SUMMARY_FOR_B' }
                }
              }
            )
            assert.equal(res.finalText, 'ALL_DONE')
            const fb = sentFeedbacks[0] ?? ''
            assert.equal(fb.includes('STALE_V1_SUMMARY_FOR_A'), false, 'M5-RT-H1b-StaleSummary 违例：子单 A 换代至 v2 后绝不得在回灌正文里发送 v1 摘要')
            assert.equal(fb.includes('VALID_V1_SUMMARY_FOR_B'), true, '未换代的子单 B 摘要应正常回灌')
            const mcpA = capturedMcpReports.find((r) => r.childId === childA.id)
            assert.equal(mcpA?.reviewable, false, 'M5-RT-H1b-StaleSummary 违例：跨代子单 A 在 MCP 报告中不得可审')
            assert.equal(mcpA?.fullText?.includes('A_V1_LONG_BODY_'), false, 'M5-RT-H1b-StaleSummary 违例：跨代子单 A 的 MCP 全文绝不得残留 v1 正文')
            assert.equal(store.get(childA.id)?.delegateDeliveredAt, undefined, 'M5-RT-H1b-StaleSummary 违例：绝不得把 v1 摘要/报告盖戳到 A 的 v2 运行上')
            assert.equal(typeof store.get(childB.id)?.delegateDeliveredAt, 'number', '未换代的子单 B 必须正常盖送达戳')
          }

          // RT-H2：脑内会议单一终结者（慢取消不覆写纪要、删除不复活、取消覆盖退避成员、R2 异常不假 done、R1 抛错收口、并发 awaitCouncil 无冲突、外层触顶反馈）
          {
            const store = new TaskStore(path.join(dir, 'h2-tasks'))
            const parent = store.create({ title: 'h2-parent', prompt: 'p', workdir: '', backend: 'claude', agentId: 'lead' })
            store.update(parent.id, { status: 'running', runId: 'run_h2_p' })
            const team = [{ id: 'lead', name: 'Lead', backend: 'claude', role: '领队' }]

            // H2a) 慢取消绝不覆写 orchestrate 已保留的 A 观点纪要，且覆盖挂自动重试退避的成员
            {
              const cStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'h2-slowcancel'))
              const retryingIds = new Set()
              const cancelledTaskIds = []
              let releaseSlowCancel = null
              const slowCancelGate = new Promise((r) => { releaseSlowCancel = r })
              const created = []
              const svc = new CouncilMod.InnerCouncilService({
                store: cStore,
                taskStore: store,
                getAgents: () => team,
                listBackends: () => ['claude'],
                createCouncilMemberTask: (input) => {
                  const t = store.create(input)
                  created.push(t)
                  if (created.length === 1) {
                    store.update(t.id, { status: 'done', runId: 'r_a', result: 'A_PRESERVED_FINDING', endedAt: Date.now() })
                  } else if (created.length === 2) {
                    store.update(t.id, { status: 'running', runId: 'r_b' })
                  } else {
                    store.update(t.id, { status: 'failed', runId: 'r_c', error: '429' })
                    retryingIds.add(t.id)
                  }
                  return store.get(t.id)
                },
                enqueueTask: () => {},
                followUpTask: async () => ({ ok: true, finalText: '' }),
                cancelTask: async (id) => {
                  cancelledTaskIds.push(id)
                  if (id === created[1].id) await slowCancelGate
                  retryingIds.delete(id)
                  store.update(id, { status: 'cancelled', endedAt: Date.now() })
                },
                supportsResume: () => true,
                pollIntervalMs: 10,
                hasPendingRetry: (id) => retryingIds.has(id)
              })
              const started = svc.startCouncil({
                parentTaskId: parent.id,
                parentRunId: 'run_h2_p',
                request: { topic: 'slow cancel', rounds: 1, members: [{ name: 'A', prompt: 'pA' }, { name: 'B', prompt: 'pB' }, { name: 'C', prompt: 'pC' }] }
              })
              assert.equal(started.ok, true)
              // 并发两个 awaitCouncil 不得撞 owner
              const await1 = svc.awaitCouncil(started.council.id, () => true)
              const await2 = svc.awaitCouncil(started.council.id, () => true)
              await new Promise((r) => setTimeout(r, 25))
              const cancelP = svc.cancelCouncil(started.council.id)
              const [r1, r2] = await Promise.all([await1, await2])
              assert.equal(r1?.status, 'cancelled')
              assert.equal(r2?.status, 'cancelled')
              assert.equal(r1?.summaryText?.includes('A_PRESERVED_FINDING'), true, '编排收口应保留 A 已产出观点')
              // 现在放行 B 的慢取消，验证 cancelCouncil 绝不用旧快照覆写 A 的观点与纪要
              releaseSlowCancel()
              await cancelP
              const stored = cStore.get(started.council.id)
              assert.equal(stored?.members[0]?.status, 'done', 'M5-RT-H2-SlowCancelOverwrite 违例：慢取消返回后绝不得把已完成的 A 覆写为 cancelled')
              assert.equal(stored?.summaryText?.includes('A_PRESERVED_FINDING'), true, 'M5-RT-H2-SlowCancelOverwrite 违例：慢取消返回后绝不得抹掉已落盘纪要')
              assert.equal(cancelledTaskIds.includes(created[2].id), true, 'M5-RT-H2-CancelRetryMember 违例：cancelCouncil 必须同时取消处于自动重试退避期的 failed 成员')
              svc.shutdown()
            }

            // H2b) 删除运行中会议后，编排收尾绝不得把记录复活写回 store
            {
              const cStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'h2-delete'))
              const created = []
              const svc = new CouncilMod.InnerCouncilService({
                store: cStore,
                taskStore: store,
                getAgents: () => team,
                listBackends: () => ['claude'],
                createCouncilMemberTask: (input) => {
                  const t = store.create(input)
                  created.push(t)
                  store.update(t.id, { status: 'running', runId: 'r_del' })
                  return store.get(t.id)
                },
                enqueueTask: () => {},
                followUpTask: async () => ({ ok: true, finalText: '' }),
                cancelTask: async () => {},
                supportsResume: () => true,
                pollIntervalMs: 10
              })
              const started = svc.startCouncil({
                parentTaskId: parent.id,
                parentRunId: 'run_h2_p',
                request: { topic: 'del check', rounds: 1, members: [{ name: 'D1', prompt: 'p' }] }
              })
              await flushMicrotasks()
              const removed = svc.deleteForTasks([parent.id])
              assert.equal(removed.includes(started.council.id), true)
              store.update(created[0].id, { status: 'done', result: 'LATE_DONE', endedAt: Date.now() })
              await new Promise((r) => setTimeout(r, 30))
              assert.equal(cStore.get(started.council.id), undefined, 'M5-RT-H2-DeleteResurrect 违例：已删除的会议记录绝不得被编排迟到写入复活')
              svc.shutdown()
            }

            // H2c) R2 某成员更新回调抛错致 Promise.all 拒绝时，整体绝不得标为 done、B 不得残留 running、且零取消
            {
              const cStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'h2-r2reject'))
              const cancelled = []
              let resolveB = null
              let throwOnAUpdate = true
              const svc = new CouncilMod.InnerCouncilService({
                store: cStore,
                taskStore: store,
                getAgents: () => team,
                listBackends: () => ['claude'],
                createCouncilMemberTask: (input) => {
                  const t = store.create(input)
                  store.update(t.id, { status: 'done', runId: `r_${t.id}`, sessionId: `s_${t.id}`, result: `R1_${input.council.memberName}`, endedAt: Date.now() })
                  return store.get(t.id)
                },
                enqueueTask: () => {},
                followUpTask: (taskId) => {
                  const t = store.get(taskId)
                  if (t?.council?.memberName === 'A') return Promise.resolve({ ok: true, finalText: 'R2_A_OK' })
                  return new Promise((r) => { resolveB = r })
                },
                cancelTask: async (id) => { cancelled.push(id) },
                supportsResume: () => true,
                onUpdated: (rec) => {
                  if (throwOnAUpdate && rec.currentRound === 2 && rec.members[0]?.rounds[1]?.status === 'done') {
                    throwOnAUpdate = false
                    throw new Error('injected onUpdated boom')
                  }
                },
                pollIntervalMs: 10
              })
              const started = svc.startCouncil({
                parentTaskId: parent.id,
                parentRunId: 'run_h2_p',
                request: { topic: 'r2 reject', rounds: 2, members: [{ name: 'A', prompt: 'pA' }, { name: 'B', prompt: 'pB' }] }
              })
              const rec = await svc.awaitCouncil(started.council.id, () => true)
              assert.equal(cancelled.length, 0, 'R2 异常不得取消仍在运行的成员任务')
              assert.equal(rec?.status, 'failed', 'M5-RT-H2-R2RejectDone 违例：R2 聚合异常时绝不得将整场会议标为 done')
              assert.equal(rec?.members[1]?.rounds[1]?.status, 'failed', 'M5-RT-H2-R2RejectDone 违例：R2 聚合异常后未完成成员 B 不得残留 running')
              resolveB?.({ ok: true, finalText: 'LATE_B' })
              await flushMicrotasks()
              svc.shutdown()
            }

            // H2d) R1 读库/同步抛错时，orchestrate catch 必把记录收口为 failed（绝不滞留 running）
            {
              const cStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'h2-r1throw'))
              let calls = 0
              const svc = new CouncilMod.InnerCouncilService({
                store: cStore,
                taskStore: {
                  get: (id) => {
                    if (id === parent.id) return store.get(id)
                    calls++
                    if (calls >= 2) throw new Error('injected taskStore read boom')
                    return store.get(id)
                  }
                },
                getAgents: () => team,
                listBackends: () => ['claude'],
                createCouncilMemberTask: (input) => {
                  const t = store.create(input)
                  store.update(t.id, { status: 'running', runId: 'r_throw' })
                  return store.get(t.id)
                },
                enqueueTask: () => {},
                followUpTask: async () => ({ ok: true, finalText: '' }),
                cancelTask: async () => {},
                supportsResume: () => true,
                pollIntervalMs: 10
              })
              const started = svc.startCouncil({
                parentTaskId: parent.id,
                parentRunId: 'run_h2_p',
                request: { topic: 'r1 throw', rounds: 1, members: [{ name: 'E1', prompt: 'p' }] }
              })
              const rec = await svc.awaitCouncil(started.council.id, () => true)
              assert.equal(rec?.status, 'failed', 'R1 编排异常必须返回 failed 记录给活跃父任务')
              assert.equal(cStore.get(started.council.id)?.status, 'failed', 'R1 编排异常必须收口库内记录，绝不永久滞留 running')
              svc.shutdown()
            }

            // H2e) 父运行失活/换代（I12）：awaitCouncil 与 orchestrate 仅释放等待，绝不越权取消成员、绝不启动 R2、绝不发 monitor 事件
            {
              const cStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'h2-parent-inactive'))
              const clock = clean.createManualMonitorClock()
              const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-h2e', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
              let parentAlive = true
              const cancelled = []
              const followUps = []
              const emitted = []
              const created = []
              const svc = new CouncilMod.InnerCouncilService({
                store: cStore,
                taskStore: store,
                getAgents: () => team,
                listBackends: () => ['claude'],
                createCouncilMemberTask: (input) => {
                  const t = store.create(input)
                  created.push(t)
                  store.update(t.id, { status: 'running', runId: `r_${t.id}`, sessionId: `s_${t.id}` })
                  return store.get(t.id)
                },
                enqueueTask: () => {},
                followUpTask: async (id) => { followUps.push(id); return { ok: true, finalText: 'R2' } },
                cancelTask: async (id) => { cancelled.push(id) },
                supportsResume: () => true,
                pollIntervalMs: 1000,
                monitorManager: mgr,
                clock,
                emitMonitorEvent: (tid, ev) => emitted.push({ tid, ev })
              })
              const started = svc.startCouncil({
                parentTaskId: parent.id,
                parentRunId: 'run_h2_p',
                isParentActive: () => parentAlive,
                request: { topic: 'parent replaced', rounds: 2, members: [{ name: 'P1', prompt: 'p1' }, { name: 'P2', prompt: 'p2' }] }
              })
              const awaitP = svc.awaitCouncil(started.council.id, () => parentAlive)
              await flushMicrotasks()
              parentAlive = false
              clock.advance(1000)
              await flushMicrotasks()
              const res = await awaitP
              assert.equal(res, null, '父运行失活后 awaitCouncil 应返回 null 释放等待')
              assert.equal(cancelled.length, 0, 'I12 违例：父运行换代/失活绝不得越权取消仍在运行的会议成员')
              assert.equal(followUps.length, 0, 'I12 违例：父运行失效后绝不得继续推进 R2 续聊')
              assert.equal(emitted.length, 0, '父运行失效后绝不得向旧父写 monitor 事件')
              svc.shutdown()
              mgr.dispose('shutdown')
            }
          }

          // RT-H3：非 owner 取消门禁 + 按 parentRunId 精准联动 + 真实单槽（concurrency=1）挂起释放回归
          {
            const store = new TaskStore(path.join(dir, 'h3'))
            const service = new TaskService({ store })
            const team = [
              { id: 'lead', name: 'Lead', backend: 'mock', role: '领队', consultants: ['spec'] },
              { id: 'spec', name: 'Spec', backend: 'mock', role: '顾问', sharedWorkspace: true }
            ]
            const mockBackend = {
              id: 'mock', label: 'Mock', supportsResume: true, delegationTransport: 'prompt',
              async probe() { return { ok: true, detail: 'ok' } },
              async start({ taskId, events, turn }) {
                const t = store.get(taskId)
                queueMicrotask(() => {
                  const text = t?.consult ? 'SPEC_SINGLE_SLOT_ANSWER' : '<consult to="Spec">need advice</consult>'
                  events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
                  events.onTurnEnd({ ok: true, response: text }, turn)
                })
                return {
                  sessionId: `s_${taskId}`, turnScoped: true,
                  async send(_content, nextTurn) {
                    queueMicrotask(() => {
                      events.onEvent({ ts: Date.now(), kind: 'final', text: 'LEAD_SINGLE_SLOT_DONE' }, nextTurn)
                      events.onTurnEnd({ ok: true, response: 'LEAD_SINGLE_SLOT_DONE' }, nextTurn)
                    })
                  },
                  async stop() {}, async close() {}
                }
              }
            }
            // 单并发槽位（concurrency=1, workerConcurrency=1）：父任务挂起咨询必须释放槽位让子任务跑完，否则必然死锁
            const runner = new RunnerCtor(
              store,
              new Map([['mock', mockBackend]]),
              () => ({ concurrency: 1, workerConcurrency: 1, mode: 'yolo', notify: false, consultMode: 'auto', maxConsultsPerTask: 3 }),
              undefined,
              { send: () => {} }
            )
            runner.attachTeam(() => team)
            runner.attachTaskService(service)
            const cStore = new ConsultMod.ConsultStore(path.join(dir, 'h3-consults'))
            const consultSvc = new ConsultMod.ConsultService({
              store: cStore,
              taskStore: store,
              getAgents: () => team,
              createConsultTask: (input) => service.createTask({ ...input }, 'meeting'),
              enqueueTask: (t) => runner.enqueue(t),
              followUpTask: (id, content, opts) => runner.followUp(id, content, opts),
              cancelTask: (id) => runner.cancel(id),
              supportsResume: () => true,
              pollIntervalMs: 10,
              monitorManager: runner.monitorManager,
              hasPendingRetry: (id) => runner.hasPendingRetry(id)
            })
            runner.attachConsultService(consultSvc)
            const lead = service.createTask({ title: 'single-slot-lead', prompt: 'go', workdir: '', backend: 'mock', agentId: 'lead' })
            runner.enqueue(lead)
            await waitUntil('single-slot consult completes', () => store.get(lead.id)?.status === 'done')
            assert.equal(store.get(lead.id)?.result, 'LEAD_SINGLE_SLOT_DONE', '单槽位下咨询等待必须释放槽位并在返回后干净收尾')
            assert.equal(store.get(lead.id)?.suspended, undefined)

            // 非 owner 调用 runner.cancel 绝不得越权联动 cancelForParent
            const foreign = store.create({ title: 'foreign-running', prompt: 'p', workdir: '', backend: 'mock', agentId: 'lead' })
            store.update(foreign.id, {
              status: 'running',
              runId: 'run_foreign_1',
              executionOwner: { pid: 999999, instance: 'other-host', token: 'tok_other', startedAt: Date.now() }
            })
            let foreignConsultCancelled = 0
            let foreignCouncilCancelled = 0
            runner.attachConsultService({
              ...consultSvc,
              cancelForParent: async () => { foreignConsultCancelled++ }
            })
            runner.attachInnerCouncil({
              cancelForParent: async () => { foreignCouncilCancelled++ }
            })
            const cancelRes = await runner.cancel(foreign.id)
            assert.equal(cancelRes.ok, false, '非 owner 取消必须被拒绝')
            assert.equal(foreignConsultCancelled, 0, 'M5-RT-H3-OwnerCancelGate 违例：非 owner 取消绝不得越权联动取消咨询')
            assert.equal(foreignCouncilCancelled, 0, 'M5-RT-H3-OwnerCancelGate 违例：非 owner 取消绝不得越权联动取消脑内会议')
            assert.equal(store.get(foreign.id)?.status, 'running')
            consultSvc.shutdown()
            await runner.shutdown()
          }

          // RT-M1：在途降级 & 触顶同微任务降级零回调泄漏 + waitForChildPromise 透传 targetRunId 零预算不误判 inactive
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-m1-downgrade', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const leakedCallbacks = []
            // 1a) waitForChildTasks 在途从 enforce 切 shadow：退出 inactive 且绝不触发 onMonitorEnd
            const p1 = ChildWaitMod.waitForChildTasks(
              {
                ids: () => ['c_mid'],
                get: () => ({ id: 'c_mid', status: 'running' }),
                isSettled: () => false,
                active: () => true
              },
              {
                pollMs: 1000,
                totalCapMs: 60_000,
                clock,
                onMonitorEnd: (snap) => leakedCallbacks.push(snap),
                monitor: { manager: mgr, identity: { taskId: 'p_mid' }, targetId: 't_mid' }
              }
            )
            await flushMicrotasks()
            mgr.setMode('child-task', 'shadow')
            const exit1 = await p1
            assert.equal(exit1, 'inactive')
            assert.equal(leakedCallbacks.length, 0, 'M5-RT-M1-DowngradeLeak 违例：waitForChildTasks 在途降级为 shadow 时绝不得触发 onMonitorEnd')

            // 1b) waitForChildTasks 触顶已兑现、微任务续体执行前切 shadow：同样绝不触发 onMonitorEnd
            mgr.setMode('child-task', 'enforce')
            const p2 = ChildWaitMod.waitForChildTasks(
              {
                ids: () => ['c_cap_race'],
                get: () => ({ id: 'c_cap_race', status: 'running' }),
                isSettled: () => false,
                active: () => true
              },
              {
                pollMs: 1000,
                totalCapMs: 5_000,
                clock,
                onMonitorEnd: (snap) => leakedCallbacks.push(snap),
                monitor: { manager: mgr, identity: { taskId: 'p_cap_race' }, targetId: 't_cap_race' }
              }
            )
            await flushMicrotasks()
            clock.advance(5_000)
            // 同同步回合（p2 的 await handle.ended 续体尚未跑）立刻降级为 shadow
            mgr.setMode('child-task', 'shadow')
            const exit2 = await p2
            assert.equal(exit2, 'capped')
            assert.equal(leakedCallbacks.length, 0, 'M5-RT-M1-DowngradeLeak 违例：触顶后微任务续体前降级为 shadow 绝不得回调 onMonitorEnd')

            // 1c) waitForChildPromise 绑定 targetRunId 且 totalCapMs=0，已兑现 Promise 必须判 settled 而非 inactive
            mgr.setMode('child-task', 'enforce')
            const p3 = await ChildWaitMod.waitForChildPromise(
              Promise.resolve('RUN_ID_OK'),
              { active: () => true },
              {
                pollMs: 1000,
                totalCapMs: 0,
                clock,
                monitor: { manager: mgr, identity: { taskId: 'p_runid' }, targetId: 't_runid', targetRunId: 'run_target_9' }
              }
            )
            assert.equal(p3.exit, 'settled', 'waitForChildPromise 透传 targetRunId 时零预算已兑现 Promise 必须判 settled')
            assert.equal(p3.value, 'RUN_ID_OK')
            mgr.dispose('shutdown')
          }

          // RT-M2：确认期调用方失活立刻释放 + 续轮触顶子单在途时 canContinue=false + 办公室退避重引导不绕过退避
          {
            const store = new TaskStore(path.join(dir, 'm2-store'))
            const service = new TaskService({ store })
            const parent = store.create({ title: 'm2-parent', prompt: 'p', workdir: '', backend: 'mock', agentId: 'lead' })
            store.update(parent.id, { status: 'running', runId: 'run_m2_p' })
            const team = [
              { id: 'lead', name: 'Lead', backend: 'mock', role: '领队', consultants: ['spec'] },
              { id: 'spec', name: 'Spec', backend: 'mock', role: '顾问', sharedWorkspace: true }
            ]
            // 2a) confirm 模式下调用方失活立刻撤回确认栏，绝不悬挂到 10 分钟兜底
            {
              const clock = clean.createManualMonitorClock()
              const cStore = new ConsultMod.ConsultStore(path.join(dir, 'm2-confirm'))
              let closedBatches = 0
              let spawned = 0
              let callerAlive = true
              const svc = new ConsultMod.ConsultService({
                store: cStore,
                taskStore: store,
                getAgents: () => team,
                createConsultTask: (input) => { spawned++; return store.create(input) },
                enqueueTask: () => {},
                followUpTask: async () => ({ ok: true, finalText: '' }),
                cancelTask: async () => {},
                supportsResume: () => true,
                hasUiClient: () => true,
                onConfirmRequest: () => {},
                onConfirmClosed: () => { closedBatches++ },
                pollIntervalMs: 500,
                confirmFallbackMs: 600_000,
                clock
              })
              let batchSettled = false
              try {
                const bp = svc.executeBatch({
                  sourceTaskId: parent.id,
                  sourceRunId: 'run_m2_p',
                  sourceAgentId: 'lead',
                  isCallerActive: () => callerAlive,
                  calls: [{ to: 'Spec', prompt: 'confirm me' }],
                  consultMode: 'confirm',
                  confirmSeconds: 30
                }).then((r) => { batchSettled = true; return r })
                await flushMicrotasks()
                assert.equal(batchSettled, false)
                callerAlive = false
                clock.advance(500)
                await flushMicrotasks()
                assert.equal(batchSettled, true, 'M5-RT-M2-ConfirmInactive 违例：确认等待期调用方失活必须立刻撤回确认栏并结束等待')
                const res = await bp
                assert.equal(closedBatches, 1)
                assert.equal(spawned, 0, '失活撤回确认后绝不得继续创建咨询子单')
                assert.equal(res[0]?.skipped, true)
              } finally {
                svc.shutdown()
              }
            }

            // 2b) 首轮 done + 续轮触顶子单仍在跑：listActiveForParent 必须返回 canContinue=false，待子单终态后再恢复 true
            {
              const clock = clean.createManualMonitorClock()
              const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-m2-cont', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
              const cStore = new ConsultMod.ConsultStore(path.join(dir, 'm2-cont'))
              let childId = ''
              const svc = new ConsultMod.ConsultService({
                store: cStore,
                taskStore: store,
                getAgents: () => team,
                createConsultTask: (input) => {
                  const t = store.create(input)
                  childId = t.id
                  store.update(t.id, { status: 'done', runId: 'r_c1', sessionId: 'sess_c1', result: 'R1_OK', endedAt: Date.now() })
                  return store.get(t.id)
                },
                enqueueTask: () => {},
                followUpTask: () => {
                  store.update(childId, { status: 'running', runId: 'r_c2' })
                  return new Promise(() => {})
                },
                cancelTask: async () => {},
                supportsResume: () => true,
                pollIntervalMs: 1000,
                roundTimeoutMs: 5000,
                monitorManager: mgr,
                clock
              })
              const r1 = await svc.executeBatch({ sourceTaskId: parent.id, sourceRunId: 'run_m2_p', sourceAgentId: 'lead', calls: [{ to: 'Spec', prompt: 'r1' }], consultMode: 'auto' })
              const cid = r1[0].consultId
              const r2P = svc.executeBatch({ sourceTaskId: parent.id, sourceRunId: 'run_m2_p', sourceAgentId: 'lead', calls: [{ to: 'Spec', consultId: cid, prompt: 'r2' }], consultMode: 'auto' })
              await flushMicrotasks()
              clock.advance(5000)
              await flushMicrotasks()
              const r2 = await r2P
              assert.equal(r2[0]?.text.includes('历史轮次有效观点保留'), true)
              const activeWhileRunning = svc.listActiveForParent(parent.id).find((x) => x.consultId === cid)
              assert.equal(activeWhileRunning?.canContinue, false, '触顶后子单仍在运行时 listActiveForParent 绝不得标 canContinue=true')
              store.update(childId, { status: 'done', result: 'R2_LATE_DONE', endedAt: Date.now() })
              const activeAfterDone = svc.listActiveForParent(parent.id).find((x) => x.consultId === cid)
              assert.equal(activeAfterDone?.canContinue, true, '子单终态后应恢复可续聊')
              svc.shutdown()
              mgr.dispose('shutdown')
            }

            // 2c) AgentSessionRegistry.ensure 面对处于自动重试退避期的无会话 failed 单，绝不得清 runId 绕过退避重入队
            {
              const clock = clean.createManualMonitorClock()
              const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-m2-retry', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
              const agents = [{ id: 'cap_rt', name: 'CapRT', backend: 'claude', role: '队长' }]
              let enqueuedCount = 0
              let retrying = true
              const reg = new SessionsMod.AgentSessionRegistry({
                store,
                taskService: service,
                runner: {
                  enqueue: () => { enqueuedCount++ },
                  followUp: async () => ({ ok: true, finalText: 'ok' })
                },
                getAgents: () => agents,
                waitPollMs: 1000,
                monitorManager: mgr,
                clock,
                hasPendingRetry: () => retrying
              })
              const existing = service.createTask({
                title: 'CapRT·办公室', prompt: 'boot', workdir: '', backend: 'claude', agentId: 'cap_rt',
                trigger: 'meeting', suppressIssue: true, officeAgentId: 'cap_rt',
                dedupeKey: SessionsMod.officeTaskKeyCandidates('cap_rt')[0]
              }, 'meeting')
              store.update(existing.id, { status: 'failed', runId: 'run_retry_backoff', error: '429' })
              const ensP = reg.ensure('cap_rt')
              await flushMicrotasks()
              assert.equal(enqueuedCount, 0, 'M5-RT-M2-OfficeRetryBypass 违例：自动重试退避中的无会话 failed 单绝不得被清 runId 并绕过退避立即重入队')
              assert.equal(store.get(existing.id)?.runId, 'run_retry_backoff', 'M5-RT-M2-OfficeRetryBypass 违例：退避中不得抹掉原 runId')
              retrying = false
              store.update(existing.id, { status: 'done', sessionId: 'sess_retry_ok', endedAt: Date.now() })
              clock.advance(1000)
              await flushMicrotasks()
              const doneTask = await ensP
              assert.equal(doneTask.status, 'done')
              assert.equal(doneTask.sessionId, 'sess_retry_ok')
              mgr.dispose('shutdown')
            }
          }
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }

      // M5-7：红队二审闭环（ccl_mxq7hlq7_957839 全部 High + Medium 发现端到端回归）
      const runM5RedteamR2Closure = async ({
        DelegateMod = delegateMod,
        McpServerMod = mcpServerMod,
        ConsultMod = consultMod,
        CouncilMod = councilMod,
        SessionsMod = sessionsMod
      } = {}) => {
        const dir = await mkdtemp(path.join(temp, 'm5-rt2-'))
        try {
          const team = [
            { id: 'lead', name: 'Lead', backend: 'mock', role: '领队', subordinates: ['w1'], consultants: ['spec'] },
            { id: 'w1', name: 'W1', backend: 'mock', role: '队员' },
            { id: 'spec', name: 'Spec', backend: 'mock', role: '顾问', sharedWorkspace: true }
          ]
          // R2-H1b-1：普通轮发前换代（模拟归池/startIsolatedTurn 异步清理建连期间子单换代）——同步替换正文与 MCP 全文，禁止旧正文发出与旧审核落新单
          {
            const store = new TaskStore(path.join(dir, 'r2-presend'))
            const parent = store.create({ title: 'r2-lead', prompt: 'p', workdir: '', backend: 'mock', agentId: 'lead' })
            store.update(parent.id, { status: 'running', runId: 'run_r2_p' })
            const childA = store.create({ title: 'A-presend', prompt: 'do A', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_r2_p' })
            const childB = store.create({ title: 'B-midsend', prompt: 'do B', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_r2_p' })
            store.update(childA.id, { status: 'done', runId: 'r_a_v1', result: 'V1_PRESEND_BODY_SHOULD_VANISH', endedAt: 1001 })
            store.update(childB.id, { status: 'done', runId: 'r_b_v1', result: 'V1_MIDSEND_BODY_VALID_AT_SEND', endedAt: 1002 })
            const ledger = new ledgerMod.DelegateLedger({
              taskOf: (id) => store.get(id),
              updateIf: (id, expected, patch) => store.updateIf(id, expected, patch),
              claimOf: (id) => (id === parent.id ? { taskId: parent.id, runId: 'run_r2_p', owner: { pid: 1, instance: 'i', token: 't', startedAt: 1 } } : undefined),
              note: () => {}, cancelTask: () => {}, pushTask: () => {},
              spawnDelegateChild: async () => null,
              listChildTasks: (pid) => store.list().filter((t) => t.parentTaskId === pid)
            })
            let taken = false
            let sentPrompt = ''
            let latestMcpReports = []
            const appliedReviews = []
            const mergedChildren = []
            const fakeRunner = {
              async takeEarlySpawns() {
                if (taken) return { entries: [], seenKeys: new Set(['W1\ndo A', 'W1\ndo B']) }
                taken = true
                return {
                  entries: [
                    { childId: childA.id, call: { to: 'W1', prompt: 'do A' } },
                    { childId: childB.id, call: { to: 'W1', prompt: 'do B' } }
                  ],
                  seenKeys: new Set(['W1\ndo A', 'W1\ndo B'])
                }
              },
              async spawnDelegateChild() { return null },
              recordDelegateRejection() {},
              peekDelegateRejections() { return [] },
              acknowledgeDelegateRejections() {},
              acknowledgeDelegateReceipts(tid, rid, ids, expectedByChild) {
                ledger.acknowledgeDelegateReceipts(tid, rid, ids, expectedByChild)
              },
              async sendTurn(_tid, _sess, prompt) {
                // 模拟 startIsolatedTurn 异步停旧连/建 MCP 期间 A 换代成 v2（发生在调用 prompt() 之前）
                store.update(childA.id, { status: 'done', runId: 'r_a_v2', result: 'V2_FRESH_A', endedAt: 2001, delegateDeliveredAt: undefined })
                sentPrompt = typeof prompt === 'function' ? (prompt() ?? '') : prompt
                // 模拟发包之后、领队回合执行期间 B 换代成 v2（发中换代）
                store.update(childB.id, { status: 'done', runId: 'r_b_v2', result: 'V2_FRESH_B', endedAt: 2002, delegateDeliveredAt: undefined })
                return { ok: true, response: '<review of="#1" verdict="pass" note="ok"/><review of="#2" verdict="pass" note="ok"/>\nDONE' }
              }
            }
            await DelegateMod.runDelegationLoop(
              parent.id,
              { sessionId: 's_r2', send: async () => {}, stop: async () => {}, close: async () => {} },
              { ok: true, response: '<delegate to="W1">do A</delegate>\n<delegate to="W1">do B</delegate>' },
              { status: 'running', runId: 'run_r2_p' },
              {
                store,
                runner: fakeRunner,
                getTeam: () => team,
                opts: () => ({ mode: 'yolo', notify: false, maxParallel: 4, maxRounds: 2, maxTotalRounds: 4, maxDepth: 2, autoMergeToBase: true }),
                pushTask: () => {},
                pushEvent: () => {},
                setMcpActiveReports: (reports) => { latestMcpReports = reports.map((r) => ({ ...r })) },
                applyReview: (cid, verdict) => { appliedReviews.push({ cid, verdict }) },
                onReviewPassMerge: async (cid) => { mergedChildren.push(cid); return undefined }
              }
            )
            assert.equal(sentPrompt.includes('V1_PRESEND_BODY_SHOULD_VANISH'), false, 'M5-R2-H1b-PreSendBody 违例：发前换代的子单 A 旧正文必须被同步替换，绝不得发给领队')
            const mcpA = latestMcpReports.find((r) => r.childId === childA.id)
            assert.equal(mcpA?.reviewable, false)
            assert.equal(mcpA?.fullText?.includes('V1_PRESEND_BODY_SHOULD_VANISH'), false, 'M5-R2-H1b-PreSendBody 违例：发前换代的子单 A 在 MCP 全文表中也必须同步替换')
            assert.equal(appliedReviews.length, 0, 'M5-R2-H1b-MidSendReview 违例：发前/发中换代的子单绝不得被写入基于旧报告的文本审核结论')
            assert.equal(mergedChildren.length, 0, 'M5-R2-H1b-MidSendReview 违例：发前/发中换代的子单绝不得触发基于旧报告的自动合入')
            assert.equal(store.get(childA.id)?.delegateDeliveredAt, undefined)
            assert.equal(store.get(childB.id)?.delegateDeliveredAt, undefined)

            // 真实 MCP Server readReport + submitReview 核验：B 发中换代至 v2 后，MCP readReport 绝不吐旧全文、submitReview 绝不给 v2 落审
            const mcpServer = new McpServerMod.McpDelegationServer()
            let mcpSubmitted = 0
            try {
              const ep = await mcpServer.registerRun({
                taskId: parent.id,
                runId: 'run_r2_p',
                isActive: () => true,
                getInstructions: () => '',
                getContextSnapshot: () => ({
                  taskId: parent.id, title: parent.title, roleKind: 'leader', workspaceKind: 'main', workdir: '',
                  subordinates: [team[1]], consultPeers: [], remainingRounds: 1, currentDepth: 0, maxDepth: 2,
                  spawnsSuspended: false, canConsult: false, canInvestigate: false, canHandoff: false
                }),
                dispatchWorker: async () => ({ ok: false, error: 'no' }),
                submitReview: () => { mcpSubmitted++; return { ok: true } },
                matchesChildVersion: (cid, exp) => store.matches(cid, exp),
                recordRound: () => {},
                validateHandoff: () => ({ ok: false, error: 'no' })
              })
              mcpServer.setActiveReports(parent.id, 'run_r2_p', latestMcpReports)
              const rpc = async (name, args, id) => {
                const resp = await fetch(ep.url, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${ep.token}`, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
                })
                const json = await resp.json()
                return json.result
              }
              const readB = await rpc('agentdeck_read_report', { seq: 2 }, 1)
              assert.equal(readB?.isError, true, 'M5-R2-H1b-McpStaleReport 违例：发中换代后 MCP readReport 必须拒绝吐出旧版全文')
              assert.equal(JSON.stringify(readB).includes('已作废'), true, 'M5-R2-H1b-McpStaleReport 违例：MCP readReport 必须因版本换代作废拒绝而非漏注册')
              assert.equal(JSON.stringify(readB).includes('V1_MIDSEND_BODY_VALID_AT_SEND'), false, 'M5-R2-H1b-McpStaleReport 违例：MCP readReport 绝不得返回已作废的旧版全文')
              const revB = await rpc('agentdeck_submit_review', { seq: 2, verdict: 'pass', note: 'stale' }, 2)
              assert.equal(revB?.isError, true, 'M5-R2-H1b-McpStaleReport 违例：发中换代后 MCP submitReview 必须拒绝审核')
              assert.equal(JSON.stringify(revB).includes('已失效'), true, 'M5-R2-H1b-McpStaleReport 违例：MCP submitReview 必须因旧报告失效拒绝审核')
              assert.equal(mcpSubmitted, 0)
            } finally {
              await mcpServer.close()
            }
          }

          // R2-H1b-2：预算收尾（collectBudgetTail）发前换代——同样替换旧正文/MCP 全文、禁审禁盖戳
          {
            const store = new TaskStore(path.join(dir, 'r2-tail'))
            const parent = store.create({ title: 'r2-tail-lead', prompt: 'p', workdir: '', backend: 'mock', agentId: 'lead' })
            store.update(parent.id, { status: 'running', runId: 'run_tail_p' })
            const child1 = store.create({ title: 'C1', prompt: 'do 1', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_tail_p' })
            const childT = store.create({ title: 'Tail-T', prompt: 'do T', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_tail_p' })
            store.update(child1.id, { status: 'done', runId: 'r_c1', result: 'C1_OK', endedAt: 100 })
            store.update(childT.id, { status: 'done', runId: 'r_t_v1', result: 'TAIL_V1_BODY_MUST_NOT_SEND', endedAt: 200 })
            const ledger = new ledgerMod.DelegateLedger({
              taskOf: (id) => store.get(id),
              updateIf: (id, expected, patch) => store.updateIf(id, expected, patch),
              claimOf: (id) => (id === parent.id ? { taskId: parent.id, runId: 'run_tail_p', owner: { pid: 1, instance: 'i', token: 't', startedAt: 1 } } : undefined),
              note: () => {}, cancelTask: () => {}, pushTask: () => {},
              spawnDelegateChild: async () => null,
              listChildTasks: (pid) => store.list().filter((t) => t.parentTaskId === pid)
            })
            let takeCount = 0
            let sendCount = 0
            let tailPrompt = ''
            let tailMcp = []
            const tailReviews = []
            const fakeRunner = {
              async takeEarlySpawns() {
                takeCount++
                if (takeCount === 1) {
                  return { entries: [{ childId: child1.id, call: { to: 'W1', prompt: 'do 1' } }], seenKeys: new Set(['W1\ndo 1']) }
                }
                return { entries: [{ childId: childT.id, call: { to: 'W1', prompt: 'do T' } }], seenKeys: new Set(['W1\ndo 1', 'W1\ndo T']) }
              },
              async spawnDelegateChild() { return null },
              recordDelegateRejection() {},
              peekDelegateRejections() { return [] },
              acknowledgeDelegateRejections() {},
              acknowledgeDelegateReceipts(tid, rid, ids, expectedByChild) {
                ledger.acknowledgeDelegateReceipts(tid, rid, ids, expectedByChild)
              },
              async sendTurn(_tid, _sess, prompt) {
                sendCount++
                if (sendCount === 1) {
                  if (typeof prompt === 'function') prompt()
                  return { ok: true, response: '<delegate to="W1">do T</delegate>' }
                }
                // 预算收尾发前换代：T 在调用 prompt() 前已切到 r_t_v2
                store.update(childT.id, { status: 'done', runId: 'r_t_v2', result: 'TAIL_V2_FRESH', endedAt: 300, delegateDeliveredAt: undefined })
                tailPrompt = typeof prompt === 'function' ? (prompt() ?? '') : prompt
                return { ok: true, response: '<review of="#2" verdict="pass" note="stale"/>\nTAIL_DONE' }
              }
            }
            await DelegateMod.runDelegationLoop(
              parent.id,
              { sessionId: 's_tail', send: async () => {}, stop: async () => {}, close: async () => {} },
              { ok: true, response: '<delegate to="W1">do 1</delegate>' },
              { status: 'running', runId: 'run_tail_p' },
              {
                store,
                runner: fakeRunner,
                getTeam: () => team,
                opts: () => ({ mode: 'yolo', notify: false, maxParallel: 4, maxRounds: 1, maxTotalRounds: 4, maxDepth: 2 }),
                pushTask: () => {},
                pushEvent: () => {},
                setMcpActiveReports: (reports) => { tailMcp = reports.map((r) => ({ ...r })) },
                applyReview: (cid, v) => { tailReviews.push({ cid, v }) }
              }
            )
            assert.equal(sendCount, 2, '应进入预算收尾第 2 次 sendTurn')
            assert.equal(tailPrompt.includes('TAIL_V1_BODY_MUST_NOT_SEND'), false, 'M5-R2-H1b-TailPreSend 违例：预算收尾发前换代必须替换旧正文')
            assert.equal(tailMcp.find((r) => r.childId === childT.id)?.fullText?.includes('TAIL_V1_BODY_MUST_NOT_SEND'), false)
            assert.equal(tailReviews.some((r) => r.cid === childT.id), false)
            assert.equal(store.get(childT.id)?.delegateDeliveredAt, undefined)
          }

          // R2-H1b-3：主循环回灌失败兜底摘录（delegate.ts:2002）严格按状态取值，失败/在途单绝不复用旧 result
          {
            const store = new TaskStore(path.join(dir, 'r2-fallback'))
            const parent = store.create({ title: 'r2-fb-lead', prompt: 'p', workdir: '', backend: 'mock', agentId: 'lead', issueId: 'iss_fb_1' })
            store.update(parent.id, { status: 'running', runId: 'run_fb_p' })
            const cFail = store.create({ title: 'FB-fail', prompt: 'do fb', workdir: '', backend: 'mock', agentId: 'w1', parentTaskId: parent.id, delegateSourceRunId: 'run_fb_p' })
            store.update(cFail.id, { status: 'failed', runId: 'r_fb_2', result: 'STALE_V1_FALLBACK_SHOULD_NOT_LEAK', error: 'REAL_FAIL_EXCERPT_ERR', endedAt: 500 })
            let taken = false
            const comments = []
            const fakeRunner = {
              async takeEarlySpawns() {
                if (taken) return { entries: [], seenKeys: new Set(['W1\ndo fb']) }
                taken = true
                return { entries: [{ childId: cFail.id, call: { to: 'W1', prompt: 'do fb' } }], seenKeys: new Set(['W1\ndo fb']) }
              },
              async spawnDelegateChild() { return null },
              recordDelegateRejection() {},
              peekDelegateRejections() { return [] },
              acknowledgeDelegateRejections() {},
              async sendTurn() {
                return { ok: false, response: '', error: 'session dead' }
              }
            }
            await DelegateMod.runDelegationLoop(
              parent.id,
              { sessionId: 's_fb', send: async () => {}, stop: async () => {}, close: async () => {} },
              { ok: true, response: '<delegate to="W1">do fb</delegate>' },
              { status: 'running', runId: 'run_fb_p' },
              {
                store,
                runner: fakeRunner,
                getTeam: () => team,
                opts: () => ({ mode: 'yolo', notify: false, maxParallel: 4, maxRounds: 2, maxTotalRounds: 4, maxDepth: 2 }),
                pushTask: () => {},
                pushEvent: () => {},
                addIssueComment: (_iss, text) => { comments.push(text); return { id: `cm_${comments.length}` } }
              }
            )
            assert.equal(comments.length >= 2, true, '回灌失败应同时落全文评论与未送达兜底摘要评论')
            const fbComment = comments.at(-1) ?? ''
            assert.equal(fbComment.includes('STALE_V1_FALLBACK_SHOULD_NOT_LEAK'), false, 'M5-R2-H1b-FallbackExcerpt 违例：回灌失败兜底摘录绝不得泄露失败子单的旧成功 result')
            assert.equal(fbComment.includes('REAL_FAIL_EXCERPT_ERR'), true, 'M5-R2-H1b-FallbackExcerpt 违例：回灌失败兜底摘录应展示真实失败原因')
          }

          // R2-I12：cancelForParent(parentTaskId, parentRunId) 严格相等匹配——同父、异代、无绑定三组隔离（ConsultService + Broker + InnerCouncilService）
          {
            const store = new TaskStore(path.join(dir, 'r2-strict-runid'))
            const parent = store.create({ title: 'r2-runid-p', prompt: 'p', workdir: '', backend: 'claude', agentId: 'lead' })
            store.update(parent.id, { status: 'running', runId: 'run_1' })

            // ConsultService（含 running 咨询与 confirm 确认栏）
            const cStore = new ConsultMod.ConsultStore(path.join(dir, 'r2-cs'))
            const cancelledTasks = []
            const svc = new ConsultMod.ConsultService({
              store: cStore,
              taskStore: store,
              getAgents: () => team,
              createConsultTask: (input) => {
                const t = store.create(input)
                store.update(t.id, { status: 'running', runId: `rc_${t.id}` })
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: async () => ({ ok: true, finalText: '' }),
              cancelTask: async (id) => { cancelledTasks.push(id); store.update(id, { status: 'cancelled', endedAt: Date.now() }) },
              supportsResume: () => true,
              hasUiClient: () => true,
              onConfirmRequest: () => {},
              pollIntervalMs: 1000
            })
            const bRun1 = svc.executeBatch({ sourceTaskId: parent.id, sourceRunId: 'run_1', sourceAgentId: 'lead', calls: [{ to: 'Spec', prompt: 'from run 1' }], consultMode: 'auto' })
            const bRun2 = svc.executeBatch({ sourceTaskId: parent.id, sourceRunId: 'run_2', sourceAgentId: 'lead', calls: [{ to: 'Spec', prompt: 'from run 2' }], consultMode: 'auto' })
            const bUnbound = svc.executeBatch({ sourceTaskId: parent.id, sourceAgentId: 'lead', calls: [{ to: 'Spec', prompt: 'from unbound' }], consultMode: 'auto' })
            await flushMicrotasks()
            await svc.cancelForParent(parent.id, 'run_1')
            await flushMicrotasks()
            const allConsults = cStore.list(parent.id)
            const recR1 = allConsults.find((c) => c.rounds[0]?.question.includes('from run 1'))
            const recR2 = allConsults.find((c) => c.rounds[0]?.question.includes('from run 2'))
            const recUnbound = allConsults.find((c) => c.rounds[0]?.question.includes('from unbound'))
            assert.equal(recR1?.status, 'cancelled', '匹配 run_1 的咨询应被取消')
            assert.equal(recR2?.status, 'running', 'M5-R2-I12-StrictRunId 违例：异代 run_2 的咨询绝不得被 run_1 取消波及')
            assert.equal(recUnbound?.status, 'running', 'M5-R2-I12-StrictRunId 违例：未绑定 parentRunId 的咨询绝不得被指定 run_1 取消放行误杀')
            // 显式全量取消（省略 parentRunId）应取消剩余全部
            await svc.cancelForParent(parent.id)
            await Promise.all([bRun1, bRun2, bUnbound])
            assert.equal(cStore.get(recR2.id)?.status, 'cancelled')
            assert.equal(cStore.get(recUnbound.id)?.status, 'cancelled')
            svc.shutdown()

            // InnerCouncilService（同父、异代、无绑定三组隔离）
            const clStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'r2-cl'))
            const clSvc = new CouncilMod.InnerCouncilService({
              store: clStore,
              taskStore: store,
              getAgents: () => team,
              listBackends: () => ['mock', 'claude'],
              createCouncilMemberTask: (input) => {
                const t = store.create(input)
                store.update(t.id, { status: 'running', runId: `rm_${t.id}` })
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: async () => ({ ok: true, finalText: '' }),
              cancelTask: async (id) => { store.update(id, { status: 'cancelled', endedAt: Date.now() }) },
              supportsResume: () => true,
              pollIntervalMs: 1000
            })
            const c1 = clSvc.startCouncil({ parentTaskId: parent.id, parentRunId: 'run_1', maxCouncilsPerTask: 5, request: { topic: 't1', rounds: 1, members: [{ name: 'M1', prompt: 'p' }] } })
            const c2 = clSvc.startCouncil({ parentTaskId: parent.id, parentRunId: 'run_2', maxCouncilsPerTask: 5, request: { topic: 't2', rounds: 1, members: [{ name: 'M2', prompt: 'p' }] } })
            const cUnbound = clSvc.startCouncil({ parentTaskId: parent.id, maxCouncilsPerTask: 5, request: { topic: 't0', rounds: 1, members: [{ name: 'M0', prompt: 'p' }] } })
            assert.equal(c1.ok && c2.ok && cUnbound.ok, true)
            await flushMicrotasks()
            await clSvc.cancelForParent(parent.id, 'run_1')
            await flushMicrotasks()
            assert.equal(clStore.get(c1.council.id)?.status, 'cancelled', '匹配 run_1 的脑内会议应被取消')
            assert.equal(clStore.get(c2.council.id)?.status, 'running', 'M5-R2-I12-StrictRunId 违例：异代 run_2 的脑内会议绝不得被 run_1 取消波及')
            assert.equal(clStore.get(cUnbound.council.id)?.status, 'running', 'M5-R2-I12-StrictRunId 违例：未绑定 parentRunId 的脑内会议绝不得被指定 run_1 取消误杀')
            await clSvc.cancelForParent(parent.id)
            clSvc.shutdown()
          }

          // R2-M2：咨询续聊受理闸——历史 done 但子任务仍在跑（上轮触顶未取消）时，显式传 consultId 必须拒接、不增轮、不扣额度、不调 followUpTask
          {
            const store = new TaskStore(path.join(dir, 'r2-cont-gate'))
            const parent = store.create({ title: 'r2-cg-p', prompt: 'p', workdir: '', backend: 'mock', agentId: 'lead' })
            store.update(parent.id, { status: 'running', runId: 'run_cg_1' })
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-r2-cg', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const cStore = new ConsultMod.ConsultStore(path.join(dir, 'r2-cg-store'))
            let childId = ''
            let followUpCalls = 0
            const svc = new ConsultMod.ConsultService({
              store: cStore,
              taskStore: store,
              getAgents: () => team,
              createConsultTask: (input) => {
                const t = store.create(input)
                childId = t.id
                store.update(t.id, { status: 'done', runId: 'r_cg_1', sessionId: 's_cg', result: 'R1_DONE', endedAt: Date.now() })
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: () => {
                followUpCalls++
                store.update(childId, { status: 'running', runId: `r_cg_${followUpCalls + 1}` })
                return new Promise(() => {})
              },
              cancelTask: async () => {},
              supportsResume: () => true,
              pollIntervalMs: 1000,
              roundTimeoutMs: 5000,
              monitorManager: mgr,
              clock
            })
            const r1 = await svc.executeBatch({ sourceTaskId: parent.id, sourceRunId: 'run_cg_1', sourceAgentId: 'lead', calls: [{ to: 'Spec', prompt: 'r1' }], consultMode: 'auto', maxConsultsPerTask: 5 })
            const cid = r1[0].consultId
            const r2P = svc.executeBatch({ sourceTaskId: parent.id, sourceRunId: 'run_cg_1', sourceAgentId: 'lead', calls: [{ to: 'Spec', consultId: cid, prompt: 'r2' }], consultMode: 'auto', maxConsultsPerTask: 5 })
            await flushMicrotasks()
            clock.advance(5000)
            await flushMicrotasks()
            await r2P
            assert.equal(store.get(childId)?.status, 'running')
            const roundsBefore = cStore.get(cid)?.rounds.length
            const usedBefore = svc.usedRoundsForParent(parent.id)
            const followUpsBefore = followUpCalls
            // 显式传 consultId 尝试再次续聊仍在运行的触顶子单
            let r3Settled = false
            const r3P = svc.executeBatch({ sourceTaskId: parent.id, sourceRunId: 'run_cg_1', sourceAgentId: 'lead', calls: [{ to: 'Spec', consultId: cid, prompt: 'r3 should reject' }], consultMode: 'auto', maxConsultsPerTask: 5 })
              .then((res) => { r3Settled = true; return res })
            await flushMicrotasks()
            try {
              assert.equal(r3Settled, true, 'M5-R2-M2-ConsultContinueGate 违例：子任务仍在途的咨询必须立即拒绝续聊，绝不得进入等待')
              const r3 = await r3P
              assert.equal(r3[0]?.skipped, true, 'M5-R2-M2-ConsultContinueGate 违例：子任务仍在途的咨询必须直接拒绝续聊')
              assert.equal(cStore.get(cid)?.rounds.length, roundsBefore, 'M5-R2-M2-ConsultContinueGate 违例：拒接续聊绝不得追加新轮次')
              assert.equal(svc.usedRoundsForParent(parent.id), usedBefore, 'M5-R2-M2-ConsultContinueGate 违例：拒接续聊绝不得消耗咨询预算')
              assert.equal(followUpCalls, followUpsBefore, 'M5-R2-M2-ConsultContinueGate 违例：拒接续聊绝不得调用 followUpTask')
            } finally {
              svc.shutdown()
              mgr.dispose('shutdown')
            }
          }

          // R2-H2：R2 续聊在父失活后（poll 尚未采样前）兑现不得写库 + 外层 awaitCouncil 触顶视图 summaryText 显式包含未确认原因
          {
            const store = new TaskStore(path.join(dir, 'r2-council-h2'))
            const parent = store.create({ title: 'r2-cl-p', prompt: 'p', workdir: '', backend: 'claude', agentId: 'lead' })
            store.update(parent.id, { status: 'running', runId: 'run_cl_p' })
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-r2-cl', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const cStore = new CouncilMod.InnerCouncilStore(path.join(dir, 'r2-cl-inactive'))
            let parentAlive = true
            let resolveA = null
            const svc = new CouncilMod.InnerCouncilService({
              store: cStore,
              taskStore: store,
              getAgents: () => team,
              listBackends: () => ['mock', 'claude'],
              createCouncilMemberTask: (input) => {
                const t = store.create(input)
                store.update(t.id, { status: 'done', runId: `r_${t.id}`, sessionId: `s_${t.id}`, result: `R1_${input.council.memberName}`, endedAt: Date.now() })
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: (taskId) => {
                const t = store.get(taskId)
                if (t?.council?.memberName === 'A') return new Promise((r) => { resolveA = r })
                return new Promise(() => {})
              },
              cancelTask: async () => {},
              supportsResume: () => true,
              pollIntervalMs: 1000,
              monitorManager: mgr,
              clock
            })
            const started = svc.startCouncil({
              parentTaskId: parent.id,
              parentRunId: 'run_cl_p',
              isParentActive: () => parentAlive,
              request: { topic: 'r2 inactive write', rounds: 2, members: [{ name: 'A', prompt: 'pA' }, { name: 'B', prompt: 'pB' }] }
            })
            try {
              await flushMicrotasks()
              // 父运行切为失活，且尚未推进 poll（round2Closed 仍为 false）时 A 的续聊兑现
              parentAlive = false
              resolveA({ ok: true, finalText: 'LATE_INACTIVE_R2_SHOULD_NOT_PERSIST' })
              await flushMicrotasks()
              const rec = cStore.get(started.council.id)
              assert.equal(Boolean(rec?.members[0]?.rounds[1]?.response?.includes('LATE_INACTIVE_R2_SHOULD_NOT_PERSIST')), false, 'M5-R2-H2-R2InactiveWrite 违例：父运行失活后兑现的 R2 续聊绝不得写入会议记录')
            } finally {
              svc.shutdown()
              mgr.dispose('shutdown')
            }

            // 外层 awaitCouncil 触顶（成员均已 done，但编排尚未返回时外层触顶）：summaryText 仍必须显式包含未确认原因
            const cStore2 = new CouncilMod.InnerCouncilStore(path.join(dir, 'r2-cl-outer'))
            const clock2 = clean.createManualMonitorClock()
            const mgr2 = new clean.MonitorManager({ clock: clock2, hostInstanceId: 'm5-r2-outer', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const svc2 = new CouncilMod.InnerCouncilService({
              store: cStore2,
              taskStore: store,
              getAgents: () => team,
              listBackends: () => ['mock', 'claude'],
              createCouncilMemberTask: (input) => {
                const t = store.create(input)
                store.update(t.id, { status: 'done', runId: `ro_${t.id}`, sessionId: `so_${t.id}`, result: 'R1_OK', endedAt: Date.now() })
                return store.get(t.id)
              },
              enqueueTask: () => {},
              followUpTask: () => new Promise(() => {}),
              cancelTask: async () => {},
              supportsResume: () => true,
              pollIntervalMs: 1000,
              roundTimeoutMs: 5000,
              monitorManager: mgr2,
              clock: clock2
            })
            const s2 = svc2.startCouncil({
              parentTaskId: parent.id,
              parentRunId: 'run_cl_p',
              request: { topic: 'outer reason', rounds: 1, members: [{ name: 'A', prompt: 'p' }] }
            })
            // 强制将 inFlight 替换为一个永不兑现的 Promise，使外层 awaitCouncil 在成员已 done 时触顶
            svc2.inFlight.set(s2.council.id, new Promise(() => {}))
            const awaitOuterP = svc2.awaitCouncil(s2.council.id, () => true)
            await flushMicrotasks()
            clock2.advance(5000 * 3)
            await flushMicrotasks()
            const outerView = await awaitOuterP
            assert.equal(outerView?.status, 'failed')
            assert.equal(outerView?.summaryText?.includes('已达总上限'), true, 'M5-R2-H2-OuterReason 违例：外层 awaitCouncil 未确认视图即使无在途成员也必须在 summaryText 中显式传达未确认原因')
            svc2.shutdown()
            mgr2.dispose('shutdown')
          }

          // R2-M1：办公室触顶时若会话任务已切入新 runId（r2 !== observedRunId），绝不得把旧等待的触顶 monitor 事件写给新运行
          {
            const store = new TaskStore(path.join(dir, 'r2-office-runid'))
            const service = new TaskService({ store })
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm5-r2-off', mode: { default: 'off', kinds: { 'child-task': 'enforce' } } })
            const emitted = []
            let bootId = ''
            const reg = new SessionsMod.AgentSessionRegistry({
              store,
              taskService: service,
              runner: {
                enqueue: (t) => { bootId = t.id; store.update(t.id, { status: 'running', runId: 'run_off_v1' }) },
                followUp: async () => ({ ok: true, finalText: 'ok' })
              },
              getAgents: () => [{ id: 'cap_r2', name: 'CapR2', backend: 'claude', role: '队长' }],
              waitPollMs: 1000,
              waitTimeoutMs: 5000,
              monitorManager: mgr,
              clock,
              emitMonitorEvent: (tid, ev, expectedRunId) => emitted.push({ tid, ev, expectedRunId })
            })
            let errText = ''
            const ensP = reg.ensure('cap_r2', { meetingId: 'mtg_runid' }).catch((e) => { errText = e instanceof Error ? e.message : String(e) })
            await flushMicrotasks()
            assert.ok(bootId)
            // 触发触顶并同步将任务切到新运行 run_off_v2（模拟恢复续体前任务已换代）
            clock.advance(5000)
            store.update(bootId, { status: 'running', runId: 'run_off_v2' })
            await flushMicrotasks()
            await ensP
            assert.equal(errText.includes('总上限'), true)
            assert.equal(emitted.length, 0, 'M5-R2-M1-OfficeCappedRunId 违例：办公室任务已切至 run_off_v2 时，绝不得把 run_off_v1 的触顶 monitor 事件写到新运行上')
            mgr.dispose('shutdown')
          }
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }

      // M5-8：红队终审 R3 闭环回归（真实 Git 仓库排队换代合入阻断、真实 TaskRunner MCP 审核排队换代阻断、真实 Git 循环收尾换代阻断、办公室首读 EIO 清理）
      const runM5RedteamR3Closure = async ({
        AutoMergeMod = autoMergeMod,
        RunnerCtor = TaskRunner,
        DelegateMod = delegateMod,
        SessionsMod = sessionsMod
      } = {}) => {
        const dir = await mkdtemp(path.join(temp, 'm5-r3-'))
        const git = (cwd, args) => execFileSync('git', ['-c', 'core.fscache=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
        const initRepo = async (repoDir, branches) => {
          await writeFile(path.join(repoDir, 'base.txt'), 'base\n', 'utf8')
          git(repoDir, ['init', '-b', 'main'])
          git(repoDir, ['config', 'user.email', 'm5-test@example.com'])
          git(repoDir, ['config', 'user.name', 'M5 Test'])
          git(repoDir, ['add', 'base.txt'])
          git(repoDir, ['commit', '-m', 'init main'])
          for (const br of branches) {
            git(repoDir, ['checkout', '-b', br.name, 'main'])
            for (const f of br.files) {
              await writeFile(path.join(repoDir, f.path), f.content, 'utf8')
              git(repoDir, ['add', f.path])
              git(repoDir, ['commit', '-m', f.msg])
            }
            git(repoDir, ['checkout', 'main'])
          }
        }
        try {
          // R3-1：真实 Git 仓库 mergeChildToBase 排队期间换代（v1 审核入队 → 排队中子单换代完成 v2 → 释放队列后拒绝合入 v2，正对照组版本一致正常合入）
          {
            const repoDir = await mkdtemp(path.join(dir, 'repo-q-'))
            await initRepo(repoDir, [
              { name: 'agentdeck/r3q_c1', files: [{ path: 'v1.txt', content: 'v1\n', msg: 'v1' }, { path: 'v2_unreviewed.txt', content: 'v2\n', msg: 'v2' }] },
              { name: 'agentdeck/r3q_c2', files: [{ path: 'ok_match.txt', content: 'ok\n', msg: 'ok' }] }
            ])
            const store = new TaskStore(path.join(dir, 'store-r3q'))
            const leader = store.create({ title: 'r3q-lead', prompt: 'p', workdir: repoDir, backend: 'mock', agentId: 'lead' })
            store.update(leader.id, { status: 'running', runId: 'run_r3q_lead' })
            const c1 = store.create({
              title: 'r3q-c1', prompt: 'p', workdir: path.join(dir, 'wt-gone-c1'), backend: 'mock',
              parentTaskId: leader.id, workerIndex: 1, delegateSourceRunId: 'run_r3q_lead',
              worktree: { path: path.join(dir, 'wt-gone-c1'), branch: 'agentdeck/r3q_c1', baseBranch: 'main', cleanupStatus: 'removed' }
            })
            store.update(c1.id, { status: 'done', runId: 'run_c1_v1', attempt: 1, endedAt: 1001, result: 'V1_OK' })
            const c2 = store.create({
              title: 'r3q-c2', prompt: 'p', workdir: path.join(dir, 'wt-gone-c2'), backend: 'mock',
              parentTaskId: leader.id, workerIndex: 2, delegateSourceRunId: 'run_r3q_lead',
              worktree: { path: path.join(dir, 'wt-gone-c2'), branch: 'agentdeck/r3q_c2', baseBranch: 'main', cleanupStatus: 'removed' }
            })
            store.update(c2.id, { status: 'done', runId: 'run_c2_v1', attempt: 1, endedAt: 1002, result: 'C2_OK' })
            const v1Expected = { status: 'done', runId: 'run_c1_v1', attempt: 1, endedAt: 1001 }
            const c2Expected = { status: 'done', runId: 'run_c2_v1', attempt: 1, endedAt: 1002 }
            const tracker = new AutoMergeMod.RunBaseMergeTracker(leader.id, 'run_r3q_lead')
            const notes = []
            const ports = { store, pushTask: () => {}, note: (_id, text) => notes.push(text) }
            let releaseGate
            const gateSignal = new Promise((r) => { releaseGate = r })
            const gateP = tracker.enqueue(() => gateSignal)
            const mergeDriftP = AutoMergeMod.mergeChildToBase(ports, tracker, {
              leaderTaskId: leader.id,
              childId: c1.id,
              seq: 1,
              expectedLeader: { status: 'running', runId: 'run_r3q_lead' },
              expectedChild: v1Expected,
              trigger: 'review_pass',
              isActive: () => true
            })
            await flushMicrotasks()
            // 排队期间子单换代并以 v2 完成（v2_unreviewed.txt 在工作分支上）
            store.update(c1.id, { status: 'done', runId: 'run_c1_v2', attempt: 2, endedAt: 2002, result: 'V2_UNREVIEWED' })
            releaseGate()
            await gateP
            const driftOutcome = await mergeDriftP
            assert.equal(driftOutcome.status, 'failed', 'M5-R3-AutoMerge-QueuedDrift 违例：合入排队期间子单换代至 v2 时必须拒绝合入')
            assert.equal(existsSync(path.join(repoDir, 'v2_unreviewed.txt')), false, 'M5-R3-AutoMerge-QueuedDrift 违例：排队期间换代的 v2 提交绝不得合入 main')
            assert.equal(tracker.mergedChildIds.has(c1.id), false, 'M5-R3-AutoMerge-QueuedDrift 违例：被拒合入的换代子单绝不得计入 mergedChildIds')
            // 正对照：版本一致的 c2 在同一真实 Git 仓库正常合入 main
            const okOutcome = await AutoMergeMod.mergeChildToBase(ports, tracker, {
              leaderTaskId: leader.id,
              childId: c2.id,
              seq: 2,
              expectedLeader: { status: 'running', runId: 'run_r3q_lead' },
              expectedChild: c2Expected,
              trigger: 'review_pass',
              isActive: () => true
            })
            assert.equal(okOutcome.status, 'merged', '版本一致的正对照组子单必须正常合入 main')
            assert.equal(existsSync(path.join(repoDir, 'ok_match.txt')), true, '正对照组改动必须真实落到 main')
          }

          // R3-2：真实 TaskRunner MCP submitReview 排队期间换代——expectedChild 必须透传进 mergeChildToBase，排队中换代绝不合入 v2
          {
            const repoDir = await mkdtemp(path.join(dir, 'repo-mcp-'))
            await initRepo(repoDir, [
              { name: 'agentdeck/r3m_c1', files: [{ path: 'v1.txt', content: 'v1\n', msg: 'v1' }, { path: 'v2_mcp_unreviewed.txt', content: 'v2\n', msg: 'v2' }] }
            ])
            const store = new TaskStore(path.join(dir, 'store-r3m'))
            const mockBackend = { id: 'mock', label: 'Mock', supportsResume: true, async probe() { return { ok: true, detail: 'ok' } }, async start() { throw new Error('unused') } }
            const runner = new RunnerCtor(
              store,
              new Map([['mock', mockBackend]]),
              () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, autoMergeToBase: true }),
              undefined,
              { send: () => {} }
            )
            const leader = store.create({ title: 'r3m-lead', prompt: 'p', workdir: repoDir, backend: 'mock', agentId: 'lead' })
            const owner = { pid: process.pid, instance: 'm5-r3', token: 'tok-r3' }
            const claim = { taskId: leader.id, runId: 'run_r3m_lead', owner }
            store.update(leader.id, { status: 'running', runId: claim.runId, executionOwner: owner })
            const c1 = store.create({
              title: 'r3m-c1', prompt: 'p', workdir: path.join(dir, 'wt-gone-m1'), backend: 'mock',
              parentTaskId: leader.id, workerIndex: 1, delegateSourceRunId: claim.runId,
              worktree: { path: path.join(dir, 'wt-gone-m1'), branch: 'agentdeck/r3m_c1', baseBranch: 'main', cleanupStatus: 'removed' }
            })
            store.update(c1.id, { status: 'done', runId: 'run_m1_v1', attempt: 1, endedAt: 3001, result: 'V1_MCP' })
            const v1Expected = { status: 'done', runId: 'run_m1_v1', attempt: 1, endedAt: 3001 }
            const tracker = runner.getOrCreateMergeTracker(leader.id, claim.runId)
            let releaseGate
            const gateSignal = new Promise((r) => { releaseGate = r })
            const gateP = tracker.enqueue(() => gateSignal)
            const binding = runner.buildMcpRunBinding(leader.id, claim, mockBackend)
            const reviewP = binding.submitReview({ childId: c1.id, seq: 1, verdict: 'pass', expected: v1Expected })
            await flushMicrotasks()
            // submitReview 已将合入排进 tracker 队列；排队期间子单换代并以 v2 完成
            store.update(c1.id, { status: 'done', runId: 'run_m1_v2', attempt: 2, endedAt: 4002, result: 'V2_MCP_UNREVIEWED' })
            releaseGate()
            await gateP
            const reviewRes = await reviewP
            assert.equal(reviewRes.merge?.status, 'failed', 'M5-R3-Runner-ReviewQueuedDrift 违例：MCP submitReview 必须把 expectedChild 透传进 mergeChildToBase，排队期间换代不得合入 v2')
            assert.equal(existsSync(path.join(repoDir, 'v2_mcp_unreviewed.txt')), false, 'M5-R3-Runner-ReviewQueuedDrift 违例：MCP 审核排队期间换代产生的 v2 提交绝不得合入 main')
            await runner.shutdown()
          }

          // R3-3：真实 Git 仓库 runDelegationLoop（autoMergeToBase: true）发中换代为未送达 v2，循环收尾兜底绝不得按旧快照合入 v2
          {
            const repoDir = await mkdtemp(path.join(dir, 'repo-le-'))
            await initRepo(repoDir, [
              { name: 'agentdeck/r3le_c1', files: [{ path: 'v1.txt', content: 'v1\n', msg: 'v1' }, { path: 'v2_loopend_unreviewed.txt', content: 'v2\n', msg: 'v2' }] }
            ])
            const store = new TaskStore(path.join(dir, 'store-r3le'))
            const leader = store.create({ title: 'r3le-lead', prompt: 'p', workdir: repoDir, backend: 'mock', agentId: 'lead' })
            store.update(leader.id, { status: 'running', runId: 'run_r3le_lead' })
            const c1 = store.create({
              title: 'r3le-c1', prompt: 'p', workdir: path.join(dir, 'wt-gone-le1'), backend: 'mock',
              parentTaskId: leader.id, workerIndex: 1, delegateSourceRunId: 'run_r3le_lead',
              worktree: { path: path.join(dir, 'wt-gone-le1'), branch: 'agentdeck/r3le_c1', baseBranch: 'main', cleanupStatus: 'removed' }
            })
            store.update(c1.id, { status: 'done', runId: 'run_le_v1', attempt: 1, endedAt: 5001, result: 'V1_LE_DONE' })
            const mergeTracker = new AutoMergeMod.RunBaseMergeTracker(leader.id, 'run_r3le_lead')
            let took = false
            const events = []
            const team = [
              { id: 'lead', name: 'Lead', backend: 'mock', role: '领队', subordinates: ['w1'] },
              { id: 'w1', name: 'Worker', backend: 'mock', role: '队员' }
            ]
            await DelegateMod.runDelegationLoop(
              leader.id,
              'sess_r3le',
              { ok: true, response: 'round1' },
              { status: 'running', runId: 'run_r3le_lead' },
              {
                store,
                runner: {
                  spawnDelegateChild: async () => null,
                  sendTurn: async (_tid, _sess, promptOrBuilder) => {
                    if (typeof promptOrBuilder === 'function') promptOrBuilder()
                    // 发中换代：v1 报告发出后、领队回合返回前，子单换代并以 v2 完成（未送达、未审核）
                    store.update(c1.id, { status: 'done', runId: 'run_le_v2', attempt: 2, endedAt: 6002, result: 'V2_LE_UNREVIEWED' })
                    return { ok: true, response: 'no review tags, finishing loop' }
                  },
                  takeEarlySpawns: async () => {
                    if (took) return { entries: [], seenKeys: new Set() }
                    took = true
                    return { entries: [{ childId: c1.id, call: { to: 'Worker', prompt: 'work' } }], seenKeys: new Set(['Worker\nwork']) }
                  },
                  takeDelegateRejections: () => [],
                  recordDelegateRejection: () => {},
                  acknowledgeDelegateReceipts: () => {},
                  hasPendingRetry: () => false
                },
                getTeam: () => team,
                opts: () => ({ mode: 'auto', notify: 'none', maxParallel: 2, maxRounds: 2, maxTotalRounds: 2, maxDepth: 2, autoMergeToBase: true }),
                mergeTracker,
                pushTask: () => {},
                pushEvent: (_id, ev) => events.push(ev)
              }
            )
            assert.equal(existsSync(path.join(repoDir, 'v2_loopend_unreviewed.txt')), false, 'M5-R3-AutoMerge-LoopEndDrift 违例：发中换代为未送达 v2 的子单绝不得经循环收尾兜底自动合入 main')
            assert.equal(mergeTracker.mergedChildIds.has(c1.id), false, 'M5-R3-AutoMerge-LoopEndDrift 违例：未送达的换代子单绝不得计入 mergedChildIds')
            assert.equal(events.some((e) => typeof e?.text === 'string' && e.text.includes('跳过收尾自动合入')), true, 'M5-R3-AutoMerge-LoopEndDrift 违例：循环收尾跳过换代子单合入时必须留痕')
          }

          // R3-4：AgentSessionRegistry 首读 store.get 抛 EIO 时，finally 仍必须清理 activeWaits 与 AbortSignal 监听
          {
            const store = new TaskStore(path.join(dir, 'store-r3-eio'))
            const service = new TaskService({ store })
            let bootId = ''
            let failNextGet = false
            const origGet = store.get.bind(store)
            store.get = (id) => {
              if (failNextGet && id === bootId) {
                failNextGet = false
                throw new Error('EIO: injected initial waitForTerminal read failure')
              }
              return origGet(id)
            }
            const reg = new SessionsMod.AgentSessionRegistry({
              store,
              taskService: service,
              runner: {
                enqueue: (t) => {
                  bootId = t.id
                  store.update(t.id, { status: 'running', runId: 'run_eio_1' })
                  failNextGet = true
                },
                followUp: async () => ({ ok: true, finalText: 'ok' })
              },
              getAgents: () => [{ id: 'cap_eio', name: 'CapEio', backend: 'claude', role: '队长' }],
              waitPollMs: 1000
            })
            const ac = new AbortController()
            let addedListeners = 0
            let removedListeners = 0
            const origAdd = ac.signal.addEventListener.bind(ac.signal)
            const origRemove = ac.signal.removeEventListener.bind(ac.signal)
            ac.signal.addEventListener = (...args) => { addedListeners++; return origAdd(...args) }
            ac.signal.removeEventListener = (...args) => { removedListeners++; return origRemove(...args) }
            let caughtErr = ''
            try {
              await reg.ensure('cap_eio', { signal: ac.signal })
            } catch (err) {
              caughtErr = err instanceof Error ? err.message : String(err)
            }
            assert.equal(caughtErr.includes('EIO: injected initial waitForTerminal read failure'), true, '首读 EIO 必须透传给调用方')
            assert.equal(reg.activeWaits.size, 0, 'M5-R3-Office-InitReadCleanup 违例：首读抛 EIO 时 finally 必须清理 activeWaits 登记')
            assert.equal(addedListeners > 0 && removedListeners === addedListeners, true, `M5-R3-Office-InitReadCleanup 违例：首读抛 EIO 时 finally 必须移除 abort 监听（added=${addedListeners}, removed=${removedListeners}）`)
            reg.dispose()
          }
        } finally {
          await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {})
        }
      }

      await runM5ConsultUnifiedWait(consultMod)
      console.log('PASS m5-consult-unified-wait')
      await runM5CouncilUnifiedWait(councilMod)
      console.log('PASS m5-inner-council-unified-wait')
      await runM5OfficeUnifiedWait(sessionsMod)
      console.log('PASS m5-office-session-unified-wait')
      await runM5RunnerBusinessWaitE2E(TaskRunner, consultMod, councilMod)
      console.log('PASS m5-runner-slot-release-and-consult-council-e2e')
      await runM5DeliveryTightening(TaskRunner, TaskStore, ledgerMod.DelegateLedger)
      console.log('PASS m5-delivery-tightening-recovery-and-ledger')
      await runM5RedteamClosure()
      console.log('PASS m5-redteam-closure')
      await runM5RedteamR2Closure()
      console.log('PASS m5-redteam-r2-closure')
      await runM5RedteamR3Closure()
      console.log('PASS m5-redteam-r3-closure')

      // M5 真实源码变异红证（36 项：首轮 12 项 + 红队一审 10 项 + 红队二审 10 项 + 红队三审 4 项，每项精准命中目标 M5 不变量断言）
      const m5Mutations = [
        {
          id: 'm5-consult-10m-cutoff',
          entry: 'src/main/consult-service.ts',
          file: 'consult-service.ts',
          find: '  private resolveTotalCapMs(clampToPoll = true): number {\n    const raw = this.roundTimeoutMsOverride ?? waitTotalCapMs()',
          replacement: '  private resolveTotalCapMs(clampToPoll = true): number {\n    const raw = this.roundTimeoutMsOverride ?? (10 * 60 * 1000)',
          expect: 'M5-Consult-No10m 违例',
          suite: 'm5-consult-unified-wait',
          run: (mod) => runM5ConsultUnifiedWait(mod)
        },
        {
          id: 'm5-consult-capped-cancels',
          entry: 'src/main/consult-service.ts',
          file: 'consult-service.ts',
          find: "        if (waited.exit === 'capped') {\n          // I07：等待触顶绝不取消仍在运行的咨询子单、绝不伪造成功结果",
          replacement: "        if (waited.exit === 'capped') {\n          await this.ports.cancelTask(childTask.id).catch(() => {})\n          // I07：等待触顶绝不取消仍在运行的咨询子单、绝不伪造成功结果",
          expect: 'M5-Consult-Cap-NoKill 违例',
          suite: 'm5-consult-unified-wait',
          run: (mod) => runM5ConsultUnifiedWait(mod)
        },
        {
          id: 'm5-consult-capped-fabricates-done',
          entry: 'src/main/consult-service.ts',
          file: 'consult-service.ts',
          find: "            ? { ...r, status: 'failed' as const, error: errMsg, endedAt: cappedAt }",
          replacement: "            ? { ...r, status: 'done' as const, answer: 'fake', endedAt: cappedAt }",
          expect: 'M5-Consult-Cap-NoFakeDone 违例',
          suite: 'm5-consult-unified-wait',
          run: (mod) => runM5ConsultUnifiedWait(mod)
        },
        {
          id: 'm5-council-10m-cutoff',
          entry: 'src/main/inner-council.ts',
          file: 'main/inner-council.ts',
          find: '  private resolveTotalCapMs(clampToPoll = true): number {\n    const raw = this.roundTimeoutMsOverride ?? waitTotalCapMs()',
          replacement: '  private resolveTotalCapMs(clampToPoll = true): number {\n    const raw = this.roundTimeoutMsOverride ?? (10 * 60 * 1000)',
          expect: 'M5-Council-No10m 违例',
          suite: 'm5-inner-council-unified-wait',
          run: (mod) => runM5CouncilUnifiedWait(mod)
        },
        {
          id: 'm5-council-capped-cancels',
          entry: 'src/main/inner-council.ts',
          file: 'main/inner-council.ts',
          find: "    if (round1Exit === 'capped' && !this.cancelledIds.has(councilId) && !this.disposed) {\n      // I07：触顶绝不取消仍在运行的参会任务，亦绝不伪造成功结果",
          replacement: "    if (round1Exit === 'capped' && !this.cancelledIds.has(councilId) && !this.disposed) {\n      await Promise.allSettled(record.members.filter((m) => m.status === 'pending' || m.status === 'running').map((m) => this.ports.cancelTask(m.taskId)))\n      // I07：触顶绝不取消仍在运行的参会任务，亦绝不伪造成功结果",
          expect: 'M5-Council-Cap-NoKill 违例',
          suite: 'm5-inner-council-unified-wait',
          run: (mod) => runM5CouncilUnifiedWait(mod)
        },
        {
          id: 'm5-council-capped-fabricates-done',
          entry: 'src/main/inner-council.ts',
          file: 'main/inner-council.ts',
          find: "    const finalStatus: 'done' | 'failed' | 'cancelled' = hasCancelled ? 'cancelled' : cappedOrInterrupted ? 'failed' : hasAnySuccess ? 'done' : 'failed'",
          replacement: "    const finalStatus: 'done' | 'failed' | 'cancelled' = hasCancelled ? 'cancelled' : hasAnySuccess ? 'done' : 'failed'",
          expect: 'M5-Council-Cap-NoFakeDone 违例',
          suite: 'm5-inner-council-unified-wait',
          run: (mod) => runM5CouncilUnifiedWait(mod)
        },
        {
          id: 'm5-office-10m-cutoff',
          entry: 'src/main/agent-sessions.ts',
          file: 'agent-sessions.ts',
          find: '    const capMs = Math.max(this.waitPollMs, this.waitTimeoutMsOverride ?? waitTotalCapMs())',
          replacement: '    const capMs = Math.max(this.waitPollMs, this.waitTimeoutMsOverride ?? (10 * 60 * 1000))',
          expect: 'M5-Office-No10m 违例',
          suite: 'm5-office-session-unified-wait',
          run: (mod) => runM5OfficeUnifiedWait(mod)
        },
        {
          id: 'm5-office-shadow-emits-event',
          entry: 'src/main/agent-sessions.ts',
          plugins: [
            makeSingleFileMutator(
              'm5-office-shadow-emits-event-cw',
              'child-wait.ts',
              "  const emitMonitorEnd = () => {\n    if (!allowMonitorEnd || !tuning.onMonitorEnd || !handle) return\n    if (external && external.modeFor('child-task') !== 'enforce') return",
              "  const emitMonitorEnd = () => {\n    if (!tuning.onMonitorEnd || !handle) return"
            ),
            makeSingleFileMutator(
              'm5-office-shadow-emits-event-as',
              'agent-sessions.ts',
              "        const modeAllowsEvent = !this.monitorManager || this.monitorManager.modeFor('child-task') === 'enforce'",
              '        const modeAllowsEvent = true'
            )
          ],
          expect: 'M5-Office-Shadow-Event 违例',
          suite: 'm5-office-session-unified-wait',
          run: (mod) => runM5OfficeUnifiedWait(mod)
        },
        {
          id: 'm5-recovery-stamps-inflight',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: '      for (const item of recoveryChildrenToAck) {\n        const latest = this.store.get(item.childId)\n        if (!latest || latest.parentTaskId !== taskId || latest.delegateSourceRunId !== item.delegateSourceRunId) continue\n        this.markChildReportDelivered(item.childId, item.runId, item.expected)\n      }',
          replacement: '      for (const child of this.store.list().filter((c) => c.parentTaskId === taskId && c.delegateSourceRunId && !c.delegateDeliveredAt)) {\n        this.store.updateIf(child.id, { runId: child.runId }, { delegateDeliveredAt: Date.now() })\n      }',
          expect: 'M5-Delivery-Recovery-InFlight 违例',
          suite: 'm5-delivery-tightening-recovery-and-ledger',
          run: (mod) => runM5DeliveryTightening(mod.TaskRunner, TaskStore, ledgerMod.DelegateLedger)
        },
        {
          id: 'm5-recovery-stamps-midturn',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: '        if (settled) {\n          recoveryChildrenToAck.push({\n            childId: child.id,\n            runId: child.runId,\n            delegateSourceRunId: child.delegateSourceRunId!,\n            expected: this.childVersionExpectation(child)\n          })\n        }',
          replacement: '        recoveryChildrenToAck.push({\n          childId: child.id,\n          runId: child.runId,\n          delegateSourceRunId: child.delegateSourceRunId!,\n          expected: { runId: child.runId }\n        })',
          expect: 'M5-Delivery-Recovery-MidTurn 违例',
          suite: 'm5-delivery-tightening-recovery-and-ledger',
          run: (mod) => runM5DeliveryTightening(mod.TaskRunner, TaskStore, ledgerMod.DelegateLedger)
        },
        {
          id: 'm5-ledger-stamps-running',
          entry: 'src/main/execution/delegate-ledger.ts',
          file: 'delegate-ledger.ts',
          find: "      const settled = child.status === 'done' || child.status === 'cancelled'\n        || (child.status === 'failed' && !this.ports.hasPendingRetry?.(childId))\n      if (!settled) continue",
          replacement: '      const settled = true\n      if (!settled) continue',
          expect: 'M5-Delivery-Ledger-InFlight 违例',
          suite: 'm5-delivery-tightening-recovery-and-ledger',
          run: (mod) => runM5DeliveryTightening(TaskRunner, TaskStore, mod.DelegateLedger)
        },
        {
          id: 'm5-store-keeps-running-delivered',
          entry: 'src/main/store.ts',
          file: 'store.ts',
          find: "  if (typeof out.delegateDeliveredAt !== 'number' || !Number.isFinite(out.delegateDeliveredAt) || out.delegateDeliveredAt <= 0\n    || out.status === 'queued' || out.status === 'running') delete out.delegateDeliveredAt",
          replacement: "  if (typeof out.delegateDeliveredAt !== 'number' || !Number.isFinite(out.delegateDeliveredAt) || out.delegateDeliveredAt <= 0) delete out.delegateDeliveredAt",
          expect: 'M5-Delivery-Store-Migrate 违例',
          suite: 'm5-delivery-tightening-recovery-and-ledger',
          run: (mod) => runM5DeliveryTightening(TaskRunner, mod.TaskStore, ledgerMod.DelegateLedger)
        },
        {
          id: 'm5-rt-recovery-old-result',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: "        const detail = !settled\n          ? ''\n          : child.status === 'done'\n            ? (child.result ? `；结果：${safeReceipt(child.result, 400)}` : '')\n            : child.status === 'failed'\n              ? (child.error ? `；错误：${safeReceipt(child.error, 400)}` : '；执行失败（无详细错误）')\n              : (child.error ? `；原因：${safeReceipt(child.error, 400)}` : '')",
          replacement: "        const detail = child.result ? `；结果：${safeReceipt(child.result, 400)}` : (settled && child.status === 'failed' && child.error ? `；错误：${safeReceipt(child.error, 400)}` : '')",
          expect: 'M5-RT-H1a-OldResult 违例',
          suite: 'm5-redteam-closure',
          run: (mod) => runM5RedteamClosure({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm5-rt-delegate-stale-summary',
          entry: 'src/main/delegate.ts',
          file: 'delegate.ts',
          find: '      const snap = initialSnapshots.get(id)\n      const versionAligned = !!snap && isChildSettled(id) && store.matches(id, snap.expected)',
          replacement: '      const snap = { child: c, expected: childVersionExpectation(c) }\n      const versionAligned = isChildSettled(id)',
          expect: 'M5-RT-H1b-StaleSummary 违例',
          suite: 'm5-redteam-closure',
          run: (mod) => runM5RedteamClosure({ DelegateMod: mod })
        },
        {
          id: 'm5-rt-council-slow-cancel-overwrite',
          entry: 'src/main/inner-council.ts',
          file: 'main/inner-council.ts',
          find: '    if (!ownedByOrchestrate) {\n      const latest = this.ports.store.get(councilId)',
          replacement: '    if (!this.inFlight.has(councilId)) {\n      const latest = existing',
          expect: 'M5-RT-H2-SlowCancelOverwrite 违例',
          suite: 'm5-redteam-closure',
          run: (mod) => runM5RedteamClosure({ CouncilMod: mod })
        },
        {
          id: 'm5-rt-council-delete-resurrect',
          entry: 'src/main/inner-council.ts',
          file: 'main/inner-council.ts',
          find: '  private persistExisting(record: InnerCouncilRecord): boolean {\n    if (this.deletedIds.has(record.id) || !this.ports.store.get(record.id)) return false',
          replacement: '  private persistExisting(record: InnerCouncilRecord): boolean {\n    if (false) return false',
          expect: 'M5-RT-H2-DeleteResurrect 违例',
          suite: 'm5-redteam-closure',
          run: (mod) => runM5RedteamClosure({ CouncilMod: mod })
        },
        {
          id: 'm5-rt-council-cancel-misses-retry',
          entry: 'src/main/inner-council.ts',
          file: 'main/inner-council.ts',
          find: "          || (task.status === 'failed' && this.ports.hasPendingRetry?.(member.taskId) === true)",
          replacement: '          || false',
          expect: 'M5-RT-H2-CancelRetryMember 违例',
          suite: 'm5-redteam-closure',
          run: (mod) => runM5RedteamClosure({ CouncilMod: mod })
        },
        {
          id: 'm5-rt-council-r2-reject-done',
          entry: 'src/main/inner-council.ts',
          file: 'main/inner-council.ts',
          find: "          if (round2Wait.exit === 'settled' && round2Wait.hasError) {",
          replacement: '          if (false) {',
          expect: 'M5-RT-H2-R2RejectDone 违例',
          suite: 'm5-redteam-closure',
          run: (mod) => runM5RedteamClosure({ CouncilMod: mod })
        },
        {
          id: 'm5-rt-runner-cancel-no-owner-gate',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: "    if (task.status === 'running' && (!initialClaim || !this.isCurrentRun(initialClaim))) {\n      return { ok: false, error: '执行归属不在当前运行器，未取消任务' }\n    }",
          replacement: "    if (task.status === 'running' && (!initialClaim || !this.isCurrentRun(initialClaim))) {\n      void this.consultService?.cancelForParent(taskId).catch(() => {})\n      void this.innerCouncil?.cancelForParent(taskId).catch(() => {})\n      return { ok: false, error: '执行归属不在当前运行器，未取消任务' }\n    }",
          expect: 'M5-RT-H3-OwnerCancelGate 违例',
          suite: 'm5-redteam-closure',
          run: (mod) => runM5RedteamClosure({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm5-rt-childwait-downgrade-leak',
          entry: 'src/main/execution/child-wait.ts',
          file: 'child-wait.ts',
          find: "    if (external && external.modeFor('child-task') !== 'enforce') return\n    const snap = handle.snapshot()",
          replacement: '    const snap = handle.snapshot()',
          expect: 'M5-RT-M1-DowngradeLeak 违例',
          suite: 'm5-redteam-closure',
          run: (mod) => runM5RedteamClosure({ ChildWaitMod: mod })
        },
        {
          id: 'm5-rt-consult-confirm-hangs-inactive',
          entry: 'src/main/consult-service.ts',
          file: 'consult-service.ts',
          find: '      const stopConfirmWatch = this.watchConfirmCallerActive(batch.batchId, input.isCallerActive)',
          replacement: '      const stopConfirmWatch = () => {}',
          expect: 'M5-RT-M2-ConfirmInactive 违例',
          suite: 'm5-redteam-closure',
          run: (mod) => runM5RedteamClosure({ ConsultMod: mod })
        },
        {
          id: 'm5-rt-office-retry-bypass',
          entry: 'src/main/agent-sessions.ts',
          file: 'agent-sessions.ts',
          find: '    const needsBootstrap = this.isBootstrapSettled(task) && !task.sessionId',
          replacement: "    const needsBootstrap = (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') && !task.sessionId",
          expect: 'M5-RT-M2-OfficeRetryBypass 违例',
          suite: 'm5-redteam-closure',
          run: (mod) => runM5RedteamClosure({ SessionsMod: mod })
        },
        {
          id: 'm5-r2-presend-keeps-old-body',
          entry: 'src/main/delegate.ts',
          file: 'delegate.ts',
          find: '            reportEntries[idxInfo.entryIdx] = childReportEntry(idxInfo.workerLabel, liveStatus, idxInfo.seq, driftNote)',
          replacement: '            void liveStatus',
          expect: 'M5-R2-H1b-PreSendBody 违例',
          suite: 'm5-redteam-r2-closure',
          run: (mod) => runM5RedteamR2Closure({ DelegateMod: mod })
        },
        {
          id: 'm5-r2-midsend-review-applies',
          entry: 'src/main/delegate.ts',
          file: 'delegate.ts',
          find: '        const sentExpected = deliverExpectations.get(childId)\n        // H1b：文本审核与自动合入必须与发出的报告同版本，发中换代的子单绝不落旧版审核结论\n        if (!sentExpected || !store.matches(childId, sentExpected)) continue',
          replacement: '        const sentExpected = deliverExpectations.get(childId)\n        void sentExpected',
          expect: 'M5-R2-H1b-MidSendReview 违例',
          suite: 'm5-redteam-r2-closure',
          run: (mod) => runM5RedteamR2Closure({ DelegateMod: mod })
        },
        {
          id: 'm5-r2-mcp-readreport-stale',
          entry: 'src/main/mcp-delegation-server.ts',
          file: 'mcp-delegation-server.ts',
          find: "      if (target.expected && entry.binding.matchesChildVersion && !entry.binding.matchesChildVersion(target.childId, target.expected)) {\n        return {\n          isError: true,\n          payload: {\n            ok: false,\n            error: `单号 #${seq} 在报告发出后已进入新运行，旧版报告全文已作废，请等待最新结果对账。`\n          }\n        }\n      }",
          replacement: '      if (false) return { isError: true, payload: { ok: false } }',
          expect: 'M5-R2-H1b-McpStaleReport 违例',
          suite: 'm5-redteam-r2-closure',
          run: (mod) => runM5RedteamR2Closure({ McpServerMod: mod })
        },
        {
          id: 'm5-r2-tail-presend-old-body',
          entry: 'src/main/delegate.ts',
          file: 'delegate.ts',
          find: '            tailEntries[idxInfo.entryIdx] = childReportEntry(idxInfo.workerLabel, liveStatus, idxInfo.seq, driftNote)',
          replacement: '            void liveStatus',
          expect: 'M5-R2-H1b-TailPreSend 违例',
          suite: 'm5-redteam-r2-closure',
          run: (mod) => runM5RedteamR2Closure({ DelegateMod: mod })
        },
        {
          id: 'm5-r2-fallback-excerpt-old-result',
          entry: 'src/main/delegate.ts',
          file: 'delegate.ts',
          find: "            const settled = child ? isChildSettled(id) : false\n            const summary = !child\n              ? '（任务已不存在）'\n              : !settled\n                ? `（${child.status === 'failed' ? '自动重试中' : '运行中'}，尚未终局）`\n                : child.status === 'done'\n                  ? ((child.result ?? '').slice(0, 400) || '（无最终输出）')\n                  : child.status === 'failed'\n                    ? (child.error ? `错误：${child.error.slice(0, 400)}` : '（执行失败）')\n                    : (child.error ? `原因：${child.error.slice(0, 400)}` : '（已取消）')",
          replacement: "            const summary = (child?.result ?? '').slice(0, 400) || '（无最终输出）'",
          expect: 'M5-R2-H1b-FallbackExcerpt 违例',
          suite: 'm5-redteam-r2-closure',
          run: (mod) => runM5RedteamR2Closure({ DelegateMod: mod })
        },
        {
          id: 'm5-r2-strict-runid-unbound-consult',
          entry: 'src/main/consult-service.ts',
          file: 'consult-service.ts',
          find: '        if (parentRunId !== undefined && this.consultSourceRun.get(c.id) !== parentRunId) return false',
          replacement: '        if (parentRunId && this.consultSourceRun.get(c.id) && this.consultSourceRun.get(c.id) !== parentRunId) return false',
          expect: 'M5-R2-I12-StrictRunId 违例',
          suite: 'm5-redteam-r2-closure',
          run: (mod) => runM5RedteamR2Closure({ ConsultMod: mod })
        },
        {
          id: 'm5-r2-strict-runid-unbound-council',
          entry: 'src/main/inner-council.ts',
          file: 'main/inner-council.ts',
          find: "      c.status === 'running' && (parentRunId === undefined || c.parentRunId === parentRunId)",
          replacement: "      c.status === 'running' && (!parentRunId || !c.parentRunId || c.parentRunId === parentRunId)",
          expect: 'M5-R2-I12-StrictRunId 违例',
          suite: 'm5-redteam-r2-closure',
          run: (mod) => runM5RedteamR2Closure({ CouncilMod: mod })
        },
        {
          id: 'm5-r2-consult-continue-live-child',
          entry: 'src/main/consult-service.ts',
          file: 'consult-service.ts',
          find: "          if (found.status === 'running' || found.status === 'pending_confirm' || childStillLive) {",
          replacement: "          if (found.status === 'running' || found.status === 'pending_confirm') {",
          expect: 'M5-R2-M2-ConsultContinueGate 违例',
          suite: 'm5-redteam-r2-closure',
          run: (mod) => runM5RedteamR2Closure({ ConsultMod: mod })
        },
        {
          id: 'm5-r2-council-r2-inactive-write',
          entry: 'src/main/inner-council.ts',
          file: 'main/inner-council.ts',
          find: '              if (round2Closed || this.deletedIds.has(councilId) || !isParentAlive()) return',
          replacement: '              if (round2Closed || this.deletedIds.has(councilId)) return',
          expect: 'M5-R2-H2-R2InactiveWrite 违例',
          suite: 'm5-redteam-r2-closure',
          run: (mod) => runM5RedteamR2Closure({ CouncilMod: mod })
        },
        {
          id: 'm5-r2-office-capped-wrong-runid',
          entry: 'src/main/agent-sessions.ts',
          file: 'agent-sessions.ts',
          find: '        const sameRun = liveTask?.runId === observedRunId',
          replacement: '        const sameRun = true',
          expect: 'M5-R2-M1-OfficeCappedRunId 违例',
          suite: 'm5-redteam-r2-closure',
          run: (mod) => runM5RedteamR2Closure({ SessionsMod: mod })
        },
        {
          id: 'm5-r3-automerge-ignores-expected',
          entry: 'src/main/auto-merge.ts',
          plugins: [{
            name: 'mutate-m5-r3-automerge-ignores-expected',
            setup(builder) {
              builder.onLoad({ filter: /[.]ts$/ }, async (args) => {
                if (path.basename(args.path) !== 'auto-merge.ts') return undefined
                let src = (await readFile(args.path, 'utf8')).replace(/\r\n/g, '\n')
                const reps = [
                  [
                    "  if (expectedChild && !store.matches(childId, expectedChild)) {\n    const msg = `子单 #${seq} 已进入新运行，跳过基于旧版报告的自动合入`\n    note(leaderTaskId, `⚠ ${msg}`, expectedLeader)\n    return { status: 'failed', message: msg }\n  }",
                    '  void expectedChild'
                  ],
                  [
                    '  const capturedChild: TaskExpectation = expectedChild\n    ? { ...childIdentityOf(child), ...expectedChild }\n    : childIdentityOf(child)',
                    '  const capturedChild: TaskExpectation = childIdentityOf(child)'
                  ]
                ]
                for (const [find, rep] of reps) {
                  const parts = src.split(find)
                  if (parts.length !== 2) throw new Error(`变异过期: m5-r3-automerge-ignores-expected (${parts.length - 1} matches)`)
                  src = parts.join(rep)
                }
                return { contents: src, loader: 'ts' }
              })
            }
          }],
          expect: 'M5-R3-AutoMerge-QueuedDrift 违例',
          suite: 'm5-redteam-r3-closure',
          run: (mod) => runM5RedteamR3Closure({ AutoMergeMod: mod })
        },
        {
          id: 'm5-r3-runner-review-drops-expected',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: "            ...(childExpected ? { expectedChild: childExpected } : {}),\n            trigger: 'review_pass',",
          replacement: "            trigger: 'review_pass',",
          expect: 'M5-R3-Runner-ReviewQueuedDrift 违例',
          suite: 'm5-redteam-r3-closure',
          run: (mod) => runM5RedteamR3Closure({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm5-r3-loopend-skips-delivered-check',
          entry: 'src/main/delegate.ts',
          file: 'delegate.ts',
          find: '      // H1b：收尾兜底自动合入必须与实际送达的子单版本一致，绝不合入未送达或发中换代的新版子单\n      const deliveredExpected = deliveredChildExpectations.get(cid)\n      if (!deliveredExpected || !store.matches(cid, deliveredExpected)) {\n        note(`单 #${idx} 已进入新运行或尚未确认送达，跳过收尾自动合入当前分支 ${baseBranch}`)\n        continue\n      }\n      await mergeChildToBase(autoMergePorts, mergeTracker, {\n        leaderTaskId: taskId,\n        childId: cid,\n        seq: idx,\n        expectedLeader: expected,\n        expectedChild: deliveredExpected,\n        trigger: \'loop_end\',\n        isActive: active\n      })',
          replacement: '      await mergeChildToBase(autoMergePorts, mergeTracker, {\n        leaderTaskId: taskId,\n        childId: cid,\n        seq: idx,\n        expectedLeader: expected,\n        trigger: \'loop_end\',\n        isActive: active\n      })',
          expect: 'M5-R3-AutoMerge-LoopEndDrift 违例',
          suite: 'm5-redteam-r3-closure',
          run: (mod) => runM5RedteamR3Closure({ DelegateMod: mod })
        },
        {
          id: 'm5-r3-office-init-read-outside-try',
          entry: 'src/main/agent-sessions.ts',
          file: 'agent-sessions.ts',
          find: '    let observedRunId: string | undefined\n    try {\n      observedRunId = this.store.get(taskId)?.runId',
          replacement: '    let observedRunId = this.store.get(taskId)?.runId\n    try {',
          expect: 'M5-R3-Office-InitReadCleanup 违例',
          suite: 'm5-redteam-r3-closure',
          run: (mod) => runM5RedteamR3Closure({ SessionsMod: mod })
        }
      ]
      for (const mut of m5Mutations) {
        const out = path.join(temp, `m5-mut-${mut.id}.cjs`)
        await build({
          entryPoints: [path.resolve(mut.entry)], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: mut.plugins ?? [makeSingleFileMutator(mut.id, mut.file, mut.find, mut.replacement)]
        })
        const mod = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await mut.run(mod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes(mut.expect), true, `${mut.id} expected "${mut.expect}", got: ${msg}`)
        console.log(`MUTATION ${mut.id} -> ${mut.suite}`)
      }
      }

      // =========================================================================
      // M6 回合层交权运行路径回归与真实源码变异红证（§11.2 / §13 M6 / I03 / I05 / I09 / I11 / I13 / I14）
      // =========================================================================
      {
      const flushMicrotasks = async (n = 12) => {
        for (let i = 0; i < n; i++) await Promise.resolve()
      }
      const m6KernelOut = path.join(temp, 'm6-execution-kernel.cjs')
      const m6TurnEventsOut = path.join(temp, 'm6-turn-events.cjs')
      const m6EventPumpOut = path.join(temp, 'm6-event-pump.cjs')
      const m6RouterOut = path.join(temp, 'm6-router.cjs')
      const m6CliCommonOut = path.join(temp, 'm6-cli-common.cjs')
      const m6TurnSettleOut = path.join(temp, 'm6-turn-settle-monitor.cjs')
      const m6ZcodeOut = path.join(temp, 'm6-zcode.cjs')
      const m6ClaudeOut = path.join(temp, 'm6-claude.cjs')
      const m6OpencodeOut = path.join(temp, 'm6-opencode-server.cjs')
      const m6BgObsOut = path.join(temp, 'm6-bg-observer.cjs')
      const m6AgyOut = path.join(temp, 'm6-agy.cjs')
      await Promise.all([
        build({ entryPoints: [path.resolve('src/main/execution/execution-kernel.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6KernelOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/execution/turn-events.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6TurnEventsOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/execution/event-pump.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6EventPumpOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/execution/session-turn-router.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6RouterOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/backends/cli-common.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6CliCommonOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/execution/turn-settle-monitor.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6TurnSettleOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/backends/zcode.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6ZcodeOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/backends/claude.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6ClaudeOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/backends/agy.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6AgyOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/backends/opencode-server.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6OpencodeOut, logLevel: 'silent' }),
        build({ entryPoints: [path.resolve('src/main/execution/background-observer.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: m6BgObsOut, logLevel: 'silent' })
      ])
      const m6KernelMod = (await import(pathToFileURL(m6KernelOut).href)).default
      const m6TurnEventsMod = (await import(pathToFileURL(m6TurnEventsOut).href)).default
      const m6EventPumpMod = (await import(pathToFileURL(m6EventPumpOut).href)).default
      const m6RouterMod = (await import(pathToFileURL(m6RouterOut).href)).default
      const m6CliCommonMod = (await import(pathToFileURL(m6CliCommonOut).href)).default
      const m6TurnSettleMod = (await import(pathToFileURL(m6TurnSettleOut).href)).default
      const m6ZcodeMod = (await import(pathToFileURL(m6ZcodeOut).href)).default
      const m6ClaudeMod = (await import(pathToFileURL(m6ClaudeOut).href)).default
      const m6AgyMod = (await import(pathToFileURL(m6AgyOut).href)).default
      const m6OpencodeMod = (await import(pathToFileURL(m6OpencodeOut).href)).default
      const m6BgObsMod = (await import(pathToFileURL(m6BgObsOut).href)).default

      // M6-1（§11.2 / I09 / I13）：拆解 releaseWaiter(cause) 与 expireByIdleBudget()——
      // 正常排队零中断、立即发送(superseded)与主动停止(user-stop)原因不同且零虚假超时/零 onFire、真超时落 kind:'monitor'
      const runM6I09SplitReleaseVsExpire = async (RunnerCtor = TaskRunner) => {
        const prevIdle = process.env.AGENTDECK_TURN_IDLE_MS
        const prevCap = process.env.AGENTDECK_TURN_TOTAL_CAP_MS
        delete process.env.AGENTDECK_TURN_TOTAL_CAP_MS
        process.env.AGENTDECK_TURN_IDLE_MS = '220'
        const dir = await mkdtemp(path.join(temp, 'm6-i09-'))
        try {
          const store = new TaskStore(dir)
          const emitters = []
          const stops = []
          const backend = {
            id: 'm6-i09', label: 'm6-i09', supportsResume: true,
            async probe() { return { ok: true, detail: '' } },
            async start({ prompt, events: raw, turn }) {
              let active = turn
              const idx = emitters.length
              const ctrl = {
                prompt,
                finish: (text) => {
                  raw.onEvent({ ts: Date.now(), kind: 'final', text }, active)
                  raw.onTurnEnd({ ok: true, response: text }, active)
                }
              }
              emitters.push(ctrl)
              return {
                sessionId: `m6_sess_${idx}`,
                turnScoped: true,
                async send(content, nextTurn) { active = nextTurn; ctrl.prompt = content },
                async stop() { stops.push(idx) },
                async close() {},
                async detach() {}
              }
            }
          }
          const mgr = new clean.MonitorManager({
            clock: clean.createSystemMonitorClock(),
            hostInstanceId: 'm6-i09-host',
            mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
          })
          const runner = new RunnerCtor(store, new Map([[backend.id, backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
          let fireCount = 0
          const origSentinel = runner.kernel.idleSentinel.bind(runner.kernel)
          runner.kernel.idleSentinel = (id, onFire) => origSentinel(id, (budget) => { fireCount++; onFire?.(budget) })
          try {
            // 1) 正常排队不打断执行（I09）
            const tQueue = store.create({ title: 'm6-queue', prompt: 'p1', workdir: dir, backend: backend.id })
            runner.enqueue(tQueue)
            await waitUntil('m6-queue started', () => emitters.length === 1 && store.get(tQueue.id)?.sessionId)
            const queued = await runner.enqueuePendingFollowUp(tQueue.id, 'queued-next')
            assert.equal(queued.ok && queued.queued, true, 'M6-I09 正常排队应入队')
            const openTurnBefore = mgr.list('turn').find((s) => s.identity.taskId === tQueue.id && s.lifecycle === 'open')
            assert.ok(openTurnBefore, 'M6-I09 正常排队不得中断在途 turn 监测')
            assert.equal(fireCount, 0, 'M6-I09 正常排队不得触发 onFire')
            emitters[0].finish('p1-done')
            await waitUntil('m6-queue drained', () => emitters[0].prompt === 'queued-next')
            emitters[0].finish('queued-done')
            await waitUntil('m6-queue done', () => store.get(tQueue.id)?.status === 'done' && runner.isIdle())
            assert.equal(mgr.activeOwnerCount(), 0, 'M6-I09 排队完成后 activeOwnerCount 必归零')

            // 2) 立即发送（sendFollowUpNow）→ releaseWaiter('superseded')：零 onFire、零虚假超时、时间线落 superseded
            fireCount = 0
            process.env.AGENTDECK_TURN_IDLE_MS = '5000'
            const tNow = store.create({ title: 'm6-sendnow', prompt: 'run-slow', workdir: dir, backend: backend.id })
            runner.enqueue(tNow)
            await waitUntil('m6-sendnow started', () => emitters.length === 2 && store.get(tNow.id)?.sessionId)
            const resNow = await runner.sendFollowUpNow(tNow.id, { content: 'urgent-override' })
            assert.equal(resNow.ok && resNow.interrupted, true, 'M6-I09 立即发送应成功中断并续聊')
            assert.equal(fireCount, 0, 'M6-I09-CancelNoFalseTimeout 违例：立即发送借道 expire 误调了 onFire')
            const nowMonitors = mgr.list('turn').filter((s) => s.identity.taskId === tNow.id && s.lifecycle === 'ended')
            const supersededEnd = nowMonitors.find((s) => s.end?.exit === 'released' && s.end?.reasonCode === 'superseded')
            assert.ok(supersededEnd, 'M6-I09-DistinctReleaseCause 违例：立即发送旧回合必须以 released/superseded 结束')
            assert.equal(nowMonitors.some((s) => s.end?.exit === 'idle-expired'), false, 'M6-I09-CancelNoFalseTimeout 违例：立即发送绝不得产生 idle-expired')
            const nowEvents = store.readEvents(tNow.id, 0, Number.MAX_SAFE_INTEGER)
            assert.equal(nowEvents.some((e) => e.kind === 'monitor' && e.data?.reasonCode === 'superseded'), true, 'M6-I09-DistinctReleaseCause 违例：时间线必须落 superseded monitor 事件')
            assert.equal(nowEvents.some((e) => (e.text ?? '').includes('回合超时')), false, 'M6-I09-CancelNoFalseTimeout 违例：立即发送不得写入回合超时文案')
            await waitUntil('m6-sendnow replacement', () => emitters.length === 3)
            emitters[2].finish('urgent-done')
            await waitUntil('m6-sendnow done', () => store.get(tNow.id)?.status === 'done' && runner.isIdle())

            // 3) 主动停止（cancel）→ releaseWaiter('user-stop')：零 onFire、与 superseded 原因严格区分
            fireCount = 0
            const tStop = store.create({ title: 'm6-stop', prompt: 'run-stop', workdir: dir, backend: backend.id })
            runner.enqueue(tStop)
            await waitUntil('m6-stop started', () => emitters.length === 4 && store.get(tStop.id)?.sessionId)
            const stopRes = await runner.cancel(tStop.id)
            assert.equal(stopRes.ok, true)
            assert.equal(fireCount, 0, 'M6-I09-CancelNoFalseTimeout 违例：主动停止借道 expire 误调了 onFire')
            const stopMonitors = mgr.list('turn').filter((s) => s.identity.taskId === tStop.id && s.lifecycle === 'ended')
            const userStopEnd = stopMonitors.find((s) => s.end?.exit === 'released' && s.end?.reasonCode === 'user-stop')
            assert.ok(userStopEnd, 'M6-I09-DistinctReleaseCause 违例：主动停止必须以 released/user-stop 结束')
            assert.equal(stopMonitors.some((s) => s.end?.exit === 'idle-expired'), false, 'M6-I09-CancelNoFalseTimeout 违例：主动停止绝不得产生 idle-expired')
            assert.equal(store.readEvents(tStop.id, 0, Number.MAX_SAFE_INTEGER).some((e) => e.kind === 'monitor' && e.data?.reasonCode === 'user-stop'), true, 'M6-I09-DistinctReleaseCause 违例：时间线必须落 user-stop monitor 事件')
            await waitUntil('m6-stop idle', () => runner.isIdle())

            // 4) 真正空转超时 → expireByIdleBudget()：onFire===1、MonitorEnd 为 idle-expired、时间线落 kind:'monitor'
            fireCount = 0
            process.env.AGENTDECK_TURN_IDLE_MS = '120'
            const tExpire = store.create({ title: 'm6-expire', prompt: 'hang-turn', workdir: dir, backend: backend.id })
            runner.enqueue(tExpire)
            await waitUntil('m6-expire failed', () => store.get(tExpire.id)?.status === 'failed' && runner.isIdle())
            assert.equal(fireCount, 1, 'M6-I09 真正空转超时必须调用一次 onFire')
            assert.equal(store.get(tExpire.id)?.failure?.code, 'timeout')
            const expireMon = mgr.list('turn').find((s) => s.identity.taskId === tExpire.id && s.end?.exit === 'idle-expired')
            assert.ok(expireMon, 'M6-I09 真正空转超时必须以 idle-expired 结束')
            assert.equal(store.readEvents(tExpire.id, 0, Number.MAX_SAFE_INTEGER).some((e) => e.kind === 'monitor' && e.data?.exit === 'idle-expired'), true, 'M6-I09 回合空转判死必须落 kind:monitor 结构化事件（§19.1）')
            assert.equal(mgr.activeOwnerCount(), 0)
          } finally {
            await runner.shutdown()
            mgr.dispose('shutdown')
          }
        } finally {
          if (prevIdle === undefined) delete process.env.AGENTDECK_TURN_IDLE_MS
          else process.env.AGENTDECK_TURN_IDLE_MS = prevIdle
          if (prevCap === undefined) delete process.env.AGENTDECK_TURN_TOTAL_CAP_MS
          else process.env.AGENTDECK_TURN_TOTAL_CAP_MS = prevCap
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      await runM6I09SplitReleaseVsExpire()
      console.log('PASS m6-i09-split-release-waiter-vs-expire')

      // M6-2（I03 / I05 / §5.4 / §19.2）：平台心跳与 ZCode process/resourceSample 绝不续命回合预算或绝对上限；
      // 真实进展可跨过空转预算但受 totalMs 绝对总上限约束（pause 冻结、resume 顺延）；post-turn 后台等待自动暂停看门狗不被误杀
      const runM6I03I05HeartbeatAndTotalCap = async ({ RunnerCtor = TaskRunner, ZcodeMod = m6ZcodeMod } = {}) => {
        const prevIdle = process.env.AGENTDECK_TURN_IDLE_MS
        const prevTotal = process.env.AGENTDECK_TURN_TOTAL_CAP_MS
        const prevTurnCap = process.env.AGENTDECK_TURN_CAP_MS
        const prevBgCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
        const dir = await mkdtemp(path.join(temp, 'm6-i03-i05-'))
        try {
          const store = new TaskStore(dir)
          const mgr = new clean.MonitorManager({
            clock: clean.createSystemMonitorClock(),
            hostInstanceId: 'm6-i03-host',
            mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
          })
          // 1) 纯 onHeartbeat() 绝不续命空转看门狗
          const hbBackend = {
            id: 'm6-hb-only', label: 'hb-only', supportsResume: false,
            async probe() { return { ok: true, detail: '' } },
            async start({ events: raw, turn }) {
              const t = setInterval(() => raw.onHeartbeat?.(turn), 30)
              return {
                sessionId: 'hb_only_sess', turnScoped: true,
                async send() {},
                async stop() { clearInterval(t) },
                async close() { clearInterval(t) }
              }
            }
          }
          // 2) 持续有归属进展（onTurnActivity）可跨过 idleMs，但撞到 totalMs 绝对总上限必须 capped
          const activeBackend = {
            id: 'm6-active-cap', label: 'active-cap', supportsResume: false,
            async probe() { return { ok: true, detail: '' } },
            async start({ events: raw, turn }) {
              const t = setInterval(() => raw.onTurnActivity?.('thinking', turn), 35)
              return {
                sessionId: 'active_cap_sess', turnScoped: true,
                async send() {},
                async stop() { clearInterval(t) },
                async close() { clearInterval(t) }
              }
            }
          }
          // 3) 模拟 post-turn 后台等待（零 onHeartbeat，等待 > 3 倍 turnBudgetMs）验证 pauseWatchdog 冻结回合看门狗不被误杀
          const postTurnBackend = {
            id: 'm6-postturn-pause', label: 'postturn-pause', supportsResume: false,
            async probe() { return { ok: true, detail: '' } },
            async start({ events: raw, turn }) {
              let bgCtrl
              setTimeout(() => {
                raw.onBackgroundWait?.({
                  since: Date.now(), canCompleteNow: true, phase: 'post-turn',
                  tasks: [{ taskId: 'bg_pause_1', label: 'long-bg', kind: 'bash', startedAt: Date.now(), lastActivityAt: Date.now() }]
                }, turn)
                bgCtrl = raw.onBackgroundWaitStart?.({
                  since: Date.now(),
                  totalMs: 60_000,
                  tasks: () => [{ taskId: 'bg_pause_1', label: 'long-bg', kind: 'bash', startedAt: Date.now(), lastActivityAt: Date.now() }],
                  onCapped: () => {}
                }, turn)
              }, 20)
              setTimeout(() => {
                bgCtrl?.finish('settled')
                raw.onBackgroundWait?.(null, turn)
                raw.onEvent({ ts: Date.now(), kind: 'final', text: 'POST-TURN-SURVIVED' }, turn)
                raw.onTurnEnd({ ok: true, response: 'POST-TURN-SURVIVED' }, turn)
              }, 420)
              return { sessionId: 'pt_sess', turnScoped: true, async send() {}, async stop() { bgCtrl?.finish('released', 'user-stop') }, async close() {} }
            }
          }
          const zcodeFixture = path.resolve('scripts/fixtures/fake-zcode-app-server-inturn.mjs')
          const zcodeLog = path.join(dir, 'zcode-req.log')
          const zcodeControl = path.join(dir, 'zcode-ctrl')
          process.env.INTURN_REQUEST_LOG = zcodeLog
          process.env.INTURN_CONTROL = zcodeControl
          process.env.INTURN_LATE = '0'
          process.env.INTURN_MODE = 'samples'
          const zcodeBackend = ZcodeMod.createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: zcodeFixture }))

          const runner = new RunnerCtor(store, new Map([
            [hbBackend.id, hbBackend],
            [activeBackend.id, activeBackend],
            [postTurnBackend.id, postTurnBackend],
            ['zcode', zcodeBackend]
          ]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
          try {
            // 1) 纯 onHeartbeat() → 绝不续命
            delete process.env.AGENTDECK_TURN_TOTAL_CAP_MS
            process.env.AGENTDECK_TURN_IDLE_MS = '160'
            const tHb = store.create({ title: 'm6-hb', prompt: 'hb', workdir: dir, backend: hbBackend.id })
            runner.enqueue(tHb)
            const hbSettled = await Promise.race([
              waitUntil('m6-hb timeout', () => store.get(tHb.id)?.status !== 'running' && runner.isIdle(), 1200).then(() => true, () => false),
              sleep(700).then(() => false)
            ])
            assert.equal(hbSettled, true, 'M6-I05-HeartbeatNoRenew 违例：纯 onHeartbeat 续命了回合看门狗导致未超时')
            assert.equal(store.get(tHb.id)?.status, 'failed', 'M6-I05-HeartbeatNoRenew 违例：纯心跳回合必须超时判败')
            const hbMon = mgr.list('turn').find((s) => s.identity.taskId === tHb.id)
            assert.ok(hbMon && hbMon.end?.exit === 'idle-expired', 'M6-I05-HeartbeatNoRenew 违例：纯心跳回合必须以 idle-expired 结束')

            // 2) 持续进展撞上绝对总上限 totalMs → capped（且 pause 冻结、resume 顺延在内核假时钟直测）
            process.env.AGENTDECK_TURN_IDLE_MS = '120'
            process.env.AGENTDECK_TURN_TOTAL_CAP_MS = '260'
            const tCap = store.create({ title: 'm6-total-cap', prompt: 'active', workdir: dir, backend: activeBackend.id })
            runner.enqueue(tCap)
            await waitUntil('m6-total-cap capped', () => store.get(tCap.id)?.status === 'failed' && runner.isIdle(), 2000)
            const capMon = mgr.list('turn').find((s) => s.identity.taskId === tCap.id)
            assert.equal(capMon?.end?.exit, 'capped', 'M6-I03-TotalCapAndPause 违例：持续进展触顶绝对总上限必须以 capped 结束')
            assert.equal(capMon?.end?.reasonCode, 'total-cap')

            // 假时钟验证 pauseWatchdog 冻结 totalMs、resumeWatchdog 顺延（§5.5 / §13 M4）
            {
              const fakeClock = clean.createManualMonitorClock()
              const fakeMgr = new clean.MonitorManager({ clock: fakeClock, hostInstanceId: 'm6-pause-cap', mode: { default: 'enforce' } })
              const k = new m6KernelMod.ExecutionKernel({
                monitorManager: fakeMgr,
                matches: () => true,
                status: () => 'running',
                taskSnapshot: () => ({ status: 'running' }),
                turnBudgetMs: () => 50,
                turnTotalCapMs: () => 100,
                onSessionInstalled: () => {},
                purgeTaskWorkflowState: () => {},
                drainEvents: async () => true,
                composeTurnEvents: () => ({ onEvent() {}, onTurnEnd() {} }),
                retainRetiredSession: () => {},
                registerOrphanLaunchCleanup: async () => {}
              })
              const s = k.idleSentinel('pause-cap')
              let resolved = false
              void s.timeout.then(() => { resolved = true })
              fakeClock.advance(40)
              k.touchWatchdog('pause-cap')
              fakeClock.advance(40)
              k.touchWatchdog('pause-cap')
              k.pauseWatchdog('pause-cap', 'bg-wait')
              fakeClock.advance(500)
              await Promise.resolve()
              assert.equal(resolved, false, 'M6-I03-TotalCapAndPause 违例：pauseWatchdog 期间必须冻结 totalMs')
              k.resumeWatchdog('pause-cap', 'bg-wait')
              fakeClock.advance(19)
              await Promise.resolve()
              assert.equal(resolved, false, 'M6-I03-TotalCapAndPause 违例：resumeWatchdog 必须顺延剩余 20ms totalMs')
              fakeClock.advance(1)
              const r = await s.timeout
              assert.equal(r.ok, false)
              assert.equal(r.error?.includes('总时长上限'), true, 'M6-I03-TotalCapAndPause 违例：恢复顺延后必须在精确总上限触顶')
              fakeMgr.dispose('shutdown')
            }

            // 3) post-turn 后台等待零心跳 > 3 倍 turnBudgetMs 绝不被回合看门狗误杀
            delete process.env.AGENTDECK_TURN_TOTAL_CAP_MS
            process.env.AGENTDECK_TURN_IDLE_MS = '120'
            const tPost = store.create({ title: 'm6-postturn', prompt: 'pt', workdir: dir, backend: postTurnBackend.id })
            runner.enqueue(tPost)
            await waitUntil('m6-postturn done', () => store.get(tPost.id)?.status !== 'running' && runner.isIdle(), 3000)
            assert.equal(store.get(tPost.id)?.status, 'done', `M6-I05-PostTurnPauseNoKill 违例：post-turn 等待期回合看门狗未暂停导致误杀 (got ${store.get(tPost.id)?.status}: ${store.get(tPost.id)?.error})`)
            assert.equal(store.get(tPost.id)?.result, 'POST-TURN-SURVIVED')

            // 4) ZCode process/resourceSample 持续推送绝不续命宿主看门狗，且托管回合由宿主唯一裁决（200ms 适配器 cap 不得抢跑）
            process.env.AGENTDECK_TURN_CAP_MS = '200'
            process.env.AGENTDECK_TURN_IDLE_MS = '320'
            process.env.AGENTDECK_BG_WAIT_CAP_MS = '5000'
            const tZcode = store.create({ title: 'm6-zcode-sample', prompt: 'INITIAL', workdir: dir, backend: 'zcode' })
            runner.enqueue(tZcode)
            await waitUntil('m6-zcode initial done', () => store.get(tZcode.id)?.status === 'done' && runner.isIdle(), 8000)
            const fu = await runner.followUp(tZcode.id, 'WAIT-IN-TURN', { wait: false })
            assert.equal(fu.ok, true)
            const zSettled = await Promise.race([
              waitUntil('m6-zcode sample timeout', () => store.get(tZcode.id)?.status === 'failed' && runner.isIdle(), 3000).then(() => true, () => false),
              sleep(2500).then(() => false)
            ])
            assert.equal(zSettled, true, 'M6-I05-ZcodeResourceSampleNoRenew 违例：process/resourceSample 续命了宿主回合看门狗')
            assert.equal(store.get(tZcode.id)?.error?.includes('回合超时'), true, `M6-I05-ZcodeResourceSampleNoRenew 违例：托管 ZCode 应由宿主统一裁决超时而非适配器抢跑 (got ${store.get(tZcode.id)?.error})`)
            assert.equal(mgr.list('turn').filter((s) => s.identity.taskId === tZcode.id && s.target.id.startsWith('adapter:')).length, 0, 'M6-RT-SingleAdjudicator 违例：托管 ZCode 不得开第二个 adapter:* owner')
            assert.equal(mgr.activeOwnerCount(), 0)
          } finally {
            await runner.shutdown()
            mgr.dispose('shutdown')
          }
        } finally {
          if (prevIdle === undefined) delete process.env.AGENTDECK_TURN_IDLE_MS
          else process.env.AGENTDECK_TURN_IDLE_MS = prevIdle
          if (prevTotal === undefined) delete process.env.AGENTDECK_TURN_TOTAL_CAP_MS
          else process.env.AGENTDECK_TURN_TOTAL_CAP_MS = prevTotal
          if (prevTurnCap === undefined) delete process.env.AGENTDECK_TURN_CAP_MS
          else process.env.AGENTDECK_TURN_CAP_MS = prevTurnCap
          if (prevBgCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
          else process.env.AGENTDECK_BG_WAIT_CAP_MS = prevBgCap
          delete process.env.INTURN_REQUEST_LOG
          delete process.env.INTURN_CONTROL
          delete process.env.INTURN_LATE
          delete process.env.INTURN_MODE
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      await runM6I03I05HeartbeatAndTotalCap()
      console.log('PASS m6-i03-i05-heartbeat-and-total-cap')

      // M6-3（I11 / §15 唯一延后项 usage-before-close 正式闭环）：
      // ① createTurnEvents 终态四步顺序（① 批提交落盘 usage→final → ② router.closeTurn → ③ onTurnEnd → ④ resolveResume）
      // ② 真实 ZCode 适配器 usage 必须在 handleTurnEnd 关门之前发出并完整落盘
      const runM6I11UsageBeforeClose = async ({ TurnEventsMod = m6TurnEventsMod, ZcodeMod = m6ZcodeMod, RunnerCtor = TaskRunner } = {}) => {
        const dir = await mkdtemp(path.join(temp, 'm6-i11-'))
        try {
          // 1) createTurnEvents 四步顺序与 usage 持久提交先于关闭回合路由
          {
            const store = new TaskStore(dir)
            const task = store.create({ title: 'm6-i11-te', prompt: 'p', workdir: dir, backend: 'fake' })
            const claim = { taskId: task.id, runId: 'run_i11_1', owner: { pid: process.pid, instance: 'm6-i11', token: 'tok_i11' } }
            store.update(task.id, { status: 'running', runId: claim.runId, executionOwner: claim.owner })
            const pump = new m6EventPumpMod.EventPump()
            const router = new m6RouterMod.SessionTurnRouter()
            const kernel = new m6KernelMod.ExecutionKernel({
              matches: (id, expected) => store.matches(id, expected),
              status: (id) => store.get(id)?.status,
              taskSnapshot: (id) => { const t = store.get(id); return t ? { status: t.status, runId: t.runId, executionOwner: t.executionOwner } : undefined },
              turnBudgetMs: () => 5_000,
              onSessionInstalled: () => {},
              purgeTaskWorkflowState: () => {},
              drainEvents: (id, ms) => pump.close(id, ms),
              composeTurnEvents: TurnEventsMod.createTurnEvents({
                stagePendingEvents: (id, turnId, runId, events, expected, openedAt) => store.stagePendingEvents(id, turnId, runId, events, expected, openedAt),
                appendEvents: (id, events, expected) => store.appendEvents(id, events, expected),
                clearPendingEvents: (id, turnId) => store.clearPendingEvents(id, turnId),
                taskOf: (id) => store.get(id),
                updateIf: (id, expected, patch) => store.updateIf(id, expected, patch),
                lifecycle: (id) => kernel.lifecycle(id),
                isCurrentRun: (c) => kernel.isCurrentRun(c),
                claimOf: (id) => kernel.claimOf(id),
                touchWatchdog: (id) => kernel.touchWatchdog(id),
                onWatchdogHeartbeat: (id) => kernel.recordWatchdogHeartbeat(id),
                sniffDelegates: () => {},
                observeToolCall: () => {},
                pushEvent: () => {},
                pushTask: () => {},
                askPermission: async () => ({ decision: 'deny' }),
                isCancelling: () => false,
                isShuttingDown: () => false,
                register: (b, id) => pump.register(b, id),
                revoke: (b) => pump.revoke(b),
                forget: (b) => pump.forget(b)
              }),
              retainRetiredSession: () => {},
              registerOrphanLaunchCleanup: async () => {}
            })
            kernel.setClaim(task.id, claim)
            const order = []
            const origCloseTurn = router.closeTurn.bind(router)
            router.closeTurn = (id) => { order.push('2:closeTurn'); return origCloseTurn(id) }
            let onTurnEndEvents = []
            let onTurnEndHasOpen = true
            const gen = kernel.bumpTurnGen(task.id)
            const turn = kernel.openTurn(task.id, router, claim, gen, undefined, () => {
              order.push('3:onTurnEnd')
              onTurnEndHasOpen = router.hasOpenTurn()
              onTurnEndEvents = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER)
            })
            const life = kernel.lifecycle(task.id)
            const resumeP = new Promise((resolve) => {
              life.registerResume(turn.token, (res) => { order.push('4:resolveResume'); resolve(res) })
            })
            const origAppend = store.appendEvents.bind(store)
            store.appendEvents = (...args) => {
              const committed = origAppend(...args)
              if (committed.some((e) => e.kind === 'usage')) order.push('1:commit-usage')
              return committed
            }
            // 在 100ms batcher 尚未 flush 前连续入队 usage → final 并立即 onTurnEnd
            turn.events.onEvent({ ts: Date.now(), kind: 'usage', data: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } })
            turn.events.onEvent({ ts: Date.now(), kind: 'final', text: 'FOUR-STEP-OK' })
            turn.events.onTurnEnd({ ok: true, response: 'FOUR-STEP-OK' })
            const res = await resumeP
            assert.equal(res.ok, true)
            assert.equal(onTurnEndHasOpen, false, 'M6-I11-TurnEventsFourStepOrder 违例：onTurnEnd 投递前必须先关闭回合路由')
            const usageIdx = onTurnEndEvents.findIndex((e) => e.kind === 'usage')
            const finalIdx = onTurnEndEvents.findIndex((e) => e.kind === 'final')
            assert.equal(usageIdx >= 0 && finalIdx >= 0 && onTurnEndEvents[usageIdx].seq < onTurnEndEvents[finalIdx].seq, true,
              `M6-I11-TurnEventsFourStepOrder 违例：onTurnEnd 投递前 usage 必须先于 final 持久落盘 (events=${JSON.stringify(onTurnEndEvents.map((e) => [e.seq, e.kind]))})`)
            assert.deepEqual(order.slice(0, 4), ['1:commit-usage', '2:closeTurn', '3:onTurnEnd', '4:resolveResume'],
              `M6-I11-TurnEventsFourStepOrder 违例：终态四步顺序被破坏 (got ${order.join(' -> ')})`)
          }

          // 2) 真实 ZCode 适配器（turn.terminal）+ TaskRunner：usage 必须在 handleTurnEnd 前发射并落盘在 final 之前
          {
            const prevScenario = process.env.FAKE_SCENARIO
            const prevTurnCap = process.env.AGENTDECK_TURN_CAP_MS
            process.env.FAKE_SCENARIO = 'terminal-new-shape'
            process.env.AGENTDECK_TURN_CAP_MS = '3000'
            const zDir = await mkdtemp(path.join(dir, 'zcode-i11-'))
            try {
              const store = new TaskStore(zDir)
              const fixture = path.resolve('scripts/fixtures/fake-zcode-app-server.mjs')
              const backend = ZcodeMod.createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixture }))
              const runner = new RunnerCtor(store, new Map([['zcode', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
              try {
                const task = store.create({ title: 'm6-i11-zcode', prompt: 'hi', workdir: zDir, backend: 'zcode' })
                runner.enqueue(task)
                await waitUntil('m6-i11-zcode done', () => store.get(task.id)?.status === 'done' && runner.isIdle(), 8000)
                const evs = store.readEvents(task.id, 0, Number.MAX_SAFE_INTEGER)
                const uIdx = evs.findIndex((e) => e.kind === 'usage')
                const fIdx = evs.findIndex((e) => e.kind === 'final')
                assert.equal(uIdx >= 0 && fIdx >= 0 && evs[uIdx].seq < evs[fIdx].seq, true,
                  `M6-I11-ZcodeUsageBeforeClose 违例：ZCode 终态必须在关门/final 前完整落盘 usage (events=${JSON.stringify(evs.map((e) => [e.seq, e.kind]))})`)
                assert.equal((store.get(task.id)?.usage?.totalTokens ?? 0) >= 42, true,
                  `M6-I11-ZcodeUsageBeforeClose 违例：任务用量聚合丢失 (got ${JSON.stringify(store.get(task.id)?.usage)})`)
              } finally {
                await runner.shutdown()
              }
            } finally {
              if (prevScenario === undefined) delete process.env.FAKE_SCENARIO
              else process.env.FAKE_SCENARIO = prevScenario
              if (prevTurnCap === undefined) delete process.env.AGENTDECK_TURN_CAP_MS
              else process.env.AGENTDECK_TURN_CAP_MS = prevTurnCap
            }
          }
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      await runM6I11UsageBeforeClose()
      console.log('PASS m6-i11-usage-before-close-and-four-steps')

      // M6-4（I13 / §2.2 / §8）：单裁决者、tool-call 子监测清理、在途降级、totalMs=0 同步到期、cli-common pause/detach、
      // sendChildSummaryTurn 与 ZCode 回合静默监测零泄漏
      const runM6I13SingleAdjudicatorAndZeroLeak = async ({
        KernelMod = m6KernelMod,
        CliCommonMod = m6CliCommonMod,
        TurnEventsMod = m6TurnEventsMod,
        RunnerCtor = TaskRunner,
        ZcodeMod = m6ZcodeMod
      } = {}) => {
        const dir = await mkdtemp(path.join(temp, 'm6-i13-'))
        try {
          // 1) ExecutionKernel：具名工具（含冒号 id）启动未结束时遭遇取消 / 在途降级 / totalMs=0 同步到期，activeOwnerCount 必归零
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({
              clock, hostInstanceId: 'm6-i13-kernel',
              mode: { default: 'off', kinds: { turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const k = new KernelMod.ExecutionKernel({
              monitorManager: mgr,
              matches: () => true,
              status: () => 'running',
              taskSnapshot: () => ({ status: 'running' }),
              turnBudgetMs: (id) => id === 'sync-zero' ? 0 : 100,
              turnTotalCapMs: (id) => id === 'sync-zero' ? 0 : 1000,
              onSessionInstalled: () => {},
              purgeTaskWorkflowState: () => {},
              drainEvents: async () => true,
              composeTurnEvents: () => ({ onEvent() {}, onTurnEnd() {} }),
              retainRetiredSession: () => {},
              registerOrphanLaunchCleanup: async () => {}
            })
            // 1a) 带冒号 toolId 正常 started → result 结算 + 遗留未结束工具随 releaseWaiter 归零
            const s1 = k.idleSentinel('t1')
            k.observeWatchdogTool('t1', { phase: 'started', toolId: 'mcp:agentdeck:1' })
            k.observeWatchdogTool('t1', { phase: 'started', toolId: 'mcp:agentdeck:2' })
            assert.equal(mgr.activeOwnerCount(), 3, 'turn + 2 tool-call 均在途')
            k.observeWatchdogTool('t1', { phase: 'result', toolId: 'mcp:agentdeck:1' })
            assert.equal(mgr.activeOwnerCount(), 2, '带冒号 toolId 结算后归还 1 槽')
            k.releaseWaiter('t1', 'user-stop')
            await s1.timeout
            assert.equal(mgr.activeOwnerCount(), 0, 'M6-I13-ToolsAndDowngradeNoLeak 违例：回合释放后遗留 tool-call owner 泄漏')
            assert.equal(clock.pending(), 0)

            // 1b) 在途 setMode 降级（turn: enforce → shadow）不仅清理投影与 tool-call owner，更必须以非超时结果兑现 sentinel.timeout（防永挂漏槽）；
            // 而关机 dispose('shutdown') 保持不兑现裸 sentinel 的基线契约（S03-shutdown / I2.3）
            let downgradeFired = 0
            const s2 = k.idleSentinel('t2', () => { downgradeFired++ })
            k.observeWatchdogTool('t2', { phase: 'started', toolId: 'tool-hanging' })
            assert.equal(mgr.activeOwnerCount(), 2)
            mgr.setMode({ default: 'off', kinds: { turn: 'shadow', 'tool-call': 'enforce' } })
            await flushMicrotasks(8)
            assert.equal(k.turnWatchdogs.has('t2'), false, 'M6-I13-ToolsAndDowngradeNoLeak 违例：turn 降级后 turnWatchdogs 残留死记录')
            assert.equal(mgr.activeOwnerCount(), 0, 'M6-I13-ToolsAndDowngradeNoLeak 违例：turn 降级后未释放关联 tool-call owner')
            const r2 = await Promise.race([s2.timeout, sleep(250).then(() => null)])
            assert.ok(r2 && r2.ok === false && r2.error === '回合等待已释放', `M6-RT-DowngradeResolvesWaiter 违例：在途降级未以非超时结果兑现 sentinel.timeout (got ${JSON.stringify(r2)})`)
            assert.equal(downgradeFired, 0, 'M6-RT-DowngradeResolvesWaiter 违例：在途降级不得调 onFire')

            // 1c) totalMs=0 同步到期不反插死记录进 turnWatchdogs
            mgr.setMode({ default: 'off', kinds: { turn: 'enforce', 'tool-call': 'enforce' } })
            const sZero = k.idleSentinel('sync-zero')
            assert.equal(k.turnWatchdogs.has('sync-zero'), false, 'M6-I13-ToolsAndDowngradeNoLeak 违例：同步到期反插死记录')
            assert.equal((await sZero.timeout).ok, false)
            assert.equal(mgr.activeOwnerCount(), 0)

            // 1d) 外部 dispose('shutdown') 清理投影与 owner，但不兑现裸 sentinel（维持 S03-shutdown / I2.3 基线）
            const sShut = k.idleSentinel('t-shut')
            let shutResolved = false
            void sShut.timeout.then(() => { shutResolved = true })
            mgr.dispose('shutdown')
            await flushMicrotasks(8)
            assert.equal(k.turnWatchdogs.has('t-shut'), false)
            assert.equal(shutResolved, false, 'S03-shutdown / I2.3：shutdown 边界不得兑现裸 sentinel')
          }

          // 2) cli-common.ts runCliJsonl：接入 MonitorManager，pauseIdle 冻结空转、resumeIdle 恢复后精确触发超时；detach 释放监测且绝不杀子进程
          {
            const cliClock = clean.createManualMonitorClock()
            const cliMgr = new clean.MonitorManager({
              clock: cliClock,
              hostInstanceId: 'm6-i13-cli',
              mode: { default: 'off', kinds: { turn: 'enforce' } }
            })
            try {
            const cliPause = CliCommonMod.runCliJsonl({
              command: process.execPath, prefixArgs: [],
              args: ['-e', 'setInterval(() => {}, 1000)'],
              cwd: dir, idleTimeoutMs: 120, onLine() {},
              monitorManager: cliMgr,
              monitorIdentity: { taskId: 'cli-pause-task', runId: 'cli-pause-run' },
              monitorTargetId: 'pause-case'
            })
            try {
              let exitedEarly = false
              void cliPause.exited.then(() => { exitedEarly = true })
              assert.equal(cliMgr.activeOwnerCount(), 1, 'M6-I13-CliJsonlPauseDetach 违例：runCliJsonl 未在宿主 MonitorManager 登记 owner')
              cliPause.pauseIdle()
              cliClock.advance(500)
              assert.equal(cliMgr.activeOwnerCount(), 1, 'M6-I13-CliJsonlPauseDetach 违例：pauseIdle 未冻结一次性 CLI 空转监测')
              assert.equal(exitedEarly, false, 'M6-I13-CliJsonlPauseDetach 违例：pauseIdle 冻结期间进程不应退出')
              cliPause.resumeIdle()
              cliClock.advance(119)
              assert.equal(cliMgr.activeOwnerCount(), 1, 'M6-I13-CliJsonlPauseDetach 违例：resumeIdle 顺延预算未满前不应触发')
              cliClock.advance(1)
              assert.equal(cliMgr.activeOwnerCount(), 0, 'M6-I13-CliJsonlPauseDetach 违例：resumeIdle 后预算到期未结算 owner')
              const pauseRes = await Promise.race([cliPause.exited, sleep(3000).then(() => null)])
              assert.ok(pauseRes && pauseRes.timedOut === true, 'M6-I13-CliJsonlPauseDetach 违例：resumeIdle 后未在预算到期触发空转超时')
            } finally {
              await cliPause.kill().catch(() => {})
            }

            const cliDetach = CliCommonMod.runCliJsonl({
              command: process.execPath, prefixArgs: [],
              args: ['-e', 'setInterval(() => {}, 1000)'],
              cwd: dir, idleTimeoutMs: 120, onLine() {},
              monitorManager: cliMgr,
              monitorIdentity: { taskId: 'cli-detach-task', runId: 'cli-detach-run' },
              monitorTargetId: 'detach-case'
            })
            const pid = cliDetach.child.pid
            assert.ok(pid && pid > 0)
            assert.equal(cliMgr.activeOwnerCount(), 1)
            try {
              cliDetach.detach()
              assert.equal(cliDetach.isDetached(), true)
              assert.equal(cliMgr.activeOwnerCount(), 0, 'M6-I13-CliJsonlPauseDetach 违例：detach 后泄漏了 CLI 监测 owner')
              cliClock.advance(500)
              const detachExitedEarly = await Promise.race([
                cliDetach.exited.then(() => true),
                sleep(600).then(() => false)
              ])
              assert.equal(detachExitedEarly, false, 'M6-I13-CliJsonlPauseDetach 违例：detach 违规杀死了后台子进程')
              let alive = false
              try { process.kill(pid, 0); alive = true } catch { alive = false }
              assert.equal(alive, true, 'M6-I13-CliJsonlPauseDetach 违例：detach 违规杀死了后台子进程')
            } finally {
              try { process.kill(pid, 'SIGKILL') } catch {}
            }
            } finally {
              cliMgr.dispose('shutdown')
            }
          }

          // 3) turn-events.ts onRevokeRegister 兜底释放适配器回合监测 + ZCode send() 经宿主 MonitorManager 裁决零泄漏
          {
            const store = new TaskStore(dir)
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({
              clock, hostInstanceId: 'm6-i13-revoke',
              mode: { default: 'off', kinds: { turn: 'enforce' } }
            })
            const task = store.create({ title: 'm6-revoke-mon', prompt: 'p', workdir: dir, backend: 'fake' })
            const claim = { taskId: task.id, runId: 'run_rev_1' }
            store.update(task.id, { status: 'running', runId: claim.runId })
            const pump = new m6EventPumpMod.EventPump()
            const router = new m6RouterMod.SessionTurnRouter()
            const kernel = new KernelMod.ExecutionKernel({
              monitorManager: mgr,
              matches: (id, expected) => store.matches(id, expected),
              status: (id) => store.get(id)?.status,
              taskSnapshot: (id) => { const t = store.get(id); return t ? { status: t.status, runId: t.runId, executionOwner: t.executionOwner } : undefined },
              turnBudgetMs: () => 5000,
              onSessionInstalled: () => {},
              purgeTaskWorkflowState: () => {},
              drainEvents: (id, ms) => pump.close(id, ms),
              composeTurnEvents: TurnEventsMod.createTurnEvents({
                stagePendingEvents: (id, turnId, runId, events, expected, openedAt) => store.stagePendingEvents(id, turnId, runId, events, expected, openedAt),
                appendEvents: (id, events, expected) => store.appendEvents(id, events, expected),
                clearPendingEvents: (id, turnId) => store.clearPendingEvents(id, turnId),
                taskOf: (id) => store.get(id),
                updateIf: (id, expected, patch) => store.updateIf(id, expected, patch),
                lifecycle: (id) => kernel.lifecycle(id),
                isCurrentRun: (c) => kernel.isCurrentRun(c),
                claimOf: (id) => kernel.claimOf(id),
                touchWatchdog: (id) => kernel.touchWatchdog(id),
                onWatchdogHeartbeat: (id) => kernel.recordWatchdogHeartbeat(id),
                onTurnMonitorStart: (taskId, req, c, stamp) => m6TurnSettleMod.openTurnSettleMonitor(req, {
                  manager: mgr, identity: { taskId, runId: c.runId, turnId: stamp.id }, targetId: `adapter:${req.scope}:${stamp.id}`
                }),
                sniffDelegates: () => {},
                observeToolCall: () => {},
                pushEvent: () => {},
                pushTask: () => {},
                askPermission: async () => ({ decision: 'deny' }),
                isCancelling: () => false,
                isShuttingDown: () => false,
                register: (b, id) => pump.register(b, id),
                revoke: (b) => pump.revoke(b),
                forget: (b) => pump.forget(b)
              }),
              retainRetiredSession: () => {},
              registerOrphanLaunchCleanup: async () => {}
            })
            kernel.setClaim(task.id, claim)
            const gen = kernel.bumpTurnGen(task.id)
            const turn = kernel.openTurn(task.id, router, claim, gen, undefined)
            const ctrl = turn.events.onTurnMonitorStart?.({ scope: 'zcode-send', idleMs: 500, onTimeout: () => {} })
            assert.ok(ctrl, 'M6-I13-ZcodeTurnMonitor 违例：onTurnMonitorStart 应挂载宿主监测器')
            assert.equal(mgr.activeOwnerCount(), 1)
            router.abandonTurn(turn.stamp.id)
            assert.equal(mgr.activeOwnerCount(), 0, 'M6-I13-ZcodeTurnMonitor 违例：回合作废未兜底释放适配器回合监测导致 owner 泄漏')
            mgr.dispose('shutdown')
          }

          // 4) sendChildSummaryTurn 接入宿主 MonitorManager：正常收口与超时收口均零泄漏
          {
            const sDir = await mkdtemp(path.join(dir, 'summary-'))
            const store = new TaskStore(sDir)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-i13-summary',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const backend = {
              id: 'm6-sum', label: 'sum', supportsResume: true,
              async probe() { return { ok: true, detail: '' } },
              async start({ events: raw, turn }) {
                setTimeout(() => {
                  raw.onEvent({ ts: Date.now(), kind: 'final', text: 'CHILD-DONE' }, turn)
                  raw.onTurnEnd({ ok: true, response: 'CHILD-DONE' }, turn)
                }, 10)
                return {
                  sessionId: 'sum_sess_1', turnScoped: true,
                  async send(_c, nextTurn) {
                    setTimeout(() => raw.onTurnEnd({ ok: true, response: 'SUMMARY-OK' }, nextTurn), 10)
                  },
                  async stop() {},
                  async close() {}
                }
              }
            }
            const runner = new RunnerCtor(store, new Map([[backend.id, backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            try {
              const child = store.create({ title: 'sum-child', prompt: 'work', workdir: sDir, backend: backend.id })
              runner.enqueue(child)
              await waitUntil('sum-child done', () => store.get(child.id)?.status === 'done' && runner.isIdle())
              const sumRes = await runner.sendChildSummaryTurn(child.id, 'summarize')
              assert.equal(sumRes?.ok && sumRes.response === 'SUMMARY-OK', true)
              assert.equal(mgr.activeOwnerCount(), 0, 'M6-I13-SummaryTurnMonitor 违例：sendChildSummaryTurn 结束后泄漏了监测 owner')
              assert.equal(runner.isIdle(), true, 'M6-I13-SummaryTurnMonitor 违例：sendChildSummaryTurn 结束后 runner.isIdle() 卡死为 false')
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
            }
          }

          // 5) ZCode 真实 send() 经宿主 MonitorManager 正常结束与静默超时均零 owner 泄漏
          {
            const prevScenario = process.env.FAKE_SCENARIO
            const prevCap = process.env.AGENTDECK_TURN_CAP_MS
            process.env.FAKE_SCENARIO = 'terminal-new-shape'
            process.env.AGENTDECK_TURN_CAP_MS = '2000'
            const zDir = await mkdtemp(path.join(dir, 'zcode-mon-'))
            try {
              const store = new TaskStore(zDir)
              const mgr = new clean.MonitorManager({
                clock: clean.createSystemMonitorClock(),
                hostInstanceId: 'm6-i13-zcode',
                mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
              })
              const backend = ZcodeMod.createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: path.resolve('scripts/fixtures/fake-zcode-app-server.mjs') }))
              const runner = new RunnerCtor(store, new Map([['zcode', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
              try {
                const task = store.create({ title: 'm6-zcode-mon', prompt: 'hi', workdir: zDir, backend: 'zcode' })
                runner.enqueue(task)
                await waitUntil('m6-zcode-mon first done', () => store.get(task.id)?.status === 'done' && runner.isIdle(), 8000)
                const fu = await runner.followUp(task.id, 'second turn')
                assert.equal(fu.ok, true)
                assert.equal(mgr.activeOwnerCount(), 0, 'M6-I13-ZcodeTurnMonitor 违例：ZCode send() 完成后泄漏了监测 owner')
                assert.equal(mgr.list('turn').filter((s) => s.identity.taskId === task.id && s.target.id.startsWith('adapter:')).length, 0, 'M6-RT-SingleAdjudicator 违例：托管 ZCode send() 不得另开 adapter:* 第二个 owner')
                assert.equal(mgr.list('turn').filter((s) => s.identity.taskId === task.id && s.target.id === task.id).length >= 2, true, 'M6-I13-ZcodeTurnMonitor 违例：托管 ZCode 回合应由宿主唯一 turn owner 护送')
              } finally {
                await runner.shutdown()
                mgr.dispose('shutdown')
              }
            } finally {
              if (prevScenario === undefined) delete process.env.FAKE_SCENARIO
              else process.env.FAKE_SCENARIO = prevScenario
              if (prevCap === undefined) delete process.env.AGENTDECK_TURN_CAP_MS
              else process.env.AGENTDECK_TURN_CAP_MS = prevCap
            }
          }
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      await runM6I13SingleAdjudicatorAndZeroLeak()
      console.log('PASS m6-i13-single-adjudicator-cli-zcode-tools-slots')

      // M6-5（I14 运行路径同毫秒排列组合，正式补齐 §14.2 缺的那一半）：
      // 1) 真实终态 → 看门狗截止；2) 看门狗截止 → 迟到终态；3) 取消 → 旧终态 → 新回合启动；4) 新看门狗已武装 → 旧 sentinel.cancel()
      const runM6I14RuntimeSameMsPermutations = async ({ KernelMod = m6KernelMod } = {}) => {
        const dir = await mkdtemp(path.join(temp, 'm6-i14-'))
        try {
          const store = new TaskStore(dir)
          const makeEnv = () => {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm6-i14', mode: { default: 'enforce' } })
            const pump = new m6EventPumpMod.EventPump()
            const stops = []
            const kernel = new KernelMod.ExecutionKernel({
              monitorManager: mgr,
              matches: (id, expected) => store.matches(id, expected),
              status: (id) => store.get(id)?.status,
              taskSnapshot: (id) => { const t = store.get(id); return t ? { status: t.status, runId: t.runId, executionOwner: t.executionOwner } : undefined },
              turnBudgetMs: () => 100,
              turnTotalCapMs: () => 1000,
              onSessionInstalled: () => {},
              purgeTaskWorkflowState: () => {},
              drainEvents: (id, ms) => pump.close(id, ms),
              composeTurnEvents: m6TurnEventsMod.createTurnEvents({
                stagePendingEvents: (id, turnId, runId, events, expected, openedAt) => store.stagePendingEvents(id, turnId, runId, events, expected, openedAt),
                appendEvents: (id, events, expected) => store.appendEvents(id, events, expected),
                clearPendingEvents: (id, turnId) => store.clearPendingEvents(id, turnId),
                taskOf: (id) => store.get(id),
                updateIf: (id, expected, patch) => store.updateIf(id, expected, patch),
                lifecycle: (id) => kernel.lifecycle(id),
                isCurrentRun: (c) => kernel.isCurrentRun(c),
                claimOf: (id) => kernel.claimOf(id),
                touchWatchdog: (id) => kernel.touchWatchdog(id),
                onWatchdogHeartbeat: (id) => kernel.recordWatchdogHeartbeat(id),
                sniffDelegates: () => {},
                observeToolCall: () => {},
                pushEvent: () => {},
                pushTask: () => {},
                askPermission: async () => ({ decision: 'deny' }),
                isCancelling: () => false,
                isShuttingDown: () => false,
                register: (b, id) => pump.register(b, id),
                revoke: (b) => pump.revoke(b),
                forget: (b) => pump.forget(b)
              }),
              retainRetiredSession: () => {},
              registerOrphanLaunchCleanup: async () => {}
            })
            return { clock, mgr, pump, kernel, stops }
          }

          // 排列 1：同毫秒 t=100 真实终态 → 截止：终态胜出、零 onFire、零 stop
          {
            const { clock, mgr, kernel, stops } = makeEnv()
            const task = store.create({ title: 'p1', prompt: 'p', workdir: dir, backend: 'fake' })
            const claim = { taskId: task.id, runId: 'r_p1' }
            store.update(task.id, { status: 'running', runId: claim.runId })
            kernel.setClaim(task.id, claim)
            const router = new m6RouterMod.SessionTurnRouter()
            const gen = kernel.bumpTurnGen(task.id)
            let onFire = 0
            const sentinel = kernel.idleSentinel(task.id, () => { onFire++ })
            kernel.installSession({
              taskId: task.id, router, generation: gen, workdir: dir,
              session: { sessionId: 's_p1', turnScoped: true, async send() {}, async stop() { stops.push('p1') }, async close() {} }
            })
            let turnResult
            const turn = kernel.openTurn(task.id, router, claim, gen, 's_p1', (r) => { turnResult = r; sentinel.cancel() })
            clock.advance(99)
            turn.events.onEvent({ ts: 99, kind: 'usage', data: { totalTokens: 7 } })
            turn.events.onEvent({ ts: 100, kind: 'final', text: 'TERMINAL-WINS' })
            turn.events.onTurnEnd({ ok: true, response: 'TERMINAL-WINS' })
            await flushMicrotasks(12)
            clock.advance(1)
            assert.equal(turnResult?.ok && turnResult.response === 'TERMINAL-WINS', true, 'M6-I14 排列 1 终态应胜出')
            assert.equal(onFire, 0, 'M6-I14 排列 1 不得触发 onFire')
            assert.equal(stops.length, 0, 'M6-I14 排列 1 不得停会话')
            assert.equal(mgr.activeOwnerCount(), 0)
            mgr.dispose('shutdown')
          }

          // 排列 2：同毫秒 t=100 截止 → 迟到终态：截止胜出、迟到终态被换代门禁丢弃
          {
            const { clock, mgr, kernel, stops } = makeEnv()
            const task = store.create({ title: 'p2', prompt: 'p', workdir: dir, backend: 'fake' })
            const claim = { taskId: task.id, runId: 'r_p2' }
            store.update(task.id, { status: 'running', runId: claim.runId })
            kernel.setClaim(task.id, claim)
            const router = new m6RouterMod.SessionTurnRouter()
            const gen = kernel.bumpTurnGen(task.id)
            let onFire = 0
            const sentinel = kernel.idleSentinel(task.id, () => { onFire++ })
            kernel.installSession({
              taskId: task.id, router, generation: gen, workdir: dir,
              session: { sessionId: 's_p2', turnScoped: true, async send() {}, async stop() { stops.push('p2') }, async close() {} }
            })
            let turnResult
            const turn = kernel.openTurn(task.id, router, claim, gen, 's_p2', (r) => { turnResult = r })
            clock.advance(100)
            // 同毫秒迟到终态到达：已被 bumpTurnGen 隔离
            turn.events.onEvent({ ts: 100, kind: 'final', text: 'LATE-TERMINAL' })
            turn.events.onTurnEnd({ ok: true, response: 'LATE-TERMINAL' })
            const res = await sentinel.timeout
            await flushMicrotasks(12)
            assert.equal(res.ok, false)
            assert.equal(res.error?.includes('回合超时'), true, 'M6-I14 排列 2 截止应胜出')
            assert.equal(onFire, 1)
            assert.equal(stops.length, 1)
            assert.equal(turnResult, undefined, 'M6-I14 排列 2 迟到终态不得投递')
            assert.equal(mgr.activeOwnerCount(), 0)
            mgr.dispose('shutdown')
          }

          // 排列 3：同毫秒 t=50 取消（releaseWaiter）→ 旧终态 → 新回合启动：取消胜出、旧终态被隔离、新看门狗保持武装
          {
            const { clock, mgr, kernel } = makeEnv()
            const task = store.create({ title: 'p3', prompt: 'p', workdir: dir, backend: 'fake' })
            const claim1 = { taskId: task.id, runId: 'r_p3_1' }
            store.update(task.id, { status: 'running', runId: claim1.runId })
            kernel.setClaim(task.id, claim1)
            const router = new m6RouterMod.SessionTurnRouter()
            const gen1 = kernel.bumpTurnGen(task.id)
            let oldFired = 0
            const s1 = kernel.idleSentinel(task.id, () => { oldFired++ })
            let oldTurnEndCalled = false
            const turn1 = kernel.openTurn(task.id, router, claim1, gen1, undefined, () => { oldTurnEndCalled = true })
            clock.advance(50)
            kernel.sweepTaskExecutionState(task.id, { watchdog: 'release', watchdogReleaseCause: 'user-stop', invalidateTurns: true, claim: true })
            turn1.events.onTurnEnd({ ok: true, response: 'STALE-P3' })
            // 同毫秒启动新回合
            const claim2 = { taskId: task.id, runId: 'r_p3_2' }
            store.update(task.id, { status: 'running', runId: claim2.runId })
            kernel.setClaim(task.id, claim2)
            let newFired = 0
            const s2 = kernel.idleSentinel(task.id, () => { newFired++ })
            const r1 = await s1.timeout
            await flushMicrotasks(12)
            assert.equal(r1.ok, false)
            assert.equal(r1.error?.includes('回合超时'), false, 'M6-I14 排列 3 取消释放不得返回回合超时')
            assert.equal(oldFired, 0)
            assert.equal(oldTurnEndCalled, false, 'M6-I14 排列 3 旧终态必须被隔离')
            assert.equal(kernel.turnWatchdogs.has(task.id), true, 'M6-I14 排列 3 新回合看门狗必须保持武装')
            clock.advance(100)
            assert.equal((await s2.timeout).error?.includes('回合超时'), true)
            assert.equal(newFired, 1)
            assert.equal(mgr.activeOwnerCount(), 0)
            mgr.dispose('shutdown')
          }

          // 排列 4：同毫秒新看门狗已武装 → 旧回合 finally sentinel.cancel() 绝不得误拆新看门狗
          {
            const { clock, mgr, kernel } = makeEnv()
            const sOld = kernel.idleSentinel('p4')
            clock.advance(50)
            let newFired = 0
            const sNew = kernel.idleSentinel('p4', () => { newFired++ })
            // 同毫秒旧回合收尾调用 sOld.cancel()
            sOld.cancel()
            assert.equal(kernel.turnWatchdogs.has('p4'), true, 'M6-I14-OldCancelKeepsNewWatchdog 违例：旧 sentinel.cancel 误拆了新看门狗')
            assert.equal(mgr.activeOwnerCount(), 1, 'M6-I14-OldCancelKeepsNewWatchdog 违例：新看门狗被旧 cancel 释放')
            clock.advance(100)
            await sNew.timeout
            assert.equal(newFired, 1, 'M6-I14-OldCancelKeepsNewWatchdog 违例：新看门狗在旧 cancel 后未按期裁决')
            assert.equal(mgr.activeOwnerCount(), 0)
            mgr.dispose('shutdown')
          }
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      await runM6I14RuntimeSameMsPermutations()
      console.log('PASS m6-i14-runtime-same-ms-permutations')

      // M6-6（§9 模式隔离）：宿主对 turn 设为 shadow（调度即抛错）或 off 时零调度、零正式 monitor 裁决事件（改用显式计数与真实日志断言，不依赖被吞异常）
      {
        const prevIdle = process.env.AGENTDECK_TURN_IDLE_MS
        const dir = await mkdtemp(path.join(temp, 'm6-shadow-'))
        try {
          process.env.AGENTDECK_TURN_IDLE_MS = '60'
          let shadowSchedules = 0
          const strictShadowClock = {
            monotonicNow: () => performance.now(),
            wallNow: () => Date.now(),
            schedule() { shadowSchedules++; throw new Error('Shadow turn manager must never schedule') }
          }
          for (const turnMode of ['shadow', 'off']) {
            let formalEndCalls = 0
            const mgr = new clean.MonitorManager({
              clock: strictShadowClock,
              hostInstanceId: `m6-${turnMode}`,
              mode: { default: turnMode }
            })
            const k = new m6KernelMod.ExecutionKernel({
              monitorManager: mgr,
              monitorSignal: turnMode === 'shadow' ? mgr.port : undefined,
              matches: () => true,
              status: () => 'running',
              taskSnapshot: () => ({ status: 'running' }),
              turnBudgetMs: () => 40,
              onTurnMonitorEnd: () => { formalEndCalls++ },
              onSessionInstalled: () => {},
              purgeTaskWorkflowState: () => {},
              drainEvents: async () => true,
              composeTurnEvents: () => ({ onEvent() {}, onTurnEnd() {} }),
              retainRetiredSession: () => {},
              registerOrphanLaunchCleanup: async () => {}
            })
            const s = k.idleSentinel(`task-${turnMode}`)
            const r = await s.timeout
            assert.equal(r.ok, false)
            assert.equal(r.error?.includes('回合超时'), true)
            assert.equal(formalEndCalls, 0, `${turnMode} 模式下绝不得触发 onTurnMonitorEnd`)
            assert.equal(shadowSchedules, 0, `${turnMode} 模式下宿主管理器绝不得调度定时器`)
            assert.equal(mgr.activeOwnerCount(), 0)

            // 真实 TaskRunner 端到端校验：事件日志里零 turn monitor 正式裁决事件
            const modeDir = await mkdtemp(path.join(dir, `runner-${turnMode}-`))
            const store = new TaskStore(modeDir)
            const silentBackend = {
              id: `m6-silent-${turnMode}`, label: 'silent', supportsResume: false,
              async probe() { return { ok: true, detail: '' } },
              async start() { return { sessionId: `s-${turnMode}`, turnScoped: true, async send() {}, async stop() {}, async close() {} } }
            }
            const runner = new TaskRunner(store, new Map([[silentBackend.id, silentBackend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            try {
              const t = store.create({ title: `mode-${turnMode}`, prompt: 'hang', workdir: modeDir, backend: silentBackend.id })
              runner.enqueue(t)
              await waitUntil(`mode-${turnMode} failed`, () => store.get(t.id)?.status === 'failed' && runner.isIdle(), 3000)
              const turnMonitorEvents = store.readEvents(t.id, 0, Number.MAX_SAFE_INTEGER).filter((e) => e.kind === 'monitor' && e.data?.monitorKind === 'turn')
              assert.equal(turnMonitorEvents.length, 0, `${turnMode} 模式下不得向正式事件日志写 turn 裁决事件`)
              assert.equal(shadowSchedules, 0, `${turnMode} 模式下真实 Runner 不得调度宿主定时器`)
            } finally {
              await runner.shutdown()
            }
            mgr.dispose('shutdown')
          }
        } finally {
          if (prevIdle === undefined) delete process.env.AGENTDECK_TURN_IDLE_MS
          else process.env.AGENTDECK_TURN_IDLE_MS = prevIdle
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      console.log('PASS m6-shadow-off-zero-interference')

      // M6-7（红队闭环①）：真单裁决者、在途降级兑现真实 sendTurn/run、同截止取消竞态、零预算防 stop→send、关机排水期拒新工作、多原因暂停嵌套/匿名工具宽限/shadow→off 零残留
      const runM6RtCoreFixes = async ({ RunnerCtor = TaskRunner, KernelMod = m6KernelMod, TurnSettleMod = m6TurnSettleMod } = {}) => {
        const prevIdle = process.env.AGENTDECK_TURN_IDLE_MS
        const dir = await mkdtemp(path.join(temp, 'm6-rt-core-'))
        try {
          // 1) 真单裁决者：托管回合适配器调用 onTurnMonitorStart(idleMs:15) 不得另开 owner 或抢先裁决，仅宿主唯一看门狗按宿主预算判停且只停一次
          {
            const d1 = await mkdtemp(path.join(dir, 'single-'))
            const store = new TaskStore(d1)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-rt-single',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            let adapterTimeoutCalls = 0
            let midTurnOwners = -1
            let stopCalls = 0
            const backend = {
              id: 'm6-rt-single-be', label: 'single', supportsResume: false,
              async probe() { return { ok: true, detail: '' } },
              async start({ events: raw, turn }) {
                const ctrl = raw.onTurnMonitorStart?.({
                  scope: 'zcode-send',
                  idleMs: 15,
                  onTimeout: () => {
                    adapterTimeoutCalls++
                    raw.onTurnEnd({ ok: false, response: '', error: 'ADAPTER-HIJACKED' }, turn)
                  }
                }, turn)
                midTurnOwners = mgr.activeOwnerCount()
                return {
                  sessionId: 'single_s1', turnScoped: true,
                  async send() {},
                  async stop() { stopCalls++; ctrl?.finish('released', 'user-stop') },
                  async close() { ctrl?.finish('released', 'disposed') }
                }
              }
            }
            process.env.AGENTDECK_TURN_IDLE_MS = '180'
            const runner = new RunnerCtor(store, new Map([[backend.id, backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            try {
              const t = store.create({ title: 'single-adj', prompt: 'go', workdir: d1, backend: backend.id })
              runner.enqueue(t)
              await waitUntil('single-adj failed', () => store.get(t.id)?.status === 'failed' && runner.isIdle(), 3000)
              assert.equal(midTurnOwners, 1, `M6-RT-SingleAdjudicator 违例：同一逻辑回合存在多个 turn owner (got ${midTurnOwners})`)
              assert.equal(adapterTimeoutCalls, 0, 'M6-RT-SingleAdjudicator 违例：适配器抢先独立裁决了托管回合')
              assert.equal(mgr.list('turn').filter((s) => s.target.id.startsWith('adapter:')).length, 0, 'M6-RT-SingleAdjudicator 违例：托管回合另开了 adapter:* owner')
              assert.equal(store.get(t.id)?.error?.includes('回合超时'), true, `M6-RT-SingleAdjudicator 违例：未走宿主统一超时出口 (got ${store.get(t.id)?.error})`)
              assert.equal(stopCalls >= 1, true)
              assert.equal(mgr.activeOwnerCount(), 0)
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
            }
          }

          // 2) 在途 setMode 降级必须兑现真实 TaskRunner.sendTurn 等待，绝不永挂漏槽
          {
            const d2 = await mkdtemp(path.join(dir, 'downgrade-'))
            const store = new TaskStore(d2)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-rt-downgrade',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            let sendStarted = false
            const backend = {
              id: 'm6-rt-dg-be', label: 'dg', supportsResume: true,
              async probe() { return { ok: true, detail: '' } },
              async start({ events: raw, turn }) {
                setTimeout(() => raw.onTurnEnd({ ok: true, response: 'INIT-OK' }, turn), 10)
                return {
                  sessionId: 'dg_s1', turnScoped: true,
                  async send() { sendStarted = true; return new Promise(() => {}) },
                  async stop() {},
                  async close() {}
                }
              }
            }
            process.env.AGENTDECK_TURN_IDLE_MS = '30000'
            const runner = new RunnerCtor(store, new Map([[backend.id, backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            try {
              const t = store.create({ title: 'dg-turn', prompt: 'init', workdir: d2, backend: backend.id })
              runner.enqueue(t)
              await waitUntil('dg init done', () => store.get(t.id)?.status === 'done' && runner.isIdle(), 3000)
              const fuP = runner.followUp(t.id, 'hang-after-downgrade', { wait: true })
              await waitUntil('dg send started', () => sendStarted && mgr.activeOwnerCount() === 1, 2000)
              mgr.setMode({ default: 'off', kinds: { turn: 'off', 'tool-call': 'enforce' } })
              const fuRes = await Promise.race([fuP, sleep(1000).then(() => null)])
              assert.ok(fuRes && fuRes.ok === false, `M6-RT-DowngradeResolvesWaiter 违例：在途降级后真实 sendTurn 永挂未退出 (got ${JSON.stringify(fuRes)})`)
              assert.equal(fuRes.error?.includes('回合超时'), false, 'M6-RT-DowngradeResolvesWaiter 违例：在途降级不得造假超时')
              await waitUntil('dg runner idle', () => runner.isIdle(), 1500)
              assert.equal(mgr.activeOwnerCount(), 0)
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
            }
          }

          // 3) 同截止取消与超时竞态（Astra R2 #1）：事件循环卡过 deadline、物理计时器尚未执行时调用 releaseWaiter，绝不落成 idle-expired/capped
          {
            for (const cause of ['user-stop', 'superseded']) {
              let nowMono = 0
              const pendingCbs = []
              const stalledClock = {
                monotonicNow: () => nowMono,
                wallNow: () => 1_700_000_000_000 + nowMono,
                schedule(_delay, cb) {
                  let cancelled = false
                  pendingCbs.push(() => { if (!cancelled) cb() })
                  return { cancel() { cancelled = true } }
                }
              }
              const mgr = new clean.MonitorManager({ clock: stalledClock, hostInstanceId: `m6-rt-race-${cause}`, mode: { default: 'enforce' } })
              const endedEvents = []
              let stopCount = 0
              let fireCount = 0
              const k = new KernelMod.ExecutionKernel({
                monitorManager: mgr,
                onTurnMonitorEnd: (_taskId, end) => endedEvents.push(end),
                matches: () => true,
                status: () => 'running',
                taskSnapshot: () => ({ status: 'running' }),
                turnBudgetMs: () => 100,
                turnTotalCapMs: () => 1000,
                onSessionInstalled: () => {},
                purgeTaskWorkflowState: () => {},
                drainEvents: async () => true,
                composeTurnEvents: () => ({ onEvent() {}, onTurnEnd() {} }),
                retainRetiredSession: () => {},
                registerOrphanLaunchCleanup: async () => {}
              })
              const router = new m6RouterMod.SessionTurnRouter()
              k.installSession({
                taskId: 'race-t', router, generation: 1, workdir: dir,
                session: { sessionId: 'race-s', turnScoped: true, async send() {}, async stop() { stopCount++ }, async close() {} }
              })
              const s = k.idleSentinel('race-t', () => { fireCount++ })
              // 推进单调时间超过截止（150 >= 100）但不执行定时器回调，模拟事件循环阻塞后用户取消先进入 releaseWaiter
              nowMono = 150
              assert.equal(k.releaseWaiter('race-t', cause), true)
              // 即使滞后的旧定时器回调随后触发，也不得再次裁决
              for (const cb of pendingCbs) cb()
              const res = await s.timeout
              assert.equal(fireCount, 0, 'M6-RT-SameDeadlineCancelRace 违例：逾期前取消触发了 onFire')
              assert.equal(stopCount, 0, 'M6-RT-SameDeadlineCancelRace 违例：逾期前取消误调了看门狗 stop')
              assert.equal(res.error?.includes('回合超时'), false, 'M6-RT-SameDeadlineCancelRace 违例：取消返回了超时错误')
              assert.equal(endedEvents.length, 1, 'M6-RT-SameDeadlineCancelRace 违例：未回调 onTurnMonitorEnd')
              assert.equal(endedEvents[0].exit, 'released', `M6-RT-SameDeadlineCancelRace 违例：逾期取消被错裁成 ${endedEvents[0].exit}`)
              assert.equal(endedEvents[0].reasonCode, cause, `M6-RT-SameDeadlineCancelRace 违例：取消原因被覆盖为 ${endedEvents[0].reasonCode}`)
              assert.equal(mgr.activeOwnerCount(), 0)
              mgr.dispose('shutdown')
            }
          }

          // 4) 零预算同步超时绝不得在 stop 之后继续调用 session.send（防 stop → send 倒序）
          {
            const d4 = await mkdtemp(path.join(dir, 'zero-budget-'))
            const store = new TaskStore(d4)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-rt-zero',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const callOrder = []
            const backend = {
              id: 'm6-rt-zero-be', label: 'zero', supportsResume: true,
              async probe() { return { ok: true, detail: '' } },
              async start({ events: raw, turn }) {
                setTimeout(() => raw.onTurnEnd({ ok: true, response: 'INIT' }, turn), 10)
                return {
                  sessionId: 'zero_s1', turnScoped: true,
                  async send() { callOrder.push('send') },
                  async stop() { callOrder.push('stop') },
                  async close() {}
                }
              }
            }
            process.env.AGENTDECK_TURN_IDLE_MS = '5000'
            const runner = new RunnerCtor(store, new Map([[backend.id, backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            try {
              const t = store.create({ title: 'zero-t', prompt: 'init', workdir: d4, backend: backend.id })
              runner.enqueue(t)
              await waitUntil('zero init done', () => store.get(t.id)?.status === 'done' && runner.isIdle(), 3000)
              const session = runner.kernel.sessionOf(t.id)
              const claim = { taskId: t.id, runId: 'run_zero_manual' }
              store.update(t.id, { status: 'running', runId: claim.runId, executionOwner: undefined })
              runner.kernel.setClaim(t.id, claim)
              runner.turnBudgetMs = () => 0
              const sendRes = await runner.sendTurn(t.id, session, 'must-not-send', claim)
              assert.equal(sendRes.ok, false)
              assert.equal(callOrder.includes('stop'), true, 'M6-RT-ZeroBudgetNoSend 违例：零预算未停止会话')
              assert.equal(callOrder.includes('send'), false, `M6-RT-ZeroBudgetNoSend 违例：零预算超时后仍调用了 session.send (order=${callOrder.join('->')})`)
              assert.equal(mgr.activeOwnerCount(), 0)
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
            }
          }

          // 5) 关机排水期间立即拒绝 followUp 与 sendFollowUpNow，绝不提交新 Run
          {
            const d5 = await mkdtemp(path.join(dir, 'shut-gate-'))
            const store = new TaskStore(d5)
            const backend = {
              id: 'm6-rt-shut-be', label: 'shut', supportsResume: true,
              async probe() { return { ok: true, detail: '' } },
              async start({ events: raw, turn }) {
                setTimeout(() => raw.onTurnEnd({ ok: true, response: 'DONE' }, turn), 10)
                return { sessionId: 'shut_s1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
              }
            }
            const runner = new RunnerCtor(store, new Map([[backend.id, backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
            let releaseDrain
            const drainGate = new Promise((resolve) => { releaseDrain = resolve })
            try {
              const t = store.create({ title: 'shut-t', prompt: 'init', workdir: d5, backend: backend.id })
              runner.enqueue(t)
              await waitUntil('shut init done', () => store.get(t.id)?.status === 'done' && runner.isIdle(), 3000)
              const beforeRunId = store.get(t.id)?.runId
              const origClose = runner.eventPump.close.bind(runner.eventPump)
              runner.eventPump.close = async (...args) => { await drainGate; return origClose(...args) }
              const shutP = runner.shutdown()
              const fuRes = await runner.followUp(t.id, 'late-followup')
              const nowRes = await runner.sendFollowUpNow(t.id, { content: 'late-now' })
              assert.equal(fuRes.ok, false, 'M6-RT-ShutdownGate 违例：关机排水期间仍受理了 followUp')
              assert.equal(nowRes.ok, false, 'M6-RT-ShutdownGate 违例：关机排水期间仍受理了 sendFollowUpNow')
              assert.equal(store.get(t.id)?.runId, beforeRunId, 'M6-RT-ShutdownGate 违例：关机排水期间提交了新 Run')
              releaseDrain()
              await shutP
            } finally {
              releaseDrain?.()
            }
          }

          // 6) 多原因 pauseWatchdog 嵌套 + 匿名工具宽限 + shadow → off 观察记录零残留
          {
            const clock = clean.createManualMonitorClock()
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm6-rt-nest', mode: { default: 'enforce' } })
            const k = new KernelMod.ExecutionKernel({
              monitorManager: mgr,
              matches: () => true,
              status: () => 'running',
              taskSnapshot: () => ({ status: 'running' }),
              turnBudgetMs: () => 100,
              turnTotalCapMs: () => 1000,
              onSessionInstalled: () => {},
              purgeTaskWorkflowState: () => {},
              drainEvents: async () => true,
              composeTurnEvents: () => ({ onEvent() {}, onTurnEnd() {} }),
              retainRetiredSession: () => {},
              registerOrphanLaunchCleanup: async () => {}
            })
            let fired = 0
            const s = k.idleSentinel('nest-t', () => { fired++ })
            k.pauseWatchdog('nest-t', 'bg-wait')
            k.pauseWatchdog('nest-t', 'manual')
            clock.advance(400)
            assert.equal(fired, 0)
            k.resumeWatchdog('nest-t', 'manual')
            clock.advance(400)
            assert.equal(fired, 0, 'M6-RT-PauseNestingAndShadowOff 违例：仅恢复 manual 不得解除 bg-wait 暂停')
            k.resumeWatchdog('nest-t', 'bg-wait')
            clock.advance(100)
            await s.timeout
            assert.equal(fired, 1)

            // 匿名工具宽限 started → 延至 3x → result → 回到 1x 到期
            let anonFired = 0
            const sAnon = k.idleSentinel('anon-t', () => { anonFired++ })
            k.observeWatchdogTool('anon-t', { phase: 'started' })
            clock.advance(150)
            assert.equal(anonFired, 0, '匿名工具宽限应跨过 1x 预算')
            k.observeWatchdogTool('anon-t', { phase: 'result' })
            clock.advance(100)
            await sAnon.timeout
            assert.equal(anonFired, 1, '匿名工具完成后应按正常 1x 预算到期')

            // shadow → off → finish('settled') 零残留 open 观察记录
            const extMgr = new clean.MonitorManager({ clock, hostInstanceId: 'm6-rt-so', mode: { default: 'shadow' } })
            const ctrl = TurnSettleMod.openTurnSettleMonitor({ scope: 'shadow-off', idleMs: 200, onTimeout: () => {} }, { manager: extMgr, clock })
            assert.equal(extMgr.list('turn').filter((x) => x.lifecycle === 'open').length, 1)
            extMgr.setMode({ default: 'off' })
            ctrl.finish('settled')
            assert.equal(extMgr.list('turn').filter((x) => x.lifecycle === 'open').length, 0, 'M6-RT-PauseNestingAndShadowOff 违例：shadow→off 后残留 open 观察记录')
            extMgr.dispose('shutdown')
            mgr.dispose('shutdown')
          }
        } finally {
          if (prevIdle === undefined) delete process.env.AGENTDECK_TURN_IDLE_MS
          else process.env.AGENTDECK_TURN_IDLE_MS = prevIdle
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      await runM6RtCoreFixes()
      console.log('PASS m6-rt-single-adjudicator-cancel-race-downgrade-zero-shutdown')

      // M6-8（红队闭环②）：Claude 排水窗后主 assistant 到达恢复两层看门狗防永久冻结 + BackgroundTaskObserver 暂停对称性
      const runM6RtClaudeDrainAndBgObserver = async ({ ClaudeMod = m6ClaudeMod, BgObsMod = m6BgObsMod } = {}) => {
        const prevIdle = process.env.AGENTDECK_TURN_IDLE_MS
        const prevDrain = process.env.AGENTDECK_BG_DRAIN_GRACE_MS
        const prevBgCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
        const prevPath = process.env.PATH ?? ''
        const dir = await mkdtemp(path.join(temp, 'm6-rt-claude-'))
        try {
          // 1) 真实 Claude 适配器：进入后台等待 → 空 background_tasks_changed 切排水窗 → 主 assistant 到达（无 init/task_notification）→ 随后进程静默，宿主看门狗必须恢复并在预算内判超时（绝不永久冻结）
          {
            const fakeBinDir = path.join(dir, 'bin')
            const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-m6-claude')
            await mkdir(fakePkgDir, { recursive: true })
            const claudeJs = path.join(fakePkgDir, 'claude.js')
            await writeFile(claudeJs, [
              '#!/usr/bin/env node',
              `import readline from 'node:readline';`,
              `const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');`,
              `const rl = readline.createInterface({ input: process.stdin });`,
              `rl.on('line', (line) => {`,
              `  if (!line.trim()) return;`,
              `  emit({ type: 'system', subtype: 'init', session_id: 'sess_m6_drain', claude_code_version: '2.1.286', model: 'fake-drain' });`,
              `  emit({ type: 'system', subtype: 'task_started', task_id: 'bg_d1', task_type: 'local_bash', description: 'short bg', is_backgrounded: true });`,
              `  emit({ type: 'result', result: 'STARTED', is_error: false, duration_ms: 10, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } });`,
              `  setTimeout(() => emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }), 40);`,
              `  setTimeout(() => emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'MAIN_ASSISTANT_RESUMED' }] } }), 90);`,
              `  setTimeout(() => process.exit(0), 30000);`,
              `});`
            ].join('\n'), 'utf8')
            if (process.platform === 'win32') {
              await writeFile(path.join(fakeBinDir, 'claude.cmd'), `@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-m6-claude\\claude.js" %*\r\n`, 'utf8')
            } else {
              await writeFile(path.join(fakeBinDir, 'claude'), `#!/bin/sh\nexec node "${claudeJs}" "$@"\n`, { mode: 0o755 })
            }
            process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`
            process.env.AGENTDECK_TURN_IDLE_MS = '220'
            process.env.AGENTDECK_BG_DRAIN_GRACE_MS = '60000'
            process.env.AGENTDECK_BG_WAIT_CAP_MS = '60000'
            const cDir = await mkdtemp(path.join(dir, 'store-'))
            const store = new TaskStore(cDir)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-rt-claude-drain',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const claude = ClaudeMod.createClaudeBackend()
            const runner = new TaskRunner(store, new Map([['claude', claude]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            try {
              const t = store.create({ title: 'claude-drain-freeze', prompt: 'go', workdir: cDir, backend: 'claude' })
              runner.enqueue(t)
              const finished = await Promise.race([
                waitUntil('claude drain resume timeout', () => store.get(t.id)?.status === 'failed' && runner.isIdle(), 2500).then(() => true, () => false),
                sleep(2200).then(() => false)
              ])
              assert.equal(finished, true, 'M6-RT-ClaudeDrainAssistantResumes 违例：排水窗后主 assistant 到达未退出后台等待导致看门狗永久冻结')
              assert.equal(store.get(t.id)?.error?.includes('回合超时'), true, `M6-RT-ClaudeDrainAssistantResumes 违例：预期恢复看门狗后回合超时 (got ${store.get(t.id)?.error})`)
              assert.equal(mgr.activeOwnerCount(), 0)
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
            }
          }

          // 2) BackgroundTaskObserver 暂停对称性：finish('released','disposed') 立即恢复、旧 null 不抢恢复新等待、finish('settled') 保留排水窗暂停
          {
            const clock = clean.createManualMonitorClock(1000, 1000)
            const mgr = new clean.MonitorManager({ clock, hostInstanceId: 'm6-rt-bgobs', mode: { default: 'enforce' } })
            let pauseCalls = 0
            let resumeCalls = 0
            const pausedReasons = new Set()
            const obs = new BgObsMod.BackgroundTaskObserver({
              isCurrentRun: () => true,
              taskOf: () => ({ id: 't_obs', runId: 'r_obs', status: 'running' }),
              updateIf: () => true,
              pushTask: () => {},
              emitHostMonitorEvent: () => true,
              pauseWatchdog: (_id, reason) => { pauseCalls++; pausedReasons.add(reason ?? 'bg-wait') },
              resumeWatchdog: (_id, reason) => { resumeCalls++; pausedReasons.delete(reason ?? 'bg-wait') },
              monitorManager: mgr,
              now: () => clock.wallNow()
            })
            const claim = { taskId: 't_obs', runId: 'r_obs' }
            const stamp = { id: 'turn_1', seq: 1 }
            const ctrl1 = obs.onBackgroundWaitStart('t_obs', { since: 1000, totalMs: 5000, tasks: () => [{ taskId: 'b1', label: 'b1', startedAt: 1000, lastActivityAt: 1000 }], onCapped: () => {} }, claim, stamp)
            assert.equal(pausedReasons.has('bg-wait'), true)
            ctrl1.finish('released', 'disposed')
            assert.equal(pausedReasons.has('bg-wait'), false, 'M6-RT-BgObserverPauseSymmetry 违例：controller.finish(released, disposed) 未对称恢复 bg-wait 暂停')

            // superseded 新等待开启期间，迟到 onAdapterBackgroundWait(null) 不得提前解冻；finish('settled') 移交排水窗保持暂停直到 null 到达
            const ctrlA = obs.onBackgroundWaitStart('t_obs', { since: 1000, totalMs: 5000, tasks: () => [{ taskId: 'bA', label: 'bA', startedAt: 1000, lastActivityAt: 1000 }], onCapped: () => {} }, claim, stamp)
            const ctrlB = obs.onBackgroundWaitStart('t_obs', { since: 1000, totalMs: 5000, tasks: () => [{ taskId: 'bB', label: 'bB', startedAt: 1000, lastActivityAt: 1000 }], onCapped: () => {} }, claim, stamp)
            void ctrlA
            assert.equal(pausedReasons.has('bg-wait'), true)
            obs.onAdapterBackgroundWait('t_obs', null, claim, stamp)
            assert.equal(pausedReasons.has('bg-wait'), true, 'M6-RT-BgObserverPauseSymmetry 违例：活跃等待仍在途时迟到 null 提前解冻了看门狗')
            ctrlB.finish('settled')
            assert.equal(pausedReasons.has('bg-wait'), true, 'M6-RT-BgObserverPauseSymmetry 违例：drain 移交 finish(settled) 提前解冻了看门狗')
            obs.onAdapterBackgroundWait('t_obs', null, claim, stamp)
            assert.equal(pausedReasons.has('bg-wait'), false, 'M6-RT-BgObserverPauseSymmetry 违例：drain 结束后 onAdapterBackgroundWait(null) 未恢复看门狗')
            assert.equal(pauseCalls >= 2 && resumeCalls >= 2, true)
            mgr.dispose('shutdown')
          }
        } finally {
          process.env.PATH = prevPath
          if (prevIdle === undefined) delete process.env.AGENTDECK_TURN_IDLE_MS
          else process.env.AGENTDECK_TURN_IDLE_MS = prevIdle
          if (prevDrain === undefined) delete process.env.AGENTDECK_BG_DRAIN_GRACE_MS
          else process.env.AGENTDECK_BG_DRAIN_GRACE_MS = prevDrain
          if (prevBgCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
          else process.env.AGENTDECK_BG_WAIT_CAP_MS = prevBgCap
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      await runM6RtClaudeDrainAndBgObserver()
      console.log('PASS m6-rt-claude-drain-resume-and-bg-observer-symmetry')

      // M6-9（红队闭环③）：OpenCode Server 归属白名单/延迟 stop 串轮/3x 动态工具宽限与收缩无棘轮 + ZCode 独立 startCallbackTurn 与噪音屏蔽
      const runM6RtOpencodeAndZcodeCallback = async ({
        OpencodeMod = m6OpencodeMod,
        ZcodeMod = m6ZcodeMod,
        TurnSettleMod = m6TurnSettleMod,
        MonitorMod = clean
      } = {}) => {
        const prevCap = process.env.AGENTDECK_TURN_CAP_MS
        const dir = await mkdtemp(path.join(temp, 'm6-rt-oc-zc-'))
        try {
          // 1) OpenCode Server：无 sessionID 的 server.heartbeat / global.noise 绝不续命空转预算、绝不发 raw，只计 heartbeat
          {
            let hbInterval
            const fakeFetch = async (input, init = {}) => {
              const u = new URL(input)
              if (u.pathname === '/session' && init.method === 'POST') return Response.json({ id: 'oc_attr_1' })
              if (u.pathname === '/session/oc_attr_1/prompt_async') return new Response(null, { status: 204 })
              if (u.pathname === '/session/oc_attr_1/message') return Response.json([])
              if (u.pathname === '/session/oc_attr_1/abort' || u.pathname === '/session/oc_attr_1') return Response.json(true)
              if (u.pathname === '/event') {
                const stream = new ReadableStream({
                  start(controller) {
                    const enc = new TextEncoder()
                    hbInterval = setInterval(() => {
                      try {
                        controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'server.heartbeat', properties: {} })}\n\n`))
                        controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'global.noise', properties: { tick: Date.now() } })}\n\n`))
                      } catch {}
                    }, 35)
                    init.signal?.addEventListener('abort', () => { clearInterval(hbInterval); try { controller.close() } catch {} }, { once: true })
                  },
                  cancel() { clearInterval(hbInterval) }
                })
                return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
              }
              throw new Error(`Unexpected ${u.pathname}`)
            }
            const oc = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch, skipVersionProbe: true })
            let hbCount = 0
            let activityCount = 0
            const emittedEvents = []
            let startErr = ''
            try {
              const s = await Promise.race([
                oc.start({
                  prompt: 'silent with heartbeats', workdir: dir, mode: 'build', idleTimeoutMs: 160,
                  events: {
                    onEvent: (e) => emittedEvents.push(e),
                    onHeartbeat: () => { hbCount++ },
                    onTurnActivity: () => { activityCount++ },
                    onTurnEnd: () => {}
                  }
                }),
                sleep(900).then(() => { throw new Error('M6-RT-OpencodeAttribution 违例：无归属 server.heartbeat 续命了 OpenCode 回合导致未超时') })
              ])
              await s.close().catch(() => {})
            } catch (err) {
              startErr = err instanceof Error ? err.message : String(err)
            } finally {
              clearInterval(hbInterval)
            }
            assert.equal(startErr.includes('OpenCode session prompt timed out'), true, `M6-RT-OpencodeAttribution 违例：预期超时错误 (got ${startErr})`)
            assert.equal(emittedEvents.some((e) => e.kind === 'raw'), false, 'M6-RT-OpencodeAttribution 违例：无归属帧泄漏为 raw 事件')
            assert.equal(activityCount, 0, 'M6-RT-OpencodeAttribution 违例：无归属帧触发了 onTurnActivity')
            assert.equal(hbCount >= 2, true, `M6-RT-OpencodeAttribution 违例：server.heartbeat 未路由至 onHeartbeat (got ${hbCount})`)
          }

          // 2) OpenCode Server：回合 A 的延迟 /abort 在回合 B 启动后返回，绝不得误杀回合 B
          {
            let sseController
            let promptCount = 0
            let releaseAbort
            const abortGate = new Promise((resolve) => { releaseAbort = resolve })
            const pushSse = (obj) => sseController?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`))
            const fakeFetch = async (input, init = {}) => {
              const u = new URL(input)
              if (u.pathname === '/session' && init.method === 'POST') return Response.json({ id: 'oc_stale_stop' })
              if (u.pathname === '/session/oc_stale_stop/prompt_async') {
                promptCount++
                return new Response(null, { status: 204 })
              }
              if (u.pathname === '/session/oc_stale_stop/message') return Response.json([])
              if (u.pathname === '/session/oc_stale_stop/abort') {
                await abortGate
                return Response.json(true)
              }
              if (u.pathname === '/session/oc_stale_stop') return Response.json(true)
              if (u.pathname === '/event') {
                const stream = new ReadableStream({
                  start(controller) {
                    sseController = controller
                    init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
                  }
                })
                return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
              }
              throw new Error(`Unexpected ${u.pathname}`)
            }
            const oc = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch, skipVersionProbe: true })
            const turnEnds = []
            const startP = oc.start({
              prompt: 'turn A', workdir: dir, mode: 'build', idleTimeoutMs: 2000,
              events: { onEvent: () => {}, onTurnEnd: (r) => turnEnds.push(r) }
            })
            await waitUntil('oc turn A prompted', () => promptCount === 1 && !!sseController, 2000)
            // 先完成回合 A 获取 session，再测试回合 A2 发起延迟 stop → A2 自然结束 → 启动回合 B → 放行旧 abort
            pushSse({ id: 'init-t', type: 'message.part.delta', properties: { sessionID: 'oc_stale_stop', field: 'text', delta: 'INIT' } })
            pushSse({ id: 'init-i', type: 'session.idle', properties: { sessionID: 'oc_stale_stop' } })
            const session = await startP
            try {
              const turnA2P = session.send('turn A2')
              await waitUntil('oc turn A2 prompted', () => promptCount === 2, 2000)
              const staleStopP = session.stop()
              pushSse({ id: 'a2-t', type: 'message.part.delta', properties: { sessionID: 'oc_stale_stop', field: 'text', delta: 'A2-OK' } })
              pushSse({ id: 'a2-i', type: 'session.idle', properties: { sessionID: 'oc_stale_stop' } })
              await turnA2P
              let turnBFailed = null
              const turnBP = session.send('turn B').catch((err) => { turnBFailed = err })
              // M6-R2：在旧 /abort 尚未收口前，新回合 B 绝不得抢先发 prompt_async（避免远端延迟执行的旧 /abort 命中 B）
              await sleep(45)
              assert.equal(promptCount, 2, `M6-R2-OpencodeRemoteAbortOrder 违例：旧 /abort 仍在途时回合 B 提前发出了 prompt_async (promptCount=${promptCount})`)
              releaseAbort()
              await staleStopP
              await waitUntil('oc turn B prompted after abort', () => promptCount === 3 || turnBFailed !== null, 2000)
              assert.equal(turnBFailed, null, `M6-RT-OpencodeStaleStop 违例：旧回合延迟 /abort 误杀了新回合 B (${turnBFailed})`)
              pushSse({ id: 'b-t', type: 'message.part.delta', properties: { sessionID: 'oc_stale_stop', field: 'text', delta: 'TURN-B-OK' } })
              pushSse({ id: 'b-i', type: 'session.idle', properties: { sessionID: 'oc_stale_stop' } })
              await turnBP
              assert.equal(turnBFailed, null, `M6-RT-OpencodeStaleStop 违例：回合 B 被旧 stop 中断 (${turnBFailed})`)
              assert.equal(turnEnds[turnEnds.length - 1]?.ok && turnEnds[turnEnds.length - 1]?.response === 'TURN-B-OK', true, 'M6-RT-OpencodeStaleStop 违例：回合 B 未正常完成')
            } finally {
              releaseAbort?.()
              await session.close().catch(() => {})
            }
          }

          // 3) OpenCode Server 3x 工具宽限 + 动态预算工具结束收缩无 idleDeadline 棘轮
          {
            const fakeFetch = async (input, init = {}) => {
              const u = new URL(input)
              if (u.pathname === '/session' && init.method === 'POST') return Response.json({ id: 'oc_grace_1' })
              if (u.pathname === '/session/oc_grace_1/prompt_async') return new Response(null, { status: 204 })
              if (u.pathname === '/session/oc_grace_1/message') return Response.json([])
              if (u.pathname === '/session/oc_grace_1/abort' || u.pathname === '/session/oc_grace_1') return Response.json(true)
              if (u.pathname === '/event') {
                const timers = []
                const stream = new ReadableStream({
                  start(controller) {
                    const enc = new TextEncoder()
                    const sendEv = (ev) => controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`))
                    timers.push(setTimeout(() => sendEv({ id: 'g1', type: 'message.part.updated', properties: { sessionID: 'oc_grace_1', part: { id: 'p1', callID: 'c1', type: 'tool', tool: 'Bash', state: { status: 'running' } } } }), 25))
                    timers.push(setTimeout(() => sendEv({ id: 'g2', type: 'message.part.updated', properties: { sessionID: 'oc_grace_1', part: { id: 'p1', callID: 'c1', type: 'tool', tool: 'Bash', state: { status: 'completed', output: 'ok' } } } }), 240))
                    timers.push(setTimeout(() => sendEv({ id: 'g3', type: 'message.part.delta', properties: { sessionID: 'oc_grace_1', field: 'text', delta: 'GRACE-OK' } }), 260))
                    timers.push(setTimeout(() => sendEv({ id: 'g4', type: 'session.idle', properties: { sessionID: 'oc_grace_1' } }), 270))
                    init.signal?.addEventListener('abort', () => { for (const t of timers) clearTimeout(t); try { controller.close() } catch {} }, { once: true })
                  },
                  cancel() { for (const t of timers) clearTimeout(t) }
                })
                return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
              }
              throw new Error(`Unexpected ${u.pathname}`)
            }
            const oc = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch, skipVersionProbe: true })
            let endRes
            let graceErr = ''
            try {
              const s = await oc.start({
                prompt: 'tool grace', workdir: dir, mode: 'build', idleTimeoutMs: 130,
                events: { onEvent: () => {}, onTurnEnd: (r) => { endRes = r } }
              })
              await s.close().catch(() => {})
            } catch (err) {
              graceErr = err instanceof Error ? err.message : String(err)
            }
            assert.equal(endRes?.ok && endRes.response === 'GRACE-OK', true, `M6-RT-OpencodeDynamicBudget 违例：OpenCode 工具 3x 宽限失效 (err=${graceErr})`)

            // 假时钟验证：以 300ms 工具宽限开单，10ms 收到 tool-phase 结束恢复 100ms，必须在 t=110 触发而非棘轮拖到 t=300
            const mc = MonitorMod.createManualMonitorClock()
            const mgr = new MonitorMod.MonitorManager({ clock: mc, hostInstanceId: 'm6-rt-shrink', mode: { default: 'enforce' } })
            let toolActive = true
            let shrunkTimeoutAt = -1
            const ctrl = TurnSettleMod.openTurnSettleMonitor({
              scope: 'opencode-shrink',
              idleMs: () => (toolActive ? 300 : 100),
              onTimeout: () => { shrunkTimeoutAt = mc.monotonicNow() }
            }, { manager: mgr, clock: mc })
            mc.advance(10)
            toolActive = false
            ctrl.noteActivity('tool-phase', 'c1:result')
            mc.advance(100)
            assert.equal(shrunkTimeoutAt, 110, `M6-RT-OpencodeDynamicBudget 违例：工具结束后 idleDeadline 棘轮未回落至 1x 预算 (got timeoutAt=${shrunkTimeoutAt})`)
            assert.equal(mgr.activeOwnerCount(), 0)
            mgr.dispose('shutdown')
          }

          // 4) ZCode 独立 startCallbackTurn()：挂载 zcode-callback 监测、过滤 session.titleUpdated / 空 state.updated / server-* 噪音、静默超时且迟到终态不双发
          {
            const zDir = await mkdtemp(path.join(dir, 'zcode-cb-'))
            const fakeZcodeCb = path.join(zDir, 'fake-zcode-cb.mjs')
            await writeFile(fakeZcodeCb, [
              `import readline from 'node:readline';`,
              `const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');`,
              `const rl = readline.createInterface({ input: process.stdin });`,
              `let sid = 'zc_cb_1';`,
              `let noiseTimer;`,
              `rl.on('line', (line) => {`,
              `  if (!line.trim()) return;`,
              `  const m = JSON.parse(line);`,
              `  if (m.method === 'session/create') return write({ jsonrpc: '2.0', id: m.id, result: { session: { sessionId: sid } } });`,
              `  if (m.method === 'session/subscribe') return write({ jsonrpc: '2.0', id: m.id, result: {} });`,
              `  if (m.method === 'session/send') {`,
              `    write({ jsonrpc: '2.0', id: m.id, result: {} });`,
              `    write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'session.updated', payload: { taskId: 'bg_cb_1', toolCallId: 'c_bg', toolName: 'Bash', taskKind: 'bash', status: 'running', description: 'cb bg' } } });`,
              `    write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'turn.completed', payload: { kind: 'turn.terminal', status: 'success', resultType: 'finish', tokenCount: 10, durationMs: 10 } } });`,
              `    setTimeout(() => {`,
              `      write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'session.updated', payload: { taskId: 'bg_cb_1', toolCallId: 'c_bg', toolName: 'Bash', taskKind: 'bash', status: 'completed' } } });`,
              `      write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'turn.started', payload: { backgroundSource: 'bash', inputSource: 'background_task', input: '<task-notification>bg_cb_1</task-notification>' } } });`,
              `      let n = 0;`,
              `      noiseTimer = setInterval(() => {`,
              `        n++;`,
              `        write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'session.titleUpdated', payload: { title: 't' + n } } });`,
              `        write({ jsonrpc: '2.0', method: 'state.updated', params: { patch: {} } });`,
              `        write({ jsonrpc: '2.0', id: 'server-' + n, method: 'server/noop', params: {} });`,
              `      }, 35);`,
              `      setTimeout(() => {`,
              `        clearInterval(noiseTimer);`,
              `        write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'turn.completed', payload: { kind: 'turn.terminal', status: 'success', resultType: 'finish', tokenCount: 5, durationMs: 5 } } });`,
              `      }, 750);`,
              `    }, 40);`,
              `    return;`,
              `  }`,
              `  if (m.method === 'session/stop' || m.method === 'session/close') {`,
              `    clearInterval(noiseTimer);`,
              `    return write({ jsonrpc: '2.0', id: m.id, result: {} });`,
              `  }`,
              `});`
            ].join('\n'), 'utf8')
            process.env.AGENTDECK_TURN_CAP_MS = '220'
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-rt-zcode-cb',
              mode: { default: 'enforce' }
            })
            const openedScopes = []
            const turnEnds = []
            const backend = ZcodeMod.createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fakeZcodeCb }))
            const session = await backend.start({
              prompt: 'trigger callback turn', workdir: zDir, mode: 'yolo',
              events: {
                onEvent: () => {},
                onTurnEnd: (r) => turnEnds.push(r),
                onTurnMonitorStart: (req) => {
                  openedScopes.push(req.scope)
                  return TurnSettleMod.openTurnSettleMonitor(req, { manager: mgr, identity: { taskId: 'zc-cb', runId: 'r1' }, targetId: `standalone:${req.scope}` })
                }
              }
            })
            try {
              const timedOut = await Promise.race([
                waitUntil('zcode callback timeout', () => turnEnds.length >= 1, 1400).then(() => true, () => false),
                sleep(1000).then(() => false)
              ])
              assert.equal(openedScopes.includes('zcode-callback'), true, `M6-RT-ZcodeCallbackAndNoise 违例：startCallbackTurn 未通过统一监测器挂载 zcode-callback (scopes=${openedScopes.join(',')})`)
              assert.equal(timedOut, true, 'M6-RT-ZcodeCallbackAndNoise 违例：噪音帧续命或缺失回调监测导致回调回合未按期超时')
              assert.equal(turnEnds[0]?.ok, false, 'M6-RT-ZcodeCallbackAndNoise 违例：噪音帧续命导致回调回合未超时反而按迟到终态成功')
              assert.equal(turnEnds[0]?.error?.includes('后台回调回合超时'), true, `M6-RT-ZcodeCallbackAndNoise 违例：预期回调超时文案 (got ${turnEnds[0]?.error})`)
              // 等迟到 turn.completed 抵达后确认绝不双发 onTurnEnd 且零 owner 泄漏
              await sleep(200)
              assert.equal(turnEnds.length, 1, 'M6-RT-ZcodeCallbackAndNoise 违例：迟到 turn.completed 导致双发 onTurnEnd')
              assert.equal(mgr.activeOwnerCount(), 0)
            } finally {
              await session.close().catch(() => {})
              mgr.dispose('shutdown')
            }
          }
        } finally {
          if (prevCap === undefined) delete process.env.AGENTDECK_TURN_CAP_MS
          else process.env.AGENTDECK_TURN_CAP_MS = prevCap
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      await runM6RtOpencodeAndZcodeCallback()
      console.log('PASS m6-rt-opencode-server-and-zcode-callback')

      // M6-10（红队二轮闭环 ccl_mxqgtve8_8889cf）：分种单降 turn（后台仍 enforce）后回调静默必解阻 + shadow 观察者不冒充交接、
      // 总结轮降级必清路由 openTurn 并退役连接、看门狗超时与 closeSession 共享单次 session.stop()、Claude 空 task_id 不撤排水窗
      const runM6R2Closure = async ({ RunnerCtor = TaskRunner, ClaudeMod = m6ClaudeMod } = {}) => {
        const prevIdle = process.env.AGENTDECK_TURN_IDLE_MS
        const prevDrain = process.env.AGENTDECK_BG_DRAIN_GRACE_MS
        const prevBgCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
        const prevPath = process.env.PATH ?? ''
        const dir = await mkdtemp(path.join(temp, 'm6-r2-closure-'))
        try {
          // 1) 分种单降（仅 turn→off、background-task 保持 enforce）：后台正常完成交还前台后若回调静默，必须经 degradedBgWaitWaiters 有界兜底
          //    无损 detach 解阻（绝不用树杀解阻，真实孙进程仍存活），绝不永久占槽；
          //    并覆盖 shadow 观察者隔离、双降跨 50ms、旧 attempt / 旧 runId 干扰
          {
            const isPidAlive = (pid) => {
              if (!Number.isFinite(pid) || pid <= 0) return false
              try { process.kill(pid, 0); return true } catch { return false }
            }
            const killPidQuiet = (pid) => {
              if (!Number.isFinite(pid) || pid <= 0) return
              try { process.kill(pid, 'SIGKILL') } catch {}
            }
            const fakeBinDir = path.join(dir, 'bin-partial')
            const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-m6-r2-partial')
            await mkdir(fakePkgDir, { recursive: true })
            const claudeJs = path.join(fakePkgDir, 'claude.js')
            const triggerFile = path.join(dir, 'partial-bg-complete')
            const pidFile = path.join(dir, 'partial-pids.json')
            await writeFile(claudeJs, [
              '#!/usr/bin/env node',
              `import fs from 'node:fs';`,
              `import cp from 'node:child_process';`,
              `import readline from 'node:readline';`,
              `const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');`,
              `const rl = readline.createInterface({ input: process.stdin });`,
              `rl.on('line', (line) => {`,
              `  if (!line.trim()) return;`,
              `  const bgChild = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });`,
              `  fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ cliPid: process.pid, childPid: bgChild.pid }), 'utf8');`,
              `  emit({ type: 'system', subtype: 'init', session_id: 'sess_m6_r2_p', claude_code_version: '2.1.286', model: 'fake-r2' });`,
              `  emit({ type: 'system', subtype: 'task_started', task_id: 'bg_p1', task_type: 'local_bash', description: 'partial bg', is_backgrounded: true });`,
              `  emit({ type: 'result', result: 'STARTED', is_error: false, duration_ms: 10, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } });`,
              `  const t = setInterval(() => {`,
              `    if (fs.existsSync(${JSON.stringify(triggerFile)})) {`,
              `      clearInterval(t);`,
              `      emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });`,
              `      emit({ type: 'system', subtype: 'init', session_id: 'sess_m6_r2_p', claude_code_version: '2.1.286', model: 'fake-r2' });`,
              `    }`,
              `  }, 20);`,
              `  setTimeout(() => process.exit(0), 30000);`,
              `});`
            ].join('\n'), 'utf8')
            if (process.platform === 'win32') {
              await writeFile(path.join(fakeBinDir, 'claude.cmd'), `@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-m6-r2-partial\\claude.js" %*\r\n`, 'utf8')
            } else {
              await writeFile(path.join(fakeBinDir, 'claude'), `#!/bin/sh\nexec node "${claudeJs}" "$@"\n`, { mode: 0o755 })
            }
            process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`
            process.env.AGENTDECK_TURN_IDLE_MS = '25000'
            process.env.AGENTDECK_BG_DRAIN_GRACE_MS = '60000'
            process.env.AGENTDECK_BG_WAIT_CAP_MS = '60000'
            const cDir = await mkdtemp(path.join(dir, 'store-partial-'))
            const store = new TaskStore(cDir)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-r2-partial',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const claude = ClaudeMod.createClaudeBackend()
            const runner = new RunnerCtor(store, new Map([['claude', claude]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            let spawnedPids = null
            try {
              const t = store.create({ title: 'partial-downgrade', prompt: 'go', workdir: cDir, backend: 'claude' })
              runner.enqueue(t)
              await waitUntil('r2 partial post-turn', () => store.get(t.id)?.backgroundWait?.phase === 'post-turn' && mgr.activeOwnerCount() === 2, 4000)
              spawnedPids = JSON.parse(await readFile(pidFile, 'utf8'))
              assert.equal(isPidAlive(spawnedPids.childPid), true, '前置：真实后台孙进程应处于存活态')
              // 仅将 turn 降级为 off，保持 background-task: enforce
              mgr.setMode({ default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'off', 'tool-call': 'enforce' } })
              await sleep(60)
              assert.equal(store.get(t.id)?.status, 'running', '仅降级 turn 时仍在跑的 background-task 等待不得被提前终止')
              // 放行后台任务正常完成并进入静默回调回合
              await writeFile(triggerFile, 'done', 'utf8')
              const unblocked = await Promise.race([
                waitUntil('r2 partial callback unblocked', () => store.get(t.id)?.status === 'failed' && runner.isIdle(), 2500).then(() => true, () => false),
                sleep(2200).then(() => false)
              ])
              assert.equal(unblocked, true, 'M6-R2-PartialDowngrade 违例：仅降级 turn 后后台正常完成进入静默回调时永久占槽挂死')
              assert.equal(mgr.activeOwnerCount(), 0)
              await sleep(80)
              assert.equal(isPidAlive(spawnedPids.childPid), true, 'M6-R2-PartialDowngrade-NoTreeKill 违例：单降有界兜底不得用树杀解阻（真实孙进程被误杀）')
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
              if (spawnedPids) {
                killPidQuiet(spawnedPids.childPid)
                killPidQuiet(spawnedPids.cliPid)
              }
            }

            // 1b) shadow 观察者不得冒充权威 background-task 接手方
            const shMgr = new clean.MonitorManager({
              clock: clean.createManualMonitorClock(),
              hostInstanceId: 'm6-r2-shadow-obs',
              mode: { default: 'off', kinds: { 'background-task': 'shadow', turn: 'enforce' } }
            })
            const obs = new m6BgObsMod.BackgroundTaskObserver({
              isCurrentRun: () => true,
              taskOf: () => ({ id: 't_sh', runId: 'r_sh', status: 'running' }),
              updateIf: () => true,
              pushTask: () => {},
              emitHostMonitorEvent: () => true,
              monitorManager: shMgr
            })
            const shCtrl = obs.onBackgroundWaitStart('t_sh', { since: 1000, totalMs: 5000, tasks: () => [{ taskId: 'b1', label: 'b1', startedAt: 1000, lastActivityAt: 1000 }], onCapped: () => {} }, { taskId: 't_sh', runId: 'r_sh' }, { id: 'turn_sh', seq: 1 })
            assert.equal(obs.backgroundWaitHandoverState('t_sh', 'r_sh'), 'none', 'M6-R2-PartialDowngrade 违例：shadow 观察者不得被判作权威接手方')
            shCtrl?.finish('released', 'disposed')
            shMgr.dispose('shutdown')

            // 1c) 双降跨 50ms（先降 turn，80ms 后再降 background-task）：必须无损 detach 退场、零挂起、零树杀
            const cDir2 = await mkdtemp(path.join(dir, 'store-dual50-'))
            await rm(triggerFile, { force: true }).catch(() => {})
            await rm(pidFile, { force: true }).catch(() => {})
            const store2 = new TaskStore(cDir2)
            const mgr2 = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-r2-dual50',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const runner2 = new RunnerCtor(store2, new Map([['claude', ClaudeMod.createClaudeBackend()]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr2 })
            let spawnedPids2 = null
            try {
              const t2 = store2.create({ title: 'dual-downgrade-over-50ms', prompt: 'go', workdir: cDir2, backend: 'claude' })
              runner2.enqueue(t2)
              await waitUntil('r2 dual50 post-turn', () => store2.get(t2.id)?.backgroundWait?.phase === 'post-turn' && mgr2.activeOwnerCount() === 2, 4000)
              spawnedPids2 = JSON.parse(await readFile(pidFile, 'utf8'))
              assert.equal(isPidAlive(spawnedPids2.childPid), true)
              mgr2.setMode({ default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'off', 'tool-call': 'enforce' } })
              await sleep(80)
              assert.equal(store2.get(t2.id)?.status, 'running', '双降跨 50ms 中间态不得提前中止仍在 enforce 的后台等待')
              mgr2.setMode({ default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'off', turn: 'off', 'tool-call': 'enforce' } })
              const dualUnblocked = await Promise.race([
                waitUntil('r2 dual50 unblocked', () => store2.get(t2.id)?.status === 'failed' && runner2.isIdle(), 2500).then(() => true, () => false),
                sleep(2200).then(() => false)
              ])
              assert.equal(dualUnblocked, true, 'M6-R2-PartialDowngrade 违例：双降跨 50ms 未能优雅退场或泄漏运行槽')
              assert.equal(mgr2.activeOwnerCount(), 0)
              await sleep(80)
              assert.equal(isPidAlive(spawnedPids2.childPid), true, 'M6-R2-PartialDowngrade-NoTreeKill 违例：双降跨 50ms 误杀后台孙进程')
            } finally {
              await runner2.shutdown()
              mgr2.dispose('shutdown')
              if (spawnedPids2) {
                killPidQuiet(spawnedPids2.childPid)
                killPidQuiet(spawnedPids2.cliPid)
              }
            }

            // 1d) 旧 attempt / 旧 runId 干扰隔离：旧 attempt 释放不污染新等待交接态，旧 runId 的 resumeWatchdog 不得误触发新 run 兜底
            {
              const intMgr = new clean.MonitorManager({
                clock: clean.createManualMonitorClock(),
                hostInstanceId: 'm6-r2-stale-interference',
                mode: { default: 'off', kinds: { 'background-task': 'enforce', turn: 'enforce' } }
              })
              let resumeCount = 0
              const intObs = new m6BgObsMod.BackgroundTaskObserver({
                isCurrentRun: () => true,
                taskOf: () => ({ id: 't_int', runId: 'r_int', status: 'running' }),
                updateIf: () => true,
                pushTask: () => {},
                emitHostMonitorEvent: () => true,
                monitorManager: intMgr,
                resumeWatchdog: () => { resumeCount++ }
              })
              const reqInt = { since: 1000, totalMs: 5000, tasks: () => [{ taskId: 'b1', label: 'b1', startedAt: 1000, lastActivityAt: 1000 }], onCapped: () => {} }
              const c1 = intObs.onBackgroundWaitStart('t_int', reqInt, { taskId: 't_int', runId: 'r_int' }, { id: 'turn_1', seq: 1 })
              const c2 = intObs.onBackgroundWaitStart('t_int', reqInt, { taskId: 't_int', runId: 'r_int' }, { id: 'turn_2', seq: 2 })
              c1?.finish('released', 'disposed')
              assert.equal(resumeCount, 0, '旧 attempt 释放不得提前恢复新 attempt 的 bg-wait 暂停')
              assert.equal(intObs.backgroundWaitHandoverState('t_int', 'r_int'), 'active', '新 attempt 权威等待仍应处于 active')
              assert.equal(intObs.backgroundWaitHandoverState('t_int', 'r_other'), 'none', '旧 run 的权威等待不得被另一 run 误认接手')
              c2?.finish('settled')
              intMgr.dispose('shutdown')

              // ExecutionKernel runId 匹配守卫：旧 runId 的 resumeWatchdog 不得提前武装新 run 的 degradedBgWaitWaiters
              const kMgr = new clean.MonitorManager({
                clock: clean.createSystemMonitorClock(),
                hostInstanceId: 'm6-r2-stale-run-resume',
                mode: { default: 'off', kinds: { 'background-task': 'enforce', turn: 'enforce' } }
              })
              let kHandover = 'active'
              const kKernel = new m6KernelMod.ExecutionKernel({
                turnBudgetMs: () => 40,
                status: () => 'running',
                taskSnapshot: () => ({ id: 't_k', status: 'running', runId: 'r_new' }),
                isCurrentRun: () => true,
                drainEvents: async () => {},
                registerOrphanLaunchCleanup: (_k, fn) => fn(),
                retainRetiredSession: () => {},
                purgeTaskWorkflowState: () => {},
                monitorManager: kMgr,
                backgroundWaitHandoverState: (_tid, rid) => (rid === 'r_new' ? kHandover : 'none')
              })
              kKernel.claims.set('t_k', { taskId: 't_k', runId: 'r_new' })
              const sent = kKernel.idleSentinel('t_k')
              kKernel.pauseWatchdog('t_k', 'bg-wait')
              let resolvedRes = null
              void sent.timeout.then((r) => { resolvedRes = r })
              kMgr.setMode({ default: 'off', kinds: { 'background-task': 'enforce', turn: 'off' } })
              await sleep(30)
              // 旧 runId 触发 resumeWatchdog（即便后台交接态此时放行也不得被旧 runId 误武装）：必须被忽略
              kHandover = 'none'
              kKernel.resumeWatchdog('t_k', 'bg-wait', 'r_old')
              await sleep(100)
              assert.equal(resolvedRes, null, '旧 runId 的 resumeWatchdog(' + "'bg-wait'" + ') 不得误触发新 run 的单降兜底')
              // 匹配的新 runId 触发：在有界窗口内解阻并带 background-wait-degraded
              kKernel.resumeWatchdog('t_k', 'bg-wait', 'r_new')
              await waitUntil('stale-run matched resume unblocks', () => resolvedRes !== null, 600)
              assert.equal(resolvedRes?.endReason, 'background-wait-degraded')
              kMgr.dispose('shutdown')
            }
          }

          // 2) 总结轮在途降级：不仅兑现 Promise，还必须清理 SessionTurnRouter.openTurn、调 session.stop() 并退役连接（不阻工作树会话释放）
          {
            const sDir = await mkdtemp(path.join(dir, 'summary-dg-'))
            const store = new TaskStore(sDir)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-r2-sum-dg',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            let summarySendStarted = false
            let summaryStopCalls = 0
            const backend = {
              id: 'm6-r2-sum-be', label: 'sum-dg', supportsResume: true,
              async probe() { return { ok: true, detail: '' } },
              async start({ events: raw, turn }) {
                setTimeout(() => {
                  raw.onEvent({ ts: Date.now(), kind: 'final', text: 'CHILD-OK' }, turn)
                  raw.onTurnEnd({ ok: true, response: 'CHILD-OK' }, turn)
                }, 10)
                return {
                  sessionId: 'sum_dg_sess', turnScoped: true,
                  async send() { summarySendStarted = true; return new Promise(() => {}) },
                  async stop() { summaryStopCalls++ },
                  async close() {}
                }
              }
            }
            process.env.AGENTDECK_TURN_IDLE_MS = '30000'
            const runner = new RunnerCtor(store, new Map([[backend.id, backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            try {
              const child = store.create({ title: 'sum-dg-child', prompt: 'work', workdir: sDir, backend: backend.id })
              runner.enqueue(child)
              await waitUntil('sum-dg child done', () => store.get(child.id)?.status === 'done' && runner.isIdle(), 3000)
              const session = runner.kernel.sessionOf(child.id)
              const router = runner.kernel.routerOf(session)
              const sumP = runner.sendChildSummaryTurn(child.id, 'summarize silently')
              await waitUntil('sum-dg send started', () => summarySendStarted && mgr.activeOwnerCount() === 1, 2000)
              mgr.setMode({ default: 'off', kinds: { turn: 'off' } })
              const sumRes = await Promise.race([sumP, sleep(1000).then(() => null)])
              assert.ok(sumRes && sumRes.ok === false, 'M6-R2-SummaryDowngradeRouter 违例：总结轮降级未兑现等待')
              assert.equal(router.hasOpenTurn(), false, 'M6-R2-SummaryDowngradeRouter 违例：总结轮降级后残留 router.openTurn 阻塞工作树释放')
              assert.equal(router.mayOpenNewTurn(), false, 'M6-R2-SummaryDowngradeRouter 违例：总结轮降级后未退役连接')
              assert.equal(summaryStopCalls >= 1, true, 'M6-R2-SummaryDowngradeRouter 违例：总结轮降级后未调用 session.stop()')
              assert.equal(await runner.kernel.releaseWorktreeSessions(sDir), true, 'M6-R2-SummaryDowngradeRouter 违例：残留 openTurn 阻断了 releaseWorktreeSessions')
              assert.equal(mgr.activeOwnerCount(), 0)
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
            }
          }

          // 3) 单次 stop 契约：已安装会话回合超时时，expireByIdleBudget 与失败收尾 closeSession 共享同一次 session.stop()，只发 1 次 stop
          {
            const d3 = await mkdtemp(path.join(dir, 'single-stop-'))
            const store = new TaskStore(d3)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-r2-single-stop',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            let stopCalls = 0
            const backend = {
              id: 'm6-r2-stop-be', label: 'single-stop', supportsResume: false,
              async probe() { return { ok: true, detail: '' } },
              async start() {
                return {
                  sessionId: 'single_stop_sess', turnScoped: true,
                  async send() {},
                  async stop() { stopCalls++ },
                  async close() {}
                }
              }
            }
            process.env.AGENTDECK_TURN_IDLE_MS = '120'
            const runner = new RunnerCtor(store, new Map([[backend.id, backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            try {
              const t = store.create({ title: 'single-stop-t', prompt: 'hang', workdir: d3, backend: backend.id })
              runner.enqueue(t)
              await waitUntil('r2 single-stop failed', () => store.get(t.id)?.status === 'failed' && runner.isIdle(), 3000)
              assert.equal(stopCalls, 1, `M6-R2-SingleStopOnTimeout 违例：超时与 closeSession 重复调用了 session.stop() (got ${stopCalls})`)
              assert.equal(mgr.activeOwnerCount(), 0)
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
            }
          }

          // 4) Claude 排水窗收到空 task_id 的 task_started 畸形帧绝不得撤排水窗或空挂监测器导致永久冻结
          {
            const fakeBinDir = path.join(dir, 'bin-empty-id')
            const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-m6-r2-emptyid')
            await mkdir(fakePkgDir, { recursive: true })
            const claudeJs = path.join(fakePkgDir, 'claude.js')
            await writeFile(claudeJs, [
              '#!/usr/bin/env node',
              `import readline from 'node:readline';`,
              `const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');`,
              `const rl = readline.createInterface({ input: process.stdin });`,
              `rl.on('line', (line) => {`,
              `  if (!line.trim()) return;`,
              `  emit({ type: 'system', subtype: 'init', session_id: 'sess_m6_empty_id', claude_code_version: '2.1.286', model: 'fake-empty' });`,
              `  emit({ type: 'system', subtype: 'task_started', task_id: 'bg_valid', task_type: 'local_bash', description: 'valid bg', is_backgrounded: true });`,
              `  emit({ type: 'result', result: 'STARTED_EMPTY_TEST', is_error: false, duration_ms: 10, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } });`,
              `  setTimeout(() => emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }), 40);`,
              `  setTimeout(() => emit({ type: 'system', subtype: 'task_started', task_id: '', task_type: 'local_bash', description: 'malformed', is_backgrounded: true }), 80);`,
              `  setTimeout(() => process.exit(0), 30000);`,
              `});`
            ].join('\n'), 'utf8')
            if (process.platform === 'win32') {
              await writeFile(path.join(fakeBinDir, 'claude.cmd'), `@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-m6-r2-emptyid\\claude.js" %*\r\n`, 'utf8')
            } else {
              await writeFile(path.join(fakeBinDir, 'claude'), `#!/bin/sh\nexec node "${claudeJs}" "$@"\n`, { mode: 0o755 })
            }
            process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`
            process.env.AGENTDECK_TURN_IDLE_MS = '25000'
            process.env.AGENTDECK_BG_DRAIN_GRACE_MS = '180'
            process.env.AGENTDECK_BG_WAIT_CAP_MS = '60000'
            const cDir = await mkdtemp(path.join(dir, 'store-emptyid-'))
            const store = new TaskStore(cDir)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-r2-emptyid',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const claude = ClaudeMod.createClaudeBackend()
            const runner = new RunnerCtor(store, new Map([['claude', claude]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            try {
              const t = store.create({ title: 'claude-empty-taskid', prompt: 'go', workdir: cDir, backend: 'claude' })
              runner.enqueue(t)
              const finished = await Promise.race([
                waitUntil('r2 empty taskid drained', () => store.get(t.id)?.status !== 'running' && runner.isIdle(), 2000).then(() => true, () => false),
                sleep(1800).then(() => false)
              ])
              assert.equal(finished, true, 'M6-R2-ClaudeEmptyTaskIdDrain 违例：空 task_id 的 task_started 撤销了排水窗并空挂监测器导致永久冻结')
              assert.equal(mgr.activeOwnerCount(), 0)
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
            }
          }
        } finally {
          process.env.PATH = prevPath
          if (prevIdle === undefined) delete process.env.AGENTDECK_TURN_IDLE_MS
          else process.env.AGENTDECK_TURN_IDLE_MS = prevIdle
          if (prevDrain === undefined) delete process.env.AGENTDECK_BG_DRAIN_GRACE_MS
          else process.env.AGENTDECK_BG_DRAIN_GRACE_MS = prevDrain
          if (prevBgCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
          else process.env.AGENTDECK_BG_WAIT_CAP_MS = prevBgCap
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      await runM6R2Closure()
      console.log('PASS m6-r2-partial-downgrade-summary-stop-claude-taskid')

      // M6-11（红队三轮闭环 ccl_mxqj6cik_e27d6b）：
      // 1) 已安装会话 ZCode / Claude 续聊 / AGY 续聊全链分种单降走专用 detachDegradedTurn（真实孙进程保活、零树杀、零 session/stop、健康回调自然完成对照）；
      // 2) BackgroundTaskObserver 外部降级 onSettled→onReleased 真实写入 recentDowngradedWaits + 同回合 A 交还兜底窗口内再入权威后台等待 B 不被 A 计时器提前截断；
      // 3) OpenCode Server 全部中止入口（双并发逆序 stop / 本地超时）统一排空 + 在途 /abort 隔离窗期间丢弃迟到 session.error 与 text+idle 绝不误结 B。
      const runM6R3Closure = async ({
        RunnerCtor = TaskRunner,
        KernelMod = m6KernelMod,
        BgObsMod = m6BgObsMod,
        ZcodeMod = m6ZcodeMod,
        ClaudeMod = m6ClaudeMod,
        AgyMod = m6AgyMod,
        OpencodeMod = m6OpencodeMod,
        only
      } = {}) => {
        const prevIdle = process.env.AGENTDECK_TURN_IDLE_MS
        const prevDrain = process.env.AGENTDECK_BG_DRAIN_GRACE_MS
        const prevBgCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
        const prevPath = process.env.PATH ?? ''
        const isPidAlive = (pid) => {
          if (!Number.isFinite(pid) || pid <= 0) return false
          try { process.kill(pid, 0); return true } catch { return false }
        }
        const killPidQuiet = (pid) => {
          if (!Number.isFinite(pid) || pid <= 0) return
          try { process.kill(pid, 'SIGKILL') } catch {}
        }
        const dir = await mkdtemp(path.join(temp, 'm6-r3-closure-'))
        try {
          // 1) ZCode 已安装会话续聊分种单降：走 session.detachDegradedTurn（绝不走 session.detach()/conn.kill() 树杀），真实孙进程与 server 均保活且零 session/stop
          if (!only || only === 'zcode') {
            const zDir = await mkdtemp(path.join(dir, 'zcode-installed-'))
            const triggerFile = path.join(zDir, 'z-bg-done')
            const pidFile = path.join(zDir, 'z-pids.json')
            const stopLogFile = path.join(zDir, 'z-stops.log')
            const fakeZcode = path.join(zDir, 'fake-zcode-r3.mjs')
            await writeFile(fakeZcode, [
              `import fs from 'node:fs';`,
              `import cp from 'node:child_process';`,
              `import readline from 'node:readline';`,
              `const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n');`,
              `let sid = 'z_r3_sess'; let sendCount = 0;`,
              `const rl = readline.createInterface({ input: process.stdin });`,
              `rl.on('line', (line) => {`,
              `  if (!line.trim()) return;`,
              `  let m; try { m = JSON.parse(line); } catch { return; }`,
              `  if (m.method === 'session/create') { write({ jsonrpc: '2.0', id: 'p1', method: 'session/requestRuntimePreferences', params: {} }); return write({ jsonrpc: '2.0', id: m.id, result: { session: { sessionId: sid } } }); }`,
              `  if (m.method === 'session/subscribe' || m.method === 'session/setModel') return write({ jsonrpc: '2.0', id: m.id, result: {} });`,
              `  if (m.method === 'session/send') {`,
              `    sendCount++;`,
              `    write({ jsonrpc: '2.0', id: m.id, result: { ok: true } });`,
              `    if (sendCount === 1) {`,
              `      write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'model.streaming', payload: { text: 'Z-INIT-OK' } } });`,
              `      write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'turn.completed', payload: { kind: 'turn.terminal', status: 'success', resultType: 'finish', tokenCount: 5, durationMs: 5 } } });`,
              `      return;`,
              `    }`,
              `    const bgChild = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });`,
              `    fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ serverPid: process.pid, childPid: bgChild.pid }), 'utf8');`,
              `    write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'session.updated', payload: { taskId: 'z_bg_1', toolCallId: 'zc1', toolName: 'Bash', taskKind: 'bash', status: 'running', command: 'sleep 30' } } });`,
              `    write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'model.streaming', payload: { text: 'Z-BG-STARTED' } } });`,
              `    write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'turn.completed', payload: { kind: 'turn.terminal', status: 'success', resultType: 'finish', tokenCount: 5, durationMs: 5 } } });`,
              `    const t = setInterval(() => {`,
              `      if (fs.existsSync(${JSON.stringify(triggerFile)})) {`,
              `        clearInterval(t);`,
              `        write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'session.updated', payload: { taskId: 'z_bg_1', toolCallId: 'zc1', toolName: 'Bash', taskKind: 'bash', status: 'completed' } } });`,
              `        write({ jsonrpc: '2.0', method: 'session/event', params: { sessionId: sid, type: 'turn.started', payload: { backgroundSource: 'bash', inputSource: 'background_task', input: '<task-notification>z_bg_1</task-notification>' } } });`,
              `      }`,
              `    }, 20);`,
              `    return;`,
              `  }`,
              `  if (m.method === 'session/stop') { fs.appendFileSync(${JSON.stringify(stopLogFile)}, 'stop\\n', 'utf8'); return write({ jsonrpc: '2.0', id: m.id, result: {} }); }`,
              `  if (m.method === 'session/close') return write({ jsonrpc: '2.0', id: m.id, result: {} });`,
              `});`
            ].join('\n'), 'utf8')
            process.env.AGENTDECK_TURN_IDLE_MS = '25000'
            process.env.AGENTDECK_BG_DRAIN_GRACE_MS = '60000'
            process.env.AGENTDECK_BG_WAIT_CAP_MS = '60000'
            const store = new TaskStore(zDir)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-r3-zcode',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const zcode = ZcodeMod.createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fakeZcode }))
            const runner = new RunnerCtor(store, new Map([['zcode', zcode]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            let pids = null
            try {
              const t = store.create({ title: 'zcode-installed-partial', prompt: 'turn 1', workdir: zDir, backend: 'zcode' })
              runner.enqueue(t)
              await waitUntil('r3 zcode turn1 done', () => store.get(t.id)?.status === 'done' && !!runner.kernel.sessionOf(t.id), 4000)
              // 发起已安装会话上的续聊（进入 post-turn bg-wait）
              const fuP = runner.followUp(t.id, 'turn 2 bg', { wait: false })
              await fuP
              await waitUntil('r3 zcode post-turn', () => store.get(t.id)?.backgroundWait?.phase === 'post-turn' && mgr.activeOwnerCount() === 2, 4000)
              pids = JSON.parse(await readFile(pidFile, 'utf8'))
              assert.equal(isPidAlive(pids.childPid), true, '前置：ZCode 真实孙进程应存活')
              mgr.setMode({ default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'off', 'tool-call': 'enforce' } })
              await sleep(60)
              assert.equal(store.get(t.id)?.status, 'running')
              await writeFile(triggerFile, 'done', 'utf8')
              const unblocked = await Promise.race([
                waitUntil('r3 zcode unblocked', () => store.get(t.id)?.status === 'failed' && runner.isIdle(), 2500).then(() => true, () => false),
                sleep(2200).then(() => false)
              ])
              assert.equal(unblocked, true, 'M6-R3-ZcodeInstalledNoTreeKill 违例：ZCode 已安装会话单降后回调静默未解阻')
              assert.equal(mgr.activeOwnerCount(), 0)
              await sleep(600)
              assert.equal(isPidAlive(pids.serverPid) && isPidAlive(pids.childPid), true, 'M6-R3-ZcodeInstalledNoTreeKill 违例：ZCode 已安装会话单降误走 session.detach()/conn.kill() 树杀真实孙进程')
              const stopSent = await readFile(stopLogFile, 'utf8').catch(() => '')
              assert.equal(stopSent.trim(), '', `M6-R3-ZcodeInstalledNoTreeKill 违例：无损 detach 不得发 session/stop (got ${stopSent})`)
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
              if (pids) { killPidQuiet(pids.childPid); killPidQuiet(pids.serverPid) }
            }
          }

          // 2) Claude 已安装会话续聊分种单降（真实孙进程保活）+ 健康回调自然完成对照
          if (!only || only === 'claude') {
            const fakeBinDir = path.join(dir, 'bin-claude-r3')
            const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-m6-r3-claude')
            await mkdir(fakePkgDir, { recursive: true })
            const claudeJs = path.join(fakePkgDir, 'claude.js')
            const triggerFile = path.join(dir, 'claude-r3-bg-done')
            const pidFile = path.join(dir, 'claude-r3-pids.json')
            await writeFile(claudeJs, [
              '#!/usr/bin/env node',
              `import fs from 'node:fs';`,
              `import cp from 'node:child_process';`,
              `const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');`,
              `const chunks = [];`,
              `process.stdin.setEncoding('utf8');`,
              `process.stdin.on('data', (c) => chunks.push(c));`,
              `process.stdin.on('end', () => {`,
              `  const msg = chunks.join('');`,
              `  if (msg.includes('PLAIN_TURN1')) {`,
              `    emit({ type: 'system', subtype: 'init', session_id: 'sess_cl_r3', claude_code_version: '2.1.286', model: 'fake-r3' });`,
              `    emit({ type: 'result', result: 'CL-TURN1-OK', is_error: false, duration_ms: 5, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 5, output_tokens: 2 } });`,
              `    return process.exit(0);`,
              `  }`,
              `  const healthy = msg.includes('HEALTHY_CB');`,
              `  const bgChild = healthy ? null : cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });`,
              `  if (bgChild) fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ cliPid: process.pid, childPid: bgChild.pid }), 'utf8');`,
              `  emit({ type: 'system', subtype: 'init', session_id: 'sess_cl_r3', claude_code_version: '2.1.286', model: 'fake-r3' });`,
              `  emit({ type: 'system', subtype: 'task_started', task_id: 'bg_cl_r3', task_type: 'local_bash', description: 'followup bg', is_backgrounded: true });`,
              `  emit({ type: 'result', result: 'BG-STARTED', is_error: false, duration_ms: 10, num_turns: 1, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } });`,
              `  const t = setInterval(() => {`,
              `    if (fs.existsSync(${JSON.stringify(triggerFile)})) {`,
              `      clearInterval(t);`,
              `      emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });`,
              `      emit({ type: 'system', subtype: 'init', session_id: 'sess_cl_r3', claude_code_version: '2.1.286', model: 'fake-r3' });`,
              `      if (healthy) {`,
              `        setTimeout(() => {`,
              `          emit({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'HEALTHY_CB_OK' }] } });`,
              `          emit({ type: 'result', result: 'HEALTHY_CB_OK', is_error: false, duration_ms: 15, num_turns: 2, total_cost_usd: 0.02, usage: { input_tokens: 12, output_tokens: 6 } });`,
              `          setTimeout(() => process.exit(0), 30);`,
              `        }, 25);`,
              `      }`,
              `    }`,
              `  }, 20);`,
              `  setTimeout(() => process.exit(0), 30000);`,
              `});`
            ].join('\n'), 'utf8')
            if (process.platform === 'win32') {
              await writeFile(path.join(fakeBinDir, 'claude.cmd'), `@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-m6-r3-claude\\claude.js" %*\r\n`, 'utf8')
            } else {
              await writeFile(path.join(fakeBinDir, 'claude'), `#!/bin/sh\nexec node "${claudeJs}" "$@"\n`, { mode: 0o755 })
            }
            process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`
            process.env.AGENTDECK_TURN_IDLE_MS = '25000'
            process.env.AGENTDECK_BG_DRAIN_GRACE_MS = '60000'
            process.env.AGENTDECK_BG_WAIT_CAP_MS = '60000'
            const cDir = await mkdtemp(path.join(dir, 'store-claude-r3-'))
            const store = new TaskStore(cDir)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-r3-claude-fu',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const runner = new RunnerCtor(store, new Map([['claude', ClaudeMod.createClaudeBackend()]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            let pids = null
            try {
              const t = store.create({ title: 'claude-fu-partial', prompt: 'PLAIN_TURN1', workdir: cDir, backend: 'claude' })
              runner.enqueue(t)
              await waitUntil('r3 claude turn1 done', () => store.get(t.id)?.status === 'done' && !!runner.kernel.sessionOf(t.id), 4000)
              await runner.followUp(t.id, 'FOLLOWUP_SILENT_BG', { wait: false })
              await waitUntil('r3 claude fu post-turn', () => store.get(t.id)?.backgroundWait?.phase === 'post-turn' && mgr.activeOwnerCount() === 2, 4000)
              pids = JSON.parse(await readFile(pidFile, 'utf8'))
              assert.equal(isPidAlive(pids.childPid), true)
              mgr.setMode({ default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'off', 'tool-call': 'enforce' } })
              await sleep(60)
              await writeFile(triggerFile, 'done', 'utf8')
              const unblocked = await Promise.race([
                waitUntil('r3 claude fu unblocked', () => store.get(t.id)?.status === 'failed' && runner.isIdle(), 2500).then(() => true, () => false),
                sleep(2200).then(() => false)
              ])
              assert.equal(unblocked, true, 'M6-R3-ClaudeFollowUpNoTreeKill 违例：Claude 续聊单降后静默回调未解阻')
              assert.equal(mgr.activeOwnerCount(), 0)
              await sleep(400)
              assert.equal(isPidAlive(pids.childPid), true, 'M6-R3-ClaudeFollowUpNoTreeKill 违例：Claude 续聊单降误杀真实孙进程')
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
              if (pids) { killPidQuiet(pids.childPid); killPidQuiet(pids.cliPid) }
            }

            // 2b) 对照组：单降后后台完成且健康回调在有界窗口（300ms）内自然收尾 → 正常 done 且交付回调全文
            await rm(triggerFile, { force: true }).catch(() => {})
            const cDirH = await mkdtemp(path.join(dir, 'store-claude-healthy-'))
            const storeH = new TaskStore(cDirH)
            const mgrH = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-r3-claude-healthy',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const runnerH = new RunnerCtor(storeH, new Map([['claude', ClaudeMod.createClaudeBackend()]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgrH })
            try {
              const th = storeH.create({ title: 'claude-healthy-cb', prompt: 'HEALTHY_CB', workdir: cDirH, backend: 'claude' })
              runnerH.enqueue(th)
              await waitUntil('r3 healthy post-turn', () => storeH.get(th.id)?.backgroundWait?.phase === 'post-turn' && mgrH.activeOwnerCount() === 2, 4000)
              mgrH.setMode({ default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'off', 'tool-call': 'enforce' } })
              await sleep(50)
              await writeFile(triggerFile, 'done', 'utf8')
              await waitUntil('r3 healthy cb done', () => storeH.get(th.id)?.status === 'done' && runnerH.isIdle(), 3000, () => `status=${storeH.get(th.id)?.status} err=${storeH.get(th.id)?.error}`)
              assert.equal(storeH.get(th.id)?.result, 'HEALTHY_CB_OK', '健康回调在有界窗口内自然完成时不得被单降兜底误截断')
              assert.equal(mgrH.activeOwnerCount(), 0)
            } finally {
              await runnerH.shutdown()
              mgrH.dispose('shutdown')
            }
          }

          // 3) AGY 已安装会话续聊分种单降：走 session.detachDegradedTurn，真实孙进程保活且 runner.isIdle()
          if (!only || only === 'agy') {
            const fakeBinDir = path.join(dir, 'bin-agy-r3')
            const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-m6-r3-agy')
            await mkdir(fakePkgDir, { recursive: true })
            const agyJs = path.join(fakePkgDir, 'agy.js')
            const triggerFile = path.join(dir, 'agy-r3-bg-done')
            const pidFile = path.join(dir, 'agy-r3-pids.json')
            await writeFile(agyJs, [
              '#!/usr/bin/env node',
              `import fs from 'node:fs';`,
              `import cp from 'node:child_process';`,
              `const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');`,
              `const su = (u) => emit({ event: 'step_update', step_update: u });`,
              `if (process.argv.includes('--version')) { process.stdout.write('agy 1.5.32\\n'); process.exit(0); }`,
              `let buf = '';`,
              `process.stdin.on('data', (c) => { buf += c.toString(); });`,
              `process.stdin.on('end', () => {`,
              `  if (buf.includes('AGY_TURN1')) {`,
              `    emit({ event: 'init', conversation_id: 'conv_agy_r3', init: { model: 'gemini-fake' } });`,
              `    emit({ event: 'result', result: { conversation_id: 'conv_agy_r3', status: 'SUCCESS', response: 'AGY-T1-OK', duration_seconds: 0.1, num_turns: 1, usage: { input_tokens: 5, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 7 } } });`,
              `    return process.exit(0);`,
              `  }`,
              `  const bgChild = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });`,
              `  fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ cliPid: process.pid, childPid: bgChild.pid }), 'utf8');`,
              `  emit({ event: 'init', conversation_id: 'conv_agy_r3', init: { model: 'gemini-fake' } });`,
              `  su({ conversation_id: 'conv_agy_r3', step_index: 2, state: 'ACTIVE', step_type: 'subagent', tool_name: 'invoke_subagent', tool_info: { name: 'invoke_subagent', parameters: { Role: 'Worker' } } });`,
              `  su({ conversation_id: 'conv_agy_r3', step_index: 2, state: 'DONE', step_type: 'subagent', duration_seconds: 0.1, tool_info: { name: 'invoke_subagent', parameters: { Role: 'Worker' }, output: 'launched' } });`,
              `  su({ conversation_id: 'conv_agy_r3', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'AGY-BG-WAIT' });`,
              `  su({ conversation_id: 'conv_agy_r3', step_index: 3, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 12 } });`,
              `  const t = setInterval(() => {`,
              `    if (fs.existsSync(${JSON.stringify(triggerFile)})) {`,
              `      clearInterval(t);`,
              `      su({ conversation_id: 'conv_agy_r3', step_index: 4, state: 'DONE', step_type: 'system_message', text_delta: 'subagent done' });`,
              `    }`,
              `  }, 20);`,
              `  setTimeout(() => process.exit(0), 30000);`,
              `});`
            ].join('\n'), 'utf8')
            if (process.platform === 'win32') {
              await writeFile(path.join(fakeBinDir, 'agy.cmd'), `@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-m6-r3-agy\\agy.js" %*\r\n`, 'utf8')
            } else {
              await writeFile(path.join(fakeBinDir, 'agy'), `#!/bin/sh\nexec node "${agyJs}" "$@"\n`, { mode: 0o755 })
            }
            process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath}`
            process.env.AGENTDECK_TURN_IDLE_MS = '25000'
            process.env.AGENTDECK_BG_WAIT_CAP_MS = '60000'
            const aDir = await mkdtemp(path.join(dir, 'store-agy-r3-'))
            const store = new TaskStore(aDir)
            const mgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-r3-agy-fu',
              mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce' } }
            })
            const runner = new RunnerCtor(store, new Map([['agy', AgyMod.createAgyBackend()]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), undefined, { monitorManager: mgr })
            let pids = null
            try {
              const t = store.create({ title: 'agy-fu-partial', prompt: 'AGY_TURN1', workdir: aDir, backend: 'agy' })
              runner.enqueue(t)
              await waitUntil('r3 agy turn1 done', () => store.get(t.id)?.status === 'done' && !!runner.kernel.sessionOf(t.id), 4000)
              await runner.followUp(t.id, 'AGY_FU_BG', { wait: false })
              await waitUntil('r3 agy fu post-turn', () => store.get(t.id)?.backgroundWait?.phase === 'post-turn' && mgr.activeOwnerCount() === 2, 4000)
              pids = JSON.parse(await readFile(pidFile, 'utf8'))
              assert.equal(isPidAlive(pids.childPid), true)
              mgr.setMode({ default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'off', 'tool-call': 'enforce' } })
              await sleep(60)
              await writeFile(triggerFile, 'done', 'utf8')
              const unblocked = await Promise.race([
                waitUntil('r3 agy fu unblocked', () => store.get(t.id)?.status === 'failed' && runner.isIdle(), 2500).then(() => true, () => false),
                sleep(2200).then(() => false)
              ])
              assert.equal(unblocked, true, 'M6-R3-AgyFollowUpNoTreeKill 违例：AGY 续聊单降后静默回调未解阻')
              assert.equal(mgr.activeOwnerCount(), 0)
              await sleep(400)
              assert.equal(isPidAlive(pids.childPid), true, 'M6-R3-AgyFollowUpNoTreeKill 违例：AGY 续聊单降误杀真实孙进程')
            } finally {
              await runner.shutdown()
              mgr.dispose('shutdown')
              if (pids) { killPidQuiet(pids.childPid); killPidQuiet(pids.cliPid) }
            }
          }

          // 4) 后台交接代次竞态：
          //    4a) 外部降级时 background-wait-monitor 先调 onSettled 再调 onReleased，recentDowngradedWaits 必须真实写入 'downgraded'
          //    4b) 同回合 A 交还武装兜底计时器后，在窗口内重入权威后台等待 B → pauseWatchdog('bg-wait') 必须撤销 A 的计时器，绝不提前截断 B
          if (!only || only === 'handover') {
            // 4a
            const hoMgr = new clean.MonitorManager({
              clock: clean.createManualMonitorClock(),
              hostInstanceId: 'm6-r3-ho-downgraded',
              mode: { default: 'off', kinds: { 'background-task': 'enforce', turn: 'enforce' } }
            })
            const hoObs = new BgObsMod.BackgroundTaskObserver({
              isCurrentRun: () => true,
              taskOf: () => ({ id: 't_ho', runId: 'r_ho', status: 'running' }),
              updateIf: () => true,
              pushTask: () => {},
              emitHostMonitorEvent: () => true,
              monitorManager: hoMgr
            })
            hoObs.onBackgroundWaitStart(
              't_ho',
              { since: 1000, totalMs: 5000, tasks: () => [{ taskId: 'b1', label: 'b1', startedAt: 1000, lastActivityAt: 1000 }], onCapped: () => {}, onReleased: () => {} },
              { taskId: 't_ho', runId: 'r_ho' },
              { id: 'turn_ho', seq: 1 }
            )
            assert.equal(hoObs.backgroundWaitHandoverState('t_ho', 'r_ho'), 'active')
            hoMgr.setMode({ default: 'off', kinds: { 'background-task': 'off', turn: 'enforce' } })
            await sleep(20)
            assert.equal(
              hoObs.backgroundWaitHandoverState('t_ho', 'r_ho'),
              'downgraded',
              'M6-R3-HandoverDowngradedState 违例：外部降级 onSettled→onReleased 后未写入 recentDowngradedWaits'
            )
            assert.equal(hoObs.backgroundWaitHandoverState('t_ho', 'r_other'), 'none')
            hoMgr.dispose('shutdown')

            // 4b
            const bMgr = new clean.MonitorManager({
              clock: clean.createSystemMonitorClock(),
              hostInstanceId: 'm6-r3-same-turn-b',
              mode: { default: 'off', kinds: { 'background-task': 'enforce', turn: 'enforce' } }
            })
            let handoverMode = 'active'
            const bKernel = new KernelMod.ExecutionKernel({
              turnBudgetMs: () => 80,
              status: () => 'running',
              taskSnapshot: () => ({ id: 't_ab', status: 'running', runId: 'r_ab' }),
              isCurrentRun: () => true,
              drainEvents: async () => {},
              registerOrphanLaunchCleanup: (_k, fn) => fn(),
              retainRetiredSession: () => {},
              purgeTaskWorkflowState: () => {},
              monitorManager: bMgr,
              backgroundWaitHandoverState: (_tid, rid) => (rid === 'r_ab' ? handoverMode : 'none')
            })
            bKernel.claims.set('t_ab', { taskId: 't_ab', runId: 'r_ab' })
            const sent = bKernel.idleSentinel('t_ab')
            bKernel.pauseWatchdog('t_ab', 'bg-wait')
            let resolved = null
            void sent.timeout.then((r) => { resolved = r })
            bMgr.setMode({ default: 'off', kinds: { 'background-task': 'enforce', turn: 'off' } })
            await sleep(25)
            // 后台 A 完成 → 交还并武装 80ms 兜底
            handoverMode = 'none'
            bKernel.resumeWatchdog('t_ab', 'bg-wait', 'r_ab')
            await sleep(20)
            // 同一回合在 80ms 兜底到期前重新进入权威后台等待 B
            handoverMode = 'active'
            bKernel.pauseWatchdog('t_ab', 'bg-wait')
            await sleep(150)
            assert.equal(resolved, null, 'M6-R3-SameTurnBgBNotAborted 违例：A 的兜底计时器未撤销，提前截断了同回合新进入的权威后台等待 B')
            // B 最终完成交还 → 静默回调在有界兜底内解阻
            handoverMode = 'none'
            bKernel.resumeWatchdog('t_ab', 'bg-wait', 'r_ab')
            await waitUntil('r3 bg B fallback resolves', () => resolved !== null, 600)
            assert.equal(resolved?.endReason, 'background-wait-degraded')
            bMgr.dispose('shutdown')
          }

          // 5) OpenCode Server：双并发逆序 /abort 排空 + 本地超时 /abort 纳入追踪 + 等待期内旧 session.error / text+idle 完全隔离
          if (!only || only === 'opencode') {
            // 5a) 双并发逆序 stop + 等待期旧 session.error / text+idle 隔离
            let sseController
            let promptCount = 0
            let abortCount = 0
            const abortGates = []
            const pushSse = (obj) => sseController?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`))
            const fakeFetch = async (input, init = {}) => {
              const u = new URL(input)
              if (u.pathname === '/session' && init.method === 'POST') return Response.json({ id: 'oc_r3_sess' })
              if (u.pathname === '/session/oc_r3_sess/prompt_async') { promptCount++; return new Response(null, { status: 204 }) }
              if (u.pathname === '/session/oc_r3_sess/message') return Response.json([])
              if (u.pathname === '/session/oc_r3_sess/abort') {
                abortCount++
                let release
                const gate = new Promise((resolve) => { release = resolve })
                abortGates.push(release)
                await gate
                return Response.json(true)
              }
              if (u.pathname === '/session/oc_r3_sess') return Response.json(true)
              if (u.pathname === '/event') {
                const stream = new ReadableStream({
                  start(controller) {
                    sseController = controller
                    init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
                  }
                })
                return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
              }
              throw new Error(`Unexpected ${u.pathname}`)
            }
            const oc = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch, skipVersionProbe: true })
            const turnEnds = []
            const startP = oc.start({ prompt: 'init', workdir: dir, mode: 'build', idleTimeoutMs: 2000, events: { onEvent: () => {}, onTurnEnd: (r) => turnEnds.push(r) } })
            await waitUntil('oc r3 init', () => promptCount === 1 && !!sseController, 2000)
            pushSse({ id: 'r3-i1', type: 'message.part.delta', properties: { sessionID: 'oc_r3_sess', field: 'text', delta: 'INIT' } })
            pushSse({ id: 'r3-i2', type: 'session.idle', properties: { sessionID: 'oc_r3_sess' } })
            const session = await startP
            try {
              // 发起两枚并发 stop（abort #1 慢、abort #2 快，逆序返回）+ 等待期间投递迟到 session.error
              const s1 = session.stop()
              const s2 = session.stop()
              await waitUntil('oc r3 dual aborts sent', () => abortCount === 2, 1000)
              let turnBErr = null
              const turnBP = session.send('turn B after err').catch((e) => { turnBErr = e })
              await sleep(30)
              // 逆序先放行 abort #2，此时 abort #1 仍在途 → 绝不能提前发 prompt_async！
              abortGates[1]()
              await s2
              await sleep(40)
              assert.equal(promptCount, 1, `M6-R3-OpencodeDualAbortOrder 违例：后发 abort 先返回即放行新 prompt，未等全部在途 abort 排空 (promptCount=${promptCount})`)
              // 在 abort #1 仍在途期间推入旧回合迟到 session.error → 绝不得提前结算 B！
              pushSse({ id: 'r3-stale-err', type: 'session.error', properties: { sessionID: 'oc_r3_sess', error: { message: 'stale turn A aborted' } } })
              await sleep(30)
              assert.equal(turnBErr, null, `M6-R3-OpencodePendingAbortIsolation 违例：等待旧 /abort 期间迟到 session.error 提前杀死了尚未发送的 B (${turnBErr})`)
              // 放行 abort #1 → 现在 B 才发 prompt #2 并正常完成
              abortGates[0]()
              await s1
              await waitUntil('oc r3 turn B prompted', () => promptCount === 2 || turnBErr !== null, 2000)
              assert.equal(turnBErr, null, `M6-R3-OpencodePendingAbortIsolation 违例：B 在 /abort 收口前被错误结算 (${turnBErr})`)
              pushSse({ id: 'r3-bt', type: 'message.part.delta', properties: { sessionID: 'oc_r3_sess', field: 'text', delta: 'B-AFTER-ERR' } })
              pushSse({ id: 'r3-bi', type: 'session.idle', properties: { sessionID: 'oc_r3_sess' } })
              await turnBP
              assert.equal(turnEnds[turnEnds.length - 1]?.ok && turnEnds[turnEnds.length - 1]?.response === 'B-AFTER-ERR', true, 'M6-R3-OpencodePendingAbortIsolation 违例：B 未收到干净回复')

              // 5b) 等待旧 /abort 期间推入迟到 text + session.idle → 绝不得把旧文本当 B 的成功结果提前收口！
              const s3 = session.stop()
              await waitUntil('oc r3 abort 3 sent', () => abortCount === 3, 1000)
              const turnCP = session.send('turn C after text+idle')
              turnCP.catch(() => {})
              await sleep(30)
              pushSse({ id: 'r3-stale-txt', type: 'message.part.delta', properties: { sessionID: 'oc_r3_sess', field: 'text', delta: 'STALE-A-TEXT' } })
              pushSse({ id: 'r3-stale-idle', type: 'session.idle', properties: { sessionID: 'oc_r3_sess' } })
              await sleep(40)
              assert.equal(promptCount, 2, 'M6-R3-OpencodePendingAbortIsolation 违例：等待期未阻断 prompt 或提前退出')
              abortGates[2]()
              await s3
              await waitUntil('oc r3 turn C prompted', () => promptCount === 3, 2000)
              pushSse({ id: 'r3-ct', type: 'message.part.delta', properties: { sessionID: 'oc_r3_sess', field: 'text', delta: 'C-CLEAN' } })
              pushSse({ id: 'r3-ci', type: 'session.idle', properties: { sessionID: 'oc_r3_sess' } })
              await turnCP
              assert.equal(turnEnds[turnEnds.length - 1]?.response, 'C-CLEAN', `M6-R3-OpencodePendingAbortIsolation 违例：迟到 text+idle 污染或误结了 C (got ${turnEnds[turnEnds.length - 1]?.response})`)

              // 5c) 本地超时 onTimeout 发出的 /abort 必须纳入 inFlightAborts 追踪：紧随其后的新回合必须等它收口再发 prompt
              const turnTimeoutErr = await session.send('turn D timeout', undefined, { idleTimeoutMs: 60 }).then(() => null, (e) => e)
              assert.equal(String(turnTimeoutErr?.message ?? '').includes('timed out'), true)
              await waitUntil('oc r3 timeout abort sent', () => abortCount === 4, 1000)
              const promptBeforeE = promptCount
              const turnEP = session.send('turn E after timeout', undefined, { idleTimeoutMs: 2000 })
              turnEP.catch(() => {})
              await sleep(45)
              assert.equal(promptCount, promptBeforeE, `M6-R3-OpencodeTimeoutAbortTracked 违例：本地超时触发的 /abort 绕过追踪，新回合 E 抢先发了 prompt_async`)
              abortGates[3]()
              await waitUntil('oc r3 turn E prompted', () => promptCount === promptBeforeE + 1, 2000)
              pushSse({ id: 'r3-et', type: 'message.part.delta', properties: { sessionID: 'oc_r3_sess', field: 'text', delta: 'E-AFTER-TO' } })
              pushSse({ id: 'r3-ei', type: 'session.idle', properties: { sessionID: 'oc_r3_sess' } })
              await turnEP
              assert.equal(turnEnds[turnEnds.length - 1]?.response, 'E-AFTER-TO')
            } finally {
              for (const rel of abortGates) rel?.()
              await session.close().catch(() => {})
            }

            // 5d) Astra大人终审 High-1：跨 /abort 隔离窗的迟到 /message 轮询 & 续聊期间历史旧消息（<1s 容差内）绝不得把 A 的旧回复判成 B 成功；且新回合 B 的合法轮询仍可正常收口
            {
              let sseCtrl2
              let promptCount2 = 0
              let pollCalls = 0
              let releaseSlowPoll
              let slowPollStarted = false
              let releaseAbort2
              const abortGate2 = new Promise((resolve) => { releaseAbort2 = resolve })
              let staleMsgA = null
              let legitMsgB = null
              const pushSse2 = (obj) => sseCtrl2?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`))
              const fakeFetch2 = async (input, init = {}) => {
                const u = new URL(input)
                if (u.pathname === '/session' && init.method === 'POST') return Response.json({ id: 'oc_r4_poll' })
                if (u.pathname === '/session/oc_r4_poll/prompt_async') { promptCount2++; return new Response(null, { status: 204 }) }
                if (u.pathname === '/session/oc_r4_poll/abort') { await abortGate2; return Response.json(true) }
                if (u.pathname === '/session/oc_r4_poll') return Response.json(true)
                if (u.pathname === '/session/oc_r4_poll/message') {
                  pollCalls++
                  // 第 1 次轮询在回合 A 期间发出并挂起，跨越 /abort 隔离窗到回合 B 启动后才返回 A 的已完成旧消息
                  if (pollCalls === 1) {
                    slowPollStarted = true
                    await new Promise((resolve) => { releaseSlowPoll = resolve })
                    return Response.json(staleMsgA ? [staleMsgA] : [])
                  }
                  const list = []
                  if (staleMsgA) list.push(staleMsgA)
                  if (legitMsgB) list.push(legitMsgB)
                  return Response.json(list)
                }
                if (u.pathname === '/event') {
                  const stream = new ReadableStream({
                    start(controller) {
                      sseCtrl2 = controller
                      init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
                    }
                  })
                  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
                }
                throw new Error(`Unexpected ${u.pathname}`)
              }
              const oc2 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch2, skipVersionProbe: true })
              const ends2 = []
              const startP2 = oc2.start({ prompt: 'turn A', workdir: dir, mode: 'build', idleTimeoutMs: 4000, events: { onEvent: () => {}, onTurnEnd: (r) => ends2.push(r) } })
              await waitUntil('oc r4 poll started in A', () => promptCount2 === 1 && slowPollStarted && !!sseCtrl2, 2000)
              const aTs = Date.now()
              staleMsgA = {
                info: { id: 'msg_stale_A', role: 'assistant', time: { created: aTs, completed: aTs } },
                parts: [{ id: 'part_stale_A', type: 'text', text: 'STALE_A_POLL' }]
              }
              pushSse2({ id: 'r4-a1', type: 'message.part.delta', properties: { sessionID: 'oc_r4_poll', field: 'text', delta: 'A_SSE_OK' } })
              pushSse2({ id: 'r4-a2', type: 'session.idle', properties: { sessionID: 'oc_r4_poll' } })
              const sess2 = await startP2
              try {
                // 发起 stop 阻塞 /abort，再发 B 进入排空隔离窗
                const stopP2 = sess2.stop()
                let bSettledEarly = false
                const turnB2 = sess2.send('turn B').then(() => { bSettledEarly = true }, () => { bSettledEarly = true })
                turnB2.catch(() => {})
                await sleep(30)
                releaseAbort2()
                await stopP2
                await waitUntil('oc r4 turn B prompted', () => promptCount2 === 2, 2000)
                // 放行跨窗的旧轮询 #1（返回 STALE_A_POLL），并等待至少一次新轮询 #2（在旧 1s 容差内也返回 staleMsgA）
                releaseSlowPoll?.()
                await sleep(340)
                assert.equal(bSettledEarly, false, `M6-R4-OpencodePollCrossTurn 违例：跨窗或历史 /message 轮询误将旧回合回复判为 B 成功 (ends=${JSON.stringify(ends2)})`)
                assert.equal(ends2.length, 1, `M6-R4-OpencodePollCrossTurn 违例：B 未收到任何自身回复却已提前产生终态 (ends=${JSON.stringify(ends2)})`)
                // 正向对照：服务端现在出现属于 B 的新已完成消息（晚于 B startedAt），轮询应正常收口 B
                const bTs = Date.now()
                legitMsgB = {
                  info: { id: 'msg_legit_B', role: 'assistant', time: { created: bTs, completed: bTs } },
                  parts: [{ id: 'part_legit_B', type: 'text', text: 'POLL_B_CLEAN' }]
                }
                await waitUntil('oc r4 turn B settled by legit poll', () => ends2.length === 2, 2000)
                await turnB2
                assert.equal(ends2[1]?.ok && ends2[1]?.response === 'POLL_B_CLEAN', true, `M6-R4-OpencodePollCrossTurn 违例：合法 B 轮询收口异常 (got ${JSON.stringify(ends2[1])})`)
              } finally {
                releaseAbort2?.()
                releaseSlowPoll?.()
                await sess2.close().catch(() => {})
              }
            }

            // 5e) Astra大人终审 High-2：/abort 请求超时（底层传输仍在途、结果未确认）后永久毒化本会话，绝不允许在同一会话发送新 prompt
            {
              let sseCtrl3
              let promptCount3 = 0
              let abortTransportResolved = false
              const pushSse3 = (obj) => sseCtrl3?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`))
              const fakeFetch3 = async (input, init = {}) => {
                const u = new URL(input)
                if (u.pathname === '/session' && init.method === 'POST') return Response.json({ id: 'oc_r4_poison' })
                if (u.pathname === '/session/oc_r4_poison/prompt_async') { promptCount3++; return new Response(null, { status: 204 }) }
                if (u.pathname === '/session/oc_r4_poison/message') return Response.json([])
                if (u.pathname === '/session/oc_r4_poison/abort') {
                  // 模拟远端 /abort 传输挂起超过 requestTimeoutMs（即使收到 signal 也不代表远端未执行）
                  await new Promise(() => {})
                  abortTransportResolved = true
                  return Response.json(true)
                }
                if (u.pathname === '/session/oc_r4_poison') return Response.json(true)
                if (u.pathname === '/event') {
                  const stream = new ReadableStream({
                    start(controller) {
                      sseCtrl3 = controller
                      init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
                    }
                  })
                  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
                }
                throw new Error(`Unexpected ${u.pathname}`)
              }
              const oc3 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch3, skipVersionProbe: true, requestTimeoutMs: 80 })
              const startP3 = oc3.start({ prompt: 'turn A', workdir: dir, mode: 'build', idleTimeoutMs: 2000, events: { onEvent: () => {}, onTurnEnd: () => {} } })
              await waitUntil('oc r4 poison init', () => promptCount3 === 1 && !!sseCtrl3, 2000)
              pushSse3({ id: 'r4-p1', type: 'message.part.delta', properties: { sessionID: 'oc_r4_poison', field: 'text', delta: 'A_OK' } })
              pushSse3({ id: 'r4-p2', type: 'session.idle', properties: { sessionID: 'oc_r4_poison' } })
              const sess3 = await startP3
              try {
                const stopP3 = sess3.stop().catch((e) => e)
                // 同时在途发起 B：等 80ms /abort 超时后，B 必须被拒且绝不能发 prompt #2
                const bDuringAbortErr = await sess3.send('turn B during timed-out abort').then(() => null, (e) => e)
                const stopErr = await stopP3
                assert.equal(String(stopErr?.message ?? '').includes('timed out'), true)
                assert.equal(abortTransportResolved, false)
                assert.equal(promptCount3, 1, `M6-R4-OpencodeAbortTimeoutPoison 违例：/abort 超时未确认仍放行了同会话新 prompt (promptCount=${promptCount3})`)
                assert.equal(/abort unconfirmed/i.test(String(bDuringAbortErr?.message ?? '')), true, `M6-R4-OpencodeAbortTimeoutPoison 违例：在途超时的 B 未按 abort unconfirmed 拒接 (got ${bDuringAbortErr})`)
                // 后续再次尝试复用该毒化会话发 C，同样必须拒绝且不发 prompt
                const cAfterPoisonErr = await sess3.send('turn C after poison').then(() => null, (e) => e)
                assert.equal(promptCount3, 1, 'M6-R4-OpencodeAbortTimeoutPoison 违例：毒化会话后续仍发出了 prompt')
                assert.equal(/abort unconfirmed/i.test(String(cAfterPoisonErr?.message ?? '')), true)
              } finally {
                await sess3.close().catch(() => {})
              }
            }

            // 5f) Astra大人终审 R2 High-1：跨实例 detach → 同 sessionId resumeSessionId 绝不得绕过未确认/在途 /abort 毒化，且 CLI fallback 门禁拦截
            {
              const crossSid = `oc_cross_poison_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
              let sse1
              let promptCountF = 0
              const pushSse1 = (obj) => sse1?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`))
              const fakeFetchF = async (input, init = {}) => {
                const u = new URL(input)
                if (u.pathname === '/session' && init.method === 'POST') return Response.json({ id: crossSid })
                if (u.pathname === `/session/${crossSid}/prompt_async`) { promptCountF++; return new Response(null, { status: 204 }) }
                if (u.pathname === `/session/${crossSid}/message`) return Response.json([])
                if (u.pathname === `/session/${crossSid}/abort`) {
                  // 模拟底层 /abort 挂起超过 80ms requestTimeoutMs（模拟 runner.ts:5423 awaitCleanup 提前返回后 detach → resume）
                  await new Promise(() => {})
                  return Response.json(true)
                }
                if (u.pathname === `/session/${crossSid}`) return Response.json(true)
                if (u.pathname === '/event') {
                  const stream = new ReadableStream({
                    start(controller) {
                      sse1 = controller
                      init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
                    }
                  })
                  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
                }
                throw new Error(`Unexpected ${u.pathname}`)
              }
              const ocInst1 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake-cross/', fetch: fakeFetchF, skipVersionProbe: true, requestTimeoutMs: 80 })
              const startP1 = ocInst1.start({ prompt: 'A', workdir: dir, mode: 'build', idleTimeoutMs: 2000, events: { onEvent: () => {}, onTurnEnd: () => {} } })
              await waitUntil('oc r5 cross inst1 init', () => promptCountF === 1 && !!sse1, 2000)
              pushSse1({ id: 'r5-f1', type: 'message.part.delta', properties: { sessionID: crossSid, field: 'text', delta: 'A_OK' } })
              pushSse1({ id: 'r5-f2', type: 'session.idle', properties: { sessionID: crossSid } })
              const sessInst1 = await startP1
              // 发起挂起的 stop()，20ms 后（在 80ms 超时前，模拟 runner awaitCleanup 超时）直接 detach 并换新实例 resumeSessionId
              const stopInFlightP = sessInst1.stop().catch((e) => e)
              await sleep(20)
              await sessInst1.detach()
              // URL 大小写/尾斜杠规范化一致性验证
              const ocInst2 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'HTTP://fake-cross', fetch: fakeFetchF, skipVersionProbe: true, requestTimeoutMs: 80 })
              const inst2Err = await ocInst2.start({ prompt: 'D during cross-instance abort', resumeSessionId: crossSid, workdir: dir, mode: 'build', idleTimeoutMs: 300, events: { onEvent: () => {}, onTurnEnd: () => {} } }).then(async (s) => { await s.close().catch(() => {}); return null }, (e) => e)
              await stopInFlightP
              assert.equal(promptCountF, 1, `M6-R5-OpencodeCrossInstanceAbortPoison 违例：跨实例 detach→resume 绕过在途/超时 /abort 毒化发出了新 prompt (promptCount=${promptCountF})`)
              assert.equal(/abort unconfirmed/i.test(String(inst2Err?.message ?? '')), true, `M6-R5-OpencodeCrossInstanceAbortPoison 违例：跨实例恢复未报 abort unconfirmed (got ${inst2Err})`)
              // 毒化已锁存后，第三个实例再 resume 同样立即拒接且零 prompt
              const ocInst3 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake-cross', fetch: fakeFetchF, skipVersionProbe: true, requestTimeoutMs: 80 })
              const inst3Err = await ocInst3.start({ prompt: 'E after cross-instance poison', resumeSessionId: crossSid, workdir: dir, mode: 'build', idleTimeoutMs: 2000, events: { onEvent: () => {}, onTurnEnd: () => {} } }).then(async (s) => { await s.close().catch(() => {}); return null }, (e) => e)
              assert.equal(promptCountF, 1, 'M6-R5-OpencodeCrossInstanceAbortPoison 违例：跨实例二次恢复发出了 prompt')
              assert.equal(/abort unconfirmed/i.test(String(inst3Err?.message ?? '')), true)
              assert.equal(/abort unconfirmed/i.test(String(OpencodeMod.findUnconfirmedOpencodeAbort?.(crossSid) ?? '')), true, 'M6-R5-OpencodeCrossInstanceAbortPoison 违例：findUnconfirmedOpencodeAbort 未拦截 CLI fallback')
            }

            // 5g) Astra大人终审 R2 High-2：成功 /abort 后 detach → 同 ID resumeSessionId，绝不接受旧历史回复（即使服务端时钟略快 completed > B.startedAt），且合法新回复正常完成
            {
              const histSid = `oc_cross_hist_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
              let sseH
              let promptCountH = 0
              let historyMessages = []
              const pushSseH = (obj) => sseH?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`))
              const fakeFetchH = async (input, init = {}) => {
                const u = new URL(input)
                if (u.pathname === '/session' && init.method === 'POST') return Response.json({ id: histSid })
                if (u.pathname === `/session/${histSid}/prompt_async`) { promptCountH++; return new Response(null, { status: 204 }) }
                if (u.pathname === `/session/${histSid}/message`) return Response.json(historyMessages)
                if (u.pathname === `/session/${histSid}/abort`) return Response.json(true)
                if (u.pathname === `/session/${histSid}`) return Response.json(true)
                if (u.pathname === '/event') {
                  const stream = new ReadableStream({
                    start(controller) {
                      sseH = controller
                      init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
                    }
                  })
                  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
                }
                throw new Error(`Unexpected ${u.pathname}`)
              }
              // 实例 1 经 SSE 完成回合 A（SSE 帧不带 info.id），再成功 /abort + detach
              const ocH1 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake-resume-hist', fetch: fakeFetchH, skipVersionProbe: true })
              const endsH = []
              const startPH1 = ocH1.start({ prompt: 'A', workdir: dir, mode: 'build', idleTimeoutMs: 4000, events: { onEvent: () => {}, onTurnEnd: (r) => endsH.push(r) } })
              await waitUntil('oc r5 hist inst1 init', () => promptCountH === 1 && !!sseH, 2000)
              pushSseH({ id: 'r5-h1', type: 'message.part.delta', properties: { sessionID: histSid, field: 'text', delta: 'OLD_A' } })
              pushSseH({ id: 'r5-h2', type: 'session.idle', properties: { sessionID: histSid } })
              const sessH1 = await startPH1
              await sessH1.stop()
              await sessH1.detach()
              // 模拟服务端时钟略快：旧历史消息 created 相对 B 约 -484ms、completed 相对 B 约 +216ms
              const nowRef = Date.now()
              historyMessages = [{
                info: { id: 'msg_old_resume_A', role: 'assistant', time: { created: nowRef - 484, completed: nowRef + 216 } },
                parts: [{ id: 'part_old_resume_A', type: 'text', text: 'OLD_A_FAST_CLOCK' }]
              }]
              // 实例 2 用同一 sessionId 恢复并发送 B（不推任何 B SSE）
              const ocH2 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake-resume-hist', fetch: fakeFetchH, skipVersionProbe: true })
              let resumedSettledEarly = false
              let resolvedSessH2 = null
              const startPH2 = ocH2.start({ prompt: 'B resumed', resumeSessionId: histSid, workdir: dir, mode: 'build', idleTimeoutMs: 4000, events: { onEvent: () => {}, onTurnEnd: (r) => endsH.push(r) } })
              startPH2.then((s) => { resolvedSessH2 = s; resumedSettledEarly = true }, () => { resumedSettledEarly = true })
              try {
                await waitUntil('oc r5 hist inst2 prompted', () => promptCountH === 2, 2000)
                await sleep(340)
                assert.equal(resumedSettledEarly, false, `M6-R5-OpencodeResumedHistoryIsolation 违例：恢复会话首轮把时钟略快的历史旧回复误判为 B 成功 (ends=${JSON.stringify(endsH)})`)
                assert.equal(endsH.length, 1, `M6-R5-OpencodeResumedHistoryIsolation 违例：恢复会话无新回复却产生终态 (ends=${JSON.stringify(endsH)})`)
                // 正向对照：服务端产出合法 B 新回复，恢复会话应正常完成并交付新文本
                const bNow = Date.now() + 300
                historyMessages = [
                  ...historyMessages,
                  {
                    info: { id: 'msg_new_resume_B', role: 'assistant', time: { created: bNow, completed: bNow + 50 } },
                    parts: [{ id: 'part_new_resume_B', type: 'text', text: 'RESUMED_B_CLEAN' }]
                  }
                ]
                const sessH2 = await startPH2
                resolvedSessH2 = sessH2
                assert.equal(endsH.length, 2)
                assert.equal(endsH[1]?.ok && endsH[1]?.response === 'RESUMED_B_CLEAN', true, `M6-R5-OpencodeResumedHistoryIsolation 违例：恢复会话合法新回复未正常完成 (got ${JSON.stringify(endsH[1])})`)
              } finally {
                if (resolvedSessH2) await resolvedSessH2.close().catch(() => {})
                else await Promise.race([startPH2.then((s) => s.close().catch(() => {}), () => {}), sleep(100)])
              }
            }

            // 5h) Astra大人终审 R3 High-1：恢复快照异步期间通过 onLaunch.stop 取消，必须同步登记停止意图、快照返回后重新排空新增 /abort，
            // 无论 /abort 挂起、成功返回还是超时毒化，均绝不得继续发送 prompt
            {
              const snapSid = `oc_snap_cancel_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
              let sseS
              let promptCountS = 0
              let snapshotStarted = false
              let releaseSnapshot
              let releaseAbortS
              let abortShouldHangForever = false
              let abortStarted = false
              const pushSseS = (obj) => { try { sseS?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`)) } catch {} }
              const fakeFetchS = async (input, init = {}) => {
                const u = new URL(input)
                if (u.pathname === '/session' && init.method === 'POST') return Response.json({ id: snapSid })
                if (u.pathname === `/session/${snapSid}/prompt_async`) { promptCountS++; return new Response(null, { status: 204 }) }
                if (u.pathname === `/session/${snapSid}/message`) {
                  if (promptCountS >= 1) {
                    snapshotStarted = true
                    await new Promise((resolve) => { releaseSnapshot = resolve })
                  }
                  return Response.json([{ info: { id: 'msg_snap_A', role: 'assistant', time: { created: Date.now() - 500, completed: Date.now() - 100 } }, parts: [{ id: 'part_snap_A', type: 'text', text: 'A_SNAP' }] }])
                }
                if (u.pathname === `/session/${snapSid}/abort`) {
                  abortStarted = true
                  if (abortShouldHangForever) {
                    await new Promise(() => {})
                  } else if (releaseAbortS !== 'instant') {
                    await new Promise((resolve) => { releaseAbortS = resolve })
                  }
                  return Response.json(true)
                }
                if (u.pathname === `/session/${snapSid}`) return Response.json(true)
                if (u.pathname === '/event') {
                  const stream = new ReadableStream({
                    start(controller) {
                      sseS = controller
                      init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
                    }
                  })
                  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
                }
                throw new Error(`Unexpected ${u.pathname}`)
              }
              const ocS1 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake-snap-cancel', fetch: fakeFetchS, skipVersionProbe: true, requestTimeoutMs: 120 })
              const startPS1 = ocS1.start({ prompt: 'A', workdir: dir, mode: 'build', idleTimeoutMs: 2000, events: { onEvent: () => {}, onTurnEnd: () => {} } })
              await waitUntil('oc r6 snap A init', () => promptCountS === 1 && !!sseS, 2000)
              pushSseS({ id: 'r6-s1', type: 'message.part.delta', properties: { sessionID: snapSid, field: 'text', delta: 'A_OK' } })
              pushSseS({ id: 'r6-s2', type: 'session.idle', properties: { sessionID: snapSid } })
              const sessS1 = await startPS1
              releaseAbortS = 'instant'
              await sessS1.stop()
              await sessS1.detach()
              releaseAbortS = undefined
              abortStarted = false

              // 5h-1：恢复 B → 挂起快照 → 调用 onLaunch.stop（挂起 /abort）→ 放行快照 → 放行 /abort 成功返回 → 仍必须拒发 B（零 prompt）
              let launchS2 = null
              let resolvedSessS2 = null
              const ocS2 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake-snap-cancel', fetch: fakeFetchS, skipVersionProbe: true, requestTimeoutMs: 2000 })
              const startPS2 = ocS2.start({
                prompt: 'B cancelled during snapshot',
                resumeSessionId: snapSid,
                workdir: dir,
                mode: 'build',
                idleTimeoutMs: 400,
                events: { onLaunch: (h) => { launchS2 = h }, onEvent: () => {}, onTurnEnd: () => {} }
              })
              const startPS2Handled = startPS2.then((s) => { resolvedSessS2 = s; return null }, (e) => e)
              try {
                await waitUntil('oc r6 snap B started', () => snapshotStarted && !!launchS2, 2000)
                const stopLaunchP = launchS2.stop().catch((e) => e)
                await waitUntil('oc r6 abort started during snap', () => abortStarted, 2000)
                // 在 /abort 仍在途时放行快照：绝不得抢先发 prompt_async
                releaseSnapshot?.()
                await sleep(45)
                assert.equal(promptCountS, 1, `M6-R6-OpencodeSnapshotCancelNoSend 违例：快照期间取消且 /abort 仍在途时放行快照仍发出了 B 的 prompt (promptCount=${promptCountS})`)
                assert.equal(/still in flight/i.test(String(OpencodeMod.findUnconfirmedOpencodeAbort?.(snapSid, 'http://fake-snap-cancel') ?? '')), true)
                // 放行 /abort 令其正常成功返回：被取消的启动依然绝不得继续发 prompt
                releaseAbortS?.()
                await stopLaunchP
                const bErr = await startPS2Handled
                assert.equal(promptCountS, 1, `M6-R6-OpencodeSnapshotCancelNoSend 违例：快照期间取消的 /abort 成功后仍继续发出了 B 的 prompt (promptCount=${promptCountS})`)
                assert.equal(/interrupted/i.test(String(bErr?.message ?? '')), true, `M6-R6-OpencodeSnapshotCancelNoSend 违例：快照取消未返回 interrupted (got ${bErr})`)
              } finally {
                releaseSnapshot?.()
                releaseAbortS?.()
                if (resolvedSessS2) await resolvedSessS2.close().catch(() => {})
                else {
                  pushSseS({ id: 'r6-cleanup-err', type: 'session.error', properties: { sessionID: snapSid, message: 'cleanup' } })
                  await Promise.race([startPS2Handled, sleep(150)])
                }
              }

              // 5h-2：快照期间取消且 /abort 超时未确认：必须报 abort unconfirmed 且零 prompt
              snapshotStarted = false
              abortStarted = false
              abortShouldHangForever = true
              let launchS3 = null
              let resolvedSessS3 = null
              const ocS3 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake-snap-cancel', fetch: fakeFetchS, skipVersionProbe: true, requestTimeoutMs: 80 })
              const startPS3 = ocS3.start({
                prompt: 'B2 cancelled with timed-out abort',
                resumeSessionId: snapSid,
                workdir: dir,
                mode: 'build',
                idleTimeoutMs: 400,
                events: { onLaunch: (h) => { launchS3 = h }, onEvent: () => {}, onTurnEnd: () => {} }
              })
              const startPS3Handled = startPS3.then((s) => { resolvedSessS3 = s; return null }, (e) => e)
              try {
                await waitUntil('oc r6 snap B2 started', () => snapshotStarted && !!launchS3, 2000)
                const stopLaunchP3 = launchS3.stop().catch((e) => e)
                await waitUntil('oc r6 abort B2 started', () => abortStarted, 2000)
                releaseSnapshot?.()
                const b2Err = await startPS3Handled
                await stopLaunchP3
                assert.equal(promptCountS, 1, `M6-R6-OpencodeSnapshotCancelNoSend 违例：快照取消且 /abort 超时仍发出了 B2 的 prompt (promptCount=${promptCountS})`)
                assert.equal(/abort unconfirmed/i.test(String(b2Err?.message ?? '')), true, `M6-R6-OpencodeSnapshotCancelNoSend 违例：/abort 超时取消未报 abort unconfirmed (got ${b2Err})`)
              } finally {
                releaseSnapshot?.()
                if (resolvedSessS3) await resolvedSessS3.close().catch(() => {})
                else {
                  pushSseS({ id: 'r6-cleanup-err2', type: 'session.error', properties: { sessionID: snapSid, message: 'cleanup' } })
                  await Promise.race([startPS3Handled, sleep(150)])
                }
              }
            }

            // 5i) Astra大人终审 R3 High-2：历史快照已知消息/分片经 SSE 重放（message.updated / message.part.updated / message.part.delta + session.idle），
            // 必须在 handleEvent 公共入口前置拦截（零活动续命、零文本累积、零工具变更、零假成功），且合法 B 回复正常完成
            {
              const replaySid = `oc_sse_replay_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
              let sseR
              let promptCountR = 0
              const nowR = Date.now()
              const replayHistory = [{
                info: { id: 'msg_old_sse_A', role: 'assistant', time: { created: nowR - 400, completed: nowR - 100 } },
                parts: [
                  { id: 'part_old_sse_A', messageID: 'msg_old_sse_A', type: 'text', text: 'OLD_A' },
                  { id: 'part_old_sse_tool_A', messageID: 'msg_old_sse_A', type: 'tool', tool: 'Bash', state: { status: 'completed', output: 'done' } }
                ]
              }]
              const pushSseR = (obj) => { try { sseR?.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(obj)}\n\n`)) } catch {} }
              const fakeFetchR = async (input, init = {}) => {
                const u = new URL(input)
                if (u.pathname === '/session' && init.method === 'POST') return Response.json({ id: replaySid })
                if (u.pathname === `/session/${replaySid}/prompt_async`) { promptCountR++; return new Response(null, { status: 204 }) }
                if (u.pathname === `/session/${replaySid}/message`) return Response.json(replayHistory)
                if (u.pathname === `/session/${replaySid}/abort`) return Response.json(true)
                if (u.pathname === `/session/${replaySid}`) return Response.json(true)
                if (u.pathname === '/event') {
                  const stream = new ReadableStream({
                    start(controller) {
                      sseR = controller
                      init.signal?.addEventListener('abort', () => { try { controller.close() } catch {} }, { once: true })
                    }
                  })
                  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
                }
                throw new Error(`Unexpected ${u.pathname}`)
              }
              const ocR1 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake-sse-replay', fetch: fakeFetchR, skipVersionProbe: true })
              const endsR = []
              const startPR1 = ocR1.start({ prompt: 'A', workdir: dir, mode: 'build', idleTimeoutMs: 4000, events: { onEvent: () => {}, onTurnEnd: (r) => endsR.push(r) } })
              await waitUntil('oc r6 replay A init', () => promptCountR === 1 && !!sseR, 2000)
              pushSseR({ id: 'r6-ra1', type: 'message.part.delta', properties: { sessionID: replaySid, field: 'text', delta: 'A_ok' } })
              pushSseR({ id: 'r6-ra2', type: 'session.idle', properties: { sessionID: replaySid } })
              const sessR1 = await startPR1
              await sessR1.stop()
              await sessR1.detach()
              sseR = undefined

              const ocR2 = OpencodeMod.createOpencodeServerBackend({ baseUrl: 'http://fake-sse-replay', fetch: fakeFetchR, skipVersionProbe: true })
              const bActivities = []
              const bEvents = []
              let replaySettledEarly = false
              let resolvedSessR2 = null
              const startPR2 = ocR2.start({
                prompt: 'B resumed sse replay',
                resumeSessionId: replaySid,
                workdir: dir,
                mode: 'build',
                idleTimeoutMs: 4000,
                events: {
                  onEvent: (ev) => bEvents.push(ev),
                  onTurnActivity: (kind) => bActivities.push(kind),
                  onTurnEnd: (r) => endsR.push(r)
                }
              })
              startPR2.then((s) => { resolvedSessR2 = s; replaySettledEarly = true }, () => { replaySettledEarly = true })
              try {
                await waitUntil('oc r6 replay B prompted', () => promptCountR === 2 && !!sseR, 2000)
                // 先等一轮 poll 确认轮询未误结算 B
                await sleep(320)
                assert.equal(replaySettledEarly, false)
                assert.equal(endsR.length, 1)
                // 通过 SSE 重放快照中已知的旧 message.updated、旧 message.part.updated（含无 messageID 变体与工具变体）和旧 message.part.delta，再发 session.idle
                pushSseR({ id: 'r6-rep-1', type: 'message.updated', properties: { sessionID: replaySid, info: { id: 'msg_old_sse_A', role: 'assistant' }, parts: [{ id: 'part_old_sse_A', type: 'text', text: 'OLD_A' }] } })
                pushSseR({ id: 'r6-rep-2', type: 'message.part.updated', properties: { sessionID: replaySid, part: { id: 'part_old_sse_A', messageID: 'msg_old_sse_A', type: 'text', text: 'OLD_A' } } })
                pushSseR({ id: 'r6-rep-3', type: 'message.part.updated', properties: { sessionID: replaySid, part: { id: 'part_old_sse_A', type: 'text', text: 'OLD_A_NO_MID' } } })
                pushSseR({ id: 'r6-rep-4', type: 'message.part.updated', properties: { sessionID: replaySid, part: { id: 'part_old_sse_tool_A', type: 'tool', tool: 'Bash', state: { status: 'running' } } } })
                pushSseR({ id: 'r6-rep-5', type: 'message.part.delta', properties: { sessionID: replaySid, messageID: 'msg_old_sse_A', partID: 'part_old_sse_A', field: 'text', delta: 'OLD_A_DELTA' } })
                pushSseR({ id: 'r6-rep-6', type: 'message.part.delta', properties: { sessionID: replaySid, partID: 'part_old_sse_A', field: 'text', delta: 'OLD_A_PID_ONLY' } })
                pushSseR({ id: 'r6-rep-idle', type: 'session.idle', properties: { sessionID: replaySid } })
                await sleep(120)
                assert.equal(replaySettledEarly, false, `M6-R6-OpencodeSseReplayHistoryBlocked 违例：旧历史 SSE 重放 + session.idle 伪造了 B 成功 (ends=${JSON.stringify(endsR)})`)
                assert.equal(endsR.length, 1, `M6-R6-OpencodeSseReplayHistoryBlocked 违例：旧历史 SSE 重放产生了终态 (ends=${JSON.stringify(endsR)})`)
                assert.equal(bActivities.filter((k) => k !== 'session.idle').length, 0, `M6-R6-OpencodeSseReplayHistoryBlocked 违例：旧历史 SSE 帧不应续命 onTurnActivity (got ${bActivities.join(',')})`)
                assert.equal(bEvents.length, 0, `M6-R6-OpencodeSseReplayHistoryBlocked 违例：旧历史 SSE 帧泄漏了事件 (got ${bEvents.length})`)
                // 正向对照：推入属于 B 的合法新 SSE 消息与分片 + session.idle，B 必须正常完成
                pushSseR({ id: 'r6-b-msg', type: 'message.updated', properties: { sessionID: replaySid, info: { id: 'msg_new_sse_B', role: 'assistant' } } })
                pushSseR({ id: 'r6-b-part', type: 'message.part.updated', properties: { sessionID: replaySid, part: { id: 'part_new_sse_B', messageID: 'msg_new_sse_B', type: 'text', text: 'SSE_B_CLEAN' } } })
                pushSseR({ id: 'r6-b-idle', type: 'session.idle', properties: { sessionID: replaySid } })
                const sessR2 = await startPR2
                resolvedSessR2 = sessR2
                assert.equal(endsR.length, 2)
                assert.equal(endsR[1]?.ok && endsR[1]?.response === 'SSE_B_CLEAN', true, `M6-R6-OpencodeSseReplayHistoryBlocked 违例：合法 B SSE 未正常完成 (got ${JSON.stringify(endsR[1])})`)
              } finally {
                if (resolvedSessR2) await resolvedSessR2.close().catch(() => {})
                else {
                  pushSseR({ id: 'r6-rep-cleanup', type: 'session.error', properties: { sessionID: replaySid, message: 'cleanup' } })
                  await Promise.race([startPR2.then((s) => s.close().catch(() => {}), () => {}), sleep(150)])
                }
              }
            }
          }
        } finally {
          process.env.PATH = prevPath
          if (prevIdle === undefined) delete process.env.AGENTDECK_TURN_IDLE_MS
          else process.env.AGENTDECK_TURN_IDLE_MS = prevIdle
          if (prevDrain === undefined) delete process.env.AGENTDECK_BG_DRAIN_GRACE_MS
          else process.env.AGENTDECK_BG_DRAIN_GRACE_MS = prevDrain
          if (prevBgCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
          else process.env.AGENTDECK_BG_WAIT_CAP_MS = prevBgCap
          await rm(dir, { recursive: true, force: true }).catch(() => {})
        }
      }
      await runM6R3Closure()
      console.log('PASS m6-r3-installed-detach-handover-races-and-opencode-abort')

      // M6 真实源码变异红证（45 项：全部精准指定必须变红的断言文案，含 §14.3 唯一延后项 usage-before-close 与一至六轮红队/终审闭环项）
      const m6Mutations = [
        {
          id: 'm6-cancel-borrows-expire',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: "      this.kernel.sweepTaskExecutionState(taskId, { retry: true, claim: true, invalidateTurns: true, watchdog: 'release', watchdogReleaseCause: releaseCause })",
          replacement: "      this.kernel.sweepTaskExecutionState(taskId, { retry: true, claim: true, invalidateTurns: true, watchdog: 'expire' })",
          expect: 'M6-I09-CancelNoFalseTimeout 违例',
          suite: 'm6-i09-split-release-waiter-vs-expire',
          run: (mod) => runM6I09SplitReleaseVsExpire(mod.TaskRunner)
        },
        {
          id: 'm6-sendnow-same-cause-as-stop',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: "      const releaseCause: WatchdogReleaseCause = note?.releaseCause ?? (preserveProviderSession ? 'superseded' : 'user-stop')",
          replacement: "      const releaseCause: WatchdogReleaseCause = 'user-stop'",
          expect: 'M6-I09-DistinctReleaseCause 违例',
          suite: 'm6-i09-split-release-waiter-vs-expire',
          run: (mod) => runM6I09SplitReleaseVsExpire(mod.TaskRunner)
        },
        {
          id: 'm6-heartbeat-touches-watchdog',
          entry: 'src/main/runner.ts',
          file: 'turn-events.ts',
          find: '      onHeartbeat: () => { if (durableActive(undefined, false, 1_000)) deps.onWatchdogHeartbeat?.(taskId) },',
          replacement: '      onHeartbeat: () => { if (durableActive(undefined, false, 1_000)) deps.touchWatchdog(taskId) },',
          expect: 'M6-I05-HeartbeatNoRenew 违例',
          suite: 'm6-i03-i05-heartbeat-and-total-cap',
          run: (mod) => runM6I03I05HeartbeatAndTotalCap({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-zcode-sample-renews-turn',
          entry: 'src/main/backends/zcode.ts',
          file: 'zcode.ts',
          find: '        noteTurnHeartbeat(m.method)\n        channel()?.onHeartbeat?.()',
          replacement: "        noteTurnActivity('attributed-message', m.method)\n        channel()?.onTurnActivity?.(m.method)",
          expect: 'M6-I05-ZcodeResourceSampleNoRenew 违例',
          suite: 'm6-i03-i05-heartbeat-and-total-cap',
          run: (mod) => runM6I03I05HeartbeatAndTotalCap({ ZcodeMod: mod })
        },
        {
          id: 'm6-postturn-drops-pause-watchdog',
          entry: 'src/main/runner.ts',
          file: 'background-observer.ts',
          plugins: [{
            name: 'mutate-m6-postturn-drops-pause-watchdog',
            setup(builder) {
              builder.onLoad({ filter: /background-observer\.ts$/ }, async (args) => {
                const src = (await readFile(args.path, 'utf8')).replace(/\r\n/g, '\n')
                const target = "this.ports.pauseWatchdog?.(taskId, 'bg-wait')"
                const parts = src.split(target)
                if (parts.length !== 3) throw new Error(`变异过期: m6-postturn-drops-pause-watchdog (${parts.length - 1} matches)`)
                return { contents: parts.join('void taskId'), loader: 'ts' }
              })
            }
          }],
          expect: 'M6-I05-PostTurnPauseNoKill 违例',
          suite: 'm6-i03-i05-heartbeat-and-total-cap',
          run: (mod) => runM6I03I05HeartbeatAndTotalCap({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-usage-before-close-turn-events',
          entry: 'src/main/execution/turn-events.ts',
          file: 'turn-events.ts',
          find: '        void batcher.close(5_000).then((committed) => {\n          // 批已 close（提交完成或失败已 dispose）：此处只摘台账登记，不重复 dispose——对齐 3a 的 forget 语义\n          deps.forget(batcher)',
          replacement: '        router.closeTurn(stamp.id)\n        onTurnEnd?.(r)\n        life.resolveResume(token, r)\n        void batcher.close(5_000).then((committed) => {\n          deps.forget(batcher)',
          expect: 'M6-I11-TurnEventsFourStepOrder 违例',
          suite: 'm6-i11-usage-before-close-and-four-steps',
          run: (mod) => runM6I11UsageBeforeClose({ TurnEventsMod: mod })
        },
        {
          id: 'm6-usage-before-close-zcode',
          entry: 'src/main/backends/zcode.ts',
          file: 'zcode.ts',
          find: "            if (!alreadyEnded && !swallowingStaleTurnEnd && (payload.tokenCount !== undefined || payload.durationMs !== undefined)) {\n              emit({ kind: 'usage', data: { tokenCount: payload.tokenCount, durationMs: payload.durationMs, toolCallCount: payload.toolCallCount } })\n            }\n            if (payload.usage !== undefined) maybeEmitUsageFallback(payload.usage)\n            handleTurnEnd({\n              response: currentText,\n              ok: !failed && !interrupted,\n              error: failed\n                ? (asString(payload.errorMessage) || asString(payload.errorCode) || lastTurnError || `turn ended: ${type}`)\n                : interrupted\n                  ? `turn interrupted: ${asString(payload.resultType) || 'user stopped'}`\n                  : undefined\n            })",
          replacement: "            handleTurnEnd({\n              response: currentText,\n              ok: !failed && !interrupted,\n              error: failed\n                ? (asString(payload.errorMessage) || asString(payload.errorCode) || lastTurnError || `turn ended: ${type}`)\n                : interrupted\n                  ? `turn interrupted: ${asString(payload.resultType) || 'user stopped'}`\n                  : undefined\n            })\n            if (!alreadyEnded && !swallowingStaleTurnEnd && (payload.tokenCount !== undefined || payload.durationMs !== undefined)) {\n              emit({ kind: 'usage', data: { tokenCount: payload.tokenCount, durationMs: payload.durationMs, toolCallCount: payload.toolCallCount } })\n            }\n            if (payload.usage !== undefined) maybeEmitUsageFallback(payload.usage)",
          expect: 'M6-I11-ZcodeUsageBeforeClose 违例',
          suite: 'm6-i11-usage-before-close-and-four-steps',
          run: (mod) => runM6I11UsageBeforeClose({ ZcodeMod: mod })
        },
        {
          id: 'm6-kernel-leaks-tool-monitors',
          entry: 'src/main/execution/execution-kernel.ts',
          file: 'execution-kernel.ts',
          find: '    for (const toolHandle of w.toolMonitors.values()) {\n      try { toolHandle.release(reason, { skipEvaluation: true }) } catch {}\n    }',
          replacement: '    void reason',
          expect: 'M6-I13-ToolsAndDowngradeNoLeak 违例',
          suite: 'm6-i13-single-adjudicator-cli-zcode-tools-slots',
          run: (mod) => runM6I13SingleAdjudicatorAndZeroLeak({ KernelMod: mod })
        },
        {
          id: 'm6-kernel-downgrade-leaks-record',
          entry: 'src/main/execution/execution-kernel.ts',
          file: 'execution-kernel.ts',
          find: '        void handle.ended.then((end) => {\n          if (record.localClosing || record.settled) return',
          replacement: '        void handle.ended.then((end) => {\n          void end; return',
          expect: 'M6-I13-ToolsAndDowngradeNoLeak 违例',
          suite: 'm6-i13-single-adjudicator-cli-zcode-tools-slots',
          run: (mod) => runM6I13SingleAdjudicatorAndZeroLeak({ KernelMod: mod })
        },
        {
          id: 'm6-turn-events-revoke-leaks-monitor',
          entry: 'src/main/execution/turn-events.ts',
          file: 'turn-events.ts',
          find: "    onRevokeRegister?.(() => {\n      releaseTurnMonitors('superseded')\n      deps.revoke(batcher)\n    })",
          replacement: '    onRevokeRegister?.(() => {\n      deps.revoke(batcher)\n    })',
          expect: 'M6-I13-ZcodeTurnMonitor 违例',
          suite: 'm6-i13-single-adjudicator-cli-zcode-tools-slots',
          run: (mod) => runM6I13SingleAdjudicatorAndZeroLeak({ TurnEventsMod: mod })
        },
        {
          id: 'm6-cli-detach-kills-child',
          entry: 'src/main/backends/cli-common.ts',
          file: 'cli-common.ts',
          find: "      detached = true\n      finishIdleMonitor('released', 'disposed')",
          replacement: "      detached = true\n      void killTree('disposed')",
          expect: 'M6-I13-CliJsonlPauseDetach 违例',
          suite: 'm6-i13-single-adjudicator-cli-zcode-tools-slots',
          run: (mod) => runM6I13SingleAdjudicatorAndZeroLeak({ CliCommonMod: mod })
        },
        {
          id: 'm6-cli-pause-no-freeze',
          entry: 'src/main/backends/cli-common.ts',
          file: 'cli-common.ts',
          find: '    pauseIdle() {\n      if (!killed && !detached) idleMonitor?.pause()\n    },',
          replacement: '    pauseIdle() {},',
          expect: 'M6-I13-CliJsonlPauseDetach 违例',
          suite: 'm6-i13-single-adjudicator-cli-zcode-tools-slots',
          run: (mod) => runM6I13SingleAdjudicatorAndZeroLeak({ CliCommonMod: mod })
        },
        {
          id: 'm6-summary-turn-leaks-monitor',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: "      summaryMonitor.finish(timedOut || summaryReleased ? 'released' : 'settled', 'disposed')",
          replacement: '      void summaryMonitor',
          expect: 'M6-I13-SummaryTurnMonitor 违例',
          suite: 'm6-i13-single-adjudicator-cli-zcode-tools-slots',
          run: (mod) => runM6I13SingleAdjudicatorAndZeroLeak({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-old-cancel-disarms-new-watchdog',
          entry: 'src/main/execution/execution-kernel.ts',
          file: 'execution-kernel.ts',
          find: "      cancel: () => {\n        cancelledByCaller = true\n        const pendingDegraded = this.degradedBgWaitWaiters.get(taskId)\n        if (pendingDegraded && pendingDegraded.runId === record.runId) {\n          pendingDegraded.clearTimer()\n          this.degradedBgWaitWaiters.delete(taskId)\n        }\n        if (this.turnWatchdogs.get(taskId) !== record || record.settled) return\n        this.disarmWatchdog(taskId, 'disposed')\n      }",
          replacement: "      cancel: () => {\n        cancelledByCaller = true\n        this.disarmWatchdog(taskId, 'disposed')\n      }",
          expect: 'M6-I14-OldCancelKeepsNewWatchdog 违例',
          suite: 'm6-i14-runtime-same-ms-permutations',
          run: (mod) => runM6I14RuntimeSameMsPermutations({ KernelMod: mod })
        },
        {
          id: 'm6-rt-dual-adjudicator-adapter-owner',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: '        if (this.kernel.hasActiveWatchdog(taskId)) {\n          const proxyId = ++hostedTurnProxySeq',
          replacement: '        if (false) {\n          const proxyId = ++hostedTurnProxySeq',
          expect: 'M6-RT-SingleAdjudicator 违例',
          suite: 'm6-rt-single-adjudicator-cancel-race-downgrade-zero-shutdown',
          run: (mod) => runM6RtCoreFixes({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-rt-downgrade-hangs-waiter',
          entry: 'src/main/runner.ts',
          file: 'execution-kernel.ts',
          find: "              } else if (handover === 'none') {\n                const released: BackendTurnResult = wasBgWaitPaused\n                  ? { ...turnReleasedResult(releaseCause), endReason: 'background-wait-degraded' }\n                  : turnReleasedResult(releaseCause)\n                const t = setTimeout(() => {\n                  if (cancelledByCaller || promiseSettled) return\n                  if (wasBgWaitPaused) detachActiveHandleForDegrade()\n                  else stopActiveHandleForDegrade()\n                  resolveOnce(released)\n                }, 0)\n                t.unref?.()\n              }",
          replacement: "              } else if (handover === 'none') {\n                void releaseCause\n              }",
          expect: 'M6-RT-DowngradeResolvesWaiter 违例',
          suite: 'm6-rt-single-adjudicator-cancel-race-downgrade-zero-shutdown',
          run: (mod) => runM6RtCoreFixes({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-rt-cancel-past-deadline-fake-timeout',
          entry: 'src/main/execution/execution-kernel.ts',
          file: 'execution-kernel.ts',
          find: '        // skipEvaluation:true 防止事件循环晚到（now >= deadline 但计时器未执行）时取消/立即发送被覆写成 idle-expired/capped\n        try { record.handle?.release(cause, { skipEvaluation: true }) } catch {}',
          replacement: '        try { record.handle?.release(cause) } catch {}',
          expect: 'M6-RT-SameDeadlineCancelRace 违例',
          suite: 'm6-rt-single-adjudicator-cancel-race-downgrade-zero-shutdown',
          run: (mod) => runM6RtCoreFixes({ KernelMod: mod })
        },
        {
          id: 'm6-rt-zero-budget-calls-send',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: "      if (this.shuttingDown || idleFired !== undefined || !this.kernel.hasActiveWatchdog(taskId) || !life.accepts(turn.token)) {\n        const result = await Promise.race([timeout, settled])\n        return result ?? { ok: false, response: '', error: '回合已失效' }\n      }",
          replacement: '      void idleFired',
          expect: 'M6-RT-ZeroBudgetNoSend 违例',
          suite: 'm6-rt-single-adjudicator-cancel-race-downgrade-zero-shutdown',
          run: (mod) => runM6RtCoreFixes({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-rt-shutdown-accepts-followup',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          plugins: [makeMultiFileMutator('m6-rt-shutdown-accepts-followup', 'runner.ts', [
            [
              "  async followUp(taskId: string, content: string, opts?: { relay?: boolean; collectFinal?: boolean; consultDepth?: number; wait?: boolean; meetingTurn?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string; skipTriage?: boolean; onExecution?: (identity: { taskId: string; runId: string; turnId: string }) => void }): Promise<{ ok: boolean; error?: string; finalText?: string }> {\n    if (this.shuttingDown) return { ok: false, error: '运行器正在关闭' }",
              "  async followUp(taskId: string, content: string, opts?: { relay?: boolean; collectFinal?: boolean; consultDepth?: number; wait?: boolean; meetingTurn?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string; skipTriage?: boolean; onExecution?: (identity: { taskId: string; runId: string; turnId: string }) => void }): Promise<{ ok: boolean; error?: string; finalText?: string }> {"
            ],
            [
              '    const beginRun = async (): Promise<RunClaim | null> => {\n      if (this.shuttingDown) return null',
              '    const beginRun = async (): Promise<RunClaim | null> => {'
            ]
          ])],
          expect: 'M6-RT-ShutdownGate 违例',
          suite: 'm6-rt-single-adjudicator-cancel-race-downgrade-zero-shutdown',
          run: (mod) => runM6RtCoreFixes({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-rt-pause-single-reason-resumes',
          entry: 'src/main/execution/execution-kernel.ts',
          file: 'execution-kernel.ts',
          find: '    if (w.pauseReasons.size > 0 || w.pausedAt === undefined) return',
          replacement: '    if (w.pausedAt === undefined) return',
          expect: 'M6-RT-PauseNestingAndShadowOff 违例',
          suite: 'm6-rt-single-adjudicator-cancel-race-downgrade-zero-shutdown',
          run: (mod) => runM6RtCoreFixes({ KernelMod: mod })
        },
        {
          id: 'm6-rt-claude-drain-assistant-freezes',
          entry: 'src/main/backends/claude.ts',
          file: 'claude.ts',
          find: "          // 排水窗交权后未收到 init/task_notification 而直接迎来主助手发言：\n          // 必须对称退出后台等待态，恢复 CLI 进程与宿主回合看门狗预算，杜绝永久冻结\n          if (bgWaiting && bgTasks.size === 0) {\n            emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })\n            exitBgWait('settled')\n          }",
          replacement: '          void bgWaiting',
          expect: 'M6-RT-ClaudeDrainAssistantResumes 违例',
          suite: 'm6-rt-claude-drain-resume-and-bg-observer-symmetry',
          run: (mod) => runM6RtClaudeDrainAndBgObserver({ ClaudeMod: mod })
        },
        {
          id: 'm6-rt-bg-observer-finish-leaks-pause',
          entry: 'src/main/execution/background-observer.ts',
          file: 'background-observer.ts',
          find: "        if ((outcome === 'released' && releaseReason !== 'superseded') || outcome === 'manual-complete') {\n          releaseOwnPostTurnPause()\n        }",
          replacement: '        void releaseReason',
          expect: 'M6-RT-BgObserverPauseSymmetry 违例',
          suite: 'm6-rt-claude-drain-resume-and-bg-observer-symmetry',
          run: (mod) => runM6RtClaudeDrainAndBgObserver({ BgObsMod: mod })
        },
        {
          id: 'm6-rt-opencode-unattributed-renews',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          find: "        if (!sid) {\n          if (/heartbeat|ping/i.test(type)) {\n            if (active) turnMonitor?.noteHeartbeat(type)\n            turnEvents?.onHeartbeat?.()\n          }\n          return\n        }",
          replacement: '        void sid',
          expect: 'M6-RT-OpencodeAttribution 违例',
          suite: 'm6-rt-opencode-server-and-zcode-callback',
          run: (mod) => runM6RtOpencodeAndZcodeCallback({ OpencodeMod: mod })
        },
        {
          id: 'm6-r3-opencode-dual-abort-overwrites-slot',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          find: '        inFlightAborts.add(tracked)',
          replacement: '        inFlightAborts.clear(); inFlightAborts.add(tracked)',
          expect: 'M6-R3-OpencodeDualAbortOrder 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ OpencodeMod: mod, only: 'opencode' })
        },
        {
          id: 'm6-rt-opencode-tool-grace-removed',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          find: '        return activeTools.size || anonymousTools\n          ? (base < 60_000 ? base * 3 : Math.max(base * 3, 30 * 60 * 1000))\n          : base',
          replacement: '        return base',
          expect: 'M6-RT-OpencodeDynamicBudget 违例',
          suite: 'm6-rt-opencode-server-and-zcode-callback',
          run: (mod) => runM6RtOpencodeAndZcodeCallback({ OpencodeMod: mod })
        },
        {
          id: 'm6-rt-tool-phase-ratchet-no-shrink',
          entry: 'src/main/execution/monitor/index.ts',
          file: 'monitor.ts',
          find: "      if (effect.evidence === 'tool-phase') state.idleDeadline = undefined",
          replacement: '      void effect.evidence',
          expect: 'M6-RT-OpencodeDynamicBudget 违例',
          suite: 'm6-rt-opencode-server-and-zcode-callback',
          run: (mod) => runM6RtOpencodeAndZcodeCallback({ MonitorMod: mod })
        },
        {
          id: 'm6-rt-zcode-noise-renews',
          entry: 'src/main/backends/zcode.ts',
          file: 'zcode.ts',
          find: "          const isNoisySessionEvent = type === 'session.titleUpdated' || type === 'streamRecovery.updated' || /heartbeat|ping/i.test(type)",
          replacement: '          const isNoisySessionEvent = false',
          expect: 'M6-RT-ZcodeCallbackAndNoise 违例',
          suite: 'm6-rt-opencode-server-and-zcode-callback',
          run: (mod) => runM6RtOpencodeAndZcodeCallback({ ZcodeMod: mod })
        },
        {
          id: 'm6-rt-zcode-callback-monitor-removed',
          entry: 'src/main/backends/zcode.ts',
          file: 'zcode.ts',
          find: "        nextCallbackMonitor = startTurnMonitor({\n          scope: 'zcode-callback',",
          replacement: "        nextCallbackMonitor = undefined; if (false) startTurnMonitor({\n          scope: 'zcode-callback',",
          expect: 'M6-RT-ZcodeCallbackAndNoise 违例',
          suite: 'm6-rt-opencode-server-and-zcode-callback',
          run: (mod) => runM6RtOpencodeAndZcodeCallback({ ZcodeMod: mod })
        },
        {
          id: 'm6-r2-partial-downgrade-hangs',
          entry: 'src/main/runner.ts',
          file: 'execution-kernel.ts',
          find: "      if (reason === 'bg-wait') {\n        const pendingDegraded = this.degradedBgWaitWaiters.get(taskId)\n        if (pendingDegraded && (runId === undefined || pendingDegraded.runId === undefined || pendingDegraded.runId === runId)) {\n          pendingDegraded.armFallback()\n        }\n      }",
          replacement: '      void reason',
          expect: 'M6-R2-PartialDowngrade 违例',
          suite: 'm6-r2-partial-downgrade-summary-stop-claude-taskid',
          run: (mod) => runM6R2Closure({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-r2-partial-downgrade-kills-tree',
          entry: 'src/main/runner.ts',
          file: 'execution-kernel.ts',
          find: '                    if (!overrideCause) detachActiveHandleForDegrade()',
          replacement: '                    if (!overrideCause) stopActiveHandleForDegrade()',
          expect: 'M6-R2-PartialDowngrade-NoTreeKill 违例',
          suite: 'm6-r2-partial-downgrade-summary-stop-claude-taskid',
          run: (mod) => runM6R2Closure({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-r2-summary-downgrade-leaks-router',
          entry: 'src/main/runner.ts',
          file: 'runner.ts',
          find: "      if (timedOut || (summaryReleased && !summarySettled)) {\n        router.abandonTurn(stamp.id)\n        void session.stop().catch(() => {})\n        router.retire('replaced')\n      } else {\n        router.abandonTurn(stamp.id)\n      }",
          replacement: "      if (timedOut) {\n        void session.stop().catch(() => {})\n        router.retire('replaced')\n      }",
          expect: 'M6-R2-SummaryDowngradeRouter 违例',
          suite: 'm6-r2-partial-downgrade-summary-stop-claude-taskid',
          run: (mod) => runM6R2Closure({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-r2-timeout-double-stop',
          entry: 'src/main/runner.ts',
          file: 'execution-kernel.ts',
          find: '      if (reuseTimeoutStop && priorTimeoutStop) {\n        await awaitCleanup(() => priorTimeoutStop.promise)\n      } else {\n        await awaitCleanup(() => s.stop())\n      }',
          replacement: '      await awaitCleanup(() => s.stop())',
          expect: 'M6-R2-SingleStopOnTimeout 违例',
          suite: 'm6-r2-partial-downgrade-summary-stop-claude-taskid',
          run: (mod) => runM6R2Closure({ RunnerCtor: mod.TaskRunner })
        },
        {
          id: 'm6-r2-claude-empty-taskid-cancels-drain',
          entry: 'src/main/backends/claude.ts',
          file: 'claude.ts',
          find: '          const taskId = jsonString(j.task_id)\n          // 缺失或空 task_id 的畸形帧不得撤排水窗或空挂载后台监测器（防后续空台账触顶/静默永久冻结）\n          if (!taskId) return\n          clearDrainTimer()',
          replacement: '          const taskId = jsonString(j.task_id)\n          clearDrainTimer()',
          expect: 'M6-R2-ClaudeEmptyTaskIdDrain 违例',
          suite: 'm6-r2-partial-downgrade-summary-stop-claude-taskid',
          run: (mod) => runM6R2Closure({ ClaudeMod: mod })
        },
        {
          id: 'm6-r2-opencode-prompt-races-abort',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          plugins: [makeMultiFileMutator('m6-r2-opencode-prompt-races-abort', 'opencode-server.ts', [
            ['        if (inFlightAborts.size > 0) {\n          await waitForPendingAborts()', '        if (false && inFlightAborts.size > 0) {\n          await waitForPendingAborts()'],
            ["        if (inFlightAborts.size > 0) return 'OpenCode session abort still in flight'", '        void inFlightAborts']
          ])],
          expect: 'M6-R2-OpencodeRemoteAbortOrder 违例',
          suite: 'm6-rt-opencode-server-and-zcode-callback',
          run: (mod) => runM6RtOpencodeAndZcodeCallback({ OpencodeMod: mod })
        },
        {
          id: 'm6-r3-zcode-degrade-uses-session-detach',
          entry: 'src/main/runner.ts',
          file: 'execution-kernel.ts',
          find: '      if (session?.detachDegradedTurn) {\n        void Promise.resolve(session.detachDegradedTurn(reason)).catch(() => {})\n        return\n      }',
          replacement: '      if (session) {\n        void Promise.resolve(session.detach?.()).catch(() => {})\n        return\n      }',
          expect: 'M6-R3-ZcodeInstalledNoTreeKill 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ RunnerCtor: mod.TaskRunner, only: 'zcode' })
        },
        {
          id: 'm6-r3-bg-observer-onreleased-misses-downgraded',
          entry: 'src/main/execution/background-observer.ts',
          file: 'background-observer.ts',
          find: '        const owned = deleteOwnWait() || removedSelf',
          replacement: '        const owned = deleteOwnWait()',
          expect: 'M6-R3-HandoverDowngradedState 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ BgObsMod: mod, only: 'handover' })
        },
        {
          id: 'm6-r3-same-turn-bg-b-aborted-by-a-timer',
          entry: 'src/main/execution/execution-kernel.ts',
          file: 'execution-kernel.ts',
          plugins: [makeMultiFileMutator('m6-r3-same-turn-bg-b-aborted-by-a-timer', 'execution-kernel.ts', [
            ['      if (pendingDegraded) pendingDegraded.clearTimer()', '      void pendingDegraded'],
            ["                      if (this.ports.backgroundWaitHandoverState?.(taskId, record.runId) === 'active') return", '                      void taskId']
          ])],
          expect: 'M6-R3-SameTurnBgBNotAborted 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ KernelMod: mod, only: 'handover' })
        },
        {
          id: 'm6-r3-opencode-abort-window-leaks-events',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          find: "        turnEvents = undefined\n        active = undefined\n        turnIdleTimeout = turnIdleTimeoutMs\n        activeTools.clear()\n        anonymousTools = 0\n        textAfterToolStart = false\n        if (inFlightAborts.size > 0) {\n          await waitForPendingAborts()\n        }\n        const preSnapshotErr = abortErrorForPrePrompt(generation)\n        if (preSnapshotErr) {\n          return { ok: false, response: '', error: preSnapshotErr }\n        }\n        // 恢复已有远端会话的首回合在发送 prompt 前抓取服务端已有消息 ID 快照，\n        // 即使远端时钟略快（completed > 本地 now）也绝不把历史消息误判为本轮新回复\n        if (isResumedSession && generation === 1) {\n          await snapshotPriorMessages()\n          // 快照异步期间可能新增了在途 /abort（如 onLaunch.stop 或跨实例中断），必须重新排空并执行发送前最终门禁\n          if (inFlightAborts.size > 0) {\n            await waitForPendingAborts()\n          }\n          const postSnapshotErr = abortErrorForPrePrompt(generation)\n          if (postSnapshotErr) {\n            return { ok: false, response: '', error: postSnapshotErr }\n          }\n        }\n        setTurn(stamp)\n        let currentTurn!: ActiveTurn\n        const result = new Promise<{ ok: boolean; response: string; error?: string; tokenCount?: number; durationMs?: number }>((resolve) => {\n          currentTurn = { startedAt: Date.now(), text: new Map(), reasoning: new Map(), messageIds: new Set(), partIds: new Set(), promptSent: true, resolve, ended: false }\n          active = currentTurn\n        })",
          replacement: "        setTurn(stamp)\n        turnIdleTimeout = turnIdleTimeoutMs\n        activeTools.clear()\n        anonymousTools = 0\n        textAfterToolStart = false\n        let currentTurn!: ActiveTurn\n        const result = new Promise<{ ok: boolean; response: string; error?: string; tokenCount?: number; durationMs?: number }>((resolve) => {\n          currentTurn = { startedAt: Date.now(), text: new Map(), reasoning: new Map(), messageIds: new Set(), partIds: new Set(), promptSent: true, resolve, ended: false }\n          active = currentTurn\n        })\n        if (inFlightAborts.size > 0) {\n          await waitForPendingAborts()\n          if (closed || turnGeneration !== generation) {\n            return result\n          }\n        }",
          expect: 'M6-R3-OpencodePendingAbortIsolation 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ OpencodeMod: mod, only: 'opencode' })
        },
        {
          id: 'm6-r3-opencode-timeout-bypasses-abort-set',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          find: '            void requestAbort().catch(() => {})',
          replacement: '            void client.interrupt(sessionId, directory).catch(() => {})',
          expect: 'M6-R3-OpencodeTimeoutAbortTracked 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ OpencodeMod: mod, only: 'opencode' })
        },
        {
          id: 'm6-r4-opencode-poll-cross-turn-contamination',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          plugins: [makeMultiFileMutator('m6-r4-opencode-poll-cross-turn-contamination', 'opencode-server.ts', [
            ['              turnGeneration === pollGen &&\n              !!pollTurn &&\n              active === pollTurn &&', '              !!active &&'],
            ['              const staleByTime =\n                (completed !== undefined && (completed < pollTurn!.startedAt || (hasPriorHistory && guard.lastTurnEndedAt !== undefined && completed <= guard.lastTurnEndedAt))) ||\n                (hasPriorHistory\n                  ? ((created !== undefined && created < pollTurn!.startedAt) || (created === undefined && completed === undefined && (!msgId || !pollTurn!.messageIds.has(msgId))))\n                  : (created !== undefined && created + 1000 < pollTurn!.startedAt))', '              const staleByTime = created !== undefined && created + 1000 < (active?.startedAt ?? 0)']
          ])],
          expect: 'M6-R4-OpencodePollCrossTurn 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ OpencodeMod: mod, only: 'opencode' })
        },
        {
          id: 'm6-r4-opencode-abort-timeout-reuses-session',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          find: "            if (!guard.abortPoisonError) {\n              guard.abortPoisonError = `OpenCode session abort unconfirmed (${detail}); session cannot be safely reused`\n            }",
          replacement: '            void detail',
          expect: 'M6-R4-OpencodeAbortTimeoutPoison 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ OpencodeMod: mod, only: 'opencode' })
        },
        {
          id: 'm6-r5-opencode-cross-instance-bypasses-poison',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          find: '  let guard = remoteSessionGuards.get(key)',
          replacement: '  let guard: OpencodeRemoteSessionGuard | undefined = undefined',
          expect: 'M6-R5-OpencodeCrossInstanceAbortPoison 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ OpencodeMod: mod, only: 'opencode' })
        },
        {
          id: 'm6-r5-opencode-resumed-accepts-stale-history',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          plugins: [makeMultiFileMutator('m6-r5-opencode-resumed-accepts-stale-history', 'opencode-server.ts', [
            ['        if (isResumedSession && generation === 1) {\n          await snapshotPriorMessages()', '        if (false && isResumedSession && generation === 1) {\n          await snapshotPriorMessages()'],
            ['            const hasPriorHistory = isResumedSession || pollGen > 1 || priorAssistantMessageIds.size > 0 || guard.lastTurnEndedAt !== undefined', '            const hasPriorHistory = pollGen > 1']
          ])],
          expect: 'M6-R5-OpencodeResumedHistoryIsolation 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ OpencodeMod: mod, only: 'opencode' })
        },
        {
          id: 'm6-r6-opencode-snapshot-cancel-sends-prompt',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          plugins: [makeMultiFileMutator('m6-r6-opencode-snapshot-cancel-sends-prompt', 'opencode-server.ts', [
            [
              "          // 快照异步期间可能新增了在途 /abort（如 onLaunch.stop 或跨实例中断），必须重新排空并执行发送前最终门禁\n          if (inFlightAborts.size > 0) {\n            await waitForPendingAborts()\n          }\n          const postSnapshotErr = abortErrorForPrePrompt(generation)",
              "          const postSnapshotErr = (closed || turnGeneration !== generation || stoppedGeneration >= generation || guard.abortPoisonError) ? (guard.abortPoisonError ?? 'OpenCode session interrupted') : undefined"
            ],
            [
              "      rawEvents.onLaunch?.({\n        stop: async () => {\n          const myGen = Math.max(1, turnGeneration)\n          stoppedGeneration = Math.max(stoppedGeneration, myGen)\n          const targetTurn = active\n          const interruptP = requestAbort()\n          try { await interruptP }\n          finally {\n            if (turnGeneration === myGen && targetTurn && active === targetTurn) {\n              finish(false, 'OpenCode session interrupted')\n            }\n          }\n        }\n      })",
              "      rawEvents.onLaunch?.({ stop: () => requestAbort() })"
            ]
          ])],
          expect: 'M6-R6-OpencodeSnapshotCancelNoSend 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ OpencodeMod: mod, only: 'opencode' })
        },
        {
          id: 'm6-r6-opencode-sse-replays-stale-history',
          entry: 'src/main/backends/opencode-server.ts',
          file: 'opencode-server.ts',
          find: '        if (isMessageOrPartEvent) {',
          replacement: '        if (false && isMessageOrPartEvent) {',
          expect: 'M6-R6-OpencodeSseReplayHistoryBlocked 违例',
          suite: 'm6-r3-installed-detach-handover-races-and-opencode-abort',
          run: (mod) => runM6R3Closure({ OpencodeMod: mod, only: 'opencode' })
        }
      ]
      for (const mut of m6Mutations) {
        const out = path.join(temp, `m6-mut-${mut.id}.cjs`)
        await build({
          entryPoints: [path.resolve(mut.entry)], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: out, logLevel: 'silent',
          plugins: mut.plugins ?? [makeSingleFileMutator(mut.id, mut.file, mut.find, mut.replacement)]
        })
        const mod = (await import(pathToFileURL(out).href)).default
        let msg = ''
        try { await mut.run(mod) } catch (err) { msg = err instanceof Error ? err.message : String(err) }
        assert.equal(msg.includes(mut.expect), true, `${mut.id} expected "${mut.expect}", got: ${msg}`)
        console.log(`MUTATION ${mut.id} -> ${mut.suite}`)
      }
      }
    }
  }
  // mustFail：指定的测试必须变红才算红证——只看「有测试失败」会把无关异常也算成变异被杀死
  // 匹配串不带换行：工作区是 CRLF 检出，跨行匹配会失效
  const terminalComment = '    // 真实终态是事实，采样得到的 dead 只是推断：终态一律写入（记录已结束时在上方就已忽略，不会改写已定的结果）'
  const mutants = [
    { id: 'identity', file: 'monitor-manager.ts', mustFail: ['R1-once', 'R2-identity'], find: `if (identityDiffers(state.identity, signal.identity) || (signal.monitorId !== undefined && signal.monitorId !== state.monitorId) || !attributable(signal, state) || differs(state.ownerToken, signal.ownerToken))`, replacement: 'if (false)' },
    { id: 'attribution', file: 'monitor-manager.ts', mustFail: ['identity-attribution'], find: `if (differs(source.monitorId, state.monitorId)) return false`, replacement: `if (differs(source.monitorId, state.monitorId)) return false\n  if (source.identity.taskId === state.identity.taskId) return true` },
    { id: 'unknown-dead', file: 'monitor.ts', mustFail: ['R6-unknown-outcome'], find: `lifecycle: 'open', liveness: 'unknown', progress: 'quiet'`, replacement: `lifecycle: 'open', liveness: 'dead', progress: 'quiet'` },
    { id: 'idle-success', file: 'monitor.ts', mustFail: ['R6-unknown-outcome', 'R7-delivery', 'same-instant-priority'], find: `partial.exit === 'capped' || partial.exit === 'idle-expired' ? (state.targetOutcome === 'running' ? 'running' : 'unknown')`, replacement: `partial.exit === 'capped' || partial.exit === 'idle-expired' ? 'succeeded'` },
    { id: 'heartbeat', file: 'monitor-manager.ts', mustFail: ['R3-total-cap', 'R5-no-self-evidence'], find: `if (signal.kind === 'heartbeat') state.heartbeatCount++`, replacement: `if (signal.kind === 'heartbeat') { state.heartbeatCount++; state.lastProgressAt = now; state.lastEvidenceAt = now }` },
    { id: 'evidence-gate', file: 'monitor-manager.ts', mustFail: ['evidence-gate'], find: `const signalBlocked = countedSignalKinds.has(signal.kind) || (signal.evidence !== undefined && nonEvidenceKinds.has(signal.evidence))`, replacement: 'const signalBlocked = false' },
    { id: 'late-evidence-gate', file: 'monitor-manager.ts', mustFail: ['late-terminal-evidence-gate'], find: `const lateEffect = entry.strategy.accepts(signal) ? this.withoutCountedEvidence(signal, entry.strategy.interpret(signal, entry.monitor.snapshot())) : undefined`, replacement: `const lateEffect = signal.kind === 'terminal' && signal.outcome ? { terminal: { outcome: signal.outcome, evidence: signal.evidence ?? 'target-result', targetRunId: signal.targetRunId } } : undefined` },
    { id: 'inflight-anon-terminal', file: 'monitor.ts', mustFail: ['late-terminal-evidence-gate'], find: `if (effect.terminal && isTerminalOutcome(effect.terminal.outcome) && state.target.runId !== undefined && effect.terminal.targetRunId !== state.target.runId)`, replacement: `if (effect.terminal && isTerminalOutcome(effect.terminal.outcome) && state.target.runId !== undefined && effect.terminal.targetRunId !== undefined && effect.terminal.targetRunId !== state.target.runId)` },
    { id: 'target-run-differs', file: 'monitor-manager.ts', mustFail: ['late-terminal-evidence-gate'], find: `const targetDiffers = (left: MonitorTargetRef, right: MonitorTargetRef): boolean => left.type !== right.type || left.id !== right.id || differs(left.attempt, right.attempt) || differs(left.runId, right.runId)`, replacement: `const targetDiffers = (left: MonitorTargetRef, right: MonitorTargetRef): boolean => left.type !== right.type || left.id !== right.id || differs(left.attempt, right.attempt)` },
    { id: 'retry-cancel-anon-success', file: 'monitor-manager.ts', mustFail: ['late-terminal-evidence-gate'], find: `if (classification.terminal && classification.targetOutcome !== undefined && classification.targetOutcome !== 'failed') {`, replacement: `if (false) {` },
    { id: 'dead-blocks-success', file: 'monitor.ts', mustFail: ['real-terminal-over-sample'], find: terminalComment, replacement: `${terminalComment}\n    if (state.liveness === 'dead' && effect.terminal?.outcome === 'succeeded') return 'ignored'\n` },
    { id: 'lost-reason', file: 'monitor-manager.ts', mustFail: ['real-terminal-over-sample'], find: `outcome !== 'lost' ? 'all-terminal' : wasDead ? 'target-dead' : 'target-lost'`, replacement: `outcome !== 'lost' ? 'all-terminal' : 'target-dead'` },
    { id: 'observer-predictions', file: 'monitor-manager.ts', mustFail: ['observer-predictions-complete'], find: `{ this.verdict(entry, 'capped', 'total-cap'); if (this.ended(entry)) return }`, replacement: `{ this.verdict(entry, 'capped', 'total-cap'); return }` },
    // 只比上一条也能挡住相邻重复（R4），所以这项变异只要求针对重放的断言变红
    { id: 'fingerprint-replay', file: 'monitor.ts', mustFail: ['fingerprint-replay'], find: `if (this.seenFingerprints.has(fingerprint)) return 'ignored'`, replacement: `if (fingerprint === state.progressFingerprint) return 'ignored'` },
    { id: 'dispose-single-phase', file: 'monitor-manager.ts', mustFail: ['dispose-reentrancy'], find: `if (result) ended.push({ entry, result }) }`, replacement: `if (result) this.notify(entry, result) }` },
    { id: 'entry-check', file: 'monitor-manager.ts', mustFail: ['owner-changed-and-entry-check'], find: `if (mode === 'enforce') { this.runEvaluation(entry, { isEntry: true }); this.reschedule() }`, replacement: `if (mode === 'enforce') this.reschedule()` },
    { id: 'delivery-running', file: 'monitor.ts', mustFail: ['R7-delivery'], find: 'const settled = isTerminalOutcome(state.end?.targetOutcome)', replacement: `const settled = isTerminalOutcome(state.end?.targetOutcome) || state.end?.targetOutcome === 'running'` },
    { id: 'delivery-bypass', file: 'monitor.ts', mustFail: ['R7-delivery'], find: '  confirmDelivery(receipt: MonitorDeliveryReceipt | undefined, now: number, currentTargetRunId?: string): boolean {\n    const state = this.state\n    if (!receipt || state.delivered || !this.activeClaim) return false', replacement: '  confirmDelivery(receipt: MonitorDeliveryReceipt | undefined, now: number, currentTargetRunId?: string): boolean {\n    const state = this.state\n    if (state.delivered) return false\n    if (!receipt || !this.activeClaim) { state.delivered = true; return true }' },
    { id: 'delivery-run-mismatch', file: 'monitor.ts', mustFail: ['R7-delivery', 'R8-late'], find: 'if (currentTargetRunId !== this.activeClaim.targetRunId) return false', replacement: 'void currentTargetRunId' },
    { id: 'confirm-undef-allows-run', file: 'monitor.ts', mustFail: ['R7-delivery'], find: 'if (currentTargetRunId !== this.activeClaim.targetRunId) return false', replacement: 'if (this.activeClaim.targetRunId !== undefined && currentTargetRunId !== this.activeClaim.targetRunId) return false' },
    { id: 'late-retry-lost', file: 'monitor.ts', mustFail: ['R7-delivery', 'R8-late'], find: 'this.activeClaim = undefined\n    state.deliveryClaimed = false', replacement: 'void state.deliveryClaimed' },
    { id: 'slot-restore', file: 'child-wait.ts', mustFail: ['child-wait-all-exits-and-slots'], find: '    releaseWaitingOnce(exitingWithError)', replacement: '    void releaseWaitingOnce' },
    { id: 'release-reentry', file: 'monitor-manager.ts', mustFail: ['child-wait-all-exits-and-slots'], find: '    if (entry.evaluating) return', replacement: '    void entry.evaluating' },
    { id: 'shadow-evicts-business', file: 'monitor-manager.ts', mustFail: ['eviction-and-isIdle'], find: 'if (entry.monitor.state.lifecycle === \'ended\' && this.bucketOf(entry) === bucket) endedEntries.push(entry)', replacement: 'if (entry.monitor.state.lifecycle === \'ended\') endedEntries.push(entry)' },
    { id: 'setmode-reschedules-unrelated', file: 'monitor-manager.ts', mustFail: ['mode-switch-isolation'], find: '    if (enforceAffected) this.reschedule()', replacement: '    this.reschedule()' },
    { id: 'shadow-promotion-bypass', file: 'monitor-manager.ts', mustFail: ['mode-switch-isolation'], find: '    if (!entry || !entry.openedAuthoritative || entry.mode !== \'enforce\' || entry.monitor.state.authority !== \'owner\') return undefined\n    const token = `${this.options.hostInstanceId}:dlv:${++this.claimSequence}`\n    return entry.monitor.claimDelivery(token, expectedArgs.length ? { expectedTargetRunId: expectedArgs[0] } : {})', replacement: '    if (!entry || entry.monitor.state.authority !== \'owner\') return undefined\n    const token = `${this.options.hostInstanceId}:dlv:${++this.claimSequence}`\n    return entry.monitor.claimDelivery(token, expectedArgs.length ? { expectedTargetRunId: expectedArgs[0] } : {})' },
    { id: 'open-shadow-promotes', file: 'monitor-manager.ts', mustFail: ['mode-switch-isolation'], find: `const nextMode: MonitorMode = entry.openedMode === 'shadow' && requestedMode === 'enforce' ? 'shadow' : requestedMode`, replacement: `const nextMode: MonitorMode = requestedMode` },
    { id: 'shadow-steals-late-terminal', file: 'monitor-manager.ts', mustFail: ['mode-switch-isolation'], find: `const awaitingLateOwner = list.find((item) => item.openedAuthoritative && item.mode === 'enforce' && item.monitor.state.lifecycle === 'ended' && !isTerminalOutcome(item.monitor.state.end?.targetOutcome) && !item.monitor.state.lateTargetOutcome)`, replacement: `const awaitingLateOwner = list.find((item) => item.monitor.state.lifecycle !== 'ended')` },
    { id: 'dispatch-ack-cancel', file: 'dispatch-ack.ts', mustFail: ['dispatch-ack-monitor-contract'], find: '      resolve(undefined)', replacement: `      if (typeof (execution as { cancel?: () => void }).cancel === 'function') (execution as { cancel: () => void }).cancel()\n      resolve(undefined)` },
    { id: 'revision', file: 'monitor-manager.ts', mustFail: ['R2-identity', 'scheduler-one-and-revision'], find: 'if (revision !== this.revision) return', replacement: 'void revision' }
  ]
  for (const mutant of mutants) for (const id of mutant.mustFail) assert(tests.some((item) => item.id === id), `${mutant.id}: unknown mustFail test ${id}`)
  for (const mutant of mutants) {
    const plugin = { name: `mutate-${mutant.id}`, setup(builder) {
      builder.onLoad({ filter: /(monitor.*|child-wait|dispatch-ack)[.]ts$/ }, async (args) => {
        if (path.basename(args.path) !== mutant.file) return undefined
        const source = await readFile(args.path, 'utf8')
        const normalized = source.replace(/\r\n/g, '\n')
        const parts = normalized.split(mutant.find)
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
} finally {
  await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {})
}
