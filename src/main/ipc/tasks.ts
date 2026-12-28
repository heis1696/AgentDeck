import { BrowserWindow, ipcMain } from 'electron'
import { validateMove } from '../../shared/taskflow'
import { aggregateUsage } from '../usage'
import { fileDiff, fileDiffFailure } from '../git'
import { cleanupReportCopies, cleanupTaskRecords, pruneDeletedFamilies, reclaimDeletedWorktrees, resolveReportRoots, resolveTaskFamilies } from '../task-cleanup'
import { deleteMeetingWithFamilies } from './meetings'
import { parseUserQuestionSubmit, parseCancelReason, parseCompactInstructions, parseCompleteBackgroundWaitOptions, parseContent, parseFollowUpOptions, parseId, parseNonNegativeInteger, parsePendingFollowUpAdd, parsePendingFollowUpRemove, parsePendingFollowUpUpdate, parsePermissionDecision, parseRepoRelativePath, parseSendFollowUpNow, parseTaskCreate, parseTaskStatus } from '../ipc-validation'
import type { IpcContext } from './context'
import type { Task } from '../../shared/types'
import { sameExecutionOwner } from '../store'
import { prepareManualTaskStart, taskIdentity } from '../handoff'
import { collectTaskCascade, requeueForFreshRun } from '../task-lifecycle'
import { assertOrdinaryTaskAgent } from '../ordinary-task-agent'

export { collectWorktreeReclaims } from '../task-cleanup'

