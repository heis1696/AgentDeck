// 工具参数解析与分页。
import { isThinkingLevel, type ThinkingLevel } from '../../shared/types'
import { WRITE_SCOPE_MAX_ITEMS, normalizeWriteScope } from '../../shared/write-scope'

export const MAX_REPORT_CHUNK_CHARS = 32_000

export const DEFAULT_REPORT_CHUNK_CHARS = 8_000

export const WRITE_SCOPE_ITEM_MAX_LENGTH = 200

const MAX_RECEIPT_WARNINGS = 5

export function readWindow(args: Record<string, unknown>) {
  const offset = typeof args.offset === 'number' && Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : 0
  const rawLimit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? args.limit : DEFAULT_REPORT_CHUNK_CHARS
  return { offset, limit: Math.max(200, Math.min(MAX_REPORT_CHUNK_CHARS, rawLimit)) }
}

export function readTextPage(text: string, req: { offset?: number; limit?: number }) {
  const { offset, limit } = readWindow(req)
  const content = text.slice(offset, offset + limit)
  const nextOffset = offset + content.length
  const hasMore = nextOffset < text.length
  return { totalChars: text.length, offset, returnedChars: content.length, hasMore, ...(hasMore ? { nextOffset } : {}), content }
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

export function parseSparseArg(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (Array.isArray(raw)) {
    const items = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    return items.length ? items.join(',') : undefined
  }
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  return undefined
}

export function parseThinkingArg(raw: unknown): { thinking?: ThinkingLevel; invalidThinking?: string } {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  const lower = raw.trim().toLowerCase()
  if (isThinkingLevel(lower)) return { thinking: lower }
  return { invalidThinking: raw.trim().slice(0, 40) }
}

export function parseWriteScopeArg(
  raw: unknown,
  fieldName: 'writeScope' | 'leaderWriteScope'
): { entries?: string[]; warnings: string[] } {
  if (raw === undefined) return { warnings: [] }
  if (!Array.isArray(raw)) {
    return { warnings: [`范围预警：${fieldName} 必须为字符串数组，已忽略。`] }
  }
  if (raw.length === 0) return { warnings: [] }
  const candidates: unknown[] = []
  const tooLongSamples: string[] = []
  let tooLongCount = 0
  for (const item of raw) {
    if (typeof item === 'string' && item.length > WRITE_SCOPE_ITEM_MAX_LENGTH) {
      tooLongCount++
      if (tooLongSamples.length < 3) tooLongSamples.push(`${item.slice(0, 24)}…`)
      continue
    }
    candidates.push(item)
  }
  const normalized = normalizeWriteScope(candidates, { maxItems: WRITE_SCOPE_MAX_ITEMS })
  const warnings: string[] = []
  const invalidCount = normalized.rejected.length + tooLongCount
  if (invalidCount > 0) {
    const samples = [
      ...normalized.rejected.slice(0, 3).map((r) => (r.raw.length > 32 ? `${r.raw.slice(0, 32)}…` : r.raw)),
      ...tooLongSamples
    ].slice(0, 3)
    const sampleText = samples.length ? `（如：${samples.join('、')}）` : ''
    warnings.push(`范围预警：${fieldName} 已忽略 ${invalidCount} 条非法项${sampleText}。`)
  }
  if (normalized.truncated > 0) {
    warnings.push(`范围预警：${fieldName} 超过上限 ${WRITE_SCOPE_MAX_ITEMS} 项，已截断后 ${normalized.truncated} 项。`)
  }
  return {
    ...(normalized.entries.length > 0 ? { entries: normalized.entries } : {}),
    warnings
  }
}

export function mergeReceiptWarnings(...lists: Array<readonly string[] | undefined>): string[] | undefined {
  const out: string[] = []
  for (const list of lists) {
    if (!list?.length) continue
    for (const item of list) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || out.includes(trimmed)) continue
      out.push(trimmed)
    }
  }
  if (out.length === 0) return undefined
  if (out.length <= MAX_RECEIPT_WARNINGS) return out
  const overflow = out.length - (MAX_RECEIPT_WARNINGS - 1)
  return [...out.slice(0, MAX_RECEIPT_WARNINGS - 1), `另 ${overflow} 条预警已省略`]
}
