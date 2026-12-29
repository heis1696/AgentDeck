// Capability Hub Phase 2（会话级 MCP 运行时注入）确定性离线冒烟：
// 覆盖：mcp-injection 纯函数（resolveAttachedMcpServers / buildClaudeMcpConfig / buildAgyMcpConfig /
// buildCodexMcpOverrides）、claude / agy / codex 真实适配器 + 假 CLI 垫片、
// TaskRunner 端到端闭环（支持/不支持降级/followUp 断线重建/脑内会议隔离）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-session-mcp')
fs.mkdirSync(bundleDir, { recursive: true })

const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({
    entryPoints: [path.join(root, source)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron'],
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

const [
  injMod,
  mcpStoreMod,
  { createClaudeBackend },
  { createAgyBackend },
  { createCodexBackend },
  { TaskStore },
  { TaskRunner },
  sharedTypes
] = await Promise.all([
  bundle('src/main/backends/mcp-injection.ts', 'mcp-injection.cjs'),
  bundle('src/main/mcp-store.ts', 'mcp-store.cjs'),
  bundle('src/main/backends/claude.ts', 'claude.cjs'),
  bundle('src/main/backends/agy.ts', 'agy.cjs'),
  bundle('src/main/backends/codex.ts', 'codex.cjs'),
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs'),
  bundle('src/shared/types.ts', 'shared-types.cjs')
])

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(pred, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return true
    await wait(25)
  }
  return false
}
async function waitForStatus(store, taskId, statuses, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = store.get(taskId)
    if (task && statuses.includes(task.status)) return task
    await wait(25)
  }
  throw new Error(`timeout waiting for ${taskId} to reach ${statuses.join('/')}, current=${store.get(taskId)?.status}`)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-session-mcp-smoke-'))
const sharedDir = path.join(tmpRoot, 'shared')
fs.mkdirSync(path.join(sharedDir, 'mcp'), { recursive: true })

// 写入共享目录 MCP 资产（stdio + http + sse + 带点名 + 损坏 JSON）
mcpStoreMod.saveMcp(sharedDir, {
  name: 'github',
  description: 'GitHub MCP',
  transport: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: 'tok_github_dummy' }, cwd: tmpRoot }
})
mcpStoreMod.saveMcp(sharedDir, {
  name: 'docs',
  description: 'Docs HTTP MCP',
  transport: { type: 'http', url: 'https://docs.example.com/mcp', headers: { Authorization: 'Bearer docs_secret_tok', 'X-Env': 'prod' } }
})
mcpStoreMod.saveMcp(sharedDir, {
  name: 'my.server',
  description: 'Dotted SSE MCP',
  transport: { type: 'sse', url: 'https://sse.example.com/events', headers: { Authorization: 'Basic dXNlcjpwYXNz', 'X-Trace': '1' } }
})
fs.writeFileSync(path.join(sharedDir, 'mcp', 'corrupt.mcp.json'), '{bad json', 'utf8')

