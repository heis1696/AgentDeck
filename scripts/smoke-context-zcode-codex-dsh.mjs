// 冒烟：ZCode / Codex / DSH 三后端的实时上下文窗口监测 + ZCode 原生压缩。
// 全程本地临时目录 + mock 协议/文件，绝不调真实付费模型；覆盖：
//   ZCode：parseZcodeContextUsage（两种结构 + cache/breakdown）、state.updated 实时推送、
//          timeline context_compaction、compaction.terminal、活会话 session.compact()、
//          离线 backend.compactSession()、provider 目录窗口解析（具体/通配）；
//   Codex：codex-session-reader 解析 turn_context/last_token_usage/model_context_window/
//          compacted，增量读取，codex.ts 轮询触发 onContextUsage（回合中也触发）；
//   DSH：parseDshSessionLines + readDshContextUsage 读真实 zstd 多帧夹具（request/context +
//          assistant/message + 80% 自动压缩阈值），系统 Node 兜底解压，dsh-acp 轮询上报。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const root = path.resolve(import.meta.dirname, '..')
const outDir = path.join(root, 'out')
fs.mkdirSync(outDir, { recursive: true })
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-context-smoke-'))

const failures = []
const assert = (cond, msg) => {
  if (cond) {
    console.log('  \u2713', msg)
    return
  }
  failures.push(msg)
  console.error('  \u2717 ASSERT FAIL:', msg)
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function bundleModule(entry, name) {
  const outfile = path.join(outDir, name)
  await build({
    entryPoints: [path.join(root, 'src/main/backends', entry)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron']
  })
  return import(pathToFileURL(outfile).href)
}

const zcodeConfig = await bundleModule('zcode-config.ts', 'smoke-context-zcode-config.cjs')
const zcode = await bundleModule('zcode.ts', 'smoke-context-zcode.cjs')
const codexReader = await bundleModule('codex-session-reader.ts', 'smoke-context-codex-reader.cjs')
const codex = await bundleModule('codex.ts', 'smoke-context-codex.cjs')
const dshReader = await bundleModule('dsh-session-reader.ts', 'smoke-context-dsh-reader.cjs')
const dshAcp = await bundleModule('dsh-acp.ts', 'smoke-context-dsh-acp.cjs')

// ═══════════════════════════════════════════════════════════════════════════
// 1. ZCode
// ═══════════════════════════════════════════════════════════════════════════
console.log('[1] ZCode：parseZcodeContextUsage 纯函数 + provider 目录窗口')

{
  const flat = zcode.parseZcodeContextUsage(
    {
      used: 45000,
      size: 1000000,
      cache: { inputTokens: 42000, cacheReadTokens: 36000, cacheWriteTokens: 500, latestHitRate: 0.857 },
      breakdown: [{ source: 'system_prompt', chars: 12000 }, { source: 'messages', chars: 30000 }, { source: '', chars: 5 }]
    },
    'bigmodel/GLM-5.3'
  )
  assert(flat && flat.usedTokens === 45000, '结构 a：used → usedTokens')
  assert(flat?.maxTokens === 1000000 && flat?.maxTokensSource === 'provider', '结构 a：size → maxTokens/provider 来源')
  assert(flat?.model === 'GLM-5.3', '结构 a：模型名归一（去 provider 前缀）')
  assert(flat?.inputTokens === 42000 && flat?.inputTokens <= flat?.usedTokens, '结构 a：总输入不超过 usedTokens')
  assert(flat?.cacheReadTokens === 36000 && flat?.cacheWriteTokens === 500, '结构 a：cache 读写 token 透传')
  assert(flat?.cacheHitRate === 0.857, '结构 a：cacheHitRate 取 latestHitRate')
  assert(flat?.breakdown?.length === 2 && flat?.breakdown[0].source === 'system_prompt' && flat?.breakdown[1].chars === 30000, '结构 a：breakdown 只保留非空分项')

  const nested = zcode.parseZcodeContextUsage({
    contextWindow: {
      usedTokens: 1234,
      maxTokens: 200000,
      autoCompactThresholdTokens: 160000,
      cache: { inputTokens: 99999, cacheReadTokens: 1000, cacheWriteTokens: 200 },
      breakdown: [{ source: 'messages', chars: 10 }]
    }
  })
  assert(nested?.usedTokens === 1234 && nested?.maxTokens === 200000 && nested?.maxTokensSource === 'provider', '结构 b：contextWindow 嵌套形解析')
  assert(nested?.autoCompactThresholdTokens === 160000, '结构 b：自动压缩阈值透传')
  assert(nested?.inputTokens === 1234, '结构 b：总输入被钳到 usedTokens 内')

  const wholePatch = zcode.parseZcodeContextUsage({ contextUsage: { used: 7, size: 100 } })
  assert(wholePatch?.usedTokens === 7 && wholePatch?.maxTokens === 100, '整条 patch.contextUsage 也能解析')

  assert(zcode.parseZcodeContextUsage(null) === null, '空值安全返回 null')
  assert(zcode.parseZcodeContextUsage({ foo: 1 }) === null, '无 usedTokens 返回 null')
}

{
  // 隔离的 ~/.zcode 与内置 provider 目录（revision 抬高，绝对压过本机运行时槽位）
  const zcodeRoot = path.join(tmp, 'zcode')
  const bundleDir = path.join(zcodeRoot, 'resources', 'glm')
  fs.mkdirSync(path.join(bundleDir, 'provider'), { recursive: true })
  const bundlePath = path.join(bundleDir, 'zcode.cjs')
  const builtin = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'fixtures', 'provider', 'zcode-builtin.json'), 'utf8'))
  builtin.revision = 99999
  fs.writeFileSync(path.join(bundleDir, 'provider', 'zcode-builtin.json'), JSON.stringify(builtin))
  assert(zcodeConfig.resolveZcodeModelContextWindow('GLM-5.3', bundlePath) === 1000000, '目录窗口：具体正则命中 GLM-5.3 = 1M')
  assert(zcodeConfig.resolveZcodeModelContextWindow('glm-4.5', bundlePath) === 131072, '目录窗口：具体正则命中 glm-4.5 = 131072')
  assert(zcodeConfig.resolveZcodeModelContextWindow('unknown-model-xyz', bundlePath) === 200000, '目录窗口：无具体命中回落到 .* 通配')
  assert(zcodeConfig.resolveZcodeModelContextWindow('', bundlePath) === undefined, '目录窗口：空模型名返回 undefined')

  // 临时 HOME：vendor 出 cli config / v2 注册表，避免污染本机真实 ZCode 登录态
  const prevHome = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME }
  const tmpHome = path.join(tmp, 'home')
  fs.mkdirSync(path.join(tmpHome, '.zcode', 'cli'), { recursive: true })
  fs.mkdirSync(path.join(tmpHome, '.zcode', 'v2'), { recursive: true })
  fs.writeFileSync(path.join(tmpHome, '.zcode', 'cli', 'config.json'), JSON.stringify({ model: { main: 'fake-provider/GLM-5.3' } }))
  fs.writeFileSync(path.join(tmpHome, '.zcode', 'v2', 'provider_config.json'), JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [{ providerId: 'fake-provider', enabled: true }] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] }
    }
  }))
  fs.writeFileSync(path.join(tmpHome, '.zcode', 'v2', 'config.json'), JSON.stringify({
    provider: { 'fake-provider': { models: { 'GLM-5.3': {} } } }
  }))
  process.env.USERPROFILE = tmpHome
  process.env.HOME = tmpHome

  const setModelLog = path.join(tmp, 'zcode-setmodel.log')
  const opLog = path.join(tmp, 'zcode-ops.log')
  fs.writeFileSync(bundlePath, `
const fs = require('node:fs')
const scenario = process.env.FAKE_ZCODE_CTX_SCENARIO || 'live'
let compactCount = 0
let sendCount = 0
let buf = ''
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const logOp = (name) => { try { fs.appendFileSync(process.env.FAKE_ZCODE_LOG, name + '\\n') } catch {} }
const ctxUpdate = (used, extra) => write({
  method: 'state.updated',
  params: {
    reason: 'usage_update',
    patch: {
      ...(extra || {}),
      contextUsage: {
        used,
        size: 1000000,
        cache: { inputTokens: Math.min(used, 42000), cacheReadTokens: 36000, cacheWriteTokens: 500, latestHitRate: 0.857 },
        breakdown: [{ source: 'system_prompt', chars: 12000 }, { source: 'messages', chars: 30000 }]
      }
    }
  }
})
const timelineCompact = () => write({ method: 'session/event', params: { type: 'timeline', payload: { timelineType: 'context_compaction' } } })
const terminal = () => write({
  method: 'session/event',
  params: { type: 'turn.completed', payload: { kind: 'turn.terminal', status: 'success', resultType: 'finish', durationMs: 10, tokenCount: 120, toolCallCount: 0 } }
})
function handle(m) {
  if (m.id === undefined) return
  switch (m.method) {
    case 'session/create':
      logOp('session/create')
      write({ id: m.id, result: { session: { sessionId: 'zcode-ctx-sess' } } })
      break
    case 'session/resume':
      logOp('session/resume')
      write({ id: m.id, result: { session: { sessionId: (m.params && m.params.sessionId) || 'zcode-ctx-sess' } } })
      break
    case 'session/setModel':
      logOp('session/setModel')
      try { fs.appendFileSync(process.env.FAKE_ZCODE_SETMODEL_LOG, JSON.stringify(m.params.model) + '\\n') } catch {}
      write({ id: m.id, result: {} })
      break
    case 'session/subscribe':
      logOp('session/subscribe')
      write({ id: m.id, result: {} })
      break
    case 'session/send':
      logOp('session/send')
      write({ id: m.id, result: {} })
      sendCount++
      if (sendCount === 1) {
        ctxUpdate(45000)
        timelineCompact()
        setTimeout(terminal, 30)
      } else {
        write({
          method: 'session/event',
          params: {
            type: 'turn.completed',
            payload: { response: 'fallback-reply', usage: { inputTokens: 1000, outputTokens: 50, totalTokens: 1050 } }
          }
        })
      }
      break
    case 'session/compact':
      logOp('session/compact')
      write({ id: m.id, result: {} })
      compactCount++
      if (scenario === 'offline') {
        ctxUpdate(8000, { contextUsage: undefined })
        write({ method: 'state.updated', params: { reason: 'session_compacted', patch: { contextUsage: { used: 8000, size: 1000000 } } } })
      } else if (compactCount === 1) {
        write({ method: 'state.updated', params: { reason: 'usage_update', patch: { contextUsage: { used: 12000, size: 1000000 } } } })
        write({ method: 'v4/telemetry/event', params: { kind: 'compaction.terminal', status: 'completed' } })
      } else {
        write({ method: 'v4/telemetry/event', params: { kind: 'compaction.terminal', status: 'failed', errorMessage: 'mock compact failed' } })
      }
      break
    case 'session/close':
      logOp('session/close')
      write({ id: m.id, result: {} })
      break
    default:
      write({ id: m.id, result: {} })
  }
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    handle(msg)
  }
})
`)

  process.env.FAKE_ZCODE_CTX_SCENARIO = 'live'
  process.env.FAKE_ZCODE_SETMODEL_LOG = setModelLog
  process.env.FAKE_ZCODE_LOG = opLog

  console.log('[2] ZCode：活会话 state.updated 实时推送 + session.compact()')
  const backend = zcode.createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: bundlePath }))
  assert(backend.supportsCompact === true, ' backend 声明 supportsCompact')
  assert(typeof backend.compactSession === 'function', ' backend 提供离线 compactSession')

  const contextEvents = []
  const endedTurns = []
  let pendingTurnEnd = null
  const waitTurnEnd = () => new Promise((resolve) => {
    if (endedTurns.length) resolve(endedTurns.shift())
    else pendingTurnEnd = resolve
  })
  const firstTurnDone = waitTurnEnd()
  const session = await backend.start({
    prompt: 'hello',
    workdir: tmp,
    mode: 'yolo',
    model: 'GLM-5.3',
    events: {
      onEvent: () => {},
      onContextUsage: (patch) => contextEvents.push(patch),
      onTurnEnd: (r) => {
        if (pendingTurnEnd) {
          const resolve = pendingTurnEnd
          pendingTurnEnd = null
          resolve(r)
        } else {
          endedTurns.push(r)
        }
      }
    }
  })
  const turnResult = await Promise.race([firstTurnDone, wait(8000).then(() => ({ ok: false, error: 'first turn timeout' }))])
  assert(session.sessionId === 'zcode-ctx-sess' && turnResult.ok === true, '活会话首回合正常收尾')
  const realtime = contextEvents.find((p) => p.usedTokens === 45000)
  assert(Boolean(realtime), 'state.updated 实时上下文快照已上报')
  assert(realtime?.maxTokens === 1000000 && realtime?.maxTokensSource === 'provider', '实时快照带 provider 窗口上限')
  assert(realtime?.cacheReadTokens === 36000 && realtime?.breakdown?.length === 2, '实时快照带 cache 与 breakdown')
  assert(realtime?.model === 'GLM-5.3', '实时快照带当前模型名')
  assert(contextEvents.some((p) => p.compactEvent === true), 'timeline context_compaction 触发 compactEvent')

  // 第二回合：CLI 不推实时 contextUsage（真机 3.19 行为）→ 回合终态按目录窗口兜底
  const secondTurnDone = waitTurnEnd()
  await session.send('第二回合')
  const secondTurn = await Promise.race([secondTurnDone, wait(8000).then(() => ({ ok: false, error: 'second turn timeout' }))])
  assert(secondTurn.ok === true, '第二回合正常收尾')
  const fallback = contextEvents.filter((p) => p.maxTokensSource === 'catalog').pop()
  assert(fallback?.usedTokens === 1050 && fallback?.maxTokens === 1000000, '无实时推送的回合用终态 usage + 目录窗口兜底（catalog）')
  assert(fallback?.model === 'GLM-5.3', '兜底快照带当前模型名')

  const firstCompact = await session.compact('压缩一下')
  assert(firstCompact.ok === true, '活会话 session.compact() 成功')
  assert(firstCompact.contextUsage?.usedTokens === 12000, 'session.compact() 回执带最新上下文（12000）')
  assert(contextEvents.some((p) => p.compactEvent === true), 'compaction.terminal 触发 compactEvent')

  const failedCompact = await session.compact()
  assert(failedCompact.ok === false && /mock compact failed/.test(failedCompact.error || ''), 'compaction.terminal 失败回执透出原因')
  await session.close()
  const liveOps = fs.readFileSync(opLog, 'utf8').trim().split('\n')
  assert(liveOps.includes('session/compact'), '活会话确实发出 session/compact')

  console.log('[3] ZCode：离线 backend.compactSession()（resume → setModel → subscribe → compact）')
  fs.writeFileSync(opLog, '')
  fs.writeFileSync(setModelLog, '')
  process.env.FAKE_ZCODE_CTX_SCENARIO = 'offline'
  const offlineContext = []
  const offline = await backend.compactSession({
    sessionId: 'zcode-offline-sess',
    workdir: tmp,
    model: 'GLM-5.3',
    instructions: '总结旧对话',
    onContextUsage: (patch) => offlineContext.push(patch)
  })
  assert(offline.ok === true, '离线 compactSession 成功')
  assert(offline.contextUsage?.usedTokens === 8000, '离线压缩回执带压缩后的上下文（8000）')
  assert(offlineContext.some((p) => p.compactEvent === true), 'state.updated(session_compacted) 透传 compactEvent')
  const offlineOps = fs.readFileSync(opLog, 'utf8').trim().split('\n')
  assert(
    offlineOps.indexOf('session/resume') >= 0
      && offlineOps.indexOf('session/resume') < offlineOps.indexOf('session/setModel')
      && offlineOps.indexOf('session/setModel') < offlineOps.indexOf('session/subscribe')
      && offlineOps.indexOf('session/subscribe') < offlineOps.indexOf('session/compact'),
    '离线压缩按 resume → setModel → subscribe → compact 顺序执行'
  )
  assert(fs.readFileSync(setModelLog, 'utf8').includes('GLM-5.3'), '离线压缩恢复后设置了模型')

  process.env.USERPROFILE = prevHome.USERPROFILE
  process.env.HOME = prevHome.HOME
  if (prevHome.USERPROFILE === undefined) delete process.env.USERPROFILE
  if (prevHome.HOME === undefined) delete process.env.HOME
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. Codex
// ═══════════════════════════════════════════════════════════════════════════
console.log('[4] Codex：落盘解析 + 增量读取 + 轮询上报')

