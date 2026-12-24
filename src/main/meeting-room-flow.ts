// 团队会议 v3 的流程判定（纯函数，无 IO、无时钟）：下一步去哪、座位、发言顺序、点名、活动描述。
import {
  MEETING_ROOM_FLOW,
  type MeetingKind,
  type MeetingRoomStep,
  type MeetingRoomWaiting,
  type MeetingSeat,
  type MeetingSection,
  type MeetingSource
} from '../shared/meeting-room'
import type { Meeting, MeetingTurnPhase } from '../shared/meeting'

export interface MeetingMemberName {
  agentId: string
  name: string
}

export function isRoomMeeting(meeting: Meeting): boolean {
  return meeting.flow === MEETING_ROOM_FLOW && !!meeting.room
}

export function initialSection(kind: MeetingKind, sources: readonly MeetingSource[]): MeetingSection {
  if (kind === 'idea') return { kind: 'questions', n: 1 }
  return { kind: sources.length > 0 && sources.every((source) => source.type === 'description') ? 'scope' : 'first', n: 1 }
}

export function stepOf(section: MeetingSection): MeetingRoomStep {
  return section.kind === 'lap' ? 'laps' : section.kind
}

/** 开场提问、第一轮、看一遍同时说；轮流聊一个一个来 */
export function isParallelSection(section: MeetingSection): boolean {
  return section.kind === 'questions' || section.kind === 'first' || section.kind === 'final'
}

export function phaseOf(kind: MeetingSection['kind']): MeetingTurnPhase {
  return kind === 'questions' ? 'question' : kind
}

export function sectionKindOfPhase(phase: MeetingTurnPhase): MeetingSection['kind'] | undefined {
  if (phase === 'question') return 'questions'
  return phase === 'scope' || phase === 'first' || phase === 'lap' || phase === 'final' ? phase : undefined
}

export function rotateOrder(order: readonly string[], start?: string): string[] {
  const index = start ? order.indexOf(start) : -1
  return index > 0 ? [...order.slice(index), ...order.slice(0, index)] : [...order]
}

export function createSeats(order: readonly string[]): MeetingSeat[] {
  return order.map((agentId) => ({ agentId, state: 'waiting' }))
}

/** 到了下一段还没返回的上一段发言，能否直接算作他这一段的发言（只有讨论发言之间可以） */
export function adoptsFlight(flightKind: MeetingSection['kind'], next: MeetingSection['kind']): boolean {
  const discussion = (kind: MeetingSection['kind']) => kind === 'first' || kind === 'lap'
  return discussion(flightKind) && discussion(next)
}

export type MeetingNextMove =
  | { type: 'run'; section: MeetingSection; lapsLeft: number }
  | { type: 'wait'; waiting: MeetingRoomWaiting; lapsLeft: number }

/** 一段里每个人都说完（或跳过、失败）之后去哪 */
export function afterSection(section: MeetingSection, lapsLeft: number, anyDone: boolean): MeetingNextMove {
  if (!anyDone) return { type: 'wait', waiting: 'trouble', lapsLeft }
  if (section.kind === 'questions') return { type: 'wait', waiting: 'answers', lapsLeft: 0 }
  if (section.kind === 'scope') return { type: 'wait', waiting: 'scope', lapsLeft: 0 }
  if (section.kind === 'final') return { type: 'wait', waiting: 'decide', lapsLeft: 0 }
  if (section.kind === 'lap' && lapsLeft > 1) return { type: 'run', section: { kind: 'lap', n: section.n + 1 }, lapsLeft: lapsLeft - 1 }
  return { type: 'wait', waiting: 'talk', lapsLeft: 0 }
}

/** 迟到内容要归到的「即将开始的那一段」 */
export function upcomingSection(section: MeetingSection, lastLap: number): MeetingSection {
  if (section.kind === 'questions' || section.kind === 'scope') return { kind: 'first', n: 1 }
  return { kind: 'lap', n: Math.max(lastLap, 1) + 1 }
}

const HONORIFIC = /(大人|老师|大小姐|二小姐|三小姐|小姐|基米|先生|同学)$/

export function shortMemberName(name: string): string {
  return name.replace(HONORIFIC, '').replace(/[·\s_-]+$/, '').trim()
}

function mentionIndex(haystack: string, needle: string): number {
  const latinStart = /[a-z0-9_]/.test(needle[0])
  const latinEnd = /[a-z0-9_]/.test(needle[needle.length - 1])
  for (let from = 0; ; ) {
    const index = haystack.indexOf(needle, from)
    if (index < 0) return -1
    const before = index > 0 ? haystack[index - 1] : ''
    const after = haystack[index + needle.length] ?? ''
    if (!(latinStart && /[a-z0-9_]/.test(before)) && !(latinEnd && /[a-z0-9_]/.test(after))) return index
    from = index + 1
  }
}