export function registerTaskIpc(ctx: IpcContext) {
  const send = (channel: string, payload: unknown) => ctx.getWindow()?.webContents.send(channel, payload)
  const meetingForTask = (taskId: string) => ctx.meetingController?.forTask?.(taskId)
  const projectTasks = () => {
    try {
      // Projection is an outbox-like side effect of the committed Task. Keep
      // the compatibility fallback for lightweight IPC fixtures, but never
      // let a projection failure change the IPC result or suppress broadcasts.
      const issueStore = ctx.issueStore as typeof ctx.issueStore & { syncEventually?: (tasks: Task[]) => void }
      if (typeof issueStore.syncEventually === 'function') issueStore.syncEventually(ctx.store.list())
      else issueStore.sync(ctx.store.list())
    } catch (error) {
      console.error('[Task IPC] Issue projection pending; committed Task retained', error)
    }
  }
  const hydrate = (task: Task): Task => ctx.runner.hydrateTask?.(task) ?? task
  const syncTask = (taskId: string) => {
    const task = ctx.store.get(taskId)
    if (!task) return
    ctx.publishIssueUpdate(task)
    send('task:updated', hydrate(task))
  }
  ipcMain.handle('tasks:answer-question', async (_e, taskId: unknown, input: unknown) => {
    const result = await ctx.runner.answerUserQuestion(parseId(taskId), parseUserQuestionSubmit(input))
    projectTasks()
    return result
  })
  ipcMain.handle('tasks:list', () => ctx.store.list().map(hydrate))
  ipcMain.handle('tasks:get', (_e, id: unknown) => {
    const task = ctx.store.get(parseId(id))
    return task ? hydrate(task) : null
  })
  ipcMain.handle('tasks:runtime-diagnostics', (_e, id: unknown) => ctx.runner.getRuntimeDiagnostics?.(parseId(id)) ?? null)
  ipcMain.handle('tasks:events', async (_e, id: unknown, afterSeq: unknown) => {
    const taskId = parseId(id)
    const cursor = afterSeq === undefined ? 0 : parseNonNegativeInteger(afterSeq, 'afterSeq')
    if (ctx.sidecar?.currentStatus === 'ready') {
      try { return await ctx.sidecar.readEvents(taskId, cursor) } catch { /* compatibility fallback below */ }
    }
    return ctx.store.readEvents(taskId, cursor)
  })
  ipcMain.handle('tasks:create', (_e, input: unknown) => {
    const parsed = parseTaskCreate(input)
    assertOrdinaryTaskAgent(parsed.agentId)
    const task = ctx.createTask(parsed, parsed.trigger ?? 'assignment')
    if (parsed.startNow === false) syncTask(task.id)
    else ctx.runner.enqueue(task)
    return task
  })
  ipcMain.handle('tasks:start', (_e, id: unknown) => {
    const taskId = parseId(id)
    const meeting = meetingForTask(taskId)
    if (meeting) {
      if (meeting.containerTaskId !== taskId) return { ok: false, error: '请通过会议主 Issue 启动会议' }
      return meeting.status === 'waiting_user' ? ctx.meetingController.resume(meeting.id) : ctx.meetingController.start(meeting.id)
    }
    const task = ctx.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    // parked 与非 parked 的 queued 都放行：非 parked 排队（如硬切后继）若因故滞留，
    // 这是用户唯一的手动解卡入口
    if (task.status !== 'queued') return { ok: false, error: '任务不在排队中' }
    // 建单门禁未释放的子单对调度器不可见，▶ 启动也释放不了门禁——给可行动提示而不是假启动
    if (task.dispatchHold === true) return { ok: false, error: '建单未完成的委派子单不可启动（磁盘归属未核实）；请删除本单后重新委派' }
    // 捕获身份后再条件改状态：并发改到别的状态（如已被接管/已启动）时不覆盖新运行
    const started = prepareManualTaskStart(ctx.store, taskId)
    if (!started) return { ok: false, error: '任务不在排队中' }
    ctx.runner.enqueue(started)
    projectTasks()
    return { ok: true }
  })
  ipcMain.handle('tasks:cancel', async (_e, id: unknown, reason: unknown) => {
    // 契约：undefined = 系统取消不打标；string（含空串）= 用户打断（trim + 500 字符钳制）
    const note = reason === undefined ? undefined : { reason: parseCancelReason(reason) ?? '' }
    const taskId = parseId(id)
    const meeting = meetingForTask(taskId)
    const result = meeting ? await ctx.meetingController.cancel(meeting.id) : await ctx.runner.cancel(taskId, note)
    projectTasks()
    return result
  })
  ipcMain.handle('tasks:complete-bg-wait', async (_e, id: unknown, opts?: unknown) => {
    const taskId = parseId(id)
    const parsedOpts = parseCompleteBackgroundWaitOptions(opts)
    const result = await ctx.runner.completeBackgroundWait(taskId, parsedOpts)
    projectTasks()
    return result
  })
  ipcMain.handle('tasks:compact', async (_e, id: unknown, instructions: unknown) => {
    const taskId = parseId(id)
    const parsedInstructions = parseCompactInstructions(instructions)
    const result = await ctx.runner.compactSession(taskId, parsedInstructions)
    projectTasks()
    return result
  })
  ipcMain.handle('tasks:followup', (_e, id: unknown, content: unknown, options: unknown) => {
    const taskId = parseId(id)
    const text = parseContent(content, '追问')
    const parsedOptions = parseFollowUpOptions(options)
    const meeting = meetingForTask(taskId)
    if (meeting) {
      if (meeting.containerTaskId !== taskId) return { ok: false, error: '请通过会议主 Issue 插话' }
      // 会议自己的 Issue 结束后：只留成评论，并说清楚没有派发
      if (meeting.status === 'concluded') {
        ctx.issueStore.addComment(meeting.issueId, text, undefined, { meetingId: meeting.id })
        return { ok: true, warning: '已留成评论，没有派发；想继续请重新打开会议' }
      }
      return ctx.meetingController.interject(meeting.id, text)
    }
    return ctx.runner.followUp(taskId, text, { ...parsedOptions, origin: 'user' })
  })
  // 待发送追问四通道：入队（完成后自动发）/ 编辑 / 移除 / 立即发送（安全中断续聊）。
  // 会议任务一律拒绝走队列——会议插话有自己的控制器协议。
  ipcMain.handle('tasks:followup-queue-add', async (_e, id: unknown, input: unknown) => {
    const taskId = parseId(id)
    if (meetingForTask(taskId)) return { ok: false, error: '会议请直接使用会议插话功能' }
    const parsed = parsePendingFollowUpAdd(input)
    const result = await ctx.runner.enqueuePendingFollowUp(taskId, parsed.content, parsed.relay === undefined ? undefined : { relay: parsed.relay })
    projectTasks()
    return result
  })
  ipcMain.handle('tasks:followup-queue-update', (_e, id: unknown, itemId: unknown, content: unknown) => {
    const taskId = parseId(id)
    if (meetingForTask(taskId)) return { ok: false, error: '会议请直接使用会议插话功能' }
    const parsed = parsePendingFollowUpUpdate(itemId, content)
    const result = ctx.runner.updatePendingFollowUp(taskId, parsed.itemId, parsed.content)
    projectTasks()
    return result
  })
  ipcMain.handle('tasks:followup-queue-remove', (_e, id: unknown, itemId: unknown) => {
    const taskId = parseId(id)
    if (meetingForTask(taskId)) return { ok: false, error: '会议请直接使用会议插话功能' }
    const parsed = parsePendingFollowUpRemove(itemId)
    const result = ctx.runner.removePendingFollowUp(taskId, parsed.itemId)
    projectTasks()
    return result
  })
  ipcMain.handle('tasks:followup-send-now', async (_e, id: unknown, input: unknown) => {
    const taskId = parseId(id)
    if (meetingForTask(taskId)) return { ok: false, error: '会议请直接使用会议插话功能' }
    const parsed = parseSendFollowUpNow(input)
    const result = await ctx.runner.sendFollowUpNow(taskId, parsed)
    projectTasks()
    return result
  })
  ipcMain.handle('tasks:permission-respond', (_e, requestId: unknown, optionId: unknown, decision: unknown, requestToken: unknown) => ctx.runner.resolvePermission(parseId(requestId, 'requestId'), parseContent(optionId, 'optionId'), parsePermissionDecision(decision), requestToken === undefined ? undefined : parseId(requestToken, 'requestToken')))
  ipcMain.handle('tasks:permission-pending', (_e, taskId: unknown) => ctx.runner.pendingPermissions(parseId(taskId)))
  ipcMain.handle('tasks:delete', async (_e, id: unknown) => {
    const taskId = parseId(id)
    const meeting = meetingForTask(taskId)
    if (meeting) {
      if (meeting.containerTaskId !== taskId) return { ok: false, error: '会议内部任务不可独立删除，请操作会议主 Issue' }
      const result = await deleteMeetingWithFamilies(ctx, meeting.id)
      projectTasks()
      return result
    }
    const task = ctx.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.status === 'running') return { ok: false, error: '请先取消运行中的任务' }
    const descendants = collectTaskCascade(ctx.store.list(), [taskId]).filter((item) => item.id !== taskId)
    if (descendants.some((item) => item.status === 'running')) return { ok: false, error: '请先取消运行中的子任务' }
    const observed = [task, ...descendants]
    const observedIds = new Set(observed.map((item) => item.id))
    // 家族要在删除前解析，父子链断开后就解析不出了
    const families = resolveTaskFamilies(ctx, observed)
    // 普通 Issue 的原任务删光时，它开过的会（记录、文档、临时目录、成员会话）一起删。
    // 任务本身删不掉时（正在做 git 操作）不能先把会删了
    if (observed.some((item) => item.gitOperation !== undefined)) return { ok: false, error: '任务状态已变化，请重试' }
    for (const stranded of ctx.meetingController?.strandedByDeleting?.(observed.map((item) => item.id)) ?? []) {
      const removed = await deleteMeetingWithFamilies(ctx, stranded.id)
      if (!removed.ok) return removed
    }
    // 先按捕获身份校验并提交删除，再清理内存会话：校验失败不留任何副作用，
    // 也不可能让清理先于删除去伤及替换执行（新运行仍持有该任务身份）。
    const deleted = ctx.store.transaction((tx) => {
      // 观察之后又冒出新的后代：整笔放弃，不留失去父任务的孤儿
      if (collectTaskCascade(tx.list(), [taskId]).some((item) => !observedIds.has(item.id))) return null
      for (const item of observed) {
        const current = tx.get(item.id)
        if (!current || current.status === 'running' || current.gitOperation !== undefined) return null
        if (current.status !== item.status || current.runId !== item.runId) return null
        if (!sameExecutionOwner(current.executionOwner, item.executionOwner)) return null
      }
      for (const item of observed) tx.delete(item.id, taskIdentity(item))
      return observed.map((item) => item.id)
    })
    if (!deleted) return { ok: false, error: '任务状态已变化，请重试' }
    cleanupTaskRecords(ctx, deleted)
    for (const childId of deleted) await Promise.resolve(ctx.runner.forget?.(childId))
    cleanupReportCopies(ctx, deleted, await resolveReportRoots(observed))
    // 工作树在后台回收，不让界面等它
    void reclaimDeletedWorktrees(ctx, observed)
    projectTasks()
    pruneDeletedFamilies(ctx, families)
    for (const childId of deleted) send('task:deleted', childId)
    return { ok: true }
  })
  ipcMain.handle('tasks:retry', async (_e, id: unknown) => {
    const taskId = parseId(id)
    const meeting = meetingForTask(taskId)
    if (meeting) {
      if (meeting.containerTaskId !== taskId) return { ok: false, error: '会议内部任务不可独立重跑' }
      return meeting.status === 'waiting_user' ? ctx.meetingController.resume(meeting.id) : ctx.meetingController.start(meeting.id)
    }
    const requeued = await requeueForFreshRun(ctx, taskId, 'start')
    if (!requeued.ok) return requeued
    ctx.runner.enqueue(requeued.task)
    projectTasks()
    return { ok: true }
  })
  ipcMain.handle('tasks:rewind', (_e, id: unknown, toSeq: unknown) => {
    const taskId = parseId(id)
    const task = ctx.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.status === 'running' || task.status === 'queued') return { ok: false, error: '任务运行中，不能回退' }
    const captured = taskIdentity(task)
    // 截断与结果回写都按捕获身份条件提交：期间被替换成新运行就不再回退
    if (!ctx.store.truncateEvents(taskId, parseNonNegativeInteger(toSeq, 'toSeq'), captured)) return { ok: false, error: '回退失败' }
    const events = ctx.store.readEvents(taskId, 0, Number.MAX_SAFE_INTEGER)
    const finalEvent = [...events].reverse().find((event) => event.kind === 'final' && event.text)
    if (!ctx.store.updateIf(taskId, captured, { result: finalEvent?.text, usage: aggregateUsage(events, task.backend) })) return { ok: false, error: '回退失败' }
    ctx.runner.pushTask(taskId)
    BrowserWindow.getAllWindows().forEach((window) => window.webContents.send('task:events-invalidated', { taskId }))
    return { ok: true }
  })
  ipcMain.handle('tasks:rename', (_e, id: unknown, title: unknown) => {
    const taskId = parseId(id)
    const current = ctx.store.get(taskId)
    if (!current) return null
    const task = ctx.store.updateIf(taskId, taskIdentity(current), { title: parseContent(title, '标题').slice(0, 120) })
    if (task) ctx.runner.pushTask(taskId)
    return task ?? null
  })
  // 渲染契约：tasks:fileDiff(taskId, file) —— 编辑详情「看某个文件改了什么」的 git 权威数据通道
  //   入参：taskId（任务 id）、file（仓库相对路径；正/反斜杠均可，拒绝绝对路径与 .. 逃逸）
  //   出参：{ ok, file, additions, deletions, diff, binary, truncated, note? }
  //     · workdir 定位：优先 task.worktree.path（WorktreeInfo 是元数据对象，真实目录在 .path），
  //       否则 task.workdir —— 委派子任务两者本就是同一隔离工作树
  //     · diff：`git diff --unified=3 -- <file>`（索引→工作区）在前，
  //       `git diff --cached --unified=3 -- <file>`（HEAD→索引）在后，两段按序拼接；
  //       未跟踪新文件用 `git diff --no-index -- /dev/null <file>` 生成「新增整文件」diff；
  //       文本保留 git 原样的结尾换行
  //     · additions/deletions：两段 numstat 之和（截断只影响文本，不影响计数；二进制不可数 → 0）
  //     · binary=true（git 判为二进制）时 diff 为空串，渲染层只显示「二进制文件」占位
  //     · 文件存在但无未提交改动 → note:'clean'，渲染层回退事件里的 +/- 参数快照
  //     · diff 超 256KB → 按行截断并置 truncated:true
  //   失败一律不 reject：{ ok:false, code:'bad-request'|'no-task'|'no-workdir'|'not-a-repo'|'file-missing'|'git-failed', error }
  ipcMain.handle('tasks:fileDiff', async (_e, id: unknown, file: unknown) => {
    const taskId = typeof id === 'string' ? id.trim() : ''
    if (!taskId) return fileDiffFailure('', 'bad-request', 'taskId 不能为空')
    const task: Task | undefined = ctx.store.get(taskId)
    if (!task) return fileDiffFailure('', 'no-task', '任务不存在')
    // Task.worktree 是 durable 元数据（ownerTaskId/repoDir/path/branch/...），不是路径字符串
    const workdir = task.worktree?.path?.trim() || task.workdir
    if (!workdir) return fileDiffFailure('', 'no-workdir', '任务没有绑定工作目录')
    let relative: string
    try {
      relative = parseRepoRelativePath(file)
    } catch (error) {
      return fileDiffFailure(String(file ?? ''), 'bad-request', error instanceof Error ? error.message : String(error))
    }
    return fileDiff(workdir, relative)
  })
  ipcMain.handle('tasks:merge-to-base', async (_e, id: unknown) => {
    const taskId = parseId(id)
    const result = await ctx.runner.mergeTaskToBase(taskId)
    projectTasks()
    return result
  })
  ipcMain.handle('tasks:move', (_e, id: unknown, status: unknown) => {
    const taskId = parseId(id)
    const parsedStatus = parseTaskStatus(status)
    if (meetingForTask(taskId)) return { ok: false, error: '会议状态由会议控制器管理，请使用会议开始、停止操作' }
    const task = ctx.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    const transition = validateMove(task.status, parsedStatus)
    if (!transition.ok) return transition
    if (task.status === parsedStatus) return { ok: true }
    if (task.status === 'running') return { ok: false, error: '请先取消运行中的任务' }
    const captured = taskIdentity(task)
    if (parsedStatus === 'running') {
      if (task.status !== 'queued') return { ok: false, error: '只有排队中的任务可以启动' }
      const started = prepareManualTaskStart(ctx.store, taskId)
      if (!started) return { ok: false, error: '任务不在排队中' }
      ctx.runner.enqueue(started)
    } else if (parsedStatus === 'queued') {
      // 与「重新运行」同一套清理，只是停放等用户启动。其余分支保持同步返回
      return requeueForFreshRun(ctx, taskId, 'park').then((requeued) => {
        if (!requeued.ok) return requeued
        syncTask(taskId)
        projectTasks()
        return { ok: true }
      })
    } else {
      if (!ctx.store.updateIf(taskId, captured, { status: parsedStatus, parked: undefined, endedAt: Date.now() })) return { ok: false, error: '任务状态已变化，请重试' }
      if (task.investigation === true) ctx.runner.sealInvestigationTask?.(taskId, { settleCancelled: parsedStatus === 'cancelled' || parsedStatus === 'failed' })
      syncTask(taskId)
    }
    projectTasks()
    return { ok: true }
  })
}
