import { useMemo, useRef } from 'react'
import { extractRequestSpanStamp, type RequestSpanStamp } from '../../../shared/dispatch-identity'
import {
  extractMonitorEventData,
  extractProtocolAction,
  isFeedbackBoundaryEvent,
  taskEventType,
  type MonitorEventData,
  type ProtocolActionData,
  type Task,
  type TaskEvent
} from '../../../shared/types'
import { codeRangeAt, collectCodeRanges } from '../utils/markdownCodeRanges'
import { isRetryNotice, isRetryProgress, sameRetryScope } from './retryState'

export type TurnItem =
  | { type: 'text'; text: string; closed: boolean }
  | { type: 'final'; text: string }
  | { type: 'work'; work: TaskEvent[]; monitors?: MonitorTimelineGroup[] }
  | { type: 'action'; action: ProtocolActionData; seq: number; ts: number }

export type WorkLogEntry =
  | { kind: 'event'; event: TaskEvent }
  | { kind: 'monitor'; group: MonitorTimelineGroup }

/** 将单个 work 块内的普通事件与监测组按真实发生顺序（event.seq vs group.firstSeq）稳定归并 */
export function mergeWorkLogEntries(
  work: readonly TaskEvent[],
  monitors?: readonly MonitorTimelineGroup[]
): WorkLogEntry[] {
  if (!monitors || monitors.length === 0) {
    return work.map((event) => ({ kind: 'event' as const, event }))
  }
  const result: WorkLogEntry[] = []
  let workIndex = 0
  let monitorIndex = 0
  while (workIndex < work.length && monitorIndex < monitors.length) {
    const event = work[workIndex]
    const group = monitors[monitorIndex]
    if (event.seq <= group.firstSeq) {
      result.push({ kind: 'event', event })
      workIndex++
    } else {
      result.push({ kind: 'monitor', group })
      monitorIndex++
    }
  }
  while (workIndex < work.length) {
    result.push({ kind: 'event', event: work[workIndex] })
    workIndex++
  }
  while (monitorIndex < monitors.length) {
    result.push({ kind: 'monitor', group: monitors[monitorIndex] })
    monitorIndex++
  }
  return result
}

/** 定位回合内最后一条非空汇报消息（final 或 text）的索引，不存在则返回 -1 */
export function findLastReportItemIndex(items: readonly TurnItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.type === 'final' || item.type === 'text') {
      if (squashText(item.text)) return i
    }
  }
  return -1
}

export interface MonitorTimelineEntry {
  seq: number
  ts: number
  text: string
  data: MonitorEventData
  execution?: TaskEvent['execution']
}

export interface MonitorTimelineGroup {
  monitorId: string
  monitorKind: MonitorEventData['monitorKind']
  target: MonitorEventData['target']
  firstSeq: number
  lastSeq: number
  latest: MonitorTimelineEntry
  entries: MonitorTimelineEntry[]
  reconciled: boolean
  orphaned: boolean
}

export interface DetachedMonitorGroup {
  /** 位于第几个回合之后（-1 表示所有回合之前；0 表示第 1 回合之后，以此类推） */
  afterTurnIndex: number
  group: MonitorTimelineGroup
}

export interface TurnTimelineModel {
  turns: Turn[]
  detachedMonitors: DetachedMonitorGroup[]
}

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
  /** 仅保存各执行尚未恢复的最后一条提示，完整事件仍在工作记录。 */
  pendingRetries?: TaskEvent[]
  /** 该回合内的折叠监测记录（仅在存在回合内 monitor 事件时设置） */
  monitors?: MonitorTimelineGroup[]
  /** 所属用户输入跨度 ID（由 user 事件 data.requestSpan 盖戳，后续无 user 事件回合沿用前一回合跨度） */
  requestSpanId?: string
  /** 所属跨度内任一 user 事件戳声明 leaderCapable=true 时置为 true */
  requestSpanLeaderCapable?: true
  /** 该回合是否为所属跨度的最后一个回合（供时间线在其后挂载一条调度事实条） */
  isRequestSpanLastTurn?: true
}

