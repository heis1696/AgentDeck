// 团队会议 v2 协议解析与宿主确定性计算（纯函数模块，无 electron 依赖，可被 smoke 直连）。
// 规格见 docs/plan/meeting-v2.md §2、§3、§5。
import {
  MEETING_FOCUS_MAX_CHARS,
  MEETING_MAX_PARTICIPANTS,
  MEETING_MIN_PARTICIPANTS,
  type MeetingBlockingResolution,
  type MeetingChairResponse,
  type MeetingDispute,
  type MeetingMinutes,
  type MeetingParticipant,
  type MeetingRole
} from '../shared/meeting'

export const OPENING_PARSE_FAILED_BLOCKING = '该成员未按格式给出立场，请主持人阅读原文'

export interface OpeningOutput {
  position: string
  blocking: string[]
  suggestions: string[]
}

export interface NumberedBlockingItem {
  id: string
  agentId: string
  agentName: string
  text: string
  turnId?: string
  parseFailed?: boolean
}

export interface TriageConsensusItem {
  text: string
  covers: string[]
}

export interface TriageDisputeDraft {
  question: string
  covers: string[]
  positions: Array<{ agentId: string; stance: string; evidence?: string }>
  recommendation?: string
  consequence?: string
  needsChair?: boolean
}

export interface ProtocolActionItem {
  title: string
  owner: string
  acceptance: string[]
}

export interface ProtocolChairResponse {
  turnId: string
  verdict: 'adopted' | 'declined' | 'noted'
  reason: string
}

export interface TriageOutput {
  headline: string
  consensus: TriageConsensusItem[]
  disputes: TriageDisputeDraft[]
  suggestions: string[]
  actionItems: ProtocolActionItem[]
  openQuestions: string[]
  chairResponses: ProtocolChairResponse[]
}

export interface RebuttalResponseItem {
  id: string
  verdict: 'accept' | 'hold'
  reason: string
}

export interface RebuttalOutput {
  responses: RebuttalResponseItem[]
}

export interface VerdictOutput {
  headline: string
  consensus: string[]
  suggestions: string[]
  actionItems: ProtocolActionItem[]
  openQuestions: string[]
  chairResponses: ProtocolChairResponse[]
}

export interface OpeningLedgerInput {
  agentId: string
  agentName: string
  turnId?: string
  parsed: OpeningOutput | null
}

