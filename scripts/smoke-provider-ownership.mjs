// 冒烟：DSH ACP 与 ZCode 两个阻塞审批后端的归属矩阵专项（teardown §5「每次观测究竟属于
// 哪个账户与会话」+ §5.4 代际门禁不倒退）。假 CLI 离线驱动，严禁真机。
// 矩阵：
//   [回合归属]   事件/终态/权限决策挂 arrive 时的不可变回合身份，旧回合迟到帧不外发
//   [连接归属]   connectionId 按真实连接生成不复用，回包只发往本连接的本原生请求 id
//   [单回包]     同号替换作废旧槽恰回包一次；撤卡/闭连后迟到决策静默丢弃
//   [停机撤卡]   stop（回合中止）/close（连接终结）撤销全部在途审批，不残留可误答的 pending
//   [传输证据]   关闭后 send 携带 not_sent，未写出不回落、写出后失联按 uncertain 禁自动重发
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ownership-'))
const assert = (cond, msg) => {
  if (!cond) {
    console.error('❌ ASSERT FAIL:', msg)
    process.exit(1)
  }
  console.log('  ✓', msg)
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const readReplies = (log, id) => fs.existsSync(log)
  ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => String(r.id) === String(id)).map((r) => r.result)
  : []

// ════════════════════════════ DSH ACP ════════════════════════════
console.log('── DSH ACP 归属矩阵 ──')
const dshOutfile = path.join(root, 'out', 'smoke-provider-ownership-dsh.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/dsh-acp.ts')], outfile: dshOutfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { startDshAcpSession } = await import(pathToFileURL(dshOutfile).href)

// 假 ACP server：回包全量落盘；'HOLD_PERM' 挂住回合等回包/撤卡；首回合直接完成
const dshFake = path.join(tmp, 'fake-dsh-acp.mjs')
fs.writeFileSync(dshFake, `
import fs from 'node:fs'
let sessionCount = 0
let turnCount = 0
let pendingPrompt = null
let permissionWaiter = null
let buf = ''
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const update = (sid, text) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
const finishPrompt = (msg) => {
  turnCount++
  update(msg.params.sessionId, 'reply-' + turnCount)
  send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  pendingPrompt = null
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => {
  buf += c
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    else if (msg.method === 'session/new') { sessionCount++; send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'own-sess-' + sessionCount } }) }
    else if (msg.method === 'session/prompt') {
      const text = (msg.params.prompt ?? []).map((b) => b.text).join('')
      if (text.includes('HOLD_PERM') && turnCount >= 1) {
        update('foreign-session', 'cross-session')
        send({ jsonrpc: '2.0', id: 8799, method: 'session/request_permission', params: { sessionId: 'foreign-session', options: [] } })
        pendingPrompt = msg
        send({ jsonrpc: '2.0', id: 8801, method: 'session/request_permission', params: { sessionId: msg.params.sessionId, toolCall: { toolCallId: 'call-hold' }, options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }] } })
        permissionWaiter = () => finishPrompt(msg)
        return
      }
      finishPrompt(msg)
    }
    else if (msg.method === 'session/cancel') {
      if (pendingPrompt) { const p = pendingPrompt; pendingPrompt = null; send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'cancelled' } }) }
    }
    else if (!msg.method && msg.id === 8801) {
      try { fs.appendFileSync(process.argv[3] + '.permlog', JSON.stringify(msg.result) + '\\n') } catch {}
      const w = permissionWaiter; permissionWaiter = null; w?.()
    }
  }
})
`)
const dshPermLog = path.join(tmp, 'examples', 'acp-agent', 'agentdeck.cordis.yml.permlog')
const dshPermlogLines = () => (fs.existsSync(dshPermLog) ? fs.readFileSync(dshPermLog, 'utf8').trim().split('\n').filter(Boolean).length : 0)

