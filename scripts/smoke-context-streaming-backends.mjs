// 流式协议三后端（Claude / Antigravity / OpenCode）实时上下文窗口监测 + 原生压缩的离线冒烟：
// 假 CLI 垫片注入临时 PATH + mock fetch，零网络、零密钥、零真实付费模型。覆盖：
// 1. Claude：主会话 assistant usage 实时上报（过滤 subagent parent_tool_use_id）、
//    compact_boundary 压缩事件、result.modelUsage.contextWindow 精准上限、
//    compactSession / session.compact 走 `--resume` + stdin `/compact`；
// 2. Antigravity：step_update 多步 input_tokens + cache_read_tokens + output_tokens 实时上报、
//    result 无 step 时兜底、agy-transcript 解析 model 字段；
// 3. OpenCode CLI & server：step-finish 实时上报、providerContextLimits 精准上限（404 回退 / 静默失败）、
//    session.compacted 压缩事件、session.compact() 调 /summarize、顶层包装器 compactSession 复用 sidecar。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const root = path.resolve(import.meta.dirname, '..')
const outfile = (name) => path.join(root, 'out', name)
const bundle = async (entry, name) => {
  await build({
    entryPoints: [path.join(root, entry)],
    outfile: outfile(name),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent'
  })
}
await bundle('src/main/backends/claude.ts', 'smoke-ctx-claude.cjs')
await bundle('src/main/backends/agy.ts', 'smoke-ctx-agy.cjs')
await bundle('src/main/backends/agy-transcript.ts', 'smoke-ctx-agy-transcript.cjs')
await bundle('src/main/backends/opencode.ts', 'smoke-ctx-opencode.cjs')
await bundle('src/main/backends/opencode-server.ts', 'smoke-ctx-opencode-server.cjs')

