// 界面文案集中定义：任务/Issue 状态等中英枚举的中文标签
import type { GoalStatus, IssueStatus, Task } from '../../shared/types'

export const TASK_STATUS_LABELS: Record<Task['status'], string> = {
  queued: '排队中', running: '执行中', done: '完成', failed: '失败', cancelled: '已取消'
}

/** queued 且 parked：停放在队列外、等用户手动启动（如硬切后继），区别于系统自动调度的普通排队 */
export const isParkedQueued = (task: Pick<Task, 'status' | 'parked'>): boolean => task.status === 'queued' && task.parked === true

/** parked 任务统一口径文案（主进程侧新指引/评论同口径，勿用「待启动」） */
export const PARKED_QUEUED_LABEL = '⏸ 等你启动'

/** running 且带 suspended：已让出并发槽、静待队员回报 / 脑内会议收束 / 只读调查结果的领队任务 */
export const isSuspendedRunning = (task: Pick<Task, 'status' | 'suspended'>): boolean => task.status === 'running' && task.suspended != null

/** 挂起任务统一口径文案 */
export const SUSPENDED_RUNNING_LABEL = '挂起'

/** 挂起任务运行檐说明：等待谁、已让出并发槽；非挂起返回空串 */
export function suspendedDetailLabel(task: Pick<Task, 'status' | 'suspended'>): string {
  if (!isSuspendedRunning(task) || !task.suspended) return ''
  const count = task.suspended.waitingCount ?? 0
  if (task.suspended.reason === 'council') {
    return count > 1 ? `等待 ${count} 场脑内会议 · 已让出并发槽` : '等待脑内会议 · 已让出并发槽'
  }
  if (task.suspended.reason === 'consult') {
    return count > 1 ? `等待 ${count} 位专员咨询回复 · 已让出并发槽` : '等待专员咨询回复 · 已让出并发槽'
  }
  if (task.suspended.reason === 'delegating') {
    return count > 0 ? `等待 ${count} 队员回报 · 已让出并发槽` : '等待队员回报 · 已让出并发槽'
  }
  if (task.suspended.reason === 'investigating') {
    return count > 1 ? `等待 ${count} 项只读调查 · 已让出并发槽` : '等待只读调查结果 · 已让出并发槽'
  }
  if (task.suspended.reason === 'borrowing') {
    return count > 1 ? `等待 ${count} 项编外借调审批/执行 · 已让出并发槽` : '等待编外借调审批/执行 · 已让出并发槽'
  }
  return ''
}

/** 任务展示状态文案：停放/挂起优先于底层 status（全工作台统一口径） */
export function taskDisplayStatusLabel(task: Pick<Task, 'status' | 'parked' | 'suspended'>): string {
  if (isParkedQueued(task)) return PARKED_QUEUED_LABEL
  if (isSuspendedRunning(task)) return SUSPENDED_RUNNING_LABEL
  return TASK_STATUS_LABELS[task.status]
}

export const ISSUE_STATUS_LABELS: Record<IssueStatus, string> = {
  backlog: '待梳理', todo: '待办', in_progress: '进行中', in_review: '审查中', done: '已完成', blocked: '受阻', cancelled: '已取消'
}

export const GOAL_STATUS_LABELS: Record<GoalStatus, string> = {
  draft: '草稿', active: '进行中', waiting_user: '等待用户', completed: '已完成', blocked: '受阻', cancelled: '已取消', failed: '失败'
}

/** 目标状态配色（GoalPanel 共用）：进行中蓝、等待琥珀、完成绿、其余灰/红 */
export const GOAL_STATUS_COLORS: Record<GoalStatus, string> = {
  draft: 'var(--status-cancelled)',
  active: 'var(--type-meeting)',
  waiting_user: 'var(--status-queued)',
  completed: 'var(--status-done)',
  blocked: 'var(--status-queued)',
  cancelled: 'var(--status-cancelled)',
  failed: 'var(--status-failed)'
}
