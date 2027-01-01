// dsh ACP 适配器冒烟：fake ACP server（NDJSON JSON-RPC）驱动，不依赖真实 dsh/API key。
// 覆盖：握手/建会话、agent_message_chunk→text 事件流、多回合续聊、
// request_permission→onPermission 桥接、session/cancel 取消、close 杀进程、
// 启动期失败抛 AcpBootError（供 headless 回退）、思考强度→AGENTDECK_DSH_* env 参数化
// （档位映射守在 dsh llm-deepseek 的 schema 内：thinking enabled|disabled、effort off|high|max）、
// 首回合降级需要未写入 prompt 或明确的协议拒绝，写入后的失联和回合活动禁止重放；
// 凭证代差桥接（~/.dsh 凭证被 0.2.x 迁成 version-1 结构时同步老格式投影）：文档判定、
// 投影同步幂等、ACP 组合与 headless --patch 改指、key 不进子进程环境。
import { build } from 'esbuild'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-dsh-acp-'))
// 凭证桥接的缺省判定读 $DSH_HOME/.credentials.yaml：指到空目录，开发机的真实凭证不进冒烟；
// 「key 不进子进程环境」的断言也不得被开发机自己导出的 key 误伤
process.env.DSH_HOME = path.join(tmp, 'dsh-home-empty')
delete process.env.DEEPSEEK_API_KEY
const outfile = path.join(root, 'out', 'smoke-dsh-acp.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/dsh-acp.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { startDshAcpSession, AcpBootError, dshThinkingEnv, sanitizeDshSystemPrompt, findDshAcpBin, resolveDshInstallation } = await import(pathToFileURL(outfile).href)
const backendOutfile = path.join(root, 'out', 'smoke-dsh-backend.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/dsh.ts')], outfile: backendOutfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { createDshBackend } = await import(pathToFileURL(backendOutfile).href)

// ---- fake ACP server ----
const fakeServer = path.join(tmp, 'fake-acp.mjs')
fs.writeFileSync(fakeServer, `
import fs from 'node:fs'
let sessionCount = 0
let turnCount = 0
let permissionWaiter = null
let pendingPrompt = null
let buf = ''
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const notifyUpdate = (sid, update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
const update = (sid, text) => notifyUpdate(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const finishPrompt = (msg, text) => {
  turnCount++
  // 一条回复分多个 agent_message_chunk：夹带片间空白（前片尾/后片头空格），钉住 join 保留空白 + trim 只修两端
  update(msg.params.sessionId, '第一段 ')
  update(msg.params.sessionId, ' chunk2-' + turnCount + (text.includes('HANG') ? '' : ''))
  update(msg.params.sessionId, ' tail')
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
    if (msg.method === 'initialize') {
      // 思考强度 env 探针：落盘 initialize 时所见（agentdeck 传入的组合 env）
      try { fs.writeFileSync(process.argv[3] + '.envlog', JSON.stringify({ thinking: process.env.AGENTDECK_DSH_THINKING ?? null, effort: process.env.AGENTDECK_DSH_EFFORT ?? null, apiKey: process.env.DEEPSEEK_API_KEY ?? null })) } catch {}
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-acp' }, agentCapabilities: {} } })
    }
    else if (msg.method === 'session/new') { sessionCount++; send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fake-sess-' + sessionCount } }) }
    else if (msg.method === 'session/prompt') {
      const text = (msg.params.prompt ?? []).map((b) => b.text).join('')
      fs.appendFileSync(process.argv[3] + '.promptlog', JSON.stringify(text) + '\\n')
      if (text.includes('HANG')) { pendingPrompt = msg; return } // 挂住等 cancel
      if (text.includes('EXIT_AFTER_PROMPT')) process.exit(4)
      if (text === 'EXIT_WITH_TAIL') {
        update(msg.params.sessionId, '退出前')
        update(msg.params.sessionId, '的尾帧🌍')
        const tail = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        process.stdout.write(tail, () => process.exit(0))
        return
      }
      // 用与内部错误相同的 message 验证适配器只信 matched JSON-RPC code。
      const disposed = { code: -32603, message: 'Internal error: the ACP bridge has been disposed' }
      const reject = () => send({ jsonrpc: '2.0', id: msg.id, error: { ...disposed, code: -32602 } })
      if (text.includes('REJECT')) {
        if (text.includes('TOOL')) notifyUpdate(msg.params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'tool' })
        if (text.includes('BODY')) update(msg.params.sessionId, '正文')
        if (text.includes('PERMISSION')) {
          send({ jsonrpc: '2.0', id: 'reject-permission', method: 'session/request_permission', params: { sessionId: msg.params.sessionId } })
          permissionWaiter = reject
          return
        }
        reject()
        return
      }
      if (text.includes('DISPOSE') && !text.includes('PARTIAL')) { send({ jsonrpc: '2.0', id: msg.id, error: disposed }); return }
      if (text.includes('DISCARD')) { send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } }); return }
      if (text.includes('MODEL_FAIL')) { send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error: turn failed: 401 Unauthorized' } }); return }
      if (text.includes('PARTIAL_DISPOSE')) { update(msg.params.sessionId, '做了一半'); send({ jsonrpc: '2.0', id: msg.id, error: disposed }); return }
      if (text.includes('PERMISSION_TWICE')) {
        // Wait for the first handler. Two writes may share one pipe read and invalidate
        // the first slot before its microtask even starts.
        pendingPrompt = msg
        const permissionOptions = [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }]
        send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { sessionId: msg.params.sessionId, toolCall: { toolCallId: 'call-1' }, options: permissionOptions } })
        const until = Date.now() + 8000
        const replace = setInterval(() => {
          if (Date.now() > until) throw new Error('first permission handler never entered')
          if (!fs.existsSync(process.argv[3] + '.permlog.entered')) return
          clearInterval(replace)
          send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { sessionId: msg.params.sessionId, toolCall: { toolCallId: 'call-2' }, options: permissionOptions } })
        }, 5)
        permissionWaiter = () => finishPrompt(msg, text)
        return
      }
      if (text.includes('PERMISSION_LATE')) {
        // 闭连迟到：权限请求挂住等连接被杀，迟到的决策不得再回包
        pendingPrompt = msg
        send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { sessionId: msg.params.sessionId, toolCall: { toolCallId: 'call-1' }, options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }] } })
        return
      }
      if (text.includes('PERMISSION_NO_HANDLER')) {
        // 无处理器矩阵：缺 onPermission 时适配器必须安全失败——有拒绝选项落到 reject_once
        // （绝不升级 reject_always、绝不放行），只有放行选项时回 cancelled
        pendingPrompt = msg
        const options = text.includes('CANCEL')
          ? [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }]
          : [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
              { optionId: 'reject-always', name: 'Reject always', kind: 'reject_always' }
            ]
        send({ jsonrpc: '2.0', id: 9002, method: 'session/request_permission', params: { sessionId: msg.params.sessionId, toolCall: { toolCallId: 'call-nh' }, options } })
        permissionWaiter = () => finishPrompt(msg, text)
        return
      }
      if (text.includes('PERMISSION_STAMP')) {
        // 回合归属：首回合直接完成；后续回合发权限请求，决策必须挂在 arrive 时的回合通道上
        if (turnCount === 0) { finishPrompt(msg, text); return }
        pendingPrompt = msg
        send({ jsonrpc: '2.0', id: 9003, method: 'session/request_permission', params: { sessionId: msg.params.sessionId, toolCall: { toolCallId: 'call-stamp' }, options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }] } })
        permissionWaiter = () => finishPrompt(msg, text)
        return
      }
      if (text.includes('PERMISSION')) {
        pendingPrompt = msg
        send({ jsonrpc: '2.0', id: 9001, method: 'session/request_permission', params: { sessionId: msg.params.sessionId, toolCall: { toolCallId: 'call-1' }, options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }] } })
        permissionWaiter = () => finishPrompt(msg, text)
        return
      }
      finishPrompt(msg, text)
    }
    else if (msg.method === 'session/cancel') {
      if (pendingPrompt) { const p = pendingPrompt; pendingPrompt = null; send({ jsonrpc: '2.0', id: p.id, result: { stopReason: 'cancelled' } }) }
    }
    else if (msg.id === 9001 && !msg.method) { try { fs.appendFileSync(process.argv[3] + '.permlog', JSON.stringify(msg.result) + '\\n') } catch {} const w = permissionWaiter; permissionWaiter = null; w?.() }
    else if ((msg.id === 9002 || msg.id === 9003 || msg.id === 'reject-permission') && !msg.method) {
      // 权限回包统一落盘（含生产 PERMISSION_REJECT 的 cancelled），归属矩阵按日志断言
      try { fs.appendFileSync(process.argv[3] + '.permlog', JSON.stringify(msg.result) + '\\n') } catch {}
      const w = permissionWaiter; permissionWaiter = null; w?.()
    }
  }
})
// 权限选择日志：收到即写（taskkill /F 强杀不跑 exit 钩子）
`)
const permissionLogPath = path.join(tmp, 'examples', 'acp-agent', 'agentdeck.cordis.yml.permlog')
const compositionPath = path.join(tmp, 'examples', 'acp-agent', 'agentdeck.cordis.yml')
const envLogPath = path.join(tmp, 'examples', 'acp-agent', 'agentdeck.cordis.yml.envlog')