/** 文字里点到了谁：全名、@名字、去掉称呼后的短名；取最先出现的一个，同一位置取最长的 */
export function findMention(text: string, members: readonly MeetingMemberName[]): string | undefined {
  const haystack = text.toLowerCase()
  const shorts = members.map((member) => shortMemberName(member.name).toLowerCase())
  let best: { agentId: string; index: number; length: number } | undefined
  members.forEach((member, position) => {
    const full = member.name.trim().toLowerCase()
    const short = shorts[position]
    const needles = [full]
    // 两人短名相同时短名不算数；单字短名只认 @
    if (short && short !== full && shorts.filter((item) => item === short).length === 1) {
      needles.push(short.length >= 2 ? short : `@${short}`)
    }
    for (const needle of needles) {
      if (!needle) continue
      const index = mentionIndex(haystack, needle)
      if (index < 0) continue
      if (!best || index < best.index || (index === best.index && needle.length > best.length)) {
        best = { agentId: member.agentId, index, length: needle.length }
      }
    }
  })
  return best?.agentId
}

/** 成员在 replyTo 里写的称呼 → agentId 或 'user' */
export function resolveReplyTo(value: string | undefined, members: readonly MeetingMemberName[]): string | undefined {
  const needle = value?.trim().replace(/^@/, '')
  if (!needle) return undefined
  if (needle === '用户' || needle.toLowerCase() === 'user') return 'user'
  return members.find((member) => member.agentId === needle || member.name === needle)?.agentId
    ?? findMention(needle, members)
}

const normalizeSpeech = (text: string) => text.replace(/\s+/g, ' ').trim()

/** 与上一条逐字相同（规整空白后）且够长，视为旧内容又交了一遍 */
export function isRepeatedSpeech(previous: string, next: string): boolean {
  const normalized = normalizeSpeech(next)
  return normalized.length >= 80 && normalizeSpeech(previous) === normalized
}

export function speechGist(text: string): string {
  const line = text.replace(/^[#>*\-\s]+/, '').split(/(?<=[。！？!?])|\n/)[0]?.trim() ?? ''
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

/** 后端报错 → 给人看的一句话：剥掉 JSON 外壳和请求编号，保留状态码与原因 */
export function plainError(raw: string): string {
  const text = raw.trim()
  const start = text.indexOf('{')
  let reason = text
  if (start >= 0) {
    try {
      const body = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)) as { message?: unknown; error?: unknown }
      const inner = body.error && typeof body.error === 'object' ? (body.error as { message?: unknown }).message : body.error
      const message = [inner, body.message].find((item): item is string => typeof item === 'string' && !!item.trim())
      if (message) reason = `${text.slice(0, start).trim()} ${message}`.trim()
    } catch { /* 不是 JSON，按原文处理 */ }
  }
  reason = reason.replace(/\s*[(（]\s*request id:[^)）]*[)）]/gi, '').replace(/\s+/g, ' ').trim()
  if (/no available (?:accounts?|channel)/i.test(reason)) reason = '模型渠道暂时没有可用账号，过会儿再试'
  return reason.length > 160 ? `${reason.slice(0, 159)}…` : reason
}

const KEYWORD_KEYS = ['query', 'q', 'pattern', 'file_path', 'filePath', 'path', 'url', 'command', 'cmd', 'description']

function keywordOf(args: unknown): string | undefined {
  let value = args
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      const found = new RegExp(`"(?:${KEYWORD_KEYS.join('|')})"\\s*:\\s*"((?:[^"\\\\]|\\\\.){1,200})`).exec(value as string)
      return found ? clipKeyword(found[1]) : undefined
    }
  }
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  for (const key of KEYWORD_KEYS) {
    const item = record[key]
    if (typeof item === 'string' && item.trim()) return clipKeyword(key.toLowerCase().includes('path') ? item.split(/[\\/]/).filter(Boolean).pop() ?? item : item)
  }
  return undefined
}

function clipKeyword(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > 40 ? `${text.slice(0, 39)}…` : text
}

/** 运行事件 → 给人看的一句话；返回 undefined 表示只算动静、不改描述 */
export function describeActivity(event: { kind: string; type?: string; data?: unknown }): string | undefined {
  if (event.kind === 'tool') {
    const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>
    if (data.phase === 'result') return undefined
    const keyword = keywordOf(data.args ?? data.input)
    return keyword ? `正在查资料：${keyword}` : '正在查资料'
  }
  if ((event.kind === 'text' || event.kind === 'final') && !event.type?.startsWith('reasoning')) return '正在写'
  return '正在想'
}
