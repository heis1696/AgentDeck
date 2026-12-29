import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-prediction-binding-'))
const disk = path.join(tmp, 'data')
const workdir = path.join(tmp, 'workspace')
process.env.APPDATA = path.join(tmp, 'appdata')
process.env.AGENTDECK_DELEGATION_TRANSPORT = 'prompt'
process.env.PATH = (process.env.PATH ?? '').split(path.delimiter).filter(directory => directory &&
  !['claude', 'claude.exe', 'claude.cmd', 'claude.bat', 'claude.ps1'].some(name => fs.existsSync(path.join(directory, name)))
).join(path.delimiter)
fs.mkdirSync(workdir, { recursive: true })
fs.mkdirSync(process.env.APPDATA, { recursive: true })

const runners = new Set()
try {
  const outfile = path.join(tmp, 'smoke.cjs')
  await build({
    stdin: { resolveDir: root, contents: ['runner', 'store', 'task-finalizer', 'persistence', 'composer-prediction/binding']
      .map(name => `export * from './src/main/${name}'`).join('\n') },
    bundle: true, platform: 'node', format: 'cjs', outfile, external: ['electron']
  })
  const { TaskRunner, TaskStore, TaskFinalizer, createExecutionOwner, predictionBinding } = createRequire(import.meta.url)(outfile)
  const original = {
    id: 'preset-original', name: 'Original', protocol: 'anthropic', baseURL: 'https://first.invalid/v1',
    apiKey: ['fixture', 'original', 'credential'].join('-'), createdAt: 1
  }
  const replacement = {
    ...original, id: 'preset-next', baseURL: 'https://second.invalid/v1',
    apiKey: ['fixture', 'replacement', 'credential'].join('-'), createdAt: 2
  }
  const agent = { id: 'ag_main', name: 'Main', backend: 'claude', model: 'pin-original', presetId: original.id }
  const edited = { ...agent, model: 'pin-next', presetId: replacement.id }
  const backends = new Map()
  const starts = []
  const sends = []
  let team = [agent]
  let presets = [original, replacement]
  let sequence = 0
  let issueSequence = 0
  let store = new TaskStore(disk)

  function mock(id, initialStatus) {
    const behavior = { report: true, disconnect: false, beforeStart: undefined, lastFinish: undefined, stray: undefined }
    backends.set(id, {
      id, label: id, supportsResume: true,
      async start({ model, connection, events, turn, resumeSessionId, taskId }) {
        starts.push({ model, connection, resumeSessionId })
        assert.equal(store.get(taskId).predictionRunModel, undefined, 'claim clears the previous run binding')
        const sessionId = resumeSessionId ?? `session-${++sequence}`
        const status = initialStatus(model)
        const beforeStart = behavior.beforeStart
        behavior.beforeStart = undefined
        beforeStart?.()
        const finish = (stamp) => {
          behavior.stray?.()
          behavior.stray = undefined
          if (behavior.report && status) events.onEvent({ kind: 'status', text: status }, stamp)
          behavior.lastFinish = () => events.onEvent({ kind: 'status', text: 'claude stale-model' }, stamp)
          events.onEvent({ kind: 'final', text: 'Finished.' }, stamp)
          events.onTurnEnd({ ok: true, response: 'Finished.' }, stamp)
        }
        events.onSessionId?.(sessionId, turn)
        setImmediate(() => finish(turn))
        return {
          sessionId, turnScoped: true,
          async send(content, stamp) {
            assert.equal(store.get(taskId).predictionRunModel, undefined)
            sends.push({ model, connection, content })
            if (behavior.disconnect) {
              behavior.disconnect = false
              throw Object.assign(new Error('EPIPE'), { delivery: 'not_sent' })
            }
            finish(stamp)
          },
          async stop() {}, async close() {}, async detach() {}
        }
      }
    })
    return behavior
  }

  const claude = mock('claude', model => model && `claude actual-${model}`)
  const zcode = mock('zcode', () => '模型已设置: agentdeck-a1b2c3d4/Canonical-Model')
  mock('pi', model => model && `pi agentdeck-preset/${model}`)
  mock('codex', () => 'claude unverified-model')

  function startRunner() {
    const runner = new TaskRunner(store, backends, () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), () => {})
    runner.attachTeam(() => team)
    runner.attachPresets(() => presets)
    runners.add(runner)
    return runner
  }

  let runner = startRunner()
  function taskFor(source, extra = {}) {
    return store.create({ title: 'Prediction source', prompt: 'First turn', workdir, backend: source.backend,
      agentId: source.id, issueId: `issue-${++issueSequence}`, ...extra })
  }

  async function firstRun(task) {
    runner.enqueue(task)
    for (let tries = 0; tries < 600; tries++) {
      const current = store.get(task.id)
      if (current.status === 'done' && runner.isIdle()) return current
      assert.notEqual(current.status, 'failed', current.error)
      await sleep(20)
    }
    assert.fail('First turn did not complete')
  }

  async function followUp(task, options = {}) {
    const result = await runner.followUp(task.id, 'Please continue.', { origin: 'user', wait: true, ...options })
    assert.equal(result.ok, true, result.error)
    const current = store.get(task.id)
    assert.equal(current.status, 'done')
    assert.notEqual(current.runId, task.runId)
    return current
  }

  function bindingFor(task, source, preset, model) {
    assert.deepEqual(task.predictionRunModel, {
      runId: task.runId, agentId: source.id, backend: source.backend, model,
      presetId: preset.id, binding: predictionBinding(source, preset)
    })
  }

  claude.beforeStart = () => { team = [edited] }
  const first = await firstRun(taskFor(agent))
  bindingFor(first, agent, original, 'actual-pin-original')
  assert.deepEqual(starts[0].connection, { name: original.name, baseURL: original.baseURL, apiKey: original.apiKey, protocol: original.protocol })
  assert.match(first.predictionRunModel.binding, /^[a-f\d]{64}$/)
  assert.notEqual(first.predictionRunModel.binding, predictionBinding(edited, replacement))
  const rotated = { ...original, apiKey: ['different', 'fixture', 'credential'].join('-') }
  assert.notEqual(first.predictionRunModel.binding, predictionBinding(agent, rotated))
  assert.notEqual(first.predictionRunModel.binding, predictionBinding(agent, { ...original, baseURL: replacement.baseURL }))
  assert.notEqual(first.predictionRunModel.binding, predictionBinding(agent, { ...original, protocol: 'openai' }))
  assert.notEqual(first.predictionRunModel.binding, predictionBinding({ ...agent, backend: 'pi' }, original))
  presets = [rotated, replacement]

  const live = await followUp(first)
  bindingFor(live, agent, original, 'actual-pin-original')
  assert.equal(starts.length, 1)
  assert.equal(sends.at(-1).connection.apiKey, original.apiKey)

  claude.report = false
  claude.stray = claude.lastFinish
  const unverified = await followUp(live)
  assert.equal(unverified.predictionRunModel, undefined, 'only model confirmation for the current subprocess counts')
  claude.report = true

  await runner.shutdown()
  runners.delete(runner)
  store.flush()
  store = new TaskStore(disk)
  runner = startRunner()
  const resumed = await followUp(unverified)
  bindingFor(resumed, edited, replacement, 'actual-pin-next')
  assert.equal(starts.at(-1).resumeSessionId, first.sessionId)

  team = [agent]
  claude.disconnect = true
  const rebuilt = await followUp(resumed)
  bindingFor(rebuilt, agent, rotated, 'actual-pin-original')
  assert.equal(starts.at(-1).resumeSessionId, resumed.sessionId)

  const missingPreset = { ...agent, presetId: 'missing' }
  const missingModel = { ...agent, model: undefined }
  for (const source of [missingPreset, missingModel, { ...agent, backend: 'codex' }]) {
    team = [source]
    assert.equal((await firstRun(taskFor(source))).predictionRunModel, undefined)
  }
  team = [agent]
  assert.equal((await firstRun(taskFor(agent, { parentTaskId: first.id }))).predictionRunModel, undefined)
  presets = [{ ...rotated, protocol: 'openai' }, replacement]
  assert.equal((await firstRun(taskFor(agent))).predictionRunModel, undefined, 'Claude override uses the Anthropic wire protocol')
  presets = [rotated, replacement]

  const zcodeAgent = { ...agent, backend: 'zcode', model: 'catalog/canonical-model' }
  team = [zcodeAgent]
  const zcodeFirst = await firstRun(taskFor(zcodeAgent))
  bindingFor(zcodeFirst, zcodeAgent, rotated, 'Canonical-Model')
  zcode.report = false
  const zcodeLive = await followUp(zcodeFirst)
  bindingFor(zcodeLive, zcodeAgent, rotated, 'Canonical-Model')
  assert.equal((await followUp(zcodeLive, { thinking: 'high' })).predictionRunModel, undefined)
  const piAgent = { ...agent, backend: 'pi', model: 'catalog/pinned-model' }
  team = [piAgent]
  bindingFor(await firstRun(taskFor(piAgent)), piAgent, rotated, piAgent.model)

  const staleTask = taskFor(agent)
  const oldOwner = createExecutionOwner()
  const newOwner = createExecutionOwner()
  store.update(staleTask.id, { status: 'running', runId: 'stale-run', executionOwner: oldOwner })
  let releaseSnapshot
  const finalizer = new TaskFinalizer(store, () => {}, () => new Promise(resolve => { releaseSnapshot = resolve }))
  const staleFinish = finalizer.finalizeDone(staleTask.id, 'Stale response',
    { status: 'running', runId: 'stale-run', executionOwner: oldOwner }, () => {
      assert.fail('A superseded owner may not publish model evidence')
    })
  assert.equal(typeof releaseSnapshot, 'function')
  store.update(staleTask.id, { executionOwner: newOwner })
  releaseSnapshot({ diff: '', stat: '' })
  await staleFinish
  assert.equal(store.get(staleTask.id).executionOwner.token, newOwner.token)
  assert.equal(store.get(staleTask.id).predictionRunModel, undefined)

  store.flush()
  bindingFor(new TaskStore(disk, { recoverRunning: false }).get(rebuilt.id), agent, rotated, 'actual-pin-original')
  for (const entry of fs.readdirSync(disk, { recursive: true })) {
    const file = path.join(disk, entry)
    if (!fs.statSync(file).isFile()) continue
    const body = fs.readFileSync(file, 'utf8')
    for (const preset of [original, replacement, rotated]) {
      assert.ok(!body.includes(preset.apiKey), `credential persisted in ${entry}`)
      assert.ok(!body.includes(preset.baseURL), `connection URL persisted in ${entry}`)
    }
  }
  console.log('✓ Issue model binding covers first turn, live follow-up, resume, replacement, fail-closed cases and persistence')
} finally {
  await Promise.all([...runners].map(runner => runner.shutdown()))
  fs.rmSync(tmp, { recursive: true, force: true })
}
