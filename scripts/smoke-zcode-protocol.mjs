// 冒烟：zcode adapter 的回合终态裁决
// [1] 0.16.x 服务端的 turn.terminal 事实形状（payload 无 response/usage）必须被识别，
//     否则回合在 send 侧挂到上限、任务卡在 running（生产实测：标题回合挂 30 分钟+）
// [2] send 请求的 ack 丢失时，回合上限必须能裁决并上抛——不许永久悬挂
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const root = path.resolve(import.meta.dirname, '..')

// send-ack-hang 场景依赖回合上限兜底：缩到 700ms（send 内部读取，运行时生效）
process.env.AGENTDECK_TURN_CAP_MS = '700'

const outfile = path.join(root, 'out', 'smoke-zcode-protocol.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/zcode.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const { createZcodeBackend } = await import(pathToFileURL(outfile).href)

const fixture = path.join(root, 'scripts', 'fixtures', 'fake-zcode-app-server.mjs')
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-zproto-'))
const assert = (cond, msg) => {
  if (!cond) {
    console.error('❌ ASSERT FAIL:', msg)
    process.exit(1)
  }
  console.log('  ✓', msg)
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- 离线门禁环境（严禁真机）：假 CLI 与假 ~/.zcode 布局，真实登录态存在时绝不触碰 ----
// fixture 落到带 provider/zcode-builtin.json 的临时目录（ensureZcodeCliProviderConfig 的
// <bundleDir>/provider/ 布局），~/.zcode/cli/config.json 缺失时把 HOME 族指向只含假配置的
// 临时目录——假配置只含 127.0.0.1:9 假端点，全程零网络、零真实凭据。
const offlineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-zoffline-'))
fs.copyFileSync(fixture, path.join(offlineDir, 'fake-zcode-app-server.mjs'))
fs.mkdirSync(path.join(offlineDir, 'provider'), { recursive: true })
fs.writeFileSync(path.join(offlineDir, 'provider', 'zcode-builtin.json'), '{"revision":1}')
fs.mkdirSync(path.join(workdir, 'provider'), { recursive: true })
fs.writeFileSync(path.join(workdir, 'provider', 'zcode-builtin.json'), '{"revision":1}')
const fixtureCopy = path.join(offlineDir, 'fake-zcode-app-server.mjs')
const offlineHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-zhome-'))
fs.mkdirSync(path.join(offlineHome, '.zcode', 'cli'), { recursive: true })
fs.writeFileSync(path.join(offlineHome, '.zcode', 'cli', 'config.json'), JSON.stringify({
  provider: { 'smoke-fake': { kind: 'anthropic', name: 'smoke-fake', options: { apiKeyRequired: true, baseURL: 'http://127.0.0.1:9', apiKey: 'offline-smoke' }, models: { 'glm-fake': { name: 'glm-fake' } } } },
  model: { main: 'smoke-fake/glm-fake', lite: 'smoke-fake/glm-fake' }
}, null, 2))
{
  let realLogin = false
  try {
    const current = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.zcode', 'cli', 'config.json'), 'utf8'))
    realLogin = !!(current && current.model && current.model.main)
  } catch {}
  if (!realLogin) {
    // 隔离/未登录环境：HOME 族指向假配置目录（os.homedir() 每次读 USERPROFILE）
    process.env.USERPROFILE = offlineHome
    process.env.HOME = offlineHome
  }
}

// ---- [1] 新终态形状 ----
console.log('[1] turn.terminal 事实形状（0.16.x，无 response/usage 字段）...')
{
  process.env.FAKE_SCENARIO = 'terminal-new-shape'
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixtureCopy }))
  const events = []
  const turnStamps = []
  const t1 = { seq: 1, id: 'zcode-turn-1' }
  const t2 = { seq: 2, id: 'zcode-turn-2' }
  let session
  const turnEnd = new Promise((resolve) => {
    let done = false
    backend.start({
      prompt: 'hi',
      workdir,
      mode: 'yolo',
      turn: t1,
      events: {
        onEvent: (e) => events.push(e),
        onTurnEnd: (r, turn) => {
          turnStamps.push(turn?.id ?? null)
          if (!done) { done = true; resolve(r) }
        }
      }
    }).then((s) => { session = s }).catch((e) => { if (!done) { done = true; resolve({ ok: false, error: String(e) }) } })
  })
  const r = await Promise.race([turnEnd, wait(5000).then(() => ({ ok: false, error: 'first-turn timeout' }))])
  assert(r.ok, `首回合以新形状收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('仿真回复文本'), '终态 response 取流式累计文本')
  assert(events.some((e) => e.kind === 'usage' && e.data?.tokenCount === 42), 'usage 从 tokenCount 派生')
  assert(typeof session?.send === 'function' && session.turnScoped === true, '会话已建立且声明 turnScoped=true（支持同连接安全续聊）')
  await session.send('第二轮', t2)
  assert(turnStamps[0] === t1.id && turnStamps[1] === t2.id, '两轮终态各自携带对应不可变 turn stamp')
  await session.close()
}

// ---- [2] ack 丢失 → 回合上限裁决上抛 ----
console.log('[2] send 请求 ack 丢失（响应帧丢失）...')
{
  process.env.FAKE_SCENARIO = 'send-ack-hang'
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixtureCopy }))
  let session
  const turnEnd = new Promise((resolve) => {
    let done = false
    backend.start({
      prompt: 'hi',
      workdir,
      mode: 'yolo',
      events: {
        onEvent: () => {},
        onTurnEnd: (r) => { if (!done) { done = true; resolve(r) } }
      }
    }).then((s) => { session = s }).catch((e) => { if (!done) { done = true; resolve({ ok: false, error: String(e) }) } })
  })
  const r = await Promise.race([turnEnd, wait(5000).then(() => ({ ok: false, error: 'first-turn timeout' }))])
  assert(r.ok, '首回合正常收尾')
  const started = Date.now()
  let failed = null
  try {
    await Promise.race([
      session.send('这回合的 ack 永远不来'),
      wait(8000).then(() => { throw new Error('send 悬挂超过 8s（旧实现会永久悬挂）') })
    ])
  } catch (e) {
    failed = e
  }
  assert(!!failed, `send 以失败收场（${Math.round(Date.now() - started)}ms）`)
  assert(/超时/.test(String(failed?.message ?? '')), `失败原因是回合上限裁决 (got ${String(failed?.message).slice(0, 60)})`)
  assert(/无事件/.test(String(failed?.message ?? '')), '超时文案说明是「无事件」到点，而不是回合跑了多久')
  await session.close()
}

// ---- [3] 一直在出活的长回合：回合上限按「静默」判停，不按总时长 ----
// 现场（2026-12-15）：领队一个回合持续干活超过 30 分钟，事件一直在流，仍被 send 起算的硬上限掐断。
console.log('[3] 持续吐事件的长回合不被回合上限掐断...')
{
  process.env.FAKE_SCENARIO = 'long-active-turn'
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixtureCopy }))
  let session
  const turnEnds = []
  const turnEnd = new Promise((resolve) => {
    let done = false
    backend.start({
      prompt: 'hi',
      workdir,
      mode: 'yolo',
      events: {
        onEvent: () => {},
        onTurnEnd: (r) => { turnEnds.push(r); if (!done) { done = true; resolve(r) } }
      }
    }).then((s) => { session = s }).catch((e) => { if (!done) { done = true; resolve({ ok: false, error: String(e) }) } })
  })
  const r = await Promise.race([turnEnd, wait(5000).then(() => ({ ok: false, error: 'first-turn timeout' }))])
  assert(r.ok, '首回合正常收尾')
  const started = Date.now()
  // send 成功时 resolve 为 undefined：成败与耗时分别记，终态内容从 onTurnEnd 取
  let outcome = 'pending'
  await Promise.race([
    session.send('这回合要跑很久，但一直在出活').then(() => { outcome = 'resolved' }, (e) => { outcome = `rejected: ${String(e?.message ?? e)}` }),
    wait(6000).then(() => { if (outcome === 'pending') outcome = 'still pending after 6s' })
  ])
  const elapsed = Date.now() - started
  assert(outcome === 'resolved', `上限（700ms）过去后仍在出活的回合等到终态并成功收场（${elapsed}ms，got ${outcome}）`)
  assert(elapsed >= 1200, `回合确实跑过了上限时长（${elapsed}ms）`)
  assert(turnEnds.at(-1)?.ok === true && (turnEnds.at(-1)?.response ?? '').includes('beat'), '终态正常收尾，response 取流式累计文本')
  await session.close()
}

// ---- [4] 回合归属：上一回合的旧帧不得串进新回合 ----
// 现场：每回合两个终态帧（telemetry turn.terminal 后 1～2ms 是带整段正文的 turn.completed，同一 turnId），
// 首帧回调里就发下一回合，第二帧被当成新回合答案。假服务端把旧帧放在收到下一次 send 时发，顺序确定。
const turnFixture = path.join(workdir, 'fake-zcode-turn-ids.mjs')
fs.writeFileSync(turnFixture, `
import readline from 'node:readline'
const scenario = process.env.FAKE_SCENARIO
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const event = (turnId, type, payload) => write({ method: 'session/event', params: { turnId, type, payload } })
const started = (turnId, extra = {}) => event(turnId, 'turn.started', extra)
const delta = (turnId, text) => event(turnId, 'model.streaming', { kind: 'text_delta', delta: text })
const telemetry = (turnId) => write({ method: 'v4/telemetry/event', params: { turnId, kind: 'turn.terminal', status: 'success' } })
const completed = (turnId, response) => event(turnId, 'turn.completed', { response, usage: { inputTokens: 1, outputTokens: 1 } })
const bgUpdate = (status) => event('turn_A', 'session.updated', { taskId: 'exec_1', toolCallId: 'call_1', toolName: 'Bash', taskKind: 'bash', command: 'x', status })
const stale = (turnId) => {
  completed(turnId, 'text-' + turnId)
  delta(turnId, 'LATE-' + turnId)
  event(turnId, 'tool.updated', { kind: 'started', toolCallId: 'late', toolName: 'LateTool' })
  event(turnId, 'model.request.status', { status: 'late-title-request' })
  event(turnId, 'turn.failed', { error: { message: 'late-error' } })
  telemetry(turnId)
}
const turn = (id) => { started(id); delta(id, 'text-' + id); telemetry(id) }
let sends = 0
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'session/subscribe' && scenario === 'resume') {
    delta('turn_old', 'LATE-turn_old'); telemetry('turn_old'); completed('turn_old', 'text-turn_old')
  }
  if (msg.method === 'session/create') return write({ id: msg.id, result: { session: { sessionId: 's' } } })
  if (scenario === 'context-usage' && msg.method === 'session/compact') {
    write({ id: msg.id, result: {} })
    write({ method: 'state.updated', params: { reason: 'usage_update', patch: { contextUsage: { used: 5000, size: 10000 } } } })
    const post = msg.params.instructions === 'with-count' ? { truePostCompactTokenCount: 650 } : {}
    write({ method: 'v4/telemetry/event', params: { kind: 'compaction.terminal', status: 'completed', ...post } })
    return
  }
  if (msg.method === 'session/stop') {
    write({ id: msg.id, result: {} })
    delta('turn_A', 'LATE-turn_A'); telemetry('turn_A'); completed('turn_A', 'text-turn_A')
    return
  }
  write({ id: msg.id, result: {} })
  if (msg.method !== 'session/send') return
  sends++
  if (scenario === 'context-usage') {
    const id = 'ctx-' + sends
    started(id)
    const payload = { querySource: 'main_turn', modelRequestSessionType: 'main', contextWindow: 10000, modelId: 'glm-fake' }
    const report = (usage, fields = {}) => event(id, 'session.updated', { ...payload, ...fields, usage })
    if (sends <= 2) {
      report({ outputTokens: 50, totalTokens: 1050 })
      report({ outputTokens: 50, totalTokens: 1050 })
      report({ inputTokens: 2, outputTokens: 3 }, { modelRequestSessionType: 'subagent' })
      report({ inputTokens: 40 }, { stopReason: 'tool_internal' })
      report({ inputTokens: 60 }, { querySource: 'side_chat' })
      report({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })
    }
    const endings = [
      { modelRequestCount: 7, totalTokens: 22000 }, { modelRequestCount: 7, totalTokens: 22000 },
      { totalTokens: 22000 }, { modelRequestCount: 0, totalTokens: 600 },
      { outputTokens: 50, totalTokens: 1100 }, { modelRequestCount: 1, outputTokens: 50, totalTokens: 1100 },
      { modelRequestCount: 3, totalTokens: 1300 }, { modelRequestCount: '1', totalTokens: 1200 }
    ]
    event(id, 'turn.completed', { response: 'context-' + sends, usage: endings[sends - 1] })
    return
  }
  if (scenario === 'resume') { stale('turn_old'); return turn('turn_new') }
  if (scenario === 'stop') {
    if (sends === 2) return (started('turn_A'), delta('turn_A', 'partial-A'))
    if (sends === 3) { stale('turn_A'); return turn('turn_B') }
    return turn('turn_0')
  }
  if (scenario === 'bg') {
    started('turn_A'); bgUpdate('running'); delta('turn_A', 'text-turn_A'); telemetry('turn_A')
    setTimeout(() => {
      bgUpdate('completed')
      started('turn_CB', { inputSource: 'background_task' })
      completed('turn_A', 'text-turn_A')
      delta('turn_CB', 'text-turn_CB'); telemetry('turn_CB')
    }, 50)
    return
  }
  const ids = ['turn_A', 'turn_B', 'turn_C']
  if (sends > 1) stale(ids[sends - 2])
  setTimeout(() => turn(ids[sends - 1]), 20)
})
`)

async function turnScenario(name, extra = {}) {
  process.env.FAKE_SCENARIO = name
  process.env.AGENTDECK_TURN_CAP_MS = '5000'
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: turnFixture }))
  const run = { events: [], ends: [], onEnd: () => {} }
  run.session = await backend.start({
    prompt: 'p', workdir, mode: 'yolo', ...extra,
    events: { onEvent: (e) => run.events.push(e), onTurnEnd: (r) => { run.ends.push(r); run.onEnd() } }
  })
  run.until = async (n) => {
    const deadline = Date.now() + 5000
    while (run.ends.length < n && Date.now() < deadline) await wait(10)
  }
  run.text = () => run.events.filter((e) => e.kind === 'text').map((e) => e.text).join('|')
  run.leaked = () => run.events.filter((e) => /LATE-|LateTool|late-/.test(`${e.text} ${JSON.stringify(e.data ?? '')}`))
  return run
}
const summary = (ends) => JSON.stringify(ends.map((r) => [r.ok, r.response]))

console.log('[4] 首个终态帧回调里同步开下一回合，旧帧随后到达（连续三回合）...')
{
  process.env.FAKE_SCENARIO = 'chain'
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: turnFixture }))
  const ends = []
  const events = []
  const sends = []
  let session
  session = await backend.start({
    prompt: 'p', workdir, mode: 'yolo',
    events: {
      onEvent: (e) => events.push(e),
      onTurnEnd: (r) => {
        ends.push(r)
        if (ends.length < 3) sends.push(session.send(`next ${ends.length}`).then(() => 'ok', (e) => String(e.message)))
      }
    }
  })
  const deadline = Date.now() + 5000
  while (ends.length < 3 && Date.now() < deadline) await wait(10)
  await wait(100)
  assert(summary(ends) === JSON.stringify([[true, 'text-turn_A'], [true, 'text-turn_B'], [true, 'text-turn_C']]), `三回合各拿到自己的正文 (got ${summary(ends)})`)
  assert((await Promise.all(sends)).join() === 'ok,ok', 'B、C 的 send 成功收场')
  const text = events.filter((e) => e.kind === 'text').map((e) => e.text).join('|')
  assert(text === 'text-turn_A|text-turn_B|text-turn_C', `迟到增量不混进新回合 (got ${text})`)
  assert(!events.some((e) => /LATE-|LateTool|late-/.test(`${e.text} ${JSON.stringify(e.data ?? '')}`)), '迟到的工具帧、状态、错误不外发')
  assert(events.filter((e) => e.kind === 'final').length === 3, '每回合只有一个 final')
  await session.close()
}

console.log('[5] session/stop 放弃的旧回合，终态与增量不串进下一回合...')
{
  const run = await turnScenario('stop')
  await run.until(1)
  const abandoned = run.session.send('A').catch(() => {})
  while (!run.text().includes('partial-A')) await wait(10)
  await run.session.send('B')
  await wait(100)
  assert(run.ends.length === 2 && run.ends[1].response === 'text-turn_B', `B 拿到自己的正文 (got ${summary(run.ends)})`)
  assert(run.leaked().length === 0, '旧回合的迟到帧不外发')
  await run.session.close()
  await abandoned
}

console.log('[6] 恢复会话时历史回合的帧不收掉新回合...')
{
  const run = await turnScenario('resume', { resumeSessionId: 's' })
  await run.until(1)
  await wait(100)
  assert(run.ends.length === 1 && run.ends[0].response === 'text-turn_new', `只有新回合收尾 (got ${summary(run.ends)})`)
  assert(run.leaked().length === 0, '历史帧不外发')
  await run.session.close()
}

console.log('[7] 旧 turnId 的后台任务台账更新仍生效，回调回合不被旧终态帧收掉...')
{
  const run = await turnScenario('bg')
  await run.until(1)
  await wait(100)
  assert(run.ends.length === 1 && run.ends[0].ok && run.ends[0].response === 'text-turn_CB', `回调回合正文收尾 (got ${summary(run.ends)})`)
  await run.session.close()
}

console.log('[7.1] 上下文单步取样、回合去重和压缩回执...')
{
  process.env.FAKE_SCENARIO = 'context-usage'
  const usage = []
  const ends = []
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: turnFixture }))
  const session = await backend.start({
    prompt: 'usage', workdir, mode: 'yolo', model: 'smoke-fake/glm-fake',
    events: { onEvent() {}, onTurnEnd(r) { ends.push(r) }, onContextUsage(patch) { usage.push(patch) } }
  })
  try {
    const deadline = Date.now() + 5000
    while (!ends.length && Date.now() < deadline) await wait(10)
    assert(ends[0]?.ok && usage.length === 1 && usage[0].usedTokens === 1050 && usage[0].inputTokens === 1000, 'output+total 补出完整占用和总输入，无关、全零与重复帧均被过滤')
    await session.send('同值新回合')
    assert(usage.length === 2 && usage[1].usedTokens === 1050, '下一回合的相同单步值重新上报')
    await session.send('明显累计的旧版 total')
    await session.send('0 步')
    assert(usage.length === 2, '拒绝超过已知窗口的未知步数总量和显式 0 步')
    await session.send('旧版无步数')
    await session.send('已证实一步')
    await session.send('多步但低于窗口')
    await session.send('无效步数')
    assert(usage.length === 4 && usage[2].usedTokens === 1100 && usage[2].aggregateFallback === true
      && usage[3].usedTokens === 1100 && !usage[3].aggregateFallback, '旧版正常终态只作标记兜底，明确一步才算单步，多步及无效计数均不采纳')
    const pending = await session.compact('no-count')
    const measured = await session.compact('with-count')
    assert(pending.ok && !pending.contextUsage && usage[4].compactEvent && usage[4].usedTokens === undefined, '没有压缩后计量时回执为空，忽略普通缓存快照')
    assert(measured.ok && measured.contextUsage?.usedTokens === 650 && usage[5].usedTokens === 650, '终态明确携带压缩后计量时透传')
  } finally {
    await session.close()
  }
}

// ---- [8] 权限请求的真实归属矩阵（connectionId / 回合通道 / 撤卡 / 单回包 / 不误答） ----
// 内联假 CLI：权限请求（选项经 env 注入）挂住回合，适配器全部回包原样落盘供断言；
// session/stop 时被停回合以 interrupted 终态收场（切回合撤卡路径）。
const permFixture = path.join(workdir, 'fake-zcode-perm.mjs')
fs.writeFileSync(permFixture, `
import { appendFileSync } from 'node:fs'
import readline from 'node:readline'
const scenario = process.env.FAKE_SCENARIO ?? 'perm'
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const event = (turnId, type, payload) => write({ method: 'session/event', params: { turnId, type, payload } })
const delta = (turnId, text) => event(turnId, 'model.streaming', { kind: 'text_delta', delta: text })
const terminal = (turnId, status = 'success') => event(turnId, 'turn.completed', { kind: 'turn.terminal', status, resultType: status === 'success' ? 'finish' : status, durationMs: 5, tokenCount: 3, toolCallCount: 0 })
let turnN = 0
let held = null
let heldTurnId = ''
let pendingPermId = null
let handshake
let handshakeN = 0
const options = () => JSON.parse(process.env.FAKE_PERMISSION_OPTIONS ?? '[]')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id !== undefined && msg.method && process.env.FAKE_METHOD_LOG) {
    appendFileSync(process.env.FAKE_METHOD_LOG, JSON.stringify({ method: msg.method, sessionId: msg.params?.sessionId, hasMcp: Array.isArray(msg.params?.mcpServers) }) + '\\n')
  }
  if (scenario === 'bootstrap' && ['session/create', 'session/resume'].includes(msg.method)) {
    const sessionId = msg.params.sessionId || 'created-id'
    const id = 'server-prefs-' + ++handshakeN
    // The server cannot return the session id until the client answers its own request.
    const timer = setTimeout(() => write({ id: msg.id, error: {
      code: -32000, message: 'Client request timed out: session/requestRuntimePreferences'
    } }), 2000)
    handshake = { id, timer, sessionId, requestId: msg.id }
    write({ id: 'prebind-permission', method: 'interaction/requestPermission', params: { sessionId } })
    write({ id: 0, method: 'session/readReplyLanguage', params: { sessionId } })
    write({ id, method: 'session/requestRuntimePreferences', params: { sessionId, scope: 'runtime-materialization' } })
    return
  }
  if (scenario === 'bootstrap' && handshake && !msg.method && msg.id === handshake.id) {
    const { timer, sessionId, requestId } = handshake
    clearTimeout(timer)
    handshake = null
    const prefs = msg.result
    if (prefs?.nativeSearchEnhancementsEnabled !== true || prefs?.memoryEnabled !== false ||
        prefs?.askUserQuestionAutoResolutionEnabled !== true || prefs?.modelContextBudgetStrategy !== 'preflight-v1') {
      return write({ id: requestId, error: { code: -32000, message: 'invalid preferences' } })
    }
    return write({ id: requestId, result: { session: { sessionId } } })
  }
  if (msg.id !== undefined && !msg.method) {
    if (process.env.FAKE_REPLY_LOG) appendFileSync(process.env.FAKE_REPLY_LOG, JSON.stringify({ id: msg.id, result: msg.result ?? null, error: msg.error ?? null }) + '\\n')
    // 权限回包到达：恢复被挂住的回合（被撤卡时适配器不回包，held 保持挂起）
    if (held && pendingPermId !== null && String(msg.id) === String(pendingPermId)) {
      const h = held
      held = null
      pendingPermId = null
      h()
    }
    return
  }
  if (msg.id === undefined || !msg.method) return
  switch (msg.method) {
    case 'session/create': return write({ id: msg.id, result: { session: { sessionId: 'sess_perm' } } })
    case 'session/resume': {
      const sessionId = String(msg.params?.sessionId ?? 'sess_perm')
      const mismatch = scenario === 'wrong-resume' || (scenario === 'wrong-remount' && sessionId.endsWith('-forked'))
      return write({ id: msg.id, result: { session: { sessionId: mismatch ? 'different' : sessionId } } })
    }
    case 'session/fork': return write({ id: msg.id, result: { forkedSessionId: String(msg.params?.sessionId ?? 'sess_perm') + '-forked' } })
    case 'session/subscribe':
      if (scenario === 'bootstrap') {
        write({ id: 'server-foreign', method: 'session/requestRuntimePreferences', params: { sessionId: 'other' } })
        write({ id: 'server-foreign-lang', method: 'session/readReplyLanguage', params: { sessionId: 'other' } })
      }
      return write({ id: msg.id, result: {} })
    case 'session/setModel':
    case 'session/close':
      return write({ id: msg.id, result: {} })
    case 'session/stop': {
      write({ id: msg.id, result: {} })
      if (heldTurnId) { terminal(heldTurnId, 'interrupted'); heldTurnId = ''; held = null }
      return
    }
    case 'session/send': {
      turnN++
      const turnId = 'turn_' + turnN
      write({ id: msg.id, result: {} })
      if (scenario === 'perm-twice' && turnN === 1) {
        // 同号替换：两个同号请求背靠背，适配器必须只回包一次（接管回包权的第二个）
        heldTurnId = turnId
        write({ id: 7001, method: 'interaction/requestPermission', params: { toolName: 'First', reason: 'r1', riskLevel: 'low', options: options() } })
        write({ id: 7001, method: 'interaction/requestPermission', params: { toolName: 'Second', reason: 'r2', riskLevel: 'low', options: options() } })
        pendingPermId = 7001
        held = () => { delta(turnId, 'done-twice'); terminal(turnId) }
        return
      }
      if ((scenario === 'perm-hold' || scenario === 'perm') && turnN === 1) {
        // 权限挂住等撤卡（切回合/闭连由门禁各自驱动）；回包到达后回合才继续
        heldTurnId = turnId
        const permId = scenario === 'perm-hold' ? 7002 : 7003
        write({ id: permId, method: 'interaction/requestPermission', params: { toolName: 'Ask', reason: 'ask', riskLevel: 'medium', options: options() } })
        pendingPermId = permId
        held = () => { delta(turnId, 'done-ask'); terminal(turnId) }
        return
      }
      setTimeout(() => { delta(turnId, 'ok-' + turnId); terminal(turnId) }, 20)
    }
  }
})
`)
// 读取假 CLI 的回包日志（按原生请求 id 过滤出权限回包）
const readReplies = (log, id) => fs.existsSync(log)
  ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => String(r.id) === String(id)).map((r) => r.result)
  : []
const ONCE_ALLOW = [
  { optionId: 'a-once', name: 'Allow once', response: { decision: 'allow', scope: 'once' } },
  { optionId: 'a-always', name: 'Allow always', response: { decision: 'allow', scope: 'always' } },
  { optionId: 'deny', name: 'Deny', response: { decision: 'deny' } }
]
const startPermSession = async (scenario, permissionOptions, onPermission) => {
  process.env.FAKE_SCENARIO = scenario
  process.env.FAKE_PERMISSION_OPTIONS = JSON.stringify(permissionOptions)
  process.env.AGENTDECK_TURN_CAP_MS = '5000'
  const replyLog = path.join(workdir, `replies-${scenario}-${Date.now()}-${Math.random().toString(36).slice(2)}.ndjson`)
  process.env.FAKE_REPLY_LOG = replyLog
  const permission = []
  const ends = []
  const session = await createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: permFixture })).start({
    prompt: 'p', workdir, mode: 'workspace-write',
    events: {
      onEvent: () => {},
      onTurnEnd: (r) => ends.push(r),
      onPermission: async (req) => { permission.push(req); return onPermission(req) }
    }
  })
  return { session, replyLog, permission, ends }
}
const untilEnd = async (run, n = 1) => {
  const deadline = Date.now() + 5000
  while (run.ends.length < n && Date.now() < deadline) await wait(10)
}

console.log('[8] 权限请求归属矩阵...')
for (const [input, expected] of [
  [{}, 'created-id'],
  [{ resumeSessionId: 'resume-id' }, 'resume-id'],
  [{ forkFromSessionId: 'source-id' }, 'source-id-forked']
]) {
  process.env.FAKE_SCENARIO = 'bootstrap'
  const log = path.join(workdir, 'handshake-' + expected + '.ndjson')
  process.env.FAKE_REPLY_LOG = log
  const ends = []
  const announced = []
  const session = await createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: permFixture })).start({
    prompt: 'triage', workdir, mode: 'workspace-write', ...input,
    events: { onEvent() {}, onTurnEnd: result => ends.push(result), onSessionId: id => announced.push(id) }
  })
  try {
    await untilEnd({ ends })
    assert(announced.length === 1 && announced[0] === expected && session.sessionId === expected,
      '握手不抢占 sessionId，正式响应后才绑定 ' + expected)
    assert(ends.length === 1 && ends[0].ok, '带 sessionId 的偏好请求先应答，回合完成 ' + expected)
    const count = input.forkFromSessionId ? 2 : 1
    const denied = readReplies(log, 'prebind-permission')
    const languages = readReplies(log, 0)
    assert(denied.length === count && denied.every(reply => reply.decision === 'deny'), '握手阶段仍拒绝权限请求')
    assert(languages.length === count && languages.every(reply => reply.language === null), '应答语言查询并保留数字零 ID')
    assert(!readReplies(log, 'server-foreign').length && !readReplies(log, 'server-foreign-lang').length,
      '绑定后继续丢弃其他会话的控制请求')
  } finally {
    delete process.env.FAKE_REPLY_LOG
    await session.close()
  }
}
{
  // 8.1 命中一次性 allow：按协议原样回传原生 response 对象
  const run = await startPermSession('perm', ONCE_ALLOW, async () => ({ decision: 'allow', optionId: 'a-once' }))
  await untilEnd(run)
  assert(run.ends.length === 1 && run.ends[0].ok, '权限放行后回合正常收尾')
  const req = run.permission[0]
  assert(typeof req.connectionId === 'string' && req.connectionId.length > 0, 'connectionId 随请求下发')
  assert(req.connectionSignal instanceof AbortSignal && !req.connectionSignal.aborted, '在途撤销信号存活')
  assert(req.requestId === 7003, '原生请求 id 原样保留（number 7003）')
  assert(Array.isArray(req.options) && req.options.length === 3 && req.options[1].capability && !req.options[0].capability, 'always 选项显式挂 capability，一次性 allow 不挂')
  const replies = readReplies(run.replyLog, 7003)
  assert(replies.length === 1 && JSON.stringify(replies[0]) === JSON.stringify({ decision: 'allow', scope: 'once' }), `命中选项按协议原样回传原生 response: ${JSON.stringify(replies)}`)
  await run.session.close()
}
{
  // 8.2 决策 ID 不符：安全拒绝（原生 deny），绝不放行
  const run = await startPermSession('perm', ONCE_ALLOW, async () => ({ decision: 'allow', optionId: 'a-wrong-id' }))
  await untilEnd(run)
  const replies = readReplies(run.replyLog, 7003)
  assert(replies.length === 1 && JSON.stringify(replies[0]) === JSON.stringify({ decision: 'deny' }), `错 ID 决策安全拒绝: ${JSON.stringify(replies)}`)
  await run.session.close()
}
{
  // 8.3 无 optionId 的普通 allow 在只有 always+deny 选项时绝不升级放行
  const onlyAlways = [ONCE_ALLOW[1], ONCE_ALLOW[2]]
  const run = await startPermSession('perm', onlyAlways, async () => ({ decision: 'allow' }))
  await untilEnd(run)
  const replies = readReplies(run.replyLog, 7003)
  assert(replies.length === 1 && JSON.stringify(replies[0]) === JSON.stringify({ decision: 'deny' }), `普通 allow 不命中 always（安全拒绝）: ${JSON.stringify(replies)}`)
  await run.session.close()
}
{
  // 8.4 显式 always 决策精准命中才回原生 allow+always 形态
  const run = await startPermSession('perm', ONCE_ALLOW, async () => ({ decision: 'always', optionId: 'a-always', scope: 'always' }))
  await untilEnd(run)
  const replies = readReplies(run.replyLog, 7003)
  assert(replies.length === 1 && JSON.stringify(replies[0]) === JSON.stringify({ decision: 'allow', scope: 'always' }), `显式 always 精准命中回原生形态: ${JSON.stringify(replies)}`)
  await run.session.close()
}
{
  // 8.5 同号替换：两个同号请求只回包一次，接管者生效、旧请求撤销信号立即 abort
  const seen = []
  const run = await startPermSession('perm-twice', ONCE_ALLOW, async (req) => {
    seen.push(req)
    if (seen.length === 1) return wait(200).then(() => ({ decision: 'allow', optionId: 'a-once' }))
    return { decision: 'allow', optionId: 'a-once' }
  })
  await untilEnd(run)
  assert(seen.length === 2 && seen[0].requestId === seen[1].requestId, '同号两请求都路由到 onPermission')
  assert(seen[0].connectionSignal.aborted, '同号替换立即作废旧请求撤销信号')
  assert(!seen[1].connectionSignal.aborted, '接管请求撤销信号存活')
  const replies = readReplies(run.replyLog, 7001)
  assert(replies.length === 1, `同号替换后恰回包一次: got ${replies.length}`)
  await run.session.close()
}
{
  // 8.6 切回合撤卡：send supersedes 挂住权限的旧回合，迟到决策不再回包、不误答
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const run = await startPermSession('perm-hold', ONCE_ALLOW, () => gate.then(() => ({ decision: 'allow', optionId: 'a-once' })))
  await wait(200)
  assert(run.ends.length === 0, '旧回合因权限挂住未收尾')
  const supersede = run.session.send('B').then(() => 'ok', (e) => String(e.message))
  await untilEnd(run)
  assert(run.ends.length === 1 && run.ends[0].ok && (run.ends[0].response ?? '').includes('ok-turn_2'), `新回合正常收尾 (got ${JSON.stringify(run.ends.map((e) => [e.ok, e.response]))})`)
  release()
  assert(await supersede === 'ok', 'superseding send 成功收场')
  await wait(200)
  assert(readReplies(run.replyLog, 7002).length === 0, '被放弃回合的迟到决策不回包（切回合撤卡生效）')
  await run.session.close()
}
{
  // 8.7 会话关闭撤卡：闭连后在途审批的迟到决策静默丢弃
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const run = await startPermSession('perm-hold', ONCE_ALLOW, () => gate.then(() => ({ decision: 'allow', optionId: 'a-once' })))
  await wait(200)
  assert(run.ends.length === 0, '关闭前回合仍因权限挂住')
  await run.session.close()
  release()
  await wait(200)
  assert(readReplies(run.replyLog, 7002).length === 0, '闭连后迟到的决策不再回包（撤卡生效）')
}
{
  // 8.8 连接身份不复用：两个会话的 connectionId 必然不同
  const ids = []
  for (let i = 0; i < 2; i++) {
    const run = await startPermSession('perm', ONCE_ALLOW, async () => ({ decision: 'deny' }))
    await untilEnd(run)
    ids.push(run.permission[0]?.connectionId)
    await run.session.close()
  }
  assert(typeof ids[0] === 'string' && typeof ids[1] === 'string' && ids[0] !== ids[1], `connectionId 逐连接生成不复用: ${String(ids[0]).slice(0, 8)}… vs ${String(ids[1]).slice(0, 8)}…`)
}

// 错误的恢复、分叉来源或重挂 ID，均必须在发送正文前停止。
for (const [scenario, input] of [
  ['wrong-resume', { resumeSessionId: 'expected' }],
  ['wrong-resume', { forkFromSessionId: 'source' }],
  ['wrong-remount', { forkFromSessionId: 'source' }]
]) {
  const log = path.join(workdir, 'mismatch-' + scenario + '-' + Object.keys(input)[0] + '.ndjson')
  process.env.FAKE_METHOD_LOG = log
  process.env.FAKE_SCENARIO = scenario
  let error
  let announced = false
  try {
    const session = await createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: permFixture })).start({
      prompt: 'must not send', workdir, mode: 'edit', ...input,
      events: { onEvent() {}, onTurnEnd() {}, onSessionId() { announced = true } }
    })
    await session.close()
  } catch (cause) { error = cause }
  finally { delete process.env.FAKE_METHOD_LOG }
  assert(error?.delivery === 'not_sent' && error.message.includes('会话 ID 不匹配'), scenario + ' 拒绝错误会话')
  assert(!announced && !fs.readFileSync(log, 'utf8').includes('session/send'), scenario + ' 不挂接会话或投递正文')
}

// ---- [9] fork/resume 的 MCP 重挂序列 ----
{
  const methodLog = path.join(workdir, `methods-fork-${Date.now()}.ndjson`)
  process.env.FAKE_METHOD_LOG = methodLog
  process.env.FAKE_SCENARIO = 'perm'
  process.env.FAKE_PERMISSION_OPTIONS = JSON.stringify(ONCE_ALLOW)
  const mcp = { serverName: 'agentdeck', url: 'http://127.0.0.1:9/mcp', token: 't', toolNames: ['agentdeck_ask_user'] }
  let session
  try {
    session = await createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: permFixture })).start({
      prompt: 'p', workdir, mode: 'yolo', forkFromSessionId: 'sess_src',
      mcpEndpoint: mcp,
      events: { onEvent: () => {}, onTurnEnd: () => {} }
    })
    await wait(150)
    const methods = fs.readFileSync(methodLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const flow = methods.filter((m) => ['session/resume', 'session/fork', 'session/close'].includes(m.method))
    assert(JSON.stringify(flow.map((m) => m.method)) === JSON.stringify(['session/resume', 'session/fork', 'session/close', 'session/close', 'session/resume']), `fork 序列: resume → fork → close×2 → resume 重挂: ${JSON.stringify(flow.map((m) => m.method))}`)
    assert(flow[0].sessionId === 'sess_src' && !flow[0].hasMcp, '首次 resume 源会话（fork 运行时不带 mcpServers）')
    assert(flow.at(-1).sessionId === 'sess_src-forked' && flow.at(-1).hasMcp, '最终 resume 落在新 fork 会话并重挂 mcpServers')
    assert(session.sessionId === 'sess_src-forked', 'fork 产出的新 sessionId 原样返回')
  } finally {
    delete process.env.FAKE_METHOD_LOG
    await session?.close().catch(() => {})
  }
}
{
  // 直接 resume 也要重挂 mcpServers
  const methodLog = path.join(workdir, `methods-resume-${Date.now()}.ndjson`)
  process.env.FAKE_METHOD_LOG = methodLog
  process.env.FAKE_SCENARIO = 'perm'
  const mcp = { serverName: 'agentdeck', url: 'http://127.0.0.1:9/mcp', token: 't' }
  let session
  try {
    session = await createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: permFixture })).start({
      prompt: 'p', workdir, mode: 'yolo', resumeSessionId: 'sess_res',
      mcpEndpoint: mcp,
      events: { onEvent: () => {}, onTurnEnd: () => {} }
    })
    await wait(150)
    const methods = fs.readFileSync(methodLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const resume = methods.find((m) => m.method === 'session/resume')
    assert(!!resume && resume.sessionId === 'sess_res' && resume.hasMcp, 'resume 直接重挂 mcpServers')
    assert(session.sessionId === 'sess_res', 'resume 的 sessionId 保持原会话')
  } finally {
    delete process.env.FAKE_METHOD_LOG
    await session?.close().catch(() => {})
  }
}

console.log('✅ SMOKE PASSED')
// 显式退出：断言失败走 assert 的 process.exit(1)，这里兜住成功路径不被残留句柄挂住
process.exit(0)
