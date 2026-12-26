/**
 * 团队会议 v3 界面的纯推导：步骤条、发言顺序、顶部提示语、聊天分组与折叠默认值、
 * 文档条目文案、原稿对照。状态与统计一律走契约里的 resolveEntry / countEntries /
 * entryOptions / splitMeetingSpeech / sectionTitle，这里只做排版所需的取舍。
 */
import {
  countEntries,
  entryOptions,
  resolveEntry,
  splitMeetingSpeech,
  type MeetingDoc,
  type MeetingDocOp,
  type MeetingEntry,
  type MeetingEntryOption,
  type MeetingEntryView,
  type MeetingKind,
  type MeetingRoom,
  type MeetingSeat,
  type MeetingSection,
  type MeetingSource,
  type MeetingSpeechChange,
  type MeetingSpeechParts
} from '../../../../shared/meeting-room'
import type { Meeting, MeetingTurnDetail } from '../../../../shared/meeting'

export type NameOf = (agentId: string) => string

export function memberIdsOf(meeting: Pick<Meeting, 'participants'>): string[] {
  return meeting.participants.map((item) => item.agentId)
}

export function isDone(meeting: Pick<Meeting, 'status' | 'room'>): boolean {
  return meeting.status === 'concluded' || meeting.room?.step === 'done'
}

type StopFields = Pick<Meeting, 'status' | 'stopState' | 'stopIntent'>

/** 进程没确认退出、但用户没点过停止：会议照常可用，继续或重开时后端先收口 */
export function exitPending(meeting: StopFields): boolean {
  return meeting.stopState === 'failed' && meeting.stopIntent !== 'cancel' && (meeting.status === 'waiting_user' || meeting.status === 'concluded')
}

/** 正在停止，或用户点的停止没成：只留停止相关操作 */
export function stopBlocked(meeting: StopFields): boolean {
  return !!meeting.stopState && !exitPending(meeting)
}

/** 还没谈定的处数。顶部提示与圈标题共用，不另起口径 */
export function openCounts(meeting: Pick<Meeting, 'participants' | 'room'>, doc: MeetingDoc | null): { objected: number; pending: number; onlyIssues: boolean } {
  const room = meeting.room!
  const ids = memberIdsOf(meeting)
  const counts = doc ? countEntries(doc, ids, docArea(room)) : room.counts
  // 改稿的评审会有正文和问题两份清单。已对应到正文的问题跟着正文算，不重复数；
  // 但分歧只写在问题自己身上、正文那边没人反对时，仍要算一处
  const issues = { objected: 0, pending: 0 }
  if (doc && docArea(room) === 'doc') {
    for (const entry of doc.entries) {
      if (entry.area !== 'issue') continue
      const { status } = resolveEntry(doc, entry, ids)
      const linked = doc.entries.filter((item) => item.area === 'doc' && entry.linkedIds?.includes(item.id) && !isRemoved(doc, item, ids))
      if (status === 'objected' && !linked.some((item) => resolveEntry(doc, item, ids).status === 'objected')) issues.objected += 1
      else if (status === 'pending' && !linked.length) issues.pending += 1
    }
  }
  return { objected: counts.objected + issues.objected, pending: counts.pending + issues.pending, onlyIssues: !counts.objected && issues.objected > 0 }
}

/* ------------------------------------------------------------------ 头部 */

