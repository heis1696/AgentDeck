import { ipcMain } from 'electron'
import { parseContent, parseId } from '../ipc-validation'
import { MEETING_FOCUS_MAX_CHARS, type MeetingTurnReadQuery } from '../../shared/meeting'
import {
  MEETING_ROOM_MAX_LAPS_AHEAD,
  MEETING_ROOM_MAX_MEMBERS,
  MEETING_ROOM_MIN_MEMBERS,
  type MeetingExportTarget,
  type MeetingRoomCreateInput,
  type MeetingSource,
  type MeetingUserAction
} from '../../shared/meeting-room'
import { pruneDeletedFamilies, resolveTaskFamilies } from '../task-cleanup'
import type { IpcContext } from './context'

/** 删除会议并回收随之清空的家族备注；从会议页删除与从任务删除走同一条路。 */
export async function deleteMeetingWithFamilies(ctx: IpcContext, meetingId: string) {
  const meeting = ctx.familyNoteStore ? ctx.meetingController.get(meetingId) : null
  const families = meeting
    ? [meeting.issueId, ...resolveTaskFamilies(ctx, ctx.store.list().filter((task) => task.meetingId === meetingId || (meeting.ownsIssue && task.issueId === meeting.issueId)))]
    : []
  const result = await ctx.meetingController.delete(meetingId)
  if (result.ok) {
    ctx.getWindow()?.webContents.send('meetings:deleted', meetingId)
    pruneDeletedFamilies(ctx, families)
  }
  return result
}

const TOPIC_MAX = 500
const BRIEF_MAX = 50_000
const WORRY_MAX = 2_000
const TEXT_MAX = 20_000
const TITLE_MAX = 200
const ID_MAX = 200
const PATH_MAX = 2_000
const SOURCE_TEXT_MAX = 1_000_000
const DESCRIPTION_MAX = 4_000
/** 10MB 图片的 base64 长度上限 */
const DATA_URL_MAX = 14_100_000
const SOURCES_MAX = 10

type Input = Record<string, unknown>

function object(value: unknown, label: string, allowed: readonly string[]): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是对象`)
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}包含未知字段: ${key}`)
  return value as Input
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 不能为空`)
  if (value.length > max) throw new Error(`${label} 不能超过 ${max} 字`)
  return value
}

/** 可省略、可为空串的文字 */
function optionalText(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`)
  if (value.length > max) throw new Error(`${label} 不能超过 ${max} 字`)
  return value.trim() ? value : undefined
}

function id(value: unknown, label: string): string {
  return text(value, label, ID_MAX).trim()
}

function positive(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`${label} 必须是正整数`)
  return value
}

function parseSource(value: unknown): MeetingSource {
  const type = (value as Input | null)?.type
  if (type === 'text') {
    const input = object(value, '材料', ['type', 'title', 'text'])
    return { type, title: text(input.title, '材料标题', TITLE_MAX).trim(), text: text(input.text, '材料文字', SOURCE_TEXT_MAX) }
  }
  if (type === 'image') {
    const input = object(value, '材料', ['type', 'title', 'dataUrl', 'path'])
    const dataUrl = optionalText(input.dataUrl, '截图数据', DATA_URL_MAX)
    const file = optionalText(input.path, '截图路径', PATH_MAX)
    if (!dataUrl && !file) throw new Error('截图缺少内容')
    return { type, title: text(input.title, '材料标题', TITLE_MAX).trim(), ...(dataUrl ? { dataUrl } : {}), ...(file ? { path: file } : {}) }
  }
  if (type === 'path') {
    const input = object(value, '材料', ['type', 'path', 'directory'])
    if (typeof input.directory !== 'boolean') throw new Error('directory 必须是布尔值')
    return { type, path: text(input.path, '材料路径', PATH_MAX), directory: input.directory }
  }
  if (type === 'changes') {
    const input = object(value, '材料', ['type', 'scope', 'base'])
    if (input.scope !== 'uncommitted' && input.scope !== 'branch') throw new Error('改动范围无效')
    const base = optionalText(input.base, '比较基准', ID_MAX)?.trim()
    return { type, scope: input.scope, ...(base ? { base } : {}) }
  }
  if (type === 'meeting') {
    const input = object(value, '材料', ['type', 'meetingId', 'title'])
    return { type, meetingId: id(input.meetingId, 'meetingId'), title: text(input.title, '材料标题', TITLE_MAX).trim() }
  }
  if (type === 'description') {
    const input = object(value, '材料', ['type', 'text'])
    return { type, text: text(input.text, '描述', DESCRIPTION_MAX) }
  }
  throw new Error('材料类型无效')
}