{
  const codexHome = path.join(tmp, 'codex-home')
  process.env.CODEX_HOME = codexHome

  const lines = [
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6.1-terra' } }),
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 900,
            cached_input_tokens: 600,
            cache_write_input_tokens: 50,
            output_tokens: 100,
            total_tokens: 1000,
            reasoning_output_tokens: 20
          },
          model_context_window: 400000
        }
      }
    }),
    JSON.stringify({ type: 'compacted' })
  ]
  const parsed = codexReader.parseCodexSessionLines(lines)
  assert(parsed?.usedTokens === 1000 && parsed?.maxTokens === 400000 && parsed?.maxTokensSource === 'provider', 'last_token_usage → 最新单步上下文 + provider 窗口')
  assert(parsed?.inputTokens === 900 && parsed?.cacheReadTokens === 600 && parsed?.cacheWriteTokens === 50, 'Codex input_tokens 含缓存：不重复求和')
  assert(parsed?.outputTokens === 100 && parsed?.reasoningTokens === 20, '输出/推理 token 透传')
  assert(parsed?.model === 'gpt-6.1-terra', 'turn_context 模型名透传')
  assert(parsed?.compactions === 1, 'compacted 累计压缩次数')
  assert(codexReader.parseCodexSessionLines(['not json']) === null, '无有效记录返回 null')
  assert(codexReader.findCodexSessionFile('../../etc/passwd') === null, '会话 id 安全校验挡住路径穿越')

  // 手写会话文件：验证 find + 增量读取
  const readerSid = 'codex-reader-1'
  const readerDir = path.join(codexHome, 'sessions', '2026', '12', '14')
  fs.mkdirSync(readerDir, { recursive: true })
  const readerFile = path.join(readerDir, `rollout-2026-12-14T00-00-00-${readerSid}.jsonl`)
  fs.writeFileSync(readerFile, `${lines[0]}\n${lines[1]}\n`)
  assert(codexReader.findCodexSessionFile(readerSid) === readerFile, 'findCodexSessionFile 命中 sessions 深度 3 内的文件')
  const firstRead = codexReader.readCodexContextUsage(readerSid)
  assert(firstRead.patch?.usedTokens === 1000, 'readCodexContextUsage 首次读到 1000')
  const secondRead = codexReader.readCodexContextUsage(readerSid)
  assert(secondRead.patch?.usedTokens === 1000, 'size+mtime 未变时复用缓存')
  fs.appendFileSync(readerFile, `${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 4900, output_tokens: 100, total_tokens: 5000 }, model_context_window: 400000 } } })}\n`)
  const thirdRead = codexReader.readCodexContextUsage(readerSid)
  assert(thirdRead.patch?.usedTokens === 5000, '追加行后增量读取到 5000')
  assert(codexReader.readCodexContextUsage('no-such-session').patch === null, '文件缺失安全返回 { patch: null }')

  // fake codex CLI：thread.started → 写会话文件 → 延迟 append 新 token_count → turn.completed
  const cliDir = path.join(tmp, 'codex-bin')
  const pkgDir = path.join(cliDir, 'node_modules', 'fake-codex')
  fs.mkdirSync(pkgDir, { recursive: true })
  const fakeBin = path.join(pkgDir, 'bin.js')
  fs.writeFileSync(fakeBin, `
const fs = require('node:fs')
const path = require('node:path')
const sid = 'codex-ctx-smoke-1'
const home = process.env.CODEX_HOME
const dir = path.join(home, 'sessions', '2026', '12', '14')
fs.mkdirSync(dir, { recursive: true })
const file = path.join(dir, 'rollout-2026-12-14T00-00-00-' + sid + '.jsonl')
const line = (obj) => JSON.stringify(obj) + '\\n'
const usage1 = { input_tokens: 900, cached_input_tokens: 600, cache_write_input_tokens: 50, output_tokens: 100, total_tokens: 1000, reasoning_output_tokens: 20 }
const usage2 = { input_tokens: 1900, cached_input_tokens: 1200, output_tokens: 100, total_tokens: 2000 }
fs.writeFileSync(file,
  line({ type: 'turn_context', payload: { model: 'gpt-6.1-terra' } })
  + line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage1, model_context_window: 400000 } } })
  + line({ type: 'compacted' })
)
process.stdin.setEncoding('utf8')
process.stdin.on('data', () => {})
process.stdout.write(line({ type: 'thread.started', thread_id: sid }))
setTimeout(() => {
  fs.appendFileSync(file, line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage2, model_context_window: 400000 } } }))
  // 同一回合连续两条 agent_message（中间没有工具事件）：第二条的 text 必须前置空行边界，
  // 回合终态转正末尾气泡时前一条正文不被糊掉
  process.stdout.write(line({ type: 'item.completed', item: { type: 'agent_message', text: 'codex-part-1' } }))
  process.stdout.write(line({ type: 'item.completed', item: { type: 'agent_message', text: 'codex-part-2' } }))
  process.stdout.write(line({ type: 'turn.completed', usage: { input_tokens: 1900, output_tokens: 100 } }))
  setTimeout(() => process.exit(0), 50)
}, 900)
`)
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(cliDir, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "%dp0%\\node_modules\\fake-codex\\bin.js" %*\r\n`)
  } else {
    const shim = path.join(cliDir, 'codex')
    fs.writeFileSync(shim, `#!/usr/bin/env node\nrequire(${JSON.stringify(fakeBin)})\n`)
    fs.chmodSync(shim, 0o755)
  }
  const prevPath = process.env.PATH
  process.env.PATH = `${cliDir}${path.delimiter}${prevPath}`
  process.env.AGENTDECK_CODEX_CTX_POLL_MS = '120'

  const codexBackend = codex.createCodexBackend()
  const timeline = []
  const emitted = []
  let ctxCount = 0
  let turnEnd = null
  const codexSession = await codexBackend.start({
    prompt: 'hi',
    workdir: tmp,
    mode: 'yolo',
    events: {
      onEvent: (e) => { emitted.push(e) },
      onContextUsage: (patch) => {
        ctxCount++
        timeline.push({ kind: 'ctx', used: patch.usedTokens })
      },
      onTurnEnd: (r) => {
        turnEnd = r
        timeline.push({ kind: 'end' })
      }
    }
  })
  await wait(200)
  assert(codexSession.sessionId === 'codex-ctx-smoke-1', 'fake codex 会话 id 已识别')
  assert(turnEnd?.ok === true, 'fake codex 回合正常收尾')
  const codexTexts = emitted.filter((e) => e.kind === 'text').map((e) => e.text)
  assert(JSON.stringify(codexTexts) === JSON.stringify(['codex-part-1', '\n\ncodex-part-2']), `连续第二条 agent_message 的 text 前置一个空行边界（got ${JSON.stringify(codexTexts)}）`)
  const codexFinals = emitted.filter((e) => e.kind === 'final')
  assert(codexFinals.length === 1 && codexFinals[0].text === 'codex-part-2', 'final 只在回合终态发一次且仍为最后一条消息')
  assert(turnEnd.response === 'codex-part-2', 'response 语义不变：最后一条 agent_message')
  assert(turnEnd.delegationText === 'codex-part-1\ncodex-part-2', 'messageTexts 派单解析不受影响：全部消息按原顺序换行拼接')
  assert(ctxCount >= 2, `轮询 + 终态补采共上报 ≥2 次上下文（实际 ${ctxCount}）`)
  const firstCtxAt = timeline.findIndex((e) => e.kind === 'ctx' && e.used === 1000)
  const endAt = timeline.findIndex((e) => e.kind === 'end')
  assert(firstCtxAt >= 0 && firstCtxAt < endAt, '回合进行中（终态前）已通过轮询上报首快照')
  const lastCtxAt = timeline.map((e) => e.kind).lastIndexOf('ctx')
  assert(
    timeline[lastCtxAt]?.used === 2000 && lastCtxAt < endAt,
    '回合终态前补采到最新单步 2000（随后才 onTurnEnd）'
  )

  process.env.PATH = prevPath
  delete process.env.AGENTDECK_CODEX_CTX_POLL_MS
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. DSH
// ═══════════════════════════════════════════════════════════════════════════
console.log('[5] DSH：zstd 多帧夹具解析（request/context + assistant/message + 80% 阈值）')

