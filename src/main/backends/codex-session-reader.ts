// Codex 会话落盘读取（纯 Node，零 Electron 依赖）。
// Codex 把每回合的 token 计数写进 ~/.codex/sessions/<年>/<月>/<日>/rollout-*-<threadId>.jsonl：
//   - `turn_context` 带当回合模型名；
//   - `event_msg(type=token_count)` 的 `info.last_token_usage` 是**最新单步**用量
//     （Codex 实测 input_tokens 已含 cached_input_tokens，不能重复相加），
//     `info.model_context_window` 是 provider 直报的窗口上限；
//   - `compacted` / `payload.type=context_compacted` 表示发生了一次上下文压缩。
// 读侧只做只读增量扫描（按 size + mtimeMs 缓存），不拉起 CLI、不耗额度。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ContextUsagePatch } from '../../shared/types'

/** 会话 ID 安全校验：挡掉路径穿越与超长 id */
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,160}$/

export function isSafeCodexSessionId(sessionId: string): boolean {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return false
  return sessionId !== '.' && sessionId !== '..'
}

/** 会话文件路径缓存（正命中才缓存；文件消失时自动重扫） */
const sessionFileCache = new Map<string, string>()

interface FoundFile {
  file: string
  mtime: number
}

function scanSessionDir(dir: string, depth: number, suffix: string, best: FoundFile | null): FoundFile | null {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return best
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      // sessions/<年>/<月>/<日>/file.jsonl：目录深度上限 3
      if (depth < 3) best = scanSessionDir(full, depth + 1, suffix, best)
      continue
    }
    if (!entry.isFile() || !entry.name.endsWith(suffix)) continue
    let mtime = 0
    try { mtime = fs.statSync(full).mtimeMs } catch {}
    if (!best || mtime > best.mtime) best = { file: full, mtime }
  }
  return best
}

/** 定位既有 Codex 会话文件（取以 `-<sessionId>.jsonl` 结尾的最新一份）；缺失安全返回 null */
export function findCodexSessionFile(sessionId: string, codexHome?: string): string | null {
  if (!isSafeCodexSessionId(sessionId)) return null
  const home = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
  const root = path.join(home, 'sessions')
  const cacheKey = `${root}\u0000${sessionId}`
  const cached = sessionFileCache.get(cacheKey)
  if (cached) {
    try {
      if (fs.existsSync(cached)) return cached
    } catch {}
    sessionFileCache.delete(cacheKey)
  }
  const found = scanSessionDir(root, 0, `-${sessionId}.jsonl`, null)
  if (!found) return null
  sessionFileCache.set(cacheKey, found.file)
  return found.file
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonNeg(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

interface CodexScanState {
  model?: string
  providerWindow?: { model?: string; tokens: number }
  patch: ContextUsagePatch | null
  compactions: number
  pendingCompactionMarker?: 'compacted' | 'context_compacted' | 'item_completed'
  lastLegacyUsage?: string
}

function createScanState(): CodexScanState {
  return { patch: null, compactions: 0 }
}

/** 逐行合并状态（纯函数式，供 parseCodexSessionLines 与增量读取共用） */
function applyCodexLine(line: string, state: CodexScanState): void {
  const trimmed = line.trim()
  if (!trimmed) return
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return
  }
  if (!isRecord(parsed)) return
  const type = typeof parsed.type === 'string' ? parsed.type : ''
  const payload = isRecord(parsed.payload) ? parsed.payload : {}

  const item = parsed.item ?? payload.item ?? payload
  const compactionItem = (type === 'item_completed' || payload.type === 'item_completed') && isRecord(item)
    && (item.type === 'ContextCompaction' || item.type === 'contextCompaction')
  const marker = type === 'compacted' ? 'compacted' : payload.type === 'context_compacted' ? 'context_compacted'
    : compactionItem ? 'item_completed' : undefined
  if (marker) {
    // The durable checkpoint precedes related metadata, a token-count refresh, and the completion event.
    if (state.pendingCompactionMarker && state.pendingCompactionMarker !== marker) {
      state.pendingCompactionMarker = undefined
    } else {
      state.compactions += 1
      state.pendingCompactionMarker = marker
      state.patch = { compactions: state.compactions }
    }
    return
  }
  if (type === 'turn_context') {
    if (typeof payload.model === 'string' && payload.model.trim()) state.model = payload.model.trim()
    return
  }
  const isUsageRecord = type === 'token_usage_record' || payload.type === 'token_usage_record'
  const isTokenCount = type === 'event_msg' && payload.type === 'token_count'
  if (!isTokenCount && type !== 'world_state') state.pendingCompactionMarker = undefined
  if (!isTokenCount && !isUsageRecord) return
  const info = isTokenCount ? payload.info : payload.info ?? parsed.info ?? (parsed.payload ?? parsed)
  if (!isRecord(info)) return
  const model = isUsageRecord && typeof payload.model === 'string' ? payload.model : state.model
  const reportedWindow = positive(payload.model_context_window ?? info.model_context_window)
  if (reportedWindow !== undefined) state.providerWindow = { model, tokens: reportedWindow }
  const window = state.providerWindow?.model === model ? state.providerWindow?.tokens : undefined
  // Codex 0.180 stores the latest model call in payload.usage. Turn and thread counters both accumulate.
  const patch = (isUsageRecord ? parseCodexTokenUsage(payload.usage ?? info.usage, window, model) : undefined)
    ?? parseCodexTokenUsage(info.last_token_usage, window, model)
  if (!patch) return
  if (isTokenCount) {
    // Native compaction refreshes TokenCount with a local estimate and zero token breakdowns.
    if (isCodexContextEstimate(patch)) return
    // Rate-limit refreshes can repeat the previous call, including across resumes.
    const fingerprint = JSON.stringify([patch, nonNeg(isRecord(info.total_token_usage) ? info.total_token_usage.total_tokens : undefined)])
    if (fingerprint === state.lastLegacyUsage) return
    state.lastLegacyUsage = fingerprint
  }
  state.pendingCompactionMarker = undefined
  // A new patch identifies a newly measured step even when its counters match the last step.
  state.patch = state.compactions > 0 ? { ...patch, compactions: state.compactions } : patch
}

export function isCodexContextEstimate(patch: ContextUsagePatch): boolean {
  return (patch.usedTokens ?? 0) > 0 && patch.inputTokens === 0 && patch.outputTokens === 0
}

export function parseCodexTokenUsage(usage: unknown, window: unknown, model?: string): ContextUsagePatch | undefined {
  if (!isRecord(usage)) return
  const inputTokens = nonNeg(usage.inputTokens) ?? nonNeg(usage.input_tokens)
  const cacheReadTokens = nonNeg(usage.cachedInputTokens) ?? nonNeg(usage.cached_input_tokens)
  const cacheWriteTokens = nonNeg(usage.cacheWriteInputTokens) ?? nonNeg(usage.cache_write_input_tokens)
  const outputTokens = nonNeg(usage.outputTokens) ?? nonNeg(usage.output_tokens)
  const reasoningTokens = nonNeg(usage.reasoningOutputTokens) ?? nonNeg(usage.reasoning_output_tokens)
  const reportedTotal = nonNeg(usage.totalTokens) ?? nonNeg(usage.total_tokens)
  const derivedTotal = inputTokens !== undefined || outputTokens !== undefined
    ? (inputTokens ?? 0) + (outputTokens ?? 0)
    : undefined
  const usedTokens = reportedTotal ?? derivedTotal
  if (usedTokens === undefined) return
  const maxTokens = positive(window)

  return {
    usedTokens,
    ...(maxTokens !== undefined ? { maxTokens, maxTokensSource: 'provider' as const } : {}),
    ...(model ? { model } : {}),
    // Codex 的 input_tokens 已含缓存读，不能与 cacheReadTokens 重复求和
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {})
  }
}