export function clockText(at: number | undefined): string {
  if (!at || !Number.isFinite(at)) return ''
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function elapsedText(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return ''
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const rest = minutes % 60
  return rest ? `${Math.floor(minutes / 60)} 小时 ${rest} 分` : `${Math.floor(minutes / 60)} 小时`
}

export interface StepView { label: string; state: 'past' | 'cur' | 'future'; sub?: string }

const STEP_LABELS: Record<MeetingKind, string[]> = {
  idea: ['先问你', '第一轮', '轮流聊', '看一遍', '结束'],
  review: ['第一轮', '逐个问题聊', '复查', '结束']
}

export function stepViews(meeting: Pick<Meeting, 'status' | 'room'>): StepView[] {
  const room = meeting.room!
  const labels = STEP_LABELS[room.kind]
  const order: Record<MeetingRoom['step'], number> = room.kind === 'idea'
    ? { questions: 0, scope: 1, first: 1, laps: 2, final: 3, done: 4 }
    : { questions: 0, scope: 0, first: 0, laps: 1, final: 2, done: 3 }
  const done = isDone(meeting)
  const current = order[room.step]
  return labels.map((label, index) => {
    const state = done || index < current ? 'past' : index === current ? 'cur' : 'future'
    let sub: string | undefined
    // 看一遍之后重开：手上的段号是「看一遍」的序号，不是圈数
    if (state === 'cur' && room.step === 'laps' && room.section.kind !== 'final') {
      sub = `第 ${room.section.n} 圈${room.lapsLeft > 1 ? `，还剩 ${room.lapsLeft} 圈` : ''}`
    }
    return { label, state, ...(sub ? { sub } : {}) }
  })
}

export type SeatTone = 'done' | 'now' | 'stuck' | 'wait' | 'turn'
export interface SeatView {
  agentId: string
  tone: SeatTone
  label: string
  icon: 'check' | 'wave' | 'warn' | null
  title?: string
}

function memberSeatView(seat: MeetingSeat): SeatView {
  const base = { agentId: seat.agentId }
  if (seat.state === 'done') return { ...base, tone: 'done', label: '说完了', icon: 'check' }
  if (seat.state === 'speaking') return { ...base, tone: 'now', label: '正在说', icon: 'wave', ...(seat.doing ? { title: seat.doing } : {}) }
  if (seat.state === 'stuck') return { ...base, tone: 'stuck', label: '没动静', icon: 'warn' }
  if (seat.state === 'failed') return { ...base, tone: 'stuck', label: '没说成', icon: 'warn', ...(seat.error ? { title: seat.error } : {}) }
  if (seat.state === 'skipped') return { ...base, tone: 'wait', label: '没等他', icon: null }
  if (seat.state === 'next') return { ...base, tone: 'wait', label: '下一个', icon: null }
  return { ...base, tone: 'wait', label: '等着', icon: null }
}

/** 结束或取消的会不再显示发言顺序；最后一格固定是用户 */
export function seatViews(meeting: Pick<Meeting, 'status' | 'room'>): { members: SeatView[]; user: SeatView } | null {
  const room = meeting.room!
  if (isDone(meeting) || meeting.status === 'cancelled') return null
  const members = room.seats.map(memberSeatView)
  const open = room.seats.filter((seat) => seat.state !== 'done' && seat.state !== 'failed' && seat.state !== 'skipped')
  let user: SeatView
  if (meeting.status === 'waiting_user') user = { agentId: 'user', tone: 'turn', label: '该你了', icon: null }
  else if (meeting.status === 'active' && !room.parallel && room.lapsLeft <= 1 && open.length === 1
    && (open[0].state === 'speaking' || open[0].state === 'stuck')) {
    user = { agentId: 'user', tone: 'wait', label: '下一个', icon: null }
  } else user = { agentId: 'user', tone: 'wait', label: '等着', icon: null }
  return { members, user }
}

export type RoomActionKey = 'start' | 'keep' | 'skip' | 'retry' | 'replace' | 'drop'
export interface RoomAction { key: RoomActionKey; agentId?: string }
export interface RoomStatus { text: string; actions: RoomAction[] }

/** 换人要停下才做得了 */
function failedStatus(seats: MeetingSeat[], nameOf: NameOf, stopped: boolean): RoomStatus | null {
  const failed = seats.filter((seat) => seat.state === 'failed')
  if (!failed.length) return null
  const [first] = failed
  return {
    text: `${nameOf(first.agentId)}没说成${first.error ? `：${first.error}` : ''}`,
    actions: [
      { key: 'retry', agentId: first.agentId },
      ...(stopped ? [{ key: 'replace' as const, agentId: first.agentId }] : []),
      { key: 'drop', agentId: first.agentId }
    ]
  }
}

/** 发言顺序旁那一句话：现在在等什么。覆盖契约里每一种 waiting 与 seat 状态 */
export function roomStatus(meeting: Meeting, doc: MeetingDoc | null, turns: readonly MeetingTurnDetail[], nameOf: NameOf): RoomStatus {
  const status = stageStatus(meeting, doc, turns, nameOf)
  if (!exitPending(meeting) || meeting.deleting) return status
  const names = [...new Set(meeting.pendingExits ?? [])].map(nameOf)
  const note = `${names.join('、') || '有成员'}的进程还没退出，可以直接继续`
  return { text: status.text ? `${note}。${status.text}` : note, actions: status.actions }
}

function stageStatus(meeting: Meeting, doc: MeetingDoc | null, turns: readonly MeetingTurnDetail[], nameOf: NameOf): RoomStatus {
  const room = meeting.room!
  const quiet = (text: string, actions: RoomAction[] = []): RoomStatus => ({ text, actions })
  if (meeting.deleting && !meeting.deleteFailed) return quiet('正在删除这场会')
  if (meeting.stopState === 'stopping') {
    const names = (meeting.pendingExits ?? []).map(nameOf)
    return quiet(names.length ? `正在停止，还在等${names.join('、')}退出` : '正在停止，等成员确认退出')
  }
  if (meeting.stopState === 'failed' && !exitPending(meeting)) {
    const names = (meeting.pendingExits ?? []).map(nameOf)
    return quiet(names.length ? `没停下来：${names.join('、')}没有确认退出，可以再点一次停止` : meeting.blockedReason || '没停下来，可以再点一次停止')
  }
  if (meeting.status === 'failed') return quiet(`会议出错了：${meeting.blockedReason || '原因未知'}`, [{ key: 'start' }])
  if (meeting.status === 'cancelled') return quiet('会议已经停止')
  if (meeting.status === 'draft') return quiet('还没开始', [{ key: 'start' }])
  if (isDone(meeting)) return quiet('')

  /** 卡住的人要能让用户处理，正在暂停时也一样：不处理就永远停不下来 */
  const stuckStatus = (lead: string): RoomStatus | null => {
    const stuck = room.seats.find((seat) => seat.state === 'stuck')
    return stuck
      ? { text: `${lead}${nameOf(stuck.agentId)}很久没动静，好像卡住了`, actions: [{ key: 'keep', agentId: stuck.agentId }, { key: 'skip', agentId: stuck.agentId }] }
      : null
  }
  if (meeting.status === 'waiting_user') {
    if (room.waiting === 'paused') return quiet('已经暂停，点“继续”接着聊')
    if (room.waiting === 'restarted') return quiet('应用重启打断了这一段，点“继续”接着聊')
    const failed = failedStatus(room.seats, nameOf, true)
    if (room.waiting === 'trouble') {
      const why = failed ? `。${failed.text}` : meeting.blockedReason ? `：${meeting.blockedReason}` : ''
      return { text: `这一圈没有一个人说成${why}。点“继续”会再试没说成的人`, actions: failed?.actions ?? [] }
    }
    if (failed) return failed
    if (room.waiting === 'answers') return quiet(room.questions.length ? '他们各有一个问题，答完就开聊' : '没有等到问题，可以直接开聊')
    if (room.waiting === 'scope') return quiet('先确认一下，要审的是不是这些')
    if (room.waiting === 'decide') {
      const { objected, pending, onlyIssues } = openCounts(meeting, doc)
      if (objected) return quiet(`${onlyIssues ? '问题清单里' : ''}有 ${objected} 处谈不拢，等你定`)
      return quiet(pending ? `大家看完了，还有 ${pending} 条有人没表态，等你收尾` : '大家看完了，没有不同意见，等你收尾')
    }
    // 只有「重新打开」会让看一遍这一段停在 talk
    if (room.section.kind === 'final') return quiet('重新打开了，接着聊什么？')
    const lead = room.section.kind === 'first' ? '第一轮说完了' : `第 ${room.section.n} 圈说完了`
    if (room.kind === 'review') {
      const issues = doc ? countEntries(doc, memberIdsOf(meeting), 'issue') : room.counts
      if (!issues.total) return quiet(`${lead}，还没有提出问题`)
      if (room.section.kind === 'first') return quiet(`${lead}，提出了 ${issues.total} 个问题`)
      const open = issues.objected + issues.pending
      return quiet(open ? `${lead}，${issues.total} 个问题里还有 ${open} 个没谈完` : `${lead}，${issues.total} 个问题都谈定了`)
    }
    return quiet(`${lead}，想留哪个、加点什么？`)
  }

  if (meeting.pauseRequested) return stuckStatus('正在暂停。') ?? quiet('正在暂停，等正在说的人收尾')
  const stuck = stuckStatus('')
  if (stuck) return stuck
  const failed = failedStatus(room.seats, nameOf, false)
  if (failed) return failed
  if (room.step === 'questions') return quiet('大家在想要问你什么')
  if (room.step === 'scope') return quiet('正在找要审的东西')
  if (room.parallel) {
    if (room.step === 'final') return quiet(room.kind === 'review' ? '大家在复查改过的地方，这一步只表态' : '大家在各自看一遍，这一步只表态')
    return quiet('大家同时在想，谁先说完先看谁的')
  }
  const index = room.seats.findIndex((seat) => seat.state === 'speaking')
  if (index < 0) return quiet('马上轮到下一位')
  const speaker = nameOf(room.seats[index].agentId)
  const next = room.seats.slice(index + 1).find((seat) => seat.state === 'next' || seat.state === 'waiting')
  let focus = ''
  if (room.kind === 'review' && room.step === 'laps') {
    const topic = latestTopic(turns, room.section, doc)
    if (topic) focus = `正在聊${topic}，`
  }
  if (next) return quiet(`${focus}${speaker}正在说，接下来是${nameOf(next.agentId)}`)
  if (room.lapsLeft > 1) return quiet(`${focus}${speaker}说完，接着下一圈`)
  return quiet(focus ? `${focus}${speaker}说完就轮到你` : `${speaker}说完，就轮到你`)
}

function latestTopic(turns: readonly MeetingTurnDetail[], section: MeetingSection, doc: MeetingDoc | null): string {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    if (!turn.room || sectionKey(turn.room.section) !== sectionKey(section)) continue
    const change = [...(turn.room.changes ?? [])].reverse().find((item) => item.ok && item.title)
    if (change) return doc?.entries.find((entry) => entry.id === change.entryId)?.title ?? change.title
  }
  return ''
}

