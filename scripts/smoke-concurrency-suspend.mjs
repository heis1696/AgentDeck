// 并发调度让槽 / 挂起态生命周期 / 1–32 并发边界 冒烟
// 纯 Node + esbuild 打包到临时目录执行，无外网依赖。
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-concurrency-suspend-'))
const out = (name) => path.join(tmp, `${name}.cjs`)

const electronStubPlugin = {
  name: 'stub-electron',
  setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub-electron' }))
    builder.onLoad({ filter: /.*/, namespace: 'stub-electron' }, () => ({
      loader: 'js',
      contents: `export const app = { getPath: () => globalThis.__settingsDir }`
    }))
  }
}

await Promise.all([
  build({ entryPoints: [path.join(root, 'src/main/scheduler.ts')], outfile: out('scheduler'), bundle: true, platform: 'node', format: 'cjs', target: 'node18' }),
  build({ entryPoints: [path.join(root, 'src/main/runner.ts')], outfile: out('runner'), bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'] }),
  build({ entryPoints: [path.join(root, 'src/main/store.ts')], outfile: out('store'), bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'] }),
  build({ entryPoints: [path.join(root, 'src/main/ipc-validation.ts')], outfile: out('validation'), bundle: true, platform: 'node', format: 'cjs', target: 'node18' }),
  build({ entryPoints: [path.join(root, 'src/main/agents.ts')], outfile: out('agents'), bundle: true, platform: 'node', format: 'cjs', target: 'node18', plugins: [electronStubPlugin] }),
  build({ entryPoints: [path.join(root, 'src/main/agent-bundle.ts')], outfile: out('agent-bundle'), bundle: true, platform: 'node', format: 'cjs', target: 'node18', plugins: [electronStubPlugin] }),
  build({ entryPoints: [path.join(root, 'src/main/execution/child-wait.ts')], outfile: out('child-wait'), bundle: true, platform: 'node', format: 'cjs', target: 'node18' }),
  build({ entryPoints: [path.join(root, 'src/main/settings.ts')], outfile: out('settings'), bundle: true, platform: 'node', format: 'cjs', target: 'node18', plugins: [electronStubPlugin] })
])

const { Scheduler } = await import(pathToFileURL(out('scheduler')).href)
const { TaskRunner } = await import(pathToFileURL(out('runner')).href)
const { TaskStore } = await import(pathToFileURL(out('store')).href)
const validation = await import(pathToFileURL(out('validation')).href)
const settingsModule = await import(pathToFileURL(out('settings')).href)
const agentsModule = await import(pathToFileURL(out('agents')).href)
const bundleModule = await import(pathToFileURL(out('agent-bundle')).href)
const childWait = await import(pathToFileURL(out('child-wait')).href)

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label, timeoutMs = 8000) => {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await predicate()) return
    await wait(20)
  }
  throw new Error(`等待超时：${label}`)
}
const makeTask = (overrides) => ({
  id: 't', title: 't', prompt: 'p', workdir: '', backend: 'fake', status: 'queued', createdAt: 0, eventCount: 0,
  ...overrides
})
const zeroStats = (stats) => stats.runningNormal === 0 && stats.runningWorkers === 0 && stats.yieldedNormal === 0 && stats.yieldedWorkers === 0
const makeTempStore = () => new TaskStore(fs.mkdtempSync(path.join(tmp, 'store-')))

// ---------------------------------------------------------------------------
// 1. Scheduler 单元测试
// ---------------------------------------------------------------------------
async function testSchedulerHighConcurrency() {
  const tasks = []
  for (let i = 0; i < 16; i++) {
    tasks.push(makeTask({ id: `n${i}`, status: 'queued', createdAt: i }))
    tasks.push(makeTask({ id: `w${i}`, status: 'queued', parentTaskId: 'leader', createdAt: 100 + i }))
  }
  let runningNormalLimit = 32
  let runningWorkerLimit = 32
  const started = []
  const deferred = new Map()
  const scheduler = new Scheduler(
    () => tasks,
    () => ({ concurrency: runningNormalLimit, workerConcurrency: runningWorkerLimit }),
    (taskId) => {
      started.push(taskId)
      const task = tasks.find((t) => t.id === taskId)
      if (task) task.status = 'running'
      return new Promise((resolve) => deferred.set(taskId, resolve))
    }
  )
  scheduler.enqueue()
  const normalStarted = started.filter((id) => id.startsWith('n')).length
  const workerStarted = started.filter((id) => id.startsWith('w')).length
  assert.ok(normalStarted >= 12, `concurrency=32 应拉起 >=12 个普通任务（got ${normalStarted}）`)
  assert.ok(workerStarted >= 12, `workerConcurrency=32 应拉起 >=12 个队员任务（got ${workerStarted}）`)
  for (const task of tasks) assert.equal(task.status, 'running', `任务 ${task.id} 应并发启动`)
  const stats = scheduler.stats()
  assert.equal(stats.runningNormal, 16)
  assert.equal(stats.runningWorkers, 16)
  assert.equal(stats.yieldedNormal, 0)
  assert.equal(stats.yieldedWorkers, 0)
  for (const resolve of deferred.values()) resolve()
  await wait(20)
  assert.ok(zeroStats(scheduler.stats()), `全部结束后计数归零（got ${JSON.stringify(scheduler.stats())}）`)
}

async function testSchedulerYieldReclaim() {
  const tasks = ['A', 'B', 'C'].map((id, i) => makeTask({ id, status: 'queued', createdAt: i }))
  const started = []
  const deferred = new Map()
  const scheduler = new Scheduler(
    () => tasks,
    () => ({ concurrency: 1, workerConcurrency: 1 }),
    (taskId) => {
      started.push(taskId)
      const task = tasks.find((t) => t.id === taskId)
      if (task) task.status = 'running'
      return new Promise((resolve) => deferred.set(taskId, resolve))
    }
  )
  scheduler.enqueue()
  assert.deepEqual(started, ['A'], 'concurrency=1 初始只启动 A')
  assert.equal(scheduler.yieldSlot('A'), true, 'A yieldSlot 返回 true')
  assert.deepEqual(started, ['A', 'B'], 'A 让槽后 B 立即启动')
  assert.equal(scheduler.isYielded('A'), true)
  let stats = scheduler.stats()
  assert.equal(stats.runningNormal, 1)
  assert.equal(stats.yieldedNormal, 1)
  assert.equal(scheduler.yieldSlot('A'), false, '重复 yieldSlot 幂等返回 false')
  assert.equal(scheduler.isYielded('A'), true)

  assert.equal(scheduler.reclaimSlot('A'), true, 'A reclaimSlot 返回 true')
  assert.equal(scheduler.reclaimSlot('A'), false, '重复 reclaimSlot 幂等返回 false')
  assert.equal(scheduler.isYielded('A'), false)
  stats = scheduler.stats()
  assert.equal(stats.runningNormal, 2, 'A 收回槽位后立即恢复计数（软上限）')
  assert.equal(stats.yieldedNormal, 0)
  assert.ok(!started.includes('C'), 'reclaim 后不得再放行任务 C')

  deferred.get('B')()
  await wait(20)
  assert.ok(!started.includes('C'), 'B 结束后 A 仍占槽，C 不得放行')
  assert.equal(scheduler.stats().runningNormal, 1)
  deferred.get('A')()
  await wait(20)
  assert.deepEqual(started, ['A', 'B', 'C'], 'A、B 都结束后才放行 C')
  deferred.get('C')()
  await wait(20)
  assert.ok(zeroStats(scheduler.stats()), `全部结束后 stats 归零（got ${JSON.stringify(scheduler.stats())}）`)
  assert.equal(scheduler.yieldSlot('C'), false, '已退出任务 yieldSlot 幂等 false')
  assert.equal(scheduler.reclaimSlot('C'), false, '已退出任务 reclaimSlot 幂等 false')
}

async function testSchedulerYieldedExitNoDrift() {
  const tasks = ['X'].map((id) => makeTask({ id, status: 'queued', createdAt: 0 }))
  const deferred = new Map()
  const scheduler = new Scheduler(
    () => tasks,
    () => ({ concurrency: 1, workerConcurrency: 1 }),
    (taskId) => {
      tasks[0].status = 'running'
      return new Promise((resolve) => deferred.set(taskId, resolve))
    }
  )
  scheduler.enqueue()
  assert.equal(scheduler.yieldSlot('X'), true)
  assert.deepEqual(scheduler.stats(), { runningNormal: 0, runningWorkers: 0, yieldedNormal: 1, yieldedWorkers: 0 })
  // 挂起期间任务取消/异常退出：Promise 结束时 entry.yielded=true，不得再递减成负数
  tasks[0].status = 'cancelled'
  deferred.get('X')()
  await wait(20)
  const stats = scheduler.stats()
  assert.ok(zeroStats(stats), `挂起中退出后计数不漂移（got ${JSON.stringify(stats)}）`)
  assert.equal(stats.runningNormal, 0)
  assert.equal(stats.yieldedNormal, 0)
  assert.equal(scheduler.yieldSlot('X'), false)
  assert.equal(scheduler.reclaimSlot('X'), false)

  // 再次启动后正常 yield/reclaim/exit
  tasks[0].status = 'queued'
  const deferred2 = new Map()
  const scheduler2 = new Scheduler(
    () => tasks,
    () => ({ concurrency: 1, workerConcurrency: 1 }),
    () => {
      tasks[0].status = 'running'
      return new Promise((resolve) => deferred2.set('X', resolve))
    }
  )
  scheduler2.enqueue()
  assert.equal(scheduler2.yieldSlot('X'), true)
  assert.equal(scheduler2.yieldSlot('X'), false)
  assert.equal(scheduler2.reclaimSlot('X'), true)
  assert.equal(scheduler2.reclaimSlot('X'), false)
  assert.deepEqual(scheduler2.stats(), { runningNormal: 1, runningWorkers: 0, yieldedNormal: 0, yieldedWorkers: 0 })
  deferred2.get('X')()
  await wait(20)
  assert.ok(zeroStats(scheduler2.stats()), `正常结束后归零（got ${JSON.stringify(scheduler2.stats())}）`)
}

async function testAgentLimitAcrossPools() {
  const tasks = [
    makeTask({ id: 'a1', agentId: 'a', createdAt: 1 }),
    makeTask({ id: 'a2', agentId: 'a', createdAt: 2 }),
    makeTask({ id: 'b', agentId: 'b', createdAt: 3 }),
    makeTask({ id: 'aw', agentId: 'a', parentTaskId: 'leader', createdAt: 4 }),
    makeTask({ id: 'cw', agentId: 'c', parentTaskId: 'leader', createdAt: 5 }),
    makeTask({ id: 'held', agentId: 'd', dispatchHold: true, createdAt: 6 }),
    makeTask({ id: 'parked', agentId: 'd', parked: true, createdAt: 7 })
  ]
  const started = []
  const release = new Map()
  const scheduler = new Scheduler(() => tasks, () => ({ concurrency: 3, workerConcurrency: 2 }), (id) => {
    started.push(id)
    // Deliberately leave the task queued until completion to test the launch race.
    return new Promise((resolve) => release.set(id, () => { tasks.find((t) => t.id === id).status = 'done'; resolve() }))
  }, (id) => id === 'a' ? 1 : undefined)
  scheduler.enqueue()
  scheduler.enqueue()
  assert.deepEqual(started, ['a1', 'b', 'cw'], 'blocked identity does not block either pool or launch twice')
  release.get('a1')()
  await waitFor(() => started.includes('a2'), 'next normal task of the same agent starts after release')
  assert(!started.includes('aw'), 'worker shares the normal task agent limit')
  release.get('a2')()
  await waitFor(() => started.includes('aw'), 'worker starts after same-agent normal tasks')
  for (const id of ['aw', 'b', 'cw']) release.get(id)()
  await waitFor(() => zeroStats(scheduler.stats()), 'cross-pool slots are released')
  assert.equal(new Set(started).size, started.length, 'no task launched twice')
}

async function testAgentYieldReclaim() {
  const tasks = [
    makeTask({ id: 'leader', agentId: 'a', createdAt: 1 }),
    makeTask({ id: 'child', agentId: 'a', parentTaskId: 'leader', createdAt: 2 }),
    makeTask({ id: 'later', agentId: 'a', parentTaskId: 'leader', createdAt: 3 }),
    makeTask({ id: 'other', agentId: 'b', createdAt: 4 })
  ]
  const started = []
  const release = new Map()
  const scheduler = new Scheduler(() => tasks, () => ({ concurrency: 2, workerConcurrency: 2 }), (id) => {
    started.push(id)
    tasks.find((t) => t.id === id).status = 'running'
    return new Promise((resolve) => release.set(id, () => { tasks.find((t) => t.id === id).status = 'done'; resolve() }))
  }, (id) => id === 'a' ? 1 : undefined)
  scheduler.enqueue()
  assert.deepEqual(started, ['leader', 'other'])
  assert(scheduler.yieldSlot('leader'))
  assert(started.includes('child'), 'yield allows a same-agent child to run')
  assert.equal(scheduler.reclaimSlot('leader'), false, 'synchronous reclaim cannot exceed the agent limit')
  let resumed = false
  const reclaim = scheduler.waitForReclaim('leader').then((ok) => { resumed = ok })
  const duplicateReclaim = scheduler.waitForReclaim('leader')
  await wait(10)
  assert.equal(resumed, false)
  release.get('child')()
  await reclaim
  assert.equal(await duplicateReclaim, true, 'concurrent reclaim callers wait for the same slot')
  assert(resumed, 'waiting leader reclaims the released agent slot')
  assert(!started.includes('later'), 'reclaim has priority over new same-agent work')
  release.get('leader')()
  await waitFor(() => started.includes('later'), 'later task starts after leader finishes')
  release.get('later')()
  release.get('other')()
  await waitFor(() => zeroStats(scheduler.stats()), 'reclaimed slots are released')
}

async function testAgentReclaimCancellationAndConfig() {
  const tasks = [makeTask({ id: 'one', agentId: 'a' }), makeTask({ id: 'two', agentId: 'a', parentTaskId: 'one' })]
  let limit = 1
  const release = new Map()
  const scheduler = new Scheduler(() => tasks, () => ({ concurrency: 2, workerConcurrency: 2 }), (id) => {
    tasks.find((t) => t.id === id).status = 'running'
    return new Promise((resolve) => release.set(id, () => { tasks.find((t) => t.id === id).status = 'done'; resolve() }))
  }, () => limit)
  scheduler.enqueue()
  scheduler.yieldSlot('one')
  const abort = new AbortController()
  const cancelled = scheduler.waitForReclaim('one', abort.signal)
  abort.abort()
  assert.equal(await cancelled, false, 'cancelled reclaim wakes without taking a slot')
  const pending = scheduler.waitForReclaim('one')
  limit = 2
  scheduler.enqueue()
  assert.equal(await pending, true, 'updated agent configuration wakes the waiter')
  release.get('one')()
  release.get('two')()
  await waitFor(() => zeroStats(scheduler.stats()), 'config change leaves no slot drift')
}

async function testHandoffWaitsForFinalization() {
  const tasks = [makeTask({ id: 'source', agentId: 'a' })]
  const started = []
  const releases = new Map()
  const scheduler = new Scheduler(() => tasks, () => ({ concurrency: 2 }), (id) => {
    started.push(id)
    tasks.find((t) => t.id === id).status = 'running'
    return new Promise((resolve) => releases.set(id, resolve))
  }, () => 1)
  scheduler.enqueue()
  tasks[0].status = 'done'
  tasks.push(makeTask({ id: 'successor', agentId: 'b', continuesFrom: 'source' }))
  scheduler.enqueue()
  assert.deepEqual(started, ['source'], 'handoff waits for source finalization even after its status becomes done')
  releases.get('source')()
  await waitFor(() => started.includes('successor'), 'handoff starts after source finalization')
  tasks[1].status = 'done'
  releases.get('successor')()
  await waitFor(() => zeroStats(scheduler.stats()), 'handoff slots are released')
}

async function testReplacedRunSlotIdentity() {
  const task = makeTask({ id: 'same', agentId: 'a' })
  const releases = []
  let starts = 0
  const scheduler = new Scheduler(() => [task], () => ({ concurrency: 2 }), () => {
    starts++
    task.status = 'running'
    task.runId = `run-${starts}`
    return new Promise((resolve) => releases.push(resolve))
  }, () => 1)
  scheduler.enqueue()
  task.status = 'queued'
  task.runId = undefined
  scheduler.enqueue()
  assert.equal(starts, 1, 'a replaced run still counts against the agent limit until it exits')
  releases[0]()
  await waitFor(() => starts === 2, 'replacement starts after old slot exits')
  scheduler.enqueue()
  assert.equal(starts, 2, 'replacement is never launched twice')
  task.status = 'done'
  releases[1]()
  await waitFor(() => zeroStats(scheduler.stats()), 'replacement slot is released by identity')
}

async function testExternalAgentSlot() {
  // Recovering a leader's session shouldn't enqueue its historical worker.
  const unrelated = makeTask({ id: 'pending-child', parentTaskId: 'leader', agentId: 'worker' })
  const launches = []
  const recovery = new Scheduler(() => [unrelated], () => ({ concurrency: 2 }), async (id) => {
    launches.push(id)
    unrelated.status = 'done'
  })
  const releaseLeader = await recovery.acquireExternal('leader', 'lead', false)
  assert(releaseLeader)
  assert.deepEqual(launches, [], 'follow-up leaves the delivery snapshot intact')
  releaseLeader()
  assert.deepEqual(launches, [], 'an unrelated queued task waits for enqueue')
  recovery.enqueue()
  assert.deepEqual(launches, ['pending-child'])

  const tasks = [makeTask({ id: 'active', agentId: 'a' }), makeTask({ id: 'next', agentId: 'a' })]
  const releases = new Map()
  const scheduler = new Scheduler(() => tasks, () => ({ concurrency: 2 }), (id) => {
    tasks.find((t) => t.id === id).status = 'running'
    return new Promise((resolve) => releases.set(id, () => { tasks.find((t) => t.id === id).status = 'done'; resolve() }))
  }, () => 1)
  scheduler.enqueue()
  const abort = new AbortController()
  const cancelled = scheduler.acquireExternal('cancelled', 'a', false, abort.signal)
  abort.abort()
  assert.equal(await cancelled, undefined, 'external slot wait can be cancelled')
  let externalStarted = false
  const external = scheduler.acquireExternal('followup', 'a', false).then((release) => { externalStarted = true; return release })
  releases.get('active')()
  const releaseExternal = await external
  assert(externalStarted && releaseExternal)
  assert(!releases.has('next'), 'follow-up shares the limit and receives priority over new work')
  assert.equal(scheduler.stats().runningNormal, 0, 'follow-up does not change global pool accounting')
  assert(scheduler.yieldSlot('followup'))
  assert(releases.has('next'), 'follow-up yields its agent slot to waiting work')
  const reclaim = scheduler.waitForReclaim('followup')
  releases.get('next')()
  assert.equal(await reclaim, true)
  releaseExternal()
  await waitFor(() => zeroStats(scheduler.stats()), 'external slots are released')
}

async function testAsyncWaitRelease() {
  let done = false
  let release
  let returned = false
  const task = makeTask({ id: 'child', status: 'running' })
  const waiting = childWait.waitForChildTasks({
    ids: () => ['child'], get: () => task, isSettled: () => done, active: () => true,
    onWaiting: (live) => live === 0 ? new Promise((resolve) => { release = resolve }) : undefined
  }, { pollMs: 5 }).then((value) => { returned = true; return value })
  done = true
  await waitFor(() => !!release, 'child wait invokes asynchronous release')
  assert.equal(returned, false, 'child wait holds its caller until release completes')
  release()
  assert.equal(await waiting, 'settled')

  let settlePromise, releasePromise
  let promiseReturned = false
  const value = new Promise((resolve) => { settlePromise = resolve })
  const promiseWait = childWait.waitForChildPromise(value, {
    active: () => true,
    onWaiting: (live) => live === 0 ? new Promise((resolve) => { releasePromise = resolve }) : undefined
  }, { pollMs: 5 }).then((result) => { promiseReturned = true; return result })
  settlePromise('done')
  await waitFor(() => !!releasePromise, 'promise wait invokes asynchronous release')
  assert.equal(promiseReturned, false)
  releasePromise()
  assert.equal((await promiseWait).value, 'done')
}

// ---------------------------------------------------------------------------
// 2. TaskRunner 集成测试（假后端）
// ---------------------------------------------------------------------------
let sessionSeq = 0
/** decide(prompt, finish) 返回行为：{ response, delegationText?, delay?, hold?, gateKey?, onSend? } */
function makeFakeBackend(decide) {
  return {
    id: 'fake',
    label: 'Fake',
    supportsResume: false,
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, events, turn }) {
      const sessionId = `sess_fake_${++sessionSeq}`
      let currentTurn = turn
      let stopped = false
      const finish = (reply = {}) => {
        if (stopped) return
        const response = reply.response ?? '完成'
        const text = reply.delegationText ?? response
        events.onEvent({ ts: Date.now(), kind: 'final', text }, currentTurn)
        events.onTurnEnd({
          response,
          ...(reply.delegationText ? { delegationText: reply.delegationText } : {}),
          ok: true
        }, currentTurn)
      }
      const behavior = decide(prompt, finish) ?? { response: '完成' }
      if (!behavior.hold) setTimeout(() => finish(behavior), behavior.delay ?? 10)
      return {
        sessionId,
        turnScoped: true,
        async send(content, nextTurn) {
          currentTurn = nextTurn ?? currentTurn
          const reply = behavior.onSend?.(content) ?? { response: '收尾完成' }
          await wait(reply.delay ?? 10)
          finish(reply)
          await wait(10)
        },
        async stop() { stopped = true; behavior.onStop?.() },
        async close() { stopped = true; behavior.onStop?.() }
      }
    }
  }
}

