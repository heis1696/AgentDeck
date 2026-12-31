// DeepSeek Harness 的 ACP（Agent Client Protocol）常驻服务接入。
// dsh headless 一次性纯文本模式运行期零输出，看门狗只能靠固定预算兜底、
// UI 全程黑箱、且不支持续聊。ACP server 走 NDJSON JSON-RPC over stdio：
// committed assistant 消息以 session/update 实时推送（心跳+流式文本）、
// 同连接多 prompt 即续聊、session/request_permission 桥接权限确认。
// 双轨：
// - profile：官方 `dsh --profile acp`（0.4+，ACP v1）——resume/close、MCP 注入、
//   set_config_option 切模型与思考强度、工具/思考/usage 事件，系统提示经 --patch 注入；
// - legacy：0.1.x 源码仓库的 acp-demo——仅新建会话、无工具活动上协议。
// legacy 组合配置内嵌为模板（源自 deepseek-harness examples/acp-agent/cordis.yml，
// 改动：凭证行接管 ~/.dsh/.credentials.yaml、Windows 用 pwsh 沙箱行、
// provider/model/会话落盘根经 AGENTDECK_DSH_* 环境变量参数化）。
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { TaskEvent, ThinkingLevel } from '../../shared/types'
import type { PermissionDecision, PermissionOption } from '../../shared/permission-protocol'
import type { PermissionRequest } from '../../shared/contracts'
import type { BackendExtraMcpServer, BackendMcpEndpoint, BackendSession, BackendSessionEvents, BackendTurnResult, BackendTurnStamp, TurnDelivery } from './types'
import { canReplayTurn } from './types'
import { selectPublishedOption } from './permission-connection'
import { createDshPermissionOwnership, createDshTurnChannels, DSH_UNHANDLED_PERMISSION_DECISION } from './dsh-ownership'
import { killProcessTree, resolveBackendCwd, toolEvent } from './cli-common'
import { findOnPath, findSystemNode, inspectCliPath, resolveCli } from './cli-locator'
import { parseEditMeta, stringifyToolArgs } from './edit-meta'
import {
  buildDshAcpMcpServers, dshThinkingEnv, findAcpConfigOption, isDshModelOption, isDshReasoningOption,
  resolveDshAcpModelOption, resolveDshAcpReasoningEffort, sanitizeDshSystemPrompt, type DshAcpMcpServer
} from './mcp-injection'
import { prepareLegacyAcpConfig } from './dsh-acp-legacy'
import { resolveDshCredentialsBridge, type DshCredentialsBridge } from './dsh-credentials'
import { dshAutoCompactThreshold, readDshSessionSnapshotAsync, type DshSessionSnapshot } from './dsh-session-reader'
import { PIPE_DRAIN_MS, watchRpcExit } from './rpc-drain'
import { guardProcess } from '../platform/process-guard'

export interface DshAcpBin {
  node: string
  /** 缺省 = 'legacy' */
  mode?: 'profile' | 'legacy'
  /** profile：dsh CLI 的 lib/bin.js；legacy：<repo>/packages/examples/acp-demo/lib/bin.js */
  bin: string
  /** legacy 必填：deepseek-harness 仓库根（组合配置与插件链接的落点） */
  repoRoot?: string
}

export interface DshInstallation {
  node: string
  /** 可交给 node 执行的 dsh CLI 入口（lib/bin.js），未找到或路径无效为 null */
  cliBin: string | null
  /** 同一安装对应的 ACP 入口（profile 优先，其次 legacy acp-demo） */
  acp: DshAcpBin | null
  /** 显式传入了 dshPath 但目标无效（不存在或无法解析），调用方不得静默回退到全局安装 */
  invalidCustomPath?: string
}

const DSH_CLI_REL = path.join('apps', 'cli', 'lib', 'bin.js')
const WIN_SHIM_RE = /\.(cmd|bat|ps1)$/i

function isFile(file: string): boolean {
  try { return fs.statSync(file).isFile() } catch { return false }
}

function isDir(dir: string): boolean {
  try { return fs.statSync(dir).isDirectory() } catch { return false }
}

function realPathOrSelf(file: string): string {
  try { return fs.realpathSync(file) } catch { return file }
}

/** 候选源码仓安装根目录 */
function dshRootCandidates(): string[] {
  const roots = [
    process.env.DSH_HOME,
    'D:\\Program Files',
    process.env.ProgramFiles ?? 'C:\\Program Files',
    process.env['ProgramFiles(x86)'],
    path.join(os.homedir(), 'Projects'),
    os.homedir()
  ].filter(Boolean) as string[]
  return roots.map((r) => path.join(r, 'deepseek-harness'))
}

/** 该 dsh CLI 是否自带官方 ACP profile（依赖或已安装 @deepseek-ai/dsh-acp-app） */
export function hasDshAcpProfile(dshCliBin: string): boolean {
  try {
    const packageDir = path.resolve(path.dirname(dshCliBin), '..')
    if (fs.existsSync(path.join(packageDir, 'node_modules', '@deepseek-ai', 'dsh-acp-app'))) return true
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown> }
    return Boolean(manifest.dependencies?.['@deepseek-ai/dsh-acp-app'])
  } catch {
    return false
  }
}

/** 仓库根下的完整安装解析（CLI + ACP 同源） */
function inspectDshRepo(repoRoot: string, node: string): DshInstallation | null {
  const cli = path.join(repoRoot, DSH_CLI_REL)
  const hasCli = isFile(cli)
  if (hasCli && hasDshAcpProfile(cli)) {
    return { node, cliBin: cli, acp: { mode: 'profile', node, bin: cli } }
  }
  const demo = path.join(repoRoot, 'packages', 'examples', 'acp-demo', 'lib', 'bin.js')
  const acp: DshAcpBin | null = isFile(demo) ? { mode: 'legacy', node, bin: demo, repoRoot } : null
  if (!hasCli && !acp) return null
  return { node, cliBin: hasCli ? cli : null, acp }
}

