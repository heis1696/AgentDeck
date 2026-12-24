// 团队会议 v3 共用文档（纯函数：无 IO、无时钟，时间一律由参数传入）。
// 建文档、拆原稿、成员操作、用户操作、给成员看的渲染、导出 Markdown。
import {
  entryOptions,
  resolveEntry,
  type MeetingDoc,
  type MeetingDocOp,
  type MeetingEntry,
  type MeetingEntryArea,
  type MeetingEntryChange,
  type MeetingEntryView,
  type MeetingKind,
  type MeetingReviewTarget,
  type MeetingSection,
  type MeetingSpeechChange,
  type MeetingUserAction
} from '../shared/meeting-room'
import { MEETING_ROOM_DISPUTE_LAPS } from '../shared/meeting-room'

export const PREMISE_TITLE = '前提'
const SUMMARY_TITLE = '一句话说明'
const MAX_OPS = 60
const TITLE_MAX = 200
const TEXT_MAX = 20_000
const REASON_MAX = 2_000
const LABEL_MAX = 40
const APPROVE_REMOVE = '你同意删掉'
const APPROVE_MERGE = '你同意并过去'

export interface OriginalSection {
  heading: string
  title: string
  text: string
}

/* ------------------------------------------------------------------ 拆原稿 */

interface Heading {
  line: number
  level: number
  title: string
}

function headingsOf(lines: readonly string[]): Heading[] {
  const headings: Heading[] = []
  let fence: { char: string; length: number } | undefined
  lines.forEach((raw, line) => {
    // 先去掉行尾空白：标题正则里再回溯空白会在超长空格上退化成平方级
    const text = raw.replace(/^\uFEFF/, '').trimEnd()
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text)
    if (fence) {
      if (mark && mark[1][0] === fence.char && mark[1].length >= fence.length && !mark[2].trim()) fence = undefined
      return
    }
    // 反引号围栏的说明里不能再有反引号：单行的 ```x``` 是行内代码，不开围栏
    if (mark && !(mark[1][0] === '`' && mark[2].includes('`'))) {
      fence = { char: mark[1][0], length: mark[1].length }
      return
    }
    const found = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(text)
    if (found) headings.push({ line, level: found[1].length, title: headingTitle(found[2] ?? '') })
  })
  return headings
}

/** 去掉标题末尾闭合用的 #（前面要有空格） */
function headingTitle(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === '#') end--
  return (end < value.length && end > 0 && /[ \t]/.test(value[end - 1]) ? value.slice(0, end) : value).trim()
}

/** 按标题拆节；各节 heading + text 顺序相接逐字等于原稿 */
export function splitOriginal(original: string, fallbackTitle: string): OriginalSection[] {
  const lines = original.split(/(?<=\n)/)
  const headings = headingsOf(lines)
  const whole = [{ heading: '', title: fallbackTitle, text: original }]
  if (!headings.length) return whole
  const build = (level: number): OriginalSection[] => {
    const marks = headings.filter((heading) => heading.level <= level)
    if (!marks.length) return whole
    const sections = marks.map((mark, index) => {
      const end = marks[index + 1]?.line ?? lines.length
      return { heading: lines[mark.line], title: mark.title || fallbackTitle, text: lines.slice(mark.line + 1, end).join('') }
    })
    const preamble = lines.slice(0, marks[0].line).join('')
    if (preamble.replace(/^\uFEFF/, '').trim()) sections.unshift({ heading: '', title: '开头', text: preamble })
    else if (preamble) sections[0] = { ...sections[0], heading: preamble + sections[0].heading }
    return sections
  }
  let coarse: OriginalSection[] | undefined
  for (let level = 6; level >= 1; level--) {
    const sections = build(level)
    if (sections.length >= 2 && sections.length <= 40) return sections
    if (sections.length > 40) coarse = sections
  }
  return coarse ?? whole
}

export function createDoc(meetingId: string, title: string, at: number, original?: string): MeetingDoc {
  const entries: MeetingEntry[] = original === undefined ? [] : splitOriginal(original, title).map((section, index) => ({
    id: `E${index + 1}`,
    area: 'doc',
    title: section.title,
    text: section.text,
    version: 1,
    stances: {},
    history: [{ version: 1, title: section.title, text: section.text, by: 'original', change: 'add', reason: '原稿', at }],
    original: section
  }))
  return { meetingId, revision: 0, title, entries, ...(original === undefined ? {} : { original }), appliedTurnIds: [] }
}

/* ------------------------------------------------------------------ 基础操作 */

const normalizeText = (text: string) => text.replace(/\r\n/g, '\n').trimEnd()
const sameText = (left: string, right: string) => normalizeText(left) === normalizeText(right)
const settled = (entry: MeetingEntry) => entry.user !== undefined
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
/** 删没删只看契约算出的状态：提议删掉但还没谈定的条目仍然在文档里 */
const isGone = (doc: MeetingDoc, entry: MeetingEntry, memberIds: readonly string[]) => resolveEntry(doc, entry, memberIds).status === 'removed'