export function parseMeetingRoomCreate(value: unknown): MeetingRoomCreateInput {
  const input = object(value, '会议参数', ['issueId', 'kind', 'topic', 'brief', 'participants', 'sources', 'worry'])
  if (input.kind !== 'idea' && input.kind !== 'review') throw new Error('会议类型无效')
  if (!Array.isArray(input.participants) || input.participants.length < MEETING_ROOM_MIN_MEMBERS || input.participants.length > MEETING_ROOM_MAX_MEMBERS) {
    throw new Error(`参会人数需要 ${MEETING_ROOM_MIN_MEMBERS} 到 ${MEETING_ROOM_MAX_MEMBERS} 位`)
  }
  const participants = input.participants.map((raw, index) => {
    const item = object(raw, `participants[${index}]`, ['agentId', 'focus'])
    const focus = optionalText(item.focus, '关注点', MEETING_FOCUS_MAX_CHARS)?.trim()
    return { agentId: id(item.agentId, `participants[${index}].agentId`), ...(focus ? { focus } : {}) }
  })
  if (new Set(participants.map((item) => item.agentId)).size !== participants.length) throw new Error('参会成员不能重复')
  let sources: MeetingSource[] | undefined
  if (input.sources !== undefined) {
    if (!Array.isArray(input.sources) || input.sources.length > SOURCES_MAX) throw new Error(`材料最多 ${SOURCES_MAX} 项`)
    sources = input.sources.map(parseSource)
  }
  if (input.kind === 'review' && !sources?.length) throw new Error('评审会需要选定要审的东西')
  const brief = optionalText(input.brief, 'brief', BRIEF_MAX)?.trim()
  const worry = optionalText(input.worry, 'worry', WORRY_MAX)?.trim()
  return {
    issueId: id(input.issueId, 'issueId'),
    kind: input.kind,
    topic: text(input.topic, '议题', TOPIC_MAX).trim(),
    ...(brief ? { brief } : {}),
    participants,
    ...(sources ? { sources } : {}),
    ...(worry ? { worry } : {})
  }
}

const ACTION_KEYS: Record<MeetingUserAction['type'], readonly string[]> = {
  answer: ['answers'],
  skip_questions: [],
  confirm_scope: ['note'],
  say: ['text'],
  continue: ['laps', 'text'],
  wrap_up: ['text'],
  end: [],
  reopen: [],
  keep_waiting: ['agentId'],
  skip_waiting: ['agentId'],
  retry_member: ['agentId'],
  replace_member: ['agentId', 'withAgentId'],
  add_entry: ['area', 'title', 'text'],
  edit_entry: ['entryId', 'version', 'title', 'text'],
  decide_entry: ['entryId', 'version', 'option'],
  shelve_entry: ['entryId', 'version'],
  restore_entry: ['entryId'],
  revert_entry: ['entryId', 'toVersion'],
  discuss_entry: ['entryId']
}

export function parseMeetingAction(value: unknown): MeetingUserAction {
  const type = (value as Input | null)?.type
  if (typeof type !== 'string' || !Object.hasOwn(ACTION_KEYS, type)) throw new Error('会议操作无效')
  const action = type as MeetingUserAction['type']
  const input = object(value, '会议操作', ['type', ...ACTION_KEYS[action]])
  const optional = (key: 'note' | 'text') => {
    const found = optionalText(input[key], key, TEXT_MAX)
    return found ? { [key]: found } : {}
  }
  switch (action) {
    case 'skip_questions':
    case 'end':
    case 'reopen': return { type: action }
    case 'answer': {
      if (!Array.isArray(input.answers) || input.answers.length > MEETING_ROOM_MAX_MEMBERS * 2) throw new Error('回答无效')
      return {
        type: action,
        answers: input.answers.map((raw) => {
          const item = object(raw, '回答', ['id', 'text'])
          return { id: id(item.id, '问题 id'), text: optionalText(item.text, '回答', WORRY_MAX) ?? '' }
        })
      }
    }
    case 'confirm_scope': return { type: action, ...optional('note') }
    case 'say': return { type: action, text: text(input.text, '内容', TEXT_MAX) }
    case 'continue': {
      const laps = positive(input.laps, 'laps')
      if (laps > MEETING_ROOM_MAX_LAPS_AHEAD) throw new Error(`一次最多连着聊 ${MEETING_ROOM_MAX_LAPS_AHEAD} 圈`)
      return { type: action, laps, ...optional('text') }
    }
    case 'wrap_up': return { type: action, ...optional('text') }
    case 'keep_waiting':
    case 'retry_member': return { type: action, agentId: id(input.agentId, 'agentId') }
    case 'skip_waiting': return { type: action, ...(input.agentId === undefined ? {} : { agentId: id(input.agentId, 'agentId') }) }
    case 'replace_member': return { type: action, agentId: id(input.agentId, 'agentId'), withAgentId: id(input.withAgentId, 'withAgentId') }
    case 'add_entry': {
      if (input.area !== undefined && input.area !== 'doc' && input.area !== 'issue') throw new Error('area 无效')
      return {
        type: action,
        ...(input.area ? { area: input.area } : {}),
        title: text(input.title, '标题', TITLE_MAX),
        text: text(input.text, '内容', SOURCE_TEXT_MAX)
      }
    }
    case 'edit_entry': return {
      type: action,
      entryId: id(input.entryId, 'entryId'),
      version: positive(input.version, 'version'),
      title: text(input.title, '标题', TITLE_MAX),
      text: text(input.text, '内容', SOURCE_TEXT_MAX)
    }
    case 'decide_entry': return {
      type: action,
      entryId: id(input.entryId, 'entryId'),
      version: positive(input.version, 'version'),
      ...(input.option === undefined ? {} : { option: id(input.option, 'option') })
    }
    case 'shelve_entry': return { type: action, entryId: id(input.entryId, 'entryId'), version: positive(input.version, 'version') }
    case 'restore_entry':
    case 'discuss_entry': return { type: action, entryId: id(input.entryId, 'entryId') }
    case 'revert_entry': return { type: action, entryId: id(input.entryId, 'entryId'), toVersion: positive(input.toVersion, 'toVersion') }
  }
}