/**
 * 统一解析本机 dsh 安装（供 findDshBin / findDshAcpBin / probe / start 共用，杜绝各入口命中不同安装）：
 * - 显式指定 custom 时只认该路径（支持 bin.js、Windows .cmd 垫片、symlink 与 deepseek-harness 仓库根），
 *   无效路径绝不越权回退到 PATH 或常见扫描目录；
 * - 未指定时依次检查 PATH 上的 dsh（支持 Windows 垫片与 macOS/Linux symlink）与常见 deepseek-harness 目录。
 */
export function resolveDshInstallation(custom?: string): DshInstallation {
  const node = findSystemNode() ?? process.execPath
  const raw = custom?.trim()
  if (raw) {
    const target = path.resolve(raw)
    if (isFile(target)) {
      let resolvedNode = node
      let script = target
      if (process.platform === 'win32' && WIN_SHIM_RE.test(target)) {
        const inspected = inspectCliPath(target)
        if (!('command' in inspected) || !inspected.prefixArgs[0] || !isFile(inspected.prefixArgs[0])) {
          return { node, cliBin: null, acp: null, invalidCustomPath: raw }
        }
        resolvedNode = inspected.command === process.execPath ? node : inspected.command
        script = inspected.prefixArgs[0]
      } else {
        script = realPathOrSelf(target)
      }
      if (hasDshAcpProfile(script)) {
        return { node: resolvedNode, cliBin: script, acp: { mode: 'profile', node: resolvedNode, bin: script } }
      }
      let dir = path.dirname(script)
      for (let i = 0; i < 4; i++) {
        if (path.basename(dir).toLowerCase() === 'deepseek-harness') {
          const repo = inspectDshRepo(dir, resolvedNode)
          return { node: resolvedNode, cliBin: script, acp: repo?.acp ?? null }
        }
        const parent = path.dirname(dir)
        if (parent === dir) break
        dir = parent
      }
      return { node: resolvedNode, cliBin: script, acp: null }
    }
    if (isDir(target)) {
      const repo = inspectDshRepo(target, node)
      return repo ?? { node, cliBin: null, acp: null, invalidCustomPath: raw }
    }
    // 兼容源码仓旧式默认配置（如 dshPath 指向 <existingRepo>/apps/cli/lib/bin.js 但仅构建了 acp-demo）
    if (target.toLowerCase().endsWith(path.sep + DSH_CLI_REL.toLowerCase())) {
      const repoRoot = path.resolve(target, '..', '..', '..', '..')
      if (isDir(repoRoot) && path.basename(repoRoot).toLowerCase() === 'deepseek-harness') {
        const repo = inspectDshRepo(repoRoot, node)
        if (repo) return repo
      }
    }
    return { node, cliBin: null, acp: null, invalidCustomPath: raw }
  }

  const resolved = resolveCli('dsh')
  if (resolved) {
    const rawTarget = resolved.prefixArgs[0] ?? (resolved.command ? realPathOrSelf(resolved.command) : undefined)
    if (rawTarget && isFile(rawTarget) && !(process.platform === 'win32' && WIN_SHIM_RE.test(rawTarget))) {
      const resolvedNode = resolved.prefixArgs.length
        ? (resolved.command === process.execPath ? node : resolved.command)
        : node
      const acp: DshAcpBin | null = hasDshAcpProfile(rawTarget)
        ? { mode: 'profile', node: resolvedNode, bin: rawTarget }
        : null
      return { node: resolvedNode, cliBin: rawTarget, acp }
    }
  }

  for (const repoRoot of dshRootCandidates()) {
    const repo = inspectDshRepo(repoRoot, node)
    if (repo) return repo
  }
  return { node, cliBin: null, acp: null }
}

/** 定位 ACP server 组件（薄包装 resolveDshInstallation，与 findDshBin 共享单一解析源） */
export function findDshAcpBin(dshBinPath?: string): DshAcpBin | null {
  return resolveDshInstallation(dshBinPath).acp
}

export { dshThinkingEnv, resolveDshAcpModelOption, resolveDshAcpReasoningEffort, sanitizeDshSystemPrompt }

/** 首回合可降级的失败，调用方同时检查 prompt 的传输证据。 */
export class AcpBootError extends Error {
  constructor(message: string, readonly delivery: 'not_sent' | 'rejected' = 'not_sent') {
    super(message)
    this.name = 'AcpBootError'
  }
}

/** ACP 原生权限选项的可信映射：kind 是唯一可信依据（ACP schema 只认 allow_once /
 *  allow_always / reject_once / reject_always 四种；禁止 optionId/decision 模糊匹配，
 *  未知 kind 一律不发布）。 */
interface AcpPermissionMapping {
  published: PermissionOption[]
  kinds: Map<string, 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'>
}

function mapAcpPermissionOptions(raw: unknown): AcpPermissionMapping {
  const mapping: AcpPermissionMapping = { published: [], kinds: new Map() }
  if (!Array.isArray(raw)) return mapping
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const optionId = typeof record.optionId === 'string' ? record.optionId : ''
    const kind = typeof record.kind === 'string' ? record.kind : ''
    if (!optionId.trim()) continue
    if (mapping.kinds.has(optionId)) return { published: [], kinds: new Map() }
    if (kind !== 'allow_once' && kind !== 'allow_always' && kind !== 'reject_once' && kind !== 'reject_always') continue
    const name = typeof record.name === 'string' && record.name ? record.name : optionId
    const description = typeof record.description === 'string' ? record.description : undefined
    const base = { optionId, name, ...(description ? { description } : {}) }
    if (kind === 'allow_once') {
      mapping.published.push({ ...base, response: { decision: 'allow' } })
    } else if (kind === 'allow_always') {
      // always 必须显式挂 capability（scope 取 ACP 的持久语义），普通 allow 选不到
      mapping.published.push({ ...base, response: { decision: 'always', scope: 'always' }, capability: { decision: 'always', scope: 'always' } })
    } else {
      mapping.published.push({ ...base, response: { decision: 'deny' } })
    }
    mapping.kinds.set(optionId, kind)
  }
  return mapping
}

