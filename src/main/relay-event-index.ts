import type { Task, TaskEvent } from '../shared/types'
import { extractMonitorEventData, extractProtocolAction, isTaskEventKind, isTaskEventLiveOnly } from '../shared/types'
import { extractRequestSpanStamp } from '../shared/dispatch-identity'
import type { RelayInputOrigin } from '../shared/relay-progress'
import { eventDigest, indexArtifactEvent, isDigest, isIndexedArtifact, MAX_ARTIFACT_EVENTS, type RelayIndexedArtifact } from './relay-artifacts/records'

export type RelayFactKind = 'revision' | 'decision' | 'review' | 'tool' | 'edit' | 'failure' | 'uncertain'
export type RelayFactSource = 'user' | 'tool' | 'leader' | 'host' | 'model' | 'system' | 'unknown'
export type RelayPostEditVerification = 'none' | 'unknown' | 'failed' | 'passed'

export interface RelayPendingTool {
  toolId: string
  seq: number
  ts: number
  name: string
  args?: string
  file?: string
  isEdit?: boolean
  verifiesEdit?: boolean
  runId?: string
  digest?: string
}

/** Event references point back to the original per-task JSONL. Never treat
 * model reports or a command being started as proof of successful execution. */
export interface RelayFact {
  seq: number
  ts: number
  runId?: string
  text: string
  kind: RelayFactKind
  childId?: string
  verdict?: 'pass' | 'fail'
  outcome?: 'passed' | 'failed' | 'unknown'
  file?: string
  source?: RelayFactSource
  toolName?: string
  toolId?: string
  startedSeq?: number
  eventId?: string
  revocation?: boolean
  verifiesEdit?: boolean
  digest?: string
  startedDigest?: string
  startedAt?: number
  startedRunId?: string
}

export interface RelayEventIndex {
  taskId: string
  count: number
  lastSeq: number
  facts: RelayFact[]
  files: string[]
  recent: Array<{ user?: string; assistant?: string }>
  gap?: string
  readError?: string
  lastEditSeq?: number
  lastVerificationSeq?: number
  postEditVerification?: RelayPostEditVerification
  recentOpen?: boolean
  pendingTools?: RelayPendingTool[]
  artifacts?: RelayIndexedArtifact[]
  artifactHistoryIncomplete?: boolean
}

const READ_BATCH_LIMIT = 5000
const MAX_FACTS = 200
const MAX_FILES = 200
const MAX_RECENT_TURNS = 8
const MAX_PENDING_TOOLS = 64
const RECENT_USER_MAX = 400
const RECENT_ASSISTANT_MAX = 800
const FACT_TEXT_MAX = 320
const UNCERTAIN_TEXT_MAX = 4000
const USER_DECISION_MAX = 800
const TOOL_ARGS_MAX = 160
const TOOL_PREVIEW_MAX = 180
const STREAM_BUFFER_MAX = 1600

const FACT_KINDS = new Set(['revision', 'decision', 'review', 'tool', 'edit', 'failure', 'uncertain'])
const FACT_SOURCES = new Set(['user', 'tool', 'leader', 'host', 'model', 'system', 'unknown'])
const VERDICTS = new Set(['pass', 'fail'])
const OUTCOMES = new Set(['passed', 'failed', 'unknown'])
const POST_EDIT_STATES = new Set(['none', 'unknown', 'failed', 'passed'])
const RELAY_ORIGINS = new Set(['initial', 'user', 'system'])

