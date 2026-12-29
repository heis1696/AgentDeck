// DeepSeek Harness 的 ACP（Agent Client Protocol）常驻服务接入。
// dsh headless 一次性纯文本模式运行期零输出，看门狗只能靠固定预算兜底、
// UI 全程黑箱、且不支持续聊。ACP server 走 NDJSON JSON-RPC over stdio：
// committed assistant 消息以 session/update 实时推送（心跳+流式文本）、
// 同连接多 prompt 即续聊、session/request_permission 桥接权限确认。
// 协议限制：仅新建会话（无跨进程 resume）、工具活动不上协议（长工具静默期
// 仍靠 runner 的 dsh 固定回合预算兜底）。
// 组合配置内嵌为模板（源自 deepseek-harness examples/acp-agent/cordis.yml，
// 改动：凭证行接管 ~/.dsh/.credentials.yaml、Windows 用 pwsh 沙箱行、
// provider/model/会话落盘根经 AGENTDECK_DSH_* 环境变量参数化）。
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { TaskEvent, ThinkingLevel } from '../../shared/types'
import { explicitThinkingLadder, normalizeAtom, resolveThinkingLevel } from '../../shared/thinking'
import type { PermissionDecision, PermissionOption } from '../../shared/permission-protocol'
import type { PermissionRequest } from '../../shared/contracts'
import type { BackendSession, BackendSessionEvents, BackendTurnResult, BackendTurnStamp, TurnDelivery } from './types'
import { canReplayTurn } from './types'
import { selectPublishedOption } from './permission-connection'
import { createDshPermissionOwnership, createDshTurnChannels, DSH_UNHANDLED_PERMISSION_DECISION } from './dsh-ownership'
import { killProcessTree, resolveBackendCwd } from './cli-common'
import { findSystemNode } from './cli-locator'
import { dshCredentialsRedirectYaml, resolveDshCredentialsBridge, type DshCredentialsBridge } from './dsh-credentials'
import { readDshContextUsageAsync } from './dsh-session-reader'
import { PIPE_DRAIN_MS, watchRpcExit } from './rpc-drain'

/** 凭证代差桥接的落点：~/.dsh 凭证是 0.1.x 读不了的结构时，替换成把 path 指向老格式投影的 config */
const CREDENTIALS_CONFIG_MARKER = '__AGENTDECK_DSH_CREDENTIALS_CONFIG__'

/** ACP 组合 yml（运行期写入临时文件交给 dsh-acp-demo bin --config 加载）。
 *  `!!js` 表达式由 dsh 配置加载器在服务进程内求值，这里只保留字面文本。 */
