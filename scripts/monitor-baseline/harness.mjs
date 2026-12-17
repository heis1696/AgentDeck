import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { runRunnerExtras } from './runner-extras.mjs'
import { runZcodeScenarios } from './zcode-scenarios.mjs'
import { runRelayScenarios } from './relay-scenarios.mjs'

export function installDeterminism() {
  let now = 1_700_000_000_000
  let mono = 0
  let state = 0x12345678
  const next = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 0x100000000
  }
  Date.now = () => now
  Object.defineProperty(performance, 'now', { configurable: true, value: () => mono })
  Math.random = next
  crypto.randomBytes = (size) => Buffer.from(Array.from({ length: size }, () => Math.floor(next() * 256)))
  crypto.randomUUID = () => {
    const bytes = crypto.randomBytes(16)
    bytes[6] = (bytes[6] & 15) | 64
    bytes[8] = (bytes[8] & 63) | 128
    const hex = bytes.toString('hex')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }
  syncBuiltinESMExports()
  return {
    advance: (ms) => { now += ms; mono += ms },
    advanceMonotonic: (ms) => { mono += ms },
    monotonic: () => mono,
    setMonotonic: (value) => { mono = value }
  }
}

let monitoring
let activeModules
export function beginMonitorScenario(id) { monitoring?.begin(id) }
export function createRunner(TaskRunner, store, backends, opts, onTaskChanged, ports = {}) {
  const monitorManager = monitoring
    ? monitoring.hostManager()
    : activeModules
      ? new activeModules.MonitorManager({
          clock: activeModules.createSystemMonitorClock(),
          hostInstanceId: 'monitor-baseline-host',
          mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce', 'worktree-build': 'enforce' } }
        })
      : undefined
  return new TaskRunner(store, backends, opts, onTaskChanged, {
    ...(monitorManager ? { monitorManager } : {}),
    ...(monitoring ? { monitorSignal: monitoring.port() } : {}),
    ...ports
  })
}

const removeTemporary = (directory, prefix) => {
  const target = fs.realpathSync(directory)
  if (path.dirname(target) !== fs.realpathSync(os.tmpdir()) || !path.basename(target).startsWith(prefix)) throw new Error(`Unsafe temporary directory: ${target}`)
  fs.rmSync(target, { recursive: true, force: true })
}
const json = (value) => JSON.stringify(value, null, 2) + '\n'