/* ------------------------------------------------------------------ 聊天 */

export function isUserTurn(turn: Pick<MeetingTurnDetail, 'purpose' | 'agentId'>): boolean {
  return turn.purpose === 'chair' || turn.agentId === 'user'
}

export function sectionKey(section: MeetingSection): string {
  return `${section.kind}:${section.n}`
}

export interface SpeechView {
  parts: MeetingSpeechParts
  gist: string
  /** 只是「都同意」之类的短表态，默认收成一行 */
  quiet: boolean
}

/** 一行预览里去掉 Markdown 记号，只留字 */
export function plainText(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)(.*?)\1/g, '$2')
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|~~|`/g, '')
}

export function speechView(turn: MeetingTurnDetail): SpeechView {
  const raw = turn.body ?? turn.summary ?? ''
  const parts: MeetingSpeechParts = isUserTurn(turn) ? { text: raw.trim() } : splitMeetingSpeech(raw)
  const firstSentence = /^[^\n。！？!?]*[。！？!?]?/.exec(parts.text)?.[0] ?? parts.text
  const gist = plainText(turn.room?.gist?.trim() || firstSentence.trim())
  const changes = turn.room?.changes ?? []
  const quiet = turn.status === 'done' && turn.room?.section.kind === 'final' && !parts.report
    && parts.text.length <= 20 && changes.every((item) => item.ok && (item.op === 'agree' || item.op === 'agree_rest'))
  return { parts, gist, quiet }
}

export interface ChatGroup {
  kind: 'group'
  key: string
  section: MeetingSection
  turns: MeetingTurnDetail[]
  /** 正在说、卡住或刚失败、但还没有正式发言的人 */
  live: MeetingSeat[]
}
export type ChatBlock = ChatGroup | { kind: 'user'; key: string; turn: MeetingTurnDetail }

const HIDDEN_STATUS = new Set(['pending', 'speaking'])

function sectionRank(section: MeetingSection): number {
  if (section.kind === 'questions') return 0
  if (section.kind === 'scope') return 1
  if (section.kind === 'first') return 2
  if (section.kind === 'lap') return 2 + section.n
  return 1_000_000 + section.n
}

/** 迟到的发言派发得早、说完得晚：按说完的时刻放进它归属的那一段，不留在派发时的位置 */
function placeLateTurns(turns: readonly MeetingTurnDetail[]): MeetingTurnDetail[] {
  const late = turns.filter((turn) => turn.room?.late && !isUserTurn(turn))
  if (!late.length) return [...turns]
  const ordered = turns.filter((turn) => !late.includes(turn))
  for (const turn of [...late].sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))) {
    const rank = sectionRank(turn.room!.section)
    let floor = 0
    for (let i = 0; i < ordered.length; i++) {
      const item = ordered[i]
      if (!isUserTurn(item) && item.room && sectionRank(item.room.section) < rank) floor = i + 1
    }
    let ceiling = ordered.length
    for (let i = floor; i < ordered.length; i++) {
      const item = ordered[i]
      if (!isUserTurn(item) && item.room && sectionRank(item.room.section) > rank) { ceiling = i; break }
    }
    const endedAt = turn.endedAt ?? Infinity
    let pos = ceiling
    for (let i = floor; i < ceiling; i++) {
      const item = ordered[i]
      const startedAt = item.startedAt ?? item.endedAt ?? 0
      if (startedAt > endedAt) { pos = i; break }
    }
    ordered.splice(pos, 0, turn)
  }
  return ordered
}

export function chatBlocks(turns: readonly MeetingTurnDetail[], meeting: Pick<Meeting, 'status' | 'room'>): ChatBlock[] {
  const room = meeting.room!
  const visible = placeLateTurns(turns).filter((turn) => {
    if (turn.purpose === 'minutes' || turn.room?.section.kind === 'questions') return false
    if (isUserTurn(turn)) return true
    if (HIDDEN_STATUS.has(turn.status)) return false
    if (turn.status === 'done' || turn.status === 'failed') return true
    return !!turn.body
  })
  const running = meeting.status === 'active' && !isDone(meeting)
  const currentKey = sectionKey(room.section)
  const blocks: ChatBlock[] = []
  const seen = new Map<string, number>()
  let open: ChatGroup | null = null
  const openGroup = (section: MeetingSection): ChatGroup => {
    const base = sectionKey(section)
    const times = seen.get(base) ?? 0
    seen.set(base, times + 1)
    const group: ChatGroup = { kind: 'group', key: times ? `${base}#${times}` : base, section, turns: [], live: [] }
    blocks.push(group)
    open = group
    return group
  }
  visible.forEach((turn, index) => {
    if (isUserTurn(turn)) {
      // 夹在一圈中间的插话留在这一圈里；圈与圈之间的话放在外面
      const after = visible.slice(index + 1).find((item) => !isUserTurn(item))
      const inside = !!open && (after ? sectionKey(after.room?.section ?? open.section) === sectionKey(open.section)
        : running && sectionKey(open.section) === currentKey)
      if (inside) open!.turns.push(turn)
      else blocks.push({ kind: 'user', key: turn.id, turn })
      return
    }
    const section = turn.room?.section ?? open?.section ?? { kind: 'first', n: 1 }
    const last = blocks[blocks.length - 1]
    // 中间只隔了插话时仍归原来那一圈
    let target = open && sectionKey(open.section) === sectionKey(section) ? open : null
    if (target && last?.kind === 'user' && sectionKey(section) !== currentKey) target = null
    ;(target ?? openGroup(section)).turns.push(turn)
  })

  if (!isDone(meeting) && room.step !== 'questions') {
    const spoken = new Set<string>()
    const current = [...blocks].reverse().find((block): block is ChatGroup => block.kind === 'group' && sectionKey(block.section) === currentKey)
    for (const turn of current?.turns ?? []) if (!isUserTurn(turn)) spoken.add(turn.agentId)
    const live = room.seats.filter((seat) => seat.state === 'speaking' || seat.state === 'stuck' || (seat.state === 'failed' && !spoken.has(seat.agentId)))
    if (live.length) (current ?? openGroup(room.section)).live = live
  }
  return blocks
}

