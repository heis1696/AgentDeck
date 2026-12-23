import type {
  MeetingChairResponse,
  MeetingMinutes,
  MeetingTurnDetail,
  MeetingUsageSummary
} from '../../../../shared/meeting'

type SpeechTurnInput = Pick<MeetingTurnDetail, 'purpose' | 'phase' | 'status' | 'body' | 'summary' | 'error'>

interface ParsedOpening {
  kind: 'opening'
  position: string
  blocking: string[]
  suggestions: string[]
}

interface ParsedRebuttal {
  kind: 'rebuttal'
  responses: Array<{ id: string; verdict: 'accept' | 'hold'; reason: string }>
}

interface ParsedTriageOrVerdict {
  kind: 'triage_or_verdict'
  headline: string
  consensus: string[]
  disputes: string[]
  suggestions: string[]
}

type ParsedProtocolBlock = ParsedOpening | ParsedRebuttal | ParsedTriageOrVerdict

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function asStringArray(raw: unknown): string[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string')) return null
  return raw.map((item) => item.trim()).filter(Boolean)
}

function matchOpeningProtocol(value: unknown): ParsedOpening | null {
  if (!isPlainObject(value)) return null
  if (typeof value.position !== 'string') return null
  const keys = Object.keys(value)
  if (!keys.every((key) => key === 'position' || key === 'blocking' || key === 'suggestions')) return null
  const blocking = asStringArray(value.blocking)
  const suggestions = asStringArray(value.suggestions)
  if (blocking === null || suggestions === null) return null
  return { kind: 'opening', position: value.position.trim(), blocking, suggestions }
}

function matchRebuttalProtocol(value: unknown): ParsedRebuttal | null {
  if (!isPlainObject(value) || !Array.isArray(value.responses)) return null
  const keys = Object.keys(value)
  if (!keys.every((key) => key === 'responses')) return null
  const responses: ParsedRebuttal['responses'] = []
  for (const item of value.responses) {
    if (!isPlainObject(item)) return null
    if (typeof item.id !== 'string' || typeof item.reason !== 'string') return null
    if (item.verdict !== 'accept' && item.verdict !== 'hold') return null
    const id = item.id.trim()
    if (!id) return null
    responses.push({ id, verdict: item.verdict, reason: item.reason.trim() })
  }
  return { kind: 'rebuttal', responses }
}

const TRIAGE_VERDICT_KEYS = new Set([
  'headline',
  'consensus',
  'disputes',
  'suggestions',
  'actionItems',
  'openQuestions',
  'chairResponses'
])

function matchTriageOrVerdictProtocol(value: unknown): ParsedTriageOrVerdict | null {
  if (!isPlainObject(value) || typeof value.headline !== 'string') return null
  const keys = Object.keys(value)
  if (!keys.every((key) => TRIAGE_VERDICT_KEYS.has(key))) return null
  if (keys.length === 1) return null

  const consensus: string[] = []
  if (value.consensus !== undefined) {
    if (!Array.isArray(value.consensus)) return null
    for (const item of value.consensus) {
      if (typeof item === 'string') {
        const text = item.trim()
        if (text) consensus.push(text)
      } else if (isPlainObject(item) && typeof item.text === 'string') {
        const covers = asStringArray(item.covers)
        if (covers === null) return null
        const text = item.text.trim()
        if (text) consensus.push(text)
      } else {
        return null
      }
    }
  }

  const disputes: string[] = []
  if (value.disputes !== undefined) {
    if (!Array.isArray(value.disputes)) return null
    for (const item of value.disputes) {
      if (!isPlainObject(item) || typeof item.question !== 'string' || !Array.isArray(item.positions)) return null
      const q = item.question.trim()
      if (q) disputes.push(q)
    }
  }

  const suggestions = asStringArray(value.suggestions)
  const openQuestions = asStringArray(value.openQuestions)
  if (suggestions === null || openQuestions === null) return null

  if (value.actionItems !== undefined) {
    if (!Array.isArray(value.actionItems)) return null
    for (const item of value.actionItems) {
      if (!isPlainObject(item) || typeof item.title !== 'string' || typeof item.owner !== 'string') return null
      if (asStringArray(item.acceptance) === null) return null
    }
  }

  if (value.chairResponses !== undefined) {
    if (!Array.isArray(value.chairResponses)) return null
    for (const item of value.chairResponses) {
      if (!isPlainObject(item) || typeof item.turnId !== 'string' || typeof item.reason !== 'string') return null
      if (item.verdict !== 'adopted' && item.verdict !== 'declined' && item.verdict !== 'noted') return null
    }
  }

  return { kind: 'triage_or_verdict', headline: value.headline.trim(), consensus, disputes, suggestions }
}

