import { build } from 'esbuild'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-opencode-server.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/opencode-server.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { createOpencodeServerBackend, OpencodeServerClient } = await import(pathToFileURL(outfile).href)
const wrapperOutfile = path.join(root, 'out', 'smoke-opencode-wrapper.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/opencode.ts')], outfile: wrapperOutfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { createOpencodeBackend } = await import(pathToFileURL(wrapperOutfile).href)

const calls = []
const seenAfter = []
let eventCount = 0
const wireEvents = [
  { id: 'permission-1', type: 'permission.asked', properties: { sessionID: 'ses-smoke', id: 'per-smoke', permission: 'file.read', patterns: ['*'], metadata: {} } },
  { id: 'reasoning-1', type: 'message.part.updated', properties: { sessionID: 'ses-smoke', part: { id: 'r1', type: 'reasoning', text: 'thinking' } } },
  { id: 'text-1', type: 'message.part.delta', properties: { sessionID: 'ses-smoke', field: 'text', delta: 'server-ok' } },
  { id: 'usage-1', type: 'message.part.updated', properties: { sessionID: 'ses-smoke', part: { id: 's1', type: 'step-finish', cost: 0.25, tokens: { total: 9, input: 4, output: 3, reasoning: 2 } } } },
  { id: 'compact-1', type: 'session.compacted', properties: { sessionID: 'ses-smoke' } },
  { id: 'fork-1', type: 'session.fork', properties: { sessionID: 'ses-smoke', childID: 'ses-child' } },
  { id: 'idle-1', type: 'session.idle', properties: { sessionID: 'ses-smoke' } }
]

const fakeFetch = async (input, init = {}) => {
  const url = new URL(input)
  calls.push({ method: init.method ?? 'GET', path: url.pathname, body: init.body ? JSON.parse(init.body) : undefined })
  if (url.pathname === '/global/health') return new Response(JSON.stringify({ healthy: true, version: '1.14.46' }))
  if (url.pathname === '/session' && init.method === 'POST') return new Response(JSON.stringify({ id: 'ses-smoke' }))
  if (url.pathname === '/session/ses-smoke/prompt_async') {
    return new Response(null, { status: 204 })
  }
  if (url.pathname === '/event') {
    const body = wireEvents.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
    seenAfter.push(url.searchParams.get('after'))
    await new Promise((resolve) => setTimeout(resolve, 25))
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  }
  if (url.pathname === '/session/ses-smoke/message') return new Response('[]')
  if (url.pathname === '/permission/per-smoke/reply') return new Response('true')
  if (url.pathname === '/session/ses-smoke' && init.method === 'DELETE') return new Response('true')
  if (url.pathname === '/session/ses-smoke/abort') return new Response('true')
  throw new Error(`unexpected ${init.method ?? 'GET'} ${url.pathname}`)
}