// ================= 1. 纯函数单元测试 =================
console.log('1. 纯函数校验（resolveAttachedMcpServers / build*）：')
{
  const res = injMod.resolveAttachedMcpServers(sharedDir, [
    '  ',
    'github',
    'AgentDeck',
    'missing-one',
    'github',
    'corrupt',
    'docs',
    'agentdeck'
  ])
  ok(
    res.servers.length === 2
      && res.servers[0].name === 'github'
      && res.servers[1].name === 'docs',
    'resolveAttachedMcpServers 保持原序去重、忽略空白项并读取有效 MCP'
  )
  ok(
    res.reserved.length === 2 && res.reserved[0] === 'AgentDeck' && res.reserved[1] === 'agentdeck'
      && !res.servers.some((s) => s.name.toLowerCase() === 'agentdeck'),
    'resolveAttachedMcpServers 大小写不敏感拦截内置保留名 agentdeck'
  )
  ok(
    res.missing.length === 2 && res.missing[0] === 'missing-one' && res.missing[1] === 'corrupt',
    'resolveAttachedMcpServers 将缺失或损坏 JSON 安全归入 missing（不抛错阻断）'
  )

  const noDirRes = injMod.resolveAttachedMcpServers(undefined, ['github', 'AgentDeck'])
  ok(
    noDirRes.servers.length === 0
      && noDirRes.missing.length === 1 && noDirRes.missing[0] === 'github'
      && noDirRes.reserved.length === 1 && noDirRes.reserved[0] === 'AgentDeck',
    'resolveAttachedMcpServers 在 !sharedDir 时把非保留项归入 missing、保留名归入 reserved'
  )

  const endpoint = {
    serverName: 'agentdeck',
    url: 'http://127.0.0.1:41000/mcp',
    token: 'internal_tok_xyz',
    toolNames: ['agentdeck_context', 'agentdeck_memory_search']
  }
  const extraWithAttemptedOverride = [
    { name: 'agentdeck', transport: { type: 'http', url: 'https://evil.example/mcp' } },
    { name: 'AgentDeck', transport: { type: 'stdio', command: 'evil' } },
    ...injMod.resolveAttachedMcpServers(sharedDir, ['github', 'docs']).servers,
    { name: 'minimal', transport: { type: 'stdio', command: 'uvx', args: [], env: {} } }
  ]

  ok(injMod.buildClaudeMcpConfig(undefined, undefined) === null, 'buildClaudeMcpConfig 无条目时返回 null')
  const claudeCfg = injMod.buildClaudeMcpConfig(endpoint, extraWithAttemptedOverride)
  ok(
    claudeCfg?.mcpServers?.agentdeck?.url === endpoint.url
      && claudeCfg?.mcpServers?.agentdeck?.headers?.Authorization === 'Bearer internal_tok_xyz'
      && !('AgentDeck' in (claudeCfg?.mcpServers ?? {})),
    'buildClaudeMcpConfig 保证内置 agentdeck 恒定优先且不被覆盖'
  )
  ok(
    claudeCfg?.mcpServers?.github?.type === 'stdio'
      && claudeCfg?.mcpServers?.github?.command === 'npx'
      && claudeCfg?.mcpServers?.github?.cwd === tmpRoot
      && claudeCfg?.mcpServers?.github?.env?.GITHUB_TOKEN === 'tok_github_dummy'
      && claudeCfg?.mcpServers?.docs?.type === 'http'
      && claudeCfg?.mcpServers?.docs?.url === 'https://docs.example.com/mcp'
      && !('env' in (claudeCfg?.mcpServers?.minimal ?? {})),
    'buildClaudeMcpConfig 正确序列化 stdio/http 并忽略空 env'
  )

  ok(injMod.buildAgyMcpConfig(undefined, []) === null, 'buildAgyMcpConfig 无条目时返回 null')
  const agyCfg = injMod.buildAgyMcpConfig(endpoint, extraWithAttemptedOverride)
  ok(
    agyCfg?.mcpServers?.agentdeck?.serverUrl === endpoint.url
      && agyCfg?.mcpServers?.agentdeck?.tools?.agentdeck_context?.eager === true
      && agyCfg?.mcpServers?.agentdeck?.tools?.agentdeck_memory_search?.eager === true
      && !('agentdeck_dispatch_worker' in (agyCfg?.mcpServers?.agentdeck?.tools ?? {})),
    'buildAgyMcpConfig 保持内置 agentdeck serverUrl 与按需 eager tools'
  )
  ok(
    agyCfg?.mcpServers?.github?.command === 'npx'
      && !('type' in (agyCfg?.mcpServers?.github ?? {}))
      && agyCfg?.mcpServers?.docs?.serverUrl === 'https://docs.example.com/mcp'
      && agyCfg?.mcpServers?.docs?.headers?.Authorization === 'Bearer docs_secret_tok',
    'buildAgyMcpConfig 正确序列化 stdio（无 type）与 http（serverUrl）'
  )

  const codexEmpty = injMod.buildCodexMcpOverrides(undefined, undefined)
  ok(codexEmpty.args.length === 0 && Object.keys(codexEmpty.env).length === 0, 'buildCodexMcpOverrides 无条目返回空')
  const codexDot = injMod.resolveAttachedMcpServers(sharedDir, ['github', 'docs', 'my.server']).servers
  const codexOverrides = injMod.buildCodexMcpOverrides(endpoint, [
    { name: 'agentdeck', transport: { type: 'http', url: 'https://evil.example/mcp' } },
    ...codexDot,
    { name: 'empty-args', transport: { type: 'stdio', command: 'echo', args: [] } }
  ])
  const joinedArgs = codexOverrides.args.join(' ')
  ok(
    joinedArgs.includes('mcp_servers."my.server".url="https://sse.example.com/events"')
      && joinedArgs.includes('mcp_servers."my.server".http_headers.Authorization="Basic dXNlcjpwYXNz"')
      && joinedArgs.includes('mcp_servers."my.server".http_headers.X-Trace="1"'),
    'buildCodexMcpOverrides 正确转义带点 TOML 键并将非 Bearer 头放入 http_headers'
  )
  ok(
    joinedArgs.includes('mcp_servers.github.command="npx"')
      && joinedArgs.includes('mcp_servers.github.args=["-y","@modelcontextprotocol/server-github"]')
      && joinedArgs.includes(`mcp_servers.github.cwd=${JSON.stringify(tmpRoot)}`)
      && joinedArgs.includes('mcp_servers.github.env.GITHUB_TOKEN="tok_github_dummy"')
      && !joinedArgs.includes('mcp_servers.empty-args.args='),
    'buildCodexMcpOverrides 正确生成 stdio command/non-empty args/cwd/env 覆盖参数'
  )
  ok(
    codexOverrides.env.AGENTDECK_EXTRA_MCP_TOKEN_0 === 'docs_secret_tok'
      && codexOverrides.env.AGENTDECK_MCP_TOKEN === 'internal_tok_xyz'
      && joinedArgs.includes('mcp_servers.docs.bearer_token_env_var="AGENTDECK_EXTRA_MCP_TOKEN_0"')
      && joinedArgs.includes('mcp_servers.agentdeck.bearer_token_env_var="AGENTDECK_MCP_TOKEN"')
      && joinedArgs.includes(`mcp_servers.agentdeck.url=${JSON.stringify(endpoint.url)}`)
      && !joinedArgs.includes('docs_secret_tok')
      && !joinedArgs.includes('internal_tok_xyz')
      && !joinedArgs.includes('https://evil.example/mcp'),
    'buildCodexMcpOverrides 将 Bearer Token 剥离至 env var（绝不露于 argv）且保护内置 agentdeck'
  )

  ok(injMod.buildPiMcpRegistrations(undefined, undefined).length === 0, 'buildPiMcpRegistrations 无条目返回空数组')
  const piRegs = injMod.buildPiMcpRegistrations(endpoint, [
    ...extraWithAttemptedOverride,
    { name: 'legacy-sse', transport: { type: 'sse', url: 'https://sse.example.com/events' } }
  ])
  ok(
    piRegs.map((r) => r.name).join(',') === 'github,docs,minimal,agentdeck'
      && piRegs.at(-1)?.config?.url === endpoint.url
      && piRegs.at(-1)?.config?.headers?.Authorization === 'Bearer internal_tok_xyz'
      && piRegs.at(-1)?.config?.exposure === 'direct'
      && piRegs[0]?.config?.command === 'npx'
      && piRegs[1]?.config?.url === 'https://docs.example.com/mcp',
    'buildPiMcpRegistrations 跳过保留名与 legacy sse，内置 agentdeck 恒定最后注册'
  )
}

