// 卡片就地操作：置顶/挂起、状态列移动（含非法落点判定）、启动、重跑与会议续跑。
import { useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { Issue, IssueStatus, Task } from '../../../../shared/types'
import { canTransitionIssue, validateIssueMove } from '../../../../shared/taskflow'
import { bridge } from '../../api'
import { ISSUE_STATUS_LABELS } from '../../labels'
import { taskService } from '../../task-service'
import { ui } from '../../ui/interaction-center'

/** 看板卡片的写回操作；失败 toast 与乐观落位（upsertIssue）语义保持原样。 */
export function useBoardActions({ byTask, tasks, upsertIssue, setMenu, draggingTask }: {
  byTask: Map<string, Issue>
  tasks: Task[]
  upsertIssue: (issue: Issue) => void
  setMenu: Dispatch<SetStateAction<{ id: string; x: number; y: number } | null>>
  draggingTask: string | null
}) {
  const [starting, setStarting] = useState<string | null>(null)
  const togglePin = async (issue: Issue) => {
    setMenu(null)
    const nextPinned = !issue.pinned
    try {
      const result = await bridge.issues.update(issue.id, { pinned: nextPinned })
      if (!result) ui.toast.error('更新置顶状态失败')
      else {
        upsertIssue(result)
        ui.toast.success(nextPinned ? `已置顶「${result.identifier}」到看板顶部` : `已取消「${result.identifier}」的置顶`)
      }
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '更新置顶状态失败')
    }
  }
  const move = async (taskId: string, next: IssueStatus) => {
    setMenu(null)
    const issue = byTask.get(taskId)
    if (!issue) return
    const verdict = validateIssueMove(issue.status, next)
    if (!verdict.ok) { ui.toast.error(verdict.error); return }
    try {
      const result = await bridge.issues.update(issue.id, { status: next })
      if (!result) ui.toast.error('更新 Issue 失败')
      else { upsertIssue(result); ui.toast.success(`已移到「${ISSUE_STATUS_LABELS[next]}」`) }
    } catch (cause) { ui.toast.error(cause instanceof Error ? cause.message : '更新 Issue 失败') }
  }
  const illegalDropFor = (column: IssueStatus): boolean => {
    if (!draggingTask) return false
    const issue = byTask.get(draggingTask)
    return !!issue && !canTransitionIssue(issue.status, column)
  }
  const startTask = async (taskId: string) => {
    if (!tasks.some((task) => task.id === taskId && !task.meetingId)) return
    setStarting(taskId)
    try {
      const result = await taskService.start(taskId)
      if (!result.ok) ui.toast.error(result.error ?? '启动失败')
    } catch { ui.toast.error('启动失败') } finally { setStarting(null) }
  }
  const retryTask = async (taskId: string) => {
    setStarting(taskId)
    try {
      const result = await taskService.retry(taskId)
      if (!result.ok) ui.toast.error(result.error ?? '重新运行失败')
    } catch { ui.toast.error('重新运行失败') } finally { setStarting(null) }
  }
  const continueMeeting = async (meetingId: string, cardId: string) => {
    setStarting(cardId)
    try {
      const result = await bridge.meetings.start(meetingId)
      if (!result.ok && result.error) ui.toast.error(result.error)
    } catch { ui.toast.error('从失败处继续失败') } finally { setStarting(null) }
  }
  return { starting, togglePin, move, illegalDropFor, startTask, retryTask, continueMeeting }
}
