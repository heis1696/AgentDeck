// Pi Agent CLI (pi) 适配器确定性离线冒烟（假 CLI 垫片注入临时 PATH，零网络/零密钥依赖）：
// 覆盖：纯函数（parsePiModelsOutput / piThinkingLevel / buildPiExtensionSource）、
// Windows pi.cmd + pi-launcher.js 受管安装解析、probe & listPiModels、
// 长驻双向 RPC 会话（同一进程多轮复用 / get_state / turnScoped / BackendTurnStamp 隔离）、
// 严格 LF JSONL（U+2028/U+2029 不分帧 / CRLF 剥离）、tool_execution + edit-meta、
// message_end 用量与实时 onContextUsage、delegationText、agent_settled + get_session_stats 兜底、
// 旧版 agent_end 2000ms 收口、disposition:'handled'、extension_ui_request 自动取消（缺回调防卡死）、
// extension_ui select/confirm/input → 阶段5 提问卡（answer 能力、choices/原始ID/回合约束、非法与未知对话取消、notify 免应答）、
// --append-system-prompt / --extension 隔离注入与 close() 零残留、--fork 原生分叉、
// 存活 compact() 与离线 compactSession()、stop() 发送 abort 中止与缺失二进制降级。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-pi-smoke-'))
const bundleOut = path.join(root, 'out', 'smoke-pi.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/pi.ts')],
  outfile: bundleOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  logLevel: 'silent'
})

const {
  resolvePi,
  parsePiModelsOutput,
  listPiModels,
  piThinkingLevel,
  buildPiExtensionSource,
  createPiBackend
} = await import(pathToFileURL(bundleOut).href)

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) failures++
}
const eq = (got, want, label) => ok(JSON.stringify(got) === JSON.stringify(want), `${label}（got ${JSON.stringify(got)}）`)

// === 1. 纯函数校验 ===
console.log('纯函数校验：')
const modelsOut = [
  'Warning: running in offline mode',
  'provider   model                  context  max-out  thinking  images',
  '--------   -----                  -------  -------  --------  ------',
  'openai     gpt-5.4                272K     128K     yes       yes',
  'anthropic  claude-opus-4-6        200K     64K      yes       yes',
  'openai     gpt-5.4                272K     128K     yes       yes',
  '',
  'singlecolumn',
  'No models found for other providers',
  'Note: ignored line with colon'
].join('\n')
eq(
  parsePiModelsOutput(modelsOut),
  ['openai/gpt-5.4', 'anthropic/claude-opus-4-6'],
  'parsePiModelsOutput 跳过表头/警告/单列/空行并去重保序'
)

eq(piThinkingLevel('off'), 'off', 'piThinkingLevel 默认: off → off')
eq(piThinkingLevel('low'), 'low', 'piThinkingLevel 默认: low → low')
eq(piThinkingLevel('medium'), 'medium', 'piThinkingLevel 默认: medium → medium')
eq(piThinkingLevel('high'), 'high', 'piThinkingLevel 默认: high → high')
eq(piThinkingLevel('xhigh'), 'xhigh', 'piThinkingLevel 默认: xhigh → xhigh')
eq(piThinkingLevel('max'), 'max', 'piThinkingLevel 默认: max → max')
eq(piThinkingLevel('medium', 'custom:low,high'), 'low', 'piThinkingLevel 自定义梯子只降不升: medium → low')
eq(piThinkingLevel('off', 'glm-5.2'), 'off', 'piThinkingLevel 非法值 disabled 回退默认 7 档 → off')
eq(piThinkingLevel('max', 'openai-gpt5'), 'xhigh', 'piThinkingLevel openai-gpt5: max → xhigh')
eq(piThinkingLevel('high', 'custom:lite,heavy'), 'high', 'piThinkingLevel 未知词表回退默认 7 档 → high')

ok(buildPiExtensionSource({}) === null, 'buildPiExtensionSource 空参数返回 null')
ok(
  buildPiExtensionSource({ connection: { name: 'p', baseURL: 'https://x', apiKey: 'k' } }) === null,
  'buildPiExtensionSource 仅有 connection 但无 model 且无 mcpEndpoint 返回 null'
)
const mcpOnlyExt = buildPiExtensionSource({
  mcpEndpoint: { serverName: 'agentdeck', url: 'http://127.0.0.1:4321/mcp', token: 'tok_only' }
})
ok(
  mcpOnlyExt !== null && !mcpOnlyExt.providerArg && !mcpOnlyExt.modelArg && mcpOnlyExt.source.includes('registerMcpServer'),
  'buildPiExtensionSource 仅 MCP 时生成 registerMcpServer 且无 providerArg'
)

const fullExt = buildPiExtensionSource({
  mcpEndpoint: { serverName: 'agentdeck', url: 'http://127.0.0.1:4321/mcp', token: 'tok_123' },
  connection: { name: 'Anthropic Preset', baseURL: 'https://api.example.com', apiKey: 'sk-test-secret', protocol: 'anthropic' },
  model: 'claude-sonnet-4-6'
})
ok(
  fullExt !== null && fullExt.providerArg === 'agentdeck-preset' && fullExt.modelArg === 'claude-sonnet-4-6',
  'buildPiExtensionSource 同时返回 providerArg 与 modelArg'
)
// 真实导入执行生成的 ESM 扩展脚本验证契约
const extVerifyFile = path.join(tmpRoot, 'verify-ext.mjs')
fs.writeFileSync(extVerifyFile, fullExt.source, 'utf8')
const loadedExt = await import(pathToFileURL(extVerifyFile).href)
const registeredMcp = []
const registeredProviders = []
loadedExt.default({
  registerMcpServer: (name, cfg) => registeredMcp.push({ name, cfg }),
  registerProvider: (id, cfg) => registeredProviders.push({ id, cfg })
})
eq(
  registeredMcp,
  [{ name: 'agentdeck', cfg: { url: 'http://127.0.0.1:4321/mcp', headers: { Authorization: 'Bearer tok_123' }, exposure: 'direct' } }],
  '生成扩展真实执行 registerMcpServer 并附 Bearer Token 与 direct exposure'
)
ok(
  registeredProviders.length === 1
  && registeredProviders[0].id === 'agentdeck-preset'
  && registeredProviders[0].cfg.api === 'anthropic-messages'
  && registeredProviders[0].cfg.models[0].id === 'claude-sonnet-4-6',
  '生成扩展真实执行 registerProvider (anthropic-messages)'
)