export interface RebuttalTurnResult {
  turnId?: string
  parsed: RebuttalOutput | null
  failed?: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function parseOptionalStringArray(raw: unknown): string[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string')) return null
  return raw.map((item) => item.trim()).filter(Boolean)
}

function parseOptionalActionItems(raw: unknown): ProtocolActionItem[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return null
  const out: ProtocolActionItem[] = []
  for (const entry of raw) {
    if (!isPlainObject(entry)) return null
    if (typeof entry.title !== 'string' || typeof entry.owner !== 'string') return null
    const acceptance = parseOptionalStringArray(entry.acceptance)
    if (acceptance === null) return null
    const title = entry.title.trim()
    const owner = entry.owner.trim()
    if (!title || !owner) return null
    out.push({ title, owner, acceptance })
  }
  return out
}

function parseOptionalChairResponses(raw: unknown): ProtocolChairResponse[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return null
  const out: ProtocolChairResponse[] = []
  for (const entry of raw) {
    if (!isPlainObject(entry)) return null
    if (typeof entry.turnId !== 'string' || typeof entry.reason !== 'string') return null
    if (entry.verdict !== 'adopted' && entry.verdict !== 'declined' && entry.verdict !== 'noted') return null
    const turnId = entry.turnId.trim()
    if (!turnId) return null
    out.push({ turnId, verdict: entry.verdict, reason: entry.reason.trim() })
  }
  return out
}

/**
 * 提取 JSON 代码块并用严格校验器验证：
 * - 优先识别 ```json ... ``` 围栏块；若最后一个 ```json 未闭合（截断）直接失败；
 * - 最后一个围栏块必须合法且通过校验；若多个围栏块同时通过校验（存在多份候选歧义）按保守拒绝；
 * - 无围栏时退回扫描顶层配平的 `{...}` 对象，要求未截断且恰好 1 份通过校验。
 */
export function extractStructuredJson<T>(text: string, validate: (value: unknown) => T | null): T | null {
  const openRe = /(?:^|\r?\n)[ \t]*```json[ \t]*(?:\r?\n|(?=\{))/gi
  const openMatches = [...text.matchAll(openRe)]
  if (openMatches.length > 0) {
    const blocks: string[] = []
    for (let i = 0; i < openMatches.length; i++) {
      const m = openMatches[i]
      const bodyStart = (m.index ?? 0) + m[0].length
      const rest = text.slice(bodyStart)
      const isMultiline = /\r?\n$/.test(m[0])
      const closeMatch = isMultiline
        ? rest.match(/(?:^|\r?\n)[ \t]*```[ \t]*(?:\r?\n|$)/)
        : rest.match(/```/)
      if (!closeMatch || closeMatch.index === undefined) {
        if (i === openMatches.length - 1) return null
        continue
      }
      blocks.push(rest.slice(0, closeMatch.index))
    }
    if (!blocks.length) return null
    const lastRaw = blocks[blocks.length - 1]
    let lastValid: T | null = null
    try {
      lastValid = validate(JSON.parse(lastRaw))
    } catch {
      return null
    }
    if (lastValid === null) return null
    let validCount = 1
    for (let i = 0; i < blocks.length - 1; i++) {
      try {
        if (validate(JSON.parse(blocks[i])) !== null) validCount++
      } catch {
        // 正文里 earlier 非协议代码片段不影响末尾合法协议块
      }
    }
    return validCount === 1 ? lastValid : null
  }

  const candidates: string[] = []
  let depth = 0
  let start = 0
  let quoted = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quoted = false
      continue
    }
    if (ch === '"' && depth > 0) quoted = true
    else if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}' && depth > 0 && --depth === 0) {
      candidates.push(text.slice(start, i + 1))
    }
  }
  if (depth !== 0) return null
  const valid: T[] = []
  for (const raw of candidates) {
    try {
      const parsed = validate(JSON.parse(raw))
      if (parsed !== null) valid.push(parsed)
    } catch {
      // 忽略正文里非 JSON 花括号片段
    }
  }
  return valid.length === 1 ? valid[0] : null
}

function validateOpening(value: unknown): OpeningOutput | null {
  if (!isPlainObject(value)) return null
  if (typeof value.position !== 'string') return null
  const blocking = parseOptionalStringArray(value.blocking)
  const suggestions = parseOptionalStringArray(value.suggestions)
  if (blocking === null || suggestions === null) return null
  return { position: value.position.trim(), blocking, suggestions }
}

function validateTriage(value: unknown): TriageOutput | null {
  if (!isPlainObject(value)) return null
  if (typeof value.headline !== 'string') return null
  if (value.consensus !== undefined && !Array.isArray(value.consensus)) return null
  const consensus: TriageConsensusItem[] = []
  for (const entry of (value.consensus ?? []) as unknown[]) {
    if (!isPlainObject(entry) || typeof entry.text !== 'string') return null
    const covers = parseOptionalStringArray(entry.covers)
    if (covers === null) return null
    const text = entry.text.trim()
    // 只有 text 非空的共识其 covers 才算数，避免空共识吞掉阻塞意见
    if (text) consensus.push({ text, covers })
  }
  if (value.disputes !== undefined && !Array.isArray(value.disputes)) return null
  const disputes: TriageDisputeDraft[] = []
  for (const entry of (value.disputes ?? []) as unknown[]) {
    if (!isPlainObject(entry) || typeof entry.question !== 'string') return null
    const question = entry.question.trim()
    if (!question) continue
    const covers = parseOptionalStringArray(entry.covers)
    if (covers === null) return null
    if (!Array.isArray(entry.positions)) return null
    const positions: Array<{ agentId: string; stance: string; evidence?: string }> = []
    for (const pos of entry.positions) {
      if (!isPlainObject(pos) || typeof pos.agentId !== 'string' || typeof pos.stance !== 'string') return null
      if (pos.evidence !== undefined && typeof pos.evidence !== 'string') return null
      positions.push({
        agentId: pos.agentId.trim(),
        stance: pos.stance.trim(),
        ...(pos.evidence?.trim() ? { evidence: pos.evidence.trim() } : {})
      })
    }
    if (entry.recommendation !== undefined && typeof entry.recommendation !== 'string') return null
    if (entry.consequence !== undefined && typeof entry.consequence !== 'string') return null
    if (entry.needsChair !== undefined && typeof entry.needsChair !== 'boolean') return null
    disputes.push({
      question,
      covers,
      positions,
      ...(entry.recommendation?.trim() ? { recommendation: entry.recommendation.trim() } : {}),
      ...(entry.consequence?.trim() ? { consequence: entry.consequence.trim() } : {}),
      ...(entry.needsChair !== undefined ? { needsChair: entry.needsChair } : {})
    })
  }
  const suggestions = parseOptionalStringArray(value.suggestions)
  const actionItems = parseOptionalActionItems(value.actionItems)
  const openQuestions = parseOptionalStringArray(value.openQuestions)
  const chairResponses = parseOptionalChairResponses(value.chairResponses)
  if (suggestions === null || actionItems === null || openQuestions === null || chairResponses === null) return null
  return {
    headline: value.headline.trim(),
    consensus,
    disputes,
    suggestions,
    actionItems,
    openQuestions,
    chairResponses
  }
}

function validateRebuttal(value: unknown): RebuttalOutput | null {
  if (!isPlainObject(value) || !Array.isArray(value.responses)) return null
  const responses: RebuttalResponseItem[] = []
  for (const entry of value.responses) {
    if (!isPlainObject(entry)) return null
    if (typeof entry.id !== 'string' || typeof entry.reason !== 'string') return null
    if (entry.verdict !== 'accept' && entry.verdict !== 'hold') return null
    const id = entry.id.trim()
    if (!id) return null
    responses.push({ id, verdict: entry.verdict, reason: entry.reason.trim() })
  }
  return { responses }
}

function validateVerdict(value: unknown): VerdictOutput | null {
  if (!isPlainObject(value)) return null
  if (typeof value.headline !== 'string') return null
  const consensus = parseOptionalStringArray(value.consensus)
  const suggestions = parseOptionalStringArray(value.suggestions)
  const actionItems = parseOptionalActionItems(value.actionItems)
  const openQuestions = parseOptionalStringArray(value.openQuestions)
  const chairResponses = parseOptionalChairResponses(value.chairResponses)
  if (consensus === null || suggestions === null || actionItems === null || openQuestions === null || chairResponses === null) return null
  return {
    headline: value.headline.trim(),
    consensus,
    suggestions,
    actionItems,
    openQuestions,
    chairResponses
  }
}

export function parseOpeningOutput(text: string): OpeningOutput | null {
  return extractStructuredJson(text, validateOpening)
}

export function parseTriageOutput(text: string): TriageOutput | null {
  return extractStructuredJson(text, validateTriage)
}

export function parseRebuttalOutput(text: string): RebuttalOutput | null {
  return extractStructuredJson(text, validateRebuttal)
}

export function parseVerdictOutput(text: string): VerdictOutput | null {
  return extractStructuredJson(text, validateVerdict)
}

export function mergeUniqueStrings(...lists: Array<readonly string[] | undefined>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of lists) {
    if (!list) continue
    for (const raw of list) {
      const value = raw.trim()
      if (!value || seen.has(value)) continue
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

/** 小建议以主持人合并后的为准：非空就替换上一份，空数组才回退到上一份避免丢失。 */
export function selectHostSuggestions(
  hostSuggestions: readonly string[] | undefined,
  fallbackSuggestions: readonly string[] | undefined
): string[] {
  const primary = mergeUniqueStrings(hostSuggestions)
  return primary.length > 0 ? primary : mergeUniqueStrings(fallbackSuggestions)
}

const PAST_OR_FOLLOW_PREFIX_RE = /(?:已|已经|曾|此前|之前|刚|刚刚|早就|按|照|依|遵|落实|执行|采用|采纳|沿用|符合|满足)$/
const DEFER_TO_CHAIR_PATTERNS: readonly RegExp[] = [
  // 显式把决定交给主席/用户/你/您：由主席决定、请用户拍板、交由用户决定、待主席拍板、先请主席确认是否…
  /(?:先)?(?:由|请|待|等|等待|交由|交给|留给|留待|需|需要|须|应由|建议由|建议请)(?:主席|用户|你|您)(?:先|再|来|自行|亲自|最终|直接|只|只需|只需要|根据[^，。；：,\s]{0,8})?(?:拍板|决定|定夺|裁定|裁决|定下|先定|定(?:是否|夺|下|案)|选择|选定|敲定|表态|权衡|取舍|明确(?:是否|要|选|偏好|边界|方向)?|确认(?:是否|要|选|接受|能否|是否接受)|评估是否|判断是否)/g,
  // 主席/用户直接作主语的待决动作：主席先定、主席只需决定、用户拍板、主席决定是否…（避免误判已定/已要求）
  /(?:主席|用户|你|您)(?:先|只需|只需要|只要|来|自行|亲自|最终|需|需要|须|要|应|必须|得)(?:拍板|决定|定夺|裁定|裁决|定下|定|选择|选定|敲定|表态|明确(?:是否|要|选|偏好|边界|方向)?|确认(?:是否|要|选|接受|能否))/g,
  /(?:主席|用户|你|您)(?:拍板|定夺|裁定|裁决|决定是否|确认是否|明确是否|是否接受)/g,
  // 取决于/看/视主席或用户偏好：取决于主席是否…、取决于用户偏好/风险承受…（排除「看用户反馈」）
  /(?:取决于|依赖)(?:主席|你|您|用户(?:的)?(?:偏好|意愿|风险|选择|决定|是否|拍板))/g,
  /(?:看|视|若|如果)(?:主席|你|您)(?:是否|偏好|意愿|接受|同意|不接受|不同意|选择|倾向|希望|决定|愿意|能接受)/g,
  /(?:主席|用户|你|您)尚未(?:明确|决定|确认|拍板)/g
]

/**
 * 宿主兜底判定：主持人未标 needsChair 时，若建议把决定推给主席/用户（如「由主席决定」「请用户拍板」「主席先定」），
 * 宿主按 needsChair 处理；仅提到主席或已有要求（如「主席已要求的格式」「采用主席裁定的方案」「允许用户在设置页切换」）不误判。
 */
export function recommendationDefersToChair(recommendation?: string): boolean {
  const text = recommendation?.trim()
  if (!text) return false
  for (const pattern of DEFER_TO_CHAIR_PATTERNS) {
    pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = pattern.exec(text)) !== null) {
      const before = text.slice(Math.max(0, match.index - 4), match.index)
      if (PAST_OR_FOLLOW_PREFIX_RE.test(before)) continue
      return true
    }
  }
  return false
}

const INTERNAL_ID_CORE = '(?:chair|speech)_(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?=[0-9a-f-]*\\d)[0-9a-f-]{6,}|[0-9a-f]{8,}|\\d+)'
const INTERNAL_ID_TOKEN_RE = new RegExp(
  `(?<![A-Za-z0-9_./\\\\-])${INTERNAL_ID_CORE}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9])`,
  'gi'
)
const SENTINEL = '\uE000'
const CJK_CHAR_RE = /[\u3400-\u9fff]/

function sanitizePlainSegment(segment: string): string {
  INTERNAL_ID_TOKEN_RE.lastIndex = 0
  if (!INTERNAL_ID_TOKEN_RE.test(segment)) return segment
  INTERNAL_ID_TOKEN_RE.lastIndex = 0

  let out = segment.replace(
    new RegExp(`\`\\s*${INTERNAL_ID_CORE}\\s*\``, 'gi'),
    SENTINEL
  )
  out = out.replace(INTERNAL_ID_TOKEN_RE, SENTINEL)

  // 先清理因为移除内部编号而变空的整对括号（绝不误删原本存在的 foo()）
  const emptyBracketPatterns = [
    new RegExp(`（[\\s,，、;；:：/-]*${SENTINEL}(?:[\\s,，、;；:：/-]*${SENTINEL})*[\\s,，、;；:：/-]*）`, 'g'),
    new RegExp(`\\([\\s,，、;；:：/-]*${SENTINEL}(?:[\\s,，、;；:：/-]*${SENTINEL})*[\\s,，、;；:：/-]*\\)`, 'g'),
    new RegExp(`\\[[\\s,，、;；:：/-]*${SENTINEL}(?:[\\s,，、;；:：/-]*${SENTINEL})*[\\s,，、;；:：/-]*\\]`, 'g'),
    new RegExp(`【[\\s,，、;；:：/-]*${SENTINEL}(?:[\\s,，、;；:：/-]*${SENTINEL})*[\\s,，、;；:：/-]*】`, 'g')
  ]
  for (const re of emptyBracketPatterns) out = out.replace(re, SENTINEL)

  // 非空括号内编号位于开头或结尾时，一并清理多余分隔符
  out = out.replace(new RegExp(`([（(\\[【])\\s*${SENTINEL}[\\s,，、;；:：/-]*`, 'g'), '$1')
  out = out.replace(new RegExp(`[\\s,，、;；/-]*${SENTINEL}\\s*([）)\\]】])`, 'g'), '$1')

  // 编号前后的标点与空白收口
  out = out.replace(new RegExp(`[ \\t]*${SENTINEL}[ \\t]*([：，。；！？、）)\\]】])`, 'g'), '$1')
  out = out.replace(new RegExp(`([（(\\[【])[ \\t]*${SENTINEL}[ \\t]*`, 'g'), '$1')

  // 替换剩余哨兵：两侧均为中文或紧贴首尾时不留多余空格，其余情况留单空格避免英文粘连
  out = out.replace(new RegExp(`[ \\t]*${SENTINEL}(?:[ \\t]*${SENTINEL})*[ \\t]*`, 'g'), (match, offset: number, full: string) => {
    const prev = offset > 0 ? full[offset - 1] : ''
    const next = offset + match.length < full.length ? full[offset + match.length] : ''
    if (!prev || !next) return ''
    if (prev === '\n' || next === '\n') return ''
    if (CJK_CHAR_RE.test(prev) && CJK_CHAR_RE.test(next)) return ''
    if (/[：，。；！？、]/.test(prev)) return ''
    return ' '
  })

  return out.replace(/[ \t]{2,}/g, ' ').trim()
}