const backend = createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch })
const unicodeDir = 'D:/用户/任务 %20'
const unicodeClient = new OpencodeServerClient({ baseUrl: 'http://fake', directory: unicodeDir, fetch: async (url, init) => {
  assert.equal(decodeURIComponent(init.headers.get('x-opencode-directory')), unicodeDir)
  assert.equal(new URL(url).searchParams.get('directory'), unicodeDir)
  return new Response('true')
} })
await unicodeClient.summarize('ses-unicode', unicodeDir, 'provider/model')
let versionRejected = false
try {
  await createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: async () => new Response(JSON.stringify({ version: '2.0.0' })) }).start({ prompt: 'x', workdir: 'D:/smoke', mode: 'build', events: { onEvent: () => {}, onTurnEnd: () => {} } })
} catch (error) { versionRejected = /Unsupported OpenCode server version/.test(String(error)) }
if (!versionRejected) throw new Error('incompatible server version did not fail loudly')
const events = []
let ended
const session = await backend.start({
  prompt: 'hello', workdir: unicodeDir, mode: 'build',
  events: {
    onEvent: (event) => events.push(event),
    onPermission: async request => {
      if (request.options.map(o => o.response.decision).join(',') !== 'once,reject') throw new Error('default permission must offer once and reject only')
      return { decision: 'allow', optionId: 'once' }
    },
    onTurnEnd: (result) => { ended = result }
  }
})
if (session.sessionId !== 'ses-smoke' || session.turnScoped !== true || !ended?.ok || ended.response !== 'server-ok') throw new Error('server turn did not complete')
if (!events.some((event) => event.type === 'reasoning.delta' && event.durability === 'live')) throw new Error('reasoning event mapping failed')
if (!events.some((event) => event.kind === 'usage' && event.data?.totalTokens === 9 && event.data?.costUsd === 0.25)) throw new Error('usage event mapping failed')
if (!events.some((event) => event.type === 'session.compacted')) throw new Error('compaction event mapping failed')
if (!events.some((event) => event.type === 'session.fork')) throw new Error('fork event mapping failed')
if (!events.some((event) => event.kind === 'final' && event.text === 'server-ok')) throw new Error('final event mapping failed')
await session.stop()
const deletesBeforeDetach = calls.filter((call) => call.method === 'DELETE').length
await session.detach()
if (calls.filter((call) => call.method === 'DELETE').length !== deletesBeforeDetach) throw new Error('detach deleted the resumable server session')
let resumedEnded
const resumed = await backend.start({
  prompt: 'resume safely', workdir: 'D:/smoke', mode: 'build', resumeSessionId: session.sessionId,
  events: { onEvent() {}, onTurnEnd: (result) => { resumedEnded = result } }
})
if (!resumedEnded?.ok || resumed.sessionId !== session.sessionId) throw new Error('detached server session could not resume')
if (calls.filter((call) => call.path === '/session' && call.method === 'POST').length !== 1) throw new Error('resume created a replacement session instead of reusing the durable id')
await resumed.close()
if (!calls.some((call) => call.method === 'POST' && call.path.endsWith('/abort'))) throw new Error('interrupt endpoint was not called')
if (!calls.some((call) => call.method === 'DELETE' && call.path === '/session/ses-smoke')) throw new Error('close endpoint was not called')
if (!calls.some((call) => call.method === 'POST' && call.path.endsWith('/reply'))) throw new Error('permission reply endpoint was not called')
if (!seenAfter.length || seenAfter.some((value) => value === null)) throw new Error('SSE after cursor was not supplied')
console.log('✓ OpenCode server session, permission, event mapping, detach/resume, interrupt/close and SSE cursor')

wireEvents[0].properties.options = [
  { optionId: 'once', response: { decision: 'allow' } },
  { optionId: 'always', response: { decision: 'always' } },
  { optionId: 'deny', response: { decision: 'deny' } },
  { optionId: 'reject', response: { decision: 'reject' } }
]
for (const [choice, expected] of [
  [{ optionId: 'always', decision: 'deny' }, 'reject'],
  [{ optionId: 'deny', decision: 'allow' }, 'reject'],
  [{ optionId: 'reject', decision: 'allow' }, 'reject'],
  [{ optionId: 'missing', decision: 'allow' }, 'reject'],
  [{ decision: 'allow' }, 'once'],
  [{ optionId: 'always', decision: 'always', scope: 'always' }, 'always'],
  [{ optionId: 'always', decision: 'always', scope: 'session' }, 'reject'],
  [{ optionId: 'always', decision: 'allow' }, 'reject'],
  [{ optionId: 'once', decision: 'allow' }, 'once']
]) {
  const before = calls.length
  let captured = null
  const permissionSession = await createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch }).start({
    prompt: 'permission regression', workdir: 'D:/smoke', mode: 'build',
    events: { onEvent() {}, onTurnEnd() {}, onPermission: async (request) => { captured = request; return choice } }
  })
  try {
    if (!captured || typeof captured.connectionId !== 'string' || !captured.connectionId) throw new Error('permission request lacked connectionId')
    if (!(captured.connectionSignal instanceof AbortSignal) || captured.connectionSignal.aborted) throw new Error('permission request lacked a live connection signal')
    if (captured.requestId !== 'per-smoke') throw new Error(`permission request id was rewritten: ${String(captured.requestId)}`)
    const response = calls.slice(before).find((call) => call.path.endsWith('/reply'))
    if (response?.body.reply !== expected) throw new Error(`permission ${JSON.stringify(choice)} returned ${response?.body.reply}, expected ${expected}`)
  } finally { await permissionSession.close() }
}
console.log('PASS OpenCode denial overrides conflicting ids; plain allow never upgrades to always; typed always requires precise scope')

