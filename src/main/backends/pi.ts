// Pi Agent CLI (@earendil-works/pi-coding-agent / pi) 适配器（常驻双向 RPC 进程模型）
// 无头交互：pi --mode rpc（stdin/stdout 严格 LF 分隔 JSONL，禁止 node:readline 拆分 U+2028/U+2029）
// 握手：get_state → sessionId/model/contextWindow → prompt/set_thinking_level/abort/compact/get_session_stats
// 隔离注入：--append-system-prompt <tmp.md> + --extension <tmp.mjs>（registerMcpServer / registerProvider）
// 续聊：同一会话复用同一 RPC 进程；跨进程恢复 --session <id>；原生分叉 --fork <id>
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ContextUsagePatch, TaskEvent, ThinkingLevel, ToolEditMeta } from '../../shared/types'
import { explicitThinkingLadder, resolveThinkingLevel } from '../../shared/thinking'
import type {
  AgentBackend,
  BackendExtraMcpServer,
  BackendMcpEndpoint,
  BackendSession,
  BackendSessionEvents,
  BackendTurnOptions,
  BackendTurnResult,
  BackendTurnStamp
} from './types'
import { bindTurn } from './types'
import { buildPiMcpRegistrations } from './mcp-injection'
import {
  isJsonObject,
  jsonNumber,
  jsonObject,
  jsonString,
  killProcessTree,
  resolveBackendCwd,
  sameExecutablePath,
  toolEvent,
  type KillProcessResult
} from './cli-common'
import { findOnPath, findSystemNode, resolveCli, type ResolvedCli } from './cli-locator'
import { parseEditMeta, stringifyToolArgs } from './edit-meta'

const PI_THINKING_LEVELS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000
const HANDSHAKE_TIMEOUT_MS = 30_000
const STATS_TIMEOUT_MS = 2_000
const COMPACT_TIMEOUT_MS = 120_000
const ABORT_TIMEOUT_MS = 3_000
const CLOSE_GRACE_MS = 2_000
// Pi 0.80.4 起支持 agent_settled；get_state 不暴露版本，按进程观察事件判定。
const configuredFallbackMs = Number(process.env.AGENTDECK_PI_AGENT_END_FALLBACK_MS)
const AGENT_END_FALLBACK_MS = Number.isFinite(configuredFallbackMs) && configuredFallbackMs > 0 ? configuredFallbackMs : 2_000

function piExecEnv(command: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = extra ? { ...process.env, ...extra } : { ...process.env }
  if (process.versions.electron && sameExecutablePath(command, process.execPath)) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  return env
}

function resolvePiNode(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  const piNode = path.join(localAppData, 'pi-node', 'current', 'node.exe')
  try {
    if (fs.existsSync(piNode)) return piNode
  } catch {}
  return findSystemNode() ?? process.execPath
}

/**
 * 解析 pi 可执行文件：
 * 1) 优先 PATH（标准 exe / posix 脚本 / npm .cmd）；
 * 2) Windows 官方 install.ps1 生成的 pi.cmd 调用同目录 pi-launcher.js（无 node_modules 布局）；
 * 3) 未禁用兜底时检查平台默认落点。
 */
export function resolvePi(options?: { disableFallback?: boolean }): ResolvedCli | null {
  const direct = resolveCli('pi')
  if (direct) return direct

  const found = findOnPath('pi')
  if (found && found.toLowerCase().endsWith('.cmd')) {
    const launcherJs = path.join(path.dirname(found), 'pi-launcher.js')
    try {
      if (fs.existsSync(launcherJs)) {
        return { command: resolvePiNode(), prefixArgs: [launcherJs], origin: found }
      }
    } catch {}
  }

  if (!options?.disableFallback && process.env.AGENTDECK_PI_DISABLE_FALLBACK !== '1') {
    if (process.platform === 'win32') {
      const launcherJs = path.join(os.homedir(), '.pi', 'agent', 'bin', 'pi-launcher.js')
      try {
        if (fs.existsSync(launcherJs)) {
          return { command: resolvePiNode(), prefixArgs: [launcherJs], origin: launcherJs }
        }
      } catch {}
    } else {
      const bin = path.join(os.homedir(), '.pi', 'agent', 'bin', 'pi')
      try {
        if (fs.existsSync(bin)) {
          return { command: bin, prefixArgs: [], origin: bin }
        }
      } catch {}
    }
  }

  return null
}

/** 解析 `pi --offline --list-models` 输出表格，提取去重保序的 `${provider}/${model}` */
export function parsePiModelsOutput(stdout: string): string[] {
  const seen = new Set<string>()
  const models: string[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.includes(':') || /^no\s+models\b/i.test(line)) continue
    const cols = line.split(/\s+/)
    if (cols.length < 2) continue
    const provider = cols[0]
    const model = cols[1]
    if (provider.toLowerCase() === 'provider' && model.toLowerCase() === 'model') continue
    if (/^-+$/.test(provider) && /^-+$/.test(model)) continue
    const entry = `${provider}/${model}`
    if (seen.has(entry)) continue
    seen.add(entry)
    models.push(entry)
  }
  return models
}

/** 离线拉取 Pi 可用模型目录（失败静默返回空表） */
export function listPiModels(): Promise<{ models: string[] }> {
  return new Promise((resolve) => {
    const resolved = resolvePi()
    if (!resolved) return resolve({ models: [] })
    execFile(
      resolved.command,
      [...resolved.prefixArgs, '--offline', '--list-models'],
      {
        timeout: 15_000,
        windowsHide: true,
        env: piExecEnv(resolved.command, { PI_OFFLINE: '1' })
      },
      (err, stdout) => {
        if (err) return resolve({ models: [] })
        resolve({ models: parsePiModelsOutput(stdout) })
      }
    )
  })
}

/**
 * 思考强度 → Pi 原生 7 档（off/minimal/low/medium/high/xhigh/max）。
 * 优先使用 explicitThinkingLadder(thinkingProtocol)，结果超出合法集时回退默认 7 档。
 */
export function piThinkingLevel(thinking: ThinkingLevel, thinkingProtocol?: string): string {
  const explicit = explicitThinkingLadder(thinkingProtocol)
  const ladder = explicit?.length ? explicit : [...PI_THINKING_LEVELS]
  const value = resolveThinkingLevel(ladder, thinking, { canDisable: true }).value
  return PI_THINKING_LEVELS.includes(value)
    ? value
    : resolveThinkingLevel([...PI_THINKING_LEVELS], thinking, { canDisable: true }).value
}

