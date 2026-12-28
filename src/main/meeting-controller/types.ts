// 会议控制器的共享类型、常量与纯工具。不含实例状态；可变状态的归属见各分组文件。
import type { AgentLike } from '../collab-types'
import type { AgentSessionRegistry } from '../agent-sessions'
import type { MeetingStore } from '../meeting-store'
import type { TaskStore } from '../store'
import type { Task } from '../../shared/types'
import type { Meeting, MeetingTurnDelivery } from '../../shared/meeting'
import { splitMeetingSpeech, type MeetingRoomWaiting, type MeetingSection, type MeetingSpeechChange } from '../../shared/meeting-room'

export interface MeetingControllerOptions {
  store: MeetingStore
  offices: AgentSessionRegistry
  getAgents: () => AgentLike[]
  addIssueComment?: (issueId: string, content: string, authorId?: string, meetingId?: string, sourceTurnId?: string) => void
  cancelTask?: (taskId: string) => Promise<{ ok: boolean; error?: string }>
  /** 自然进入 waiting_user 时释放已返回成员的本地连接并保留远端会话（优先 detach + parkRetiredSession） */
  releaseSession?: (taskId: string) => Promise<{ ok: boolean; error?: string }>
  issueExists?: (issueId: string) => boolean
  taskStore?: Pick<TaskStore, 'get' | 'list' | 'update'>
  getIssueTask?: (issueId: string) => Task | undefined
  /** 可选兜底：容器任务缺失或无 prompt 时从 Issue description 补全 brief */
  getIssueDescription?: (issueId: string) => string | undefined
  isFreshIssue?: (issueId: string) => boolean
  onTaskUpdated?: (task: Task) => void
  deleteTaskData?: (meeting: Meeting, tasks: Task[]) => Promise<{ ok: boolean; error?: string }>
  deleteIssue?: (issueId: string) => void
  deleteMeetingComments?: (meetingId: string) => void
  /** 解析发言人后端对应的协议通道（mcp 时教 agentdeck_investigate，不再教旧版 <investigate> XML） */
  resolveTransport?: (backendId: string) => 'mcp' | 'prompt'
  /** 导出时弹系统保存框；返回 null = 用户取消 */
  showSaveDialog?: (defaultPath: string) => Promise<string | null>
  writeFile?: (file: string, content: string) => Promise<void>
  stopTimeoutMs?: number
  /** 自然进入 waiting_user 且全部发言已返回时，会话释放失败的后台有界复查总时长（默认 15s） */
  releaseRecheckTimeoutMs?: number
  /** 后台复查间隔（默认 1.5s） */
  releaseRecheckIntervalMs?: number
  /** 多久没有任何动静提示「好像卡住了」（只提示） */
  quietMs?: number
  /** 「正在做什么」的广播节流 */
  seatThrottleMs?: number
  now?: () => number
}

export interface MeetingResult {
  ok: boolean
  error?: string
  meeting?: Meeting
}

export type RoomDelivery = MeetingTurnDelivery & { shown?: Record<string, number> }

export interface PreparedSpeech {
  prompt: string
  delivery: RoomDelivery
  contextVersion: number
}

/** deferred = 该发的全量重发赶上暂停、不等了或会议已停下：这次按没说完收场，继续时再派 */
export type FlightResult = { state: 'done' | 'failed' | 'cancelled' | 'deferred'; error?: string }

export class DeferredDispatch extends Error {
  constructor() { super('远端会话失效时会议已经不再派发，这一次没有重新发送') }
}

/** 一位成员在途的一次发言。生命周期独立于调度器：用户「不等了」之后它照常跑完 */
export interface Flight {
  meetingId: string
  agentId: string
  /** 派发时所在的段，决定能做哪些操作 */
  kind: MeetingSection['kind']
  /** 发言发布到哪一段 */
  section: MeetingSection
  /** 算作哪一段的发言（meeting.round） */
  round: number
  /** 当前没有人在等它 */
  skipped: boolean
  /** 被「不等了」过，发布时标 late */
  late: boolean
  turnId: string
  abort: AbortController
  settled: Promise<FlightResult>
  lastActivityAt: number
  doing?: string
  taskId?: string
  stuckTimer?: ReturnType<typeof setTimeout>
}

export interface RunOptions {
  /** 只补这几位（重试、换人）；补的过程中还能往里加 */
  only?: Set<string>
  /** 补完回到哪个停下状态 */
  returnTo?: MeetingRoomWaiting
}

export interface ActiveMeetingRun {
  epoch: number
  done: Promise<void>
  finish: () => void
  released: boolean
  releasePromise: Promise<void>
  release: () => void
  wake: () => void
  /** 本段里正在被等待的座位，调用即「不等了」 */
  skips: Map<string, () => void>
  only?: Set<string>
}

/** 座位动静广播的节流登记（seat.ts 所有） */
export type SeatFlushState = { last: number; timer?: ReturnType<typeof setTimeout> }
export interface SeatFlushMap extends Map<string, SeatFlushState> {}
/** 会议活动计时的记账点（usage.ts 所有） */
export type ActiveClock = { accountedAt: number }
/** 会话释放失败后的后台有界复查句柄（release.ts 所有） */
export type ReleaseRecheckEntry = { epoch: number; cancel: () => void }

export const MAX_SAY_CHARS = 20_000
export const LEGACY_MEETING = '这是旧版会议，只能查看或散会'
export const STOP_FIRST = '请先完成会议停止或删除'
export const OTHER_ACTIVE = '已有会议正在进行'
export const TERMINAL_TASK = new Set(['done', 'failed', 'cancelled'])
export const OP_LABEL: Record<MeetingSpeechChange['op'], string> = {
  add: '新增', edit: '修改', remove: '删除', merge: '合并', agree: '同意', object: '反对', agree_rest: '其余同意'
}

export const fail = (error: string): MeetingResult => ({ ok: false, error })

export function attr(attrs: string, name: string): string | undefined {
  const match = attrs.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'))
  return match?.[2]?.trim() || undefined
}

/** 保留用于历史 v1 发言显示与 Issue 评论镜像 */
export function stripMeetingTags(text: string): string {
  return text
    .replace(/<stance\b[^>]*\/>/gi, '')
    .replace(/<objection\b([^>]*)>([\s\S]*?)<\/objection>/gi, (_match, attrs: string, body: string) => `反对[${attr(attrs, 'ref') ?? '未注明出处'}]：${body.trim()}`)
    .trim()
}

/** 给人看的发言内容：结论 + 长报告，不含操作数据 */
export function visibleSpeech(raw: string): string {
  const parts = splitMeetingSpeech(raw)
  return parts.report ? `${parts.text}\n\n## ${parts.report.title}\n\n${parts.report.body}` : parts.text
}

export function safeFileName(title: string): string {
  const cleaned = title.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 80)
  return cleaned || '会议文档'
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
