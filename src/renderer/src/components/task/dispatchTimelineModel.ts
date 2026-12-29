// 派单泳道数据模型（teardown §7.1 派单泳道可视化首版：父子分行泳道 + 统一时间基准）。
//
// 数据局限（UI 必须明示，不把历史轮次当精确排队/执行时长）：
// - 追问会覆盖 startedAt 并清空 endedAt / delegateDeliveredAt（src/main/runner/follow-up/claim.ts:77,84）
//   → 时间轴只代表「最近一次执行」，不试图回放完整历史。
// - DispatchRecord.attempts 仅保留最近 4 条且缺 endedAt（src/shared/dispatch-identity/types.ts）
//   → 历史轮次无法精确回放，本模型不消费 attempts。
// - Task.usage 缺失显示「用量未知」，不当 0、不臆造费用；usage 在但全为 0 是合法的 0。
// - 父单不画等待交付段（delegateDeliveredAt 只由委派子单回灌写入，父行画等待即虚构）。
import type { Run, Task } from '../../../../shared/types'

export type DispatchSegmentKind = 'queue' | 'run' | 'wait'

export interface DispatchSegment {
  kind: DispatchSegmentKind
  start: number
  end: number
}

/**
 * 泳道状态（区分五种）：
 * pending 未启动（已建单尚未开始，排队仍在进行）
 * active 活动（最近一次执行进行中）
 * awaiting 已完成尚待交付（子单 endedAt 后回灌未送达）
 * failed / cancelled 失败或取消
 * inconsistent 缺失或倒序时戳（时长不可信，只画可信段）
 */
export type DispatchLaneState = 'pending' | 'active' | 'awaiting' | 'done' | 'failed' | 'cancelled' | 'inconsistent'

export interface DispatchLane {
  taskId: string
  title: string
  role: 'root' | 'child'
  /** 队员序号（workerIndex，展示用），缺省按创建时间排 */
  workerIndex?: number
  depth: number
  state: DispatchLaneState
  segments: DispatchSegment[]
  /** 精确时长（毫秒）；时戳缺失或倒序时为 null */
  queueMs: number | null
  runMs: number | null
  waitMs: number | null
  /** 累计 token（input+output 与 totalTokens 取大）；usage 缺失为 null（显示未知，不当 0） */
  usageTotal: number | null
  /** 费用仅在 usage.costReported 或 costUsd>0 时可信；缺失为 null 不臆造 */
  usageCostUsd: number | null
  status: Task['status']
  parentTaskId?: string
  /** 缓存键：startedAt/endedAt/delegateDeliveredAt 原始值拼串；追问覆盖开始并清结束/交付后变化，用于懒读事件缓存失效 */
  roundKey: string
  runId?: string
  startedAt?: number
  eventCount: number
}

export interface DispatchTimelineWindow {
  start: number
  end: number
  spanMs: number
}

export interface DispatchTimelineModel {
  lanes: DispatchLane[]
  window: DispatchTimelineWindow | null
}

const MAX_TREE_DEPTH = 4
const MIN_SPAN_MS = 1

function validTs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function childOrder(a: Task, b: Task): number {
  const aIndex = typeof a.workerIndex === 'number' && a.workerIndex >= 0 ? a.workerIndex : Number.MAX_SAFE_INTEGER
  const bIndex = typeof b.workerIndex === 'number' && b.workerIndex >= 0 ? b.workerIndex : Number.MAX_SAFE_INTEGER
  if (aIndex !== bIndex) return aIndex - bIndex
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id.localeCompare(b.id)
}

