import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const tempRoot = path.resolve(os.tmpdir())
const sandbox = fs.mkdtempSync(path.join(tempRoot, 'agentdeck-claude-prediction-'))
assert.equal(path.dirname(path.resolve(sandbox)), tempRoot)
const invocationLog = path.join(sandbox, 'invocations.jsonl')
const launches = []
const timeout = 8_000

function fakeClaude() {
  const fs = require('node:fs')
  const path = require('node:path')
  const { setTimeout: sleep } = require('node:timers/promises')
  const fixtureRoot = process.env.CLAUDE_CONFIG_DIR
  const edition = fs.readFileSync(path.join(__dirname, 'edition'), 'utf8')
  const args = process.argv.slice(2)

  async function run() {
    if (args[0] === '--help') {
      if (args.length !== 1) throw new Error('help received other flags')
      fs.appendFileSync(path.join(fixtureRoot, 'invocations.jsonl'), JSON.stringify({ edition, kind: 'help' }) + '\n')
      if (edition === 'slow') await sleep(12_000)
      process.stdout.write('Usage: claude [options]\nOptions:\n')
      if (edition === 'modern') process.stdout.write('  --prompt-suggestions [boolean]  Enable for print and stream-json\n')
      if (edition === 'bare') process.stdout.write('  --prompt-suggestions  Enable for print and stream-json\n')
      return
    }
    let input = ''
    for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk
    const scenario = JSON.parse(fs.readFileSync(path.join(fixtureRoot, `${input}.json`), 'utf8'))
    const flag = args.indexOf('--prompt-suggestions')
    const enabled = flag >= 0
    const suggestionEnv = process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION
    fs.appendFileSync(path.join(fixtureRoot, 'invocations.jsonl'), JSON.stringify({ edition, kind: 'main', input, args, suggestionEnv }) + '\n')
    if (enabled !== scenario.enabled || (!enabled && suggestionEnv !== 'false')) throw new Error('unexpected prediction switch')
    if (edition === 'modern' && enabled && args[flag + 1] !== 'true') throw new Error('missing boolean flag value')
    if (edition === 'bare' && enabled && args[flag + 1] === 'true') throw new Error('unexpected positional prompt')
    if (!args.includes('-p') || args[args.indexOf('--output-format') + 1] !== 'stream-json' || !args.includes('--verbose')) {
      throw new Error('missing print/stream-json/verbose flags')
    }
    for (const { frame, gate, noNewline } of scenario.steps) {
      if (gate) {
        const deadline = Date.now() + 10_000
        while (!fs.existsSync(path.join(fixtureRoot, `${gate}.gate`))) {
          if (Date.now() > deadline) throw new Error(`gate ${gate} timed out`)
          await sleep(15)
        }
      }
      if (frame) process.stdout.write(JSON.stringify(frame) + (noNewline ? '' : '\n'))
    }
  }

  run().catch((error) => { console.error(error.message); process.exitCode = 1 })
}

