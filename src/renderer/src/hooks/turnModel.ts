import { useMemo, useRef } from 'react'
import { extractProtocolAction, isFeedbackBoundaryEvent, type ProtocolActionData, type Task, type TaskEvent } from '../../../shared/types'
import { codeRangeAt, collectCodeRanges } from '../utils/markdownCodeRanges'

export type TurnItem =
  | { type: 'text'; text: string; closed: boolean }
  | { type: 'final'; text: string }
  | { type: 'work'; work: TaskEvent[] }
  | { type: 'action'; action: ProtocolActionData; seq: number; ts: number }

export interface Turn {
  userText: string | null
  firstSeq: number
  /** 本回合首个真实事件时间戳（优先 user 发起时刻）：页眉起始时间展示与耗时口径的事实源 */
  startedAt?: number
  items: TurnItem[]
  sysNotes: string[]
  usage: Record<string, unknown> | null
  done: boolean
  streamed: string
}

const SYS_NOTE_RE = /(第\s*\d+\s*轮|拒绝派给|未找到可驱使|自动重试|不再下派|回灌|集成|提前归池|脑内会议|调查尚未完成|调查未产出结果)/
// 编排层把子单/拒单/调查/咨询结果回灌给领队开启新一轮时的边界状态：
// 即使上一轮（例如 MCP 纯派单无多余正文）未发 final，也必须在此收口旧回合、另起新回合，
// 避免回灌后的工具与审核回执续进上一轮已折叠的工作记录。
// 新事件优先识别结构化 type='agentdeck.feedback' + boundary='turn-start'，历史日志继续由正则兜底。
const FEEDBACK_TURN_RE = /(结果已回灌|回灌最后一轮结果|已先行回灌领队|原因回灌给领队改派|原因回灌给领队|调查结果已回灌|调查尚未完成|调查未产出结果|咨询回复已回灌|脑内会议纪要已回灌)/
const CLI_TURN_INIT_RE = /^(?:claude|codex|agy|zcode|opencode|dsh|pi|workbuddy)\s+/i
const squashText = (value: string) => value.replace(/\s+/g, ' ').trim()

/** 有限正数才可作为回合起始时间戳（历史/手造事件的 ts 可能缺省或无效） */
function validTs(ts: unknown): number | undefined {
  return typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : undefined
}

/** 统计单个 work 块内尚未收到 result 的在途工具数（started > result）。 */
function openToolCount(work: readonly TaskEvent[]): number {
  let open = 0
  for (const event of work) {
    if (event.kind !== 'tool') continue
    const phase = (event.data as { phase?: string } | undefined)?.phase
    if (phase === 'started') open++
    else if (phase === 'result' && open > 0) open--
  }
  return open
}

/** 仅用于把「紧邻 action 卡片弹出前仍在途的那个 MCP 工具调用」闭合回前一块 worklog：
 *  只放行对应的 tool(result) 与并发派单的 ⚡ 已接单状态；任何新工具或后续状态一律落在卡片下方。 */
function isClosingWorkEvent(event: TaskEvent): boolean {
  if (event.kind === 'tool') {
    const phase = (event.data as { phase?: string } | undefined)?.phase
    return phase === 'result'
  }
  return event.kind === 'status' && /^⚡\s*已接单/.test(event.text ?? '')
}

// 与 delegate.ts / Markdown.tsx 同规则的真实派单标记（开标签须带 to 才匹配）
const DELEGATE_BLOCK_RE = /<delegate\b(?=[^>]*\bto\s*=)([^>]*)>([\s\S]*?)<\/delegate>/g
const DELEGATE_TO_ATTR_RE = /\bto\s*=\s*"([^"]*)"/

/**
 * 终态只含最后一条 assistant 消息的协议（zcode 语义）下，吸收流式阶段已展示的正文碎片。
 * 流式中的文本气泡会被中途插入的非工具工作项（如派单接单的 ⚡ status note、错误）切开：
 * 终态只转正末尾碎片时，之前的碎片残留为重复残影，同一回复就显示了两遍。
 * 从队尾回溯收集文本碎片，可越过不含工具调用的工作项（与后端 lastSegment 只在工具
 * 活动时重置的边界语义一致，含工具的工作项才是消息分界）；终态空白不敏感地包含碎片
 * 拼接时，把它们整体替换为插在首碎片位置的单一终态气泡。返回是否发生了替换。
 */
function absorbFinalFragments(turn: Turn, finalText: string, compact: (value: string) => string): boolean {
  const fullFinal = compact(finalText)
  if (!fullFinal) return false
  const texts: string[] = []
  let first = -1
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const item = turn.items[i]
    if (item.type === 'text') {
      texts.unshift(item.text)
      first = i
      continue
    }
    if (item.type === 'work' && !item.work.some((workEvent) => workEvent.kind === 'tool')) continue
    break
  }
  if (first < 0) return false
  const merged = compact(texts.join(''))
  if (!merged || !fullFinal.includes(merged)) return false
  const items = turn.items.filter((item, index) => !(index >= first && item.type === 'text'))
  items.splice(first, 0, { type: 'final', text: finalText })
  turn.items = items
  return true
}