const ACP_COMPOSITION = `# AgentDeck 的 dsh ACP 组合：基于 deepseek-harness examples/acp-agent/cordis.yml。
# stdout 只承载 JSON-RPC，诊断一律走 stderr；无日志行、无 HMR。
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek'
  config:
    # thinking 只认 enabled|disabled；reasoningEffort 只认 off|high|max，且 disabled 时只允许 off。
    # 填了 schema 外的值（曾是默认 medium）不会在启动期报错：插件加载失败后桥被静默销毁，
    # 症状拖到 session/new 或首个 prompt 才炸（"the ACP bridge has been disposed"）。档位映射见 dshThinkingEnv。
    thinking: !!js "process.env.AGENTDECK_DSH_THINKING ?? 'enabled'"
    reasoningEffort: !!js "process.env.AGENTDECK_DSH_EFFORT ?? 'max'"
    models:
      - id: deepseek-v4-flash
      - id: deepseek-v4-pro

# 凭证：托管文档 ~/.dsh/.credentials.yaml 优先，继承环境与 .env 兜底
# （否则每次启动都要外部注入 DEEPSEEK_API_KEY）。
- id: credentials
  name: '@deepseek-ai/dsh-credentials-local'
${CREDENTIALS_CONFIG_MARKER}
- id: sandbox
  name: '@deepseek-ai/dsh-sandbox-local'

- id: sandbox-policy
  name: '@deepseek-ai/dsh-sandbox-policy'
  config:
    mode: !!js "process.env.DSH_PERMISSION_MODE ?? 'workspace-write'"
    workspaceRoot: !!js process.cwd()

- id: subprocess
  name: '@deepseek-ai/dsh-subprocess-local'

# shell 沙箱按平台分行（与 dsh-base 一致）：Windows 上 bash-sandbox 走
# Linux 服务隔离，会以 E_ACCESSDENIED 拒绝执行，必须换 pwsh 行。
- id: bash
  name: '@deepseek-ai/dsh-bash-sandbox'
  disabled: !!js process.platform === 'win32'
  config:
    timeoutMs: 60000

- id: pwsh
  name: '@deepseek-ai/dsh-pwsh-sandbox'
  disabled: !!js process.platform !== 'win32'

- id: approval
  name: '@deepseek-ai/dsh-user-approval'
  config:
    policy: !!js "(process.env.DSH_PERMISSION_MODE ?? 'workspace-write') === 'danger-full-access' ? 'never' : 'ask'"

- id: acp-agent
  name: '@deepseek-ai/dsh-acp-demo'
  config:
    provider: !!js "process.env.AGENTDECK_DSH_PROVIDER ?? 'deepseek-official'"
    model: !!js "process.env.AGENTDECK_DSH_MODEL ?? 'deepseek-v4-pro'"
    persistenceRoot: !!js "process.env.AGENTDECK_DSH_SESSIONS_ROOT ?? './.sessions'"
    persistenceCompression: zstd
    workspaceContext:
      maxBytes: 65536
    persona: |
      You are a coding assistant powered by the {{model}} model. Your working directory is {{cwd}}. Your bash tool runs under a file sandbox — a \`[sandbox: file access denied …]\` result is policy, not a command bug.

      Verify your work by running the code or tests. Keep answers brief and factual.

- id: token-meter
  name: '@deepseek-ai/dsh-token-meter'

- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    thresholdRatio: 0.8
    retainRatio: 0.08
    maxTokens: 8192
    compactionRetries: 1

- id: session-projection
  name: '@deepseek-ai/dsh-session-projection'

- id: fs-sandbox
  name: '@deepseek-ai/dsh-fs-sandbox'
  config:
    cwd: !!js process.cwd()

- id: fs-observation-policy
  name: '@deepseek-ai/dsh-fs-observation-policy'

- id: tool-fs
  name: '@deepseek-ai/dsh-tool-fs'

- id: tool-todo
  name: '@deepseek-ai/dsh-tool-todo'
  config:
    allowParallelInProgress: true
`

export interface DshAcpBin {
  node: string
  /** dsh-acp-demo 的 bin.js（<repo>/packages/examples/acp-demo/lib/bin.js） */
  bin: string
  /** deepseek-harness 仓库根（组合配置与插件链接的落点） */
  repoRoot: string
}

