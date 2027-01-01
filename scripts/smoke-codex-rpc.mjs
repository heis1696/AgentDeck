import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const out = path.join(root, 'out')
fs.mkdirSync(out, { recursive: true })
const scratch = fs.mkdtempSync(path.join(out, 'smoke-codex-rpc-'))
const home = path.join(scratch, 'profile')
const authHome = path.join(home, '.codex')
const authPath = path.join(authHome, 'auth.json')
const trace = path.join(scratch, 'trace.jsonl')
const fixture = path.join(scratch, 'codex.mjs')
fs.mkdirSync(authHome, { recursive: true })
fs.copyFileSync(path.join(root, 'scripts/fixtures/codex-rpc.mjs'), fixture)
if (process.platform !== 'win32') {
  fs.chmodSync(fixture, 0o700)
  fs.symlinkSync(fixture, path.join(scratch, 'codex'))
}
Object.assign(process.env, {
  USERPROFILE: home, CODEX_HOME: authHome, AGENTDECK_FAKE_CODEX_TRACE: trace, npm_config_offline: 'true',
  PATH: [scratch, path.dirname(process.execPath), process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32')]
    .filter(Boolean).join(path.delimiter)
})
for (const key of ['HOME', 'APPDATA', 'LOCALAPPDATA']) {
  process.env[key] = path.join(scratch, key)
  fs.mkdirSync(process.env[key])
}
for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'AGENTDECK_MCP_TOKEN']) delete process.env[key]

const bundle = path.join(scratch, 'entry.cjs')
await build({
  stdin: { resolveDir: root, contents: [
    'export * from "./src/main/backends/codex"',
    'export * from "./src/main/backends/codex/models"',
    'export * from "./src/main/backends/codex/approvals"',
    'export { codexRpcContextUsage } from "./src/main/backends/codex/compact"',
    'export * from "./src/main/backends/codex-rpc"',
    'export { parseCodexSessionLines } from "./src/main/backends/codex-session-reader"',
    'export * from "./src/main/subscriptions/provider-quota"',
    'export * from "./src/main/subscriptions/manager"',
    'export * from "./src/main/subscriptions/quota-http"',
    'export { resolveCli } from "./src/main/backends/cli-locator"'
  ].join('\n') },
  outfile: bundle, bundle: true, platform: 'node', format: 'cjs', external: ['electron']
})
const api = (await import(pathToFileURL(bundle).href)).default
const resolved = api.resolveCli('codex')
assert.equal(resolved?.origin, process.platform === 'win32' ? fixture : path.join(scratch, 'codex'))

const rows = () => fs.existsSync(trace)
  ? fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
