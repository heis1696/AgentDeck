import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const bundle = async (entry, name) => {
  const outfile = path.join(root, 'out', name + '.cjs')
  await build({ entryPoints: [path.join(root, entry)], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] })
  return import(pathToFileURL(outfile).href)
}
const { ExecutionKernel, toolIdleBudgetMs } = await bundle('src/main/execution/execution-kernel.ts', 'smoke-long-kernel')
const { runCliJsonl } = await bundle('src/main/backends/cli-common.ts', 'smoke-long-cli')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
assert.equal(toolIdleBudgetMs(200), 600)
assert.equal(toolIdleBudgetMs(600_000), 1_800_000)
assert.equal(toolIdleBudgetMs(1_200_000), 3_600_000)
let notices = 0
const kernel = new ExecutionKernel({ turnBudgetMs: () => 180, status: () => 'running', onToolGrace: () => notices++ })
const first = kernel.idleSentinel('a')
let finished = false
first.timeout.then(() => { finished = true })
kernel.observeWatchdogTool('a', { phase: 'started', toolId: 'one' })
kernel.observeWatchdogTool('a', { phase: 'started', toolId: 'two' })
kernel.observeWatchdogTool('a', { phase: 'started', toolId: 'two' })
await sleep(250)
assert.equal(finished, false, 'silent in-flight tools receive grace')
assert.equal(notices, 1)
kernel.observeWatchdogTool('a', { phase: 'result', toolId: 'one' })
await sleep(220)
assert.equal(finished, false, 'second tool remains in flight')
kernel.observeWatchdogTool('a', { phase: 'failed', toolId: 'two' })
await first.timeout
assert.equal(finished, true, 'normal idle timeout resumes when last tool completes')
// ZCode 适配器发出的工具事件带 toolCallId（其余后端是 toolId）：内核两种都要认，
// 否则 ZCode 工具只能走匿名计数——同一工具重复 started 只配到一个 result 时宽限永远退不掉
const zcode = kernel.idleSentinel('z')
let zcodeDone = false
zcode.timeout.then(() => { zcodeDone = true })
kernel.observeWatchdogTool('z', { phase: 'started', toolCallId: 'call_a' })
kernel.observeWatchdogTool('z', { phase: 'started', toolCallId: 'call_a' })
await sleep(250)
assert.equal(zcodeDone, false, 'zcode-shaped in-flight tool receives grace')
const zcodeResultAt = Date.now()
kernel.observeWatchdogTool('z', { phase: 'result', toolCallId: 'call_a' })
await zcode.timeout
assert(Date.now() - zcodeResultAt < 420, 'a duplicated zcode tool start leaves no phantom grace after its only result')
const zcodePair = kernel.idleSentinel('z2')
let zcodePairDone = false
zcodePair.timeout.then(() => { zcodePairDone = true })
kernel.observeWatchdogTool('z2', { phase: 'started', toolCallId: 'call_long' })
kernel.observeWatchdogTool('z2', { phase: 'started', toolCallId: 'call_short' })
await sleep(250)
kernel.observeWatchdogTool('z2', { phase: 'result', toolCallId: 'call_short' })
await sleep(220)
assert.equal(zcodePairDone, false, 'the still-running zcode tool keeps grace after its sibling completes')
kernel.observeWatchdogTool('z2', { phase: 'failed', toolCallId: 'call_long' })
await zcodePair.timeout
const second = kernel.idleSentinel('b')
let pausedExpired = false
second.timeout.then(() => { pausedExpired = true })
await sleep(40)
kernel.pauseWatchdog('b')
await sleep(230)
assert.equal(pausedExpired, false, 'pause prevents expiry')
kernel.touchWatchdog('b')
kernel.resumeWatchdog('b')
await Promise.race([second.timeout, sleep(320).then(() => { throw new Error('activity while paused extended the budget twice') })])
assert.equal(pausedExpired, true, 'resume restores remaining budget')
const third = kernel.idleSentinel('c')
kernel.observeWatchdogTool('c', { phase: 'started', toolId: 'stuck' })
const started = Date.now()
await third.timeout
assert(Date.now() - started >= 480, 'stuck tool eventually times out at extended budget')
let stderrEvents = 0
const stderrRunner = runCliJsonl({ command: process.execPath, prefixArgs: [], args: ['-e', "let n=0; const t=setInterval(()=>{console.error('working'); if(++n===7) clearInterval(t)},80)"], cwd: root, idleTimeoutMs: 250, onLine() {}, onStderr() { stderrEvents++ } })
const stderrExit = await stderrRunner.exited
assert.equal(stderrExit.code, 0, 'stderr-only process survives idle budget')
assert(stderrEvents > 0, 'stderr activity is propagated')
const silentRunner = runCliJsonl({ command: process.execPath, prefixArgs: [], args: ['-e', 'setInterval(()=>{},1000)'], cwd: root, idleTimeoutMs: 200, onLine() {} })
const silentExit = await silentRunner.exited
assert.equal(silentExit.timedOut, true)
assert.match(silentExit.stderrTail, /idle timeout/i)
console.log('PASS long-running tool grace, pause/resume and stderr idle activity')