export function parseMeetingExportTarget(value: unknown): MeetingExportTarget {
  if (value !== 'file' && value !== 'project') throw new Error('导出目标无效')
  return value
}

export function parseMeetingTurnQuery(value: unknown): MeetingTurnReadQuery {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('发言读取参数必须是对象')
  const input = value as Record<string, unknown>
  const output: MeetingTurnReadQuery = {}
  for (const key of Object.keys(input)) {
    if (!['afterSequence', 'afterVersion', 'limit', 'cursor'].includes(key)) throw new Error(`未知发言读取参数: ${key}`)
  }
  for (const key of ['afterSequence', 'afterVersion', 'limit'] as const) {
    const value = input[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (key === 'limit' ? 1 : 0) || key === 'limit' && value > 500) throw new Error(`无效的 ${key}`)
    output[key] = value
  }
  if (input.cursor !== undefined) {
    if (typeof input.cursor !== 'string' || !input.cursor || input.cursor.length > 2048) throw new Error('无效的 cursor')
    output.cursor = input.cursor
  }
  return output
}

export function registerMeetingIpc(ctx: IpcContext) {
  const send = (channel: string, payload: unknown) => ctx.getWindow()?.webContents.send(channel, payload)
  const status = (result: { ok: boolean; error?: string }) => ({ ok: result.ok, ...(result.error ? { error: result.error } : {}) })
  ipcMain.handle('meetings:list', () => ctx.meetingController.list())
  ipcMain.handle('meetings:get', (_event, id: unknown) => ctx.meetingController.get(parseId(id, 'meetingId')))
  ipcMain.handle('meetings:read-turns', (_event, id: unknown, query: unknown) => ctx.meetingController.readTurns(parseId(id, 'meetingId'), parseMeetingTurnQuery(query)))
  ipcMain.handle('meetings:get-turn', (_event, id: unknown, turnId: unknown) => ctx.meetingController.getTurn(parseId(id, 'meetingId'), parseId(turnId, 'turnId')))
  ipcMain.handle('meetings:member-executions', (_event, id: unknown, agentId: unknown) => ctx.meetingController.memberExecutions(parseId(id, 'meetingId'), parseId(agentId, 'agentId')))
  ipcMain.handle('meetings:retry-mirrors', (_event, id: unknown) => status(ctx.meetingController.retryMirrors(parseId(id, 'meetingId'))))
  ipcMain.handle('meetings:create-room', async (_event, input: unknown) => {
    const meeting = await ctx.meetingController.createRoom(parseMeetingRoomCreate(input))
    send('meetings:updated', meeting)
    return meeting
  })
  ipcMain.handle('meetings:get-doc', (_event, id: unknown) => ctx.meetingController.getDoc(parseId(id, 'meetingId')))
  ipcMain.handle('meetings:act', async (_event, id: unknown, action: unknown) => status(await ctx.meetingController.act(parseId(id, 'meetingId'), parseMeetingAction(action))))
  ipcMain.handle('meetings:export-doc', (_event, id: unknown, target: unknown) => ctx.meetingController.exportDoc(parseId(id, 'meetingId'), parseMeetingExportTarget(target)))
  ipcMain.handle('meetings:start', async (_event, id: unknown) => status(await ctx.meetingController.start(parseId(id, 'meetingId'))))
  ipcMain.handle('meetings:pause', (_event, id: unknown) => status(ctx.meetingController.pause(parseId(id, 'meetingId'))))
  ipcMain.handle('meetings:resume', async (_event, id: unknown) => status(await ctx.meetingController.resume(parseId(id, 'meetingId'))))
  ipcMain.handle('meetings:interject', (_event, id: unknown, note: unknown) => status(ctx.meetingController.interject(parseId(id, 'meetingId'), parseContent(note, '插话'))))
  ipcMain.handle('meetings:cancel', async (_event, id: unknown) => status(await ctx.meetingController.cancel(parseId(id, 'meetingId'))))
  ipcMain.handle('meetings:delete', async (_event, id: unknown) => {
    return deleteMeetingWithFamilies(ctx, parseId(id, 'meetingId'))
  })
}
