// 阶段接力显式收官（RelayConclusion）Prompt 模式解析器：
// 解析后继棒在回复末尾输出的 <relay-conclusion status="..." ...>结论</relay-conclusion> 标签，
// 与 MCP 工具 agentdeck_conclude_relay 对称（结构化收官落盘 Task.relayConclusion）。
// 纯 TypeScript：严禁 import electron / node:*；与 prompts/handoff.ts 的示例指纹联动防复述假收官。
import { RELAY_CONCLUSION_STATUSES, type RelayConclusionInput, type RelayConclusionStatus } from '../shared/family'

/** 防复述指纹：与 prompts/handoff.ts 的 RELAY_CONCLUSION_EXAMPLE 示例简报逐字联动——
 *  agent 逐字复述提示词里的示例时视为示例回显，不构成真实收官（smoke 固化联动）。 */
export const RELAY_CONCLUSION_EXAMPLE_FINGERPRINT = '示例收官：本标记只示范格式，不要照抄内容或在此复述'

const STATUS_SET = new Set<string>(RELAY_CONCLUSION_STATUSES)

interface RawRelayConclusionTag {
  status: RelayConclusionStatus
  summary: string
  completedPhases?: string[]
  remainingPhases?: string[]
  start: number
  end: number
}

/** 围栏代码块整段视为示例/代码不参与解析：等长替换为空格，保留偏移供原文切片（不留残渣的剥离同源） */
function maskFenced(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, (segment) => segment.replace(/[^\n]/g, ' '))
}

function splitPhaseList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw.split(/[;；|]/)) {
    const trimmed = item.replace(/\s+/g, ' ').trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out.length ? out : undefined
}

/** 属性解析：顺序任意、大小写宽容、双/单引号或裸值皆收 */
function parseTagAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRe = /([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/g
  for (const match of raw.matchAll(attrRe)) {
    const name = match[1].toLowerCase()
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (!(name in attrs)) attrs[name] = value
  }
  return attrs
}

function parseTag(match: RegExpExecArray, bodyStart: number, closeEnd: number, original: string): RawRelayConclusionTag | null {
  const attrs = parseTagAttrs(match[1])
  const status = attrs.status?.trim().toLowerCase()
  if (!status || !STATUS_SET.has(status)) return null
  const summary = original.slice(bodyStart, closeEnd).replace(/\r\n/g, '\n').trim()
  if (!summary) return null
  // 防复述：逐字复述提示词示例（简报以指纹开头）不构成真实收官
  if (summary.startsWith(RELAY_CONCLUSION_EXAMPLE_FINGERPRINT)) return null
  const completedPhases = splitPhaseList(attrs.completed ?? attrs.completedphases)
  const remainingPhases = splitPhaseList(attrs.remaining ?? attrs.remainingphases)
  return {
    status: status as RelayConclusionStatus,
    summary,
    ...(completedPhases ? { completedPhases } : {}),
    ...(remainingPhases ? { remainingPhases } : {}),
    start: match.index,
    end: closeEnd
  }
}

/** 扫描全部完整闭合标签（按 masked 文本定位、原文取值），取最后一张为权威；示例回显与非法标签跳过 */
function scanRelayConclusions(original: string): RawRelayConclusionTag[] {
  const masked = maskFenced(original)
  const openRe = /<relay-conclusion\b([^>]*)>/gi
  const closeRe = /<\/relay-conclusion\s*>/gi
  const out: RawRelayConclusionTag[] = []
  for (const open of masked.matchAll(openRe)) {
    closeRe.lastIndex = open.index + open[0].length
    const close = closeRe.exec(masked)
    if (!close) continue
    const parsed = parseTag(open, open.index + open[0].length, close.index, original)
    if (parsed) out.push(parsed)
  }
  return out
}

/**
 * 解析回复中的收官标签（取最后一张完整闭合且合法的标签；围栏代码块内的示例跳过）。
 * 无合法标签返回 null；summary 为空或以示例指纹开头同样视为未收官。
 */
export function parseRelayConclusion(text: string): RelayConclusionInput | null {
  const tags = scanRelayConclusions(text)
  const last = tags.at(-1)
  if (!last) return null
  return {
    status: last.status,
    summary: last.summary,
    ...(last.completedPhases ? { completedPhases: last.completedPhases } : {}),
    ...(last.remainingPhases ? { remainingPhases: last.remainingPhases } : {})
  }
}

/** 多源合并解析（Prompt 模式回合文本可能分散在流式来源与最终回复）：取第一个非空来源的解析结果 */
export function parseRelayConclusionMerged(...texts: string[]): RelayConclusionInput | null {
  for (const text of texts) {
    if (!text) continue
    const parsed = parseRelayConclusion(text)
    if (parsed) return parsed
  }
  return null
}

/** 与解析同源剥离：移除全部完整收官标签（含示例回显），不留残渣；收敛剥离产生的尾部空行 */
export function stripRelayConclusion(text: string): string {
  const masked = maskFenced(text)
  const openRe = /<relay-conclusion\b([^>]*)>/gi
  const closeRe = /<\/relay-conclusion\s*>/gi
  const ranges: Array<[number, number]> = []
  for (const open of masked.matchAll(openRe)) {
    closeRe.lastIndex = open.index + open[0].length
    const close = closeRe.exec(masked)
    if (!close) continue
    ranges.push([open.index, close.index + close[0].length])
  }
  let out = text
  for (let i = ranges.length - 1; i >= 0; i--) {
    const [start, end] = ranges[i]
    out = out.slice(0, start) + out.slice(end)
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}$/g, '\n\n').trimEnd()
}

/** 收官声明的时间线状态事件文案（MCP / Prompt 两路落盘共用同一措辞） */
export function relayConclusionTimelineText(conclusion: Pick<RelayConclusionInput, 'status' | 'summary'>): string {
  const head = conclusion.status === 'all_done'
    ? '✅ 阶段接力收官：全部施工完成'
    : conclusion.status === 'paused'
      ? '⏸ 阶段接力暂止（待用户确认后续）'
      : '⚠ 阶段接力受阻（未完待处理）'
  return `${head} — ${conclusion.summary.replace(/\s+/g, ' ').slice(0, 200)}`
}