const dshRoot = path.join(tmp, 'dsh-sessions')
let acpRoot = path.join(tmp, 'dsh-acp-sessions')
{
  if (typeof zstdCompressSync !== 'function') {
    assert(false, '当前 Node 缺少 zstdCompressSync（需 Node 22.15+）')
  }
  const sid = 'dsh-ctx-session-1'
  const projectDir = path.join(dshRoot, '--D--proj', sid)
  fs.mkdirSync(projectDir, { recursive: true })
  const records = [
    { type: 'request/context', data: { model: 'deepseek-v4-pro', contextWindow: 500000 } },
    { type: 'assistant/message', data: { usage: { inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 500, reasoningTokens: 120 } } },
    { type: 'compaction/start', data: {} },
    { type: 'assistant/message', data: { usage: { inputTokens: 2000, cacheReadTokens: 5000, outputTokens: 700, reasoningTokens: 80 } } }
  ]
  const text = `${records.map((r) => JSON.stringify(r)).join('\n')}\n`
  // 在行中间切开，构造"一帧 = 半行"的多帧 zstd 夹具
  const cut = Math.floor(text.length * 0.55)
  const frame1 = zstdCompressSync(Buffer.from(text.slice(0, cut), 'utf8'))
  const frame2 = zstdCompressSync(Buffer.from(text.slice(cut), 'utf8'))
  const file = path.join(projectDir, 'session.jsonl.zstd')
  fs.writeFileSync(file, Buffer.concat([frame1, frame2]))

  const parsed = dshReader.parseDshSessionLines(text)
  assert(parsed?.usedTokens === 7700, 'input(不含 cache) + cacheRead + output = 7700')
  assert(parsed?.inputTokens === 7000 && parsed?.cacheReadTokens === 5000 && parsed?.outputTokens === 700, '总输入=input+cacheRead，读写/输出透传')
  assert(parsed?.reasoningTokens === 80, '推理 token 取最新单步')
  assert(parsed?.maxTokens === 500000 && parsed?.maxTokensSource === 'provider', 'request/context 窗口 = provider 直报')
  assert(parsed?.autoCompactThresholdTokens === 400000, '自动压缩阈值 = 窗口 × 0.8')
  assert(parsed?.model === 'deepseek-v4-pro', '模型名取 request/context')
  assert(parsed?.compactions === 1, 'compact 记录累计压缩次数')

  const native = dshReader.readDshContextUsage(sid, { sessionsRoot: dshRoot })
  assert(native.patch?.usedTokens === 7700 && native.patch?.autoCompactThresholdTokens === 400000, '原生 zstd 多帧解压并解析')
  const svc = dshReader.readDshContextUsage(sid, { sessionsRoot: dshRoot, nodePath: process.execPath, forceSystemNode: true })
  assert(svc.patch?.usedTokens === 7700, '系统 Node 只读解压兜底路径结果一致')
  const asyncSvc = await dshReader.readDshContextUsageAsync(sid, { sessionsRoot: dshRoot, nodePath: process.execPath, forceSystemNode: true })
  assert(asyncSvc.patch?.usedTokens === 7700, '异步系统 Node 非阻塞解压兜底路径结果一致')
  assert(dshReader.readDshContextUsage('no-such-session', { sessionsRoot: dshRoot }).patch === null, '会话缺失安全返回 { patch: null }')
  assert(dshReader.readDshContextUsage('../evil', { sessionsRoot: dshRoot }).patch === null, '非法会话 id 安全返回 { patch: null }')

  // 直落布局 <root>/<sid>/session.jsonl.zstd
  const directSid = 'dsh-direct-1'
  const directDir = path.join(dshRoot, directSid)
  fs.mkdirSync(directDir, { recursive: true })
  fs.writeFileSync(path.join(directDir, 'session.jsonl.zstd'), zstdCompressSync(Buffer.from(text, 'utf8')))
  assert(dshReader.findDshSessionFile(directSid, dshRoot) === path.join(directDir, 'session.jsonl.zstd'), '兼容 <root>/<id>/session.jsonl.zstd 直落布局')
}

