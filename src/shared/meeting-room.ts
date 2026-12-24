/**
 * 团队会议 v3（点子会 / 评审会）公共契约：类型 + 主进程与界面共用的纯函数。
 *
 * 依据 docs/plan/meeting-v3.md。这里是唯一的状态口径：条目「大家同意 / 有不同意见 / 待确认 / 你定了」
 * 一律由 resolveEntry 按实际表态算出，任何地方不得另存一份结论。
 */
import type { MeetingParticipant } from './meeting'

export const MEETING_ROOM_FLOW = 3 as const
export const MEETING_ROOM_MIN_MEMBERS = 2
export const MEETING_ROOM_MAX_MEMBERS = 4
export const MEETING_ROOM_MAX_LAPS_AHEAD = 3
/** 同一条问题聊满几圈仍谈不拢，就摆给用户定 */
export const MEETING_ROOM_DISPUTE_LAPS = 2
/** 多久没有任何动静才提示「好像卡住了」；只提示，不自动放弃 */
export const MEETING_ROOM_QUIET_MS = 5 * 60 * 1000

/** idea = 点子会；review = 评审会 */
export type MeetingKind = 'idea' | 'review'

/** 会议走到哪一步。questions 仅点子会；scope 仅评审会且只给了描述时（步骤条上归在「第一轮」） */
export type MeetingRoomStep = 'questions' | 'scope' | 'first' | 'laps' | 'final' | 'done'

/** 停下来等用户的原因；会议 status='waiting_user' 时必有值 */
export type MeetingRoomWaiting =
  | 'answers' // 等用户回答开场问题
  | 'scope' // 等用户确认审的是什么
  | 'talk' // 一圈聊完，等用户说话、继续或收尾
  | 'decide' // 每人看完一遍，等用户定分歧或结束
  | 'paused' // 用户点了暂停
  | 'restarted' // 应用重启打断
  | 'trouble' // 本圈没有任何人成功发言

export type MeetingSeatState =
  | 'waiting' // 还没轮到
  | 'next' // 下一个就是他
  | 'speaking'
  | 'stuck' // 在说，但很久没动静
  | 'done' // 这一圈说完了
  | 'failed' // 重试一次后仍失败，本圈跳过
  | 'skipped' // 用户点了「不等了」

export interface MeetingSeat {
  agentId: string
  state: MeetingSeatState
  turnId?: string
  /** 正在做什么，给人看的一句话，如「正在查资料：雨中冒险 2 的多人机制」「正在写」 */
  doing?: string
  /** 失败原因，给人看的一句话 */
  error?: string
  lastActivityAt?: number
}

export type MeetingSource =
  | { type: 'text'; title: string; text: string }
  /** 截图：主进程落到会议自己的目录后只留 path */
  | { type: 'image'; title: string; dataUrl?: string; path?: string }
  /** 文件或文件夹，绝对路径 */
  | { type: 'path'; path: string; directory: boolean }
  /** 工作区代码改动：未提交的，或当前分支相对 base 的 */
  | { type: 'changes'; scope: 'uncommitted' | 'branch'; base?: string }
  /** 另一场会的共用文档 */
  | { type: 'meeting'; meetingId: string; title: string }
  /** 只有一段描述（已有功能等），需先请用户确认找到的内容 */
  | { type: 'description'; text: string }

/** document = 在副本上直接改并产出新版；issues = 只列问题和改法 */
export type MeetingReviewTarget = 'document' | 'issues'

export interface MeetingQuestion {
  id: string
  agentId: string
  text: string
  /** 空串 = 用户没答；undefined = 还没轮到回答 */
  answer?: string
}

/** 发言属于哪一段：聊天按它分组成「第一轮」「第 2 圈」「结束前，每人看一遍」 */
export interface MeetingSection {
  kind: 'questions' | 'scope' | 'first' | 'lap' | 'final'
  /** lap 从 2 开始（第一轮算第 1 圈）；final 从 1 开始；其余为 1 */
  n: number
}

export interface MeetingEntryCounts {
  total: number
  user: number
  agreed: number
  objected: number
  pending: number
}