{
  // D1 回合归属：终态与权限决策各自携带 arrive 回合的不可变 stamp
  const turnEnds = []
  const permTurns = []
  const observed = []
  const t1 = { seq: 1, id: 'own-dsh-t1' }
  const t2 = { seq: 2, id: 'own-dsh-t2' }
  let session = null
  session = await startDshAcpSession({
    prompt: '你好', workdir: tmp, mode: 'workspace-write', turn: t1,
    events: {
      onEvent: event => observed.push(event.text), onHeartbeat: () => {}, onSessionId: () => {},
      onTurnEnd: (r, turn) => turnEnds.push(turn?.id ?? null),
      onPermission: async (req, turn) => { permTurns.push(turn?.id ?? null); return { decision: 'allow', optionId: 'allow-once' } }
    },
    acp: { node: process.execPath, bin: dshFake, repoRoot: tmp }
  })
  await session.send('HOLD_PERM', t2)
  assert(JSON.stringify(turnEnds) === JSON.stringify([t1.id, t2.id]), `两个终态各带自己的 stamp (${JSON.stringify(turnEnds)})`)
  assert(!observed.includes('cross-session'), 'ACP 丢弃其他会话的正文')
  assert(JSON.stringify(permTurns) === JSON.stringify([t2.id]), `权限决策挂 arrive 回合 (${JSON.stringify(permTurns)})`)
  await session.close()
}
{
  // D2 连接归属：两个会话的 connectionId 不复用；同号替换恰回包一次
  const ids = new Set()
  for (let i = 0; i < 2; i++) {
    let captured = null
    const s = await startDshAcpSession({
      prompt: '你好', workdir: tmp, mode: 'workspace-write',
      events: {
        onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: () => {}, onSessionId: () => {},
        onPermission: async (req) => { captured = req; return { decision: 'allow', optionId: 'allow-once' } }
      },
      acp: { node: process.execPath, bin: dshFake, repoRoot: tmp }
    })
    void s.send('HOLD_PERM').catch(() => {})
    for (let attempt = 0; attempt < 100 && !captured; attempt++) await wait(20)
    assert(!!captured && captured.requestId === 8801, '原生请求 id 原样保留（8801）')
    ids.add(captured.connectionId)
    await s.close()
  }
  assert(ids.size === 2, `connectionId 逐连接生成不复用 (${ids.size} 个)`)
}
{
  // D3 停机撤卡：stop 撤销在途审批，迟到决策不再回包；回合以取消收场
  const reqs = []
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const s = await startDshAcpSession({
    prompt: '你好', workdir: tmp, mode: 'workspace-write',
    events: {
      onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: () => {}, onSessionId: () => {},
      onPermission: (req) => { reqs.push(req); return gate.then(() => ({ decision: 'allow', optionId: 'allow-once' })) }
    },
    acp: { node: process.execPath, bin: dshFake, repoRoot: tmp }
  })
  const hung = s.send('HOLD_PERM').then(() => 'resolved', (e) => e)
  for (let attempt = 0; attempt < 100 && !reqs.length; attempt++) await wait(20)
  const before = dshPermlogLines()
  await s.stop()
  assert(reqs[0].connectionSignal.aborted, 'stop 撤卡：在途撤销信号立即 abort')
  release()
  const stopResult = await hung
  assert(stopResult !== 'resolved' && stopResult.delivery === 'accepted', `中止回合以受理证据失败收场（got ${JSON.stringify(stopResult?.delivery ?? stopResult)}）`)
  await wait(150)
  assert(dshPermlogLines() === before, '撤卡后迟到的决策不再回包')
  await s.close()
}
{
  // D4 闭连撤卡 + 传输证据：close 撤卡后，已写出的在途回合按已有证据收场（绝不降级
  // not_sent 触发重发），close 后的新 send 才是 not_sent；终态恰结算一次
  const reqs = []
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  let endCount = 0
  const s = await startDshAcpSession({
    prompt: '你好', workdir: tmp, mode: 'workspace-write',
    events: {
      onEvent: () => {}, onHeartbeat: () => {}, onSessionId: () => {},
      onTurnEnd: () => { endCount++ },
      onPermission: (req) => { reqs.push(req); return gate.then(() => ({ decision: 'allow', optionId: 'allow-once' })) }
    },
    acp: { node: process.execPath, bin: dshFake, repoRoot: tmp }
  })
  const hung = s.send('HOLD_PERM').catch((e) => e)
  for (let attempt = 0; attempt < 100 && !reqs.length; attempt++) await wait(20)
  const before = dshPermlogLines()
  await s.close()
  assert(reqs[0].connectionSignal.aborted, 'close 撤卡：在途撤销信号立即 abort')
  const inFlight = await hung
  assert(inFlight instanceof Error && (inFlight.delivery === 'accepted' || inFlight.delivery === 'uncertain'), `写出的在途回合按已有证据失败、绝不降级为 not_sent（got ${JSON.stringify(inFlight?.delivery ?? String(inFlight))}）`)
  const fresh = await s.send('不应到达').catch((e) => e)
  assert(fresh instanceof Error && fresh.delivery === 'not_sent', `close 后新 send 立即 not_sent（got ${JSON.stringify(fresh?.delivery ?? String(fresh))}）`)
  release()
  await wait(150)
  assert(dshPermlogLines() === before, '闭连后迟到的决策不再回包')
  await wait(100)
  assert(endCount === 3, `首回合/被关闭回合/关闭后新回合各结算一次终态，迟到的进程退出不追加（${endCount} 次）`)
}