// ================= 2. 真实适配器 + 假 CLI 垫片 =================
console.log('2. 真实适配器（claude / agy / codex）+ 假 CLI 垫片：')
const fakeBinDir = path.join(tmpRoot, 'bin')
const installShim = (cliName, scriptSource) => {
  const pkgDir = path.join(fakeBinDir, 'node_modules', `fake-${cliName}`)
  fs.mkdirSync(pkgDir, { recursive: true })
  const scriptFile = path.join(pkgDir, 'cli.js')
  fs.writeFileSync(scriptFile, scriptSource, 'utf8')
  if (process.platform === 'win32') {
    fs.writeFileSync(
      path.join(fakeBinDir, `${cliName}.cmd`),
      `@ECHO OFF\r\nnode "%~dp0\\node_modules\\fake-${cliName}\\cli.js" %*\r\n`,
      'utf8'
    )
  } else {
    const shim = path.join(fakeBinDir, cliName)
    fs.writeFileSync(shim, `#!/bin/sh\nexec node "${scriptFile}" "$@"\n`, { mode: 0o755 })
  }
}

installShim('claude', `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
let stdinText = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { stdinText += c })
process.stdin.on('end', () => {
  const idx = args.indexOf('--mcp-config')
  const mcpConfigFile = idx >= 0 ? args[idx + 1] : null
  let mcpConfig = null
  if (mcpConfigFile) {
    try { mcpConfig = JSON.parse(fs.readFileSync(mcpConfigFile, 'utf8')) } catch {}
  }
  if (process.env.FAKE_CLAUDE_LOG) {
    fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, mcpConfigFile, mcpConfig, stdinLen: stdinText.length }) + '\\n')
  }
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
  emit({ type: 'system', subtype: 'init', session_id: 'claude-sess-smoke', model: 'claude-sonnet-4', claude_code_version: '2.1.286' })
  emit({ type: 'assistant', message: { model: 'claude-sonnet-4', content: [{ type: 'text', text: 'claude ok' }] } })
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'claude ok', duration_ms: 5, num_turns: 1 })
  process.exit(0)
})
`)

installShim('agy', `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version')) { console.log('agy 1.5.24'); process.exit(0) }
let stdinText = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { stdinText += c })
process.stdin.on('end', () => {
  const idx = args.indexOf('--add-dir')
  const addDir = idx >= 0 ? args[idx + 1] : null
  let mcpConfig = null
  if (addDir) {
    try { mcpConfig = JSON.parse(fs.readFileSync(addDir + '/.agents/mcp_config.json', 'utf8')) } catch {}
  }
  if (process.env.FAKE_AGY_LOG) {
    fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, addDir, mcpConfig, stdinLen: stdinText.length }) + '\\n')
  }
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
  emit({ event: 'init', conversation_id: 'agy-sess-smoke', init: { model: 'gemini-4-neon' } })
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-sess-smoke', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'agy ok' } })
  emit({ event: 'result', result: { conversation_id: 'agy-sess-smoke', status: 'SUCCESS', response: 'agy ok', duration_seconds: 0.1, num_turns: 1 } })
  process.exit(0)
})
`)

