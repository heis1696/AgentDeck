import type { Task, ThinkingLevel, ThinkingSource } from '../../shared/types'
import type { CompleteBackgroundWaitOptions, IpcResult, PendingFollowUpAddInput, SendFollowUpNowInput } from '../../shared/contracts'
import type { UserQuestionSubmitInput } from '../../shared/user-question'
import { answerUserQuestion, bridge, compactTaskSession, completeBackgroundWait, enqueueTaskFollowUp, removeTaskPendingFollowUp, sendTaskFollowUpNow, updateTaskPendingFollowUp } from './api'

/** Renderer task commands. Components pass domain values, not IPC payloads. */
export const taskService = {
  answerQuestion: (taskId: string, input: UserQuestionSubmitInput) => answerUserQuestion(taskId, input),
  /** 处于后台任务等待态时一键跳过或确认收起失管提示（旧版 preload 无通道时回执 ok:false） */
  completeBackgroundWait: (taskId: string, opts?: CompleteBackgroundWaitOptions) => completeBackgroundWait(taskId, opts),
  /** 对支持原生压缩的后端会话触发上下文压缩（旧版 preload 无通道时回执 ok:false） */
  compactSession: (taskId: string, instructions?: string) => compactTaskSession(taskId, instructions),
  start: (taskId: string) => bridge.tasks.start(taskId),
  /** 取消任务：reason 契约见 shared/contracts.ts —— undefined = 系统取消不打标；
   *  string（含空串）= 用户主动打断，回执落时间线并随委派报告回灌领队 */
  cancel: (taskId: string, reason?: string) => bridge.tasks.cancel(taskId, reason),
  retry: (taskId: string) => bridge.tasks.retry(taskId),
  delete: (taskId: string) => bridge.tasks.delete(taskId),
  followUp: (taskId: string, content: string, opts?: { relay?: boolean; wait?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string; skipTriage?: boolean }): Promise<IpcResult> => bridge.tasks.followUp(taskId, content, opts),
  enqueueFollowUp: (taskId: string, input: PendingFollowUpAddInput) => enqueueTaskFollowUp(taskId, input),
  updatePendingFollowUp: (taskId: string, itemId: string, content: string) => updateTaskPendingFollowUp(taskId, itemId, content),
  removePendingFollowUp: (taskId: string, itemId?: string) => removeTaskPendingFollowUp(taskId, itemId),
  sendFollowUpNow: (taskId: string, input: SendFollowUpNowInput) => sendTaskFollowUpNow(taskId, input),
  rewind: (taskId: string, toSeq: number) => bridge.tasks.rewind(taskId, toSeq),
  rename: (taskId: string, title: string) => bridge.tasks.rename(taskId, title),
  duplicate: (task: Task) => bridge.tasks.create({
    title: `${task.title} (副本)`,
    prompt: task.prompt,
    workdir: task.workdir,
    backend: task.backend
  })
}