function makeOpts(initial) {
  const opts = {
    concurrency: initial.concurrency,
    workerConcurrency: initial.workerConcurrency,
    mode: 'yolo',
    notify: false,
    maxRetryAttempts: 0,
    delegateMaxRounds: 6,
    delegateMaxTotalRounds: 8,
    delegateMaxDepth: 3
  }
  return opts
}

async function testRunnerAgentLimit() {
  const store = makeTempStore()
  const opts = makeOpts({ concurrency: 2, workerConcurrency: 2 })
  const releases = new Map()
  const starts = []
  const backend = makeFakeBackend((prompt, finish) => {
    const key = ['limit-a1', 'limit-a2', 'limit-aw', 'limit-b'].find((item) => prompt.includes(item))
    if (!key) return { response: 'done' }
    starts.push(key)
    releases.set(key, () => finish({ response: 'done' }))
    return { hold: true }
  })
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => opts, undefined, { send: () => {}, notify: () => {} })
  runner.attachTeam(() => [{ id: 'a', name: 'A', backend: 'fake', maxConcurrentTasks: 1 }, { id: 'b', name: 'B', backend: 'fake' }])
  const make = (prompt, agentId, extra = {}) => store.create({ title: prompt, prompt, workdir: '', backend: 'fake', agentId, ...extra })
  const a1 = make('limit-a1', 'a')
  const a2 = make('limit-a2', 'a')
  const b = make('limit-b', 'b')
  const aw = make('limit-aw', 'a', { parentTaskId: 'external-leader' })
  runner.enqueue(a1)
  await waitFor(() => releases.has('limit-a1') && releases.has('limit-b'), 'distinct agent starts while same agent waits')
  assert.equal(store.get(a2.id).status, 'queued')
  assert.equal(store.get(aw.id).status, 'queued')
  releases.get('limit-a1')()
  await waitFor(() => releases.has('limit-a2'), 'second normal task starts after first completes')
  assert.equal(store.get(aw.id).status, 'queued')
  releases.get('limit-a2')()
  await waitFor(() => releases.has('limit-aw'), 'worker starts after normal task releases identity')
  releases.get('limit-aw')()
  releases.get('limit-b')()
  await waitFor(() => [a1, a2, b, aw].every((t) => store.get(t.id).status === 'done'), 'all limited tasks complete')
  assert.equal(starts.length, 4)
  await waitFor(() => zeroStats(runner.scheduler.stats()), 'runner releases agent slots')
  await runner.shutdown()
}