// ════════════════════════════ ZCode ════════════════════════════
console.log('── ZCode 归属矩阵 ──')
const zcodeOutfile = path.join(root, 'out', 'smoke-provider-ownership-zcode.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/zcode.ts')], outfile: zcodeOutfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'] })
const { createZcodeBackend } = await import(pathToFileURL(zcodeOutfile).href)

// 离线 ~/.zcode 布局（真实登录态存在时绝不触碰）
{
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

const zcodeWorkdir = path.join(tmp, 'zwork')
fs.mkdirSync(path.join(zcodeWorkdir, 'provider'), { recursive: true })
fs.writeFileSync(path.join(zcodeWorkdir, 'provider', 'zcode-builtin.json'), '{"revision":1}')
const zcodeFake = path.join(zcodeWorkdir, 'fake-zcode.mjs')
const zcodeReplyLog = path.join(zcodeWorkdir, 'replies.ndjson')
fs.writeFileSync(zcodeFake, `
import { appendFileSync } from 'node:fs'
import readline from 'node:readline'
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const event = (turnId, type, payload) => write({ method: 'session/event', params: { turnId, type, payload } })
const delta = (turnId, text) => event(turnId, 'model.streaming', { kind: 'text_delta', delta: text })
const terminal = (turnId, status = 'success') => event(turnId, 'turn.completed', { kind: 'turn.terminal', status, resultType: status === 'success' ? 'finish' : status, durationMs: 5, tokenCount: 3, toolCallCount: 0 })
let turnN = 0
let held = null
let heldTurnId = ''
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
    case 'session/create': return write({ id: msg.id, result: { session: { sessionId: 'sess_own_zcode' } } })
    case 'session/subscribe':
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
      if (turnN === 1) {
        heldTurnId = turnId
        write({ id: 6599, method: 'interaction/requestPermission', params: { sessionId: 'foreign', toolName: 'Foreign', options: [] } })
        write({ method: 'session/event', params: { sessionId: 'foreign', turnId, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'foreign' } } })
        pendingPermId = 6601
        write({ id: 6601, method: 'interaction/requestPermission', params: { toolName: 'Bash', reason: 'ownership', riskLevel: 'medium', options: [
          { optionId: 'a-once', name: 'Allow once', response: { decision: 'allow', scope: 'once' } },
          { optionId: 'a-always', name: 'Allow always', response: { decision: 'allow', scope: 'always' } },
          { optionId: 'deny', name: 'Deny', response: { decision: 'deny' } }
        ] } })
        held = () => { delta(turnId, 'done'); terminal(turnId) }
        return
      }
      setTimeout(() => { delta(turnId, 'ok-' + turnId); terminal(turnId) }, 20)
    }
  }
})
`)
fs.writeFileSync(zcodeReplyLog, '')
process.env.FAKE_REPLY_LOG = zcodeReplyLog
process.env.AGENTDECK_TURN_CAP_MS = '5000'

const startZcode = async (onPermission) => {
  const permission = []
  const ends = []
  const turnIds = []
  const session = await createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: zcodeFake })).start({
    prompt: 'p', workdir: zcodeWorkdir, mode: 'workspace-write', turn: { seq: 1, id: 'own-z-t1' },
    events: {
      onEvent: () => {},
      onTurnEnd: (r, turn) => { ends.push(r); turnIds.push(turn?.id ?? null) },
      onPermission: async (req, turn) => { permission.push({ req, turnId: turn?.id ?? null }); return onPermission(req) }
    }
  })
  return { session, permission, ends, turnIds }
}