/** 问题自身的内容一变，原来对应的改动就不再算数 */
function unlink(entry: MeetingEntry) {
  if (entry.area === 'issue') delete entry.linkedIds
}

/** 把「提议删掉 / 并走」撤下来，条目回到文档里 */
function bringBack(entry: MeetingEntry) {
  delete entry.removed
  delete entry.removal
}

function nextId(doc: MeetingDoc, area: MeetingEntryArea): string {
  const prefix = area === 'issue' ? 'Q' : 'E'
  const highest = doc.entries.reduce((max, entry) => entry.id.startsWith(prefix) ? Math.max(max, Number(entry.id.slice(1)) || 0) : max, 0)
  return `${prefix}${highest + 1}`
}

function findEntry(doc: MeetingDoc, id: unknown): MeetingEntry | undefined {
  if (typeof id !== 'string') return undefined
  // 容忍照抄时带上的方括号和空格
  const needle = id.replace(/[\s[\]【】［］]/g, '').toUpperCase()
  return doc.entries.find((entry) => entry.id === needle)
}

function record(entry: MeetingEntry, by: string, change: MeetingEntryChange, reason: string, at: number, turnId?: string) {
  entry.history.push({ version: entry.version, title: entry.title, text: entry.text, by, change, reason, at, ...(turnId ? { turnId } : {}) })
}

function union(...lists: Array<readonly string[] | undefined>): string[] {
  return [...new Set(lists.flatMap((list) => list ?? []))]
}

function link(doc: MeetingDoc, issueId: unknown, entry: MeetingEntry, memberIds: readonly string[]) {
  const issue = findEntry(doc, issueId)
  if (issue?.area === 'issue' && entry.area === 'doc' && !isGone(doc, issue, memberIds)) issue.linkedIds = union(issue.linkedIds, [entry.id])
}

const SEVERITY_RANK = { high: 3, medium: 2, low: 1 } as const

/** 合并问题：提到的人、严重程度（取高的）、位置（去重）一起并过去；对应的改动不跟着走 */
function absorbIssue(into: MeetingEntry, source: MeetingEntry) {
  into.mentionedBy = union(into.mentionedBy, source.mentionedBy)
  if (source.severity && (!into.severity || SEVERITY_RANK[source.severity] > SEVERITY_RANK[into.severity])) into.severity = source.severity
  const places = union(into.location?.split('；'), source.location?.split('；'))
  if (places.length) into.location = places.join('；')
}

/* ------------------------------------------------------------------ 成员操作 */

export interface MemberOpContext {
  agentId: string
  turnId: string
  at: number
  section: MeetingSection['kind']
  kind: MeetingKind
  target?: MeetingReviewTarget
  /** 在场成员：判断一条删没删、并没并要看每个人的表态 */
  memberIds: readonly string[]
  /** 派发时给他看的条目版本，agree_rest 只对这些生效 */
  shown?: Record<string, number>
}

export type MeetingSpeechData =
  | { ok: true; replyTo?: string; question?: string; ops: unknown[] }
  | { ok: false }

export function parseSpeechData(data: string | undefined): MeetingSpeechData {
  if (data === undefined) return { ok: false }
  try {
    const value = JSON.parse(data) as Record<string, unknown>
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false }
    if (value.ops !== undefined && !Array.isArray(value.ops)) return { ok: false }
    return {
      ok: true,
      ops: (value.ops as unknown[] | undefined) ?? [],
      ...(typeof value.replyTo === 'string' && value.replyTo.trim() ? { replyTo: value.replyTo.trim() } : {}),
      ...(typeof value.question === 'string' && value.question.trim() ? { question: value.question.trim() } : {})
    }
  } catch {
    return { ok: false }
  }
}

const OP_NAMES = new Set<MeetingDocOp['op']>(['add', 'edit', 'remove', 'merge', 'agree', 'object', 'agree_rest'])
const str = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined
const STALE = '这条刚被别人改过，请看新版再说'
const LOCKED = '这条你已经定了，成员不能再改'
const LOCKED_NOTE: Partial<Record<MeetingDocOp['op'], true>> = { edit: true, remove: true, merge: true, object: true }

/** 超长的内容整条拒绝，绝不截掉一截还报成功 */
function oversize(input: Record<string, unknown>): string | undefined {
  const limits = [['title', '标题', TITLE_MAX], ['text', '内容', TEXT_MAX], ['alternative', '替代办法', TEXT_MAX], ['reason', '理由', REASON_MAX], ['location', '位置', TITLE_MAX]] as const
  for (const [key, label, max] of limits) {
    const value = input[key]
    if (typeof value === 'string' && (key === 'title' ? oneLine(value) : value).length > max) return `${label}超过 ${max} 字，没有写入；请缩短或拆开再提交`
  }
  return undefined
}