const frames = (since = 0) => rows().slice(since).flatMap(row => row.frame ? [row.frame] : [])
const calls = (method, since = 0) => frames(since).filter(frame => frame.method === method)
const setMode = mode => { process.env.AGENTDECK_FAKE_CODEX_MODE = mode }
const backend = api.createCodexBackend()
const openConnections = new Set()
const track = connection => { openConnections.add(connection); return connection }
const waitFor = async (condition, label) => {
  const deadline = performance.now() + 4_000
  do {
    if (condition()) return
    await delay(10)
  } while (performance.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}
const guard = setTimeout(() => { throw new Error('Codex RPC smoke timed out') }, 30_000)

async function models() {
  setMode('models')
  assert.deepEqual(await api.fetchCodexEfforts(resolved), ['low'])
  assert.deepEqual(await api.fetchCodexEfforts(resolved, 'LATER'), ['high'])
  const before = rows().length
  assert.equal(await api.fetchCodexEfforts(resolved, 'missing'), null)
  assert.equal(calls('model/list', before).length, 5)
  setMode('repeat-page')
  const repeating = rows().length
  assert.equal(await api.fetchCodexEfforts(resolved, 'missing'), null)
  assert.equal(calls('model/list', repeating).length, 2)
  const cached = rows().length
  assert.deepEqual(await Promise.all([
    api.resolveCodexReasoningEfforts('later'), api.resolveCodexReasoningEfforts('LATER')
  ]), [['high'], ['high']])
  assert.deepEqual(await api.resolveCodexReasoningEfforts('Later'), ['high'])
  assert.equal(calls('model/list', cached).length, 2)
  console.log('✓ model/list paging, default, cache and single flight')
}

const idPayload = Buffer.from(JSON.stringify({ email: 'local@example.test' })).toString('base64url')
const auth = { auth_mode: 'chatgpt', tokens: { account_id: 'workspace-fixture', access_token: 'fixture-access', id_token: `a.${idPayload}.z` } }
const writeAuth = () => fs.writeFileSync(authPath, JSON.stringify(auth))
const baseAccount = { id: 'fixture', provider: 'codex', source: 'local-cli', label: 'Local', sourcePath: authPath,
  email: 'LOCAL@example.test', accountId: auth.tokens.account_id, accessToken: auth.tokens.access_token }
const observedAt = Date.UTC(2026, 11, 28)
const httpBody = { rate_limit: { primary_window: { used_percent: 90, limit_window_seconds: 18_000 } } }
let httpCalls = 0
const request = async (_label, _url, options) => {
  assert.equal(options.headers['ChatGPT-Account-Id'], auth.tokens.account_id)
  httpCalls++
  return new Response(JSON.stringify(httpBody))
}
const readQuota = (account = baseAccount) => api.fetchProviderQuota(account, { observedAt, request, refreshToken: async () => false })

async function quota() {
  writeAuth()
  setMode('quota-native')
  const initial = rows().length
  const native = await readQuota()
  assert.deepEqual(native.windows.map(window => [window.id, window.usedPercent]), [
    ['codex-5h', 25], ['codex-weekly', 73], ['codex-native-reserve-codex-5h', 31]
  ])
  assert.equal(native.windows[0].resetAt, 1798550400000)
  assert.equal(native.credits.remaining, '$3.00')
  assert.equal(native.plan, 'Plus')
  assert.equal(httpCalls, 0)
  assert.deepEqual(calls('account/read', initial).map(frame => frame.params), [{ refreshToken: false }])

  const before = rows().length
  for (const alternate of [
    { source: 'oauth' }, { source: 'manual' }, { source: 'cliproxy' }, { sourcePath: path.join(scratch, 'elsewhere', 'auth.json') },
    { accessToken: 'wrong-draft-token' }, { email: undefined }
  ]) {
    assert.equal((await readQuota({ ...baseAccount, ...alternate })).windows[0].usedPercent, 90)
  }
  assert.equal(rows().length, before, 'managed, mismatched token or unrelated path started a CLI')

  setMode('quota-wrong-email')
  assert.equal((await readQuota()).windows[0].usedPercent, 90)
  assert.equal(calls('account/rateLimits/read', before).length, 0)
  setMode('quota-unsupported')
  assert.equal((await readQuota()).windows[0].usedPercent, 90)
  const fallbackCalls = httpCalls
  setMode('quota-wrong-workspace')
  await assert.rejects(readQuota(), /未确认读取结果/)
  setMode('quota-swap')
  await assert.rejects(readQuota(), /凭据在读取期间已变更/)
  writeAuth()
  setMode('quota-uncertain')
  await assert.rejects(readQuota(), /未确认读取结果/)
  assert.equal(httpCalls, fallbackCalls, 'unconfirmed native result retried against another endpoint')

  setMode('quota-limit')
  let now = observedAt
  const manager = new api.SubscriptionManager({
    storageDir: scratch, homedir: home, now: () => now,
    fetchFn: async () => { throw new Error('HTTP must not bypass the native 429') }
  })
  const generation = manager.list().find(account => account.provider === 'codex')
  const limited = rows().length
  const [refresh, joined] = await Promise.all([manager.refreshQuota(generation.id), manager.refreshQuota(generation.id)])
  assert.equal(refresh[0].staleReason, 'rate-limited')
  assert.equal(refresh[0].retryAt, observedAt + 20_000)
  assert.deepEqual(refresh, joined)
  assert.equal(calls('account/rateLimits/read', limited).length, 1)
  now += 19_999
  await manager.refreshQuota(generation.id)
  assert.equal(calls('account/rateLimits/read', limited).length, 1)
  now++
  setMode('quota-native')
  const recovered = await manager.refreshQuota(generation.id)
  assert.equal(recovered[0].quota.windows[0].usedPercent, 25)
  assert.equal(recovered[0].retryAt, undefined)
  console.log('✓ native quota normalization, account/path isolation, uncertain transport and shared cooldown')
}

function approvalsHarness() {
  const turns = [], permissions = [], events = [], sessionIds = [], usage = []
  let launch
  let promptWrites = 0
  return { turns, permissions, events, sessionIds, usage, get launch() { return launch }, get promptWrites() { return promptWrites },
    channel: {
      onEvent: (event, stamp) => events.push({ event, stamp }),
      onTurnEnd: (result, stamp) => turns.push({ result, stamp }),
      onSessionId: (id, stamp) => sessionIds.push({ id, stamp }),
      onContextUsage: (patch, stamp) => usage.push({ patch, stamp }),
      onPermission: (request, stamp) => new Promise(resolve => permissions.push({ request, stamp, resolve })),
      onLaunch: handle => { launch = handle },
      onInitialPromptWrite: () => { promptWrites++ }
    }
  }
}
const stamp = seq => ({ id: 'host-' + seq, seq })
const start = (prompt, h, options = {}) => backend.start({
  mode: 'code', workdir: scratch, events: h.channel, prompt, codexControlled: true, turn: stamp(1), ...options
})

async function controlled() {
  setMode('controlled')
  const h = approvalsHarness()
  const before = rows().length
  const starting = start('early', h, {
    model: 'default', thinking: 'low', systemPrompt: 'offline developer instructions',
    autoCompact: { mode: 'on', threshold: 73, tokenLimit: 120_000 },
    mcpEndpoint: { serverName: 'agentdeck', url: 'https://agentdeck.example.test/fake', token: 'fixture-mcp' },
    extraMcpServers: [{ name: 'extra', transport: { type: 'http', url: 'https://extra.example.test/fake',
      headers: { Authorization: 'Bearer fixture-extra' } } }]
  })
  await waitFor(() => h.permissions.length === 1, 'early approval')
  const early = h.permissions[0]
  assert.deepEqual(early.stamp, stamp(1))
  assert.equal(early.request.requestId, 101)
  assert.equal(early.request.options[0].response.scope, 'once')
  early.resolve({ decision: 'allow', optionId: 'accept' })
  const session = track(await starting)
  assert.equal(session.sessionId, 'rpc-thread')
  assert.deepEqual(h.sessionIds, [{ id: 'rpc-thread', stamp: stamp(1) }])
  assert.equal(h.promptWrites, 1)
  assert.equal(h.turns[0].result.delivery, 'accepted')
  const launch = rows().slice(before).find(row => row.args)
  assert.equal(launch.mcpToken, 'fixture-mcp')
  assert.equal(launch.extraToken, 'fixture-extra')
  assert.ok(launch.args.some(arg => arg.includes('developer_instructions')))
  assert.ok(launch.args.some(arg => arg.includes('bearer_token_env_var')))
  assert.ok(launch.args.every(arg => !arg.includes('fixture-mcp') && !arg.includes('fixture-extra')))
  assert.equal(calls('thread/start', before)[0].params.approvalPolicy, 'on-request')
  assert.equal(calls('thread/start', before)[0].params.sandbox, 'read-only')
  assert.deepEqual(calls('thread/start', before)[0].params.config, {
    model_reasoning_effort: 'low', model_post_turn_compact_threshold_percent: 73, model_auto_compact_token_limit: 120_000
  })
  assert.equal(h.turns[0].result.response, '回合 😀 early')

  const replacing = session.send('replace', stamp(2))
  await waitFor(() => h.permissions.length === 3, 'replacement approval')
  const original = h.permissions[1], replacement = h.permissions[2]
  assert.equal(original.request.connectionSignal.aborted, true)
  assert.equal(original.request.connectionId, early.request.connectionId)
  original.resolve({ decision: 'allow' })
  replacement.resolve({ decision: 'always', optionId: 'accept', scope: 'forever' })
  await replacing
  assert.deepEqual(frames(before).filter(frame => frame.id === 102 && !frame.method), [{ id: 102, result: { decision: 'cancel' } }])

  const scopes = session.send('scopes', stamp(3))
  await waitFor(() => h.permissions.length === 6, 'scoped approvals')
  const [file, permissions, question] = h.permissions.slice(3)
  assert.deepEqual([file, permissions, question].map(entry => entry.stamp), [stamp(3), stamp(3), stamp(3)])
  file.resolve({ decision: 'allow', optionId: 'does-not-match' })
  permissions.resolve({ decision: 'allow' })
  question.resolve({ decision: 'answer', optionId: 'answer', answers: { q: 'yes' } })
  await scopes
  const response = id => frames(before).find(frame => frame.id === id && !frame.method)
  assert.equal(response(104).error.code, -32602)
  assert.equal(response(105).error.code, -32602)
  assert.deepEqual(response(106).result, { decision: 'decline' })
  assert.deepEqual(response(107).result, { permissions: { network: { enabled: false } }, scope: 'turn' })
  assert.deepEqual(response(108).result, { answers: { q: { answers: ['yes'] } } })
  assert.deepEqual(response(109).result, { answers: {} })
  assert.equal(response(110).error.code, -32601)

  for (const [index, text, id] of [[4, 'resolved', 103], [5, 'close-turn', 111]]) {
    const sending = session.send(text, stamp(index))
    await waitFor(() => h.permissions.length === index + 3, text)
    const held = h.permissions.at(-1)
    await waitFor(() => held.request.connectionSignal.aborted, text + ' revocation')
    held.resolve({ decision: 'allow' })
    await sending
    assert.equal(response(id), undefined)
  }
  const refused = rows().length
  await assert.rejects(session.send('unsupported', stamp(6), { thinking: 'high' }), { delivery: 'not_sent' })
  assert.equal(calls('turn/start', refused).length, 0)

  const pending = assert.rejects(session.send('cancel', stamp(7)), { delivery: 'accepted' })
  await waitFor(() => h.permissions.length === 9, 'cancel approval')
  const held = h.permissions.at(-1)
  await session.stop()
  await pending
  assert.equal(held.request.connectionSignal.aborted, true)
  held.resolve({ decision: 'allow' })
  assert.equal(response('cancel-approval'), undefined)
  assert.equal(calls('turn/interrupt', before).length, 1)
  assert.deepEqual(h.turns.map(entry => entry.stamp), [1, 2, 3, 4, 5, 7].map(stamp))
  await assert.rejects(session.send('after-stop', stamp(8)), { delivery: 'not_sent' })

  const resuming = approvalsHarness()
  const resumed = track(await start('resumed', resuming, { resumeSessionId: 'same-thread' }))
  assert.equal(resumed.sessionId, 'same-thread')
  const disconnect = assert.rejects(resumed.send('disconnect', stamp(2)), { delivery: 'accepted' })
  await waitFor(() => resuming.permissions.length === 1, 'disconnect approval')
  await disconnect
  assert.equal(resuming.permissions[0].request.connectionSignal.aborted, true)
  resuming.permissions[0].resolve({ decision: 'allow' })
  assert.equal(response('disconnect-approval'), undefined)
  console.log('✓ controlled lifecycle, MCP injection, turn ownership, typed replies, revocation and interrupt')
}

async function limitsAndFailures() {
  const from = rows().length
  for (const mode of ['boot-fail', 'unknown-version', 'wrong-policy', 'wrong-reviewer', 'wrong-resume']) {
    setMode(mode)
    await assert.rejects(start('must not write', approvalsHarness(), mode === 'wrong-resume' ? { resumeSessionId: 'expected' } : {}),
      { delivery: 'not_sent' })
  }
  assert.equal(calls('turn/start', from).length, 0)
  setMode('controlled')
  await assert.rejects(start('exit-before-ack', approvalsHarness()), { delivery: 'uncertain' })
  await assert.rejects(start('fork', approvalsHarness(), { forkFromSessionId: 'unsupported' }), { delivery: 'not_sent' })
  await assert.rejects(start('preset', approvalsHarness(), { connection: { name: 'preset' } }), { delivery: 'not_sent' })
  assert.ok(rows().slice(from).every(row => row.args?.[0] !== 'exec'))

  setMode('frame-limit')
  const oversize = track(new api.CodexRpcConnection(resolved))
  await assert.rejects(oversize.initialize(), /入站帧超过上限/)
  await oversize.close()

  setMode('hang')
  const rpc = track(new api.CodexRpcConnection(resolved))
  await rpc.initialize()
  await assert.rejects(rpc.request('huge', { body: 'x'.repeat(api.CODEX_RPC_MAX_FRAME_BYTES) }), { delivery: 'not_sent' })
  const timed = Array.from({ length: api.CODEX_RPC_MAX_IN_FLIGHT }, () =>
    assert.rejects(rpc.request('hang', {}, { timeoutMs: 150 }), { delivery: 'uncertain' }))
  await assert.rejects(rpc.request('too-many'), { delivery: 'not_sent' })
  await Promise.all(timed)
  await assert.rejects(rpc.request('crash', {}, { timeoutMs: 2_000 }),
    error => error.delivery === 'uncertain' && /Codex RPC (退出|stdout 已关闭)/.test(error.message))
  await rpc.close()

  const sent = []
  const wire = new AbortController()
  const mock = { wireSignal: wire.signal, canWrite: true, reply: (id, result) => sent.push({ id, result }) }
  const approvals = new api.CodexApprovals(mock, 30)
  const h = approvalsHarness()
  approvals.request('item/commandExecution/requestApproval', { turnId: 'turn', command: 'fake' }, 12, h.channel, 'turn')
  await waitFor(() => h.permissions[0]?.request.connectionSignal.aborted, 'permission timeout')
  h.permissions[0].resolve({ decision: 'allow' })
  await delay(10)
  assert.deepEqual(sent, [{ id: 12, result: { decision: 'decline' } }])
  wire.abort()
  console.log('✓ fail-closed controlled startup, transmission evidence, frames, in-flight and permission timeout')
}

const compactedUsage = {
  usedTokens: 128, inputTokens: 120, cacheReadTokens: 40, outputTokens: 8, reasoningTokens: 2,
  maxTokens: 32_000, maxTokensSource: 'provider'
}

async function controlledCompaction() {
  setMode('compact-live')
  const h = approvalsHarness()
  const launched = rows().length
  const session = track(await start('context-monitor', h))
  assert.equal(Object.hasOwn(calls('thread/start', launched)[0].params, 'config'), false)
  assert.deepEqual(h.usage, [
    { patch: { usedTokens: 315, inputTokens: 300, cacheReadTokens: 100, outputTokens: 15, reasoningTokens: 4,
      maxTokens: 32_000, maxTokensSource: 'provider' }, stamp: stamp(1) },
    { patch: { compactEvent: true }, stamp: stamp(1) }
  ])
  assert.deepEqual(h.events.filter(entry => entry.event.kind === 'status').map(entry => [entry.event.text, entry.stamp]), [
    ['✦ Codex 正在压缩会话上下文…', stamp(1)], ['✦ Codex 已压缩会话上下文', stamp(1)]
  ])

  const before = rows().length
  const normal = session.send('early', stamp(2))
  await waitFor(() => h.permissions.length === 1, 'active turn while compacting')
  assert.equal((await session.compact()).ok, false)
  assert.equal(calls('thread/compact/start', before).length, 0)
  h.permissions[0].resolve({ decision: 'allow', optionId: 'accept' })
  await normal

  const compress = session.compact('fixture summary instructions')
  assert.equal((await session.compact()).ok, false)
  await assert.rejects(session.send('blocked during compaction', stamp(3)), { delivery: 'not_sent' })
  assert.deepEqual(await compress, { ok: true, contextUsage: { ...compactedUsage, compactEvent: true } })
  assert.deepEqual(calls('thread/compact/start', before).map(frame => frame.params), [{ threadId: 'rpc-thread' }])
  assert.equal(h.turns.length, 2)
  assert.deepEqual(h.usage.slice(2), [{ patch: { compactEvent: true }, stamp: undefined }, { patch: compactedUsage, stamp: undefined }])
  assert.ok(h.events.some(entry => entry.event.text === '✦ Codex 压缩将使用 CLI 默认指令'))

  assert.deepEqual(await session.compact(), { ok: false, error: 'compact failed' })
  assert.deepEqual(await session.compact(), { ok: true, contextUsage: { compactEvent: true } })
  assert.deepEqual(await session.compact(), { ok: true, contextUsage: { ...compactedUsage, compactEvent: true } })
  assert.deepEqual(await session.compact(), { ok: false, error: 'compact error' })
  assert.deepEqual(await session.compact(), { ok: false, error: 'compact rejected' })
  assert.deepEqual(await session.compact(), { ok: false, error: 'Codex 上下文压缩已中断' })
  assert.equal(h.usage.filter(row => row.patch.compactEvent).length, 4)
  assert.deepEqual(await session.compact(), { ok: false, error: 'compact turn failed after item' })
  await session.send('after compact', stamp(3))
  assert.equal(h.turns.at(-1).result.response, '回合 😀 after compact')
  await session.close()
  assert.equal((await session.compact()).ok, false)

  setMode('compact-disconnect')
  const disconnect = track(await start('before disconnect', approvalsHarness()))
  const disconnected = await disconnect.compact()
  assert.equal(disconnected.ok, false)
  assert.match(disconnected.error, /Codex RPC (退出|stdout 已关闭)/)

  setMode('compact-timeout')
  const previousTimeout = process.env.AGENTDECK_CODEX_COMPACT_TIMEOUT_MS
  process.env.AGENTDECK_CODEX_COMPACT_TIMEOUT_MS = '200'
  try {
    const timeout = track(await start('before timeout', approvalsHarness()))
    assert.deepEqual(await timeout.compact(), { ok: false, error: 'Codex 上下文压缩超时' })
    assert.equal((await timeout.compact()).ok, false)
  } finally {
    if (previousTimeout === undefined) delete process.env.AGENTDECK_CODEX_COMPACT_TIMEOUT_MS
    else process.env.AGENTDECK_CODEX_COMPACT_TIMEOUT_MS = previousTimeout
  }
  console.log('✓ controlled context monitoring and compact success, turn/item fallbacks, busy guards, error, disconnect and timeout')
}

async function offlineCompaction() {
  setMode('compact-offline')
  const before = rows().length
  const usage = []
  const options = { sessionId: 'offline-thread', workdir: scratch, model: 'default', onContextUsage: patch => usage.push(patch) }
  assert.equal((await backend.compactSession({ ...options, sessionId: ' ' })).ok, false)
  assert.equal(rows().length, before)
  const patch = { ...compactedUsage, model: 'default' }
  assert.deepEqual(await backend.compactSession(options), { ok: true, contextUsage: { ...patch, compactEvent: true } })
  assert.deepEqual(usage, [{ compactEvent: true }, patch])
  assert.deepEqual(frames(before).map(frame => frame.method), ['initialize', 'initialized', 'thread/resume', 'thread/compact/start'])
  assert.deepEqual(calls('thread/resume', before)[0].params, { threadId: 'offline-thread', cwd: scratch, model: 'default' })
  assert.deepEqual(calls('thread/compact/start', before)[0].params, { threadId: 'offline-thread' })
  const pid = rows()[before].pid
  await waitFor(() => {
    try { process.kill(pid, 0); return false }
    catch (error) { if (error.code === 'ESRCH') return true; throw error }
  }, 'short-lived compaction process exit')
  console.log('✓ offline compaction initializes, resumes, reports usage and closes its transport')
}

function rolloutCompaction() {
  const compacted = { type: 'compacted' }
  const event = { type: 'event_msg', payload: { type: 'context_compacted' } }
  const usage = { last_token_usage: { input_tokens: 120, cached_input_tokens: 40, output_tokens: 8, reasoning_output_tokens: 2 },
    model_context_window: 32_000 }
  const legacyUsage = { type: 'event_msg', payload: { type: 'token_count', info: usage } }
  const parse = (...lines) => api.parseCodexSessionLines(lines.map(line => JSON.stringify(line)))
  for (const lines of [[compacted], [event], [compacted, event], [event, compacted]]) {
    assert.deepEqual(parse(...lines), { compactions: 1 })
  }
  assert.deepEqual(parse(compacted, event, legacyUsage, event, compacted), { compactions: 2 })
  assert.deepEqual(parse(compacted, { type: 'response_item', payload: { type: 'message' } }, event), { compactions: 2 })
  assert.deepEqual(parse({ type: 'token_usage_record', payload: usage },
    { type: 'item_completed', payload: { item: { type: 'contextCompaction' } } },
    { type: 'item_completed', item: { type: 'contextCompaction' } }), { compactions: 2 })
  const item = { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'ContextCompaction' } } }
  const estimate = { input_tokens: 0, output_tokens: 0, total_tokens: 85 }
  assert.deepEqual(parse(legacyUsage, compacted, { type: 'turn_context', payload: { model: 'default' } },
    { type: 'world_state' }, { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: estimate } } }, item), { compactions: 1 })
  assert.equal(api.codexRpcContextUsage({ tokenUsage: { total: { totalTokens: 5_000 } } }), undefined)
  assert.equal(api.codexRpcContextUsage({ tokenUsage: { last: estimate } }), undefined)
  console.log('✓ legacy rollout marker deduplication and newer token and item records')
}

