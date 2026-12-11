import { ipcMain } from 'electron'
import { isSystemAgent } from '../../shared/triage'
import type { IssueForkResult } from '../../shared/contracts'
import type { Task } from '../../shared/types'
import { workspaceGitSummary } from '../git'
import { buildTransferContext, DEFAULT_TRANSFER_INSTRUCTION, resolveTransferTitle } from '../transfer'
import { deriveForkTitle, resolveForkMode } from '../fork'
import { parseContent, parseId, parseIssueCreate, parseIssueFork, parseIssuePatch, parseIssueTransfer } from '../ipc-validation'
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
  const findSource = (id: string) => {
    const task = ctx.store.get(id)
    if (!task) return { error: '原任务不存在或已被清理' }
    if (task.officeAgentId || task.council || task.meetingId || task.parentTaskId) return { error: '内部任务或委派子单不支持队长转接' }
    return { task }
  }
  const sourceIssueFor = (task: Task) => (task.issueId ? ctx.issueStore.get(task.issueId) : undefined) ?? ctx.issueStore.list().find((item) => item.taskId === task.id)
  const goalFor = (issueId: string) => {
    const goals = (ctx.goalController?.list() ?? []).filter((goal) => goal.issueId === issueId && goal.status !== 'completed' && goal.status !== 'cancelled')
    return goals.find((goal) => ['active', 'waiting_user', 'draft'].includes(goal.status)) ?? goals[0]
  }
  const contextFor = async (task: Task) => {
    let gitSummary: Awaited<ReturnType<typeof workspaceGitSummary>> | undefined
    try { gitSummary = await workspaceGitSummary(task.workdir) } catch { /* non-repository or inaccessible workspace */ }
    return buildTransferContext({ sourceTask: task, sourceIssue: sourceIssueFor(task), allTasks: ctx.store.list(), readEvents: (id) => ctx.store.readEvents(id, 0, Number.MAX_SAFE_INTEGER), gitSummary, agents: ctx.agents })
  }
  ipcMain.handle('issues:transfer-preview', async (_e, id: unknown) => {
    const source = findSource(parseId(id, 'sourceTaskId'))
    if (!source.task) return { ok: false, error: source.error }
    const task = source.task, issue = sourceIssueFor(task)
    const goal = goalFor(task.issueId ?? issue?.id ?? `iss_${task.id}`)
    const runningChildrenCount = ctx.store.list().filter((child) => child.parentTaskId === task.id && child.status === 'running').length
    return { ok: true, sourceTaskId: task.id, issueId: task.issueId ?? issue?.id, issueIdentifier: issue?.identifier, issueTitle: issue?.title, sourceStatus: task.status, sourceAgentId: task.agentId, sourceAgentName: ctx.agents.find((a) => a.id === task.agentId)?.name, sourceBackend: task.backend, running: task.status === 'running', hasRunningChildren: runningChildrenCount > 0, runningChildrenCount, goalId: goal?.id, goalStatus: goal?.status, ...await contextFor(task) }
  })
  ipcMain.handle('issues:transfer', async (_e, input: unknown) => {
    const parsed = parseIssueTransfer(input)
    const source = findSource(parsed.sourceTaskId)
    if (!source.task) return { ok: false, error: source.error }
    let task = source.task
    const target = ctx.agents.find((agent) => agent.id === parsed.targetAgentId && !isSystemAgent(agent))
    if (!target) return { ok: false, error: '目标队长不存在或不可用' }
    if (task.agentId && task.agentId === target.id) return { ok: false, error: '目标队长与原队长相同' }
    const runningChildren = ctx.store.list().filter((child) => child.parentTaskId === task.id && child.status === 'running')
    if ((task.status === 'running' || runningChildren.length) && !parsed.stopRunning) return { ok: false, error: '原任务或子任务仍在运行中，请先停止或确认「停止原执行并转接」' }
    if (parsed.stopRunning) {
      for (const child of runningChildren) await ctx.runner.cancel(child.id, { reason: 'Issue 转接新队长，停止原执行' })
      if (task.status === 'running' || task.status === 'queued') await ctx.runner.cancel(task.id, { reason: 'Issue 转接新队长' })
      task = ctx.store.get(task.id) ?? task
      if (task.status === 'running' || ctx.store.list().some((child) => child.parentTaskId === task.id && child.status === 'running')) return { ok: false, error: '原任务或子任务停止失败，无法转接' }
    } else if (task.status === 'queued') {
      // 原任务处于排队/停放状态时一并取消，防止调度器同时启动旧队长与新队长
      await ctx.runner.cancel(task.id, { reason: 'Issue 转接新队长' })
      task = ctx.store.get(task.id) ?? task
      if (task.status === 'queued') {
        ctx.store.updateIf(task.id, { status: task.status, runId: task.runId, executionOwner: task.executionOwner }, { status: 'cancelled', parked: undefined, endedAt: Date.now(), error: 'Issue 已转接给新队长' })
        ctx.runner.pushTask?.(task.id)
        task = ctx.store.get(task.id) ?? task
      }
    }
    if (task.pendingQuestion?.status === 'pending') {
      ctx.store.updateIf(task.id, { status: task.status, runId: task.runId, executionOwner: task.executionOwner }, { pendingQuestion: { ...task.pendingQuestion, status: 'cancelled', answeredAt: Date.now() } })
      ctx.runner.pushTask?.(task.id)
    }
    const issue = sourceIssueFor(task), issueId = task.issueId ?? issue?.id ?? `iss_${task.id}`
    const summary = parsed.summary?.trim() || (await contextFor(task)).summary
    const goal = goalFor(issueId), fromAgent = ctx.agents.find((a) => a.id === task.agentId), reason = parsed.reason?.trim()
    const created = ctx.createTask({ title: resolveTransferTitle(issue, task), prompt: parsed.instruction?.trim() || DEFAULT_TRANSFER_INSTRUCTION, workdir: task.workdir, issueId, continuesFrom: task.id, agentId: target.id, backend: target.backend, handoff: summary, transfer: { fromTaskId: task.id, fromAgentId: task.agentId, fromAgentName: fromAgent?.name, fromBackend: task.backend, toAgentId: target.id, toAgentName: target.name, toBackend: target.backend, reason, transferredAt: Date.now() }, ...(goal ? { goalId: goal.id, phaseIndex: goal.runCount } : {}), thinking: parsed.thinking, thinkingSource: parsed.thinkingSource, thinkingReason: parsed.thinkingReason, skipTriage: parsed.skipTriage, startNow: parsed.startNow }, 'handoff')
    const updatedGoal = goal ? ctx.goalController?.transferLeader?.(issueId, { task: created, agentId: target.id, backend: target.backend }) : null
    ctx.issueStore.addComment(issueId, `🔁 队长转接：${fromAgent?.name || task.backend} → ${target.name || target.backend}${reason ? `（原因：${reason}）` : ''}`, { type: 'user', id: 'user' })
    ctx.publishIssueUpdate(created)
    ctx.runner.pushTask?.(created.id)
    if (parsed.startNow !== false) ctx.runner.enqueue(created)
    return { ok: true, issue: ctx.issueStore.issueForTask(created), task: created, taskId: created.id, ...(updatedGoal ? { goal: updatedGoal } : {}) }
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