/** 随 Meeting 一起广播的轻量进度；条目正文不在这里，另经 getDoc 读取 */
export interface MeetingRoom {
  kind: MeetingKind
  step: MeetingRoomStep
  waiting?: MeetingRoomWaiting
  section: MeetingSection
  /** 连着聊还剩几圈（含正在进行的这一圈）；聊完停下为 0，暂停、重启、出故障时保留，继续后接着聊 */
  lapsLeft: number
  /** 当前这一段的发言顺序与状态，长度等于参会人数 */
  seats: MeetingSeat[]
  /** 同时说（开场提问、第一轮、看一遍）还是轮流说 */
  parallel: boolean
  questions: MeetingQuestion[]
  questionsSkipped?: boolean
  /** 评审会：要审的东西与特别担心的地方 */
  sources: MeetingSource[]
  worry?: string
  target?: MeetingReviewTarget
  /** 只给描述时，成员找到的相关内容；confirmed 后才开始第一轮 */
  scope?: { text: string; confirmed: boolean }
  /** 每次改动 +1，界面据此重新读取文档 */
  docRevision: number
  docTitle: string
  counts: MeetingEntryCounts
  /** 没有工作区时成员的运行目录（会议自己的临时目录） */
  scratchDir?: string
}

export type MeetingEntryArea = 'doc' | 'issue'
export type MeetingSeverity = 'high' | 'medium' | 'low'

export interface MeetingStance {
  /** 针对哪一版表的态；与条目当前版本不同即作废 */
  version: number
  verdict: 'agree' | 'object'
  reason?: string
  /** 反对时必填：替代办法的完整内容，用户选它就用这段替换正文 */
  alternative?: string
  /** 替代办法的短名，用于选项标题 */
  label?: string
  turnId?: string
  at: number
}

export type MeetingEntryChange =
  | 'add'
  | 'edit'
  | 'remove'
  | 'restore'
  | 'merge'
  | 'decide' // 用户点「就这么定」
  | 'shelve' // 用户点「先不要」
  | 'revert' // 用户退回旧版本

export interface MeetingEntryVersion {
  version: number
  title: string
  text: string
  /** 成员 agentId；用户为 'user'；原稿为 'original' */
  by: string
  change: MeetingEntryChange
  reason: string
  turnId?: string
  at: number
}

/**
 * 删除和合并也是改动：版本 +1、旧表态作废、提出者自动同意。
 * needsConsent=true 要在场每个人都同意才生效（原稿的一节、别人写的条目）；
 * false 立即生效（撤回只有自己表过态的条目、合并重复的非原稿条目），但任何人反对就放回来。
 */
export interface MeetingEntryRemoval {
  by: string
  reason: string
  /** 合并时：并进了哪一条 */
  into?: string
  needsConsent: boolean
}

export interface MeetingEntry {
  /** 文档条目 E1、E2…；问题 Q1、Q2…，整场不变、不复用 */
  id: string
  area: MeetingEntryArea
  title: string
  text: string
  version: number
  /** 键为 agentId，只保留每人最近一次表态 */
  stances: Record<string, MeetingStance>
  /** 从旧到新，末项即当前版 */
  history: MeetingEntryVersion[]
  /** 用户定下：decided = 你定了；shelved = 先不要（归到「没选的」） */
  user?: 'decided' | 'shelved'
  /** 有人删掉或并走了它。是否真的生效看 resolveEntry：status='removed' 才算，其余仍留在文档里等表态 */
  removed?: boolean
  removal?: MeetingEntryRemoval
  /** 评审原稿的这一节；heading 为原始标题行，用于还原全文 */
  original?: { heading: string; title: string; text: string }
  /** 问题：位置、严重程度、谁提到过、对应改在哪几条文档 */
  location?: string
  severity?: MeetingSeverity
  mentionedBy?: string[]
  /**
   * 这个问题改在哪几条文档上。只有真正改动了正文的 add / edit 才建立关联（正文旧表态随之作废，
   * 所以关联之后的同意必然是看着这处改动给的）；问题自身内容一变，关联全部清空。
   */
  linkedIds?: string[]
  /** 有反对意见的状态已经聊了几圈 */
  disputeLaps?: number
}