export interface PiConnectionPreset {
  name: string
  baseURL: string
  apiKey: string
  protocol?: 'anthropic' | 'openai'
}

export interface PiExtensionBuildResult {
  source: string
  providerArg?: string
  modelArg?: string
}

/**
 * 为单次 Pi 会话生成临时 ESM `.mjs` 扩展脚本文本（per-run MCP 与 API 预设隔离，绝不改写全局配置）。
 */
export function buildPiExtensionSource(opts: {
  mcpEndpoint?: BackendMcpEndpoint
  extraMcpServers?: readonly BackendExtraMcpServer[]
  connection?: PiConnectionPreset
  model?: string
}): PiExtensionBuildResult | null {
  const rawModel = opts.model?.trim() || ''
  const mcpEntries = buildPiMcpRegistrations(opts.mcpEndpoint, opts.extraMcpServers)
  const hasMcp = mcpEntries.length > 0
  const hasProvider = !!opts.connection && !!rawModel
  if (!hasMcp && !hasProvider) return null

  const lines: string[] = ['export default function (pi) {']
  for (const entry of mcpEntries) {
    lines.push(`  pi.registerMcpServer(${JSON.stringify(entry.name)}, ${JSON.stringify(entry.config)});`)
  }
  if (hasProvider && opts.connection) {
    const providerConfig = {
      name: opts.connection.name || 'AgentDeck Preset',
      baseUrl: opts.connection.baseURL,
      apiKey: opts.connection.apiKey,
      api: opts.connection.protocol === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
      models: [
        {
          type: 'chat',
          id: rawModel,
          name: rawModel,
          reasoning: true,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200000,
          maxTokens: 16384
        }
      ]
    }
    lines.push(`  pi.registerProvider(${JSON.stringify('agentdeck-preset')}, ${JSON.stringify(providerConfig)});`)
  }
  lines.push('}', '')

  return {
    source: lines.join('\n'),
    ...(hasProvider ? { providerArg: 'agentdeck-preset', modelArg: rawModel } : {})
  }
}

