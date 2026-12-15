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
  build({ entryPoints: [path.join(root, 'src/main/settings.ts')], outfile: out('settings'), bundle: true, platform: 'node', format: 'cjs', target: 'node18', plugins: [electronStubPlugin] })
])

const { Scheduler } = await import(pathToFileURL(out('scheduler')).href)
const { TaskRunner } = await import(pathToFileURL(out('runner')).href)
const { TaskStore } = await import(pathToFileURL(out('store')).href)
const validation = await import(pathToFileURL(out('validation')).href)
const settingsModule = await import(pathToFileURL(out('settings')).href)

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

const cases = [
  ['Scheduler 高并发 32 无 4 上限', testSchedulerHighConcurrency],
  ['Scheduler yield/reclaim 让槽与软上限', testSchedulerYieldReclaim],
  ['Scheduler 挂起期退出不漂移 + 幂等', testSchedulerYieldedExitNoDrift],
  ['TaskRunner 队长挂起/让槽/刷新/唤醒', testLeaderSuspendsAndYieldsSlot],
  ['TaskRunner 二层委派防死锁', testTwoLevelDelegationNoDeadlock],
  ['TaskRunner 并发调大即时唤醒', testSettingsConcurrencyPump],
  ['TaskRunner 取消挂起队长不泄漏槽位', testCancelSuspendedLeader],
  ['parseSettingsPatch/loadSettings 1–32 边界', testSettingsBoundaries]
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
