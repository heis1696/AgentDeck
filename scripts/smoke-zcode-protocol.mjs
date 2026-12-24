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

// ---- [1] 新终态形状 ----
console.log('[1] turn.terminal 事实形状（0.16.x，无 response/usage 字段）...')
{
  process.env.FAKE_SCENARIO = 'terminal-new-shape'
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixture }))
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
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixture }))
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
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixture }))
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
  if (msg.method === 'session/stop') {
    write({ id: msg.id, result: {} })
    delta('turn_A', 'LATE-turn_A'); telemetry('turn_A'); completed('turn_A', 'text-turn_A')
    return
  }
  write({ id: msg.id, result: {} })
  if (msg.method !== 'session/send') return
  sends++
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

console.log('✅ SMOKE PASSED')
