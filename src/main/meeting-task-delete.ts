// 删除会议名下的任务：全部已停止、工作树都安全回收之后才删，任何一步不满足就整笔保留。
import type { Task } from '../shared/types'
import type { Meeting } from '../shared/meeting'
import { reclaimWorktree } from './git'
import type { TaskRunner } from './runner'
import type { TaskStore } from './store'
import { cleanupReportCopies, cleanupTaskRecords, resolveReportRoots, type TaskCleanupDeps } from './task-cleanup'
import type { TaskService } from './task-service'

export interface MeetingTaskDeleteDeps extends TaskCleanupDeps {
  readonly store: Pick<TaskStore, 'list' | 'get' | 'matches'>
  readonly runner: Pick<TaskRunner, 'releaseWorktreeSessions' | 'forget'>
  readonly taskService: Pick<TaskService, 'deleteTerminalCascade'>
}

export async function deleteMeetingTasks(
  deps: MeetingTaskDeleteDeps,
  meeting: Pick<Meeting, 'id' | 'issueId' | 'ownsIssue'>,
  tasks: readonly Task[]
): Promise<{ ok: true; deleted: string[] } | { ok: false; error: string }> {
  const { store, runner } = deps
  const matchesStoppedTask = (task: Task): boolean => {
    const current = store.get(task.id)
    return !!current && current.meetingId === meeting.id && !current.gitOperation
      && ['done', 'failed', 'cancelled'].includes(current.status)
      && store.matches(task.id, { runId: task.runId, executionOwner: task.executionOwner })
  }
  if (!tasks.every(matchesStoppedTask)) return { ok: false, error: '会议执行归属已变化，未清理任务与日志' }
  if (meeting.ownsIssue && store.list().some((task) => task.issueId === meeting.issueId && task.meetingId !== meeting.id)) {
    return { ok: false, error: 'Issue 存在不属于会议的执行，已保留历史，不能整单删除' }
  }
  const reportRoots = await resolveReportRoots(tasks)
  for (const task of tasks) {
    if (!task.worktree) continue
    const reclaimed = await reclaimWorktree(task.worktree.path, {
      deleteBranch: true,
      expectedOwnerTaskId: task.worktree.ownerTaskId,
      expectedGenerationId: task.worktree.generationId,
      beforeReclaim: async (workdir) => matchesStoppedTask(task)
        && await runner.releaseWorktreeSessions(workdir) && matchesStoppedTask(task)
    })
    if (!reclaimed.ok) return { ok: false, error: `会议工作树尚未安全回收：${task.worktree.path}` }
  }
  const deleted = await deps.taskService.deleteTerminalCascade(tasks.map((task) => task.id), (taskId) => runner.forget(taskId),
    (current) => current.every((task) => tasks.some((captured) => captured.id === task.id && matchesStoppedTask(captured))))
  if (!deleted) return { ok: false, error: '会议任务状态或归属已变化，请重试删除' }
  cleanupTaskRecords(deps, deleted)
  cleanupReportCopies(deps, deleted, reportRoots)
  return { ok: true, deleted }
}