/** 定位 ACP server 组件：优先 dshPath 设置指向的仓库，其次常规安装根扫描 */
export function findDshAcpBin(dshBinPath?: string): DshAcpBin & { repoRoot: string } | null {
  const roots: string[] = []
  if (dshBinPath) {
    // 设置页给的可能是 cli bin.js 或仓库根：向上归一到 deepseek-harness 根
    let dir = path.dirname(path.resolve(dshBinPath))
    for (let i = 0; i < 4; i++) {
      if (path.basename(dir).toLowerCase() === 'deepseek-harness') { roots.push(dir); break }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  for (const base of [process.env.DSH_HOME, 'D:\\Program Files', process.env.ProgramFiles ?? 'C:\\Program Files', path.join(os.homedir(), 'Projects'), os.homedir()]) {
    if (base) roots.push(path.join(base, 'deepseek-harness'))
  }
  const node = findSystemNode() ?? process.execPath
  for (const repoRoot of roots) {
    const bin = path.join(repoRoot, 'packages', 'examples', 'acp-demo', 'lib', 'bin.js')
    if (fs.existsSync(bin)) return { node, bin, repoRoot }
  }
  return null
}

/** dsh ACP 组合的合法档位面（schema 只认这三个 effort 值，填错不在启动期报错而是桥被静默销毁） */
const DSH_EFFORT_LADDER = ['high', 'max']

/**
 * 思考强度 → 组合模板读的两个 env，档位经通用换算器换算。默认梯子 [high,max] + canDisable
 * （off → thinking=disabled + effort=off；low/medium/xhigh 就近落 high；high/max 精确命中），
 * 与旧映射表结果逐档一致。agent 显式设了思考协议/自定义梯子时用它换算，但结果必须钳回
 * dsh schema（off|high|max）——填 schema 外的值桥会被静默销毁。未设 = 不注入，走模板默认 enabled/max。
 */
export function dshThinkingEnv(thinking?: ThinkingLevel, thinkingProtocol?: string): Record<string, string> {
  if (!thinking) return {}
  const explicit = explicitThinkingLadder(thinkingProtocol)
  const ladder = explicit?.length ? explicit : DSH_EFFORT_LADDER
  const value = resolveThinkingLevel(ladder, thinking, { canDisable: true }).value
  // 关请求落到关闭语义（梯子关闭类原子或 canDisable 的字面 off）→ thinking=disabled 且 effort=off
  if (thinking === 'off' && normalizeAtom(value) === 'off') return { AGENTDECK_DSH_THINKING: 'disabled', AGENTDECK_DSH_EFFORT: 'off' }
  const effort = value === 'high' || value === 'max' ? value : 'high'
  return { AGENTDECK_DSH_THINKING: 'enabled', AGENTDECK_DSH_EFFORT: effort }
}

/** 首回合可降级的失败，调用方同时检查 prompt 的传输证据。 */
export class AcpBootError extends Error {
  constructor(message: string, readonly delivery: 'not_sent' | 'rejected' = 'not_sent') {
    super(message)
    this.name = 'AcpBootError'
  }
}

/**
 * Windows 沙箱行自愈：组合配置引用 @deepseek-ai/dsh-pwsh-sandbox，但源码仓库的
 * examples 工作区（组合配置的解析锚）未链接它（demo 组合是 Linux 向的）。
 * 按需补一个 junction——与 pnpm 链接 workspace 包的方式一致，pnpm install
 * 会清掉、下次启动重建。失败不致命：boot 会给出缺包错误并回退 headless。
 */
function ensureWin32PwshLink(repoRoot: string) {
  if (process.platform !== 'win32') return
  const scope = path.join(repoRoot, 'examples', 'node_modules', '@deepseek-ai')
  const link = path.join(scope, 'dsh-pwsh-sandbox')
  if (fs.existsSync(link)) return
  const target = path.join(repoRoot, 'packages', 'shell', 'pwsh-sandbox')
  if (!fs.existsSync(path.join(target, 'package.json'))) return
  fs.mkdirSync(scope, { recursive: true })
  try {
    fs.symlinkSync(target, link, 'junction')
  } catch {
    // 无权限或被策略拦截：留给 boot 报缺包错误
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
  /** 凭证桥接（dsh-credentials.ts）：null = 不桥接；缺省 = 按 ~/.dsh 凭证文档现判现同步 */
  credentials?: DshCredentialsBridge | null
}

/**
 * 启动 ACP server 并跑通首回合，返回可续聊的 BackendSession。
 * 握手和建会话独立于 prompt，首回合降级由 prompt 的传输证据决定。
 */
export async function startDshAcpSession(opts: DshAcpSessionOptions): Promise<BackendSession> {
  const { prompt, workdir, mode, model, thinking, thinkingProtocol, events, acp, turn: firstTurn } = opts
  const credentials = opts.credentials === undefined ? resolveDshCredentialsBridge() : opts.credentials
  // 回合与许可的归属内核（dsh-ownership.ts）：每回合一个不可变通道、连接级许可闸门
  const channels = createDshTurnChannels(events, firstTurn)
  const channel = () => channels.channel()
  const setTurn = channels.setTurn
  const emit = (e: Omit<TaskEvent, 'seq' | 'ts'>) => channel()?.onEvent({ ...e, ts: Date.now() })

  // 组合配置必须落在 dsh 仓库的 examples 工作区内：loader 以 config 所在目录为
  // 锚向上解析 @deepseek-ai/* 插件包（examples/acp-agent 是唯一同时链接
  // acp-demo 与 llm/credentials 组件的锚点；系统 tmp 或仓库根都解析不到）。
  const configDir = path.join(acp.repoRoot, 'examples', 'acp-agent')
  const configPath = path.join(configDir, 'agentdeck.cordis.yml')
  try {
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(
      configPath,
      ACP_COMPOSITION.replace(CREDENTIALS_CONFIG_MARKER, credentials ? dshCredentialsRedirectYaml('  ', credentials.documentPath) : ''),
      'utf8'
    )
    ensureWin32PwshLink(acp.repoRoot)
  } catch (e) {
    throw new AcpBootError(`无法在 dsh 仓库内准备 ACP 组合配置（${configPath}）：${e instanceof Error ? e.message : String(e)}`)
  }
  // 会话落盘默认走 ~/.agentdeck（对齐共享目录约定）
  const sessionsRoot = process.env.AGENTDECK_DSH_SESSIONS_ROOT
    ?? path.join(os.homedir(), '.agentdeck', 'dsh-sessions')
  fs.mkdirSync(sessionsRoot, { recursive: true })

  const env: Record<string, string> = {
    // electron 充当 node 时必须带此标记，否则按 GUI 应用启动不退出
    ...(acp.node === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    // yolo 全放行（与 claude --dangerously-skip-permissions 同语义）；其余模式走沙箱+审批
    DSH_PERMISSION_MODE: mode === 'yolo' ? 'danger-full-access' : 'workspace-write',
    AGENTDECK_DSH_SESSIONS_ROOT: sessionsRoot
  }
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

  const effectiveCwd = resolveBackendCwd(workdir)
  const conn = new AcpConnection(acp.node, [acp.bin, '--config', configPath], effectiveCwd, env)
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
  const recordActivity = () => {
    if (turn) turn.delivery = 'accepted'
    else sawStartupActivity = true
  }
  const settleTurn = (r: BackendTurnResult, first = false) => {
    if (!turn) return
    const t = turn
    permission.revokeAll('dsh ACP turn ended')
    turn = undefined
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
    if (method === 'session/update' && (!turn || cancelRequested)) return
    if (method !== 'session/update') {
      channel()?.onHeartbeat?.()
      return
    }
    const update = (params.update ?? {}) as Record<string, unknown>
    const kind = update.sessionUpdate
    if (kind !== 'available_commands_update' && kind !== 'current_mode_update' && kind !== 'config_option_update') {
      recordActivity()
    }
    channel()?.onTurnActivity?.(method)
    if (update.sessionUpdate !== 'agent_message_chunk') return
    const content = (update.content ?? {}) as Record<string, unknown>
    if (content.type === 'text' && typeof content.text === 'string' && content.text) {
      turn?.texts.push(content.text)
      emit({ kind: 'text', text: content.text })
    }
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
    const created = await conn.request('session/new', {
      cwd: path.resolve(effectiveCwd),
      mcpServers: []
    }, 30_000)
    if (created.error) throw new Error(`dsh ACP session/new 失败: ${created.error.message}`)
    const sessionId = (created.result as Record<string, unknown> | undefined)?.sessionId
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('dsh ACP session/new 未返回 sessionId')
    return sessionId
  })()

  try {
    sessionId = await boot
  } catch (e) {
    const mayFallback = !conn.isClosed && !sawStartupActivity
    void conn.kill().catch(() => {})
    if (mayFallback) throw new AcpBootError(e instanceof Error ? e.message : String(e))
    throw e
  }
  channel()?.onSessionId?.(sessionId)
  emit({ kind: 'status', text: 'dsh ACP 会话就绪（流式事件/续聊）' })

  // ── 会话上下文窗口监测：异步轮询 dsh 自己落盘的 session.jsonl.zstd ────────────
  // ACP 协议本身不推 usage，落盘文件才是 token 计量真相源；每回合期间异步单飞轮询，回合结束再补采一次。
  let ctxTimer: NodeJS.Timeout | undefined
  let ctxFingerprint = ''
  let ctxPolling: Promise<void> | null = null
  const pollContextUsage = (): Promise<void> => {
    if (ctxPolling) return ctxPolling
    const current = turn
    let task!: Promise<void>
    task = (async () => {
      try {
        const { patch } = await readDshContextUsageAsync(sessionId, { sessionsRoot, nodePath: acp.node })
        if (!patch || turn !== current) return
        const fingerprint = JSON.stringify(patch)
        if (fingerprint === ctxFingerprint) return
        ctxFingerprint = fingerprint
        channel()?.onContextUsage?.(patch)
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
    if (ctxTimer) return
    const configured = Number(process.env.AGENTDECK_DSH_CTX_POLL_MS)
    const intervalMs = Number.isFinite(configured) && configured > 0 ? configured : 3000
    void pollContextUsage()
    ctxTimer = setInterval(() => { void pollContextUsage() }, intervalMs)
    ctxTimer.unref?.()
  }
  const stopContextPolling = async (finalSample = false) => {
    if (ctxTimer) {
      clearInterval(ctxTimer)
      ctxTimer = undefined
    }
    if (finalSample) {
      await Promise.race([pollContextUsage(), new Promise<void>((resolve) => setTimeout(resolve, 600))])
    }
  }

  const runTurn = async (content: string, stamp?: BackendTurnStamp, first = false) => {
    // 新回合开新通道：旧通道连同它的身份一起作废，迟到消息带不回新回合
    setTurn(stamp)
    cancelRequested = false
    let current!: AcpTurn
    const result = new Promise<BackendTurnResult>((resolve) => {
      turn = current = { texts: [], delivery: 'not_sent', resolve }
    })
    startContextPolling()
    void conn.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: content }]
    }, 24 * 60 * 60 * 1000, () => {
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

  const first = await runTurn(prompt, firstTurn, true)
  if (first.error) {
    // 首回合失败就没有会话交回调用方，连接无处可关：在这里自己收（否则 ACP 进程挂到应用退出）
    void conn.kill().catch(() => {})
    if (firstTurnReplayable) {
      throw new AcpBootError(first.error, first.delivery === 'rejected' ? 'rejected' : 'not_sent')
    }
    throw Object.assign(new Error(first.error), { delivery: first.delivery })
  }

  return {
    sessionId,
    // ACP's session/prompt response is the protocol turn boundary: the next
    // prompt is not sent until that response has settled all prior updates.
    turnScoped: true,
    async send(content, stamp) {
      const r = await runTurn(content, stamp)
      if (!r.ok && r.error) throw Object.assign(new Error(r.error), { delivery: r.delivery })
    },
    async stop() {
      cancelRequested = true
      // 停机撤卡：回合中止即在途审批全部撤销（卡片随 requestSignal 关闭、迟到决策不再
      // 回包），不残留可误答已废弃回合的 pending；连接本身还活着，不影响后续回合
      permission.revokeAll('dsh ACP turn stopped')
      conn.notify('session/cancel', { sessionId })
    },
    async close() {
      void stopContextPolling(false)
      settleTurn({ ok: false, response: '', error: '会话已关闭' })
      // 关闭即断开归属：之后连接上再冒出来的消息不再属于任何回合
      channels.detach()
      // 连接终结先撤卡再杀进程：撤卡同步生效，不依赖 exited promise 的时序
      permission.close('dsh ACP session closed')
      const result = await conn.kill()
      if (!result.ok) throw new Error(result.error || 'DSH ACP process cleanup failed')
    }
  }
}