const SYSTEM_OR_CHILD_PREFIX_RE = /^(?:【(?:系统|子任务指令|只读协作约定|领队追问|领队调度|任务背景（仅供参考|脑内会议|发言规则|会议优先|原始总任务坐标|转接交接包|转接补充指令|持续施工|阶段接力|目标模式|接续进度)|###\s+队员\s+\S+\s+的结果（)/
const CHILD_REPORT_MARKER_RE = /\[子单标识\]\s*childTaskId=/
const USER_QUESTION_ANSWER_RE = /^用户(?:已回答选项栏|跳过了待答问题)/
const REVOCATION_RE = /(?:取消|撤销|作废|撤回|废弃|不用做|不要做|别做|不做|不用再|不再需要|删掉|移除|去掉|放弃|回退|改回|暂停|停止|先不做|先别做|\b(?:cancel|revoke|revert|undo|drop|abandon|abort|pause|stop|skip|remove|withdraw|no longer need|don't do|do not do)\b)/i
const MODEL_DECISION_LINE_RE = /(?:^|\n)\s*(?:[-*•]\s*)?(?:\*\*)?(?:决定|决策|方案决定|技术决策|架构决策|取舍|改用|最终方案|Decision|Decided)(?:\*\*)?[：:]\s*([^\n]+)/gi
const HOST_FAILURE_STATUS_RE = /(?:^[⚠❌✖]|失败|报错|异常|超时|已阻止|已达上限|余额不足|额度不足|耗尽|拒绝|未触发|未生效|不可用|timed?\s*out|quota|insufficient|\bfailed\b|\berror\b)/i
const HOST_BENIGN_STATUS_RE = /^(?:codex\s|workbuddy\s|dsh\s+ACP\s+会话就绪|✦|▶\s*后台(?:任务|回调)|📋\s*已向用户展示选项栏|本阶段没有接力也没有收官申报，正在核对剩余阶段)/

const READONLY_TOOLS = new Set([
  'read', 'readfile', 'viewfile', 'viewfileoutline', 'viewcodeitem', 'grep', 'grepsearch',
  'glob', 'findbyname', 'ls', 'listdir', 'listdirectory', 'listresources', 'readresource',
  'search', 'websearch', 'searchweb', 'webfetch', 'fetch', 'todowrite', 'todoread', 'sleep', 'schedule', 'getfile', 'stat', 'find'
])
const EDIT_TOOLS = new Set([
  'edit', 'write', 'multiedit', 'notebookedit', 'applypatch', 'applydiff', 'applyedit',
  'editfile', 'editfilechunk', 'writefile', 'writetofile', 'createfile', 'newfile', 'savefile',
  'overwritefile', 'strreplace', 'stringreplace', 'replaceinfile', 'updatefile', 'editnotebook',
  'replacefilecontent', 'multireplacefilecontent', 'patchfile'
])
const SHELL_TOOLS = new Set([
  'bash', 'sh', 'shell', 'runcommand', 'commandexecution', 'executecommand', 'exec',
  'terminal', 'powershell', 'pwsh', 'cmd', 'runshellcommand', 'execcommand'
])
const VERIFY_TOOL_NAME_RE = /(?:test|verify|check|lint|typecheck|build|compile|smoke|vitest|jest|pytest|tsc)/i
const VERIFY_COMMAND_RE = /(?:\b(?:test|tests|spec|smoke|vitest|jest|mocha|pytest|unittest|tsc|typecheck|lint|eslint|biome|ruff|mypy|flake8|pylint|build|compile|make|gradle|mvn|rspec|phpunit|playwright|cypress|verify|check)\b|smoke-[\w-]+|(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|t|build|check|lint|typecheck|smoke[\w:-]*|verify)\b|(?:cargo|go|dotnet)\s+(?:test|check|vet|build|clippy)\b|prettier\s+--check\b)/i
const READONLY_SHELL_RE = /^\s*(?:git\s+(?:status|diff|log|show|branch|rev-parse|ls-files)|ls|dir|pwd|cat|type|head|tail|rg|grep|find|wc|stat|echo|which|where|env|printenv|Get-Content|Get-ChildItem|Select-String|Test-Path)\b/i
const VERIFY_PREVIEW_RE = /(?:\b(?:passed|failed|tests?\s+passed|all\s+tests|smoke\s+passed|0\s+errors|exit\s+code\s+0)\b|通过|失败|PASSED|FAILED)/i
const EDIT_FILE_KEYS = ['file_path', 'filePath', 'filepath', 'path', 'file', 'filename', 'fileName', 'notebook_path', 'notebookPath', 'target_file', 'targetFile', 'TargetFile', 'Path', 'relative_path', 'relativePath'] as const

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
const isNonNegFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const nonEmptyStr = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)
const optNonEmptyStr = (v: unknown): boolean => v === undefined || nonEmptyStr(v) !== undefined
const optBool = (v: unknown): boolean => v === undefined || typeof v === 'boolean'
const optDigest = (v: unknown): boolean => v === undefined || isDigest(v)
const optInSet = (v: unknown, set: Set<string>): boolean => v === undefined || (typeof v === 'string' && set.has(v))
const normalizeCompare = (s: string): string => s.replace(/\r\n?/g, '\n').trim()
const normalizeToolKey = (s: string): string => s.toLowerCase().replace(/[\s_.\-:/]+/g, '')
const eventRunId = (e: TaskEvent): string | undefined => (isPlainObject(e.execution) ? nonEmptyStr(e.execution.runId) : undefined)
const eventProducerId = (e: TaskEvent): string | undefined => nonEmptyStr(e.eventId) ?? nonEmptyStr(e.id)

function safeSlice(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let end = maxChars
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, Math.max(0, end))
}

function clipText(text: string, maxChars: number): string {
  const clean = text.trim()
  if (clean.length <= maxChars) return clean
  return maxChars <= 1 ? safeSlice(clean, maxChars) : `${safeSlice(clean, maxChars - 1)}…`
}

const singleLineClip = (text: string, maxChars: number): string =>
  clipText(text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim(), maxChars)

function stringifySnippet(value: unknown, maxChars: number): string {
  if (typeof value === 'string') return singleLineClip(value, maxChars)
  if (value === undefined || value === null) return ''
  try {
    const serialized = JSON.stringify(value)
    return typeof serialized === 'string' ? singleLineClip(serialized, maxChars) : ''
  } catch { return '' }
}

function safeJsonFingerprint(value: unknown): string {
  if (value === undefined) return ''
  try { return JSON.stringify(value) ?? '' } catch { return '[unserializable]' }
}

function isRelayPendingTool(v: unknown): v is RelayPendingTool {
  return isPlainObject(v) && nonEmptyStr(v.toolId) !== undefined && isPosInt(v.seq) && isNonNegFinite(v.ts)
    && typeof v.name === 'string' && (v.args === undefined || typeof v.args === 'string')
    && optNonEmptyStr(v.file) && optBool(v.isEdit) && optBool(v.verifiesEdit) && optNonEmptyStr(v.runId) && optDigest(v.digest)
}

function isRelayFact(v: unknown): v is RelayFact {
  return isPlainObject(v) && isPosInt(v.seq) && isNonNegFinite(v.ts) && typeof v.text === 'string'
    && typeof v.kind === 'string' && FACT_KINDS.has(v.kind) && (v.kind !== 'revision' || v.text.trim().length > 0)
    && optNonEmptyStr(v.runId) && optNonEmptyStr(v.childId) && optInSet(v.verdict, VERDICTS)
    && optInSet(v.outcome, OUTCOMES) && optNonEmptyStr(v.file) && optInSet(v.source, FACT_SOURCES)
    && optNonEmptyStr(v.toolName) && optNonEmptyStr(v.toolId) && optNonEmptyStr(v.eventId)
    && (v.startedSeq === undefined || (isPosInt(v.startedSeq) && v.startedSeq <= v.seq))
    && optBool(v.revocation) && optBool(v.verifiesEdit) && optDigest(v.digest) && optDigest(v.startedDigest)
    && (v.startedAt === undefined || isNonNegFinite(v.startedAt)) && optNonEmptyStr(v.startedRunId)
}

export function isRelayEventIndex(value: unknown): value is RelayEventIndex {
  if (!isPlainObject(value) || !nonEmptyStr(value.taskId) || !isNonNegInt(value.count) || !isNonNegInt(value.lastSeq)) return false
  const lastSeq = value.lastSeq
  if (value.count > 0 && lastSeq === 0) return false
  const hasGap = value.gap !== undefined
  if ((hasGap && !nonEmptyStr(value.gap)) || (value.readError !== undefined && (!nonEmptyStr(value.readError) || !hasGap))) return false
  if (!hasGap && ((value.count === 0 && lastSeq > 0) || value.count > lastSeq)) return false
  if (!Array.isArray(value.facts) || !value.facts.every((f) => isRelayFact(f) && (hasGap || f.seq <= lastSeq))) return false
  if (!Array.isArray(value.files) || !value.files.every((f) => nonEmptyStr(f) !== undefined)) return false
  if (!Array.isArray(value.recent) || !value.recent.every((e) =>
    isPlainObject(e) && (e.user === undefined || typeof e.user === 'string') && (e.assistant === undefined || typeof e.assistant === 'string')
    && (e.user !== undefined || e.assistant !== undefined)
  )) return false
  if (value.lastEditSeq !== undefined && (!isPosInt(value.lastEditSeq) || (!hasGap && value.lastEditSeq > lastSeq))) return false
  if (value.lastVerificationSeq !== undefined && (!isPosInt(value.lastVerificationSeq) || (!hasGap && value.lastVerificationSeq > lastSeq))) return false
  if (!optInSet(value.postEditVerification, POST_EDIT_STATES) || !optBool(value.recentOpen)) return false
  if (value.pendingTools !== undefined && (!Array.isArray(value.pendingTools) || !value.pendingTools.every((p) => isRelayPendingTool(p) && (hasGap || p.seq <= lastSeq)))) return false
  if (!optBool(value.artifactHistoryIncomplete)) return false
  if (value.artifacts !== undefined && (!Array.isArray(value.artifacts) || value.artifacts.length > MAX_ARTIFACT_EVENTS
    || !value.artifacts.every(a => isIndexedArtifact(a, hasGap ? Infinity : lastSeq)))) return false
  return true
}

const parseRelayOrigin = (data: Record<string, unknown> | undefined): RelayInputOrigin | undefined =>
  typeof data?.relayOrigin === 'string' && RELAY_ORIGINS.has(data.relayOrigin) ? (data.relayOrigin as RelayInputOrigin) : undefined

const isSystemOrChildPrompt = (trimmed: string, task: Task): boolean =>
  SYSTEM_OR_CHILD_PREFIX_RE.test(trimmed) || CHILD_REPORT_MARKER_RE.test(trimmed)
  || Boolean(task.parentTaskId || task.council || task.consult || task.officeAgentId || task.investigation)

function matchesInitialOrTransferInstruction(trimmed: string, task: Task, beforeTurnOutput: boolean): boolean {
  const normalized = normalizeCompare(trimmed)
  if (!normalized) return true
  const taskPrompt = typeof task.prompt === 'string' ? normalizeCompare(task.prompt) : ''
  if (taskPrompt && (
    normalized === taskPrompt ||
    (beforeTurnOutput && taskPrompt.startsWith(normalized + '\n\n') && USER_QUESTION_ANSWER_RE.test(taskPrompt.slice(normalized.length + 2)))
  )) return true
  const transferInst = typeof task.transfer?.userInstruction === 'string' ? normalizeCompare(task.transfer.userInstruction) : ''
  return Boolean(transferInst && normalized === transferInst)
}

function tryParseJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (isPlainObject(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim().startsWith('{')) return undefined
  try { const parsed = JSON.parse(raw) as unknown; return isPlainObject(parsed) ? parsed : undefined } catch { return undefined }
}

function extractShellCommand(rawArgs: unknown): string {
  const obj = tryParseJsonObject(rawArgs)
  if (obj) {
    for (const key of ['command', 'CommandLine', 'cmd', 'script', 'input']) {
      const value = nonEmptyStr(obj[key])
      if (value) return value
    }
  }
  return typeof rawArgs === 'string' ? rawArgs.trim() : ''
}

const isReadOnlyToolName = (name: string): boolean => {
  const key = normalizeToolKey(name)
  return Boolean(key && (READONLY_TOOLS.has(key) || (key.startsWith('mcp') && /(?:read|list|search|get|context)/.test(key))))
}
const isEditToolName = (name: string): boolean => {
  const key = normalizeToolKey(name)
  return Boolean(key && (EDIT_TOOLS.has(key) || /(?:editfile|writefile|writetofile|applypatch|multiedit|replacefile|createfile)/.test(key)))
}
const isShellToolName = (name: string): boolean => {
  const key = normalizeToolKey(name)
  return Boolean(key && (SHELL_TOOLS.has(key) || /(?:runcommand|bash|shell)$/.test(key)))
}

function extractEditMeta(toolName: string, data: Record<string, unknown>, rawArgs: unknown): { file: string; additions?: number; deletions?: number } | null {
  if (isPlainObject(data.edit)) {
    const file = nonEmptyStr(data.edit.file)
    if (file) {
      return {
        file,
        ...(isNonNegInt(data.edit.additions) ? { additions: data.edit.additions } : {}),
        ...(isNonNegInt(data.edit.deletions) ? { deletions: data.edit.deletions } : {})
      }
    }
  }
  if (isEditToolName(toolName)) {
    const obj = tryParseJsonObject(rawArgs)
    for (const key of EDIT_FILE_KEYS) {
      const file = obj ? nonEmptyStr(obj[key]) : undefined
      if (file) return { file }
    }
  }
  return null
}

function isVerificationToolCall(toolName: string, rawArgs: unknown, preview: string, isEdit: boolean): boolean {
  if (isEdit || normalizeToolKey(toolName).includes('agentdeck') || isReadOnlyToolName(toolName)) return false
  if (VERIFY_TOOL_NAME_RE.test(toolName)) return true
  if (!isShellToolName(toolName)) return false
  const command = extractShellCommand(rawArgs)
  if (!command) return Boolean(preview && VERIFY_PREVIEW_RE.test(preview))
  return command.split(/\s*(?:&&|\|\||;|\|)\s*/).some((seg) => {
    const trimmed = seg.trim()
    return Boolean(trimmed) && !READONLY_SHELL_RE.test(trimmed) && VERIFY_COMMAND_RE.test(trimmed)
  })
}

function resolveToolPhase(event: TaskEvent, data: Record<string, unknown>): 'started' | 'result' {
  if (data.phase === 'started' || event.type === 'tool.started') return 'started'
  if (data.phase === 'result' || event.type === 'tool.result' || event.type === 'tool.error') return 'result'
  const hasResult = typeof data.ok === 'boolean' || typeof data.is_error === 'boolean' || typeof data.isError === 'boolean'
    || typeof data.exitCode === 'number' || typeof data.exit_code === 'number' || data.preview !== undefined || data.output !== undefined
  return hasResult ? 'result' : 'started'
}

function resolveToolOutcome(event: TaskEvent, data: Record<string, unknown>, phase: 'started' | 'result'): 'passed' | 'failed' | 'unknown' {
  if (phase !== 'result') return 'unknown'
  const status = typeof data.status === 'string' ? data.status.toLowerCase() : ''
  const exitCode = typeof data.exitCode === 'number' ? data.exitCode : typeof data.exit_code === 'number' ? data.exit_code : undefined
  if (
    data.ok === false || data.success === false || data.is_error === true || data.isError === true || event.type === 'tool.error' ||
    status === 'error' || status === 'failed' || status === 'cancelled' || status === 'canceled' || (exitCode !== undefined && exitCode !== 0)
  ) return 'failed'
  if (data.ok === true || data.success === true || (data.ok === undefined && (exitCode === 0 || status === 'completed' || status === 'succeeded'))) {
    return 'passed'
  }
  return 'unknown'
}

const formatSeqRanges = (missing: Array<[number, number]>): string => {
  const parts = missing.slice(0, 6).map(([s, e]) => (s === e ? `${s}` : `${s}–${e}`))
  if (missing.length > 6) parts.push(`等 ${missing.length} 处`)
  return parts.join(', ')
}

interface ReadPageResult {
  events: TaskEvent[]
  malformedCount: number
  collisionSeqs: number[]
  readError?: string
  stalled: boolean
}

function readDurableEvents(
  taskId: string,
  readEvents: (id: string, afterSeq: number, limit: number) => TaskEvent[],
  afterSeq: number,
  targetRemaining: number
): ReadPageResult {
  const collected: TaskEvent[] = []
  const collisionSeqs: number[] = []
  const seenSeqContent = new Map<number, string>()
  let malformedCount = 0
  let cursor = afterSeq
  let pagesRead = 0
  let stalled = false
  const maxPages = Math.max(64, Math.ceil((Math.max(0, targetRemaining) + READ_BATCH_LIMIT) / 100) + 16)

  while (pagesRead < maxPages) {
    let rawBatch: TaskEvent[]
    try { rawBatch = readEvents(taskId, cursor, READ_BATCH_LIMIT) } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { events: collected, malformedCount, collisionSeqs, readError: `事件日志读取失败：${singleLineClip(msg || '未知错误', 160)}`, stalled }
    }
    pagesRead++
    if (!Array.isArray(rawBatch)) return { events: collected, malformedCount, collisionSeqs, readError: '事件日志读取失败：返回结果不是数组', stalled }
    if (rawBatch.length === 0) break

    const normalized: TaskEvent[] = []
    for (const item of rawBatch) {
      if (!isPlainObject(item)) { malformedCount++; continue }
      const c = item as unknown as TaskEvent
      if (isTaskEventLiveOnly(c)) continue
      if (!isPosInt(c.seq) || typeof c.kind !== 'string' || !isTaskEventKind(c.kind) || !isNonNegFinite(c.ts)) { malformedCount++; continue }
      normalized.push(c)
    }
    normalized.sort((a, b) => a.seq - b.seq)

    let batchMaxSeq = cursor
    let added = 0
    for (const ev of normalized) {
      if (ev.seq <= cursor) continue
      const fp = `${ev.kind}|${ev.ts}|${ev.type ?? ''}|${eventRunId(ev) ?? ''}|${eventProducerId(ev) ?? ''}|${ev.text ?? ''}|${safeJsonFingerprint(ev.data)}`
      const prevFp = seenSeqContent.get(ev.seq)
      if (prevFp !== undefined) {
        if (prevFp === fp) continue
        collisionSeqs.push(ev.seq)
      } else seenSeqContent.set(ev.seq, fp)
      collected.push(ev)
      added++
      if (ev.seq > batchMaxSeq) batchMaxSeq = ev.seq
    }

    if (batchMaxSeq <= cursor) { stalled = normalized.length > 0 && added === 0; break }
    cursor = batchMaxSeq
    if (rawBatch.length < READ_BATCH_LIMIT && collected.length >= targetRemaining) break
  }
  return { events: collected, malformedCount, collisionSeqs, stalled }
}