async function testFollowUpSharesAgentLimit(mode = 'complete') {
  const store = makeTempStore()
  const opts = makeOpts({ concurrency: 2, workerConcurrency: 2 })
  let releaseOther
  let sent = false
  const backend = {
    id: 'fake', label: 'Fake', supportsResume: true,
    async probe() { return { ok: true, detail: '' } },
    async start({ prompt, events, turn, resumeSessionId }) {
      if (resumeSessionId) sent = true
      let currentTurn = turn
      let stopped = false
      const finish = () => {
        if (stopped) return
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, currentTurn)
        events.onTurnEnd({ response: 'done', ok: true }, currentTurn)
      }
      if (prompt.includes('followup-other')) releaseOther = finish
      else setTimeout(finish, 10)
      return {
        sessionId: `followup-${++sessionSeq}`,
        async send(_content, nextTurn) { sent = true; currentTurn = nextTurn ?? currentTurn; setTimeout(finish, 10) },
        async stop() { stopped = true },
        async close() { stopped = true }
      }
    }
  }
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => opts, undefined, { send: () => {}, notify: () => {} })
  runner.attachTeam(() => [{ id: 'a', name: 'A', backend: 'fake', maxConcurrentTasks: 1 }])
  const first = store.create({ title: 'first', prompt: 'followup-first', workdir: '', backend: 'fake', agentId: 'a' })
  runner.enqueue(first)
  await waitFor(() => store.get(first.id)?.status === 'done' && zeroStats(runner.scheduler.stats()), 'first turn finishes')
  const other = store.create({ title: 'other', prompt: 'followup-other', workdir: '', backend: 'fake', agentId: 'a' })
  runner.enqueue(other)
  await waitFor(() => !!releaseOther, 'other task starts')
  const result = await runner.followUp(first.id, 'followup', { wait: false })
  assert.equal(result.ok, true)
  await wait(100)
  assert.equal(sent, false, 'follow-up waits for the running same-agent task')
  if (mode === 'shutdown') {
    await runner.shutdown()
    assert.equal(sent, false, 'shutdown wakes the waiting follow-up without launching it')
    return
  }
  if (mode === 'cancel') {
    assert.equal((await runner.cancel(first.id)).ok, true)
    await waitFor(() => store.get(first.id)?.status === 'cancelled', 'waiting follow-up cancels')
  } else if (mode === 'replace') {
    store.update(first.id, { status: 'cancelled', runId: 'foreign-run' })
    await waitFor(() => !runner.activeTurns.has(first.id), 'foreign replacement wakes waiting follow-up')
  }
  releaseOther()
  if (mode === 'complete') {
    await waitFor(() => sent, 'follow-up starts after agent slot release')
    await waitFor(() => store.get(first.id)?.status === 'done', 'follow-up completes')
  } else {
    await waitFor(() => store.get(other.id)?.status === 'done', 'other work completes after cancellation')
    await wait(50)
    assert.equal(sent, false, 'cancelled follow-up is never launched')
  }
  await runner.shutdown()
}

