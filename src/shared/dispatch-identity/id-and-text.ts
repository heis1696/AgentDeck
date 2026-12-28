// 纯文本与标识工具：基础校验、文案裁剪、UTF-8 字节统计与各类 ID 生成。

import type { TaskEvent } from '../types'
import type { DispatchIdentityPrefix, RequestSpanStamp } from './types'
import {
  DISPATCH_PROMPT_EXCERPT_MAX_CHARS,
  REQUEST_SPAN_ID_PREFIX,
  DISPATCH_BATCH_ID_PREFIX,
  DISPATCH_ID_PREFIX,
  SEGMENT_ID_PREFIX,
} from './types'

// ---- 内部基础工具 ----

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}
export function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}
export function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}
export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}
/** 将文本压成单行并按码点钳制字数，避免截断代理对 */
export function clampDispatchText(raw: string | undefined, maxChars: number): string {
  if (typeof raw !== 'string' || maxChars <= 0) return ''
  const singleLine = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!singleLine) return ''
  const chars = Array.from(singleLine)
  if (chars.length <= maxChars) return singleLine
  return chars.slice(0, maxChars).join('').trim()
}
/** 生成单行、40 字内的派单正文摘录 */
export function makePromptExcerpt(prompt: string, maxChars = DISPATCH_PROMPT_EXCERPT_MAX_CHARS): string {
  return clampDispatchText(prompt, maxChars)
}
const sharedTextEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null
/** 计算字符串的 UTF-8 字节数（零 Node 依赖，main/renderer 共用） */
export function utf8ByteLength(text: string): number {
  if (sharedTextEncoder) return sharedTextEncoder.encode(text).byteLength
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else bytes += 3
  }
  return bytes
}
// ---- user 事件戳提取 ----

/** 从 TaskEvent(kind='user') 的 data.requestSpan 安全提取跨度戳；形状不合法返回 null */
export function extractRequestSpanStamp(event: Pick<TaskEvent, 'kind' | 'data'> | null | undefined): RequestSpanStamp | null {
  if (!event || event.kind !== 'user') return null
  if (!isPlainObject(event.data)) return null
  const raw = event.data.requestSpan
  if (!isPlainObject(raw)) return null
  const id = nonEmptyString(raw.id)
  if (!id) return null
  if (raw.opened !== undefined && typeof raw.opened !== 'boolean') return null
  if (raw.leaderCapable !== undefined && typeof raw.leaderCapable !== 'boolean') return null
  return {
    id,
    ...(raw.opened === true ? { opened: true as const } : {}),
    ...(raw.leaderCapable === true ? { leaderCapable: true as const } : {})
  }
}
// ---- renderer 安全的标识生成与 segmentId 派生 ----

export interface DispatchIdGeneratorOptions {
  /** 可选时间戳（ms）；用于确定性测试，缺省取 Date.now() */
  now?: number
  /** 可选随机字节源；缺省优先使用 globalThis.crypto.getRandomValues，最终回落 Math.random */
  randomBytes?: (length: number) => Uint8Array
}
/**
 * 生成带前缀的身份标识（`rsp_` / `bat_` / `dsp_`）。
 * 随机源选择：优先调用方注入的 `randomBytes`，其次使用 Web Crypto `globalThis.crypto.getRandomValues`
 * （浏览器渲染层与 Node 19+ 均原生可用、零 `node:crypto` 依赖），极端受限环境回落 `Math.random`。
 */
export function generateDispatchIdentityId(
  prefix: DispatchIdentityPrefix,
  options: DispatchIdGeneratorOptions = {}
): string {
  const tsNum = isNonNegativeFinite(options.now) ? Math.floor(options.now) : Date.now()
  const ts = tsNum.toString(36)
  const bytes = new Uint8Array(6)
  if (options.randomBytes) {
    const supplied = options.randomBytes(bytes.length)
    bytes.set(supplied.subarray(0, bytes.length))
  } else if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  let hex = ''
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0')
  return `${prefix}${ts}_${hex}`
}
export function createRequestSpanId(options?: DispatchIdGeneratorOptions): string {
  return generateDispatchIdentityId(REQUEST_SPAN_ID_PREFIX, options)
}
export function createDispatchBatchId(options?: DispatchIdGeneratorOptions): string {
  return generateDispatchIdentityId(DISPATCH_BATCH_ID_PREFIX, options)
}
export function createDispatchId(options?: DispatchIdGeneratorOptions): string {
  return generateDispatchIdentityId(DISPATCH_ID_PREFIX, options)
}
/** 确定性派生阶段标识：`seg_<本阶段顶层 Task id>` */
export function deriveSegmentId(stageTopTaskId: string): string {
  const trimmed = nonEmptyString(stageTopTaskId)
  if (!trimmed) throw new Error('stageTopTaskId must be a non-empty string')
  return `${SEGMENT_ID_PREFIX}${trimmed}`
}