const { createOpencodeServerBackend } = await bundle('src/main/backends/opencode-server.ts', 'smoke-long-server')
const runServerScenario = async (updates) => {
  const fakeFetch = async (input, init = {}) => {
    const url = new URL(input)
    if (url.pathname === '/session' && init.method === 'POST') return Response.json({ id: 'long' })
    if (url.pathname === '/session/long/prompt_async') return new Response(null, { status: 204 })
    if (url.pathname === '/session/long/message') return Response.json([])
    if (url.pathname === '/session/long/abort' || url.pathname === '/session/long') return Response.json(true)
    if (url.pathname === '/event') {
      const timers = []
      const stream = new ReadableStream({
        start(controller) {
          for (const [delay, event] of updates) timers.push(setTimeout(() => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)), delay))
          init.signal?.addEventListener('abort', () => { for (const timer of timers) clearTimeout(timer); try { controller.close() } catch {} }, { once: true })
        },
        cancel() { for (const timer of timers) clearTimeout(timer) }
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }
    throw new Error(`Unexpected request: ${url.pathname}`)
  }
  const backend = createOpencodeServerBackend({ baseUrl: 'http://fake', fetch: fakeFetch, skipVersionProbe: true })
  let result
  const session = await backend.start({ prompt: 'test', workdir: root, mode: 'build', idleTimeoutMs: 160, events: { onEvent() {}, onTurnEnd(r) { result = r } } })
  assert(result?.ok, 'OpenCode turn completes after the original idle budget')
  await session.close()
}
const event = (id, type, properties = {}) => ({ id, type, properties: { sessionID: 'long', ...properties } })
await runServerScenario([
  [30, event('progress-1', 'message.part.delta', { field: 'text', delta: 'a' })],
  [130, event('progress-2', 'message.part.delta', { field: 'text', delta: 'b' })],
  [230, event('progress-3', 'message.part.delta', { field: 'text', delta: 'c' })],
  [330, event('complete', 'session.idle')]
])
await runServerScenario([
  [30, event('tool-1', 'message.part.updated', { part: { id: 'p1', callID: 'call1', type: 'tool', tool: 'Bash', state: { status: 'running' } } })],
  [330, event('tool-output', 'message.part.delta', { field: 'text', delta: 'done' })],
  [350, event('tool-complete', 'session.idle')]
])
console.log('PASS OpenCode idle activity and long-running tool grace')

process.env.AGENTDECK_TURN_IDLE_MS = '180'
process.env.AGENTDECK_RETRY_DELAY_MS = '0'
const { TaskRunner } = await bundle('src/main/runner.ts', 'smoke-long-runner')
const { TaskStore } = await bundle('src/main/store.ts', 'smoke-long-store')
const fs = await import('node:fs')
const os = await import('node:os')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-long-timeout-'))
const store = new TaskStore(temp)
let receivedBudget
const backend = {
  id: 'long-test', label: 'long-test', supportsResume: false,
  async probe() { return { ok: true, detail: '' } },
  async start({ events, idleTimeoutMs }) {
    receivedBudget = idleTimeoutMs
    setTimeout(() => events.onEvent({ ts: Date.now(), kind: 'tool', text: 'Bash', data: { phase: 'started', toolId: 'test' } }), 30)
    setTimeout(() => {
      events.onEvent({ ts: Date.now(), kind: 'tool', text: 'Bash', data: { phase: 'result', toolId: 'test' } })
      events.onTurnEnd({ ok: true, response: 'finished' })
    }, 480)
    return { sessionId: 'long-test-session', async send() {}, async stop() {}, async close() {} }
  }
}
const runner = new TaskRunner(store, new Map([['long-test', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
try {
  const task = store.create({ title: 'long tool', prompt: 'test', workdir: '', backend: 'long-test' })
  runner.enqueue(task)
  const deadline = Date.now() + 5000
  while (!['done', 'failed'].includes(store.get(task.id)?.status) && Date.now() < deadline) await sleep(25)
  assert.equal(store.get(task.id)?.status, 'done', 'runner keeps a silent tool alive through ordinary idle timeout')
  assert.equal(store.get(task.id)?.result, 'finished')
  assert.equal(receivedBudget, 720, 'backend receives a deadline beyond the threefold tool budget')
} finally {
  await runner.shutdown()
  fs.rmSync(temp, { recursive: true, force: true })
}
console.log('PASS runner forwards deadline and tracks in-flight tool events')
