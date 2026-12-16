import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beginMonitorScenario, createRunner } from './harness.mjs'

const json = (value) => JSON.stringify(value, null, 2) + '\n'

async function until(label, predicate) {
  let timeout
  let timer
  try {
    return await Promise.race([
      new Promise((resolve) => {
        const check = () => {
          const result = predicate()
          if (result) resolve(result)
          else timer = setTimeout(check, 1)
        }
        check()
      }),
      new Promise((resolve, reject) => { timeout = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 10000) })
    ])
  } finally {
    clearTimeout(timeout)
    clearTimeout(timer)
  }
}

export async function runRunnerExtras(modules, clock) {
  const scenarios = {}
  for (const kind of ['idle-retry', 'sendnow-ok', 'sendnow-rollback', 'queue-autodrain', 'queue-paused']) {
    beginMonitorScenario(`S04-${kind}`)
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-extra-'))
    const store = new modules.TaskStore(directory)
    const calls = []
    const prompts = []
    const emitters = []
    const states = []
    const transitionIdle = []
    let observingTransition = false
    let runner
    let task
    const backend = {
      id: 'fake', label: 'fake', supportsResume: true,
      async start(input) {
        calls.push({ method: 'start', resumeSessionId: input.resumeSessionId ?? null })
        prompts.push(input.prompt)
        emitters.push({ events: input.events, turn: input.turn })
        return {
          sessionId: `session-${emitters.length}`, turnScoped: true,
          async send(prompt, turn) {
            calls.push({ method: 'send' })
            prompts.push(prompt)
            emitters.push({ events: input.events, turn })
          },
          async stop() { calls.push({ method: 'stop' }) },
          async detach() { calls.push({ method: 'detach' }) },
          async close() { calls.push({ method: 'close' }) }
        }
      }
    }
    const emitDone = (index, text) => {
      const { events, turn } = emitters[index]
      events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
      events.onTurnEnd({ ok: true, response: text }, turn)
    }
    const idleBudget = process.env.AGENTDECK_TURN_IDLE_MS
    if (kind === 'idle-retry') process.env.AGENTDECK_TURN_IDLE_MS = '40'
    runner = createRunner(modules.TaskRunner, store, new Map([['fake', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: kind === 'idle-retry' ? 1 : 0 }), (changed) => {
      if (task && changed.id === task.id) {
        states.push({ status: changed.status, error: changed.error ?? null })
        if (observingTransition) transitionIdle.push({ status: changed.status, idle: runner.isIdle() })
      }
    })
    try {
      task = store.create({ title: kind, prompt: 'initial', workdir: '', backend: 'fake' })
      const results = {}
      const queue = {}
      if (kind === 'sendnow-rollback') {
        store.update(task.id, { status: 'done', result: 'prior' })
        store.update(task.id, { pendingFollowUps: [
          { id: 'first', content: 'first', createdAt: Date.now() },
          { id: 'second', content: 'second', createdAt: Date.now() }
        ] })
        queue.before = store.get(task.id).pendingFollowUps
        results.sendNow = await runner.sendFollowUpNow(task.id, { itemId: 'first' })
        queue.after = store.get(task.id).pendingFollowUps
        assert.equal(results.sendNow.ok, false)
        assert.deepEqual(queue.after.map((entry) => entry.id), ['first', 'second'])
      } else {
        runner.enqueue(task)
        await until('session bound', () => store.get(task.id)?.sessionId && emitters.length === 1)
        results.idleWhileRunning = runner.isIdle()
        if (kind === 'idle-retry') {
          clock.advance(40)
          await until('retry started', () => emitters.length === 2)
          assert(states.some((state) => state.status === 'failed'))
          emitDone(1, 'retry success')
        } else if (kind === 'sendnow-ok') {
          observingTransition = true
          results.sendNow = await runner.sendFollowUpNow(task.id, { content: 'interrupt message' })
          observingTransition = false
          results.transitionIdle = transitionIdle
          assert(transitionIdle.length > 0)
          assert.equal(results.sendNow.ok, true)
          assert.equal(results.sendNow.interrupted, true)
          await until('replacement started', () => emitters.length === 2)
          results.idleDuringReplacement = runner.isIdle()
          emitDone(1, 'replacement success')
        } else {
          results.queued = await runner.enqueuePendingFollowUp(task.id, 'queued message')
          queue.before = store.get(task.id).pendingFollowUps
          if (kind === 'queue-paused') {
            store.update(task.id, { pendingQuestion: { status: 'pending', questionId: 'question' } })
          }
          emitDone(0, 'first success')
          if (kind === 'queue-autodrain') {
            await until('queued sent', () => emitters.length === 2)
            emitDone(1, 'queued success')
          }
        }
        await until('settled and idle', () => store.get(task.id)?.status === 'done' && runner.isIdle())
        queue.after = store.get(task.id).pendingFollowUps ?? []
        if (kind === 'queue-autodrain') assert.equal(queue.after.length, 0)
        if (kind === 'queue-paused') assert.deepEqual(queue.after, queue.before)
      }
      await runner.shutdown()
      store.flush()
      const snapshot = store.get(task.id)
      const normalize = (text) => text.split(directory).join('<TEMP>').replaceAll(`"pid":${process.pid}`, '"pid":"<PID>"').replace(/("pid":"<PID>","instance":)"[^"]*"/g, '$1"<INSTANCE>"')
      const read = (name) => fs.existsSync(name) ? normalize(fs.readFileSync(name, 'utf8')) : ''
      scenarios[`S04-${kind}`] = {
        events: read(path.join(directory, 'tasks', task.id, 'events.jsonl')),
        index: read(path.join(directory, 'tasks', 'tasks.json')),
        snapshot: read(path.join(directory, 'tasks', task.id, 'task.json')),
        result: json({ ...results, status: snapshot.status, result: snapshot.result ?? null, states }),
        calls: json(calls),
        cancellations: json({ cancel: kind === 'sendnow-ok' ? 1 : 0, stop: calls.filter((call) => call.method === 'stop').length, cancelBackgroundTask: 0 }),
        prompts: json(prompts),
        queue: json(queue)
      }
    } finally {
      process.env.AGENTDECK_TURN_IDLE_MS = idleBudget
      await runner.shutdown()
      const target = fs.realpathSync(directory)
      if (path.dirname(target) !== fs.realpathSync(os.tmpdir()) || !path.basename(target).startsWith('monitor-extra-')) throw new Error(`Unsafe temporary directory: ${target}`)
      fs.rmSync(target, { recursive: true, force: true })
    }
  }
  return scenarios
}