function detectHoles(events: readonly TaskEvent[], expectedStartSeq: number): Array<[number, number]> {
  const holes: Array<[number, number]> = []
  let expected = expectedStartSeq
  let prevSeq = expectedStartSeq - 1
  for (const ev of events) {
    if (ev.seq === prevSeq) continue
    if (ev.seq > expected) holes.push([expected, ev.seq - 1])
    prevSeq = ev.seq
    expected = ev.seq + 1
  }
  return holes
}

function composeGap(
  previousGap: string | undefined,
  previousReadError: string | undefined,
  newPermanentGaps: readonly string[],
  newReadError?: string
): { gap?: string; readError?: string } {
  const parts = (previousGap ?? '').split('；').map((s) => s.trim()).filter((s) => Boolean(s) && s !== previousReadError)
  const seen = new Set(parts)
  for (const item of newPermanentGaps) {
    const clean = item.trim()
    if (clean && !seen.has(clean)) { seen.add(clean); parts.push(clean) }
  }
  const cleanReadError = newReadError?.trim() || undefined
  if (cleanReadError && !seen.has(cleanReadError)) parts.push(cleanReadError)
  return { ...(parts.length > 0 ? { gap: parts.join('；') } : {}), ...(cleanReadError ? { readError: cleanReadError } : {}) }
}