/** 只看当前聚焦任务对应的任务树：沿 parentTaskId 收集委派子孙（防环、限深）。无派单返回 null（UI 不占位）。 */
export function collectDispatchTree(focused: Task, tasks: readonly Task[]): Array<{ task: Task; depth: number }> | null {
  const byParent = new Map<string, Task[]>()
  const visited = new Set<string>([focused.id])
  for (const candidate of tasks) {
    if (!candidate || typeof candidate.parentTaskId !== 'string' || !candidate.parentTaskId) continue
    if (candidate.council || candidate.consult || candidate.meetingTaskRole) continue
    const bucket = byParent.get(candidate.parentTaskId)
    if (bucket) bucket.push(candidate)
    else byParent.set(candidate.parentTaskId, [candidate])
  }
  const rows: Array<{ task: Task; depth: number }> = []
  const walk = (parentId: string, depth: number) => {
    if (depth > MAX_TREE_DEPTH) return
    const children = (byParent.get(parentId) ?? []).filter((child) => !visited.has(child.id))
    for (const child of children.sort(childOrder)) {
      visited.add(child.id)
      rows.push({ task: child, depth })
      walk(child.id, depth + 1)
    }
  }
  walk(focused.id, 1)
  return rows.length > 0 ? rows : null
}

/**
 * 单条泳道：createdAt→startedAt 排队、startedAt→endedAt 执行、子单 endedAt→delegateDeliveredAt 等待交付。
 * 未启动的排队（createdAt→now）与进行中的执行/等待画到 now，是真实进行时，不是虚构。
 * 任一已出现的时戳非法或倒序、或关键时戳缺失（终态缺 endedAt、running 缺 startedAt）即判 inconsistent：
 * 状态芯片仍给，但精确时长一律不给（null）。
 */
export function buildDispatchLane(task: Task, role: 'root' | 'child', depth: number, now: number, repeated = false): DispatchLane {
  const createdAt = validTs(task.createdAt) ? task.createdAt : null
  const startedAt = validTs(task.startedAt) ? task.startedAt : null
  const endedAt = validTs(task.endedAt) ? task.endedAt : null
  // 等待交付段只属于委派子单；父行即使带了 delegateDeliveredAt 也不画（不虚构等待）。
  const isChild = role === 'child' && Boolean(task.parentTaskId)
  const deliveredAt = isChild && validTs(task.delegateDeliveredAt) ? task.delegateDeliveredAt : null

  const reversed =
    (createdAt !== null && startedAt !== null && startedAt < createdAt)
    || (startedAt !== null && endedAt !== null && endedAt < startedAt)
    || (endedAt !== null && deliveredAt !== null && deliveredAt < endedAt)
  const hasInvalid = [task.createdAt, task.startedAt, task.endedAt, task.delegateDeliveredAt].some((v) => v !== undefined && !validTs(v))
  const missingCritical =
    (task.endedAt !== undefined && task.endedAt !== null && startedAt === null)
    || (!['queued', 'running'].includes(task.status) && endedAt === null)
    || (deliveredAt !== null && endedAt === null)
    || (task.status === 'running' && task.startedAt === undefined)
  const trustworthy = !reversed && !hasInvalid && !missingCritical

  const segments: DispatchSegment[] = []
  const push = (kind: DispatchSegmentKind, start: number | null, end: number | null) => {
    if (start === null || end === null || end < start) return
    segments.push({ kind, start, end })
  }
  if (createdAt !== null && !repeated && !task.attempt) {
    if (startedAt !== null) push('queue', createdAt, startedAt)
    else if (endedAt === null && task.status === 'queued') push('queue', createdAt, Math.max(now, createdAt)) // 未启动：仍在排队
  }
  push('run', startedAt, endedAt ?? (startedAt !== null && task.status === 'running' ? Math.max(now, startedAt) : null))
  if (isChild && endedAt !== null) {
    if (deliveredAt !== null) push('wait', endedAt, deliveredAt)
    else if (task.status === 'done' && task.delegateDeliveredAt === undefined) push('wait', endedAt, Math.max(now, endedAt)) // 已完成尚待交付
  }

  let state: DispatchLaneState
  if (task.status === 'failed') state = 'failed'
  else if (task.status === 'cancelled') state = 'cancelled'
  else if (!trustworthy) state = 'inconsistent'
  else if (startedAt === null) state = 'pending'
  else if (endedAt === null) state = 'active'
  else if (isChild && deliveredAt === null) state = 'awaiting'
  else state = 'done'

  const usage = task.usage
  const usageTotal = usage ? Math.max(usage.totalTokens || 0, (usage.inputTokens || 0) + (usage.outputTokens || 0)) : null
  const usageCostUsd = usage && (usage.costReported === true || (usage.costUsd || 0) > 0) ? usage.costUsd || 0 : null

  return {
    taskId: task.id,
    title: task.title || '未命名任务',
    role,
    workerIndex: typeof task.workerIndex === 'number' && task.workerIndex >= 0 ? task.workerIndex : undefined,
    depth,
    state,
    segments,
    queueMs: trustworthy ? pairMs(segments.find((s) => s.kind === 'queue')) : null,
    runMs: trustworthy ? pairMs(segments.find((s) => s.kind === 'run')) : null,
    waitMs: isChild && trustworthy ? pairMs(segments.find((s) => s.kind === 'wait')) : null,
    usageTotal,
    usageCostUsd,
    status: task.status,
    parentTaskId: task.parentTaskId,
    runId: task.runId,
    startedAt: startedAt ?? undefined,
    eventCount: task.eventCount,
    roundKey: `${task.runId ?? ''}|${String(task.startedAt ?? '')}|${String(task.endedAt ?? '')}|${String(task.delegateDeliveredAt ?? '')}`
  }
}