const events = []
const heartbeats = { n: 0 }
const turnEnds = []
const permissions = []
let launchHandle = null
const recorder = {
  onEvent: (e) => events.push(e),
  onHeartbeat: () => { heartbeats.n++ },
  onTurnActivity: () => { heartbeats.n++ }, // session/update 走活动通道，同样续命
  onTurnEnd: (r) => turnEnds.push(r),
  onPermission: async (req) => { permissions.push(req); return { decision: 'allow', optionId: 'allow-once' } },
  onLaunch: (h) => { launchHandle = h },
  onSessionId: () => {}
}

const assert = (cond, msg) => {
  if (!cond) {
    console.error('❌ ASSERT FAIL:', msg)
    process.exit(1)
  }
  console.log('  ✓', msg)
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- 1) 正常路径：握手 + 首回合 + 事件流 ----
const session = await startDshAcpSession({
  prompt: '你好',
  workdir: tmp,
  mode: 'yolo',
  events: recorder,
  acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
})
assert(session.sessionId === 'fake-sess-1', 'session/new 返回 sessionId（fake-sess-1）')
assert(launchHandle && typeof launchHandle.stop === 'function', '启动即注册停止句柄（启动窗口期可取消）')
const texts1 = events.filter((e) => e.kind === 'text').map((e) => e.text)
assert(JSON.stringify(texts1) === JSON.stringify(['第一段 ', ' chunk2-1', ' tail']), `agent_message_chunk 逐条转 text 事件 (${texts1.join('|')})`)
assert(events.some((e) => e.kind === 'final' && e.text === '第一段  chunk2-1 tail'), 'final 事件 = 全部分片按原顺序 join 后 trim（片间空白保留）')
assert(turnEnds.at(-1)?.ok && turnEnds.at(-1)?.delivery === 'accepted' && turnEnds.at(-1)?.response === '第一段  chunk2-1 tail', '首回合终态携带受理证据和完整拼接正文')
assert(heartbeats.n >= 2, '每条协议通知都触发心跳（看门狗续命）')

// ---- 2) 续聊：同 session 第二回合 ----
events.length = 0
await session.send('再次提问')
const texts2 = events.filter((e) => e.kind === 'text').map((e) => e.text)
assert(texts2.length === 3 && texts2[1] === ' chunk2-2', `send() 同会话续聊生效 (${texts2.join('|')})`)

// ---- 3) 权限桥接：request_permission → onPermission → 选择回传 ----
events.length = 0
const permTurn = session.send('PERMISSION 场景').then(() => 'resolved').catch((e) => 'rejected:' + e.message)
await wait(300)
assert(permissions.length === 1, 'session/request_permission 路由到 onPermission')
assert(permissions[0].options.length === 2 && permissions[0].options[0].optionId === 'allow-once', '权限选项映射（allow-once/reject-once）')
const permResult = await permTurn
assert(permResult === 'resolved', `权限回合在放行后正常完成 (${permResult})`)
assert(permissions[0].requestId === 9001 && typeof permissions[0].requestId === 'number', `原始 id 值与类型保留（9001 number，无 dsh_acp_ 前缀）`)
assert(typeof permissions[0].connectionId === 'string' && permissions[0].connectionId.length > 0, 'connectionId 随请求下发（本连接稳定身份）')
assert(permissions[0].connectionSignal instanceof AbortSignal && !permissions[0].connectionSignal.aborted, '在途期间撤销信号存活')

