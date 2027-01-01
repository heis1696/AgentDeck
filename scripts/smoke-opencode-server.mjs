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
  assert.deepEqual(JSON.parse(init.body), { providerID: 'provider', modelID: 'model' })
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
const switchedOptions = { prompt: 'policy switch', workdir: 'D:/smoke', mode: 'build', events: { onEvent() {}, onTurnEnd() {} } }
const detached = await wrapped.start(switchedOptions)
await detached.detach()
const switched = await wrapped.start({ ...switchedOptions, resumeSessionId: detached.sessionId, autoCompact: { mode: 'off' } })
assert.equal(serverStarts, 3)
assert.equal(serverStops, 2, 'resume under a different policy releases the detached server')
await switched.close()
assert.equal(serverStops, 3, 'no server remains after a policy switch and close')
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

// 1.19.6 summarize 模型拆分 / 反查 / 空会话报错 / 404 回退 / 120s 长超时
{
  const reqs = []
  let messageMode = 'direct'
  const client = new OpencodeServerClient({
    baseUrl: 'http://fake',
    requestTimeoutMs: 40,
    fetch: async (input, init = {}) => {
      const url = new URL(input)
      const dirParam = url.searchParams.get('directory') ?? ''
      const body = init.body ? JSON.parse(init.body) : undefined
      reqs.push({ method: init.method ?? 'GET', path: url.pathname, dir: dirParam, body })
      if (url.pathname.endsWith('/message')) {
        if (messageMode === 'direct') {
          return new Response(JSON.stringify([
            { info: { role: 'user' } },
            { info: { role: 'assistant', providerID: 'openai', modelID: 'gpt-5.4' } }
          ]))
        }
        if (messageMode === 'dir-nested') {
          if (!dirParam) return new Response('[]')
          return new Response(JSON.stringify([
            { info: { role: 'user', model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' } } }
          ]))
        }
        return new Response('[]')
      }
      if (url.pathname.endsWith('/summarize')) {
        if (messageMode === 'fallback404') return new Response('', { status: 404 })
        if (messageMode === 'slow') await new Promise((r) => setTimeout(r, 90))
        return new Response('true')
      }
      if (url.pathname.endsWith('/compact')) return new Response('true')
      throw new Error('unexpected ' + url.pathname)
    }
  })

  await client.summarize('ses-sum-1', 'D:/smoke')
  const directPost = reqs.at(-1)
  assert.equal(directPost.path, '/session/ses-sum-1/summarize')
  assert.deepEqual(directPost.body, { providerID: 'openai', modelID: 'gpt-5.4' })

  messageMode = 'dir-nested'
  await client.summarize('ses-sum-2', 'D:/smoke', 'claude-sonnet-4-6')
  const nestedPost = reqs.at(-1)
  assert.deepEqual(nestedPost.body, { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' })

  messageMode = 'fallback404'
  await client.summarize('ses-sum-3', 'D:/smoke', 'openrouter/anthropic/claude-3.7')
  const fallbackPost = reqs.at(-1)
  assert.equal(fallbackPost.path, '/session/ses-sum-3/compact')
  assert.deepEqual(fallbackPost.body, { providerID: 'openrouter', modelID: 'anthropic/claude-3.7' })

  messageMode = 'empty'
  const beforeEmpty = reqs.length
  await assert.rejects(() => client.summarize('ses-sum-empty', 'D:/smoke'), /需要明确模型/)
  assert(!reqs.slice(beforeEmpty).some((r) => r.method === 'POST'), 'empty session must not POST {}')

  messageMode = 'slow'
  await client.summarize('ses-sum-slow', 'D:/smoke', 'openai/gpt-5.4')
  console.log('PASS OpenCode summarize top-level {providerID, modelID}, message lookup, empty guard, 404 fallback, and 120s timeout')
}

// session.compact 与包装器 compactSession 使用 120s 长超时（不受 40ms/15s 普通超时限制）
{
  const slowFetch = async (input, init = {}) => {
    const url = new URL(input)
    if (url.pathname === '/global/health') return new Response(JSON.stringify({ healthy: true, version: '1.19.6' }))
    if (url.pathname === '/session' && init.method === 'POST') return new Response(JSON.stringify({ id: 'ses-slow-compact' }))
    if (url.pathname === '/session/ses-slow-compact/prompt_async') return new Response(null, { status: 204 })
    if (url.pathname === '/session/ses-slow-compact/message') return new Response('[]')
    if (url.pathname === '/session/ses-slow-compact/summarize') {
      assert.deepEqual(JSON.parse(init.body), { providerID: 'openai', modelID: 'gpt-5.4' })
      await new Promise((r) => setTimeout(r, 90))
      return new Response('true')
    }
    if (url.pathname === '/session/ses-slow-compact' && init.method === 'DELETE') return new Response('true')
    if (url.pathname === '/event') {
      const body = [
        { id: 'sc-t', type: 'message.part.delta', properties: { sessionID: 'ses-slow-compact', field: 'text', delta: 'ok' } },
        { id: 'sc-i', type: 'session.idle', properties: { sessionID: 'ses-slow-compact' } }
      ].map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    }
    throw new Error('unexpected ' + (init.method ?? 'GET') + ' ' + url.pathname)
  }
  const slowSession = await createOpencodeServerBackend({ baseUrl: 'http://fake', requestTimeoutMs: 40, fetch: slowFetch }).start({
    prompt: 'hi', workdir: 'D:/smoke', mode: 'build', model: 'openai/gpt-5.4',
    events: { onEvent() {}, onTurnEnd() {} }
  })
  const compactRes = await slowSession.compact()
  assert.equal(compactRes.ok, true)
  await slowSession.close()
  console.log('PASS OpenCode session.compact respects 120s summarize timeout despite short requestTimeoutMs')
}

// part.type === compaction 进行中态解析与 ContextOverflowError 宽限/恢复/过期/空闲回归
{
  const runSseScenario = async (chunks, opts = {}) => {
    const sid = opts.sessionId ?? 'ses-ovf'
    const evs = []
    const ctxs = []
    let turnEnd
    const sseFetch = async (input, init = {}) => {
      const url = new URL(input)
      if (url.pathname === '/global/health') return new Response(JSON.stringify({ healthy: true, version: '1.19.6' }))
      if (url.pathname === '/session' && init.method === 'POST') return new Response(JSON.stringify({ id: sid }))
      if (url.pathname === '/session/' + sid + '/prompt_async') return new Response(null, { status: 204 })
      if (url.pathname === '/session/' + sid + '/message') return new Response('[]')
      if (url.pathname === '/session/' + sid + '/abort') return new Response('true')
      if (url.pathname === '/session/' + sid && init.method === 'DELETE') return new Response('true')
      if (url.pathname === '/event') {
        const stream = new ReadableStream({
          async start(controller) {
            const enc = new TextEncoder()
            for (const step of chunks) {
              if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs))
              controller.enqueue(enc.encode('data: ' + JSON.stringify(step.event) + '\n\n'))
            }
          }
        })
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error('unexpected ' + url.pathname)
    }
    const prevGrace = process.env.AGENTDECK_OPENCODE_OVERFLOW_GRACE_MS
    if (opts.graceMs !== undefined) process.env.AGENTDECK_OPENCODE_OVERFLOW_GRACE_MS = String(opts.graceMs)
    const started = Date.now()
    try {
      const s = await createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: sseFetch }).start({
        prompt: 'go', workdir: 'D:/smoke', mode: 'build',
        events: {
          onEvent: (e) => evs.push(e),
          onContextUsage: (u) => ctxs.push(u),
          onTurnEnd: (r) => { turnEnd = r }
        }
      })
      await s.close()
      return { ok: true, elapsedMs: Date.now() - started, events: evs, ctxs, turnEnd }
    } catch (err) {
      return { ok: false, elapsedMs: Date.now() - started, error: err instanceof Error ? err.message : String(err), events: evs, ctxs, turnEnd }
    } finally {
      if (prevGrace === undefined) delete process.env.AGENTDECK_OPENCODE_OVERFLOW_GRACE_MS
      else process.env.AGENTDECK_OPENCODE_OVERFLOW_GRACE_MS = prevGrace
    }
  }

  // 1) part.type === compaction 区分 overflow / auto:false / 默认 auto + partId 去重 + ContextOverflowError 恢复成功
  const recovered = await runSseScenario([
    { delayMs: 10, event: { id: 'e1', type: 'session.error', properties: { sessionID: 'ses-ovf-1', messageID: 'm-err', error: { name: 'ContextOverflowError', data: { message: 'prompt is too long' } } } } },
    { delayMs: 10, event: { id: 'e2', type: 'message.updated', properties: { sessionID: 'ses-ovf-1', info: { id: 'm-err', role: 'assistant', error: { name: 'ContextOverflowError' } } } } },
    { delayMs: 10, event: { id: 'e3', type: 'message.part.updated', properties: { sessionID: 'ses-ovf-1', part: { id: 'cmp-ovf', type: 'compaction', overflow: true } } } },
    { delayMs: 5, event: { id: 'e4', type: 'message.part.updated', properties: { sessionID: 'ses-ovf-1', part: { id: 'cmp-ovf', type: 'compaction', overflow: true } } } },
    { delayMs: 5, event: { id: 'e5', type: 'message.part.updated', properties: { sessionID: 'ses-ovf-1', part: { id: 'cmp-man', type: 'compaction', auto: false } } } },
    { delayMs: 5, event: { id: 'e6', type: 'message.part.updated', properties: { sessionID: 'ses-ovf-1', part: { id: 'cmp-auto', type: 'compaction' } } } },
    { delayMs: 10, event: { id: 'e7', type: 'session.compacted', properties: { sessionID: 'ses-ovf-1' } } },
    { delayMs: 10, event: { id: 'e8', type: 'message.part.delta', properties: { sessionID: 'ses-ovf-1', messageID: 'm-ok', field: 'text', delta: 'OVF_RECOVERED' } } },
    { delayMs: 5, event: { id: 'e9', type: 'session.idle', properties: { sessionID: 'ses-ovf-1' } } }
  ], { sessionId: 'ses-ovf-1', graceMs: 250 })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.turnEnd?.response, 'OVF_RECOVERED')
  assert(!recovered.events.some((e) => e.kind === 'error'), 'recovered overflow must not emit error event')
  const cmpStatuses = recovered.events.filter((e) => e.kind === 'status' && e.type === 'compaction.started')
  assert.equal(cmpStatuses.length, 3, 'compaction.started dedupes by partId')
  assert.equal(cmpStatuses[0].text, '✦ OpenCode 上下文溢出，正在自动压缩…')
  assert.equal(cmpStatuses[1].text, '✦ OpenCode 正在手动压缩会话上下文…')
  assert.equal(cmpStatuses[2].text, '✦ OpenCode 正在自动压缩会话上下文…')
  assert(recovered.ctxs.some((u) => u.compactEvent === true), 'session.compacted reports compactEvent')

  // 2) 新非错助手消息 + 文本流同样取消待决 overflow
  const directRecovered = await runSseScenario([
    { delayMs: 10, event: { id: 'd1', type: 'session.error', properties: { sessionID: 'ses-ovf-2', error: { name: 'ContextOverflowError', message: 'context overflow' } } } },
    { delayMs: 15, event: { id: 'd2', type: 'message.updated', properties: { sessionID: 'ses-ovf-2', info: { id: 'm-new', role: 'assistant' } } } },
    { delayMs: 10, event: { id: 'd3', type: 'message.part.delta', properties: { sessionID: 'ses-ovf-2', messageID: 'm-new', field: 'text', delta: 'DIRECT_RECOVERED' } } },
    { delayMs: 5, event: { id: 'd4', type: 'session.idle', properties: { sessionID: 'ses-ovf-2' } } }
  ], { sessionId: 'ses-ovf-2', graceMs: 250 })
  assert.equal(directRecovered.ok, true)
  assert.equal(directRecovered.turnEnd?.response, 'DIRECT_RECOVERED')
  assert(!directRecovered.events.some((e) => e.kind === 'error'))

  // 3) 宽限期满仍无压缩恢复 -> 按原 ContextOverflowError 失败（且 info.error 助手消息不得误取消）
  const expired = await runSseScenario([
    { delayMs: 10, event: { id: 'x1', type: 'session.error', properties: { sessionID: 'ses-ovf-3', messageID: 'm-err', error: { name: 'ContextOverflowError', data: { message: 'prompt is too long' } } } } },
    { delayMs: 10, event: { id: 'x2', type: 'message.updated', properties: { sessionID: 'ses-ovf-3', info: { id: 'm-err', role: 'assistant', error: { name: 'ContextOverflowError' } } } } }
  ], { sessionId: 'ses-ovf-3', graceMs: 70 })
  assert.equal(expired.ok, false)
  assert(expired.error.includes('prompt is too long'))
  assert(expired.events.some((e) => e.kind === 'error' && e.text.includes('prompt is too long')))

  // 4) 收到 session.idle 且无新文本回复 -> 立即以原 ContextOverflowError 失败（不等 5s 宽限，也不被溢出前旧文本误判成功）
  const idleAfterOvf = await runSseScenario([
    { delayMs: 10, event: { id: 'i0', type: 'message.part.delta', properties: { sessionID: 'ses-ovf-4', field: 'text', delta: 'before-overflow' } } },
    { delayMs: 10, event: { id: 'i1', type: 'session.error', properties: { sessionID: 'ses-ovf-4', error: { name: 'ContextOverflowError', data: { message: 'prompt is too long' } } } } },
    { delayMs: 10, event: { id: 'i2', type: 'session.idle', properties: { sessionID: 'ses-ovf-4' } } }
  ], { sessionId: 'ses-ovf-4', graceMs: 5000 })
  assert.equal(idleAfterOvf.ok, false)
  assert(idleAfterOvf.error.includes('prompt is too long'))
  assert(idleAfterOvf.elapsedMs < 1500, 'session.idle should fail pending overflow immediately without waiting 5s grace')

  // 5) 非 ContextOverflowError 的普通 session.error 立即失败，不走宽限
  const plainErr = await runSseScenario([
    { delayMs: 10, event: { id: 'p1', type: 'session.error', properties: { sessionID: 'ses-ovf-5', error: { name: 'AuthError', message: 'bad api key' } } } }
  ], { sessionId: 'ses-ovf-5', graceMs: 5000 })
  assert.equal(plainErr.ok, false)
  assert(plainErr.error.includes('bad api key'))
  assert(plainErr.elapsedMs < 1500, 'non-overflow session.error must fail immediately')
  console.log('PASS OpenCode compaction.started and ContextOverflowError grace/recovery/expiry/idle')
}