/**
 * 解析整段 JSONL（smoke 直连固化）：返回最新单步上下文 + 累计压缩次数；
 * 无 token_count 且无压缩记录时返回 null。
 */
export function parseCodexSessionLines(lines: Iterable<string>): ContextUsagePatch | null {
  const state = createScanState()
  for (const line of lines) applyCodexLine(line, state)
  return state.patch
}

/** 增量读取缓存（可跨调用复用；不传时按文件路径走模块级缓存） */
export interface CodexContextReadCache {
  file?: string
  size: number
  mtimeMs: number
  offset: number
  carry: string
  state: CodexScanState
}

export function createCodexContextReadCache(): CodexContextReadCache {
  return { size: 0, mtimeMs: -1, offset: 0, carry: '', state: createScanState() }
}

const defaultCaches = new Map<string, CodexContextReadCache>()

function resetReadCache(cache: CodexContextReadCache): void {
  cache.size = 0
  cache.mtimeMs = -1
  cache.offset = 0
  cache.carry = ''
  cache.state = createScanState()
}

/**
 * 读取某会话当前的上下文占用快照。文件/目录缺失、半行 JSON、会话 id 非法都安全返回
 * `{ patch: null }`；同一文件 size+mtimeMs 未变时直接复用上次结果。
 */
export function readCodexContextUsage(sessionId: string, cache?: CodexContextReadCache): { patch: ContextUsagePatch | null } {
  const file = findCodexSessionFile(sessionId)
  if (!file) return { patch: null }
  let target = cache
  if (!target) {
    target = defaultCaches.get(file)
    if (!target) {
      target = createCodexContextReadCache()
      defaultCaches.set(file, target)
    }
  }
  if (target.file && target.file !== file) resetReadCache(target)
  target.file = file
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    return { patch: null }
  }
  if (stat.size === target.size && stat.mtimeMs === target.mtimeMs) {
    return { patch: target.state.patch }
  }
  // 文件被替换/截断（同会话换 rollout 文件）：从头重建
  if (stat.size < target.offset) resetReadCache(target)
  const start = target.offset
  const length = stat.size - start
  if (length > 0) {
    let chunk = ''
    try {
      const fd = fs.openSync(file, 'r')
      try {
        const buffer = Buffer.allocUnsafe(length)
        const read = fs.readSync(fd, buffer, 0, length, start)
        target.offset = start + read
        chunk = buffer.subarray(0, read).toString('utf8')
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return { patch: target.state.patch }
    }
    const text = target.carry + chunk
    const lines = text.split('\n')
    target.carry = lines.pop() ?? ''
    for (const line of lines) applyCodexLine(line, target.state)
    // 末行没有换行时，完整 JSON 也先消费掉（下次追加新行不会重复解析它）
    const trailing = target.carry.trim()
    if (trailing) {
      try {
        JSON.parse(trailing)
        target.carry = ''
        applyCodexLine(trailing, target.state)
      } catch {}
    }
  }
  target.size = target.offset === stat.size ? stat.size : -1
  target.mtimeMs = stat.mtimeMs
  return { patch: target.state.patch }
}