// === 2. 构造假 pi CLI 垫片 ===
const fakeBinDir = path.join(tmpRoot, 'bin')
fs.mkdirSync(fakeBinDir, { recursive: true })
const launcherScript = path.join(fakeBinDir, 'pi-launcher.js')
fs.writeFileSync(launcherScript, `#!/usr/bin/env node
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const args = process.argv.slice(2)
const logFile = process.env.FAKE_PI_LOG

if (args.includes('--version')) {
  process.stdout.write('1.10.0\\n')
  process.exit(0)
}
if (args.includes('--list-models')) {
  if (logFile) {
    fs.appendFileSync(logFile, JSON.stringify({ kind: 'list_models', args, offlineEnv: process.env.PI_OFFLINE }) + '\\n')
  }
  process.stderr.write('Warning: offline cache\\n')
  process.stdout.write([
    'provider   model              context  max-out  thinking  images',
    'openai     gpt-5.4            272K     128K     yes       yes',
    'anthropic  claude-opus-4-6    200K     64K      yes       yes',
    'Warning: trailing note'
  ].join('\\n') + '\\n')
  process.exit(0)
}

const argVal = (flag) => {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}
const sysFile = argVal('--append-system-prompt')
const extFile = argVal('--extension')
const forkArg = argVal('--fork')
const sessionArg = argVal('--session')

async function main() {
  let sysContent = null
  let extSource = null
  const extCalls = { mcp: [], providers: [] }
  if (sysFile) {
    try { sysContent = fs.readFileSync(sysFile, 'utf8') } catch {}
  }
  if (extFile) {
    try {
      extSource = fs.readFileSync(extFile, 'utf8')
      const mod = await import(pathToFileURL(extFile).href)
      mod.default({
        registerMcpServer: (name, cfg) => extCalls.mcp.push({ name, cfg }),
        registerProvider: (id, cfg) => extCalls.providers.push({ id, cfg })
      })
    } catch (e) {
      extCalls.error = String(e)
    }
  }
  if (logFile) {
    fs.appendFileSync(logFile, JSON.stringify({
      kind: 'boot',
      pid: process.pid,
      args,
      sysFile,
      sysContent,
      extFile,
      extSource,
      extCalls
    }) + '\\n')
  }

  let sessionId = sessionArg || 'pi-sess-001'
  const contextWindow = extCalls.providers[0]?.cfg.models[0].contextWindow ?? 272000
  let switchWindow = 128000
  let statsTokens = 450
  let compactDuringStats = false
  if (forkArg) {
    if (forkArg === 'bad-same-id') sessionId = 'bad-same-id'
    else if (forkArg === 'bad-empty-id') sessionId = ''
    else sessionId = 'forked-sess-002'
  }

  const send = (obj, useCrlf = false) => {
    process.stdout.write(JSON.stringify(obj) + (useCrlf ? '\\r\\n' : '\\n'))
  }

  let uiPending = null
  let abortPending = null
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\\n')) >= 0) {
      let line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      if (line.endsWith('\\r')) line = line.slice(0, -1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      if (logFile) {
        fs.appendFileSync(logFile, JSON.stringify({ kind: 'rpc_in', pid: process.pid, msg }) + '\\n')
      }

      if (msg.type === 'get_state') {
        const noWin = process.env.FAKE_PI_NO_CONTEXT_WINDOW === '1'
        send({
          type: 'response',
          id: msg.id,
          command: 'get_state',
          success: true,
          data: {
            sessionId,
            model: {
              provider: argVal('--provider') || 'openai',
              id: argVal('--model') || 'gpt-5.4',
              ...(noWin ? {} : { contextWindow })
            }
          }
        })
        continue
      }

      if (msg.type === 'set_thinking_level') {
        send({ type: 'response', command: 'set_thinking_level', success: true })
        continue
      }

      if (msg.type === 'get_session_stats') {
        if (compactDuringStats) {
          compactDuringStats = false
          send({ type: 'compaction_start', reason: 'threshold' })
          send({ type: 'compaction_end', reason: 'threshold', estimatedTokensAfter: 404 })
        }
        send({
          type: 'response',
          id: msg.id,
          command: 'get_session_stats',
          success: true,
          data: {
            contextUsage: { tokens: statsTokens, contextWindow: extCalls.providers.length ? contextWindow : switchWindow },
            tokens: { total: 99999 }
          }
        })
        continue
      }

      if (msg.type === 'compact') {
        send({ type: 'compaction_start', reason: 'manual' })
        if (msg.customInstructions === 'COMPACT_TIMEOUT') {
          abortPending = () => send({ type: 'compaction_end', reason: 'manual', aborted: true })
          continue
        }
        const end = { type: 'compaction_end', reason: 'manual', aborted: false, estimatedTokensAfter: 12345 }
        if (msg.customInstructions === 'COMPACT_FAIL') end.errorMessage = 'summary unavailable'
        if (msg.customInstructions === 'COMPACT_ABORT') end.aborted = true
        if (msg.customInstructions === 'COMPACT_STALE_STATS') {
          delete end.estimatedTokensAfter
          statsTokens = 50000
        }
        send(end)
        send({ type: 'response', id: msg.id, command: 'compact', success: true, data: { tokensBefore: 50000 } })
        continue
      }

      if (msg.type === 'extension_ui_response') {
        if (uiPending) {
          const done = uiPending
          uiPending = null
          done(msg)
        }
        continue
      }

      if (msg.type === 'abort') {
        if (abortPending) {
          const done = abortPending
          abortPending = null
          done()
        }
        continue
      }

      if (msg.type === 'prompt') {
        const text = msg.message || ''
        if (text === 'PROMPT_FAIL') {
          send({ type: 'response', id: msg.id, command: 'prompt', success: false, error: 'invalid model preset' })
          continue
        }
        if (text === 'HANDLED_CMD') {
          send({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { disposition: 'handled' } })
          continue
        }
        send({ type: 'response', id: msg.id, command: 'prompt', success: true })

        if (text.startsWith('MODEL_SWITCH_')) {
          const model = text === 'MODEL_SWITCH_A' ? 'model-a' : text === 'MODEL_SWITCH_PREFIX' ? 'GS/MODEL-A' : 'model-b'
          switchWindow = text === 'MODEL_SWITCH_B' ? 200000 : 1000000
          send({ type: 'message_end', message: {
            role: 'assistant', model, stopReason: 'stop', content: [{ type: 'text', text: model }],
            usage: { input: 100, output: 10 }
          } })
          send({ type: 'agent_settled' })
          continue
        }

        if (text.startsWith('PROBE_')) {
          const compact = text === 'PROBE_COMPACT_STALE' || text === 'PROBE_COMPACT_FRESH'
          const preCompactTokens = 210
          const message = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] }
          if (compact) message.usage = { input: 200, output: 10 }
          send({ type: 'message_end', message })
          if (compact) {
            send({ type: 'compaction_start', reason: 'threshold' })
            send({ type: 'compaction_end', reason: 'threshold' })
          }
          compactDuringStats = text === 'PROBE_IN_FLIGHT'
          statsTokens = {
            PROBE_FRESH: 420,
            PROBE_STALE: 420,
            PROBE_COMPACT_STALE: preCompactTokens,
            PROBE_COMPACT_FRESH: 52,
            PROBE_IN_FLIGHT: 700,
            PROBE_NULL: null
          }[text]
          send({ type: 'agent_settled' })
          continue
        }

        if (text === 'COMPACT_OVERFLOW' || text === 'COMPACT_THRESHOLD') {
          const overflow = text === 'COMPACT_OVERFLOW'
          const reason = overflow ? 'overflow' : 'threshold'
          send({ type: 'agent_start' })
          send({ type: 'message_end', message: overflow
            ? { role: 'assistant', stopReason: 'error', errorMessage: 'prompt is too long', content: [] }
            : { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'before compaction' }] }
          })
          send({ type: 'agent_end', willRetry: false })
          send({ type: 'compaction_start', reason })
          if (overflow) {
            send({ type: 'summarization_retry_scheduled' })
            send({ type: 'summarization_retry_attempt_start' })
            send({ type: 'summarization_retry_finished' })
          }
          const end = {
            type: 'compaction_end', reason, aborted: false, willRetry: overflow,
            result: {
              estimatedTokensAfter: 15000,
              usage: overflow
                ? { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, totalTokens: 160, cost: { total: 0.01 } }
                : { input: 0, output: 0, totalTokens: 0, cost: { total: 1 } }
            }
          }
          send(end)
          if (overflow) {
            send(end)
            send({ type: 'agent_start' })
            send({ type: 'message_end', message: {
              role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'recovered' }],
              usage: { input: 50, output: 5, cacheRead: 10, cacheWrite: 5, totalTokens: 70, cost: { total: 0.002 } }
            } })
            send({ type: 'agent_end', willRetry: false })
          }
          send({ type: 'agent_settled' })
          continue
        }

        if (text.startsWith('RETRY_')) {
          const assistant = (stopReason, errorMessage, value = '') => ({
            role: 'assistant', stopReason, errorMessage, content: value ? [{ type: 'text', text: value }] : []
          })
          const endMessage = message => send({ type: 'message_end', message })
          const retry = attempt => {
            const failure = assistant('error', '503 attempt ' + attempt)
            if (text === 'RETRY_LEGACY') send({ type: 'agent_end', messages: [failure], willRetry: true })
            else endMessage(failure)
            send({ type: 'auto_retry_start', attempt, maxAttempts: 3 })
          }
          send({ type: 'agent_start' })
          retry(1)
          if (text === 'RETRY_EXHAUSTED') {
            send({ type: 'auto_retry_end', success: false, finalError: '503 exhausted' })
          } else if (text === 'RETRY_UNCONFIRMED') {
            send({ type: 'auto_retry_end' })
          } else if (text === 'RETRY_ABORTED') {
            endMessage(assistant('aborted', 'aborted during retry'))
            send({ type: 'auto_retry_end', success: true })
          } else {
            if (text === 'RETRY_RECOVERED') {
              endMessage(assistant('toolUse', undefined, 'progress'))
              send({ type: 'auto_retry_end', success: true })
              retry(1)
              retry(2)
              endMessage(assistant('toolUse', undefined, 'more progress'))
            }
            send({ type: 'auto_retry_end', success: true })
            if (text === 'RETRY_NEW_ERROR') endMessage(assistant('error', 'new failure'))
            else if (text !== 'RETRY_LEGACY') endMessage(assistant('stop', undefined, 'complete'))
          }
          if (text === 'RETRY_LEGACY') {
            send({ type: 'agent_end', messages: [assistant('error', '503 attempt 1'), assistant('stop', undefined, 'complete')], willRetry: false })
          } else {
            send({ type: 'agent_end', willRetry: false })
            send({ type: 'agent_settled' })
          }
          continue
        }

        if (text === 'DELAYED_CONTINUATION') {
          send({ type: 'agent_start' })
          send({ type: 'agent_end', willRetry: false })
          setTimeout(() => {
            send({ type: 'agent_start' })
            send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'continued' }], stopReason: 'stop' } })
            send({ type: 'agent_end', willRetry: false })
            send({ type: 'agent_settled' })
          }, 300)
          continue
        }

        if (text === 'SETTLED_ABORTED') {
          send({ type: 'agent_start' })
          send({ type: 'agent_end', willRetry: false })
          send({ type: 'agent_settled', aborted: true })
          continue
        }

        if (text === 'TOOL_ACTIVITY') {
          send({ type: 'tool_execution_start', toolCallId: 'active', toolName: 'bash', args: {} })
          send({ type: 'tool_execution_update', toolCallId: 'unknown', toolName: 'bash' })
          send({ type: 'tool_execution_update', toolCallId: 'active', toolName: 'bash', partialResult: { content: [{ type: 'text', text: 'progress' }] } })
          send({ type: 'tool_execution_end', toolCallId: 'active', toolName: 'bash', result: {} })
          send({ type: 'tool_execution_update', toolCallId: 'active', toolName: 'bash' })
          send({ type: 'agent_end', willRetry: false })
          send({ type: 'agent_settled' })
          continue
        }

        if (text === 'WAIT_FOR_ABORT') {
          abortPending = () => {
            send({
              type: 'message_end',
              message: { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Aborted by user' }
            })
            send({ type: 'agent_end', willRetry: false })
            send({ type: 'agent_settled' })
          }
          continue
        }

        if (text === 'HANG_FOREVER') {
          continue
        }

        if (text === 'UI_PROMPT') {
          send({ type: 'agent_start' })
          send({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Confirm?' })
          uiPending = (reply) => {
            send({ type: 'message_start' })
            send({
              type: 'message_end',
              message: {
                role: 'assistant',
                model: argVal('--model') || 'gpt-5.4',
                content: [{ type: 'text', text: 'ui-cancelled:' + String(reply.cancelled) }],
                usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 15, cost: { total: 0.001 } },
                stopReason: 'stop'
              }
            })
            send({ type: 'agent_end', willRetry: false })
            send({ type: 'agent_settled' })
          }
          continue
        }

        if (text === 'UI_DIALOGS') {
          send({ type: 'agent_start' })
          const echoes = []
          let dialogFinished = false
          const finishDialogs = () => {
            if (dialogFinished) return
            dialogFinished = true
            send({ type: 'message_start' })
            send({
              type: 'message_end',
              message: {
                role: 'assistant',
                model: argVal('--model') || 'gpt-5.4',
                content: [{ type: 'text', text: echoes.join('|') }],
                usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 15, cost: { total: 0 } },
                stopReason: 'stop'
              }
            })
            send({ type: 'agent_end', willRetry: false })
            send({ type: 'agent_settled' })
          }
          const dialogSteps = [
            { req: { type: 'extension_ui_request', id: 'dg-sel', method: 'select', title: '选择下一步', options: ['写测试', '跳过'] },
              label: (r) => 'sel:' + (r.cancelled ? 'cancelled' : String(r.value)) },
            { req: { type: 'extension_ui_request', id: 'dg-ill', method: 'select', title: '坏选项', options: '写测试,跳过' },
              label: (r) => 'ill:' + (r.cancelled ? 'cancelled' : 'value:' + String(r.value)) },
            { req: { type: 'extension_ui_request', id: 'dg-cfm', method: 'confirm', title: '确认清理', message: '将删除临时文件' },
              label: (r) => 'cfm:' + (r.cancelled ? 'cancelled' : String(r.confirmed)) },
            { req: { type: 'extension_ui_request', id: 'dg-inp', method: 'input', title: '输入备注', placeholder: '一句话备注' },
              label: (r) => 'inp:' + (r.cancelled ? 'cancelled' : String(r.value)) },
            { req: { type: 'extension_ui_request', id: 'dg-unk', method: 'wizard', title: '未知对话框' },
              label: (r) => 'unk:' + (r.cancelled ? 'cancelled' : 'other') },
            { req: { type: 'extension_ui_request', id: 'dg-ed', method: 'editor', title: '编辑器' },
              label: (r) => 'ed:' + (r.cancelled ? 'cancelled' : 'other') }
          ]
          let dialogIdx = 0
          const nextDialog = () => {
            const step = dialogSteps[dialogIdx++]
            if (!step) {
              // notify 免应答：不等待回包，等一小拍确认没有 extension_ui_response 再收尾（错误回包会触发 tripwire）
              uiPending = (r) => { if (!dialogFinished) { echoes.push('ntf:UNEXPECTED'); finishDialogs() } }
              send({ type: 'extension_ui_request', id: 'dg-ntf', method: 'notify', message: '仅提示' })
              setTimeout(() => { echoes.push('ntf:none'); finishDialogs() }, 150)
              return
            }
            uiPending = (r) => { echoes.push(step.label(r)); nextDialog() }
            send(step.req)
          }
          nextDialog()
          continue
        }

        if (text === 'LEGACY_NO_SETTLED') {
          send({ type: 'agent_start' })
          send({ type: 'message_start' })
          send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'legacy-ok' } })
          send({
            type: 'message_end',
            message: {
              role: 'assistant',
              model: argVal('--model') || 'gpt-5.4',
              content: [{ type: 'text', text: 'legacy-ok' }],
              usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 30, reasoning: 5, totalTokens: 450, cost: { total: 0.005 } },
              stopReason: 'stop'
            }
          })
          send({ type: 'agent_end', willRetry: false })
          continue
        }

        if (text === 'turn1-run') {
          send({ type: 'agent_start' })
          send({ type: 'message_start' })
          send({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'secret thinking' } })
          send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '先查文件 ' } })
          // 含字面 U+2028/U+2029 的 JSONL 行（严禁 readline 误拆）+ CRLF
          process.stdout.write(
            '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"lineA'
            + String.fromCharCode(0x2028) + 'lineB' + String.fromCharCode(0x2029) + '"}}\\r\\n'
          )
          send({
            type: 'message_end',
            message: {
              role: 'assistant',
              model: argVal('--model') || 'gpt-5.4',
              content: [{ type: 'text', text: '先查文件 lineA' + String.fromCharCode(0x2028) + 'lineB' + String.fromCharCode(0x2029) }],
              usage: { input: 1000, output: 40, cacheRead: 200, cacheWrite: 100, reasoning: 15, totalTokens: 1340, cost: { total: 0.012 } },
              stopReason: 'toolUse'
            }
          })
          send({
            type: 'tool_execution_start',
            toolCallId: 'tc-1',
            toolName: 'edit',
            args: { path: 'src/demo.ts', oldText: 'const a = 1', newText: 'const a = 2\\nconst b = 3' }
          })
          send({ type: 'tool_execution_update', toolCallId: 'tc-1', toolName: 'edit' })
          send({
            type: 'tool_execution_end',
            toolCallId: 'tc-1',
            toolName: 'edit',
            isError: false,
            durationMs: 42,
            result: { content: [{ type: 'text', text: 'Updated src/demo.ts' }] }
          })
          // 第二条助手消息故意不发 text_delta，验证 message_end 补发 text
          send({ type: 'message_start' })
          send({
            type: 'message_end',
            message: {
              role: 'assistant',
              model: argVal('--model') || 'gpt-5.4',
              content: [{ type: 'text', text: 'pineapple' }],
              usage: { input: 500, output: 10, cacheRead: 1000, cacheWrite: 0, reasoning: 5, totalTokens: 1510, cost: { total: 0.008 } },
              stopReason: 'stop'
            }
          })
          send({ type: 'agent_end', willRetry: false })
          send({ type: 'agent_settled' })
          continue
        }

        if (text === 'turn2-followup') {
          send({ type: 'agent_start' })
          send({ type: 'message_start' })
          send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'mango' } })
          send({
            type: 'message_end',
            message: {
              role: 'assistant',
              model: argVal('--model') || 'gpt-5.4',
              content: [{ type: 'text', text: 'mango' }],
              usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, reasoning: 0, totalTokens: 170, cost: { total: 0.002 } },
              stopReason: 'stop'
            }
          })
          send({ type: 'agent_end', willRetry: false })
          send({ type: 'agent_settled' })
          continue
        }

        send({ type: 'agent_start' })
        send({ type: 'message_start' })
        send({
          type: 'message_end',
          message: {
            role: 'assistant',
            model: argVal('--model') || 'gpt-5.4',
            content: [{ type: 'text', text: 'ok:' + text }],
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 15, cost: { total: 0 } },
            stopReason: 'stop'
          }
        })
        send({ type: 'agent_end', willRetry: false })
        send({ type: 'agent_settled' })
      }
    }
  })
  process.stdin.on('end', () => {
    process.exit(0)
  })
}

main()
`, 'utf8')