interface MutableState {
  facts: RelayFact[]
  artifacts: RelayIndexedArtifact[]
  artifactHistoryIncomplete: boolean
  files: string[]
  fileSet: Set<string>
  confirmedInitialFiles: Set<string>
  recent: Array<{ user?: string; assistant?: string }>
  openUser?: string
  openStreamed: string
  openFinal: string
  hasOpenTurn: boolean
  seenEventIds: Set<string>
  pendingTools: Map<string, RelayPendingTool>
  lastEditSeq?: number
  lastVerificationSeq?: number
  postEditVerification?: RelayPostEditVerification
  sawAnyTurnOutput: boolean
  sawUserEvent: boolean
}

function deriveVerificationStateFromFacts(facts: readonly RelayFact[]): Pick<RelayEventIndex, 'lastEditSeq' | 'lastVerificationSeq' | 'postEditVerification'> {
  let lastEditSeq: number | undefined
  let lastVerificationSeq: number | undefined
  let postEditVerification: RelayPostEditVerification | undefined
  for (const fact of facts) {
    if (fact.kind === 'edit' && fact.outcome !== 'failed') { lastEditSeq = fact.seq; postEditVerification = 'none' }
    else if (fact.kind === 'tool' && fact.verifiesEdit) {
      if (fact.outcome === 'passed') { lastVerificationSeq = fact.seq; if (lastEditSeq !== undefined) postEditVerification = 'passed' }
      else if (lastEditSeq !== undefined) postEditVerification = fact.outcome === 'failed' ? 'failed' : 'unknown'
    }
  }
  return { lastEditSeq, lastVerificationSeq, postEditVerification }
}

function createInitialState(previous?: RelayEventIndex): MutableState {
  const facts = previous ? previous.facts.map((f) => ({ ...f })) : []
  const files = previous ? [...previous.files] : []
  const fileSet = new Set(files)
  const pendingOnly = new Set<string>()
  if (previous && !previous.gap && previous.facts.length < MAX_FACTS) {
    for (const f of facts) if (f.kind === 'edit' && f.file && f.outcome === 'unknown' && f.toolId && f.startedSeq === undefined) pendingOnly.add(f.file)
    for (const f of facts) if (f.kind === 'edit' && f.file && f.outcome === 'passed') pendingOnly.delete(f.file)
  }
  const confirmedInitialFiles = new Set(files.filter((file) => !pendingOnly.has(file)))

  const recent = previous ? previous.recent.map((r) => ({ ...r })) : []
  let openUser: string | undefined
  let openStreamed = ''
  let hasOpenTurn = false
  if (previous?.recentOpen === true && recent.length > 0) {
    const tail = recent.pop()!
    openUser = tail.user
    openStreamed = tail.assistant ?? ''
    hasOpenTurn = true
  }

  const seenEventIds = new Set<string>()
  for (const f of facts) if (f.eventId) seenEventIds.add(f.eventId)

  const pendingTools = new Map<string, RelayPendingTool>()
  if (previous?.pendingTools) {
    for (const item of previous.pendingTools) pendingTools.set(item.toolId, { ...item })
  } else {
    for (const f of facts) {
      if ((f.kind === 'tool' || f.kind === 'edit') && f.outcome === 'unknown' && f.toolId && f.startedSeq === undefined) {
        pendingTools.set(f.toolId, {
          toolId: f.toolId, seq: f.seq, ts: f.ts, name: f.toolName ?? '',
          ...(f.file ? { file: f.file } : {}), ...(f.kind === 'edit' ? { isEdit: true } : {}),
          ...(f.verifiesEdit ? { verifiesEdit: true } : {}), ...(f.runId ? { runId: f.runId } : {}), digest: f.digest
        })
      }
    }
  }

  const derived = deriveVerificationStateFromFacts(facts)
  return {
    facts, artifacts: [...(previous?.artifacts ?? [])],
    artifactHistoryIncomplete: !!(previous?.artifactHistoryIncomplete || (previous?.count && !previous.artifacts)),
    files, fileSet, confirmedInitialFiles, recent, openUser, openStreamed, openFinal: '', hasOpenTurn,
    seenEventIds, pendingTools,
    lastEditSeq: previous?.lastEditSeq ?? derived.lastEditSeq,
    lastVerificationSeq: previous?.lastVerificationSeq ?? derived.lastVerificationSeq,
    postEditVerification: previous?.postEditVerification ?? derived.postEditVerification,
    sawAnyTurnOutput: Boolean(previous && (previous.lastSeq > 0 || previous.recent.length > 0 || previous.facts.length > 0)),
    sawUserEvent: Boolean(previous && (previous.count > 0 || previous.lastSeq > 0))
  }
}

function flushOpenTurn(state: MutableState): void {
  if (!state.hasOpenTurn && !state.openUser && !state.openStreamed && !state.openFinal) return
  const assistantRaw = (state.openFinal || state.openStreamed).trim()
  const userRaw = state.openUser?.trim()
  if (userRaw || assistantRaw) {
    state.recent.push({
      ...(userRaw ? { user: clipText(userRaw, RECENT_USER_MAX) } : {}),
      ...(assistantRaw ? { assistant: clipText(assistantRaw, RECENT_ASSISTANT_MAX) } : {})
    })
    if (state.recent.length > MAX_RECENT_TURNS) state.recent.splice(0, state.recent.length - MAX_RECENT_TURNS)
  }
  state.openUser = undefined
  state.openStreamed = ''
  state.openFinal = ''
  state.hasOpenTurn = false
}

function startUserTurn(state: MutableState, trimmed: string): void {
  state.sawUserEvent = true
  state.openUser = clipText(trimmed, RECENT_USER_MAX)
  state.hasOpenTurn = true
}

function addFile(state: MutableState, file: string | undefined): void {
  const clean = nonEmptyStr(file)
  if (!clean || state.fileSet.has(clean) || state.files.length >= MAX_FILES) return
  state.fileSet.add(clean)
  state.files.push(clean)
}

function removeUnconfirmedFile(state: MutableState, file: string | undefined): void {
  const clean = nonEmptyStr(file)
  if (!clean || state.confirmedInitialFiles.has(clean) || !state.fileSet.has(clean)) return
  if (state.facts.some((f) => f.kind === 'edit' && f.file === clean && f.outcome !== 'failed')) return
  state.fileSet.delete(clean)
  const idx = state.files.indexOf(clean)
  if (idx >= 0) state.files.splice(idx, 1)
}

function makeFact(event: TaskEvent, fields: Omit<RelayFact, 'seq' | 'ts' | 'runId' | 'eventId'> & { runId?: string; eventId?: string }): RelayFact {
  const runId = fields.runId ?? eventRunId(event)
  const eventId = 'eventId' in fields ? fields.eventId : eventProducerId(event)
  return { seq: event.seq, ts: event.ts, ...fields, ...(runId ? { runId } : {}), ...(eventId ? { eventId } : {}), digest: eventDigest(event) }
}