/** 默认只展开时间线末尾的那一圈；结束后被用户的话收尾时也一并收起 */
export function groupDefaultOpen(blocks: readonly ChatBlock[], key: string, meeting: Pick<Meeting, 'status' | 'room'>): boolean {
  const last = [...blocks].reverse().find((block) => block.kind === 'group')
  if (!last || last.key !== key) return false
  return !(isDone(meeting) && blocks[blocks.length - 1].kind === 'user')
}

const WRITE_OPS = new Set<string>(['add', 'edit', 'remove', 'merge'] satisfies Array<MeetingDocOp['op']>)

export function groupNote(group: ChatGroup, meeting: Meeting, doc: MeetingDoc | null, isLatest: boolean): string {
  const room = meeting.room!
  const members = meeting.participants.length
  const done = new Set(group.turns.filter((turn) => !isUserTurn(turn) && turn.status === 'done').map((turn) => turn.agentId)).size
  const running = meeting.status === 'active' && !isDone(meeting) && sectionKey(group.section) === sectionKey(room.section)
  const rest = Math.max(0, members - done)
  const changes = group.turns.flatMap((turn) => turn.room?.changes ?? []).filter((item) => item.ok)
  const written = (ops: Set<string>) => changes.filter((item) => ops.has(item.op)).length
  if (group.section.kind === 'scope') return room.scope?.confirmed ? '已确认' : ''
  if (group.section.kind === 'first') {
    if (running && rest) return `${done} 人说完，${rest} 人还在想`
    const added = written(new Set(['add']))
    if (room.kind === 'review') return added ? `各自整体看一遍，提出 ${added} 个问题` : '各自整体看一遍'
    return added ? `同时说，写入 ${added} 条` : '同时说'
  }
  if (group.section.kind === 'lap') {
    if (running && rest) return `${done} 人说完，还差 ${rest} 人`
    if (room.kind === 'review' && room.target === 'issues' && isLatest && doc) {
      const counts = countEntries(doc, memberIdsOf(meeting), 'issue')
      if (counts.agreed + counts.user) return `谈定 ${counts.agreed + counts.user} 个`
    }
    const count = written(WRITE_OPS)
    return count ? `改了 ${count} 处` : '没有改动'
  }
  if (running && rest) return `${done} 人看完，还差 ${rest} 人`
  const settled = new Set(changes.filter((item) => item.op === 'object').map((item) => item.entryId ?? item.title))
  // 更早的「看一遍」只说当时的事；现在的表态状态只属于最后一段
  if (!isLatest || !doc) return settled.size ? `${settled.size} 处不同意` : `${done} 人看完`
  const open = openCounts(meeting, doc)
  const left = open.objected + open.pending
  // 都表过态、只剩反对的，直接说几处不同意
  if (open.objected && !open.pending) return `${open.objected} 处不同意`
  if (left) return `${done} 人看完，${left} 条还没谈定`
  // 看一遍开始之后用户动过手的条目不是成员谈拢的，不能写「都同意」
  const since = Math.min(...group.turns.filter((turn) => !isUserTurn(turn)).map((turn) => turn.startedAt ?? Infinity))
  for (const entry of doc.entries) if (entry.history.some((version) => version.by === 'user' && version.at >= since)) settled.add(entry.id)
  if (settled.size) return `${settled.size} 处由你定`
  return done === members ? `${members} 人都同意` : `${done} 人看完`
}

