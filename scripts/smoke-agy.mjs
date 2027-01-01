// Antigravity CLI (agy) 适配器确定性离线冒烟（假 CLI 垫片注入临时 PATH，零网络/零密钥依赖）：
// 覆盖：resolveAgy/probe、agy models 解析、--input-format stream-json 走 stdin（含 46K 超长载荷）、
// --model 与 --effort 冲突规避、init/step_update(tool+text)/result 映射、重复 ACTIVE 去重、
// --resume 跨轮不重复累计 usage、BackendTurnStamp 隔离、ERROR 终态与 stop 进程树终止。
// 另用进程出入记录和手动放行文件验证版本缓存、同目录互斥、会话归属和切号边界。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-agy-smoke-'))
const bundleOut = path.join(root, 'out', 'smoke-agy.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/agy.ts')],
  outfile: bundleOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  logLevel: 'silent'
})
const {
  createAgyBackend,
  listAgyModels,
  parseAgyModelsOutput,
  hasExplicitEffort
} = await import(pathToFileURL(bundleOut).href)
const accountOut = path.join(tmpRoot, 'agy-account.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/agy-account.ts')],
  outfile: accountOut, bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent'
})
const { AgyAccountManager } = await import(pathToFileURL(accountOut).href)

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}

// === 1. 纯函数断言 ===
console.log('纯函数校验：')
const parsedModels = parseAgyModelsOutput([
  'Fetching available models...',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-3.8-flash-low\tGemini 3.8 Flash (Low)',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  '',
  'Note: ignored line'
].join('\n'))
ok(
  parsedModels.length === 2 && parsedModels[0] === 'gemini-4-neon-high' && parsedModels[1] === 'gemini-3.8-flash-low',
  'parseAgyModelsOutput 提取去重模型 slug 并忽略提示行'
)
ok(hasExplicitEffort('gemini-3.8-flash-low') === true, 'hasExplicitEffort 识别 -low 后缀')
ok(hasExplicitEffort('Gemini 4 Neon (XHigh)') === true, 'hasExplicitEffort 识别 (XHigh) 后缀')
ok(hasExplicitEffort('gemini-4-neon') === false, 'hasExplicitEffort 放行无档位基名')

