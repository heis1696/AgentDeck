import * as electron from 'electron'
import { issueUpdateMeta } from '../issue-update'
const { ipcMain } = electron
import { isSystemAgent } from '../../shared/triage'
import { buildTaskLookup, resolveFamilyId } from '../../shared/family'
import type { IssueForkResult } from '../../shared/contracts'
import type { Task } from '../../shared/types'
import { workspaceGitSummary } from '../git'
import { staleTransfer, transferRevision, transferSource, transferTeam } from '../transfer-state'
import { findHandoffSuccessor, taskIdentity } from '../handoff'
import { buildGoalTransferPrompt, buildTransferContext, DEFAULT_TRANSFER_INSTRUCTION, resolveTransferTask, resolveTransferTitle } from '../transfer'
import { deriveForkTitle, resolveForkMode } from '../fork'
import { parseContent, parseId, parseIssueCreate, parseIssueFork, parseIssuePatch, parseIssueTransfer, parseLastOpenIssueInput } from '../ipc-validation'
import { clearLastOpenIssue, loadLastOpenIssue, removeLastOpenIssue, saveLastOpenIssue } from '../last-open-issue'
import { assertOrdinaryTaskAgent, ordinaryTaskAgentError } from '../ordinary-task-agent'
import type { IpcContext } from './context'