export interface ChangeView { label: string; title: string; entryId?: string; ok: boolean; note?: string }

export function changeViews(changes: readonly MeetingSpeechChange[] | undefined, doc: MeetingDoc | null): ChangeView[] {
  // 「其余都同意」生效时不单列；整个没生效要让人看见
  return (changes ?? []).filter((change) => change.op !== 'agree_rest' || !change.ok).map((change) => {
    const entry = doc?.entries.find((item) => item.id === change.entryId)
    // 删掉和并走多数要大家同意：写「提议」，只有立即生效的那两种直接说做了什么
    const immediate = !change.ok || entry?.removal?.needsConsent === false
    const label = change.op === 'add' ? (entry?.area === 'issue' ? '提出' : '写入')
      : change.op === 'edit' ? '修改'
        : change.op === 'remove' ? (immediate ? '删除' : '提议删掉')
          : change.op === 'merge' ? (immediate ? '合并' : '提议并走')
            : change.op === 'agree' ? '同意'
              : change.op === 'agree_rest' ? '其余同意'
                : '不同意'
    return { label, title: change.title, ...(change.entryId ? { entryId: change.entryId } : {}), ok: change.ok, ...(change.note ? { note: change.note } : {}) }
  })
}

/** 长报告标题旁的一句：有分条结论时报条数 */
export function reportCaption(body: string): string {
  const items = body.split('\n').filter((line) => /^\s{0,1}(?:[-*+]|\d+[.、)])\s+/.test(line)).length
  return items ? `调研报告，${items} 条结论` : '长报告'
}