// ===== 自动压缩注入（compaction.auto / compaction.reserved）与上下文用量修复回归 =====

// 注入计划纯函数：默认不注入 / on → auto+reserved / off → 仅关 auto / 既有 env 安全合并 / 冲突明确提示
{
  const compactionOutfile = path.join(root, 'out', 'smoke-opencode-compaction.cjs')
  await build({ entryPoints: [path.join(root, 'src/main/backends/opencode-compaction.ts')], outfile: compactionOutfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
  const { planOpencodeCompaction, opencodeCompactionOverlay, opencodeAutoCompactThresholdTokens, OPENCODE_CONFIG_CONTENT_ENV } = await import(pathToFileURL(compactionOutfile).href)

  assert.equal(opencodeCompactionOverlay(undefined), undefined, 'default (no rule) must not build any overlay')
  assert.deepEqual(opencodeCompactionOverlay({ mode: 'off' }), { compaction: { auto: false } }, 'off only disables compaction.auto')
  assert.deepEqual(opencodeCompactionOverlay({ mode: 'on', threshold: 20000 }), { compaction: { auto: true, reserved: 20000 } }, 'on maps threshold to reserved tokens')
  assert.deepEqual(planOpencodeCompaction(undefined), {}, 'no rule → no injection plan')

  const onPlan = planOpencodeCompaction({ mode: 'on', threshold: 20000 })
  assert.deepEqual(JSON.parse(onPlan.injection.content), { compaction: { auto: true, reserved: 20000 } })
  assert.equal(onPlan.conflict, undefined)

  // 既有 env 是 JSON 对象：保留全部既有键，只在 compaction 子键层覆盖 auto/reserved
  const mergedPlan = planOpencodeCompaction({ mode: 'on', threshold: 12000 }, '{"model":"x/my","compaction":{"auto":true,"reserved":9999,"prompt":"keep"}}')
  assert.deepEqual(JSON.parse(mergedPlan.injection.content), { model: 'x/my', compaction: { auto: true, reserved: 12000, prompt: 'keep' } })
  const offMerged = planOpencodeCompaction({ mode: 'off' }, '{"keep":1}')
  const offMergedParsed = JSON.parse(offMerged.injection.content)
  assert.deepEqual(offMergedParsed, { keep: 1, compaction: { auto: false } })
  assert.equal('reserved' in offMergedParsed.compaction, false, 'off must not inject reserved')

  // 非 JSON / 非对象 env：无法安全合并 → 明确提示且绝不注入/覆盖
  for (const bad of ['not-json', '{"compaction":false}', '[1,2]', '42', '"str"', 'null']) {
    const plan = planOpencodeCompaction({ mode: 'on', threshold: 5000 }, bad)
    assert(plan.conflict && !plan.injection, `non-mergeable existing env (${bad}) must surface a conflict notice without injection`)
  }

  assert.equal(opencodeAutoCompactThresholdTokens({ mode: 'on', threshold: 20000 }, 100000), 80000)
  assert.equal(opencodeAutoCompactThresholdTokens({ mode: 'on', threshold: 20000 }, undefined), undefined, 'unknown window → no threshold')
  assert.equal(opencodeAutoCompactThresholdTokens({ mode: 'off' }, 100000), undefined)
  assert.equal(opencodeAutoCompactThresholdTokens(undefined, 100000), undefined)
  assert.equal(opencodeAutoCompactThresholdTokens({ mode: 'on', threshold: 200000 }, 100000), undefined, 'reserved >= window cannot produce a positive threshold')
  console.log('PASS OpenCode compaction overlay/plan keeps foreign config, surfaces conflicts, maps threshold to window - reserved')
}

// server 通路的用量上报：on 带阈值、off 清阈值、默认不动、目录异步后补窗口、同 step ID 空 tokens 不抢占去重
{
  const makeScenarioFetch = ({ sessionId, providerContext, limitsDelayMs = 0, sseEvents, providerId = 'prov-win', modelId }) => async (input, init = {}) => {
    const url = new URL(input)
    if (url.pathname === '/global/health') return new Response(JSON.stringify({ healthy: true, version: '1.19.6' }))
    if (url.pathname === '/config/providers') {
      if (limitsDelayMs) await new Promise((resolve) => setTimeout(resolve, limitsDelayMs))
      return new Response(JSON.stringify({ all: [{ id: providerId, models: { [modelId]: { limit: { context: providerContext } } } }] }))
    }
    if (url.pathname === '/session' && init.method === 'POST') return new Response(JSON.stringify({ id: sessionId }))
    if (url.pathname === `/session/${sessionId}/prompt_async`) return new Response(null, { status: 204 })
    if (url.pathname === `/session/${sessionId}/message`) return new Response('[]')
    if (url.pathname === `/session/${sessionId}/abort`) return new Response('true')
    if (url.pathname === `/session/${sessionId}` && init.method === 'DELETE') return new Response('true')
    if (url.pathname === '/event') {
      const stream = new ReadableStream({
        async start(controller) {
          const enc = new TextEncoder()
          for (const step of sseEvents) {
            if (step.delayMs) await new Promise((resolve) => setTimeout(resolve, step.delayMs))
            controller.enqueue(enc.encode('data: ' + JSON.stringify(step.event) + '\n\n'))
          }
        }
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }
    throw new Error('unexpected ' + (init.method ?? 'GET') + ' ' + url.pathname)
  }
  const runScenario = async ({ rule, sessionId, model, providerContext, limitsDelayMs = 0, sseEvents, baseUrl = 'http://fake' }) => {
    const ctxs = []
    const evs = []
    let turnEnd
    const session = await createOpencodeServerBackend({ baseUrl, fetch: makeScenarioFetch({ sessionId, providerContext, limitsDelayMs, sseEvents, modelId: model?.split('/')[1] ?? 'gpt-win' }) }).start({
      prompt: 'go', workdir: 'D:/smoke', mode: 'build', ...(model ? { model } : {}), ...(rule ? { autoCompact: rule } : {}),
      events: { onEvent: (e) => evs.push(e), onContextUsage: (u) => ctxs.push(u), onTurnEnd: (r) => { turnEnd = r } }
    })
    return { ctxs, evs, turnEnd, session }
  }

  // on：窗口表先就绪 → 单步 patch 带provider 上限 + 触发阈值（窗口 − 保留），不带清除标记
  const onRun = await runScenario({
    rule: { mode: 'on', threshold: 20000 }, sessionId: 'ses-ac-on', model: 'prov-win/gpt-win', providerContext: 100000,
    sseEvents: [
      { delayMs: 15, event: { id: 'ac1', type: 'message.part.delta', properties: { sessionID: 'ses-ac-on', field: 'text', delta: 'ON_OK' } } },
      { delayMs: 5, event: { id: 'ac2', type: 'message.part.updated', properties: { sessionID: 'ses-ac-on', part: { id: 'sf-on', type: 'step-finish', tokens: { total: 60000, input: 50000, output: 8000, reasoning: 2000 } } } } },
      { delayMs: 5, event: { id: 'ac3', type: 'session.idle', properties: { sessionID: 'ses-ac-on' } } }
    ]
  })
  assert.equal(onRun.turnEnd?.ok, true)
  assert.equal(onRun.ctxs.length, 1, 'on-mode fast limits must report exactly once (no spurious backfill)')
  assert.equal(onRun.ctxs[0].maxTokens, 100000)
  assert.equal(onRun.ctxs[0].maxTokensSource, 'provider')
  assert.equal(onRun.ctxs[0].autoCompactThresholdTokens, 80000)
  assert.equal(onRun.ctxs[0].clearAutoCompactThreshold, undefined)
  await onRun.session.close()
  console.log('PASS OpenCode autoCompact on reports provider window and threshold = window - reserved')

  // off：即使窗口已知也不带阈值，并显式清除旧阈值
  const offRun = await runScenario({
    rule: { mode: 'off' }, sessionId: 'ses-ac-off', model: 'prov-off/gpt-off', providerContext: 90000, baseUrl: 'http://offwin',
    sseEvents: [
      { delayMs: 15, event: { id: 'ac4', type: 'message.part.delta', properties: { sessionID: 'ses-ac-off', field: 'text', delta: 'OFF_OK' } } },
      { delayMs: 5, event: { id: 'ac5', type: 'message.part.updated', properties: { sessionID: 'ses-ac-off', part: { id: 'sf-off', type: 'step-finish', tokens: { total: 30000, input: 25000, output: 4000, reasoning: 1000 } } } } },
      { delayMs: 5, event: { id: 'ac6', type: 'session.idle', properties: { sessionID: 'ses-ac-off' } } }
    ]
  })
  assert.equal(offRun.turnEnd?.ok, true)
  assert.equal(offRun.ctxs.length, 1)
  assert.equal(offRun.ctxs[0].maxTokens, 90000)
  assert.equal(offRun.ctxs[0].clearAutoCompactThreshold, true, 'off must clear a stale threshold')
  assert.equal(offRun.ctxs[0].autoCompactThresholdTokens, undefined)
  await offRun.session.close()
  console.log('PASS OpenCode autoCompact off clears stale thresholds even when the window is known')

  // 默认（缺省跟随 CLI）：不带阈值、不清阈值
  const defaultRun = await runScenario({
    sessionId: 'ses-ac-def', model: 'prov-win/gpt-win', providerContext: 100000,
    sseEvents: [
      { delayMs: 15, event: { id: 'ac7', type: 'message.part.delta', properties: { sessionID: 'ses-ac-def', field: 'text', delta: 'DEF_OK' } } },
      { delayMs: 5, event: { id: 'ac8', type: 'message.part.updated', properties: { sessionID: 'ses-ac-def', part: { id: 'sf-def', type: 'step-finish', tokens: { total: 12000, input: 10000, output: 1500, reasoning: 500 } } } } },
      { delayMs: 5, event: { id: 'ac9', type: 'session.idle', properties: { sessionID: 'ses-ac-def' } } }
    ]
  })
  assert.equal(defaultRun.turnEnd?.ok, true)
  assert.equal(defaultRun.ctxs[0].autoCompactThresholdTokens, undefined)
  assert.equal(defaultRun.ctxs[0].clearAutoCompactThreshold, undefined)
  await defaultRun.session.close()
  console.log('PASS OpenCode default (no rule) leaves threshold reporting untouched')

  // 异步后补：首步 step-finish 抢在目录返回前（缺上限），窗口表就绪后用当前活跃模型后补 maxTokens + 阈值
  const lateRun = await runScenario({
    rule: { mode: 'on', threshold: 20000 }, sessionId: 'ses-ac-late', model: 'prov-late/gpt-late', providerContext: 120000, limitsDelayMs: 150, baseUrl: 'http://late',
    sseEvents: [
      { delayMs: 10, event: { id: 'acl1', type: 'message.part.updated', properties: { sessionID: 'ses-ac-late', part: { id: 'sf-late', type: 'step-finish', tokens: { total: 60000, input: 50000, output: 8000, reasoning: 2000 } } } } },
      { delayMs: 5, event: { id: 'acl2', type: 'message.part.delta', properties: { sessionID: 'ses-ac-late', field: 'text', delta: 'LATE_OK' } } },
      { delayMs: 5, event: { id: 'acl3', type: 'session.idle', properties: { sessionID: 'ses-ac-late' } } }
    ]
  })
  assert.equal(lateRun.turnEnd?.ok, true)
  assert(lateRun.ctxs.length >= 1)
  assert.equal(lateRun.ctxs[0].maxTokens, undefined, 'first step lands before the provider table resolves')
  await new Promise((resolve) => setTimeout(resolve, 400))
  const backfilled = lateRun.ctxs.find((u) => u.maxTokens !== undefined)
  assert(backfilled, 'provider table arriving late must backfill the latest step usage with the window')
  assert.equal(backfilled.maxTokens, 120000)
  assert.equal(backfilled.maxTokensSource, 'provider')
  assert.equal(backfilled.autoCompactThresholdTokens, 100000)
  assert.equal(backfilled.usedTokens, 60000)
  assert.equal(backfilled.model, 'prov-late/gpt-late')
  await lateRun.session.close()
  console.log('PASS OpenCode first-step usage is backfilled with the provider window once the directory resolves')

  // 去重正例：同 step ID 先空 tokens 后有效 tokens → 有效用量必须上报（修复前被抢先去重吞掉）
  const dupRun = await runScenario({
    sessionId: 'ses-ac-dup',
    sseEvents: [
      { delayMs: 10, event: { id: 'acd1', type: 'message.part.updated', properties: { sessionID: 'ses-ac-dup', part: { id: 'sf-dup', type: 'step-finish', cost: 0.01 } } } },
      { delayMs: 5, event: { id: 'acd2', type: 'message.part.updated', properties: { sessionID: 'ses-ac-dup', part: { id: 'sf-dup', type: 'step-finish', cost: 0.01, tokens: { total: 42000, input: 38000, output: 3000, reasoning: 1000 } } } } },
      { delayMs: 5, event: { id: 'acd3', type: 'message.part.delta', properties: { sessionID: 'ses-ac-dup', field: 'text', delta: 'DUP_OK' } } },
      { delayMs: 5, event: { id: 'acd4', type: 'session.idle', properties: { sessionID: 'ses-ac-dup' } } }
    ]
  })
  assert.equal(dupRun.turnEnd?.ok, true)
  const dupCtx = dupRun.ctxs.filter((u) => u.usedTokens === 42000)
  assert.equal(dupCtx.length, 1, 'valid tokens arriving after an empty frame under the same step id must still be reported exactly once')
  await dupRun.session.close()

  // 去重反例：有效帧先到后，同 step ID 的空帧不得再报一次
  const dupReverse = await runScenario({
    sessionId: 'ses-ac-dup2',
    sseEvents: [
      { delayMs: 10, event: { id: 'acd5', type: 'message.part.updated', properties: { sessionID: 'ses-ac-dup2', part: { id: 'sf-dup2', type: 'step-finish', tokens: { total: 42000, input: 38000, output: 3000, reasoning: 1000 } } } } },
      { delayMs: 5, event: { id: 'acd6', type: 'message.part.updated', properties: { sessionID: 'ses-ac-dup2', part: { id: 'sf-dup2', type: 'step-finish', cost: 0.01 } } } },
      { delayMs: 5, event: { id: 'acd7', type: 'message.part.delta', properties: { sessionID: 'ses-ac-dup2', field: 'text', delta: 'DUP2_OK' } } },
      { delayMs: 5, event: { id: 'acd8', type: 'session.idle', properties: { sessionID: 'ses-ac-dup2' } } }
    ]
  })
  assert.equal(dupReverse.turnEnd?.ok, true)
  assert.equal(dupReverse.ctxs.filter((u) => u.usedTokens === 42000).length, 1, 'a later empty frame under an accounted step id must not duplicate the report')
  await dupReverse.session.close()
  console.log('PASS OpenCode step-finish dedupe only claims ids that produced usable tokens (both orders)')
}

// wrapper：OPENCODE_CONFIG_CONTENT 注入自启 server；同策略复用、异策略新开不中断运行中会话、空闲才停
{
  const makePoolFetch = () => {
    let poolSeq = 0
    let currentSid = ''
    const fetchImpl = async (input, init = {}) => {
      const url = new URL(input)
      if (url.pathname === '/global/health') return new Response(JSON.stringify({ healthy: true, version: '1.19.6' }))
      if (url.pathname === '/config/providers') return new Response(JSON.stringify({ all: [] }))
      if (url.pathname === '/session' && init.method === 'POST') { currentSid = `ses-pool-${++poolSeq}`; return new Response(JSON.stringify({ id: currentSid })) }
      const sid = url.pathname.match(/^\/session\/(ses-pool-\d+)/)?.[1]
      if (sid && url.pathname === `/session/${sid}/prompt_async`) return new Response(null, { status: 204 })
      if (sid && url.pathname === `/session/${sid}/message`) return new Response('[]')
      if (sid && url.pathname === `/session/${sid}/abort`) return new Response('true')
      if (sid && url.pathname === `/session/${sid}` && init.method === 'DELETE') return new Response('true')
      if (url.pathname === '/event') {
        const body = [
          { id: 'pw1', type: 'message.part.delta', properties: { sessionID: currentSid, field: 'text', delta: 'POOL_OK' } },
          { id: 'pw2', type: 'session.idle', properties: { sessionID: currentSid } }
        ].map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')
        await new Promise((resolve) => setTimeout(resolve, 25))
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error('unexpected ' + (init.method ?? 'GET') + ' ' + url.pathname)
    }
    return fetchImpl
  }
  const seamEnvs = []
  let poolStarts = 0
  let poolStops = 0
  const poolWrapper = createOpencodeBackend({
    required: true,
    skipVersionProbe: true,
    fetch: makePoolFetch(),
    startServer: async (seam) => { poolStarts++; seamEnvs.push(seam?.env); return { url: 'http://fake', child: new EventEmitter() } },
    stopServer: async () => { poolStops++ }
  })
  const startPoolSession = (autoCompact) => poolWrapper.start({
    prompt: 'pool', workdir: 'D:/smoke', mode: 'build', ...(autoCompact ? { autoCompact } : {}),
    events: { onEvent() {}, onTurnEnd() {} }
  })
  const poolNoRule = await startPoolSession()
  assert.equal(poolStarts, 1)
  assert.equal(seamEnvs[0]?.OPENCODE_CONFIG_CONTENT, undefined, 'default (no rule) must not inject OPENCODE_CONFIG_CONTENT')
  const poolOnA = await startPoolSession({ mode: 'on', threshold: 20000 })
  assert.equal(poolStarts, 2)
  assert.equal(seamEnvs[1]?.OPENCODE_CONFIG_CONTENT, '{"compaction":{"auto":true,"reserved":20000}}')
  const poolOnB = await startPoolSession({ mode: 'on', threshold: 20000 })
  assert.equal(poolStarts, 2, 'same compaction policy must reuse the same self-started server')
  const poolOff = await startPoolSession({ mode: 'off' })
  assert.equal(poolStarts, 3, 'a different policy must get its own server instead of restarting the shared one')
  assert.equal(poolStops, 0, 'running sessions must never be interrupted by a policy switch')
  await poolNoRule.close()
  assert.equal(poolStops, 1)
  await poolOnA.close()
  assert.equal(poolStops, 1, 'policy-on server stays alive while poolOnB still holds it')
  await poolOnB.close()
  assert.equal(poolStops, 2)
  await poolOff.close()
  assert.equal(poolStops, 3, 'each pooled server stops only once it goes idle')
  console.log('PASS production wrapper pools self-started servers by compaction policy and stops them only when idle')
}

// wrapper：外部 server 不写不注入 → 明确提示；既有 env 冲突明确提示且不覆盖；JSON 对象则安全合并
{
  const makeExtFetch = (sessionIds) => {
    let seq = -1
    return async (input, init = {}) => {
      const url = new URL(input)
      if (url.pathname === '/global/health') return new Response(JSON.stringify({ healthy: true, version: '1.19.6' }))
      if (url.pathname === '/session' && init.method === 'POST') { seq++; return new Response(JSON.stringify({ id: sessionIds[Math.min(seq, sessionIds.length - 1)] })) }
      const sid = sessionIds.find((id) => url.pathname === `/session/${id}` || url.pathname.startsWith(`/session/${id}/`))
      if (sid && url.pathname === `/session/${sid}/prompt_async`) return new Response(null, { status: 204 })
      if (sid && url.pathname === `/session/${sid}/message`) return new Response('[]')
      if (sid && url.pathname === `/session/${sid}/abort`) return new Response('true')
      if (sid && url.pathname === `/session/${sid}` && init.method === 'DELETE') return new Response('true')
      if (url.pathname === '/event') {
        const body = [
          { id: 'ex1', type: 'message.part.delta', properties: { sessionID: sessionIds[Math.max(seq, 0)], field: 'text', delta: 'EXT_OK' } },
          { id: 'ex2', type: 'session.idle', properties: { sessionID: sessionIds[Math.max(seq, 0)] } }
        ].map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')
        await new Promise((resolve) => setTimeout(resolve, 25))
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      }
      throw new Error('unexpected ' + (init.method ?? 'GET') + ' ' + url.pathname)
    }
  }
  const extEvts = []
  const extWrapper = createOpencodeBackend({ serverUrl: 'http://fake', required: true, skipVersionProbe: true, fetch: makeExtFetch(['ses-ext']) })
  const extSession = await extWrapper.start({
    prompt: 'external', workdir: 'D:/smoke', mode: 'build', autoCompact: { mode: 'on', threshold: 20000 },
    events: { onEvent: (e) => extEvts.push(e), onTurnEnd() {} }
  })
  assert.equal(extSession.sessionId, 'ses-ext')
  assert(extEvts.some((e) => e.kind === 'status' && e.type === 'opencode.compaction.unavailable'), 'external server + autoCompact must surface an explicit no-injection notice')
  await extSession.close()
  console.log('PASS production wrapper never writes external servers and says so when autoCompact is requested')

  const compactionOutfile = path.join(root, 'out', 'smoke-opencode-compaction.cjs')
  const { OPENCODE_CONFIG_CONTENT_ENV } = await import(pathToFileURL(compactionOutfile).href)
  const prevContent = process.env[OPENCODE_CONFIG_CONTENT_ENV]
  const seamEnvs = []
  let noticeStarts = 0
  let noticeStops = 0
  const noticeWrapper = createOpencodeBackend({
    required: true,
    skipVersionProbe: true,
    fetch: makeExtFetch(['ses-notice-1', 'ses-notice-2']),
    startServer: async (seam) => { noticeStarts++; seamEnvs.push(seam?.env); return { url: 'http://fake', child: new EventEmitter() } },
    stopServer: async () => { noticeStops++ }
  })
  try {
    process.env[OPENCODE_CONFIG_CONTENT_ENV] = 'yaml-ish-but-not-json'
    const conflictEvts = []
    const conflictSession = await noticeWrapper.start({
      prompt: 'conflict', workdir: 'D:/smoke', mode: 'build', autoCompact: { mode: 'on', threshold: 20000 },
      events: { onEvent: (e) => conflictEvts.push(e), onTurnEnd() {} }
    })
    assert(conflictEvts.some((e) => e.kind === 'status' && e.type === 'opencode.compaction.conflict'), 'non-mergeable existing env must surface a conflict notice')
    assert.equal(seamEnvs[0]?.OPENCODE_CONFIG_CONTENT, undefined, 'conflict must keep the original env untouched (no injection)')
    await conflictSession.close()
    assert.equal(noticeStops, 1)

    process.env[OPENCODE_CONFIG_CONTENT_ENV] = '{"theme":"dark"}'
    const mergedEvts = []
    const mergedSession = await noticeWrapper.start({
      prompt: 'merged', workdir: 'D:/smoke', mode: 'build', autoCompact: { mode: 'on', threshold: 20000 },
      events: { onEvent: (e) => mergedEvts.push(e), onTurnEnd() {} }
    })
    assert(!mergedEvts.some((e) => e.type === 'opencode.compaction.conflict'))
    assert.deepEqual(JSON.parse(seamEnvs[1]?.OPENCODE_CONFIG_CONTENT), { theme: 'dark', compaction: { auto: true, reserved: 20000 } }, 'mergeable existing env must be preserved with compaction overlaid')
    await mergedSession.close()
    assert.equal(noticeStops, 2)
  } finally {
    if (prevContent === undefined) delete process.env[OPENCODE_CONFIG_CONTENT_ENV]
    else process.env[OPENCODE_CONFIG_CONTENT_ENV] = prevContent
  }
  console.log('PASS production wrapper preserves foreign OPENCODE_CONFIG_CONTENT, merges objects, and never clobbers non-JSON content')
}
