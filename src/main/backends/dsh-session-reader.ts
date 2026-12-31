// DeepSeek Harness 会话落盘读取（纯 Node，零 Electron 依赖）。
// dsh 以 `<sessionsRoot>/<project>/<sessionId>/session.jsonl.zstd` 落盘（zstd 多帧追加），
// 每帧解压后是 NDJSON：
//   - `request/context`：`data.model` + `data.contextWindow`（provider 直报窗口）；
//   - `assistant/message`：`data.usage` 为**最新单步**用量。DSH 实测 `inputTokens`
//     不含 `cacheReadTokens`（两者需相加才是契约里的"总输入"）；
//   - 压缩记录：legacy 0.1.x 类型名里含 `compact` 的一条即一次；官方 0.4.x 一次压缩写
//     `{compaction/start, compaction/summary, compaction/end}` 三条，须按 start/end 配对
//     去重计数，`end` 带 error 记失败、文件末尾未闭合的 start 标压缩进行中。
//   - 会话落盘根：legacy/共享目录为 ~/.agentdeck/dsh-sessions（AGENTDECK_DSH_SESSIONS_ROOT
//     可覆盖）；官方 profile 会话默认在 ~/.dsh/sessions（profileMode: true 时缺省查这里）。
// Electron 33 内置 Node 20 没有 node:zlib zstd；此时单飞起系统 Node 只读解压（5s 超时）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { execFile, spawnSync } from 'node:child_process'
import { findSystemNode } from './cli-locator'
import type { ContextUsagePatch } from '../../shared/types'

const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,160}$/

export function isSafeDshSessionId(sessionId: string): boolean {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return false
  return sessionId !== '.' && sessionId !== '..'
}

/** 会话文件路径缓存（正命中才缓存；文件消失时自动重扫） */
const sessionFileCache = new Map<string, string>()

/** 定位 dsh 会话文件：兼容 `<root>/<project>/<id>/session.jsonl.zstd` 与 `<root>/<id>/session.jsonl.zstd` */
export function findDshSessionFile(sessionId: string, sessionsRoot?: string): string | null {
  if (!isSafeDshSessionId(sessionId)) return null
  const root = sessionsRoot || process.env.AGENTDECK_DSH_SESSIONS_ROOT || path.join(os.homedir(), '.agentdeck', 'dsh-sessions')
  const cacheKey = `${root}\u0000${sessionId}`
  const cached = sessionFileCache.get(cacheKey)
  if (cached) {
    try {
      if (fs.existsSync(cached)) return cached
    } catch {}
    sessionFileCache.delete(cacheKey)
  }
  const direct = path.join(root, sessionId, 'session.jsonl.zstd')
  try {
    if (fs.existsSync(direct)) {
      sessionFileCache.set(cacheKey, direct)
      return direct
    }
  } catch {}
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(root, entry.name, sessionId, 'session.jsonl.zstd')
    try {
      if (!fs.existsSync(candidate)) continue
    } catch {
      continue
    }
    sessionFileCache.set(cacheKey, candidate)
    return candidate
  }
  return null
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

/**
 * 自动压缩触发阈值（smoke 直连固化）：官方 0.4.x 公式为 `floor(min(W × 0.9, W − 32768))`；
 * legacy 0.1.x 保持「窗口 × 0.8」（对齐旧 dsh-acp.ts 组合里 compaction-basic.thresholdRatio = 0.8）。
 */
export function dshAutoCompactThreshold(contextWindow: number, profileMode?: boolean): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0
  if (profileMode === true) return Math.max(0, Math.floor(Math.min(contextWindow * 0.9, contextWindow - 32_768)))
  return Math.round(contextWindow * 0.8)
}

/** 一次解析出的完整快照：上下文增量 + 压缩进行中标记 + 最近一次压缩失败原因 */
export interface DshSessionSnapshot {
  patch: ContextUsagePatch | null
  /** 文件末尾仍有未关闭的 compaction/start：压缩进行中 */
  compacting: boolean
  /** 最近一条带 error 的 compaction/end 的错误信息（成功压缩不清除它） */
  lastCompactionError: string | null
}

const EMPTY_DSH_SNAPSHOT: DshSessionSnapshot = { patch: null, compacting: false, lastCompactionError: null }