async function compactConfigOverrides() {
  setMode('controlled')
  const h = approvalsHarness()
  const resumeFrom = rows().length
  const resumed = track(await start('controlled resume with post-turn compaction disabled', h, {
    resumeSessionId: 'rpc-thread', autoCompact: { mode: 'off' }
  }))
  assert.deepEqual(calls('thread/resume', resumeFrom)[0].params.config, { model_post_turn_compact_threshold_percent: 0 })
  assert.deepEqual(h.usage, [{ patch: { clearAutoCompactThreshold: true }, stamp: stamp(1) }])
  await resumed.close()

  setMode('exec-regression')
  const execFrom = rows().length
  const session = track(await start('exec percent only', approvalsHarness(), {
    codexControlled: false, autoCompact: { mode: 'on', threshold: 100 }, systemPrompt: 'fixture exec instructions'
  }))
  await session.send('exec keeps post-turn threshold on resume', stamp(2))
  track(await start('exec percent and token limit', approvalsHarness(), {
    codexControlled: false, autoCompact: { mode: 'on', threshold: 1, tokenLimit: 9_999 }
  }))
  track(await start('exec off', approvalsHarness(), { codexControlled: false, autoCompact: { mode: 'off' } }))
  const launches = rows().slice(execFrom).filter(row => row.args)
  const overrides = args => args.filter((arg, index) => index > 0 && args[index - 1] === '-c')
  assert.deepEqual(launches.map(row => overrides(row.args)), [
    ['developer_instructions="fixture exec instructions"', 'model_post_turn_compact_threshold_percent=100'],
    ['developer_instructions="fixture exec instructions"', 'model_post_turn_compact_threshold_percent=100'],
    ['model_post_turn_compact_threshold_percent=1', 'model_auto_compact_token_limit=9999'],
    ['model_post_turn_compact_threshold_percent=0']
  ])
  console.log('✓ native Codex compaction config on controlled start/resume and exec start/resume')
}

