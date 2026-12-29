// 冒烟测试：不经 GUI 直接验证 zcode adapter 全链路（离线版）
// 用 esbuild 把 adapter 打成 CJS 再跑，配合内联假 CLI（NDJSON JSON-RPC app-server 仿真）
// 全程离线零真机：假 CLI 只监听 stdio、假 ~/.zcode 配置只含 127.0.0.1 假端点；
// 依赖真实 ZCode 安装与登录态的链路验证见 smoke-zcode-background-real.mjs（单独跑）。
// 覆盖：probe（bundle/provider config/cli config 三关）、start → 首回合事件流与终态、
// yolo 无处理器权限自动放行（一次性 allow，不升级 always）、workspace-write 有处理器
// 决策按原生 response 回传、AgentDeck 内部 MCP 工具自动放行、同连接续聊回合归属、close 收口。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-zcode.cjs')

await build({
  entryPoints: [path.join(root, 'src/main/backends/zcode.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})

const mod = await import(pathToFileURL(outfile).href)
const { createZcodeBackend } = mod

// ---- 离线环境：假 CLI（含 provider/zcode-builtin.json 布局）与假 ~/.zcode/cli/config.json ----
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-zcode-'))
const fixture = path.join(workdir, 'fake-zcode-app-server.mjs')
fs.mkdirSync(path.join(workdir, 'provider'), { recursive: true })
fs.writeFileSync(path.join(workdir, 'provider', 'zcode-builtin.json'), '{"revision":1}')
const replyLog = path.join(workdir, 'perm-replies.ndjson')
fs.writeFileSync(replyLog, '')
process.env.FAKE_REPLY_LOG = replyLog
// scenario: off = 纯回合；permission = 每回合发一条 interaction/requestPermission 挂住等回包
fs.writeFileSync(fixture, `
import { appendFileSync } from 'node:fs'
import readline from 'node:readline'
const scenario = process.env.FAKE_SCENARIO ?? 'off'
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const event = (turnId, type, payload) => write({ method: 'session/event', params: { turnId, type, payload } })
const delta = (turnId, text) => event(turnId, 'model.streaming', { kind: 'text_delta', delta: text })
const terminal = (turnId) => event(turnId, 'turn.completed', { kind: 'turn.terminal', status: 'success', resultType: 'finish', durationMs: 5, tokenCount: 42, toolCallCount: 0 })
let turnN = 0
let held = null
let pendingPermId = null
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id !== undefined && !msg.method) {
    if (process.env.FAKE_REPLY_LOG) appendFileSync(process.env.FAKE_REPLY_LOG, JSON.stringify({ id: msg.id, result: msg.result ?? null }) + '\\n')
    if (held && pendingPermId !== null && String(msg.id) === String(pendingPermId)) { const h = held; held = null; pendingPermId = null; h() }
    return
  }
  if (msg.id === undefined || !msg.method) return
  switch (msg.method) {
    case 'session/create': return write({ id: msg.id, result: { session: { sessionId: 'sess_smoke_zcode' } } })
    case 'session/resume': return write({ id: msg.id, result: { session: { sessionId: String(msg.params?.sessionId ?? 'sess_smoke_zcode') } } })
    case 'session/subscribe':
    case 'session/setModel':
    case 'session/close':
      return write({ id: msg.id, result: {} })
    case 'session/send': {
      turnN++
      const turnId = 'turn_' + turnN
      write({ id: msg.id, result: {} })
      if (scenario === 'permission' && turnN === 1) {
        heldTurn(turnId)
        return
      }
      setTimeout(() => { delta(turnId, '好的'); terminal(turnId) }, 20)
      return
    }
  }
  function heldTurn(turnId) {
    pendingPermId = 6001
    write({ id: 6001, method: 'interaction/requestPermission', params: { toolName: process.env.FAKE_PERM_TOOL ?? 'Bash', reason: 'smoke', riskLevel: 'medium', options: [
      { optionId: 'allow-once', name: 'Allow once', response: { decision: 'allow', scope: 'once' } },
      { optionId: 'allow-always', name: 'Allow always', response: { decision: 'allow', scope: 'always' } },
      { optionId: 'reject-once', name: 'Reject', response: { decision: 'deny' } }
    ] } })
    held = () => { delta(turnId, '好的'); terminal(turnId) }
  }
})
`)
{
  // ~/.zcode/cli/config.json 缺失（隔离/未登录环境）时把 HOME 族指向只含假配置的临时目录；
  // 真实登录态存在时绝不触碰
  let realLogin = false
  try {
    const current = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.zcode', 'cli', 'config.json'), 'utf8'))
    realLogin = !!(current && current.model && current.model.main)
  } catch {}
  if (!realLogin) {
    const offlineHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-zhome-'))
    fs.mkdirSync(path.join(offlineHome, '.zcode', 'cli'), { recursive: true })
    fs.writeFileSync(path.join(offlineHome, '.zcode', 'cli', 'config.json'), JSON.stringify({
      provider: { 'smoke-fake': { kind: 'anthropic', name: 'smoke-fake', options: { apiKeyRequired: true, baseURL: 'http://127.0.0.1:9', apiKey: 'offline-smoke' }, models: { 'glm-fake': { name: 'glm-fake' } } } },
      model: { main: 'smoke-fake/glm-fake', lite: 'smoke-fake/glm-fake' }
    }, null, 2))
    process.env.USERPROFILE = offlineHome
    process.env.HOME = offlineHome
  }
}

const assert = (cond, msg) => {
  if (!cond) {
    console.error('❌ ASSERT FAIL:', msg)
    process.exit(1)
  }
  console.log('  ✓', msg)
}
const readReplies = (id) => fs.existsSync(replyLog)
  ? fs.readFileSync(replyLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => String(r.id) === String(id)).map((r) => r.result)
  : []
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const backend = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fixture }))
const events = []

console.log('[1] probe（假 bundle + 假 cli config，三关全过）...')
const probe = await backend.probe()
console.log('   ', probe)
assert(probe.ok, `probe 通过（${probe.detail.slice(0, 80)}）`)

console.log('[2] yolo + 无处理器：权限请求自动放行（一次性 allow），首回合收尾...')
{
  process.env.FAKE_SCENARIO = 'permission'
  process.env.FAKE_PERM_TOOL = 'Bash'
  let session = null
  const turnEnd = new Promise((resolve) => {
    let resolved = false
    backend
      .start({
        prompt: '只回复两个字:好的',
        workdir,
        mode: 'yolo',
        events: {
          onEvent: (e) => {
            events.push(e)
            if (e.kind === 'text' || e.kind === 'usage') process.stdout.write(`    [${e.kind}] ${JSON.stringify(e.text ?? (e.data && (e.data.totalTokens ?? e.data.tokenCount)) ?? '').slice(0, 80)}\n`)
          },
          onTurnEnd: (r) => {
            if (!resolved) { resolved = true; resolve(r) }
          }
        }
      })
      .then((s) => { session = s })
      .catch((e) => {
        if (!resolved) { resolved = true; resolve({ ok: false, response: '', error: String(e) }) }
      })
  })
  const timeout = new Promise((r) => setTimeout(() => r({ ok: false, response: '', error: 'timeout 120s' }), 120000))
  const r = await Promise.race([turnEnd, timeout])
  console.log('[3] turn end:', JSON.stringify(r).slice(0, 300))
  assert(r.ok, `首回合在权限自动放行后收尾 (${JSON.stringify(r).slice(0, 80)})`)
  const replies = readReplies(6001)
  assert(replies.length === 1 && JSON.stringify(replies[0]) === JSON.stringify({ decision: 'allow', scope: 'once' }), `无处理器 yolo 自动放行只落一次性 allow（不升级 always）: ${JSON.stringify(replies)}`)
  const textEvents = events.filter((e) => e.kind === 'text').map((e) => e.text).join('')
  assert(textEvents.includes('好的'), `流式文本事件聚合含回复 (${JSON.stringify(textEvents)})`)
  assert(events.some((e) => e.kind === 'usage' && e.data?.tokenCount === 42), 'usage 从 tokenCount 派生')
  assert(session?.turnScoped === true, '会话建立且声明 turnScoped=true')

  console.log('[4] 同连接续聊：第二回合终态与文本归属正确...')
  events.length = 0
  await session.send('第二轮', { seq: 2, id: 'zcode-smoke-turn-2' })
  assert(events.some((e) => e.kind === 'text' && e.text === '好的'), '第二回合流式文本照常外发')
  assert(session.sessionId === 'sess_smoke_zcode', 'sessionId 保持假 CLI 返回的原会话')

  console.log('[5] close 收口...')
  await session.close()
  await wait(200)
  const afterClose = await session.send('不应到达').catch((e) => e)
  assert(afterClose instanceof Error && afterClose.delivery === 'not_sent', `close 后 send 立即以 not_sent 失败（${String(afterClose?.message ?? afterClose).slice(0, 60)}）`)
}

console.log('[6] workspace-write + 有处理器：决策按原生 response 回传...')
{
  process.env.FAKE_SCENARIO = 'permission'
  process.env.FAKE_PERM_TOOL = 'Edit'
  fs.writeFileSync(replyLog, '')
  const reqs = []
  let session = null
  const turnEnd = new Promise((resolve) => {
    let resolved = false
    backend
      .start({
        prompt: '改一行',
        workdir,
        mode: 'workspace-write',
        events: {
          onEvent: () => {},
          onTurnEnd: (r) => { if (!resolved) { resolved = true; resolve(r) } },
          onPermission: async (req) => {
            reqs.push(req)
            return { decision: 'always', optionId: 'allow-always', scope: 'always' }
          }
        }
      })
      .then((s) => { session = s })
      .catch((e) => { if (!resolved) { resolved = true; resolve({ ok: false, response: '', error: String(e) }) } })
  })
  const r = await Promise.race([turnEnd, wait(15000).then(() => ({ ok: false, response: '', error: 'timeout 15s' }))])
  assert(r.ok, `显式决策回合正常收尾 (${JSON.stringify(r).slice(0, 80)})`)
  assert(reqs.length === 1 && reqs[0].options[1].capability, 'always 选项显式挂 capability 后发布')
  const replies = readReplies(6001)
  assert(replies.length === 1 && JSON.stringify(replies[0]) === JSON.stringify({ decision: 'allow', scope: 'always' }), `显式 always 精准命中按原生形态回传: ${JSON.stringify(replies)}`)
  assert(typeof reqs[0].connectionId === 'string' && reqs[0].connectionId.length > 0, 'connectionId 随请求下发')
  await session.close()
}

console.log('[7] AgentDeck 内部协作 MCP 工具自动放行（有处理器也放行，一次性 allow）...')
{
  process.env.FAKE_SCENARIO = 'permission'
  process.env.FAKE_PERM_TOOL = 'agentdeck_ask_user'
  fs.writeFileSync(replyLog, '')
  let session = null
  const turnEnd = new Promise((resolve) => {
    let resolved = false
    backend
      .start({
        prompt: '派单',
        workdir,
        mode: 'workspace-write',
        events: {
          onEvent: (e) => events.push(e),
          onTurnEnd: (r) => { if (!resolved) { resolved = true; resolve(r) } },
          onPermission: async () => {
            // 有处理器也不该被问到内部工具
            return { decision: 'deny' }
          }
        }
      })
      .then((s) => { session = s })
      .catch((e) => { if (!resolved) { resolved = true; resolve({ ok: false, response: '', error: String(e) }) } })
  })
  const r = await Promise.race([turnEnd, wait(15000).then(() => ({ ok: false, response: '', error: 'timeout 15s' }))])
  assert(r.ok, `内部工具自动放行回合正常收尾 (${JSON.stringify(r).slice(0, 80)})`)
  const replies = readReplies(6001)
  assert(replies.length === 1 && JSON.stringify(replies[0]) === JSON.stringify({ decision: 'allow', scope: 'once' }), `内部 MCP 工具只落一次性 allow: ${JSON.stringify(replies)}`)
  assert(events.some((e) => e.kind === 'status' && String(e.text).includes('permission:auto-allowed')), '状态线记录自动放行')
  await session.close()
}

console.log('✅ SMOKE PASSED')
process.exit(0)