async function testRunnerReclaimWait(mode = 'complete') {
  const store = makeTempStore()
  const opts = makeOpts({ concurrency: 2, workerConcurrency: 2 })
  let finishChild, finishOther
  let leaderSent = false
  const backend = makeFakeBackend((prompt, finish) => {
    if (prompt.includes('reclaim-leader')) return {
      delegationText: '<delegate to="Worker">reclaim-child</delegate>',
      onSend: () => { leaderSent = true; return { response: 'done' } }
    }
    if (prompt.includes('reclaim-child')) { finishChild = () => finish({ response: 'done' }); return { hold: true } }
    if (prompt.includes('reclaim-other')) { finishOther = () => finish({ response: 'done' }); return { hold: true } }
    return { response: 'done' }
  })
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => opts, undefined, { send: () => {}, notify: () => {} })
  runner.attachTeam(() => [
    { id: 'a', name: 'Leader', backend: 'fake', maxConcurrentTasks: 1, subordinates: ['b'] },
    { id: 'b', name: 'Worker', backend: 'fake' }
  ])
  const leader = store.create({ title: 'leader', prompt: 'reclaim-leader', workdir: '', backend: 'fake', agentId: 'a' })
  runner.enqueue(leader)
  await waitFor(() => !!finishChild && runner.scheduler.isYielded(leader.id), 'leader is waiting for its child')
  const other = store.create({ title: 'other', prompt: 'reclaim-other', workdir: '', backend: 'fake', agentId: 'a' })
  runner.enqueue(other)
  await waitFor(() => !!finishOther, 'yielded agent slot starts other work')
  finishChild()
  await waitFor(() => store.list().some((t) => t.parentTaskId === leader.id && t.status === 'done'), 'child finishes')
  await wait(700)
  assert.equal(leaderSent, false, 'leader cannot resume while same agent is executing')
  assert(runner.scheduler.isYielded(leader.id))
  if (mode === 'cancel') {
    await runner.cancel(leader.id)
    await waitFor(() => store.get(leader.id).status === 'cancelled', 'cancelled reclaim exits')
    assert.equal(leaderSent, false)
  } else if (mode === 'replace') {
    store.update(leader.id, { status: 'cancelled', runId: 'foreign-run' })
    await waitFor(() => !runner.scheduler.isYielded(leader.id), 'foreign replacement wakes waiting reclaim')
  }
  finishOther()
  if (mode === 'complete') await waitFor(() => store.get(leader.id).status === 'done', 'leader resumes after the slot is released')
  await waitFor(() => zeroStats(runner.scheduler.stats()), 'reclaim or cancellation releases all slots')
  assert.equal(leaderSent, mode === 'complete')
  await runner.shutdown()
}