// === 2. 构造假 agy CLI 垫片（走与 npm 全局安装一致的 .cmd / bin 布局） ===
const fakeBinDir = path.join(tmpRoot, 'bin')
const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-agy')
fs.mkdirSync(fakePkgDir, { recursive: true })
const fakeScript = path.join(fakePkgDir, 'cli.js')
const fakeSource = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const audit = (line) => fs.appendFileSync(process.env.FAKE_AGY_AUDIT, line + '\\n')
if (args.includes('--version')) {
  const version = '1.5.18'
  audit('version')
  if (version === 'PROBE_ERROR') {
    process.stderr.write('version unavailable\\n')
    process.exit(1)
  }
  process.stdout.write(version + '\\n')
  process.exit(0)
}
if (args[0] === 'models') {
  audit('models')
  process.stderr.write('Fetching available models...\\n')
  process.stdout.write('gemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-3.8-flash-low\\tGemini 3.8 Flash (Low)\\n')
  process.exit(0)
}
if (args[0] === 'login' && args[1] === '--status') {
  audit('status')
  process.stdout.write('Signed in as test@example.com (Google OAuth).\\n')
  process.exit(0)
}
if (args[0] === 'logout') {
  audit('logout')
  process.exit(0)
}
if (args[0] === 'login' && args[1] === '--no-browser') {
  audit('login')
  process.stdout.write('https://accounts.google.com/test\\n')
  process.stdin.resume()
  setTimeout(() => process.exit(1), 12000).unref()
  return
}
let rawStdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { rawStdin += c })
process.stdin.on('end', () => {
  const line = rawStdin.trim().split(/\\r?\\n/).filter(Boolean)[0] || ''
  let msg = null
  try { msg = JSON.parse(line) } catch {}
  const content = msg && msg.message && typeof msg.message.content === 'string' ? msg.message.content : ''
  const logFile = process.env.FAKE_AGY_LOG
  if (logFile) {
    const addDirIdx = args.indexOf('--add-dir')
    const addDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null
    let mcpConfig = null
    let hostRule = null
    if (addDir) {
      try { mcpConfig = JSON.parse(fs.readFileSync(addDir + '/.agents/mcp_config.json', 'utf8')) } catch {}
      try { hostRule = fs.readFileSync(addDir + '/.agents/rules/agentdeck-host.md', 'utf8') } catch {}
    }
    const autoCompactOverride = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE
    fs.appendFileSync(logFile, JSON.stringify({ args, event: msg && msg.event, contentLen: content.length, contentHead: content.slice(0, 24), addDir, mcpConfig, hostRule, autoCompactOverride }) + '\\n')
  }
  const resumeIdx = args.indexOf('--resume')
  const resumed = resumeIdx >= 0 ? args[resumeIdx + 1] : ''
  const modelIdx = args.indexOf('--model')
  const model = modelIdx >= 0 ? args[modelIdx + 1] : 'gemini-4-neon-high'
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')

  if (content.startsWith('TRIGGER_ERROR')) {
    emit({
      event: 'result',
      result: {
        conversation_id: '',
        status: 'ERROR',
        response: '',
        error: 'invalid model selection (--model "bad" --effort ""): model bad is not recognized as a known model',
        duration_seconds: 0,
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }
      }
    })
    process.exit(1)
  }

  if (content.startsWith('HANG_FOREVER')) {
    emit({ event: 'init', conversation_id: 'conv-hang-1', init: { model, cwd: process.cwd() } })
    if (content === 'HANG_FOREVER_LATE') {
      emit({ event: 'result', result: { conversation_id: 'conv-hang-1', status: 'SUCCESS', response: 'late' } })
    }
    setTimeout(() => process.exit(1), 12000).unref()
    setInterval(() => {}, 1000)
    return
  }

  if (content.startsWith('GATE_')) {
    const cid = resumed || content
    const gate = path.join(path.dirname(process.env.FAKE_AGY_AUDIT), content)
    const result = () => emit({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: content } })
    audit('start ' + content)
    process.on('exit', () => audit('exit ' + content))
    emit({ event: 'init', conversation_id: cid, init: { model } })
    const early = content.startsWith('GATE_EARLY')
    if (early) {
      result()
      emit({ event: 'step_update', step_update: { conversation_id: 'foreign', step_type: 'agent_response', text_delta: 'late' } })
    }
    if (!fs.existsSync(gate)) {
      if (!early) result()
      process.exit(0)
    }
    setTimeout(() => process.exit(1), 12000).unref()
    const timer = setInterval(() => {
      if (fs.existsSync(gate)) return
      clearInterval(timer)
      if (!early) result()
      process.exit(0)
    }, 10)
    return
  }

  if (content.startsWith('ID_')) {
    const cid = resumed || 'conv-new'
    const init = { event: 'init', conversation_id: cid, init: { model, conversation_id: cid } }
    const step = (id, text, index = 1) => ({
      event: 'step_update', conversation_id: cid,
      step_update: { conversation_id: id, step_index: index, step_type: 'agent_response', state: 'DONE', text_delta: text, usage: { input_tokens: 4, output_tokens: 1 } }
    })
    const result = { event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'valid' } }
    const frames = {
      ID_INIT: [{ ...init, conversation_id: 'foreign' }],
      ID_REPEAT: [init, { ...init, init: { model: 'foreign-model', conversation_id: 'foreign' } }],
      ID_STEP: [step('foreign', 'foreign-text')],
      ID_RESULT: [init, { ...result, conversation_id: 'foreign', result: { ...result.result, response: 'foreign-text', usage: { input_tokens: 9, output_tokens: 1 } } }],
      ID_RESULT_BODY: [init, { ...result, conversation_id: cid, result: { ...result.result, conversation_id: 'foreign', response: 'foreign-text' } }],
      ID_BACKGROUND: [
        init,
        { event: 'step_update', step_update: { conversation_id: cid, step_index: 1, step_type: 'subagent', state: 'DONE', tool_name: 'invoke_subagent' } },
        step(cid, 'waiting', 2),
        { event: 'step_update', step_update: { conversation_id: 'foreign', step_type: 'system_message', state: 'DONE' } }
      ],
      ID_SAME: [init, init, step(cid, 'valid'), result],
      ID_MISSING: [{ event: 'init', init: { model } }, { event: 'result', result: { status: 'SUCCESS', response: 'valid' } }]
    }[content]
    // 同一块里紧跟合法 ID 的回调和 result，用于检验隔离后不会再次分发。
    if (content !== 'ID_SAME' && content !== 'ID_MISSING') frames.push(step(cid, 'late-text'), result)
    process.stdout.write(frames.map((frame) => JSON.stringify(frame)).join('\\n') + '\\n')
    process.exit(0)
  }

  const cid = resumed || 'conv-smoke-001'
  emit({ event: 'init', conversation_id: cid, init: { model, cwd: process.cwd() } })
  if (!resumed) {
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '先查文件 <delegate to="Codex">ok</delegate>' } })
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { total_tokens: 1040 } } })
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 1000, output_tokens: 40, thinking_tokens: 5, cache_read_tokens: 200, total_tokens: 1040 } } })
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { total_tokens: 9999 } } })
    const editParams = { file_path: 'src/demo.ts', old_string: 'const a = 1', new_string: 'const a = 2\\nconst b = 3' }
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: editParams } } })
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: editParams } } })
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', duration_seconds: 0.125, tool_info: { name: 'edit_file', parameters: editParams, output: 'edited' } } })
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'pineapple' } })
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: '\\n', usage: { input_tokens: 200, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 100, total_tokens: 210 } } })
    emit({
      event: 'result',
      result: {
        conversation_id: cid,
        status: 'SUCCESS',
        response: 'pineapple\\n',
        duration_seconds: 1.5,
        num_turns: 1,
        usage: { input_tokens: 1200, output_tokens: 50, thinking_tokens: 5, cache_read_tokens: 300, total_tokens: 1250 }
      }
    })
  } else {
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 4, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'mango' } })
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 4, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 300, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 500, total_tokens: 320 } } })
    emit({
      event: 'result',
      result: {
        conversation_id: cid,
        status: 'SUCCESS',
        response: 'mango\\n',
        duration_seconds: 40.2,
        num_turns: 2,
        usage: { input_tokens: 1500, output_tokens: 70, thinking_tokens: 5, cache_read_tokens: 800, total_tokens: 1570 }
      }
    })
  }
  process.exit(0)
})
`
fs.writeFileSync(fakeScript, fakeSource, 'utf8')

function installShim(script) {
  if (process.platform === 'win32') {
    const target = path.relative(fakeBinDir, script)
    fs.writeFileSync(path.join(fakeBinDir, 'agy.cmd'), `@ECHO OFF\r\nnode "%~dp0\\${target}" %*\r\n`, 'utf8')
  } else {
    const shim = path.join(fakeBinDir, 'agy')
    fs.writeFileSync(shim, `#!/bin/sh\nexec node "${script}" "$@"\n`, { mode: 0o755 })
  }
}
installShim(fakeScript)