function updateVerificationAfterTool(state: MutableState, seq: number, outcome: 'passed' | 'failed' | 'unknown'): void {
  if (outcome === 'passed') {
    state.lastVerificationSeq = seq
    if (state.lastEditSeq !== undefined) state.postEditVerification = 'passed'
  } else if (state.lastEditSeq !== undefined) {
    state.postEditVerification = outcome === 'failed' ? 'failed' : 'unknown'
  }
}

function formatToolFactText(
  toolName: string,
  opts: { phase: 'started' | 'result'; file?: string; additions?: number; deletions?: number; args?: string; preview?: string; outcome: 'passed' | 'failed' | 'unknown' }
): string {
  const label = toolName || (opts.file ? 'Edit' : 'tool')
  const head = opts.file
    ? `${label} ${opts.file}${opts.additions !== undefined && opts.deletions !== undefined ? ` (+${opts.additions} -${opts.deletions})` : ''}`
    : opts.args ? `${label}: ${opts.args}` : label
  const tail = opts.phase === 'started' ? '[started]' : `[${opts.outcome}]${opts.preview ? ` ${opts.preview}` : ''}`
  return singleLineClip(`${head} ${tail}`, FACT_TEXT_MAX)
}

function handleUserEvent(state: MutableState, task: Task, event: TaskEvent): void {
  const rawText = typeof event.text === 'string' ? event.text : ''
  const trimmed = rawText.trim()
  if (!trimmed) return
  const relayOrigin = parseRelayOrigin(isPlainObject(event.data) ? event.data : undefined)
  flushOpenTurn(state)

  if (relayOrigin === 'system' || event.type === 'agentdeck.system-input') return
  if (relayOrigin === 'initial') { startUserTurn(state, trimmed); return }
  if (relayOrigin === 'user') {
    startUserTurn(state, trimmed)
    state.facts.push(makeFact(event, { kind: 'revision', source: 'user', text: rawText, ...(REVOCATION_RE.test(trimmed) ? { revocation: true } : {}) }))
    return
  }

  // Legacy log without explicit data.relayOrigin: conservative classification.
  if (isSystemOrChildPrompt(trimmed, task)) return
  const beforeTurnOutput = !state.sawAnyTurnOutput && !state.sawUserEvent
  if (matchesInitialOrTransferInstruction(trimmed, task, beforeTurnOutput)) { startUserTurn(state, trimmed); return }

  startUserTurn(state, trimmed)
  if (USER_QUESTION_ANSWER_RE.test(trimmed)) {
    state.facts.push(makeFact(event, { kind: 'decision', source: 'user', text: clipText(trimmed, USER_DECISION_MAX) }))
    return
  }
  const span = extractRequestSpanStamp(event)
  const hasPrompt = typeof task.prompt === 'string' && task.prompt.trim().length > 0
  if (span?.opened === true && (hasPrompt || !beforeTurnOutput)) {
    state.facts.push(makeFact(event, { kind: 'revision', source: 'user', text: rawText, ...(REVOCATION_RE.test(trimmed) ? { revocation: true } : {}) }))
    return
  }
  state.facts.push(makeFact(event, { kind: 'uncertain', source: 'unknown', text: clipText(rawText, UNCERTAIN_TEXT_MAX) }))
}

function replacePendingFact(state: MutableState, resolved: RelayFact, pending: RelayPendingTool | undefined, toolId: string | undefined, toolName: string): void {
  for (let i = state.facts.length - 1; i >= 0; i--) {
    const f = state.facts[i]
    const matched = pending
      ? (f.seq === pending.seq && f.toolId === pending.toolId && f.outcome === 'unknown')
      : (!toolId && Boolean(toolName) && !f.toolId && f.outcome === 'unknown' && f.toolName === toolName && f.seq <= resolved.seq
        && (!f.runId || !resolved.runId || f.runId === resolved.runId))
    if (matched) {
      if (!pending) {
        resolved.startedSeq = f.seq
        resolved.startedDigest = f.digest
        resolved.startedAt = f.ts
        resolved.startedRunId = f.runId
      }
      state.facts.splice(i, 1)
      state.facts.push(resolved)
      return
    }
    if (!pending && (f.kind === 'tool' || f.kind === 'edit')) break
  }
  state.facts.push(resolved)
}

function handleToolEvent(state: MutableState, event: TaskEvent): void {
  state.sawAnyTurnOutput = true
  const data = isPlainObject(event.data) ? event.data : {}
  const phase = resolveToolPhase(event, data)
  const toolId = nonEmptyStr(data.toolId) ?? nonEmptyStr(data.toolCallId) ?? nonEmptyStr(data.callId)
  const rawName = nonEmptyStr(event.text) ?? nonEmptyStr(data.toolName) ?? nonEmptyStr(data.name) ?? ''
  const rawArgs = data.args ?? data.input ?? data.command

  if (phase === 'started') {
    const argsSnippet = stringifySnippet(rawArgs, TOOL_ARGS_MAX)
    const edit = extractEditMeta(rawName, data, rawArgs)
    const isEdit = Boolean(edit || isEditToolName(rawName))
    const verifiesEdit = isVerificationToolCall(rawName, rawArgs, '', isEdit)
    if (toolId) {
      if (state.pendingTools.size >= MAX_PENDING_TOOLS) {
        const oldest = state.pendingTools.keys().next().value
        if (oldest !== undefined) state.pendingTools.delete(oldest)
      }
      const runId = eventRunId(event)
      state.pendingTools.set(toolId, {
        toolId, seq: event.seq, ts: event.ts, name: rawName, digest: eventDigest(event),
        ...(argsSnippet ? { args: argsSnippet } : {}), ...(edit?.file ? { file: edit.file } : {}),
        ...(isEdit ? { isEdit: true } : {}), ...(verifiesEdit ? { verifiesEdit: true } : {}), ...(runId ? { runId } : {})
      })
    }
    if (edit?.file) addFile(state, edit.file)
    state.facts.push(makeFact(event, {
      kind: isEdit ? 'edit' : 'tool', source: 'tool', outcome: 'unknown',
      ...(rawName ? { toolName: rawName } : {}), ...(toolId ? { toolId } : {}),
      ...(edit?.file ? { file: edit.file } : {}), ...(verifiesEdit ? { verifiesEdit: true } : {}),
      text: formatToolFactText(rawName, { phase: 'started', file: edit?.file, additions: edit?.additions, deletions: edit?.deletions, args: argsSnippet, outcome: 'unknown' })
    }))
    if (isEdit) { state.lastEditSeq = event.seq; state.postEditVerification = 'none' }
    else if (verifiesEdit) updateVerificationAfterTool(state, event.seq, 'unknown')
    return
  }

  const candidate = toolId ? state.pendingTools.get(toolId) : undefined
  const runId = eventRunId(event)
  const pending = candidate && (!candidate.runId || !runId || candidate.runId === runId) ? candidate : undefined
  if (toolId && pending) state.pendingTools.delete(toolId)
  const toolName = rawName || pending?.name || ''
  const resultEdit = extractEditMeta(toolName, data, rawArgs ?? pending?.args)
  const file = resultEdit?.file ?? pending?.file
  const isEdit = Boolean(resultEdit || pending?.isEdit || isEditToolName(toolName))
  const outcome = resolveToolOutcome(event, data, 'result')
  const preview = stringifySnippet(data.preview ?? data.output ?? data.error, TOOL_PREVIEW_MAX)
  const verifiesEdit = isEdit ? false : (pending?.verifiesEdit ?? isVerificationToolCall(toolName, rawArgs ?? pending?.args, preview, isEdit))
  if (file && outcome !== 'failed') addFile(state, file)

  const resolved = makeFact(event, {
    ...(runId ?? pending?.runId ? { runId: runId ?? pending?.runId } : {}),
    kind: isEdit ? 'edit' : 'tool', source: 'tool', outcome,
    ...(toolName ? { toolName } : {}), ...(toolId ? { toolId } : {}),
    ...(pending && pending.seq <= event.seq
      ? { startedSeq: pending.seq, startedDigest: pending.digest, startedAt: pending.ts, startedRunId: pending.runId } : {}),
    ...(file ? { file } : {}), ...(verifiesEdit ? { verifiesEdit: true } : {}),
    text: formatToolFactText(toolName, {
      phase: 'result', file, additions: resultEdit?.additions, deletions: resultEdit?.deletions,
      args: pending?.args ?? stringifySnippet(rawArgs, TOOL_ARGS_MAX), preview, outcome
    })
  })
  replacePendingFact(state, resolved, pending, toolId, toolName)

  if (isEdit) {
    if (outcome === 'failed') {
      removeUnconfirmedFile(state, file)
      if (state.lastEditSeq === pending?.seq || state.lastEditSeq === event.seq) {
        Object.assign(state, deriveVerificationStateFromFacts(state.facts))
      }
    } else { state.lastEditSeq = event.seq; state.postEditVerification = 'none' }
  } else if (verifiesEdit) {
    updateVerificationAfterTool(state, event.seq, outcome)
  }
}