console.log('[6] DSH ACP：回合期间轮询上报 + 回合结束补采')
{
  const fakeAcp = path.join(tmp, 'fake-acp.cjs')
  fs.writeFileSync(fakeAcp, `
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
let buf = ''
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const update = (sid, text) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
const writeFixture = (sid) => {
  const root = process.env.AGENTDECK_DSH_SESSIONS_ROOT
  const dir = path.join(root, 'acp-project', sid)
  fs.mkdirSync(dir, { recursive: true })
  const text = [JSON.stringify({ type: 'request/context', data: { model: 'deepseek-v4-pro', contextWindow: 500000 } }), JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 1200, cacheReadTokens: 800, outputTokens: 300, reasoningTokens: 40 } } })].join('\\n') + '\\n'
  fs.writeFileSync(path.join(dir, 'session.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(text, 'utf8')))
  return 1200 + 800 + 300
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    let m
    try { m = JSON.parse(line) } catch { continue }
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-acp' }, agentCapabilities: {} } })
    else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'acp-ctx-1' } })
    else if (m.method === 'session/prompt') {
      setTimeout(() => writeFixture('acp-ctx-1'), 120)
      setTimeout(() => {
        update('acp-ctx-1', 'acp-ctx-ok')
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
      }, 600)
    }
    else if (m.method === 'session/cancel') send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'cancelled' } })
    else if (typeof m.id === 'number') send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`)
  process.env.AGENTDECK_DSH_SESSIONS_ROOT = acpRoot
  process.env.AGENTDECK_DSH_CTX_POLL_MS = '100'
  const ctx = []
  let turnEnd = null
  const session = await dshAcp.startDshAcpSession({
    prompt: 'hi',
    workdir: tmp,
    mode: 'yolo',
    acp: { node: process.execPath, bin: fakeAcp, repoRoot: path.join(tmp, 'dsh-repo') },
    credentials: null,
    events: {
      onEvent: () => {},
      onContextUsage: (patch) => ctx.push(patch),
      onTurnEnd: (r) => { turnEnd = r }
    }
  })
  await wait(150)
  assert(session.sessionId === 'acp-ctx-1', 'fake ACP 会话建立')
  assert(turnEnd?.ok === true, 'ACP 回合正常收尾')
  assert(ctx.some((p) => p.usedTokens === 2300), 'ACP 回合期间轮询上报 dsh 落盘上下文（2300）')
  assert(ctx.some((p) => p.maxTokens === 500000 && p.autoCompactThresholdTokens === 400000), 'ACP 上报带窗口与 80% 阈值')
  await session.close()
  delete process.env.AGENTDECK_DSH_CTX_POLL_MS
}

console.log('')
if (failures.length) {
  console.error(`\u274c SMOKE FAILED（${failures.length} 条断言失败）`)
  for (const msg of failures) console.error(' -', msg)
  process.exit(1)
}
console.log('\u2705 SMOKE PASSED')
process.exit(0)
