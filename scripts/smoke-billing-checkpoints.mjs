import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-billing-checkpoints-'))
const require = createRequire(import.meta.url)
const profile = path.join(dir, 'profile')
const ledger = path.join(profile, 'billing-checkpoints')
const codexHome = path.join(dir, 'codex')
const claudeHome = path.join(dir, 'claude')
const sessions = path.join(codexHome, 'sessions', '2026', '01', '01')
const projects = path.join(claudeHome, 'projects', 'project')
const helper = path.join(dir, 'billing-native.cjs')
const traced = path.join(dir, 'traced.cjs')
const trace = path.join(dir, 'reads')
const sha = value => createHash('sha256').update(value).digest('hex')
const secret = 'FAKE_PRIVATE_CONTENT'
const ownerToken = 'FAKE_OWNER_TOKEN'
const line = value => JSON.stringify(value) + '\r\n'
const time = ts => new Date(ts).toISOString()
const codexFile = session => path.join(sessions, 'rollout-fixture-' + session + '.jsonl')
const claudeFile = session => path.join(projects, session + '.jsonl')
const task = (id, backend, sessionId = id) => ({
  id, backend, sessionId, status: 'done', createdAt: 10, startedAt: 20, endedAt: 40,
  runId: 'run-' + id, eventCount: 1, executionOwner: { pid: 7, instance: 'fixture', token: ownerToken }
})
const token = (ts, input, output, read, write, thinking, extra = {}) => ({
  type: 'event_msg', timestamp: time(ts), ...extra,
  payload: { type: 'token_count', info: { total_token_usage: {
    input_tokens: input, output_tokens: output, cached_input_tokens: read,
    cache_write_input_tokens: write, reasoning_output_tokens: thinking
  } } }
})
const assistant = (ts, id, usage, extra = {}) => ({
  type: 'assistant', timestamp: time(ts), version: '2.1.277', ...extra,
  message: { id, usage, content: secret }
})
const cost = (ts, totalCostUSD, modelUsage) => ({
  type: 'cost-state', timestamp: ts === undefined ? undefined : time(ts), totalCostUSD, modelUsage
})
const model = (inputTokens, cacheReadInputTokens, cacheCreationInputTokens, outputTokens, thinkingTokens, costUSD) =>
  ({ inputTokens, cacheReadInputTokens, cacheCreationInputTokens, outputTokens, thinkingTokens, costUSD })
const totals = row => [
  row.inputTokens, row.outputTokens, row.totalTokens, row.cacheReadTokens,
  row.cacheWriteTokens, row.reasoningTokens, row.cacheInputTokens
]
const breakdown = row => [row.freshInput, row.cacheRead, row.cacheWrite, row.visibleOutput, row.reasoning]
function checkpoint(id) {
  const matches = fs.readdirSync(ledger).map(name => {
    const file = path.join(ledger, name)
    return { file, state: JSON.parse(fs.readFileSync(file, 'utf8')) }
  }).filter(({ state }) => state.window.taskId === id)
  assert.equal(matches.length, 1)
  return matches[0]
}
function fakeStore(tasks, events = {}) {
  const writes = []
  const store = {
    list: () => tasks,
    readEvents: id => events[id] ?? [],
    transaction: fn => fn({
      list: () => tasks,
      get: id => tasks.find(t => t.id === id),
      update(id, patch) {
        writes.push(id)
        return Object.assign(tasks.find(t => t.id === id), patch)
      }
    })
  }
  return { store, writes }
}