function matchProtocolBlock(rawJson: string): ParsedProtocolBlock | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return null
  }
  return matchOpeningProtocol(parsed)
    ?? matchRebuttalProtocol(parsed)
    ?? matchTriageOrVerdictProtocol(parsed)
}

/** 从末尾配平的 `{...}` 对象逆向定位起始 `{`，严格跟踪 JSON 字符串与转义反斜杠 */
function findTrailingBraceStart(text: string): number {
  const end = text.length - 1
  if (end < 0 || text[end] !== '}') return -1
  let depth = 0
  let inString = false
  for (let i = end; i >= 0; i--) {
    const ch = text[i]
    if (ch === '"') {
      let backslashes = 0
      for (let j = i - 1; j >= 0 && text[j] === '\\'; j--) backslashes++
      if (backslashes % 2 === 0) inString = !inString
      continue
    }
    if (inString) continue
    if (ch === '}') depth++
    else if (ch === '{') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function extractTrailingProtocol(body: string): { stripped: string; protocol: ParsedProtocolBlock } | null {
  const trimmed = body.trimEnd()
  if (!trimmed) return null

  const fenceOpenRe = /(?:^|\r?\n)[ \t]*```json[ \t]*(?:\r?\n|(?=\{))/gi
  const opens = [...trimmed.matchAll(fenceOpenRe)]
  if (opens.length > 0) {
    const last = opens[opens.length - 1]
    const matchStr = last[0]
    const matchStart = last.index ?? 0
    const lineBreakOffset = matchStr.startsWith('\r\n') ? 2 : matchStr.startsWith('\n') ? 1 : 0
    const fenceStart = matchStart + lineBreakOffset
    const bodyStart = matchStart + matchStr.length
    const rest = trimmed.slice(bodyStart)
    const isMultiline = /\r?\n$/.test(matchStr)
    const closeMatch = isMultiline
      ? rest.match(/(?:^|\r?\n)[ \t]*```[ \t]*$/)
      : rest.match(/```[ \t]*$/)
    if (closeMatch && closeMatch.index !== undefined) {
      const jsonRaw = rest.slice(0, closeMatch.index)
      const protocol = matchProtocolBlock(jsonRaw)
      if (protocol) {
        return { stripped: trimmed.slice(0, fenceStart).trimEnd(), protocol }
      }
      return null
    }
  }

  if (trimmed.endsWith('}')) {
    const braceStart = findTrailingBraceStart(trimmed)
    if (braceStart >= 0 && (braceStart === 0 || trimmed[braceStart - 1] !== '`')) {
      const protocol = matchProtocolBlock(trimmed.slice(braceStart))
      if (protocol) {
        return { stripped: trimmed.slice(0, braceStart).trimEnd(), protocol }
      }
    }
  }

  return null
}

