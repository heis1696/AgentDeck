// 冒烟：zcode 后台任务回调回合（子单 B）——CLI 自挂后台任务期间不判完成，回调后续跑收尾
// [0] 台账纯函数面（zcode-background.ts esbuild 直连）：载荷识别 / 终态分类 / 兜底正则 /
//     回调回合识别 OR 条件 / 环境变量覆盖 / 登记移除
// [1] bg-callback      : 等待期不判完成不发 final；回调后收尾一次，response 是回调内容
// [2] bg-multi         : 两任务两回调 + 回调里再起新任务，仍只收尾一次
// [3] bg-delegate      : 委派标记跨回合段累加（原回合的 <delegate> 不丢）
// [4] bg-wait-send     : 等待期追问直发（不走 15 秒串行化），回调照常收尾
// [5] bg-callback-active-send : 回调进行中追问 → 先 stop 再发；被中断回调段不发 final
// [6] bg-wait-cap      : 等待总上限到点按正常收尾结束（ok=true + 超时状态行）
// [7] bg-then-exit     : 等待期进程退出 → ok=false 收尾一次
// [8] keepalive        : 等待期 onHeartbeat 被持续调用（runner 空转看门狗续命）
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const root = path.resolve(import.meta.dirname, '..')

const adapterOut = path.join(root, 'out', 'smoke-zcode-background-adapter.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/zcode.ts')],
  outfile: adapterOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const ledgerOut = path.join(root, 'out', 'smoke-zcode-background-ledger.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/zcode-background.ts')],
  outfile: ledgerOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const { createZcodeBackend } = await import(pathToFileURL(adapterOut).href)
const bg = await import(pathToFileURL(ledgerOut).href)

const fixture = path.join(root, 'scripts', 'fixtures', 'fake-zcode-app-server.mjs')
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-zbg-'))

let failed = false
const assert = (cond, msg) => {
  if (!cond) throw new Error(`ASSERT FAIL: ${msg}`)
  console.log('  ✓', msg)
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const withTimeout = (p, ms, label) => Promise.race([
  p,
  wait(ms).then(() => { throw new Error(`TIMEOUT: ${label}`) })
])
const waitUntil = (fn, ms = 6000, label = 'condition') => new Promise((resolve, reject) => {
  const t0 = Date.now()
  const tick = () => {
    let ok = false
    try { ok = fn() } catch {}
    if (ok) return resolve()
    if (Date.now() - t0 > ms) return reject(new Error(`TIMEOUT: ${label}`))
    setTimeout(tick, 15)
  }
  tick()
})
const isWaitingStatus = (e) => e.kind === 'status' && /后台任务还在跑/.test(e.text ?? '')

async function runScenario({ scenario, env = {} }) {
  process.env.FAKE_SCENARIO = scenario
  for (const [k, v] of Object.entries(env)) process.env[k] = v
  const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixture }))
  const events = []
  const turnEnds = []
  const heartbeats = []
  const state = { heartbeatsAtWait: -1 }
  let session = null
  let resolveFirst = null
  const firstTurnEnd = new Promise((resolve) => { resolveFirst = resolve })
  const settleFirst = (r) => { if (turnEnds.length === 1) resolveFirst?.(r) }
  backend.start({
    prompt: 'hi',
    workdir,
    mode: 'yolo',
    turn: { seq: 1, id: 'bg-turn-1' },
    events: {
      onEvent: (e) => {
        events.push(e)
        if (isWaitingStatus(e) && state.heartbeatsAtWait < 0) state.heartbeatsAtWait = heartbeats.length
      },
      onHeartbeat: () => { heartbeats.push(Date.now()) },
      onTurnEnd: (r) => {
        turnEnds.push(r)
        settleFirst(r)
      }
    }
  }).then((s) => { session = s }).catch((e) => {
    // start 失败也要让 await firstTurnEnd 有结果（按失败收尾），不能悬住
    if (!turnEnds.length) {
      turnEnds.push({ ok: false, response: '', error: String(e) })
      settleFirst(turnEnds[0])
    }
  })
  return {
    events,
    turnEnds,
    heartbeats,
    state,
    firstTurnEnd,
    getSession: () => session,
    async close() {
      delete process.env.FAKE_SCENARIO
      delete process.env.AGENTDECK_BG_WAIT_CAP_MS
      delete process.env.AGENTDECK_BG_KEEPALIVE_MS
      if (session) await session.close().catch(() => {})
    }
  }
}