const originalNow = Date.now
let now = 100_000
try {
  Date.now = () => now
  Object.assign(process.env, {
    HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, XDG_DATA_HOME: dir,
    CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome, AGENTDECK_DSH_SESSIONS_ROOT: path.join(dir, 'dsh')
  })
  fs.mkdirSync(sessions, { recursive: true })
  fs.mkdirSync(projects, { recursive: true })
  const source = fs.readFileSync('src/main/billing-native.cjs', 'utf8')
  fs.writeFileSync(helper, source)
  // Observe actual positional reads and JSON decoding inside each fresh node -e process.
  // Checkpoint validation may read the prefix and the last record without parsing either.
  const instrument = [
    '{',
    "  const fs = require('node:fs')",
    '  const trace = ' + JSON.stringify(trace),
    '  const read = fs.readSync, parse = JSON.parse',
    '  fs.readSync = function (fd, buffer, offset, length, position) {',
    "    if (Number.isInteger(position)) fs.appendFileSync(trace, position + ':' + length + '\\n')",
    '    return read.apply(this, arguments)',
    '  }',
    '  JSON.parse = function (text) {',
    '    const value = parse.apply(this, arguments)',
    "    if (value?.type) fs.appendFileSync(trace, text.includes('\\uFFFD') ? 'bad\\n' : 'record\\n')",
    '    return value',
    '  }',
    '}'
  ].join('\n')
  fs.writeFileSync(traced, instrument + '\n' + source)
  const ipc = { handlers: new Map(), calls: 0, directory: path.join(dir, 'app-profile') }
  globalThis.billingFixture = ipc
  await build({
    entryPoints: ['src/main/billing.ts', 'src/main/ipc/system.ts'], outdir: dir, entryNames: '[name]',
    bundle: true, platform: 'node', format: 'cjs', outExtension: { '.js': '.cjs' },
    plugins: [{ name: 'fake-electron', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fake-electron' }))
      builder.onLoad({ filter: /.*/, namespace: 'fake-electron' }, () => ({ contents: [
        'const fixture = globalThis.billingFixture',
        'export const app = { getPath(name) { if (name !== "userData") throw Error(name); fixture.calls++; return fixture.directory } }',
        'export const ipcMain = { handle: (name, fn) => fixture.handlers.set(name, fn), on() {} }',
        'export const BrowserWindow = {}, Notification = {}, dialog = {}'
      ].join('\n') }))
    } }]
  })
  const { readNativeUsage, createBillingReconciler } = require(path.join(dir, 'billing.cjs'))
  const { registerSystemIpc } = require(path.join(dir, 'system.cjs'))
  async function scan(t, parsed, start) {
    fs.writeFileSync(trace, '')
    const row = (await readNativeUsage([t], traced, profile))[t.id]
    const log = fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean)
    assert.equal(log.includes('bad'), false, 'UTF-8 must survive a block boundary')
    assert.equal(log.filter(entry => entry === 'record').length, parsed, 'unexpected replay of complete JSONL records')
    const reads = log.filter(entry => entry.includes(':')).map(entry => entry.split(':').map(Number))
    if (start !== undefined) assert.ok(reads.some(([pos]) => pos === start), 'missing positional read at ' + start)
    return { row, reads }
  }

  const short = task('short', 'codex')
  const shortSource = codexFile(short.sessionId)
  const initial = line(token(15, 100, 10, 25, 5, 2)) + line(token(20, 130, 20, 35, 9, 4))
  const next = Buffer.from(line(token(40, 200, 40, 55, 15, 10, { text: '界' + secret })))
  const split = next.indexOf(Buffer.from('界')) + 1
  fs.writeFileSync(shortSource, Buffer.concat([Buffer.from(initial), next.subarray(0, split)]))
  const first = await scan(short, 2, 0)
  assert.deepEqual(totals(first.row), [30, 10, 40, 10, 4, 2, 30])
  const { file: shortFile, state: before } = checkpoint(short.id)
  const offset = Buffer.byteLength(initial)
  assert.equal(before.provider, 'codex')
  assert.equal(before.sourcePath, shortSource)
  assert.ok(before.sourceIdentity && Number.isInteger(before.parserVersion) && Number.isFinite(before.mtime))
  assert.equal(before.window.runId, short.runId)
  assert.equal(before.window.providerSessionId, short.sessionId)
  assert.equal(before.offset, offset)
  assert.equal(before.size, offset + split)
  assert.equal(before.firstSegment.bytes, offset)
  assert.equal(before.firstSegment.digest, sha(initial))
  assert.equal(before.previousCumulativeUsage.inputTokens, 130)
  assert.equal(before.lastCompleteRecord.end, offset)
  assert.equal(before.lastCompleteRecord.digest, sha(line(token(20, 130, 20, 35, 9, 4))))
  const saved = fs.readFileSync(shortFile)
  fs.utimesSync(shortFile, 1, 1)
  assert.deepEqual((await scan(short, 0)).row, first.row)
  assert.deepEqual(fs.readFileSync(shortFile), saved)
  assert.equal(fs.statSync(shortFile).mtimeMs, 1000)
  fs.appendFileSync(shortSource, next.subarray(split, -1))
  assert.deepEqual(totals((await scan(short, 0, offset)).row), totals(first.row))
  assert.equal(checkpoint(short.id).state.offset, offset, 'a JSON object followed only by CR stays pending')
  fs.appendFileSync(shortSource, next.subarray(-1))
  const complete = await scan(short, 1, offset)
  assert.deepEqual(totals(complete.row), [100, 30, 130, 30, 10, 8, 100])
  assert.equal(checkpoint(short.id).state.offset, fs.statSync(shortSource).size)
  fs.appendFileSync(shortSource, next)
  assert.deepEqual(totals((await scan(short, 1, offset + next.length)).row), totals(complete.row))
  fs.writeFileSync(shortFile, '{')
  assert.deepEqual(totals((await scan(short, 4, 0)).row), totals(complete.row))
  const corrupt = checkpoint(short.id).state
  corrupt.previousCumulativeUsage.inputTokens = 999
  fs.writeFileSync(shortFile, JSON.stringify(corrupt))
  await scan(short, 4, 0)
  const { checksum, ...oldVersion } = checkpoint(short.id).state
  oldVersion.parserVersion--
  fs.writeFileSync(shortFile, JSON.stringify({ ...oldVersion, checksum: sha(JSON.stringify(oldVersion)) }))
  await scan(short, 4, 0)
  assert.equal(checkpoint(short.id).state.parserVersion, before.parserVersion)
  console.log('Codex byte offsets, short prefix, CRLF, partial tail, restart, checksum and parser version passed.')

  const large = task('large', 'codex')
  const largeSource = codexFile(large.sessionId)
  const block = 64 * 1024
  const prefix = '{"type":"user","text":"'
  const longLine = prefix + 'a'.repeat(block - 1 - prefix.length) + '界' + secret + '"}\r\n'
  const baseline = JSON.stringify(token(15, 100, 10, 25, 5, 2))
  const padded = baseline + ' '.repeat(2 * block - Buffer.byteLength(longLine) - baseline.length - 2) + '\r\n'
  const initialStep = line(token(20, 130, 20, 35, 9, 4))
  const body = longLine + padded + initialStep
  assert.equal(Buffer.byteLength(longLine + padded), 2 * block)
  fs.writeFileSync(largeSource, body)
  assert.equal((await scan(large, 3, 0)).row.totalTokens, 40)
  const last = line(token(25, 160, 25, 40, 10, 6))
  fs.appendFileSync(largeSource, last)
  const resumed = await scan(large, 1, Buffer.byteLength(body))
  assert.equal(resumed.row.totalTokens, 75)
  const oldBytes = resumed.reads.filter(([pos]) => pos < Buffer.byteLength(body)).reduce((sum, [, len]) => sum + len, 0)
  assert.ok(oldBytes < 12 * 1024, 'resume must not rescan the 128 KiB history')
  const previous = checkpoint(large.id).state
  const replacement = largeSource + '.new'
  fs.writeFileSync(replacement, body + last + line(token(30, 170, 28, 42, 10, 7)))
  fs.renameSync(replacement, largeSource)
  assert.equal((await scan(large, 5, 0)).row.totalTokens, 88)
  const replaced = checkpoint(large.id).state
  assert.notEqual(previous.sourceIdentity, replaced.sourceIdentity)
  assert.deepEqual(previous.firstSegment, replaced.firstSegment)
  const rewritten = fs.readFileSync(largeSource, 'utf8').replace('"input_tokens":100', '"input_tokens":110')
  fs.writeFileSync(largeSource, rewritten)
  fs.utimesSync(largeSource, 123, 123)
  assert.equal((await scan(large, 5, 0)).row.totalTokens, 78)
  assert.equal(checkpoint(large.id).state.sourceIdentity, replaced.sourceIdentity)
  fs.writeFileSync(largeSource, rewritten.replace('"text":"a', '"text":"b') + line(token(35, 190, 30, 42, 10, 7)))
  assert.equal((await scan(large, 6, 0)).row.totalTokens, 100)
  fs.truncateSync(largeSource, Buffer.byteLength(body))
  assert.equal((await scan(large, 3, 0)).row.totalTokens, 30)
  fs.writeFileSync(largeSource, body.replace('"input_tokens":130', '"input_tokens":140') + last)
  assert.equal((await scan(large, 4, 0)).row.totalTokens, 75)
  const oversized = task('oversized', 'codex')
  const oversizedSource = codexFile(oversized.sessionId)
  const bigRecord = line(token(20, 130, 20, 35, 9, 4, { text: secret.repeat(9000) }))
  fs.writeFileSync(oversizedSource, bigRecord)
  await scan(oversized, 1, 0)
  fs.appendFileSync(oversizedSource, last)
  const afterBigRecord = await scan(oversized, 1, Buffer.byteLength(bigRecord))
  assert.equal(afterBigRecord.row.totalTokens, 185)
  const verificationBytes = afterBigRecord.reads.filter(([pos]) => pos < Buffer.byteLength(bigRecord)).reduce((sum, [, len]) => sum + len, 0)
  assert.ok(verificationBytes < 12 * 1024, 'a large last record must not force replay of all old bytes')
  const foreignHeader = task('header', 'codex')
  fs.writeFileSync(codexFile(foreignHeader.sessionId), line({ type: 'session_meta', payload: { id: 'foreign' } }) + initialStep)
  assert.equal((await scan(foreignHeader, 1, 0)).row, undefined)
  console.log('Block boundaries, actual resume reads, replacement, rewrite, prefix, last record and truncation passed.')

  const blocked = path.join(dir, 'not-a-directory')
  fs.writeFileSync(blocked, 'fixture')
  const original = fs.readFileSync(shortSource)
  for (const dest of [undefined, blocked, path.join(codexHome, 'profile'), claudeHome]) {
    const rows = await readNativeUsage([short], helper, dest)
    assert.deepEqual(totals(rows.short), totals(complete.row))
  }
  assert.deepEqual(fs.readFileSync(shortSource), original)
  assert.deepEqual(fs.readdirSync(codexHome), ['sessions'])
  assert.deepEqual(fs.readdirSync(claudeHome), ['projects'])
  const locked = path.join(dir, 'locked.cjs')
  fs.writeFileSync(locked, "require('node:fs').renameSync = () => { throw Error('locked') }\n" + source)
  const intact = fs.readFileSync(shortFile)
  fs.appendFileSync(shortSource, line(token(40, 210, 45, 55, 15, 10)))
  assert.equal((await readNativeUsage([short], locked, profile)).short.totalTokens, 145)
  assert.deepEqual(fs.readFileSync(shortFile), intact)
  assert.equal(fs.readdirSync(ledger).some(name => name.endsWith('.tmp')), false)
  assert.equal((await scan(short, 1, original.length)).row.totalTokens, 145)
  console.log('Read-only CLI roots, unwritable profile and failed atomic replacement passed.')

  const claude = task('chat', 'claude')
  const chat = claudeFile(claude.sessionId)
  const id = 'private-message-id'
  const prior = { alpha: model(40, 20, 10, 15, 5, 1) }
  const msg = assistant(20, id, { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 2,
    cache_creation_input_tokens: 3, thinking_tokens: 1 })
  const beginning = [
    cost(15, 1, prior), msg, msg,
    assistant(25, 'other', { input_tokens: 5, output_tokens: 2 }),
    assistant(26, 'foreign', { input_tokens: 999 }, { sessionId: 'wrong-session' }),
    assistant(41, id, { input_tokens: 999 })
  ].map(line).join('')
  fs.writeFileSync(chat, beginning)
  const messages = (await scan(claude, 6, 0)).row
  assert.deepEqual(totals(messages), [20, 3, 23, 2, 3, 1, 15])
  assert.equal(messages.hasModelTotals, false)
  assert.equal(messages.costUsd, undefined)
  assert.equal(messages.version, '2.1.277')
  assert.deepEqual(Object.keys(checkpoint(claude.id).state.messages).sort(), [sha(id), sha('other')].sort())
  const update = line(assistant(30, id, { output_tokens: 7, thinking_tokens: 3 }))
  fs.appendFileSync(chat, update)
  assert.deepEqual(totals((await scan(claude, 1, Buffer.byteLength(beginning))).row), [20, 9, 29, 2, 3, 3, 15])
  const firstModels = { alpha: model(60, 25, 13, 25, 8, 2), beta: model(10, 0, 2, 5, 1, 0.5) }
  const modelLine = line(cost(undefined, 2.5, firstModels))
  fs.appendFileSync(chat, modelLine + modelLine)
  const scoped = (await scan(claude, 2, Buffer.byteLength(beginning + update))).row
  assert.equal(scoped.costUsd, 1.5)
  assert.equal(scoped.hasModelTotals, true)
  assert.deepEqual(totals(scoped), [40, 15, 55, 5, 5, 4, 40])
  assert.deepEqual(scoped.modelUsage, [
    { model: 'alpha', freshInput: 20, cacheRead: 5, cacheWrite: 3, visibleOutput: 7, reasoning: 3, totalTokens: 38, costUsd: 1 },
    { model: 'beta', freshInput: 10, cacheRead: 0, cacheWrite: 2, visibleOutput: 4, reasoning: 1, totalTokens: 17, costUsd: 0.5 }
  ])
  const nextModels = { beta: model(15, 2, 3, 9, 3, 0.75) }
  const updated = line(cost(35, 2.75, nextModels)) + line(cost(40, 2.75, { ...firstModels, ...nextModels }))
  fs.appendFileSync(chat, updated)
  const latest = (await scan(claude, 2, Buffer.byteLength(beginning + update + modelLine + modelLine))).row
  assert.deepEqual(totals(latest), [48, 19, 67, 7, 6, 6, 48])
  assert.equal(latest.costUsd, 1.75)
  assert.deepEqual(latest.modelUsage[0], scoped.modelUsage[0])
  assert.deepEqual(latest.modelUsage[1], {
    model: 'beta', freshInput: 15, cacheRead: 2, cacheWrite: 3, visibleOutput: 6, reasoning: 3, totalTokens: 29, costUsd: 0.75
  })
  assert.deepEqual((await scan(claude, 0)).row, latest)
  const claudeCheckpoint = checkpoint(claude.id)
  assert.equal(claudeCheckpoint.state.previousCumulativeUsage.costUsd, 2.75)
  fs.writeFileSync(claudeCheckpoint.file, 'null')
  assert.deepEqual((await scan(claude, 11, 0)).row, latest)
  for (const file of fs.readdirSync(ledger)) {
    const text = fs.readFileSync(path.join(ledger, file), 'utf8')
    for (const marker of [secret, id, ownerToken, 'content', 'input_tokens', 'totalCostUSD']) assert.equal(text.includes(marker), false)
  }
  const sparseModels = task('sparse-models', 'claude')
  const sparseFile = claudeFile(sparseModels.sessionId)
  fs.writeFileSync(sparseFile, line(cost(20, 0, { alpha: prior.alpha })))
  assert.equal((await scan(sparseModels, 1, 0)).row.cacheInputTokens, 70)
  fs.appendFileSync(sparseFile, line(cost(30, 1, { alpha: { inputTokens: 45, outputTokens: 17, thinkingTokens: 6 } })))
  const sparse = (await scan(sparseModels, 1)).row
  assert.deepEqual(totals(sparse), [75, 17, 92, 20, 10, 6, 70])
  assert.deepEqual(breakdown(sparse.modelUsage[0]), [45, 20, 10, 11, 6])
  console.log('Claude hashed message updates, inherited timestamp, per-model deltas, cache coverage and privacy passed.')

  const own = task('claim', 'codex')
  const execution = { runId: own.runId, turnId: 'turn-1' }
  const claimSource = codexFile(own.sessionId)
  const entries = [
    token(15, 100, 10, 25, 5, 2),
    token(20, 140, 20, 30, 5, 2, { sessionId: 'unrelated' }),
    token(21, 130, 20, 35, 9, 4, { execution }),
    token(22, 170, 30, 45, 11, 8, { execution: { ...execution, turnId: 'turn-2' } }),
    token(24, 190, 35, 50, 12, 9, { execution: { ...execution, runId: 'other-run' } }),
    token(30, 200, 40, undefined, undefined, 10, { execution }),
    token(41, 500, 80, 70, 20, 15)
  ]
  fs.writeFileSync(claimSource, entries.map(line).join(''))
  const byTurn = { ...own, turnId: 'turn-1' }
  assert.deepEqual(totals((await scan(byTurn, 7, 0)).row), [40, 15, 55, 10, 4, 3, 30])
  assert.deepEqual(totals((await scan({ ...byTurn, turnId: 'turn-2' }, 7, 0)).row), [40, 10, 50, 10, 2, 4, 40])
  assert.equal((await scan({ ...byTurn, runId: 'other-run' }, 7, 0)).row.totalTokens, 25)
  assert.equal((await scan({ ...byTurn, startedAt: 30 }, 7, 0)).row.totalTokens, 15)
  assert.equal((await scan({ ...byTurn, id: 'new-task' }, 7, 0)).row.totalTokens, 55)
  assert.equal((await scan(byTurn, 0)).row.totalTokens, 55)
  console.log('Task, run, turn, provider session, window and partial cache telemetry isolation passed.')

  const stale = {
    source: 'events', tokensReported: true, costReported: true, costUsd: 3, durationMs: 90, turns: 1,
    inputTokens: 900, outputTokens: 800, totalTokens: 1700, freshInput: 700, cacheRead: 200,
    cacheWrite: 0, visibleOutput: 700, reasoning: 100, cacheInputTokens: 900, modelUsage: scoped.modelUsage
  }
  own.usage = stale
  const final = { kind: 'final', ts: 31, execution }
  const resultEvent = { kind: 'usage', ts: 35, data: { input_tokens: 8, output_tokens: 999, durationMs: 25, costUsd: 9 } }
  const desktop = fakeStore([own, claude], { claim: [final], chat: [resultEvent] })
  const context = { store: desktop.store, agents: [], settings: {}, backends: new Map() }
  const injected = path.join(dir, 'injected')
  registerSystemIpc({ ...context, userDataDir: injected })
  assert.equal(ipc.calls, 0)
  const summary = ipc.handlers.get('analytics:summary')
  await summary(null, undefined)
  assert.equal(fs.readdirSync(path.join(injected, 'billing-checkpoints')).length, 2)
  assert.deepEqual(desktop.writes, ['claim', 'chat'])
  assert.deepEqual(breakdown(own.usage), [26, 10, 4, 12, 3])
  assert.equal(own.usage.cacheInputTokens, 30)
  assert.equal(own.usage.modelUsage, undefined)
  assert.equal(own.usage.durationMs, 90)
  assert.equal(own.usage.costUsd, 3)
  assert.deepEqual(breakdown(claude.usage), [35, 7, 6, 13, 6])
  assert.equal(claude.usage.costUsd, 1.75)
  assert.equal(claude.usage.durationMs, 25)
  assert.deepEqual(claude.usage.modelUsage, latest.modelUsage)
  assert.equal(claude.usage.totalTokens, latest.modelUsage.reduce((sum, m) => sum + m.totalTokens, 0))
  for (const row of [own.usage, claude.usage]) {
    assert.equal(row.source, 'native')
    for (const field of ['version', 'sourceFile', 'hasModelTotals']) assert.equal(field in row, false)
  }
  await summary(null, undefined)
  now += 3600_001
  await summary(null, undefined)
  assert.equal(desktop.writes.length, 2, 'equivalent arrays must not cause a write after cache expiry')
  fs.appendFileSync(chat, line(cost(40, 3, { beta: model(17, 3, 3, 10, 3, 1) })))
  await summary(null, undefined)
  assert.deepEqual(desktop.writes, ['claim', 'chat', 'chat'])
  assert.equal(claude.usage.totalTokens, 71)
  assert.equal(claude.usage.costUsd, 2)
  const priorUsage = claude.usage
  fs.renameSync(chat, chat + '.away')
  await summary(null, undefined)
  assert.equal(claude.usage, priorUsage)
  assert.equal(desktop.writes.length, 3)
  fs.renameSync(chat + '.away', chat)
  await summary(null, undefined)
  assert.equal(desktop.writes.length, 3)
  const chatSize = fs.statSync(chat).size
  fs.appendFileSync(chat, '{invalid}\n')
  await summary(null, undefined)
  assert.equal(claude.usage, priorUsage)
  assert.equal(desktop.writes.length, 3)
  fs.truncateSync(chat, chatSize)
  registerSystemIpc(context)
  assert.equal(ipc.calls, 1)
  await ipc.handlers.get('analytics:summary')(null, undefined)
  assert.equal(fs.readdirSync(path.join(ipc.directory, 'billing-checkpoints')).length, 2)
  assert.equal(desktop.writes.length, 3)
  console.log('IPC userData injection, production restart, append refresh, missing-source retention and idempotency passed.')

  const reused = task('reused', 'codex', 'same-session')
  const peer = { ...task('peer', 'codex', 'same-session'), status: 'running' }
  const retry = { ...task('retry', 'codex'), attempt: 1 }
  const fallback = task('fallback', 'codex')
  const opencode = task('open', 'opencode', reused.sessionId)
  const legacy = task('legacy', 'claude')
  const costOnly = task('cost-only', 'claude')
  const container = { ...task('container', 'codex'), meetingTaskRole: 'container' }
  const usage = { kind: 'usage', ts: 25, data: { input_tokens: 4, output_tokens: 3 } }
  const fake = fakeStore([reused, peer, retry, fallback, opencode, legacy, costOnly, container], {
    reused: [usage], retry: [usage], fallback: [
      usage, { ...usage, ts: 15 }, { ...usage, execution: { runId: 'different-run' } },
      { ...usage, data: { ...usage.data, usageSessionId: 'unrelated' } }
    ], legacy: [resultEvent], 'cost-only': [usage]
  })
  let calls = 0
  const reconcile = createBillingReconciler(fake.store, async rows => {
    calls++
    assert.deepEqual(rows.map(t => t.id), ['fallback', 'open', 'legacy', 'cost-only'])
    return {
      reused: { totalTokens: 999 }, retry: { totalTokens: 999 },
      open: { inputTokens: 15, outputTokens: 3, totalTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 1, reasoningTokens: 2 },
      legacy: { inputTokens: 10, outputTokens: 1, totalTokens: 11, cacheReadTokens: 0, reasoningTokens: 1 },
      'cost-only': { costUsd: 0 }
    }
  })
  const flight = reconcile()
  assert.equal(reconcile(), flight)
  await flight
  assert.equal(calls, 1)
  for (const t of [reused, retry, fallback]) {
    assert.equal(t.usage.source, 'events')
    assert.equal(t.usage.totalTokens, 7)
  }
  assert.equal(peer.usage, undefined)
  assert.equal(container.usage, undefined)
  assert.deepEqual(breakdown(opencode.usage), [4, 10, 1, 3, 2])
  assert.equal(opencode.usage.cacheInputTokens, 15)
  assert.equal(opencode.usage.totalTokens, 20)
  assert.deepEqual(breakdown(legacy.usage), [10, 0, 0, 998, 1])
  assert.equal(legacy.usage.totalTokens, 1009)
  assert.equal(legacy.usage.cacheInputTokens, 10)
  assert.equal(costOnly.usage.costReported, true)
  assert.equal(costOnly.usage.costUsd, 0)
  assert.equal(costOnly.usage.totalTokens, 7)
  const writes = fake.writes.length
  await createBillingReconciler(fake.store, async () => { throw Error('helper unavailable') })()
  assert.equal(fake.writes.length, writes)
  console.log('Single flight, shared session, retry, event fallback, zero cost and provider output conventions passed.')

  // A previously sole owner loses its native totals if another task claims the session.
  reused.usage = { ...reused.usage, source: 'native', totalTokens: 999 }
  await createBillingReconciler(fake.store, async () => ({}))()
  assert.equal(reused.usage.source, 'events')
  assert.equal(reused.usage.totalTokens, 7)

  const delayed = task('delayed', 'claude')
  const delayedFile = claudeFile(delayed.sessionId)
  const placeholder = line(assistant(25, 'first', { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0 }))
  fs.writeFileSync(delayedFile, placeholder.slice(0, -1))
  const partial = fakeStore([delayed], { delayed: [usage] })
  const refreshPartial = createBillingReconciler(partial.store, undefined, profile)
  await refreshPartial()
  assert.equal(delayed.usage.source, 'events')
  fs.appendFileSync(delayedFile, '\n')
  await refreshPartial()
  assert.equal(delayed.usage.source, 'native')
  assert.equal(delayed.usage.outputTokens, 3)
  fs.appendFileSync(delayedFile, line(assistant(30, 'first', { output_tokens: 8, thinking_tokens: 2 })))
  await refreshPartial()
  assert.deepEqual(breakdown(delayed.usage), [5, 0, 0, 6, 2])
  assert.equal(delayed.usage.totalTokens, 13)
  assert.deepEqual(partial.writes, ['delayed', 'delayed', 'delayed'])

  const pendingTasks = ['run', 'turn', 'owner', 'session', 'time', 'retrying', 'shared', 'usage', 'event'].map(id => task(id, 'codex'))
  const events = { turn: [{ kind: 'final', ts: 25, execution: { runId: 'run-turn', turnId: 'before' } }] }
  const pending = fakeStore(pendingTasks, events)
  pendingTasks.find(t => t.id === 'usage').usage = structuredClone(stale)
  let release
  const wait = new Promise(resolve => { release = resolve })
  const refresh = createBillingReconciler(pending.store, async rows => {
    assert.deepEqual(rows.find(t => t.id === 'turn').turnIds, ['before'])
    await wait
    return Object.fromEntries(rows.map(t => [t.id, { inputTokens: 20, outputTokens: 5, totalTokens: 25 }]))
  })()
  const byId = id => pendingTasks.find(t => t.id === id)
  byId('run').runId = 'new-run'
  events.turn[0].execution.turnId = 'after'
  byId('owner').executionOwner.token = 'another-owner'
  byId('session').sessionId = 'new-session'
  byId('time').startedAt++
  byId('retrying').attempt = 1
  pendingTasks.push({ ...task('share', 'codex', 'shared'), status: 'running' })
  byId('usage').usage.totalTokens++
  byId('event').eventCount++
  release()
  await refresh
  assert.deepEqual(pending.writes, [], 'a late result must not cross a changed claim or owner set')
  assert.equal(byId('usage').usage.totalTokens, stale.totalTokens + 1)
  console.log('Commit-time claim, turn, owner, provider, time, retry, event and snapshot checks passed.')
} finally {
  Date.now = originalNow
  delete globalThis.billingFixture
  fs.rmSync(dir, { recursive: true, force: true })
}