/** 决策 → ACP RequestPermissionOutcome：命中可信选项回 selected，无合法选项 /
 *  拒绝 / 无处理器 / 能力错配一律安全失败（cancelled 或原生一次性 reject）。 */
function resolveAcpPermissionOutcome(mapping: AcpPermissionMapping, choice: PermissionDecision): Record<string, unknown> {
  const chosen = selectPublishedOption(mapping.published, choice)
  if (chosen) return { outcome: 'selected', optionId: chosen.optionId }
  if (choice.decision === 'deny') {
    // 无 optionId 的拒绝落到原生一次性 reject（绝不升级 reject_always）；两者皆无才 cancelled
    const rejectOnce = [...mapping.kinds.entries()].find(([, kind]) => kind === 'reject_once')?.[0]
    if (rejectOnce) return { outcome: 'selected', optionId: rejectOnce }
  }
  return { outcome: 'cancelled' }
}

interface AcpTurn {
  texts: string[]
  delivery: TurnDelivery
  first: boolean
  promptSent: boolean
  resolve: (r: BackendTurnResult) => void
}

interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message: string }
}

interface AcpReply {
  result?: unknown
  error?: JsonRpcMessage['error']
  rejected?: boolean
}

interface AcpExit {
  code: number | null
  stderrTail: string
  drainTimedOut: boolean
}

/** NDJSON JSON-RPC 双向路由：响应按 id 分发、通知回调、服务端请求可应答 */
class AcpConnection {
  private child: ChildProcess
  private closed = false
  private finished = false
  private stdinError?: Error
  private readonly cancelExitWait: () => void
  readonly exited: Promise<AcpExit>
  private nextId = 1
  private pending = new Map<number, { resolve: (v: AcpReply) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  private buffer = ''
  private stderrTail = ''
  onNotification: (method: string, params: Record<string, unknown>) => void = () => {}
  onServerRequest: (id: number | string, method: string, params: Record<string, unknown>) => void = () => {}

  constructor(
    command: string,
    args: string[],
    cwd: string,
    env: Record<string, string>
  ) {
    this.child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    guardProcess(this.child, cwd)
    this.child.stdout!.setEncoding('utf8')
    this.child.stdout!.on('data', (chunk: string) => this.consume(chunk))
    this.child.stdout!.once('end', () => { if (this.buffer) this.consume('\n') })
    // 管道写错误可能早于 exit，已写入的请求仍可能在 stdout 中收到响应。
    let writeFailureTimer: NodeJS.Timeout | undefined
    this.child.stdin!.on('error', (error) => {
      if (this.closed || this.finished || this.stdinError) return
      this.stdinError = error
      // 对端也可能只关闭 stdin 并继续运行，不能让 prompt 等到 24 小时的请求超时。
      writeFailureTimer = setTimeout(() => {
        if (!this.processExited) this.rejectPending(error)
      }, PIPE_DRAIN_MS)
      writeFailureTimer.unref()
    })
    this.child.stderr!.setEncoding('utf8')
    this.child.stderr!.on('data', (c: string) => {
      if (!this.closed && !this.finished) this.stderrTail = (this.stderrTail + c).slice(-1500)
    })

    let resolveExit!: (info: AcpExit) => void
    this.exited = new Promise((resolve) => { resolveExit = resolve })
    const finish = (code: number | null, drainTimedOut: boolean, error?: Error) => {
      if (this.finished) return
      this.finished = true
      clearTimeout(writeFailureTimer)
      this.buffer = ''
      const stderrTail = error ? String(error) : this.stderrTail.trim()
      const detail = stderrTail ? ': ' + stderrTail.slice(0, 200) : ''
      const message = this.closed ? 'dsh ACP server 已关闭' : `dsh ACP server 进程退出 code=${code}${detail}`
      this.rejectPending(new Error(message))
      resolveExit({ code, stderrTail, drainTimedOut })
    }
    const cancelWatch = watchRpcExit(this.child, ({ code, error, drainTimedOut }) => {
      if (!error && !drainTimedOut && this.buffer) this.consume('\n')
      finish(code, drainTimedOut, error)
    })
    this.cancelExitWait = () => {
      cancelWatch()
      finish(this.child.exitCode, false)
    }
  }

  /** 我方主动关停（kill 已调用）：此后进程退出是停手的结果，不是启动失败 */
  get isClosed(): boolean {
    return this.closed
  }

  private get processExited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null
  }

  private canWrite(): boolean {
    return !this.closed && !this.finished && !this.processExited && !this.stdinError && !!this.child.stdin?.writable
  }

  private consume(chunk: string) {
    if (this.closed || this.finished) return
    this.buffer += chunk
    let idx: number
    while (!this.closed && (idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (!line) continue
      let msg: JsonRpcMessage
      try { msg = JSON.parse(line) as JsonRpcMessage } catch { continue }
      if (!msg || typeof msg !== 'object') continue
      if ((typeof msg.id === 'number' || typeof msg.id === 'string') && msg.method) {
        this.onServerRequest(msg.id, msg.method, (msg.params ?? {}) as Record<string, unknown>)
      } else if (typeof msg.id === 'number') {
        const waiter = this.pending.get(msg.id)
        if (waiter) {
          this.pending.delete(msg.id)
          clearTimeout(waiter.timer)
          if (msg.error) {
            const { code, message } = msg.error
            // JSON-RPC 请求校验/分发层明确拒绝，内部错误没有未受理保证。
            const rejected = msg.jsonrpc === '2.0' && !('method' in msg) && !('result' in msg) && typeof message === 'string'
              && (code === -32600 || code === -32601 || code === -32602)
            waiter.resolve({ error: msg.error, rejected })
          } else waiter.resolve({ result: msg.result })
        }
      } else if (msg.method) {
        this.onNotification(msg.method, (msg.params ?? {}) as Record<string, unknown>)
      }
    }
  }

  request(method: string, params: unknown, timeoutMs: number, onWrite?: () => void): Promise<AcpReply> {
    const stdin = this.child.stdin!
    if (!this.canWrite()) {
      return Promise.reject(this.stdinError ?? new Error('dsh ACP server 已关闭'))
    }
    const id = this.nextId++
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.processExited) return
        this.pending.delete(id)
        reject(new Error(`dsh ACP ${method} 超时（${Math.round(timeoutMs / 1000)}s 无响应）`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      // 调用 write 后即使管道报错，也无法证明 prompt 没有到达对端。
      try {
        onWrite?.()
        if (!this.canWrite()) return
        stdin.write(line)
      } catch (e) {
        if (this.processExited) return
        this.pending.delete(id)
        clearTimeout(timer)
        reject(e)
      }
    })
  }