export function registerIssueIpc(ctx: IpcContext) {
  const sendUpdate = (taskId: string, issueId: string, issue: unknown, run: unknown) => ctx.getWindow()?.webContents.send('issues:updated', { taskId, issueId, issue, run, ...issueUpdateMeta(ctx.issueStore, issueId) })

  ipcMain.handle('issues:list', () => ctx.issueStore.list())
  ipcMain.handle('issues:get', (_e, id: unknown) => ctx.issueStore.get(parseId(id, 'issueId')) ?? null)
  ipcMain.handle('issues:create', (_e, input: unknown) => {
    const parsed = parseIssueCreate(input)
    assertOrdinaryTaskAgent(parsed.agentId)
    const task = ctx.createTask({ title: parsed.title, prompt: parsed.description, workdir: parsed.workdir, agentId: parsed.agentId, backend: parsed.backend, ...(parsed.thinking ? { thinking: parsed.thinking } : {}), ...(parsed.thinkingSource ? { thinkingSource: parsed.thinkingSource } : {}), ...(parsed.thinkingReason ? { thinkingReason: parsed.thinkingReason } : {}), ...(parsed.skipTriage ? { skipTriage: true } : {}), handoff: parsed.handoff, ...(parsed.memoryBudget ? { memoryBudget: parsed.memoryBudget } : {}), ...(parsed.continuousRelay ? { continuousRelay: true } : {}), startNow: parsed.startNow, requestId: parsed.requestId, idempotencyKey: parsed.idempotencyKey }, parsed.trigger ?? 'assignment')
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
    const agentError = ordinaryTaskAgentError(parsed.agentId)
    if (agentError) return { ok: false, error: agentError }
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
    const backend = ctx.backends.get(targetBackend)
    const forkMode = !sourceTask.workdir?.trim() && backend?.resumeRequiresSameCwd
      ? 'snapshot'
      : resolveForkMode(sourceTask, targetBackend, backend)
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
    // Fork 可选携带原家族临时备注：必须在 enqueue 之前完成拷贝，确保新任务首回合立即吃到拷贝后的家族备注；
    // 拷贝失败不打断已落盘的 Fork 本身，只留警告痕迹
    if (parsed.copyFamilyNotes === true && ctx.familyNoteStore) {
      try {
        const sourceFamilyId = resolveFamilyId(sourceTask, buildTaskLookup(ctx.store.list()))
        const targetFamilyId = created.familyId?.trim() || created.issueId?.trim() || `iss_${created.id}`
        ctx.familyNoteStore.copyFamily(sourceFamilyId, targetFamilyId)
      } catch (error) {
        console.warn('[issues:fork] 家族备注拷贝失败（非致命）', error)
      }
    }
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
  const inFlightTransfers = new Set<string>()
  const findSource = (id: string) => {
    const task = ctx.store.get(id)
    if (!task) return { error: '原任务不存在或已被清理' }
    if (task.officeAgentId || task.council || task.meetingId || task.parentTaskId) return { error: '内部任务或委派子单不支持队长转接' }
    return { task }
  }
  const sourceIssueFor = (task: Task) => (task.issueId ? ctx.issueStore.get(task.issueId) : undefined) ?? ctx.issueStore.list().find((item) => item.taskId === task.id)
  const inspectTransfer = (taskId: string, issueId: string) => {
    const all = ctx.store.list()
    const current = all.find(t => t.id === taskId)
    if (!current) return
    const latest = transferSource(all, current, issueId)
    const children = transferTeam(all, current.id)
    return { current, latest, children, revision: transferRevision(current, children) }
  }
  const goalFor = (issueId: string) => {
    const goals = (ctx.goalController?.list() ?? []).filter((goal) => goal.issueId === issueId && goal.status !== 'completed' && goal.status !== 'cancelled')
    return goals.find((goal) => ['active', 'waiting_user', 'draft'].includes(goal.status)) ?? goals[0]
  }
  const contextFor = async (task: Task) => {
    let gitSummary: Awaited<ReturnType<typeof workspaceGitSummary>> | undefined
    if (task.workdir?.trim()) {
      try { gitSummary = await workspaceGitSummary(task.workdir) } catch { /* non-repository or inaccessible workspace */ }
    }
    return buildTransferContext({ archive: ctx.store.relayArchive?.(task.id), sourceTask: task, sourceIssue: sourceIssueFor(task), allTasks: ctx.store.list(), readEvents: (id) => ctx.store.readEvents(id, 0, Number.MAX_SAFE_INTEGER), gitSummary, agents: ctx.agents })
  }
  ipcMain.handle('issues:transfer-preview', async (_e, id: unknown) => {
    const source = findSource(parseId(id, 'sourceTaskId'))
    if (!source.task) return { ok: false, error: source.error }
    const task = source.task, issue = sourceIssueFor(task)
    const issueId = task.issueId ?? issue?.id ?? `iss_${task.id}`
    const snapshot = inspectTransfer(task.id, issueId)
    if (!snapshot || snapshot.latest?.id !== task.id) {
      return { ok: false, latestTaskId: snapshot?.latest?.id, error: snapshot?.latest
        ? '该任务已不是 Issue 的最新执行，请切换到最新执行后再发起转接'
        : '无法确定唯一的最新执行，请刷新任务列表后重试' }
    }
    const goal = goalFor(issueId)
    const runningChildrenCount = snapshot.children.filter(child => child.status === 'running').length
    const context = await contextFor(snapshot.current)
    const fresh = inspectTransfer(task.id, issueId)
    if (fresh?.latest?.id !== task.id || fresh.revision !== snapshot.revision) return staleTransfer()
    return {
      ok: true, sourceTaskId: task.id, issueId, issueIdentifier: issue?.identifier, issueTitle: issue?.title,
      previewRevision: snapshot.revision, sourceStatus: snapshot.current.status,
      sourceAgentId: snapshot.current.agentId, sourceAgentName: ctx.agents.find(a => a.id === snapshot.current.agentId)?.name,
      sourceBackend: snapshot.current.backend, running: snapshot.current.status === 'running',
      hasPendingQuestion: snapshot.current.pendingQuestion?.status === 'pending',
      hasRunningChildren: runningChildrenCount > 0, runningChildrenCount, goalId: goal?.id, goalStatus: goal?.status, ...context
    }
  })
  ipcMain.handle('issues:transfer', async (_e, input: unknown) => {
    const parsed = parseIssueTransfer(input)
    const agentError = ordinaryTaskAgentError(parsed.targetAgentId)
    if (agentError) return { ok: false, error: agentError }
    const source = findSource(parsed.sourceTaskId)
    if (!source.task) return { ok: false, error: source.error }
    let task = source.task
    const target = ctx.agents.find((agent) => agent.id === parsed.targetAgentId && !isSystemAgent(agent))
    if (!target) return { ok: false, error: '目标队长不存在或不可用' }
    if (task.agentId && task.agentId === target.id) return { ok: false, error: '目标队长与原队长相同' }
    const initialIssue = sourceIssueFor(task)
    const issueId = task.issueId ?? initialIssue?.id ?? `iss_${task.id}`
    if (inFlightTransfers.has(issueId)) {
      return { ok: false, error: '该 Issue 正在执行转接，请稍候' }
    }
    inFlightTransfers.add(issueId)
    try {
      task = ctx.store.get(parsed.sourceTaskId) ?? task
      const issue = sourceIssueFor(task)
      const existingSuccessor = findHandoffSuccessor(ctx.store.list(), { id: task.id, issueId })
      if (existingSuccessor) {
        if (existingSuccessor.transfer?.toAgentId === target.id) {
          ctx.runner.invalidateRecoveryTicket?.(task.id)
          return { ok: true, issue: ctx.issueStore.issueForTask(existingSuccessor), task: existingSuccessor, taskId: existingSuccessor.id }
        }
        return { ok: false, error: '该任务已被更新的执行取代，请在 Issue 最新执行上发起转接' }
      }
      const initial = inspectTransfer(task.id, issueId)
      if (!initial || initial.latest?.id !== task.id || initial.revision !== parsed.previewRevision) return staleTransfer()
      task = initial.current
      const running = initial.children.filter(child => child.status === 'running')
      if ((task.status === 'running' || running.length) && !parsed.stopRunning) {
        return { ok: false, error: '原任务或子任务仍在运行中，请先停止或确认「停止原执行并转接」' }
      }
      if (task.gitOperation || initial.children.some(child => child.gitOperation)) {
        return { ok: false, error: '仍有 Git 操作进行中，请稍后重试' }
      }
      const summary = parsed.summary?.trim() || (await contextFor(task)).summary
      const goal = goalFor(issueId)
      const fromAgent = ctx.agents.find((a) => a.id === task.agentId)
      const reason = parsed.reason?.trim()

      // 每次异步间隙后重新核对整个预览，只有本请求明确停止的运行允许变成 cancelled。
      const stopping = [...running]
      if (task.status === 'running' || task.status === 'queued' || ctx.runner.hasPendingRetry?.(task.id)) stopping.push(task)
      const stopped = new Set<string>()
      const stillCurrent = () => {
        const snapshot = inspectTransfer(task.id, issueId)
        if (!snapshot || snapshot.latest?.id !== task.id) return
        const restoreStatus = (t: Task) => {
          if (!stopped.has(t.id) || t.status !== 'cancelled') return t
          const old = t.id === initial.current.id ? initial.current : initial.children.find(c => c.id === t.id)
          return old ? { ...t, status: old.status, parked: old.parked } : t
        }
        if (transferRevision(restoreStatus(snapshot.current), snapshot.children.map(restoreStatus)) !== initial.revision) return
        return snapshot
      }
      for (const entry of stopping) {
        if (!stillCurrent()) return staleTransfer()
        const result = await ctx.runner.cancel(entry.id, {
          reason: 'Issue 转接新队长，停止原执行', transferExpected: taskIdentity(entry)
        })
        if (result?.ok === false || result?.warning) return { ok: false, error: result.warning || result.error || '原执行停止失败，请重新预览', stalePreview: true }
        stopped.add(entry.id)
      }
      const final = stillCurrent()
      if (!final) return staleTransfer()
      task = final.current
      if (task.status === 'running' || task.status === 'queued' || ctx.runner.hasPendingRetry?.(task.id)
        || final.children.some(child => child.status === 'running')) {
        return { ok: false, error: '原任务、待重试定时任务或子任务停止失败，无法转接' }
      }

      const prompt = goal
        ? buildGoalTransferPrompt(goal, ctx.goalController?.checkpoints?.(goal.id).at(-1), parsed.instruction)
        : (parsed.instruction?.trim() || DEFAULT_TRANSFER_INSTRUCTION)

      const committed = resolveTransferTask(ctx.store, {
        sourceTaskId: task.id,
        issueId,
        expectedRevision: final.revision,
        expectedRunId: task.runId,
        expectedExecutionOwner: task.executionOwner,
        title: resolveTransferTitle(issue, task),
        prompt,
        workdir: task.workdir,
        agentId: target.id,
        backend: target.backend,
        handoff: summary,
        transfer: {
          fromTaskId: task.id,
          ...(parsed.instruction?.trim() ? { userInstruction: parsed.instruction.trim() } : {}),
          ...(task.agentId ? { fromAgentId: task.agentId } : {}),
          ...(fromAgent?.name ? { fromAgentName: fromAgent.name } : {}),
          fromBackend: task.backend,
          toAgentId: target.id,
          toAgentName: target.name,
          toBackend: target.backend,
          ...(reason ? { reason } : {}),
          transferredAt: Date.now()
        },
        ...(goal ? { goalId: goal.id, phaseIndex: goal.runCount } : {}),
        ...(parsed.thinking ? { thinking: parsed.thinking } : {}),
        ...(parsed.thinkingSource ? { thinkingSource: parsed.thinkingSource } : {}),
        ...(parsed.thinkingReason ? { thinkingReason: parsed.thinkingReason } : {}),
        ...(parsed.skipTriage ? { skipTriage: true } : {}),
        ...(parsed.startNow === false ? { parked: true } : {})
      })
      if (!committed.ok) return { ok: false, error: committed.error, stalePreview: true }

      // 转接成功（含复用已有后继）后显式作废源 Task 恢复交接票据，不依赖后继当前状态推断
      ctx.runner.invalidateRecoveryTicket?.(task.id)

      const created = committed.task
      if (!committed.created) {
        return { ok: true, issue: ctx.issueStore.issueForTask(created), task: created, taskId: created.id }
      }

      // 显式重开可能曾被人工标记 done/blocked 的 Issue，让看板状态重新跟随新队长实时执行态
      try { ctx.issueStore.clearStatusOverride?.(issueId) } catch (err) { console.warn('[issues:transfer] 清除状态覆盖失败（非致命）', err) }
      const updatedGoal = goal ? ctx.goalController?.transferLeader?.(issueId, { task: created, agentId: target.id, backend: target.backend }) : null
      ctx.publishIssueUpdate(created)
      ctx.runner.pushTask?.(created.id)
      ctx.runner.pushTask?.(task.id)
      if (parsed.startNow !== false && !created.parked && created.pendingQuestion?.status !== 'pending') ctx.runner.enqueue(created)
      // 审计评论作为独立非致命副作用：写失败不得打断已落盘且入队的转接成功响应
      try {
        ctx.issueStore.addComment(issueId, `🔁 队长转接：${fromAgent?.name || task.backend} → ${target.name || target.backend}${reason ? `（原因：${reason}）` : ''}`, { type: 'user', id: 'user' })
      } catch (err) {
        console.warn('[issues:transfer] 写入转接审计评论失败（非致命）', err)
      }
      return { ok: true, issue: ctx.issueStore.issueForTask(created), task: created, taskId: created.id, ...(updatedGoal ? { goal: updatedGoal } : {}) }
    } finally {
      inFlightTransfers.delete(issueId)
    }
  })
  ipcMain.handle('issues:add-comment', (_e, id: unknown, content: unknown) => {
    const issue = ctx.issueStore.get(parseId(id, 'issueId'))
    const text = parseContent(content, '评论')
    // 普通 Issue 开过的会结束后，评论按普通任务处理，也不再挂在会议名下
    const meeting = issue ? ctx.meetingController?.holdingIssue?.(issue.id) : null
    const comment = issue ? ctx.issueStore.addComment(issue.id, text, undefined, meeting ? { meetingId: meeting.id } : undefined) : null
    let executionTask: Task | undefined
    if (meeting && comment) {
      if (meeting.status === 'active' || meeting.status === 'waiting_user') ctx.meetingController.interject(meeting.id, text, { mirrorCommentId: comment.id })
    } else if (issue && comment) {
      const mention = text.match(/@([^\s@]+)/)?.[1]?.replace(/[),.;:!?]+$/, '').toLowerCase()
      const agent = mention ? ctx.agents.find((item) => !isSystemAgent(item) && (item.name.toLowerCase() === mention || item.id.toLowerCase() === mention)) : undefined
      if (agent) {
        executionTask = ctx.createTask({ title: issue.title, prompt: text, workdir: ctx.store.get(issue.taskId)?.workdir ?? '', agentId: agent.id, backend: agent.backend, startNow: true, issueId: issue.id }, 'mention')
        ctx.publishIssueUpdate(executionTask)
        ctx.runner.enqueue(executionTask)
      }
    }
    if (issue && comment) {
      // 评论与 @派单均可能更新投影，不能用写入前的 Issue 覆盖刚发布的新状态。
      const taskId = executionTask?.id ?? issue.taskId
      sendUpdate(taskId, issue.id, ctx.issueStore.get(issue.id) ?? issue, ctx.issueStore.runForTask(taskId) ?? null)
    }
    return comment
  })
  const lastOpenDir = () => ctx.userDataDir ?? electron.app.getPath('userData')
  ipcMain.handle('issues:last-open-get', () => loadLastOpenIssue(lastOpenDir()))
  ipcMain.handle('issues:last-open-set', (_e, input: unknown) => {
    const parsed = parseLastOpenIssueInput(input)
    // removeTargetId 分支：按 targetId 摘除单条（渲染层清理已失效记录）；否则单条 upsert 进列表
    if ('removeTargetId' in parsed) return removeLastOpenIssue(lastOpenDir(), parsed.removeTargetId)
    return saveLastOpenIssue(lastOpenDir(), parsed)
  })
  ipcMain.handle('issues:last-open-clear', () => ({ ok: clearLastOpenIssue(lastOpenDir()) }))
}