async function scenario(name, env, body) {
  console.log(`[${name}] ...`)
  const run = await runScenario({ scenario: name, env })
  try {
    await body(run)
  } catch (error) {
    failed = true
    console.error(`❌ [${name}]`, error instanceof Error ? error.message : error)
    await run.close().catch(() => {})
    process.exit(1)
  }
  await run.close().catch(() => {})
}

// ---- [0] 台账纯函数面 ----
console.log('[0] zcode-background 纯函数面...')
{
  assert(bg.isZcodeBackgroundUpdate({ taskId: 'exec_1', status: 'running' }) === true, 'taskId+status 双确认识别')
  assert(bg.isZcodeBackgroundUpdate({ taskId: 'exec_1' }) === false, '缺 status 不识别')
  assert(bg.isZcodeBackgroundUpdate({ status: 'running' }) === false, '缺 taskId 不识别')
  assert(bg.isZcodeBackgroundUpdate({ messageCount: 3 }) === false, '无关载荷（messageCount）不识别')
  assert(bg.backgroundStatusIsTerminal('completed') && bg.backgroundStatusIsTerminal('failed') && bg.backgroundStatusIsTerminal('killed') && bg.backgroundStatusIsTerminal('cancelled') && bg.backgroundStatusIsTerminal('lost'), '终态族识别')
  assert(!bg.backgroundStatusIsTerminal('running') && !bg.backgroundStatusIsTerminal('pending') && !bg.backgroundStatusIsTerminal('queued') && !bg.backgroundStatusIsTerminal('starting'), '在跑族不误判终态')
  const up = bg.backgroundEntryFromUpdate({ taskId: 'exec_1', status: 'running', toolCallId: 'call_1', toolName: 'Bash', taskKind: 'bash', command: 'sleep 12', description: 'Sleep 12 seconds' })
  assert(up && !up.terminal && up.entry.description === 'Sleep 12 seconds' && up.entry.toolName === 'Bash', '登记条目解析')
  assert(bg.backgroundEntryFromUpdate({ taskId: 'exec_1', status: 'completed' })?.terminal === true, '完成 status 标记终态')
  assert(bg.backgroundEntryFromUpdate({ messageCount: 3 }) === null, '无关载荷解析返回 null')
  assert(bg.backgroundTaskLabel(up.entry) === 'Sleep 12 seconds', '文案优先 description')
  assert(bg.backgroundTaskLabel({ taskId: 't', toolCallId: '', toolName: 'Agent' }) === 'Agent', '文案回退 toolName')
  assert(bg.backgroundTaskLabel({ taskId: 'exec_x', toolCallId: '', toolName: '' }) === 'exec_x', '文案回退 taskId')
  assert(bg.extractBackgroundTaskIdFromToolResult('Command running in background with ID: exec_abc. Output is being written to: log. You will be notified when it completes.') === 'exec_abc', '兜底 id 捕获不带句末标点')
  assert(bg.extractBackgroundTaskIdFromToolResult('Command running in background with ID: exec_abc') === 'exec_abc', '兜底 id 捕获（无标点结尾）')
  assert(bg.extractBackgroundTaskIdFromToolResult('normal tool output') === null, '普通工具结果不误捕获')
  assert(bg.isBackgroundCallbackTurnStart({ backgroundSource: 'bash', inputSource: 'background_task' }) === true, '回调回合识别（backgroundSource）')
  assert(bg.isBackgroundCallbackTurnStart({ inputSource: 'background_task' }) === true, '回调回合识别（仅 inputSource，OR 条件）')
  assert(bg.isBackgroundCallbackTurnStart({}) === false && bg.isBackgroundCallbackTurnStart({ backgroundSource: '' }) === false && bg.isBackgroundCallbackTurnStart({ inputSource: 'user' }) === false, '普通回合不识别为回调')
  process.env.AGENTDECK_BG_KEEPALIVE_MS = '123'
  assert(bg.bgKeepaliveMs() === 123, 'AGENTDECK_BG_KEEPALIVE_MS 覆盖生效')
  delete process.env.AGENTDECK_BG_KEEPALIVE_MS
  assert(bg.bgKeepaliveMs() === 20_000, '续命间隔默认 20s')
  process.env.AGENTDECK_BG_WAIT_CAP_MS = '456'
  assert(bg.bgWaitCapMs() === 456, 'AGENTDECK_BG_WAIT_CAP_MS 覆盖生效')
  delete process.env.AGENTDECK_BG_WAIT_CAP_MS
  assert(bg.bgWaitCapMs() === 4 * 60 * 60 * 1000, '等待总上限默认 4h')
  const ledger = bg.createZcodeBackgroundLedger()
  assert(ledger.size() === 0, '空台账')
  assert(ledger.register({ taskId: 'a', toolCallId: 'c', toolName: 'Bash' }) === 'added', '登记返回 added')
  assert(ledger.register({ taskId: 'a', toolCallId: 'c', toolName: 'Bash' }) === 'updated', '重复登记合并返回 updated')
  assert(ledger.size() === 1 && ledger.has('a'), '台账计数')
  assert(ledger.remove('a')?.taskId === 'a', '移除返回条目')
  assert(ledger.remove('a') === null, '未登记任务移除返回 null（不重复发状态行）')
  ledger.register({ taskId: 'b', toolCallId: 'c2', toolName: 'Agent', taskKind: 'subagent' })
  ledger.clear()
  assert(ledger.size() === 0, 'clear 清空')
}