const origPath = process.env.PATH
const origFallback = process.env.AGENTDECK_AGY_DISABLE_FALLBACK
const origBrain = process.env.AGENTDECK_AGY_BRAIN_DIR
const logFile = path.join(tmpRoot, 'invocations.jsonl')
const auditFile = path.join(tmpRoot, 'audit.log')
fs.writeFileSync(auditFile, '')
process.env.FAKE_AGY_LOG = logFile
process.env.FAKE_AGY_AUDIT = auditFile
process.env.AGENTDECK_AGY_BRAIN_DIR = path.join(tmpRoot, 'brain')
process.env.PATH = `${fakeBinDir}${path.delimiter}${origPath ?? ''}`

const readLogs = () => fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
const audit = () => fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/)
const count = (entry) => audit().filter((line) => line === entry).length
const hold = (name) => fs.writeFileSync(path.join(tmpRoot, name), '')
const release = (name) => fs.unlinkSync(path.join(tmpRoot, name))

function setVersion(version) {
  const modified = new Date(fs.statSync(fakeScript).mtimeMs + 2000)
  fs.writeFileSync(fakeScript, fakeSource.replace("'1.5.18'", JSON.stringify(version)))
  fs.utimesSync(fakeScript, modified, modified)
}

async function waitForStart(name) {
  const deadline = Date.now() + 5000
  while (!audit().includes('start ' + name)) {
    if (Date.now() >= deadline) throw new Error('假 CLI 未启动：' + name)
    await delay(10)
  }
}

function startTurn(prompt, resumeSessionId, options = {}) {
  const trace = { ids: [], events: [], contexts: [], ends: [], waits: [], signals: [], activities: 0 }
  trace.done = createAgyBackend().start({
    prompt, resumeSessionId, mode: 'yolo', workdir: tmpRoot, ...options,
    events: {
      onLaunch: (handle) => { trace.handle = handle },
      onSessionId: (id) => trace.ids.push(id),
      onEvent: (event) => {
        trace.events.push(event)
        if (prompt === 'HANG_FOREVER_LATE' && event.kind === 'status') void trace.handle.stop()
      },
      onContextUsage: (context) => trace.contexts.push(context),
      onBackgroundWait: (wait) => {
        trace.waits.push(wait)
        if (options.cancelOnWait && wait) void trace.handle.stop()
      },
      onMonitorSignal: (signal) => trace.signals.push(signal),
      onTurnActivity: () => { trace.activities++ },
      onTurnEnd: (result) => trace.ends.push(result)
    }
  }).then((session) => { trace.session = session }, (err) => { trace.error = String(err) })
  return trace
}