async function testLeaderSuspendsAndYieldsSlot() {
  const store = makeTempStore()
  const opts = makeOpts({ concurrency: 1, workerConcurrency: 4 })
  const gates = new Map()
  const startedPrompts = []
  const backend = makeFakeBackend((prompt, finish) => {
    startedPrompts.push(prompt)
    if (prompt.includes('根队长-两队员')) {
      return {
        response: '我先派两个队员分头处理',
        delegationText: '<delegate to="Alpha">慢工-alpha</delegate>\n<delegate to="Beta">慢工-beta</delegate>',
        onSend: () => ({ response: '两位队员都完成了，汇总收尾' })
      }
    }
    if (prompt.includes('慢工-alpha')) {
      gates.set('alpha', () => finish({ response: 'alpha 完成' }))
      return { hold: true }
    }
    if (prompt.includes('慢工-beta')) {
      gates.set('beta', () => finish({ response: 'beta 完成' }))
      return { hold: true }
    }
    if (prompt.includes('顶层B快速')) return { response: 'B 完成', delay: 20 }
    return { response: '未知任务完成' }
  })
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => opts, undefined, { send: () => {}, notify: () => {} })
  runner.attachTeam(() => [
    { id: 'L1', name: 'Boss', backend: 'fake', role: '领队', subordinates: ['W1', 'W2'] },
    { id: 'W1', name: 'Alpha', backend: 'fake', role: '工程师' },
    { id: 'W2', name: 'Beta', backend: 'fake', role: '工程师' }
  ])

  const leader = store.create({ title: '队长A', prompt: '根队长-两队员', workdir: '', backend: 'fake', agentId: 'L1' })
  const topB = store.create({ title: '顶层B', prompt: '顶层B快速', workdir: '', backend: 'fake' })
  runner.enqueue(leader)
  runner.enqueue(topB)

  await waitFor(() => store.get(leader.id)?.suspended?.reason === 'delegating' && store.get(leader.id)?.suspended?.waitingCount === 2, '队长 A 进入 delegating 挂起态（waitingCount=2）')
  const suspendedLeader = store.get(leader.id)
  assert.equal(suspendedLeader.status, 'running', '挂起期间队长仍是 running')
  assert.equal(suspendedLeader.suspended.waitingCount, 2)
  assert.equal(typeof suspendedLeader.suspended.since, 'number')
  assert.equal(runner.scheduler.isYielded(leader.id), true, '队长 A 已让出调度槽')

  await waitFor(() => store.get(topB.id)?.status === 'done', '排队顶层任务 B 在队员未完成时启动并完成')
  const children = store.list().filter((task) => task.parentTaskId === leader.id)
  assert.equal(children.length, 2, '已创建 2 个队员子单')
  assert.ok(children.every((child) => child.status === 'running'), '队员仍在运行时 B 已完成')
  assert.ok(gates.has('alpha') && gates.has('beta'), '两名队员均已启动并等待回报')

  // 队员 1 先完成：waitingCount 刷新为 1，since 保留
  const sinceBefore = store.get(leader.id).suspended.since
  gates.get('alpha')()
  await waitFor(() => store.get(leader.id)?.suspended?.waitingCount === 1, '队员 1 完成后 waitingCount 刷新为 1')
  const afterOne = store.get(leader.id)
  assert.equal(afterOne.status, 'running')
  assert.equal(afterOne.suspended.waitingCount, 1)
  assert.equal(afterOne.suspended.since, sinceBefore, '同 reason 刷新 waitingCount 保留原 since')
  assert.equal(afterOne.suspended.reason, 'delegating')

  // 队员 2 完成：队长立即唤醒、清除 suspended、审核收尾 done
  gates.get('beta')()
  await waitFor(() => store.get(leader.id)?.status === 'done', '队员 2 完成后队长 A 收尾 done')
  const done = store.get(leader.id)
  assert.equal(done.suspended, undefined, '队长收尾后 suspended 已清空')
  assert.ok(String(done.result ?? '').includes('汇总收尾'), `队长最终结果应为审核收尾文本（got ${done.result}）`)
  assert.ok(children.every((child) => store.get(child.id)?.status === 'done'), '两名队员均为 done')
  await waitFor(() => zeroStats(runner.scheduler.stats()), '全部结束后调度计数归零')
  await runner.shutdown()
}

