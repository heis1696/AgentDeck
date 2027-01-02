// WorkBuddy Code（原 CodeBuddy CLI，@tencent-ai/codebuddy-code）适配器（一次性进程模型）
// 无头：codebuddy -p --output-format stream-json --verbose --permission-mode bypassPermissions -y
// 事件：system/init(session_id) → assistant(text|tool_use) → user(tool_result) → result(终态+费用)
// 续聊：--resume <sessionId>；原生分叉：--resume <id> --fork-session（产出新 sessionId）
// 思考：--effort <minimal|low|medium|high|xhigh|max>；关闭思考经 --settings <file> 写 alwaysThinkingEnabled=false
// prompt 走 stdin 传纯文本，绝不放 argv：规避 Windows CreateProcess 32767 字符命令行上限。
// 系统提示走 --append-system-prompt（无 -file 参数，按 20,000 字符安全上限截断）；MCP 端点走临时 --mcp-config JSON。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import type { AgentBackend, BackendExtraMcpServer, BackendMcpEndpoint, BackendSession, BackendSessionEvents, BackendTurnResult, BackendTurnStamp } from './types'
import { bindTurn } from './types'
import { buildClaudeMcpConfig } from './mcp-injection'
import type { ContextUsagePatch, TaskEvent, ThinkingLevel, ToolEditMeta } from '../../shared/types'
import { explicitThinkingLadder, resolveThinkingLevel } from '../../shared/thinking'
import { cliExecutionEnv, isJsonObject, jsonNumber, jsonObject, jsonString, resolveBackendCwd, runCliJsonl, toolEvent, type CliJsonlRunner } from './cli-common'
import { parseEditMeta, stringifyToolArgs } from './edit-meta'
import { inspectCliPath, resolveCli, type ResolvedCli } from './cli-locator'
import { attachRawArgsCompareKey, resolveBrowserResultToolName, resolveEffectiveBrowserToolName } from '../execution/browser-tool-redact'
import { isAgentDeckBrowserToolName } from '../mcp-delegation-server/tool-names'

/** WorkBuddy Code CLI 原生 --effort 支持的 6 档（@tencent-ai/codebuddy-code 2.191.3 实测） */
const WORKBUDDY_EFFORT_VALUES: readonly string[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
/** 默认完整 7 档梯子：off 经 --settings alwaysThinkingEnabled=false 关闭，其余 6 档走 --effort */
const WORKBUDDY_DEFAULT_THINKING_LADDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
/** --append-system-prompt 走 argv：超长会撞 Windows 命令行上限，按 20,000 字符截断并附提示 */
const WORKBUDDY_SYSTEM_PROMPT_MAX_CHARS = 20_000
/** WorkBuddy 原生压缩的硬超时：120s 无结果即干净 kill 进程并按失败回执 */
const WORKBUDDY_COMPACT_TIMEOUT_MS = 120_000

/**
 * 思考档位 → WorkBuddy Code 下发参数：
 * - 关思考 → `{ disableThinking: true }`（经 --settings 写 alwaysThinkingEnabled=false）
 * - 其余 → `{ effort: <minimal|low|medium|high|xhigh|max> }`（--effort）
 * 显式协议/自定义梯子优先；产出档位不在 CLI 词表（如自定义 lite/standard/heavy）时回退默认 7 档梯子重算。
 */
export function workbuddyThinkingConfig(thinking: ThinkingLevel, thinkingProtocol?: string): { effort?: string; disableThinking?: boolean } {
  const explicit = explicitThinkingLadder(thinkingProtocol)
  const ladder = explicit?.length ? explicit : WORKBUDDY_DEFAULT_THINKING_LADDER
  const resolved = resolveThinkingLevel(ladder, thinking, { canDisable: true })
  if (resolved.value === 'off') return { disableThinking: true }
  if (WORKBUDDY_EFFORT_VALUES.includes(resolved.value)) return { effort: resolved.value }
  const fallback = resolveThinkingLevel(WORKBUDDY_DEFAULT_THINKING_LADDER, thinking, { canDisable: true })
  if (fallback.value === 'off') return { disableThinking: true }
  if (WORKBUDDY_EFFORT_VALUES.includes(fallback.value)) return { effort: fallback.value }
  return {}
}

/**
 * 解析 WorkBuddy Code 可执行文件：优先 PATH（codebuddy → workbuddy → cbc），
 * 找不到时兜底检查常见原生安装落点（Windows: ~/.local/bin、%LOCALAPPDATA%\CodeBuddy、~/.codebuddy/bin；
 * POSIX: ~/.local/bin、~/.codebuddy/bin），避免 Electron 先于安装启动、未继承新 PATH 时误报未安装。
 */
export function resolveWorkbuddy(options?: { disableFallback?: boolean }): ResolvedCli | null {
  for (const name of ['codebuddy', 'workbuddy', 'cbc']) {
    const onPath = resolveCli(name)
    if (onPath) return onPath
  }
  if (options?.disableFallback || process.env.AGENTDECK_WORKBUDDY_DISABLE_FALLBACK === '1') return null
  const candidates = process.platform === 'win32'
    ? [
        path.join(os.homedir(), '.local', 'bin', 'codebuddy.exe'),
        path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'CodeBuddy', 'codebuddy.exe'),
        path.join(os.homedir(), '.codebuddy', 'bin', 'codebuddy.exe')
      ]
    : [
        path.join(os.homedir(), '.local', 'bin', 'codebuddy'),
        path.join(os.homedir(), '.codebuddy', 'bin', 'codebuddy')
      ]
  for (const candidate of candidates) {
    const result = inspectCliPath(candidate)
    if ('command' in result) return { command: result.command, prefixArgs: result.prefixArgs, origin: candidate }
  }
  return null
}

