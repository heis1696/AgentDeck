// 浏览器 MCP 工具事件脱敏（P0 隐私红线）：
// 在任意 CLI 后端的工具事件进入持久化事件日志、恢复副本、运行态投影和界面推送前，
// 统一剥离网址、网页标题、DOM 正文、输入文本（含密码）、脚本与截图路径，只保留白名单安全元数据。
import { createHmac, randomBytes } from 'node:crypto'
import { BROWSER_AGENT_ALL_ACTION_SET } from '../../shared/browser/agent'
import { AGENTDECK_MCP_TOOLS, isAgentDeckBrowserToolName, isAgentDeckMcpToolName } from '../mcp-delegation-server/tool-names'
import type { RunnerEvent } from './turn-events'

const MAX_TURN_TRACKED_IDS = 2_000
const MAX_TASK_TRACKED_IDS = 500
const MAX_TRACKED_TASKS = 200

/** 进程级随机临时密钥（32 字节）：仅用于纯内存 HMAC 对比键，绝不写入事件对象或落盘 */
const REDACT_COMPARE_HMAC_KEY = randomBytes(32)
/** 纯内存映射：脱敏后的事件对象引用 -> 原始入参的 16 位 hex HMAC 指纹（零持久化泄漏） */
const redactedCompareKeys = new WeakMap<object, string>()
/** 跨回合按任务记忆已识别的浏览器 toolId（LRU 淘汰，防止新回合迟到或重放无名结果漏脱敏） */
const taskTrackedIds = new Map<string, Set<string>>()

const TERMINAL_PHASES = new Set(['result', 'completed', 'failed', 'error', 'cancelled', 'canceled'])
const START_PHASES = new Set(['started', 'running', 'pending'])

const GENERIC_TOOL_NAMES = new Set([
  '',
  'tool',
  'dsh 工具调用',
  'unknown',
  'unknown_tool',
  'tool_call',
  'tool_use',
  'tool_result',
  'mcp_tool',
  'function',
  'function_call'
])

/** 明确属于普通文件读写/命令执行/检索/非浏览器内部 MCP 的工具名：绝不触发保守启发式，避免误伤 */
const KNOWN_NON_BROWSER_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'multiedit',
  'bash',
  'grep',
  'glob',
  'ls',
  'agent',
  'task',
  'taskoutput',
  'taskstop',
  'webfetch',
  'websearch',
  'notebookedit',
  'notebookread',
  'shell',
  'exec_command',
  'run_command',
  'send_command',
  'write_stdin',
  'command_execution',
  'file_change',
  'read_file',
  'write_file',
  'edit_file',
  'apply_patch',
  'list_dir',
  'grep_search',
  'find_by_name',
  'view_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'invoke_subagent',
  'schedule',
  'run_workflow',
  'todowrite',
  'todoread'
])

const BROWSER_EXCLUSIVE_ACTIONS = new Set(['select_option', 'snapshot'])
const BROWSER_SPECIFIC_ARG_KEYS = [
  'tabId',
  'fullPage',
  'waitFor',
  'waitUntil',
  'interactiveOnly',
  'clearConsole',
  'includeImage',
  'maxElements',
  'doubleClick',
  'deltaX',
  'deltaY',
  'expression',
  'selector',
  'ref'
] as const

const BROWSER_ALL_ARG_KEYS = new Set<string>([
  'action',
  ...BROWSER_SPECIFIC_ARG_KEYS,
  'url',
  'command',
  'text',
  'timeoutMs',
  'ms',
  'x',
  'y',
  'button',
  'clear',
  'submit',
  'key',
  'modifiers',
  'value',
  'label',
  'index',
  'direction',
  'format',
  'quality',
  'offset',
  'limit',
  'level'
])