// Withdraw an outstanding approval while the SSE reader is still receiving events.
{
  const before = calls.length
  let withdrawn
  let late
  wireEvents.splice(1, 0, { id: 'withdraw', type: 'permission.replied', properties: { sessionID: 'ses-smoke', requestID: 'per-smoke' } })
  const instance = await createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch }).start({
    prompt: 'withdraw', workdir: 'D:/smoke', mode: 'build',
    events: {
      onEvent() {}, onTurnEnd() {},
      onPermission: request => {
        withdrawn = request.connectionSignal
        return new Promise(resolve => { late = resolve })
      }
    }
  })
  try {
    assert.equal(withdrawn?.aborted, true, 'withdrawal reaches the pending approval before the session closes')
    late({ decision: 'allow', optionId: 'once' })
    await new Promise(resolve => setImmediate(resolve))
    assert(!calls.slice(before).some(c => c.path.endsWith('/reply')), 'withdrawn approval cannot be sent')
  } finally {
    wireEvents.splice(1, 1)
    await instance.close()
  }
}

let serverStarts = 0
let serverStops = 0
const fakeChild = new EventEmitter()
const wrapped = createOpencodeBackend({
  required: true,
  skipVersionProbe: true,
  fetch: fakeFetch,
  startServer: async () => { serverStarts++; return { url: 'http://fake', child: fakeChild } },
  stopServer: async () => { serverStops++ }
})
const wrappedFirst = await wrapped.start({ prompt: 'wrapped first', workdir: 'D:/smoke', mode: 'build', events: { onEvent() {}, onTurnEnd() {} } })
await wrappedFirst.detach()
if (serverStarts !== 1 || serverStops !== 0) throw new Error(`detach leaked or stopped the production server lease (${serverStarts}/${serverStops})`)
const wrappedSecond = await wrapped.start({ prompt: 'wrapped resume', workdir: 'D:/smoke', mode: 'build', resumeSessionId: wrappedFirst.sessionId, events: { onEvent() {}, onTurnEnd() {} } })
if (serverStarts !== 1 || serverStops !== 0) throw new Error(`resume acquired a duplicate production server lease (${serverStarts}/${serverStops})`)
await wrappedSecond.close()
if (serverStops !== 1) throw new Error(`final close did not release exactly one production server lease (${serverStops})`)
console.log('PASS production OpenCode wrapper transfers one local-server lease across detach/resume')

for (const refusal of [false, { ok: false }]) {
  const client = new OpencodeServerClient({ baseUrl: 'http://fake', fetch: async () => new Response(JSON.stringify(refusal)) })
  await assert.rejects(() => client.interrupt('refused'), /refused/)
  await assert.rejects(() => client.close('refused'), /refused/)
}
console.log('PASS OpenCode false acknowledgements cannot confirm stop or close')

let exists = true
const missingEndpoint = new OpencodeServerClient({
  baseUrl: 'http://fake',
  fetch: async (_input, init = {}) => init.method === 'GET' && exists
    ? new Response(JSON.stringify({ id: 'existing' }))
    : new Response('', { status: 404 })
})
await assert.rejects(() => missingEndpoint.close('existing'), /HTTP 404/)
exists = false
await missingEndpoint.close('existing')
console.log('PASS missing close endpoints only confirm deletion when the session is absent')

let stopAttempts = 0
let closeAttempts = 0
const retryable = await createOpencodeServerBackend({
  baseUrl: 'http://fake',
  fetch: async (input, init = {}) => {
    const url = new URL(input)
    if (url.pathname.endsWith('/abort')) return new Response(JSON.stringify(++stopAttempts > 1))
    if (init.method === 'DELETE') return new Response(JSON.stringify(++closeAttempts > 1))
    return fakeFetch(input, init)
  }
}).start({ prompt: 'retry stop and close', workdir: 'D:/smoke', mode: 'build', events: { onEvent() {}, onTurnEnd() {} } })
await assert.rejects(() => retryable.stop(), /refused/)
await retryable.stop()
await assert.rejects(() => retryable.close(), /refused/)
await retryable.close()
await retryable.close()
assert.equal(stopAttempts, 2)
assert.equal(closeAttempts, 2)
console.log('PASS OpenCode adapter propagates failures and retries cleanup without deleting twice')