async function checkVersionPolicy(backend) {
  console.log('版本缓存与旧版 / 未知版目录互斥：')
  ok(count('version') === 1, 'probe、多个回合和续聊复用同一份版本探测')
  const otherScript = path.join(fakePkgDir, 'other.js')
  fs.writeFileSync(otherScript, fakeSource.replace("'1.5.18'", "'1.5.22'"))
  const sameTime = fs.statSync(fakeScript).mtime
  fs.utimesSync(otherScript, sameTime, sameTime)
  installShim(otherScript)
  const alternate = await backend.probe()
  ok(alternate.detail === 'agy 1.5.22' && count('version') === 2, `同一垫片切到同 mtime 的不同脚本时重新探测（${alternate.detail}，探测 ${count('version')} 次）`)
  installShim(fakeScript)

  for (const [index, version] of ['1.5.22', '1.5.23', 'unknown', '1.5.24-rc.1', 'PROBE_ERROR'].entries()) {
    setVersion(version)
    const before = count('version')
    const [probe, second] = await Promise.all([backend.probe(), createAgyBackend().probe()])
    const expected = version === 'PROBE_ERROR' ? !probe.ok : probe.ok && probe.detail === 'agy ' + version
    ok(expected && probe.detail === second.detail && count('version') === before + 1, `${version} 脚本 mtime 变化后合并探测，保留 probe 结果（${probe.detail}，新增 ${count('version') - before} 次）`)
    const name = 'GATE_HOLD_' + index
    hold(name)
    const first = startTurn(name, 'leader')
    await waitForStart(name)
    const models = count('models')
    const blocked = startTurn('GATE_CHILD_' + index, 'child', { idleTimeoutMs: 200, workdir: fakePkgDir })
    ok((await listAgyModels()).models.length === 0 && count('models') === models, `${version} 运行中主动跳过 models`)
    await blocked.done
    ok(/数据目录.*超时/.test(blocked.error) && count('start GATE_CHILD_' + index) === 0, `${version} 子单有界失败，未启动第二个 CLI`)
    const queued = startTurn('GATE_NEXT_' + index, 'next')
    release(name)
    await Promise.all([first.done, queued.done])
    const lines = audit()
    ok(!!first.session && !!queued.session && lines.indexOf('exit ' + name) < lines.indexOf('start GATE_NEXT_' + index), `${version} 进程退出后等待回合才启动`)
    await first.session?.close()
    await queued.session?.close()
  }
}