// 用户在领队等待期间发来指导：领队收到后必须继续挂起，直到全部子单回灌。
// mode: ok=正常送达；fail=投递回合失败；capped=等待触顶后带着在途派单收尾
async function testMailWhileWaiting(mode) {
  const store = makeTempStore()
  const gates = new Map()
  const sends = []
  const backend = makeFakeBackend((prompt, finish) => {
    if (prompt.includes('根队长-收信')) {
      return {
        response: '派两个队员',
        delegationText: '<delegate to="Alpha">慢工-alpha</delegate>\n<delegate to="Beta">慢工-beta</delegate>',
        onSend: (content) => {
          sends.push(content)
          if (content.includes('【用户运行中指导】')) {
            if (mode === 'fail') throw new Error('mail turn rejected')
            return { response: '已按指导调整，原派单继续' }
          }
          return { response: '两单都已回灌，汇总收尾' }
        }
      }
    }
    for (const key of ['alpha', 'beta']) {
      if (!prompt.includes(`慢工-${key}`)) continue
      gates.set(key, () => finish({ response: `${key} 完成` }))
      return { hold: true }
    }
    return { response: '完成' }
  })
  const opts = makeOpts({ concurrency: 1, workerConcurrency: 4 })
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => opts, undefined, { send: () => {}, notify: () => {} })
  runner.attachTeam(() => [
    { id: 'L1', name: 'Boss', backend: 'fake', role: '领队', subordinates: ['W1', 'W2'] },
    { id: 'W1', name: 'Alpha', backend: 'fake', role: '工程师' },
    { id: 'W2', name: 'Beta', backend: 'fake', role: '工程师' }
  ])
  const previousCap = process.env.AGENTDECK_BG_WAIT_CAP_MS
  if (mode === 'capped') process.env.AGENTDECK_BG_WAIT_CAP_MS = '1500'
  try {
    const leader = store.create({ title: '收信队长', prompt: '根队长-收信', workdir: '', backend: 'fake', agentId: 'L1', issueId: `iss_mail_${mode}`, continuousRelay: true })
    runner.enqueue(leader)
    const notes = () => store.readEvents(leader.id).map((event) => event.text ?? '')
    const checks = () => sends.filter((text) => text.includes('【系统·阶段状态核对】')).length
    await waitFor(() => gates.size === 2 && store.get(leader.id)?.suspended?.waitingCount === 2, '领队挂起等待两单')
    if (mode === 'capped') {
      await waitFor(() => store.get(leader.id)?.status === 'done', '等待触顶后领队收尾')
      assert.equal(checks(), 0, '仍有在途派单时不做阶段核对')
      assert.ok(!store.get(leader.id).relayRechecked, '不消耗仅有的一次阶段核对')
      assert.ok(notes().some((text) => text.includes('仍有 2 个派单未完成')), '时间线说明仍有在途派单')
      for (const gate of gates.values()) gate()
      await waitFor(() => store.list().every((task) => task.status === 'done'), '队员收尾')
      return
    }
    const child = store.list().find((task) => task.parentTaskId === leader.id && task.prompt.includes('慢工-alpha'))
    const live = store.get(leader.id)
    const address = (task) => ({ taskId: task.id, runId: task.runId, requestSpanId: task.requestSpanId ?? null })
    const requirementVersion = live.relayProgress?.requirementVersion ?? 1
    // 旧版留下的上报排在前面，不得叫醒领队
    const old = { ...address(child), id: 'old-1', action: 'finding', content: '旧版上报', requirementVersion, at: 1, receipts: [{ ...address(live), state: 'queued', at: 1 }] }
    assert.ok(store.update(leader.id, { relayMessages: [old] }))
    await wait(900)
    assert.equal(sends.length, 0, '队员上报不再触发领队回合')
    const guide = { ...address(live), id: 'mail-1', action: 'guide', content: '保留旧接口', requirementVersion, at: 2, receipts: [{ ...address(live), state: 'queued', at: 2 }] }
    assert.ok(store.update(leader.id, { relayMessages: [old, guide] }))
    const receipt = () => store.get(leader.id).relayMessages.find((message) => message.id === 'mail-1').receipts[0].state
    const settled = mode === 'ok' ? 'delivered' : 'failed'
    await waitFor(() => receipt() === settled, `指导回执应为 ${settled}`)
    await waitFor(() => store.get(leader.id)?.suspended?.waitingCount === 2, '收到指导后领队重新挂起')
    await wait(700)
    assert.equal(store.get(leader.id).status, 'running', '子单在途时领队不得收尾')
    assert.equal(sends.filter((text) => text.includes('【用户运行中指导】')).length, 1, '指导只投递一次')
    assert.equal(notes().filter((text) => text.includes('已送达你的运行中指导：保留旧接口')).length, 1, '时间线说明这一轮由指导触发')
    assert.equal(checks(), 0, '等待期间不做阶段核对')
    gates.get('alpha')()
    gates.get('beta')()
    await waitFor(() => store.get(leader.id)?.status === 'done', '全部子单回灌后领队收尾')
    assert.ok(sends.some((text) => text.includes('alpha 完成') && text.includes('beta 完成')), '两单结果都回灌给领队')
    const children = store.list().filter((task) => task.parentTaskId === leader.id)
    assert.ok(children.every((task) => task.delegateDeliveredAt), '两单均确认送达')
    // 指导未确认送达时接力保持暂停，不做阶段核对
    assert.equal(checks(), mode === 'ok' ? 1 : 0, '派单全部完成后的阶段核对次数')
  } finally {
    if (previousCap === undefined) delete process.env.AGENTDECK_BG_WAIT_CAP_MS
    else process.env.AGENTDECK_BG_WAIT_CAP_MS = previousCap
    await runner.shutdown()
  }
}

// 回合身份：内容相同的凭证副本也要按登记对象开回合；运行号或归属不符则拒绝
async function testTurnClaimResolution() {
  const store = makeTempStore()
  const gates = []
  const backend = makeFakeBackend((prompt, finish) => {
    if (!prompt.includes('凭证队长')) { gates.push(() => finish({ response: '完成' })); return { hold: true } }
    return { response: '派单', delegationText: '<delegate to="Alpha">慢工</delegate>', onSend: () => ({ response: '收到' }) }
  })
  const opts = makeOpts({ concurrency: 1, workerConcurrency: 1 })
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => opts, undefined, { send: () => {}, notify: () => {} })
  runner.attachTeam(() => [
    { id: 'L1', name: 'Boss', backend: 'fake', role: '领队', subordinates: ['W1'] },
    { id: 'W1', name: 'Alpha', backend: 'fake', role: '工程师' }
  ])
  try {
    const leader = store.create({ title: '凭证', prompt: '凭证队长', workdir: '', backend: 'fake', agentId: 'L1' })
    runner.enqueue(leader)
    await waitFor(() => gates.length === 1 && store.get(leader.id)?.suspended, '领队挂起')
    const current = store.get(leader.id)
    const session = runner.kernel.sessionOf(leader.id)
    const send = (claim) => Promise.race([runner.sendTurn(leader.id, session, '核对', claim), wait(3000).then(() => 'timeout')])
    const copy = { taskId: leader.id, runId: current.runId, owner: { ...current.executionOwner } }
    assert.equal((await send(copy)).response, '收到', '凭证副本的回合必须收到回复')
    assert.equal((await send({ ...copy, runId: 'stale' })).ok, false, '旧运行号被拒绝')
    assert.equal((await send({ ...copy, owner: { ...copy.owner, token: 'other' } })).ok, false, '归属不符被拒绝')
    gates[0]()
    await waitFor(() => store.get(leader.id)?.status === 'done', '领队收尾')
  } finally { await runner.shutdown() }
}

