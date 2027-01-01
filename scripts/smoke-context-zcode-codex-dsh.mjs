// 冒烟：ZCode / Codex / DSH 三后端的实时上下文窗口监测 + ZCode 原生压缩。
// 全程本地临时目录 + mock 协议/文件，绝不调真实付费模型；覆盖：
//   ZCode：parseZcodeContextUsage（两种结构 + cache/breakdown）、state.updated 实时推送、
//          timeline context_compaction、compaction.terminal、活会话 session.compact()、
//          离线 backend.compactSession()、provider 目录窗口解析（具体/通配）；
//   Codex：codex-session-reader 解析 turn_context/last_token_usage/model_context_window/
//          compacted，增量读取，codex.ts 轮询触发 onContextUsage（回合中也触发）；
//   DSH：parseDshSessionLines/parseDshSessionSnapshot 读真实 zstd 多帧夹具（request/context +
//          assistant/message，legacy 80% 与 0.4.x profileMode 阈值公式，compaction start/end
//          精确配对计数），系统 Node 兜底解压，dsh-acp 轮询上报；profile 模式 usage_update 后
//          仍从磁盘捕获压缩生命周期（进行中/完成/失败）并附带 0.4.x 阈值。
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
const zcodeUsage = await bundleModule('zcode/usage.ts', 'smoke-context-zcode-usage.cjs')
const codexReader = await bundleModule('codex-session-reader.ts', 'smoke-context-codex-reader.cjs')
const codex = await bundleModule('codex.ts', 'smoke-context-codex.cjs')
const dshReader = await bundleModule('dsh-session-reader.ts', 'smoke-context-dsh-reader.cjs')
const dshAcp = await bundleModule('dsh-acp.ts', 'smoke-context-dsh-acp.cjs')
const { mergeContextUsage } = await bundleModule('../../shared/context-usage.ts', 'smoke-context-shared.cjs')

// ═══════════════════════════════════════════════════════════════════════════
// 1. ZCode
// ═══════════════════════════════════════════════════════════════════════════
console.log('[1] ZCode：parseZcodeContextUsage 纯函数 + provider 目录窗口')