const fakeBin = (edition) => {
  const bin = path.join(sandbox, edition)
  fs.mkdirSync(bin)
  if (process.platform === 'win32') {
    const pkg = path.join(bin, 'node_modules', 'fake-claude')
    fs.mkdirSync(pkg, { recursive: true })
    fs.writeFileSync(path.join(pkg, 'edition'), edition)
    fs.writeFileSync(path.join(pkg, 'cli.cjs'), `(${fakeClaude.toString()})()\n`)
    fs.writeFileSync(path.join(bin, 'claude.cmd'), '"%dp0%\\node_modules\\fake-claude\\cli.cjs" %*\r\n')
  } else {
    fs.writeFileSync(path.join(bin, 'edition'), edition)
    fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\n(${fakeClaude.toString()})()\n`, { mode: 0o755 })
  }
  return bin
}

const providerFiles = process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude.bat', 'claude'] : ['claude']
const systemPaths = [path.dirname(process.execPath)]
if (process.platform === 'win32' && process.env.SystemRoot) systemPaths.push(path.join(process.env.SystemRoot, 'System32'))
const safePaths = systemPaths.filter((dir) => !providerFiles.some((file) => fs.existsSync(path.join(dir, file))))
const select = (bin) => { process.env.PATH = [bin, ...safePaths].join(path.delimiter) }
const letThrough = (name) => fs.writeFileSync(path.join(sandbox, `${name}.gate`), '')
const put = (input, enabled, steps) => fs.writeFileSync(path.join(sandbox, `${input}.json`), JSON.stringify({ enabled, steps }))
const invocations = () => fs.existsSync(invocationLog)
  ? fs.readFileSync(invocationLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []

const sessionId = 'e879b330-228e-4e4a-beef-5d3df86784e4'
const foreignSession = '9bf38c31-d172-4871-8fe2-2608537fdd0b'
const id = (counter) => `fcf0a44b-1e03-4825-aef8-${String(counter).padStart(12, '0')}`
const row = (frame) => ({ frame })
const init = () => row({ type: 'system', subtype: 'init', session_id: sessionId, model: 'fixture-model' })
const result = (text = 'primary reply', cost = 0.02) => row({
  type: 'result', result: text, is_error: false, session_id: sessionId, total_cost_usd: cost,
  usage: { input_tokens: 8, output_tokens: 3 }
})
const suggestion = (uuid, text, opts = {}) => row({
  type: 'prompt_suggestion', session_id: sessionId, uuid, suggestion: text,
  total_cost_usd: 99, usage: { input_tokens: 99 }, ...opts
})

async function until(condition, reason) {
  const deadline = Date.now() + timeout
  while (!condition()) {
    assert.ok(Date.now() < deadline, reason)
    await sleep(15)
  }
}

let nextTurn = 0
function capture(allow = true) {
  const trace = []
  const ended = new Set()
  const record = (kind) => (value, turn) => trace.push({ kind, value, turn })
  const events = {
    openPromptPrediction(turn) {
      record('open')(undefined, turn)
      if (!allow || ended.has(turn)) return undefined
      return (providerSession, prediction) => record('prediction')({ providerSession, ...prediction }, turn)
    },
    onEvent: record('event'),
    onSessionId: record('session'),
    onTurnActivity: record('activity'),
    onHeartbeat: record('heartbeat'),
    onContextUsage: record('context'),
    onMonitorSignal: record('background'),
    onBackgroundWait: record('wait'),
    onTurnEnd(value, turn) {
      ended.add(turn)
      record('end')(value, turn)
    },
    onTurnMonitorStart(_request, turn) {
      return {
        monitorId: 'fixture',
        noteActivity: () => record('monitor activity')(undefined, turn),
        noteHeartbeat: () => record('monitor heartbeat')(undefined, turn),
        pause() {}, resume() {}, finish() {}
      }
    },
    onLaunch(handle) {
      launches.push(handle)
      record('launch')(handle)
    }
  }
  return { events, trace, rows: (kind) => trace.filter((entry) => entry.kind === kind) }
}

const turnStamp = () => Object.freeze({ seq: ++nextTurn, id: `fixture-${nextTurn}` })
const start = (backend, input, capture, turn) => backend.start({ prompt: input, workdir: sandbox, mode: 'solo', events: capture.events, turn })
const completion = (text) => ({ providerSession: sessionId, status: 'completed', text })

try {
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME', 'CLAUDE_CONFIG_DIR', 'TMP', 'TEMP']) process.env[key] = sandbox
  process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = 'true'
  const modern = fakeBin('modern')
  const old = fakeBin('old')
  const slow = fakeBin('slow')
  const bare = fakeBin('bare')
  const bundle = path.join(sandbox, 'claude-backend.cjs')
  await build({ entryPoints: [path.join(root, 'src/main/backends/claude.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
  const { createClaudeBackend } = await import(pathToFileURL(bundle).href)
  const backend = createClaudeBackend()
  assert.equal(backend.promptPrediction, 'push')
  select(modern)

  put('disabled', false, [init(), suggestion(id(1), 'rogue frame'), result()])
  const disabled = capture(false)
  const disabledTurn = turnStamp()
  const disabledSession = await start(backend, 'disabled', disabled, disabledTurn)
  await disabledSession.close()
  assert.deepEqual(disabled.rows('open').map(({ turn }) => turn), [disabledTurn])
  assert.deepEqual(disabled.rows('prediction'), [])
  assert.equal(disabled.rows('monitor activity').length, 2)
  assert.equal(invocations().filter(({ kind }) => kind === 'help').length, 0)
  console.log('✓ missing sink disables native suggestions and skips the help probe')

  put('before', true, [
    suggestion(id(2), 'unbound'), init(),
    suggestion('broken-uuid', 'invalid UUID'), suggestion(undefined, 'missing UUID'),
    suggestion(id(3), 'wrong session', { session_id: foreignSession }), suggestion(id(4), 37),
    suggestion(id(3), 'subagent', { parent_tool_use_id: 'wrong-parent' }), suggestion(id(4), ' '),
    suggestion(id(3), '  Continue with the next step.  '), suggestion(id(3).toUpperCase(), 'duplicate UUID'),
    suggestion(id(5), 'another candidate'), result()
  ])
  const before = capture()
  const firstTurn = turnStamp()
  const session = await start(backend, 'before', before, firstTurn)
  assert.deepEqual(before.rows('prediction'), [{ kind: 'prediction', value: completion('Continue with the next step.'), turn: firstTurn }])
  assert.ok(before.trace.indexOf(before.rows('end')[0]) < before.trace.indexOf(before.rows('prediction')[0]))
  assert.deepEqual(before.rows('open').map(({ turn }) => turn), [firstTurn])
  assert.deepEqual(before.rows('session').map(({ value }) => value), [sessionId])
  assert.equal(before.rows('activity').length, 2)
  assert.equal(before.rows('monitor activity').length, 2)
  assert.equal(before.rows('context').length, 1)
  for (const kind of ['heartbeat', 'monitor heartbeat', 'background', 'wait']) assert.deepEqual(before.rows(kind), [])
  const mainEvents = before.rows('event').map(({ value }) => value)
  assert.deepEqual(mainEvents.map(({ kind }) => kind), ['status', 'usage', 'final'])
  assert.equal(mainEvents[1].data.costUsd, 0.02)
  assert.equal(mainEvents[2].text, 'primary reply')
  assert.equal(before.rows('end')[0].value.delegationText, 'primary reply')
  console.log('✓ early frames validate session and UUID and remain outside main events and watchdog activity')

  put('revoked', false, [init(), result()])
  const revoked = capture()
  revoked.events.openPromptPrediction = () => Object.assign(() => {}, { isAllowed: () => false })
  const revokedSession = await start(backend, 'revoked', revoked, turnStamp())
  await revokedSession.close()
  assert.equal(revoked.rows('end').length, 1, 'revocation during probe must not break the primary reply')
  put('late', true, [init(), result(), { ...suggestion(id(6), 'Late suggestion.'), gate: 'late', noNewline: true }])
  put('none', true, [init(), result(), suggestion(id(13), 'wrong session after result', { session_id: foreignSession })])
  const lateTurn = turnStamp()
  await session.send('late', lateTurn)
  assert.notEqual(before.rows('end').find(({ turn }) => turn === lateTurn), undefined)
  assert.equal(before.rows('prediction').length, 1)
  const emptyTurn = turnStamp()
  await session.send('none', emptyTurn)
  await until(() => before.rows('prediction').some(({ turn }) => turn === emptyTurn), 'empty native prediction was not completed on exit')
  letThrough('late')
  await until(() => before.rows('prediction').some(({ turn }) => turn === lateTurn), 'late frame was not delivered to its captured sink')
  assert.deepEqual(before.rows('prediction').slice(1).map(({ value, turn }) => [value, turn]), [
    [completion(null), emptyTurn], [completion('Late suggestion.'), lateTurn]
  ])
  assert.deepEqual(before.rows('open').map(({ turn }) => turn), [firstTurn, lateTurn, emptyTurn])
  assert.equal(invocations().filter(({ kind, edition }) => kind === 'help' && edition === 'modern').length, 1)
  console.log('✓ result settles immediately and late stdout keeps its original turn across follow-ups')

  put('background', true, [
    init(), row({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bg-1', task_type: 'local_bash', description: 'fixture' }] }),
    suggestion(id(7), 'early provisional suggestion'), result('started', 0.01), suggestion(id(8), 'late provisional suggestion'),
    { gate: 'callback' }, row({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }),
    row({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed' }),
    row({ type: 'assistant', parent_tool_use_id: 'subagent', message: { content: [{ type: 'text', text: 'child output' }] } }),
    suggestion(id(9), 'between results without main callback'),
    row({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'callback reply' }] } }),
    suggestion(id(8), 'replayed provisional UUID'), suggestion(id(10), 'Final callback suggestion.'), result('callback reply', 0.03)
  ])
  const background = capture()
  const bgTurn = turnStamp()
  const bgRun = start(backend, 'background', background, bgTurn)
  await until(() => background.rows('wait').some(({ value }) => value), 'background wait was not entered')
  assert.deepEqual(background.rows('end'), [])
  assert.deepEqual(background.rows('prediction'), [])
  letThrough('callback')
  await bgRun
  assert.deepEqual(background.rows('prediction'), [{ kind: 'prediction', value: completion('Final callback suggestion.'), turn: bgTurn }])
  assert.deepEqual(background.rows('end').map(({ value }) => value.response), ['callback reply'])
  assert.deepEqual(background.rows('background').map(({ value }) => value.observation.event), ['registered', 'terminal'])
  assert.equal(background.rows('event').find(({ value }) => value.kind === 'usage').value.data.costUsd, 0.03)

  put('background-late', true, [
    init(), row({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bg-2', task_type: 'local_bash', description: 'fixture' }] }),
    result('started'), suggestion(id(14), 'provisional suggestion'),
    row({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }),
    row({ type: 'system', subtype: 'task_notification', task_id: 'bg-2', status: 'completed' }),
    result('final callback reply'), { ...suggestion(id(15), 'Late callback suggestion.'), noNewline: true }
  ])
  const bgLate = capture()
  const bgLateTurn = turnStamp()
  await start(backend, 'background-late', bgLate, bgLateTurn)
  assert.deepEqual(bgLate.rows('prediction'), [{ kind: 'prediction', value: completion('Late callback suggestion.'), turn: bgLateTurn }])
  assert.deepEqual(bgLate.rows('end').map(({ value }) => value.response), ['final callback reply'])
  console.log('✓ only the actual background callback result can publish a suggestion')

  put('cancelled', true, [init(), result(), { ...suggestion(id(11), 'cancelled suggestion'), gate: 'cancelled' }])
  const cancelled = capture()
  const cancelSession = await start(backend, 'cancelled', cancelled, turnStamp())
  await cancelSession.stop()
  letThrough('cancelled')
  await cancelSession.close()
  assert.deepEqual(cancelled.rows('prediction'), [])

  put('cancelled-in-flight', true, [init(), suggestion(id(16), 'do not publish'), { ...result(), gate: 'cancelled-in-flight' }])
  const inFlight = capture()
  const stopped = assert.rejects(start(backend, 'cancelled-in-flight', inFlight, turnStamp()), /退出/)
  await until(() => inFlight.rows('session').length > 0, 'cancel test never entered the main turn')
  await inFlight.rows('launch')[0].value.stop()
  await stopped
  assert.deepEqual(inFlight.rows('prediction'), [])
  console.log('✓ cancellation closes the captured side channel')

  select(old)
  put('legacy', false, [init(), result('legacy reply')])
  const legacy = capture()
  const legacyTurn = turnStamp()
  const legacySession = await start(backend, 'legacy', legacy, legacyTurn)
  const legacyNext = turnStamp()
  await legacySession.send('legacy', legacyNext)
  assert.deepEqual(legacy.rows('prediction').map(({ value, turn }) => [value, turn]), [
    [{ providerSession: '', status: 'unavailable' }, legacyTurn], [{ providerSession: '', status: 'unavailable' }, legacyNext]
  ])
  assert.deepEqual(legacy.rows('end').map(({ value }) => value.response), ['legacy reply', 'legacy reply'])
  assert.equal(invocations().filter(({ kind, edition }) => kind === 'help' && edition === 'old').length, 1)
  console.log('✓ confirmed legacy capability is cached and the old CLI completes its original requests')

  select(slow)
  const cold = capture()
  const coldCancelled = assert.rejects(start(backend, 'never-spawn', cold, turnStamp()), /已取消/)
  await until(() => invocations().some(({ kind, edition }) => kind === 'help' && edition === 'slow'), 'cold help probe did not start')
  await cold.rows('launch')[0].value.stop()
  await coldCancelled
  assert.deepEqual(cold.rows('prediction'), [])
  assert.ok(!invocations().some(({ input }) => input === 'never-spawn'))
  put('timeout', false, [init(), result('reply after help timeout')])
  const timedOut = capture()
  const timedOutTurn = turnStamp()
  await start(backend, 'timeout', timedOut, timedOutTurn)
  assert.deepEqual(timedOut.rows('prediction'), [{ kind: 'prediction', value: { providerSession: sessionId, status: 'failed' }, turn: timedOutTurn }])
  assert.equal(timedOut.rows('end')[0].value.response, 'reply after help timeout')
  assert.equal(invocations().filter(({ kind, edition }) => kind === 'help' && edition === 'slow').length, 1)
  console.log('✓ cold launch is cancellable and a timed-out probe allows the main request without fallback')

  select(bare)
  put('bare', true, [init(), result(), suggestion(id(12), 'Bare flag suggestion.')])
  const bareFlag = capture()
  await start(backend, 'bare', bareFlag, turnStamp())
  await until(() => bareFlag.rows('prediction').length > 0, 'bare flag produced no suggestion')
  assert.deepEqual(bareFlag.rows('prediction')[0].value, completion('Bare flag suggestion.'))
  console.log('✓ a CLI advertising the value-less option receives the bare flag')
} finally {
  await Promise.allSettled(launches.map((handle) => handle.stop()))
  fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 })
}