const SYS_NOTE_RE = /(第\s*\d+\s*轮|拒绝派给|未找到可驱使|自动重试|不再下派|回灌|集成|提前归池|脑内会议|调查尚未完成|调查未产出结果)/
// 编排层把子单/拒单/调查/咨询结果回灌给领队开启新一轮时的边界状态：
// 即使上一轮（例如 MCP 纯派单无多余正文）未发 final，也必须在此收口旧回合、另起新回合，
// 避免回灌后的工具与审核回执续进上一轮已折叠的工作记录。
// 新事件优先识别结构化 type='agentdeck.feedback' + boundary='turn-start'，历史日志继续由正则兜底。
const FEEDBACK_TURN_RE = /(结果已回灌|回灌最后一轮结果|已先行回灌领队|原因回灌给领队改派|原因回灌给领队|调查结果已回灌|调查尚未完成|调查未产出结果|咨询回复已回灌|脑内会议纪要已回灌)/
const CLI_TURN_INIT_RE = /^(?:claude|codex|agy|zcode|opencode|dsh|pi|workbuddy)\s+/i
const squashText = (value: string) => value.replace(/\s+/g, ' ').trim()

/** 要单独画卡片的协作动作。正文审核在回复里已有标记，按普通状态留在原回合。 */
function cardAction(event: TaskEvent): ProtocolActionData | null {
  const action = extractProtocolAction(event)
  return action?.kind === 'review' && action.fromText ? null : action
}

// final 后这些事件可以单独开轮，但仍可能在收尾上一轮的监测。
function isCleanupStart(event: TaskEvent): boolean {
  if (event.kind === 'user') return false
  if (cardAction(event)) return true
  if (event.kind === 'status') {
    return !isFeedbackBoundaryEvent(event) && !FEEDBACK_TURN_RE.test(event.text ?? '') && CLI_TURN_INIT_RE.test(event.text ?? '')
  }
  return event.kind === 'tool' || (event.kind === 'final' && !event.text?.trim())
}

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

function createMonitorGroup(entry: MonitorTimelineEntry): MonitorTimelineGroup {
  return {
    monitorId: entry.data.monitorId,
    monitorKind: entry.data.monitorKind,
    target: { ...entry.data.target },
    firstSeq: entry.seq,
    lastSeq: entry.seq,
    latest: entry,
    entries: [entry],
    reconciled: entry.data.reconciled === true,
    orphaned: entry.data.orphaned === true
  }
}

function appendMonitorEntry(group: MonitorTimelineGroup, entry: MonitorTimelineEntry): void {
  group.monitorKind = entry.data.monitorKind
  group.target = { ...group.target, ...entry.data.target }
  group.firstSeq = Math.min(group.firstSeq, entry.seq)
  group.lastSeq = Math.max(group.lastSeq, entry.seq)
  if (entry.seq >= group.latest.seq) group.latest = entry
  group.entries.push(entry)
  if (entry.data.reconciled === true) group.reconciled = true
  if (entry.data.orphaned !== undefined) {
    group.orphaned = entry.data.orphaned
  } else if (
    entry.data.phase === 'ended'
    && (entry.data.targetOutcome === 'succeeded' || entry.data.targetOutcome === 'failed')
  ) {
    group.orphaned = false
  }
}

function annotateTurnSpans(turns: Turn[]): Turn[] {
  const lastIndexBySpan = new Map<string, number>()
  const leaderCapableBySpan = new Map<string, true>()
  for (let i = 0; i < turns.length; i++) {
    const spanId = turns[i].requestSpanId
    if (!spanId) continue
    lastIndexBySpan.set(spanId, i)
    if (turns[i].requestSpanLeaderCapable) leaderCapableBySpan.set(spanId, true)
  }
  if (lastIndexBySpan.size === 0) return turns
  let changed = false
  const next = turns.map((turn, i) => {
    const spanId = turn.requestSpanId
    if (!spanId) return turn
    const wantLast = lastIndexBySpan.get(spanId) === i
    const wantCap = leaderCapableBySpan.get(spanId) === true
    if (Boolean(turn.isRequestSpanLastTurn) === wantLast && Boolean(turn.requestSpanLeaderCapable) === wantCap) {
      return turn
    }
    changed = true
    const copy: Turn = { ...turn }
    if (wantLast) copy.isRequestSpanLastTurn = true
    else delete copy.isRequestSpanLastTurn
    if (wantCap) copy.requestSpanLeaderCapable = true
    else delete copy.requestSpanLeaderCapable
    return copy
  })
  return changed ? next : turns
}

