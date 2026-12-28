// 卡片元信息与列元数据的纯函数：状态归属、耗时口径、子单扁平列表、七列定义、改动徽标与相对时间。
import type { IssueStatus, Task } from '../../../../shared/types'
import { Ban, CheckCircle2, CircleAlert, CircleDot, Clock3, Eye, ListTodo } from 'lucide-react'
import { fmtDuration } from '../../api'
import { ISSUE_STATUS_LABELS } from '../../labels'
import { currentGitChanges } from '../../../../shared/git-snapshot'
import { DAY } from './boardDay'
import type { BoardNode } from './boardTree'

export const COLUMNS: { key: IssueStatus; label: string; icon: typeof Clock3 }[] = [
  { key: 'backlog', label: ISSUE_STATUS_LABELS.backlog, icon: ListTodo },
  { key: 'todo', label: ISSUE_STATUS_LABELS.todo, icon: Clock3 },
  { key: 'in_progress', label: ISSUE_STATUS_LABELS.in_progress, icon: CircleDot },
  { key: 'in_review', label: ISSUE_STATUS_LABELS.in_review, icon: Eye },
  { key: 'done', label: ISSUE_STATUS_LABELS.done, icon: CheckCircle2 },
  { key: 'blocked', label: ISSUE_STATUS_LABELS.blocked, icon: CircleAlert },
  { key: 'cancelled', label: ISSUE_STATUS_LABELS.cancelled, icon: Ban }
]
export const SIDE_COLUMNS = new Set<IssueStatus>(['backlog', 'blocked', 'cancelled'])

export function nodeStatus(node: BoardNode): IssueStatus {
  if (node.task.id.startsWith('meeting:')) return ({ queued: 'todo', running: 'in_progress', done: 'done', failed: 'blocked', cancelled: 'cancelled' } as const)[node.task.status]
  return node.issue?.status ?? ({ queued: 'todo', running: 'in_progress', done: 'done', failed: 'blocked', cancelled: 'cancelled' } as const)[node.task.status]
}
export function updatedAt(node: BoardNode) { return node.issue?.updatedAt ?? node.task.endedAt ?? node.task.createdAt }
export function elapsed(task: Task, now: number) {
  // 排队中/未启动/已停止但缺终止时间的任务不拿残留 startedAt 算假耗时
  if (task.status === 'queued' || !task.startedAt || (task.status !== 'running' && task.endedAt == null)) return '未开始'
  return fmtDuration(Math.max(0, (task.endedAt ?? now) - task.startedAt)) || '0s'
}
/** 后代子单扁平列表（带相对层级，供母单卡折叠项展示 L 标记） */
export function descendantsFlat(node: BoardNode, level = 1): { node: BoardNode; level: number }[] {
  return node.children.flatMap((child) => [{ node: child, level }, ...descendantsFlat(child, level + 1)])
}

/** gitStat（git diff --stat 文本）→ 迷你卡改动徽标数据；无数据返回 undefined（次行跳过徽标） */
export function boardDiffStat(gitStat: string | undefined): { files: number; plus?: number; minus?: number } | undefined {
  if (!gitStat) return undefined
  const lines = gitStat.split('\n')
  const files = lines.filter((line) => line.includes('|')).length
  const summary = lines.find((line) => /files? changed/.test(line)) ?? ''
  const plus = summary.match(/(\d+) insertions?/)
  const minus = summary.match(/(\d+) deletions?/)
  if (!files && !plus && !minus) return undefined
  return { files, plus: plus ? Number(plus[1]) : undefined, minus: minus ? Number(minus[1]) : undefined }
}

export function relativeBoardTime(ts: number, now: number): string {
  const diff = Math.max(0, now - ts)
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < DAY) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / DAY)} 天前`
}