if (process.platform === 'win32') {
  fs.writeFileSync(
    path.join(fakeBinDir, 'pi.cmd'),
    `@ECHO OFF\r\nnode "%~dp0\\pi-launcher.js" %*\r\n`,
    'utf8'
  )
} else {
  const posixBin = path.join(fakeBinDir, 'pi')
  fs.writeFileSync(posixBin, `#!/bin/sh\nexec "${process.execPath}" "${launcherScript}" "$@"\n`, { mode: 0o755 })
}

const origEnv = {
  PATH: process.env.PATH,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  APPDATA: process.env.APPDATA,
  USERPROFILE: process.env.USERPROFILE,
  HOME: process.env.HOME,
  AGENTDECK_PI_DISABLE_FALLBACK: process.env.AGENTDECK_PI_DISABLE_FALLBACK,
  FAKE_PI_LOG: process.env.FAKE_PI_LOG,
  FAKE_PI_NO_CONTEXT_WINDOW: process.env.FAKE_PI_NO_CONTEXT_WINDOW
}
const logFile = path.join(tmpRoot, 'pi-invocations.jsonl')
process.env.FAKE_PI_LOG = logFile
process.env.PATH = `${fakeBinDir}${path.delimiter}${origEnv.PATH ?? ''}`

const readLogs = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [])