/**
 * 领队在回灌评估/总结回合里复述旧派单标记时（主进程按 to+指令 去重、只执行一次），
 * 展示层若把每次复述都卡片化，看起来就像派了多单。按同款 key 跨回合去重：
 * 首次出现保留卡片，之后重复的整段剥掉、只留周围正文，展示与执行语义对齐。
 * 跳过代码跨度与围栏代码块，避免误删文档/代码讨论中的 `<delegate>` 片段；
 * MCP 通道任务根本不走正文 XML 派单，调用方应直接禁用本过程。
 */
function dedupeDelegateCards(turns: Turn[], seen = new Set<string>()) {
  for (const turn of turns) {
    for (const item of turn.items) {
      if ((item.type !== 'text' && item.type !== 'final') || !item.text.includes('<delegate')) continue
      const codeRanges = collectCodeRanges(item.text)
      item.text = item.text.replace(DELEGATE_BLOCK_RE, (whole: string, attrs: string, prompt: string, offset: number) => {
        if (codeRangeAt(offset, codeRanges)) return whole
        const key = `${attrs.match(DELEGATE_TO_ATTR_RE)?.[1] ?? ''}\n${prompt.trim()}`
        if (seen.has(key)) return ''
        seen.add(key)
        return whole
      })
    }
  }
}

export interface TurnModelOptions {
  /** 是否对正文 XML `<delegate>` 做跨回合去重（MCP 任务应传 false；缺省时若时间线含结构化 action 则自动关闭） */
  dedupeXmlDelegates?: boolean
}