// ZCode 4.2.0 捕获的用量与帧结构，分项用六条脱敏样例。
const zcodeSingleUsage = { inputTokens: 18732, cacheReadTokens: 15936, cacheWriteTokens: 0, outputTokens: 38, totalTokens: 18770 }
const zcodeTurnUsage = { modelRequestCount: 14, inputTokens: 1036557, cacheReadTokens: 1022784, outputTokens: 9422, totalTokens: 1045979 }
const zcodeModelComplete = {
  querySource: 'main_turn',
  stopReason: 'end_turn',
  contextWindow: 1000000,
  usage: zcodeSingleUsage,
  cacheHit: { inputTokens: 18732, cacheReadTokens: 15936, cacheWriteTokens: 0, latestHitRate: 15936 / 18732 },
  contextUsageBreakdown: ['system_prompt', 'messages', 'tools', 'skills', 'tool_results', 'attachments']
    .map((source, i) => ({ source, chars: 100 + i }))
}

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
  const parse = zcodeUsage.parseZcodeModelCompleteContextUsage
  const parsed = parse({ ...zcodeModelComplete, modelId: 'provider/GLM-5.3-Flash' }, 'fallback/GLM-5.3')
  assert(parsed?.usedTokens === 18770 && parsed?.inputTokens === 18732 && parsed?.outputTokens === 38, 'model_complete：inputTokens 已含缓存，单步占用 18770')
  assert(parsed?.cacheReadTokens === 15936 && parsed?.cacheWriteTokens === 0 && Math.abs(parsed?.cacheHitRate - 0.8507) < 0.0001, 'model_complete：缓存读写与 latestHitRate')
  assert(parsed?.model === 'GLM-5.3-Flash' && parsed?.maxTokens === 1000000 && parsed?.maxTokensSource === 'provider' && parsed?.breakdown?.length === 6, 'model_complete：直报模型、1M 窗口和六个分项')
  assert(parse({ ...zcodeModelComplete, querySource: 'side_chat' }) === null, 'model_complete：忽略 side_chat')
  assert(parse({ ...zcodeModelComplete, querySource: undefined, stopReason: 'tool_internal' }) === null, 'model_complete：缺少 querySource 时忽略 tool_internal')
  assert(parse({ ...zcodeModelComplete, type: 'model_request_started' }) === null && parse({ ...zcodeModelComplete, type: 'model_request_completed' }) === null, 'model_complete：忽略网络过程帧')

  const cacheOnly = parse({
    usage: { totalTokens: 123, cacheReadTokens: 0, reasoningTokens: 0 },
    cacheHit: { inputTokens: 999, cacheReadTokens: 80, cacheWriteTokens: 20, latestHitRate: 1.1 },
    contextWindow: 100.5
  }, 'provider/GLM-5.3')
  assert(cacheOnly?.usedTokens === 123 && cacheOnly?.inputTokens === 123 && cacheOnly?.model === 'GLM-5.3', 'model_complete：totalTokens 兜底，cacheHit 补充的输入限制在占用内')
  assert(cacheOnly?.cacheReadTokens === 0 && cacheOnly?.cacheWriteTokens === 20 && cacheOnly?.reasoningTokens === undefined && cacheOnly?.cacheHitRate === undefined && cacheOnly?.maxTokens === undefined, 'model_complete：保留 usage 字段，只接收正窗口整数、有效命中率和非零推理 token')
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
  assert(zcodeConfig.resolveZcodeModelContextWindow('GLM-5.3-Flash', bundlePath) === 1000000, 'rev 28 目录窗口：GLM-5.3-Flash = 1M')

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

  const rev53Dir = path.join(tmp, 'zcode-rev53')
  fs.mkdirSync(path.join(rev53Dir, 'provider'), { recursive: true })
  const rev53Bundle = path.join(rev53Dir, 'zcode.cjs')
  const modelRules = [
    ['.*', 200000], ['.*glm-5\\.3.*', 1000000], ['.*glm-5\\.3', 500000], ['.*glm-5\\.4.*', 500000], ['.*glm-4\\.5', 131072]
  ].map(([modelMatch, contextWindow]) => ({ modelMatch, config: { properties: { contextWindow } } }))
  fs.writeFileSync(path.join(rev53Dir, 'provider', 'zcode-builtin.json'), JSON.stringify({ revision: 53, config: { modelConfigRules: { modelRules } } }))
  for (const [model, expected] of [['GLM-5.3-Flash', 1000000], ['GLM-5.3', 500000], ['GLM-5.4', 500000], ['glm-4.5', 131072], ['unknown-model-xyz', 200000]]) {
    assert(zcodeConfig.resolveZcodeModelContextWindow(model, rev53Bundle) === expected, `rev 53 目录窗口：${model} = ${expected}`)
  }

  const setModelLog = path.join(tmp, 'zcode-setmodel.log')
  const opLog = path.join(tmp, 'zcode-ops.log')
  fs.writeFileSync(bundlePath, `
const fs = require('node:fs')
const scenario = process.env.FAKE_ZCODE_CTX_SCENARIO || 'live'
let compactCount = 0
let sendCount = 0
let buf = ''
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const modelComplete = ${JSON.stringify(zcodeModelComplete)}
const multiStep = ${JSON.stringify(zcodeTurnUsage)}
const sessionEvent = (type, payload) => write({ method: 'session/event', params: { type, payload, turnId: 'captured-' + sendCount } })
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
      if (scenario === 'captured') {
        if (sendCount === 1) {
          const modelRequest = { querySource: 'main_turn', modelRequestSessionType: 'main', modelId: 'fake-provider/GLM-5.3-Flash' }
          sessionEvent('session.updated', { ...modelRequest, type: 'model_request_started' })
          sessionEvent('session.updated', { ...modelRequest, type: 'model_request_completed', usage: modelComplete.usage })
          sessionEvent('session.updated', { ...modelRequest, type: 'model_request_completed', modelRequestSessionType: 'subagent', modelId: 'fake-provider/subagent' })
          sessionEvent('session.updated', { ...modelComplete, querySource: 'side_chat', modelId: 'fake-provider/side-model' })
          sessionEvent('session.updated', { ...modelComplete, querySource: undefined, stopReason: 'tool_internal' })
          sessionEvent('session.updated', modelComplete)
        }
        sessionEvent('turn.completed', { response: 'captured-reply', usage: multiStep })
        break
      }
      if (sendCount === 1) {
        ctxUpdate(45000)
        timelineCompact()
        setTimeout(terminal, 30)
      } else if (sendCount === 2) {
        write({
          method: 'session/event',
          params: {
            type: 'turn.completed',
            payload: { response: 'fallback-reply', usage: { inputTokens: 1000, outputTokens: 50, totalTokens: 1050 } }
          }
        })
      } else {
        sessionEvent('turn.completed', { response: 'single-step-reply', usage: { ...modelComplete.usage, modelRequestCount: 1 } })
      }
      break
    case 'session/compact':
      logOp('session/compact')
      compactCount++
      if (scenario === 'offline') {
        write({ id: m.id, result: {} })
        ctxUpdate(8000, { contextUsage: undefined })
        write({ method: 'state.updated', params: { reason: 'session_compacted', patch: { contextUsage: { used: 8000, size: 1000000 } } } })
      } else if (scenario === 'offline-failed') {
        write({ id: m.id, result: {} })
        write({ method: 'state.updated', params: { reason: 'session_compact_failed', errorMessage: 'offline compact exploded', patch: {} } })
      } else if (scenario === 'offline-cancelled') {
        write({ id: m.id, result: {} })
        write({ method: 'state.updated', params: { reason: 'session_compact_cancelled', patch: { error: 'user cancelled offline' } } })
      } else if (scenario === 'offline-terminal-tokens') {
        write({ id: m.id, result: {} })
        write({ method: 'v4/telemetry/event', params: { kind: 'compaction.terminal', status: 'completed', trigger: 'auto', truePostCompactTokenCount: 45678 } })
      } else if (scenario === 'offline-already-running') {
        write({ id: m.id, result: { compact: { state: 'already_running' } } })
      } else if (compactCount === 1) {
        write({ id: m.id, result: {} })
        write({ method: 'state.updated', params: { reason: 'usage_update', patch: { contextUsage: { used: 12000, size: 1000000 } } } })
        write({ method: 'v4/telemetry/event', params: { kind: 'compaction.terminal', status: 'completed' } })
      } else if (compactCount === 2) {
        write({ id: m.id, result: {} })
        write({ method: 'v4/telemetry/event', params: { kind: 'compaction.terminal', status: 'failed', errorMessage: 'mock compact failed' } })
      } else if (compactCount === 3) {
        write({ id: m.id, result: {} })
        // 进行中信号有两种形态（patch.activeTurnKind 与 reason=compact_started）：同一压缩去重只发一次状态行
        write({ method: 'state.updated', params: { reason: 'usage_update', patch: { activeTurnKind: 'compact' } } })
        write({ method: 'state.updated', params: { reason: 'compact_started', patch: {} } })
        write({ method: 'v4/telemetry/event', params: { kind: 'compaction.terminal', status: 'completed', trigger: 'manual', truePostCompactTokenCount: 34567 } })
      } else if (compactCount === 4) {
        write({ id: m.id, result: {} })
        write({ method: 'state.updated', params: { reason: 'session_compact_failed', errorMessage: 'mock compact rejected', patch: {} } })
      } else if (compactCount === 5) {
        write({ id: m.id, result: {} })
        write({ method: 'state.updated', params: { reason: 'session_compact_cancelled', patch: {} } })
      } else {
        // 重复触发：服务端立即回报已在压缩中（不带任何终态事件）
        write({ id: m.id, result: { compact: { state: 'already_running' } } })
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
  const statusTexts = []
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
      onEvent: (e) => { if (e.kind === 'status') statusTexts.push(e.text) },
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

  const singleStepDone = waitTurnEnd()
  await session.send('单步缓存 usage')
  const singleStep = await Promise.race([singleStepDone, wait(8000).then(() => ({ ok: false }))])
  const cachedFallback = contextEvents.filter((p) => p.maxTokensSource === 'catalog').pop()
  assert(singleStep.ok === true && cachedFallback?.usedTokens === 18770 && cachedFallback?.inputTokens === 18732 && cachedFallback?.cacheReadTokens === 15936, '单步 turn.completed 兜底：输入已含缓存，只计 18770')

  const firstCompact = await session.compact('压缩一下')
  assert(firstCompact.ok === true, '活会话 session.compact() 成功')
  assert(!contextEvents.some(p => p.usedTokens === 12000), '手动压缩等待期间忽略无法归属到压缩后状态的普通 usage_update')
  assert(firstCompact.contextUsage?.usedTokens === undefined, '压缩终态没有新用量时不得把之前的 12000 作为压缩后用量')
  assert(contextEvents.some((p) => p.compactEvent === true), 'compaction.terminal 触发 compactEvent')

  const failedCompact = await session.compact()
  assert(failedCompact.ok === false && /mock compact failed/.test(failedCompact.error || ''), 'compaction.terminal 失败回执透出原因')

  // 压缩进行中信号（activeTurnKind / compact_started）去重状态行 + 终态透传压缩后 token
  const runningCount = () => statusTexts.filter((t) => t === '✦ ZCode 正在压缩会话上下文…').length
  const tokenCompactStart = Date.now()
  const tokenCompact = await session.compact('带 token 的压缩')
  assert(tokenCompact.ok === true, 'activeTurnKind=compact + compact_started 的压缩成功')
  assert(tokenCompact.contextUsage?.usedTokens === 34567, 'compaction.terminal 的 truePostCompactTokenCount 随 compactEvent 上报并进入回执')
  assert(runningCount() === 1, '压缩进行中状态行去重：两个进行中信号只发一次')
  assert(statusTexts.includes('✦ ZCode 上下文压缩完成（手动）：压缩后 34567 tokens'), 'compaction.terminal 成功按 trigger 发清晰状态行')
  assert(Date.now() - tokenCompactStart < 20000, '压缩终态立即唤醒（不等 120s 超时）')

  // state.updated 失败/取消：立即收场，不再干等 120s 超时
  const failStart = Date.now()
  const stateFailed = await session.compact()
  assert(stateFailed.ok === false && /mock compact rejected/.test(stateFailed.error || ''), 'state.updated session_compact_failed 立即失败并透出 params.errorMessage')
  assert(statusTexts.includes('⚠ ZCode 上下文压缩失败：mock compact rejected'), '压缩失败状态行带原因')
  assert(Date.now() - failStart < 20000, 'session_compact_failed 立即唤醒（不等 120s 超时）')

  const cancelStart = Date.now()
  const stateCancelled = await session.compact()
  assert(stateCancelled.ok === false && /已取消/.test(stateCancelled.error || ''), 'state.updated session_compact_cancelled 立即返回取消')
  assert(statusTexts.includes('⚠ ZCode 上下文压缩已取消'), '压缩取消状态行（无原因时用默认文案）')
  assert(Date.now() - cancelStart < 20000, 'session_compact_cancelled 立即唤醒（不等 120s 超时）')

  // 重复触发：session/compact 回执 already_running 立即返回
  const busyStart = Date.now()
  const busyCompact = await session.compact()
  assert(busyCompact.ok === false && busyCompact.error === 'ZCode 会话正在压缩上下文，请稍候', 'session/compact already_running 立即返回')
  assert(runningCount() === 1, 'already_running 不触发进行中状态行')
  assert(Date.now() - busyStart < 20000, 'already_running 立即唤醒（不等 120s 超时）')
  await session.close()
  const liveOps = fs.readFileSync(opLog, 'utf8').trim().split('\n')
  assert(liveOps.includes('session/compact'), '活会话确实发出 session/compact')

  console.log('[2.5] ZCode：捕获的 session.updated 主通道与多步终态')
  process.env.FAKE_ZCODE_CTX_SCENARIO = 'captured'
  fs.writeFileSync(setModelLog, '')
  const capturedEvents = []
  const capturedDone = waitTurnEnd()
  const capturedSession = await backend.start({
    prompt: 'captured main turn', workdir: tmp, mode: 'yolo',
    events: {
      onEvent: () => {},
      onContextUsage: (patch) => capturedEvents.push(patch),
      onTurnEnd: (result) => {
        capturedEvents.push({ turnEnd: true })
        pendingTurnEnd?.(result)
        pendingTurnEnd = null
      }
    }
  })
  const capturedResult = await Promise.race([capturedDone, wait(8000).then(() => ({ ok: false }))])
  const [captured, endMark] = capturedEvents
  assert(capturedResult.ok === true && endMark?.turnEnd === true && capturedEvents.length === 2, '只上报一条 model_complete 快照，先于回合终态上报')
  assert(captured?.usedTokens === 18770 && captured?.inputTokens === 18732 && captured?.cacheReadTokens === 15936 && captured?.outputTokens === 38, '活会话单步 token 快照与捕获数据一致')
  assert(captured?.breakdown?.length === 6 && captured?.maxTokens === 1000000 && captured?.maxTokensSource === 'provider' && Math.abs(captured?.cacheHitRate - 0.8507) < 0.0001, '活会话带六项分解、provider 窗口和缓存命中率')
  assert(captured?.model === 'GLM-5.3-Flash' && fs.readFileSync(setModelLog, 'utf8') === '', '默认模型从主回合 model_request_completed 取名，忽略旁路模型')
  const multiStepDone = waitTurnEnd()
  await capturedSession.send('只发送多步累计终态')
  const multiStepResult = await Promise.race([multiStepDone, wait(8000).then(() => ({ ok: false }))])
  assert(multiStepResult.ok === true && capturedEvents.length === 3 && capturedEvents.at(-1)?.turnEnd === true, '14 步累计终态在没有实时帧时也不发占用补丁')
  await capturedSession.close()

  const exclusivePatches = []
  const fallbackState = zcodeUsage.createZcodeContextState({ bundle: bundlePath, getChannel: () => ({ onContextUsage: (p) => exclusivePatches.push(p) }) })
  fallbackState.maybeEmitUsageFallback({ inputTokens: 10, cacheReadTokens: 7, cacheWriteTokens: 3, outputTokens: 2, totalTokens: 22 })
  assert(exclusivePatches[0]?.usedTokens === 22 && exclusivePatches[0]?.inputTokens === 20, '终态总数证明缓存单列时追加读写 token')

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

  console.log('[3.5] ZCode：离线压缩失败/取消/already_running 立即收场 + 终态 token 透传')
  const runOfflineCompact = async (scenarioName) => {
    fs.writeFileSync(opLog, '')
    process.env.FAKE_ZCODE_CTX_SCENARIO = scenarioName
    const patches = []
    const started = Date.now()
    const result = await backend.compactSession({
      sessionId: 'zcode-offline-sess',
      workdir: tmp,
      model: 'GLM-5.3',
      onContextUsage: (patch) => patches.push(patch)
    })
    return { result, patches, elapsed: Date.now() - started }
  }
  {
    const { result, patches, elapsed } = await runOfflineCompact('offline-terminal-tokens')
    assert(result.ok === true && result.contextUsage?.usedTokens === 45678, '离线压缩 compaction.terminal 透传压缩后 token（45678）')
    assert(patches.some((p) => p.compactEvent === true && p.usedTokens === 45678), '离线压缩后 token 随 compactEvent 上报')
    assert(elapsed < 20000, '离线压缩终态立即收场（不等 120s 超时）')
  }
  {
    const { result, elapsed } = await runOfflineCompact('offline-failed')
    assert(result.ok === false && /offline compact exploded/.test(result.error || ''), '离线压缩 state.updated session_compact_failed 立即失败透出 params.errorMessage')
    assert(elapsed < 20000, '离线压缩失败立即收场（不等 120s 超时）')
  }
  {
    const { result } = await runOfflineCompact('offline-cancelled')
    assert(result.ok === false && /已取消/.test(result.error || '') && /user cancelled offline/.test(result.error || ''), '离线压缩 session_compact_cancelled 透出 patch.error 原因')
  }
  {
    const { result, elapsed } = await runOfflineCompact('offline-already-running')
    assert(result.ok === false && result.error === 'ZCode 会话正在压缩上下文，请稍候', '离线压缩 session/compact already_running 立即返回')
    assert(elapsed < 20000, '离线压缩 already_running 立即收场（不等 120s 超时）')
  }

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
    })
  ]
  const parsed = codexReader.parseCodexSessionLines(lines)
  assert(parsed?.usedTokens === 1000 && parsed?.maxTokens === 400000 && parsed?.maxTokensSource === 'provider', 'last_token_usage → 最新单步上下文 + provider 窗口')
  assert(parsed?.inputTokens === 900 && parsed?.cacheReadTokens === 600 && parsed?.cacheWriteTokens === 50, 'Codex input_tokens 含缓存：不重复求和')
  assert(parsed?.outputTokens === 100 && parsed?.reasoningTokens === 20, '输出/推理 token 透传')
  assert(parsed?.model === 'gpt-6.1-terra', 'turn_context 模型名透传')
  const compacted = JSON.stringify({ type: 'compacted' })
  const afterMarker = codexReader.parseCodexSessionLines([...lines, compacted])
  assert(afterMarker?.compactions === 1 && afterMarker.usedTokens === undefined, '压缩标记清除压缩前快照')
  const estimated = JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 700 }, model_context_window: 400000
  } } })
  assert(codexReader.parseCodexSessionLines([...lines, compacted, estimated])?.usedTokens === undefined, '压缩估算不是单步模型用量')
  assert(codexReader.parseCodexSessionLines([...lines, compacted, lines[1]])?.usedTokens === undefined, '压缩后重放旧 token_count 仍待采样')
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

  // Codex 0.180.0 捕获的 token_usage_record 结构，使用样例 token 数。
  const usageRecord = (payload) => JSON.stringify({ type: 'token_usage_record', payload })
  const stepUsage = { input_tokens: 6200, output_tokens: 300, cached_input_tokens: 4100, total_tokens: 6500 }
  const turnUsage = { input_tokens: 620000, output_tokens: 30000, total_tokens: 650000 }
  const threadUsage = { input_tokens: 1620000, output_tokens: 80000, total_tokens: 1700000 }
  const cumulative = { turn_token_usage: turnUsage, thread_token_usage: threadUsage }
  const turnRecord = usageRecord({ turn_id: 'turn-1', model: 'gpt-6.1-terra', response_id: 'resp_1', usage: stepUsage, ...cumulative })
  fs.appendFileSync(readerFile, `${turnRecord}\n`)
  const turnRecordRead = codexReader.readCodexContextUsage(readerSid).patch
  assert(turnRecordRead?.usedTokens === 6500 && turnRecordRead?.cacheReadTokens === 4100 && turnRecordRead?.maxTokens === 400000, '0.180 payload.usage 写入最新单步，沿用同模型窗口')
  for (const payload of [cumulative, { info: cumulative }, { ...cumulative, usage: {} }]) {
    const cumulativeOnly = usageRecord(payload)
    fs.appendFileSync(readerFile, `${cumulativeOnly}\n`)
    assert(codexReader.readCodexContextUsage(readerSid).patch === turnRecordRead, '累计帧不替换读缓存中的单步测量')
    assert(codexReader.parseCodexSessionLines([cumulativeOnly]) === null, '仅有累计帧时不生成单步测量')
    assert(codexReader.parseCodexSessionLines([turnRecord, compacted, cumulativeOnly])?.usedTokens === undefined, '压缩后累计帧不能结束待采样')
  }
  const lastAndTurn = usageRecord({ info: { last_token_usage: { total_tokens: 500 }, ...cumulative } })
  assert(codexReader.parseCodexSessionLines([lastAndTurn])?.usedTokens === 500, '兼容 last_token_usage')
  const afterCompactRecord = usageRecord({ turn_id: 'turn-2', model: 'gpt-6.1-terra', response_id: 'resp_2', usage: stepUsage })
  assert(codexReader.parseCodexSessionLines([turnRecord, compacted, afterCompactRecord])?.usedTokens === 6500, '压缩后收到新单步测量可以恢复读数')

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
const resume = process.argv.includes('resume')
if (!resume) fs.writeFileSync(file,
  line({ type: 'turn_context', payload: { model: 'gpt-6.1-terra' } })
  + line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: usage1, model_context_window: 400000 } } })
)
process.stdin.setEncoding('utf8')
process.stdin.on('data', () => {})
process.stdout.write(line({ type: 'thread.started', thread_id: sid }))
if (resume) {
  fs.utimesSync(file, new Date(), new Date())
  fs.appendFileSync(file, line({ type: 'token_usage_record', payload: { turn_token_usage: usage2 } }))
  if (fs.existsSync(path.join(home, 'resume-with-sample'))) {
    fs.appendFileSync(file, line({ type: 'token_usage_record', payload: {
      turn_id: 'turn-3', model: 'gpt-6.1-terra', response_id: 'resp_3', usage: usage2
    } }))
  }
  process.stdout.write(line({ type: 'turn.completed' }))
  setTimeout(() => process.exit(0), 50)
  return
}
setTimeout(() => fs.appendFileSync(file, line({ type: 'compacted' })), 450)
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
        timeline.push({ kind: 'ctx', used: patch.usedTokens, compact: patch.compactEvent })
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
  assert(ctxCount === 3, `轮询 + 终态补采共上报 3 次上下文（实际 ${ctxCount}）`)
  const firstCtxAt = timeline.findIndex((e) => e.kind === 'ctx' && e.used === 1000)
  const endAt = timeline.findIndex((e) => e.kind === 'end')
  assert(firstCtxAt >= 0 && firstCtxAt < endAt, '回合进行中（终态前）已通过轮询上报首快照')
  const compactAt = timeline.findIndex((e) => e.kind === 'ctx' && e.compact && e.used === undefined)
  assert(compactAt > firstCtxAt && compactAt < endAt, '压缩标记只触发待采样事件')
  const lastCtxAt = timeline.map((e) => e.kind).lastIndexOf('ctx')
  assert(
    timeline[lastCtxAt]?.used === 2000 && lastCtxAt < endAt,
    '回合终态前补采到最新单步 2000（随后才 onTurnEnd）'
  )
  await codexSession.send('resume unchanged rollout')
  assert(ctxCount === 3, 'exec resume 不重放历史快照，mtime 变化及追加累计帧也不生成新测量')
  fs.writeFileSync(path.join(codexHome, 'resume-with-sample'), '')
  await codexSession.send('resume new measurement with matching token counts')
  assert(ctxCount === 4 && timeline.at(-2)?.used === 2000 && !timeline.at(-2)?.compact, 'exec resume 新单步仍上报，即使 token 数和历史相同')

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

  // DSH 0.4 捕获的 v4 文件名及 assistant/message 结构，使用样例 token 数。
  const v4Text = `${JSON.stringify({ type: 'assistant/message', data: { usage: { inputTokens: 1200, cacheReadTokens: 800, cacheWriteTokens: 200, outputTokens: 300, totalTokens: 2500 } } })}\n`
  const v4Payload = zstdCompressSync(Buffer.from(v4Text, 'utf8'))
  const v4File = path.join(projectDir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(v4File, v4Payload)
  fs.writeFileSync(path.join(projectDir, 'session.v3.jsonl.zstd'), v4Payload)
  const sameVersion = path.join(projectDir, 'session.v04.jsonl.zstd')
  fs.writeFileSync(sameVersion, v4Payload)
  const older = new Date('2026-12-01T00:00:00Z')
  fs.utimesSync(sameVersion, older, older)
  const newer = new Date('2026-12-02T00:00:00Z')
  fs.utimesSync(v4File, newer, newer)
  assert(dshReader.findDshSessionFile(sid, dshRoot) === v4File, '项目会话目录识别 v4，版本优先于旧文件 mtime；同版本取较新 mtime')
  const v4Parsed = dshReader.readDshSessionSnapshot(sid, { sessionsRoot: dshRoot }).patch
  assert(v4Parsed?.usedTokens === 2500 && v4Parsed?.inputTokens === 2200 && v4Parsed?.cacheWriteTokens === 200, 'v4 文件的 cacheWriteTokens 计入总输入与上下文占用')
  fs.utimesSync(sameVersion, new Date(), new Date())
  assert(dshReader.findDshSessionFile(sid, dshRoot) === sameVersion, '命中缓存目录后仍重新比较同版本 mtime')
  const directV4 = path.join(directDir, 'session.v4.jsonl.zstd')
  const directV10 = path.join(directDir, 'session.v10.jsonl.zstd')
  fs.writeFileSync(directV4, v4Payload)
  assert(dshReader.findDshSessionFile(directSid, dshRoot) === directV4, '直接会话目录从旧文件切换到 v4')
  fs.writeFileSync(directV10, v4Payload)
  assert(dshReader.findDshSessionFile(directSid, dshRoot) === directV10, '文件版本按数值排序，v10 优先于 v4')

  // ── 0.4.x 官方阈值公式与压缩记录精确配对 ──
  console.log('[5.5] DSH：0.4.x profileMode 阈值 + compaction start/end 精确配对')
  assert(dshReader.dshAutoCompactThreshold(131072, true) === 98304, '0.4.x 阈值：128k → 98304（floor(min(W×0.9, W−32768))）')
  assert(dshReader.dshAutoCompactThreshold(500000, true) === 450000, '0.4.x 阈值：500k → 450000')
  assert(dshReader.dshAutoCompactThreshold(32768, true) === 0, '0.4.x 阈值：小窗口钳到 0')
  assert(dshReader.dshAutoCompactThreshold(500000) === 400000 && dshReader.dshAutoCompactThreshold(500000, false) === 400000, 'legacy 阈值保持窗口 × 0.8')
  const profileParsed = dshReader.parseDshSessionLines(text, { profileMode: true })
  assert(profileParsed?.autoCompactThresholdTokens === 450000 && profileParsed?.maxTokens === 500000, 'profileMode 解析走 0.4.x 阈值公式')

  const startSnap = dshReader.parseDshSessionSnapshot(text)
  assert(startSnap.compacting === true && startSnap.patch?.compactions === 1, '未闭合 compaction/start：compacting=true 且计为 1 次（兼容旧夹具）')
  assert(startSnap.lastCompactionError === null, '无失败记录时 lastCompactionError 为空')

  const recordsText = (records) => `${records.map((r) => JSON.stringify(r)).join('\n')}\n`
  const pairedSnap = dshReader.parseDshSessionSnapshot(recordsText([
    { type: 'compaction/start', data: { compactionId: 'c1' } },
    { type: 'compaction/summary', data: { compactionId: 'c1' } },
    { type: 'compaction/end', data: { compactionId: 'c1' } }
  ]))
  assert(pairedSnap.patch?.compactions === 1 && pairedSnap.compacting === false, 'start+summary+end 三条记录配对计为 1 次而非 3 次')

  const mixedSnap = dshReader.parseDshSessionSnapshot(recordsText([
    { type: 'compaction/start', data: { compactionId: 'c1' } },
    { type: 'compaction/summary', data: { compactionId: 'c1' } },
    { type: 'compaction/end', data: { compactionId: 'c1' } },
    { type: 'compaction/start', data: { compactionId: 'c2' } }
  ]))
  assert(mixedSnap.patch?.compactions === 2 && mixedSnap.compacting === true, '已配对成功 end 不重复计数，末尾孤立 start 计 1 并标进行中')

  const failedSnap = dshReader.parseDshSessionSnapshot(recordsText([
    { type: 'compaction/start', data: {} },
    { type: 'compaction/end', data: { error: 'context overflow' } }
  ]))
  assert(!failedSnap.patch?.compactions && failedSnap.lastCompactionError === 'context overflow' && failedSnap.compacting === false, 'compaction/end 带 error：记失败不记成功次数')

  const orphanSnap = dshReader.parseDshSessionSnapshot(recordsText([
    { type: 'compaction/summary', data: {} },
    { type: 'session.compacted', data: {} }
  ]))
  assert(orphanSnap.patch?.compactions === 2 && orphanSnap.compacting === false, '孤立 summary 与旧式含 compact 类型按历史压缩补计')

  // profile 模式缺省根：未传 sessionsRoot、未设 AGENTDECK_DSH_SESSIONS_ROOT 时查 ~/.dsh/sessions
  const prevDshHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  const prevDshRootEnv = process.env.AGENTDECK_DSH_SESSIONS_ROOT
  delete process.env.AGENTDECK_DSH_SESSIONS_ROOT
  const profileHome = path.join(tmp, 'dsh-profile-home')
  const profileSid = 'dsh-profile-sess-1'
  const profileProjDir = path.join(profileHome, '.dsh', 'sessions', '--D--proj', profileSid)
  fs.mkdirSync(profileProjDir, { recursive: true })
  const profileReaderText = recordsText([
    { type: 'request/context', data: { model: 'deepseek-v4-pro', contextWindow: 500000 } },
    { type: 'assistant/message', data: { usage: { inputTokens: 3000, cacheReadTokens: 1000, outputTokens: 200 } } }
  ])
  fs.writeFileSync(path.join(profileProjDir, 'session.jsonl.zstd'), zstdCompressSync(Buffer.from(profileReaderText, 'utf8')))
  process.env.HOME = profileHome
  process.env.USERPROFILE = profileHome
  const profileRead = dshReader.readDshContextUsage(profileSid, { profileMode: true })
  assert(profileRead.patch?.usedTokens === 4200 && profileRead.patch?.autoCompactThresholdTokens === 450000, 'profileMode 缺省根查 ~/.dsh/sessions 且阈值按 0.4.x 公式')
  const profileSnapshot = dshReader.readDshSessionSnapshot(profileSid, { profileMode: true })
  assert(profileSnapshot.compacting === false && profileSnapshot.lastCompactionError === null, 'profile 快照压缩字段齐备')
  if (prevDshRootEnv === undefined) delete process.env.AGENTDECK_DSH_SESSIONS_ROOT
  else process.env.AGENTDECK_DSH_SESSIONS_ROOT = prevDshRootEnv
  process.env.HOME = prevDshHome.HOME
  process.env.USERPROFILE = prevDshHome.USERPROFILE
  if (prevDshHome.HOME === undefined) delete process.env.HOME
  if (prevDshHome.USERPROFILE === undefined) delete process.env.USERPROFILE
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

console.log('[7] DSH ACP profile：usage_update 后仍从磁盘捕获压缩生命周期 + 0.4.x 阈值')
{
  const fakeProfileAcp = path.join(tmp, 'fake-profile-acp.cjs')
  fs.writeFileSync(fakeProfileAcp, `
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
let buf = ''
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const writeRecords = (records, append) => {
  const root = process.env.AGENTDECK_DSH_SESSIONS_ROOT
  const dir = path.join(root, 'profile-proj', 'acp-profile-1')
  fs.mkdirSync(dir, { recursive: true })
  const text = records.map((r) => JSON.stringify(r)).join('\\n') + '\\n'
  const payload = zlib.zstdCompressSync(Buffer.from(text, 'utf8'))
  if (append) fs.appendFileSync(path.join(dir, 'session.v4.jsonl.zstd'), payload)
  else fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), payload)
}
const baseRecords = () => [
  { type: 'request/context', data: { model: 'deepseek-v4-pro', contextWindow: 500000 } },
  { type: 'assistant/message', data: { usage: { inputTokens: 900, cacheReadTokens: 100, cacheWriteTokens: 200, outputTokens: 50, reasoningTokens: 20, totalTokens: 1250 } } }
]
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
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: true, close: true } } } })
    else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: {
      sessionId: 'acp-profile-1', configOptions: [{ id: 'model', currentValue: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']) }]
    } })
    else if (m.method === 'session/prompt') {
      const text = (m.params.prompt ?? []).map((b) => b.text).join('')
      // 协议直推 usage_update（占用主通道）；ACP 不推任何压缩事件，压缩只写落盘
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'usage_update', used: 1234, size: 500000 } } })
      if (text.includes('FAIL_COMPACT')) {
        setTimeout(() => writeRecords([
          { type: 'compaction/start', data: { compactionId: 'c2' } },
          { type: 'compaction/end', data: { compactionId: 'c2', error: 'mock disk compaction exploded' } }
        ], true), 150)
        setTimeout(() => send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }), 500)
      } else {
        writeRecords(baseRecords())
        setTimeout(() => writeRecords([...baseRecords(), { type: 'compaction/start', data: { compactionId: 'c1' } }]), 250)
        setTimeout(() => writeRecords([...baseRecords(), { type: 'compaction/start', data: { compactionId: 'c1' } }, { type: 'compaction/summary', data: { compactionId: 'c1' } }, { type: 'compaction/end', data: { compactionId: 'c1' } }]), 600)
        setTimeout(() => send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }), 1000)
      }
    }
    else if (m.method === 'session/cancel') send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'cancelled' } })
    else if (typeof m.id === 'number') send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`)
  process.env.AGENTDECK_DSH_SESSIONS_ROOT = path.join(tmp, 'dsh-profile-acp-sessions')
  process.env.AGENTDECK_DSH_CTX_POLL_MS = '80'
  const profileCtx = []
  const profileStatuses = []
  let profileEnd = null
  const profileSession = await dshAcp.startDshAcpSession({
    prompt: 'hi profile',
    workdir: tmp,
    mode: 'yolo',
    acp: { node: process.execPath, bin: fakeProfileAcp, mode: 'profile' },
    events: {
      onEvent: (e) => { if (e.kind === 'status') profileStatuses.push(e.text) },
      onContextUsage: (patch) => profileCtx.push(patch),
      onTurnEnd: (r) => { profileEnd = r }
    }
  })
  assert(profileSession.sessionId === 'acp-profile-1', 'profile fake ACP 会话建立')
  assert(profileEnd?.ok === true, 'profile 回合正常收尾')
  assert(profileCtx.some((p) => p.usedTokens === 1234 && p.maxTokens === 500000 && p.maxTokensSource === 'provider' && p.autoCompactThresholdTokens === 450000), 'profile usage_update 附带 0.4.x 自动压缩阈值（450000）')
  assert(profileStatuses.includes('✦ DSH 正在压缩会话上下文…'), 'usage_update 后磁盘轮询仍捕获压缩进行中状态')
  assert(profileStatuses.includes('✦ DSH 已压缩会话上下文'), 'usage_update 后磁盘轮询仍捕获压缩完成状态')
  assert(profileCtx.some((p) => p.compactEvent === true && p.compactions === 1), '压缩完成上报 compactEvent + compactions')
  assert(profileCtx.filter(p => p.usedTokens !== undefined).map(p => p.usedTokens).join(',') === '1234,1250', '先有协议临时读数，后有完整磁盘单步，压缩后不得回流')
  const protocolIndex = profileCtx.findIndex((p) => p.usedTokens === 1234)
  const diskDetails = profileCtx.filter((p) => p.inputTokens !== undefined)
  const [diskDetail] = diskDetails
  assert(profileCtx[protocolIndex]?.model === 'deepseek-v4-flash', '首条 usage_update 取 session/new 的 JSON 路由模型名')
  assert(diskDetails.length === 1 && profileCtx.indexOf(diskDetail) > protocolIndex, 'usage_update 后只补报一次相同的磁盘明细')
  assert(diskDetail?.model === 'deepseek-v4-pro' && diskDetail?.inputTokens === 1200 && diskDetail?.cacheReadTokens === 100 && diskDetail?.cacheWriteTokens === 200 && diskDetail?.outputTokens === 50 && diskDetail?.reasoningTokens === 20, '磁盘明细附最新 request/context 模型名与单步 token')
  assert(diskDetail?.usedTokens === 1250 && !('compactions' in diskDetail), 'Pro 明细自带 1200 输入与 50 输出对应的完整占用')
  const firstMerged = profileCtx.slice(protocolIndex, profileCtx.indexOf(diskDetail) + 1).reduce((usage, patch) => mergeContextUsage(usage, patch, { backend: 'dsh' }), undefined)
  assert(firstMerged?.usedTokens === 1250 && firstMerged?.maxTokens === 500000 && firstMerged?.maxTokensSource === 'provider' && firstMerged?.autoCompactThresholdTokens === 450000 && firstMerged?.model === 'deepseek-v4-pro' && Math.abs(firstMerged.cacheHitRate - 100 / 1200) < 1e-6, 'Pro 单步独立计算占用、窗口、阈值和命中率')
  assert(profileCtx.reduce((usage, patch) => mergeContextUsage(usage, patch, { backend: 'dsh' }), undefined)?.pendingMeasurement, '压缩成功后等待新采样')
  // 第二回合：失败压缩（end 带 error）→ 失败状态行，且不计成功压缩
  const profileSecondStart = profileCtx.length
  const failEnd = await profileSession.send('FAIL_COMPACT').then(() => null, (e) => e)
  assert(failEnd === null, 'profile 第二回合正常收尾')
  assert(profileStatuses.includes('✦ DSH 上下文压缩失败：mock disk compaction exploded'), '磁盘捕获压缩失败并发状态行')
  const doneCount = profileStatuses.filter((t) => t === '✦ DSH 已压缩会话上下文').length
  assert(doneCount === 1, '失败压缩不计入完成状态（仍只播报过 1 次完成）')
  const secondPatches = profileCtx.slice(profileSecondStart)
  const secondProtocol = secondPatches.findIndex((p) => p.usedTokens === 1234 && p.model === 'deepseek-v4-flash')
  assert(secondProtocol >= 0, '后续协议快照按当前 Flash 归属')
  assert(secondPatches.every(p => p.inputTokens === undefined && p.model !== 'deepseek-v4-pro'), '本轮未产生新落盘样本，不拼接上一轮 Pro 明细')
  assert(secondPatches.filter(p => p.usedTokens !== undefined).length === 1, '相同协议占用在新回合重新采样且只报一次')
  assert(secondPatches.every(p => !p.compactEvent && !p.compactions), '失败压缩不生成完成补丁')
  const merged = secondPatches.slice(Math.max(0, secondProtocol)).reduce((usage, patch) => mergeContextUsage(usage, patch), undefined)
  assert(merged?.usedTokens === 1234 && merged?.maxTokens === 500000 && merged?.inputTokens === undefined && merged.cacheHitRate === undefined, '只有 Flash 实时占用，不虚构缓存命中率')
  await profileSession.close()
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