/** compaction/end 的 data.error 提取（字符串或 {message,code} 对象，无则 null） */
function dshCompactionError(data: Record<string, unknown>): string | null {
  const raw = data.error ?? data.errorMessage
  if (typeof raw === 'string') return raw.trim() ? raw.trim().slice(0, 300) : null
  if (isRecord(raw)) {
    const message = raw.message ?? raw.code
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 300)
    try { return JSON.stringify(raw).slice(0, 300) } catch { return null }
  }
  return null
}

/**
 * 解析解压后的 NDJSON 快照（smoke 直连固化）：除上下文增量外，还精确配对压缩记录——
 * 官方 0.4.x 一次压缩写 `{compaction/start, compaction/summary, compaction/end}` 三条，
 * 不得按含 compact 的类型名重复数成 3 次；`compaction/end` 带 error 记失败不记成功；
 * 文件末尾仍有未闭合 `compaction/start` 时标 `compacting: true`（兼容旧夹具：孤立 start
 * 仍计入 compactions，但配对成功 end 后总数不重复加）。
 */
export function parseDshSessionSnapshot(text: string, opts?: { profileMode?: boolean }): DshSessionSnapshot {
  if (typeof text !== 'string' || !text.trim()) return { ...EMPTY_DSH_SNAPSHOT }
  let model: string | undefined
  let contextWindow: number | undefined
  let usedTokens: number | undefined
  let inputTokens: number | undefined
  let cacheReadTokens: number | undefined
  let outputTokens: number | undefined
  let reasoningTokens: number | undefined
  let compactions = 0
  let lastCompactionError: string | null = null
  // 进行中的压缩登记：有 compactionId 按 id 配对，否则按开放栈（后进先出）配对
  const openStarts: string[] = []
  let anonSeq = 0

  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    const type = typeof parsed.type === 'string' ? parsed.type : ''
    const data = isRecord(parsed.data) ? parsed.data : {}

    // 压缩记录精确配对（0.4.x 三条一组）；其余未知含 compact 的类型按原逻辑 +1
    const lower = type.toLowerCase()
    if (lower === 'compaction/start') {
      const id = typeof data.compactionId === 'string' && data.compactionId ? data.compactionId : `#anon-${++anonSeq}`
      openStarts.push(id)
      continue
    }
    if (lower === 'compaction/end') {
      const id = typeof data.compactionId === 'string' ? data.compactionId : ''
      const openIdx = id ? openStarts.indexOf(id) : openStarts.length - 1
      if (openIdx >= 0) openStarts.splice(openIdx, 1)
      const error = dshCompactionError(data)
      if (error) lastCompactionError = error
      else compactions += 1
      continue
    }
    if (lower === 'compaction/summary' || lower === 'compaction/prune') {
      // 有活跃 start 则归属同一次压缩不重复加数；孤立出现按历史压缩补计 1
      if (openStarts.length === 0) compactions += 1
      continue
    }
    if (lower.includes('compact')) compactions += 1

    if (type === 'request/context') {
      if (typeof data.model === 'string' && data.model.trim()) model = data.model.trim()
      const window = positive(data.contextWindow)
      if (window !== undefined) contextWindow = window
      continue
    }

    if (type === 'assistant/message') {
      const usage = isRecord(data.usage) ? data.usage : null
      if (!usage) continue
      const input = nonNeg(usage.inputTokens)
      const cacheRead = nonNeg(usage.cacheReadTokens)
      const output = nonNeg(usage.outputTokens)
      if (input === undefined && cacheRead === undefined && output === undefined) continue
      // DSH 的 inputTokens 不含 cacheReadTokens：契约的总输入要相加
      const totalInput = (input ?? 0) + (cacheRead ?? 0)
      usedTokens = totalInput + (output ?? 0)
      inputTokens = totalInput
      cacheReadTokens = cacheRead
      outputTokens = output
      reasoningTokens = nonNeg(usage.reasoningTokens)
    }
  }

  // 文件末尾仍有未关闭的 compaction/start：压缩进行中；孤立 start 仍计入压缩次数（兼容旧夹具）
  const compacting = openStarts.length > 0
  compactions += openStarts.length

  const patch: ContextUsagePatch = {
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(contextWindow !== undefined
      ? {
          maxTokens: contextWindow,
          maxTokensSource: 'provider' as const,
          autoCompactThresholdTokens: dshAutoCompactThreshold(contextWindow, opts?.profileMode)
        }
      : {}),
    ...(model ? { model } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(compactions > 0 ? { compactions } : {})
  }
  return { patch: Object.keys(patch).length ? patch : null, compacting, lastCompactionError }
}

