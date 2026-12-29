import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const temp = await mkdtemp(path.join(tmpdir(), 'agentdeck-attention-'))
const realNow = Date.now
let broker
let queue

function fakeClock() {
  let time = 1_000_000
  const timers = new Map()
  return {
    now: () => time,
    schedule(callback, delay) {
      const timer = { at: time + delay, callback }
      timers.set(timer, timer.at)
      return () => timers.delete(timer)
    },
    advance(ms) {
      const end = time + ms
      for (;;) {
        const next = [...timers.keys()].sort((a, b) => a.at - b.at)[0]
        if (!next || next.at > end) break
        time = next.at
        timers.delete(next)
        next.callback()
      }
      time = end
    },
    timerCount: () => timers.size
  }
}

const task = (id, fields = {}) => ({ id, title: `Task ${id}`, status: 'queued', createdAt: 1, ...fields })
const deny = { optionId: 'no', name: 'Deny', response: { decision: 'deny' } }
const allow = { optionId: 'yes', name: 'Allow', response: { decision: 'allow' } }
const answer = {
  optionId: 'answer', name: 'Answer', response: { decision: 'answer' },
  capability: { decision: 'answer', questions: [{ id: 'q', prompt: 'Continue?', choices: ['yes'] }] }
}
const plan = {
  optionId: 'plan', name: 'Plan', response: { decision: 'approve_plan' },
  capability: { decision: 'approve_plan', digest: 'digest', version: 'v1', summary: 'Fake plan' }
}
const ask = (options, extra = {}) => ({ requestId: 7, toolName: 'Fake tool', reason: 'Fixture', riskLevel: 'low', options, ...extra })
const reply = ({ brokerId, requestToken }, decision = { decision: 'allow', optionId: 'yes' }) => ({ brokerId, requestToken, decision })

