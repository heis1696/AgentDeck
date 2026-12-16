import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beginMonitorScenario, createRunner } from './harness.mjs'

const json = (value) => JSON.stringify(value, null, 2) + '\n'
async function until(label, predicate) {
  let timer
  let timeout
  try {
    return await Promise.race([
      new Promise((resolve) => {
        const check = () => { const result = predicate(); if (result) resolve(result); else timer = setTimeout(check, 1) }
        check()
      }),
      new Promise((resolve, reject) => { timeout = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 10000) })
    ])
  } finally { clearTimeout(timer); clearTimeout(timeout) }
}

export async function runRelayScenarios(modules, clock) {
  const scenarios = {}
  for (const late of [false, true]) {
    beginMonitorScenario(late ? 'S04-late-investigation-feedback' : 'S04-investigation-feedback')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-relay-'))
    const store = new modules.TaskStore(directory)
    const service = new modules.TaskService({ store })
    const calls = []
    const prompts = []
    const leaderTurns = []
    const children = []
    const backend = {
      id: 'fake', label: 'fake', supportsResume: true,
      async start(input) {
        const child = input.prompt.includes('只读调查')
        calls.push({ method: 'start', child })
        prompts.push(input.prompt)
        const turn = { events: input.events, stamp: input.turn }
        if (child) children.push(turn)
        else leaderTurns.push(turn)
        return {
          sessionId: child ? 'child-session' : 'leader-session', turnScoped: true,
          async send(prompt, stamp) { calls.push({ method: 'send', child }); prompts.push(prompt); leaderTurns.push({ events: input.events, stamp }) },
          async stop() { calls.push({ method: 'stop', child }) },
          async close() { calls.push({ method: 'close', child }) }
        }
      }
    }
    const runner = createRunner(modules.TaskRunner, store, new Map([['fake', backend]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }))
    runner.attachTeam(() => [
      { id: 'alpha', name: 'Alpha', backend: 'fake', role: '队长', subordinates: ['beta'] },
      { id: 'beta', name: 'Beta', backend: 'fake', role: '队员' }
    ])
    runner.attachTaskService({ createChildTask: (input) => service.createChildTask(input) })
    runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 1, heartbeatMs: 1000, totalCapMs: 100 }))
    const finish = (turn, text) => {
      turn.events.onEvent({ ts: Date.now(), kind: 'final', text }, turn.stamp)
      turn.events.onTurnEnd({ response: text, ok: true }, turn.stamp)
    }
    try {
      const leader = store.create({ title: 'leader', prompt: 'investigate', workdir: '', backend: 'fake', agentId: 'alpha' })
      runner.enqueue(leader)
      await until('leader started', () => leaderTurns.length)
      finish(leaderTurns[0], '<investigate to="Beta" reason="evidence">read file</investigate>')
      await until('child started', () => children.length)
      const child = await until('child record', () => store.list().find((entry) => entry.parentTaskId === leader.id))
      if (late) {
        await until('leader suspended', () => store.get(leader.id)?.suspended?.reason === 'investigating')
        clock.advance(100)
        await until('pending notice sent', () => leaderTurns.length === 2)
        finish(leaderTurns[1], 'pending acknowledged')
        await until('leader done', () => store.get(leader.id)?.status === 'done')
        finish(children[0], 'LATE CHILD REPORT: complete evidence')
        await until('child done', () => store.get(child.id)?.status === 'done')
        const follow = runner.followUp(leader.id, 'review the report', { wait: false })
        await until('late report sent', () => leaderTurns.length === 3)
        finish(leaderTurns[2], 'late report received')
        assert.equal((await follow).ok, true)
        await until('leader redone', () => store.get(leader.id)?.result === 'late report received')
        assert(prompts.some((prompt) => prompt.includes('迟到回灌') && prompt.includes('LATE CHILD REPORT: complete evidence')))
      } else {
        finish(children[0], 'CHILD REPORT: complete evidence')
        await until('report sent', () => {
          if (leaderTurns.length === 2) return true
          clock.advanceMonotonic(1)
          return false
        })
        finish(leaderTurns[1], 'report received')
        await until('leader done', () => store.get(leader.id)?.status === 'done')
        assert(prompts.some((prompt) => prompt.includes('CHILD REPORT: complete evidence')))
      }
      await until('runner idle', () => runner.isIdle())
      await runner.shutdown()
      store.flush()
      const normalize = (text) => text.split(directory).join('<TEMP>').replaceAll(`"pid":${process.pid}`, '"pid":"<PID>"').replace(/("pid":"<PID>","instance":)"[^"]*"/g, '$1"<INSTANCE>"')
      const read = (name) => fs.existsSync(name) ? normalize(fs.readFileSync(name, 'utf8')) : ''
      const taskFile = (id, name) => read(path.join(directory, 'tasks', id, name))
      scenarios[late ? 'S04-late-investigation-feedback' : 'S04-investigation-feedback'] = {
        events: taskFile(leader.id, 'events.jsonl'), childEvents: taskFile(child.id, 'events.jsonl'),
        index: read(path.join(directory, 'tasks', 'tasks.json')), snapshot: taskFile(leader.id, 'task.json'), childSnapshot: taskFile(child.id, 'task.json'),
        result: json({ leader: store.get(leader.id)?.result, child: store.get(child.id)?.result }), calls: json(calls),
        cancellations: json({ cancel: 0, stop: calls.filter((call) => call.method === 'stop').length, cancelBackgroundTask: 0 }),
        prompts: json(prompts.map(normalize)), queue: json(store.get(leader.id)?.pendingFollowUps ?? [])
      }
    } finally {
      await runner.shutdown()
      const target = fs.realpathSync(directory)
      if (path.dirname(target) !== fs.realpathSync(os.tmpdir()) || !path.basename(target).startsWith('monitor-relay-')) throw new Error(`Unsafe temporary directory: ${target}`)
      fs.rmSync(target, { recursive: true, force: true })
    }
  }
  return scenarios
}