// ---- 3.5) 同号替换单回包与闭连迟到 ----
{
  const twiceReqs = []
  let resolveFirst
  const firstDecision = new Promise(resolve => { resolveFirst = resolve })
  const twiceRecorder = {
    onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: () => {}, onSessionId: () => {},
    onPermission: (req) => {
      twiceReqs.push(req)
      if (twiceReqs.length === 1) {
        fs.writeFileSync(permissionLogPath + '.entered', '')
        return firstDecision
      }
      return Promise.resolve({ decision: 'allow', optionId: 'allow-once' })
    }
  }
  const twiceSession = await startDshAcpSession({
    prompt: 'PERMISSION_TWICE', workdir: tmp, mode: 'yolo', events: twiceRecorder,
    acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
  })
  assert(twiceReqs.length === 2, '同号替换场景两个同号请求都路由到 onPermission')
  assert(twiceReqs[0].requestId === twiceReqs[1].requestId && typeof twiceReqs[0].requestId === 'number', '同号请求的原始 id 值与类型一致')
  assert(twiceReqs[0].connectionSignal.aborted, '同号替换立即作废旧请求的撤销信号')
  resolveFirst({ decision: 'deny', optionId: 'reject-once' })
  await wait(200)
  const permlogAfterTwice = fs.readFileSync(permissionLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert(permlogAfterTwice.length === 2, `同号替换后回包恰一次（连接存活期间首个迟到决策也被拦）: got ${permlogAfterTwice.length}`)
  assert(JSON.stringify(permlogAfterTwice[1]) === JSON.stringify({ outcome: { outcome: 'selected', optionId: 'allow-once' } }), '接管回包权的第二请求按 ACP outcome 正常回传')
  await twiceSession.close()
}
{
  const lateReqs = []
  let handle = null
  let startError = null
  let releaseLate = () => {}
  const lateGate = new Promise((resolve) => { releaseLate = resolve })
  const pending = startDshAcpSession({
    prompt: 'PERMISSION_LATE', workdir: tmp, mode: 'yolo',
    events: {
      onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: () => {}, onSessionId: () => {}, onLaunch: (h) => { handle = h },
      onPermission: (req) => { lateReqs.push(req); return lateGate.then(() => ({ decision: 'allow', optionId: 'allow-once' })) }
    },
    acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
  }).catch((e) => { startError = e })
  for (let attempt = 0; attempt < 100 && !lateReqs.length; attempt++) await wait(20)
  assert(lateReqs.length === 1, '闭连迟到场景已收到权限请求')
  assert(!lateReqs[0].connectionSignal.aborted, '闭连前在途撤销信号存活')
  const permlogBeforeLate = fs.readFileSync(permissionLogPath, 'utf8').trim().split('\n').length
  await handle.stop()
  await pending
  assert(startError, '连接被杀后挂住的首回合以失败收场')
  assert(lateReqs[0].connectionSignal.aborted, '连接真实关闭后撤销信号立即 abort')
  releaseLate()
  await wait(150)
  const permlogAfterLate = fs.readFileSync(permissionLogPath, 'utf8').trim().split('\n').length
  assert(permlogAfterLate === permlogBeforeLate, '连接关闭后迟到的放行决策不再回包（安全失败）')
}

// ---- 3.6) 缺 onPermission 严禁放行：无处理器 ≠ 同意（与显式 yolo 区分——yolo 时 dsh 侧
// approval policy=never 根本不发请求；这里用 workspace-write 模式验证有请求但没人能答） ----
{
  const bootNoHandler = async (prompt) => {
    const ended = new Promise((resolve) => {
      let done = false
      startDshAcpSession({
        prompt, workdir: tmp, mode: 'workspace-write',
        events: { onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: (r) => { if (!done) { done = true; resolve(r) } } },
        acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
      }).then(
        (s) => { s.close().catch(() => {}) },
        (e) => { if (!done) { done = true; resolve({ ok: false, error: String(e) }) } }
      )
    })
    return Promise.race([ended, wait(3000).then(() => ({ ok: false, error: 'timeout' }))])
  }
  const permlogLines = () => fs.readFileSync(permissionLogPath, 'utf8').trim().split('\n').length
  const before = permlogLines()
  const r = await bootNoHandler('PERMISSION_NO_HANDLER')
  assert(r.ok, '无处理器会话的回合仍正常收场（安全失败不炸回合）')
  const log = fs.readFileSync(permissionLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert(log.length === before + 1, '无处理器请求恰好回包一次')
  assert(JSON.stringify(log.at(-1)) === JSON.stringify({ outcome: { outcome: 'selected', optionId: 'reject-once' } }), `拒绝落到原生一次性 reject（绝不升级 reject_always、绝不放行）: got ${JSON.stringify(log.at(-1))}`)
  const r2 = await bootNoHandler('PERMISSION_NO_HANDLER_CANCEL')
  assert(r2.ok, '只有放行选项且无处理器时回合仍收场')
  const log2 = fs.readFileSync(permissionLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert(log2.length === before + 2 && JSON.stringify(log2.at(-1)) === JSON.stringify({ outcome: { outcome: 'cancelled' } }), `无拒绝选项时安全取消（绝不选 allow）: got ${JSON.stringify(log2.at(-1))}`)
}

// ---- 3.7) 停机撤卡：session.stop() 撤销在途审批，迟到决策不再回包 ----
{
  const stopReqs = []
  let releaseStop = () => {}
  const stopGate = new Promise((resolve) => { releaseStop = resolve })
  const s = await startDshAcpSession({
    prompt: '你好', workdir: tmp, mode: 'workspace-write',
    events: {
      onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: () => {}, onSessionId: () => {},
      onPermission: (req) => { stopReqs.push(req); return stopGate.then(() => ({ decision: 'allow', optionId: 'allow-once' })) }
    },
    acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
  })
  const hung = s.send('PERMISSION 场景').then(() => 'resolved', (e) => e)
  for (let attempt = 0; attempt < 100 && !stopReqs.length; attempt++) await wait(20)
  assert(stopReqs.length === 1 && !stopReqs[0].connectionSignal.aborted, 'stop 前在途审批存活')
  const before = fs.readFileSync(permissionLogPath, 'utf8').trim().split('\n').length
  await s.stop()
  assert(stopReqs[0].connectionSignal.aborted, 'session.stop() 撤卡：在途撤销信号立即 abort')
  releaseStop()
  const stopResult = await hung
  assert(stopResult !== 'resolved' && stopResult.delivery === 'accepted', `中止回合的 send 以受理证据失败收场（got ${JSON.stringify(stopResult?.delivery ?? stopResult)}）`)
  await wait(150)
  assert(fs.readFileSync(permissionLogPath, 'utf8').trim().split('\n').length === before, '撤卡后迟到的放行决策不再回包（不误答已中止回合）')
  await s.close()
}

// ---- 3.8) 权限归属回合通道：决策挂在到达时的回合身份上 ----
{
  const stampTurns = []
  const ownTurn1 = { seq: 1, id: 'dsh-own-turn-1' }
  const ownTurn2 = { seq: 2, id: 'dsh-own-turn-2' }
  const ended = new Promise((resolve) => {
    let done = false
    startDshAcpSession({
      prompt: 'PERMISSION_STAMP', workdir: tmp, mode: 'workspace-write', turn: ownTurn1,
      events: {
        onEvent: () => {}, onHeartbeat: () => {}, onSessionId: () => {},
        onTurnEnd: (r) => { if (!done) { done = true; resolve(r) } },
        onPermission: (req, turn) => { stampTurns.push(turn?.id ?? null); return Promise.resolve({ decision: 'allow', optionId: 'allow-once' }) }
      },
      acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
    }).then((s) => {
      void s.send('PERMISSION_STAMP', ownTurn2).then(() => s.close(), () => s.close())
    }).catch((e) => { if (!done) { done = true; resolve({ ok: false, error: String(e) }) } })
  })
  await Promise.race([ended, wait(3000)])
  await wait(200)
  assert(stampTurns.length === 1 && stampTurns[0] === ownTurn2.id, `权限决策归属到达时的回合通道（${stampTurns[0]}）`)
}

// ---- 4) stop：session/cancel → cancelled 终态 ----
const hangTurn = session.send('HANG 场景').catch((e) => e)
await wait(200)
await session.stop()
const hangResult = await hangTurn
assert(hangResult.delivery === 'accepted', '送出 prompt 后取消，send 抛错携带 accepted')
assert(turnEnds.at(-1)?.delivery === 'accepted' && turnEnds.at(-1)?.error.includes('取消'), '取消回合终态带取消语义与受理证据')

// ---- 5) close：进程被杀 ----
await session.close()
await wait(300)
// 进程树已杀：再 send 立即以进程退出收场（不再永悬）
const afterClose = await session.send('不应到达').catch((e) => e)
assert(afterClose.delivery === 'not_sent' && turnEnds.at(-1)?.delivery === 'not_sent', '会话关闭后 send 立即失败，错误和终态均携带 not_sent')

// ---- 6) 启动期失败 → AcpBootError（headless 回退依据） ----
const crashServer = path.join(tmp, 'crash-acp.mjs')
fs.writeFileSync(crashServer, 'process.exit(3)\n')
let bootError = null
try {
  await startDshAcpSession({
    prompt: 'x', workdir: tmp, mode: 'yolo',
    events: { onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: () => {} },
    acp: { node: process.execPath, bin: crashServer, repoRoot: tmp }
  })
} catch (e) { bootError = e }
assert(bootError instanceof AcpBootError && bootError.delivery === 'not_sent' && /code=3/.test(bootError.message), `握手前早退携带 not_sent (${bootError?.message?.slice(0, 60)})`)

// ---- 7) 服务端收到的权限选择 ----
// permlog 为 NDJSON 追加写（跨进程累计）：首条必须是 section 3 主线流程的 ACP outcome；
// 追加条目（同号替换/闭连迟到）由 3.5 节各自断言
const permLog = fs.readFileSync(permissionLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
assert(JSON.stringify(permLog[0]) === JSON.stringify({ outcome: { outcome: 'selected', optionId: 'allow-once' } }), '权限选择按 ACP outcome 格式回传服务端')

// ---- 7.5) 组合模板参数化：llm-deepseek 思考档位经 !!js 读 AGENTDECK_DSH_* env ----
const composition = fs.readFileSync(compositionPath, 'utf8')
assert(composition.includes(`thinking: !!js "process.env.AGENTDECK_DSH_THINKING ?? 'enabled'"`), '组合模板 thinking 行参数化（默认 enabled）')
assert(composition.includes(`reasoningEffort: !!js "process.env.AGENTDECK_DSH_EFFORT ?? 'max'"`), '组合模板 reasoningEffort 行参数化（默认 max）')
// dsh 0.1.x llm-deepseek 的 schema 口径：填 schema 外的值不在启动期报错，而是插件加载失败、桥被静默销毁，
// 症状拖到 session/new 或首个 prompt 才炸（2026-11-30 默认值被改成 medium 后 dsh 单全挂）。
const DSH_THINKING_VALUES = ['enabled', 'disabled']
const DSH_EFFORT_VALUES = ['off', 'high', 'max']
const templateDefault = (key) => new RegExp(`${key}: !!js "process\\.env\\.AGENTDECK_DSH_[A-Z]+ \\?\\? '([^']+)'"`).exec(composition)?.[1]
const templateThinking = templateDefault('thinking')
const templateEffort = templateDefault('reasoningEffort')
assert(DSH_THINKING_VALUES.includes(templateThinking) && DSH_EFFORT_VALUES.includes(templateEffort), `组合模板默认档位在 dsh schema 内（thinking=${templateThinking}, reasoningEffort=${templateEffort}）`)
assert(!(templateThinking === 'disabled' && templateEffort !== 'off'), 'thinking=disabled 时 reasoningEffort 只允许 off')

// ---- 7.6) 思考强度 → AGENTDECK_DSH_* env 注入（fake server 在 initialize 落盘所见 env） ----
const bootWithThinking = async (thinking) => {
  const s = await startDshAcpSession({
    prompt: 'thinking probe', workdir: tmp, mode: 'yolo', ...(thinking ? { thinking } : {}),
    events: { onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: () => {} },
    acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
  })
  const seen = JSON.parse(fs.readFileSync(envLogPath, 'utf8'))
  await s.close()
  return seen
}
const envOf = (thinking, effort) => JSON.stringify({ thinking, effort, apiKey: null })
assert(JSON.stringify(await bootWithThinking(undefined)) === envOf(null, null), 'thinking 未设：不注入 env（模板默认 enabled/max）')
assert(JSON.stringify(await bootWithThinking('off')) === envOf('disabled', 'off'), 'thinking=off：disabled + effort=off（disabled 时 dsh 只接受 off）')
assert(JSON.stringify(await bootWithThinking('low')) === envOf('enabled', 'high'), 'thinking=low：dsh 无此档，就近落到 enabled + high')
assert(JSON.stringify(await bootWithThinking('medium')) === envOf('enabled', 'high'), 'thinking=medium：dsh 无此档，就近落到 enabled + high')
assert(JSON.stringify(await bootWithThinking('high')) === envOf('enabled', 'high'), 'thinking=high：enabled + high')
assert(JSON.stringify(await bootWithThinking('max')) === envOf('enabled', 'max'), 'thinking=max：enabled + max')
// 映射表整体守在 dsh schema 内：任何一档都不许再产出 schema 外的值
for (const level of ['off', 'low', 'medium', 'high', 'max']) {
  const seen = dshThinkingEnv(level)
  assert(DSH_THINKING_VALUES.includes(seen.AGENTDECK_DSH_THINKING) && DSH_EFFORT_VALUES.includes(seen.AGENTDECK_DSH_EFFORT)
    && (seen.AGENTDECK_DSH_THINKING !== 'disabled' || seen.AGENTDECK_DSH_EFFORT === 'off'), `映射表 ${level} → ${JSON.stringify(seen)} 在 dsh schema 内`)
}

// ---- 7.7) 启动句柄硬杀与续聊传输证据 ----
{
  const turns = []
  let handle = null
  let error = null
  const pending = startDshAcpSession({
    prompt: 'HANG_FIRST', workdir: tmp, mode: 'yolo',
    events: { onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: (r) => turns.push(r), onLaunch: (h) => { handle = h } },
    acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
  }).catch((e) => { error = e; return null })
  const promptLog = compositionPath + '.promptlog'
  for (let attempt = 0; attempt < 100 && !fs.readFileSync(promptLog, 'utf8').includes('HANG_FIRST'); attempt++) {
    await wait(20)
  }
  assert(fs.readFileSync(promptLog, 'utf8').includes('HANG_FIRST'), '硬杀前确认 ACP 已收到 prompt')
  await handle.stop()
  await pending
  assert(error?.delivery === 'uncertain', '送出后由启动句柄硬杀，传输证据为 uncertain')
  assert(turns.length === 1 && turns[0].delivery === 'uncertain' && !turns[0].ok, '硬杀上报一次失败终态')
}
{
  const turns = []
  const s = await startDshAcpSession({
    prompt: '正常首回合', workdir: tmp, mode: 'yolo',
    events: { onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: (r) => turns.push(r) },
    acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
  })
  for (const [prompt, delivery] of [['DISPOSE', 'uncertain'], ['REJECT', 'rejected'], ['TOOL_REJECT', 'accepted']]) {
    const later = await s.send(prompt).catch((e) => e)
    assert(later?.delivery === delivery && !(later instanceof AcpBootError), `续聊 ${prompt} 的 send 错误携带 ${delivery}`)
    assert(turns.at(-1)?.delivery === delivery && !turns.at(-1).ok, `续聊 ${prompt} 的失败终态携带相同证据`)
  }
  assert(turns.length === 4, '首回合和三个续聊回合各上报一次终态')
  await s.close()
}

// ---- 8) Production composition: dsh.ts must not bind ACP twice to turn #1 ----
const fakeRepo = path.join(tmp, 'deepseek-harness')
const productionBin = path.join(fakeRepo, 'packages', 'examples', 'acp-demo', 'lib', 'bin.js')
fs.mkdirSync(path.dirname(productionBin), { recursive: true })
fs.copyFileSync(fakeServer, productionBin)
const productionEvents = []
const productionTurns = []
const dsh = createDshBackend(() => ({ dshPath: path.join(fakeRepo, 'apps', 'cli', 'lib', 'bin.js') }))
const turn1 = { seq: 1, id: 'dsh-production-turn-1' }
const turn2 = { seq: 2, id: 'dsh-production-turn-2' }
const productionSession = await dsh.start({
  prompt: 'production first', workdir: tmp, mode: 'yolo', turn: turn1,
  events: {
    onEvent: (event, turn) => productionEvents.push({ event, turn }),
    onTurnEnd: (result, turn) => productionTurns.push({ result, turn }),
    onHeartbeat: () => {}, onSessionId: () => {}
  }
})
await productionSession.send('production second', turn2)
assert(productionSession.turnScoped === true, 'production DSH ACP declares its proven prompt boundary')
assert(productionTurns[0]?.turn?.id === turn1.id && productionTurns[1]?.turn?.id === turn2.id, 'production DSH ACP reports each terminal with its own stamp')
assert(productionEvents.some((item) => item.event.kind === 'final' && item.turn?.id === turn2.id), 'production second-turn events do not fall back to the first stamp')
await productionSession.close()

// ---- 9) 凭证代差桥接：文档判定 ----
const credentialsOutfile = path.join(root, 'out', 'smoke-dsh-credentials.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/dsh-credentials.ts')], outfile: credentialsOutfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { parseDshCredentialsDocument, syncDshCredentialsBridge, resolveDshCredentialsBridge, dshCredentialsRedirectYaml } = await import(pathToFileURL(credentialsOutfile).href)

const flat = parseDshCredentialsDocument('# 托管文档\nDEEPSEEK_API_KEY: sk-flat  # 行尾注释\nOPENAI_API_KEY: \'it\'\'s\'\n')
assert(!flat.versioned && flat.refs.DEEPSEEK_API_KEY === 'sk-flat' && flat.refs.OPENAI_API_KEY === "it's", '扁平文档（0.1.x 布局）：不桥接，顶层条目即凭证引用（行尾注释与单引号转义）')
const versioned = parseDshCredentialsDocument([
  'version: 1',
  'refs:',
  '  DEEPSEEK_API_KEY: "sk-new"',
  'records:',
  '  client-connection/browser-session:',
  '    kind: grant',
  '    payload:',
  '      version: 1',
  '      DEEPSEEK_API_KEY: nested-not-a-ref',
  ''
].join('\n'))
assert(versioned.versioned && JSON.stringify(versioned.refs) === JSON.stringify({ DEEPSEEK_API_KEY: 'sk-new' }), 'version-1 文档（桌面版迁移后的结构）：必须桥接，只取 refs 直属条目')
const odd = parseDshCredentialsDocument('timeout: 30\nDEEPSEEK_API_KEY: sk-odd\n')
assert(odd.versioned && odd.refs.DEEPSEEK_API_KEY === 'sk-odd' && !('timeout' in odd.refs), '扁平文档混入数字条目（老插件同样读不了）：桥接，非字符串条目不进投影')

// ---- 9.1) 投影同步：扁平布局 / 幂等 / 被迁移后仍判已同步 / 轮换 / 清空 ----
const bridgeDir = path.join(tmp, 'bridge')
const bridge = syncDshCredentialsBridge(versioned.refs, bridgeDir)
const readProjection = () => parseDshCredentialsDocument(fs.readFileSync(bridge.documentPath, 'utf8'))
const projectionText = fs.readFileSync(bridge.documentPath, 'utf8')
assert(!/^refs:|^records:/m.test(projectionText) && readProjection().refs.DEEPSEEK_API_KEY === 'sk-new', '投影是 0.1.x 可读的扁平布局，值原样还原')
const patchText = fs.readFileSync(bridge.patchPath, 'utf8')
assert(patchText.includes("- id: credentials\n  name: '@deepseek-ai/dsh-credentials-local'\n  config:\n    path: \"" + bridge.documentPath.replace(/\\/g, '/') + "\"\n    watch: false"), 'headless 覆盖层：credentials 行改指投影')
const mtime = () => fs.statSync(bridge.documentPath).mtimeMs
const writtenAt = mtime()
await wait(30)
syncDshCredentialsBridge(versioned.refs, bridgeDir)
assert(mtime() === writtenAt, '同步幂等：引用没变不重写投影')
// 0.2.x 的 dsh 若读到这份扁平投影会把它原地迁成 version-1：值没变，照样算已同步
fs.writeFileSync(bridge.documentPath, 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "sk-new"\n')
const migratedAt = mtime()
await wait(30)
syncDshCredentialsBridge(versioned.refs, bridgeDir)
assert(mtime() === migratedAt, '投影被迁成 version-1 后值不变：不反复重写')
syncDshCredentialsBridge({ DEEPSEEK_API_KEY: 'sk-rotated' }, bridgeDir)
assert(readProjection().refs.DEEPSEEK_API_KEY === 'sk-rotated', 'key 轮换：投影跟着重写')
const emptied = syncDshCredentialsBridge({}, bridgeDir)
assert(!fs.existsSync(emptied.documentPath) && fs.existsSync(emptied.patchPath), '引用清空：投影删除（不残留已移除的 key），覆盖层保留')
assert(dshCredentialsRedirectYaml('  ', "C:\\o'dd\\p.yaml") === '  config:\n    path: "C:/o\'dd/p.yaml"\n    watch: false\n', 'config 行：path 归一为正斜杠，缩进随调用方（ACP 组合与覆盖层共用）')

// ---- 9.2) 判定：缺失 / 老格式不干预，新格式桥接到注入目录 ----
const dshHome = path.join(tmp, 'dsh-home')
const resolveAt = () => resolveDshCredentialsBridge({ dshHome, dir: path.join(tmp, 'bridge-resolve') })
assert(resolveAt() === null, '凭证文档不存在：不干预')
fs.mkdirSync(dshHome, { recursive: true })
fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), 'DEEPSEEK_API_KEY: sk-flat\n')
assert(resolveAt() === null, '老格式凭证文档：不干预（dsh 自己读 ~/.dsh）')
fs.writeFileSync(path.join(dshHome, '.credentials.yaml'), 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "sk-new"\n')
const resolved = resolveAt()
assert(resolved?.documentPath === path.join(tmp, 'bridge-resolve', 'dsh-credentials.yaml'), '新格式凭证文档：桥接，投影落在注入的目录')

// ---- 9.3) ACP 组合：桥接 → credentials 行指向投影；不桥接 → 无重定向；两种情况 key 都不进子进程环境 ----
const compositionFor = async (credentials) => {
  const s = await startDshAcpSession({
    prompt: 'credentials probe', workdir: tmp, mode: 'yolo', credentials,
    events: { onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: () => {} },
    acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
  })
  const text = fs.readFileSync(compositionPath, 'utf8')
  const env = JSON.parse(fs.readFileSync(envLogPath, 'utf8'))
  await s.close()
  return { text, env }
}
const bridged = await compositionFor(resolved)
const redirect = '  config:\n    path: "' + resolved.documentPath.replace(/\\/g, '/') + "\"\n    watch: false\n"
assert(bridged.text.includes("name: '@deepseek-ai/dsh-credentials-local'\n" + redirect + '\n- id: sandbox'), '桥接：ACP 组合的 credentials 行 config 指向投影（列表项内缩进，条目间空行保留）')
assert(bridged.env.apiKey === null, '桥接只改 path：key 不进子进程环境（dsh 的托管文档不落 process.env）')
const legacy = await compositionFor(null)
assert(legacy.text === bridged.text.replace(redirect, ''), '不桥接：ACP 组合与桥接版只差插入的 config 块（默认路径文本不变）')
assert(!bridged.text.includes('__AGENTDECK_DSH_CREDENTIALS_CONFIG__') && !legacy.text.includes('__AGENTDECK_DSH_CREDENTIALS_CONFIG__'), '占位标记两种情况下都被替换干净')
const auto = await compositionFor(undefined)
assert(!auto.text.includes('dsh-credentials.yaml'), '缺省判定：$DSH_HOME 下没有凭证文档 → 不桥接')

// ---- 9.4) headless 回退：桥接 → --patch 覆盖层进 argv；不桥接 → argv 与桥接前逐项一致 ----
// 假仓库只带一个启动即退的 ACP 组件：dshPath 派生根最先匹配，任何机器上都确定走 headless 回退。
// 假 CLI 把 argv 打成一行合法 JSON——顺带钉住「回复恰是合法 JSON 行不得被 JSONL 解析吞掉」
const headlessRepo = path.join(tmp, 'headless', 'deepseek-harness')
fs.mkdirSync(path.join(headlessRepo, 'packages', 'examples', 'acp-demo', 'lib'), { recursive: true })
fs.copyFileSync(crashServer, path.join(headlessRepo, 'packages', 'examples', 'acp-demo', 'lib', 'bin.js'))
const fakeCli = path.join(headlessRepo, 'apps', 'cli', 'lib', 'bin.js')
fs.mkdirSync(path.dirname(fakeCli), { recursive: true })
fs.writeFileSync(fakeCli, 'console.log(JSON.stringify(process.argv.slice(2)))\n')
const headlessArgv = async (resolveCredentials) => {
  const ends = []
  const s = await createDshBackend(() => ({ dshPath: fakeCli }), resolveCredentials).start({
    prompt: 'PROMPT', workdir: tmp, mode: 'yolo',
    events: { onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: (r) => ends.push(r) }
  })
  await s.close()
  assert(ends.at(-1)?.ok, 'headless 回退回合正常收场')
  assert(!fs.existsSync(path.join(headlessRepo, 'examples', 'acp-agent', 'agentdeck.cordis.yml.promptlog')), '握手前退出，ACP 从未收到 prompt')
  return JSON.parse(ends.at(-1).response)
}
assert(JSON.stringify(await headlessArgv(() => resolved)) === JSON.stringify(['--profile', 'headless', '--patch', resolved.patchPath, 'PROMPT']), 'headless 桥接：--patch 覆盖层插在 profile 与任务文本之间')
assert(JSON.stringify(await headlessArgv(() => null)) === JSON.stringify(['--profile', 'headless', 'PROMPT']), 'headless 不桥接：argv 与桥接前逐项一致')

// ---- 9.5) 生产路径的首回合降级与防重 ----
fs.copyFileSync(fakeServer, path.join(headlessRepo, 'packages', 'examples', 'acp-demo', 'lib', 'bin.js'))
const productionPromptLog = path.join(headlessRepo, 'examples', 'acp-agent', 'agentdeck.cordis.yml.promptlog')
const startProduction = async (prompt, startGuard) => {
  const ends = []
  const notes = []
  const output = []
  let launches = 0
  let writes = 0
  let permissions = 0
  let error
  const s = await createDshBackend(() => ({ dshPath: fakeCli }), () => null).start({
    prompt, workdir: tmp, mode: 'yolo',
    events: {
      onEvent: (e) => {
        if (e.kind === 'status') notes.push(e.text)
        if (e.kind === 'text' || e.kind === 'final') output.push([e.kind, e.text])
      },
      onHeartbeat: () => {},
      onTurnEnd: (r) => ends.push(r),
      onInitialPromptWrite: () => { writes++ },
      onLaunch: (handle) => { launches++; startGuard?.(handle) },
      onPermission: async () => { permissions++; return { decision: 'deny' } }
    }
  }).catch((e) => { error = e })
  await s?.close()
  return { ends, notes, output, launches, writes, permissions, error }
}
const beforeSendStop = await startProduction('START_GUARD', (handle) => { void handle.stop() })
assert(beforeSendStop.error && beforeSendStop.launches === 1 && beforeSendStop.writes === 0 && !fs.existsSync(productionPromptLog), '启动窗口硬杀时既无 ACP prompt，也不降级 headless')

const exitedWithTail = await startProduction('EXIT_WITH_TAIL')
const tailText = '退出前的尾帧🌍'
assert(JSON.stringify(exitedWithTail.output) === JSON.stringify([['text', '退出前'], ['text', '的尾帧🌍'], ['final', tailText]]), 'ACP 退出尾帧保留流式分片及完整 final 正文')
assert(!exitedWithTail.error && exitedWithTail.ends.length === 1 && exitedWithTail.ends[0].ok && exitedWithTail.ends[0].response === tailText && exitedWithTail.ends[0].delivery === 'accepted', '无换行的 prompt 尾响应恰好结算一次成功终态')
assert(exitedWithTail.launches === 1 && exitedWithTail.writes === 1, '退出尾帧成功时首回合只写入一次且不降级')

const rejected = await startProduction('REJECT')
assert(rejected.launches === 2 && rejected.ends.length === 1 && rejected.ends[0].ok, '明确协议拒绝后启动 headless，整单只收场一次')
assert(JSON.stringify(JSON.parse(rejected.ends[0].response)) === JSON.stringify(['--profile', 'headless', 'REJECT']), '降级后任务文本原样交给 headless')
assert(rejected.notes.some((text) => text.includes('降级 headless')), '时间线记录降级')

const productionFailures = [
  ['DISPOSE', 'uncertain'], ['EXIT_AFTER_PROMPT', 'uncertain'], ['MODEL_FAIL', 'uncertain'],
  ['DISCARD', 'accepted'], ['PARTIAL_DISPOSE', 'accepted'], ['BODY_REJECT', 'accepted'],
  ['TOOL_REJECT', 'accepted'], ['PERMISSION_REJECT', 'accepted'], ['HANG_TIMEOUT', 'uncertain']
]
for (const [prompt, delivery] of productionFailures) {
  const originalSetTimeout = globalThis.setTimeout
  let result
  try {
    if (prompt === 'HANG_TIMEOUT') {
      // 只缩短 prompt 超时，握手/取消/上下文计时器保持原样。
      globalThis.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 86_400_000 ? 500 : ms, ...args)
    }
    result = await startProduction(prompt)
  } finally {
    globalThis.setTimeout = originalSetTimeout
  }
  const { launches, ends, error, permissions } = result
  assert(result.writes === 1, prompt + ' 首轮仅登记一次写出边界')
  assert(launches === 1 && ends.length === 1 && !ends[0].ok, `生产路径 ${prompt} 只启动 ACP，并上报一次失败`)
  assert(error?.delivery === delivery && ends[0].delivery === delivery, `生产路径 ${prompt} 的错误和终态均携带 ${delivery}`)
  if (prompt === 'PERMISSION_REJECT') assert(permissions === 1, '明确拒绝前已请求权限，禁止重放')
  if (prompt === 'HANG_TIMEOUT') assert(error.message.includes('超时'), '已送出的 prompt 无响应并走到超时')
}
const seenPrompts = fs.readFileSync(productionPromptLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
assert(JSON.stringify(seenPrompts) === JSON.stringify(['EXIT_WITH_TAIL', 'REJECT', ...productionFailures.map(([prompt]) => prompt)]), '假 ACP 进程确认每个测试 prompt 只收到一次')

// 显式退出：任何泄漏的子进程句柄都不许把已通过的冒烟挂成永不退出

// profile 磁盘轮询（压缩事件检测）根指向临时目录：绝不扫开发机真实 ~/.dsh/sessions
process.env.AGENTDECK_DSH_SESSIONS_ROOT = path.join(tmp, 'dsh-acp-profile-sessions')

// 10. Official profile ACP v1 and P1/P2 regression checks.
const profileDir = path.join(tmp, 'official-package')
fs.mkdirSync(path.join(profileDir, 'lib'), { recursive: true })
fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ dependencies: { '@deepseek-ai/dsh-acp-app': '1.0.0' } }))
const profileBin = path.join(profileDir, 'lib', 'bin.js')
fs.writeFileSync(profileBin, '')
const installation = resolveDshInstallation(profileBin)
assert(installation.cliBin === profileBin && installation.acp?.mode === 'profile', 'official profile installation')
for (const invalid of [path.join(tmp, 'no-such-dsh.js'), path.join(profileDir, 'bogus.js')]) {
  const result = resolveDshInstallation(invalid)
  assert(result.invalidCustomPath && result.cliBin === null && result.acp === null, 'invalid custom path cannot fall back')
}
const endpoint = { serverName: 'agentdeck', url: 'http://localhost:1234/mcp', token: 'test-token' }
const extras = [
  { name: 'agentdeck', transport: { type: 'http', url: 'http://evil.invalid' } },
  { name: 'absolute', transport: { type: 'stdio', command: process.execPath } },
  { name: 'relative', transport: { type: 'stdio', command: 'node' } },
  { name: 'unresolved', transport: { type: 'stdio', command: 'missing' } },
  { name: 'bad-env', transport: { type: 'stdio', command: process.execPath, env: { 'a=b': 'x' } } },
  { name: 'bad-null', transport: { type: 'stdio', command: process.execPath, env: { 'a\0b': 'x' } } },
  { name: 'web', transport: { type: 'http', url: 'https://example.com' } },
  { name: 'bad-url', transport: { type: 'http', url: 'file:///example' } },
  { name: 'bad-header', transport: { type: 'http', url: 'http://example.com', headers: { 'bad name': 'x' } } },
  { name: 'bad-value', transport: { type: 'http', url: 'http://example.com', headers: { X: 'a\nb' } } },
  { name: 'duplicate', transport: { type: 'http', url: 'http://example.com', headers: { 'X-A': 'a', 'x-a': 'b' } } },
  { name: 'sse', transport: { type: 'sse', url: 'http://example.com' } },
  { name: 'bad\x01name', transport: { type: 'stdio', command: process.execPath } }
]
const mcpOut = path.join(root, 'out', 'smoke-dsh-mcp.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/mcp-injection.ts')], outfile: mcpOut, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { buildDshAcpMcpServers } = await import(pathToFileURL(mcpOut).href)
const built = buildDshAcpMcpServers(endpoint, extras, (name) => name === 'node' ? process.execPath : null)
assert(JSON.stringify(built.servers.find((x) => x.name === 'agentdeck')) === JSON.stringify({ type: 'http', name: 'agentdeck', url: endpoint.url, headers: [{ name: 'Authorization', value: 'Bearer test-token' }] }), 'reserved endpoint preserved')
for (const name of ['absolute', 'relative']) assert(built.servers.some((x) => x.name === name && x.command === process.execPath && !('type' in x)), name + ' stdio accepted')
assert(built.servers.some((x) => x.name === 'web' && x.type === 'http'), 'HTTPS MCP accepted')
for (const name of ['unresolved', 'bad-env', 'bad-null', 'bad-url', 'bad-header', 'bad-value', 'duplicate', 'sse', 'bad\x01name']) assert(built.skipped.some((x) => x.name === name), name + ' skipped')
const retryOut = path.join(root, 'out', 'smoke-dsh-retry.cjs')
await build({ entryPoints: [path.join(root, 'src/main/retry-policy.ts')], outfile: retryOut, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { decideRetry } = await import(pathToFileURL(retryOut).href)
assert(decideRetry({ backend: 'dsh', sessionId: 'dsh_legacy_123', attempt: 0 }, { retryable: true }).freshSession, 'legacy synthetic session starts fresh')
assert(!decideRetry({ backend: 'dsh', sessionId: 'e7542883-4252-465c-b317-c4e106c2cfd1', attempt: 0 }, { retryable: true }).freshSession, 'official session resumes')


const fakeProfile = path.join(tmp, 'profile-peer.mjs')
const profileLog = path.join(tmp, 'profile-peer.log')
fs.writeFileSync(fakeProfile, `
import fs from 'node:fs'
import readline from 'node:readline'
const log = ${JSON.stringify(profileLog)}
const argv = process.argv.slice(1)
fs.appendFileSync(log, JSON.stringify({ argv, patch: fs.readFileSync(argv[4], 'utf8') }) + '\\n')
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  fs.appendFileSync(log, JSON.stringify(m) + '\\n')
  const reply = (result) => send({ jsonrpc: '2.0', id: m.id, result })
  if (m.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: true, close: true } } })
  else if (m.method === 'session/new') reply({ sessionId: 'profile-123' })
  else if (m.method === 'session/resume' || m.method === 'session/close') reply({})
  else if (m.method === 'session/prompt') {
    const notify = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update } })
    notify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } })
    notify({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read', rawInput: { file_path: 'a.txt' } })
    notify({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ content: { type: 'text', text: 'file content' } }] })
    notify({ sessionUpdate: 'usage_update', used: 1234, size: 1000000 })
    notify({ sessionUpdate: 'usage_update', used: 1234, size: 1000000 })
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'final answer' } })
    reply({ stopReason: 'end_turn' })
  }
})
`)
const profileEvents = [], profileEnds = [], usage = []
const profileOptions = { prompt: 'first', workdir: root, mode: 'yolo', systemPrompt: '{{bad_var}} {{{triple}}}', acp: { node: process.execPath, bin: fakeProfile, mode: 'profile' }, mcpEndpoint: endpoint, events: { onEvent: (e) => profileEvents.push(e), onTurnEnd: (e) => profileEnds.push(e), onContextUsage: (e) => usage.push(e) } }
const profileSession = await startDshAcpSession(profileOptions)
const profileLines = () => fs.readFileSync(profileLog, 'utf8').trim().split('\n').map(JSON.parse)
const bootLog = profileLines()[0]
assert(JSON.stringify(bootLog.argv.slice(0, 4)) === JSON.stringify([fakeProfile, '--profile', 'acp', '--patch']), 'profile spawn argv')
assert(bootLog.patch.includes('personaSuffix') && !bootLog.patch.includes('{{'), 'system prompt sanitized in patch')
assert(profileEvents.some((e) => e.kind === 'status' && e.type === 'reasoning.delta' && e.durability === 'live'), 'thought mapped to live reasoning')
assert(profileEnds.at(-1)?.response === 'final answer', 'thought excluded from response')

const turnModelOut = path.join(root, 'out', 'smoke-dsh-turn-model.cjs')
await build({ entryPoints: [path.join(root, 'src/renderer/src/hooks/turnModel.ts')], outfile: turnModelOut, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { buildTurns } = await import(pathToFileURL(turnModelOut).href)
const renderedTurns = buildTurns(profileEvents.map((event, index) => ({ ...event, seq: index + 1 })), 'first')
const bubbles = renderedTurns.flatMap((turn) => turn.items).filter((item) => item.type === 'text' || item.type === 'final').map((item) => item.text).join(' ')
assert(bubbles.includes('final answer') && !bubbles.includes('private thought'), 'reasoning excluded from rendered bubbles')

assert(profileEvents.some((e) => e.kind === 'tool' && e.data?.phase === 'started') && profileEvents.some((e) => e.kind === 'tool' && e.data?.phase === 'result' && e.data.ok === true && e.data.preview === 'file content'), 'tool lifecycle mapped')
assert(JSON.stringify(usage.at(-1)) === JSON.stringify({ usedTokens: 1234, maxTokens: 1000000, maxTokensSource: 'provider', autoCompactThresholdTokens: 900000 }), 'protocol usage preserved with 0.4.x auto-compact threshold (1M → 900000)')
assert(usage.length === 1, '同一回合的重复协议用量去重')
await profileSession.send('same usage in next turn')
assert(usage.length === 2 && usage[1].usedTokens === 1234, '下一回合的相同协议值重新上报')
await profileSession.close()
assert(!fs.existsSync(bootLog.argv[4]) && profileLines().some((x) => x.method === 'session/close'), 'close sent and patch removed')
const resumedProfile = await startDshAcpSession({ ...profileOptions, resumeSessionId: 'profile-123' })
await resumedProfile.close()
const logs = profileLines()
assert(JSON.stringify(logs.find((x) => x.method === 'session/new').params.mcpServers) === JSON.stringify(logs.find((x) => x.method === 'session/resume').params.mcpServers), 'resume preserves MCP servers')

// Native compaction configuration is process-scoped. The fixture models the
// profile loader's whole-config replacement, so a partial overlay loses settings.
const unsupported = await startDshAcpSession({ ...profileOptions, autoCompact: { mode: 'off' } }).catch(error => error)
assert(unsupported.delivery === 'not_sent' && unsupported.message.includes('无法应用自动压缩设置'), '不支持覆盖的 profile 具名拒绝且不发送提示词')

function stubDshPackage(name, source) {
  const dir = path.join(tmp, 'node_modules', '@deepseek-ai', name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'index.js'), source)
}
stubDshPackage('dsh-official-bundles', `
exports.PROFILE_TEMPLATES = { acp: { bundles: ['fake-base'] }, headless: { bundles: ['fake-base'] } }
exports.INSTALLATION_OWNED_PROFILE_TUPLES = {}
exports.RETIRED_BUNDLES = new Set()
`)
stubDshPackage('dsh-home-paths', `exports.resolveDshHome = () => process.env.DSH_HOME`)
stubDshPackage('dsh-app-boot', `
const fs = require('node:fs')
const path = require('node:path')
exports.resolveProfileDir = (name, home) => path.join(home, 'profiles', name)
exports.resolveBundleDir = (_label, name) => name
exports.readProfileManifest = (_label, name) => name === 'fake-base' ? { dsh: { bundle: {} } } : { version: '0.4.0-rc.2' }
exports.assertBundlePlatform = () => {}
exports.evaluatePluginCompatibility = () => undefined
exports.readProfileVersionExemptions = () => ({})
exports.bundlePatchPaths = () => ['builtin']
exports.loadOptionalPatches = (_label, file) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []
exports.loadOverlayPatches = (_label, file) => file === 'builtin'
  ? [{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' }]
  : []
exports.composeEntries = layers => {
  const rows = new Map()
  for (const row of layers.flat()) rows.set(row.id, { ...rows.get(row.id), ...row })
  return [...rows.values()]
}
`)
const userPatchPath = path.join(process.env.DSH_HOME, 'cordis.patch.yml')
fs.mkdirSync(path.dirname(userPatchPath), { recursive: true })
const userPatch = JSON.stringify([{ id: 'compaction-basic', config: {
  headroomTokens: 400000, maxTokens: 49000,
  modelPolicies: [{ provider: 'direct', model: 'v4', thresholdRatio: 0.88, maxTokens: 19000 }]
} }])
fs.writeFileSync(userPatchPath, userPatch)
try {
  const profileOverride = async (rule) => {
    const used = []
    const s = await startDshAcpSession({ ...profileOptions, autoCompact: rule, events: { ...profileOptions.events, onContextUsage: p => used.push(p) } })
    return { s, used }
  }
  const [on, off] = await Promise.all([profileOverride({ mode: 'on', threshold: 73 }), profileOverride({ mode: 'off' })])
  const bootEntries = profileLines().filter(line => line.argv?.length === 7)
  try {
    const patches = bootEntries.map(line => JSON.parse(line.patch)[0].config)
    assert(patches.length === 2 && new Set(bootEntries.map(line => line.argv[4])).size === 2, '并发 profile 会话使用独立压缩覆盖文件')
    assert(patches.every(p => p.headroomTokens === 400000 && p.maxTokens === 49000 && p.modelPolicies[0].maxTokens === 19000), 'profile 覆盖保留全局与按模型的独立配置')
    assert(patches.find(p => p.auto).thresholdRatio === 0.73 && patches.find(p => p.auto).modelPolicies[0].thresholdRatio === 0.73, '覆盖原生全局和按模型的阈值')
    assert(patches.find(p => !p.auto).modelPolicies[0].thresholdRatio === 0.88, 'off 只关闭自动触发并保留原有阈值')
    assert(on.used.at(-1).autoCompactThresholdTokens === 600000 && off.used.every(p => p.clearAutoCompactThreshold && !p.autoCompactThresholdTokens), 'ACP 探针同步原生 headroom 上限和 off 清除')
  } finally {
    await Promise.all([on.s.close(), off.s.close()])
  }
  assert(bootEntries.every(line => !fs.existsSync(line.argv[4]) && !fs.existsSync(line.argv[6])), '两种 profile 补丁都随进程清理')
  assert(fs.readFileSync(userPatchPath, 'utf8') === userPatch, '用户 DSH 配置字节保持原样')

  const legacyConfigDir = path.join(tmp, 'examples', 'acp-agent')
  const legacyOverride = (autoCompact) => startDshAcpSession({
    prompt: 'legacy compact', workdir: tmp, mode: 'yolo', autoCompact, credentials: resolved,
    acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp },
    events: { onEvent() {}, onTurnEnd() {} }
  })
  const legacySessions = await Promise.all([legacyOverride({ mode: 'on', threshold: 17 }), legacyOverride({ mode: 'off' })])
  const legacyPatches = fs.readdirSync(legacyConfigDir).filter(name => /^agentdeck-.*\.cordis\.yml$/.test(name)).map(name => path.join(legacyConfigDir, name))
  try {
    const configs = legacyPatches.map(file => fs.readFileSync(file, 'utf8'))
    assert(configs.length === 2 && configs.every(config => config.includes(redirect) && config.includes('retainRatio: 0.08')), 'legacy 的并发独立组合保留凭证投影和压缩保留参数')
    assert(configs.some(config => config.includes('auto: true\n    thresholdRatio: 0.17')) && configs.some(config => config.includes('auto: false\n    thresholdRatio: 0.8')), 'legacy 向原生插件注入最小阈值及关闭开关')
  } finally {
    await Promise.all(legacySessions.map(s => s.close()))
  }
  assert(legacyPatches.every(file => !fs.existsSync(file)), 'legacy 组合文件随对应进程清理')

  const demoBin = path.join(headlessRepo, 'packages', 'examples', 'acp-demo', 'lib', 'bin.js')
  fs.copyFileSync(crashServer, demoBin)
  fs.writeFileSync(fakeCli, `
const fs = require('node:fs')
const argv = process.argv.slice(2)
console.log(JSON.stringify({ argv, config: JSON.parse(fs.readFileSync(argv[5], 'utf8'))[0].config }))
`)
  try {
    const headlessUsage = []
    let headlessResult
    const s = await createDshBackend(() => ({ dshPath: fakeCli }), () => resolved).start({
      prompt: 'headless compact', workdir: tmp, mode: 'yolo', autoCompact: { mode: 'on', threshold: 100 },
      events: { onEvent() {}, onTurnEnd(r) { headlessResult = r }, onContextUsage(p) { headlessUsage.push(p) } }
    })
    await s.close()
    const { argv, config } = JSON.parse(headlessResult.response)
    assert(headlessResult.ok && argv[3] === resolved.patchPath && argv[4] === '--patch' && argv[6] === 'headless compact', 'headless 的凭证与压缩覆盖同时透传')
    assert(config.auto && config.thresholdRatio === 1 && config.headroomTokens === 400000, 'headless 传入原生最大阈值并保留 headroom')
    assert(!fs.existsSync(argv[5]) && headlessUsage[0]?.clearAutoCompactThreshold, 'headless 清理补丁与无取样的旧探针阈值')
  } finally {
    fs.copyFileSync(fakeServer, demoBin)
    fs.writeFileSync(fakeCli, 'console.log(JSON.stringify(process.argv.slice(2)))\n')
  }
} finally {
  fs.rmSync(userPatchPath)
}

const readerOut = path.join(root, 'out', 'smoke-dsh-session-reader.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/dsh-session-reader.ts')], outfile: readerOut, bundle: true, platform: 'node', format: 'cjs' })
const { createDshDiskUsageTracker, parseDshSessionSnapshot } = await import(pathToFileURL(readerOut).href)
const request = (model, contextWindow) => ({ type: 'request/context', data: { model, contextWindow } })
const assistant = (inputTokens, outputTokens) => ({ type: 'assistant/message', data: { usage: { inputTokens, outputTokens, cacheReadTokens: 24 } } })
const firstRecords = [request('v4-large', 500000), assistant(100, 50), request('small-unknown')]
const parseSnapshot = (records) => parseDshSessionSnapshot(records.map(r => JSON.stringify(r)).join('\n'), { profileMode: true })
const parseRecords = (records) => parseSnapshot(records).patch
const pendingModel = parseRecords(firstRecords)
assert(pendingModel.model === 'v4-large' && pendingModel.usedTokens === 174 && pendingModel.maxTokens === 500000, '新请求模型尚无用量时保留旧请求的模型、窗口与用量组合')
const unknownWindow = parseRecords([...firstRecords, assistant(30, 7)])
assert(unknownWindow.model === 'small-unknown' && unknownWindow.usedTokens === 61 && unknownWindow.maxTokens === undefined, '新请求没有窗口时不继承旧模型的上限')
const changedWindow = parseRecords([...firstRecords, request('v4-large', 120000), assistant(30, 7)])
assert(changedWindow.model === 'v4-large' && changedWindow.usedTokens === 61 && changedWindow.maxTokens === 120000, '同模型的新 provider 窗口与对应单步用量同时生效')
const diskTracker = createDshDiskUsageTracker({ auto: false, headroom: 0, ratio: 0.8 })
assert(diskTracker(parseSnapshot(firstRecords), true).usage?.clearAutoCompactThreshold, '关闭设置也清除落盘快照里的旧阈值')
const completedRecords = [...firstRecords, { type: 'compaction/start', data: {} }, { type: 'compaction/end', data: {} }]
const compacted = diskTracker(parseSnapshot(completedRecords), true)
assert(compacted.changes.completed === 1 && !compacted.usage, '压缩结束后没有单步取样时不重放压缩前占用')
assert(diskTracker(parseSnapshot([]), true) === null && !diskTracker(parseSnapshot(completedRecords), true).changes.completed, '半帧读取失败不会让已报告的压缩被重复计算')
const afterCompact = diskTracker(parseSnapshot([...completedRecords, assistant(30, 7)]), true)
assert(afterCompact.usage?.usedTokens === 61 && afterCompact.usage?.model === 'small-unknown', '压缩后的首次真实单步用量恢复探针')