export interface MeetingDoc {
  meetingId: string
  revision: number
  title: string
  entries: MeetingEntry[]
  /** 评审文档类：原稿全文，逐字保留 */
  original?: string
  /** 已写入文档的发言，重启补写时据此去重 */
  appliedTurnIds: string[]
}

/** 成员在发言末尾提交的操作；entry + version 指明针对哪条的哪一版 */
export type MeetingDocOp =
  | { op: 'add'; area?: MeetingEntryArea; title: string; text: string; reason: string; location?: string; severity?: MeetingSeverity; issue?: string }
  | { op: 'edit'; entry: string; version: number; title?: string; text: string; reason: string; issue?: string }
  | { op: 'remove'; entry: string; version: number; reason: string }
  | { op: 'merge'; entry: string; version: number; into: string; reason: string }
  | { op: 'agree'; entry: string; version: number }
  | { op: 'object'; entry: string; version: number; reason: string; alternative: string; label?: string }
  /** 仅「看一遍」：除本次单独表态的以外，其余全部同意（按读到的版本记） */
  | { op: 'agree_rest' }

/** 一次发言对文档做成 / 没做成的事，挂在发言上供聊天展示与定位 */
export interface MeetingSpeechChange {
  op: MeetingDocOp['op']
  entryId?: string
  title: string
  ok: boolean
  /** 没做成的原因，给人看的一句话（如「这条你已经定了，不能再改」） */
  note?: string
}

/** v3 发言附加信息（挂在 MeetingTurn.room） */
export interface MeetingTurnRoom {
  section: MeetingSection
  /** 正文第一句，折叠时显示 */
  gist?: string
  /** 接谁的话：agentId 或 'user' */
  replyTo?: string
  /** 用户点名给谁（仅用户发言） */
  addressedTo?: string
  changes?: MeetingSpeechChange[]
  /** 用户点了「不等了」之后才到，并入这一段 */
  late?: boolean
  /** 重试的第几次，首次为 0 */
  attempt?: number
}

export interface MeetingRoomCreateInput {
  issueId: string
  kind: MeetingKind
  topic: string
  brief?: string
  participants: Array<Pick<MeetingParticipant, 'agentId' | 'focus'>>
  sources?: MeetingSource[]
  worry?: string
}

/** 用户在会议里的全部操作（暂停、继续暂停的会、停止、删除沿用原有接口） */
export type MeetingUserAction =
  | { type: 'answer'; answers: Array<{ id: string; text: string }> }
  | { type: 'skip_questions' }
  | { type: 'confirm_scope'; note?: string }
  | { type: 'say'; text: string }
  | { type: 'continue'; laps: number; text?: string }
  | { type: 'wrap_up'; text?: string } // 差不多了，全员看一遍
  | { type: 'end' } // 就这样，结束
  | { type: 'reopen' } // 已结束的会回来继续聊
  | { type: 'keep_waiting'; agentId: string }
  | { type: 'skip_waiting'; agentId?: string } // 省略 = 所有还没说完的人
  | { type: 'retry_member'; agentId: string }
  | { type: 'replace_member'; agentId: string; withAgentId: string }
  | { type: 'add_entry'; area?: MeetingEntryArea; title: string; text: string }
  | { type: 'edit_entry'; entryId: string; version: number; title: string; text: string }
  | { type: 'decide_entry'; entryId: string; version: number; option?: string } // option 为 entryOptions 的 id，省略 = 当前版
  | { type: 'shelve_entry'; entryId: string; version: number }
  | { type: 'restore_entry'; entryId: string }
  | { type: 'revert_entry'; entryId: string; toVersion: number }
  /** 让他们再聊聊：带着这条直接再聊一圈 */
  | { type: 'discuss_entry'; entryId: string }

export type MeetingExportTarget = 'file' | 'project'
export interface MeetingExportResult { ok: boolean; error?: string; path?: string; cancelled?: boolean }

/* ------------------------------------------------------------------ 条目状态 */