// ---- [1] bg-callback ----
await scenario('bg-callback', {}, async (run) => {
  await waitUntil(() => run.events.some(isWaitingStatus), 6000, '等待状态出现')
  await wait(200)
  assert(run.turnEnds.length === 0, '等待期不判完成（onTurnEnd 未调用）')
  assert(!run.events.some((e) => e.kind === 'final'), '等待期不发 final')
  const r = await withTimeout(run.firstTurnEnd, 8000, '回调后收尾')
  assert(r.ok, `回调后正常收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('CALLBACK-DONE'), '最终 response 是回调回合内容')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
  assert(finals[0].text.includes('CALLBACK-DONE'), 'final 内容是回调回合文本')
  const statuses = run.events.filter((e) => e.kind === 'status').map((e) => e.text ?? '')
  assert(statuses.some((t) => t.includes('后台任务已启动')), '状态行：后台任务已启动')
  assert(statuses.some((t) => t.includes('后台任务已完成')), '状态行：后台任务已完成')
  assert(statuses.some((t) => t.includes('后台任务还在跑')), '状态行：后台任务还在跑')
  assert(statuses.some((t) => t.includes('继续执行')), '状态行：继续执行')
  assert(run.events.some((e) => e.kind === 'text' && (e.text ?? '').includes('STARTED')), '首回合文本照常流出')
})

// ---- [2] bg-multi ----
await scenario('bg-multi', {}, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 12000, '多回调收尾')
  assert(r.ok, `多回调后收尾一次 (got ${JSON.stringify(r).slice(0, 120)})`)
  assert((r.response ?? '').includes('CB2-DONE'), '最终 response 是最后一轮回调内容')
  await wait(400)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
  const waits = run.events.filter(isWaitingStatus)
  assert(waits.length >= 2, `每个回合段后各进一次等待（got ${waits.length} 次）`)
  assert(run.events.some((e) => e.kind === 'status' && /后台任务已启动/.test(e.text ?? '') && /exec_c/.test(e.text ?? '')), '回调回合里新起的后台任务已登记')
})

// ---- [3] bg-delegate ----
await scenario('bg-delegate', {}, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 8000, '委派标记收尾')
  assert(r.ok, '正常收尾')
  assert((r.delegationText ?? '').includes('<delegate'), `委派标记跨回合段累加不丢（got ${JSON.stringify(r.delegationText ?? '').slice(0, 120)}）`)
  assert((r.delegationText ?? '').includes('CALLBACK-DONE'), '委派扫描包含回调回合文本')
})

// ---- [4] bg-wait-send ----
await scenario('bg-wait-send', {}, async (run) => {
  await waitUntil(() => run.getSession() && run.events.some(isWaitingStatus), 6000, '等待状态出现')
  const t0 = Date.now()
  await withTimeout(run.getSession().send('追加', { seq: 2, id: 'bg-turn-2' }), 9000, '等待期追问')
  const elapsed = Date.now() - t0
  assert(elapsed < 3000, `追问直发、不走 15 秒串行化（耗时 ${Math.round(elapsed)}ms）`)
  assert(run.events.some((e) => e.kind === 'text' && (e.text ?? '').includes('APPEND-REPLY')), '追问回合文本照常流出')
  const r = await withTimeout(run.firstTurnEnd, 10000, '回调后收尾')
  assert(r.ok && (r.response ?? '').includes('CB-DONE'), '追问后回调照常收尾，最终结果是回调内容')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
})

// ---- [5] bg-callback-active-send ----
await scenario('bg-callback-active-send', {}, async (run) => {
  await waitUntil(() => run.events.some((e) => e.kind === 'status' && /继续执行/.test(e.text ?? '')), 6000, '回调回合开始')
  await wait(120)
  assert(run.turnEnds.length === 0, '挂起的回调回合不收尾')
  const t0 = Date.now()
  await withTimeout(run.getSession().send('急事', { seq: 2, id: 'bg-turn-2' }), 12000, '打断回调的追问')
  assert(Date.now() - t0 < 14000, '打断路径在可控时间内完成（先 stop 再发）')
  const r = await withTimeout(run.firstTurnEnd, 8000, '追问回合收尾')
  assert(r.ok, `追问回合正常收尾 (got ${JSON.stringify(r).slice(0, 120)})`)
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
  assert(finals[0].text.includes('URGENT-REPLY'), '最终结果是追问那轮的回答')
  assert(!finals[0].text.includes('CALLBACK-PARTIAL'), '被中断的回调段不发 final')
})

// ---- [6] bg-wait-cap ----
await scenario('bg-wait-cap', { AGENTDECK_BG_WAIT_CAP_MS: '700' }, async (run) => {
  const r = await withTimeout(run.firstTurnEnd, 10000, '等待上限收尾')
  assert(r.ok === true, '等待上限按正常收尾结束（ok=true）')
  assert((r.response ?? '').includes('STARTED'), '收尾带最后一个回合段结果')
  assert(run.events.some((e) => e.kind === 'status' && /等待后台任务超时/.test(e.text ?? '')), '有超时状态行')
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
  const finals = run.events.filter((e) => e.kind === 'final')
  assert(finals.length === 1, `final 恰好一次（got ${finals.length}）`)
})

// ---- [7] bg-then-exit ----
await scenario('bg-then-exit', {}, async (run) => {
  await waitUntil(() => run.events.some(isWaitingStatus), 6000, '等待状态出现')
  const r = await withTimeout(run.firstTurnEnd, 8000, '退出后收尾')
  assert(r.ok === false, `等待期进程退出以错误收尾（got ok=${r.ok}）`)
  assert(/进程退出/.test(r.error ?? ''), `错误说明进程退出（got ${String(r.error).slice(0, 80)}）`)
  await wait(300)
  assert(run.turnEnds.length === 1, `onTurnEnd 恰好一次（got ${run.turnEnds.length}）`)
})

// ---- [8] keepalive ----
await scenario('bg-callback', { AGENTDECK_BG_KEEPALIVE_MS: '40' }, async (run) => {
  await waitUntil(() => run.state.heartbeatsAtWait >= 0, 6000, '等待状态出现')
  const at = run.state.heartbeatsAtWait
  const r = await withTimeout(run.firstTurnEnd, 8000, '回调后收尾')
  assert(r.ok, '回调后正常收尾')
  assert(run.heartbeats.length >= at + 2, `等待期看门狗被续命（等待期心跳 ${run.heartbeats.length - at} 次）`)
})

if (failed) process.exit(1)
console.log('✅ SMOKE PASSED')