/**
 * 解析解压后的 NDJSON（smoke 直连固化）：返回最新单步上下文、窗口上限与自动压缩阈值、
 * 累计压缩次数。无 usage、无窗口、无压缩记录时返回 null。
 */
export function parseDshSessionLines(text: string, opts?: { profileMode?: boolean }): ContextUsagePatch | null {
  return parseDshSessionSnapshot(text, opts).patch
}

type NativeZstd = {
  zstdDecompressSync?: (buffer: Buffer, options?: Record<string, unknown>) => unknown
}

function hasNativeZstd(): boolean {
  return typeof (zlib as unknown as NativeZstd).zstdDecompressSync === 'function'
}

/** 进程内多帧解压（同 billing-native.cjs 帧循环）；无原生 zstd 或坏帧时抛错 */
function decompressNativeZstd(buffer: Buffer): string {
  const decompress = (zlib as unknown as NativeZstd).zstdDecompressSync
  if (typeof decompress !== 'function') throw new Error('node:zlib 无原生 zstd')
  let frames = buffer
  let out = ''
  while (frames.length) {
    const frame = decompress.call(zlib, frames, { info: true, maxOutputLength: 64 * 1024 * 1024 }) as
      | { buffer?: Buffer; engine?: { bytesWritten?: number } }
      | undefined
    const bytes = frame?.engine?.bytesWritten ?? 0
    if (!bytes || !Buffer.isBuffer(frame?.buffer)) throw new Error('Invalid zstd frame')
    out += frame.buffer.toString('utf8')
    frames = frames.subarray(bytes)
  }
  return out
}

/** 系统 Node 只读解压脚本（stdout 仅输出解压文本，失败非零退出） */
const SYSTEM_NODE_ZSTD_SCRIPT = `
const fs = require('node:fs')
const zlib = require('node:zlib')
let frames = fs.readFileSync(process.argv[1])
let out = ''
while (frames.length) {
  const frame = zlib.zstdDecompressSync(frames, { info: true, maxOutputLength: 64 * 1024 * 1024 })
  if (!frame || !frame.engine || !frame.engine.bytesWritten) throw new Error('Invalid zstd frame')
  out += frame.buffer.toString('utf8')
  frames = frames.subarray(frame.engine.bytesWritten)
}
process.stdout.write(out)
`

function decompressWithSystemNode(file: string, nodePath?: string): string | null {
  const node = nodePath && fs.existsSync(nodePath) ? nodePath : findSystemNode()
  if (!node) return null
  const env = { ...process.env }
  if (node === process.execPath && !/^node(?:\.exe)?$/i.test(path.basename(node))) env.ELECTRON_RUN_AS_NODE = '1'
  const result = spawnSync(node, ['-e', SYSTEM_NODE_ZSTD_SCRIPT, file], {
    timeout: 5_000,
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env
  })
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null
  return result.stdout
}

/** 异步系统 Node 只读解压（Electron 33 主进程轮询专用：不阻塞事件循环） */
function decompressWithSystemNodeAsync(file: string, nodePath?: string): Promise<string | null> {
  const node = nodePath && fs.existsSync(nodePath) ? nodePath : findSystemNode()
  if (!node) return Promise.resolve(null)
  const env = { ...process.env }
  if (node === process.execPath && !/^node(?:\.exe)?$/i.test(path.basename(node))) env.ELECTRON_RUN_AS_NODE = '1'
  return new Promise((resolve) => {
    execFile(
      node,
      ['-e', SYSTEM_NODE_ZSTD_SCRIPT, file],
      { timeout: 5_000, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') resolve(null)
        else resolve(stdout)
      }
    )
  })
}

interface DshReadCache {
  size: number
  mtimeMs: number
  snapshot: DshSessionSnapshot
}

const readCaches = new Map<string, DshReadCache>()
const inflightAsyncReads = new Map<string, Promise<DshSessionSnapshot>>()

export interface DshContextReadOptions {
  /** 会话落盘根（缺省 AGENTDECK_DSH_SESSIONS_ROOT，再缺省 ~/.agentdeck/dsh-sessions） */
  sessionsRoot?: string
  /** 系统 Node 路径（Electron 运行时用 acp.node） */
  nodePath?: string
  /** 强制走系统 Node 只读解压（测试用；Electron 33 内置 Node 20 天然没有 zstd） */
  forceSystemNode?: boolean
  /** 官方 0.4+ profile 模式：未显式传根、也未设 AGENTDECK_DSH_SESSIONS_ROOT 时查 ~/.dsh/sessions；阈值按 0.4.x 公式 */
  profileMode?: boolean
}