async function testTwoLevelDelegationNoDeadlock() {
  const store = makeTempStore()
  const opts = makeOpts({ concurrency: 1, workerConcurrency: 1 })
  let releaseGrandchild = null
  const backend = makeFakeBackend((prompt, finish) => {
    if (prompt.includes('孙任务')) {
      releaseGrandchild = () => finish({ response: 'Grandchild 完成' })
      return { hold: true }
    }
    if (prompt.includes('子领队任务')) {
      return {
        response: '子领队派出孙队员',
        delegationText: '<delegate to="Gamma">孙任务</delegate>',
        onSend: () => ({ response: '子领队汇总完成' })
      }
    }
    if (prompt.includes('根队长-二层')) {
      return {
        response: '根队长派出子领队',
        delegationText: '<delegate to="MidBoss">子领队任务</delegate>',
        onSend: () => ({ response: '根队汇总完成' })
      }
    }
    return { response: '完成' }
  })
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => opts, undefined, { send: () => {}, notify: () => {} })
  runner.attachTeam(() => [
    { id: 'L1', name: 'RootBoss', backend: 'fake', role: '领队', subordinates: ['L2'] },
    { id: 'L2', name: 'MidBoss', backend: 'fake', role: '领队', subordinates: ['G1'] },
    { id: 'G1', name: 'Gamma', backend: 'fake', role: '工程师' }
  ])
  const rootTask = store.create({ title: '根队长', prompt: '根队长-二层', workdir: '', backend: 'fake', agentId: 'L1' })
  runner.enqueue(rootTask)

  await waitFor(() => {
    const tasks = store.list()
    const child = tasks.find((t) => t.parentTaskId === rootTask.id)
    const grandchild = child ? tasks.find((t) => t.parentTaskId === child.id) : undefined
    return !!child && !!grandchild && child.suspended?.reason === 'delegating'
      && grandchild.status === 'running' && !!releaseGrandchild
  }, '二层委派：子领队（worker 槽）挂起让槽，孙队员顺利启动')

  const tasksAtWait = store.list()
  const childAtWait = tasksAtWait.find((t) => t.parentTaskId === rootTask.id)
  const grandchildAtWait = tasksAtWait.find((t) => t.parentTaskId === childAtWait.id)
  assert.equal(childAtWait.status, 'running', '子领队等待期间仍是 running')
  assert.equal(childAtWait.suspended.waitingCount, 1, '子领队 suspended.waitingCount=1')
  assert.equal(grandchildAtWait.status, 'running', '孙队员已执行')
  assert.equal(runner.scheduler.isYielded(childAtWait.id), true, '子领队已让出 worker 槽')

  releaseGrandchild()
  await waitFor(() => store.get(rootTask.id)?.status === 'done', '二层委派全链路 done（无死锁）')
  assert.equal(store.get(childAtWait.id)?.status, 'done', '子领队 done')
  assert.equal(store.get(grandchildAtWait.id)?.status, 'done', '孙队员 done')
  assert.ok(String(store.get(rootTask.id).result ?? '').includes('根队汇总完成'))
  await waitFor(() => zeroStats(runner.scheduler.stats()), '二层委派结束后调度计数归零')
  await runner.shutdown()
}

async function testSettingsConcurrencyPump() {
  const store = makeTempStore()
  const opts = makeOpts({ concurrency: 1, workerConcurrency: 1 })
  let releaseLong = null
  const startedPrompts = []
  const backend = makeFakeBackend((prompt, finish) => {
    startedPrompts.push(prompt)
    if (prompt.includes('长任务A')) {
      releaseLong = () => finish({ response: 'A 完成' })
      return { hold: true }
    }
    if (prompt.includes('排队任务B')) return { response: 'B 完成', delay: 20 }
    return { response: '完成' }
  })
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => opts, undefined, { send: () => {}, notify: () => {} })
  const taskA = store.create({ title: 'A', prompt: '长任务A', workdir: '', backend: 'fake' })
  const taskB = store.create({ title: 'B', prompt: '排队任务B', workdir: '', backend: 'fake' })
  runner.enqueue(taskA)
  runner.enqueue(taskB)
  await waitFor(() => !!releaseLong && store.get(taskA.id)?.status === 'running' && store.get(taskB.id)?.status === 'queued', 'A 运行中、B 排队')
  assert.ok(!startedPrompts.some((p) => p.includes('排队任务B')), 'B 尚未启动')

  opts.concurrency = 2
  runner.pumpScheduler()
  await waitFor(() => store.get(taskB.id)?.status === 'done', '调大 concurrency + pumpScheduler 后 B 立即拉起并完成')
  assert.equal(store.get(taskA.id)?.status, 'running', 'B 完成时 A 仍在运行')
  assert.ok(startedPrompts.some((p) => p.includes('排队任务B')), 'B 已启动')
  releaseLong()
  await waitFor(() => store.get(taskA.id)?.status === 'done', 'A 随后完成')
  await waitFor(() => zeroStats(runner.scheduler.stats()), '并发调整场景调度计数归零')
  await runner.shutdown()
}

async function testCancelSuspendedLeader() {
  const store = makeTempStore()
  const opts = makeOpts({ concurrency: 1, workerConcurrency: 4 })
  const gates = new Map()
  const backend = makeFakeBackend((prompt, finish) => {
    if (prompt.includes('取消队长-两队员')) {
      return {
        response: '派两个待取消的队员',
        delegationText: '<delegate to="Alpha">取消队员-1</delegate>\n<delegate to="Beta">取消队员-2</delegate>',
        onSend: () => ({ response: '不应走到这里' })
      }
    }
    if (prompt.includes('取消队员-1')) {
      gates.set('c1', () => finish({ response: 'c1 完成' }))
      return { hold: true }
    }
    if (prompt.includes('取消队员-2')) {
      gates.set('c2', () => finish({ response: 'c2 完成' }))
      return { hold: true }
    }
    if (prompt.includes('取消后任务C')) return { response: 'C 完成', delay: 15 }
    if (prompt.includes('取消后任务D')) return { response: 'D 完成', delay: 15 }
    return { response: '完成' }
  })
  const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => opts, undefined, { send: () => {}, notify: () => {} })
  runner.attachTeam(() => [
    { id: 'L1', name: 'Boss', backend: 'fake', role: '领队', subordinates: ['W1', 'W2'] },
    { id: 'W1', name: 'Alpha', backend: 'fake', role: '工程师' },
    { id: 'W2', name: 'Beta', backend: 'fake', role: '工程师' }
  ])
  const leader = store.create({ title: '取消队长', prompt: '取消队长-两队员', workdir: '', backend: 'fake', agentId: 'L1' })
  runner.enqueue(leader)
  await waitFor(() => store.get(leader.id)?.suspended?.reason === 'delegating' && store.get(leader.id)?.suspended?.waitingCount === 2, '取消测试：队长进入挂起态')
  assert.equal(runner.scheduler.isYielded(leader.id), true)

  const taskC = store.create({ title: 'C', prompt: '取消后任务C', workdir: '', backend: 'fake' })
  runner.enqueue(taskC)
  await waitFor(() => store.get(taskC.id)?.status === 'done', '让槽期间排队任务 C 正常执行')
  assert.equal(store.get(leader.id)?.status, 'running', 'C 完成时队长仍挂起运行')

  const cancelled = await runner.cancel(leader.id)
  assert.equal(cancelled.ok, true, '取消挂起中的队长成功')
  assert.equal(store.get(leader.id)?.status, 'cancelled')
  assert.equal(store.get(leader.id)?.suspended, undefined, '取消后 suspended 被清空')
  await waitFor(() => store.list().filter((t) => t.parentTaskId === leader.id).every((child) => store.get(child.id)?.status === 'cancelled'), '队长子单被级联取消')

  const taskD = store.create({ title: 'D', prompt: '取消后任务D', workdir: '', backend: 'fake' })
  runner.enqueue(taskD)
  await waitFor(() => store.get(taskD.id)?.status === 'done', '取消后后续排队任务 D 正常执行')
  await waitFor(() => zeroStats(runner.scheduler.stats()), '取消挂起队长后调度槽不泄漏')
  await runner.shutdown()
}