export async function runScenarios(modules, monitorRuntime) {
  monitoring = monitorRuntime
  activeModules = modules
  const clock = installDeterminism()
  const { waitForChildTasks, raceDispatchAck, ExecutionKernel, createManualMonitorClock } = modules
  const scenarios = {}
  const add = (id, result) => { scenarios[id] = { result: json(result) } }
  const base = (overrides = {}) => ({
    ids: () => ['child'], get: () => ({ status: 'running' }),
    isSettled: (task) => task.status === 'done', active: () => true, ...overrides
  })
  let callbacks = []
  add('S01-entry-settled', { exit: await waitForChildTasks(base({ ids: () => [], onWaiting: (n) => callbacks.push(n) }), { clock: createManualMonitorClock() }), callbacks })
  assert.deepEqual(callbacks, [])
  callbacks = []
  add('S01-entry-inactive', { exit: await waitForChildTasks(base({ active: () => false, onWaiting: (n) => callbacks.push(n) }), { clock: createManualMonitorClock() }), callbacks })
  assert.deepEqual(callbacks, [])
  for (const kind of ['settled', 'woken', 'capped', 'heartbeat']) {
    const waiting = []
    const heartbeats = []
    let localNow = 0
    let pendingTimer
    const steppedClock = {
      monotonicNow: () => localNow,
      wallNow: () => Date.now(),
      schedule(_delay, cb) {
        const entry = { cb, cancelled: false }
        pendingTimer = entry
        return { cancel() { entry.cancelled = true; if (pendingTimer === entry) pendingTimer = undefined } }
      }
    }
    const tick = (delta) => {
      localNow += delta
      const current = pendingTimer
      pendingTimer = undefined
      if (current && !current.cancelled) current.cb()
    }
    let polls = 0
    const spec = base({
      get: () => ({ status: kind === 'settled' && polls >= 2 ? 'done' : 'running' }),
      ids: () => { polls++; return ['child'] },
      wakeIf: () => kind === 'woken' || (kind === 'heartbeat' && heartbeats.length === 2),
      onWaiting: (n) => waiting.push(n),
      onHeartbeat: (info) => { heartbeats.push(info.elapsedMs); clock.advance(10) }
    })
    const pending = waitForChildTasks(spec, { pollMs: 1, totalCapMs: 100, heartbeatMs: 10, clock: steppedClock })
    if (kind === 'settled') { tick(1) }
    else if (kind === 'woken') { tick(1) }
    else if (kind === 'capped') { clock.advance(100); tick(100) }
    else if (kind === 'heartbeat') { clock.advance(10); tick(10); tick(10); tick(10) }
    const exit = await pending
    add(`S01-${kind}`, { exit, waiting, heartbeats })
    assert.equal(exit, kind === 'heartbeat' ? 'woken' : kind)
  }
  {
    const mc = createManualMonitorClock()
    let polls = 0
    const beats = []
    const checks = []
    const pending = waitForChildTasks(base({
      wakeIf: () => {
        polls++
        checks.push({ poll: polls, beats: beats.length })
        if (polls === 2) clock.advance(5)
        return polls === 3
      },
      onHeartbeat: (info) => beats.push(info.elapsedMs)
    }), { pollMs: 5, totalCapMs: 100, heartbeatMs: 10, clock: mc })
    clock.advance(5)
    mc.advance(15)
    const exit = await pending
    assert.deepEqual(checks, [{ poll: 1, beats: 0 }, { poll: 2, beats: 0 }, { poll: 3, beats: 1 }])
    assert.deepEqual(beats, [10])
    add('S01-heartbeat-throttle', { exit, checks, beats })
  }
  add('S02-complete', { value: await raceDispatchAck(Promise.resolve('created'), 20, { clock: createManualMonitorClock() }) })
  let finish
  const work = new Promise((resolve) => { finish = resolve })
  const ackClock = createManualMonitorClock()
  const ackPromise = raceDispatchAck(work, 1, { clock: ackClock })
  ackClock.advance(1)
  const ack = await ackPromise
  finish('late-created')
  const late = await work
  add('S02-late', { ack: ack === undefined ? 'undefined' : ack, late })
  assert.equal(ack, undefined)
  const original = new Error('creation failed')
  let caught
  try { await raceDispatchAck(Promise.reject(original), 20, { clock: createManualMonitorClock() }) } catch (error) { caught = error }
  assert.equal(caught, original)
  add('S02-error', { message: caught.message, sameIdentity: caught === original })
  const calls = []
  beginMonitorScenario('S03-expire')
  // 内核、runner 与管理器用同一个 MonitorSignalPort 形状（带 deliver 的对象）；deliver 时才取当前场景的端口，
  // 同一个桥接对象可以供多个场景的内核实例共用
  const monitorSignal = monitoring ? { deliver: (signal) => monitoring.port().deliver(signal) } : undefined
  const kernel = new ExecutionKernel({ turnBudgetMs: () => 2, status: () => 'running', monitorSignal })
  const timed = kernel.idleSentinel('timer', (budget) => calls.push(['timer', budget]))
  clock.advance(2)
  const timedResult = await timed.timeout
  const swept = kernel.idleSentinel('sweep', (budget) => calls.push(['sweep', budget]))
  kernel.sweepTaskExecutionState('sweep', { watchdog: 'expire' })
  const sweptResult = await swept.timeout
  assert.deepEqual(timedResult, sweptResult)
  assert.deepEqual(calls, [['timer', 2], ['sweep', 2]])
  add('S03-expire', { timedResult, sweptResult, calls })
  {
    beginMonitorScenario('S03-tool-grace-expire')
    const notices = []
    let signal
    const noticed = new Promise((resolve) => { signal = resolve })
    const toolKernel = new ExecutionKernel({ turnBudgetMs: () => 2, status: () => 'running', monitorSignal, onToolGrace: (id, budget) => { notices.push({ id, budget }); signal() } })
    const sentinel = toolKernel.idleSentinel('tool-cap')
    toolKernel.observeWatchdogTool('tool-cap', { phase: 'started', toolCallId: 'long' })
    clock.advance(2)
    await noticed
    clock.advance(4)
    const result = await sentinel.timeout
    add('S03-tool-grace-expire', { notices, result })
  }
  beginMonitorScenario('S03-replacement')
  const old = kernel.idleSentinel('replacement')
  const current = kernel.idleSentinel('replacement')
  old.cancel()
  kernel.sweepTaskExecutionState('replacement', { watchdog: 'expire' })
  add('S03-replacement', { result: await current.timeout })
  for (const key of ['toolId', 'toolCallId']) {
    beginMonitorScenario(`S03-${key}`)
    let notice
    const notified = new Promise((resolve) => { notice = resolve })
    const notices = []
    const toolKernel = new ExecutionKernel({ turnBudgetMs: () => 2, status: () => 'running', monitorSignal, onToolGrace: (id, budget) => { notices.push({ id, budget }); notice() } })
    const sentinel = toolKernel.idleSentinel('tool')
    let resolved = false
    sentinel.timeout.then(() => { resolved = true })
    toolKernel.observeWatchdogTool('tool', { phase: 'started', [key]: 'same' })
    toolKernel.observeWatchdogTool('tool', { phase: 'started', [key]: 'same' })
    clock.advance(2)
    await notified
    assert.equal(resolved, false)
    toolKernel.observeWatchdogTool('tool', { phase: 'result', [key]: 'same' })
    clock.advance(2)
    add(`S03-${key}`, { notices, result: await sentinel.timeout })
  }
  {
    beginMonitorScenario('S03-pause-resume')
    const pauseKernel = new ExecutionKernel({ turnBudgetMs: () => 2, status: () => 'running', monitorSignal })
    const sentinel = pauseKernel.idleSentinel('pause')
    let resolved = false
    sentinel.timeout.then(() => { resolved = true })
    pauseKernel.pauseWatchdog('pause')
    clock.advance(100)
    await Promise.resolve()
    assert.equal(resolved, false)
    pauseKernel.resumeWatchdog('pause')
    clock.advance(2)
    add('S03-pause-resume', { result: await sentinel.timeout })
    beginMonitorScenario('S03-shutdown')
    const shutdown = pauseKernel.idleSentinel('shutdown')
    let shutdownResolved = false
    shutdown.timeout.then(() => { shutdownResolved = true })
    await pauseKernel.shutdownExecutionState()
    await Promise.resolve()
    assert.equal(shutdownResolved, false)
    add('S03-shutdown', { resolved: shutdownResolved })
  }
  {
    beginMonitorScenario('S04-done')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-scenario-'))
    const calls = []
    const prompts = []
    let events
    let turn
    let started
    let done
    const startedPromise = new Promise((resolve) => { started = resolve })
    const donePromise = new Promise((resolve) => { done = resolve })
    const store = new modules.TaskStore(directory)
    const backend = {
      id: 'fake', label: 'fake', supportsResume: true,
      async start(input) {
        calls.push({ method: 'start', resumeSessionId: input.resumeSessionId ?? null })
        prompts.push(input.prompt)
        events = input.events
        turn = input.turn
        started()
        return {
          sessionId: 'session-fixed', turnScoped: true,
          async send(prompt) { calls.push({ method: 'send' }); prompts.push(prompt) },
          async stop() { calls.push({ method: 'stop' }) },
          async close() { calls.push({ method: 'close' }) }
        }
      }
    }
    const runner = createRunner(modules.TaskRunner, store, new Map([['fake', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), (task) => { if (task.status === 'done') done() })
    try {
      const task = store.create({ title: 'baseline', prompt: 'first prompt', workdir: '', backend: 'fake' })
      const idleBefore = runner.isIdle()
      runner.enqueue(task)
      await startedPromise
      const idleDuring = runner.isIdle()
      events.onEvent({ ts: Date.now(), kind: 'usage', data: { inputTokens: 3, outputTokens: 2 } }, turn)
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('usage was not committed')), 10_000)
        const check = () => {
          if (store.readEvents(task.id).some((event) => event.kind === 'usage')) {
            clearTimeout(timeout)
            resolve()
          } else setTimeout(check, 1)
        }
        check()
      })
      events.onEvent({ ts: Date.now(), kind: 'final', text: 'finished' }, turn)
      events.onTurnEnd({ ok: true, response: 'finished' }, turn)
      await donePromise
      await runner.shutdown()
      store.flush()
      const snapshot = store.get(task.id)
      const normalize = (text) => text.split(directory).join('<TEMP>').replaceAll(`"pid":${process.pid}`, '"pid":"<PID>"').replace(/("pid":"<PID>","instance":)"[^"]*"/g, '$1"<INSTANCE>"')
      const read = (name) => normalize(fs.readFileSync(name, 'utf8'))
      scenarios['S04-done'] = {
        events: read(path.join(directory, 'tasks', task.id, 'events.jsonl')),
        index: read(path.join(directory, 'tasks', 'tasks.json')),
        snapshot: read(path.join(directory, 'tasks', task.id, 'task.json')),
        result: json({ status: snapshot.status, result: snapshot.result, idleBefore, idleDuring, idleAfter: runner.isIdle() }),
        calls: json(calls),
        cancellations: json({ cancel: 0, stop: calls.filter((call) => call.method === 'stop').length, cancelBackgroundTask: 0 }),
        prompts: json(prompts),
        queue: json(snapshot.pendingFollowUps ?? [])
      }
    } finally {
      await runner.shutdown()
      removeTemporary(directory, 'monitor-scenario-')
    }
  }
  {
    beginMonitorScenario('S04-cancel-queued')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-cancel-'))
    const calls = []
    const prompts = []
    let started
    const startedPromise = new Promise((resolve) => { started = resolve })
    const store = new modules.TaskStore(directory)
    const backend = {
      id: 'fake', label: 'fake', supportsResume: true,
      async start(input) {
        calls.push({ method: 'start', resumeSessionId: input.resumeSessionId ?? null })
        prompts.push(input.prompt)
        started()
        return {
          sessionId: 'cancel-session', turnScoped: true,
          async send(prompt) { calls.push({ method: 'send' }); prompts.push(prompt) },
          async stop() { calls.push({ method: 'stop' }) },
          async close() { calls.push({ method: 'close' }) }
        }
      }
    }
    const runner = createRunner(modules.TaskRunner, store, new Map([['fake', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
    try {
      const task = store.create({ title: 'cancel', prompt: 'cancel prompt', workdir: '', backend: 'fake' })
      runner.enqueue(task)
      await startedPromise
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('session was not installed')), 10_000)
        const check = () => {
          if (store.get(task.id)?.sessionId === 'cancel-session') { clearTimeout(timeout); resolve() }
          else setTimeout(check, 1)
        }
        check()
      })
      const queued = await runner.enqueuePendingFollowUp(task.id, 'queued before cancel')
      const before = store.get(task.id)?.pendingFollowUps
      const cancel = await runner.cancel(task.id, { reason: 'manual cancel' })
      await runner.shutdown()
      store.flush()
      const snapshot = store.get(task.id)
      assert.equal(queued.ok, true)
      assert.equal(cancel.ok, true)
      assert.equal(snapshot.status, 'cancelled')
      assert.equal(before.length, 1)
      assert.deepEqual(snapshot.pendingFollowUps, before)
      const normalize = (text) => text.split(directory).join('<TEMP>').replaceAll(`"pid":${process.pid}`, '"pid":"<PID>"').replace(/("pid":"<PID>","instance":)"[^"]*"/g, '$1"<INSTANCE>"')
      const read = (name) => normalize(fs.readFileSync(name, 'utf8'))
      scenarios['S04-cancel-queued'] = {
        events: read(path.join(directory, 'tasks', task.id, 'events.jsonl')),
        index: read(path.join(directory, 'tasks', 'tasks.json')),
        snapshot: read(path.join(directory, 'tasks', task.id, 'task.json')),
        result: json({ queued, cancel, status: snapshot.status, idleAfter: runner.isIdle() }),
        calls: json(calls),
        cancellations: json({ cancel: 1, stop: calls.filter((call) => call.method === 'stop').length, cancelBackgroundTask: 0 }),
        prompts: json(prompts),
        queue: json({ before, after: snapshot.pendingFollowUps ?? [] })
      }
    } finally {
      await runner.shutdown()
      removeTemporary(directory, 'monitor-cancel-')
    }
  }
  Object.assign(scenarios, await runRunnerExtras(modules, clock))
  const monoBeforeZcode = clock.monotonic()
  Object.assign(scenarios, await runZcodeScenarios(modules, clock))
  clock.setMonotonic(monoBeforeZcode)
  Object.assign(scenarios, await runRelayScenarios(modules, clock))
  monitoring?.finish()
  if (monitoring) for (const id of Object.keys(scenarios)) monitoring.traces[id] ??= '[]\n'
  monitoring = undefined
  activeModules = undefined
  return scenarios
}












