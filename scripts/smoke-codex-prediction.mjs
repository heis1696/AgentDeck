import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-codex-prediction-'))
const originalEnv = { ...process.env }
const win = process.platform === 'win32'
const threadId = '019b0000-0000-7000-8000-000000000001'
const sourceTurnId = '019b0000-0000-7000-8000-000000000002'
const oldTurnId = '019b0000-0000-7000-8000-000000000003'
const finalText = '本轮结果已写入。\n第二行保留原样。'
const suggested = '请检查最后一步。'

// Serialized into a temporary npm-style CLI. No real Codex binary is consulted.
function fakeCodex() {
  const assert = require('node:assert/strict')
  const fs = require('node:fs')
  const readline = require('node:readline')
  const { spawn } = require('node:child_process')
  const { scenario, log, threadId, sourceTurnId, oldTurnId, finalText, suggested } = JSON.parse(process.env.AGENTDECK_TEST_CODEX_PREDICTION)
  const record = data => fs.appendFileSync(log, `${JSON.stringify(data)}\n`)
  record({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2) })
  assert.deepEqual(process.argv.slice(2), ['app-server', '-c', 'features.prediction_preserve_parent_tools=false'])
  const send = frame => process.stdout.write(`${JSON.stringify(frame)}\n`)
  const notify = (result, ids = {}) => ({
    method: 'thread/prediction/updated', params: { threadId, sourceTurnId, result, ...ids }, emittedAtMs: 1
  })
  const success = notify({ type: 'completed', text: suggested })
  const message = (text, phase) => ({ type: 'agentMessage', id: 'message', text, phase })
  const turn = (id, text) => ({ id, status: 'completed', itemsView: 'full', items: [
    message('中途进度', 'commentary'), message(text, 'final_answer')
  ] })

  readline.createInterface({ input: process.stdin }).on('line', line => {
    const frame = JSON.parse(line)
    record(frame)
    const reply = result => send({ id: frame.id, result })
    const error = (code, message) => send({ id: frame.id, error: { code, message } })
    switch (frame.method) {
      case 'initialize':
        if (scenario === 'init-unsupported') { error(-32601, 'Method not found'); return }
        if (scenario === 'exit-before-read') { process.exit(0) }
        reply({ userAgent: scenario === 'old' ? 'codex-rs/0.70.1 (Test) terminal'
          : scenario === 'stub-180' || scenario === 'supported-180' ? 'codex-rs/0.180.0 (Windows 11) terminal'
          : 'agentdeck_prediction/0.180.0+fixture (Test)' })
        return
      case 'initialized': return
      case 'thread/read': {
        if (scenario === 'read-unsupported') { error(-32601, 'Method not found'); return }
        if (scenario === 'read-error') { error(-32600, 'thread not found'); return }
        if (scenario === 'approval-before-request') {
          send({ id: 'approval', method: 'item/commandExecution/requestApproval', params: { threadId } })
          return
        }
        if (scenario === 'early-update') send(success)
        const older = turn(oldTurnId, scenario === 'duplicate-text' ? finalText : '旧回合')
        const latest = turn(sourceTurnId, scenario === 'wrong-text' ? `${finalText} ` : finalText)
        if (scenario === 'in-progress') latest.status = 'inProgress'
        if (scenario === 'commentary') latest.items.at(-1).phase = 'commentary'
        if (scenario === 'partial-history') latest.itemsView = 'summary'
        reply({ thread: {
          id: scenario === 'wrong-thread' ? 'different-thread' : threadId,
          status: { type: scenario === 'active' ? 'active' : 'notLoaded' }, turns: [older, latest]
        } })
        return
      }
      case 'thread/prediction/request':
        if (scenario === 'stub-180') { error(-32601, 'thread/prediction/request is not implemented yet'); return }
        if (scenario === 'prediction-unsupported') { error(-32601, 'Method not found'); return }
        if (scenario === 'prediction-other-error') { error(-32000, 'prediction backend crashed'); return }
        if (scenario === 'invalid-ack') { reply({ text: 'not an acknowledgement' }); send(success); return }
        if (scenario === 'early-result-without-ack') { send(success); process.stdout.end(() => process.exit(0)); return }
        if (scenario === 'event-first') send(success)
        reply({})
        if (scenario === 'event-first' || scenario === 'hang') return
        if (scenario === 'cancel') {
          if (process.platform === 'win32') {
            const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
            record({ descendant: descendant.pid })
          }
          setTimeout(() => send(success), 1000)
          return
        }
        if (scenario === 'exit' || scenario === 'early-update' || scenario === 'wrong-update') {
          send(notify({ type: 'completed', text: 'wrong turn' }, { sourceTurnId: oldTurnId }))
          process.stdout.end(() => process.exit(0))
          return
        }
        if (scenario === 'approval') {
          send({ id: frame.id, method: 'item/commandExecution/requestApproval', params: { threadId } })
          send(success)
          return
        }
        if (scenario === 'new-turn') {
          send({ method: 'turn/started', params: { threadId, turn: { id: oldTurnId } } })
          send(success)
          return
        }
        if (scenario === 'empty') { send(notify({ type: 'completed', text: null })); return }
        if (scenario === 'blank') { send(notify({ type: 'completed', text: '  ' })); return }
        if (scenario === 'missing-text') { send(notify({ type: 'completed' })); return }
        if (scenario === 'wrong-type') { send(notify({ type: 'completed', text: 42 })); return }
        if (scenario === 'failed') { send(notify({ type: 'failed' })); return }
        send({ id: 987, result: { text: 'another RPC' } })
        send(notify({ type: 'completed', text: 'other thread' }, { threadId: 'other-thread' }))
        send(notify({ type: 'completed', text: 'other turn' }, { sourceTurnId: oldTurnId }))
        // Exercise split UTF-8 and stdout draining when the process exits immediately.
        const bytes = Buffer.from(`${JSON.stringify(success)}\r\n`)
        const split = bytes.indexOf(Buffer.from(suggested)) + 1
        process.stdout.write(bytes.subarray(0, split))
        process.stdout.end(bytes.subarray(split), () => process.exit(0))
        return
      default: assert.fail(`Unexpected request ${line}`)
    }
  })
}