function renderProtocolFallback(protocol: ParsedProtocolBlock): string {
  if (protocol.kind === 'opening') {
    const parts: string[] = []
    if (protocol.position) parts.push(`立场：${protocol.position}`)
    if (protocol.blocking.length > 0) {
      parts.push(`阻塞问题：\n${protocol.blocking.map((item) => `- ${item}`).join('\n')}`)
    }
    if (protocol.suggestions.length > 0) {
      parts.push(`建议：\n${protocol.suggestions.map((item) => `- ${item}`).join('\n')}`)
    }
    return parts.join('\n\n') || '已完成独立发言。'
  }
  if (protocol.kind === 'rebuttal') {
    if (!protocol.responses.length) return '已完成分歧回应。'
    return protocol.responses
      .map((item) => `- ${item.id}（${item.verdict === 'accept' ? '接受建议' : '坚持原立场'}）：${item.reason || '未填理由'}`)
      .join('\n')
  }
  const parts: string[] = []
  if (protocol.headline) parts.push(protocol.headline)
  if (protocol.consensus.length > 0) {
    parts.push(`已定事项：\n${protocol.consensus.map((item) => `- ${item}`).join('\n')}`)
  }
  if (protocol.disputes.length > 0) {
    parts.push(`待决分歧：\n${protocol.disputes.map((item) => `- ${item}`).join('\n')}`)
  }
  if (protocol.suggestions.length > 0) {
    parts.push(`建议：\n${protocol.suggestions.map((item) => `- ${item}`).join('\n')}`)
  }
  return parts.join('\n\n') || '已完成会议整理。'
}

function looksLikeMinutesJson(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.startsWith('{') || trimmed.includes('"provenance"') || trimmed.includes('"round"')
}

function formatMinutesTurnBody(turn: SpeechTurnInput): string {
  if (turn.status !== 'done') {
    return turn.error ?? '会议纪要生成未完成。'
  }
  const raw = turn.body?.trim()
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<MeetingMinutes>
      if (isPlainObject(parsed)) {
        const headline = typeof parsed.headline === 'string' ? parsed.headline.trim() : ''
        const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : ''
        const fallbackTitle = turn.summary && !looksLikeMinutesJson(turn.summary) ? turn.summary.trim() : ''
        const title = headline || summary || fallbackTitle || '会议纪要'
        const decisionsCount = Array.isArray(parsed.decisions)
          ? parsed.decisions.filter((item) => typeof item === 'string' && item.trim()).length
          : 0
        const disputesArr = Array.isArray(parsed.disputes) ? parsed.disputes : []
        const openCount = disputesArr.filter((item) => isPlainObject(item) && item.status === 'open').length
        const disputesCount = disputesArr.length
        const actionItemsCount = Array.isArray(parsed.actionItems) ? parsed.actionItems.length : 0
        const stats = [
          `已定 ${decisionsCount} 项`,
          openCount > 0 ? `分歧 ${disputesCount} 项（${openCount} 项待决）` : `分歧 ${disputesCount} 项`,
          `行动项 ${actionItemsCount} 项`
        ].join(' · ')
        return `${title}（${stats}）`
      }
    } catch {
      // 解析失败绝不暴露原始 JSON
    }
  }
  const safeLabel = turn.summary && !looksLikeMinutesJson(turn.summary) ? turn.summary.trim() : ''
  return safeLabel ? `${safeLabel}（完整纪要请在上方结论区查看）` : '会议纪要已生成，请在上方结论区查看详情。'
}

/** 发言正文清洗：隐藏末尾 v2 协议 JSON 与 minutes 原始 JSON，空正文回落可读摘要；普通代码块不误删 */
export function formatMeetingSpeechBody(turn: SpeechTurnInput): string {
  if (turn.purpose === 'minutes') {
    return formatMinutesTurnBody(turn)
  }
  if (turn.status !== 'done') {
    if (turn.status === 'failed') return turn.error ?? '执行失败，本次未发布正式发言。'
    if (turn.status === 'speaking') return '正在生成正式发言。内部调查、工具调用和草稿仅在右侧成员分栏查看。'
    if (turn.status === 'pending') return '准备公开上下文，尚未投递给成员；正式发言还未开始。'
    if (turn.status === 'skipped') return '本次已跳过，没有发布正式发言。'
    return '本次已取消，没有发布正式发言。'
  }
  if (turn.body === undefined) {
    return '完整正文缺失，不能用兼容评论或摘要代替。'
  }
  if (turn.purpose === 'chair') {
    return turn.body
  }
  const extracted = extractTrailingProtocol(turn.body)
  if (!extracted) {
    return turn.body
  }
  if (extracted.stripped.trim()) {
    return extracted.stripped.trim()
  }
  return renderProtocolFallback(extracted.protocol)
}

