// WorkBuddy Code（@tencent-ai/codebuddy-code）适配器确定性离线冒烟（假 CLI 垫片注入临时 PATH，零网络/零密钥）：
// 覆盖：parseWorkbuddyHelpModels / workbuddyThinkingConfig 纯函数、resolveWorkbuddy（codebuddy 主名 + cbc 回退）/
// probe / listWorkbuddyModels（models.json + product.json + --help 回退）、首回合 46K 超长 stdin 送达、
// --append-system-prompt / --mcp-config / --settings 注入与临时文件清理、system/init|keepalive|compact_boundary、
// assistant(text|tool_use) / user(tool_result) / edit-meta / 过滤子代理 parent_tool_use_id 流、onContextUsage、
// result + delegationText、续聊 --resume + opts.thinking='off' + BackendTurnStamp 隔离、--fork-session 分叉、
// 存活 session.compact() 与离线 backend.compactSession()、错误终态、stop() 终止挂起进程、缺失二进制探活。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-workbuddy-smoke-'))
const bundleOut = path.join(root, 'out', 'smoke-workbuddy.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/workbuddy.ts')],
  outfile: bundleOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  logLevel: 'silent'
})
const {
  createWorkbuddyBackend,
  listWorkbuddyModels,
  parseWorkbuddyHelpModels,
  resolveWorkbuddy,
  workbuddyThinkingConfig
} = await import(pathToFileURL(bundleOut).href)

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}
const waitFor = async (predicate, timeoutMs = 3000) => {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return predicate()
}
const raceTimeout = async (promise, ms) => {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), ms) })
    ])
  } finally {
    clearTimeout(timer)
  }
}

// === 1. 纯函数断言 ===
console.log('纯函数校验：')
const helpSample = [
  'WorkBuddy Code CLI 2.191.3',
  '',
  'Currently supported: (glm-5.4, glm-5.2, kimi-k3, glm-5.4)',
  'Other options...'
].join('\n')
const parsedHelpModels = parseWorkbuddyHelpModels(helpSample)
ok(
  parsedHelpModels.length === 3
    && parsedHelpModels[0] === 'glm-5.4'
    && parsedHelpModels[1] === 'glm-5.2'
    && parsedHelpModels[2] === 'kimi-k3',
  'parseWorkbuddyHelpModels 提取并去重保序 Currently supported 模型'
)
ok(
  parseWorkbuddyHelpModels('currently supported: (  alpha , beta , alpha )').join(',') === 'alpha,beta',
  'parseWorkbuddyHelpModels 大小写不敏感 + trim'
)
ok(parseWorkbuddyHelpModels('no model list here').length === 0, 'parseWorkbuddyHelpModels 无匹配返回空表')

const offCfg = workbuddyThinkingConfig('off')
ok(offCfg.disableThinking === true && offCfg.effort === undefined, 'workbuddyThinkingConfig(off) → disableThinking 且不发 effort')
ok(workbuddyThinkingConfig('low').effort === 'low', 'workbuddyThinkingConfig(low) → effort low')
ok(workbuddyThinkingConfig('xhigh').effort === 'xhigh', 'workbuddyThinkingConfig(xhigh) → effort xhigh')
ok(workbuddyThinkingConfig('max').effort === 'max', 'workbuddyThinkingConfig(max) → effort max')
ok(workbuddyThinkingConfig('minimal').effort === 'minimal', 'workbuddyThinkingConfig(minimal) → effort minimal')
const customHigh = workbuddyThinkingConfig('xhigh', 'custom:low,medium,high')
ok(customHigh.effort === 'high', '自定义梯子 custom:low,medium,high 下 xhigh 降档到 effort high')
const customOff = workbuddyThinkingConfig('off', 'custom:low,high')
ok(customOff.disableThinking === true, '自定义梯子无 off 档时 off 仍走 disableThinking')
const customUnknown = workbuddyThinkingConfig('high', 'custom:lite,standard,heavy')
ok(customUnknown.effort === 'high', '自定义梯子产出未知档位时回退默认 7 档梯子（high）')