let wrappedCloseAttempts = 0
let wrappedServerStops = 0
const cleanupWrapper = createOpencodeBackend({
  required: true,
  skipVersionProbe: true,
  startServer: async () => ({ url: 'http://fake', child: new EventEmitter() }),
  stopServer: async () => { wrappedServerStops++ },
  fetch: async (input, init = {}) => init.method === 'DELETE'
    ? new Response(JSON.stringify(++wrappedCloseAttempts > 1))
    : fakeFetch(input, init)
})
const wrappedRetry = await cleanupWrapper.start({ prompt: 'wrapper close retry', workdir: 'D:/smoke', mode: 'build', events: { onEvent() {}, onTurnEnd() {} } })
await assert.rejects(() => wrappedRetry.close(), /refused/)
assert.equal(wrappedServerStops, 0)
await Promise.all([wrappedRetry.close(), wrappedRetry.close()])
assert.equal(wrappedCloseAttempts, 2)
assert.equal(wrappedServerStops, 1)
console.log('PASS production wrapper retains failed-close leases and coalesces successful retries')

// 闭连迟到：连接真实关闭后（可重连的临时 SSE 断开不算）才返回的放行决策经回包槽作废，绝不发出 /reply
wireEvents.length = 0
wireEvents.push({ id: 'late-perm', type: 'permission.asked', properties: { sessionID: 'ses-smoke', id: 'per-late', permission: 'file.read', options: [{ optionId: 'once', response: { decision: 'allow' } }, { optionId: 'always', response: { decision: 'always' } }, { optionId: 'deny', response: { decision: 'deny' } }] } })
{
  let releaseLate = () => {}
  const gate = new Promise((resolve) => { releaseLate = resolve })
  let lateRequest = null
  let launchHandle = null
  const repliesBefore = calls.filter((call) => call.path.endsWith('/reply')).length
  // start 要等首回合收场才返回：权限挂住期间经 onLaunch 句柄中止，
  // 首回合失败路径同样会关闭许可闸门（connectionSignal abort、回包槽作废）
  const startSettled = createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch }).start({
    prompt: 'late permission', workdir: 'D:/smoke', mode: 'build',
    events: {
      onEvent() {}, onTurnEnd() {}, onLaunch: (handle) => { launchHandle = handle },
      onPermission: (request) => {
        if (request.requestId !== 'per-late') return { decision: 'deny' }
        lateRequest = request
        return gate.then(() => ({ decision: 'always', optionId: 'always', scope: 'always' }))
      }
    }
  }).then(() => null, (error) => error)
  for (let attempt = 0; attempt < 100 && !lateRequest; attempt++) await new Promise((resolve) => setTimeout(resolve, 20))
  if (!lateRequest) throw new Error('late permission request never reached onPermission')
  if (typeof lateRequest.connectionId !== 'string' || !lateRequest.connectionId) throw new Error('OpenCode permission request lacked connectionId')
  if (!(lateRequest.connectionSignal instanceof AbortSignal) || lateRequest.connectionSignal.aborted) throw new Error('OpenCode permission request lacked a live connection signal')
  await launchHandle.stop()
  const startError = await startSettled
  if (!startError) throw new Error('interrupted late-permission session should fail its first turn')
  if (!lateRequest.connectionSignal.aborted) throw new Error('connection signal did not abort once the session closed')
  releaseLate()
  await new Promise((resolve) => setTimeout(resolve, 150))
  if (calls.filter((call) => call.path.endsWith('/reply')).length !== repliesBefore) throw new Error('a decision returned after close must not POST /reply')
  console.log('PASS OpenCode late decision after close is dropped by the reply gate')
}