export type MeetingEntryStatus = 'user' | 'agreed' | 'objected' | 'pending' | 'original' | 'removed'
export type MeetingVote = 'agree' | 'object' | 'none'
export interface MeetingEntryView {
  status: MeetingEntryStatus
  /** 按 memberIds 的顺序，一人一格 */
  votes: Array<{ agentId: string; vote: MeetingVote; reason?: string }>
}

function ownView(entry: MeetingEntry, memberIds: readonly string[]): MeetingEntryView {
  const votes = memberIds.map((agentId) => {
    const stance = Object.hasOwn(entry.stances, agentId) ? entry.stances[agentId] : undefined
    const live = stance && stance.version === entry.version ? stance : undefined
    return { agentId, vote: (live?.verdict ?? 'none') as MeetingVote, ...(live?.reason ? { reason: live.reason } : {}) }
  })
  const objected = votes.some((v) => v.vote === 'object')
  const agreed = votes.length > 0 && votes.every((v) => v.vote === 'agree')
  let status: MeetingEntryStatus
  if (entry.removed) {
    // 用户点过头的删除直接生效；否则有人反对就放回来，需要大家同意的要等齐
    status = entry.user ? 'removed' : objected ? 'objected' : agreed || !entry.removal?.needsConsent ? 'removed' : 'pending'
  } else if (entry.user) status = 'user'
  else if (entry.original && entry.title === entry.original.title && entry.text === entry.original.text && votes.every((v) => v.vote === 'none')) status = 'original'
  else if (objected) status = 'objected'
  else if (agreed) status = 'agreed'
  else status = 'pending'
  return { status, votes }
}

/**
 * 条目的状态与每人表态。问题若已对应到文档条目，以那些条目的表态为准：
 * 全部谈定才算谈定，任何一处有人反对就算有分歧，任何一处没表态就是待确认。
 * 用户已经定下的正文，成员之前对它的反对不再算分歧。
 */
export function resolveEntry(doc: Pick<MeetingDoc, 'entries'>, entry: MeetingEntry, memberIds: readonly string[]): MeetingEntryView {
  const own = ownView(entry, memberIds)
  if (entry.area !== 'issue' || entry.removed || own.status === 'user' || !entry.linkedIds?.length) return own
  const views = doc.entries
    .filter((item) => item.area === 'doc' && entry.linkedIds!.includes(item.id))
    .map((item) => ownView(item, memberIds))
    .filter((view) => view.status !== 'removed')
  if (!views.length) return own
  if (views.every((view) => view.status === 'user')) {
    return { status: 'user', votes: memberIds.map((agentId) => ({ agentId, vote: 'agree' as const })) }
  }
  const open = views.filter((view) => view.status !== 'user')
  const votes = memberIds.map((agentId, index) => {
    if (own.votes[index].vote === 'object') return own.votes[index]
    const each = open.map((view) => view.votes[index])
    return each.find((v) => v.vote === 'object') ?? { agentId, vote: (each.every((v) => v.vote === 'agree') ? 'agree' : 'none') as MeetingVote }
  })
  if (votes.some((v) => v.vote === 'object')) return { status: 'objected', votes }
  return { status: votes.length > 0 && votes.every((v) => v.vote === 'agree') ? 'agreed' : 'pending', votes }
}

/** 进度统计：已经生效的删除、原稿没动过的不计入；还没谈定的删除计入 */
export function countEntries(doc: Pick<MeetingDoc, 'entries'>, memberIds: readonly string[], area?: MeetingEntryArea): MeetingEntryCounts {
  const counts: MeetingEntryCounts = { total: 0, user: 0, agreed: 0, objected: 0, pending: 0 }
  for (const entry of doc.entries) {
    if (area && entry.area !== area) continue
    const { status } = resolveEntry(doc, entry, memberIds)
    if (status === 'removed' || status === 'original') continue
    counts.total += 1
    counts[status] += 1
  }
  return counts
}

export interface MeetingEntryOption {
  /** 'current' 或提出替代办法的 agentId */
  id: string
  title: string
  detail: string
  supporters: string[]
}