  notify(method: string, params: unknown) {
    this.write({ jsonrpc: '2.0', method, params })
  }

  respond(id: number | string, result: unknown) {
    this.write({ jsonrpc: '2.0', id, result })
  }

  private write(obj: unknown) {
    if (!this.canWrite()) return
    try { this.child.stdin!.write(JSON.stringify(obj) + '\n') } catch {}
  }

  private rejectPending(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  async kill() {
    this.closed = true
    this.cancelExitWait()
    const result = await killProcessTree(this.child)
    // taskkill/kill terminates the process tree but Windows may keep the
    // parent-side stdio handles alive until explicitly destroyed. Close them
    // so a finished ACP smoke/application can actually drain its event loop.
    try { this.child.stdin?.destroy() } catch {}
    try { this.child.stdout?.destroy() } catch {}
    try { this.child.stderr?.destroy() } catch {}
    return result
  }
}

export interface DshAcpSessionOptions {
  prompt: string
  workdir: string
  mode: string
  model?: string
  /** 思考强度（空 = 模板默认 enabled/max）：off→thinking disabled，其余→enabled+effort=<档> */
  thinking?: ThinkingLevel
  /** 思考协议（agent 显式协议/自定义梯子；换算结果钳回 dsh schema off|high|max） */
  thinkingProtocol?: string
  events: BackendSessionEvents
  acp: DshAcpBin
  /** 首回合身份：本连接会把消息归属到它，并原样回传 */
  turn?: BackendTurnStamp
  /** 凭证桥接（dsh-credentials.ts，仅 legacy）：null = 不桥接；缺省 = 按 ~/.dsh 凭证文档现判现同步 */
  credentials?: DshCredentialsBridge | null
  /** 跨进程恢复的会话 id：恢复不了就失败（delivery=not_sent），绝不改开新会话 */
  resumeSessionId?: string
  /** 宿主系统提示：profile 经 --patch 注入；legacy 无系统提示层，拼在首条消息前 */
  systemPrompt?: string
  mcpEndpoint?: BackendMcpEndpoint
  extraMcpServers?: BackendExtraMcpServer[]
}

/**
 * 启动 ACP server 并跑通首回合，返回可续聊的 BackendSession。
 * 握手和建会话独立于 prompt，首回合降级由 prompt 的传输证据决定。
 */
export async function startDshAcpSession(opts: DshAcpSessionOptions): Promise<BackendSession> {
  const { prompt, workdir, mode, model, thinking, thinkingProtocol, events, acp, turn: firstTurn, resumeSessionId, mcpEndpoint, extraMcpServers } = opts
  const isProfile = acp.mode === 'profile'
  const systemPrompt = opts.systemPrompt?.trim() ? opts.systemPrompt : undefined
  // 恢复请求或携带必需 MCP 端点时，任何启动失败绝不降级 headless（避免静默开新会话或丢失协作工具）
  const noFallback = Boolean(resumeSessionId || mcpEndpoint)
  const bootFailure = (message: string) => noFallback
    ? Object.assign(new Error(message), { delivery: 'not_sent' as const })
    : new AcpBootError(message)
  if (mcpEndpoint && !isProfile) {
    throw Object.assign(new Error('旧版 dsh ACP 兼容模式不支持挂载 AgentDeck MCP 端点（需官方 @deepseek-ai/dsh >= 0.2.2）'), { delivery: 'not_sent' as const })
  }
  // 回合与许可的归属内核（dsh-ownership.ts）：每回合一个不可变通道、连接级许可闸门
  const channels = createDshTurnChannels(events, firstTurn)
  const channel = () => channels.channel()
  const setTurn = channels.setTurn
  const emit = (e: Omit<TaskEvent, 'seq' | 'ts'>) => channel()?.onEvent({ ...e, ts: Date.now() })

  const env: Record<string, string> = {
    // electron 充当 node 时必须带此标记，否则按 GUI 应用启动不退出
    ...(acp.node === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    // yolo 全放行（与 claude --dangerously-skip-permissions 同语义）；其余模式走沙箱+审批
    DSH_PERMISSION_MODE: mode === 'yolo' ? 'danger-full-access' : 'workspace-write'
  }
  // legacy 会话落盘默认走 ~/.agentdeck（对齐共享目录约定）
  const sessionsRoot = process.env.AGENTDECK_DSH_SESSIONS_ROOT
    ?? path.join(os.homedir(), '.agentdeck', 'dsh-sessions')
  let args: string[]
  let patchPath: string | undefined
  let patchOwned = false
  const removePatch = () => {
    if (!patchOwned || !patchPath) return
    patchOwned = false
    try { fs.rmSync(patchPath, { force: true }) } catch {}
  }

  if (isProfile) {
    args = [acp.bin, '--profile', 'acp']
    if (systemPrompt) {
      patchPath = path.join(os.tmpdir(), `agentdeck-dsh-patch-${process.pid}-${randomBytes(6).toString('hex')}.yml`)
      try {
        fs.writeFileSync(patchPath, `- id: system-prompt\n  config:\n    personaSuffix: ${JSON.stringify(sanitizeDshSystemPrompt(systemPrompt))}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        patchOwned = true
      } catch (e) {
        throw bootFailure(`无法写入 dsh 系统提示补丁（${patchPath}）：${e instanceof Error ? e.message : String(e)}`)
      }
      args.push('--patch', patchPath)
    }
  } else {
    const repoRoot = acp.repoRoot
    if (!repoRoot) throw bootFailure('dsh ACP 兼容模式缺少 deepseek-harness 仓库根')
    const credentials = opts.credentials === undefined ? resolveDshCredentialsBridge() : opts.credentials
    let configPath: string
    try {
      configPath = prepareLegacyAcpConfig(repoRoot, credentials)
    } catch (e) {
      throw bootFailure(`无法在 dsh 仓库内准备 ACP 组合配置：${e instanceof Error ? e.message : String(e)}`)
    }
    fs.mkdirSync(sessionsRoot, { recursive: true })

    if (model) {
      if (model.includes('/')) {
        env.AGENTDECK_DSH_PROVIDER = model.split('/')[0]
        env.AGENTDECK_DSH_MODEL = model.split('/')[1]
      } else {
        env.AGENTDECK_DSH_MODEL = model
      }
    }
    // 思考强度：模板经 !!js 读这两个 env（未设 = 模板默认 enabled/max）
    Object.assign(env, dshThinkingEnv(thinking, thinkingProtocol))
    env.AGENTDECK_DSH_SESSIONS_ROOT = sessionsRoot
    args = [acp.bin, '--config', configPath]
  }

  let effectiveCwd: string
  let conn: AcpConnection
  try {
    effectiveCwd = resolveBackendCwd(workdir)
    conn = new AcpConnection(acp.node, args, effectiveCwd, env)
  } catch (e) {
    removePatch()
    const err = e instanceof Error ? e : new Error(String(e))
    throw Object.assign(err, { delivery: 'not_sent' as const })
  }
  void conn.exited.then(removePatch)
  // 连接级许可归属（dsh-ownership.ts）：本连接稳定不复用的 connectionId、同号替换作废
  // 旧槽、停机撤卡；进程真实退出/关闭兜底全撤（迟到的决策不再回包）
  const permission = createDshPermissionOwnership(conn)
  void conn.exited.then(() => permission.close(new Error('dsh ACP server exited')))

  // spawn 后立刻注册停止句柄：启动窗口期（握手最长 30s+30s）的取消/看门狗
  // 硬杀靠它，等会话建好再注册就会留杀不掉的孤儿进程
  events.onLaunch?.({ stop: () => conn.kill() })

  let sessionId = ''
  let turn: AcpTurn | undefined
  let sawStartupActivity = false
  let cancelRequested = false
  let firstTurnReplayable = false
  // 服务端公布的会话配置项（session/new|resume 返回，config_option_update / set 响应刷新）
  let configOptions: unknown
  let sawProtocolUsage = false
  let usageFingerprint = ''
  const toolCalls = new Map<string, { title: string; edit: ReturnType<typeof parseEditMeta> }>()
  const recordActivity = () => {
    if (turn) turn.delivery = 'accepted'
    else sawStartupActivity = true
  }
  const settleTurn = (r: BackendTurnResult, first = false) => {
    if (!turn) return
    const t = turn
    permission.revokeAll('dsh ACP turn ended')
    turn = undefined
    toolCalls.clear()
    const stopped = cancelRequested || conn.isClosed
    if (r.delivery === 'rejected' && (t.delivery === 'accepted' || stopped || (first && sawStartupActivity))) {
      r.delivery = t.delivery
    }
    r.delivery ??= t.delivery
    if (first && !r.ok && r.error && !stopped && !sawStartupActivity && canReplayTurn(r)) {
      firstTurnReplayable = true
    } else {
      channel()?.onTurnEnd({ ...r })
    }
    t.resolve(r)
  }

  conn.onNotification = (method, params) => {
    if (params.sessionId !== undefined && params.sessionId !== sessionId) return
    const update = (params.update ?? {}) as Record<string, unknown>
    const kind = update.sessionUpdate
    // 会话级配置与回合无关：空闲期推来的也要收
    if (method === 'session/update' && kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      configOptions = update.configOptions
    }
    if (method === 'session/update' && (!turn || cancelRequested)) return
    if (method !== 'session/update') {
      channel()?.onHeartbeat?.()
      return
    }
    if (kind !== 'available_commands_update' && kind !== 'current_mode_update' && kind !== 'config_option_update') {
      recordActivity()
    }
    channel()?.onTurnActivity?.(method)
    if (kind === 'usage_update') {
      reportUsage(update.used, update.size)
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      reportTool(kind, update)
      return
    }
    if (kind !== 'agent_message_chunk' && kind !== 'agent_thought_chunk') return
    const content = (update.content ?? {}) as Record<string, unknown>
    if (content.type !== 'text' || typeof content.text !== 'string' || !content.text) return
    if (kind === 'agent_thought_chunk') {
      // 思考流归入工作过程（status + reasoning.delta），绝不走 kind:'text' 混入正文气泡
      emit({ kind: 'status', type: 'reasoning.delta', durability: 'live', durable: false, text: content.text, data: { reasoning: true } })
      return
    }
    turn?.texts.push(content.text)
    emit({ kind: 'text', text: content.text })
  }

  function reportUsage(used: unknown, size: unknown) {
    if (typeof used !== 'number' || typeof size !== 'number' || !(size > 0)) return
    // 占用以协议为准（不猜测压缩比率）；legacy 落盘轮询让位，profile 继续低频轮询（ACP 不推压缩事件，落盘是唯一压缩事件来源）
    sawProtocolUsage = true
    if (!isProfile) { clearInterval(ctxTimer); ctxTimer = undefined }
    const base = { usedTokens: Math.round(used), maxTokens: Math.round(size), maxTokensSource: 'provider' as const }
    // 官方 0.4+ 自动压缩阈值：floor(min(W × 0.9, W − 32768))
    const patch = { ...base, ...(isProfile ? { autoCompactThresholdTokens: dshAutoCompactThreshold(Math.round(size), true) } : {}) }
    const fingerprint = JSON.stringify(patch)
    if (fingerprint === usageFingerprint) return
    usageFingerprint = fingerprint
    channel()?.onContextUsage?.(patch)
  }

  function reportTool(kind: 'tool_call' | 'tool_call_update', update: Record<string, unknown>) {
    const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    if (!toolId) return
    if (kind === 'tool_call') {
      const title = typeof update.title === 'string' && update.title ? update.title : 'dsh 工具调用'
      const args = stringifyToolArgs(update.rawInput)
      const edit = parseEditMeta(title, args)
      toolCalls.set(toolId, { title, edit })
      emit(toolEvent('started', title, { toolId, input: update.rawInput, args: args.slice(0, 200) }, edit))
      return
    }
    if (update.status !== 'completed' && update.status !== 'failed') return
    const call = toolCalls.get(toolId)
    toolCalls.delete(toolId)
    const output = (Array.isArray(update.content) ? update.content : [])
      .map((item: unknown) => {
        const block = (item as { content?: { type?: unknown; text?: unknown } } | null)?.content
        return block?.type === 'text' && typeof block.text === 'string' ? block.text : ''
      })
      .filter(Boolean)
      .join('\n')
      .slice(0, 4000)
    emit(toolEvent('result', call?.title ?? 'dsh 工具调用', { toolId, ok: update.status !== 'failed', output, preview: output.slice(0, 300) }, call?.edit))
  }

  conn.onServerRequest = (id, method, params) => {
    if (method === 'session/request_permission' && (!turn || cancelRequested || !sessionId ||
        (params.sessionId !== undefined && params.sessionId !== sessionId))) {
      conn.respond(id, { outcome: { outcome: 'cancelled' } })
      return
    }
    recordActivity()
    if (method !== 'session/request_permission') {
      conn.respond(id, { error: { code: -32601, message: `agentdeck 不支持 ${method}` } })
      return
    }
    void (async () => {
      // 同号请求登记回包槽：同号替换作废旧槽（迟到的旧决策不再回包、不回第二次）。
      // 原始 id 值与类型原样保留（不再加 dsh_acp_ 前缀丢失 number/string 类型），回包按 id 对应。
      const slot = permission.acquire(id)
      const mapping = mapAcpPermissionOptions(params.options)
      const toolCall = (params.toolCall ?? {}) as Record<string, unknown>
      const request: PermissionRequest = {
        requestId: id,
        connectionId: permission.connectionId,
        connectionSignal: slot.requestSignal,
        toolName: typeof toolCall.title === 'string' && toolCall.title ? toolCall.title : 'dsh 工具调用',
        reason: 'dsh 请求工具执行确认（ACP one-shot）',
        riskLevel: 'medium',
        input: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '',
        options: mapping.published
      }
      const handler = channel()?.onPermission
      // 无处理器 = 安全失败（headless 桥绝不自动放行工具执行，"没人能答"≠"同意"）；
      // yolo 模式在 dsh 侧 approval policy=never 根本不会发来请求，不受影响。
      const choice: PermissionDecision = handler
        ? await Promise.resolve().then(() => slot.requestSignal.aborted ? DSH_UNHANDLED_PERMISSION_DECISION : handler(request)).catch(() => DSH_UNHANDLED_PERMISSION_DECISION)
        : DSH_UNHANDLED_PERMISSION_DECISION
      const outcome = resolveAcpPermissionOutcome(mapping, choice)
      slot.reply(() => conn.respond(id, { outcome }))
    })()
  }

  // 启动握手失败要让调用方回退 headless：进程早退同样算启动失败
  const boot = (async () => {
    const init = await conn.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } }
    }, 30_000)
    if (init.error) throw new Error(`dsh ACP initialize 失败: ${init.error.message}`)
    const caps = (init.result as { agentCapabilities?: { sessionCapabilities?: { resume?: unknown; close?: unknown }; mcpCapabilities?: { http?: unknown } } } | undefined)?.agentCapabilities
    const supportsResume = Boolean(caps?.sessionCapabilities?.resume)
    const supportsClose = Boolean(caps?.sessionCapabilities?.close)
    const supportsHttpMcp = Boolean(caps?.mcpCapabilities?.http)
    if (resumeSessionId && !supportsResume) throw new Error('当前 dsh ACP server 不支持 session/resume，无法恢复原会话')
    if (mcpEndpoint && (!isProfile || !supportsHttpMcp)) {
      throw new Error('当前 dsh ACP server 未声明 Streamable HTTP MCP 能力，无法挂载 AgentDeck 协作端点')
    }

    let mcpServers: DshAcpMcpServer[] = []
    if (isProfile && (mcpEndpoint || extraMcpServers?.length)) {
      const built = buildDshAcpMcpServers(mcpEndpoint, extraMcpServers, findOnPath)
      mcpServers = built.servers.filter((server) => {
        if (supportsHttpMcp || !('type' in server)) return true
        built.skipped.push({ name: server.name, reason: 'dsh ACP server 未声明 http MCP 能力' })
        return false
      })
      if (built.skipped.length) {
        emit({ kind: 'status', text: `dsh ACP 未挂载 MCP：${built.skipped.map((s) => `${s.name}（${s.reason}）`).join('；')}` })
      }
    }

    const method = resumeSessionId ? 'session/resume' : 'session/new'
    const opened = await conn.request(method, {
      ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
      cwd: path.resolve(effectiveCwd),
      mcpServers
    }, 30_000)
    if (opened.error) throw new Error(`dsh ACP ${method} 失败: ${opened.error.message}`)
    const result = opened.result as { sessionId?: unknown; configOptions?: unknown } | undefined
    configOptions = result?.configOptions
    const id = resumeSessionId ?? result?.sessionId
    if (typeof id !== 'string' || !id) throw new Error('dsh ACP session/new 未返回 sessionId')
    return { id, supportsClose }
  })()

  let supportsClose = false
  try {
    ({ id: sessionId, supportsClose } = await boot)
  } catch (e) {
    const mayFallback = !conn.isClosed && !sawStartupActivity
    void conn.kill().catch(() => {})
    removePatch()
    const message = e instanceof Error ? e.message : String(e)
    if (noFallback || mayFallback) throw bootFailure(message)
    throw e
  }
  channel()?.onSessionId?.(sessionId)
  emit({ kind: 'status', text: resumeSessionId ? 'dsh ACP 会话已恢复' : 'dsh ACP 会话就绪（流式事件/续聊）' })

  const setConfigOption = async (option: Record<string, unknown> | undefined, value: string | null) => {
    if (!option || typeof option.id !== 'string' || value === null || option.currentValue === value) return
    try {
      const reply = await conn.request('session/set_config_option', { sessionId, configId: option.id, value }, 30_000)
      if (reply.error) throw new Error(reply.error.message)
      const next = (reply.result as { configOptions?: unknown } | undefined)?.configOptions
      if (Array.isArray(next)) configOptions = next
    } catch (e) {
      emit({ kind: 'status', text: `dsh ACP 设置 ${option.id} 失败，沿用当前值：${(e instanceof Error ? e.message : String(e)).slice(0, 160)}` })
    }
  }
  const applyModelOption = async () => {
    if (!model) return
    const value = resolveDshAcpModelOption(configOptions, model)
    if (value === null) {
      emit({ kind: 'status', text: `dsh 未公布模型 ${model}，沿用当前模型` })
      return
    }
    await setConfigOption(findAcpConfigOption(configOptions, isDshModelOption), value)
  }
  const applyThinkingOption = (level: ThinkingLevel, protocol?: string) =>
    setConfigOption(findAcpConfigOption(configOptions, isDshReasoningOption), resolveDshAcpReasoningEffort(level, configOptions, protocol))

  // ── 会话上下文窗口监测：异步轮询 dsh 自己落盘的 session.jsonl.zstd ────────────
  // legacy：ACP 协议不推 usage，落盘文件是 token 计量真相源，每回合期间异步单飞轮询；profile：协议直推 usage_update
  // （占用以协议为准）但 ACP 不推任何压缩事件——官方会话全落 ~/.dsh/sessions，落盘轮询低频专司压缩生命周期同步。
  let ctxTimer: NodeJS.Timeout | undefined
  let ctxFingerprint = ''
  let ctxPolling: Promise<void> | null = null
  // 磁盘压缩生命周期跟踪（profile 专用；首次同步只立基线，协议 usage 到达前的历史压缩不补发状态）
  const disk = { baselined: false, compactions: 0, compacting: false, error: null as string | null }
  const diskReadOpts = isProfile
    ? { sessionsRoot: process.env.AGENTDECK_DSH_SESSIONS_ROOT || path.join(os.homedir(), '.dsh', 'sessions'), nodePath: acp.node, profileMode: true }
    : { sessionsRoot, nodePath: acp.node }
  const syncCompactionFromDisk = (snapshot: DshSessionSnapshot) => {
    const compactions = snapshot.patch?.compactions ?? 0
    if (!disk.baselined) {
      // 首次只立基线（历史压缩不补发状态）；基线落在压缩进行中时，未闭合 start 计入的 1 次不算完成
      disk.baselined = true
      Object.assign(disk, { compactions: snapshot.compacting ? Math.max(0, compactions - 1) : compactions, compacting: snapshot.compacting, error: snapshot.lastCompactionError })
      return
    }
    if (snapshot.compacting && !disk.compacting) emit({ kind: 'status', text: '✦ DSH 正在压缩会话上下文…' })
    // 未闭合 start 也计入 compactions（读侧兼容旧行为）：进行中不算完成，等配对 end 再播报
    if (!snapshot.compacting && compactions > disk.compactions) {
      emit({ kind: 'status', text: '✦ DSH 已压缩会话上下文' })
      channel()?.onContextUsage?.({ compactEvent: true, compactions })
    }
    if (snapshot.lastCompactionError && snapshot.lastCompactionError !== disk.error)
      emit({ kind: 'status', text: `✦ DSH 上下文压缩失败：${snapshot.lastCompactionError}` })
    // 进行中（compacting）时 seen 不前移：未闭合 start 的计数不能当完成
    Object.assign(disk, { compactions: snapshot.compacting ? disk.compactions : compactions, compacting: snapshot.compacting, error: snapshot.lastCompactionError })
  }
  const pollContextUsage = (): Promise<void> => {
    if (ctxPolling) return ctxPolling
    const current = turn
    let task!: Promise<void>
    task = (async () => {
      try {
        const snapshot = await readDshSessionSnapshotAsync(sessionId, diskReadOpts)
        if (turn !== current || !snapshot.patch) return
        // 协议实时占用为主：磁盘只同步新增的压缩状态与 compactions，不覆盖 usedTokens/maxTokens
        if (sawProtocolUsage && isProfile) syncCompactionFromDisk(snapshot)
        if (sawProtocolUsage) return
        const fingerprint = JSON.stringify(snapshot.patch)
        if (fingerprint === ctxFingerprint) return
        ctxFingerprint = fingerprint
        channel()?.onContextUsage?.(snapshot.patch)
      } catch {
        // 落盘读取失败（半帧写入等）不影响回合
      } finally {
        if (ctxPolling === task) ctxPolling = null
      }
    })()
    ctxPolling = task
    return task
  }
  const startContextPolling = () => {
    // profile 不因 sawProtocolUsage 停轮询（压缩事件只从落盘来）；legacy 协议接管后让位
    if (ctxTimer || (!isProfile && sawProtocolUsage)) return
    const configured = Number(process.env.AGENTDECK_DSH_CTX_POLL_MS)
    const intervalMs = Number.isFinite(configured) && configured > 0 ? configured : isProfile ? 5000 : 3000
    void pollContextUsage()
    ctxTimer = setInterval(() => { void pollContextUsage() }, intervalMs)
    ctxTimer.unref?.()
  }
  const stopContextPolling = async (finalSample = false) => {
    if (ctxTimer) { clearInterval(ctxTimer); ctxTimer = undefined }
    // 回合结束补采：profile 也补一次（压缩终态可能落在最后一段轮询间隔里），600ms 封顶不拖慢回合
    if (finalSample && (isProfile || !sawProtocolUsage)) {
      await Promise.race([pollContextUsage(), new Promise<void>((resolve) => setTimeout(resolve, 600))])
    }
  }

  const runTurn = async (content: string, stamp?: BackendTurnStamp, first = false, configure?: () => Promise<void>) => {
    // 新回合开新通道：旧通道连同它的身份一起作废，迟到消息带不回新回合
    setTurn(stamp)
    cancelRequested = false
    let current!: AcpTurn
    const result = new Promise<BackendTurnResult>((resolve) => {
      turn = current = { texts: [], delivery: 'not_sent', first, promptSent: false, resolve }
    })
    startContextPolling()
    if (configure) {
      // 配置期间如被 stop/close，result 会立刻结算，不再干等 30s 配置超时
      await Promise.race([configure(), result])
      // 配置期间被停止/关闭：丢弃过期配置，绝不再发 prompt
      if (turn !== current) return result
      if (cancelRequested) {
        settleTurn({ ok: false, response: '', error: '回合已取消', delivery: 'not_sent' }, first)
        return result
      }
    }
    void conn.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: content }]
    }, 24 * 60 * 60 * 1000, () => {
      current.promptSent = true
      current.delivery = 'uncertain'
      if (first) events.onInitialPromptWrite?.()
    }).then(
      (r) => {
        void (async () => {
          // session/prompt 响应即协议回合边界：先异步补采最后一次 usage（600ms 封顶），再裁决回合
          if (turn !== current) return
          await stopContextPolling(true)
          if (turn !== current) return
          if (r.error) {
            settleTurn({
              ok: false, response: '', error: `dsh ACP prompt 失败: ${r.error.message}`,
              delivery: r.rejected ? 'rejected' : undefined
            }, first)
            return
          }
          const stopReason = (r.result as Record<string, unknown> | undefined)?.stopReason
          if (stopReason === 'cancelled') {
            settleTurn({ ok: false, response: '', error: '回合已取消', delivery: 'accepted' }, first)
            return
          }
          // 一条回复按 agent_message_chunk 分片到达：按原顺序 join（保留分片间原有空白）后统一 trim。
          // 过去只取最后一片：界面在回合结束时只剩最后一小段，派单解析拿到的 response 也不完整。
          const response = current.texts.join('').trim()
          if (response) emit({ kind: 'final', text: response })
          settleTurn({
            ok: !!response || stopReason !== 'max_tokens', response,
            delivery: typeof stopReason === 'string' ? 'accepted' : undefined
          }, first)
        })()
      },
      (e: unknown) => {
        if (turn !== current) return
        void stopContextPolling(true).finally(() => {
          if (turn !== current) return
          settleTurn({ ok: false, response: '', error: e instanceof Error ? e.message : String(e) }, first)
        })
      }
    )
    return result
  }

  const firstContent = !isProfile && systemPrompt && !resumeSessionId ? `${systemPrompt}\n\n${prompt}` : prompt
  const configureFirst = Array.isArray(configOptions) && (model || thinking)
    ? async () => {
        await applyModelOption()
        if (thinking) await applyThinkingOption(thinking, thinkingProtocol)
      }
    : undefined
  const first = await runTurn(firstContent, firstTurn, true, configureFirst)
  if (first.error) {
    // 首回合失败就没有会话交回调用方，连接无处可关：在这里自己收（否则 ACP 进程挂到应用退出）
    void conn.kill().catch(() => {})
    if (firstTurnReplayable && !noFallback) {
      throw new AcpBootError(first.error, first.delivery === 'rejected' ? 'rejected' : 'not_sent')
    }
    throw Object.assign(new Error(first.error), { delivery: first.delivery })
  }

  return {
    sessionId,
    // ACP's session/prompt response is the protocol turn boundary: the next
    // prompt is not sent until that response has settled all prior updates.
    turnScoped: true,
    async send(content, stamp, turnOpts) {
      const level = turnOpts?.thinking
      const configure = level && Array.isArray(configOptions)
        ? () => applyThinkingOption(level, turnOpts.thinkingProtocol ?? thinkingProtocol)
        : undefined
      const r = await runTurn(content, stamp, false, configure)
      if (!r.ok && r.error) throw Object.assign(new Error(r.error), { delivery: r.delivery })
    },
    async stop() {
      cancelRequested = true
      // 停机撤卡：回合中止即在途审批全部撤销（卡片随 requestSignal 关闭、迟到决策不再
      // 回包），不残留可误答已废弃回合的 pending；连接本身还活着，不影响后续回合
      permission.revokeAll('dsh ACP turn stopped')
      if (turn && !turn.promptSent) {
        // 仍在 set_config_option 配置窗口（prompt 未写出）：立即以 not_sent 结算，不等配置超时
        settleTurn({ ok: false, response: '', error: '回合已取消', delivery: 'not_sent' }, turn.first)
        return
      }
      conn.notify('session/cancel', { sessionId })
    },
    async close() {
      void stopContextPolling(false)
      settleTurn({ ok: false, response: '', error: '会话已关闭' })
      // 关闭即断开归属：之后连接上再冒出来的消息不再属于任何回合
      channels.detach()
      // 连接终结先撤卡再杀进程：撤卡同步生效，不依赖 exited promise 的时序
      permission.close('dsh ACP session closed')
      // 让 dsh 先把会话落盘，紧接着的跨进程 resume 才看得到
      if (supportsClose && isProfile) await conn.request('session/close', { sessionId }, 1500).catch(() => {})
      removePatch()
      const result = await conn.kill()
      if (!result.ok) throw new Error(result.error || 'DSH ACP process cleanup failed')
    }
  }
}