/* ------------------------------------------------------------------ 文档 */

export type DocTab = 'doc' | 'issues' | 'compare'

export function docArea(room: Pick<MeetingRoom, 'kind' | 'target'>): 'doc' | 'issue' {
  return room.kind === 'review' && room.target === 'issues' ? 'issue' : 'doc'
}

export function severityLabel(severity: MeetingEntry['severity']): string {
  return severity === 'high' ? '严重' : severity === 'medium' ? '中等' : severity === 'low' ? '轻微' : ''
}

export function mentionText(entry: MeetingEntry): string {
  const count = entry.mentionedBy?.length ?? 0
  if (!count) return ''
  return count >= 3 ? `${count} 人都提到` : `${count} 人提到`
}

/** 文档条目对应的问题编号（按问题清单顺序，从 1 起） */
export function issueNumbers(doc: Pick<MeetingDoc, 'entries'>, entryId: string): number[] {
  return doc.entries.filter((entry) => entry.area === 'issue')
    .map((entry, index) => (entry.linkedIds?.includes(entryId) ? index + 1 : 0))
    .filter(Boolean)
}

/** 删没删只看契约算出的状态：提议删掉但还没谈定的条目仍留在原位 */
export function isRemoved(doc: Pick<MeetingDoc, 'entries'>, entry: MeetingEntry, memberIds: readonly string[]): boolean {
  return resolveEntry(doc, entry, memberIds).status === 'removed'
}