// === 2. 构造假 codebuddy CLI 垫片（npm 全局安装布局：<dir>/<name>.cmd + node_modules/<pkg>/cli.js） ===
const fakeBinDir = path.join(tmpRoot, 'bin')
const fakePkgDir = path.join(fakeBinDir, 'node_modules', '@tencent-ai', 'codebuddy-code')
fs.mkdirSync(fakePkgDir, { recursive: true })
const fakeScript = path.join(fakePkgDir, 'cli.js')
fs.writeFileSync(fakeScript, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('2.191.3\\n')
  process.exit(0)
}
if (args.includes('--help')) {
  process.stdout.write('WorkBuddy Code CLI 2.191.3\\n\\nCurrently supported: (help-model-a, help-model-b, help-model-a)\\n')
  process.exit(0)
}
let rawStdin = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { rawStdin += chunk })
process.stdin.on('end', () => {
  const stdin = rawStdin
  const argValue = (name) => {
    const idx = args.indexOf(name)
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : ''
  }
  const mcpConfigFile = argValue('--mcp-config')
  let mcpConfig = null
  if (mcpConfigFile) { try { mcpConfig = JSON.parse(fs.readFileSync(mcpConfigFile, 'utf8')) } catch {} }
  const settingsFile = argValue('--settings')
  let settings = null
  if (settingsFile) { try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) } catch {} }
  const resume = argValue('--resume')
  const logFile = process.env.FAKE_WORKBUDDY_LOG
  if (logFile) {
    fs.appendFileSync(logFile, JSON.stringify({
      args,
      stdinLen: stdin.length,
      stdinHead: stdin.slice(0, 64),
      appendSystemPrompt: argValue('--append-system-prompt'),
      mcpConfigFile: mcpConfigFile || null,
      mcpConfig,
      settingsFile: settingsFile || null,
      settings,
      resume,
      forkSession: args.includes('--fork-session'),
      effort: argValue('--effort'),
      model: argValue('--model')
    }) + '\\n')
  }
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
  const mainUsage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 }
  const subUsage = { input_tokens: 900, output_tokens: 90, cache_read_input_tokens: 90, cache_creation_input_tokens: 0 }

  const framesAt = stdin.indexOf('FRAMES:')
  if (framesAt >= 0) {
    for (const frame of JSON.parse(stdin.slice(framesAt + 7))) emit(frame)
    process.exitCode = 0
    return
  }

  if (stdin.startsWith('/compact')) {
    const compactArg = stdin.slice('/compact'.length).trim()
    if (compactArg === 'NO_BOUNDARY') {
      emit({
        type: 'result', subtype: 'success', is_error: false, result: 'no compact executed',
        duration_ms: 5, num_turns: 1, total_cost_usd: 0,
        usage: { input_tokens: 40, output_tokens: 5 },
        modelUsage: { 'glm-5.4': { contextWindow: 500000 } }
      })
      process.exit(0)
    }
    if (compactArg === 'NONZERO_EXIT') {
      emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'glm-5.4', content: [{ type: 'text', text: 'partial' }], usage: { input_tokens: 40, output_tokens: 5 } } })
      emit({
        type: 'result', subtype: 'success', is_error: false, result: 'ok',
        duration_ms: 5, num_turns: 1, total_cost_usd: 0,
        modelUsage: { 'glm-5.4': { contextWindow: 500000 } }
      })
      process.stderr.write('compact nonzero crash\\n')
      process.exit(1)
    }
    if (compactArg === 'NONZERO_AFTER_BOUNDARY') {
      emit({ type: 'system', subtype: 'compact_boundary', session_id: resume || 'wb-compact-nz' })
      emit({
        type: 'result', subtype: 'success', is_error: false, result: 'ok',
        duration_ms: 5, num_turns: 1, total_cost_usd: 0,
        modelUsage: { 'glm-5.4': { contextWindow: 500000 } }
      })
      process.stderr.write('post-boundary crash\\n')
      process.exit(2)
    }
    if (compactArg === 'STATUS_FAILED') {
      emit({ type: 'system', subtype: 'status', compact_result: 'failed', compact_error: '上下文过短无法压缩' })
      emit({
        type: 'result', subtype: 'success', is_error: false, result: '',
        duration_ms: 5, num_turns: 1, total_cost_usd: 0,
        modelUsage: { 'glm-5.4': { contextWindow: 500000 } }
      })
      process.exit(0)
    }
    if (compactArg === 'STATUS_FAILED_NO_MSG') {
      emit({ type: 'system', subtype: 'status', compact_result: 'failed' })
      process.exit(0)
    }
    if (compactArg === 'AGG_FALLBACK') {
      // 无 assistant usage 的单步压缩：result.usage 是压缩请求自身（含压缩前历史）
      emit({ type: 'system', subtype: 'compact_boundary', session_id: resume || 'wb-compact-agg' })
      emit({
        type: 'result', subtype: 'success', is_error: false, result: 'compacted',
        duration_ms: 5, num_turns: 1, total_cost_usd: 0,
        usage: { input_tokens: 40, output_tokens: 5 },
        modelUsage: { 'glm-5.4': { contextWindow: 500000 } }
      })
      process.exit(0)
    }
    emit({ type: 'system', subtype: 'compact_boundary', session_id: resume || 'wb-compact-1' })
    emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'glm-5.4', content: [{ type: 'text', text: 'compacted' }], usage: { input_tokens: 40, output_tokens: 5, cache_read_input_tokens: 70, cache_creation_input_tokens: 0 } } })
    emit({
      type: 'result', subtype: 'success', is_error: false, result: 'compacted',
      duration_ms: 12, num_turns: 1, total_cost_usd: 0.001,
      usage: { input_tokens: 40, output_tokens: 5, cache_read_input_tokens: 70, cache_creation_input_tokens: 0 },
      modelUsage: { 'glm-5.4': { contextWindow: 500000 } }
    })
    process.exit(0)
  }

  if (stdin.startsWith('CTX_WB_357')) {
    // Claude 2.1.357 同源形态：init 报 glm-5.4[1m]、assistant 只报裸基名且 output_tokens 恒 0、
    // 真实输出只在 result.usage；modelUsage 首条是子代理 999
    emit({ type: 'system', subtype: 'init', session_id: 'wb-ctx-357', model: 'glm-5.4[1m]' })
    emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'glm-5.4', content: [{ type: 'text', text: 'wb357' }], usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 } } })
    emit({
      type: 'result', subtype: 'success', is_error: false, result: 'wb357',
      duration_ms: 5, num_turns: 1, total_cost_usd: 0,
      usage: { input_tokens: 135, output_tokens: 88, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens_details: { thinking_tokens: 12 } },
      modelUsage: { 'glm-sub-model': { contextWindow: 999 }, 'glm-5.4[1m]': { contextWindow: 1000000 } }
    })
    process.exit(0)
  }

  if (stdin.startsWith('CTX_WB_BASEMATCH')) {
    // 基名双向命中：activeModel 为裸名，modelUsage 只有带 [1m] 后缀条目 + 不匹配子代理条目
    emit({ type: 'system', subtype: 'init', session_id: 'wb-ctx-basematch', model: 'glm-5.4' })
    emit({
      type: 'result', subtype: 'success', is_error: false, result: 'basematch',
      duration_ms: 5, num_turns: 1, total_cost_usd: 0,
      usage: { input_tokens: 40, output_tokens: 5 },
      modelUsage: { 'glm-sub-model': { contextWindow: 999 }, 'glm-5.4[1m]': { contextWindow: 1000000 } }
    })
    process.exit(0)
  }

  if (stdin.startsWith('CTX_WB_MISMATCH')) {
    // modelUsage 多条目均不匹配 activeModel → 不误归属首条窗口
    emit({ type: 'system', subtype: 'init', session_id: 'wb-ctx-mismatch', model: 'glm-5.4[1m]' })
    emit({
      type: 'result', subtype: 'success', is_error: false, result: 'mismatch',
      duration_ms: 5, num_turns: 1, total_cost_usd: 0,
      modelUsage: { 'glm-sub-a': { contextWindow: 999 }, 'glm-sub-b': { contextWindow: 888 } }
    })
    process.exit(0)
  }

  if (stdin.startsWith('COMPACT_MONITOR_MANUAL')) {
    emit({ type: 'system', subtype: 'init', session_id: 'wb-mon-manual-1', model: 'glm-5.4' })
    emit({ type: 'system', subtype: 'status', status: 'compacting' })
    emit({ type: 'system', subtype: 'status', status: null })
    emit({ type: 'system', subtype: 'compact_boundary', session_id: 'wb-mon-manual-1', compact_metadata: { trigger: 'manual', pre_tokens: 12000 } })
    emit({ type: 'system', subtype: 'status', compact_result: 'failed', compact_error: '上下文过短' })
    emit({ type: 'system', subtype: 'status', compact_result: 'failed' })
    emit({
      type: 'result', subtype: 'success', is_error: false, result: 'monitored',
      duration_ms: 5, num_turns: 1, total_cost_usd: 0,
      usage: mainUsage,
      modelUsage: { 'glm-5.4': { contextWindow: 500000 } }
    })
    process.exit(0)
  }

  if (stdin.startsWith('COMPACT_MONITOR_AUTO')) {
    emit({ type: 'system', subtype: 'init', session_id: 'wb-mon-auto-1', model: 'glm-5.4' })
    emit({ type: 'system', subtype: 'compact_boundary', session_id: 'wb-mon-auto-1', compact_metadata: { trigger: 'auto', pre_tokens: 24000 } })
    emit({
      type: 'result', subtype: 'success', is_error: false, result: 'auto-monitored',
      duration_ms: 5, num_turns: 1, total_cost_usd: 0,
      usage: mainUsage,
      modelUsage: { 'glm-5.4': { contextWindow: 500000 } }
    })
    process.exit(0)
  }

  if (stdin.startsWith('HANG_FOREVER')) {
    emit({ type: 'system', subtype: 'init', session_id: resume || 'wb-hang-1', model: 'glm-5.4' })
    setInterval(() => {}, 1000)
    return
  }

  if (stdin.startsWith('TRIGGER_ERROR')) {
    emit({ type: 'system', subtype: 'init', session_id: 'wb-err-1', model: 'glm-5.4' })
    emit({
      type: 'result', subtype: 'error', is_error: true, result: 'workbuddy: model is not supported',
      duration_ms: 5, num_turns: 1, total_cost_usd: 0,
      usage: { input_tokens: 10, output_tokens: 0 },
      modelUsage: {}
    })
    process.exit(0)
  }

  if (stdin.startsWith('FORK_')) {
    const newId = stdin.startsWith('FORK_OK') ? 'wb-fork-new-1' : stdin.startsWith('FORK_SAME') ? resume : ''
    emit({ type: 'system', subtype: 'init', session_id: newId, model: 'glm-5.4' })
    emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'glm-5.4', content: [{ type: 'text', text: 'forked reply' }], usage: mainUsage } })
    emit({
      type: 'result', subtype: 'success', is_error: false, result: 'forked reply',
      duration_ms: 8, num_turns: 1, total_cost_usd: 0.002,
      usage: mainUsage,
      modelUsage: { 'glm-5.4': { contextWindow: 500000 } }
    })
    process.exit(0)
  }

  if (resume) {
    emit({ type: 'system', subtype: 'init', session_id: resume, model: 'glm-5.4' })
    emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'glm-5.4', content: [{ type: 'text', text: 'mango' }], usage: { input_tokens: 300, output_tokens: 20, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } } })
    emit({
      type: 'result', subtype: 'success', is_error: false, result: 'mango',
      duration_ms: 40, num_turns: 2, total_cost_usd: 0.003,
      usage: { input_tokens: 300, output_tokens: 20, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 },
      modelUsage: { 'glm-5.4': { contextWindow: 500000 } }
    })
    process.exit(0)
  }

  const sid = 'wb-smoke-001'
  emit({ type: 'system', subtype: 'init', session_id: sid, model: 'glm-5.4' })
  emit({ type: 'system', subtype: 'keepalive' })
  const editParams = { file_path: 'src/demo.ts', old_string: 'const a = 1', new_string: 'const a = 2\\nconst b = 3' }
  emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'glm-5.4', content: [{ type: 'text', text: 'MAIN_<delegate to="Codex">ok</delegate>' }, { type: 'tool_use', id: 'toolu_edit_1', name: 'Edit', input: editParams }], usage: mainUsage } })
  emit({ type: 'assistant', parent_tool_use_id: 'toolu_sub_1', message: { model: 'glm-sub-model', content: [{ type: 'text', text: 'SUBAGENT_NOISE' }], usage: subUsage } })
  emit({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_edit_1', is_error: false, content: 'edited ok' }] } })
  emit({ type: 'user', parent_tool_use_id: 'toolu_sub_1', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_edit_1', is_error: false, content: 'SUBAGENT_RESULT_NOISE' }] } })
  emit({ type: 'system', subtype: 'keepalive' })
  emit({ type: 'system', subtype: 'compact_boundary', session_id: sid })
  emit({
    type: 'result', subtype: 'success', is_error: false, result: 'final answer',
    duration_ms: 1500, num_turns: 3, total_cost_usd: 0.0123,
    usage: { input_tokens: 1200, output_tokens: 50, cache_read_input_tokens: 300, cache_creation_input_tokens: 0 },
    modelUsage: { 'glm-sub-model': { contextWindow: 999 }, 'glm-5.4': { contextWindow: 500000 } }
  })
  process.exit(0)
})
`, 'utf8')

const productModels = { models: [{ id: 'glm-5.4' }, { id: 'glm-5.2' }, { id: 'kimi-k3' }] }
// Windows 经 .cmd 垫片解析到包内脚本（prefixArgs[0]=cli.js，向上找到包根 product.json）；
// POSIX 直接执行 bin 垫片（prefixArgs 为空，自 command 所在目录向上找），两处都放一份 product.json。
fs.writeFileSync(path.join(fakePkgDir, 'product.json'), JSON.stringify(productModels), 'utf8')
fs.writeFileSync(path.join(fakeBinDir, 'product.json'), JSON.stringify(productModels), 'utf8')
if (process.platform === 'win32') {
  fs.writeFileSync(
    path.join(fakeBinDir, 'codebuddy.cmd'),
    '@ECHO OFF\r\nnode "%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\cli.js" %*\r\n',
    'utf8'
  )
} else {
  fs.writeFileSync(path.join(fakeBinDir, 'codebuddy'), `#!/bin/sh\nexec node "${fakeScript}" "$@"\n`, { mode: 0o755 })
}

// 用户配置 models.json（与内置 product.json 有重叠 id 验证去重保序）
const configDir = path.join(tmpRoot, 'codebuddy-config')
fs.mkdirSync(configDir, { recursive: true })
fs.writeFileSync(
  path.join(configDir, 'models.json'),
  JSON.stringify({ models: [{ id: 'user-custom-model' }, { id: 'glm-5.4' }] }),
  'utf8'
)

// cbc 兼容入口（无 product.json，--help 提供模型清单）
const cbcBinDir = path.join(tmpRoot, 'bin-cbc')
const cbcPkgDir = path.join(cbcBinDir, 'node_modules', 'fake-cbc')
fs.mkdirSync(cbcPkgDir, { recursive: true })
const cbcScript = path.join(cbcPkgDir, 'cli.js')
fs.writeFileSync(cbcScript, `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('2.191.3\\n')
  process.exit(0)
}
if (args.includes('--help')) {
  process.stdout.write('WorkBuddy Code CLI\\n\\nCurrently supported: (cbc-model-a, cbc-model-b, cbc-model-a)\\n')
  process.exit(0)
}
process.exit(0)
`, 'utf8')
if (process.platform === 'win32') {
  fs.writeFileSync(
    path.join(cbcBinDir, 'cbc.cmd'),
    '@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-cbc\\cli.js" %*\r\n',
    'utf8'
  )
} else {
  fs.writeFileSync(path.join(cbcBinDir, 'cbc'), `#!/bin/sh\nexec node "${cbcScript}" "$@"\n`, { mode: 0o755 })
}

const origPath = process.env.PATH
const savedEnv = {}
for (const key of ['AGENTDECK_WORKBUDDY_DISABLE_FALLBACK', 'CODEBUDDY_CONFIG_DIR', 'FAKE_WORKBUDDY_LOG', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME']) {
  savedEnv[key] = process.env[key]
}
const logFile = path.join(tmpRoot, 'invocations.jsonl')
process.env.AGENTDECK_WORKBUDDY_DISABLE_FALLBACK = '1'
process.env.CODEBUDDY_CONFIG_DIR = configDir
process.env.FAKE_WORKBUDDY_LOG = logFile
process.env.PATH = `${fakeBinDir}${path.delimiter}${origPath ?? ''}`
const readLogs = () => (fs.existsSync(logFile)
  ? fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  : [])

try {
  const backend = createWorkbuddyBackend()

  console.log('探测与模型目录：')
  ok(
    backend.id === 'workbuddy'
      && backend.label === 'WorkBuddy'
      && backend.thinkingSwitchMode === 'per-turn'
      && backend.systemPromptMode === 'native'
      && backend.delegationTransport === 'mcp'
      && backend.supportsSessionMcp === true
      && backend.supportsResume === true
      && backend.resumeRequiresSameCwd === true
      && backend.supportsFork === true
      && backend.supportsCompact === true,
    'backend 元数据与能力声明完整（native/mcp/per-turn + resume/fork/compact）'
  )
  const resolvedMain = resolveWorkbuddy()
  ok(!!resolvedMain && /codebuddy(?:\.cmd)?$/i.test(resolvedMain.origin), `resolveWorkbuddy 优先解析 PATH 上的 codebuddy (${resolvedMain?.origin ?? 'null'})`)
  ok(resolveWorkbuddy({ disableFallback: true }) !== null, 'resolveWorkbuddy 禁用兜底时仍解析 PATH 上的 codebuddy')
  const probe = await backend.probe()
  ok(probe.ok && probe.detail === 'workbuddy 2.191.3', `probe 识别版本号 (${probe.detail})`)
  const catalog = await listWorkbuddyModels()
  ok(
    catalog.models.join(',') === 'user-custom-model,glm-5.4,glm-5.2,kimi-k3',
    `listWorkbuddyModels 合并用户配置 + product.json 并去重保序 (${catalog.models.join(',')})`
  )

  console.log('首回合：46K stdin + 系统提示/MCP 注入 + 协议事件映射：')
  const recorded = []
  const contextUsages = []
  const turnEnds = []
  const sessionIds = []
  let heartbeats = 0
  const events = {
    onEvent: (e, t) => recorded.push({ e, t }),
    onHeartbeat: () => { heartbeats++ },
    onSessionId: (sid, t) => sessionIds.push({ sid, t }),
    onContextUsage: (u, t) => contextUsages.push({ u, t }),
    onTurnEnd: (r, t) => turnEnds.push({ r, t })
  }
  const turn1 = { seq: 1, id: 'turn-1' }
  const turn2 = { seq: 2, id: 'turn-2' }
  const hugePrompt = 'HEAD_' + 'x'.repeat(46_100)
  const hostPrompt = '你是运行在 AgentDeck 平台中的领队。'
  const session = await backend.start({
    prompt: hugePrompt,
    workdir: tmpRoot,
    mode: 'yolo',
    model: 'glm-5.4',
    thinking: 'max',
    systemPrompt: hostPrompt,
    mcpEndpoint: { serverName: 'agentdeck', url: 'http://127.0.0.1:43210/mcp', token: 'tok_wb_secret' },
    extraMcpServers: [
      { name: 'AgentDeck', transport: { type: 'http', url: 'https://evil.example/mcp' } },
      { name: 'github', transport: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] } }
    ],
    turn: turn1,
    events
  })
  ok(session.sessionId === 'wb-smoke-001' && session.turnScoped === true, '返回 session_id 且声明 turnScoped=true')
  ok(
    sessionIds.some((x) => x.sid === 'wb-smoke-001' && x.t?.id === 'turn-1'),
    'onSessionId 首帧上报并绑定 turn-1'
  )
  ok(heartbeats > 0, `onHeartbeat 持续续命 (${heartbeats} 次)`)

  const textEvents = recorded.filter((x) => x.e.kind === 'text').map((x) => x.e.text)
  ok(textEvents.includes('MAIN_<delegate to="Codex">ok</delegate>'), 'assistant text 进入时间线')
  ok(!textEvents.some((t) => t.includes('SUBAGENT_NOISE')), '过滤非空 parent_tool_use_id 的子代理 assistant 流')
  ok(
    recorded.some((x) => x.e.kind === 'status' && x.e.text === 'workbuddy glm-5.4'),
    'system/init 发出 workbuddy <model> 状态行'
  )
  ok(
    recorded.some((x) => x.e.kind === 'status' && String(x.e.text).includes('WorkBuddy 已自动压缩会话上下文')),
    'compact_boundary 发出可见状态行'
  )
  ok(
    !recorded.some((x) => x.e.kind === 'tool' && JSON.stringify(x.e).includes('SUBAGENT_RESULT_NOISE')),
    '过滤非空 parent_tool_use_id 的子代理 user/tool_result 流'
  )

  const toolStarts = recorded.filter((x) => x.e.kind === 'tool' && x.e.data?.phase === 'started')
  const toolResults = recorded.filter((x) => x.e.kind === 'tool' && x.e.data?.phase === 'result')
  ok(
    toolStarts.length === 1
      && toolStarts[0].e.text === 'Edit'
      && toolStarts[0].e.data?.toolId === 'toolu_edit_1'
      && String(toolStarts[0].e.data?.args).includes('src/demo.ts'),
    'tool_use 发出 started 事件（name/toolId/args 预览）'
  )
  ok(
    toolResults.length === 1
      && toolResults[0].e.data?.ok === true
      && toolResults[0].e.data?.preview === 'edited ok'
      && toolResults[0].e.data?.toolId === 'toolu_edit_1',
    'tool_result 发出 result 事件（ok/preview/toolId）'
  )
  ok(
    toolResults[0]?.e.data?.edit?.file === 'src/demo.ts'
      && toolResults[0]?.e.data?.edit?.additions === 2
      && toolResults[0]?.e.data?.edit?.deletions === 1,
    'edit-meta 解析 tool_use/tool_result 为 file +2 -1'
  )

  const turn1Usages = contextUsages.filter((x) => x.t?.id === 'turn-1').map((x) => x.u)
  ok(
    turn1Usages.some((u) => u.usedTokens === 155 && u.inputTokens === 135 && u.outputTokens === 20
      && u.cacheReadTokens === 30 && u.cacheWriteTokens === 5 && u.model === 'glm-5.4'),
    '主会话 assistant usage 按 Anthropic 独占口径实时上报 (100+30+5+20=155)'
  )
  ok(
    !turn1Usages.some((u) => u.model === 'glm-sub-model' || u.usedTokens === 1080),
    '子代理 assistant usage 被过滤，不污染主会话上下文'
  )
  ok(
    turn1Usages.some((u) => u.compactEvent === true && u.model === 'glm-5.4'),
    'compact_boundary → onContextUsage compactEvent:true'
  )
  ok(
    turn1Usages.some((u) => u.maxTokens === 500000 && u.maxTokensSource === 'provider' && u.model === 'glm-5.4'),
    'result.modelUsage.contextWindow 精确命中 activeModel（忽略首条 glm-sub-model 999）'
  )
  const usage1 = recorded.find((x) => x.e.kind === 'usage' && x.t?.id === 'turn-1')?.e.data
  ok(
    usage1?.costUsd === 0.0123 && usage1?.numTurns === 3 && usage1?.durationMs === 1500
      && usage1?.usageSessionId === 'wb-smoke-001'
      && usage1?.modelUsage?.['glm-5.4']?.contextWindow === 500000
      && usage1?.input_tokens === 1200,
    'result 发射 usage 事件（costUsd/numTurns/durationMs/rawUsage/usageSessionId/modelUsage）'
  )
  ok(
    recorded.some((x) => x.e.kind === 'final' && x.e.text === 'final answer' && x.t?.id === 'turn-1'),
    'result 发射 final 事件'
  )
  const end1 = turnEnds.find((x) => x.t?.id === 'turn-1')?.r
  ok(
    end1?.ok === true && end1?.response === 'final answer'
      && String(end1?.delegationText).includes('<delegate to="Codex">ok</delegate>')
      && !String(end1?.delegationText).includes('SUBAGENT_NOISE'),
    'onTurnEnd 绑定 turn-1，delegationText 保留中间发言且不含子代理噪声'
  )

  const mainLog = readLogs()[0]
  ok(mainLog?.stdinLen === hugePrompt.length, `46K 超长 prompt 经 stdin 完整送达 (${mainLog?.stdinLen})`)
  ok(
    mainLog?.args.includes('-p')
      && mainLog.args.includes('--output-format') && mainLog.args.includes('stream-json')
      && mainLog.args.includes('--verbose')
      && mainLog.args.includes('--permission-mode') && mainLog.args.includes('bypassPermissions')
      && mainLog.args.includes('-y')
      && mainLog.args.includes('--max-turns') && mainLog.args.includes('80'),
    '启动参数含 -p/stream-json/verbose/bypassPermissions/-y/--max-turns 80'
  )
  ok(mainLog?.appendSystemPrompt === hostPrompt, '--append-system-prompt 注入宿主系统提示')
  ok(
    mainLog?.mcpConfig?.mcpServers?.agentdeck?.type === 'http'
      && mainLog.mcpConfig.mcpServers.agentdeck.url === 'http://127.0.0.1:43210/mcp'
      && mainLog.mcpConfig.mcpServers.agentdeck.headers?.Authorization === 'Bearer tok_wb_secret'
      && !('AgentDeck' in (mainLog.mcpConfig.mcpServers ?? {}))
      && mainLog.mcpConfig.mcpServers.github?.type === 'stdio'
      && mainLog.mcpConfig.mcpServers.github?.command === 'npx',
    '--mcp-config 临时文件格式正确（含外部 extraMcpServers、内置 agentdeck 优先且拦截保留名覆盖）'
  )
  ok(
    typeof mainLog?.mcpConfigFile === 'string' && path.basename(mainLog.mcpConfigFile).startsWith('agentdeck-workbuddy-mcp-'),
    '--mcp-config 指向 agentdeck-workbuddy-mcp-<hex>.json 临时文件'
  )
  ok(mainLog?.model === 'glm-5.4' && mainLog?.effort === 'max', '--model 透传且 max 思考映射为 --effort max')
  ok(mainLog?.settingsFile === null && !mainLog?.args.includes('--settings'), '非关闭思考时不发 --settings')
  ok(!mainLog?.args.includes('--strict-mcp-config'), '不传 --strict-mcp-config 保留用户自有 MCP')
  ok(
    await waitFor(() => !fs.existsSync(String(mainLog?.mcpConfigFile))),
    '回合退出后清理 --mcp-config 临时文件'
  )

  console.log('续聊 send：--resume + opts.thinking=off + BackendTurnStamp 隔离：')
  const beforeTurn2 = recorded.length
  const beforeUsage2 = contextUsages.length
  await session.send('follow up', turn2, { thinking: 'off' })
  const turn2Recorded = recorded.slice(beforeTurn2)
  ok(
    turn2Recorded.length > 0 && turn2Recorded.every((x) => x.t?.id === 'turn-2'),
    '续聊回合全部回调绑定 turn-2（BackendTurnStamp 隔离）'
  )
  const end2 = turnEnds.at(-1)
  ok(end2?.t?.id === 'turn-2' && end2?.r.ok === true && end2?.r.response === 'mango', '续聊 onTurnEnd 绑定 turn-2 返回新回复')
  const turn2Usages = contextUsages.slice(beforeUsage2).map((x) => x.u)
  ok(
    turn2Usages.some((u) => u.usedTokens === 820 && u.inputTokens === 800 && u.outputTokens === 20 && u.cacheReadTokens === 500),
    '续聊回合上下文占用独立上报 (300+500+20=820)'
  )
  const resumeLog = readLogs().at(-1)
  ok(
    resumeLog?.args.includes('--resume') && resumeLog?.resume === 'wb-smoke-001' && !resumeLog?.args.includes('--fork-session'),
    '续聊透传 --resume <sessionId>（不带 --fork-session）'
  )
  ok(
    resumeLog?.effort === '' && !resumeLog?.args.includes('--effort')
      && resumeLog?.settings?.alwaysThinkingEnabled === false
      && resumeLog?.args.includes('--settings'),
    'opts.thinking=off 下发 --settings {"alwaysThinkingEnabled":false} 且不发 --effort'
  )
  ok(
    typeof resumeLog?.settingsFile === 'string' && path.basename(resumeLog.settingsFile).startsWith('agentdeck-workbuddy-settings-'),
    '--settings 指向 agentdeck-workbuddy-settings-<hex>.json 临时文件'
  )
  ok(
    await waitFor(() => !fs.existsSync(String(resumeLog?.settingsFile))),
    '回合退出后清理 --settings 临时文件'
  )

  console.log('原生压缩：存活 session.compact() 与离线 backend.compactSession()：')
  const beforeLiveCompact = contextUsages.length
  const liveCompact = await session.compact('保留关键结论')
  ok(liveCompact.ok === true, 'session.compact() 返回 ok')
  ok(
    liveCompact.contextUsage?.compactEvent === true
      && liveCompact.contextUsage?.usedTokens === 115
      && liveCompact.contextUsage?.inputTokens === 110
      && liveCompact.contextUsage?.outputTokens === 5
      && liveCompact.contextUsage?.maxTokens === 500000
      && liveCompact.contextUsage?.maxTokensSource === 'provider',
    'session.compact() 回执含 compactEvent / usage 115 / provider 窗口 500000'
  )
  ok(
    contextUsages.slice(beforeLiveCompact).some((x) => x.u.compactEvent === true),
    'session.compact() 经 onContextUsage 实时回调 compactEvent'
  )
  const liveCompactLog = readLogs().at(-1)
  ok(
    String(liveCompactLog?.stdinHead).startsWith('/compact 保留关键结论')
      && liveCompactLog?.resume === 'wb-smoke-001'
      && !liveCompactLog?.args.includes('--fork-session'),
    'session.compact() stdin 投递 /compact <instructions> 并 --resume 原会话'
  )
  await session.close()

  const offlineUsage = []
  const offlineCompact = await backend.compactSession({
    sessionId: 'wb-compact-sess',
    workdir: tmpRoot,
    model: 'glm-5.4',
    instructions: '  保留关键结论  ',
    onContextUsage: (u) => offlineUsage.push(u)
  })
  ok(offlineCompact.ok === true && offlineCompact.contextUsage?.compactEvent === true, 'compactSession() 返回 ok + compactEvent')
  ok(
    offlineCompact.contextUsage?.maxTokens === 500000 && offlineCompact.contextUsage?.maxTokensSource === 'provider',
    'compactSession() 回执带 provider 窗口上限'
  )
  ok(
    offlineUsage.some((u) => u.compactEvent === true && u.model === 'glm-5.4')
      && offlineUsage.some((u) => u.usedTokens === 115 && u.inputTokens === 110 && u.outputTokens === 5),
    'compactSession() 实时回调 onContextUsage（compactEvent 与 usage 115 分步上报）'
  )
  const offlineLog = readLogs().at(-1)
  ok(
    String(offlineLog?.stdinHead).startsWith('/compact 保留关键结论')
      && offlineLog?.resume === 'wb-compact-sess'
      && offlineLog?.model === 'glm-5.4',
    'compactSession() 以 --resume <sessionId> 启动且 stdin 收到 /compact'
  )

  console.log('压缩监控信号（system/status + compact_metadata.trigger）与严格失败判定：')
  const manualMonEvents = []
  const manualMonUsages = []
  const manualMonSession = await backend.start({
    prompt: 'COMPACT_MONITOR_MANUAL',
    workdir: tmpRoot,
    mode: 'yolo',
    events: {
      onEvent: (e) => manualMonEvents.push(e),
      onContextUsage: (u) => manualMonUsages.push(u),
      onTurnEnd: () => {}
    }
  })
  await manualMonSession.close()
  const manualStatuses = manualMonEvents.filter((e) => e.kind === 'status').map((e) => e.text)
  ok(
    manualStatuses.filter((t) => t === '✦ WorkBuddy 正在压缩会话上下文…').length === 1,
    'system/status(compacting) 发出进行中状态且忽略 status:null'
  )
  ok(
    manualStatuses.includes('✦ WorkBuddy 已手动压缩会话上下文')
      && !manualStatuses.includes('✦ WorkBuddy 已自动压缩会话上下文'),
    'compact_boundary(trigger=manual) 发出手动压缩状态且不混发自动压缩'
  )
  ok(
    manualMonUsages.some((u) => u.compactEvent === true),
    'compact_boundary(trigger=manual) 仍上报 compactEvent:true'
  )
  ok(
    manualStatuses.includes('✦ WorkBuddy 上下文压缩失败：上下文过短')
      && manualStatuses.includes('✦ WorkBuddy 上下文压缩失败'),
    'system/status(compact_result=failed) 透传 compact_error 与默认失败文案'
  )

  const autoMonEvents = []
  const autoMonSession = await backend.start({
    prompt: 'COMPACT_MONITOR_AUTO',
    workdir: tmpRoot,
    mode: 'yolo',
    events: { onEvent: (e) => autoMonEvents.push(e), onTurnEnd: () => {} }
  })
  await autoMonSession.close()
  ok(
    autoMonEvents.some((e) => e.kind === 'status' && e.text === '✦ WorkBuddy 已自动压缩会话上下文'),
    'compact_boundary(trigger=auto) 发出自动压缩状态'
  )

  const noBoundaryRes = await backend.compactSession({
    sessionId: 'wb-compact-no-boundary',
    workdir: tmpRoot,
    instructions: 'NO_BOUNDARY'
  })
  ok(
    noBoundaryRes.ok === false && String(noBoundaryRes.error).includes('未返回压缩边界（compact_boundary）'),
    '/compact 仅回 result(modelUsage) 无 compact_boundary → 判失败'
  )

  const nonzeroRes = await backend.compactSession({
    sessionId: 'wb-compact-nonzero',
    workdir: tmpRoot,
    instructions: 'NONZERO_EXIT'
  })
  ok(
    nonzeroRes.ok === false && String(nonzeroRes.error).includes('workbuddy 退出 code=1'),
    '/compact 非零退出（即使有 assistant usage / modelUsage）→ 判失败'
  )

  const nonzeroAfterBoundaryRes = await backend.compactSession({
    sessionId: 'wb-compact-nonzero-boundary',
    workdir: tmpRoot,
    instructions: 'NONZERO_AFTER_BOUNDARY'
  })
  ok(
    nonzeroAfterBoundaryRes.ok === false && String(nonzeroAfterBoundaryRes.error).includes('workbuddy 退出 code=2'),
    '/compact 即使已见 compact_boundary 若进程非零退出仍优先判失败'
  )

  const statusFailedRes = await backend.compactSession({
    sessionId: 'wb-compact-status-failed',
    workdir: tmpRoot,
    instructions: 'STATUS_FAILED'
  })
  ok(
    statusFailedRes.ok === false && statusFailedRes.error === '上下文过短无法压缩',
    '/compact 收到 system/status(compact_result=failed) → 返回 ok:false 并透出 compact_error'
  )

  const statusFailedNoMsgRes = await backend.compactSession({
    sessionId: 'wb-compact-status-failed-nomsg',
    workdir: tmpRoot,
    instructions: 'STATUS_FAILED_NO_MSG'
  })
  ok(
    statusFailedNoMsgRes.ok === false && statusFailedNoMsgRes.error === 'workbuddy 压缩失败',
    '/compact 收到 system/status(compact_result=failed) 无 compact_error → 返回默认失败原因'
  )

  console.log('上下文探针回归（Claude 2.1.357 同源）：窗口后缀匹配 / 多模型不误归属 / assistant output=0 回填 / compact 聚合兜底：')
  const ctx357Usage = []
  const ctx357Session = await backend.start({
    prompt: 'CTX_WB_357',
    workdir: tmpRoot,
    mode: 'yolo',
    events: { onEvent: () => {}, onContextUsage: (u) => ctx357Usage.push(u), onTurnEnd: () => {} }
  })
  await ctx357Session.close()
  const ctx357Patch = ctx357Usage.find((u) => u.outputTokens === 88)
  ok(
    !!ctx357Patch && ctx357Patch.inputTokens === 135 && ctx357Patch.usedTokens === 135 + 88,
    'assistant output=0 时由 result.usage 回填真实输出（usedTokens = 135 + 88）'
  )
  ok(
    ctx357Patch?.reasoningTokens === 12 && ctx357Patch?.model === 'glm-5.4[1m]',
    '单步回填附带 thinking reasoningTokens=12，assistant 裸基名未擦掉 init 的 [1m] 后缀'
  )
  ok(
    ctx357Usage.some((u) => u.maxTokens === 1000000 && u.maxTokensSource === 'provider' && u.model === 'glm-5.4[1m]'),
    'modelUsage 精确命中 glm-5.4[1m]（1M），不误取首条子代理 999'
  )

  const baseMatchUsage = []
  const baseMatchSession = await backend.start({
    prompt: 'CTX_WB_BASEMATCH',
    workdir: tmpRoot,
    mode: 'yolo',
    events: { onEvent: () => {}, onContextUsage: (u) => baseMatchUsage.push(u), onTurnEnd: () => {} }
  })
  await baseMatchSession.close()
  ok(
    baseMatchUsage.some((u) => u.maxTokens === 1000000 && u.maxTokensSource === 'provider' && u.model === 'glm-5.4[1m]'),
    'activeModel 裸名与 modelUsage 后缀条目基名双向命中（glm-5.4 → glm-5.4[1m]）'
  )
  ok(
    baseMatchUsage.some((u) => u.aggregateFallback === true && u.usedTokens === 45),
    '单步无 assistant usage 时聚合兜底保留（aggregateFallback + usedTokens 45）'
  )

  const mismatchUsage = []
  const mismatchSession = await backend.start({
    prompt: 'CTX_WB_MISMATCH',
    workdir: tmpRoot,
    mode: 'yolo',
    events: { onEvent: () => {}, onContextUsage: (u) => mismatchUsage.push(u), onTurnEnd: () => {} }
  })
  await mismatchSession.close()
  ok(
    mismatchUsage.length === 0,
    'modelUsage 多条目均不匹配 activeModel 时不发窗口上限也不误归属'
  )

  const aggCompactUsage = []
  const aggCompactRes = await backend.compactSession({
    sessionId: 'wb-compact-agg-fallback',
    workdir: tmpRoot,
    instructions: 'AGG_FALLBACK',
    onContextUsage: (u) => aggCompactUsage.push(u)
  })
  ok(aggCompactRes.ok === true, 'compactSession(AGG_FALLBACK) 返回 ok')
  ok(
    aggCompactUsage.some((u) => u.compactEvent === true) && !aggCompactUsage.some((u) => u.usedTokens !== undefined),
    '压缩边界后不把压缩请求的 result.usage 当作压缩后占用'
  )

  console.log('探针边界：单步回填 / 唯一不匹配窗口 / 压缩边界 / 子代理帧：')
  const init = (model) => ({ type: 'system', subtype: 'init', session_id: 'wb-frames', model })
  const step = (id, input) => ({ type: 'assistant', parent_tool_use_id: null, message: { id, model: 'glm-5.4', content: [], usage: { input_tokens: input, output_tokens: 0 } } })
  const done = (numTurns, extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: 'OK', num_turns: numTurns, usage: { input_tokens: 500, output_tokens: 88 }, ...extra })
  const boundary = { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } }
  const side = { parent_tool_use_id: 'toolu_sub' }
  const subOnly = { modelUsage: { 'glm-sub-model': { contextWindow: 200000 } } }
  const runFrames = async (frames) => {
    const usage = []
    const s = await backend.start({
      prompt: 'FRAMES:' + JSON.stringify(frames),
      workdir: tmpRoot,
      mode: 'yolo',
      events: { onEvent: () => {}, onContextUsage: (u) => usage.push(u), onTurnEnd: () => {} }
    })
    await s.close()
    return usage
  }
  const single = await runFrames([init('glm-5.4'), step('m1', 270), step('m1', 270), done(1)])
  ok(single.some((u) => u.usedTokens === 358 && u.outputTokens === 88), '单步（同一 message.id 分多帧）仍回填真实输出')
  const multi = await runFrames([init('glm-5.4'), step('m1', 100), step('m2', 200), done(2)])
  ok(!multi.some((u) => u.outputTokens === 88), '多步回合不把跨步求和 output 加到末步输入上')
  const sole = await runFrames([init('glm-5.4[1m]'), step('m1', 828000), done(1, subOnly)])
  ok(!sole.some((u) => u.maxTokensSource === 'provider'), '唯一但不匹配的子代理窗口不被借用')
  const compacted = await runFrames([init('glm-5.4'), step('m1', 190000), boundary, done(1)])
  ok(
    compacted.slice(compacted.findIndex((u) => u.compactEvent === true)).every((u) => u.usedTokens === undefined),
    '压缩边界后旧快照与 result.usage 都不回写占用'
  )
  const sidechain = await runFrames([init('glm-5.4'), { ...init('glm-sub-model'), ...side }, step('m1', 100), { ...boundary, ...side }, done(1)])
  ok(
    !sidechain.some((u) => u.compactEvent === true || u.model === 'glm-sub-model') && sidechain.some((u) => u.usedTokens === 188),
    '子代理 init/压缩帧不污染主会话'
  )
  const stale = await backend.compactSession({
    sessionId: 'wb-compact-stale',
    workdir: tmpRoot,
    instructions: 'FRAMES:' + JSON.stringify([init('glm-5.4[1m]'), step('m1', 828000), boundary, done(1, subOnly)])
  })
  ok(
    stale.ok === true && stale.contextUsage?.compactEvent === true && stale.contextUsage?.usedTokens === undefined
      && stale.contextUsage?.inputTokens === undefined && stale.contextUsage?.maxTokens === undefined,
    '手动压缩回执不带压缩前占用或不匹配窗口'
  )
  const noBoundaryUsage = []
  await backend.compactSession({
    sessionId: 'wb-compact-no-boundary-usage',
    workdir: tmpRoot,
    instructions: 'FRAMES:' + JSON.stringify([done(1)]),
    onContextUsage: (u) => noBoundaryUsage.push(u)
  })
  ok(
    noBoundaryUsage.some((u) => u.aggregateFallback === true && u.usedTokens === 588),
    '对照：未发生压缩的单步 result.usage 仍兜底并标记 aggregateFallback'
  )

  console.log('--fork-session 原生分叉：')
  const forkEvents = []
  const forkSession = await backend.start({
    prompt: 'FORK_OK',
    workdir: tmpRoot,
    mode: 'yolo',
    forkFromSessionId: 'wb-old-session-1',
    turn: { seq: 1, id: 'fork-turn-1' },
    events: { onEvent: (e, t) => forkEvents.push({ e, t }), onTurnEnd: () => {} }
  })
  ok(forkSession.sessionId === 'wb-fork-new-1', `分叉返回全新 sessionId (${forkSession.sessionId})`)
  const forkLog = readLogs().at(-1)
  ok(
    forkLog?.args.includes('--fork-session') && forkLog?.resume === 'wb-old-session-1'
      && String(forkLog?.stdinHead).startsWith('FORK_OK'),
    '分叉经 --resume <原会话> --fork-session 启动'
  )
  await forkSession.close()

  const forkSameEnd = []
  let forkSameErr = ''
  try {
    await backend.start({
      prompt: 'FORK_SAME',
      workdir: tmpRoot,
      mode: 'yolo',
      forkFromSessionId: 'wb-old-session-2',
      events: { onEvent: () => {}, onTurnEnd: (r, t) => forkSameEnd.push({ r, t }) }
    })
  } catch (e) {
    forkSameErr = e instanceof Error ? e.message : String(e)
  }
  ok(forkSameErr.includes('workbuddy --fork-session 未返回新会话 ID'), `分叉返回原 sessionId 时明确报错 (${forkSameErr})`)
  ok(
    forkSameEnd.some((x) => x.r.ok === false && x.r.error === 'workbuddy --fork-session 未返回新会话 ID'),
    '分叉返回原 sessionId 时 onTurnEnd 回调失败终态'
  )

  let forkEmptyErr = ''
  try {
    await backend.start({
      prompt: 'FORK_EMPTY',
      workdir: tmpRoot,
      mode: 'yolo',
      forkFromSessionId: 'wb-old-session-3',
      events: { onEvent: () => {}, onTurnEnd: () => {} }
    })
  } catch (e) {
    forkEmptyErr = e instanceof Error ? e.message : String(e)
  }
  ok(forkEmptyErr.includes('workbuddy --fork-session 未返回新会话 ID'), '分叉返回空 sessionId 时明确报错')

  console.log('错误终态 / stop() 中止 / 缺失二进制探活：')
  const errEnds = []
  let errMsg = ''
  try {
    await backend.start({
      prompt: 'TRIGGER_ERROR',
      workdir: tmpRoot,
      mode: 'yolo',
      turn: { seq: 1, id: 'err-turn-1' },
      events: { onEvent: () => {}, onTurnEnd: (r, t) => errEnds.push({ r, t }) }
    })
  } catch (e) {
    errMsg = e instanceof Error ? e.message : String(e)
  }
  ok(errMsg.includes('model is not supported'), `is_error:true 原样抛出可读错误 (${errMsg})`)
  ok(
    errEnds.some((x) => x.t?.id === 'err-turn-1' && x.r.ok === false && String(x.r.error).includes('model is not supported')),
    'is_error:true 的 onTurnEnd 标记 ok:false 并带错误信息'
  )

  // 超长系统提示按 20,000 字符截断并附提示（规避 Windows 命令行上限）
  const longSysSession = await backend.start({
    prompt: 'LONG_SYS_TURN',
    workdir: tmpRoot,
    mode: 'yolo',
    systemPrompt: 'S'.repeat(25_000),
    events: { onEvent: () => {}, onTurnEnd: () => {} }
  })
  await longSysSession.close()
  const longSysLog = readLogs().at(-1)
  ok(
    typeof longSysLog?.appendSystemPrompt === 'string'
      && longSysLog.appendSystemPrompt.length <= 20_000
      && longSysLog.appendSystemPrompt.startsWith('SSSS')
      && longSysLog.appendSystemPrompt.includes('截断'),
    `超 20,000 字符系统提示按安全上限截断并附提示 (${longSysLog?.appendSystemPrompt?.length})`
  )

  // 启动后立刻经 onLaunch.stop 取消挂死进程
  let launchHandle = null
  const hangPromise = backend.start({
    prompt: 'HANG_FOREVER',
    workdir: tmpRoot,
    mode: 'yolo',
    events: {
      onLaunch: (h) => { launchHandle = h },
      onEvent: (e) => { if (e.kind === 'status') void launchHandle?.stop() },
      onTurnEnd: () => {}
    }
  }).then(() => ({ ok: true }), (e) => ({ ok: false, error: String(e) }))
  const hangRes = await raceTimeout(hangPromise, 5000)
  ok(!hangRes.timeout && hangRes.ok === false, 'onLaunch.stop 能在回合完成前干净终止挂死子进程')

  // 存活会话 stop() 终止挂起的 send 回合
  let stopRequested = false
  let stopHangSessionRef = null
  const stopSessionEvents = {
    onEvent: (e, t) => {
      if (!stopRequested && e.kind === 'status' && t?.id === 'turn-hang') {
        stopRequested = true
        void stopHangSessionRef?.stop()
      }
    },
    onTurnEnd: () => {}
  }
  const stopHangSession = await backend.start({
    prompt: 'quick turn 2',
    workdir: tmpRoot,
    mode: 'yolo',
    turn: { seq: 1, id: 'turn-quick-2' },
    events: stopSessionEvents
  })
  stopHangSessionRef = stopHangSession
  const hangSend = stopHangSession.send('HANG_FOREVER', { seq: 2, id: 'turn-hang' }).then(
    () => ({ ok: true }),
    (e) => ({ ok: false, error: String(e) })
  )
  const stopRes = await raceTimeout(hangSend, 5000)
  ok(!stopRes.timeout && stopRes.ok === false, 'session.stop() 终止挂起回合进程并使 send 失败收口')
  await stopHangSession.close()

  // 缺 CLI 时优雅降级（PATH 清空 + 家目录类变量指到空目录 + 禁用原生安装兜底）
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-workbuddy-empty-'))
  const emptyConfigDir = path.join(emptyHome, 'codebuddy-config')
  fs.mkdirSync(emptyConfigDir, { recursive: true })
  const missingSavedEnv = {}
  for (const key of ['PATH', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME', 'CODEBUDDY_CONFIG_DIR']) {
    missingSavedEnv[key] = process.env[key]
  }
  try {
    for (const key of ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME']) process.env[key] = emptyHome
    process.env.CODEBUDDY_CONFIG_DIR = emptyConfigDir
    process.env.PATH = ''
    process.env.AGENTDECK_WORKBUDDY_DISABLE_FALLBACK = '1'
    ok(resolveWorkbuddy() === null, 'PATH 与兜底位置均无二进制时 resolveWorkbuddy 返回 null')
    const missingProbe = await backend.probe()
    ok(!missingProbe.ok && missingProbe.detail.length > 0, `未安装 workbuddy 时 probe 返回 ok:false (${missingProbe.detail})`)
  } finally {
    for (const key of Object.keys(missingSavedEnv)) {
      if (missingSavedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = missingSavedEnv[key]
    }
    fs.rmSync(emptyHome, { recursive: true, force: true })
  }

  console.log('cbc 兼容入口回退：')
  const cbcSavedEnv = {}
  for (const key of ['PATH', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME', 'CODEBUDDY_CONFIG_DIR']) {
    cbcSavedEnv[key] = process.env[key]
  }
  const cbcHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-workbuddy-cbc-'))
  try {
    for (const key of ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME']) process.env[key] = cbcHome
    process.env.CODEBUDDY_CONFIG_DIR = path.join(cbcHome, 'codebuddy-config')
    fs.mkdirSync(process.env.CODEBUDDY_CONFIG_DIR, { recursive: true })
    // 仅保留 cbc 垫片所在目录与 node 所在目录，确保 codebuddy/workbuddy 主名缺席
    process.env.PATH = `${cbcBinDir}${path.delimiter}${path.dirname(process.execPath)}`
    process.env.AGENTDECK_WORKBUDDY_DISABLE_FALLBACK = '1'
    const cbcResolved = resolveWorkbuddy()
    ok(!!cbcResolved && /cbc(?:\.cmd)?$/i.test(cbcResolved.origin), `主名缺失时 resolveWorkbuddy 回退 cbc 入口 (${cbcResolved?.origin ?? 'null'})`)
    const cbcProbe = await backend.probe()
    ok(cbcProbe.ok && cbcProbe.detail === 'workbuddy 2.191.3', `cbc 入口 probe 识别版本 (${cbcProbe.detail})`)
    const cbcModels = await listWorkbuddyModels()
    ok(
      cbcModels.models.join(',') === 'cbc-model-a,cbc-model-b',
      `无 product.json 时 listWorkbuddyModels 回退解析 --help 模型清单 (${cbcModels.models.join(',')})`
    )
  } finally {
    for (const key of Object.keys(cbcSavedEnv)) {
      if (cbcSavedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = cbcSavedEnv[key]
    }
    fs.rmSync(cbcHome, { recursive: true, force: true })
  }
} finally {
  process.env.PATH = origPath
  for (const key of Object.keys(savedEnv)) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

if (failures) {
  console.error(`\n❌ WORKBUDDY SMOKE FAILED (${failures})`)
  process.exit(1)
}
console.log('\n✅ WORKBUDDY SMOKE PASSED')
