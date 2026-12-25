import fs from 'node:fs'
import { scanWorktreeMarkers } from './conflict'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  GIT_AGENT_ID,
  sanitizeGitOutput,
  type GitAiCommitMsgData,
  type GitAiCommitMsgInput,
  type GitConflictKind,
  type GitDispatchAgentData,
  type GitDispatchAgentInput,
  type GitUiErrorCode,
  type GitUiResult
} from '../../shared/git-ui'
import { isSystemAgent } from '../../shared/triage'
import type { Task } from '../../shared/types'
import type { AgentBackend, BackendSession, BackendTurnResult } from '../backends/types'
import { isJsonObject, killProcessTree } from '../backends/cli-common'
import {
  buildModelSelectionFromCliConfig,
  findZcodeBundle,
  isReasoningLevelRejection,
  modelLevelFallbacks,
  resolveNodeRuntime,
  zcodeProviderRuntimeEnv
} from '../backends/zcode-config'
import { sessionEvent, zcodeRecord, zcodeString } from '../backends/zcode-protocol'
import { ZcodeConnection } from '../backends/zcode-transport'
import { chatCompletion } from '../llm-client'
import type { ApiPreset } from '../presets'
import { buildGitCommitMessages, buildGitTaskPrompt, quoteGitPromptData } from '../prompts/git'
import type { TaskCreateInput } from '../task-service'

export interface GitAiAgent {
  id: string
  name: string
  backend: string
  presetId?: string
  model?: string
}

export type GitAiReadOnlyBackends = ReadonlyMap<string, { backend: Pick<AgentBackend, 'start'>; guaranteesReadOnly: true }>

export interface GitAiReadOnlyBackendPaths {
  nodePath?: string
  zcodePath?: string
  homeDir?: string
}

export interface GitAiDeps {
  git: (dir: string, args: string[], opts?: { maxBytes?: number; signal?: AbortSignal }) => Promise<{
    ok: boolean
    stdout: string
    stderr: string
    truncated: boolean
    cancelled: boolean
  }>
  agents: readonly GitAiAgent[]
  presets: readonly ApiPreset[]
  readOnlyBackends?: GitAiReadOnlyBackends
  defaultTaskAgentId?: string
  createTask: (input: TaskCreateInput) => Task | Promise<Task>
  enqueueTask: (task: Task) => void | Promise<void>
  cliTimeoutMs?: number
}

const DIFF_BUDGET = 16 * 1024
const HISTORY_BUDGET = 8 * 1024
const LIST_BUDGET = 4 * 1024 * 1024
const CLI_TIMEOUT_MS = 30_000
const READ_ARGS = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false']
const DIFF_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color']
const DIFF_PATHS = [
  ':(top,glob)**',
  ...[
    '**/package-lock.json', '**/npm-shrinkwrap.json', '**/yarn.lock', '**/pnpm-lock.yaml',
    '**/bun.lock', '**/bun.lockb', '**/Cargo.lock', '**/Gemfile.lock', '**/composer.lock',
    '**/poetry.lock', '**/Pipfile.lock', '**/gradle.lockfile', '**/go.sum',
    '**/dist/**', '**/build/**', '**/coverage/**', '**/generated/**', '**/.next/**',
    '**/.nuxt/**', '**/node_modules/**', '**/*.min.js', '**/*.min.css', '**/*.map'
  ].map((pattern) => `:(top,exclude,glob)${pattern}`)
]

