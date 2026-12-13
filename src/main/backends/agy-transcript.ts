// Antigravity CLI (agy) 本地会话落盘 transcript.jsonl 的只读旁路解析器（纯 Node，零 Electron 依赖）：
// 实测 agy --output-format stream-json 严格按 step_index 顺序输出 stdout：
// 只要任一早期后台 run_command 未退出（一直停在 ACTIVE），后续已完成的模型步骤与最终回复
// 会被队头阻塞在 stdout 之外，但会实时写入 ~/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript.jsonl。
// 本模块仅在 stdout 静默且存在未归还工具步骤时按需只读观测该文件与对应后台任务日志，用于：
//   1. 识别处于 RUNNING 的后台任务并登记进 bgTasks（修正 stdout 不吐后台提示文案导致永远进不了等待态的缺陷）；
//   2. 增量补播被队头阻塞的后续工具与回复文本（配合 step_index 去重，stdout 解阻回放时不重复）；
//   3. 通过任务日志 stat 与最新 PLANNER_RESPONSE 判断活跃进展或孤儿静默，及时拉起逃生舱与静默收口。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isJsonObject, jsonNumber, jsonString } from './cli-common'

/** stdout 存在未归还工具且持续静默多久后启动首次 transcript 旁路探测（默认 5 秒；测试 env 可调） */
export function agyHolProbeDelayMs(): number {
  const env = Number(process.env.AGENTDECK_AGY_HOL_PROBE_MS)
  return Number.isFinite(env) && env > 0 ? env : 5_000
}

/** 确认进入队头阻塞或后台等待态后，旁路巡检 transcript 与后台日志的周期（默认 2 秒；测试 env 可调） */
export function agyHolPollMs(): number {
  const env = Number(process.env.AGENTDECK_AGY_HOL_POLL_MS)
  return Number.isFinite(env) && env > 0 ? env : 2_000
}

/** 合法会话 ID 守卫：拒绝路径穿越字符，防止异常 conversation_id 越界读取脑目录外文件 */
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/

export function resolveAgyBrainDir(): string {
  const override = process.env.AGENTDECK_AGY_BRAIN_DIR?.trim()
  if (override) return override
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain')
}

export function resolveAgyTranscriptPath(sessionId: string, full = false): string | null {
  const id = sessionId.trim()
  if (!SAFE_SESSION_ID.test(id)) return null
  return path.join(
    resolveAgyBrainDir(),
    id,
    '.system_generated',
    'logs',
    full ? 'transcript_full.jsonl' : 'transcript.jsonl'
  )
}

export interface AgyTranscriptToolCall {
  name: string
  args: unknown
}

export interface AgyTranscriptUsage {
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cacheReadTokens: number
  totalTokens: number
}

export interface AgyTranscriptRecord {
  stepIndex: number
  type: string
  status: string
  content: string
  /** 该步骤使用的模型标识（transcript.jsonl 可选直报，供上下文窗口上限精准命中） */
  model?: string
  createdAtMs?: number
  exitCode?: number
  toolCalls: AgyTranscriptToolCall[]
  truncatedFields: string[]
  usage?: AgyTranscriptUsage
}

export interface AgyTranscriptCache {
  size: number
  mtimeMs: number
  records: AgyTranscriptRecord[]
}

function parseIsoMs(raw: string): number | undefined {
  if (!raw) return undefined
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : undefined
}