function pairMs(segment: DispatchSegment | undefined): number | null {
  if (!segment) return null
  return Math.max(0, segment.end - segment.start)
}

/** 统一时间基准：所有泳道共用一根轴，让并发与等待一眼可见。全部时戳缺失时返回 null（不画轴）。 */
export function buildDispatchWindow(lanes: readonly DispatchLane[], now: number): DispatchTimelineWindow | null {
  let start = Number.POSITIVE_INFINITY
  let end = 0
  for (const lane of lanes) {
    for (const segment of lane.segments) {
      if (!validTs(segment.start) || !validTs(segment.end)) continue
      start = Math.min(start, segment.start)
      end = Math.max(end, segment.end)
    }
  }
  if (!Number.isFinite(start) || end <= start) return null
  const spanMs = Math.max(end - start, MIN_SPAN_MS)
  return { start, end, spanMs }
}

/** 泳道模型入口：无派单返回 null（不占位）。 */
export function buildDispatchTimeline(focused: Task, tasks: readonly Task[], now: number, runs: readonly Run[] = []): DispatchTimelineModel | null {
  const tree = collectDispatchTree(focused, tasks)
  if (!tree) return null
  // createdAt 属于任务，追问和重试不会重置它。只利用已有记录判断是否应隐藏排队段。
  const repeated = new Set<string>()
  const seen = new Set<string>()
  for (const run of runs) {
    if (seen.has(run.taskId)) repeated.add(run.taskId)
    seen.add(run.taskId)
  }
  for (const parent of [focused, ...tree.map((entry) => entry.task)]) {
    for (const record of parent.dispatchLedger?.records ?? []) {
      const counts = record.attempts?.counts
      if (record.childTaskId && counts && (counts.followup || counts.user_followup || counts.auto_retry || counts.rerun)) {
        repeated.add(record.childTaskId)
      }
    }
  }
  const lanes = [
    buildDispatchLane(focused, 'root', 0, now, repeated.has(focused.id)),
    ...tree.map(({ task, depth }) => buildDispatchLane(task, 'child', depth, now, repeated.has(task.id)))
  ]
  return { lanes, window: buildDispatchWindow(lanes, now) }
}

/** 时间轴百分比定位（0–100，钳制在轴内）；时戳非法或轴缺失时返回 null 不画。 */
export function axisPercent(window: DispatchTimelineWindow, at: number): number | null {
  if (!validTs(at)) return null
  const pct = ((at - window.start) / window.spanMs) * 100
  return Math.max(0, Math.min(100, pct))
}

/** 轴刻度相对偏移文案：mm:ss，超一小时 h:mm:ss（与原型 00:00/01:00/02:00 同构） */
export function formatAxisOffset(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

export const DISPATCH_LANE_STATE_LABELS: Record<DispatchLaneState, string> = {
  pending: '未启动',
  active: '执行中',
  awaiting: '待交付',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
  inconsistent: '时序异常'
}