const { createClaudeBackend } = await import(pathToFileURL(outfile('smoke-ctx-claude.cjs')).href)
const { createAgyBackend } = await import(pathToFileURL(outfile('smoke-ctx-agy.cjs')).href)
const { parseTranscriptRow, readAgyTranscriptRecordsAfter } = await import(pathToFileURL(outfile('smoke-ctx-agy-transcript.cjs')).href)
const { createOpencodeBackend } = await import(pathToFileURL(outfile('smoke-ctx-opencode.cjs')).href)
const { createOpencodeServerBackend, OpencodeServerClient } = await import(pathToFileURL(outfile('smoke-ctx-opencode-server.cjs')).href)

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}
const withTimeout = (promise, ms, label) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超时（${ms}ms 未收口）`)), ms))
  ])

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ctx-smoke-'))

// === 假 CLI 垫片（与 npm 全局安装一致的 .cmd / bin 布局） ===
const fakeBinDir = path.join(tmpRoot, 'bin')
const fakePkgDir = path.join(fakeBinDir, 'node_modules', 'fake-ctx-cli')
fs.mkdirSync(fakePkgDir, { recursive: true })

const claudeScript = `
const fs = require('node:fs')
const args = process.argv.slice(2)
const chunks = []
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  const stdin = chunks.join('')
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
  const logFile = process.env.FAKE_CLAUDE_CTX_LOG
  const envKeys = ['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT']
  const env = Object.fromEntries(envKeys.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]))
  env.fixtureConnection = process.env.ANTHROPIC_BASE_URL === 'http://fake.invalid' && process.env.ANTHROPIC_AUTH_TOKEN === 'fake-key'
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ args, stdin, env }) + '\\n')
  const framesAt = stdin.indexOf('FRAMES:')
  if (framesAt >= 0) {
    for (const frame of JSON.parse(stdin.slice(framesAt + 7))) emit(frame)
    process.exitCode = 0
    return
  }
  if (stdin.trim().indexOf('/compact') === 0) {
    const arg = stdin.trim().slice('/compact'.length).trim()
    if (arg === 'NO_BOUNDARY') {
      emit({ type: 'result', subtype: 'success', is_error: false, result: 'noop', usage: { input_tokens: 40, output_tokens: 5 }, modelUsage: { 'claude-opus-4-6': { contextWindow: 1000000 } } })
      process.exitCode = 0
      return
    }
    if (arg === 'NONZERO_EXIT') {
      emit({ type: 'system', subtype: 'compact_boundary', session_id: 'ses_ctx_claude_c' })
      emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-opus-4-6', content: [{ type: 'text', text: 'partial' }], usage: { input_tokens: 40, output_tokens: 5 } } })
      emit({ type: 'result', subtype: 'success', is_error: false, result: 'partial', usage: { input_tokens: 40, output_tokens: 5 }, modelUsage: { 'claude-opus-4-6': { contextWindow: 1000000 } } })
      process.exitCode = 2
      return
    }
    if (arg === 'STATUS_FAILED') {
      emit({ type: 'system', subtype: 'status', status: 'compacting', session_id: 'ses_ctx_claude_c' })
      emit({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'rate limited', session_id: 'ses_ctx_claude_c' })
      emit({ type: 'result', subtype: 'success', is_error: false, result: '', modelUsage: { 'claude-opus-4-6': { contextWindow: 1000000 } } })
      process.exitCode = 0
      return
    }
    emit({ type: 'system', subtype: 'status', status: 'compacting', session_id: 'ses_ctx_claude_c' })
    emit({ type: 'system', subtype: 'compact_boundary', session_id: 'ses_ctx_claude_c', compact_metadata: { trigger: 'manual' } })
    emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-opus-4-6', content: [{ type: 'text', text: 'compacted' }], usage: { input_tokens: 40, output_tokens: 5, cache_read_input_tokens: 70, cache_creation_input_tokens: 0 } } })
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'compacted', usage: { input_tokens: 40, output_tokens: 5 }, modelUsage: { 'claude-opus-4-6': { contextWindow: 1000000 } } })
    return
  }
  if (stdin === 'CTX_CLAUDE_357') {
    // Claude 2.1.357 真实捕获形态：init 报 deepseek-flash[1m]、assistant 两步只报裸基名且 output_tokens 恒 0、
    // 真实输出只在 result.usage；modelUsage 首条是 haiku 子代理 200k、deepseek-flash[1m] 1M 在第二条
    emit({ type: 'system', subtype: 'init', session_id: 'ses_ctx_claude_357', claude_code_version: '2.1.357', model: 'deepseek-flash[1m]' })
    emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'deepseek-flash', content: [{ type: 'text', text: 'step one' }], usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 } } })
    emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'deepseek-flash', content: [{ type: 'text', text: 'step two' }], usage: { input_tokens: 200, output_tokens: 0, cache_read_input_tokens: 60, cache_creation_input_tokens: 10 } } })
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'V357_OK', num_turns: 2, usage: { input_tokens: 300, output_tokens: 175, cache_read_input_tokens: 90, cache_creation_input_tokens: 15, output_tokens_details: { thinking_tokens: 60 } }, modelUsage: { 'claude-haiku-4': { contextWindow: 200000 }, 'deepseek-flash[1m]': { contextWindow: 1000000 } } })
    process.exitCode = 0
    return
  }
  if (stdin === 'CTX_CLAUDE_357_MISMATCH') {
    // activeModel 与 modelUsage 全部条目基名均不匹配且多条目 → 绝不盲取首条窗口
    emit({ type: 'system', subtype: 'init', session_id: 'ses_ctx_claude_mm', claude_code_version: '2.1.357', model: 'deepseek-flash[2m]' })
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'MM_OK', num_turns: 1, usage: { input_tokens: 20, output_tokens: 3 }, modelUsage: { 'claude-haiku-4': { contextWindow: 200000 }, 'claude-sonnet-5': { contextWindow: 500000 } } })
    process.exitCode = 0
    return
  }
  if (stdin === 'CTX_CLAUDE_MULTI_NO_ASSISTANT') {
    // 多步回合（num_turns 3）无 assistant usage：result.usage 是跨步求和，绝不虚报 usedTokens
    emit({ type: 'system', subtype: 'init', session_id: 'ses_ctx_claude_multi', claude_code_version: '2.1.357', model: 'claude-opus-4-6' })
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'MULTI_OK', num_turns: 3, usage: { input_tokens: 900, output_tokens: 150, cache_read_input_tokens: 600, cache_creation_input_tokens: 0 }, modelUsage: { 'claude-opus-4-6': { contextWindow: 1000000 } } })
    process.exitCode = 0
    return
  }
  emit({ type: 'system', subtype: 'init', session_id: 'ses_ctx_claude', claude_code_version: '2.1.286', model: 'claude-opus-4-6' })
  emit({ type: 'system', subtype: 'status', status: 'compacting', session_id: 'ses_ctx_claude' })
  emit({ type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-opus-4-6', content: [{ type: 'text', text: 'MAIN_CTX_OK' }], usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 } } })
  emit({ type: 'assistant', parent_tool_use_id: 'toolu_sub_1', message: { model: 'claude-haiku-4', content: [{ type: 'text', text: 'SUBAGENT_NOISE' }], usage: { input_tokens: 900, output_tokens: 90, cache_read_input_tokens: 90, cache_creation_input_tokens: 0 } } })
  emit({ type: 'system', subtype: 'compact_boundary', session_id: 'ses_ctx_claude' })
  emit({ type: 'system', subtype: 'compact_boundary', session_id: 'ses_ctx_claude', compact_metadata: { trigger: 'manual' } })
  emit({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'summary timeout', session_id: 'ses_ctx_claude' })
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'MAIN_CTX_OK', usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 5 }, modelUsage: { 'claude-haiku-4': { contextWindow: 200000 }, 'claude-opus-4-6': { contextWindow: 1000000 } } })
  process.exitCode = 0
})
`

const agyScript = `
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
if (args.indexOf('--version') >= 0) {
  process.stdout.write('1.5.30\\n')
  process.exitCode = 0
  return
}
const chunks = []
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  let prompt = ''
  try { prompt = JSON.parse(chunks.join('').trim()).message.content || '' } catch {}
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
  if (prompt === 'CTX_AGY_CHECKPOINT') {
    emit({ event: 'init', conversation_id: 'conv-ctx-ckpt', init: { model: 'gemini-4-neon-high' } })
    emit({ event: 'step_update', step_update: { conversation_id: 'conv-ctx-ckpt', step_index: 1, step_type: 'agent_response', state: 'DONE', usage: { input_tokens: 500, output_tokens: 50, cache_read_tokens: 499500, total_tokens: 500050 } } })
    emit({ event: 'step_update', step_update: { conversation_id: 'conv-ctx-ckpt', step_index: 2, step_type: 'checkpoint', state: 'ACTIVE' } })
    emit({ event: 'step_update', step_update: { conversation_id: 'conv-ctx-ckpt', step_index: 2, step_type: 'checkpoint', state: 'ACTIVE' } })
    emit({ event: 'step_update', step_update: { conversation_id: 'conv-ctx-ckpt', step_index: 2, step_type: 'checkpoint', state: 'DONE', usage: { input_tokens: 490000, output_tokens: 800, cache_read_tokens: 10000, total_tokens: 500800 } } })
    emit({ event: 'step_update', step_update: { conversation_id: 'conv-ctx-ckpt', step_index: 2, step_type: 'checkpoint', state: 'DONE', usage: { input_tokens: 490000, output_tokens: 800, cache_read_tokens: 10000, total_tokens: 500800 } } })
    emit({ event: 'step_update', step_update: { conversation_id: 'conv-ctx-ckpt', step_index: 3, step_type: 'agent_response', state: 'DONE', text_delta: 'CKPT_OK', usage: { input_tokens: 1000, output_tokens: 100, cache_read_tokens: 19000, total_tokens: 20100 } } })
    emit({ event: 'result', result: { conversation_id: 'conv-ctx-ckpt', status: 'SUCCESS', response: 'CKPT_OK', duration_seconds: 0.2, num_turns: 1 } })
    process.exitCode = 0
    return
  }
  if (prompt === 'CTX_AGY_TRANSCRIPT_CKPT') {
    const cid = 'conv-ctx-hol-ckpt'
    const dir = path.join(process.env.AGENTDECK_AGY_BRAIN_DIR, cid, '.system_generated', 'logs')
    fs.mkdirSync(dir, { recursive: true })
    emit({ event: 'init', conversation_id: cid, init: { model: 'gemini-4-neon-high' } })
    emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo wait' } } } })
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 2, type: 'CHECKPOINT', status: 'DONE', input_tokens: 450000, cache_read_tokens: 50000, output_tokens: 500, total_tokens: 500500 }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'HOL_CKPT_OK', model: 'gemini-4-neon-high', input_tokens: 500, cache_read_tokens: 14500, output_tokens: 100, total_tokens: 15100 })
    ].join('\\n'), 'utf8')
    setTimeout(() => {
      emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { name: 'run_command', output: 'ok' } } })
      emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 2, step_type: 'checkpoint', state: 'DONE', usage: { input_tokens: 450000, cache_read_tokens: 50000, output_tokens: 500, total_tokens: 500500 } } })
      emit({ event: 'step_update', step_update: { conversation_id: cid, step_index: 3, step_type: 'agent_response', state: 'DONE', text_delta: 'HOL_CKPT_OK', usage: { input_tokens: 500, cache_read_tokens: 14500, output_tokens: 100, total_tokens: 15100 } } })
      emit({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'HOL_CKPT_OK', duration_seconds: 0.2, num_turns: 1 } })
      process.exitCode = 0
    }, 180)
    return
  }
  if (prompt === 'CTX_AGY_RESUME_NO_STEPS') {
    // --resume 会话实测形态：无 step_update.usage，result.usage 是跨回合全会话累计 → 不兜底上报
    emit({ event: 'init', conversation_id: 'conv-ctx-resume', init: { model: 'gemini-4-neon-high' } })
    emit({ event: 'result', result: { conversation_id: 'conv-ctx-resume', status: 'SUCCESS', response: 'RESUME_OK', duration_seconds: 0.1, num_turns: 1, usage: { input_tokens: 500000, output_tokens: 3000, cache_read_tokens: 0, total_tokens: 503000 } } })
    process.exitCode = 0
    return
  }
  emit({ event: 'init', conversation_id: 'conv-ctx-1', init: { model: 'gemini-4-neon-high' } })
  emit({ event: 'step_update', step_update: { conversation_id: 'conv-ctx-1', step_index: 1, step_type: 'agent_response', state: 'DONE', usage: { input_tokens: 100, output_tokens: 50, thinking_tokens: 10, cache_read_tokens: 900, total_tokens: 1060 } } })
  emit({ event: 'step_update', step_update: { conversation_id: 'conv-ctx-1', step_index: 2, step_type: 'agent_response', state: 'DONE', text_delta: 'AGY_CTX_OK', usage: { input_tokens: 20, output_tokens: 30, thinking_tokens: 0, cache_read_tokens: 1980, total_tokens: 2030 } } })
  emit({ event: 'result', result: { conversation_id: 'conv-ctx-1', status: 'SUCCESS', response: 'AGY_CTX_OK', duration_seconds: 0.1, num_turns: 1, usage: { input_tokens: 120, output_tokens: 80, thinking_tokens: 10, cache_read_tokens: 2880, total_tokens: 3090 } } })
  process.exitCode = 0
})
`

const opencodeScript = `
const chunks = []
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
  emit({ type: 'step_start', sessionID: 'ses_cli_ctx' })
  emit({ type: 'step_finish', sessionID: 'ses_cli_ctx', part: { id: 'step-1', cost: 0.01, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 10 }, total: 165 } } })
  emit({ type: 'text', sessionID: 'ses_cli_ctx', part: { id: 'txt-1', text: 'CLI_CTX_OK' } })
  emit({ type: 'compaction', sessionID: 'ses_cli_ctx' })
  process.exitCode = 0
})
`

for (const [name, script] of [['claude', claudeScript], ['agy', agyScript], ['opencode', opencodeScript]]) {
  fs.writeFileSync(path.join(fakePkgDir, name + '.js'), '#!/usr/bin/env node\n' + script + '\n', 'utf8')
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(fakeBinDir, name + '.cmd'), '@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-ctx-cli\\' + name + '.js" %*\r\n', 'utf8')
  } else {
    const shim = path.join(fakeBinDir, name)
    fs.writeFileSync(shim, '#!/bin/sh\nexec node "' + path.join(fakePkgDir, name + '.js') + '" "$@"\n', { mode: 0o755 })
  }
}
const origPath = process.env.PATH
process.env.PATH = `${fakeBinDir}${path.delimiter}${origPath ?? ''}`
const claudeLogFile = path.join(tmpRoot, 'claude-calls.jsonl')
process.env.FAKE_CLAUDE_CTX_LOG = claudeLogFile

const readClaudeCalls = () => {
  try {
    return fs.readFileSync(claudeLogFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

try {
  // ============================================================
  console.log('Claude Code：assistant usage / compact_boundary / modelUsage / compactSession')
  // ============================================================
  const claude = createClaudeBackend()
  ok(claude.supportsCompact === true, 'AgentBackend 声明 supportsCompact')
  const claudeUsage = []
  const claudeEvents = []
  const claudeTimeline = []
  const claudeSession = await withTimeout(claude.start({
    prompt: 'CTX_PLAIN',
    workdir: tmpRoot,
    mode: 'yolo',
    events: {
      onEvent: (e) => claudeEvents.push(e),
      onContextUsage: (u) => { claudeUsage.push(u); claudeTimeline.push('usage') },
      onTurnEnd: () => claudeTimeline.push('end')
    }
  }), 8000, 'Claude 首回合')

  const mainUsage = claudeUsage.find((u) => u.usedTokens === 155 && u.model === 'claude-opus-4-6')
  ok(!!mainUsage, '主会话 assistant 实时上报上下文占用')
  ok(
    mainUsage?.inputTokens === 135 && mainUsage?.cacheReadTokens === 30
      && mainUsage?.cacheWriteTokens === 5 && mainUsage?.outputTokens === 20,
    'Anthropic 独占口径：totalInput = input_tokens + cache_read + cache_creation'
  )
  ok(
    !claudeUsage.some((u) => u.usedTokens === 1080 || u.inputTokens === 990 || u.model === 'claude-haiku-4'),
    '过滤 subagent（parent_tool_use_id）的 usage，不污染主会话上下文'
  )
  ok(claudeUsage.some((u) => u.compactEvent === true && u.model === 'claude-opus-4-6'), 'compact_boundary → compactEvent 压缩事件')
  ok(
    claudeEvents.some((e) => e.kind === 'status' && String(e.text).includes('正在压缩会话上下文')),
    'system/status(compacting) 发出压缩进行中状态行'
  )
  ok(
    claudeEvents.some((e) => e.kind === 'status' && String(e.text).includes('已自动压缩会话上下文')),
    'compact_boundary（缺省 trigger）发出自动压缩状态行'
  )
  ok(
    claudeEvents.some((e) => e.kind === 'status' && String(e.text).includes('已手动压缩会话上下文')),
    'compact_boundary（trigger: manual）发出手动压缩状态行'
  )
  ok(
    claudeEvents.some((e) => e.kind === 'status' && String(e.text).includes('上下文压缩失败：summary timeout')),
    'system/status(compact_result: failed) 透出失败原因状态行'
  )
  const windowPatch = claudeUsage.find((u) => u.maxTokensSource === 'provider')
  ok(
    windowPatch?.maxTokens === 1000000 && windowPatch?.model === 'claude-opus-4-6',
    'result.modelUsage.contextWindow 优先精确命中 activeModel（而非首条 haiku 200k）'
  )
  ok(claudeTimeline[claudeTimeline.length - 1] === 'end' && claudeTimeline.indexOf('usage') >= 0, 'usage 实时上报先于回合收口')

  // session.compact（空闲会话 / 带指令）
  const sessionCompact = await withTimeout(claudeSession.compact('折叠日志细节'), 8000, 'Claude session.compact')
  ok(sessionCompact.ok === true, 'BackendSession.compact 返回成功回执')
  ok(sessionCompact.contextUsage?.maxTokens === 1000000, 'session.compact 回执带 provider 窗口上限')
  await claudeSession.close()

  // compactSession（离线 / 跨连接，指令裁剪后拼到 /compact）
  const compactUsage = []
  const compactRes = await withTimeout(claude.compactSession({
    sessionId: 'ses_ctx_claude_resume',
    workdir: tmpRoot,
    model: 'claude-opus-4-6',
    instructions: '  保留关键结论  ',
    onContextUsage: (u) => compactUsage.push(u)
  }), 8000, 'Claude compactSession')
  ok(compactRes.ok === true && compactRes.contextUsage?.compactEvent === true, 'compactSession 返回 ok + compactEvent')
  ok(compactRes.contextUsage?.maxTokens === 1000000 && compactRes.contextUsage?.maxTokensSource === 'provider', 'compactSession 回执带 modelUsage.contextWindow')
  ok(compactUsage.some((u) => u.compactEvent === true), 'compactSession 实时回调 onContextUsage')
  ok(
    compactUsage.some((u) => u.usedTokens === 115 && u.inputTokens === 110 && u.outputTokens === 5),
    'compactSession 解析 assistant usage（40+70+5=115）'
  )

  const compactCalls = readClaudeCalls().filter((call) => call.stdin.trim().startsWith('/compact'))
  const resumeCall = compactCalls.find((call) => {
    const idx = call.args.indexOf('--resume')
    return idx >= 0 && call.args[idx + 1] === 'ses_ctx_claude_resume'
  })
  ok(!!resumeCall, 'compactSession 用 `--resume <sessionId>` 恢复原会话')
  ok(resumeCall?.stdin === '/compact 保留关键结论', 'compactSession 指令裁剪后拼成 `/compact <instructions>`')
  ok(compactCalls.some((call) => call.stdin === '/compact 折叠日志细节'), 'session.compact 投递 `/compact <instructions>`')
  const plainCompact = await withTimeout(claude.compactSession({ sessionId: 'ses_ctx_claude_plain', workdir: tmpRoot }), 8000, 'Claude 裸 /compact')
  ok(plainCompact.ok === true, '无指令 compactSession 仍返回成功回执')
  ok(readClaudeCalls().some((call) => call.stdin === '/compact'), '无指令时投递裸 `/compact`')

  const noBoundary = await withTimeout(claude.compactSession({ sessionId: 'ses_ctx_claude_nb', workdir: tmpRoot, instructions: 'NO_BOUNDARY' }), 8000, 'Claude 无边界')
  ok(noBoundary.ok === false && /compact_boundary/.test(noBoundary.error ?? ''), 'compactSession 仅回 modelUsage 无 compact_boundary 时判失败')
  const nonZero = await withTimeout(claude.compactSession({ sessionId: 'ses_ctx_claude_nz', workdir: tmpRoot, instructions: 'NONZERO_EXIT' }), 8000, 'Claude 非零退出')
  ok(nonZero.ok === false && /code=2/.test(nonZero.error ?? ''), 'compactSession 非零退出即使收到边界与用量也判失败')
  const statusFail = await withTimeout(claude.compactSession({ sessionId: 'ses_ctx_claude_sf', workdir: tmpRoot, instructions: 'STATUS_FAILED' }), 8000, 'Claude status failed')
  ok(statusFail.ok === false && /rate limited/.test(statusFail.error ?? ''), 'compactSession 收到 compact_result=failed 时判失败并透出 compact_error')

  // ============================================================
  console.log('Claude 2.1.357：assistant output=0 回填 / 模型窗口后缀匹配 / 多步聚合兜底收紧')
  // ============================================================
  const v357Usage = []
  const v357Session = await withTimeout(claude.start({
    prompt: 'CTX_CLAUDE_357',
    workdir: tmpRoot,
    mode: 'yolo',
    events: { onEvent: () => {}, onContextUsage: (u) => v357Usage.push(u), onTurnEnd: () => {} }
  }), 8000, 'Claude 2.1.357 回合')
  await v357Session.close()
  ok(
    v357Usage.some((u) => u.usedTokens === 135 && u.outputTokens === 0)
      && v357Usage.some((u) => u.usedTokens === 270 && u.outputTokens === 0),
    '2.1.357 两步 assistant usage 实时上报（output_tokens 恒 0 仍按 input+cache 上报）'
  )
  ok(
    !v357Usage.some((u) => u.outputTokens === 175 || u.usedTokens === 445),
    '多步回合（num_turns 2）不把跨步求和 output=175 加到末步输入上'
  )
  const v357Window = v357Usage.find((u) => u.maxTokensSource === 'provider')
  ok(
    v357Window?.maxTokens === 1000000 && v357Window?.model === 'deepseek-flash[1m]',
    'modelUsage 精确命中 deepseek-flash[1m]（1M），不误取首条 haiku 200k'
  )
  ok(!v357Usage.some((u) => u.aggregateFallback === true), '已有 assistant usage 时不触发 result.usage 聚合兜底')

  const mmUsage = []
  const mmSession = await withTimeout(claude.start({
    prompt: 'CTX_CLAUDE_357_MISMATCH',
    workdir: tmpRoot,
    mode: 'yolo',
    events: { onEvent: () => {}, onContextUsage: (u) => mmUsage.push(u), onTurnEnd: () => {} }
  }), 8000, 'Claude 窗口失配回合')
  await mmSession.close()
  ok(
    !mmUsage.some((u) => u.maxTokensSource === 'provider'),
    'modelUsage 多条目均不匹配 activeModel 时不盲取首条窗口（不发 provider 上限）'
  )
  ok(
    mmUsage.some((u) => u.aggregateFallback === true && u.usedTokens === 23),
    '单步无 assistant usage 时 result.usage 聚合兜底保留（aggregateFallback + usedTokens 23）'
  )

  const multiUsage = []
  const multiSession = await withTimeout(claude.start({
    prompt: 'CTX_CLAUDE_MULTI_NO_ASSISTANT',
    workdir: tmpRoot,
    mode: 'yolo',
    events: { onEvent: () => {}, onContextUsage: (u) => multiUsage.push(u), onTurnEnd: () => {} }
  }), 8000, 'Claude 多步无 assistant usage 回合')
  await multiSession.close()
  ok(
    !multiUsage.some((u) => u.usedTokens === 1650) && !multiUsage.some((u) => u.aggregateFallback === true),
    'num_turns 3 的跨步求和 result.usage（usedTokens 1650）不上报，多步禁用聚合兜底'
  )
  ok(
    multiUsage.some((u) => u.maxTokens === 1000000 && u.maxTokensSource === 'provider'),
    '多步回合仍上报 modelUsage 窗口上限'
  )

  // ============================================================
  console.log('Claude 探针边界：单步回填 / 唯一不匹配窗口 / 压缩边界 / 子代理帧')
  // ============================================================
  const init = (model) => ({ type: 'system', subtype: 'init', session_id: 'ses_ctx_frames', model })
  const step = (id, input, extra = {}) => ({ type: 'assistant', parent_tool_use_id: null, message: { id, model: 'deepseek-flash', content: [], usage: { input_tokens: input, output_tokens: 0 } }, ...extra })
  const done = (numTurns, extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: 'OK', num_turns: numTurns, usage: { input_tokens: 500, output_tokens: 175, output_tokens_details: { thinking_tokens: 60 } }, ...extra })
  const boundary = { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto' } }
  const haikuOnly = { modelUsage: { 'claude-haiku-4': { contextWindow: 200000 } } }
  const runFrames = async (frames, startOpts = {}) => {
    const usage = []
    const session = await withTimeout(claude.start({
      prompt: 'FRAMES:' + JSON.stringify(frames),
      workdir: tmpRoot,
      mode: 'yolo',
      ...startOpts,
      events: { onEvent: () => {}, onContextUsage: (u) => usage.push(u), onTurnEnd: () => {} }
    }), 8000, 'Claude 帧脚本回合')
    await session.close()
    return usage
  }

  const single = await runFrames([init('deepseek-flash[1m]'), step('m1', 270), step('m1', 270), done(1)])
  const singlePatch = single.find((u) => u.outputTokens === 175)
  ok(
    singlePatch?.usedTokens === 445 && singlePatch?.reasoningTokens === 60 && singlePatch?.model === 'deepseek-flash[1m]',
    '单步（同一 message.id 分多帧）仍回填真实输出与思考量，保留 [1m] 后缀'
  )
  const twoIds = await runFrames([init('deepseek-flash'), step('m1', 100), step('m2', 200), done(1)])
  ok(!twoIds.some((u) => u.outputTokens === 175), '两个主会话请求时即使 num_turns=1 也不回填')

  const sole = await runFrames([init('deepseek-flash[1m]'), step('m1', 828000), done(1, haikuOnly)])
  ok(!sole.some((u) => u.maxTokensSource === 'provider'), '已知活跃模型时唯一但不匹配的 haiku 200k 窗口不被借用（828k/1M）')

  const midCompact = await runFrames([init('deepseek-flash'), step('m1', 190000), boundary, done(1)])
  const afterBoundary = midCompact.slice(midCompact.findIndex((u) => u.compactEvent === true))
  ok(
    afterBoundary.length === 1 && afterBoundary[0].usedTokens === undefined,
    '压缩边界后无新采样：旧 assistant 快照与 result.usage 都不回写占用'
  )
  const earlyCompact = await runFrames([init('deepseek-flash'), boundary, done(1)])
  ok(!earlyCompact.some((u) => u.usedTokens !== undefined), '压缩过的回合不走 result.usage 聚合兜底')
  const resampled = await runFrames([init('deepseek-flash'), step('m1', 190000), boundary, step('m2', 40000), done(2)])
  ok(resampled.filter((u) => u.usedTokens !== undefined).at(-1)?.usedTokens === 40000, '压缩后的新请求正常刷新占用')

  const side = { parent_tool_use_id: 'toolu_sub' }
  const sidechain = await runFrames([
    init('deepseek-flash[1m]'),
    { ...init('claude-haiku-4'), ...side },
    step('m1', 100),
    { ...boundary, ...side },
    { type: 'assistant', parent_tool_use_id: null, message: { model: '<synthetic>', content: [], usage: { input_tokens: 0, output_tokens: 0 } } },
    done(1, { modelUsage: { 'claude-haiku-4': { contextWindow: 200000 }, 'deepseek-flash[1m]': { contextWindow: 1000000 } } })
  ])
  ok(
    !sidechain.some((u) => u.compactEvent === true || u.model === 'claude-haiku-4' || u.model === '<synthetic>')
      && sidechain.some((u) => u.maxTokens === 1000000) && sidechain.some((u) => u.usedTokens === 275),
    '子代理 init/压缩帧与 <synthetic> 帧不污染主会话模型、压缩计数与回填'
  )

  const staleReceipt = await withTimeout(claude.compactSession({
    sessionId: 'ses_ctx_stale',
    workdir: tmpRoot,
    instructions: 'FRAMES:' + JSON.stringify([init('deepseek-flash[1m]'), step('m1', 828000), { ...boundary, ...side }, boundary, done(1, haikuOnly)])
  }), 8000, 'Claude 压缩旧快照')
  ok(
    staleReceipt.ok === true && staleReceipt.contextUsage?.compactEvent === true
      && staleReceipt.contextUsage?.usedTokens === undefined && staleReceipt.contextUsage?.inputTokens === undefined
      && staleReceipt.contextUsage?.maxTokens === undefined,
    '手动压缩回执不带压缩前占用、result.usage 回填或不匹配窗口'
  )

  // ============================================================
  console.log('Claude 自动压缩：仅进程 env 覆盖')
  // ============================================================
  const envKeys = ['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT']
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]))
  for (const k of envKeys) delete process.env[k]
  const envOf = async (autoCompact) => {
    const before = readClaudeCalls().length
    const session = await withTimeout(claude.start({
      prompt: 'CTX_PLAIN',
      workdir: tmpRoot,
      mode: 'yolo',
      connection: { name: 'fake', baseURL: 'http://fake.invalid', apiKey: 'fake-key' },
      ...(autoCompact ? { autoCompact } : {}),
      events: { onEvent: () => {}, onTurnEnd: () => {} }
    }), 8000, 'Claude env 回合')
    await withTimeout(session.send('CTX_PLAIN'), 8000, 'Claude env 续聊')
    await withTimeout(session.compact(), 8000, 'Claude env 压缩')
    await session.close()
    return readClaudeCalls().slice(before).map((call) => call.env)
  }
  try {
    const every = (envs, check) => envs.length === 3 && envs.every(check)
    const connected = (env) => env.fixtureConnection && env.DISABLE_COMPACT === undefined
    ok(every(await envOf(), (env) => connected(env) && env.DISABLE_AUTO_COMPACT === undefined && env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE === undefined), '缺省不注入（首回合/续聊/压缩）')
    ok(every(await envOf({ mode: 'on', threshold: 72 }), (env) => connected(env) && env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE === '72' && env.DISABLE_AUTO_COMPACT === undefined), 'on → CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=72，保留连接 env')
    ok(every(await envOf({ mode: 'off' }), (env) => connected(env) && env.DISABLE_AUTO_COMPACT === '1' && env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE === undefined), 'off → DISABLE_AUTO_COMPACT=1，不设 DISABLE_COMPACT')
    process.env.DISABLE_AUTO_COMPACT = '1'
    ok(every(await envOf({ mode: 'on', threshold: 72 }), (env) => env.DISABLE_AUTO_COMPACT === ''), '显式 on 时子进程内置空继承的 DISABLE_AUTO_COMPACT')
    ok(process.env.DISABLE_AUTO_COMPACT === '1', '不改主进程环境')
  } finally {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  }

  // ============================================================
  console.log('Antigravity：step_update 多步实时上报 + transcript model 解析')
  // ============================================================
  const agy = createAgyBackend()
  const agyUsage = []
  const agyTimeline = []
  const agySession = await withTimeout(agy.start({
    prompt: 'CTX_AGY',
    workdir: tmpRoot,
    mode: 'yolo',
    events: {
      onEvent: () => {},
      onContextUsage: (u) => { agyUsage.push(u); agyTimeline.push(`ctx:${u.usedTokens}`) },
      onTurnEnd: () => agyTimeline.push('end')
    }
  }), 8000, 'Agy 回合')
  ok(agyUsage.length === 2, '每步各上报一次（result 不再重复兜底）')
  ok(
    agyUsage[0]?.usedTokens === 1050 && agyUsage[0]?.inputTokens === 1000
      && agyUsage[0]?.cacheReadTokens === 900 && agyUsage[0]?.outputTokens === 50
      && agyUsage[0]?.reasoningTokens === 10,
    '第 1 步：input + cache_read + output 累加，thinking → reasoningTokens'
  )
  ok(
    agyUsage[1]?.usedTokens === 2030 && agyUsage[1]?.inputTokens === 2000
      && agyUsage[1]?.model === 'gemini-4-neon-high' && agyUsage[1]?.reasoningTokens === undefined,
    '第 2 步：多步实时累加，thinking=0 时不带 reasoningTokens'
  )
  ok(agyTimeline[agyTimeline.length - 1] === 'end' && agyTimeline[0] === 'ctx:1050', 'step_update 实时上报先于 result 收口')
  await agySession.close()

  const resumeUsage = []
  const resumeCtxSession = await withTimeout(agy.start({
    prompt: 'CTX_AGY_RESUME_NO_STEPS',
    workdir: tmpRoot,
    mode: 'yolo',
    resumeSessionId: 'conv-ctx-resume',
    events: { onEvent: () => {}, onContextUsage: (u) => resumeUsage.push(u), onTurnEnd: () => {} }
  }), 8000, 'Agy resume 回合')
  ok(resumeCtxSession.sessionId === 'conv-ctx-resume', '--resume 会话沿用 conversationId')
  ok(
    resumeUsage.length === 0,
    'resume 无 step_update.usage 时不把跨回合全会话累计的 result.usage 上报为上下文占用'
  )
  await resumeCtxSession.close()

  const brainDir = path.join(tmpRoot, 'agy-brain')
  const logsDir = path.join(brainDir, 'ses-ctx-transcript', '.system_generated', 'logs')
  fs.mkdirSync(logsDir, { recursive: true })
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'hello', model: 'gemini-4-neon-high', input_tokens: 12, cache_read_tokens: 3, output_tokens: 4 }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'no model' })
    ].join('\r\n'),
    'utf8'
  )
  process.env.AGENTDECK_AGY_BRAIN_DIR = brainDir
  const transcript = readAgyTranscriptRecordsAfter('ses-ctx-transcript', -1)
  ok(transcript.records.length === 2 && transcript.records[0]?.model === 'gemini-4-neon-high', 'readAgyTranscriptRecordsAfter 解析 model 字段')
  ok(transcript.records[1]?.model === undefined, '缺省 model 不注入空字符串')
  const directRow = parseTranscriptRow(JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'Gemini 4 Neon (High)' }))
  ok(directRow?.model === 'Gemini 4 Neon (High)', 'parseTranscriptRow 直读 model')

  // checkpoint 步骤监控 + 严禁把压缩前 usage 错报成 usedTokens
  const ckptEvents = []
  const ckptUsage = []
  const ckptSession = await withTimeout(agy.start({
    prompt: 'CTX_AGY_CHECKPOINT',
    workdir: tmpRoot,
    mode: 'yolo',
    events: {
      onEvent: (e) => ckptEvents.push(e),
      onContextUsage: (u) => ckptUsage.push(u),
      onTurnEnd: () => {}
    }
  }), 8000, 'Agy checkpoint 回合')
  ok(
    ckptEvents.filter((e) => e.kind === 'status' && e.text === '✦ Agy 正在压缩会话上下文…').length === 1,
    'checkpoint 非终态按 step_index 去重发出压缩中状态'
  )
  ok(
    ckptEvents.filter((e) => e.kind === 'status' && e.text === '✦ Agy 已压缩会话上下文').length === 1,
    'checkpoint DONE 按 step_index 去重发出压缩完成状态'
  )
  const ckptCompactPatch = ckptUsage.find((u) => u.compactEvent === true)
  ok(
    ckptUsage.filter((u) => u.compactEvent === true).length === 1 && ckptCompactPatch?.usedTokens === undefined && ckptCompactPatch?.model === 'gemini-4-neon-high',
    'checkpoint DONE 只上报 compactEvent: true（不携带 usedTokens）'
  )
  ok(
    !ckptUsage.some((u) => u.usedTokens === 500800 || u.usedTokens === 500000),
    'checkpoint 压缩前 500k 摘要输入绝不覆盖 usedTokens'
  )
  ok(
    ckptUsage.length === 3 && ckptUsage[0]?.usedTokens === 500050 && ckptUsage[1]?.compactEvent === true && ckptUsage[2]?.usedTokens === 20100,
    'checkpoint 之后由下一条 agent_response 刷新压缩后 usedTokens'
  )
  const ckptUsageEvt = ckptEvents.find((e) => e.kind === 'usage')
  ok(
    ckptUsageEvt?.data?.totalTokens === 520150,
    'checkpoint 不计入 stepUsages（不虚增本轮计费汇总）'
  )
  await ckptSession.close()

  // transcript 旁路 CHECKPOINT DONE 去重与 usage 隔离
  const prevHolProbe = process.env.AGENTDECK_AGY_HOL_PROBE_MS
  const prevHolPoll = process.env.AGENTDECK_AGY_HOL_POLL_MS
  process.env.AGENTDECK_AGY_HOL_PROBE_MS = '30'
  process.env.AGENTDECK_AGY_HOL_POLL_MS = '30'
  const holEvents = []
  const holUsage = []
  try {
    const holSession = await withTimeout(agy.start({
      prompt: 'CTX_AGY_TRANSCRIPT_CKPT',
      workdir: tmpRoot,
      mode: 'yolo',
      events: {
        onEvent: (e) => holEvents.push(e),
        onContextUsage: (u) => holUsage.push(u),
        onTurnEnd: () => {}
      }
    }), 8000, 'Agy transcript checkpoint 回合')
    ok(
      holEvents.filter((e) => e.kind === 'status' && e.text === '✦ Agy 已压缩会话上下文').length === 1,
      'transcript 旁路遇 CHECKPOINT DONE 发状态且与 stdout 解阻回放按 stepIndex 去重'
    )
    ok(
      holUsage.filter((u) => u.compactEvent === true).length === 1,
      'transcript 旁路与 stdout 对同一 CHECKPOINT 只上报一次 compactEvent'
    )
    ok(
      !holUsage.some((u) => u.usedTokens === 500500 || u.usedTokens === 500000) && holUsage.some((u) => u.usedTokens === 15100),
      'transcript 旁路不把 CHECKPOINT usage 错报成 usedTokens，仅由 PLANNER_RESPONSE 上报 15100'
    )
    await holSession.close()
  } finally {
    if (prevHolProbe === undefined) delete process.env.AGENTDECK_AGY_HOL_PROBE_MS
    else process.env.AGENTDECK_AGY_HOL_PROBE_MS = prevHolProbe
    if (prevHolPoll === undefined) delete process.env.AGENTDECK_AGY_HOL_POLL_MS
    else process.env.AGENTDECK_AGY_HOL_POLL_MS = prevHolPoll
  }

  // ============================================================
  console.log('OpenCode CLI：step_finish 实时上报 + compaction 事件')
  // ============================================================
  const opencode = createOpencodeBackend({ cliOnly: true })
  ok(opencode.supportsCompact === true, '顶层包装器透出 supportsCompact')
  const cliUsage = []
  const cliSession = await withTimeout(opencode.start({
    prompt: 'CTX_CLI',
    workdir: tmpRoot,
    mode: 'build',
    model: 'openai/gpt-5.2',
    events: { onEvent: () => {}, onContextUsage: (u) => cliUsage.push(u), onTurnEnd: () => {} }
  }), 8000, 'OpenCode CLI 回合')
  ok(cliSession.sessionId === 'ses_cli_ctx', 'CLI 回退模式解析 sessionID')
  const cliStep = cliUsage.find((u) => !u.compactEvent)
  ok(
    cliStep?.usedTokens === 165 && cliStep?.inputTokens === 140 && cliStep?.cacheReadTokens === 30
      && cliStep?.cacheWriteTokens === 10 && cliStep?.outputTokens === 20 && cliStep?.reasoningTokens === 5
      && cliStep?.model === 'openai/gpt-5.2',
    'step_finish：totalInput = input + cacheRead + cacheWrite，model 入参兜底'
  )
  ok(cliUsage.some((u) => u.compactEvent === true), 'compaction 行 → compactEvent')
  await cliSession.close()

  // ============================================================
  console.log('OpenCode server：providerContextLimits / session.compacted / session.compact')
  // ============================================================
  const serverSessionId = 'ses-ctx-server'
  const providerPayload = {
    providers: [
      {
        id: 'anthropic',
        models: {
          'claude-sonnet-5': { limit: { context: 500000 } },
          'claude-haiku-4': { limit: { context: 200000 } }
        }
      }
    ]
  }
  const serverCalls = []
  const serverWire = [
    { id: 'm1', type: 'message.updated', properties: { sessionID: serverSessionId, info: { role: 'assistant', providerID: 'anthropic', modelID: 'claude-sonnet-5' }, parts: [] } },
    { id: 'usage1', type: 'message.part.updated', properties: { sessionID: serverSessionId, part: { id: 's1', type: 'step-finish', tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 10 }, total: 165 } } } },
    { id: 'compact1', type: 'session.compacted', properties: { sessionID: serverSessionId } },
    { id: 'text1', type: 'message.part.delta', properties: { sessionID: serverSessionId, field: 'text', delta: 'SERVER_CTX_OK' } },
    { id: 'idle1', type: 'session.idle', properties: { sessionID: serverSessionId } }
  ]
  const serverFetch = async (input, init = {}) => {
    const url = new URL(input)
    const method = init.method ?? 'GET'
    serverCalls.push({ method, path: url.pathname, body: init.body ? JSON.parse(init.body) : undefined })
    if (url.pathname === '/global/health') return new Response(JSON.stringify({ healthy: true, version: '1.14.46' }))
    if (url.pathname === '/config/providers' && method === 'GET') return new Response(JSON.stringify(providerPayload))
    if (url.pathname === '/session' && method === 'POST') return new Response(JSON.stringify({ id: serverSessionId }))
    if (url.pathname === `/session/${serverSessionId}/prompt_async`) return new Response(null, { status: 204 })
    if (url.pathname === `/session/${serverSessionId}/summarize`) return new Response('true')
    if (url.pathname === `/session/${serverSessionId}/message`) return new Response('[]')
    if (url.pathname === `/session/${serverSessionId}` && method === 'DELETE') return new Response('true')
    if (url.pathname === `/session/${serverSessionId}/abort`) return new Response('true')
    if (url.pathname === '/event') {
      const body = serverWire.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')
      await new Promise((resolve) => setTimeout(resolve, 40))
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    }
    throw new Error(`unexpected ${method} ${url.pathname}`)
  }
  const serverBackend = createOpencodeServerBackend({ baseUrl: 'http://ctx-server', fetch: serverFetch })
  ok(serverBackend.supportsCompact === true, 'server 后端声明 supportsCompact')
  const serverUsage = []
  const serverEvents = []
  const serverSession = await withTimeout(serverBackend.start({
    prompt: 'CTX_SERVER',
    workdir: 'D:/smoke',
    mode: 'build',
    events: { onEvent: (e) => serverEvents.push(e), onContextUsage: (u) => serverUsage.push(u), onTurnEnd: () => {} }
  }), 8000, 'OpenCode server 回合')
  const serverStep = serverUsage.find((u) => u.usedTokens === 165)
  ok(
    serverStep?.inputTokens === 140 && serverStep?.cacheReadTokens === 30 && serverStep?.cacheWriteTokens === 10
      && serverStep?.outputTokens === 20 && serverStep?.reasoningTokens === 5,
    'step-finish 实时上报拆分输入/缓存/输出'
  )
  ok(serverStep?.model === 'anthropic/claude-sonnet-5', 'message.updated info 更新 activeModel')
  ok(serverStep?.maxTokens === 500000 && serverStep?.maxTokensSource === 'provider', 'providerContextLimits 精准上限随上报下发')
  ok(serverUsage.some((u) => u.compactEvent === true), 'session.compacted → compactEvent')
  ok(serverEvents.some((e) => e.type === 'session.compacted'), 'session.compacted 仍走既有事件映射')

  const serverCompact = await withTimeout(serverSession.compact(), 5000, 'server session.compact')
  ok(serverCompact.ok === true && serverCompact.contextUsage?.compactEvent === true, 'session.compact 返回 compactEvent 回执')
  const summarizeCall = serverCalls.find((call) => call.method === 'POST' && call.path === `/session/${serverSessionId}/summarize`)
  ok(
    summarizeCall?.body?.providerID === 'anthropic' && summarizeCall?.body?.modelID === 'claude-sonnet-5' && summarizeCall?.body?.model === undefined,
    'session.compact 调 /summarize 并发送顶层 { providerID, modelID }'
  )
  await serverSession.close()

  const limitsClient = new OpencodeServerClient({ baseUrl: 'http://ctx-server', fetch: serverFetch })
  const limits = await limitsClient.providerContextLimits('D:/smoke')
  ok(
    limits.get('anthropic/claude-sonnet-5') === 500000
      && limits.get('claude-sonnet-5') === 500000
      && limits.get('claude-haiku-4') === 200000,
    'providerContextLimits 双键索引（providerId/modelId 与裸 modelId）'
  )

  const fallbackBase = 'http://ctx-server-fallback'
  const fallbackFetch = async (input) => {
    const url = new URL(input)
    if (url.pathname === '/config/providers') return new Response('', { status: 404 })
    if (url.pathname === '/provider') return new Response(JSON.stringify(providerPayload))
    throw new Error(`unexpected ${url.pathname}`)
  }
  const fallbackLimits = await new OpencodeServerClient({ baseUrl: fallbackBase, fetch: fallbackFetch }).providerContextLimits('D:/smoke')
  ok(fallbackLimits.get('claude-sonnet-5') === 500000, '/config/providers 404 → 回退 /provider')

  // OpenCode 1.19.6 实测：/provider 返回 `{ all: [...], default, connected }`（无 providers 字段）
  const allFieldFetch = async (input) => {
    const url = new URL(input)
    if (url.pathname === '/config/providers') return new Response('', { status: 404 })
    if (url.pathname === '/provider') {
      return new Response(JSON.stringify({
        all: [{ id: 'opencode', models: { 'deepseek-v4.1-flash-free': { limit: { context: 200000 } } } }],
        default: {},
        connected: []
      }))
    }
    throw new Error(`unexpected ${url.pathname}`)
  }
  const allFieldLimits = await new OpencodeServerClient({ baseUrl: 'http://ctx-server-all-field', fetch: allFieldFetch }).providerContextLimits('D:/smoke')
  ok(
    allFieldLimits.get('opencode/deepseek-v4.1-flash-free') === 200000
      && allFieldLimits.get('deepseek-v4.1-flash-free') === 200000,
    '/provider 的 all 字段数组形态正确解析 limit.context（双键索引）'
  )

  const brokenLimits = await new OpencodeServerClient({
    baseUrl: 'http://ctx-server-broken',
    fetch: async () => { throw new Error('network down') }
  }).providerContextLimits('D:/smoke')
  ok(brokenLimits.size === 0, '窗口表拉取失败静默返回空 Map（不阻断回合）')

  const summarizeFallbackCalls = []
  const summarizeFallbackFetch = async (input, init = {}) => {
    const url = new URL(input)
    const method = init.method ?? 'GET'
    summarizeFallbackCalls.push({ method, path: url.pathname, body: init.body ? JSON.parse(init.body) : undefined })
    if (url.pathname.endsWith('/summarize')) return new Response('', { status: 404 })
    if (url.pathname.endsWith('/compact')) return new Response('true')
    throw new Error(`unexpected ${url.pathname}`)
  }
  await new OpencodeServerClient({ baseUrl: 'http://ctx-server-compact', fetch: summarizeFallbackFetch })
    .summarize('ses-fallback', 'D:/smoke', 'anthropic/claude-sonnet-5')
  const compactFallbackCall = summarizeFallbackCalls.find((call) => call.path.endsWith('/compact'))
  ok(
    compactFallbackCall?.body?.providerID === 'anthropic' && compactFallbackCall?.body?.modelID === 'claude-sonnet-5' && compactFallbackCall?.body?.model === undefined,
    '/summarize 404 → /compact 兜底并透传顶层 { providerID, modelID }'
  )

  // ============================================================
  console.log('OpenCode 顶层包装器：compactSession 复用/拉起 sidecar 并释放 lease')
  // ============================================================
  let wrapperStarts = 0
  let wrapperStops = 0
  const wrapperCalls = []
  const wrapperFetch = async (input, init = {}) => {
    const url = new URL(input)
    const method = init.method ?? 'GET'
    wrapperCalls.push({ method, path: url.pathname })
    if (url.pathname === `/session/${serverSessionId}/summarize`) return new Response('true')
    throw new Error(`unexpected ${method} ${url.pathname}`)
  }
  const fakeChild = new EventEmitter()
  const wrapper = createOpencodeBackend({
    required: true,
    skipVersionProbe: true,
    fetch: wrapperFetch,
    startServer: async () => { wrapperStarts++; return { url: 'http://ctx-wrapper', child: fakeChild } },
    stopServer: async () => { wrapperStops++ }
  })
  const wrapperUsage = []
  const wrapperRes = await withTimeout(wrapper.compactSession({
    sessionId: serverSessionId,
    workdir: 'D:/smoke',
    model: 'anthropic/claude-sonnet-5',
    onContextUsage: (u) => wrapperUsage.push(u)
  }), 8000, '包装器 compactSession')
  ok(wrapper.supportsCompact === true, '包装器 supportsCompact = true')
  ok(wrapperRes.ok === true && wrapperRes.contextUsage?.compactEvent === true, '包装器 compactSession 返回压缩回执')
  ok(wrapperCalls.some((call) => call.method === 'POST' && call.path === `/session/${serverSessionId}/summarize`), '包装器 compactSession 复用 sidecar 调 /summarize')
  ok(wrapperUsage.some((u) => u.compactEvent === true), '包装器 compactSession 回调 onContextUsage')
  ok(wrapperStarts === 1 && wrapperStops === 1, 'sidecar 拉起后立即释放 lease（无泄漏）')

  const cliOnlyCompact = await createOpencodeBackend({ cliOnly: true }).compactSession({ sessionId: 'ses-cli', workdir: tmpRoot })
  ok(cliOnlyCompact.ok === false && /CLI/.test(cliOnlyCompact.error ?? ''), 'CLI 回退模式诚实拒绝原生压缩')
} finally {
  process.env.PATH = origPath ?? ''
  delete process.env.AGENTDECK_AGY_BRAIN_DIR
  delete process.env.FAKE_CLAUDE_CTX_LOG
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}

console.log('')
if (failures > 0) {
  console.log(`✗ ${failures} 项断言失败`)
  process.exit(1)
}
console.log('✓ 三后端实时上下文窗口监测与原生压缩全部通过')