try {
  const fakeBin = path.join(tmp, 'bin')
  const workdir = path.join(tmp, 'worktree')
  const appdata = path.join(tmp, 'appdata')
  const profile = path.join(tmp, 'profile')
  for (const dir of [fakeBin, workdir, appdata, profile]) fs.mkdirSync(dir)
  const fixture = `(${fakeCodex.toString()})();\n`
  if (win) {
    const pkg = path.join(fakeBin, 'node_modules', 'codex-fixture')
    fs.mkdirSync(pkg, { recursive: true })
    fs.writeFileSync(path.join(pkg, 'cli.cjs'), fixture)
    fs.writeFileSync(path.join(fakeBin, 'codex.cmd'), '"%dp0%\\node_modules\\codex-fixture\\cli.cjs" %*\r\n')
  } else {
    fs.symlinkSync(process.execPath, path.join(fakeBin, 'node'))
    fs.writeFileSync(path.join(fakeBin, 'codex'), `#!/usr/bin/env node\n${fixture}`, { mode: 0o755 })
  }
  const allowedPath = (originalEnv.PATH ?? originalEnv.Path ?? '').split(path.delimiter).filter(dir => {
    if (!dir) return false
    return !['claude', 'codex'].some(name => ['', '.exe', '.cmd', '.bat', '.ps1'].some(ext => fs.existsSync(path.join(dir.replace(/^"|"$/g, ''), name + ext))))
  })
  process.env.PATH = [fakeBin, ...allowedPath].join(path.delimiter)
  Object.assign(process.env, { APPDATA: appdata, LOCALAPPDATA: appdata, HOME: profile, USERPROFILE: profile, CODEX_HOME: profile })

  const outfile = path.join(tmp, 'prediction.cjs')
  await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { requestCodexPrediction } from './src/main/backends/codex-prediction'
      export { createCodexBackend } from './src/main/backends/codex'
    ` }, bundle: true, platform: 'node', outfile
  })
  const { requestCodexPrediction, createCodexBackend } = createRequire(import.meta.url)(outfile)
  assert.equal(createCodexBackend().promptPrediction, 'request')

  const readLog = log => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const initialize = { id: 1, method: 'initialize', params: {
    clientInfo: { name: 'agentdeck_prediction', version: '1.0.0' }, capabilities: { experimentalApi: true }
  } }
  const handshaken = [initialize, { method: 'initialized' }, { id: 2, method: 'thread/read', params: { threadId, includeTurns: true } }]
  const requested = [...handshaken, { id: 3, method: 'thread/prediction/request', params: { threadId, sourceTurnId } }]
  const failed = { status: 'failed' }
  const unavailable = { status: 'unavailable' }
  const complete = { status: 'completed', text: suggested }
  const empty = { status: 'completed', text: null }

  async function verify(scenario, expected, frames, { controller = new AbortController(), onStart, ...overrides } = {}) {
    const log = path.join(tmp, `${scenario}.jsonl`)
    process.env.AGENTDECK_TEST_CODEX_PREDICTION = JSON.stringify({ scenario, log, threadId, sourceTurnId, oldTurnId, finalText, suggested })
    const pending = requestCodexPrediction({ threadId, finalText, signal: controller.signal, workdir, isCurrent: () => true, ...overrides })
    if (onStart) await onStart(log, controller)
    assert.deepEqual(await pending, expected, scenario)
    const [launch, ...entries] = readLog(log)
    if (frames.length === 0) { assert.equal(launch, undefined, scenario); return }
    assert.equal(launch?.cwd, workdir, scenario)
    const sent = entries.filter(entry => !entry.descendant)
    assert.deepEqual(sent, frames, scenario)
    const pids = [launch.pid, ...entries.map(entry => entry.descendant).filter(Boolean)]
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `${scenario}: process ${pid} survived`)
  }

  const beforeLaunch = new AbortController()
  beforeLaunch.abort()
  await verify('pre-abort', failed, [], { controller: beforeLaunch })
  await verify('stale-before-spawn', failed, [], { isCurrent: () => false })
  for (const scenario of ['old', 'init-unsupported']) await verify(scenario, unavailable, [initialize])
  await verify('exit-before-read', failed, [initialize])
  await verify('read-unsupported', unavailable, handshaken)
  for (const scenario of ['read-error', 'wrong-thread', 'wrong-text', 'active', 'in-progress', 'commentary', 'partial-history', 'duplicate-text', 'approval-before-request']) {
    await verify(scenario, failed, handshaken)
  }
  await verify('wrong-source', failed, handshaken, { sourceTurnId: oldTurnId })
  let currentChecks = 0
  await verify('stale-before-request', failed, handshaken, { isCurrent: () => ++currentChecks === 1 })
  await verify('success', complete, requested)
  await verify('event-first', complete, requested, { sourceTurnId })
  await verify('empty', empty, requested)
  await verify('blank', empty, requested)
  for (const scenario of ['early-update', 'wrong-update', 'exit', 'failed', 'prediction-other-error', 'invalid-ack', 'early-result-without-ack', 'approval', 'new-turn', 'missing-text', 'wrong-type']) {
    await verify(scenario, failed, requested)
  }
  // Real-capability handling at one declared version: the exact v0.180.0 stub reply
  // ("-32601 not implemented yet") yields unavailable for the independent-consent
  // fallback, a same-version build that wires the method predicts normally, and any
  // other prediction error stays a plain failure.
  await verify('stub-180', unavailable, requested)
  await verify('prediction-unsupported', unavailable, requested)
  await verify('supported-180', complete, requested)
  currentChecks = 0
  await verify('stale-at-result', failed, requested, { isCurrent: () => ++currentChecks < 3 })
  await verify('cancel', failed, requested, { onStart: async (log, controller) => {
    for (let i = 0; i < 150; i++) {
      const frames = readLog(log)
      if (win ? frames.some(frame => frame.descendant) : frames.some(frame => frame.method === 'thread/prediction/request')) {
        controller.abort()
        return
      }
      await delay(20)
    }
    assert.fail('Fake CLI did not receive the prediction before cancellation')
  } })
  const start = Date.now()
  await verify('hang', failed, requested)
  assert.ok(Date.now() - start >= 9500, 'A missing terminal update must wait for the prediction deadline')
  console.log('Codex native prediction smoke passed (offline app-server stdio)')
} finally {
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(originalEnv, key)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  fs.rmSync(tmp, { recursive: true, force: true })
}