/**
 * 清理面向用户文案里的内部 turn 编号（chair_xxx / speech_xxx）及其由此产生的空括号：
 * - 不触碰围栏代码块、文件路径/扩展名、普通代码标识符、正常英文与既有函数空括号；
 * - D1 / B1 不做自动替换（仅靠提示词约束）。
 */
export function sanitizeUserFacingText(text: string): string {
  if (!text) return text
  const parts = text.split(/(```[\s\S]*?```)/g)
  if (parts.length === 1) return sanitizePlainSegment(text)
  return parts.map((part, idx) => (idx % 2 === 1 ? part : sanitizePlainSegment(part))).join('').trim()
}

export function sanitizeDisputeForUser(dispute: MeetingDispute): MeetingDispute {
  const copy = structuredClone(dispute)
  const cleanQuestion = sanitizeUserFacingText(copy.question)
  if (cleanQuestion) copy.question = cleanQuestion
  if (copy.recommendation !== undefined) {
    const cleanRec = sanitizeUserFacingText(copy.recommendation)
    if (cleanRec) copy.recommendation = cleanRec
    else delete copy.recommendation
  }
  if (copy.consequence !== undefined) {
    const cleanCons = sanitizeUserFacingText(copy.consequence)
    if (cleanCons) copy.consequence = cleanCons
    else delete copy.consequence
  }
  copy.positions = copy.positions.map((pos) => ({
    ...pos,
    stance: sanitizeUserFacingText(pos.stance) || pos.stance,
    ...(pos.evidence !== undefined
      ? (() => {
          const cleanEv = sanitizeUserFacingText(pos.evidence)
          return cleanEv ? { evidence: cleanEv } : {}
        })()
      : {})
  }))
  if (copy.responses) {
    copy.responses = copy.responses.map((row) => ({
      ...row,
      reason: sanitizeUserFacingText(row.reason)
    }))
  }
  if (copy.ruling) {
    copy.ruling = {
      ...copy.ruling,
      text: sanitizeUserFacingText(copy.ruling.text) || copy.ruling.text
    }
  }
  return copy
}