function handleStatusEvent(state: MutableState, event: TaskEvent): void {
  const push = (fields: Omit<RelayFact, 'seq' | 'ts' | 'runId' | 'eventId'>) => {
    state.sawAnyTurnOutput = true
    state.facts.push(makeFact(event, fields))
  }
  const action = extractProtocolAction(event)
  if (action) {
    if (action.kind === 'review') {
      push({
        kind: 'review', source: 'leader', verdict: action.verdict, outcome: action.verdict === 'pass' ? 'passed' : 'failed',
        ...(action.childId ? { childId: action.childId } : {}),
        text: singleLineClip(`单 ${action.of} 审核${action.verdict === 'pass' ? '通过' : '退回'}${action.note ? `：${action.note}` : ''}`, FACT_TEXT_MAX)
      })
    } else if (action.kind === 'continue') {
      push({ kind: 'decision', source: 'leader', text: singleLineClip(`阶段接力（${action.start}）：${action.brief}`, FACT_TEXT_MAX) })
    } else if (action.kind === 'conclude_relay') {
      push({ kind: 'decision', source: 'leader', ...(action.status === 'blocked' ? { outcome: 'failed' } : {}), text: singleLineClip(`收官申报（${action.status}）：${action.summary}`, FACT_TEXT_MAX) })
    } else if (action.kind === 'round') {
      const detail = [action.dispatchDecision, action.reason, action.dispatchReason].filter(Boolean).join(' — ')
      push({ kind: 'decision', source: 'leader', ...(action.outcome === 'failed' ? { outcome: 'failed' } : {}), text: singleLineClip(`领队评估（${action.outcome}）${detail ? `：${detail}` : ''}`, FACT_TEXT_MAX) })
    } else if (action.kind === 'family_note') {
      push({ kind: 'decision', source: 'leader', text: singleLineClip(`家族备注（${action.op}）：${action.content || action.noteId || event.text || ''}`, FACT_TEXT_MAX) })
    } else if (action.kind === 'ask_user') {
      push({ kind: 'decision', source: 'leader', text: singleLineClip(`向用户提问：${action.title || action.questions[0]?.question || event.text || ''}`, FACT_TEXT_MAX) })
    } else if (action.kind === 'delegate' || action.kind === 'followup') {
      push({
        kind: 'decision', source: 'leader', ...(action.childId ? { childId: action.childId } : {}),
        text: singleLineClip(`${action.kind === 'delegate' ? '派单' : '追问子单'} → ${action.to}${action.reason ? `（${action.reason}）` : ''}：${action.prompt}`, FACT_TEXT_MAX)
      })
    } else if (action.kind === 'borrow') {
      push({
        kind: 'decision', source: 'leader', ...(action.childTaskId ? { childId: action.childTaskId } : {}),
        ...(action.status === 'rejected' ? { outcome: 'failed' } : {}),
        text: singleLineClip(`借调 → ${action.to} [${action.mode}]${action.status ? ` (${action.status})` : ''}${action.reason ? `：${action.reason}` : ''}`, FACT_TEXT_MAX)
      })
    }
    return
  }
  const text = nonEmptyStr(event.text)
  if (!text || HOST_BENIGN_STATUS_RE.test(text)) return
  if (HOST_FAILURE_STATUS_RE.test(text)) push({ kind: 'failure', source: 'host', outcome: 'failed', text: singleLineClip(text, FACT_TEXT_MAX) })
  else if (/^(?:阶段接力：|已跳过选项栏)/.test(text)) push({ kind: 'decision', source: 'host', text: singleLineClip(text, FACT_TEXT_MAX) })
}

function handleErrorEvent(state: MutableState, event: TaskEvent): void {
  state.sawAnyTurnOutput = true
  const data = isPlainObject(event.data) ? event.data : undefined
  const detail = nonEmptyStr(event.text) ?? nonEmptyStr(data?.message) ?? nonEmptyStr(data?.error) ?? '执行错误'
  state.facts.push(makeFact(event, { kind: 'failure', source: 'host', outcome: 'failed', text: singleLineClip(detail, FACT_TEXT_MAX) }))
}

function handleMonitorEvent(state: MutableState, event: TaskEvent): void {
  const m = extractMonitorEventData(event)
  if (!m) return
  const failed = m.orphaned === true || (m.phase === 'ended' && (
    m.targetOutcome === 'failed' || m.targetOutcome === 'lost' || m.reasonCode === 'total-cap' ||
    m.reasonCode === 'idle-budget' || m.reasonCode === 'unknown-budget' || m.reasonCode === 'target-dead' || m.reasonCode === 'target-lost'
  ))
  if (!failed) return
  state.sawAnyTurnOutput = true
  const desc = [`监测异常(${m.monitorKind})`, m.target.label || m.target.id, m.reasonCode, m.targetOutcome, m.orphaned ? 'orphaned' : ''].filter(Boolean).join(' · ')
  state.facts.push(makeFact(event, {
    ...(eventRunId(event) ?? m.target.runId ? { runId: eventRunId(event) ?? m.target.runId } : {}),
    kind: 'failure', source: 'host', outcome: 'failed', text: singleLineClip(desc, FACT_TEXT_MAX)
  }))
}

function handleAssistantOutputEvent(state: MutableState, event: TaskEvent): void {
  const text = typeof event.text === 'string' ? event.text : ''
  if (!text) return
  state.sawAnyTurnOutput = true
  if (event.kind === 'text') {
    state.hasOpenTurn = true
    if (state.openStreamed.length < STREAM_BUFFER_MAX) state.openStreamed = safeSlice(state.openStreamed + text, STREAM_BUFFER_MAX)
    return
  }
  const trimmed = text.trim()
  if (!trimmed) return
  state.openFinal = trimmed
  state.hasOpenTurn = true
  // Model self-reports are clues only: never set outcome:'passed' or verdict.
  MODEL_DECISION_LINE_RE.lastIndex = 0
  let count = 0
  let match: RegExpExecArray | null
  while ((match = MODEL_DECISION_LINE_RE.exec(trimmed)) !== null && count < 2) {
    const body = match[1]?.trim()
    if (!body) continue
    count++
    state.facts.push(makeFact(event, { kind: 'decision', source: 'model', text: singleLineClip(body, FACT_TEXT_MAX), ...(count > 1 ? { eventId: undefined } : {}) }))
  }
  flushOpenTurn(state)
}