/** 「某某提议删掉」/「某某提议并进「X」」；没有待定的删除时为 null */
export function removalProposal(doc: Pick<MeetingDoc, 'entries'>, entry: MeetingEntry, memberIds: readonly string[], nameOf: NameOf): { title: string; reason: string; approve: string } | null {
  if (!entry.removed || !entry.removal || isRemoved(doc, entry, memberIds)) return null
  const { by, into, reason } = entry.removal
  const target = into ? doc.entries.find((item) => item.id === into) : undefined
  return {
    title: `${nameOf(by)}提议${into ? `并进「${target?.title ?? into}」` : '删掉'}`,
    reason,
    approve: into ? '就并过去' : '就删掉'
  }
}

export interface EntryFoot {
  view: MeetingEntryView
  tone: 'me' | 'ok' | 'no' | 'wait' | 'plain'
  label: string
}

export function entryFoot(doc: MeetingDoc, entry: MeetingEntry, memberIds: readonly string[], nameOf: NameOf): EntryFoot {
  const view = resolveEntry(doc, entry, memberIds)
  if (view.status === 'user') return { view, tone: 'me', label: entry.user === 'shelved' ? '你先不要' : '你定了' }
  if (view.status === 'removed') return { view, tone: 'plain', label: '删掉了' }
  if (view.status === 'original') return { view, tone: 'plain', label: '' }
  if (view.status === 'agreed') return { view, tone: 'ok', label: `${memberIds.length} 人都同意` }
  if (view.status === 'objected') {
    const names = view.votes.filter((vote) => vote.vote === 'object').map((vote) => nameOf(vote.agentId))
    return { view, tone: 'no', label: `${names.join('、')}不同意` }
  }
  const waiting = view.votes.filter((vote) => vote.vote === 'none').length
  if (entry.area === 'doc' && !entry.removed && !entry.text.trim()) return { view, tone: 'wait', label: '还没改' }
  if (entry.area === 'issue' && !entry.linkedIds?.length && waiting === memberIds.length) return { view, tone: 'wait', label: '还没聊到' }
  return { view, tone: 'wait', label: `等 ${waiting} 人表态` }
}

export function historyLabel(entry: MeetingEntry, nameOf: NameOf): string {
  if (entry.history.length > 1) return `改过 ${entry.history.length - 1} 次`
  const by = entry.history[0]?.by
  if (by === 'user') return '你写的'
  if (by === 'original') return '原稿里的'
  return by ? `${nameOf(by)} 写的` : '历史'
}

export interface DisputeView {
  /** decide_entry 要作用的条目（问题的分歧可能落在它对应的文档条目上） */
  entry: MeetingEntry
  options: MeetingEntryOption[]
  /** 过半成员支持的一项默认选中，否则不预选 */
  preset?: string
}

export function disputeView(doc: MeetingDoc, entry: MeetingEntry, memberIds: readonly string[]): DisputeView | null {
  const pick = (target: MeetingEntry): DisputeView | null => {
    const options = entryOptions(target, memberIds)
    if (!options.length) return null
    const preset = options.find((option) => option.supporters.length * 2 > memberIds.length)?.id
    return { entry: target, options, ...(preset ? { preset } : {}) }
  }
  const own = pick(entry)
  if (own || entry.area !== 'issue') return own
  for (const id of entry.linkedIds ?? []) {
    const linked = doc.entries.find((item) => item.id === id && !isRemoved(doc, item, memberIds))
    const found = linked && pick(linked)
    if (found) return found
  }
  return null
}