class GitAiError extends Error {
  constructor(readonly code: GitUiErrorCode, message: string) {
    super(message)
  }
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
  try {
    const content = fs.readFileSync(file, 'utf8')
    if (Buffer.byteLength(content, 'utf8') > 4 * 1024 * 1024) throw new Error('配置文件过大')
    const value: unknown = JSON.parse(content)
    return isJsonObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

function prepareZcodeHome(homeDir: string, sandbox: string): string | undefined {
  const source = path.join(homeDir, '.zcode')
  const destination = path.join(sandbox, '.zcode')
  const desktop = readJsonObject(path.join(source, 'v2', 'config.json'))
  const current = readJsonObject(path.join(source, 'cli', 'config.json'))
  let cli = current && isJsonObject(current.provider) && isJsonObject(current.model)
    ? { provider: current.provider, model: current.model }
    : undefined
  if (!cli && desktop && isJsonObject(desktop.provider)) {
    const ids = Object.keys(desktop.provider).sort((left, right) => left === 'builtin:zai' ? -1 : right === 'builtin:zai' ? 1 : 0)
    for (const id of ids) {
      const provider = desktop.provider[id]
      if (!isJsonObject(provider) || provider.enabled !== true) continue
      const options = isJsonObject(provider.options) ? provider.options : {}
      const apiKey = typeof options.apiKey === 'string' ? options.apiKey : ''
      const baseURL = typeof options.baseURL === 'string' ? options.baseURL : typeof provider.baseURL === 'string' ? provider.baseURL : ''
      if (!apiKey || !baseURL) continue
      const providerId = id.replace(/^builtin:/, '')
      const table = isJsonObject(provider.models) ? provider.models : {}
      const models = Object.fromEntries(Object.keys(table).map((model) => [model.toLowerCase(), { name: model }]))
      const preferred = Object.keys(models).find((model) => model === 'glm-5.3') ?? Object.keys(models)[0] ?? 'glm-5.3'
      cli = {
        provider: { [providerId]: { kind: typeof provider.kind === 'string' ? provider.kind : 'anthropic', name: typeof provider.name === 'string' ? provider.name : providerId, options: { apiKeyRequired: true, baseURL, apiKey }, models } },
        model: { main: `${providerId}/${preferred}`, lite: `${providerId}/glm-4.7` }
      }
      break
    }
  }
  if (!cli) throw new GitAiError('unsupported', '未找到可用的 ZCode 登录配置，请先在 ZCode 里登录')
  fs.mkdirSync(path.join(destination, 'cli'), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(destination, 'cli', 'config.json'), JSON.stringify({
    ...cli,
    features: { mcp: false, subagent: false, memory: false, skill: false },
    mcp: { servers: {} },
    plugins: { enabled: false },
    skills: { enabled: false },
    memory: { use: false },
    hooks: { enabled: false }
  }), { mode: 0o600 })
  if (desktop && isJsonObject(desktop.provider)) {
    fs.mkdirSync(path.join(destination, 'v2'), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(destination, 'v2', 'config.json'), JSON.stringify({ provider: desktop.provider }), { mode: 0o600 })
  }
  const personal = readJsonObject(path.join(source, 'v2', 'provider_config.json'))
  if (!personal) return undefined
  fs.mkdirSync(path.join(destination, 'v2'), { recursive: true, mode: 0o700 })
  const personalPath = path.join(destination, 'v2', 'provider_config.json')
  fs.writeFileSync(personalPath, JSON.stringify(personal), { mode: 0o600 })
  return personalPath
}

function selectionFromZcodeHome(homeDir: string, requested?: string): { providerId: string; modelId: string } | null {
  const source = path.join(homeDir, '.zcode')
  const cli = readJsonObject(path.join(source, 'cli', 'config.json'))
  const personal = readJsonObject(path.join(source, 'v2', 'provider_config.json'))
  const config = isJsonObject(personal?.config) ? personal.config : {}
  const providerConfig = isJsonObject(config.providerConfigRules) ? config.providerConfigRules : {}
  const rules = Array.isArray(providerConfig.providerRules) ? providerConfig.providerRules.filter(isJsonObject) : []
  const active = rules.filter((rule) => rule.enabled !== false && typeof rule.providerId === 'string')
  const cliModel = isJsonObject(cli?.model) && typeof cli.model.main === 'string' ? cli.model.main : ''
  const reference = requested?.trim() || cliModel
  if (!reference) return null
  const slash = reference.indexOf('/')
  const prefix = slash > 0 ? reference.slice(0, slash) : ''
  const modelId = slash > 0 ? reference.slice(slash + 1) : reference
  const providerId = active.find((rule) => rule.providerId === prefix)?.providerId ?? (!prefix || !requested ? active[0]?.providerId : undefined)
  return typeof providerId === 'string' && modelId ? { providerId, modelId } : null
}

export function createGitAiReadOnlyBackends(
  getPaths: () => GitAiReadOnlyBackendPaths = () => ({})
): GitAiReadOnlyBackends {
  const backend: Pick<AgentBackend, 'start'> = {
    async start({ prompt, model, thinking, thinkingProtocol, connection, mcpEndpoint, resumeSessionId, forkFromSessionId, events }) {
      if (connection || mcpEndpoint || resumeSessionId || forkFromSessionId) {
        throw new GitAiError('unsupported', '只读 ZCode 不支持外部连接、MCP 或恢复会话')
      }
      const paths = getPaths()
      const bundle = findZcodeBundle(paths.zcodePath || undefined)
      if (!bundle) throw new GitAiError('unsupported', '找不到 ZCode，请先安装并登录')
      const node = resolveNodeRuntime(paths.nodePath || undefined)
      const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-git-ai-cli-'))
      let versionProcess: ChildProcess | undefined
      let conn: ZcodeConnection | undefined
      let stopped = false
      let cleanup: Promise<void> | undefined
      const stop = (): Promise<void> => {
        stopped = true
        cleanup ??= (async () => {
          try {
            const result = conn ? await conn.kill() : versionProcess ? await killProcessTree(versionProcess) : { ok: true }
            if (!result.ok) throw new Error(result.error || '无法终止 ZCode 进程')
          } finally {
            fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
          }
        })()
        return cleanup
      }
      try {
        events.onLaunch?.({ stop })
        if (stopped) throw new GitAiError('cancelled', '操作已取消')
        const personalPath = prepareZcodeHome(paths.homeDir || os.homedir(), sandbox)
        const env: NodeJS.ProcessEnv = {}
        for (const key of Object.keys(process.env)) {
          if (/^ZCODE_/i.test(key) || /^(NODE_OPTIONS|NODE_PATH)$/i.test(key)) env[key] = undefined
        }
        Object.assign(env, zcodeProviderRuntimeEnv(bundle), {
          HOME: sandbox,
          USERPROFILE: sandbox,
          APPDATA: path.join(sandbox, 'appdata'),
          LOCALAPPDATA: path.join(sandbox, 'localappdata'),
          XDG_CONFIG_HOME: path.join(sandbox, 'config'),
          XDG_DATA_HOME: path.join(sandbox, 'data'),
          XDG_CACHE_HOME: path.join(sandbox, 'cache'),
          ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personalPath
        })
        if (node.path === process.execPath) env.ELECTRON_RUN_AS_NODE = '1'
        else env.ELECTRON_RUN_AS_NODE = undefined
        const version = await new Promise<string>((resolve, reject) => {
          if (stopped) return reject(new GitAiError('cancelled', '操作已取消'))
          const child = spawn(node.path, [bundle, '--version'], { cwd: sandbox, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
          versionProcess = child
          let output = ''
          child.stdout?.on('data', (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(0, 1024) })
          child.on('error', reject)
          child.on('close', (code) => code === 0 ? resolve(output.trim()) : reject(new GitAiError('unsupported', '无法确认 ZCode 版本')))
        })
        if (stopped) throw new GitAiError('cancelled', '操作已取消')
        if (!/^0\.18\.\d+$/.test(version)) throw new GitAiError('unsupported', `ZCode ${version || '未知版本'} 尚未验证零工具隔离`)
        const selection = paths.homeDir
          ? selectionFromZcodeHome(sandbox, model)
          : buildModelSelectionFromCliConfig(model, undefined, thinking, bundle, thinkingProtocol)
        if (!selection) throw new GitAiError('unsupported', '无法解析 ZCode 模型，请先在 ZCode 里配置模型')
        conn = new ZcodeConnection(node.path, bundle, sandbox, env)
        const active = conn
        let text = ''
        let turnError = ''
        let finished = false
        const finish = (result: BackendTurnResult) => {
          if (finished || stopped) return
          finished = true
          events.onTurnEnd(result)
        }
        active.onMessage((message) => {
          if (message.method === 'session/requestRuntimePreferences' && message.id !== undefined) {
            active.respond(message.id, {
              nativeSearchEnhancementsEnabled: false,
              toolSearchMode: 'off',
              totalTokensReminderEnabled: false,
              agentAlwaysBackgroundEnabled: false,
              subagentRuntimeConfigEnabled: false,
              appControlEnabled: false,
              memoryEnabled: false,
              askUserQuestionAutoResolutionEnabled: false,
              modelContextBudgetStrategy: 'preflight-v1'
            })
            return
          }
          if (message.method === 'session/readReplyLanguage' && message.id !== undefined) {
            active.respond(message.id, { language: null })
            return
          }
          if (message.method && message.id !== undefined) {
            active.respond(message.id, { decision: 'deny' })
            finish({ ok: false, response: '', error: `只读会话收到非预期的交互请求：${message.method}` })
            abandon(stop)
            return
          }
          if (message.method === 'zcode.exit') {
            finish({ ok: false, response: '', error: 'ZCode 进程意外退出' })
            return
          }
          const event = sessionEvent(message)
          if (event) {
            const { type, payload } = event
            const error = zcodeRecord(payload.error)
            if (error.message || error.code) turnError = zcodeString(error.message) || zcodeString(error.code)
            if (type === 'model.streaming' && payload.kind === 'text_delta') {
              text += zcodeString(payload.delta)
              if (text.length > 64 * 1024) {
                finish({ ok: false, response: '', error: 'ZCode 输出超过限制' })
                abandon(stop)
              }
            } else if ((type === 'model.streaming' && payload.kind === 'tool_input_start') || (type === 'tool.updated' && payload.kind === 'started')) {
              finish({ ok: false, response: '', error: '只读会话出现非预期的工具调用' })
              abandon(stop)
            } else if (payload.response !== undefined && payload.usage !== undefined) {
              const response = zcodeString(payload.response) || text
              finish({ ok: payload.resultType !== 'error', response, ...(payload.resultType === 'error' ? { error: response || turnError } : {}) })
            } else if (type === 'turn.completed' || type === 'turn.failed' || payload.kind === 'turn.terminal') {
              const failed = type === 'turn.failed' || payload.status === 'failed' || payload.status === 'interrupted'
              finish({ ok: !failed, response: text, ...(failed ? { error: zcodeString(payload.errorMessage) || zcodeString(payload.errorCode) || turnError || 'ZCode 回合失败' } : {}) })
            }
            return
          }
          if (message.method === 'v4/telemetry/event') {
            const telemetry = zcodeRecord(message.params)
            if (telemetry.kind === 'turn.terminal') {
              const ok = telemetry.status === 'success'
              finish({ ok, response: text, ...(!ok ? { error: zcodeString(telemetry.errorMessage) || zcodeString(telemetry.errorCode) || turnError || 'ZCode 回合失败' } : {}) })
            }
          }
        })
        const created = await active.request<unknown>('session/create', {
          workspace: { workspaceKey: sandbox, workspacePath: sandbox },
          mode: 'plan',
          persistence: 'deferred',
          titleGenerationEnabled: false,
          mcpServers: [],
          toolAllowlist: [],
          offPeakToolEnabled: false,
          dynamicWorkflowEnabled: false
        })
        const sessionId = zcodeString(zcodeRecord(zcodeRecord(created).session).sessionId)
        if (!sessionId) throw new Error('ZCode 未返回会话 ID')
        if (selection) {
          let firstError: unknown
          let selected = false
          for (const level of modelLevelFallbacks(selection, thinking)) {
            const selectedModel = { providerId: selection.providerId, modelId: selection.modelId, ...(level === undefined ? {} : { options: { reasoningLevel: level } }) }
            try {
              await active.request('session/setModel', { sessionId, model: selectedModel })
              selected = true
              break
            } catch (error) {
              if (!(error instanceof Error) || !isReasoningLevelRejection(error.message)) throw error
              firstError ??= error
            }
          }
          if (!selected) throw firstError ?? new Error('无法设置 ZCode 模型')
        }
        await active.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' })
        await active.request('session/send', { sessionId, content: prompt })
        return {
          sessionId,
          send: async () => { throw new GitAiError('unsupported', '只读会话仅支持单回合') },
          stop,
          close: stop
        }
      } catch (error) {
        await stop().catch(() => {})
        throw error
      }
    }
  }
  return new Map([['zcode', { backend, guaranteesReadOnly: true }]])
}

function failure(error: unknown): GitUiResult<never> {
  if (error instanceof GitAiError) {
    return { ok: false, code: error.code, error: sanitizeGitOutput(error.message), ...(error.code === 'cancelled' ? { cancelled: true } : {}) }
  }
  return { ok: false, code: 'ai-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
}

function limitBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return { text, truncated: false }
  let end = Math.max(0, maxBytes)
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return { text: bytes.subarray(0, end).toString('utf8'), truncated: true }
}

function quoted(text: string, maxBytes = HISTORY_BUDGET): string {
  return text ? limitBytes(quoteGitPromptData(text), maxBytes).text : ''
}

async function readGit(deps: GitAiDeps, dir: string, args: string[], maxBytes: number, signal?: AbortSignal, allowFailure = false) {
  if (signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
  const result = await deps.git(dir, [...READ_ARGS, ...args], { maxBytes, signal })
  if (result.cancelled || signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
  if (!result.ok && !allowFailure) throw new GitAiError('git-failed', `读取 Git 信息失败：${result.stderr || args[0]}`)
  return result
}

async function recentHistory(deps: GitAiDeps, dir: string, signal?: AbortSignal): Promise<string> {
  const log = await readGit(deps, dir, ['log', '-5', '--oneline', '--no-color'], HISTORY_BUDGET, signal, true)
  if (log.ok) return log.stdout
  const head = await readGit(deps, dir, ['rev-parse', '--verify', '--quiet', 'HEAD'], 256, signal, true)
  if (!head.ok) return ''
  throw new GitAiError('git-failed', `读取最近提交失败：${log.stderr || 'git log 失败'}`)
}

/** 模型常见的包装：行内标签只认几乎不会作为真标题的「提交信息/commit message」，「提交说明」仅在独占一行时视为标签 */
const COMMIT_LABEL_INLINE = /^(?:提交信息|commit message)\s*[:：][ \t]*/i
const COMMIT_LABEL_LINE = /^(?:提交信息|提交说明|commit message)\s*[:：][ \t]*\r?\n/i
const COMMIT_FENCE = /^```[^\s`]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/
/** 整条包裹的引号对；反引号不在内——单个 `code` 段常是合法正文 */
const COMMIT_QUOTE_PAIRS: Readonly<Record<string, string>> = { '"': '"', "'": "'", '“': '”', '「': '」' }

function unwrapQuotedMessage(text: string): string {
  const close = COMMIT_QUOTE_PAIRS[text[0]]
  if (!close || text.length < 3 || !text.endsWith(close)) return text
  const inner = text.slice(1, -1)
  // 内部再出现同类引号说明首尾引号属于正文（如 "a" 与 "b"），不剥；不同种类的内引号（如撇号）不影响
  if (inner.includes(text[0]) || inner.includes(close)) return text
  return inner.trim()
}

/** 逐层剥离外层包装（标签 / 任意语言标签的整段围栏 / 整条引号），顺序不限，最多三层 */
function normalizedMessage(text: string): string {
  let message = text.trim()
  for (let layer = 0; layer < 3; layer++) {
    const before = message
    message = message.replace(COMMIT_LABEL_LINE, '').replace(COMMIT_LABEL_INLINE, '').trim()
    const fence = message.match(COMMIT_FENCE)
    if (fence) message = fence[1].trim()
    message = unwrapQuotedMessage(message)
    if (message === before) break
  }
  return message
}

function abandon(action: () => void | Promise<unknown>): void {
  try { Promise.resolve(action()).catch(() => {}) } catch {}
}

async function waitForCleanup(action: () => void | Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      Promise.resolve().then(action),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 2500) })
    ])
  } catch {} finally {
    if (timer) clearTimeout(timer)
  }
}