export function parseTranscriptRow(line: string): AgyTranscriptRecord | null {
  let obj: unknown
  try {
    obj = JSON.parse(line)
  } catch {
    return null
  }
  if (!isJsonObject(obj)) return null
  const stepIndex = jsonNumber(obj.step_index)
  if (stepIndex === undefined) return null
  const type = jsonString(obj.type).toUpperCase()
  const status = jsonString(obj.status).toUpperCase()
  const content = jsonString(obj.content)
  const model = jsonString(obj.model) || undefined
  const createdAtMs = parseIsoMs(jsonString(obj.created_at))
  const exitCode = jsonNumber(obj.exit_code)
  const toolCalls: AgyTranscriptToolCall[] = []
  if (Array.isArray(obj.tool_calls)) {
    for (const entry of obj.tool_calls) {
      if (!isJsonObject(entry)) continue
      const name = jsonString(entry.name)
      if (name) toolCalls.push({ name, args: entry.args })
    }
  }
  const truncatedFields: string[] = Array.isArray(obj.truncated_fields)
    ? obj.truncated_fields.filter((v): v is string => typeof v === 'string')
    : []

  const inputTokens = jsonNumber(obj.input_tokens)
  const outputTokens = jsonNumber(obj.output_tokens)
  const thinkingTokens = jsonNumber(obj.thinking_tokens) ?? 0
  const cacheReadTokens = jsonNumber(obj.cache_read_tokens) ?? 0
  const totalTokens = jsonNumber(obj.total_tokens)
  const usage: AgyTranscriptUsage | undefined =
    inputTokens !== undefined || outputTokens !== undefined || totalTokens !== undefined
      ? {
          inputTokens: inputTokens ?? 0,
          outputTokens: outputTokens ?? 0,
          thinkingTokens,
          cacheReadTokens,
          totalTokens: totalTokens ?? ((inputTokens ?? 0) + (outputTokens ?? 0))
        }
      : undefined

  return {
    stepIndex,
    type,
    status,
    content,
    ...(model ? { model } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    toolCalls,
    truncatedFields,
    ...(usage ? { usage } : {})
  }
}

/** 在 --resume 启动前读取已有 transcript.jsonl 的最大 step_index，划清历史回合与本回合的严格边界 */
export function readAgyTranscriptMaxStep(sessionId: string): number {
  const file = resolveAgyTranscriptPath(sessionId, false)
  if (!file) return -1
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return -1
  }
  let maxStep = -1
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const rec = parseTranscriptRow(trimmed)
    if (rec && rec.stepIndex > maxStep) maxStep = rec.stepIndex
  }
  return maxStep
}

/** 按 step_index 从 transcript_full.jsonl 回查被紧凑日志截断的完整 content */
function readFullStepContent(sessionId: string, stepIndex: number): string | null {
  const fullFile = resolveAgyTranscriptPath(sessionId, true)
  if (!fullFile) return null
  let raw: string
  try {
    raw = fs.readFileSync(fullFile, 'utf8')
  } catch {
    return null
  }
  const needle = `"step_index":${stepIndex}`
  const needleSpaced = `"step_index": ${stepIndex}`
  for (const line of raw.split(/\r?\n/)) {
    if (!line.includes(needle) && !line.includes(needleSpaced)) continue
    const rec = parseTranscriptRow(line.trim())
    if (rec && rec.stepIndex === stepIndex && rec.content) return rec.content
  }
  return null
}

/** 按磁盘 size+mtimeMs 缓存只读拉取 transcript.jsonl 中严格大于 afterStepIndex 的记录 */
export function readAgyTranscriptRecordsAfter(
  sessionId: string,
  afterStepIndex: number,
  cache?: AgyTranscriptCache
): { records: AgyTranscriptRecord[]; changed: boolean; nextCache?: AgyTranscriptCache } {
  const file = resolveAgyTranscriptPath(sessionId, false)
  if (!file) return { records: [], changed: false, nextCache: cache }
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    return { records: [], changed: false, nextCache: cache }
  }
  if (cache && cache.size === stat.size && cache.mtimeMs === stat.mtimeMs) {
    return { records: cache.records, changed: false, nextCache: cache }
  }
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return { records: cache?.records ?? [], changed: false, nextCache: cache }
  }
  const records: AgyTranscriptRecord[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const rec = parseTranscriptRow(trimmed)
    if (!rec || rec.stepIndex <= afterStepIndex) continue
    if (rec.type === 'PLANNER_RESPONSE' && rec.truncatedFields.includes('content')) {
      const fullContent = readFullStepContent(sessionId, rec.stepIndex)
      if (fullContent !== null) rec.content = fullContent
    }
    records.push(rec)
  }
  records.sort((a, b) => a.stepIndex - b.stepIndex)
  const nextCache: AgyTranscriptCache = { size: stat.size, mtimeMs: stat.mtimeMs, records }
  return { records, changed: true, nextCache }
}