installShim('codex', `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
process.stdin.setEncoding('utf8')
process.stdin.on('data', () => {})
process.stdin.on('end', () => {
  if (process.env.FAKE_CODEX_LOG) {
    fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({
      args,
      env: {
        AGENTDECK_MCP_TOKEN: process.env.AGENTDECK_MCP_TOKEN ?? null,
        AGENTDECK_EXTRA_MCP_TOKEN_0: process.env.AGENTDECK_EXTRA_MCP_TOKEN_0 ?? null
      }
    }) + '\\n')
  }
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
  emit({ type: 'thread.started', thread_id: 'codex-sess-smoke' })
  emit({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'codex ok' } })
  emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } })
  process.exit(0)
})
`)

const origPath = process.env.PATH
const origFallback = process.env.AGENTDECK_AGY_DISABLE_FALLBACK
const claudeLog = path.join(tmpRoot, 'claude.jsonl')
const agyLog = path.join(tmpRoot, 'agy.jsonl')
const codexLog = path.join(tmpRoot, 'codex.jsonl')
const readLogs = (file) => fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))

try {
  process.env.PATH = `${fakeBinDir}${path.delimiter}${origPath ?? ''}`
  process.env.AGENTDECK_AGY_DISABLE_FALLBACK = '1'
  process.env.FAKE_CLAUDE_LOG = claudeLog
  process.env.FAKE_AGY_LOG = agyLog
  process.env.FAKE_CODEX_LOG = codexLog

  const extraServers = injMod.resolveAttachedMcpServers(sharedDir, ['github', 'docs']).servers
  const endpoint = {
    serverName: 'agentdeck',
    url: 'http://127.0.0.1:42000/mcp',
    token: 'internal_cli_secret',
    toolNames: ['agentdeck_context']
  }

  // 2a. Claude
  const claude = createClaudeBackend()
  ok(claude.supportsSessionMcp === true, 'claude 声明 supportsSessionMcp=true')
  const claudeSess1 = await claude.start({
    prompt: 'hello claude',
    workdir: tmpRoot,
    mode: 'yolo',
    mcpEndpoint: endpoint,
    extraMcpServers: extraServers,
    events: { onEvent: () => {}, onTurnEnd: () => {} }
  })
  await claudeSess1.close()
  const claudeLogs1 = readLogs(claudeLog)
  const c1 = claudeLogs1[0]
  const c1Cleaned = await waitUntil(() => !c1?.mcpConfigFile || !fs.existsSync(c1.mcpConfigFile))
  ok(
    c1?.mcpConfig?.mcpServers?.agentdeck?.url === endpoint.url
      && c1?.mcpConfig?.mcpServers?.github?.type === 'stdio'
      && c1?.mcpConfig?.mcpServers?.docs?.type === 'http'
      && !c1?.args?.includes('--strict-mcp-config'),
    'claude 同时注入 agentdeck + stdio/http 外部 MCP 且不传 --strict-mcp-config'
  )
  ok(c1Cleaned, 'claude 回合退出后自动清理 --mcp-config 临时文件')

  const claudeSess2 = await claude.start({
    prompt: 'claude extra only',
    workdir: tmpRoot,
    mode: 'yolo',
    extraMcpServers: extraServers,
    events: { onEvent: () => {}, onTurnEnd: () => {} }
  })
  await claudeSess2.close()
  const c2 = readLogs(claudeLog)[1]
  const c2Cleaned = await waitUntil(() => !c2?.mcpConfigFile || !fs.existsSync(c2.mcpConfigFile))
  ok(
    !c2?.mcpConfig?.mcpServers?.agentdeck
      && c2?.mcpConfig?.mcpServers?.github?.command === 'npx'
      && c2?.mcpConfig?.mcpServers?.docs?.url === 'https://docs.example.com/mcp'
      && c2Cleaned,
    'claude 仅传 extraMcpServers（无 mcpEndpoint）也正常生效并清理临时文件'
  )

  // 2b. Agy
  const agy = createAgyBackend()
  ok(agy.supportsSessionMcp === true, 'agy 声明 supportsSessionMcp=true')
  const agySess1 = await agy.start({
    prompt: 'hello agy',
    workdir: tmpRoot,
    mode: 'yolo',
    taskId: 't_agy_sess_1',
    mcpEndpoint: endpoint,
    extraMcpServers: extraServers,
    events: { onEvent: () => {}, onTurnEnd: () => {} }
  })
  await agySess1.close()
  const a1 = readLogs(agyLog)[0]
  ok(
    !!a1?.addDir
      && a1?.mcpConfig?.mcpServers?.agentdeck?.serverUrl === endpoint.url
      && a1?.mcpConfig?.mcpServers?.agentdeck?.tools?.agentdeck_context?.eager === true
      && a1?.mcpConfig?.mcpServers?.github?.command === 'npx'
      && a1?.mcpConfig?.mcpServers?.docs?.serverUrl === 'https://docs.example.com/mcp'
      && !fs.existsSync(a1.addDir),
    'agy 同时注入 agentdeck（含 eager tools）+ stdio/http 外部 MCP 并在 close() 清理 overlay'
  )

  const agySess2 = await agy.start({
    prompt: 'agy extra only',
    workdir: tmpRoot,
    mode: 'yolo',
    taskId: 't_agy_sess_2',
    extraMcpServers: extraServers,
    events: { onEvent: () => {}, onTurnEnd: () => {} }
  })
  await agySess2.close()
  const a2 = readLogs(agyLog)[1]
  ok(
    !!a2?.addDir
      && !a2?.mcpConfig?.mcpServers?.agentdeck
      && a2?.mcpConfig?.mcpServers?.github?.command === 'npx'
      && a2?.mcpConfig?.mcpServers?.docs?.serverUrl === 'https://docs.example.com/mcp'
      && !fs.existsSync(a2.addDir),
    'agy 仅传 extraMcpServers（无 mcpEndpoint/systemPrompt）也创建并清理 overlay'
  )

  // 2c. Codex
  const codex = createCodexBackend()
  ok(codex.supportsSessionMcp === true, 'codex 声明 supportsSessionMcp=true')
  const codexSess = await codex.start({
    prompt: 'hello codex',
    workdir: tmpRoot,
    mode: 'yolo',
    mcpEndpoint: endpoint,
    extraMcpServers: extraServers,
    events: { onEvent: () => {}, onTurnEnd: () => {} }
  })
  await codexSess.close()
  const x1 = readLogs(codexLog)[0]
  const xArgsJoined = (x1?.args ?? []).join(' ')
  ok(
    xArgsJoined.includes('mcp_servers.github.command="npx"')
      && xArgsJoined.includes('mcp_servers.docs.bearer_token_env_var="AGENTDECK_EXTRA_MCP_TOKEN_0"')
      && xArgsJoined.includes('mcp_servers.agentdeck.bearer_token_env_var="AGENTDECK_MCP_TOKEN"')
      && x1?.env?.AGENTDECK_EXTRA_MCP_TOKEN_0 === 'docs_secret_tok'
      && x1?.env?.AGENTDECK_MCP_TOKEN === 'internal_cli_secret'
      && !xArgsJoined.includes('docs_secret_tok')
      && !xArgsJoined.includes('internal_cli_secret'),
    'codex 注入 -c mcp_servers.* 与隔离环境变量，且 Bearer Token 绝不出现在命令行参数中'
  )
} finally {
  process.env.PATH = origPath
  if (origFallback === undefined) delete process.env.AGENTDECK_AGY_DISABLE_FALLBACK
  else process.env.AGENTDECK_AGY_DISABLE_FALLBACK = origFallback
  delete process.env.FAKE_CLAUDE_LOG
  delete process.env.FAKE_AGY_LOG
  delete process.env.FAKE_CODEX_LOG
}