// ---------------------------------------------------------------------------
// 3. 设置边界：parseSettingsPatch / loadSettings
// ---------------------------------------------------------------------------
function testSettingsBoundaries() {
  for (const key of ['concurrency', 'workerConcurrency']) {
    assert.equal(validation.parseSettingsPatch({ [key]: 1 })[key], 1, `${key}=1 合法`)
    assert.equal(validation.parseSettingsPatch({ [key]: 32 })[key], 32, `${key}=32 合法`)
    for (const bad of [0, 33, 1.5, '4', null]) {
      assert.throws(() => validation.parseSettingsPatch({ [key]: bad }), `${key}=${JSON.stringify(bad)} 应被拒绝`)
    }
    try {
      validation.parseSettingsPatch({ [key]: 0 })
    } catch (error) {
      assert.ok(String(error.message).includes(`${key} 必须是 1-32 的整数`), `错误文案保持 ${key} 必须是 1-32 的整数`)
    }
  }

  const dir = fs.mkdtempSync(path.join(tmp, 'settings-'))
  globalThis.__settingsDir = dir
  const write = (value) => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(value))
  write({ concurrency: 32, workerConcurrency: 32 })
  let loaded = settingsModule.loadSettings()
  assert.equal(loaded.concurrency, 32)
  assert.equal(loaded.workerConcurrency, 32)
  write({ concurrency: 1, workerConcurrency: 1 })
  loaded = settingsModule.loadSettings()
  assert.equal(loaded.concurrency, 1)
  assert.equal(loaded.workerConcurrency, 1)
  write({ concurrency: 0, workerConcurrency: 33 })
  loaded = settingsModule.loadSettings()
  assert.equal(loaded.concurrency, 1, 'concurrency=0 回退默认 1')
  assert.equal(loaded.workerConcurrency, 3, 'workerConcurrency=33 回退默认 3')
  write({ concurrency: 33, workerConcurrency: 0 })
  loaded = settingsModule.loadSettings()
  assert.equal(loaded.concurrency, 1, 'concurrency=33 回退默认 1')
  assert.equal(loaded.workerConcurrency, 3, 'workerConcurrency=0 回退默认 3')
  write({ concurrency: 1.5, workerConcurrency: '2' })
  loaded = settingsModule.loadSettings()
  assert.equal(loaded.concurrency, 1, '非整数 concurrency 回退默认')
  assert.equal(loaded.workerConcurrency, 3, '非数字 workerConcurrency 回退默认')
  fs.rmSync(path.join(dir, 'settings.json'))
  loaded = settingsModule.loadSettings()
  assert.equal(loaded.concurrency, 1)
  assert.equal(loaded.workerConcurrency, 3)
}

function testAgentLimitPersistence() {
  globalThis.__settingsDir = fs.mkdtempSync(path.join(tmp, 'agents-'))
  const agent = { id: 'persist', name: 'Persist', backend: 'codex', color: '#fff', maxConcurrentTasks: 1 }
  agentsModule.saveAgents([agent])
  assert.equal(agentsModule.loadAgents().find((item) => item.id === agent.id).maxConcurrentTasks, 1)
  assert.equal(agentsModule.normalizeAgent({ ...agent, maxConcurrentTasks: 1.5 }).maxConcurrentTasks, undefined)
  assert.equal(agentsModule.normalizeAgent({ ...agent, maxConcurrentTasks: 33 }).maxConcurrentTasks, undefined)
  const exported = bundleModule.serializeAgentBundle([{ ...agent, apiKey: 'credential-should-not-export' }], [], [], 'test')
  assert(!exported.includes('credential-should-not-export'))
  const parsed = bundleModule.parseAgentBundle(exported)
  assert(parsed.ok)
  assert.equal(parsed.bundle.agents[0].maxConcurrentTasks, 1)
  const merged = bundleModule.mergeAgentBundle(parsed.bundle, { agents: [], groups: [], presets: [] })
  assert(merged.ok)
  assert.equal(merged.merge.agents[0].maxConcurrentTasks, 1)
  agentsModule.saveAgents([{ ...agent, maxConcurrentTasks: undefined }])
  assert.equal(agentsModule.loadAgents().find((item) => item.id === agent.id).maxConcurrentTasks, undefined)
}

const cases = [
  ['Scheduler 高并发 32 无 4 上限', testSchedulerHighConcurrency],
  ['Scheduler yield/reclaim 让槽与软上限', testSchedulerYieldReclaim],
  ['Scheduler 挂起期退出不漂移 + 幂等', testSchedulerYieldedExitNoDrift],
  ['Agent 上限跨普通与队员池、不阻塞其他 Agent', testAgentLimitAcrossPools],
  ['Agent 让槽后恢复优先且不超限', testAgentYieldReclaim],
  ['Agent 恢复等待取消与配置更新', testAgentReclaimCancellationAndConfig],
  ['接力等待前序任务完成最终收尾', testHandoffWaitsForFinalization],
  ['换代按运行身份计数且不重复启动', testReplacedRunSlotIdentity],
  ['追问与派单共享 Agent 槽位', testExternalAgentSlot],
  ['子任务等待会等待异步恢复回调', testAsyncWaitRelease],
  ['TaskRunner 按实时 Agent 配置串行', testRunnerAgentLimit],
  ['TaskRunner 追问等待同 Agent 派单', () => testFollowUpSharesAgentLimit('complete')],
  ['TaskRunner 取消等待名额的追问', () => testFollowUpSharesAgentLimit('cancel')],
  ['TaskRunner 追问等待期间跨实例换代', () => testFollowUpSharesAgentLimit('replace')],
  ['TaskRunner 关闭时唤醒等待名额的追问', () => testFollowUpSharesAgentLimit('shutdown')],
  ['TaskRunner 恢复等待同 Agent 名额', () => testRunnerReclaimWait('complete')],
  ['TaskRunner 取消等待恢复的任务', () => testRunnerReclaimWait('cancel')],
  ['TaskRunner 恢复等待期间跨实例换代', () => testRunnerReclaimWait('replace')],
  ['TaskRunner 队长挂起/让槽/刷新/唤醒', testLeaderSuspendsAndYieldsSlot],
  ['等待期间收到用户指导：送达后继续等待并回灌', () => testMailWhileWaiting('ok')],
  ['等待期间指导投递失败：继续等待并回灌', () => testMailWhileWaiting('fail')],
  ['等待触顶带在途派单收尾：不做阶段核对', () => testMailWhileWaiting('capped')],
  ['回合凭证按登记身份解析', testTurnClaimResolution],
  ['TaskRunner 二层委派防死锁', testTwoLevelDelegationNoDeadlock],
  ['TaskRunner 并发调大即时唤醒', testSettingsConcurrencyPump],
  ['TaskRunner 取消挂起队长不泄漏槽位', testCancelSuspendedLeader],
  ['parseSettingsPatch/loadSettings 1–32 边界', testSettingsBoundaries]
  ,['Agent 上限保存、清除与配置包', testAgentLimitPersistence]
]

let failed = 0
for (const [name, fn] of cases) {
  try {
    await fn()
    console.log('  ✓', name)
  } catch (error) {
    failed++
    console.error('  ❌', name)
    console.error(error)
  }
}
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
if (failed) {
  console.error(`\n❌ CONCURRENCY SUSPEND SMOKE FAILED (${failed} case(s))`)
  process.exit(1)
}
console.log('\n✅ CONCURRENCY SUSPEND SMOKE PASSED')