/** 解析 `codebuddy --help` 中的 "Currently supported: (a, b, c)" 模型清单为去重保序列表 */
export function parseWorkbuddyHelpModels(helpText: string): string[] {
  const text = typeof helpText === 'string' ? helpText : ''
  const matched = /Currently supported:\s*\(([^)]+)\)/i.exec(text)
  if (!matched) return []
  const seen = new Set<string>()
  const models: string[] = []
  for (const raw of matched[1].split(',')) {
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    models.push(id)
  }
  return models
}

/** 读取 models.json / product.json 里的 `models[].id`（缺失/损坏静默返回空表） */
function readWorkbuddyModelIds(file: string): string[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isJsonObject(parsed)) return []
    const list = parsed.models
    if (!Array.isArray(list)) return []
    const ids: string[] = []
    for (const item of list) {
      const id = jsonString(jsonObject(item).id).trim()
      if (id) ids.push(id)
    }
    return ids
  } catch {
    return []
  }
}

/** 从 CLI 入口（npm 垫片解析出的脚本路径）向上最多找两层目录定位 product.json */
function findWorkbuddyProductJson(resolved: ResolvedCli): string | null {
  const base = resolved.prefixArgs[0] || resolved.command
  let dir = path.dirname(path.resolve(base))
  for (let depth = 0; depth <= 2; depth++) {
    const candidate = path.join(dir, 'product.json')
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {}
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/** 运行 `<cli> --help` 取 stdout（10s 超时；失败返回空串由调用方静默跳过） */
function captureWorkbuddyHelp(resolved: ResolvedCli): Promise<string> {
  return new Promise((resolve) => {
    execFile(resolved.command, [...resolved.prefixArgs, '--help'], { timeout: 10_000, windowsHide: true, env: cliExecutionEnv(resolved.command) }, (err, stdout) => {
      if (err) return resolve('')
      resolve(typeof stdout === 'string' ? stdout : '')
    })
  })
}

/**
 * 合并发现 WorkBuddy Code 可用模型目录（按顺序合并去重，单项异常静默跳过）：
 * 1) 用户配置 $CODEBUDDY_CONFIG_DIR|~/.codebuddy 下 models.json 的 models[].id；
 * 2) CLI 包根目录 product.json 的内置 models[].id；
 * 3) 尚未拿到内置模型列表时，解析 `--help` 的 "Currently supported: (...)"。
 */
export async function listWorkbuddyModels(): Promise<{ models: string[] }> {
  const seen = new Set<string>()
  const models: string[] = []
  const add = (ids: string[]) => {
    for (const id of ids) {
      const trimmed = id.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      models.push(trimmed)
    }
  }
  try {
    const configDir = process.env.CODEBUDDY_CONFIG_DIR || path.join(os.homedir(), '.codebuddy')
    add(readWorkbuddyModelIds(path.join(configDir, 'models.json')))
  } catch {}
  const resolved = resolveWorkbuddy()
  if (!resolved) return { models }
  let gotBuiltin = false
  try {
    const productJson = findWorkbuddyProductJson(resolved)
    if (productJson) {
      const builtin = readWorkbuddyModelIds(productJson)
      if (builtin.length) {
        gotBuiltin = true
        add(builtin)
      }
    }
  } catch {}
  if (!gotBuiltin) {
    try {
      add(parseWorkbuddyHelpModels(await captureWorkbuddyHelp(resolved)))
    } catch {}
  }
  return { models }
}

/** 宿主系统提示走 argv（--append-system-prompt 无 -file 变体）：按 20,000 字符上限截断并附提示 */
function truncateWorkbuddySystemPrompt(text: string): string {
  if (text.length <= WORKBUDDY_SYSTEM_PROMPT_MAX_CHARS) return text
  const suffix = '\n…（宿主系统提示超过 WorkBuddy 命令行 20,000 字符上限，已截断；完整实时状态请调用 agentdeck_context）'
  const budget = Math.max(0, WORKBUDDY_SYSTEM_PROMPT_MAX_CHARS - suffix.length)
  let end = budget
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, end) + suffix
}

/**
 * Anthropic 协议的 usage 是**独占口径**：`input_tokens` 不含缓存读写，
 * 当步真实上下文占用 = input + cache_read + cache_creation + output。
 * 四项全缺或全 0 时返回 null（没有可上报的上下文占用）。
 */
function anthropicContextUsage(rawUsage: unknown): {
  usedTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
} | null {
  const u = jsonObject(rawUsage)
  if (!Object.keys(u).length) return null
  const input = jsonNumber(u.input_tokens)
  const output = jsonNumber(u.output_tokens)
  const cacheRead = jsonNumber(u.cache_read_input_tokens)
  const cacheWrite = jsonNumber(u.cache_creation_input_tokens)
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return null
  const cacheReadTokens = cacheRead ?? 0
  const cacheWriteTokens = cacheWrite ?? 0
  const totalInput = (input ?? 0) + cacheReadTokens + cacheWriteTokens
  const outputTokens = output ?? 0
  const usedTokens = totalInput + outputTokens
  if (usedTokens <= 0) return null
  return { usedTokens, inputTokens: totalInput, cacheReadTokens, cacheWriteTokens, outputTokens }
}

/** 窗口后缀（如 `[1m]` / `[2m]`）：init 常报带后缀的显式窗口模型名，assistant/modelUsage 可能只报裸基名 */
const MODEL_WINDOW_SUFFIX = /\[\d+[km]\]$/

/**
 * 解析 `result.modelUsage`（`modelId -> { contextWindow, ... }`）：
 * 优先级 1：大小写不敏感精确命中 activeModel；
 * 优先级 2：剥离末尾窗口后缀（`[1m]`/`[2m]`）后大小写不敏感基名命中（`glm-5.4` 与 `glm-5.4[1m]` 双向）；
 * 优先级 3：仅当 activeModel 为空且有效条目唯一时取该条 —— activeModel 已知但不匹配时（即使只剩一条 subagent 模型）
 * 返回 null，绝不把其他模型的窗口错归属给当前模型。
 */
function modelContextWindow(rawModelUsage: unknown, activeModel: string): { maxTokens: number; model?: string } | null {
  const wanted = activeModel.trim().toLowerCase()
  const wantedBase = wanted.replace(MODEL_WINDOW_SUFFIX, '')
  const entries: { maxTokens: number; model: string }[] = []
  let exact: { maxTokens: number; model: string } | undefined
  let baseMatch: { maxTokens: number; model: string } | undefined
  for (const [modelId, rawEntry] of Object.entries(jsonObject(rawModelUsage))) {
    const window = jsonNumber(jsonObject(rawEntry).contextWindow)
    if (window === undefined || !Number.isFinite(window)) continue
    const maxTokens = Math.round(window)
    if (maxTokens <= 0) continue
    entries.push({ maxTokens, model: modelId })
    const id = modelId.trim().toLowerCase()
    if (wanted && id === wanted && !exact) exact = { maxTokens, model: modelId }
    if (wanted && id.replace(MODEL_WINDOW_SUFFIX, '') === wantedBase && !baseMatch) baseMatch = { maxTokens, model: modelId }
  }
  if (exact) return exact
  if (baseMatch) return baseMatch
  return !wanted && entries.length === 1 ? entries[0] : null
}

export function createWorkbuddyBackend(): AgentBackend {
  /** 跑一次（新会话或 resume）；resolve 于回合终态（result 或进程退出） */
  const runOnce = (
    prompt: string,
    workdir: string,
    resumeSessionId: string | undefined,
    events: BackendSessionEvents,
    model?: string,
    thinking?: ThinkingLevel,
    thinkingProtocol?: string,
    /** 本会话当前进程句柄落点：stop/close 只杀自己会话的进程，多任务并发不再串杀/漏杀 */
    onSpawn?: (runner: Pick<CliJsonlRunner, 'kill'>) => void,
    systemPrompt?: string,
    mcpEndpoint?: BackendMcpEndpoint,
    forkSession = false,
    idleTimeoutMs?: number,
    extraMcpServers?: readonly BackendExtraMcpServer[],
    taskId?: string
  ): Promise<{ sessionId: string } & BackendTurnResult> => {
    const emit = (e: Omit<TaskEvent, 'seq' | 'ts'>) => events.onEvent({ ...e, ts: Date.now() })
    const resolved = resolveWorkbuddy()
    if (!resolved) return Promise.reject(new Error('PATH 或默认安装路径上找不到 workbuddy'))
    const trimmedModel = model?.trim() || ''
    const trimmedSysPrompt = systemPrompt?.trim() ? truncateWorkbuddySystemPrompt(systemPrompt.trim()) : ''
    const thinkingCfg = thinking ? workbuddyThinkingConfig(thinking, thinkingProtocol) : undefined
    // MCP 端点与关闭思考设置均经临时文件传入（规避 Windows 命令行上限与引号转义）；
    // 不传 --strict-mcp-config 以完整保留用户自身 MCP 服务器；回合退出后立即清理临时文件。
    const tempFiles: string[] = []
    const cleanupTempFiles = () => {
      for (const file of tempFiles.splice(0)) {
        try { fs.rmSync(file, { force: true }) } catch {}
      }
    }
    let mcpConfigFile: string | undefined
    let settingsFile: string | undefined
    try {
      const mcpConfig = buildClaudeMcpConfig(mcpEndpoint, extraMcpServers)
      if (mcpConfig) {
        mcpConfigFile = path.join(os.tmpdir(), `agentdeck-workbuddy-mcp-${randomBytes(8).toString('hex')}.json`)
        fs.writeFileSync(mcpConfigFile, JSON.stringify(mcpConfig), { encoding: 'utf8', mode: 0o600 })
        tempFiles.push(mcpConfigFile)
      }
      if (thinkingCfg?.disableThinking) {
        settingsFile = path.join(os.tmpdir(), `agentdeck-workbuddy-settings-${randomBytes(8).toString('hex')}.json`)
        fs.writeFileSync(settingsFile, JSON.stringify({ alwaysThinkingEnabled: false }), 'utf8')
        tempFiles.push(settingsFile)
      }
    } catch (err) {
      cleanupTempFiles()
      return Promise.reject(err instanceof Error ? err : new Error(String(err)))
    }
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', 'bypassPermissions',
      '-y',
      '--max-turns', '80',
      ...(trimmedSysPrompt ? ['--append-system-prompt', trimmedSysPrompt] : []),
      ...(mcpConfigFile ? ['--mcp-config', mcpConfigFile] : []),
      ...(settingsFile ? ['--settings', settingsFile] : []),
      ...(thinkingCfg?.effort ? ['--effort', thinkingCfg.effort] : []),
      ...(trimmedModel ? ['--model', trimmedModel] : []),
      ...(resumeSessionId ? ['--resume', resumeSessionId, ...(forkSession ? ['--fork-session'] : [])] : [])
    ]
    /** tool_result 里没有入参：started 时按 tool_use id 存好编辑元数据，result 时补挂上 */
    const pendingEdits = new Map<string, ToolEditMeta>()
    /** tool_result 缺失工具名：started 时按 tool_use id 有界记录，result 时只读查询（重复投递仍命中） */
    const pendingToolNames = new Map<string, string>()
    const rememberToolName = (toolUseId: string, name: string) => {
      if (!toolUseId || !name) return
      if (pendingToolNames.has(toolUseId)) pendingToolNames.delete(toolUseId)
      pendingToolNames.set(toolUseId, name)
      while (pendingToolNames.size > 1_000) {
        const oldest = pendingToolNames.keys().next().value
        if (oldest === undefined) break
        pendingToolNames.delete(oldest)
      }
    }
    /** 主会话（非子代理）各段发言：跨段累加，保住 <delegate> 标记 */
    const delegationSegments: string[] = []
    const pushDelegation = (text: string) => {
      const trimmed = text.trim()
      if (trimmed && trimmed !== (delegationSegments[delegationSegments.length - 1] ?? '').trim()) delegationSegments.push(text)
    }
    let sessionId = forkSession ? '' : (resumeSessionId ?? '')
    /** 当前活跃模型（init / 主会话 assistant / model 入参兜底）：供窗口上限命中与压缩事件标注 */
    let activeModel = trimmedModel
    /** 本回合是否已收到主会话 assistant 的 usage（无则用 result.usage 兜底补发上下文占用） */
    let sawAssistantUsage = false
    /** 最后一次主会话 assistant 解析出的上下文占用（assistant output_tokens 恒 0 的 CLI 由 result.usage 回填真实输出） */
    let lastAssistantContext: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number; usedTokens: number } | undefined
    /** 带 usage 的主会话请求（message.id 去重）：只有恰好一步时 result.usage 才可归属到单步 */
    const stepIds = new Set<string>()
    /** 本回合发生过压缩：result.usage 混入压缩前请求，不得回填占用 */
    let turnCompacted = false
    const turnStartedAt = Date.now()
    let settled = false
    let settle!: (v: { sessionId: string } & BackendTurnResult) => void
    const done = new Promise<{ sessionId: string } & BackendTurnResult>((r) => (settle = r))
    const finish = (ok: boolean, response: string, error?: string) => {
      if (settled) return
      settled = true
      const delegationText = delegationSegments.map((s) => s.trim()).filter(Boolean).join('\n')
      const durationMs = Math.max(0, Date.now() - turnStartedAt)
      if (forkSession && ok && (!sessionId || sessionId === resumeSessionId)) {
        sessionId = ''
        const forkErr = 'workbuddy --fork-session 未返回新会话 ID'
        events.onTurnEnd({ response, ok: false, error: forkErr, durationMs, ...(delegationText ? { delegationText } : {}) })
        settle({ sessionId: '', response, ok: false, error: forkErr, durationMs, ...(delegationText ? { delegationText } : {}) })
        return
      }
      events.onTurnEnd({ response, ok, error, durationMs, ...(delegationText ? { delegationText } : {}) })
      settle({ sessionId, response, ok, error, durationMs, ...(delegationText ? { delegationText } : {}) })
    }

    const runner = runCliJsonl({
      idleTimeoutMs,
      onStderr: () => events.onHeartbeat?.(),
      command: resolved.command,
      prefixArgs: resolved.prefixArgs,
      args,
      cwd: workdir,
      stdin: prompt,
      taskId,
      onLine: (obj) => {
        if (!isJsonObject(obj)) return
        const j = obj
        events.onHeartbeat?.() // 进程有任何协议行输出即进展：看门狗续命
        // 子代理自身的 system 帧（init / 压缩）不代表主会话
        if (j.type === 'system' && j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
        if (j.type === 'system' && j.subtype === 'init') {
          const initSid = jsonString(j.session_id)
          if (initSid) sessionId = initSid
          if (sessionId) events.onSessionId?.(sessionId)
          const initModel = jsonString(j.model).trim()
          if (initModel) activeModel = initModel
          emit({ kind: 'status', text: `workbuddy ${jsonString(j.model)}` })
        } else if (j.type === 'system' && j.subtype === 'keepalive') {
          // 仅续命（上面已调用 onHeartbeat），不刷时间线
        } else if (j.type === 'system' && j.subtype === 'status') {
          if (jsonString(j.status).trim().toLowerCase() === 'compacting') {
            emit({ kind: 'status', text: '✦ WorkBuddy 正在压缩会话上下文…' })
          }
          if (jsonString(j.compact_result).trim().toLowerCase() === 'failed') {
            const err = jsonString(j.compact_error).trim()
            emit({
              kind: 'status',
              text: err ? `✦ WorkBuddy 上下文压缩失败：${err}` : '✦ WorkBuddy 上下文压缩失败'
            })
          }
        } else if (j.type === 'system' && j.subtype === 'compact_boundary') {
          const meta = jsonObject(j.compact_metadata)
          const trigger = jsonString(meta.trigger).trim().toLowerCase()
          emit({
            kind: 'status',
            text: trigger === 'manual' ? '✦ WorkBuddy 已手动压缩会话上下文' : '✦ WorkBuddy 已自动压缩会话上下文'
          })
          // 压缩前的 assistant 快照作废；新占用等下一条主会话请求采样
          lastAssistantContext = undefined
          stepIds.clear()
          turnCompacted = true
          events.onContextUsage?.({ compactEvent: true, ...(activeModel ? { model: activeModel } : {}) })
        } else if (j.type === 'assistant') {
          // 子代理内部发言（parent_tool_use_id 指向主会话工具调用）不进主时间线/委派文本，
          // 其 usage 也属于子代理自身的请求，不能计入当前主会话上下文占用
          if (j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
          const message = jsonObject(j.message)
          const msgModel = jsonString(message.model).trim()
          if (msgModel && msgModel !== '<synthetic>' && !(MODEL_WINDOW_SUFFIX.test(activeModel) && msgModel.replace(MODEL_WINDOW_SUFFIX, '').toLowerCase() === activeModel.replace(MODEL_WINDOW_SUFFIX, '').toLowerCase())) {
            // init 已报带窗口后缀的模型名（如 glm-5.4[1m]）而 assistant 帧只报裸基名时保留更具体的 activeModel；真正换了基名才更新
            activeModel = msgModel
          }
          const contextUsage = anthropicContextUsage(message.usage)
          if (contextUsage) {
            sawAssistantUsage = true
            lastAssistantContext = contextUsage
            stepIds.add(jsonString(message.id) || `frame-${stepIds.size}`)
            events.onContextUsage?.({ ...contextUsage, ...(activeModel ? { model: activeModel } : {}) })
          }
          if (!Array.isArray(message.content)) return
          for (const value of message.content as unknown[]) {
            const part = jsonObject(value)
            if (part.type === 'text' && part.text) {
              emit({ kind: 'text', text: jsonString(part.text) })
              pushDelegation(jsonString(part.text))
            } else if (part.type === 'tool_use') {
              const name = resolveEffectiveBrowserToolName(jsonString(part.name), part.input)
              // 编辑元数据用**未截断**的原始入参算；args 字段仍只给 200 字预览
              const rawArgs = stringifyToolArgs(part.input)
              const edit = parseEditMeta(name, rawArgs)
              const toolUseId = jsonString(part.id)
              if (edit && toolUseId) pendingEdits.set(toolUseId, edit)
              if (toolUseId && name) rememberToolName(toolUseId, name)
              let toolArgs = ''
              try {
                toolArgs = JSON.stringify(part.input).slice(0, 200)
              } catch {}
              const ev = toolEvent('started', name, { args: toolArgs, toolId: toolUseId }, edit)
              if (isAgentDeckBrowserToolName(name)) attachRawArgsCompareKey(ev, part.input)
              emit(ev)
            }
          }
        } else if (j.type === 'user') {
          if (j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
          const content = jsonObject(j.message).content
          if (!Array.isArray(content)) return
          for (const value of content as unknown[]) {
            const part = jsonObject(value)
            if (part.type === 'tool_result') {
              const fullContent = typeof part.content === 'string'
                ? part.content
                : Array.isArray(part.content)
                  ? part.content.map(jsonObject).filter((c) => c.type === 'text').map((c) => jsonString(c.text)).join('\n')
                  : ''
              const preview = fullContent.slice(0, 300)
              const toolUseId = jsonString(part.tool_use_id)
              const edit = toolUseId ? pendingEdits.get(toolUseId) ?? null : null
              if (toolUseId) pendingEdits.delete(toolUseId)
              const toolName = resolveBrowserResultToolName(
                toolUseId ? pendingToolNames.get(toolUseId) ?? '' : '',
                part.content ?? fullContent
              )
              emit(toolEvent('result', toolName, { ok: !part.is_error, preview, toolId: toolUseId }, edit))
            }
          }
        } else if (j.type === 'result') {
          const resultSid = jsonString(j.session_id)
          if (resultSid && !sessionId) {
            sessionId = resultSid
            events.onSessionId?.(sessionId)
          }
          const response = jsonString(j.result)
          const isError = j.is_error === true
          const costUsd = jsonNumber(j.total_cost_usd)
          const numTurns = jsonNumber(j.num_turns)
          const resultDurationMs = jsonNumber(j.duration_ms)
          const rawUsage = jsonObject(j.usage)
          pushDelegation(response)
          // Claude 2.1.357 同源缺陷：assistant 帧 output_tokens 恒为 0 时，仅在确为单步（num_turns ≤1、
          // 只有一个主会话请求、无压缩）时用 result.usage 回填真实输出；多步的 output 是跨步求和。
          const withinOneTurn = !turnCompacted && (numTurns === undefined || numTurns <= 1)
          if (withinOneTurn && stepIds.size === 1 && lastAssistantContext && lastAssistantContext.outputTokens === 0) {
            const resultOutput = jsonNumber(rawUsage.output_tokens)
            if (resultOutput !== undefined && resultOutput > 0) {
              const thinking = jsonNumber(jsonObject(rawUsage.output_tokens_details).thinking_tokens)
              events.onContextUsage?.({
                inputTokens: lastAssistantContext.inputTokens,
                cacheReadTokens: lastAssistantContext.cacheReadTokens,
                cacheWriteTokens: lastAssistantContext.cacheWriteTokens,
                outputTokens: resultOutput,
                usedTokens: lastAssistantContext.inputTokens + resultOutput,
                ...(thinking !== undefined && thinking > 0 ? { reasoningTokens: thinking } : {}),
                ...(activeModel ? { model: activeModel } : {})
              })
            }
          }
          // 上下文窗口：result.modelUsage 是 provider 直报的真实上限（优先命中活跃模型，含去后缀基名匹配）；
          // 若本回合没收到主会话 assistant usage，用 result.usage 兜底补发一次占用快照
          // ——多步回合的 result.usage 是跨步求和（约 N 倍虚高），仅在单步（或缺失 num_turns）时兜底。
          const providerWindow = modelContextWindow(j.modelUsage, activeModel)
          if (providerWindow) {
            events.onContextUsage?.({
              maxTokens: providerWindow.maxTokens,
              maxTokensSource: 'provider',
              ...(providerWindow.model ? { model: providerWindow.model } : {})
            })
          }
          if (!sawAssistantUsage && withinOneTurn) {
            const fallbackUsage = anthropicContextUsage(rawUsage)
            if (fallbackUsage) {
              events.onContextUsage?.({ ...fallbackUsage, aggregateFallback: true, ...(activeModel ? { model: activeModel } : {}) })
            }
          }
          emit({
            kind: 'usage',
            data: {
              costUsd,
              numTurns,
              durationMs: resultDurationMs,
              ...rawUsage,
              usageSessionId: sessionId,
              modelUsage: j.modelUsage
            }
          })
          emit({ kind: 'final', text: response })
          const error = isError ? (response || 'WorkBuddy 回合失败') : undefined
          finish(!isError, response, error)
        }
      }
    })
    onSpawn?.(runner)
    events.onLaunch?.({ stop: () => runner.kill() })

    void runner.exited.then((exitInfo) => {
      cleanupTempFiles()
      if (!settled) {
        finish(
          exitInfo.code === 0,
          '',
          `workbuddy 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
        )
      }
    })
    return done
  }

  /**
   * 原生压缩（离线/跨连接可用）：起 `codebuddy --resume <sessionId>` 一次性进程，
   * stdin 投 `/compact [instructions]`，实时解析 compact_boundary / assistant usage / result，
   * 把上下文用量经 onContextUsage 回传。120s 硬超时干净 kill 进程。
   */
  const runCompact = async (opts: {
    sessionId: string
    workdir: string
    model?: string
    instructions?: string
    taskId?: string
    onContextUsage?: (usage: ContextUsagePatch) => void
  }): Promise<{ ok: boolean; error?: string; contextUsage?: ContextUsagePatch }> => {
    const resolved = resolveWorkbuddy()
    if (!resolved) return { ok: false, error: 'PATH 或默认安装路径上找不到 workbuddy' }
    const sessionId = opts.sessionId?.trim()
    if (!sessionId) return { ok: false, error: '缺少可恢复的会话 ID' }
    const compactModel = opts.model?.trim() || ''
    let activeModel = compactModel
    let sawAssistantUsage = false
    let sawResult = false
    let compacted = false
    let compactFailed = false
    let turnError: string | undefined
    let latestUsage: ContextUsagePatch | undefined
    const report = (patch: ContextUsagePatch) => {
      latestUsage = { ...(latestUsage ?? {}), ...patch }
      opts.onContextUsage?.(patch)
    }
    const runner = runCliJsonl({
      idleTimeoutMs: WORKBUDDY_COMPACT_TIMEOUT_MS,
      command: resolved.command,
      prefixArgs: resolved.prefixArgs,
      args: [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--permission-mode', 'bypassPermissions',
        '-y',
        '--resume', sessionId,
        ...(compactModel ? ['--model', compactModel] : [])
      ],
      cwd: resolveBackendCwd(opts.workdir),
      stdin: opts.instructions?.trim() ? `/compact ${opts.instructions.trim()}` : '/compact',
      taskId: opts.taskId,
      onLine: (obj) => {
        if (!isJsonObject(obj)) return
        const j = obj
        // 子代理自身的 system 帧不代表主会话
        if (j.type === 'system' && j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
        if (j.type === 'system' && j.subtype === 'init') {
          const initModel = jsonString(j.model).trim()
          if (initModel) activeModel = initModel
          return
        }
        if (j.type === 'system' && j.subtype === 'compact_boundary') {
          compacted = true
          // 压缩前采到的占用作废，不能随回执带回
          if (latestUsage) {
            const { usedTokens, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens, aggregateFallback, ...kept } = latestUsage
            latestUsage = kept
          }
          report({ compactEvent: true, ...(activeModel ? { model: activeModel } : {}) })
          return
        }
        if (j.type === 'system' && j.subtype === 'status') {
          if (jsonString(j.compact_result).trim().toLowerCase() === 'failed') {
            compactFailed = true
            const err = jsonString(j.compact_error).trim()
            if (err) turnError = err
          }
          return
        }
        if (j.type === 'assistant') {
          if (j.parent_tool_use_id != null && j.parent_tool_use_id !== '') return
          const message = jsonObject(j.message)
          const msgModel = jsonString(message.model).trim()
          if (msgModel && msgModel !== '<synthetic>' && !(MODEL_WINDOW_SUFFIX.test(activeModel) && msgModel.replace(MODEL_WINDOW_SUFFIX, '').toLowerCase() === activeModel.replace(MODEL_WINDOW_SUFFIX, '').toLowerCase())) {
            activeModel = msgModel
          }
          const usage = anthropicContextUsage(message.usage)
          if (usage) {
            sawAssistantUsage = true
            report({ ...usage, ...(activeModel ? { model: activeModel } : {}) })
          }
          return
        }
        if (j.type === 'result') {
          sawResult = true
          const window = modelContextWindow(j.modelUsage, activeModel)
          if (window) {
            if (!activeModel && window.model) activeModel = window.model
            report({ maxTokens: window.maxTokens, maxTokensSource: 'provider', ...(window.model ? { model: window.model } : {}) })
          }
          // 多步回合的 result.usage 是跨步求和会虚高 N 倍：仅单步（或缺失 num_turns）时兜底，并标记 aggregateFallback；
          // 压缩过的 result.usage 描述的是压缩请求本身，不能当压缩后占用
          const compactNumTurns = jsonNumber(j.num_turns)
          if (!compacted && !sawAssistantUsage && (compactNumTurns === undefined || compactNumTurns <= 1)) {
            const fallback = anthropicContextUsage(j.usage)
            if (fallback) report({ ...fallback, aggregateFallback: true, ...(activeModel ? { model: activeModel } : {}) })
          }
          if (j.is_error === true && !turnError) turnError = jsonString(j.result).trim() || 'workbuddy /compact 失败'
        }
      }
    })
    let timedOut = false
    const hardTimer = setTimeout(() => {
      timedOut = true
      void runner.kill().catch(() => {})
    }, WORKBUDDY_COMPACT_TIMEOUT_MS)
    try {
      const exitInfo = await runner.exited
      if (timedOut || exitInfo.timedOut) return { ok: false, error: '上下文压缩超时（120s 未完成）' }
      const effectiveError = turnError || (compactFailed ? 'workbuddy 压缩失败' : undefined)
      if (exitInfo.code !== 0) {
        return {
          ok: false,
          error: effectiveError || `workbuddy 退出 code=${exitInfo.code}${exitInfo.stderrTail ? ': ' + exitInfo.stderrTail.slice(0, 200) : ''}`
        }
      }
      if (effectiveError) return { ok: false, error: effectiveError }
      if (!compacted) {
        return {
          ok: false,
          error: sawResult || latestUsage
            ? 'workbuddy 未返回压缩边界（compact_boundary），压缩可能未执行'
            : 'workbuddy 未返回压缩结果'
        }
      }
      return { ok: true, ...(latestUsage ? { contextUsage: latestUsage } : {}) }
    } finally {
      clearTimeout(hardTimer)
      void runner.kill().catch(() => {})
    }
  }

  return {
    id: 'workbuddy',
    label: 'WorkBuddy',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    supportsSessionMcp: true,
    // resumeSessionId 走 `codebuddy --resume <id>`：每回合独立进程按 provider 落盘的会话恢复
    supportsResume: true,
    // CodeBuddy 按 cwd 编码会话目录：恢复既有会话必须复用原工作目录
    resumeRequiresSameCwd: true,
    // forkFromSessionId 走 `--resume <id> --fork-session`：克隆会话并产出新 sessionId
    supportsFork: true,
    // 原生压缩：`--resume <id>` + stdin `/compact`
    supportsCompact: true,
    async compactSession({ sessionId, workdir, model, instructions, onContextUsage }) {
      return runCompact({ sessionId, workdir, model, instructions, onContextUsage })
    },
    async probe() {
      const resolved = resolveWorkbuddy()
      if (!resolved) return { ok: false, detail: 'PATH 或默认安装路径上找不到 workbuddy' }
      return new Promise((resolve) => {
        execFile(resolved.command, [...resolved.prefixArgs, '--version'], { timeout: 15_000, windowsHide: true, env: cliExecutionEnv(resolved.command) }, (err, stdout) => {
          if (err) return resolve({ ok: false, detail: String(err.message).slice(0, 120) })
          const ver = stdout.trim().split('\n')[0]?.slice(0, 60) ?? ''
          resolve({ ok: true, detail: ver ? `workbuddy ${ver}` : 'workbuddy' })
        })
      })
    },
    async start({ prompt, workdir, events: rawEvents, resumeSessionId, forkFromSessionId, model, thinking, thinkingProtocol, systemPrompt, mcpEndpoint, extraMcpServers, taskId, turn, idleTimeoutMs }) {
      const dir = resolveBackendCwd(workdir)
      let own: Pick<CliJsonlRunner, 'kill'> | null = null
      // 每个回合都是独立进程：把它自己的回合身份绑到该进程的所有回调上，
      // 被杀掉的旧进程再吐终态也只会带着旧身份，被运行器丢弃。
      const runTurn = (
        turnPrompt: string,
        resumeId?: string,
        turnStamp?: BackendTurnStamp,
        turnThinking?: ThinkingLevel,
        turnProtocol?: string,
        forkSession = false,
        turnIdleTimeoutMs = idleTimeoutMs
      ) => runOnce(
        turnPrompt,
        dir,
        resumeId,
        bindTurn(rawEvents, turnStamp),
        model,
        turnThinking ?? thinking,
        turnProtocol ?? thinkingProtocol,
        (runner) => { own = runner },
        systemPrompt,
        mcpEndpoint,
        forkSession,
        turnIdleTimeoutMs,
        extraMcpServers,
        taskId
      )
      const isForkStart = !resumeSessionId && !!forkFromSessionId
      const r = await runTurn(prompt, isForkStart ? forkFromSessionId : resumeSessionId, turn, undefined, undefined, isForkStart)
      if (!r.ok && r.error) throw new Error(r.error)
      const sid = r.sessionId
      const session: BackendSession = {
        sessionId: sid,
        turnScoped: true,
        // 存活会话原生压缩：复用同一 resume 通路跑 `/compact`
        compact: (instructions) => runCompact({
          sessionId: sid,
          workdir: dir,
          model,
          instructions,
          taskId,
          ...(rawEvents.onContextUsage ? { onContextUsage: rawEvents.onContextUsage } : {})
        }),
        async send(content, turnStamp, opts) {
          const res = await runTurn(content, sid, turnStamp, opts?.thinking, opts?.thinkingProtocol, false, opts?.idleTimeoutMs)
          if (!res.ok) throw new Error(res.error || '回合失败')
        },
        async stop() {
          await Promise.resolve(own?.kill())
        },
        async close() {
          const result = await own?.kill()
          if (result && !result.ok) throw new Error(result.error || 'WorkBuddy process cleanup failed')
        }
      }
      return session
    }
  }
}