export function sanitizeMinutesForUser(minutes: MeetingMinutes): MeetingMinutes {
  const copy = structuredClone(minutes)
  if (copy.headline !== undefined) {
    copy.headline = sanitizeUserFacingText(copy.headline) || copy.headline
  }
  if (copy.summary !== undefined) {
    copy.summary = sanitizeUserFacingText(copy.summary) || copy.summary
  }
  copy.decisions = copy.decisions.map((item) => sanitizeUserFacingText(item)).filter(Boolean)
  if (copy.suggestions) {
    copy.suggestions = mergeUniqueStrings(copy.suggestions.map((item) => sanitizeUserFacingText(item)))
  }
  copy.openQuestions = copy.openQuestions.map((item) => sanitizeUserFacingText(item)).filter(Boolean)
  copy.actionItems = copy.actionItems.map((item) => ({
    ...item,
    title: sanitizeUserFacingText(item.title) || item.title,
    acceptance: item.acceptance.map((acc) => sanitizeUserFacingText(acc)).filter(Boolean)
  }))
  if (copy.chairResponses) {
    copy.chairResponses = copy.chairResponses.map((row) => ({
      ...row,
      reason: sanitizeUserFacingText(row.reason)
    }))
  }
  if (copy.disputes) {
    copy.disputes = copy.disputes.map((dispute) => sanitizeDisputeForUser(dispute))
  }
  return copy
}