function foldEvents(state: MutableState, task: Task, events: readonly TaskEvent[]): void {
  for (const event of events) {
    const eid = eventProducerId(event)
    if (eid) { if (state.seenEventIds.has(eid)) continue; state.seenEventIds.add(eid) }
    const artifact = indexArtifactEvent(event, event.kind === 'final' && typeof event.text === 'string'
      ? clipText(event.text, FACT_TEXT_MAX) : undefined, eventRunId(event))
    if (artifact) state.artifacts.push(artifact)
    if (event.kind === 'user') handleUserEvent(state, task, event)
    else if (event.kind === 'tool') handleToolEvent(state, event)
    else if (event.kind === 'status') handleStatusEvent(state, event)
    else if (event.kind === 'error') handleErrorEvent(state, event)
    else if (event.kind === 'monitor') handleMonitorEvent(state, event)
    else if (event.kind === 'text' || event.kind === 'final') handleAssistantOutputEvent(state, event)
  }
}

function pruneFacts(facts: RelayFact[]): RelayFact[] {
  if (facts.length <= MAX_FACTS) return facts
  const latestEditByFile = new Map<string, number>()
  let latestVerificationIdx = -1
  let latestEditIdx = -1
  for (let i = 0; i < facts.length; i++) {
    const f = facts[i]
    if (f.kind === 'edit' && f.outcome !== 'failed') { latestEditIdx = i; if (f.file) latestEditByFile.set(f.file, i) }
    else if (f.kind === 'tool' && f.verifiesEdit) latestVerificationIdx = i
  }
  const pinned = new Set<number>(latestEditByFile.values())
  if (latestEditIdx >= 0) pinned.add(latestEditIdx)
  if (latestVerificationIdx >= 0) pinned.add(latestVerificationIdx)
  for (let i = 0; i < facts.length; i++) if (facts[i].kind === 'revision') pinned.add(i)

  const priorityOf = (f: RelayFact, idx: number): number => {
    if (pinned.has(idx)) return 100
    if (f.kind === 'tool' && f.outcome === 'passed' && !f.verifiesEdit) return f.toolName && isReadOnlyToolName(f.toolName) ? 0 : 1
    if (f.kind === 'tool' && f.outcome === 'unknown' && !f.verifiesEdit) return 1
    if (f.kind === 'decision' && f.source === 'model') return 2
    if (f.kind === 'decision') return 3
    if (f.kind === 'edit') return 4
    if (f.kind === 'tool' && f.verifiesEdit && f.outcome === 'passed') return 5
    return f.kind === 'tool' || f.kind === 'failure' ? 6 : 7
  }

  const removable = facts.map((f, idx) => ({ idx, p: priorityOf(f, idx) })).filter((r) => r.p < 100)
  removable.sort((a, b) => a.p - b.p || a.idx - b.idx)
  const dropped = new Set<number>(removable.slice(0, Math.min(removable.length, facts.length - MAX_FACTS)).map((r) => r.idx))
  return facts.filter((_, idx) => !dropped.has(idx))
}

function finalizeState(taskId: string, count: number, lastSeq: number, state: MutableState, gapInfo: { gap?: string; readError?: string }): RelayEventIndex {
  const recent = state.recent.map((r) => ({ ...r }))
  let recentOpen = false
  if (state.hasOpenTurn || state.openUser || state.openStreamed || state.openFinal) {
    const assistantRaw = (state.openFinal || state.openStreamed).trim()
    const userRaw = state.openUser?.trim()
    if (userRaw || assistantRaw) {
      recent.push({ ...(userRaw ? { user: clipText(userRaw, RECENT_USER_MAX) } : {}), ...(assistantRaw ? { assistant: clipText(assistantRaw, RECENT_ASSISTANT_MAX) } : {}) })
      if (recent.length > MAX_RECENT_TURNS) recent.splice(0, recent.length - MAX_RECENT_TURNS)
      recentOpen = !state.openFinal
    }
  }
  const pendingTools = [...state.pendingTools.values()].slice(-MAX_PENDING_TOOLS)
  const facts = pruneFacts(state.facts)
  return {
    taskId, count, lastSeq, facts, files: [...state.files], recent, artifacts: state.artifacts.slice(-MAX_ARTIFACT_EVENTS),
    ...(state.artifactHistoryIncomplete || facts.length < state.facts.length || state.artifacts.length > MAX_ARTIFACT_EVENTS
      ? { artifactHistoryIncomplete: true } : {}),
    ...(gapInfo.gap ? { gap: gapInfo.gap } : {}), ...(gapInfo.readError ? { readError: gapInfo.readError } : {}),
    ...(state.lastEditSeq !== undefined ? { lastEditSeq: state.lastEditSeq } : {}),
    ...(state.lastVerificationSeq !== undefined ? { lastVerificationSeq: state.lastVerificationSeq } : {}),
    ...(state.postEditVerification !== undefined ? { postEditVerification: state.postEditVerification } : {}),
    ...(recentOpen ? { recentOpen: true } : {}), ...(pendingTools.length > 0 ? { pendingTools } : {})
  }
}

function mergePreservedEvidence(rebuilt: MutableState, previous: RelayEventIndex): void {
  const keyOf = (f: RelayFact) => `${f.seq}|${f.kind}|${f.text}`
  const prevKeys = new Set(previous.facts.map(keyOf))
  const rebuiltNewFacts = rebuilt.facts.filter((f) => !prevKeys.has(keyOf(f)))
  const existingKeys = new Set(rebuilt.facts.map(keyOf))
  const preserved: RelayFact[] = []
  for (const oldFact of previous.facts) {
    const key = keyOf(oldFact)
    if (!existingKeys.has(key)) { existingKeys.add(key); preserved.push({ ...oldFact }) }
  }
  if (preserved.length > 0) rebuilt.facts = [...preserved, ...rebuilt.facts]
  const rebuiltDigests = new Set(rebuilt.artifacts.map(a => a.digest))
  rebuilt.artifacts = [...(previous.artifacts ?? []).filter(a => !rebuiltDigests.has(a.digest)), ...rebuilt.artifacts]
  rebuilt.artifactHistoryIncomplete ||= !!previous.artifactHistoryIncomplete
  for (const file of previous.files) addFile(rebuilt, file)
  if (rebuilt.recent.length === 0 && !rebuilt.hasOpenTurn && previous.recent.length > 0) rebuilt.recent = previous.recent.map((r) => ({ ...r }))

  const prevDerived = deriveVerificationStateFromFacts(previous.facts)
  const prevEditSeq = previous.lastEditSeq ?? prevDerived.lastEditSeq
  const newEdit = [...rebuiltNewFacts].reverse().find((f) => f.kind === 'edit' && f.outcome !== 'failed')
  const newVerify = [...rebuiltNewFacts].reverse().find((f) => f.kind === 'tool' && f.verifiesEdit)
  if (!newEdit && prevEditSeq !== undefined) {
    rebuilt.lastEditSeq = prevEditSeq
    if (newVerify) {
      rebuilt.postEditVerification = newVerify.outcome === 'passed' ? 'passed' : newVerify.outcome === 'failed' ? 'failed' : 'unknown'
      rebuilt.lastVerificationSeq = newVerify.outcome === 'passed' ? newVerify.seq : (previous.lastVerificationSeq ?? prevDerived.lastVerificationSeq)
    } else {
      rebuilt.lastVerificationSeq = previous.lastVerificationSeq ?? prevDerived.lastVerificationSeq
      rebuilt.postEditVerification = previous.postEditVerification ?? prevDerived.postEditVerification ?? 'none'
    }
  }
}