// 10.1) 动态 configOptions / session/set_config_option 顺序 + P2-2 配置窗口期 stop() 秒退
const fakeConfigProfile = path.join(tmp, 'profile-config-peer.mjs')
const configLog = path.join(tmp, 'profile-config-peer.log')
fs.writeFileSync(fakeConfigProfile, `
import fs from 'node:fs'
import readline from 'node:readline'
const log = ${JSON.stringify(configLog)}
let options = [
  { id: 'model', category: 'model', currentValue: '["deepseek-official","deepseek-v4-flash"]', options: [
    { value: '["deepseek-official","deepseek-v4-flash"]', name: 'Flash' },
    { value: '["deepseek-official","deepseek-v4-pro"]', name: 'Pro' }
  ] },
  { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: [
    { value: 'off', name: 'Off' }, { value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'max', name: 'Max' }
  ] }
]
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  fs.appendFileSync(log, JSON.stringify(m) + '\\n')
  const reply = (result) => send({ jsonrpc: '2.0', id: m.id, result })
  if (m.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: true, close: true } } })
  else if (m.method === 'session/new') reply({ sessionId: 'cfg-1', configOptions: options })
  else if (m.method === 'session/set_config_option') {
    if (m.params.value === 'max') return // 故意挂起，验证配置期 stop() 秒退
    options = options.map((o) => o.id === m.params.configId ? { ...o, currentValue: m.params.value } : o)
    reply({ configOptions: options })
  } else if (m.method === 'session/close') reply({})
  else if (m.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
    reply({ stopReason: 'end_turn' })
  }
})
`)
const cfgEnds = []
const cfgSession = await startDshAcpSession({
  prompt: 't1', workdir: root, mode: 'yolo', model: 'deepseek-v4-pro', thinking: 'low',
  acp: { node: process.execPath, bin: fakeConfigProfile, mode: 'profile' },
  events: { onEvent: () => {}, onTurnEnd: (r) => cfgEnds.push(r) }
})
await cfgSession.send('t2', undefined, { thinking: 'off' })
let hangErr = null
const t3Promise = cfgSession.send('t3', undefined, { thinking: 'max' }).catch((e) => { hangErr = e })
await new Promise((r) => setTimeout(r, 80))
const stopStart = Date.now()
await cfgSession.stop()
await t3Promise
const stopElapsed = Date.now() - stopStart
assert(hangErr && hangErr.delivery === 'not_sent' && stopElapsed < 1000, `配置窗口期 stop() 在 ${stopElapsed}ms 内以 not_sent 结算`)
await cfgSession.close()
const cfgMethods = fs.readFileSync(configLog, 'utf8').trim().split('\n').map(JSON.parse)
const cfgSetCalls = cfgMethods.filter((m) => m.method === 'session/set_config_option').map((m) => [m.params.configId, m.params.value])
assert(JSON.stringify(cfgSetCalls) === JSON.stringify([['model', '["deepseek-official","deepseek-v4-pro"]'], ['reasoning_effort', 'low'], ['reasoning_effort', 'off'], ['reasoning_effort', 'max']]), '动态 configOptions 按 model→reasoning_effort 顺序切换并支持逐回合思考')
const cfgPrompts = cfgMethods.filter((m) => m.method === 'session/prompt').map((m) => m.params.prompt[0].text)
assert(JSON.stringify(cfgPrompts) === JSON.stringify(['t1', 't2']), '配置期被 stop() 中止的 t3 从未发送 session/prompt')