function buildTurnsIndexed(
  events: readonly TaskEvent[],
  prompt = '',
  seenDelegates?: Set<string>,
  dedupeXmlDelegates?: boolean
): { turns: Turn[]; starts: number[] } {
  const list: Turn[] = []
  const starts: number[] = []
  let current: Turn | null = null
  const open = (userText: string | null, firstSeq: number, eventIndex: number, startedAt?: number) => {
    current = { userText, firstSeq, ...(startedAt ? { startedAt } : {}), items: [], sysNotes: [], usage: null, done: false, streamed: '' }
    list.push(current)
    starts.push(eventIndex)
    return current
  }
  const closeText = (turn: Turn) => {
    const last = turn.items[turn.items.length - 1]
    if (last?.type === 'text' && !last.closed) last.closed = true
  }
  const pushWork = (turn: Turn, event: TaskEvent) => {
    closeText(turn)
    const last = turn.items[turn.items.length - 1]
    if (last?.type === 'work') {
      last.work.push(event)
      return
    }
    // MCP 协议动作卡片会在 tool(started) 与 tool(result) 之间到达：
    // 只有前面那块 work 仍有在途工具未闭合（openToolCount > 0）且当前事件正是闭合它的
    // tool(result) / 并发已接单状态时，才归入前一块 worklog；其余任何后续工具或状态必须
    // 留在动作卡片下方开启新块，确保派单/接力/审核卡片真正隔断对话流。
    if (last?.type === 'action' && isClosingWorkEvent(event)) {
      let workIdx = turn.items.length - 1
      while (workIdx >= 0 && turn.items[workIdx].type === 'action') workIdx--
      const target = workIdx >= 0 ? turn.items[workIdx] : undefined
      if (target?.type === 'work' && openToolCount(target.work) > 0) {
        target.work.push(event)
        return
      }
    }
    turn.items.push({ type: 'work', work: [event] })
  }
  for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
    const event = events[eventIndex]
    if (event.kind === 'user') {
      open(event.text ?? '', event.seq, eventIndex, validTs(event.ts))
      continue
    }
    const protocolAction = extractProtocolAction(event)
    if (event.kind === 'status' && !protocolAction && (isFeedbackBoundaryEvent(event) || FEEDBACK_TURN_RE.test(event.text ?? ''))) {
      if (current && (current.items.length > 0 || current.done)) {
        closeText(current)
        current.done = true
        current = open(null, event.seq, eventIndex, validTs(event.ts))
      }
      const nextTurn = current ?? open(null, event.seq, eventIndex, validTs(event.ts))
      nextTurn.sysNotes.push(event.text ?? '')
      continue
    }
    let turn = current ?? open(null, event.seq, eventIndex, validTs(event.ts))
    if (
      turn.done
      && (
        event.kind === 'text'
        || event.kind === 'final'
        || event.kind === 'tool'
        || protocolAction !== null
        || (event.kind === 'status' && CLI_TURN_INIT_RE.test(event.text ?? ''))
      )
    ) {
      turn = open(null, event.seq, eventIndex, validTs(event.ts))
    }
    if (protocolAction) {
      closeText(turn)
      turn.items.push({ type: 'action', action: protocolAction, seq: event.seq, ts: event.ts })
      continue
    }
    if (event.kind === 'text') {
      const last = turn.items[turn.items.length - 1]
      turn.streamed += event.text ?? ''
      if (last?.type === 'text' && !last.closed) last.text += event.text ?? ''
      else turn.items.push({ type: 'text', text: event.text ?? '', closed: false })
    } else if (event.kind === 'tool') {
      pushWork(turn, event)
    } else if (event.kind === 'final') {
      const finalText = squashText(event.text ?? '')
      const last = turn.items[turn.items.length - 1]
      // 终态全文与流式累计做空白不敏感的包含判断（与 zcode mergeTurnTexts 同规则）。
      // 流式累计被包含时（服务端流中途断流后终态补发全文，或终态原样重发），
      // 已流的文本气泡全是残影：整体收敛为单一终态气泡，避免「残影 + 终态」双份回复。
      const compact = (value: string) => value.replace(/\s+/g, '')
      const fullFinal = compact(event.text ?? '')
      const fullStreamed = compact(turn.streamed)
      if (fullFinal !== '' && fullStreamed !== '' && fullFinal.includes(fullStreamed)) {
        const firstBubble = turn.items.findIndex((item) => item.type === 'text' || item.type === 'final')
        const items: TurnItem[] = turn.items.filter((item) => item.type === 'work' || item.type === 'action')
        items.splice(firstBubble >= 0 ? firstBubble : items.length, 0, { type: 'final', text: event.text ?? '' })
        turn.items = items
      } else if (absorbFinalFragments(turn, event.text ?? '', compact)) {
        // 终态已把流式碎片（含被 status 工作项切碎的多段）收敛为单一气泡
      } else if (last?.type === 'text' && !last.closed) {
        // 终态只含最后一条 assistant 消息（zcode 协议语义）：末尾开放气泡就地转正。
        // 空 final（zcode 以 response || error || '' 兜底发出）不能拿空终态抹掉
        // 已流式展示的正文——就地收口保留内容
        if (finalText) turn.items[turn.items.length - 1] = { type: 'final', text: event.text ?? '' }
        else last.closed = true
      } else if (finalText) {
        const duplicate = turn.items.some((item) => (item.type === 'text' || item.type === 'final') && squashText(item.text) === finalText)
        if (!duplicate) turn.items.push({ type: 'final', text: event.text ?? '' })
      }
      turn.done = true
    } else if (event.kind === 'usage') {
      turn.usage = mergeTurnUsage(turn.usage, cleanUsage(event.data))
    } else if (event.kind === 'status' && SYS_NOTE_RE.test(event.text ?? '')) {
      turn.sysNotes.push(event.text ?? '')
    } else {
      pushWork(turn, event)
    }
  }
  const hasStructuredAction = list.some((t) => t.items.some((item) => item.type === 'action'))
  const shouldDedupeXml = dedupeXmlDelegates !== undefined ? dedupeXmlDelegates : !hasStructuredAction
  if (shouldDedupeXml) dedupeDelegateCards(list, seenDelegates)
  if (list.length && list[0].userText == null) list[0].userText = prompt || null
  if (!list.length && prompt) {
    list.push({ userText: prompt, firstSeq: 0, items: [], sysNotes: [], usage: null, done: false, streamed: '' })
    starts.push(0)
  }
  return { turns: list, starts }
}

export function buildTurns(events: TaskEvent[], prompt = '', opts?: TurnModelOptions): Turn[] {
  return buildTurnsIndexed(events, prompt, undefined, opts?.dedupeXmlDelegates).turns
}

function collectSeenDelegates(turns: readonly Turn[]): Set<string> {
  const seen = new Set<string>()
  for (const turn of turns) {
    for (const item of turn.items) {
      if ((item.type !== 'text' && item.type !== 'final') || !item.text.includes('<delegate')) continue
      const codeRanges = collectCodeRanges(item.text)
      DELEGATE_BLOCK_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = DELEGATE_BLOCK_RE.exec(item.text)) !== null) {
        if (codeRangeAt(match.index, codeRanges)) continue
        const key = `${match[1].match(DELEGATE_TO_ATTR_RE)?.[1] ?? ''}\n${match[2].trim()}`
        seen.add(key)
      }
    }
  }
  return seen
}