async function execRegression() {
  setMode('exec-regression')
  const h = approvalsHarness()
  const before = rows().length
  const session = track(await start('exec start', h, { codexControlled: false }))
  await session.send('exec follow-up', stamp(2))
  const fork = track(await start('exec fork', h, { codexControlled: undefined, forkFromSessionId: session.sessionId }))
  assert.equal(fork.sessionId, 'forked-thread')
  assert.equal(session.sessionId, 'exec-thread')
  const launches = rows().slice(before).filter(row => row.args)
  assert.deepEqual(launches.map(row => row.args.slice(0, 3)), [
    ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox'],
    ['exec', 'resume', 'exec-thread'], ['exec', 'fork', 'exec-thread']
  ])
  assert.deepEqual(rows().slice(before).filter(row => row.execPrompt).map(row => row.execPrompt),
    ['exec start', 'exec follow-up', 'exec fork'])
  assert.deepEqual(h.turns.map(row => row.result.response), ['exec reply', 'exec reply', 'exec reply'])
  assert.equal(h.permissions.length, 0)
  const compactFrom = rows().length
  assert.equal((await session.compact()).ok, true)
  assert.deepEqual(calls('thread/compact/start', compactFrom)[0].params, { threadId: 'exec-thread' })
  assert.equal(h.usage.some(row => row.patch.compactEvent === true), true)
  console.log('✓ default exec, resume, fork and short-lived compaction')
}

try {
  await models()
  await quota()
  await controlled()
  await controlledCompaction()
  await offlineCompaction()
  rolloutCompaction()
  await compactConfigOverrides()
  await limitsAndFailures()
  await execRegression()
} finally {
  clearTimeout(guard)
  await Promise.allSettled([...openConnections].map(connection => connection.close()))
}