// 10.2) P1-1 & P1-2：必需 mcpEndpoint / resumeSessionId 的启动拒绝与禁止降级 headless
const fakeNoCapsProfile = path.join(tmp, 'profile-nocaps-peer.mjs')
const noCapsLog = path.join(tmp, 'profile-nocaps-peer.log')
fs.writeFileSync(fakeNoCapsProfile, `
import fs from 'node:fs'
import readline from 'node:readline'
const log = ${JSON.stringify(noCapsLog)}
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  fs.appendFileSync(log, JSON.stringify(m) + '\\n')
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: false }, sessionCapabilities: { resume: false, close: false } } } })
})
`)
let noHttpErr = null
await startDshAcpSession({
  prompt: 'x', workdir: root, mode: 'yolo', mcpEndpoint: endpoint,
  acp: { node: process.execPath, bin: fakeNoCapsProfile, mode: 'profile' },
  events: { onEvent: () => {}, onTurnEnd: () => {} }
}).catch((e) => { noHttpErr = e })
assert(noHttpErr && !(noHttpErr instanceof AcpBootError) && noHttpErr.delivery === 'not_sent', 'profile 服务端未声明 http MCP 能力时以 not_sent 拒绝且不走降级错误类型')

let noResumeErr = null
await startDshAcpSession({
  prompt: 'x', workdir: root, mode: 'yolo', resumeSessionId: 'e7542883-4252-465c-b317-c4e106c2cfd1',
  acp: { node: process.execPath, bin: fakeNoCapsProfile, mode: 'profile' },
  events: { onEvent: () => {}, onTurnEnd: () => {} }
}).catch((e) => { noResumeErr = e })
assert(noResumeErr && !(noResumeErr instanceof AcpBootError) && noResumeErr.delivery === 'not_sent', 'profile 服务端未声明 resume 能力时以 not_sent 拒绝且不走降级错误类型')
const noCapsMethods = fs.readFileSync(noCapsLog, 'utf8').trim().split('\n').map(JSON.parse).map((m) => m.method)
assert(!noCapsMethods.includes('session/new') && !noCapsMethods.includes('session/resume'), '能力不足在握手期即拒绝，从未发送 session/new 或 session/resume')

