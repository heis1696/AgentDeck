import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const root = path.resolve(import.meta.dirname, '..')
const out = path.join(root, 'out')
fs.mkdirSync(out, { recursive: true })
const scratch = fs.mkdtempSync(path.join(out, 'smoke-context-history-'))
const bundle = path.join(scratch, 'test.cjs')

try {
  await build({
    stdin: {
      contents: `export { createTurnEvents } from './src/main/execution/turn-events'
        export { contextUsageUpdate } from './src/main/execution/context-history'
        export { ExecutionKernel } from './src/main/execution/execution-kernel'
        export { SessionTurnRouter } from './src/main/execution/session-turn-router'
        export { TurnLifecycle } from './src/main/turn-lifecycle'
        export { TaskStore, migrateTaskRecord } from './src/main/store'
        export { requeueForFreshRun } from './src/main/task-lifecycle'
        export { ContextHistory } from './src/renderer/src/components/task/ContextHistory'`,
      resolveDir: root
    },
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['electron', 'react', 'react/jsx-runtime']
  })
  const { createTurnEvents, SessionTurnRouter, ExecutionKernel, TurnLifecycle, TaskStore, migrateTaskRecord, requeueForFreshRun, ContextHistory } = createRequire(import.meta.url)(bundle)
  const store = new TaskStore(path.join(scratch, 'data'))
  const { contextUsageUpdate } = createRequire(import.meta.url)(bundle)
  for (const backend of ['claude', 'workbuddy']) {
    const measured = contextUsageUpdate({ backend }, 'r1', 'turn1', { model: 'glm-5.4', usedTokens: 828000 })
    const corrected = contextUsageUpdate({ backend, ...measured }, 'r1', 'turn1', {
      model: 'glm-5.4[1m]', maxTokens: 1000000, maxTokensSource: 'provider'
    })
    assert.equal(corrected.contextUsage.usedTokens, 828000)
    assert.equal(corrected.contextUsage.model, 'glm-5.4[1m]')
    assert.equal(corrected.contextHistory.samples[0].maxTokens, 1000000)
    const switched = contextUsageUpdate({ backend, ...measured }, 'r2', 'turn2', { model: 'glm-5.4[1m]', maxTokens: 1000000 })
    assert.equal(switched.contextUsage.pendingMeasurement, true, 'a different turn must not borrow a previous step')
  }
  const legacyTask = store.create({ title: 'context smoke', prompt: 'test', workdir: scratch, backend: 'pi' })
  const taskId = legacyTask.id
  const task = () => store.get(taskId)
  const history = () => task().contextHistory
  const owner = { pid: process.pid, instance: 'context-smoke', token: 'fixture-owner' }
  let claim = { taskId, runId: 'run-first-fixture', owner }
  store.update(taskId, { runId: claim.runId, status: 'running', executionOwner: owner, usage: { totalTokens: 99_999, costUsd: 1 } })
  const router = new SessionTurnRouter()
  router.legacy = false
  const channel = new ExecutionKernel({}).sessionChannel(router)
  const life = new TurnLifecycle({ taskId, initialStatus: 'running' })
  const noop = () => {}
  let pushes = 0
  const makeEvents = createTurnEvents({
    taskOf: id => store.get(id), updateIf: (...args) => store.updateIf(...args),
    lifecycle: () => life, claimOf: () => claim,
    isCurrentRun: candidate => task().runId === candidate?.runId,
    stagePendingEvents: (...args) => store.stagePendingEvents(...args),
    appendEvents: (...args) => store.appendEvents(...args),
    clearPendingEvents: (...args) => store.clearPendingEvents(...args),
    touchWatchdog: noop, sniffDelegates: noop, observeToolCall: noop, pushEvent: noop,
    pushTask: () => { pushes++ }, askPermission: async () => ({ decision: 'deny' }),
    isCancelling: () => false, isShuttingDown: () => false,
    register: noop, revoke: batcher => batcher.dispose(), forget: noop
  })
  function openTurn() {
    const seq = router.nextSeq()
    const stamp = { id: `turn-fixture-${seq}`, seq, taskId, runId: claim.runId }
    const token = life.begin()
    const revokers = []
    const events = makeEvents({ taskId, router, claim, token, stamp, onRevokeRegister: revoke => revokers.push(revoke) })
    router.openTurn({
      taskId, seq, stamp, generation: token.generation, claim, token, events,
      onRevoked: () => { for (const revoke of revokers) revoke() }
    })
    return { stamp, events, report: patch => channel.onContextUsage(patch, stamp) }
  }

  console.log('[context history] sample validation, dedupe, turn ownership and retention')
  const first = openTurn()
  first.report({ model: 'fixture-model', compactions: 1 })
  assert.equal(history(), undefined, 'metadata and cumulative task usage do not create a sample')
  first.report({ usedTokens: 42 })
  assert.deepEqual(history(), { runId: claim.runId, samples: [{ turnId: first.stamp.id, usedTokens: 42 }] })
  const unknownWindowTask = task()
  first.report({ maxTokens: 1000, maxTokensSource: 'provider' })
  assert.deepEqual(history().samples, [{ turnId: first.stamp.id, usedTokens: 42, maxTokens: 1000 }], 'late window corrects this sample')
  first.report({ usedTokens: 66, maxTokens: 100 })
  const beforeDuplicate = pushes
  first.report({ usedTokens: 66, maxTokens: 100, updatedAt: 123 })
  assert.equal(pushes, beforeDuplicate, 'same turn and reading produce no additional task push')
  assert.deepEqual(history().samples, [{ turnId: first.stamp.id, usedTokens: 66, maxTokens: 100 }])
  const warnTask = task()

  router.abandonTurn(first.stamp.id)
  first.report({ usedTokens: 7 })
  first.events.onContextUsage({ usedTokens: 8 })
  assert.deepEqual(history(), warnTask.contextHistory, 'late callbacks cannot write after revoke')
  const second = openTurn()
  second.report({ usedTokens: 88, aggregateFallback: true })
  assert.equal(task().contextUsage.usedTokens, 88, 'legacy gauge can still use the result fallback')
  assert.deepEqual(history(), warnTask.contextHistory, 'a result total is not a sampled request')
  second.report({ usedTokens: 66, aggregateFallback: true })
  second.report({ maxTokens: 100, compactEvent: true })
  for (const usedTokens of [-1, NaN, Infinity, '66', null]) second.report({ usedTokens })
  assert.deepEqual(history(), warnTask.contextHistory, 'invalid and sparse patches never inherit a sample from the preceding turn')
  const beforeSameReading = pushes
  second.report({ usedTokens: 66, maxTokens: 100 })
  assert.equal(pushes, beforeSameReading + 1)
  assert.deepEqual(history().samples.map(sample => sample.turnId), [first.stamp.id, second.stamp.id])
  const display = openTurn()
  display.report({ usedTokens: 90, maxTokens: 100 })
  const trendTask = task()
  const turns = []
  for (let index = 0; index < 28; index++) {
    const turn = openTurn()
    turn.report({ usedTokens: index })
    turns.push(turn.stamp.id)
  }
  assert.deepEqual(history().samples.map(sample => sample.turnId), turns.slice(-24))

  console.log('[context history] condition guard, run isolation and fresh requeue')
  const oldTurn = openTurn()
  const cappedHistory = history()
  const newRunId = 'run-second-fixture'
  store.update(taskId, { runId: newRunId })
  const beforeOldRun = pushes
  oldTurn.report({ usedTokens: 200 })
  assert.equal(pushes, beforeOldRun, 'store run condition rejects a stale callback while its in-memory claim still appears current')
  assert.deepEqual(history(), cappedHistory)
  const waitingForSample = task()
  claim = { taskId, runId: newRunId, owner }
  const newTurn = openTurn()
  newTurn.report({ usedTokens: 0, maxTokens: 100 })
  assert.deepEqual(history(), { runId: newRunId, samples: [{ turnId: newTurn.stamp.id, usedTokens: 0, maxTokens: 100 }] })
  life.invalidate()
  newTurn.report({ usedTokens: 200 })
  assert.equal(history().samples[0].usedTokens, 0, 'generation invalidation also blocks late callbacks')
  store.update(taskId, { status: 'done' })
  console.log('[context history] preserve snapshot and samples across a second writer and reload')
  const saved = task()
  const other = new TaskStore(path.join(scratch, 'data'), { recoverRunning: false })
  assert.deepEqual(other.get(taskId).contextUsage, saved.contextUsage)
  assert.deepEqual(other.get(taskId).contextHistory, saved.contextHistory)
  other.update(taskId, { title: 'unrelated change' })
  store.reload()
  assert.equal(task().title, 'unrelated change')
  assert.deepEqual(task().contextUsage, saved.contextUsage)
  assert.deepEqual(history(), saved.contextHistory)
  const damaged = migrateTaskRecord({
    ...saved, contextUsage: { ...saved.contextUsage, breakdown: [null] },
    contextHistory: { runId: newRunId, samples: [null] }
  })
  assert.equal(damaged.contextHistory, undefined)
  assert.equal(damaged.contextUsage?.breakdown, undefined)
  const reset = await requeueForFreshRun({ store, runner: { closeSession: async (id, expected) => {
    assert.equal(id, taskId)
    assert.equal(expected.runId, newRunId)
    assert.equal(task().contextHistory, undefined)
  } } }, taskId, 'start')
  assert.equal(reset.ok, true)
  assert.equal(task().contextHistory, undefined)
  assert.equal(task().contextUsage, undefined)
  assert.equal(task().runId, undefined)

  console.log('[fresh requeue] old questions clear on start and park only after admission')
  for (const mode of ['start', 'park']) {
    const pendingQuestion = {
      questionId: `question-${mode}`, status: 'pending', createdAt: Date.now(),
      questions: [{ question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] }]
    }
    const previous = store.create({ title: `requeue ${mode}`, prompt: 'test', workdir: scratch, backend: 'pi' })
    store.update(previous.id, { status: 'done', pendingQuestion, deliveryTransferToTaskId: 'transfer-target' })
    const runner = { closeSession: async () => assert.fail('rejected requeue must not close a session') }
    const held = await requeueForFreshRun({ store, runner }, previous.id, mode)
    assert.equal(held.ok, false, 'transferred execution cannot be requeued')
    assert.deepEqual(store.get(previous.id).pendingQuestion, pendingQuestion)

    store.update(previous.id, { deliveryTransferToTaskId: undefined, runId: 'previous-run' })
    const racingStore = {
      get: id => store.get(id),
      updateIf: (id, expected, patch) => {
        store.update(id, { runId: 'replacement-run' })
        return store.updateIf(id, expected, patch)
      }
    }
    const stale = await requeueForFreshRun({ store: racingStore, runner }, previous.id, mode)
    assert.equal(stale.ok, false, 'a replaced run must reject the conditional update')
    assert.deepEqual(store.get(previous.id).pendingQuestion, pendingQuestion)

    runner.closeSession = async id => {
      const queued = store.get(id)
      assert.equal(queued.status, 'queued')
      assert.equal(queued.pendingQuestion, undefined, `${mode} must clear the question before closing the old session`)
    }
    const fresh = await requeueForFreshRun({ store, runner }, previous.id, mode)
    assert.equal(fresh.ok, true, fresh.error)
    assert.equal(fresh.task.parked, mode === 'park' ? true : undefined)
    assert.equal(fresh.task.pendingQuestion, undefined)
  }

  console.log('[context history] rendered chart, accessible disclosure, unknown limits and task switch')
  const render = value => renderToStaticMarkup(createElement(ContextHistory, { task: value }))
  assert.equal(render(waitingForSample), '')
  assert.equal(render(legacyTask), '')
  assert.equal(render(task()), '')
  const unknown = render(unknownWindowTask)
  assert.match(unknown, /is-unknown/)
  assert.match(unknown, /42 tokens，窗口上限未知/)
  assert.doesNotMatch(unknown, /%/)
  const markup = render(trendTask)
  assert.doesNotMatch(markup, /(?:run|turn)-[a-z-]*fixture/)
  const dom = new JSDOM(markup)
  try {
    const { document } = dom.window
    assert.ok(document.querySelector('section[aria-label="逐轮上下文"]'))
    assert.match(document.body.textContent, /最近 3 个采样回合/)
    assert.match(document.body.textContent, /最近采样 90%/)
    assert.equal(document.querySelectorAll('[aria-hidden="true"] .ctx-history-bar.is-warn').length, 2)
    assert.equal(document.querySelectorAll('[aria-hidden="true"] .ctx-history-bar.is-critical').length, 1)
    const disclosure = document.querySelector('details')
    assert.match(disclosure.querySelector('summary').textContent, /每轮最近一次上报/)
    assert.deepEqual([...disclosure.querySelectorAll('li')].map(li => li.textContent), ['66 tokens · 66%', '66 tokens · 66%', '90 tokens · 90%'])
  } finally {
    dom.window.close()
  }
  console.log('[context history] OK')
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}

process.exit(0)