interface PendingRpcRequest {
  id: string
  command: string
  resolve: (res: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/**
 * Pi `--mode rpc` 双向 JSONL 传输层：
 * 严格按 `\n` 拆行并剥离行尾 `\r`，绝不使用 node:readline（避免把 U+2028/U+2029 误判为行边界）。
 */
class PiRpcConnection {
  readonly child: ChildProcess
  private reqSeq = 0
  private pending = new Map<string, PendingRpcRequest>()
  private buffer = ''
  private stderrTail = ''
  private exitedResolved = false
  private closedFlag = false
  private exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderrTail: string }>

  onEvent: (event: Record<string, unknown>) => void = () => {}
  onWireActivity: (source: 'stdout' | 'stderr') => void = () => {}

  constructor(command: string, prefixArgs: string[], args: string[], cwd: string) {
    let child: ChildProcess
    try {
      child = spawn(command, [...prefixArgs, ...args], {
        cwd,
        env: piExecEnv(command),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(`启动 pi 失败: ${msg}`)
    }
    this.child = child
    this.child.stdin?.on('error', () => {})

    let stdoutEnded = false
    let resolveStdoutEnd!: () => void
    const stdoutDone = new Promise<void>((r) => {
      resolveStdoutEnd = r
    })

    if (this.child.stdout) {
      this.child.stdout.setEncoding('utf8')
      this.child.stdout.on('data', (chunk: string) => {
        this.consumeChunk(chunk)
      })
      this.child.stdout.once('end', () => {
        stdoutEnded = true
        this.flushTrailingBuffer()
        resolveStdoutEnd()
      })
    } else {
      stdoutEnded = true
      resolveStdoutEnd()
    }

    if (this.child.stderr) {
      this.child.stderr.setEncoding('utf8')
      this.child.stderr.on('data', (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-1500)
        this.onWireActivity('stderr')
      })
    }

    this.exitPromise = new Promise((resolve) => {
      const settleExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exitedResolved) return
        this.exitedResolved = true
        this.flushTrailingBuffer()
        const err = new Error(`Pi 进程已退出 code=${code}${this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(0, 200)}` : ''}`)
        this.rejectAllPending(err)
        resolve({ code, signal, stderrTail: this.stderrTail.trim() })
      }

      this.child.once('exit', (code, signal) => {
        if (stdoutEnded) {
          settleExit(code, signal)
        } else {
          void Promise.race([
            stdoutDone,
            new Promise<void>((r) => setTimeout(r, 50))
          ]).then(() => settleExit(code, signal))
        }
      })

      this.child.once('error', (err) => {
        this.stderrTail = (this.stderrTail + String(err)).slice(-1500)
        settleExit(-1, null)
      })
    })
  }

  get exited() {
    return this.exitPromise
  }

  get isAlive(): boolean {
    return !this.closedFlag && !this.exitedResolved && this.child.exitCode === null && this.child.signalCode === null
  }

  get hasWritableStdin(): boolean {
    return !!this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable
  }

  private consumeChunk(chunk: string) {
    this.buffer += chunk
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, idx)
      this.buffer = this.buffer.slice(idx + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      this.processLine(line)
    }
  }

  private flushTrailingBuffer() {
    if (!this.buffer) return
    let line = this.buffer
    this.buffer = ''
    if (line.endsWith('\r')) line = line.slice(0, -1)
    this.processLine(line)
  }

  private processLine(line: string) {
    if (!line.trim()) return
    this.onWireActivity('stdout')
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!isJsonObject(parsed)) return
    if (parsed.type === 'response') {
      const id = jsonString(parsed.id)
      const command = jsonString(parsed.command)
      let waiter = id ? this.pending.get(id) : undefined
      if (!waiter && command) {
        for (const candidate of this.pending.values()) {
          if (candidate.command === command) {
            waiter = candidate
            break
          }
        }
      }
      if (waiter) {
        this.pending.delete(waiter.id)
        clearTimeout(waiter.timer)
        waiter.resolve(parsed)
      }
      return
    }
    this.onEvent(parsed)
  }

  write(payload: Record<string, unknown>): boolean {
    if (!this.hasWritableStdin) return false
    try {
      this.child.stdin!.write(JSON.stringify(payload) + '\n')
      return true
    } catch {
      return false
    }
  }

  request(command: string, fields: Record<string, unknown> = {}, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (!this.isAlive || !this.hasWritableStdin) {
      return Promise.reject(new Error(`Pi 进程不可用，无法执行 ${command}`))
    }
    const id = `req-${++this.reqSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Pi RPC ${command} 超时（${Math.round(timeoutMs / 1000)}s 无响应）`))
      }, timeoutMs)
      this.pending.set(id, { id, command, resolve, reject, timer })
      const sent = this.write({ id, type: command, ...fields })
      if (!sent) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new Error(`Pi stdin 写入失败，无法执行 ${command}`))
      }
    })
  }

  rejectAllPending(error: Error) {
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  closeStdin() {
    try {
      if (this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.end()
      }
    } catch {}
  }

  destroyStreams() {
    try { this.child.stdin?.destroy() } catch {}
    try { this.child.stdout?.destroy() } catch {}
    try { this.child.stderr?.destroy() } catch {}
  }

  async kill(): Promise<KillProcessResult> {
    this.closedFlag = true
    this.rejectAllPending(new Error('Pi 会话已关闭'))
    const result = await killProcessTree(this.child)
    this.destroyStreams()
    return result
  }
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    const block = jsonObject(item)
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push(block.text)
    }
  }
  return parts.join('')
}

function extractToolPreview(result: unknown): string {
  if (typeof result === 'string') return result.slice(0, 300)
  if (!isJsonObject(result)) return ''
  if (typeof result.content === 'string') return result.content.slice(0, 300)
  if (Array.isArray(result.content)) {
    return result.content
      .map(jsonObject)
      .filter((c) => c.type === 'text')
      .map((c) => jsonString(c.text))
      .join('\n')
      .slice(0, 300)
  }
  return (jsonString(result.error) || jsonString(result.text) || stringifyToolArgs(result)).slice(0, 300)
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

function parseCompactionAfterTokens(event: Record<string, unknown>): number | undefined {
  const result = jsonObject(event.result)
  const raw =
    jsonNumber(event.estimatedTokensAfter)
    ?? jsonNumber(event.tokensAfter)
    ?? jsonNumber(result.estimatedTokensAfter)
    ?? jsonNumber(result.tokensAfter)
  return raw !== undefined && raw > 0 ? Math.round(raw) : undefined
}

async function querySessionContextStats(conn: PiRpcConnection): Promise<{ contextWindow?: number; tokens?: number }> {
  if (!conn.isAlive || !conn.hasWritableStdin) return {}
  try {
    const res = await conn.request('get_session_stats', {}, STATS_TIMEOUT_MS)
    if (res.success === false) return {}
    const data = jsonObject(res.data)
    const ctxUsage = jsonObject(data.contextUsage)
    const contextWindow = positiveInteger(ctxUsage.contextWindow) ?? positiveInteger(data.contextWindow)
    const rawTokens = jsonNumber(ctxUsage.tokens)
    const tokens = rawTokens !== undefined && rawTokens > 0 ? Math.round(rawTokens) : undefined
    return { ...(contextWindow ? { contextWindow } : {}), ...(tokens ? { tokens } : {}) }
  } catch {
    return {}
  }
}

function cleanupFiles(files: string[]) {
  for (const file of files.splice(0)) {
    try { fs.rmSync(file, { force: true }) } catch {}
  }
}

function createTempFiles(opts: {
  systemPrompt?: string
  mcpEndpoint?: BackendMcpEndpoint
  extraMcpServers?: readonly BackendExtraMcpServer[]
  connection?: PiConnectionPreset
  model?: string
}): { sysFile?: string; extFile?: string; ext: PiExtensionBuildResult | null; tempFiles: string[] } {
  const tempFiles: string[] = []
  try {
    let sysFile: string | undefined
    if (opts.systemPrompt?.trim()) {
      sysFile = path.join(os.tmpdir(), `agentdeck-pi-sys-${randomBytes(8).toString('hex')}.md`)
      fs.writeFileSync(sysFile, opts.systemPrompt, 'utf8')
      tempFiles.push(sysFile)
    }
    const ext = buildPiExtensionSource({
      mcpEndpoint: opts.mcpEndpoint,
      extraMcpServers: opts.extraMcpServers,
      connection: opts.connection,
      model: opts.model
    })
    let extFile: string | undefined
    if (ext) {
      extFile = path.join(os.tmpdir(), `agentdeck-pi-ext-${randomBytes(8).toString('hex')}.mjs`)
      fs.writeFileSync(extFile, ext.source, { encoding: 'utf8', mode: 0o600 })
      tempFiles.push(extFile)
    }
    return { sysFile, extFile, ext, tempFiles }
  } catch (err) {
    cleanupFiles(tempFiles)
    throw err instanceof Error ? err : new Error(String(err))
  }
}

export function createPiBackend(): AgentBackend {
  return {
    id: 'pi',
    label: 'Pi',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    supportsSessionMcp: true,
    supportsResume: true,
    resumeRequiresSameCwd: true,
    supportsFork: true,
    supportsCompact: true,

    async probe() {
      const resolved = resolvePi()
      if (!resolved) return { ok: false, detail: 'PATH 或默认安装路径上找不到 pi' }
      return new Promise((resolve) => {
        execFile(
          resolved.command,
          [...resolved.prefixArgs, '--version'],
          { timeout: 15_000, windowsHide: true, env: piExecEnv(resolved.command) },
          (err, stdout) => {
            if (err) return resolve({ ok: false, detail: String(err.message).slice(0, 120) })
            const firstLine = stdout.trim().split(/\r?\n/)[0]?.slice(0, 60) ?? ''
            resolve({ ok: true, detail: firstLine ? `pi ${firstLine}` : 'pi' })
          }
        )
      })
    },

    async compactSession({ sessionId, workdir, model, connection, instructions, onContextUsage }) {
      const resolved = resolvePi()
      if (!resolved) return { ok: false, error: 'PATH 或默认安装路径上找不到 pi' }
      const sid = sessionId?.trim()
      if (!sid) return { ok: false, error: '缺少可恢复的会话 ID' }

      let tempFiles: string[] = []
      let conn: PiRpcConnection | undefined
      try {
        const built = createTempFiles({ connection, model })
        tempFiles = built.tempFiles
        const args = [
          '--mode', 'rpc',
          ...(built.extFile ? ['--extension', built.extFile] : []),
          ...(built.ext?.providerArg && built.ext?.modelArg
            ? ['--provider', built.ext.providerArg, '--model', built.ext.modelArg]
            : model?.trim()
              ? ['--model', model.trim()]
              : []),
          '--session', sid
        ]
        conn = new PiRpcConnection(resolved.command, resolved.prefixArgs, args, resolveBackendCwd(workdir))
        let activeModel = model?.trim() || ''
        let knownContextWindow: number | undefined
        let estimatedTokensAfter: number | undefined

        conn.onEvent = (j) => {
          if (j.type === 'compaction_end' && j.aborted !== true && j.success !== false && !jsonString(j.errorMessage) && !jsonString(j.error)) {
            const after = parseCompactionAfterTokens(j)
            if (after) estimatedTokensAfter = after
          }
        }

        const stateRes = await Promise.race([
          conn.request('get_state', {}, HANDSHAKE_TIMEOUT_MS),
          conn.exited.then((info) => {
            throw new Error(`pi 进程提前退出 code=${info.code}${info.stderrTail ? `: ${info.stderrTail.slice(0, 200)}` : ''}`)
          })
        ])
        if (stateRes.success === false) {
          return { ok: false, error: jsonString(stateRes.error) || 'pi get_state 失败' }
        }
        const stateData = jsonObject(stateRes.data)
        const stateModel = jsonObject(stateData.model)
        const stateProvider = jsonString(stateModel.provider).trim()
        const stateModelId = jsonString(stateModel.id).trim()
        if (stateProvider && stateModelId) activeModel = `${stateProvider}/${stateModelId}`
        else if (stateModelId) activeModel = stateModelId
        const stateWindow = positiveInteger(stateModel.contextWindow)
        if (stateWindow) knownContextWindow = stateWindow

        const trimmedInstructions = instructions?.trim()
        const compactRes = await Promise.race([
          conn.request(
            'compact',
            trimmedInstructions ? { customInstructions: trimmedInstructions } : {},
            COMPACT_TIMEOUT_MS
          ),
          conn.exited.then((info) => {
            throw new Error(`pi 压缩期间进程退出 code=${info.code}${info.stderrTail ? `: ${info.stderrTail.slice(0, 200)}` : ''}`)
          })
        ])
        if (compactRes.success === false) {
          return { ok: false, error: jsonString(compactRes.error) || 'pi compact 失败' }
        }

        const resData = jsonObject(compactRes.data)
        const resAfter = jsonNumber(resData.estimatedTokensAfter) ?? jsonNumber(resData.tokensAfter)
        if (resAfter !== undefined && resAfter > 0) estimatedTokensAfter = Math.round(resAfter)

        if (!estimatedTokensAfter || !knownContextWindow) {
          const stats = await querySessionContextStats(conn)
          if (!knownContextWindow && stats.contextWindow) knownContextWindow = stats.contextWindow
          if (!estimatedTokensAfter && stats.tokens) estimatedTokensAfter = stats.tokens
        }

        const patch: ContextUsagePatch = {
          compactEvent: true,
          ...(estimatedTokensAfter ? { usedTokens: estimatedTokensAfter } : {}),
          ...(knownContextWindow ? { maxTokens: knownContextWindow, maxTokensSource: 'provider' as const } : {}),
          ...(activeModel ? { model: activeModel } : {})
        }
        onContextUsage?.(patch)
        return { ok: true, contextUsage: patch }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      } finally {
        if (conn) {
          conn.closeStdin()
          const exitedGracefully = await Promise.race([
            conn.exited.then(() => true),
            new Promise<boolean>((r) => setTimeout(() => r(false), CLOSE_GRACE_MS))
          ])
          if (!exitedGracefully) await conn.kill().catch(() => {})
          else conn.destroyStreams()
        }
        cleanupFiles(tempFiles)
      }
    },

    async start({
      prompt,
      workdir,
      events: rawEvents,
      resumeSessionId,
      forkFromSessionId,
      model,
      connection,
      thinking,
      thinkingProtocol,
      systemPrompt,
      mcpEndpoint,
      extraMcpServers,
      turn,
      idleTimeoutMs
    }) {
      const resolved = resolvePi()
      if (!resolved) throw new Error('PATH 或默认安装路径上找不到 pi')

      const dir = resolveBackendCwd(workdir)
      const isForkStart = !resumeSessionId && !!forkFromSessionId
      const { sysFile, extFile, ext, tempFiles } = createTempFiles({
        systemPrompt,
        mcpEndpoint,
        extraMcpServers,
        connection,
        model
      })

      const args = [
        '--mode', 'rpc',
        ...(sysFile ? ['--append-system-prompt', sysFile] : []),
        ...(extFile ? ['--extension', extFile] : []),
        ...(ext?.providerArg && ext?.modelArg
          ? ['--provider', ext.providerArg, '--model', ext.modelArg]
          : model?.trim()
            ? ['--model', model.trim()]
            : []),
        ...(thinking ? ['--thinking', piThinkingLevel(thinking, thinkingProtocol)] : []),
        ...(resumeSessionId
          ? ['--session', resumeSessionId]
          : forkFromSessionId
            ? ['--fork', forkFromSessionId]
            : [])
      ]

      let conn: PiRpcConnection
      try {
        conn = new PiRpcConnection(resolved.command, resolved.prefixArgs, args, dir)
      } catch (err) {
        cleanupFiles(tempFiles)
        throw err
      }

      let closed = false
      let handshook = false
      let firstTurnStarted = false
      let stopRequestedBeforeTurn = false
      let resolvedSessionId = ''
      let activeModel = model?.trim() || ''
      let knownContextWindow: number | undefined
      let lastTurnEvents: BackendSessionEvents = bindTurn(rawEvents, turn)
      let compactInFlight = false
      let compactObserver: ((patch: ContextUsagePatch) => void) | undefined

      interface ActiveTurnState {
        turnEvents: BackendSessionEvents
        startedAt: number
        idleMs: number
        idleTimer: NodeJS.Timeout
        agentEndFallbackTimer?: NodeJS.Timeout
        pendingEdits: Map<string, { toolName: string; edit: ToolEditMeta | null }>
        currentMessageStreamed: boolean
        delegationSegments: string[]
        lastAssistantText: string
        sawAssistantMessageEnd: boolean
        sawContextUsage: boolean
        sawAgentEnd: boolean
        stopRequested: boolean
        timedOut: boolean
        settling: boolean
        settled: boolean
        // Pi 可在同一回合内重试多次。仅单次请求的错误能被重试成功消除。
        attemptError?: string
        turnError?: string
        usage: {
          hasUsage: boolean
          hasCost: boolean
          inputTokens: number
          outputTokens: number
          cacheReadTokens: number
          cacheWriteTokens: number
          reasoningTokens: number
          totalTokens: number
          costUsd: number
        }
        settledWaiters: Set<() => void>
        resolve: (result: BackendTurnResult) => void
      }

      let supportsAgentSettled = false
      let activeTurn: ActiveTurnState | null = null
      let turnChain: Promise<void> = Promise.resolve()

      const clearTurnTimers = (state: ActiveTurnState | null) => {
        if (!state) return
        clearTimeout(state.idleTimer)
        if (state.agentEndFallbackTimer) {
          clearTimeout(state.agentEndFallbackTimer)
          state.agentEndFallbackTimer = undefined
        }
      }

      const emitTurn = (state: ActiveTurnState, e: Omit<TaskEvent, 'seq' | 'ts'>) => {
        state.turnEvents.onEvent({ ...e, ts: Date.now() })
      }

      const recordAssistantFailure = (state: ActiveTurnState, message: Record<string, unknown>) => {
        if (message.stopReason === 'error') state.attemptError = jsonString(message.errorMessage) || 'Pi 回合失败'
        if (message.stopReason === 'aborted') state.turnError = jsonString(message.errorMessage) || 'Pi 回合已中止'
      }

      const touchTurn = (state: ActiveTurnState | null) => {
        if (!state || state.settled || state.settling) return
        state.idleTimer.refresh()
        state.turnEvents.onHeartbeat?.()
      }

      const settleTurnNow = async (
        state: ActiveTurnState,
        opts?: { forceOk?: boolean; forceError?: string; emptySuccess?: boolean; queryStats?: boolean }
      ) => {
        if (state.settled || state.settling) return
        state.settling = true
        clearTurnTimers(state)

        if (opts?.queryStats && !knownContextWindow && !state.turnError && !state.attemptError && !state.stopRequested && !state.timedOut && !closed && conn.isAlive) {
          const stats = await querySessionContextStats(conn)
          if (stats.contextWindow) {
            knownContextWindow = stats.contextWindow
            state.turnEvents.onContextUsage?.({
              ...(!state.sawContextUsage && stats.tokens ? { usedTokens: stats.tokens } : {}),
              maxTokens: knownContextWindow,
              maxTokensSource: 'provider' as const,
              ...(activeModel ? { model: activeModel } : {})
            })
          }
        }

        if (state.settled) return
        state.settled = true
        if (activeTurn === state) activeTurn = null

        const durationMs = Math.max(0, Date.now() - state.startedAt)
        const response = opts?.emptySuccess ? '' : state.lastAssistantText
        const errorMsg = opts?.forceError ?? state.turnError ?? state.attemptError
        const ok = opts?.emptySuccess ? true : opts?.forceOk !== undefined ? opts.forceOk : (!errorMsg && !state.stopRequested && !state.timedOut)
        const error = ok ? undefined : (errorMsg || (state.stopRequested ? 'Pi 回合已中止' : 'Pi 回合失败'))
        const delegationText = opts?.emptySuccess
          ? ''
          : state.delegationSegments.map((s) => s.trim()).filter(Boolean).join('\n')

        if (!opts?.emptySuccess && state.usage.hasUsage) {
          emitTurn(state, {
            kind: 'usage',
            data: {
              inputTokens: state.usage.inputTokens,
              outputTokens: state.usage.outputTokens,
              cacheReadTokens: state.usage.cacheReadTokens,
              cacheWriteTokens: state.usage.cacheWriteTokens,
              reasoningTokens: state.usage.reasoningTokens,
              totalTokens: state.usage.totalTokens,
              ...(state.usage.hasCost ? { costUsd: state.usage.costUsd } : {}),
              durationMs,
              usageSessionId: resolvedSessionId
            }
          })
        }
        if (ok && response) {
          emitTurn(state, { kind: 'final', text: response })
        }

        const result: BackendTurnResult = {
          response,
          ok,
          ...(error ? { error } : {}),
          durationMs,
          ...(delegationText ? { delegationText } : {})
        }
        state.turnEvents.onTurnEnd(result)
        state.resolve(result)
        for (const w of state.settledWaiters) w()
        state.settledWaiters.clear()
      }

      const stopActiveOrProcess = async () => {
        const turnState = activeTurn
        if (turnState) turnState.stopRequested = true
        if (!conn.isAlive) return
        if (!conn.hasWritableStdin) {
          await conn.kill()
          return
        }
        if (!handshook || !firstTurnStarted) {
          stopRequestedBeforeTurn = true
          conn.write({ type: 'abort' })
          const exitedOnAbort = await Promise.race([
            conn.exited.then(() => true),
            new Promise<boolean>((r) => setTimeout(() => r(false), ABORT_TIMEOUT_MS))
          ])
          if (!exitedOnAbort && conn.isAlive) {
            await conn.kill()
          }
          return
        }
        if (!turnState) {
          conn.write({ type: 'abort' })
          return
        }
        if (turnState.settled) return
        const waitTarget = new Promise<void>((resolve) => {
          turnState.settledWaiters.add(resolve)
        })
        conn.write({ type: 'abort' })
        const finished = await Promise.race([
          waitTarget.then(() => true),
          new Promise<boolean>((r) => setTimeout(() => r(false), ABORT_TIMEOUT_MS))
        ])
        if (!finished && conn.isAlive) {
          await conn.kill()
        }
      }

      conn.onWireActivity = () => {
        touchTurn(activeTurn)
      }

      conn.onEvent = (j) => {
        const eventType = jsonString(j.type)

        if (eventType === 'extension_ui_request') {
          const id = typeof j.id === 'string' || typeof j.id === 'number' ? j.id : ''
          const method = jsonString(j.method)
          if (id !== '' && (method === 'select' || method === 'confirm' || method === 'input' || method === 'editor')) {
            conn.write({ type: 'extension_ui_response', id, cancelled: true })
          }
          return
        }

        if (eventType === 'compaction_start') {
          if (activeTurn?.agentEndFallbackTimer) {
            clearTimeout(activeTurn.agentEndFallbackTimer)
            activeTurn.agentEndFallbackTimer = undefined
          }
          if (activeTurn) emitTurn(activeTurn, { kind: 'status', text: '✦ Pi 正在压缩会话上下文…' })
          else lastTurnEvents.onEvent({ kind: 'status', text: '✦ Pi 正在压缩会话上下文…', ts: Date.now() })
          return
        }

        if (eventType === 'compaction_end') {
          const ok = j.aborted !== true && j.success !== false && !jsonString(j.errorMessage) && !jsonString(j.error)
          if (ok) {
            const after = parseCompactionAfterTokens(j)
            const patch: ContextUsagePatch = {
              compactEvent: true,
              ...(after ? { usedTokens: after } : {}),
              ...(knownContextWindow ? { maxTokens: knownContextWindow, maxTokensSource: 'provider' as const } : {}),
              ...(activeModel ? { model: activeModel } : {})
            }
            if (activeTurn) {
              emitTurn(activeTurn, { kind: 'status', text: '✦ Pi 已压缩会话上下文' })
              activeTurn.turnEvents.onContextUsage?.(patch)
            } else {
              lastTurnEvents.onEvent({ kind: 'status', text: '✦ Pi 已压缩会话上下文', ts: Date.now() })
              if (compactObserver) compactObserver(patch)
              else lastTurnEvents.onContextUsage?.(patch)
            }
          }
          return
        }

        const state = activeTurn
        if (!state || state.settled || state.settling) return

        if (eventType === 'agent_start') {
          if (state.agentEndFallbackTimer) {
            clearTimeout(state.agentEndFallbackTimer)
            state.agentEndFallbackTimer = undefined
          }
          return
        }

        if (eventType === 'message_start') {
          state.currentMessageStreamed = false
          return
        }

        if (eventType === 'message_update') {
          const ame = jsonObject(j.assistantMessageEvent)
          const subType = jsonString(ame.type)
          if (subType === 'text_delta') {
            const delta = jsonString(ame.delta)
            if (delta) {
              state.currentMessageStreamed = true
              emitTurn(state, { kind: 'text', text: delta })
            }
          }
          return
        }

        if (eventType === 'tool_execution_start') {
          const toolCallId = jsonString(j.toolCallId)
          const toolName = jsonString(j.toolName) || 'tool'
          const rawArgs = stringifyToolArgs(j.args)
          const edit = parseEditMeta(toolName, rawArgs)
          if (toolCallId) state.pendingEdits.set(toolCallId, { toolName, edit })
          emitTurn(state, toolEvent('started', toolName, { args: rawArgs.slice(0, 200), toolId: toolCallId }, edit))
          return
        }

        if (eventType === 'tool_execution_update') {
          const toolCallId = jsonString(j.toolCallId)
          if (toolCallId && state.pendingEdits.has(toolCallId)) {
            touchTurn(state)
            state.turnEvents.onTurnActivity?.()
          }
          return
        }

        if (eventType === 'tool_execution_end') {
          const toolCallId = jsonString(j.toolCallId)
          const cached = toolCallId ? state.pendingEdits.get(toolCallId) : undefined
          if (toolCallId) state.pendingEdits.delete(toolCallId)
          const toolName = jsonString(j.toolName) || cached?.toolName || 'tool'
          const edit = cached?.edit ?? null
          const isError = j.isError === true
          const preview = extractToolPreview(j.result)
          const durationMs = typeof j.durationMs === 'number' && Number.isFinite(j.durationMs) ? j.durationMs : undefined
          emitTurn(
            state,
            toolEvent(
              'result',
              toolName,
              { ok: !isError, preview, toolId: toolCallId, ...(typeof durationMs === 'number' ? { durationMs } : {}) },
              edit
            )
          )
          return
        }

        if (eventType === 'message_end') {
          const message = jsonObject(j.message)
          if (jsonString(message.role) !== 'assistant') return
          state.sawAssistantMessageEnd = true
          const msgText = extractMessageText(message.content)
          const wasStreamed = state.currentMessageStreamed
          state.currentMessageStreamed = false
          if (!wasStreamed && msgText) {
            emitTurn(state, { kind: 'text', text: msgText })
          }
          if (msgText.trim()) {
            state.delegationSegments.push(msgText)
            state.lastAssistantText = msgText
          }
          recordAssistantFailure(state, message)
          const msgModel = jsonString(message.model).trim()
          if (msgModel) activeModel = msgModel

          const u = jsonObject(message.usage)
          if (Object.keys(u).length > 0) {
            const input = jsonNumber(u.input) ?? 0
            const output = jsonNumber(u.output) ?? 0
            const cacheRead = jsonNumber(u.cacheRead) ?? 0
            const cacheWrite = jsonNumber(u.cacheWrite) ?? 0
            const reasoning = jsonNumber(u.reasoning) ?? 0
            const totalRaw = jsonNumber(u.totalTokens)
            const costObj = jsonObject(u.cost)
            const costTotal = jsonNumber(costObj.total)
            const totalInput = input + cacheRead + cacheWrite
            const stepTotal = totalRaw ?? (totalInput + output)
            const usedTokens = totalInput + output

            state.usage.hasUsage = true
            state.usage.inputTokens += totalInput
            state.usage.outputTokens += output
            state.usage.cacheReadTokens += cacheRead
            state.usage.cacheWriteTokens += cacheWrite
            state.usage.reasoningTokens += reasoning
            state.usage.totalTokens += stepTotal
            if (costTotal !== undefined) {
              state.usage.hasCost = true
              state.usage.costUsd += costTotal
            }

            if (usedTokens > 0) {
              state.sawContextUsage = true
              state.turnEvents.onContextUsage?.({
                usedTokens,
                inputTokens: totalInput,
                cacheReadTokens: cacheRead,
                cacheWriteTokens: cacheWrite,
                outputTokens: output,
                ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
                ...(knownContextWindow ? { maxTokens: knownContextWindow, maxTokensSource: 'provider' as const } : {}),
                ...(activeModel ? { model: activeModel } : {})
              })
            }
          }
          return
        }

        if (eventType === 'auto_retry_start') {
          if (state.agentEndFallbackTimer) {
            clearTimeout(state.agentEndFallbackTimer)
            state.agentEndFallbackTimer = undefined
          }
          const attempt = jsonNumber(j.attempt)
          const maxAttempts = jsonNumber(j.maxAttempts)
          const suffix = attempt && maxAttempts ? ` (${attempt}/${maxAttempts})` : ''
          emitTurn(state, { kind: 'status', text: `Pi 正在自动重试${suffix}…` })
          return
        }

        if (eventType === 'auto_retry_end') {
          const finalError = jsonString(j.finalError)
          if (j.success === true) {
            if (state.turnError || state.stopRequested || state.timedOut) return
            state.attemptError = undefined
            emitTurn(state, { kind: 'status', text: 'Pi 自动重试成功，继续执行' })
          } else if (j.success === false || finalError) {
            state.turnError ||= finalError || state.attemptError || 'Pi 自动重试失败'
            emitTurn(state, { kind: 'status', text: `Pi 自动重试失败: ${state.turnError}` })
          }
          return
        }

        if (eventType === 'agent_settled') {
          supportsAgentSettled = true
          if (j.aborted === true) state.turnError ||= 'Pi 回合已中止'
          void settleTurnNow(state, { queryStats: true })
          return
        }

        if (eventType === 'agent_end') {
          state.sawAgentEnd = true
          if (!state.sawAssistantMessageEnd && Array.isArray(j.messages)) {
            // 兼容只回传消息列表的版本。历史尝试的错误不能覆盖末条助手消息。
            let lastAssistant: Record<string, unknown> | undefined
            for (const rawMsg of j.messages) {
              const msg = jsonObject(rawMsg)
              if (jsonString(msg.role) !== 'assistant') continue
              lastAssistant = msg
              const msgText = extractMessageText(msg.content)
              if (msgText.trim()) {
                if (!state.currentMessageStreamed) emitTurn(state, { kind: 'text', text: msgText })
                state.delegationSegments.push(msgText)
                state.lastAssistantText = msgText
              }
            }
            if (lastAssistant) recordAssistantFailure(state, lastAssistant)
          }
          if (j.willRetry !== true && !supportsAgentSettled) {
            if (state.agentEndFallbackTimer) clearTimeout(state.agentEndFallbackTimer)
            state.agentEndFallbackTimer = setTimeout(() => {
              state.agentEndFallbackTimer = undefined
              void settleTurnNow(state, { queryStats: true })
            }, AGENT_END_FALLBACK_MS)
          }
        }
      }

      void conn.exited.then((exitInfo) => {
        cleanupFiles(tempFiles)
        const state = activeTurn
        if (state && !state.settled && !state.settling) {
          if (state.sawAgentEnd && exitInfo.code === 0 && !state.stopRequested && !state.timedOut) {
            void settleTurnNow(state, { queryStats: false })
            return
          }
          const reason = state.timedOut
            ? `Pi 空闲超时 (${state.idleMs}ms)`
            : state.stopRequested
              ? (state.turnError || 'Pi 回合已中止')
              : (state.turnError || state.attemptError || `Pi 进程退出 code=${exitInfo.code}${exitInfo.stderrTail ? `: ${exitInfo.stderrTail.slice(0, 200)}` : ''}`)
          void settleTurnNow(state, { forceOk: false, forceError: reason, queryStats: false })
        }
      })

      rawEvents.onLaunch?.({ stop: () => stopActiveOrProcess() })

      const closeSession = async () => {
        if (closed) {
          cleanupFiles(tempFiles)
          return
        }
        closed = true
        const state = activeTurn
        if (state && !state.settled && !state.settling) {
          await settleTurnNow(state, { forceOk: false, forceError: 'Pi 会话已关闭', queryStats: false })
        }
        conn.rejectAllPending(new Error('Pi 会话已关闭'))
        conn.closeStdin()
        const exitedGracefully = await Promise.race([
          conn.exited.then(() => true),
          new Promise<boolean>((r) => setTimeout(() => r(false), CLOSE_GRACE_MS))
        ])
        if (!exitedGracefully) {
          const killRes = await conn.kill()
          if (!killRes.ok) {
            cleanupFiles(tempFiles)
            throw new Error(killRes.error || 'Pi process cleanup failed')
          }
        } else {
          conn.destroyStreams()
        }
        cleanupFiles(tempFiles)
      }

      // ---- 启动握手：get_state ----
      try {
        const stateRes = await Promise.race([
          conn.request('get_state', {}, HANDSHAKE_TIMEOUT_MS),
          conn.exited.then((info) => {
            throw new Error(`pi 进程启动后退出 code=${info.code}${info.stderrTail ? `: ${info.stderrTail.slice(0, 200)}` : ''}`)
          })
        ])
        if (stateRes.success === false) {
          throw new Error(jsonString(stateRes.error) || 'pi get_state 失败')
        }
        const stateData = jsonObject(stateRes.data)
        const stateSessionId = jsonString(stateData.sessionId).trim()
        if (isForkStart && (!stateSessionId || stateSessionId === forkFromSessionId)) {
          throw new Error('pi --fork 未返回新会话 ID')
        }
        resolvedSessionId = stateSessionId || (!isForkStart ? (resumeSessionId?.trim() || '') : '')
        if (!resolvedSessionId) {
          throw new Error('pi get_state 未返回 sessionId')
        }

        const stateModel = jsonObject(stateData.model)
        const stateProvider = jsonString(stateModel.provider).trim()
        const stateModelId = jsonString(stateModel.id).trim()
        const modelLabel = stateProvider && stateModelId
          ? (stateModelId.startsWith(`${stateProvider}/`) ? stateModelId : `${stateProvider}/${stateModelId}`)
          : (stateModelId || model?.trim() || '')
        if (modelLabel) activeModel = modelLabel
        const stateWindow = positiveInteger(stateModel.contextWindow)
        if (stateWindow) knownContextWindow = stateWindow

        handshook = true
        lastTurnEvents.onSessionId?.(resolvedSessionId)
        lastTurnEvents.onEvent({
          kind: 'status',
          text: modelLabel ? `pi ${modelLabel}` : `pi ${resolvedSessionId.slice(0, 8)}…`,
          ts: Date.now()
        })
      } catch (err) {
        await closeSession().catch(() => {})
        throw err
      }

      const executeTurn = (
        content: string,
        turnStamp?: BackendTurnStamp,
        turnOpts?: BackendTurnOptions,
        isFollowUp = false
      ): Promise<BackendTurnResult> => {
        const runTask = async (): Promise<BackendTurnResult> => {
          if (!isFollowUp) firstTurnStarted = true
          if (closed) throw new Error('Pi 会话已关闭')
          if (stopRequestedBeforeTurn) throw new Error('Pi 回合已中止')
          if (!conn.isAlive) throw new Error('Pi 进程已退出')

          const turnEvents = bindTurn(rawEvents, turnStamp)
          lastTurnEvents = turnEvents
          const idleMs = turnOpts?.idleTimeoutMs ?? idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS

          let resolveTurn!: (r: BackendTurnResult) => void
          const turnDone = new Promise<BackendTurnResult>((r) => {
            resolveTurn = r
          })

          const state: ActiveTurnState = {
            turnEvents,
            startedAt: Date.now(),
            idleMs,
            idleTimer: setTimeout(() => {
              state.timedOut = true
              void conn.kill().catch(() => {})
              void settleTurnNow(state, {
                forceOk: false,
                forceError: `Pi 空闲超时 (${idleMs}ms)`,
                queryStats: false
              })
            }, idleMs),
            pendingEdits: new Map(),
            currentMessageStreamed: false,
            delegationSegments: [],
            lastAssistantText: '',
            sawAssistantMessageEnd: false,
            sawContextUsage: false,
            sawAgentEnd: false,
            stopRequested: false,
            timedOut: false,
            settling: false,
            settled: false,
            usage: {
              hasUsage: false,
              hasCost: false,
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
              totalTokens: 0,
              costUsd: 0
            },
            settledWaiters: new Set(),
            resolve: resolveTurn
          }
          activeTurn = state

          if (isFollowUp && turnOpts?.thinking) {
            const level = piThinkingLevel(turnOpts.thinking, turnOpts.thinkingProtocol ?? thinkingProtocol)
            conn.write({ type: 'set_thinking_level', level })
          }

          try {
            const promptRes = await Promise.race([
              conn.request('prompt', { message: content }, idleMs),
              turnDone.then(() => null)
            ])
            if (promptRes === null) return turnDone
            if (promptRes.success === false) {
              await settleTurnNow(state, {
                forceOk: false,
                forceError: jsonString(promptRes.error) || 'pi prompt 失败',
                queryStats: false
              })
              return turnDone
            }
            const promptData = jsonObject(promptRes.data)
            if (promptData.disposition === 'handled') {
              await settleTurnNow(state, { emptySuccess: true, queryStats: false })
              return turnDone
            }
          } catch (err) {
            if (!state.settled && !state.settling) {
              await settleTurnNow(state, {
                forceOk: false,
                forceError: err instanceof Error ? err.message : String(err),
                queryStats: false
              })
            }
            return turnDone
          }

          return turnDone
        }

        const queued = turnChain.then(runTask, runTask)
        turnChain = queued.then(() => undefined, () => undefined)
        return queued
      }

      let first: BackendTurnResult
      try {
        first = await executeTurn(prompt, turn, undefined, false)
      } catch (err) {
        await closeSession().catch(() => {})
        throw err
      }
      if (!first.ok) {
        await closeSession().catch(() => {})
        throw new Error(first.error || 'Pi 回合失败')
      }

      const session: BackendSession = {
        sessionId: resolvedSessionId,
        turnScoped: true,

        async send(content: string, turnStamp?: BackendTurnStamp, opts?: BackendTurnOptions) {
          const res = await executeTurn(content, turnStamp, opts, true)
          if (!res.ok) throw new Error(res.error || 'Pi 回合失败')
        },

        async stop() {
          await stopActiveOrProcess()
        },

        async compact(instructions?: string) {
          if (closed || !conn.isAlive) return { ok: false, error: 'Pi 会话已关闭' }
          if (activeTurn) return { ok: false, error: '当前回合仍在进行，请待回合结束后再压缩上下文' }
          if (compactInFlight) return { ok: false, error: '正在压缩会话上下文，请稍候' }
          compactInFlight = true
          let eventPatch: ContextUsagePatch | undefined
          compactObserver = (patch) => {
            eventPatch = patch
          }
          try {
            const trimmedInstructions = instructions?.trim()
            const res = await conn.request(
              'compact',
              trimmedInstructions ? { customInstructions: trimmedInstructions } : {},
              COMPACT_TIMEOUT_MS
            )
            if (res.success === false) {
              return { ok: false, error: jsonString(res.error) || 'pi compact 失败' }
            }
            const resData = jsonObject(res.data)
            const resAfter = jsonNumber(resData.estimatedTokensAfter) ?? jsonNumber(resData.tokensAfter)
            let afterTokens = (resAfter !== undefined && resAfter > 0 ? Math.round(resAfter) : undefined) ?? eventPatch?.usedTokens
            if (!afterTokens || !knownContextWindow) {
              const stats = await querySessionContextStats(conn)
              if (!knownContextWindow && stats.contextWindow) knownContextWindow = stats.contextWindow
              if (!afterTokens && stats.tokens) afterTokens = stats.tokens
            }
            const patch: ContextUsagePatch = {
              compactEvent: true,
              ...(afterTokens ? { usedTokens: afterTokens } : {}),
              ...(knownContextWindow ? { maxTokens: knownContextWindow, maxTokensSource: 'provider' as const } : {}),
              ...(activeModel ? { model: activeModel } : {})
            }
            lastTurnEvents.onContextUsage?.(patch)
            return { ok: true, contextUsage: patch }
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) }
          } finally {
            compactObserver = undefined
            compactInFlight = false
          }
        },

        async close() {
          await closeSession()
        }
      }

      return session
    }
  }
}