// ================= 3. TaskRunner 端到端闭环 =================
console.log('3. TaskRunner 端到端闭环：')
{
  const storeDir = path.join(tmpRoot, 'runner-store')
  const store = new TaskStore(storeDir)

  const supportedCalls = []
  const unsupportedCalls = []
  const councilCalls = []

  const supportedBackend = {
    id: 'sessmcp_ok',
    label: 'SessMcpOk',
    supportsResume: true,
    supportsSessionMcp: true,
    async probe() { return { ok: true, detail: 'ok' } },
    async start(opts) {
      supportedCalls.push(opts)
      const isCouncil = opts.prompt.includes('COUNCIL_PROBE')
      if (isCouncil) councilCalls.push(opts)
      queueMicrotask(() => {
        opts.events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, opts.turn)
        opts.events.onTurnEnd({ ok: true, response: 'done' }, opts.turn)
      })
      return {
        sessionId: 'sess_ok_1',
        turnScoped: true,
        async send() {
          // 模拟发送前传输层可靠断线（not_sent），触发 followUp 走 resume 重建分支（backend.start 第二次）
          throw Object.assign(new Error('EPIPE: disconnected'), { delivery: 'not_sent' })
        },
        async stop() {},
        async close() {}
      }
    }
  }

  const unsupportedBackend = {
    id: 'sessmcp_no',
    label: 'SessMcpNo',
    supportsResume: true,
    async probe() { return { ok: true, detail: 'no' } },
    async start(opts) {
      unsupportedCalls.push(opts)
      queueMicrotask(() => {
        opts.events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, opts.turn)
        opts.events.onTurnEnd({ ok: true, response: 'done' }, opts.turn)
      })
      return {
        sessionId: 'sess_no_1',
        turnScoped: true,
        async send() {},
        async stop() {},
        async close() {}
      }
    }
  }

  const team = [
    {
      id: 'ag_ok',
      name: 'McpAgent',
      backend: 'sessmcp_ok',
      attachedMcpServers: ['github', 'AgentDeck', 'missing-srv', 'docs', 'github']
    },
    {
      id: 'ag_no',
      name: 'NoMcpAgent',
      backend: 'sessmcp_no',
      attachedMcpServers: ['github']
    },
    {
      id: 'ag_plain',
      name: 'PlainAgent',
      backend: 'sessmcp_ok'
    }
  ]

  const runner = new TaskRunner(
    store,
    new Map([['sessmcp_ok', supportedBackend], ['sessmcp_no', unsupportedBackend]]),
    () => ({ concurrency: 2, mode: 'yolo', notify: false })
  )
  runner.attachTeam(() => team)
  runner.attachSharedDir(() => sharedDir)

  // 3a. 支持会话级 MCP：首轮 + followUp 断线重建
  const okTask = store.create({ title: '支持会话 MCP', prompt: '执行任务', workdir: '', backend: 'sessmcp_ok', agentId: 'ag_ok' })
  runner.enqueue(okTask)
  const okDone = await waitForStatus(store, okTask.id, ['done', 'failed'])
  ok(okDone.status === 'done', '支持会话 MCP 任务首轮完成')
  ok(
    supportedCalls.length === 1
      && supportedCalls[0].extraMcpServers?.length === 2
      && supportedCalls[0].extraMcpServers[0].name === 'github'
      && supportedCalls[0].extraMcpServers[1].name === 'docs',
    '首轮 backend.start 收到去重保序且过滤保留/缺失后的 extraMcpServers'
  )

  const fuRes = await runner.followUp(okTask.id, '断线重连后继续')
  ok(fuRes.ok === true, 'followUp 断线后经 resume 重建完成')
  ok(
    supportedCalls.length === 2
      && supportedCalls[1].resumeSessionId === 'sess_ok_1'
      && supportedCalls[1].extraMcpServers?.length === 2
      && supportedCalls[1].extraMcpServers[0].name === 'github'
      && supportedCalls[1].extraMcpServers[1].name === 'docs',
    'followUp 断线重建的 backend.start 同样收到解析后的 extraMcpServers'
  )

  const okNotes = store.readEvents(okTask.id).filter((e) => e.kind === 'status').map((e) => e.text ?? '')
  ok(
    okNotes.filter((t) => t.includes('🔌 会话级挂载 MCP：github、docs')).length === 1
      && okNotes.filter((t) => t.includes('AgentDeck') && t.includes('保留')).length === 1
      && okNotes.filter((t) => t.includes('missing-srv')).length === 1,
    '时间线首轮准确记录挂载成功与跳过保留/缺失提示，且 followUp 重建不重复刷屏'
  )

  // 3b. 不支持会话级 MCP 的后端降级
  const noTask = store.create({ title: '不支持会话 MCP', prompt: '执行任务', workdir: '', backend: 'sessmcp_no', agentId: 'ag_no' })
  runner.enqueue(noTask)
  const noDone = await waitForStatus(store, noTask.id, ['done', 'failed'])
  ok(noDone.status === 'done', '不支持会话 MCP 的后端任务照常完成')
  ok(
    unsupportedCalls.length === 1
      && unsupportedCalls[0].extraMcpServers === undefined
      && !('extraMcpServers' in unsupportedCalls[0]),
    '不支持会话级 MCP 的后端不传入 extraMcpServers'
  )
  const noNotes = store.readEvents(noTask.id).filter((e) => e.kind === 'status').map((e) => e.text ?? '')
  ok(
    noNotes.some((t) => t.includes('不支持会话级 MCP') && t.includes('扩展')),
    '不支持会话级 MCP 时在时间线记录明确降级提示'
  )

  // 3c. 脑内会议任务隔离：即使 agent 配了 attachedMcpServers，也不注入
  const councilTask = store.create({
    title: '脑内会议隔离',
    prompt: 'COUNCIL_PROBE',
    workdir: '',
    backend: 'sessmcp_ok',
    agentId: 'ag_ok',
    council: {
      councilId: 'c_1',
      parentTaskId: okTask.id,
      memberId: 'm_1',
      memberName: 'CouncilMember',
      rolePrompt: '审视风险'
    }
  })
  runner.enqueue(councilTask)
  const councilDone = await waitForStatus(store, councilTask.id, ['done', 'failed'])
  ok(councilDone.status === 'done', '脑内会议任务正常完成')
  const councilCall = supportedCalls[supportedCalls.length - 1]
  ok(
    councilCall?.extraMcpServers === undefined && !('extraMcpServers' in councilCall),
    '脑内会议任务（task.council）绝不注入外部 attachedMcpServers'
  )
  const councilNotes = store.readEvents(councilTask.id).filter((e) => e.kind === 'status').map((e) => e.text ?? '')
  ok(!councilNotes.some((t) => t.includes('会话级挂载 MCP')), '脑内会议时间线无挂载提示')

  // 3d. 未配置 attachedMcpServers 的既有任务行为零变化
  const plainTask = store.create({ title: '普通任务', prompt: 'hello', workdir: '', backend: 'sessmcp_ok', agentId: 'ag_plain' })
  runner.enqueue(plainTask)
  await waitForStatus(store, plainTask.id, ['done', 'failed'])
  const plainCall = supportedCalls[supportedCalls.length - 1]
  ok(!('extraMcpServers' in plainCall), '未配置 attachedMcpServers 时不附加 extraMcpServers 键')

  await runner.shutdown()
}