/** 有分歧时给用户的选项：现在这一版 + 每个反对者的替代办法。没有分歧时为空 */
export function entryOptions(entry: MeetingEntry, memberIds: readonly string[]): MeetingEntryOption[] {
  const live = memberIds.flatMap((agentId) => {
    const stance = Object.hasOwn(entry.stances, agentId) ? entry.stances[agentId] : undefined
    return stance && stance.version === entry.version ? [{ agentId, stance }] : []
  })
  const objections = live.filter(({ stance }) => stance.verdict === 'object' && stance.alternative?.trim())
  if (entry.user || !objections.length) return []
  return [
    { id: 'current', title: !entry.removed ? '保持现在这版' : entry.removal?.into ? '就并过去' : '就删掉', detail: entry.removed ? entry.removal?.reason ?? '' : entry.text, supporters: live.filter(({ stance }) => stance.verdict === 'agree').map(({ agentId }) => agentId) },
    ...objections.map(({ agentId, stance }) => ({
      id: agentId,
      title: stance.label?.trim() || stance.alternative!.trim().split(/[。\n]/)[0].slice(0, 24),
      detail: stance.reason?.trim() || stance.alternative!.trim(),
      supporters: [agentId]
    }))
  ]
}

/** 评审对象是一份文字稿时直接改稿，否则只列问题。多样东西一起审时一律只列问题 */
export function reviewTargetOf(sources: readonly MeetingSource[]): MeetingReviewTarget {
  if (sources.length !== 1) return 'issues'
  const [source] = sources
  if (source.type === 'text' || source.type === 'meeting') return 'document'
  return source.type === 'path' && !source.directory && /\.(md|markdown|txt)$/i.test(source.path) ? 'document' : 'issues'
}

/* ------------------------------------------------------------------ 发言正文 */

export const MEETING_DATA_TAG = 'meeting-data'
export const MEETING_REPORT_TAG = 'meeting-report'

export interface MeetingSpeechParts {
  /** 给人看的正文，不含报告和操作数据 */
  text: string
  report?: { title: string; body: string }
  /** 操作数据的原始 JSON；undefined = 没带或没写完整 */
  data?: string
}

/**
 * 把成员的原始输出拆成 正文 / 长报告 / 操作数据。界面与主进程共用，保证看到的和执行的是同一份。
 * 操作数据只认全文最后一块、且其后没有别的内容，避免正文里举例的标签被当真。
 */
export function splitMeetingSpeech(raw: string): MeetingSpeechParts {
  let text = raw
  let data: string | undefined
  const open = text.lastIndexOf(`<${MEETING_DATA_TAG}>`)
  if (open >= 0) {
    const tail = text.slice(open + MEETING_DATA_TAG.length + 2)
    const close = tail.indexOf(`</${MEETING_DATA_TAG}>`)
    if (close < 0) text = text.slice(0, open)
    else if (!tail.slice(close + MEETING_DATA_TAG.length + 3).trim()) {
      data = tail.slice(0, close).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
      text = text.slice(0, open)
    }
  }
  let report: MeetingSpeechParts['report']
  const found = new RegExp(`<${MEETING_REPORT_TAG}(?:\\s+title="([^"]*)")?\\s*>([\\s\\S]*?)</${MEETING_REPORT_TAG}>`).exec(text)
  if (found) {
    if (found[2].trim()) report = { title: found[1]?.trim() || '详细报告', body: found[2].trim() }
    text = text.slice(0, found.index) + text.slice(found.index + found[0].length)
  }
  return { text: text.trim(), ...(report ? { report } : {}), ...(data !== undefined ? { data } : {}) }
}

/** 聊天里的分组标题 */
export function sectionTitle(section: MeetingSection, kind: MeetingKind): string {
  if (section.kind === 'questions') return '先问你'
  if (section.kind === 'scope') return '确认审的是什么'
  if (section.kind === 'first') return '第一轮'
  if (section.kind === 'lap') return `第 ${section.n} 圈`
  return kind === 'review' ? '结束前，每人复查' : '结束前，每人看一遍'
}