const asVersion = (value: unknown) => typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value
const asInput = (raw: unknown) => (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>

/**
 * 这次发言里点到过的条目（不管操作成没成）都不能再被「其余都同意」补成同意；
 * 只要有一条认不清他指的是什么，「其余都同意」就整个不算。
 */
function scanOps(doc: MeetingDoc, ops: readonly unknown[]): { mentioned: Set<string>; unclear?: string } {
  const mentioned = new Set<string>()
  let unclear: string | undefined
  for (const input of ops.map(asInput)) {
    const op = input.op as MeetingDocOp['op']
    if (op === 'agree_rest') continue
    if (!OP_NAMES.has(op)) unclear ??= '有不认识的操作'
    const entry = findEntry(doc, input.entry)
    if (entry) mentioned.add(entry.id)
    else if (op !== 'add') unclear ??= '有操作的编号认不出来'
    const into = findEntry(doc, input.into)
    if (into) mentioned.add(into.id)
  }
  if (ops.length > MAX_OPS) unclear ??= `操作超过 ${MAX_OPS} 个`
  return { mentioned, unclear }
}

export function applyMemberOps(source: MeetingDoc, ops: readonly unknown[], context: MemberOpContext): { doc: MeetingDoc; changes: MeetingSpeechChange[] } {
  const doc = structuredClone(source)
  const changes: MeetingSpeechChange[] = []
  let dirty = false
  const { agentId, turnId, at, memberIds } = context
  const stanceOf = (entry: MeetingEntry) => ({ version: entry.version, verdict: 'agree' as const, turnId, at })
  const { mentioned, unclear } = scanOps(doc, ops)

  for (const input of ops.slice(0, MAX_OPS).map(asInput)) {
    const op = input.op as MeetingDocOp['op']
    if (!OP_NAMES.has(op)) {
      changes.push({ op: 'add', title: String(input.op ?? '未知操作').slice(0, 60), ok: false, note: '这个操作不认识，没有生效' })
      continue
    }
    const entry = findEntry(doc, input.entry)
    const title = entry?.title ?? (oneLine(str(input.title) ?? '').slice(0, TITLE_MAX) || (op === 'agree_rest' ? '其余条目' : String(input.entry ?? '').slice(0, 60)))
    const change = (ok: boolean, note?: string, target: MeetingEntry | undefined = entry) => {
      changes.push({ op, ...(target ? { entryId: target.id } : {}), title: target?.title ?? title, ok, ...(note ? { note } : {}) })
    }
    if (context.section === 'questions' || context.section === 'scope') { change(false, '这一步还不改文档'); continue }
    if (context.section === 'final' && op !== 'agree' && op !== 'object' && op !== 'agree_rest') { change(false, '看一遍只表态，不改内容'); continue }
    if (op === 'agree_rest') {
      if (context.section !== 'final') change(false, '「其余都同意」只在看一遍时能用')
      continue
    }
    const long = oversize(input)
    if (long) { change(false, long); continue }
    const reason = str(input.reason)
    if (op === 'add') {
      const entryTitle = oneLine(str(input.title) ?? '')
      const text = str(input.text)
      if (!entryTitle || !text) { change(false, '新增要有标题和内容'); continue }
      if (!reason) { change(false, '没写理由'); continue }
      const area: MeetingEntryArea = context.kind === 'idea' ? 'doc'
        : context.target === 'issues' ? 'issue'
          : input.area === 'issue' || input.area === 'doc' ? input.area : input.location || input.severity ? 'issue' : 'doc'
      const added: MeetingEntry = {
        id: nextId(doc, area), area, title: entryTitle, text, version: 1, stances: {}, history: [],
        ...(area === 'issue' ? { mentionedBy: [agentId] } : {}),
        ...(area === 'issue' && str(input.location) ? { location: str(input.location) } : {}),
        ...(area === 'issue' && (input.severity === 'high' || input.severity === 'medium' || input.severity === 'low') ? { severity: input.severity } : {})
      }
      added.stances[agentId] = stanceOf(added)
      record(added, agentId, 'add', reason, at, turnId)
      doc.entries.push(added)
      link(doc, input.issue, added, memberIds)
      dirty = true
      change(true, undefined, added)
      continue
    }
    if (!entry) { change(false, '找不到这一条'); continue }
    if (entry.removed) {
      const gone = isGone(doc, entry, memberIds)
      if (op === 'remove' || op === 'merge') { change(false, gone ? '这条已经删掉了' : '这条已经有人提议删掉了，同意就写 agree，不同意写 object'); continue }
      if (gone && op === 'agree') { change(false, '这条已经删掉了，要放回来请用 object 或 edit'); continue }
    }
    if (LOCKED_NOTE[op] && settled(entry)) { change(false, LOCKED); continue }
    if (asVersion(input.version) !== entry.version) { change(false, STALE); continue }
    if (op === 'agree') {
      entry.stances[agentId] = stanceOf(entry)
      dirty = true
      change(true)
      continue
    }
    if (!reason) { change(false, '没写理由'); continue }
    if (op === 'object') {
      const alternative = str(input.alternative)
      if (!alternative) { change(false, '反对要带上更好的办法'); continue }
      // 短名过长就不用它，选项标题改从办法本身取
      const label = str(input.label)
      entry.stances[agentId] = { version: entry.version, verdict: 'object', reason, alternative, ...(label && label.length <= LABEL_MAX ? { label } : {}), turnId, at }
      dirty = true
      change(true)
      continue
    }
    if (op === 'edit') {
      const text = str(input.text)
      if (!text) { change(false, '修改要给出完整的新内容'); continue }
      const newTitle = oneLine(str(input.title) ?? '') || entry.title
      const rewritten = !sameText(text, entry.text)
      const retitled = newTitle !== entry.title
      // 改一条提议删掉的 = 放回来并改；删不删的含义变了，旧表态一并作废
      const unchanged = !rewritten && !retitled && !entry.removed
      if (!unchanged) {
        entry.title = newTitle
        if (rewritten) entry.text = text
        entry.version += 1
        entry.stances = {}
        bringBack(entry)
        if (rewritten || retitled) unlink(entry)
        record(entry, agentId, 'edit', reason, at, turnId)
      }
      entry.stances[agentId] = stanceOf(entry)
      // 只有真的改了正文才算「这个问题改在这里」
      if (rewritten) link(doc, input.issue, entry, memberIds)
      dirty = true
      change(true, unchanged ? '内容没有变化' : undefined)
      continue
    }
    let into: MeetingEntry | undefined
    if (op === 'merge') {
      into = findEntry(doc, input.into)
      if (!into || into.id === entry.id || into.area !== entry.area || isGone(doc, into, memberIds)) { change(false, '找不到能并入的目标条目'); continue }
      if (into.removed) { change(false, '目标那条有人提议删掉，先把它谈定'); continue }
      if (settled(into)) { change(false, LOCKED); continue }
    }
    // 撤回只有自己表过态的、合并重复的非原稿条目立即生效；其余要在场每个人同意。
    // 并入过别的条目的也算其余：撤掉它会把别人并进来的内容一起带走
    const needsConsent = !!entry.original || (op === 'remove'
      && (entry.history[0]?.by !== agentId || doc.entries.some((item) => item.removed && item.removal?.into === entry.id) || Object.entries(entry.stances).some(([id, stance]) => id !== agentId && stance.version === entry.version)))
    if (into) {
      if (into.area === 'issue') absorbIssue(into, entry)
      // 指向来源正文的问题去掉这条关联，不改指目标：目标那节并没有因此改过
      for (const issue of doc.entries) {
        if (!issue.linkedIds?.includes(entry.id)) continue
        issue.linkedIds = issue.linkedIds.filter((id) => id !== entry.id)
        if (!issue.linkedIds.length) delete issue.linkedIds
      }
      record(into, agentId, 'merge', `并进了「${entry.title}」`, at, turnId)
    }
    entry.version += 1
    entry.stances = {}
    entry.stances[agentId] = stanceOf(entry)
    entry.removed = true
    entry.removal = { by: agentId, reason, ...(into ? { into: into.id } : {}), needsConsent }
    record(entry, agentId, into ? 'merge' : 'remove', into ? `并入「${into.title}」：${reason}` : reason, at, turnId)
    dirty = true
    change(true)
  }
  if (ops.length > MAX_OPS) changes.push({ op: 'add', title: '超出数量的操作', ok: false, note: `一次最多 ${MAX_OPS} 个操作` })
  if (context.section === 'final' && ops.some((raw) => asInput(raw).op === 'agree_rest')) {
    if (unclear) {
      changes.push({ op: 'agree_rest', title: '其余条目', ok: false, note: `${unclear}，这次的「其余都同意」整个没有生效，要同意的请逐条写 agree` })
    } else {
      let count = 0
      let kept = 0
      for (const [id, version] of Object.entries(context.shown ?? {})) {
        const entry = findEntry(doc, id)
        // 期间被改过或被用户定下的不算
        if (!entry || settled(entry) || entry.version !== version || mentioned.has(entry.id)) continue
        const stance = entry.stances[agentId]
        // 之前的反对不会被一句「其余都同意」悄悄翻掉
        if (stance?.version === entry.version && stance.verdict === 'object') { kept += 1; continue }
        entry.stances[agentId] = stanceOf(entry)
        count += 1
      }
      dirty ||= count > 0
      changes.push({ op: 'agree_rest', title: `其余 ${count} 条`, ok: true, ...(kept ? { note: `你之前反对的 ${kept} 条没算同意，要改口请单独写 agree` } : {}) })
    }
  }
  if (dirty) doc.revision += 1
  return { doc, changes }
}

/* ------------------------------------------------------------------ 用户操作 */

export type MeetingDocUserAction = Extract<MeetingUserAction, { type: 'add_entry' | 'edit_entry' | 'decide_entry' | 'shelve_entry' | 'restore_entry' | 'revert_entry' }>

export interface UserActionContext {
  at: number
  kind: MeetingKind
  target?: MeetingReviewTarget
  memberIds: readonly string[]
  nameOf: (agentId: string) => string
}

export type UserActionResult = { ok: true; doc: MeetingDoc } | { ok: false; error: string }

const CHANGED = '这条刚有变化，请刷新看过最新版再操作'

/** 某一版本来是否由用户写的或定的 */
function userOwned(entry: MeetingEntry, version: number): boolean {
  return entry.history.some((item) => item.version === version && item.by === 'user' && (item.change === 'add' || item.change === 'edit' || item.change === 'decide'))
}

export function applyUserAction(source: MeetingDoc, action: MeetingDocUserAction, context: UserActionContext): UserActionResult {
  const doc = structuredClone(source)
  const { at } = context
  const done = (): UserActionResult => {
    doc.revision += 1
    return { ok: true, doc }
  }
  if (action.type === 'add_entry') {
    const title = action.title.trim()
    if (!title || !action.text.trim()) return { ok: false, error: '标题和内容不能为空' }
    const area: MeetingEntryArea = context.kind === 'idea' ? 'doc' : context.target === 'issues' ? 'issue' : action.area ?? 'doc'
    const entry: MeetingEntry = { id: nextId(doc, area), area, title, text: action.text, version: 1, stances: {}, history: [], user: 'decided' }
    record(entry, 'user', 'add', '你写的', at)
    doc.entries.push(entry)
    return done()
  }
  const entry = findEntry(doc, action.entryId)
  if (!entry) return { ok: false, error: '找不到这一条' }
  if ('version' in action && action.version !== entry.version) return { ok: false, error: CHANGED }
  if (action.type === 'restore_entry') {
    if (!entry.removed && !entry.user) return { ok: false, error: '这条没有被删掉或搁置' }
    const undecided = entry.user === 'decided' && !entry.removed
    bringBack(entry)
    delete entry.user
    // 版本一起进：成员手里「同意删掉」的旧版本不能落到留下来的这版上
    entry.version += 1
    entry.stances = {}
    record(entry, 'user', 'restore', undecided ? '你撤回了决定' : '你拿回来了', at)
    return done()
  }
  if (action.type === 'revert_entry') {
    const past = entry.history.find((item) => item.version === action.toVersion)
    if (!past) return { ok: false, error: '找不到要退回的那一版' }
    if (action.toVersion === entry.version) return { ok: false, error: '现在就是这一版' }
    const owned = userOwned(entry, action.toVersion)
    if (past.title !== entry.title || !sameText(past.text, entry.text)) unlink(entry)
    entry.title = past.title
    entry.text = past.text
    entry.version += 1
    entry.stances = {}
    bringBack(entry)
    delete entry.user
    record(entry, 'user', 'revert', `退回到第 ${action.toVersion} 版`, at)
    if (owned) {
      entry.user = 'decided'
      record(entry, 'user', 'decide', '退回的是你定过的内容', at)
    }
    return done()
  }
  if (isGone(doc, entry, context.memberIds)) return { ok: false, error: '这条已经删掉了，先恢复' }
  if (action.type === 'edit_entry') {
    const title = action.title.trim()
    if (!title || !action.text.trim()) return { ok: false, error: '标题和内容不能为空' }
    // 界面的输入框会把换行规整掉：内容实质没变时保留原文字节
    const text = sameText(action.text, entry.text) ? entry.text : action.text
    const changed = title !== entry.title || text !== entry.text
    if (changed) unlink(entry)
    // 提议删掉时改它 = 留着并改
    if (changed || entry.removed) {
      entry.title = title
      entry.text = text
      entry.version += 1
      entry.stances = {}
      bringBack(entry)
    }
    entry.user = 'decided'
    record(entry, 'user', 'edit', '你改的', at)
    return done()
  }
  if (action.type === 'shelve_entry') {
    entry.user = 'shelved'
    record(entry, 'user', 'shelve', '你先不要', at)
    return done()
  }
  let reason = !entry.removed ? '你定了这一版' : entry.removal?.into ? APPROVE_MERGE : APPROVE_REMOVE
  if (action.option && action.option !== 'current') {
    const option = entryOptions(entry, context.memberIds).find((item) => item.id === action.option)
    const alternative = option ? entry.stances[action.option]?.alternative : undefined
    if (!alternative) return { ok: false, error: '这个选项已经不在了，请刷新' }
    if (!sameText(alternative, entry.text)) unlink(entry)
    entry.text = alternative
    entry.version += 1
    entry.stances = {}
    bringBack(entry)
    reason = `采用 ${context.nameOf(action.option)} 的办法`
  }
  entry.user = 'decided'
  record(entry, 'user', 'decide', reason, at)
  return done()
}

/** 开场回答写成一条用户定下的「前提」；没答的不写入 */
export function addPremise(source: MeetingDoc, questions: ReadonlyArray<{ text: string; answer?: string }>, at: number): MeetingDoc {
  const lines = questions.filter((question) => question.answer?.trim()).map((question) => `${oneLine(question.text)} —— ${oneLine(question.answer!)}`)
  if (!lines.length) return source
  const doc = structuredClone(source)
  const entry: MeetingEntry = { id: nextId(doc, 'doc'), area: 'doc', title: PREMISE_TITLE, text: lines.join('\n'), version: 1, stances: {}, history: [], user: 'decided' }
  record(entry, 'user', 'add', '你在开场回答的', at)
  doc.entries.push(entry)
  doc.revision += 1
  return doc
}

/**
 * 每圈结束：仍有反对的条目 +1，解决了清零。
 * segment 标识这一段：同一段补人、暂停再继续会多次走到这里，只记一次（记号与文档同一次落盘）。
 */
export function bumpDisputeLaps(source: MeetingDoc, memberIds: readonly string[], segment?: string): MeetingDoc {
  if (segment && source.appliedTurnIds.includes(segment)) return source
  const doc = structuredClone(source)
  let dirty = false
  for (const entry of doc.entries) {
    const next = resolveEntry(doc, entry, memberIds).status === 'objected' ? (entry.disputeLaps ?? 0) + 1 : undefined
    if (next === entry.disputeLaps) continue
    if (next === undefined) delete entry.disputeLaps
    else entry.disputeLaps = next
    dirty = true
  }
  if (segment) doc.appliedTurnIds.push(segment)
  if (dirty) doc.revision += 1
  return dirty || segment ? doc : source
}

/* ------------------------------------------------------------------ 给成员看 */

const SEVERITY_LABEL = { high: '高', medium: '中', low: '低' } as const

/** 「看一遍」要逐条表态的条目及版本：删掉的、用户定的、原稿没动过的不用看 */
export function reviewVersions(doc: MeetingDoc, memberIds: readonly string[]): Record<string, number> {
  return Object.fromEntries(doc.entries
    .filter((entry) => {
      const { status } = resolveEntry(doc, entry, memberIds)
      return status !== 'removed' && status !== 'original' && status !== 'user'
    })
    .map((entry) => [entry.id, entry.version]))
}

/** 「某某提议删掉 / 并进「X」，理由：…」 */
export function removalLine(doc: MeetingDoc, entry: MeetingEntry, gone: boolean, nameOf: (agentId: string) => string): string {
  const removal = entry.removal
  if (!removal) return ''
  const into = removal.into ? findEntry(doc, removal.into) : undefined
  const what = into ? `并进「${into.title}」（${into.id}）` : '删掉'
  return `${nameOf(removal.by)} ${gone ? '已经把它' : '提议'}${what}，理由：${oneLine(removal.reason)}`
}

export function renderDocForMember(doc: MeetingDoc, memberIds: readonly string[], nameOf: (agentId: string) => string): string {
  if (!doc.entries.length) return `《${doc.title}》：还是空白。`
  const blocks = doc.entries.map((entry) => {
    const view = resolveEntry(doc, entry, memberIds)
    if (view.status === 'removed') {
      // 用户点过头的删除到此为止；其余的合并与撤回要让人看得见、反对得了
      if (entry.user || !entry.removal) return `[${entry.id}] 已删除：${entry.title}`
      return [`[${entry.id} · 第 ${entry.version} 版 · 已经生效] ${entry.title}`, entry.text.trimEnd(), removalLine(doc, entry, true, nameOf), '不用表态；有人反对就会放回来（object 或 edit）。'].join('\n')
    }
    const state = entry.user === 'shelved' ? '用户先不要（不能改）'
      : view.status === 'user' ? '用户定的（不能改）'
        : view.status === 'agreed' ? '大家同意'
          : view.status === 'objected' ? '有不同意见'
            : view.status === 'original' ? '原稿未改' : '待确认'
    const lines = [`[${entry.id} · 第 ${entry.version} 版 · ${state}] ${entry.title}`, entry.text.trimEnd()]
    if (entry.removed) lines.push(`${removalLine(doc, entry, false, nameOf)}。还没生效：同意写 agree；反对写 object。`)
    if (entry.area === 'issue') {
      const facts = [
        entry.location ? `位置：${entry.location}` : '',
        entry.severity ? `严重程度：${SEVERITY_LABEL[entry.severity]}` : '',
        entry.history[0]?.reason ? `为什么：${entry.history[0].reason}` : '',
        entry.mentionedBy?.length ? `提到的人：${entry.mentionedBy.map(nameOf).join('、')}` : '',
        entry.linkedIds?.length ? `对应改在：${entry.linkedIds.join('、')}` : ''
      ].filter(Boolean)
      if (facts.length) lines.push(facts.join('；'))
    }
    if (!entry.user) {
      const agreed = view.votes.filter((vote) => vote.vote === 'agree').map((vote) => nameOf(vote.agentId))
      if (agreed.length) lines.push(`${entry.removed ? (entry.removal?.into ? '同意并过去' : '同意删掉') : '同意'}：${agreed.join('、')}`)
      for (const agentId of memberIds) {
        const stance = entry.stances[agentId]
        if (stance?.version === entry.version && stance.verdict === 'object') {
          lines.push(`${nameOf(agentId)} 反对：${stance.reason ?? ''}；他的办法：${stance.alternative ?? ''}`)
        }
      }
      if (view.status === 'objected' && (entry.disputeLaps ?? 0) >= MEETING_ROOM_DISPUTE_LAPS) lines.push(`这条已经聊了 ${entry.disputeLaps} 圈没谈拢：不要再争，留给用户定。`)
    }
    return lines.join('\n')
  })
  return `《${doc.title}》\n\n${blocks.join('\n\n')}`
}

/** 某个时刻之后用户对文档做过什么 */
export function userChangesSince(doc: MeetingDoc, since: number): string[] {
  const verbs: Partial<Record<MeetingEntryChange, string>> = {
    add: '新增了', edit: '改了', decide: '定下了', shelve: '先不要', restore: '拿回了', revert: '退回了旧版'
  }
  return doc.entries
    .flatMap((entry) => entry.history
      .filter((item) => item.by === 'user' && item.at >= since && verbs[item.change])
      .map((item) => {
        const verb = item.reason === APPROVE_REMOVE ? '同意删掉' : item.reason === APPROVE_MERGE ? '同意并掉' : verbs[item.change]
        return { at: item.at, line: `用户${verb}「${item.title}」（${entry.id}）` }
      }))
    .sort((left, right) => left.at - right.at)
    .map((item) => item.line)
}

/* ------------------------------------------------------------------ 导出 */

export interface ExportInput {
  doc: MeetingDoc
  kind: MeetingKind
  target?: MeetingReviewTarget
  topic: string
  memberIds: readonly string[]
  nameOf: (agentId: string) => string
}

function exportDocument(doc: MeetingDoc, memberIds: readonly string[]): string {
  const crlf = doc.original!.includes('\r\n')
  const eol = crlf ? '\r\n' : '\n'
  const toEol = (text: string) => text.replace(/\r\n/g, '\n').replace(/\n/g, eol)
  let output = ''
  for (const entry of doc.entries) {
    // 提议删掉但还没生效的节照原样保留
    if (entry.area !== 'doc' || isGone(doc, entry, memberIds)) continue
    const original = entry.original
    const untouched = original && entry.title === original.title && entry.text === original.text
    if (entry.user === 'shelved') {
      // 改过的节「先不要」= 不要这次改动；没改过或新增的节「先不要」= 不收
      if (original && !untouched) output += original.heading + original.text
      continue
    }
    if (untouched) {
      output += original.heading + original.text
      continue
    }
    if (original) {
      const heading = entry.title === original.title || !original.heading
        ? original.heading
        : original.heading.replace(/^([\s\S]*?#{1,6}[ \t]+)[^\r\n]*(\r?\n)?$/, (_all, prefix: string, end?: string) => `${prefix}${entry.title}${end ?? ''}`)
      const tail = original.text.slice(original.text.trimEnd().length)
      const body = toEol(entry.text.trimEnd())
      // 原稿以标题结尾且没有换行时，补上换行再写正文
      output += (heading && body && !heading.endsWith('\n') ? heading + eol : heading) + body + (tail || (original.heading.endsWith('\n') && !original.text ? eol : ''))
      continue
    }
    if (output && !output.endsWith(eol)) output += eol
    if (output && !output.endsWith(eol + eol)) output += eol
    output += `## ${entry.title}${eol}${eol}${toEol(entry.text.trimEnd())}${eol}`
  }
  return output
}

export function exportMarkdown(input: ExportInput): string {
  const { doc, memberIds, nameOf } = input
  if (input.kind === 'review' && input.target === 'document' && doc.original !== undefined) return exportDocument(doc, memberIds)
  const live = doc.entries.map((entry) => ({ entry, view: resolveEntry(doc, entry, memberIds) })).filter(({ view }) => view.status !== 'removed')
  const positions = (entry: MeetingEntry) => memberIds.flatMap((agentId) => {
    const stance = entry.stances[agentId]
    if (!stance || stance.version !== entry.version) return [`- ${nameOf(agentId)}：还没表态`]
    const of = entry.removed ? (entry.removal?.into ? '并过去' : '删掉') : ''
    return [stance.verdict === 'agree'
      ? `- ${nameOf(agentId)}：同意${of}`
      : `- ${nameOf(agentId)}：不同意${of}。${stance.reason ?? ''}${stance.alternative ? ` 建议改成：${stance.alternative}` : ''}`]
  }).join('\n')
  /** 用户拍板时仍有人反对，在这一条下面留一句 */
  const dissent = (entry: MeetingEntry) => memberIds.flatMap((agentId) => {
    const stance = entry.stances[agentId]
    return stance?.version === entry.version && stance.verdict === 'object' ? [`${nameOf(agentId)}（${oneLine(stance.reason ?? '')}）`] : []
  }).join('、')
  const proposal = (entry: MeetingEntry) => entry.removed ? `${removalLine(doc, entry, false, nameOf).replace(/（[EQ]\d+）/, '')}。还没谈定。` : ''
  const lines: string[] = [`# ${doc.title}`]
  const block = (heading: string, items: string[]) => {
    if (items.length) lines.push(`## ${heading}`, ...items)
  }

  if (input.kind === 'review') {
    const issues = live.filter(({ entry }) => entry.area === 'issue')
    const describe = ({ entry, view }: (typeof issues)[number], index: number) => {
      const same = view.status === 'user' ? `你定了${dissent(entry) ? `（有不同意见：${dissent(entry)}）` : ''}`
        : view.status === 'agreed' ? '大家同意'
          : view.status === 'objected' ? `有不同意见\n${positions(entry)}` : '还没全部表态'
      // 正文约定写成「原因。改法：怎么改」；没按约定写的，原因取新增时的理由
      const [cause, ...rest] = entry.text.split(/改法[:：]/)
      const how = rest.length ? rest.join('改法：').trim() : entry.text.trim()
      const why = (rest.length && cause.trim()) || (entry.history[0]?.by === 'user' ? '你提出的' : entry.history[0]?.reason ?? '')
      return [
        `### ${index + 1}. ${entry.title}`,
        `- 位置：${entry.location ?? '没写'}`,
        `- 严重程度：${entry.severity ? SEVERITY_LABEL[entry.severity] : '没写'}`,
        `- 为什么：${why}`,
        `- 怎么改：${how}`,
        `- 谁提到：${entry.mentionedBy?.length ? entry.mentionedBy.map(nameOf).join('、') : '你'}`,
        `- 是否一致：${same}`,
        ...(entry.removed ? [`- ${proposal(entry)}`] : [])
      ].join('\n')
    }
    const kept = issues.filter(({ entry }) => entry.user !== 'shelved')
    if (kept.length) lines.push('## 问题清单', ...kept.map(describe))
    else lines.push('没有记下问题。')
    block('没选的', issues.filter(({ entry }) => entry.user === 'shelved').map(({ entry }) => `- ${entry.title}`))
    return `${lines.join('\n\n')}\n`
  }

  const summary = live.find(({ entry, view }) => entry.title === SUMMARY_TITLE && (view.status === 'agreed' || view.status === 'user') && entry.user !== 'shelved')
  const premises = live.filter(({ entry }) => entry.title === PREMISE_TITLE && entry.user === 'decided')
  const rest = live.filter((item) => item !== summary && !premises.includes(item))
  const item = ({ entry }: (typeof live)[number]) => [`### ${entry.title}`, entry.text.trim(), proposal(entry)].filter(Boolean).join('\n\n')
  lines.push(`## ${SUMMARY_TITLE}`, summary ? summary.entry.text.trim() : input.topic.trim())
  block(PREMISE_TITLE, premises.map(({ entry }) => entry.text.split('\n').map((line) => `- ${line}`).join('\n')))
  block('你定的', rest.filter(({ entry }) => entry.user === 'decided').map((each) => dissent(each.entry) ? `${item(each)}\n\n不同意见：${dissent(each.entry)}` : item(each)))
  block('已同意', rest.filter(({ view }) => view.status === 'agreed').map(item))
  block('没谈拢', rest.filter(({ view }) => view.status === 'objected').map((entry) => `${item(entry)}\n\n各方说法：\n${positions(entry.entry)}`))
  block('还没想清楚', rest.filter(({ view }) => view.status === 'pending').map(item))
  block('没选的', rest.filter(({ entry }) => entry.user === 'shelved').map(item))
  return `${lines.join('\n\n')}\n`
}