{
  // Z1 连接归属 + 回合归属：connectionId 随请求下发、权限挂 arrive 回合、命中回原生形态
  fs.writeFileSync(zcodeReplyLog, '')
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const run = await startZcode(() => gate.then(() => ({ decision: 'allow', optionId: 'a-once' })))
  const deadline = Date.now() + 1000
  while (!run.permission.length && Date.now() < deadline) await wait(20)
  const { req, turnId } = run.permission[0]
  assert(typeof req.connectionId === 'string' && req.connectionId.length > 0, 'connectionId 随请求下发')
  assert(turnId === 'own-z-t1', `权限挂 arrive 回合 (${turnId})`)
  assert(req.requestId === 6601, '原生请求 id 原样保留（6601）')
  release()
  const endDeadline = Date.now() + 5000
  while (run.ends.length < 1 && Date.now() < endDeadline) await wait(10)
  assert(run.ends.length === 1 && run.ends[0].ok, '权限放行后回合正常收尾')
  assert(JSON.stringify(run.turnIds) === JSON.stringify(['own-z-t1']), `终态挂同一回合身份 (${JSON.stringify(run.turnIds)})`)
  assert(run.permission.length === 1 && !run.ends[0].response.includes('foreign'), 'ZCode 隔离其他会话的正文与审批')
  assert(readReplies(zcodeReplyLog, 6599)[0]?.decision === 'deny', '串会话权限请求安全拒绝')
  const replies = readReplies(zcodeReplyLog, 6601)
  assert(replies.length === 1 && JSON.stringify(replies[0]) === JSON.stringify({ decision: 'allow', scope: 'once' }), `命中选项按协议原样回传: ${JSON.stringify(replies)}`)
  await run.session.close()
}
{
  // Z2 切回合撤卡：send supersedes 挂住权限的旧回合，迟到决策不再回包
  fs.writeFileSync(zcodeReplyLog, '')
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const run = await startZcode(() => gate.then(() => ({ decision: 'allow', optionId: 'a-once' })))
  await wait(200)
  assert(run.ends.length === 0, '旧回合因权限挂住未收尾')
  const supersede = run.session.send('B', { seq: 2, id: 'own-z-t2' }).then(() => 'ok', (e) => String(e.message))
  const endDeadline = Date.now() + 5000
  while (run.ends.length < 1 && Date.now() < endDeadline) await wait(10)
  assert(run.ends.length === 1 && run.ends[0].ok && (run.ends[0].response ?? '').includes('ok-turn_2'), '新回合正常收尾')
  release()
  assert(await supersede === 'ok', 'superseding send 成功收场')
  await wait(200)
  assert(readReplies(zcodeReplyLog, 6601).length === 0, '被放弃回合的迟到决策不回包（切回合撤卡生效）')
  await run.session.close()
}
{
  // Z3 停机撤卡：session.stop() 撤销在途审批，迟到决策静默丢弃
  fs.writeFileSync(zcodeReplyLog, '')
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const run = await startZcode(() => gate.then(() => ({ decision: 'allow', optionId: 'a-once' })))
  await wait(200)
  const stop = run.session.stop()
  await stop
  assert(run.permission[0].req.connectionSignal.aborted, 'stop 撤卡：在途撤销信号立即 abort')
  release()
  await wait(200)
  assert(readReplies(zcodeReplyLog, 6601).length === 0, '撤卡后迟到的决策不再回包')
  await run.session.close()
}
{
  // Z4 闭连撤卡 + 不误答新连接：close 后在途信号 abort、迟到决策静默；
  // 新会话拿到全新 connectionId，旧连接的决策带不进新连接
  const first = await startZcode(async () => new Promise(() => {})) // 永不决策
  await wait(200)
  const firstId = first.permission[0]?.req.connectionId
  await first.session.close()
  assert(first.permission[0]?.req.connectionSignal.aborted, 'close 撤卡：在途撤销信号立即 abort')
  fs.writeFileSync(zcodeReplyLog, '')
  const second = await startZcode(async () => ({ decision: 'allow', optionId: 'a-once' }))
  const deadline = Date.now() + 5000
  while (!second.permission.length && Date.now() < deadline) await wait(20)
  assert(second.permission[0].req.connectionId !== firstId, '新连接获得全新 connectionId（旧连接决策带不进来）')
  const endDeadline = Date.now() + 5000
  while (second.ends.length < 1 && Date.now() < endDeadline) await wait(10)
  assert(second.ends.length === 1 && second.ends[0].ok, '新连接回合独立收尾')
  await second.session.close()
}

console.log('✅ PROVIDER OWNERSHIP SMOKE PASSED')
process.exit(0)