/** 最后一条分歧裁定后由宿主生成反映裁定结果的纪要 headline（单条直接写裁定文字，多条写「已裁定 N 项」并列要点）。 */
export function buildRuledHeadline(disputes: readonly MeetingDispute[]): string | null {
  const ruled = disputes
    .filter((d) => d.status === 'ruled' && d.ruling?.text?.trim())
    .map((d) => sanitizeUserFacingText(d.ruling!.text.trim()) || d.ruling!.text.trim())
    .filter(Boolean)
  if (ruled.length === 0) return null
  if (ruled.length === 1) return ruled[0]
  const points = ruled.map((item) => item.replace(/[。；;]+$/u, ''))
  return `已裁定 ${ruled.length} 项：${points.join('；')}`
}

/** 汇总所有已完成 opening 的编号阻塞意见（B1、B2…）与非阻塞小建议；解析失败保守补一条阻塞意见。 */
export function collectOpeningLedger(openings: readonly OpeningLedgerInput[]): {
  blockingItems: NumberedBlockingItem[]
  suggestions: string[]
} {
  const blockingItems: NumberedBlockingItem[] = []
  const suggestions: string[] = []
  let seq = 0
  for (const entry of openings) {
    if (entry.parsed === null) {
      seq++
      blockingItems.push({
        id: `B${seq}`,
        agentId: entry.agentId,
        agentName: entry.agentName,
        text: OPENING_PARSE_FAILED_BLOCKING,
        ...(entry.turnId ? { turnId: entry.turnId } : {}),
        parseFailed: true
      })
      continue
    }
    for (const text of entry.parsed.blocking) {
      const trimmed = text.trim()
      if (!trimmed) continue
      seq++
      blockingItems.push({
        id: `B${seq}`,
        agentId: entry.agentId,
        agentName: entry.agentName,
        text: trimmed,
        ...(entry.turnId ? { turnId: entry.turnId } : {})
      })
    }
    for (const suggestion of entry.parsed.suggestions) {
      suggestions.push(suggestion)
    }
  }
  return { blockingItems, suggestions: mergeUniqueStrings(suggestions) }
}