async function checkProviderDirectory() {
  const realHome = path.join(tmpRoot, 'provider-a')
  const alias = path.join(tmpRoot, 'same-provider')
  const other = path.join(tmpRoot, 'provider-b')
  fs.mkdirSync(path.join(realHome, '.gemini'), { recursive: true })
  fs.mkdirSync(other)
  fs.symlinkSync(realHome, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const originalHome = os.homedir
  const name = 'GATE_REAL_PROVIDER'
  hold(name)
  try {
    setVersion('1.5.23')
    os.homedir = () => realHome
    const first = startTurn(name, 'leader')
    await waitForStart(name)
    os.homedir = () => alias
    const blocked = startTurn('GATE_ALIAS', 'other', { idleTimeoutMs: 200 })
    await blocked.done
    ok(/数据目录.*超时/.test(blocked.error) && !count('start GATE_ALIAS'), '同一真实 provider 的目录别名共享占用，目录尚未创建也生效')
    os.homedir = () => other
    const independent = startTurn('GATE_INDEPENDENT', 'other')
    await independent.done
    ok(!!independent.session && !count('exit ' + name), '同一 CLI 在不同 provider 目录可以独立执行')
    await independent.session?.close()
    release(name)
    await first.done
    await first.session?.close()
  } finally {
    os.homedir = originalHome
    fs.unlinkSync(alias)
    if (fs.existsSync(path.join(tmpRoot, name))) release(name)
  }
}

async function checkTurnIsolation() {
  console.log('启动取消、早结算与普通 CLI 并发：')
  setVersion('1.5.22')
  hold('GATE_EARLY')
  const early = startTurn('GATE_EARLY', 'early')
  await early.done
  ok(early.session?.sessionId === 'early' && early.ends.length === 1 && !early.events.some((event) => event.text === 'late'), 'result 先收口，迟到异会话帧无效')
  const skipped = await listAgyModels()
  ok(skipped.models.length === 0 && count('exit GATE_EARLY') === 0, '逻辑结算后仍占用目录直到进程实际退出')
  const queued = startTurn('GATE_CANCEL', 'queued')
  await delay(25)
  await queued.handle.stop()
  await queued.done
  const sending = early.session.send('GATE_CANCEL_SEND').catch((err) => String(err))
  await delay(25)
  await early.session.stop()
  ok(/取消/.test(await sending) && /取消/.test(queued.error), '首轮 onLaunch.stop 和续聊 session.stop 均可撤销等待')
  const next = startTurn('GATE_AFTER_EARLY', 'next')
  release('GATE_EARLY')
  await next.done
  ok(!!next.session && count('start GATE_CANCEL') === 0 && count('start GATE_CANCEL_SEND') === 0, '放行后已取消的回合不会补启动')
  await early.session.close()
  await next.session?.close()

  hold('GATE_DETACH')
  const detached = startTurn('GATE_DETACH', 'detached')
  await waitForStart('GATE_DETACH')
  detached.handle.detach('测试监测降级')
  await detached.done
  ok(detached.ends[0]?.endReason === 'background-wait-degraded' && (await listAgyModels()).models.length === 0, '降级释放逻辑回合后，存活 CLI 仍占用目录')
  const afterDetach = startTurn('GATE_AFTER_DETACH', 'after')
  release('GATE_DETACH')
  await afterDetach.done
  ok(!!afterDetach.session && count('exit GATE_DETACH') === 1, '脱离进程自然退出后释放目录')
  await afterDetach.session?.close()

  const badCwd = startTurn('GATE_BAD_CWD', 'spawn-error', { workdir: path.join(tmpRoot, 'missing') })
  await badCwd.done
  ok(!!badCwd.error && (await listAgyModels()).models.length === 2, 'spawn 失败后释放目录，models 能恢复')
  setVersion('agy v1.5.24')
  hold('GATE_PARALLEL')
  const overlay = { taskId: 'task-agy-parallel', systemPrompt: '假任务规则' }
  const first = startTurn('GATE_PARALLEL', undefined, overlay)
  await waitForStart('GATE_PARALLEL')
  const activeDir = readLogs().at(-1).addDir
  const second = startTurn('GATE_OTHER', 'other')
  await second.done
  ok(!!second.session && count('exit GATE_PARALLEL') === 0, '1.5.24 普通 CLI 不同会话可以并行')
  const same = startTurn('GATE_SAME', 'GATE_PARALLEL', { ...overlay, idleTimeoutMs: 200 })
  await same.done
  ok(/数据目录.*超时/.test(same.error) && !count('start GATE_SAME'), '可并发版本仍互斥同 ID 的恢复回合')
  ok(!!activeDir && fs.existsSync(activeDir), '等待失败保留同任务在用的 --add-dir')

  const manager = new AgyAccountManager({ resolveCli: () => ({ command: process.execPath, prefixArgs: [fakeScript], origin: fakeScript }) })
  const busySwitch = await manager.startSwitch('next@example.com')
  ok(busySwitch.state === 'failed' && !count('status') && !count('logout') && !count('login'), '运行中拒绝切号，未触发 status、logout 或 login')
  ok((await listAgyModels()).models.length === 0, '可并发版本的 models 仍在忙时避让')
  release('GATE_PARALLEL')
  await first.done
  await first.session?.close()
  ok(!fs.existsSync(activeDir), '实际持有 overlay 的会话关闭后清理目录')
  await second.session?.close()

  const switching = await manager.startSwitch('next@example.com')
  ok(switching.state === 'awaiting_code' && audit().slice(-3).join('/') === 'status/logout/login', '空闲时假 CLI 执行切号，独占持续到授权阶段')
  const during = startTurn('GATE_DURING_LOGIN', 'other', { idleTimeoutMs: 200 })
  await during.done
  ok(/数据目录.*超时/.test(during.error) && !count('start GATE_DURING_LOGIN') && (await listAgyModels()).models.length === 0, '授权期禁止回合和 models 启动')
  manager.cancel(switching.sessionId)
  const after = startTurn('GATE_AFTER_LOGIN', 'after')
  await after.done
  ok(!!after.session, '切号取消且假登录进程退出后可继续回合')
  await after.session?.close()
}

async function checkSessionIds() {
  console.log('恢复会话 ID 隔离：')
  for (const prompt of ['ID_INIT', 'ID_REPEAT', 'ID_STEP', 'ID_RESULT', 'ID_RESULT_BODY', 'ID_BACKGROUND']) {
    const trace = startTurn(prompt, 'original')
    await trace.done
    const end = trace.ends[0]
    const bg = prompt === 'ID_BACKGROUND'
    const expectedBefore = { ID_INIT: 0, ID_REPEAT: 1, ID_STEP: 0, ID_RESULT: 1, ID_RESULT_BODY: 1, ID_BACKGROUND: 3 }[prompt]
    ok(
      /会话 ID 不一致/.test(trace.error) && trace.ends.length === 1 && !end.ok && end.response === '' && !end.delegationText
      && trace.ids.every((id) => id === 'original') && trace.ids.length <= 1
      && trace.activities === expectedBefore && trace.contexts.length === (bg ? 1 : 0)
      && !trace.events.some((event) => ['usage', 'final'].includes(event.kind) || /foreign|late|回调已到达/.test(event.text ?? '')),
      `${prompt} 明确失败且原 ID、文本、用量、活动与后续 result 隔离`
    )
    if (bg) {
      ok(trace.waits.length === 2 && trace.waits[0]?.tasks.length === 1 && trace.waits[1] === null
        && trace.signals.length === 1 && trace.signals[0].observation?.event === 'registered'
        && !(await trace.handle.completeBackgroundWait()).ok, '异会话后台回调只清理原等待态，不伪造任务完成或开放逃生舱')
    }
  }
  const resumed = startTurn('ID_SAME', 'original')
  await resumed.done
  ok(resumed.session?.sessionId === 'original' && resumed.ids.join() === 'original' && resumed.ends[0]?.ok, '重复声明同一 ID 仅绑定一次，保留正常回复')
  const sendError = await resumed.session.send('ID_STEP').catch((err) => String(err))
  ok(/会话 ID 不一致/.test(sendError) && resumed.session.sessionId === 'original' && resumed.ends.length === 2 && !resumed.ends[1].ok, 'send 恢复失败时原会话映射保留')
  await resumed.session.close()
  const missing = startTurn('ID_MISSING', 'original')
  await missing.done
  ok(missing.session?.sessionId === 'original' && !missing.ids.length && missing.ends[0]?.response === 'valid', '无 ID 时仍使用原 --resume 绑定')
  await missing.session?.close()
  const stopped = startTurn('HANG_FOREVER_LATE', 'conv-hang-1')
  await stopped.done
  ok(/取消/.test(stopped.error) && stopped.ends.length === 1 && !stopped.ends[0].ok
    && !stopped.events.some((event) => event.kind === 'final'), '取消后同一批 stdout 的迟到结果无法结算成功')
  const stopWait = startTurn('ID_BACKGROUND', 'original', { cancelOnWait: true })
  await stopWait.done
  ok(/取消/.test(stopWait.error) && stopWait.waits.length === 2 && stopWait.waits.at(-1) === null
    && stopWait.ends.length === 1 && !stopWait.events.some((event) => event.kind === 'final'), '后台等待回调中同步取消，清理横幅并屏蔽迟到帧')
  const timed = startTurn('HANG_FOREVER', 'conv-hang-1', { idleTimeoutMs: 1500 })
  await timed.done
  ok(timed.ids[0] === 'conv-hang-1' && /超时/.test(timed.error) && timed.ends.length === 1 && !timed.ends[0].ok
    && (await listAgyModels()).models.length === 2, '首帧后空转超时仅失败一次，实际退出后目录恢复')
}

try {
  const backend = createAgyBackend()
  console.log('探测与模型目录：')
  ok(backend.id === 'agy' && backend.label === 'Antigravity' && backend.supportsResume === true, 'backend 元数据与 supportsResume=true')
  const probe = await backend.probe()
  ok(probe.ok && probe.detail === 'agy 1.5.18', `probe 识别版本号 (${probe.detail})`)
  const catalog = await listAgyModels()
  ok(catalog.models.length === 2 && catalog.models[0] === 'gemini-4-neon-high', 'listAgyModels 在线解析模型列表')

  console.log('首轮 + 续聊 + 超长 stdin + 防重复计费：')
  const recorded = []
  const contexts = []
  const turnEnds = []
  const sessionIds = []
  let turnActivities = 0
  const turn1 = { seq: 1, id: 'turn-1' }
  const turn2 = { seq: 2, id: 'turn-2' }
  const hugePrompt = 'HEAD_' + 'x'.repeat(46_100)
  const session = await backend.start({
    prompt: hugePrompt,
    workdir: tmpRoot,
    mode: 'yolo',
    model: 'gemini-4-neon',
    thinking: 'max',
    turn: turn1,
    events: {
      onEvent: (e, t) => recorded.push({ e, t }),
      onContextUsage: (u, t) => contexts.push({ u, t }),
      onTurnActivity: (_detail, t) => { if (t?.id) turnActivities++ },
      onSessionId: (sid, t) => sessionIds.push({ sid, t }),
      onTurnEnd: (r, t) => turnEnds.push({ r, t })
    }
  })

  ok(session.sessionId === 'conv-smoke-001' && session.turnScoped === true, '返回 conversation_id 且声明 turnScoped=true')
  ok(sessionIds.length === 1 && sessionIds[0].sid === 'conv-smoke-001' && sessionIds[0].t?.id === 'turn-1', 'onSessionId 首帧上报且绑定 turn-1')
  ok(turnActivities > 0, `onTurnActivity 持续续命 (${turnActivities} 次)`)

  const toolStarts = recorded.filter((x) => x.e.kind === 'tool' && x.e.data?.phase === 'started')
  const toolResults = recorded.filter((x) => x.e.kind === 'tool' && x.e.data?.phase === 'result')
  ok(toolStarts.length === 1, '重复 ACTIVE 工具步骤去重，只发 1 次 started')
  ok(toolResults.length === 1 && toolResults[0].e.data?.ok === true && toolResults[0].e.data?.durationMs === 125, '工具 result 携带 ok 与 durationMs')
  ok(toolResults[0].e.data?.edit?.file === 'src/demo.ts' && toolResults[0].e.data?.edit?.additions === 2 && toolResults[0].e.data?.edit?.deletions === 1, 'edit_file 解析出 edit-meta (+2 -1)')

  const usage1 = recorded.find((x) => x.e.kind === 'usage' && x.t?.id === 'turn-1')?.e.data
  ok(usage1?.inputTokens === 1200 && usage1?.outputTokens === 50 && usage1?.totalTokens === 1250, '首轮 usage 按 DONE 步骤汇总 (1200/50/1250)')
  ok(contexts.filter(({ t }) => t?.id === 'turn-1').map(({ u }) => u.usedTokens).join() === '1240,310',
    '先到和重复的 total_tokens 均不上报上下文，同一步恢复完整分项 1240，末步为 310')
  ok(turnEnds[0]?.r.delegationText?.includes('<delegate to="Codex">') && turnEnds[0]?.r.response === 'pineapple\n', 'delegationText 保留中间发言，response 取最终回复')

  // 续聊第二轮：验证 --resume 与单轮增量 usage（不是累计 1570！）
  await session.send('follow up', turn2)
  const usage2 = recorded.find((x) => x.e.kind === 'usage' && x.t?.id === 'turn-2')?.e.data
  ok(usage2?.inputTokens === 300 && usage2?.outputTokens === 20 && usage2?.totalTokens === 320, '续聊 usage 只计本轮增量 (320)，不把累计 1570 重复入账')
  ok(contexts.filter(({ t }) => t?.id === 'turn-2').map(({ u }) => u.usedTokens).join() === '820',
    '续聊上下文只使用本轮单步 820')
  ok(turnEnds[1]?.t?.id === 'turn-2' && turnEnds[1]?.r.response === 'mango\n', '续聊 onTurnEnd 绑定 turn-2 并返回新回复')
  await session.close()

  const logs = readLogs()
  ok(logs[0].event === 'user' && logs[0].contentLen === hugePrompt.length, '46K 超长 prompt 通过 stdin NDJSON 完整送达')
  ok(logs[0].args.includes('--model') && logs[0].args.includes('gemini-4-neon') && logs[0].args.includes('--effort') && logs[0].args.includes('xhigh'), '基名模型 + max 思考映射到 --effort xhigh')
  ok(!logs[0].args.includes('--add-dir'), '未传 systemPrompt/mcpEndpoint 时不挂载多余 --add-dir')
  ok(logs[1].args.includes('--resume') && logs[1].args.includes('conv-smoke-001'), '续聊透传 --resume <conversation_id>')

  const overrideKey = 'AGY_CLI_AUTO_COMPACT_OVERRIDE'
  const originalOverride = process.env[overrideKey]
  try {
    for (const [label, rule, inherited, expected] of [
      ['默认无变量', undefined, undefined, undefined],
      ['默认保留变量', undefined, '67%', '67%'],
      ['关闭保留变量', { mode: 'off' }, '67%', '67%'],
      ['开启覆盖变量', { mode: 'on', threshold: 80 }, '67%', '80%']
    ]) {
      if (inherited === undefined) delete process.env[overrideKey]
      else process.env[overrideKey] = inherited
      const trace = startTurn('ID_SAME', 'original', { autoCompact: rule })
      await trace.done
      const launchOverride = readLogs().at(-1)?.autoCompactOverride
      if (rule?.mode === 'on') await trace.session?.send('ID_SAME')
      ok(trace.ends.length === (rule?.mode === 'on' ? 2 : 1) && trace.ends.every(({ ok }) => ok)
        && launchOverride === expected && readLogs().at(-1)?.autoCompactOverride === expected
        && process.env[overrideKey] === inherited,
      label + '：仅设置每轮子进程环境')
      await trace.session?.close()
    }
  } finally {
    if (originalOverride === undefined) delete process.env[overrideKey]
    else process.env[overrideKey] = originalOverride
  }

  console.log('MCP + 原生系统规则（--add-dir overlay）注入与清理：')
  ok(backend.systemPromptMode === 'native' && backend.delegationTransport === 'mcp', 'agy 声明 systemPromptMode=native + delegationTransport=mcp')
  const mcpSession = await backend.start({
    prompt: 'mcp turn 1',
    workdir: tmpRoot,
    mode: 'yolo',
    systemPrompt: '你是运行在 AgentDeck 平台中的领队。',
    mcpEndpoint: { serverName: 'agentdeck', url: 'http://127.0.0.1:43210/mcp', token: 'tok_agy_secret' },
    events: { onEvent: () => {}, onTurnEnd: () => {} }
  })
  await mcpSession.send('mcp turn 2')
  await mcpSession.close()
  const allLogsAfterMcp = readLogs()
  const mcpLog1 = allLogsAfterMcp[allLogsAfterMcp.length - 2]
  const mcpLog2 = allLogsAfterMcp[allLogsAfterMcp.length - 1]
  const srv1 = mcpLog1?.mcpConfig?.mcpServers?.agentdeck
  const srv2 = mcpLog2?.mcpConfig?.mcpServers?.agentdeck
  ok(
    !!mcpLog1?.addDir
    && srv1?.serverUrl === 'http://127.0.0.1:43210/mcp'
    && srv1?.headers?.Authorization === 'Bearer tok_agy_secret'
    && srv1?.tools?.agentdeck_context?.eager === true
    && srv1?.tools?.agentdeck_dispatch_worker?.eager === true,
    '首轮通过 --add-dir 注入 .agents/mcp_config.json（serverUrl + Bearer + eager 工具）'
  )
  ok(
    typeof mcpLog1?.hostRule === 'string'
    && mcpLog1.hostRule.includes('trigger: always_on')
    && mcpLog1.hostRule.includes('AgentDeck 平台中的领队'),
    '首轮注入 .agents/rules/agentdeck-host.md（always_on 原生规则）'
  )
  ok(
    !!mcpLog2?.addDir
    && mcpLog2.addDir === mcpLog1.addDir
    && srv2?.serverUrl === 'http://127.0.0.1:43210/mcp'
    && typeof mcpLog2?.hostRule === 'string' && mcpLog2.hostRule.includes('trigger: always_on'),
    '续聊 --resume 回合复用同一稳定 overlay 路径（保护 Prompt Cache，MCP 配置 + always_on 规则完整）'
  )
  ok(!fs.existsSync(mcpLog1.addDir) && !fs.existsSync(mcpLog2.addDir), '会话 close() 后自动清理临时 overlay 目录，零残留')

  const scopedSession = await backend.start({
    prompt: 'scoped mcp tools',
    workdir: tmpRoot,
    mode: 'yolo',
    taskId: 'task_agy_scoped_1',
    mcpEndpoint: { serverName: 'agentdeck', url: 'http://127.0.0.1:43210/mcp', token: 'tok_scoped', toolNames: ['agentdeck_context'] },
    events: { onEvent: () => {}, onTurnEnd: () => {} }
  })
  await scopedSession.close()
  const scopedLog = readLogs().at(-1)
  const scopedTools = Object.keys(scopedLog?.mcpConfig?.mcpServers?.agentdeck?.tools ?? {})
  ok(scopedTools.length === 1 && scopedTools[0] === 'agentdeck_context' && !fs.existsSync(scopedLog.addDir), '按需只将本会话暴露的 MCP 工具设为 eager 并随 close() 清理')

  console.log('自带档位后缀模型冲突规避 + 错误与中止：')
  const conflictSession = await backend.start({
    prompt: 'check conflict',
    workdir: tmpRoot,
    mode: 'yolo',
    model: 'gemini-3.8-flash-low',
    thinking: 'high',
    events: { onEvent: () => {}, onTurnEnd: () => {} }
  })
  await conflictSession.close()
  const conflictLog = readLogs().at(-1)
  ok(conflictLog.args.includes('gemini-3.8-flash-low') && !conflictLog.args.includes('--effort'), '模型名已含 -low 时省略 --effort 避免冲突报错')

  let errMsg = ''
  try {
    await backend.start({
      prompt: 'TRIGGER_ERROR',
      workdir: tmpRoot,
      mode: 'yolo',
      events: { onEvent: () => {}, onTurnEnd: () => {} }
    })
  } catch (e) {
    errMsg = e instanceof Error ? e.message : String(e)
  }
  ok(errMsg.includes('invalid model selection'), `ERROR 终态原样抛出可读错误 (${errMsg.slice(0, 40)})`)

  // 启动后立刻取消挂死进程
  let launchHandle = null
  let hangStop
  const hangPromise = backend.start({
    prompt: 'HANG_FOREVER',
    workdir: tmpRoot,
    mode: 'yolo',
    events: {
      onLaunch: (h) => { launchHandle = h },
      onEvent: (e) => { if (e.kind === 'status') hangStop = launchHandle?.stop() },
      onTurnEnd: () => {}
    }
  }).then(() => ({ ok: true }), (e) => ({ ok: false, error: String(e) }))
  const hangRes = await Promise.race([
    hangPromise,
    new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 5000))
  ])
  ok(!hangRes.timeout && hangRes.ok === false, 'onLaunch.stop 能在回合完成前干净终止挂死子进程')
  await hangStop

  await checkVersionPolicy(backend)
  await checkProviderDirectory()
  await checkTurnIsolation()
  await checkSessionIds()
  ok(readLogs().every(({ args }) => !args.includes('--app-data-dir')), '启动参数沿用 provider 默认数据目录')

  // 缺 CLI 时优雅降级。findOnPath 自带兜底目录（%APPDATA%\npm、~/.local/bin、%LOCALAPPDATA%\agy\bin），
  // 既不看 PATH 也不受 AGENTDECK_AGY_DISABLE_FALLBACK 约束：按默认位置装了 agy 的开发机上，光清空 PATH
  // 模拟不出「未安装」，家目录类环境变量要一并指到空目录
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-agy-smoke-empty-'))
  const savedEnv = {}
  for (const key of ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME']) {
    savedEnv[key] = process.env[key]
    process.env[key] = emptyHome
  }
  try {
    process.env.PATH = ''
    process.env.AGENTDECK_AGY_DISABLE_FALLBACK = '1'
    const missingProbe = await backend.probe()
    const missingModels = await listAgyModels()
    ok(!missingProbe.ok && missingModels.models.length === 0, '未安装 agy 时 probe 返回 offline 且模型目录为空')
  } finally {
    for (const key of Object.keys(savedEnv)) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
    fs.rmSync(emptyHome, { recursive: true, force: true })
  }
} finally {
  process.env.PATH = origPath
  if (origFallback === undefined) delete process.env.AGENTDECK_AGY_DISABLE_FALLBACK
  else process.env.AGENTDECK_AGY_DISABLE_FALLBACK = origFallback
  if (origBrain === undefined) delete process.env.AGENTDECK_AGY_BRAIN_DIR
  else process.env.AGENTDECK_AGY_BRAIN_DIR = origBrain
  delete process.env.FAKE_AGY_LOG
  delete process.env.FAKE_AGY_AUDIT
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

if (failures) {
  console.error(`\n❌ AGY SMOKE FAILED (${failures})`)
  process.exit(1)
}
console.log('\n✅ AGY SMOKE PASSED')