try {
  const root = path.resolve(import.meta.dirname, '..')
  await build({
    absWorkingDir: root, entryPoints: { broker: 'src/main/permission-broker.ts', queue: 'src/main/attention/queue.ts' },
    outdir: temp, outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node', format: 'cjs'
  })
  const { PermissionBroker } = await import(pathToFileURL(path.join(temp, 'broker.cjs')).href)
  const { AttentionQueue } = await import(pathToFileURL(path.join(temp, 'queue.cjs')).href)
  const clock = fakeClock()
  Date.now = clock.now
  const versions = new Map()
  const changes = []
  const settlements = []
  broker = new PermissionBroker((taskId, card) => {
    if (card.resolution) settlements.push(card.resolution)
    queue?.permissionsChanged()
  }, 60_000, id => versions.get(id) ?? 'v1')

  const providerPlan = broker.ask('plan', ask([plan, deny]))
  const providerQuestion = broker.ask('provider', ask([answer, deny]))
  const connection = new AbortController()
  const gate = broker.ask('gate', ask([allow, deny], { connectionId: 'fake', connectionSignal: connection.signal, input: { nested: ['safe'] } }))
  const other = broker.ask('other', ask([allow, deny]))
  const scopeSignal = new AbortController()
  const scoped = broker.ask('turn', ask([allow, deny]), 'v1', { runId: 'r', turnId: 't', source: 'provider', signal: scopeSignal.signal })

  const exposed = broker.pendingAll()
  const gateCard = exposed.find(entry => entry.taskId === 'gate').request
  const otherCard = exposed.find(entry => entry.taskId === 'other').request
  assert.notEqual(gateCard.brokerId, otherCard.brokerId)
  for (const field of ['requestId', 'connectionId', 'connectionSignal', 'workVersion', 'original']) assert.equal(field in gateCard, false)
  gateCard.input.nested.push('mutated')
  gateCard.options[0].response.decision = 'deny'
  assert.deepEqual(broker.pendingAll().find(entry => entry.taskId === 'gate').request.input, { nested: ['safe'] })
  assert.equal(broker.pendingAll().find(entry => entry.taskId === 'gate').request.options[0].response.decision, 'allow')

  queue = new AttentionQueue({ pendingAll: () => broker.pendingAll(), onChange: state => changes.push(state), ...clock })
  assert.equal(queue.snapshot().pending.length, 5)
  queue.remove('plan')
  assert.equal(queue.snapshot().pending.some(item => item.taskId === 'plan'), false)
  const question = { questionId: 'same', status: 'pending', createdAt: clock.now() - 1, questions: [{ question: 'Pick', options: [{ label: 'A' }] }] }
  const asyncTask = task('async', { status: 'running', pendingQuestion: question })
  const secondAsync = task('async:2', { status: 'done', pendingQuestion: question })
  const failed = task('failed', { status: 'failed', runId: 'failed-1', endedAt: 100 })
  queue.reset([
    task('plan'), task('provider'), task('gate'), task('other'), task('turn'), asyncTask, secondAsync, failed,
    task('container', { status: 'running', meetingTaskRole: 'container' })
  ])
  const initial = queue.snapshot()
  assert.equal(initial.running, 1)
  assert.deepEqual(initial.pending.map(item => item.kind), ['permission', 'permission', 'permission', 'question', 'question', 'provider-question', 'plan'])
  assert.deepEqual(initial.pending.slice(0, 3).map(item => item.taskId), ['gate', 'other', 'turn'])
  const asyncItems = initial.pending.filter(item => item.kind === 'question')
  assert.notEqual(asyncItems[0].key, asyncItems[1].key)
  assert.equal(asyncItems[0].disabled, true)
  assert.equal(asyncItems[1].disabled, false)
  assert.equal('request' in asyncItems[0], false)
  asyncItems[0].question.questions[0].options[0].label = 'mutated'
  changes.at(-1).pending.length = 0
  assert.equal(queue.snapshot().pending.find(item => item.kind === 'question').question.questions[0].options[0].label, 'A')

  const unchanged = changes.length
  queue.update({ ...asyncTask, result: 'Unrelated task push' })
  queue.permissionsChanged()
  assert.equal(changes.length, unchanged)
  const failureKey = initial.failures[0].key
  queue.update(task('failed', { status: 'running', runId: 'failed-2' }))
  queue.update({ ...asyncTask, status: 'done' })
  assert.equal(queue.snapshot().pending.find(item => item.taskId === 'async').disabled, false)
  queue.update({ ...asyncTask, status: 'done', pendingQuestion: { ...question, status: 'answered' } })
  assert.equal(queue.snapshot().pending.some(item => item.taskId === 'async'), false)
  clock.advance(1_999)
  assert.equal(queue.snapshot().featuredKey, undefined)
  clock.advance(1)
  assert.equal(queue.snapshot().featuredKey, initial.pending[0].key)
  assert.equal(queue.snapshot().failures[0].key, failureKey)

  connection.abort()
  // Snapshot is current before the broker's cancellation notification microtask.
  assert.equal(queue.snapshot().pending.some(item => item.taskId === 'gate'), false)
  assert.equal(queue.snapshot().featuredKey, undefined)
  assert.equal((await gate).decision, 'deny')
  assert.equal(broker.resolve(reply(gateCard)).ok, false)
  const mainWindow = queue.snapshot().pending.find(item => item.taskId === 'other').request
  const hudWindow = queue.snapshot().pending.find(item => item.taskId === 'other').request
  assert.equal(broker.resolve(reply(mainWindow)).ok, true)
  assert.equal(broker.resolve(reply(hudWindow)).ok, false)
  assert.equal((await other).decision, 'allow')
  const replacement = broker.ask('other', ask([allow, deny]))
  const newCard = queue.snapshot().pending.find(item => item.taskId === 'other').request
  assert.equal(broker.resolve(reply({ ...newCard, requestToken: otherCard.requestToken })).ok, false)
  versions.set('other', 'v2')
  assert.equal(queue.snapshot().pending.some(item => item.taskId === 'other'), false)
  assert.equal((await replacement).decision, 'deny')
  scopeSignal.abort()
  await scoped
  assert.equal(queue.snapshot().pending.some(item => item.taskId === 'turn'), false)

  const nextFailure = { ...failed, runId: 'failed-2', startedAt: 200, endedAt: 300 }
  queue.update(nextFailure)
  const nextKey = queue.snapshot().failures[0].key
  assert.notEqual(nextKey, failureKey)
  queue.markSeen(failureKey)
  assert.equal(queue.snapshot().failures[0].key, nextKey)
  queue.markSeen(nextKey)
  queue.update({ ...nextFailure, title: 'Renamed', result: 'Changed' })
  queue.update({ ...nextFailure, status: 'done' })
  queue.update(nextFailure)
  assert.deepEqual(queue.snapshot().failures, [])
  queue.update({ ...nextFailure, attempt: 1, endedAt: 400 })
  assert.equal(queue.snapshot().failures.length, 1)
  queue.remove('failed')
  queue.remove('provider')
  queue.remove('async:2')
  assert.deepEqual(queue.snapshot().failures, [])
  assert.deepEqual(queue.snapshot().pending.map(item => item.kind), ['plan'])
  assert.equal(broker.pendingAll().some(entry => entry.taskId === 'provider'), true)

  clock.advance(58_000)
  assert.deepEqual(queue.snapshot().pending, [])
  assert.equal(queue.snapshot().featuredKey, undefined)
  assert.deepEqual(await Promise.all([providerPlan, providerQuestion]), [{ decision: 'deny' }, { decision: 'deny' }])
  assert.equal(settlements.filter(result => result === 'expired').length, 2)
  queue.dispose()
  assert.equal(clock.timerCount(), 0)

  // Exercise the two independent thresholds and the four-switch guard with deterministic time.
  const directorTime = fakeClock()
  const item = (id, rank) => ({
    taskId: id, request: { brokerId: id, requestToken: 'fixture', requestedAt: directorTime.now(), expiresAt: Infinity, options: rank }
  })
  const candidates = [item('a', [plan])]
  const highlighted = []
  queue = new AttentionQueue({
    pendingAll: () => [...candidates], onChange: state => highlighted.push(state.featuredKey), ...directorTime
  })
  const featured = () => queue.snapshot().featuredKey
  const add = (id, options) => { candidates.push(item(id, options)); queue.update(task(id)); queue.permissionsChanged() }
  const remove = id => { candidates.splice(candidates.findIndex(entry => entry.taskId === id), 1); queue.remove(id) }
  queue.reset([task('a')])
  directorTime.advance(2_000)
  assert.equal(featured(), 'permission:a')
  add('b', [answer])
  directorTime.advance(5_000)
  assert.equal(featured(), 'permission:a')
  add('c', [allow])
  directorTime.advance(1_000)
  assert.equal(featured(), 'permission:a') // c has only been stable for 1 second.
  directorTime.advance(1_000)
  assert.equal(featured(), 'permission:c')
  remove('c')
  assert.equal(featured(), undefined)
  directorTime.advance(5_999)
  assert.equal(featured(), undefined)
  directorTime.advance(1)
  assert.equal(featured(), 'permission:b')
  remove('b')
  assert.equal(featured(), undefined)
  directorTime.advance(6_000)
  assert.equal(featured(), 'permission:a')
  add('d', [allow])
  directorTime.advance(11_999)
  assert.equal(featured(), 'permission:a')
  directorTime.advance(1)
  assert.equal(featured(), 'permission:d')
  directorTime.advance(30_000)
  remove('d')
  directorTime.advance(2_000)
  assert.equal(featured(), 'permission:a')
  add('e', [allow])
  directorTime.advance(6_000)
  assert.equal(highlighted.at(-1), 'permission:e')

  add('f', [answer])
  remove('e') // Pending timer must be cancelled on disposal.
  assert.equal(directorTime.timerCount(), 1)
  queue.dispose()
  const notifications = highlighted.length
  directorTime.advance(20_000)
  assert.equal(directorTime.timerCount(), 0)
  assert.equal(highlighted.length, notifications)
  console.log('attention queue smoke passed')
} finally {
  queue?.dispose()
  broker?.shutdown()
  Date.now = realNow
  await rm(temp, { recursive: true, force: true })
}