const ACTION_FIELD_RE = /"action"\s*:\s*"([a-z_]{2,32})"/
const BROWSER_SPECIFIC_ARG_KEY_RE = new RegExp(`"(?:${BROWSER_SPECIFIC_ARG_KEYS.join('|')})"\\s*:`)
const NON_BROWSER_FILE_ARG_KEY_RE = /"(?:file_path|old_string|new_string)"\s*:/
const UNTRUSTED_WEB_CONTENT_RE = /(?:\\+)?"untrustedWebContent"(?:\\+)?\s*:\s*true\b/
const BROWSER_TOOL_TOKEN_RE = /(?:^|[\s{["':,])(?:mcp__agentdeck__|mcp_agentdeck_|agentdeck__|agentdeck:|agentdeck\/)?agentdeck_browser(?:$|[\s}"':,])/
const REDACTED_MARKER_STRINGS = [
  '内置浏览器操作（参数已隐藏）',
  '浏览器操作已完成（内容已隐藏）',
  '浏览器操作失败（内容已隐藏）'
] as const

function rememberBounded<T>(set: Set<T>, value: T, maxSize: number): void {
  if (set.has(value)) {
    set.delete(value)
    set.add(value)
    return
  }
  set.add(value)
  while (set.size > maxSize) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

function getOrCreateTaskTrackedSet(taskId: string): Set<string> {
  const existing = taskTrackedIds.get(taskId)
  if (existing) {
    taskTrackedIds.delete(taskId)
    taskTrackedIds.set(taskId, existing)
    return existing
  }
  const created = new Set<string>()
  taskTrackedIds.set(taskId, created)
  while (taskTrackedIds.size > MAX_TRACKED_TASKS) {
    const oldestTaskId = taskTrackedIds.keys().next().value
    if (oldestTaskId === undefined) break
    taskTrackedIds.delete(oldestTaskId)
  }
  return created
}

function canonicalizeForHmac(value: unknown, isTopLevel = true): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') {
    if (isTopLevel) {
      const trimmed = value.trim()
      if (!trimmed) return ''
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (parsed && typeof parsed === 'object') return canonicalizeForHmac(parsed, false)
        } catch {
          // 非完整 JSON：原样保留字符串内容，不裁空格
        }
      }
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeForHmac(item, false)).join(',')}]`
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeForHmac(record[key], false)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? String(value)
}

function selectRawArgsForCompare(data: Record<string, unknown> | undefined): unknown {
  if (!data) return undefined
  const input = data.input
  const hasInput = input !== undefined
    && input !== null
    && !(typeof input === 'string' && !input.trim())
    && !(typeof input === 'object' && !Array.isArray(input) && Object.keys(input as Record<string, unknown>).length === 0)
  if (hasInput) return input
  if (data.args !== undefined && data.args !== null && !(typeof data.args === 'string' && !data.args.trim())) {
    return data.args
  }
  return data.arguments ?? data.params
}

function computeRedactedCompareKey(rawArgs: unknown): string | undefined {
  const canonical = canonicalizeForHmac(rawArgs, true)
  if (!canonical) return undefined
  return createHmac('sha256', REDACT_COMPARE_HMAC_KEY).update(canonical).digest('hex').slice(0, 16)
}

/** 在适配器截断入参前预先挂接未截断入参的纯内存 HMAC 对比键（同时挂在事件对象与 data 上，穿透浅拷贝，零落盘） */
export function attachRawArgsCompareKey(event: { data?: unknown }, rawArgs: unknown): void {
  const key = computeRedactedCompareKey(rawArgs)
  if (!key) return
  redactedCompareKeys.set(event, key)
  if (event.data && typeof event.data === 'object') redactedCompareKeys.set(event.data, key)
}

/** 读取脱敏事件对象关联的纯内存入参对比键（供 DoomWindow 区分不同目标的脱敏调用，零落盘） */
export function getRedactedEventCompareKey(event: { data?: unknown }): string | undefined {
  return redactedCompareKeys.get(event)
    ?? (event.data && typeof event.data === 'object' ? redactedCompareKeys.get(event.data) : undefined)
}

/** 浅拷贝脱敏事件对象时透传纯内存对比键（不修改事件字段、不落盘） */
export function copyRedactedEventCompareKey(from: { data?: unknown }, to: { data?: unknown }): void {
  const key = getRedactedEventCompareKey(from)
  if (key === undefined) return
  redactedCompareKeys.set(to, key)
  if (to.data && typeof to.data === 'object') redactedCompareKeys.set(to.data, key)
}

/** 供适配器在截断 tool_result 前判定未关联工具名的完整正文是否属于内置浏览器输出 */
export function looksLikeBrowserOutputText(text: string): boolean {
  return looksLikeBrowserOutput(text, true)
}

/** 供适配器在截断入参前基于完整原始入参识别缺失名/通用名浏览器调用（防止长字段截断 action 或误判为普通工具） */
export function resolveEffectiveBrowserToolName(name: string, rawArgs: unknown): string {
  if (isAgentDeckBrowserToolName(name)) return name
  const normalized = name.trim().toLowerCase()
  if ((!normalized || GENERIC_TOOL_NAMES.has(normalized)) && looksLikeBrowserArgs(rawArgs)) {
    return AGENTDECK_MCP_TOOLS.browser
  }
  return name
}

/** 供适配器在截断结果前基于完整结构化输出识别缺失名/通用名浏览器结果（支持嵌套 MCP 文本块与转义 JSON） */
export function resolveBrowserResultToolName(name: string, rawOutput: unknown): string {
  if (isAgentDeckBrowserToolName(name)) return name
  const normalized = name.trim().toLowerCase()
  if ((!normalized || GENERIC_TOOL_NAMES.has(normalized)) && looksLikeBrowserOutput(rawOutput, true)) {
    return AGENTDECK_MCP_TOOLS.browser
  }
  return name
}

function readToolId(data: Record<string, unknown>): string | undefined {
  const raw = data.toolId ?? data.toolCallId ?? data.callId
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  return undefined
}

function readSafeAction(rawArgs: unknown): string | undefined {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    const action = (rawArgs as Record<string, unknown>).action
    return typeof action === 'string' && BROWSER_AGENT_ALL_ACTION_SET.has(action) ? action : undefined
  }
  if (typeof rawArgs !== 'string') return undefined
  const trimmed = rawArgs.trim()
  if (!trimmed) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const action = (parsed as Record<string, unknown>).action
      if (typeof action === 'string' && BROWSER_AGENT_ALL_ACTION_SET.has(action)) return action
    }
  } catch {
    // 某些 CLI 在发送前已将 args 截断为不完整 JSON，按严格白名单正则仅提取 action 字段名
    const match = ACTION_FIELD_RE.exec(trimmed)
    if (match && BROWSER_AGENT_ALL_ACTION_SET.has(match[1])) return match[1]
  }
  return undefined
}

function isKnownNonBrowserTool(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  if (!normalized) return false
  if (KNOWN_NON_BROWSER_TOOLS.has(normalized)) return true
  return isAgentDeckMcpToolName(normalized) && !isAgentDeckBrowserToolName(normalized)
}

function classifyHeuristicEligibility(event: RunnerEvent, data: Record<string, unknown>): 'none' | 'generic' | 'display-title' {
  const candidates = [
    event.text,
    typeof data.name === 'string' ? data.name : undefined,
    typeof data.toolName === 'string' ? data.toolName : undefined
  ]
    .map((value) => (typeof value === 'string' ? value.trim().toLowerCase() : ''))
    .filter(Boolean)
  if (candidates.length === 0) return 'generic'
  if (candidates.some((candidate) => GENERIC_TOOL_NAMES.has(candidate))) return 'generic'
  if (candidates.some((candidate) => isKnownNonBrowserTool(candidate))) return 'none'
  return 'display-title'
}

function looksLikeBrowserOutput(value: unknown, allowToolNameMarker: boolean, depth = 0): boolean {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return false
    if (
      UNTRUSTED_WEB_CONTENT_RE.test(trimmed)
      || trimmed.includes('"untrustedWebContent"')
      || trimmed.includes('\\"untrustedWebContent\\"')
    ) return true
    if (trimmed.includes('agentdeck-browser-shots')) return true
    if (REDACTED_MARKER_STRINGS.some((marker) => trimmed === marker || trimmed.includes(marker))) return true
    if (allowToolNameMarker && (trimmed.includes('"agentdeck_browser"') || trimmed.includes('\\"agentdeck_browser\\"') || BROWSER_TOOL_TOKEN_RE.test(trimmed))) {
      return true
    }
    return false
  }
  if (!value || typeof value !== 'object' || depth > 4) return false
  if (Array.isArray(value)) {
    return value.some((item) => {
      if (typeof item === 'string') return looksLikeBrowserOutput(item, allowToolNameMarker, depth + 1)
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>
        if (typeof rec.text === 'string' && looksLikeBrowserOutput(rec.text, allowToolNameMarker, depth + 1)) return true
        return looksLikeBrowserOutput(rec, allowToolNameMarker, depth + 1)
      }
      return false
    })
  }
  const obj = value as Record<string, unknown>
  if (obj.untrustedWebContent === true || 'untrustedWebContent' in obj) return true
  if (typeof obj.path === 'string' && obj.path.includes('agentdeck-browser-shots')) return true
  if (Array.isArray(obj.content) && looksLikeBrowserOutput(obj.content, allowToolNameMarker, depth + 1)) return true
  if (typeof obj.text === 'string' && looksLikeBrowserOutput(obj.text, allowToolNameMarker, depth + 1)) return true
  if (allowToolNameMarker) {
    for (const key of ['toolName', 'name', 'tool']) {
      if (isAgentDeckBrowserToolName(typeof obj[key] === 'string' ? obj[key] as string : undefined)) return true
    }
  }
  return false
}

function looksLikeBrowserArgsObject(obj: Record<string, unknown>): boolean {
  const action = typeof obj.action === 'string' ? obj.action.trim() : ''
  if (!action || !BROWSER_AGENT_ALL_ACTION_SET.has(action)) return false
  if ('file_path' in obj || 'old_string' in obj || 'new_string' in obj) return false
  if (BROWSER_EXCLUSIVE_ACTIONS.has(action)) return true
  for (const key of BROWSER_SPECIFIC_ARG_KEYS) {
    if (Object.hasOwn(obj, key)) return true
  }
  const keys = Object.keys(obj)
  if (keys.length >= 2 && keys.every((key) => BROWSER_ALL_ARG_KEYS.has(key))) return true
  return false
}

function looksLikeBrowserArgs(value: unknown): boolean {
  if (!value) return false
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return false
    if (trimmed === '内置浏览器操作（参数已隐藏）') return true
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return looksLikeBrowserArgsObject(parsed as Record<string, unknown>)
      }
    } catch {
      const match = ACTION_FIELD_RE.exec(trimmed)
      if (!match || !BROWSER_AGENT_ALL_ACTION_SET.has(match[1])) return false
      if (NON_BROWSER_FILE_ARG_KEY_RE.test(trimmed)) return false
      if (BROWSER_EXCLUSIVE_ACTIONS.has(match[1])) return true
      if ((match[1] === 'open' || match[1] === 'navigate') && /"(?:url|command)"\s*:/.test(trimmed)) return true
      if (match[1] === 'wait' && /"(?:text|ms|timeoutMs)"\s*:/.test(trimmed)) return true
      if (match[1] === 'fill' && /"(?:text|value|clear|submit)"\s*:/.test(trimmed)) return true
      return BROWSER_SPECIFIC_ARG_KEY_RE.test(trimmed)
    }
    return false
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    return looksLikeBrowserArgsObject(value as Record<string, unknown>)
  }
  return false
}

function matchesBrowserToolHeuristic(event: RunnerEvent, data: Record<string, unknown>): boolean {
  const eligibility = classifyHeuristicEligibility(event, data)
  if (eligibility === 'none') return false
  const allowToolNameMarker = eligibility === 'generic'
  for (const field of [data.preview, data.output, data.result]) {
    if (looksLikeBrowserOutput(field, allowToolNameMarker)) return true
  }
  for (const field of [data.args, data.input, data.arguments, data.params]) {
    if (looksLikeBrowserArgs(field)) return true
  }
  return false
}

export interface BrowserToolEventSanitizer {
  sanitize(event: RunnerEvent): RunnerEvent
}

/** 每回合一个独立实例：按 toolId 永久有界追踪（并结合跨回合任务级记忆与保守特征兜底），防止无名/重复/迟到结果漏脱敏 */
export function createBrowserToolEventSanitizer(taskId?: string): BrowserToolEventSanitizer {
  const normalizedTaskId = typeof taskId === 'string' && taskId.trim() ? taskId.trim() : undefined
  const trackedIds = new Set<string>()
  const nonBrowserIds = new Set<string>()

  const isTracked = (toolId: string): boolean => {
    if (trackedIds.has(toolId)) return true
    if (!normalizedTaskId) return false
    const taskSet = taskTrackedIds.get(normalizedTaskId)
    if (!taskSet) return false
    taskTrackedIds.delete(normalizedTaskId)
    taskTrackedIds.set(normalizedTaskId, taskSet)
    return taskSet.has(toolId)
  }

  const remember = (toolId: string): void => {
    nonBrowserIds.delete(toolId)
    rememberBounded(trackedIds, toolId, MAX_TURN_TRACKED_IDS)
    if (!normalizedTaskId) return
    const taskSet = getOrCreateTaskTrackedSet(normalizedTaskId)
    rememberBounded(taskSet, toolId, MAX_TASK_TRACKED_IDS)
  }

  return {
    sanitize(event: RunnerEvent): RunnerEvent {
      const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data)
        ? event.data as Record<string, unknown>
        : undefined
      const toolId = data ? readToolId(data) : undefined
      const rawPhase = typeof data?.phase === 'string'
        ? data.phase
        : (typeof data?.status === 'string' ? data.status : undefined)
      const phase = rawPhase?.trim().toLowerCase()
      const named = event.kind === 'tool' && (
        isAgentDeckBrowserToolName(event.text)
        || isAgentDeckBrowserToolName(typeof data?.name === 'string' ? data.name : undefined)
        || isAgentDeckBrowserToolName(typeof data?.toolName === 'string' ? data.toolName : undefined)
      )
      const tracked = Boolean(toolId && isTracked(toolId))
      const heuristic = !named && !tracked && event.kind === 'tool' && data !== undefined
        ? matchesBrowserToolHeuristic(event, data)
        : false
      const hasAnyToolName = Boolean(
        (typeof event.text === 'string' && event.text.trim())
        || (typeof data?.name === 'string' && data.name.trim())
        || (typeof data?.toolName === 'string' && data.toolName.trim())
      )
      const isGenericOnlyName = data !== undefined && classifyHeuristicEligibility(event, data) === 'generic'
      // 孤立无名或通用回退名终态结果（缺失开始帧或已被 LRU 淘汰且非已确认普通工具）：保守脱敏，防止截断后网页正文落盘
      const orphanNamelessResult = !named && !tracked && !heuristic
        && event.kind === 'tool'
        && Boolean(phase && TERMINAL_PHASES.has(phase))
        && (!hasAnyToolName || isGenericOnlyName)
        && (!toolId || !nonBrowserIds.has(toolId))
      if (!named && !tracked && !heuristic && !orphanNamelessResult) {
        if (event.kind === 'tool' && toolId && phase && START_PHASES.has(phase) && hasAnyToolName && !isGenericOnlyName) {
          rememberBounded(nonBrowserIds, toolId, MAX_TURN_TRACKED_IDS)
        }
        return event
      }

      if (event.kind !== 'tool') {
        // tool.input.delta 等非 tool 辅助帧若挂在已追踪的浏览器 toolId 下，也一并剥离正文
        return {
          ...event,
          ...(event.text !== undefined ? { text: '' } : {}),
          ...(toolId ? { data: { toolId } } : { data: {} })
        }
      }

      // 永不在回合内删除已识别的 toolId，确保重复投递与跨回合迟到无名结果均持续脱敏
      if (toolId) remember(toolId)

      const ok = typeof data?.ok === 'boolean' ? data.ok : undefined
      const durationMs = typeof data?.durationMs === 'number' && Number.isFinite(data.durationMs) && data.durationMs >= 0
        ? data.durationMs
        : undefined

      const safeText = isAgentDeckBrowserToolName(event.text) ? event.text : (event.text ? '' : event.text)
      if (phase && START_PHASES.has(phase)) {
        const rawInput = selectRawArgsForCompare(data)
        const action = readSafeAction(rawInput ?? data?.args ?? data?.input)
        const sanitized: RunnerEvent = {
          ...event,
          text: safeText,
          data: {
            phase: rawPhase,
            ...(toolId ? { toolId } : {}),
            ...(action ? { args: `action=${action}` } : { args: '内置浏览器操作（参数已隐藏）' })
          }
        }
        const compareKey = getRedactedEventCompareKey(event) ?? computeRedactedCompareKey(rawInput)
        if (compareKey) {
          redactedCompareKeys.set(sanitized, compareKey)
          if (sanitized.data) redactedCompareKeys.set(sanitized.data, compareKey)
        }
        return sanitized
      }
      if (phase && TERMINAL_PHASES.has(phase)) {
        return {
          ...event,
          text: safeText,
          data: {
            phase: rawPhase,
            ...(toolId ? { toolId } : {}),
            ...(ok !== undefined ? { ok } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            preview: ok === false ? '浏览器操作失败（内容已隐藏）' : '浏览器操作已完成（内容已隐藏）'
          }
        }
      }
      return {
        ...event,
        text: safeText,
        data: {
          ...(rawPhase ? { phase: rawPhase } : {}),
          ...(toolId ? { toolId } : {})
        }
      }
    }
  }
}