/** 读取根解析：显式传入优先；profile 模式且未设环境变量时用官方 ~/.dsh/sessions */
function resolveDshReadRoot(opts?: DshContextReadOptions): string | undefined {
  if (opts?.sessionsRoot) return opts.sessionsRoot
  if (opts?.profileMode === true && !process.env.AGENTDECK_DSH_SESSIONS_ROOT) {
    return path.join(os.homedir(), '.dsh', 'sessions')
  }
  return undefined
}

/** 同步读取快照核心：文件/解压不可用时返回 null（缓存按 size + mtimeMs 复用） */
function resolveDshSnapshotSync(sessionId: string, opts?: DshContextReadOptions): DshSessionSnapshot | null {
  const file = findDshSessionFile(sessionId, resolveDshReadRoot(opts))
  if (!file) return null
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    return null
  }
  const cached = readCaches.get(file)
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.snapshot

  let text: string | null
  try {
    text = opts?.forceSystemNode || !hasNativeZstd()
      ? decompressWithSystemNode(file, opts?.nodePath)
      : decompressNativeZstd(fs.readFileSync(file))
  } catch {
    return null
  }
  if (text === null) return null
  const snapshot = parseDshSessionSnapshot(text, { profileMode: opts?.profileMode })
  readCaches.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, snapshot })
  return snapshot
}

/**
 * 读取某 dsh 会话当前的上下文占用快照。按文件 size + mtimeMs 缓存，未变化直接复用；
 * 目录/文件缺失、解压失败、会话 id 非法都安全返回 `{ patch: null }`。
 */
export function readDshContextUsage(sessionId: string, opts?: DshContextReadOptions): { patch: ContextUsagePatch | null } {
  return { patch: resolveDshSnapshotSync(sessionId, opts)?.patch ?? null }
}

/** 同步读取完整快照（含压缩进行中标记与最近失败原因）；无数据时返回空快照 */
export function readDshSessionSnapshot(sessionId: string, opts?: DshContextReadOptions): DshSessionSnapshot {
  return resolveDshSnapshotSync(sessionId, opts) ?? { ...EMPTY_DSH_SNAPSHOT }
}

/** 异步读取完整快照（主进程定时轮询首选），返回上下文增量 */
export async function readDshContextUsageAsync(sessionId: string, opts?: DshContextReadOptions): Promise<{ patch: ContextUsagePatch | null }> {
  const snapshot = await readDshSessionSnapshotAsync(sessionId, opts)
  return { patch: snapshot.patch }
}

/**
 * 异步非阻塞读取 dsh 会话快照（含压缩生命周期）：原生 zstd 路径直接进程内完成；
 * Electron Node 20 回退路径走异步 execFile + 同文件单飞去重，避免每 3 秒阻塞主进程 UI 事件循环。
 */
export async function readDshSessionSnapshotAsync(sessionId: string, opts?: DshContextReadOptions): Promise<DshSessionSnapshot> {
  const file = findDshSessionFile(sessionId, resolveDshReadRoot(opts))
  if (!file) return { ...EMPTY_DSH_SNAPSHOT }
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    return { ...EMPTY_DSH_SNAPSHOT }
  }
  const cached = readCaches.get(file)
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.snapshot

  if (!opts?.forceSystemNode && hasNativeZstd()) {
    try {
      const text = decompressNativeZstd(fs.readFileSync(file))
      const snapshot = parseDshSessionSnapshot(text, { profileMode: opts?.profileMode })
      readCaches.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, snapshot })
      return snapshot
    } catch {
      return { ...EMPTY_DSH_SNAPSHOT }
    }
  }

  const inflight = inflightAsyncReads.get(file)
  if (inflight) return inflight
  let work!: Promise<DshSessionSnapshot>
  work = (async (): Promise<DshSessionSnapshot> => {
    try {
      const text = await decompressWithSystemNodeAsync(file, opts?.nodePath)
      if (text === null) return { ...EMPTY_DSH_SNAPSHOT }
      const snapshot = parseDshSessionSnapshot(text, { profileMode: opts?.profileMode })
      readCaches.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, snapshot })
      return snapshot
    } catch {
      return { ...EMPTY_DSH_SNAPSHOT }
    } finally {
      if (inflightAsyncReads.get(file) === work) inflightAsyncReads.delete(file)
    }
  })()
  inflightAsyncReads.set(file, work)
  return work
}