export function useTurnModel(events: TaskEvent[], prompt: string, opts?: TurnModelOptions) {
  const dedupeXmlDelegates = opts?.dedupeXmlDelegates
  const cacheRef = useRef<{
    events: TaskEvent[]
    firstEvent: TaskEvent | undefined
    lastEvent: TaskEvent | undefined
    eventLength: number
    prompt: string
    dedupeXmlDelegates: boolean | undefined
    turns: Turn[]
    starts: number[]
  } | null>(null)

  return useMemo(() => {
    const prev = cacheRef.current
    if (
      prev
      && prev.prompt === prompt
      && prev.dedupeXmlDelegates === dedupeXmlDelegates
      && prev.eventLength > 0
      && events.length >= prev.eventLength
      && events[0] === prev.firstEvent
      && events[prev.eventLength - 1] === prev.lastEvent
    ) {
      if (events.length === prev.eventLength && events === prev.events) {
        return prev.turns
      }
      if (events.length === prev.eventLength) {
        return prev.turns
      }
      const prefixEnd = Math.max(0, prev.turns.length - 2)
      const tailEventStart = prev.starts[prefixEnd] ?? 0
      const prefix = prefixEnd > 0 ? prev.turns.slice(0, prefixEnd) : []
      const prefixHasAction = prefix.some((turn) => turn.items.some((item) => item.type === 'action'))
      const effectiveDedupe = dedupeXmlDelegates !== undefined ? dedupeXmlDelegates : (prefixHasAction ? false : undefined)
      const seenDelegates = prefix.length > 0 && effectiveDedupe !== false ? collectSeenDelegates(prefix) : undefined
      const { turns: tailTurns, starts: tailStarts } = buildTurnsIndexed(
        events.slice(tailEventStart),
        prefixEnd === 0 ? prompt : '',
        seenDelegates,
        effectiveDedupe
      )
      const mergedTurns = prefix.length > 0 ? [...prefix, ...tailTurns] : tailTurns
      const mergedStarts = prefixEnd > 0
        ? [...prev.starts.slice(0, prefixEnd), ...tailStarts.map((idx) => idx + tailEventStart)]
        : tailStarts
      cacheRef.current = {
        events,
        firstEvent: events[0],
        lastEvent: events[events.length - 1],
        eventLength: events.length,
        prompt,
        dedupeXmlDelegates,
        turns: mergedTurns,
        starts: mergedStarts
      }
      return mergedTurns
    }

    const built = buildTurnsIndexed(events, prompt, undefined, dedupeXmlDelegates)
    cacheRef.current = {
      events,
      firstEvent: events[0],
      lastEvent: events[events.length - 1],
      eventLength: events.length,
      prompt,
      dedupeXmlDelegates,
      turns: built.turns,
      starts: built.starts
    }
    return built.turns
  }, [events, prompt, dedupeXmlDelegates])
}

export function navSummary(turn: Turn, index: number): string {
  const first = (turn.userText ?? '').split('\n')[0].trim()
  if (!first) return index === 0 ? '初始任务' : `回合 ${index + 1}`
  return first.length > 24 ? first.slice(0, 24) + '…' : first
}

const ADDITIVE_USAGE_KEYS = new Set([
  'inputTokens', 'input_tokens', 'inputTokenCount', 'promptTokens',
  'outputTokens', 'output_tokens', 'outputTokenCount', 'completionTokens',
  'totalTokens', 'total_tokens', 'tokenCount',
  'thinkingTokens', 'reasoningTokens',
  'cacheReadTokens', 'cache_read_input_tokens', 'cacheReadInputTokens',
  'cache_creation_input_tokens', 'cacheCreationInputTokens',
  'costUsd', 'cost_usd', 'costUSD', 'total_cost_usd',
  'durationMs', 'duration_ms', 'elapsedMs'
])

function mergeTurnUsage(prev: Record<string, unknown> | null, incoming: Record<string, unknown>): Record<string, unknown> {
  if (!prev) return incoming
  const next: Record<string, unknown> = { ...prev }
  for (const [key, value] of Object.entries(incoming)) {
    const existing = next[key]
    if (ADDITIVE_USAGE_KEYS.has(key) && typeof existing === 'number' && Number.isFinite(existing) && typeof value === 'number' && Number.isFinite(value)) {
      next[key] = existing + value
    } else {
      next[key] = value
    }
  }
  return next
}

export function cleanUsage(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== 'object') return {}
  return Object.fromEntries(Object.entries(data as Record<string, unknown>).filter(([, value]) => value !== undefined && value !== null && value !== ''))
}

export function classifyTool(name: string): 'reads' | 'commands' | 'edits' | 'other' {
  const normalized = name.toLowerCase()
  if (/^(read|grep|glob|ls|find|search|view|cat|notebookread)/.test(normalized)) return 'reads'
  if (/^(bash|shell|exec|run|terminal|command)/.test(normalized)) return 'commands'
  if (/^(edit|write|multiedit|notebookedit|applypatch|apply_patch|replace)/.test(normalized)) return 'edits'
  return 'other'
}