/** 正常的在前，「先不要」排后；已经删掉的单独返回、默认折叠 */
export function orderEntries(doc: MeetingDoc, area: 'doc' | 'issue', memberIds: readonly string[]): { shown: MeetingEntry[]; removed: MeetingEntry[] } {
  const list = doc.entries.filter((entry) => entry.area === area)
  const removed = list.filter((entry) => isRemoved(doc, entry, memberIds))
  const kept = list.filter((entry) => !removed.includes(entry))
  return {
    shown: [...kept.filter((entry) => entry.user !== 'shelved'), ...kept.filter((entry) => entry.user === 'shelved')],
    removed
  }
}

/* ------------------------------------------------------------------ 原稿对照 */

export interface DiffSegment { type: 'same' | 'ins' | 'del'; text: string }

function tokenize(text: string): string[] {
  return text.match(/[A-Za-z0-9_]+|\s+|[\s\S]/g) ?? []
}
function sentences(text: string): string[] {
  return text.match(/[^。！？!?；;\n]*[。！？!?；;\n]+|[^。！？!?；;\n]+/g) ?? []
}

function lcsDiff(a: string[], b: string[]): DiffSegment[] {
  const width = b.length + 1
  const table = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }
  const out: DiffSegment[] = []
  const push = (type: DiffSegment['type'], text: string) => {
    const last = out[out.length - 1]
    if (last?.type === type) last.text += text
    else out.push({ type, text })
  }
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { push('same', a[i]); i++; j++ }
    else if (i < a.length && (j >= b.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) push('del', a[i++])
    else push('ins', b[j++])
  }
  return out
}

/**
 * 按词/字比较两段文字。整句增删时直接按句给出；只在改了句内几个字时细到字，
 * 夹在两处改动之间的一两个相同字并进改动，避免高亮碎成一片。
 */
export function diffText(before: string, after: string): DiffSegment[] {
  if (before === after) return before ? [{ type: 'same', text: before }] : []
  const bySentence = lcsDiff(sentences(before), sentences(after))
  const out: DiffSegment[] = []
  const push = (segment: DiffSegment) => {
    if (!segment.text) return
    const last = out[out.length - 1]
    if (last?.type === segment.type) last.text += segment.text
    else out.push({ ...segment })
  }
  for (let index = 0; index < bySentence.length; index++) {
    const segment = bySentence[index]
    const next = bySentence[index + 1]
    if (segment.type === 'del' && next?.type === 'ins') {
      const a = tokenize(segment.text)
      const b = tokenize(next.text)
      const fine = a.length * b.length <= 400_000 ? lcsDiff(a, b) : null
      const same = fine?.filter((item) => item.type === 'same').reduce((sum, item) => sum + item.text.length, 0) ?? 0
      if (fine && same * 2 >= Math.min(segment.text.length, next.text.length)) {
        let removed = ''
        let added = ''
        const flush = () => {
          push({ type: 'del', text: removed })
          push({ type: 'ins', text: added })
          removed = ''
          added = ''
        }
        fine.forEach((item, at) => {
          if (item.type === 'del') removed += item.text
          else if (item.type === 'ins') added += item.text
          else if ((removed || added) && item.text.length <= 2 && at < fine.length - 1) { removed += item.text; added += item.text }
          else { flush(); push(item) }
        })
        flush()
      } else {
        push(segment)
        push(next)
      }
      index++
      continue
    }
    push(segment)
  }
  return out
}

/* ------------------------------------------------------------------ 来源 */

export function baseName(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
}

export function sourceTitle(source: MeetingSource): string {
  if (source.type === 'text' || source.type === 'image' || source.type === 'meeting') return source.title
  if (source.type === 'path') return baseName(source.path)
  if (source.type === 'changes') return '代码改动'
  return '一段描述'
}

export function sourceCaption(source: MeetingSource): string {
  if (source.type === 'text') return `贴的文字，${source.text.length} 字`
  if (source.type === 'image') return '截图'
  if (source.type === 'meeting') return '来自以前的会议'
  if (source.type === 'path') return `${source.directory ? '文件夹' : '文件'}：${source.path}`
  if (source.type === 'changes') return source.scope === 'uncommitted' ? '工作区里还没提交的改动' : `当前分支相对 ${source.base || '基线'} 的改动`
  return source.text.split('\n')[0]
}