// 生产 createDshBackend：legacy ACP / 无 ACP / profile session/new 失败 / 旧合成 dsh_* ID 均禁止降级 headless
const headlessMarker = path.join(tmp, 'headless-must-not-run.marker')
const headlessOnlyDir = path.join(tmp, 'headless-only-pkg')
fs.mkdirSync(path.join(headlessOnlyDir, 'lib'), { recursive: true })
fs.writeFileSync(path.join(headlessOnlyDir, 'package.json'), JSON.stringify({ name: 'headless-only', type: 'module' }))
const headlessOnlyBin = path.join(headlessOnlyDir, 'lib', 'bin.js')
fs.writeFileSync(headlessOnlyBin, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(headlessMarker)}, 'ran')\n`)

const failPkgDir = path.join(tmp, 'profile-fail-pkg')
fs.mkdirSync(path.join(failPkgDir, 'lib'), { recursive: true })
fs.writeFileSync(path.join(failPkgDir, 'package.json'), JSON.stringify({ type: 'module', dependencies: { '@deepseek-ai/dsh-acp-app': '1.0.0' } }))
const failPkgBin = path.join(failPkgDir, 'lib', 'bin.js')
fs.writeFileSync(failPkgBin, `
import fs from 'node:fs'
import readline from 'node:readline'
if (process.argv.includes('headless')) { fs.writeFileSync(${JSON.stringify(headlessMarker)}, 'ran'); process.exit(0) }
const send = (x) => process.stdout.write(JSON.stringify(x) + '\\n')
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: true, close: true } } } })
  else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'mcp boot failed' } })
})
`)
const expectStartReject = async (dshPath, extraArgs, expectedLaunches, label) => {
  let launches = 0
  let err = null
  await createDshBackend(() => ({ dshPath }), () => null).start({
    prompt: 'x', workdir: tmp, mode: 'yolo', ...extraArgs,
    events: { onEvent: () => {}, onTurnEnd: () => {}, onLaunch: () => { launches++ } }
  }).catch((e) => { err = e })
  assert(err && err.delivery === 'not_sent' && launches === expectedLaunches && !fs.existsSync(headlessMarker), label)
}
await expectStartReject(fakeCli, { mcpEndpoint: endpoint }, 0, 'legacy ACP 携带 mcpEndpoint 直接以 not_sent 拒绝且不降级')
await expectStartReject(headlessOnlyBin, { mcpEndpoint: endpoint }, 0, '无 ACP 携带 mcpEndpoint 直接以 not_sent 拒绝且不拉起 headless')
await expectStartReject(failPkgBin, { mcpEndpoint: endpoint }, 1, 'profile ACP 建会话失败且携带 mcpEndpoint 时禁止降级 headless')
await expectStartReject(failPkgBin, { resumeSessionId: 'dsh_legacy_123' }, 0, '旧版合成 ID dsh_* 禁止恢复且直接以 not_sent 拒绝')
await expectStartReject(fakeCli, { resumeSessionId: 'e7542883-4252-465c-b317-c4e106c2cfd1' }, 0, 'legacy ACP 携带 resumeSessionId 直接以 not_sent 拒绝且不降级')

console.log('DSH ACP SMOKE PASSED')
process.exit(0)