function buildPermanentGaps(read: ReadPageResult, holes: Array<[number, number]>, extraGaps: readonly string[] = []): string[] {
  const gaps = [...extraGaps]
  if (holes.length > 0) gaps.push(`事件序号存在空洞（缺失 seq ${formatSeqRanges(holes)}）`)
  if (read.collisionSeqs.length > 0) gaps.push(`检测到重复冲突序号（seq ${[...new Set(read.collisionSeqs)].slice(0, 6).join(', ')}）`)
  if (read.malformedCount > 0) gaps.push(`跳过 ${read.malformedCount} 条损坏事件记录`)
  if (read.stalled) gaps.push('事件日志分页游标未推进，已中止继续读取')
  return gaps
}

function keepPreviousWithReadError(taskId: string, prev: RelayEventIndex, readError: string): RelayEventIndex {
  return finalizeState(taskId, prev.count, prev.lastSeq, createInitialState(prev), composeGap(prev.gap, prev.readError, [], readError))
}

function rebuildPreservingPrevious(task: Task, prev: RelayEventIndex, read: ReadPageResult, extraGaps: readonly string[]): RelayEventIndex {
  const count = read.events.length
  const maxSeq = count > 0 ? read.events[count - 1].seq : 0
  const rebuilt = createInitialState(undefined)
  foldEvents(rebuilt, task, read.events)
  mergePreservedEvidence(rebuilt, prev)
  const gapInfo = composeGap(prev.gap, prev.readError, buildPermanentGaps(read, detectHoles(read.events, 1), extraGaps), read.readError)
  return finalizeState(task.id, count, maxSeq, rebuilt, gapInfo)
}

/**
 * Pure incremental per-task event indexer. Uses `task.eventCount` + `previous`
 * for zero-read fast path when unchanged and incremental `readEvents` pagination
 * otherwise; preserves evidence across truncation/errors and never runs commands.
 */
export function indexRelayEvents(
  task: Task,
  readEvents: (id: string, afterSeq: number, limit: number) => TaskEvent[],
  previous?: RelayEventIndex
): RelayEventIndex {
  const validPrev = previous !== undefined && isRelayEventIndex(previous) && previous.taskId === task.id ? previous : undefined
  const taskCountValid = isNonNegInt(task.eventCount)
  const taskCount = taskCountValid ? task.eventCount : -1

  if (taskCount === 0) {
    if (!validPrev) return { taskId: task.id, count: 0, lastSeq: 0, facts: [], files: [], recent: [], artifacts: [] }
    if (validPrev.count === 0 && !validPrev.readError) return validPrev
  }
  if (validPrev && taskCountValid && taskCount === validPrev.count && !validPrev.readError) return validPrev

  if (!validPrev) {
    const read = readDurableEvents(task.id, readEvents, 0, Math.max(0, taskCount))
    const state = createInitialState(undefined)
    foldEvents(state, task, read.events)
    const count = read.events.length
    const lastSeq = count > 0 ? read.events[count - 1].seq : 0
    const extraGaps = taskCountValid ? [] : ['任务 eventCount 无效，已按实际日志重建']
    let readErr = read.readError
    if (readErr === undefined && taskCount > 0 && count === 0) readErr = `事件日志缺失或不可读（任务记录 ${taskCount} 条事件，实际未读到事件）`
    else if (readErr === undefined && taskCount > 0 && count < taskCount) readErr = `事件日志不完整（任务记录 ${taskCount} 条事件，实际仅读到 ${count} 条）`
    return finalizeState(task.id, count, lastSeq, state, composeGap(undefined, undefined, buildPermanentGaps(read, detectHoles(read.events, 1), extraGaps), readErr))
  }

  if (taskCountValid && taskCount < validPrev.count) {
    const fullRead = readDurableEvents(task.id, readEvents, 0, Math.max(0, taskCount))
    if (fullRead.readError && fullRead.events.length === 0) return keepPreviousWithReadError(task.id, validPrev, fullRead.readError)
    const fullCount = fullRead.events.length
    const fullMaxSeq = fullCount > 0 ? fullRead.events[fullCount - 1].seq : 0
    if (fullCount >= validPrev.count && fullMaxSeq >= validPrev.lastSeq) {
      const delta = fullRead.events.filter((ev) => ev.seq > validPrev.lastSeq)
      const state = createInitialState(validPrev)
      foldEvents(state, task, delta)
      const gapInfo = composeGap(validPrev.gap, validPrev.readError, buildPermanentGaps(fullRead, detectHoles(delta, validPrev.lastSeq + 1)), fullRead.readError)
      return finalizeState(task.id, fullCount, fullMaxSeq, state, gapInfo)
    }
    const extraGaps = [`事件日志已截断或清空（原 ${validPrev.count} 条/seq ${validPrev.lastSeq}，现 ${fullCount} 条/seq ${fullMaxSeq}，已保留历史证据）`]
    if (fullRead.readError === undefined && taskCount > 0 && fullCount < taskCount) extraGaps.push(`事件日志不完整（任务记录 ${taskCount} 条事件，实际仅读到 ${fullCount} 条）`)
    return rebuildPreservingPrevious(task, validPrev, fullRead, extraGaps)
  }

  const incRead = readDurableEvents(task.id, readEvents, validPrev.lastSeq, taskCountValid ? Math.max(0, taskCount - validPrev.count) : 0)
  if (incRead.readError && incRead.events.length === 0) return keepPreviousWithReadError(task.id, validPrev, incRead.readError)

  if (incRead.events.length === 0 && taskCountValid && taskCount > validPrev.count) {
    const probe = readDurableEvents(task.id, readEvents, 0, taskCount)
    if (probe.readError && probe.events.length === 0) return keepPreviousWithReadError(task.id, validPrev, probe.readError)
    if (probe.events.length === 0) return keepPreviousWithReadError(task.id, validPrev, `事件日志缺失或不可读（预期 ${taskCount} 条事件，仅保留已索引的 ${validPrev.count} 条）`)
    const probeCount = probe.events.length
    const probeMaxSeq = probe.events[probeCount - 1].seq
    if (probeMaxSeq <= validPrev.lastSeq && probeCount !== validPrev.count) {
      return rebuildPreservingPrevious(task, validPrev, probe, [
        `事件日志已重置或替换（原 ${validPrev.count} 条/seq ${validPrev.lastSeq}，现 ${probeCount} 条/seq ${probeMaxSeq}，已保留历史证据）`
      ])
    }
    return keepPreviousWithReadError(task.id, validPrev, `事件日志未同步新增事件（任务记录 ${taskCount} 条，日志实际 ${probeCount} 条）`)
  }

  const state = createInitialState(validPrev)
  foldEvents(state, task, incRead.events)
  const nextCount = validPrev.count + incRead.events.length
  const nextLastSeq = incRead.events.length > 0 ? incRead.events[incRead.events.length - 1].seq : validPrev.lastSeq
  const extraGaps = taskCountValid ? [] : ['任务 eventCount 无效，已按增量日志更新']
  let readErr = incRead.readError
  if (readErr === undefined && taskCountValid && taskCount > nextCount) readErr = `事件日志增量不完整（任务记录 ${taskCount} 条，当前共索引 ${nextCount} 条）`
  const gapInfo = composeGap(validPrev.gap, validPrev.readError, buildPermanentGaps(incRead, detectHoles(incRead.events, validPrev.lastSeq + 1), extraGaps), readErr)
  return finalizeState(task.id, nextCount, nextLastSeq, state, gapInfo)
}