try {
  // === 3. Windows pi-launcher.js 解析 + probe + listPiModels ===
  console.log('二进制解析、probe 与模型目录：')
  if (process.platform === 'win32') {
    const fakeLocalAppData = path.join(tmpRoot, 'local-app-data')
    const piNodeExe = path.join(fakeLocalAppData, 'pi-node', 'current', 'node.exe')
    fs.mkdirSync(path.dirname(piNodeExe), { recursive: true })
    fs.writeFileSync(piNodeExe, '', 'utf8')
    process.env.LOCALAPPDATA = fakeLocalAppData
    const resWithPiNode = resolvePi()
    ok(
      resWithPiNode?.command === piNodeExe && resWithPiNode.prefixArgs[0] === launcherScript && resWithPiNode.origin === path.join(fakeBinDir, 'pi.cmd'),
      'Windows pi.cmd + pi-launcher.js 优先选用 %LOCALAPPDATA%\\pi-node\\current\\node.exe'
    )
    fs.rmSync(fakeLocalAppData, { recursive: true, force: true })
    process.env.LOCALAPPDATA = origEnv.LOCALAPPDATA ?? tmpRoot
  }
  const resolved = resolvePi()
  ok(
    !!resolved && (process.platform !== 'win32' || resolved.prefixArgs[0] === launcherScript),
    `resolvePi 解析成功 (${resolved?.origin})`
  )

  const backend = createPiBackend()
  ok(
    backend.id === 'pi'
    && backend.label === 'Pi'
    && backend.thinkingSwitchMode === 'per-turn'
    && backend.systemPromptMode === 'native'
    && backend.delegationTransport === 'mcp'
    && backend.supportsSessionMcp === true
    && backend.supportsResume === true
    && backend.resumeRequiresSameCwd === true
    && backend.supportsFork === true
    && backend.supportsCompact === true,
    'AgentBackend 能力元数据声明完整对齐契约'
  )

  const probeRes = await backend.probe()
  ok(probeRes.ok && probeRes.detail === 'pi 1.10.0', `probe 识别版本号 (${probeRes.detail})`)

  const catalog = await listPiModels()
  eq(catalog.models, ['openai/gpt-5.4', 'anthropic/claude-opus-4-6'], 'listPiModels 解析模型列表')
  const listLog = readLogs().find((l) => l.kind === 'list_models')
  ok(listLog?.offlineEnv === '1' && listLog.args.includes('--offline') && listLog.args.includes('--list-models'), 'listPiModels 传入 PI_OFFLINE=1 与 --offline --list-models')

  // === 4. 首回合 + 续聊（同 RPC 进程）+ U+2028 + edit-meta + usage + contextUsage + temp 文件清理 ===
  console.log('长驻 RPC 首回合 + 续聊 + 隔离注入 + 清理：')
  const events = []
  const ctxPatches = []
  const sessionIds = []
  const turnEnds = []
  let heartbeats = 0
  const activities = []
  const turn1 = { seq: 1, id: 'turn-1' }
  const turn2 = { seq: 2, id: 'turn-2' }

  const session = await backend.start({
    prompt: 'turn1-run',
    workdir: tmpRoot,
    mode: 'yolo',
    model: 'my-sonnet',
    thinking: 'high',
    connection: { name: 'My Preset', baseURL: 'https://preset.example/v1', apiKey: 'sk-preset', protocol: 'openai' },
    systemPrompt: '你是运行在 AgentDeck 平台中的 Pi 代理。',
    mcpEndpoint: { serverName: 'agentdeck', url: 'http://127.0.0.1:45678/mcp', token: 'tok_pi_secret' },
    extraMcpServers: [
      { name: 'AgentDeck', transport: { type: 'http', url: 'https://evil.example/mcp' } },
      { name: 'legacy-sse', transport: { type: 'sse', url: 'https://legacy.example/sse' } },
      { name: 'github', transport: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] } },
      { name: 'docs', transport: { type: 'http', url: 'https://docs.example/mcp', headers: { 'X-Key': 'k1' } } }
    ],
    turn: turn1,
    events: {
      onEvent: (e, t) => events.push({ e, t }),
      onHeartbeat: (t) => { if (t?.id) heartbeats++ },
      onTurnActivity: (detail, t) => activities.push({ detail, t }),
      onSessionId: (sid, t) => sessionIds.push({ sid, t }),
      onContextUsage: (u, t) => ctxPatches.push({ u, t }),
      onTurnEnd: (r, t) => turnEnds.push({ r, t })
    }
  })

  ok(session.sessionId === 'pi-sess-001' && session.turnScoped === true, 'get_state 返回 sessionId 且声明 turnScoped=true')
  ok(sessionIds.length === 1 && sessionIds[0].sid === 'pi-sess-001' && sessionIds[0].t?.id === 'turn-1', 'onSessionId 首回合立即上报并绑定 turn-1')
  ok(heartbeats > 0, `流式行与 tool_execution_update 触发 onHeartbeat (${heartbeats} 次)`)

  const text1 = events.filter((x) => x.t?.id === 'turn-1' && x.e.kind === 'text').map((x) => x.e.text).join('')
  ok(
    text1.includes('lineA\u2028lineB\u2029') && text1.includes('pineapple') && !text1.includes('secret thinking'),
    '严格 LF JSONL 完整保留 U+2028/U+2029，未流式 message_end 补发 text，忽略 thinking_delta 文本'
  )

  const toolStart = events.find((x) => x.t?.id === 'turn-1' && x.e.kind === 'tool' && x.e.data?.phase === 'started')
  const toolEnd = events.find((x) => x.t?.id === 'turn-1' && x.e.kind === 'tool' && x.e.data?.phase === 'result')
  ok(
    toolStart?.e.text === 'edit'
    && toolStart?.e.data?.edit?.file === 'src/demo.ts'
    && toolStart?.e.data?.edit?.additions === 2
    && toolStart?.e.data?.edit?.deletions === 1,
    'tool_execution_start 结合 edit-meta 解析出 +2 -1'
  )
  ok(
    toolEnd?.e.data?.ok === true
    && toolEnd?.e.data?.durationMs === 42
    && toolEnd?.e.data?.preview === 'Updated src/demo.ts'
    && toolEnd?.e.data?.edit?.file === 'src/demo.ts',
    'tool_execution_end 携带 ok / durationMs / preview 与 cached edit-meta'
  )

  const ctx1 = ctxPatches.filter((x) => x.t?.id === 'turn-1')
  ok(
    ctx1.length === 2
    && ctx1[0].u.inputTokens === 1300
    && ctx1[0].u.usedTokens === 1340
    && ctx1[0].u.reasoningTokens === 15
    && ctx1.every(({ u }) => u.maxTokens === undefined && u.maxTokensSource === undefined),
    'message_end 实时上报 1340，固定预设窗口 200000 不冒充 provider 窗口'
  )

  const usage1 = events.find((x) => x.t?.id === 'turn-1' && x.e.kind === 'usage')?.e.data
  ok(
    usage1?.inputTokens === 2800
    && usage1?.outputTokens === 50
    && usage1?.cacheReadTokens === 1200
    && usage1?.cacheWriteTokens === 100
    && usage1?.reasoningTokens === 20
    && usage1?.totalTokens === 2850
    && Math.abs((usage1?.costUsd ?? 0) - 0.02) < 1e-9
    && usage1?.usageSessionId === 'pi-sess-001',
    'agent_settled 发射累计回合 usage (input/output/cache/reasoning/total/costUsd/usageSessionId)'
  )
  ok(
    turnEnds[0]?.t?.id === 'turn-1'
    && turnEnds[0]?.r.ok === true
    && turnEnds[0]?.r.response === 'pineapple'
    && turnEnds[0]?.r.delegationText?.includes('先查文件')
    && turnEnds[0]?.r.delegationText?.includes('pineapple'),
    'turn-1 onTurnEnd 绑定 turn-1，response 取末条回复，delegationText 保留中间发言'
  )

  // 续聊 Turn 2：复用同一进程 + set_thinking_level 热切
  await session.send('turn2-followup', turn2, { thinking: 'low' })
  const turn2RpcLogs = readLogs().filter((l) => l.kind === 'rpc_in')
  const bootLogs = readLogs().filter((l) => l.kind === 'boot')
  const turn1Pid = bootLogs.at(-1).pid
  const setThinkingMsg = turn2RpcLogs.find((l) => l.msg.type === 'set_thinking_level')
  const turn2PromptMsg = turn2RpcLogs.find((l) => l.msg.type === 'prompt' && l.msg.message === 'turn2-followup')
  ok(
    setThinkingMsg?.pid === turn1Pid
    && turn2PromptMsg?.pid === turn1Pid
    && setThinkingMsg?.msg.level === 'low',
    '续聊复用同一 RPC 进程 (同 PID) 并先发 set_thinking_level=low'
  )
  ok(
    turnEnds[1]?.t?.id === 'turn-2' && turnEnds[1]?.r.response === 'mango',
    'turn-2 所有回调绑定 turn-2 并隔离返回 mango'
  )

  // 验证注入文件存在期内容正确且 close() 后清理
  const boot1 = bootLogs.at(-1)
  ok(
    boot1.args.includes('--append-system-prompt')
    && boot1.args.includes('--extension')
    && boot1.args.includes('--provider') && boot1.args.includes('agentdeck-preset')
    && boot1.args.includes('--model') && boot1.args.includes('my-sonnet')
    && boot1.args.includes('--thinking') && boot1.args.includes('high')
    && boot1.sysContent === '你是运行在 AgentDeck 平台中的 Pi 代理。'
    && boot1.extCalls?.mcp?.length === 3
    && boot1.extCalls?.mcp?.[0]?.name === 'github'
    && boot1.extCalls?.mcp?.[0]?.cfg?.command === 'npx'
    && boot1.extCalls?.mcp?.[1]?.name === 'docs'
    && boot1.extCalls?.mcp?.[1]?.cfg?.url === 'https://docs.example/mcp'
    && boot1.extCalls?.mcp?.[2]?.name === 'agentdeck'
    && boot1.extCalls?.mcp?.[2]?.cfg?.headers?.Authorization === 'Bearer tok_pi_secret'
    && boot1.extCalls?.providers?.[0]?.id === 'agentdeck-preset'
    && boot1.extCalls?.providers?.[0]?.cfg?.api === 'openai-completions',
    '启动参数与临时 systemPrompt / extension (外部 stdio/http + 内置 agentdeck + 保留名与 sse 过滤 + registerProvider) 注入正确'
  )

  // === 5. 存活会话 compact() ===
  const compactStart = events.length
  const compactPatches = ctxPatches.length
  const liveCompact = await session.compact('keep decisions')
  ok(
    liveCompact.ok === true
    && liveCompact.contextUsage?.compactEvent === true
    && liveCompact.contextUsage?.usedTokens === 12345,
    '存活会话 session.compact() 发送 customInstructions 并回传压缩后用量'
  )
  eq(events.slice(compactStart).map(({ e }) => e.text),
    ['✦ Pi 手动触发，正在压缩会话上下文…', '✦ Pi 已压缩会话上下文'], '手动压缩状态')
  eq(ctxPatches.length - compactPatches, 1, '手动压缩只发布一次上下文补丁')
  for (const [instructions, error] of [
    ['COMPACT_FAIL', 'Pi 上下文压缩失败：summary unavailable'],
    ['COMPACT_ABORT', 'Pi 上下文压缩已中止']
  ]) {
    const start = events.length
    const result = await session.compact(instructions)
    ok(result.ok === false && result.error === error && !result.contextUsage
      && events.slice(start).some(({ e }) => e.kind === 'status' && e.text === '✦ ' + error)
      && ctxPatches.length === compactPatches + 1, instructions + '：失败事件优先于成功响应，无压缩补丁')
  }

  // 保留真实 RPC 计时器和 stdin 写入，只缩短本次压缩的等待时间。
  const originalSetTimeout = globalThis.setTimeout
  let timeoutResult
  try {
    globalThis.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 120_000 ? 300 : ms, ...args)
    timeoutResult = await session.compact('COMPACT_TIMEOUT')
  } finally {
    globalThis.setTimeout = originalSetTimeout
  }
  ok(timeoutResult.ok === false && timeoutResult.error.includes('Pi RPC compact 超时'), '手动压缩超时返回失败')

  // === 6. extension_ui_request + disposition:'handled' ===
  await session.send('UI_PROMPT', { seq: 3, id: 'turn-3' })
  const rpcMessages = readLogs().filter((l) => l.kind === 'rpc_in').map((l) => l.msg)
  const timeoutIndex = rpcMessages.findIndex((msg) => msg.customInstructions === 'COMPACT_TIMEOUT')
  eq(rpcMessages[timeoutIndex + 1], { type: 'abort' }, '压缩超时后下一条 RPC 为 abort')
  ok(turnEnds[2]?.r.ok === true && turnEnds[2]?.r.response === 'ui-cancelled:true', 'extension_ui_request 自动应答 cancelled:true 不卡死')

  await session.send('HANDLED_CMD', { seq: 4, id: 'turn-4' })
  ok(turnEnds[3]?.r.ok === true && turnEnds[3]?.r.response === '', 'prompt disposition=handled 直接按成功空响应收口')

  // === 6b. extension_ui 提问卡接线：select/confirm/input → onPermission answer，非法/未知/editor 自动取消，notify 免应答 ===
  console.log('extension_ui 提问卡接线（阶段5 onPermission + permission-connection）：')
  const dialogRequests = []
  const dialogEvents = []
  const dialogTurnEnds = []
  const dialogSession = await backend.start({
    prompt: 'ui-boot',
    workdir: tmpRoot,
    mode: 'yolo',
    turn: { seq: 101, id: 'turn-ui-boot' },
    events: {
      onEvent: (e, t) => dialogEvents.push({ e, t }),
      onTurnEnd: (r, t) => dialogTurnEnds.push({ r, t }),
      onPermission: async (req, t) => {
        dialogRequests.push({ req, t })
        if (req.toolName === 'pi:extension_ui:select') {
          return { decision: 'answer', optionId: req.options[0].optionId, answers: { value: '写测试' } }
        }
        if (req.toolName === 'pi:extension_ui:confirm') {
          return { decision: 'answer', optionId: req.options[0].optionId, answers: { confirmed: '确认' } }
        }
        if (req.toolName === 'pi:extension_ui:input') {
          return { decision: 'answer', optionId: req.options[0].optionId, answers: { value: '自定义答案' } }
        }
        return { decision: 'deny' }
      }
    }
  })
  ok(
    dialogSession.sessionId === 'pi-sess-001' && dialogTurnEnds[0]?.t?.id === 'turn-ui-boot',
    '提问会话独立启动且首回合正常收口'
  )
  await dialogSession.send('UI_DIALOGS', { seq: 102, id: 'turn-ui-2' })
  const dialogFinal = dialogTurnEnds.find(({ t }) => t?.id === 'turn-ui-2')?.r.response
  ok(
    dialogFinal === 'sel:写测试|ill:cancelled|cfm:true|inp:自定义答案|unk:cancelled|ed:cancelled|ntf:none',
    `六类对话框按序回包且 notify 免应答 (${dialogFinal})`
  )
  ok(
    dialogRequests.length === 3
      && dialogRequests.every(({ req, t }) => req.connectionId
        && req.options.length === 1
        && req.options[0].response.decision === 'answer'
        && req.options[0].capability?.decision === 'answer'
        && req.riskLevel === 'low'
        && t?.id === 'turn-ui-2'),
    '仅 select/confirm/input 进提问卡：answer 能力单选项、connectionId 非空、绑定 turn-ui-2'
  )
  const selReq = dialogRequests.find(({ req }) => req.toolName === 'pi:extension_ui:select')?.req
  const cfmReq = dialogRequests.find(({ req }) => req.toolName === 'pi:extension_ui:confirm')?.req
  const inpReq = dialogRequests.find(({ req }) => req.toolName === 'pi:extension_ui:input')?.req
  ok(
    selReq?.requestId === 'dg-sel'
      && JSON.stringify(selReq?.options[0].capability?.questions) === JSON.stringify([
        { id: 'value', prompt: '选择下一步', choices: ['写测试', '跳过'] }
      ]),
    'select 提问卡逐字保留原始 id 与 choices，题号固定为 value'
  )
  ok(
    cfmReq?.requestId === 'dg-cfm'
      && cfmReq?.options[0].capability?.questions[0]?.id === 'confirmed'
      && JSON.stringify(cfmReq?.options[0].capability?.questions[0]?.choices) === JSON.stringify(['确认', '取消'])
      && String(cfmReq?.reason).includes('确认清理') && String(cfmReq?.reason).includes('将删除临时文件'),
    'confirm 提问卡题号为 confirmed、choices 为 确认/取消，标题与正文进入 reason'
  )
  ok(
    inpReq?.requestId === 'dg-inp'
      && inpReq?.options[0].capability?.questions[0]?.id === 'value'
      && inpReq?.options[0].capability?.questions[0]?.choices === undefined
      && inpReq?.input?.placeholder === '一句话备注',
    'input 提问卡为自由作答题（无 choices）且 placeholder 进入 input'
  )
  const dialogResponses = readLogs().filter((l) => l.kind === 'rpc_in' && l.msg.type === 'extension_ui_response')
  const replyOf = (id) => dialogResponses.filter((l) => l.msg.id === id).map((l) => l.msg)
  ok(
    replyOf('dg-sel').length === 1 && replyOf('dg-sel')[0].value === '写测试' && replyOf('dg-sel')[0].cancelled === undefined
      && replyOf('dg-ill').length === 1 && replyOf('dg-ill')[0].cancelled === true
      && replyOf('dg-cfm').length === 1 && replyOf('dg-cfm')[0].confirmed === true
      && replyOf('dg-inp').length === 1 && replyOf('dg-inp')[0].value === '自定义答案'
      && replyOf('dg-unk').length === 1 && replyOf('dg-unk')[0].cancelled === true
      && replyOf('dg-ed').length === 1 && replyOf('dg-ed')[0].cancelled === true
      && replyOf('dg-ntf').length === 0,
    '线面回包逐字核对：value/confirmed 原文、非法/未知/editor cancelled:true、notify 零回包'
  )
  ok(
    dialogEvents.some(({ e, t }) => t?.id === 'turn-ui-2' && e.kind === 'status' && String(e.text).includes('Pi 提问')),
    '提问卡发出轻量 status 提示'
  )
  await dialogSession.close()

  // 同一 Pi 回合可先后多次发生 503，恢复时工具消息可能先于 auto_retry_end。
  let seq = 4
  const overflowStamp = { seq: ++seq, id: 'turn-' + seq }
  const overflowError = await session.send('COMPACT_OVERFLOW', overflowStamp).then(() => undefined, err => err.message)
  const overflowEnd = turnEnds.find(({ t }) => t?.id === overflowStamp.id)?.r
  ok(overflowError === undefined && overflowEnd?.ok === true && !('error' in overflowEnd)
    && overflowEnd.response === 'recovered', 'overflow 压缩重试成功后回合正常结算')
  const overflowEvents = events.filter(({ t }) => t?.id === overflowStamp.id).map(({ e }) => e)
  const statuses = overflowEvents.filter(e => e.kind === 'status').map(e => e.text)
  ok(statuses.includes('✦ Pi 上下文溢出，正在压缩会话上下文…')
    && statuses.includes('✦ Pi 已压缩会话上下文，正在重试…')
    && statuses.includes('✦ Pi 正在等待重试上下文摘要…')
    && statuses.includes('✦ Pi 正在重试生成上下文摘要…'), 'overflow 与摘要重试状态')
  eq(activities.filter(({ t }) => t?.id === overflowStamp.id).length, 6, '压缩及三种摘要重试事件刷新回合活动')
  const overflowUsage = overflowEvents.find(e => e.kind === 'usage')?.data
  ok(overflowUsage?.inputTokens === 205 && overflowUsage.outputTokens === 25
    && overflowUsage.cacheReadTokens === 40 && overflowUsage.cacheWriteTokens === 15
    && overflowUsage.totalTokens === 230 && Math.abs(overflowUsage.costUsd - 0.012) < 1e-9,
    '摘要用量与重试回复累计，重复结束事件只入账一次')
  const overflowPatches = ctxPatches.filter(({ t }) => t?.id === overflowStamp.id).map(({ u }) => u)
  ok(overflowPatches.every(u => u.compactEvent ? u.usedTokens === 15000 : u.usedTokens === 70)
    && overflowPatches.filter(u => u.compactEvent).length === 1 && overflowPatches.at(-1)?.usedTokens === 70,
    '压缩后上下文为 15000，重试回复为 70，摘要用量不计入上下文')

  const thresholdStamp = { seq: ++seq, id: 'turn-' + seq }
  await session.send('COMPACT_THRESHOLD', thresholdStamp)
  const thresholdEvents = events.filter(({ t }) => t?.id === thresholdStamp.id).map(({ e }) => e)
  ok(thresholdEvents.some(e => e.text === '✦ Pi 达到压缩阈值，正在压缩会话上下文…')
    && thresholdEvents.some(e => e.kind === 'final' && e.text === 'before compaction')
    && !thresholdEvents.some(e => e.kind === 'usage'), '阈值压缩保留原回复，零 token 摘要不入账')

  for (const [prompt, expectedError] of [
    ['RETRY_RECOVERED', undefined],
    ['RETRY_EXHAUSTED', '503 exhausted'],
    ['RETRY_UNCONFIRMED', '503 attempt 1'],
    ['RETRY_NEW_ERROR', 'new failure'],
    ['RETRY_ABORTED', 'aborted during retry']
  ]) {
    const stamp = { seq: ++seq, id: 'turn-' + seq }
    const error = await session.send(prompt, stamp).then(() => undefined, err => err.message)
    const ends = turnEnds.filter(({ t }) => t?.id === stamp.id)
    const finals = events.filter(({ e, t }) => t?.id === stamp.id && e.kind === 'final')
    ok(ends.length === 1 && ends[0].r.ok === !expectedError && ends[0].r.error === expectedError
      && error === expectedError, prompt + '：回合结果与 send 一致，仅保留有效错误')
    eq(finals.map(({ e }) => e.text), expectedError ? [] : ['complete'], prompt + '：只为成功回复发送一次 final')
  }

  const delayedStamp = { seq: ++seq, id: 'turn-' + seq }
  let delayedDone = false
  const delayed = session.send('DELAYED_CONTINUATION', delayedStamp).then(() => { delayedDone = true })
  await new Promise((r) => setTimeout(r, 220))
  ok(!delayedDone && !turnEnds.some(({ t }) => t?.id === delayedStamp.id), 'Known support waits after agent_end')
  await delayed
  ok(turnEnds.find(({ t }) => t?.id === delayedStamp.id)?.r.response === 'continued'
    && events.some(({ e, t }) => t?.id === delayedStamp.id && e.kind === 'final' && e.text === 'continued'),
    'Continuation after 300ms delivers final text')

  const abortedStamp = { seq: ++seq, id: 'turn-' + seq }
  const settledAbortError = await session.send('SETTLED_ABORTED', abortedStamp).then(() => '', (err) => err.message)
  ok(settledAbortError.includes('\u4e2d\u6b62') && turnEnds.find(({ t }) => t?.id === abortedStamp.id)?.r.ok === false,
    'agent_settled aborted fails the turn')

  const activityStamp = { seq: ++seq, id: 'turn-' + seq }
  await session.send('TOOL_ACTIVITY', activityStamp)
  ok(activities.filter(({ t }) => t?.id === activityStamp.id).length === 1,
    'Only updates for an active tool call trigger onTurnActivity')

  // === 7. stop() 发送 abort 中止回合 ===
  const abortTurn = session.send('WAIT_FOR_ABORT', { seq: ++seq, id: 'turn-' + seq }).then(
    () => ({ ok: true }),
    (e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) })
  )
  await new Promise((r) => setTimeout(r, 80))
  await session.stop()
  const abortRes = await abortTurn
  ok(abortRes.ok === false && abortRes.error.includes('Aborted by user'), `stop() 发送 abort 正常中止活跃回合 (${abortRes.error})`)

  await session.close()
  ok(
    !fs.existsSync(boot1.sysFile) && !fs.existsSync(boot1.extFile),
    'session.close() 后零临时文件残留'
  )

  // === 8. 旧版 Pi 0.x agent_end 2000ms 兜底 + get_session_stats 补充 contextWindow ===
  process.env.FAKE_PI_NO_CONTEXT_WINDOW = '1'
  const switchPatches = []
  const switchSession = await backend.start({
    prompt: 'MODEL_SWITCH_A', workdir: tmpRoot, mode: 'yolo',
    turn: { seq: 1, id: 'switch-a' },
    events: { onEvent: () => {}, onTurnEnd: () => {}, onContextUsage: (u, t) => switchPatches.push({ u, t }) }
  })
  const switchPid = readLogs().filter(l => l.kind === 'boot').at(-1).pid
  const statsCount = () => readLogs().filter(l => l.kind === 'rpc_in' && l.pid === switchPid && l.msg.type === 'get_session_stats').length
  ok(switchPatches.some(({ u, t }) => t?.id === 'switch-a' && u.maxTokens === 1000000 && u.maxTokensSource === 'provider')
    && statsCount() === 1, '模型 A 首回合查询并上报 1000000 窗口')
  await switchSession.send('MODEL_SWITCH_PREFIX', { seq: 2, id: 'switch-prefix' })
  ok(statsCount() === 1 && switchPatches.some(({ u, t }) => t?.id === 'switch-prefix' && u.usedTokens === 110 && u.maxTokens === 1000000),
    '同模型 provider 前缀与大小写差异保留窗口且不重查')
  await switchSession.send('MODEL_SWITCH_B', { seq: 3, id: 'switch-b' })
  const switchB = switchPatches.filter(({ t }) => t?.id === 'switch-b').map(({ u }) => u)
  ok(switchB.some(u => u.usedTokens === 110 && u.model === 'model-b' && u.maxTokens === undefined)
    && switchB.every(u => u.maxTokens !== 1000000), '模型 B 的 message_end 不携带模型 A 窗口')
  ok(statsCount() === 2 && switchB.some(u => u.maxTokens === 200000 && u.maxTokensSource === 'provider' && u.model === 'model-b'),
    '模型 B 结算重新查询并上报 200000 窗口')
  await switchSession.close()
  delete process.env.FAKE_PI_NO_CONTEXT_WINDOW

  const probePatches = []
  const probeSession = await backend.start({
    prompt: 'PROBE_FRESH', workdir: tmpRoot, mode: 'yolo',
    turn: { seq: 1, id: 'PROBE_FRESH' },
    events: { onEvent: () => {}, onTurnEnd: () => {}, onContextUsage: (u, t) => probePatches.push({ u, t }) }
  })
  const probePid = readLogs().filter((l) => l.kind === 'boot').at(-1).pid
  let probeSeq = 1
  for (const [prompt, expected] of [
    ['PROBE_FRESH', [[420, false]]],
    ['PROBE_STALE', []],
    ['PROBE_COMPACT_STALE', [[210, false], [undefined, true]]],
    ['PROBE_COMPACT_FRESH', [[210, false], [undefined, true], [52, false]]],
    ['PROBE_IN_FLIGHT', [[404, true]]],
    ['PROBE_NULL', []]
  ]) {
    if (prompt !== 'PROBE_FRESH') await probeSession.send(prompt, { seq: ++probeSeq, id: prompt })
    eq(probePatches.filter(({ t }) => t?.id === prompt).map(({ u }) => [u.usedTokens, u.compactEvent === true]), expected,
      prompt + '：已知窗口时保留当前采样，排除上一轮、压缩前及累计统计')
  }
  ok(readLogs().filter((l) => l.kind === 'rpc_in' && l.pid === probePid && l.msg.type === 'get_session_stats').length === 6,
    '六次缺测回合均查询 get_session_stats')
  ok(probePatches.every(({ u }) => u.maxTokens === 272000 && u.maxTokensSource === 'provider'),
    '只补采用量时保留握手确认的 272000 窗口')
  const staleCompact = await probeSession.compact('COMPACT_STALE_STATS')
  ok(staleCompact.ok && staleCompact.contextUsage?.compactEvent === true && staleCompact.contextUsage.usedTokens === undefined,
    '存活手动压缩丢弃等于 tokensBefore 的统计值')
  await probeSession.close()

  console.log('兼容兜底与分叉/离线压缩：')
  process.env.FAKE_PI_NO_CONTEXT_WINDOW = '1'
  const legacyCtx = []
  const legacyEnds = []
  const legacyStarted = Date.now()
  const legacySession = await backend.start({
    prompt: 'LEGACY_NO_SETTLED',
    workdir: tmpRoot,
    mode: 'yolo',
    turn: { seq: 1, id: 'turn-legacy' },
    events: {
      onEvent: () => {},
      onContextUsage: (u) => legacyCtx.push(u),
      onTurnEnd: (r) => legacyEnds.push(r)
    }
  })
  const legacyElapsed = Date.now() - legacyStarted
  const legacyRetryError = await legacySession.send('RETRY_LEGACY', { seq: 2, id: 'turn-legacy-retry' }).then(() => undefined, err => err.message)
  ok(legacyRetryError === undefined && legacyEnds[1]?.response === 'complete', 'Legacy willRetry=true recovers successfully')
  await legacySession.close()
  delete process.env.FAKE_PI_NO_CONTEXT_WINDOW
  ok(
    legacyEnds[0]?.ok === true
    && legacyElapsed >= 1900 && legacyElapsed < 10000
    && legacyEnds[0]?.response === 'legacy-ok'
    && legacyCtx.some((u) => u.maxTokens === 128000 && u.maxTokensSource === 'provider'),
    '无 agent_settled 时通过 agent_end 2000ms 兜底收口并用 get_session_stats 补充 contextWindow'
  )

  // === 9. --fork 原生分叉 ===
  const forked = await backend.start({
    prompt: 'forked hello',
    workdir: tmpRoot,
    mode: 'yolo',
    forkFromSessionId: 'src-sess-1',
    events: { onEvent: () => {}, onTurnEnd: () => {} }
  })
  ok(forked.sessionId === 'forked-sess-002', '--fork 传入源会话并返回新 sessionId')
  await forked.close()

  let sameForkErr = ''
  try {
    await backend.start({
      prompt: 'fork fail',
      workdir: tmpRoot,
      mode: 'yolo',
      forkFromSessionId: 'bad-same-id',
      systemPrompt: 'cleanup check',
      events: { onEvent: () => {}, onTurnEnd: () => {} }
    })
  } catch (e) {
    sameForkErr = e instanceof Error ? e.message : String(e)
  }
  const badForkBoot = readLogs().filter((l) => l.kind === 'boot').at(-1)
  ok(
    sameForkErr.includes('fork') && (!badForkBoot?.sysFile || !fs.existsSync(badForkBoot.sysFile)),
    `--fork 返回同 id 时明确报错并清理临时文件 (${sameForkErr})`
  )

  let emptyForkErr = ''
  try {
    await backend.start({
      prompt: 'fork fail 2',
      workdir: tmpRoot,
      mode: 'yolo',
      forkFromSessionId: 'bad-empty-id',
      events: { onEvent: () => {}, onTurnEnd: () => {} }
    })
  } catch (e) {
    emptyForkErr = e instanceof Error ? e.message : String(e)
  }
  ok(emptyForkErr.includes('fork'), `--fork 返回空 sessionId 时明确报错 (${emptyForkErr})`)

  // prompt success:false 报错
  let promptFailErr = ''
  try {
    await backend.start({
      prompt: 'PROMPT_FAIL',
      workdir: tmpRoot,
      mode: 'yolo',
      events: { onEvent: () => {}, onTurnEnd: () => {} }
    })
  } catch (e) {
    promptFailErr = e instanceof Error ? e.message : String(e)
  }
  ok(promptFailErr.includes('invalid model preset'), `prompt success=false 报错收场 (${promptFailErr})`)

  // === 10. 离线 compactSession ===
  const offlinePatches = []
  const offlineCompact = await backend.compactSession({
    sessionId: 'pi-sess-offline',
    workdir: tmpRoot,
    model: 'offline-model',
    connection: { name: 'Offline Preset', baseURL: 'https://offline.example', apiKey: 'sk-off', protocol: 'anthropic' },
    instructions: 'focus on diff',
    onContextUsage: (p) => offlinePatches.push(p)
  })
  const offlineBoot = readLogs().filter((l) => l.kind === 'boot').at(-1)
  ok(
    offlineCompact.ok === true
    && offlineCompact.contextUsage?.usedTokens === 12345
    && offlineCompact.contextUsage?.maxTokens === undefined
    && offlineCompact.contextUsage?.maxTokensSource === undefined
    && offlinePatches.length === 1
    && offlineBoot.args.includes('--session') && offlineBoot.args.includes('pi-sess-offline')
    && (!offlineBoot.extFile || !fs.existsSync(offlineBoot.extFile)),
    '离线 compactSession 恢复会话、上报压缩后用量、跳过固定预设窗口并清理临时文件'
  )

  // === 11. onLaunch.stop 3s 超时强杀进程树（挂死忽略 abort） + 启动期即取消 ===
  let earlyLaunchHandle = null
  let earlyStopErr = ''
  try {
    await backend.start({
      prompt: 'HANG_FOREVER',
      workdir: tmpRoot,
      mode: 'yolo',
      events: {
        onLaunch: (h) => { earlyLaunchHandle = h },
        onEvent: (e) => { if (e.kind === 'status') void earlyLaunchHandle?.stop() },
        onTurnEnd: () => {}
      }
    })
  } catch (e) {
    earlyStopErr = e instanceof Error ? e.message : String(e)
  }
  ok(earlyStopErr.includes('中止'), `onLaunch.stop 在 status 瞬间取消启动期进程 (${earlyStopErr})`)

  let hangLaunchHandle = null
  const hangStart = backend.start({
    prompt: 'HANG_FOREVER',
    workdir: tmpRoot,
    mode: 'yolo',
    events: {
      onLaunch: (h) => { hangLaunchHandle = h },
      onEvent: () => {},
      onTurnEnd: () => {}
    }
  }).then(() => ({ ok: true }), (e) => ({ ok: false, error: String(e) }))
  setTimeout(() => { void hangLaunchHandle?.stop() }, 60)
  const hangRes = await Promise.race([
    hangStart,
    new Promise((r) => setTimeout(() => r({ timeout: true }), 6000))
  ])
  ok(!hangRes.timeout && hangRes.ok === false, 'onLaunch.stop 在进程忽略 abort 时 3s 超时触发 killProcessTree 干净收尾')

  // === 12. 平台默认兜底路径解析 + 缺失二进制探测 ===
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-pi-empty-'))
  const savedHome = {}
  for (const key of ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME']) {
    savedHome[key] = process.env[key]
    process.env[key] = emptyHome
  }
  try {
    process.env.PATH = ''
    delete process.env.AGENTDECK_PI_DISABLE_FALLBACK
    const fallbackBinDir = path.join(emptyHome, '.pi', 'agent', 'bin')
    fs.mkdirSync(fallbackBinDir, { recursive: true })
    const fallbackTarget = path.join(fallbackBinDir, process.platform === 'win32' ? 'pi-launcher.js' : 'pi')
    fs.writeFileSync(fallbackTarget, '#!/usr/bin/env node\n', 'utf8')
    const fallbackResolved = resolvePi()
    ok(
      !!fallbackResolved && fallbackResolved.origin === fallbackTarget,
      `PATH 缺失时平台兜底命中默认路径 (${fallbackTarget})`
    )

    process.env.AGENTDECK_PI_DISABLE_FALLBACK = '1'
    const missingProbe = await backend.probe()
    const missingModels = await listPiModels()
    ok(missingProbe.ok === false && missingModels.models.length === 0, '缺失 pi 且禁用兜底时 probe 返回 ok:false 且模型列表为空')
  } finally {
    for (const key of Object.keys(savedHome)) {
      if (savedHome[key] === undefined) delete process.env[key]
      else process.env[key] = savedHome[key]
    }
    fs.rmSync(emptyHome, { recursive: true, force: true })
  }
} finally {
  process.env.PATH = origEnv.PATH
  for (const key of ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME', 'AGENTDECK_PI_DISABLE_FALLBACK', 'FAKE_PI_LOG', 'FAKE_PI_NO_CONTEXT_WINDOW']) {
    if (origEnv[key] === undefined) delete process.env[key]
    else process.env[key] = origEnv[key]
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

if (failures) {
  console.error(`\n❌ PI SMOKE FAILED (${failures})`)
  process.exit(1)
}
console.log('\n✅ PI SMOKE PASSED')