function buildTurnsIndexed(
  events: readonly TaskEvent[],
  prompt = '',
  seenDelegates?: Set<string>,
  dedupeXmlDelegates?: boolean,
  turnIndexOffset = 0,
  priorMonitorIds?: ReadonlySet<string>,
  priorSpanId?: string
): { turns: Turn[]; starts: number[]; detachedMonitors: DetachedMonitorGroup[] } {
  const list: Turn[] = []
  const starts: number[] = []
  const detachedMonitors: DetachedMonitorGroup[] = []
  const inTurnOwners = new Map<string, number>()
  const detachedOwners = new Set<string>()
  const detachedByKey = new Map<string, DetachedMonitorGroup>()
  const inTurnGroupsByTurn = new WeakMap<Turn, Map<string, MonitorTimelineGroup>>()
  let current: Turn | null = null
  let cleanupStart = turnIndexOffset
  const open = (
    userText: string | null,
    firstSeq: number,
    eventIndex: number,
    startedAt?: number,
    userStamp?: RequestSpanStamp | null
  ) => {
    const spanId = userStamp !== undefined
      ? userStamp?.id
      : (list.length > 0 ? list[list.length - 1].requestSpanId : priorSpanId)
    const leaderCapable = userStamp?.leaderCapable === true
    if (!isCleanupStart(events[eventIndex])) cleanupStart = turnIndexOffset + list.length
    current = {
      userText,
      firstSeq,
      ...(startedAt ? { startedAt } : {}),
      items: [],
      sysNotes: [],
      usage: null,
      done: false,
      streamed: '',
      ...(spanId ? { requestSpanId: spanId } : {}),
      ...(leaderCapable ? { requestSpanLeaderCapable: true as const } : {})
    }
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
  // 将首次归属本回合的监测组按时序挂入对应 work 块：
  // 紧跟已有 work 块则并入；正在流式生成的开放 text 气泡绝不被监测事件关闭/撕裂，
  // 优先并入紧邻其前的 work 块，否则在开放 text 正前方插入仅含 monitors 的 work 块；
  // action 卡片后只有紧邻的「仍有在途工具」的 work 块可收纳，否则在末尾开启新块。
  const attachMonitorGroup = (turn: Turn, group: MonitorTimelineGroup) => {
    const last = turn.items[turn.items.length - 1]
    if (last?.type === 'work') {
      if (last.monitors) last.monitors.push(group)
      else last.monitors = [group]
      return
    }
    if (last?.type === 'text' && !last.closed) {
      const prev = turn.items[turn.items.length - 2]
      if (prev?.type === 'work') {
        if (prev.monitors) prev.monitors.push(group)
        else prev.monitors = [group]
      } else {
        turn.items.splice(turn.items.length - 1, 0, { type: 'work', work: [], monitors: [group] })
      }
      return
    }
    if (last?.type === 'action') {
      let workIdx = turn.items.length - 1
      while (workIdx >= 0 && turn.items[workIdx].type === 'action') workIdx--
      const target = workIdx >= 0 ? turn.items[workIdx] : undefined
      if (target?.type === 'work' && openToolCount(target.work) > 0) {
        if (target.monitors) target.monitors.push(group)
        else target.monitors = [group]
        return
      }
    }
    turn.items.push({ type: 'work', work: [], monitors: [group] })
  }
  for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
    const event = events[eventIndex]
    if (event.kind === 'monitor') {
      const data = extractMonitorEventData(event)
      if (!data) continue
      const entry: MonitorTimelineEntry = {
        seq: event.seq,
        ts: event.ts,
        text: event.text ?? '',
        data,
        ...(event.execution !== undefined ? { execution: event.execution } : {})
      }
      const monitorId = data.monitorId
      const currentTurnIndex = turnIndexOffset + list.length - 1
      const ownerTurnIndex = inTurnOwners.get(monitorId)
      if (ownerTurnIndex !== undefined && ownerTurnIndex >= cleanupStart && ownerTurnIndex < currentTurnIndex
        && !data.reconciled && !detachedOwners.has(monitorId)) {
        const owner = list[ownerTurnIndex - turnIndexOffset]
        const group = inTurnGroupsByTurn.get(owner)?.get(monitorId)
        const prior = group?.latest.execution
        if (group && (!prior || !event.execution || (prior.runId === event.execution.runId
          && (!prior.turnId || !event.execution.turnId || prior.turnId === event.execution.turnId)))) {
          appendMonitorEntry(group, entry)
          continue
        }
      }
      const ownedByEarlierTurn =
        priorMonitorIds?.has(monitorId) === true
        || detachedOwners.has(monitorId)
        || (ownerTurnIndex !== undefined && ownerTurnIndex !== currentTurnIndex)

      if (current !== null && data.reconciled !== true && !ownedByEarlierTurn) {
        let groupMap = inTurnGroupsByTurn.get(current)
        if (!groupMap) {
          groupMap = new Map<string, MonitorTimelineGroup>()
          inTurnGroupsByTurn.set(current, groupMap)
        }
        const existing = groupMap.get(monitorId)
        if (existing) {
          inTurnOwners.set(monitorId, currentTurnIndex)
          appendMonitorEntry(existing, entry)
        } else {
          const owner = current
          const group = createMonitorGroup(entry)
          groupMap.set(monitorId, group)
          inTurnOwners.set(monitorId, currentTurnIndex)
          if (!owner.monitors) owner.monitors = [group]
          else owner.monitors.push(group)
          attachMonitorGroup(owner, group)
        }
      } else {
        cleanupStart = currentTurnIndex + 1
        detachedOwners.add(monitorId)
        const key = `${currentTurnIndex}\0${monitorId}`
        const existing = detachedByKey.get(key)
        if (existing) {
          appendMonitorEntry(existing.group, entry)
        } else {
          const detached: DetachedMonitorGroup = { afterTurnIndex: currentTurnIndex, group: createMonitorGroup(entry) }
          detachedByKey.set(key, detached)
          detachedMonitors.push(detached)
        }
      }
      continue
    }
    if (event.kind === 'user') {
      open(event.text ?? '', event.seq, eventIndex, validTs(event.ts), extractRequestSpanStamp(event))
      continue
    }
    const protocolAction = cardAction(event)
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
    if ((event.kind === 'text' || event.kind === 'final') && event.text?.trim()) {
      cleanupStart = turnIndexOffset + list.length - 1
    }
    if (protocolAction) {
      closeText(turn)
      turn.items.push({ type: 'action', action: protocolAction, seq: event.seq, ts: event.ts })
      continue
    }
    const retryNotice = isRetryNotice(event)
    if (turn.pendingRetries && (retryNotice || isRetryProgress(event) || event.kind === 'error'
      || (event.kind === 'status' && event.text?.startsWith('Pi 自动重试失败')))) {
      turn.pendingRetries = turn.pendingRetries.filter((notice) => !sameRetryScope(notice, event))
      if (!turn.pendingRetries.length) delete turn.pendingRetries
    }
    if (retryNotice) {
      turn.pendingRetries ??= []
      turn.pendingRetries.push(event)
      pushWork(turn, event)
    } else if (event.kind === 'text' && taskEventType(event) === 'reasoning.delta') {
      pushWork(turn, event)
    } else if (event.kind === 'text') {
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
        // 已流式展示的正文——就地收口保留内容。
        // 旧日志（dsh 分片 / codex 多条 agent_message）里流式正文是完整回复而 final 只回放最后一条：
        // 气泡去空白后以 final 结尾时，保留气泡完整正文转正，前文不再被 final 覆盖丢失；
        // final 与流式内容完全不同时仍以 final 为准（历史行为不变）。
        if (finalText) {
          const lastText = last.text
          const kept = lastText && compact(lastText).endsWith(fullFinal) ? lastText : (event.text ?? '')
          turn.items[turn.items.length - 1] = { type: 'final', text: kept }
        } else last.closed = true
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
  if (turnIndexOffset === 0 && list.length && list[0].userText == null) list[0].userText = prompt || null
  if (turnIndexOffset === 0 && !list.length && prompt) {
    list.push({ userText: prompt, firstSeq: 0, items: [], sysNotes: [], usage: null, done: false, streamed: '' })
    starts.push(0)
  }
  return { turns: list, starts, detachedMonitors }
}

export function buildTurnTimeline(events: TaskEvent[], prompt = '', opts?: TurnModelOptions): TurnTimelineModel {
  const { turns, detachedMonitors } = buildTurnsIndexed(events, prompt, undefined, opts?.dedupeXmlDelegates)
  return { turns: annotateTurnSpans(turns), detachedMonitors }
}

export function buildTurns(events: TaskEvent[], prompt = '', opts?: TurnModelOptions): Turn[] {
  return buildTurnTimeline(events, prompt, opts).turns
}

function collectMonitorIds(turns: readonly Turn[], detached: readonly DetachedMonitorGroup[]): Set<string> {
  const ids = new Set<string>()
  for (const turn of turns) {
    if (!turn.monitors) continue
    for (const group of turn.monitors) ids.add(group.monitorId)
  }
  for (const entry of detached) ids.add(entry.group.monitorId)
  return ids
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

interface TimelineBuild {
  events: TaskEvent[]
  eventLength: number
  prompt: string
  dedupeXmlDelegates: boolean | undefined
  hasStructuredAction: boolean
  model: TurnTimelineModel
  starts: number[]
}

// 按事件数组引用记住已建好的模型：缓存的事件切回来时直接复用，随数组一起回收。
const builtTimelines = new WeakMap<TaskEvent[], TimelineBuild>()

export function useTurnTimeline(events: TaskEvent[], prompt: string, opts?: TurnModelOptions): TurnTimelineModel {
  const dedupeXmlDelegates = opts?.dedupeXmlDelegates
  const cacheRef = useRef<TimelineBuild | null>(null)

  return useMemo(() => {
    const remember = (build: TimelineBuild) => {
      cacheRef.current = build
      builtTimelines.set(build.events, build)
    }
    const stored = builtTimelines.get(events)
    if (stored && stored.prompt === prompt && stored.dedupeXmlDelegates === dedupeXmlDelegates) {
      cacheRef.current = stored
      return stored.model
    }
    const prev = cacheRef.current
    if (
      prev
      && prev.prompt === prompt
      && prev.dedupeXmlDelegates === dedupeXmlDelegates
    ) {
      if (events === prev.events) {
        return prev.model
      }
      if (prev.eventLength > 0 && events.length >= prev.eventLength) {
        // 严格核对前 prev.eventLength 项逐项引用一致：eventMerge 同 seq 替换中间事件（如 monitor 升格 reconciled/orphaned）
        // 时绝不复用旧模型或旧冻结 prefix，确保与全量 buildTurnTimeline 100% 等价
        let prefixIntact = true
        for (let i = 0; i < prev.eventLength; i++) {
          if (events[i] !== prev.events[i]) {
            prefixIntact = false
            break
          }
        }
        if (prefixIntact) {
          if (events.length === prev.eventLength) {
            remember({ ...prev, events })
            return prev.model
          }
          // 缺省 dedupeXmlDelegates 模式下若新追加事件首次出现结构化协议动作，需整表重建以对齐全量口径
          let appendedActionFlip = false
          if (dedupeXmlDelegates === undefined && !prev.hasStructuredAction) {
            for (let i = prev.eventLength; i < events.length; i++) {
              if (cardAction(events[i])) {
                appendedActionFlip = true
                break
              }
            }
          }
          if (!appendedActionFlip) {
            let prefixEnd = Math.max(0, prev.model.turns.length - 2)
            // 收尾轮可能更新原监测组，连同其所属轮重建，不能写入冻结前缀。
            while (prefixEnd > 0 && isCleanupStart(events[prev.starts[prefixEnd]])) prefixEnd--
            const tailEventStart = prefixEnd > 0 ? (prev.starts[prefixEnd] ?? 0) : 0
            const prefix = prefixEnd > 0 ? prev.model.turns.slice(0, prefixEnd) : []
            const prefixDetached = prefixEnd > 0
              ? prev.model.detachedMonitors.filter((item) => item.afterTurnIndex < prefixEnd)
              : []
            const prefixHasAction = prefix.some((turn) => turn.items.some((item) => item.type === 'action'))
            const effectiveDedupe = dedupeXmlDelegates !== undefined ? dedupeXmlDelegates : (prefixHasAction ? false : undefined)
            const seenDelegates = prefix.length > 0 && effectiveDedupe !== false ? collectSeenDelegates(prefix) : undefined
            const priorMonitorIds = prefixEnd > 0 ? collectMonitorIds(prefix, prefixDetached) : undefined
            const priorSpanId = prefix.length > 0 ? prefix[prefix.length - 1].requestSpanId : undefined
            const { turns: tailTurns, starts: tailStarts, detachedMonitors: tailDetached } = buildTurnsIndexed(
              events.slice(tailEventStart),
              prefixEnd === 0 ? prompt : '',
              seenDelegates,
              effectiveDedupe,
              prefixEnd,
              priorMonitorIds,
              priorSpanId
            )
            const mergedTurns = annotateTurnSpans(prefix.length > 0 ? [...prefix, ...tailTurns] : tailTurns)
            const mergedStarts = prefixEnd > 0
              ? [...prev.starts.slice(0, prefixEnd), ...tailStarts.map((idx) => idx + tailEventStart)]
              : tailStarts
            const mergedDetached = prefixEnd > 0
              ? [...prefixDetached, ...tailDetached]
              : tailDetached
            const hasStructuredAction = prev.hasStructuredAction
              || tailTurns.some((turn) => turn.items.some((item) => item.type === 'action'))
            const model: TurnTimelineModel = { turns: mergedTurns, detachedMonitors: mergedDetached }
            remember({
              events,
              eventLength: events.length,
              prompt,
              dedupeXmlDelegates,
              hasStructuredAction,
              model,
              starts: mergedStarts
            })
            return model
          }
        }
      }
    }

    const built = buildTurnsIndexed(events, prompt, undefined, dedupeXmlDelegates)
    const model: TurnTimelineModel = { turns: annotateTurnSpans(built.turns), detachedMonitors: built.detachedMonitors }
    const hasStructuredAction = built.turns.some((turn) => turn.items.some((item) => item.type === 'action'))
    remember({
      events,
      eventLength: events.length,
      prompt,
      dedupeXmlDelegates,
      hasStructuredAction,
      model,
      starts: built.starts
    })
    return model
  }, [events, prompt, dedupeXmlDelegates])
}

export function useTurnModel(events: TaskEvent[], prompt: string, opts?: TurnModelOptions): Turn[] {
  return useTurnTimeline(events, prompt, opts).turns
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

/** codex 每回合上报的是整个会话的累计值（旧日志没有 usageScope，靠 cached_input_tokens 识别） */
const isSessionUsage = (usage: Record<string, unknown>) => usage.usageScope === 'session' || 'cached_input_tokens' in usage
const DURATION_USAGE_KEYS = new Set(['durationMs', 'duration_ms', 'elapsedMs'])

export function mergeTurnUsage(prev: Record<string, unknown> | null, incoming: Record<string, unknown>): Record<string, unknown> {
  if (!prev) return incoming
  const next: Record<string, unknown> = { ...prev }
  // 同一会话的累计快照取最新一份，相加会重复计算；耗时始终是单回合的，照常累加
  const snapshot = isSessionUsage(prev) && isSessionUsage(incoming) && prev.usageSessionId === incoming.usageSessionId
  for (const [key, value] of Object.entries(incoming)) {
    const existing = next[key]
    if (ADDITIVE_USAGE_KEYS.has(key) && !(snapshot && !DURATION_USAGE_KEYS.has(key)) && typeof existing === 'number' && Number.isFinite(existing) && typeof value === 'number' && Number.isFinite(value)) {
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
