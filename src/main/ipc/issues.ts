import { ipcMain } from 'electron'
import { isSystemAgent } from '../../shared/triage'
import type { IssueForkResult } from '../../shared/contracts'
import type { Task } from '../../shared/types'
import { deriveForkTitle, resolveForkMode } from '../fork'
import { parseContent, parseId, parseIssueCreate, parseIssueFork, parseIssuePatch } from '../ipc-validation'
import type { IpcContext } from './context'

export function registerIssueIpc(ctx: IpcContext) {
  const sendUpdate = (taskId: string, issueId: string, issue: unknown, run: unknown) => ctx.getWindow()?.webContents.send('issues:updated', { taskId, issueId, issue, run })

  ipcMain.handle('issues:list', () => ctx.issueStore.list())
  ipcMain.handle('issues:get', (_e, id: unknown) => ctx.issueStore.get(parseId(id, 'issueId')) ?? null)
  ipcMain.handle('issues:create', (_e, input: unknown) => {
    const parsed = parseIssueCreate(input)
    const task = ctx.createTask({ title: parsed.title, prompt: parsed.description, workdir: parsed.workdir, agentId: parsed.agentId, backend: parsed.backend, ...(parsed.thinking ? { thinking: parsed.thinking } : {}), ...(parsed.thinkingSource ? { thinkingSource: parsed.thinkingSource } : {}), ...(parsed.thinkingReason ? { thinkingReason: parsed.thinkingReason } : {}), ...(parsed.skipTriage ? { skipTriage: true } : {}), handoff: parsed.handoff, startNow: parsed.startNow, requestId: parsed.requestId, idempotencyKey: parsed.idempotencyKey }, parsed.trigger ?? 'assignment')
    // The Task commit above is authoritative. Publish/project on every path so
    // a parked Issue is visible immediately and a failed projection enters the
    // IssueStore retry loop instead of failing this successful creation.
    ctx.publishIssueUpdate(task)
    if (parsed.startNow !== false) ctx.runner.enqueue(task)
    // Keep the public return type as Issue even while the durable projection
    // is unavailable. issueForTask uses the Task's stable issueId and never
    // creates another Task or consumes an Issue identifier.
    return ctx.issueStore.issueForTask(task)
  })
  ipcMain.handle('issues:runs', (_e, id: unknown) => { const issue = ctx.issueStore.get(parseId(id, 'issueId')); return issue ? ctx.issueStore.runs(issue.id) : [] })
  ipcMain.handle('issues:comments', (_e, id: unknown) => { const issue = ctx.issueStore.get(parseId(id, 'issueId')); return issue ? ctx.issueStore.comments(issue.id) : [] })
  ipcMain.handle('issues:update', (_e, id: unknown, patch: unknown) => {
    const issueId = parseId(id, 'issueId')
    const parsed = parseIssuePatch(patch)
    // 状态与元数据同批提交时走合并落盘；未知 Issue 返回 null 且不广播
    const issue = ctx.issueStore.update(issueId, parsed)
    if (issue) sendUpdate(issue.taskId, issue.id, issue, ctx.issueStore.runForTask(issue.taskId) ?? null)
    return issue
  })
  ipcMain.handle('issues:fork', (_e, input: unknown): IssueForkResult => {
    const parsed = parseIssueFork(input)
    const sourceTask = ctx.store.get(parsed.sourceTaskId)
    if (!sourceTask) return { ok: false, error: '原任务不存在或已被清理' }
    if (sourceTask.status === 'running') return { ok: false, error: '原任务仍在运行中，请等待本回合结束或先停止后再 Fork' }
    if (sourceTask.officeAgentId || sourceTask.council || sourceTask.meetingId) {
      return { ok: false, error: '内部会话（办公室 / 会议 / 脑内会议）不支持直接 Fork 为独立 Issue' }
    }
    const sourceIssue = sourceTask.issueId
      ? ctx.issueStore.get(sourceTask.issueId) ?? ctx.issueStore.list().find((item) => item.taskId === sourceTask.id)
      : ctx.issueStore.list().find((item) => item.taskId === sourceTask.id)
    const chosenAgent = parsed.agentId
      ? ctx.agents.find((item) => item.id === parsed.agentId && !isSystemAgent(item))
      : sourceTask.agentId
        ? ctx.agents.find((item) => item.id === sourceTask.agentId && !isSystemAgent(item))
        : undefined
    const targetBackend = parsed.backend ?? chosenAgent?.backend ?? sourceTask.backend
    const forkMode = resolveForkMode(sourceTask, targetBackend, ctx.backends.get(targetBackend))
    let updatedSourceIssue: ReturnType<typeof ctx.issueStore.update> | undefined
    if (parsed.pinSource && sourceIssue) {
      updatedSourceIssue = ctx.issueStore.update(sourceIssue.id, {
        pinned: true,
        ...(parsed.pinNote !== undefined ? { pinNote: parsed.pinNote } : {})
      })
      if (updatedSourceIssue) {
        sendUpdate(updatedSourceIssue.taskId, updatedSourceIssue.id, updatedSourceIssue, ctx.issueStore.runForTask(updatedSourceIssue.taskId) ?? null)
      }
    }
    const created = ctx.createTask({
      title: parsed.title || deriveForkTitle(parsed.prompt, sourceIssue?.title ?? sourceTask.title),
      prompt: parsed.prompt,
      workdir: sourceTask.workdir,
      backend: targetBackend,
      ...(chosenAgent ? { agentId: chosenAgent.id } : {}),
      ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
      ...(parsed.thinkingSource ? { thinkingSource: parsed.thinkingSource } : {}),
      ...(parsed.thinkingReason ? { thinkingReason: parsed.thinkingReason } : {}),
      ...(parsed.skipTriage ? { skipTriage: true } : {}),
      forkedFromTaskId: sourceTask.id,
      ...(sourceIssue ? { forkedFromIssueId: sourceIssue.id } : {}),
      ...(forkMode === 'native' && sourceTask.sessionId ? { forkFromSessionId: sourceTask.sessionId } : {}),
      forkMode,
      startNow: parsed.startNow
    }, 'assignment')
    ctx.publishIssueUpdate(created)
    if (parsed.startNow !== false) ctx.runner.enqueue(created)
    return {
      ok: true,
      issue: ctx.issueStore.issueForTask(created),
      taskId: created.id,
      forkMode,
      ...(updatedSourceIssue !== undefined ? { sourceIssue: updatedSourceIssue } : {})
    }
  })
  ipcMain.handle('issues:add-comment', (_e, id: unknown, content: unknown) => {
    const issue = ctx.issueStore.get(parseId(id, 'issueId'))
    const text = parseContent(content, '评论')
    const meeting = issue ? ctx.meetingController?.forIssue?.(issue.id) : null
    const comment = issue ? ctx.issueStore.addComment(issue.id, text, undefined, meeting ? { meetingId: meeting.id } : undefined) : null
    let executionTask: Task | undefined
    if (meeting && comment) {
      if (meeting.status === 'active') ctx.meetingController.interject(meeting.id, text)
    } else if (issue && comment) {
      const mention = text.match(/@([^\s@]+)/)?.[1]?.replace(/[),.;:!?]+$/, '').toLowerCase()
      const agent = mention ? ctx.agents.find((item) => !isSystemAgent(item) && (item.name.toLowerCase() === mention || item.id.toLowerCase() === mention)) : undefined
      if (agent) {
        executionTask = ctx.createTask({ title: issue.title, prompt: text, workdir: ctx.store.get(issue.taskId)?.workdir ?? '', agentId: agent.id, backend: agent.backend, startNow: true, issueId: issue.id }, 'mention')
        ctx.publishIssueUpdate(executionTask)
        ctx.runner.enqueue(executionTask)
      }
    }
    if (issue && comment) sendUpdate(executionTask?.id ?? issue.taskId, issue.id, issue, executionTask ? ctx.issueStore.runForTask(executionTask.id) ?? null : ctx.issueStore.runForTask(issue.taskId) ?? null)
    return comment
  })
}