/** 详情页气泡体解析：保留缺失态与状态提示区分，避免错误原文按 Markdown 渲染 */
export function resolveMeetingTurnBody(turn: SpeechTurnInput): { markdown?: string; text: string; kind: 'missing' | 'state' } {
  if (turn.purpose === 'minutes') {
    if (turn.status === 'done') {
      return { markdown: formatMeetingSpeechBody(turn), text: '', kind: 'state' }
    }
    return { text: formatMeetingSpeechBody(turn), kind: 'state' }
  }
  if (turn.status === 'done') {
    if (turn.body === undefined) {
      return { text: '完整正文缺失，不能用兼容评论或摘要代替。', kind: 'missing' }
    }
    return { markdown: formatMeetingSpeechBody(turn), text: '', kind: 'state' }
  }
  return { text: formatMeetingSpeechBody(turn), kind: 'state' }
}

export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`
  if (n >= 1_000) return `${Number((n / 1_000).toFixed(1))}k`
  return String(Math.round(n))
}

/** 会议累计用量展示；tokensReported === false 时前缀「至少 」，0 或缺省返回 null */
export function formatMeetingTokens(usage?: MeetingUsageSummary | null): string | null {
  if (!usage || !Number.isFinite(usage.totalTokens) || usage.totalTokens <= 0) return null
  const prefix = usage.tokensReported === false ? '至少 ' : ''
  return `${prefix}${formatTokenCount(usage.totalTokens)} tokens`
}

/** 会议累计用时展示：用时 8 分钟 / 用时 45 秒 / 用时 1 小时 5 分（0 或缺省返回 null） */
export function formatMeetingDuration(ms?: number | null): string | null {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return null
  const totalSec = Math.round(ms / 1000)
  if (totalSec <= 0) return '用时 1 秒'
  if (totalSec < 60) return `用时 ${totalSec} 秒`
  const totalMin = Math.round(totalSec / 60)
  if (totalMin < 60) return `用时 ${totalMin} 分钟`
  const hours = Math.floor(totalMin / 60)
  const mins = totalMin % 60
  return mins > 0 ? `用时 ${hours} 小时 ${mins} 分` : `用时 ${hours} 小时`
}

/** 单条发言耗时展示：2 分 10 秒 / 45 秒 */
export function formatSpeechDuration(startedAt?: number, endedAt?: number): string | null {
  if (startedAt === undefined || endedAt === undefined) return null
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt <= startedAt) return null
  const totalSec = Math.max(1, Math.round((endedAt - startedAt) / 1000))
  if (totalSec < 60) return `${totalSec} 秒`
  if (totalSec < 3600) {
    const mins = Math.floor(totalSec / 60)
    const secs = totalSec % 60
    return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`
  }
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  return mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`
}

/** 发言中实时计时器：m:ss（如 1:12、2:03） */
export function formatLiveTimer(startedAt: number, now = Date.now()): string {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now)) return '0:00'
  const totalSec = Math.max(0, Math.floor((now - startedAt) / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}:${String(secs).padStart(2, '0')}`
}

export const CHAIR_RESPONSE_VERDICT_LABEL: Record<MeetingChairResponse['verdict'], string> = {
  adopted: '已采纳',
  declined: '未采纳',
  noted: '已记录',
  unanswered: '尚未回应'
}