async function runReadOnlyBackend(deps: GitAiDeps, agent: GitAiAgent, prompt: string, signal?: AbortSignal): Promise<string> {
  const entry = (deps.readOnlyBackends ?? createGitAiReadOnlyBackends()).get(agent.backend)
  if (!entry || entry.guaranteesReadOnly !== true) {
    throw new GitAiError('unsupported', `平台 ${agent.backend} 未提供可强制只读的后端；请绑定 API 预设`)
  }
  if (signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
  const timeoutMs = Number.isFinite(deps.cliTimeoutMs) ? Math.max(1, Math.min(CLI_TIMEOUT_MS, deps.cliTimeoutMs!)) : CLI_TIMEOUT_MS
  let session: BackendSession | undefined
  let stopLaunch: (() => void | Promise<unknown>) | undefined
  let stopped = false
  let completeTurn: (result: BackendTurnResult) => void = () => {}
  const firstTurn = new Promise<BackendTurnResult>((resolve) => { completeTurn = resolve })
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GitAiError('timeout', 'Git 助手只读推理超时')), timeoutMs)
    if (signal) {
      onAbort = () => reject(new GitAiError('cancelled', '操作已取消'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  const run = Promise.resolve().then(async () => {
    if (stopped || signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
    const started = await entry.backend.start({
      prompt,
      workdir: os.tmpdir(),
      mode: 'plan',
      thinking: 'off',
      ...(agent.model?.trim() ? { model: agent.model.trim() } : {}),
      events: {
        onEvent: () => {},
        onPermission: async () => ({ decision: 'deny' }),
        onTurnEnd: completeTurn,
        onLaunch: (handle) => {
          stopLaunch = handle.stop
          if (stopped) abandon(handle.stop)
        }
      }
    })
    session = started
    if (stopped) {
      abandon(() => started.stop())
      abandon(() => started.close())
      throw new GitAiError('cancelled', '操作已取消')
    }
    return firstTurn
  })
  try {
    const result = await Promise.race([run, guard])
    if (!result.ok) throw new GitAiError('ai-failed', `Git 助手推理失败：${result.error || '后端回合失败'}`)
    return result.response
  } catch (error) {
    stopped = true
    if (stopLaunch && !session) await waitForCleanup(stopLaunch)
    else if (stopLaunch) abandon(stopLaunch)
    if (session) abandon(() => session!.stop())
    throw error
  } finally {
    if (timer) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    if (session) await waitForCleanup(() => session!.close())
  }
}

export async function generateCommitMessage(deps: GitAiDeps, input: GitAiCommitMsgInput, signal?: AbortSignal): Promise<GitUiResult<GitAiCommitMsgData>> {
  const startedAt = Date.now()
  try {
    if (signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
    const agent = input.agentId
      ? deps.agents.find((candidate) => candidate.id === input.agentId)
      : deps.agents.find((candidate) => candidate.id === GIT_AGENT_ID) ?? { id: GIT_AGENT_ID, name: 'Git 助手', backend: 'zcode' }
    if (!agent) throw new GitAiError('not-found', '指定的 Git 助手不存在')
    const staged = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--cached', '--stat'], DIFF_BUDGET, signal)
    const usedFallbackUnstaged = !staged.stdout.trim() && !staged.truncated
    const stat = usedFallbackUnstaged
      ? await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--stat'], DIFF_BUDGET, signal)
      : staged
    if (!stat.stdout.trim() && !stat.truncated) throw new GitAiError('bad-request', '没有可用于生成提交信息的已暂存或未暂存改动')
    const quotedStat = limitBytes(quoteGitPromptData(stat.stdout), DIFF_BUDGET)
    const remaining = DIFF_BUDGET - Buffer.byteLength(quotedStat.text, 'utf8')
    const diff = remaining > 0
      ? await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, ...(usedFallbackUnstaged ? [] : ['--cached']), '--', ...DIFF_PATHS], DIFF_BUDGET, signal)
      : { stdout: '', truncated: true }
    const quotedDiff = diff.stdout ? limitBytes(quoteGitPromptData(diff.stdout), remaining) : { text: '', truncated: false }
    const history = await recentHistory(deps, input.dir, signal)
    const messages = buildGitCommitMessages({
      quotedStat: quotedStat.text,
      quotedDiff: quotedDiff.text,
      quotedHistory: quoted(history),
      ...(input.hint?.trim() ? { quotedHint: quoted(input.hint.trim(), 2048) } : {}),
      usedFallbackUnstaged,
      truncated: stat.truncated || quotedStat.truncated || diff.truncated || quotedDiff.truncated
    })
    const presetId = agent.presetId?.trim()
    const preset = presetId ? deps.presets.find((candidate) => candidate.id === presetId) : undefined
    if (presetId && !preset) throw new GitAiError('not-found', 'Git 助手绑定的 API 预设不存在')
    const via = preset ? 'preset-http' : 'backend-cli'
    const raw = preset
      ? await chatCompletion(preset, messages, { model: agent.model?.trim() || undefined, maxTokens: 500, timeoutMs: 12_000, signal })
      : await runReadOnlyBackend(deps, agent, messages.map((message) => message.content).join('\n\n'), signal)
    if (signal?.aborted) throw new GitAiError('cancelled', '操作已取消')
    const message = normalizedMessage(raw)
    if (!message) throw new GitAiError('ai-failed', 'Git 助手未返回提交信息')
    return { ok: true, data: { message, via, durationMs: Math.max(0, Date.now() - startedAt), usedFallbackUnstaged, agentName: agent.name } }
  } catch (error) {
    if (signal?.aborted) return failure(new GitAiError('cancelled', '操作已取消'))
    return failure(error)
  }
}

function checkedFiles(files: string[] | undefined): string[] {
  if (files === undefined) return []
  if (!Array.isArray(files)) throw new GitAiError('bad-request', '文件清单无效')
  const checked = files.map((file) => {
    if (typeof file !== 'string' || !file || /[\0\r\n]/.test(file) || path.posix.isAbsolute(file) || path.win32.isAbsolute(file) || file.split(/[\\/]/).includes('..')) {
      throw new GitAiError('bad-request', '文件清单包含无效路径')
    }
    return file.replace(/\\/g, '/')
  })
  if (Buffer.byteLength(checked.join('\n'), 'utf8') > LIST_BUDGET) throw new GitAiError('bad-request', '文件清单过长')
  return checked
}

async function detectConflictKind(deps: GitAiDeps, dir: string): Promise<GitConflictKind | undefined> {
  const candidates: Array<[string, GitConflictKind]> = [
    ['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']
  ]
  for (const [name, kind] of candidates) {
    const result = await readGit(deps, dir, ['rev-parse', '--git-path', name], 8192)
    if (result.truncated) throw new GitAiError('git-failed', 'Git 冲突状态路径过长')
    if (fs.existsSync(path.resolve(dir, result.stdout.trim()))) return kind
  }
  return undefined
}

async function saveReadonlyContext(root: string, prompt: string): Promise<string> {
  await fs.promises.mkdir(root, { recursive: true, mode: 0o700 })
  if ((await fs.promises.lstat(root)).isSymbolicLink()) throw new GitAiError('dir-not-allowed', '无效的快照目录')
  const dir = path.join(root, randomUUID())
  await fs.promises.mkdir(dir, { mode: 0o700 })
  await fs.promises.writeFile(path.join(dir, 'CONTEXT.md'), prompt, { flag: 'wx', mode: 0o400 })
  const entries = await fs.promises.readdir(root, { withFileTypes: true })
  const sessions = await Promise.all(entries.filter(entry => entry.isDirectory() &&
    /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(entry.name) && entry.name !== path.basename(dir)
  ).map(async entry => {
    const folder = path.join(root, entry.name)
    const stat = await fs.promises.lstat(folder).catch(() => undefined)
    return { folder, created: stat?.birthtimeMs ?? 0 }
  }))
  for (const old of sessions.sort((first, second) => second.created - first.created).slice(19)) {
    await fs.promises.rm(old.folder, { recursive: true, force: true }).catch(() => {})
  }
  return dir
}

export async function dispatchGitAgent(
  deps: GitAiDeps,
  input: GitDispatchAgentInput,
  readonlyRoot?: string,
  shouldIsolate?: () => Promise<boolean>,
  workspaceConflict = false
): Promise<GitUiResult<GitDispatchAgentData>> {
  let createdId = ''
  try {
    if (!['resolve-conflict', 'review-changes', 'explain-commit', 'split-commits', 'summarize-compare', 'integrate-delivery'].includes(input.action)) {
      throw new GitAiError('bad-request', '不支持的 Git 任务类型')
    }
    if (input.conflictKind !== undefined && !['merge', 'rebase', 'cherry-pick', 'revert'].includes(input.conflictKind)) {
      throw new GitAiError('bad-request', '不支持的冲突类型')
    }
    const agentId = input.agentId || deps.defaultTaskAgentId
    const agent = agentId ? deps.agents.find((candidate) => candidate.id === agentId) : deps.agents.find((candidate) => !isSystemAgent(candidate))
    if (!agent || isSystemAgent(agent)) throw new GitAiError('bad-request', '请选择非系统成员执行 Git 任务')
    const files = checkedFiles(input.files)
    const context: Parameters<typeof buildGitTaskPrompt>[0] = {
      action: input.action,
      ...(input.note?.trim() ? { quotedNote: quoted(input.note.trim(), 4096) } : {}),
      ...(input.sourceBranch?.trim() ? { quotedSourceBranch: quoted(input.sourceBranch.trim(), 1024) } : {}),
      ...(input.targetBranch?.trim() ? { quotedTargetBranch: quoted(input.targetBranch.trim(), 1024) } : {}),
      ...(input.relatedTaskId?.trim() ? { quotedRelatedTaskId: quoted(input.relatedTaskId.trim(), 1024) } : {})
    }
    const history = await recentHistory(deps, input.dir)
    if (history) context.quotedHistory = quoted(history)
    if (input.action === 'resolve-conflict') {
      const conflict = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--name-only', '--diff-filter=U', '-z'], LIST_BUDGET)
      if (conflict.truncated) throw new GitAiError('git-failed', '冲突文件清单过长，无法完整派发')
      const unmerged = conflict.stdout.split('\0').filter(Boolean)
      // 合入交付会在工作区留下冲突标记而不进入合并状态，此时按文件内容确认
      const marked = !unmerged.length && !workspaceConflict && files.length
        ? (await scanWorktreeMarkers((await readGit(deps, input.dir, ['rev-parse', '--show-toplevel'], 8192)).stdout.trim(), files)).map(item => item.path)
        : []
      if (marked.length) workspaceConflict = true
      const conflictFiles = marked.length ? marked : workspaceConflict ? files : unmerged
      context.workspaceConflict = workspaceConflict
      if (!conflictFiles.length) throw new GitAiError('conflict', '当前没有未解决的冲突文件')
      context.quotedFiles = quoteGitPromptData(conflictFiles.map((file) => JSON.stringify(file)).join('\n'))
      const actualKind = await detectConflictKind(deps, input.dir)
      if (input.conflictKind && actualKind && input.conflictKind !== actualKind) throw new GitAiError('stale-ref', '冲突类型已变化，请刷新后重试')
      context.conflictKind = actualKind ?? input.conflictKind
      const target = await readGit(deps, input.dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 8192, undefined, true)
      const currentBranch = target.ok ? target.stdout.trim() : ''
      if (input.targetBranch?.trim() && currentBranch && input.targetBranch.trim() !== currentBranch) throw new GitAiError('stale-ref', '目标分支已变化，请刷新后重试')
      context.quotedTargetBranch = quoted(currentBranch || (input.targetBranch?.trim() ? `${input.targetBranch.trim()}（当前为分离 HEAD，请核实）` : '分离 HEAD，请核实目标分支'), 1024)
      if (!context.quotedSourceBranch) {
        const refs: Record<GitConflictKind, string> = { merge: 'MERGE_HEAD', rebase: 'REBASE_HEAD', 'cherry-pick': 'CHERRY_PICK_HEAD', revert: 'REVERT_HEAD' }
        const source = context.conflictKind
          ? await readGit(deps, input.dir, ['rev-parse', '--verify', '--quiet', `${refs[context.conflictKind]}^{commit}`], 256, undefined, true)
          : undefined
        context.quotedSourceBranch = quoted(source?.ok && source.stdout.trim() ? `${source.stdout.trim()}（分支名未知，请核实）` : '未知，请核实冲突来源', 1024)
      }
    } else if (input.action === 'integrate-delivery') {
      if (![input.deliveryBaseSha, input.deliverySnapshotSha].every(value => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value ?? ''))) {
        throw new GitAiError('bad-request', '缺少交付基线或快照提交')
      }
      const base = input.deliveryBaseSha!, snapshot = input.deliverySnapshotSha!
      if (!files.length) throw new GitAiError('bad-request', '请选择要合入的文件')
      const stat = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--stat', base, snapshot, '--', ...files.map(file => `:(top,literal)${file}`)], DIFF_BUDGET)
      const status = await readGit(deps, input.dir, ['status', '--short', '--branch', '--untracked-files=all'], LIST_BUDGET)
      context.quotedDelivery = quoteGitPromptData(`基线提交 ${base}\n快照提交 ${snapshot}\n${stat.stdout}`)
      context.quotedFiles = quoteGitPromptData(files.map(file => JSON.stringify(file)).join('\n'))
      context.quotedStatus = quoteGitPromptData(status.stdout)
    } else if (input.action === 'explain-commit') {
      const sha = input.commitSha?.trim() ?? ''
      if (!/^[0-9a-f]{7,64}$/i.test(sha)) throw new GitAiError('bad-request', '请选择有效的提交 SHA')
      const commit = await readGit(deps, input.dir, ['show', ...DIFF_FLAGS, '--format=commit %H%nparents %P%nsubject %s', '--stat', '--patch', sha, '--'], DIFF_BUDGET)
      const summary = limitBytes(quoteGitPromptData(commit.stdout), DIFF_BUDGET)
      context.quotedCommit = summary.text
      context.truncated = commit.truncated || summary.truncated
    } else if (input.action === 'summarize-compare') {
      const baseRef = input.sourceBranch?.trim() ?? ''
      const targetRef = input.targetBranch?.trim() ?? ''
      const validCompareRef = (value: string) => value.length > 0 && value.length <= 1024 && !value.startsWith('-') && !/[\x00-\x20\x7f~^:?*\[\\]/.test(value) && !value.includes('..') && !value.includes('@{')
      if (!validCompareRef(baseRef) || !validCompareRef(targetRef)) throw new GitAiError('bad-request', '请提供有效的对比基准与目标引用')
      const mode = input.compareMode === 'two-dot' ? 'two-dot' : 'three-dot'
      const baseResolved = await readGit(deps, input.dir, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`], 256)
      const targetResolved = await readGit(deps, input.dir, ['rev-parse', '--verify', '--end-of-options', `${targetRef}^{commit}`], 256)
      const baseSha = baseResolved.stdout.trim()
      const targetSha = targetResolved.stdout.trim()
      let leftSha = baseSha
      let modeText = mode === 'three-dot' ? '三点共同祖先对比 (base...target)' : '两点直接快照对比 (base..target)'
      if (mode === 'three-dot') {
        const mb = await readGit(deps, input.dir, ['merge-base', baseSha, targetSha], 256, undefined, true)
        if (mb.ok && /^[0-9a-f]{40,64}$/i.test(mb.stdout.trim())) leftSha = mb.stdout.trim()
        else modeText = '两端直接快照对比（两引用无共同祖先）'
      }
      context.quotedCompareLabel = quoted(`${baseRef} (${baseSha.slice(0, 7)}) → ${targetRef} (${targetSha.slice(0, 7)}) · ${modeText}`, 1024)
      if (files.length) context.quotedFiles = quoteGitPromptData(files.join('\n'))
      const pathspec = files.length ? files.map((file) => `:(top,literal)${file}`) : DIFF_PATHS
      const stat = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--stat', leftSha, targetSha, '--', ...(files.length ? pathspec : [])], DIFF_BUDGET)
      const rangeLog = await readGit(deps, input.dir, ['log', '--oneline', '-20', '--no-color', `${leftSha}..${targetSha}`], HISTORY_BUDGET, undefined, true)
      if (rangeLog.ok && rangeLog.stdout.trim()) context.quotedHistory = quoted(rangeLog.stdout)
      const patch = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, leftSha, targetSha, '--', ...pathspec], DIFF_BUDGET)
      const summary = limitBytes(quoteGitPromptData(`文件统计：\n${stat.stdout}\n差异补丁：\n${patch.stdout}`), DIFF_BUDGET)
      context.quotedDiff = summary.text
      context.truncated = stat.truncated || patch.truncated || summary.truncated
    } else {
      const status = await readGit(deps, input.dir, ['status', '--short', '--branch', '--untracked-files=all'], LIST_BUDGET)
      if (status.truncated) throw new GitAiError('git-failed', '工作区文件清单过长，无法完整派发')
      context.quotedStatus = quoteGitPromptData(status.stdout)
      if (files.length) context.quotedFiles = quoteGitPromptData(files.join('\n'))
      const pathspec = files.length ? files.map((file) => `:(top,literal)${file}`) : DIFF_PATHS
      const staged = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--cached', '--', ...pathspec], DIFF_BUDGET)
      const unstaged = await readGit(deps, input.dir, ['diff', ...DIFF_FLAGS, '--', ...pathspec], DIFF_BUDGET)
      const summary = limitBytes(quoteGitPromptData(`已暂存：\n${staged.stdout}\n未暂存：\n${unstaged.stdout}`), DIFF_BUDGET)
      context.quotedDiff = summary.text
      context.truncated = staged.truncated || unstaged.truncated || summary.truncated
    }
    const { title, prompt } = buildGitTaskPrompt(context)
    const isolate = readonlyRoot ? (shouldIsolate ? await shouldIsolate() : true) : false
    const workdir = isolate && readonlyRoot ? await saveReadonlyContext(readonlyRoot, prompt) : input.dir
    const task = await deps.createTask({ title, prompt, workdir, agentId: agent.id, backend: agent.backend })
    createdId = task.id
    if (!createdId) throw new GitAiError('ai-failed', '创建 Git 任务未返回任务 ID')
    await deps.enqueueTask(task)
    return { ok: true, data: { taskId: task.id, ...(task.issueId ? { issueId: task.issueId } : {}), title: task.title } }
  } catch (error) {
    if (createdId) return failure(new GitAiError('ai-failed', `Git 任务 ${createdId} 已创建但入队失败，请检查任务状态：${error instanceof Error ? error.message : String(error)}`))
    return failure(error)
  }
}