function nextDisputeNumber(existing: readonly MeetingDispute[]): number {
  let max = 0
  for (const dispute of existing) {
    const match = /^D(\d+)$/.exec(dispute.id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return max + 1
}

/**
 * 宿主按 triage 结果构建分歧账本与阻塞意见去向：
 * - 只有 text 非空的共识、question 非空的分歧，其 covers 才算数；
 * - 宿主分配稳定 ID（D1、D2…），剔除不在与会名单或重复的 agentId；
 * - 被分歧覆盖的阻塞意见：若该分歧的 positions 缺少提出者，由宿主补上；
 * - 被共识覆盖的阻塞意见：提出者是主持人本人时标 confirmation='self'，其余待提出者在 rebuttal 确认；
 * - 未被有效覆盖的阻塞意见自动补登为 open 分歧，每条阻塞意见均产出可追踪的 blocking 去向记录。
 */
export function reconcileTriageResult(
  triage: TriageOutput,
  blockingItems: readonly NumberedBlockingItem[],
  participantIds: ReadonlySet<string>,
  existingDisputes: readonly MeetingDispute[] = [],
  hostAgentId?: string
): { disputes: MeetingDispute[]; blocking: MeetingBlockingResolution[] } {
  let nextNum = nextDisputeNumber(existingDisputes)
  const consensusRefByBlocking = new Map<string, string>()
  for (const item of triage.consensus) {
    const text = item.text.trim()
    if (!text) continue
    for (const rawId of item.covers) {
      const bid = rawId.trim()
      if (bid && !consensusRefByBlocking.has(bid)) consensusRefByBlocking.set(bid, text)
    }
  }

  const disputeRefByBlocking = new Map<string, string>()
  const disputeById = new Map<string, MeetingDispute>()
  const disputes: MeetingDispute[] = []
  for (const draft of triage.disputes) {
    const question = draft.question.trim()
    if (!question) continue
    const disputeId = `D${nextNum++}`
    for (const rawId of draft.covers) {
      const bid = rawId.trim()
      if (bid && !disputeRefByBlocking.has(bid)) disputeRefByBlocking.set(bid, disputeId)
    }
    const seenAgents = new Set<string>()
    const positions: Array<{ agentId: string; stance: string; evidence?: string }> = []
    for (const pos of draft.positions) {
      if (!participantIds.has(pos.agentId) || seenAgents.has(pos.agentId)) continue
      seenAgents.add(pos.agentId)
      positions.push({
        agentId: pos.agentId,
        stance: pos.stance,
        ...(pos.evidence ? { evidence: pos.evidence } : {})
      })
    }
    const needsChair = draft.needsChair === true || recommendationDefersToChair(draft.recommendation)
    const dispute: MeetingDispute = {
      id: disputeId,
      question,
      positions,
      ...(draft.recommendation ? { recommendation: draft.recommendation } : {}),
      ...(draft.consequence ? { consequence: draft.consequence } : {}),
      ...(needsChair ? { needsChair: true } : {}),
      status: 'open'
    }
    disputes.push(dispute)
    disputeById.set(disputeId, dispute)
  }

  const blocking: MeetingBlockingResolution[] = []
  for (const item of blockingItems) {
    const disputeRef = disputeRefByBlocking.get(item.id)
    if (disputeRef) {
      const targetDispute = disputeById.get(disputeRef)
      if (targetDispute && participantIds.has(item.agentId)
        && !targetDispute.positions.some((pos) => pos.agentId === item.agentId)) {
        targetDispute.positions.push({ agentId: item.agentId, stance: item.text })
      }
      blocking.push({ id: item.id, agentId: item.agentId, text: item.text, coveredBy: 'dispute', ref: disputeRef })
      continue
    }
    const consensusRef = consensusRefByBlocking.get(item.id)
    if (consensusRef) {
      const selfConfirmed = Boolean(hostAgentId && item.agentId === hostAgentId)
      blocking.push({
        id: item.id,
        agentId: item.agentId,
        text: item.text,
        coveredBy: 'consensus',
        ref: consensusRef,
        ...(selfConfirmed ? { confirmation: 'self' as const } : {})
      })
      continue
    }
    const disputeId = `D${nextNum++}`
    const addedDispute: MeetingDispute = {
      id: disputeId,
      question: item.text,
      positions: participantIds.has(item.agentId)
        ? [{ agentId: item.agentId, stance: item.text }]
        : [],
      consequence: `主持人归纳未覆盖阻塞意见 ${item.id}，已由宿主自动补登为待决分歧。`,
      status: 'open'
    }
    disputes.push(addedDispute)
    disputeById.set(disputeId, addedDispute)
    blocking.push({ id: item.id, agentId: item.agentId, text: item.text, coveredBy: 'dispute', ref: disputeId })
  }

  return { disputes, blocking }
}

/**
 * 宿主按 rebuttal 回应结算被共识覆盖的阻塞意见确认结果（P1-3）：
 * - 提出者显式回 accept → confirmation='accepted'，视为已解决；
 * - 提出者回 hold、漏答该编号、解析失败、发言失败或缺席 → confirmation='held'，
 *   宿主将其转为 open 分歧（立场包含提出者），绝不让主持人单方面消掉阻塞意见。
 */
export function reconcileBlockingConfirmations(
  blocking: readonly MeetingBlockingResolution[],
  disputes: readonly MeetingDispute[],
  rebuttalByAgent: ReadonlyMap<string, RebuttalTurnResult>,
  participantIds: ReadonlySet<string>
): { blocking: MeetingBlockingResolution[]; disputes: MeetingDispute[]; convertedCount: number } {
  const nextDisputes = disputes.map((d) => structuredClone(d))
  let nextNum = nextDisputeNumber(nextDisputes)
  let convertedCount = 0
  const nextBlocking: MeetingBlockingResolution[] = []

  for (const entry of blocking) {
    if (entry.coveredBy !== 'consensus' || entry.confirmation !== undefined) {
      nextBlocking.push({ ...entry })
      continue
    }
    const turnResult = rebuttalByAgent.get(entry.agentId)
    const matched = turnResult && !turnResult.failed && turnResult.parsed !== null
      ? turnResult.parsed.responses.find((row) => row.id === entry.id)
      : undefined
    if (matched?.verdict === 'accept') {
      nextBlocking.push({ ...entry, confirmation: 'accepted' })
      continue
    }

    const reason = !turnResult || turnResult.failed
      ? '提出者发言失败，按保守原则转为待决分歧'
      : turnResult.parsed === null
        ? '提出者回应格式解析失败，按保守原则转为待决分歧'
        : !matched
          ? '提出者未确认该阻塞意见，按保守原则转为待决分歧'
          : (matched.reason || '提出者未接受主持人共识，坚持该阻塞意见')
    const disputeId = `D${nextNum++}`
    nextDisputes.push({
      id: disputeId,
      question: entry.text,
      positions: participantIds.has(entry.agentId)
        ? [{ agentId: entry.agentId, stance: entry.text, ...(matched?.reason ? { evidence: matched.reason } : {}) }]
        : [],
      recommendation: entry.ref,
      consequence: `提出者未确认共识可解决阻塞意见 ${entry.id}（${reason}），已由宿主转为待决分歧。`,
      status: 'open',
      responses: [{
        agentId: entry.agentId,
        verdict: 'hold',
        reason,
        ...(turnResult?.turnId ? { turnId: turnResult.turnId } : {})
      }]
    })
    convertedCount++
    nextBlocking.push({
      ...entry,
      coveredBy: 'dispute',
      ref: disputeId,
      confirmation: 'held'
    })
  }

  return { blocking: nextBlocking, disputes: nextDisputes, convertedCount }
}

/** 兼容入口：仅返回分歧账本数组 */
export function reconcileTriageDisputes(
  triage: TriageOutput,
  blockingItems: readonly NumberedBlockingItem[],
  participantIds: ReadonlySet<string>,
  existingDisputes: readonly MeetingDispute[] = []
): MeetingDispute[] {
  return reconcileTriageResult(triage, blockingItems, participantIds, existingDisputes).disputes
}

/** 格式化单条主席裁定决定文案（单一发射点） */
export function formatRuledDecision(dispute: MeetingDispute): string | null {
  if (dispute.status !== 'ruled' || !dispute.ruling?.text?.trim()) return null
  return `【主席裁定·${dispute.id}】${dispute.question}：${dispute.ruling.text.trim()}`
}

/**
 * 确定性保留全部已裁定分歧的决定条目：
 * - 不依赖主持人复述，宿主按 disputes 中 status==='ruled' 自动补回；
 * - 若主持人已复述同 ID 裁定条目则规范替换，绝不重复叠加。
 */
export function mergeRuledDecisions(decisions: readonly string[], disputes: readonly MeetingDispute[]): string[] {
  const ruledByPrefix = new Map<string, string>()
  const ruledOrder: string[] = []
  for (const dispute of disputes) {
    const formatted = formatRuledDecision(dispute)
    if (!formatted) continue
    const prefix = `【主席裁定·${dispute.id}】`
    if (!ruledByPrefix.has(prefix)) ruledOrder.push(prefix)
    ruledByPrefix.set(prefix, formatted)
  }

  const out: string[] = []
  const seen = new Set<string>()
  const placedPrefixes = new Set<string>()
  for (const raw of decisions) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    let matchedPrefix: string | null = null
    for (const prefix of ruledOrder) {
      if (trimmed.startsWith(prefix)) {
        matchedPrefix = prefix
        break
      }
    }
    if (matchedPrefix) {
      if (placedPrefixes.has(matchedPrefix)) continue
      placedPrefixes.add(matchedPrefix)
      const authoritative = ruledByPrefix.get(matchedPrefix)!
      if (!seen.has(authoritative)) {
        seen.add(authoritative)
        out.push(authoritative)
      }
      continue
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  for (const prefix of ruledOrder) {
    if (placedPrefixes.has(prefix)) continue
    const authoritative = ruledByPrefix.get(prefix)!
    if (!seen.has(authoritative)) {
      seen.add(authoritative)
      out.push(authoritative)
    }
  }
  return out
}

/**
 * 宿主按 rebuttal 结果计算分歧状态（主持人 verdict 无权更改）：
 * - 仅当 open 分歧至少有 2 方有效立场且全部涉及方显式 accept 时转为 resolved；
 * - 缺席、失败、解析失败或漏答该分歧 ID 一律按保守记为 hold，状态保持 open。
 */
export function reconcileRebuttalResponses(
  disputes: readonly MeetingDispute[],
  rebuttalByAgent: ReadonlyMap<string, RebuttalTurnResult>
): MeetingDispute[] {
  return disputes.map((dispute) => {
    if (dispute.status !== 'open') return structuredClone(dispute)
    // needsChair 分歧需由主席裁定，不进入 rebuttal，各方 accept 也不能关闭
    if (dispute.needsChair) return structuredClone(dispute)
    if (dispute.positions.length < 2) return structuredClone(dispute)
    const responses = dispute.positions.map((pos) => {
      const entry = rebuttalByAgent.get(pos.agentId)
      if (!entry || entry.failed) {
        return {
          agentId: pos.agentId,
          verdict: 'hold' as const,
          reason: '成员发言失败，按保守原则视为坚持',
          ...(entry?.turnId ? { turnId: entry.turnId } : {})
        }
      }
      if (entry.parsed === null) {
        return {
          agentId: pos.agentId,
          verdict: 'hold' as const,
          reason: '回应格式解析失败，按保守原则视为坚持',
          ...(entry.turnId ? { turnId: entry.turnId } : {})
        }
      }
      const matched = entry.parsed.responses.find((row) => row.id === dispute.id)
      if (!matched) {
        return {
          agentId: pos.agentId,
          verdict: 'hold' as const,
          reason: '未回应该分歧，按保守原则视为坚持',
          ...(entry.turnId ? { turnId: entry.turnId } : {})
        }
      }
      return {
        agentId: pos.agentId,
        verdict: matched.verdict,
        reason: matched.reason,
        ...(entry.turnId ? { turnId: entry.turnId } : {})
      }
    })
    const allAccepted = responses.length >= 2 && responses.every((row) => row.verdict === 'accept')
    return {
      ...structuredClone(dispute),
      status: allAccepted ? 'resolved' : 'open',
      responses
    }
  })
}

/** 合并并补齐主席插话回应：支持短标签（如「插话1」）映射回真实 turnId，同时兼容直接返回 turnId；漏答或定稿期间新增标为 unanswered。 */
export function reconcileChairResponses(
  servedChairTurnIds: readonly string[],
  reported: readonly ProtocolChairResponse[],
  prior: readonly MeetingChairResponse[] = [],
  lateChairTurnIds: readonly string[] = [],
  chairLabelToTurnId?: Readonly<Record<string, string>>
): MeetingChairResponse[] {
  const byTurn = new Map<string, MeetingChairResponse>()
  const order: string[] = []
  const put = (item: MeetingChairResponse) => {
    if (!byTurn.has(item.turnId)) order.push(item.turnId)
    byTurn.set(item.turnId, item)
  }
  for (const item of prior) put({ ...item })
  const resolveChairRef = (rawRef: string): string => {
    const trimmed = rawRef.trim()
    if (chairLabelToTurnId?.[trimmed]) return chairLabelToTurnId[trimmed]
    const unwrapped = trimmed.replace(/^[\[【(（]|[\]】)）]$/g, '').replace(/\s+/g, '')
    if (chairLabelToTurnId?.[unwrapped]) return chairLabelToTurnId[unwrapped]
    return trimmed
  }
  const reportedByTurn = new Map<string, ProtocolChairResponse>()
  for (const item of reported) {
    const resolvedId = resolveChairRef(item.turnId)
    if (!reportedByTurn.has(resolvedId)) {
      reportedByTurn.set(resolvedId, { ...item, turnId: resolvedId })
    }
  }
  for (const turnId of servedChairTurnIds) {
    const matched = reportedByTurn.get(turnId)
    if (matched) {
      put({ turnId, verdict: matched.verdict, reason: matched.reason })
    } else if (!byTurn.has(turnId) || byTurn.get(turnId)?.verdict === 'unanswered') {
      put({ turnId, verdict: 'unanswered', reason: '主持人未回应该条插话' })
    }
  }
  for (const turnId of lateChairTurnIds) {
    const existing = byTurn.get(turnId)
    if (!existing || existing.verdict === 'unanswered') {
      put({ turnId, verdict: 'unanswered', reason: '定稿期间新增的插话，尚未回应' })
    }
  }
  return order.map((id) => byTurn.get(id)!)
}

/** 规范化与会角色：reporter → host，其余 → member；0 host 时首位当 host；多于 1 host 拒绝。 */
export function normalizeMeetingParticipants(
  raw: readonly MeetingParticipant[],
  options?: { allowDemoteExtraHosts?: boolean }
): { ok: true; participants: MeetingParticipant[] } | { ok: false; error: string } {
  if (raw.length < MEETING_MIN_PARTICIPANTS || raw.length > MEETING_MAX_PARTICIPANTS) {
    return { ok: false, error: `参会成员人数必须在 ${MEETING_MIN_PARTICIPANTS}～${MEETING_MAX_PARTICIPANTS} 位之间` }
  }
  const seen = new Set<string>()
  const normalized: MeetingParticipant[] = []
  let hostCount = 0
  for (const participant of raw) {
    const agentId = participant.agentId.trim()
    if (!agentId) return { ok: false, error: '参与者 agentId 不能为空' }
    if (seen.has(agentId)) return { ok: false, error: '会议参与者不能重复' }
    seen.add(agentId)
    const focus = participant.focus !== undefined ? participant.focus.trim() : undefined
    if (focus !== undefined && focus.length > MEETING_FOCUS_MAX_CHARS) {
      return { ok: false, error: `成员关注点不能超过 ${MEETING_FOCUS_MAX_CHARS} 字` }
    }
    const isHostRole = participant.role === 'host' || participant.role === 'reporter'
    let role: MeetingRole = isHostRole ? 'host' : 'member'
    if (isHostRole) {
      hostCount++
      if (hostCount > 1) {
        if (!options?.allowDemoteExtraHosts) return { ok: false, error: '一场会议只能有一位主持人（host）' }
        role = 'member'
      }
    }
    normalized.push({
      ...participant,
      agentId,
      role,
      ...(focus ? { focus } : { focus: undefined })
    })
  }
  if (hostCount === 0 && normalized.length > 0) {
    normalized[0] = { ...normalized[0], role: 'host' }
  }
  // 清理 undefined focus 键，避免序列化冗余
  for (const item of normalized) {
    if (item.focus === undefined) delete item.focus
  }
  return { ok: true, participants: normalized }
}
