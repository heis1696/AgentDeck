// dsh ACP 适配器冒烟：fake ACP server（NDJSON JSON-RPC）驱动，不依赖真实 dsh/API key。
// 覆盖：握手/建会话、agent_message_chunk→text 事件流、多回合续聊、
// request_permission→onPermission 桥接、session/cancel 取消、close 杀进程、
// 启动期失败抛 AcpBootError（供 headless 回退）、思考强度→AGENTDECK_DSH_* env 参数化
// （档位映射守在 dsh llm-deepseek 的 schema 内：thinking enabled|disabled、effort off|high|max）、
// 首回合连接层失败（握手成功后桥被销毁 / prompt 被丢弃）同样按启动失败降级 headless，
// 而模型层失败、已产出文本、用户停手、续聊回合一律不降级；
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
const { startDshAcpSession, AcpBootError, dshThinkingEnv } = await import(pathToFileURL(outfile).href)
const backendOutfile = path.join(root, 'out', 'smoke-dsh-backend.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/dsh.ts')], outfile: backendOutfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { createDshBackend } = await import(pathToFileURL(backendOutfile).href)

// ---- fake ACP server ----
const fakeServer = path.join(tmp, 'fake-acp.mjs')
fs.writeFileSync(fakeServer, `
import fs from 'node:fs'
let sessionCount = 0
let turnCount = 0
const permissionLog = []
let permissionWaiter = null
let pendingPrompt = null
let buf = ''
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const update = (sid, text) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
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
      if (text.includes('HANG')) { pendingPrompt = msg; return } // 挂住等 cancel
      // 首回合故障注入（复刻真 dsh 的连接层症状与模型层失败，零输出/有输出分开）
      const disposed = { code: -32603, message: 'Internal error: the ACP bridge has been disposed' }
      if (text.includes('DISPOSE') && !text.includes('PARTIAL')) { send({ jsonrpc: '2.0', id: msg.id, error: disposed }); return }
      if (text.includes('DISCARD')) { send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } }); return }
      if (text.includes('MODEL_FAIL')) { send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error: turn failed: 401 Unauthorized' } }); return }
      if (text.includes('PARTIAL_DISPOSE')) { update(msg.params.sessionId, '做了一半'); send({ jsonrpc: '2.0', id: msg.id, error: disposed }); return }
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
    else if (msg.id === 9001 && !msg.method) { permissionLog.push(msg.result); try { fs.writeFileSync(process.argv[3] + '.permlog', JSON.stringify(permissionLog)) } catch {} const w = permissionWaiter; permissionWaiter = null; w?.() }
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
assert(turnEnds.at(-1)?.ok && turnEnds.at(-1)?.response === '第一段  chunk2-1 tail', '首回合 onTurnEnd response 携带完整拼接正文')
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

// ---- 4) stop：session/cancel → cancelled 终态 ----
const hangTurn = session.send('HANG 场景').then(() => 'resolved').catch((e) => 'rejected:' + e.message)
await wait(200)
await session.stop()
const hangResult = await hangTurn
assert(hangResult.startsWith('rejected'), `挂起回合被取消后按失败收场 (${hangResult})`)
assert((turnEnds.at(-1)?.error ?? '').includes('取消'), '取消回合 onTurnEnd 带取消语义')

// ---- 5) close：进程被杀 ----
await session.close()
await wait(300)
// 进程树已杀：再 send 立即以进程退出收场（不再永悬）
const afterClose = await session.send('不应到达').then(() => 'resolved').catch((e) => 'rejected:' + String(e.message).slice(0, 40))
assert(afterClose.startsWith('rejected'), `会话关闭后 send 立即失败 (${afterClose})`)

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
assert(bootError instanceof AcpBootError && /code=3/.test(bootError.message), `进程早退抛 AcpBootError (${bootError?.message?.slice(0, 60)})`)

// ---- 7) 服务端收到的权限选择 ----
const permLog = JSON.parse(fs.readFileSync(permissionLogPath, 'utf8'))
assert(JSON.stringify(permLog) === JSON.stringify([{ outcome: { outcome: 'selected', optionId: 'allow-once' } }]), '权限选择按 ACP outcome 格式回传服务端')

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

// ---- 7.7) 首回合连接层失败 → AcpBootError 且不向回合层报终态（这张单留给 headless 重跑） ----
// 真实现场：session/new 已成功，首个 prompt 才报 "the ACP bridge has been disposed"。过去按普通回合失败
// 抛出，整单直接失败；现在与握手/建会话失败同等对待，dsh.ts 据此降级 headless。
const bootFirst = async (prompt) => {
  const turns = []
  const texts = []
  let handle = null
  let error = null
  let session = null
  try {
    session = await startDshAcpSession({
      prompt, workdir: tmp, mode: 'yolo',
      events: {
        onEvent: (e) => { if (e.kind === 'text') texts.push(e.text) },
        onHeartbeat: () => {}, onTurnEnd: (r) => turns.push(r), onLaunch: (h) => { handle = h }
      },
      acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
    })
  } catch (e) { error = e }
  await session?.close().catch(() => {})
  return { turns, texts, handle, error, session }
}
const dropped = await bootFirst('DISPOSE 首回合')
assert(dropped.error instanceof AcpBootError && /bridge has been disposed/.test(dropped.error.message), `首回合报桥被销毁：抛 AcpBootError（${dropped.error?.message?.slice(0, 70)}）`)
assert(dropped.turns.length === 0 && dropped.texts.length === 0, '按启动失败静默收场：不向回合层报失败终态（否则降级后 headless 的终态成了同回合第二次收场）')
const discarded = await bootFirst('DISCARD 首回合')
assert(discarded.error instanceof AcpBootError && discarded.turns.length === 0, '首回合被 admission 丢弃（非用户取消的 cancelled，零输出）：同样按启动失败降级')
const modelFail = await bootFirst('MODEL_FAIL 首回合')
assert(!(modelFail.error instanceof AcpBootError) && /turn failed: 401/.test(modelFail.error?.message ?? ''), '模型层失败（401）：不是启动问题，原样抛')
assert(modelFail.turns.length === 1 && modelFail.turns[0].ok === false, '模型层失败照常向回合层报失败终态')
const partial = await bootFirst('PARTIAL_DISPOSE 首回合')
assert(!(partial.error instanceof AcpBootError) && partial.texts.length === 1 && partial.turns.length === 1, '已产出文本后桥才断：模型被驱动过（重跑会重复副作用），按普通回合失败上报')
// 首回合进行中经启动句柄硬杀（取消/看门狗）：停手不是启动失败，不得降级重跑
{
  const turns = []
  let handle = null
  let error = null
  const pending = startDshAcpSession({
    prompt: 'HANG 首回合', workdir: tmp, mode: 'yolo',
    events: { onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: (r) => turns.push(r), onLaunch: (h) => { handle = h } },
    acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
  }).catch((e) => { error = e; return null })
  await wait(300)
  await handle.stop()
  await pending
  assert(!(error instanceof AcpBootError), `启动句柄硬杀：不按启动失败处理（${String(error?.message).slice(0, 40)}）`)
  assert(turns.length === 1 && turns[0].ok === false, '硬杀照常向回合层报失败终态')
}
// 降级判定只认首回合：续聊回合桥断了按普通回合失败收场
{
  const turns = []
  const s = await startDshAcpSession({
    prompt: '正常首回合', workdir: tmp, mode: 'yolo',
    events: { onEvent: () => {}, onHeartbeat: () => {}, onTurnEnd: (r) => turns.push(r) },
    acp: { node: process.execPath, bin: fakeServer, repoRoot: tmp }
  })
  const later = await s.send('DISPOSE 续聊回合').then(() => 'resolved').catch((e) => e)
  assert(!(later instanceof AcpBootError) && /bridge has been disposed/.test(later?.message ?? ''), '续聊回合桥被销毁：抛普通错误，不触发降级')
  assert(turns.length === 2 && turns[1].ok === false, '续聊回合失败照常报终态')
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
const headlessRepo = path.join(tmp, 'deepseek-harness')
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
  return JSON.parse(ends.at(-1).response)
}
assert(JSON.stringify(await headlessArgv(() => resolved)) === JSON.stringify(['--profile', 'headless', '--patch', resolved.patchPath, 'PROMPT']), 'headless 桥接：--patch 覆盖层插在 profile 与任务文本之间')
assert(JSON.stringify(await headlessArgv(() => null)) === JSON.stringify(['--profile', 'headless', 'PROMPT']), 'headless 不桥接：argv 与桥接前逐项一致')

// ---- 9.5) 生产路径降级：ACP 握手成功但首回合桥被销毁 → 整单改由 headless 跑完 ----
// 假仓库换回「会话建得起来、首个 prompt 报 disposed」的 ACP 组件；CLI 仍是打印 argv 的假件。
fs.copyFileSync(fakeServer, path.join(headlessRepo, 'packages', 'examples', 'acp-demo', 'lib', 'bin.js'))
{
  const ends = []
  const notes = []
  const session = await createDshBackend(() => ({ dshPath: fakeCli }), () => null).start({
    prompt: 'PROMPT-DISPOSE', workdir: tmp, mode: 'yolo',
    events: { onEvent: (e) => { if (e.kind === 'status') notes.push(e.text) }, onHeartbeat: () => {}, onTurnEnd: (r) => ends.push(r) }
  })
  assert(ends.length === 1 && ends[0].ok, `首回合桥被销毁后降级 headless：整单跑完，回合只收场一次（收场 ${ends.length} 次，ok=${ends[0]?.ok}）`)
  assert(JSON.stringify(JSON.parse(ends[0].response)) === JSON.stringify(['--profile', 'headless', 'PROMPT-DISPOSE']), '降级后任务文本原样交给 headless')
  assert(notes.some((text) => text.includes('降级 headless') && text.includes('bridge has been disposed')), '时间线留痕降级原因（dsh ACP 启动失败，降级 headless：…disposed）')
  await session.close()
}

console.log('\n✅ DSH ACP SMOKE PASSED')