export interface ParsedAgyBgTask {
  taskId: string
  logPath?: string
  labelHint?: string
}

/** 解析 GENERIC RUNNING 内容里的后台任务 ID、日志路径与任务描述 */
export function parseAgyBackgroundTaskFromContent(content: string, sessionId: string): ParsedAgyBgTask | null {
  const idMatch = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i.exec(content)
  if (!idMatch) return null
  const taskId = idMatch[1].trim()
  if (!taskId) return null

  let logPath: string | undefined
  const logUrlMatch = /Task logs are available at:\s*(file:\/\/[^\s\r\n]+)/i.exec(content)
  if (logUrlMatch) {
    try {
      logPath = fileURLToPath(logUrlMatch[1].trim())
    } catch {}
  }
  if (!logPath && SAFE_SESSION_ID.test(sessionId.trim())) {
    const shortId = taskId.includes('/') ? taskId.slice(taskId.lastIndexOf('/') + 1) : taskId
    if (SAFE_SESSION_ID.test(shortId)) {
      logPath = path.join(resolveAgyBrainDir(), sessionId.trim(), '.system_generated', 'tasks', `${shortId}.log`)
    }
  }

  let labelHint: string | undefined
  const descMatch = /Task Description:\s*([^\r\n]+)/i.exec(content)
  if (descMatch && descMatch[1].trim()) {
    labelHint = descMatch[1].trim().slice(0, 120)
  }
  return { taskId, ...(logPath ? { logPath } : {}), ...(labelHint ? { labelHint } : {}) }
}

export interface ParsedAgySystemSignal {
  kind: 'finished' | 'still_running' | 'restart_notice'
  taskId?: string
}

/** 解析 SYSTEM_MESSAGE 内容里的后台任务完成/仍在运行/重启通知信号 */
export function parseAgySystemMessageBgSignal(content: string): ParsedAgySystemSignal | null {
  if (!content) return null
  if (/All your subagents and background tasks have been stopped/i.test(content)) {
    return { kind: 'restart_notice' }
  }
  const senderMatch = /\bsender=([^\s\r\n]+)/.exec(content)
  const sender = senderMatch?.[1]?.trim()
  const finishedIdMatch = /Task id\s+"([^"]+)"\s+(?:finished|exited|completed|failed|was cancelled|terminated)/i.exec(content)
  if (finishedIdMatch) {
    return { kind: 'finished', taskId: finishedIdMatch[1].trim() }
  }
  if (sender && sender !== 'system' && /\bfinished with result:|command exited|task completed|task failed/i.test(content)) {
    return { kind: 'finished', taskId: sender }
  }
  if (sender && sender !== 'system' && /Background command is still running|still running after/i.test(content)) {
    return { kind: 'still_running', taskId: sender }
  }
  return null
}

/** 读取后台任务日志的字节数与修改时间戳（用于区分持续输出的活跃任务与静默孤儿） */
export function statAgyBackgroundLog(logPath: string): { size: number; mtimeMs: number; signature: string } | null {
  if (!logPath) return null
  try {
    const st = fs.statSync(logPath)
    if (!st.isFile()) return null
    const mtimeMs = Math.floor(st.mtimeMs)
    return { size: st.size, mtimeMs, signature: `${st.size}:${mtimeMs}` }
  } catch {
    return null
  }
}