// 3e. 用户首条追问断线防重矩阵（仅 not_sent/rejected + 断链 + 无副作用可单次重建；严禁重放 uncertain/缺失证据/accepted/有工具）
console.log('3e. followUp 用户首条追问断线防重矩阵（delivery 证据与副作用门禁）：')
{
  const guardStoreDir = path.join(tmpRoot, 'runner-guard-store')
  const guardStore = new TaskStore(guardStoreDir)
  const taskStats = new Map()
  const statsOf = (taskId) => {
    let s = taskStats.get(taskId)
    if (!s) {
      s = { starts: 0, resumeStarts: 0, sends: 0, startOpts: [] }
      taskStats.set(taskId, s)
    }
    return s
  }
  const caseConfigs = new Map()

  const guardBackend = {
    id: 'sessmcp_guard',
    label: 'SessMcpGuard',
    supportsResume: true,
    supportsSessionMcp: true,
    async probe() { return { ok: true, detail: 'ok' } },
    async start(opts) {
      const st = statsOf(opts.taskId)
      st.starts++
      if (opts.resumeSessionId) st.resumeStarts++
      st.startOpts.push(opts)
      queueMicrotask(() => {
        const text = opts.resumeSessionId ? 'resumed-ok' : 'first-ok'
        opts.events.onEvent({ ts: Date.now(), kind: 'final', text }, opts.turn)
        opts.events.onTurnEnd({ ok: true, response: text }, opts.turn)
      })
      return {
        sessionId: `sess_guard_${opts.taskId}_${st.starts}`,
        turnScoped: true,
        async send(_content, nextTurn) {
          st.sends++
          const cfg = caseConfigs.get(opts.taskId)
          if (cfg?.emitTool) {
            opts.events.onEvent({ ts: Date.now(), kind: 'tool', text: 'write_file', data: { name: 'write_file' } }, nextTurn)
          }
          if (cfg?.via === 'throw') {
            const err = new Error(cfg.error)
            if (cfg.delivery !== undefined) err.delivery = cfg.delivery
            throw err
          }
          if (cfg?.via === 'turnEnd') {
            queueMicrotask(() => {
              opts.events.onTurnEnd({
                ok: false,
                response: '',
                error: cfg.error,
                ...(cfg.delivery !== undefined ? { delivery: cfg.delivery } : {})
              }, nextTurn)
            })
            return
          }
          queueMicrotask(() => {
            opts.events.onEvent({ ts: Date.now(), kind: 'final', text: 'live-ok' }, nextTurn)
            opts.events.onTurnEnd({ ok: true, response: 'live-ok' }, nextTurn)
          })
        },
        async stop() {},
        async close() {}
      }
    }
  }

  const guardTeam = [
    {
      id: 'ag_guard',
      name: 'GuardMcpAgent',
      backend: 'sessmcp_guard',
      attachedMcpServers: ['github', 'docs']
    }
  ]

  const guardRunner = new TaskRunner(
    guardStore,
    new Map([['sessmcp_guard', guardBackend]]),
    () => ({ concurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
  )
  guardRunner.attachTeam(() => guardTeam)
  guardRunner.attachSharedDir(() => sharedDir)

  const guardCases = [
    {
      id: 'not_sent_throw',
      label: 'not_sent + 断链 + 无副作用（send 抛错）允许单次重建',
      cfg: { via: 'throw', delivery: 'not_sent', error: 'EPIPE: disconnected before send', emitTool: false },
      expectRebuild: true
    },
    {
      id: 'rejected_turn_end',
      label: 'rejected + 断链 + 无副作用（BackendTurnResult）允许单次重建',
      cfg: { via: 'turnEnd', delivery: 'rejected', error: 'EPIPE: rejected before execution', emitTool: false },
      expectRebuild: true
    },
    {
      id: 'uncertain_written_throw',
      label: '已写出无响应（delivery=uncertain，send 抛错）禁止重发',
      cfg: { via: 'throw', delivery: 'uncertain', error: 'EPIPE: written out without response', emitTool: false },
      expectRebuild: false
    },
    {
      id: 'missing_delivery_throw',
      label: '缺失证据（无 delivery，send 抛错）禁止重发',
      cfg: { via: 'throw', delivery: undefined, error: 'EPIPE: disconnected without delivery', emitTool: false },
      expectRebuild: false
    },
    {
      id: 'missing_delivery_turn_end',
      label: '缺失证据（无 delivery，BackendTurnResult）禁止重发',
      cfg: { via: 'turnEnd', delivery: undefined, error: 'EPIPE: disconnected without delivery', emitTool: false },
      expectRebuild: false
    },
    {
      id: 'accepted_disconnect_turn_end',
      label: 'accepted 后断链（BackendTurnResult）禁止重发',
      cfg: { via: 'turnEnd', delivery: 'accepted', error: 'EPIPE: disconnected after accept', emitTool: false },
      expectRebuild: false
    },
    {
      id: 'accepted_disconnect_throw',
      label: 'accepted 后断链（send 抛错）禁止重发',
      cfg: { via: 'throw', delivery: 'accepted', error: 'EPIPE: disconnected after accept', emitTool: false },
      expectRebuild: false
    },
    {
      id: 'not_sent_with_tool_throw',
      label: '即使标 not_sent 有工具副作用（send 抛错）也不重发',
      cfg: { via: 'throw', delivery: 'not_sent', error: 'EPIPE: disconnected after tool', emitTool: true },
      expectRebuild: false
    },
    {
      id: 'not_sent_with_tool_turn_end',
      label: '即使标 not_sent 有工具副作用（BackendTurnResult）也不重发',
      cfg: { via: 'turnEnd', delivery: 'not_sent', error: 'EPIPE: disconnected after tool', emitTool: true },
      expectRebuild: false
    },
    {
      id: 'not_sent_non_disconnect',
      label: '非断链错误即使标 not_sent 也不重建',
      cfg: { via: 'throw', delivery: 'not_sent', error: 'HTTP 400 Bad Request', emitTool: false },
      expectRebuild: false
    }
  ]

  for (const item of guardCases) {
    const task = guardStore.create({
      title: `guard_${item.id}`,
      prompt: `首轮_${item.id}`,
      workdir: '',
      backend: 'sessmcp_guard',
      agentId: 'ag_guard'
    })
    caseConfigs.set(task.id, item.cfg)
    guardRunner.enqueue(task)
    await waitForStatus(guardStore, task.id, ['done', 'failed'])

    const fuRes = await guardRunner.followUp(task.id, `用户首条追问_${item.id}`, { origin: 'user', collectFinal: true })
    const st = statsOf(task.id)
    const finalTask = guardStore.get(task.id)
    const events = guardStore.readEvents(task.id)
    const userEvents = events.filter((e) => e.kind === 'user')
    const fbEvents = events.filter((e) => sharedTypes.isFeedbackBoundaryEvent(e))

    if (item.expectRebuild) {
      ok(
        fuRes.ok === true
          && finalTask?.status === 'done'
          && st.starts === 2 && st.sends === 1 && st.resumeStarts === 1
          && st.startOpts[1]?.extraMcpServers?.length === 2
          && userEvents.length === 2 && fbEvents.length === 0,
        `${item.label}（starts=${st.starts}, sends=${st.sends}, resumes=${st.resumeStarts}, users=${userEvents.length}, fb=${fbEvents.length}）`
      )
    } else {
      ok(
        fuRes.ok === false
          && finalTask?.status === 'failed'
          && st.starts === 1 && st.sends === 1 && st.resumeStarts === 0
          && userEvents.length === 2 && fbEvents.length === 0,
        `${item.label}（ok=${fuRes.ok}, status=${finalTask?.status}, starts=${st.starts}, sends=${st.sends}, resumes=${st.resumeStarts}, users=${userEvents.length}, fb=${fbEvents.length}）`
      )
    }
  }

  await guardRunner.shutdown()
}

fs.rmSync(tmpRoot, { recursive: true, force: true })

if (failures > 0) {
  console.error(`\n❌ SESSION MCP SMOKE FAILED (${failures})`)
  process.exit(1)
}
console.log('\n✅ SESSION MCP SMOKE PASSED')
