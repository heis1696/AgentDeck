import { BrowserWindow, ipcMain } from 'electron'
import { buildTaskLookup, resolveFamilyId } from '../../shared/family'
import { validateMove } from '../../shared/taskflow'
import { aggregateUsage } from '../usage'
import { pruneOrphanFamilyNotes } from '../family-notes'
import { deleteReportCopies, fileDiff, fileDiffFailure, removeWorktree, resolveRepositoryRoot, worktreePathKey } from '../git'
import { deleteFallbackReportCopies } from '../execution/feedback-store'
import { parseUserQuestionSubmit, parseCancelReason, parseCompactInstructions, parseCompleteBackgroundWaitOptions, parseContent, parseFollowUpOptions, parseId, parseNonNegativeInteger, parsePendingFollowUpAdd, parsePendingFollowUpRemove, parsePendingFollowUpUpdate, parsePermissionDecision, parseRepoRelativePath, parseSendFollowUpNow, parseTaskCreate, parseTaskStatus } from '../ipc-validation'
import type { IpcContext } from './context'
import type { Task } from '../../shared/types'
import { sameExecutionOwner } from '../store'
import { prepareManualTaskStart, taskIdentity } from '../handoff'
import { assertOrdinaryTaskAgent } from '../ordinary-task-agent'

/** 删单回收清单：同一棵树的别名写法（大小写/盘符差异）只回收一次——去重键按路径键
 *  折叠（与 git.ts 的锁/池键同一套语义），折叠命中时保留首个原始写法与它自己的 owner，
 *  真实文件调用拿原始路径（回收失败上报的路径要能对上登记写法）。字面量 Map 键会让
 *  领队/子单各按一种写法登记同一棵树时发起两次并发回收，同树双删互踩。
 *  protectedTasks（可选）：仍在库中的其余任务；若仍有存活阶段/兄弟任务指向同一棵共享集成
 *  worktree，则跳过该目录回收，等最后一个引用者被删时再统一回收。 */
export function collectWorktreeReclaims(
  items: ReadonlyArray<Pick<Task, 'id' | 'workdir' | 'worktree'>>,
  protectedTasks?: ReadonlyArray<Pick<Task, 'id' | 'workdir' | 'worktree'>>
): Array<{ worktreePath: string; ownerTaskId: string }> {
  const deletingIds = new Set(items.map((item) => item.id))
  const protectedKeys = new Set<string>()
  if (protectedTasks) {
    for (const survivor of protectedTasks) {
      if (deletingIds.has(survivor.id)) continue
      const p = survivor.worktree?.path || survivor.workdir
      if (p) protectedKeys.add(worktreePathKey(p))
    }
  }
  const byKey = new Map<string, { worktreePath: string; ownerTaskId: string }>()
  for (const item of items) {
    const worktreePath = item.worktree?.path || item.workdir
    if (!worktreePath) continue
    const key = worktreePathKey(worktreePath)
    if (protectedKeys.has(key)) continue
    if (!byKey.has(key)) byKey.set(key, { worktreePath, ownerTaskId: item.worktree?.ownerTaskId || item.id })
  }
  return [...byKey.values()]
}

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
  const syncTask = (taskId: string) => {
    const task = ctx.store.get(taskId)
    if (!task) return
    ctx.publishIssueUpdate(task)
    send('task:updated', task)
  }
  /** 家族备注物理回收：删除前按快照解析被删任务的 familyId（删后链路断了就解析不出），
   *  删除落定后对剩余 Task/Issue 复核——家族全清空才连带删掉备注库文件。 */
  const pruneFamiliesAfterDelete = (observed: readonly Task[], preById: ReadonlyMap<string, Task>, extraFamilyIds: readonly string[] = []) => {
    if (!ctx.familyNoteStore) return
    const familyIds = new Set<string>()
    for (const familyId of extraFamilyIds) {
      if (typeof familyId === 'string' && familyId.trim()) familyIds.add(familyId.trim())
    }
    for (const item of observed) {
      const familyId = resolveFamilyId(item, preById).trim()
      if (familyId) familyIds.add(familyId)
    }
    if (!familyIds.size) return
    try {
      pruneOrphanFamilyNotes([...familyIds], ctx.store.list(), ctx.issueStore.list(), ctx.familyNoteStore, ctx.onFamilyNotesDeleted)
    } catch (error) {
      console.warn('[Task IPC] 家族备注回收失败（非致命）', error)
    }
  }

  ipcMain.handle('tasks:answer-question', async (_e, taskId: unknown, input: unknown) => {
    const result = await ctx.runner.answerUserQuestion(parseId(taskId), parseUserQuestionSubmit(input))
    projectTasks()
    return result
  })
  ipcMain.handle('tasks:list', () => ctx.store.list())
  ipcMain.handle('tasks:get', (_e, id: unknown) => ctx.store.get(parseId(id)) ?? null)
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
      // 删除前按快照捕获会议家族（会议任务 + 会议 Issue 本身），删后链接断裂就解析不出
      const preById = buildTaskLookup(ctx.store.list())
      const meetingTasks = ctx.store.list().filter((item) => item.meetingId === meeting.id || item.issueId === meeting.issueId)
      const result = await ctx.meetingController.delete(meeting.id)
      if (result.ok) {
        send('meetings:deleted', meeting.id)
        pruneFamiliesAfterDelete(meetingTasks, preById, [meeting.issueId])
      }
      projectTasks()
      return result
    }
    const task = ctx.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.status === 'running') return { ok: false, error: '请先取消运行中的任务' }
    const children = ctx.store.list().filter((item) => item.parentTaskId === taskId)
    if (children.some((item) => item.status === 'running')) return { ok: false, error: '请先取消运行中的子任务' }
    const observed = [task, ...children]
    const preById = buildTaskLookup(ctx.store.list())
    // 普通 Issue 的原任务删光时，它开过的会（记录、文档、临时目录、成员会话）一起删。
    // 任务本身删不掉时（正在做 git 操作）不能先把会删了
    if (observed.some((item) => item.gitOperation !== undefined)) return { ok: false, error: '任务状态已变化，请重试' }
    for (const stranded of ctx.meetingController?.strandedByDeleting?.(observed.map((item) => item.id)) ?? []) {
      const meetingTasks = ctx.store.list().filter((item) => item.meetingId === stranded.id)
      const removed = await ctx.meetingController.delete(stranded.id)
      if (!removed.ok) return removed
      send('meetings:deleted', stranded.id)
      pruneFamiliesAfterDelete(meetingTasks, preById)
    }
    // 删除前先取 workdir（索引里没了任务对象就取不到了）
    const workdirs = collectWorktreeReclaims(observed).map((item) => item.worktreePath)
    // 先按捕获身份校验并提交删除，再清理内存会话：校验失败不留任何副作用，
    // 也不可能让清理先于删除去伤及替换执行（新运行仍持有该任务身份）。
    const deleted = ctx.store.transaction((tx) => {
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
    // 仅回收不再被任何留存任务（如阶段接力/转接的兄弟阶段）引用的 worktree
    const worktrees = collectWorktreeReclaims(observed, ctx.store.list())
    ctx.innerCouncil?.deleteForTasks(deleted)
    ctx.consultService?.deleteForTasks(deleted)
    ctx.borrowService?.deleteForTasks(deleted)
    for (const childId of deleted) await Promise.resolve(ctx.runner.forget?.(childId))
    // 回收该任务（含子任务）的委派 worktree，防累积；失败不阻塞删除，留待启动清扫兜底
    for (const item of worktrees) void removeWorktree(item.worktreePath, item.ownerTaskId, (workdir) => ctx.runner.releaseWorktreeSessions(workdir)).catch(() => {})
    // 报告副本 GC 挂线一（tasks:delete 显式回收）：任务与子单在主仓库根的全文副本一并清掉；
    // 副本经 git-common-dir 归位主仓库根，worktree 目录先删也不影响这一步
    {
      const copyRoots = new Set<string>()
      for (const item of observed) if (item.worktree?.repoDir) copyRoots.add(item.worktree.repoDir)
      for (const wd of workdirs) {
        try {
          const root = await resolveRepositoryRoot(wd)
          if (root) copyRoots.add(root)
        } catch { /* 非仓库目录无副本可清 */ }
      }
      deleteReportCopies([...copyRoots], deleted)
      if (ctx.fallbackReportsDir) deleteFallbackReportCopies(ctx.fallbackReportsDir, deleted)
    }
    projectTasks()
    pruneFamiliesAfterDelete(observed, preById)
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
    const task = ctx.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.status === 'running') return { ok: false, error: '任务正在运行，如长时间无输出可先「停止」再重新运行' }
    if (task.status === 'queued') return { ok: false, error: '任务已在队列中等待并发槽位' }
    // 重跑僵尸根断：持门禁的单（建单未完成，磁盘归属未核实）重跑回队即 queued+hold 僵尸
    //（调度器永不可见）——拒绝原单重跑，给可行动提示；工作树核实后的重派由删单重派承担
    if (task.dispatchHold === true) return { ok: false, error: '本单建单未完成（磁盘归属未核实），不能重新运行；请删除本单后重新委派' }
    const captured = taskIdentity(task)
    // Validate first, clean up second: the conditional requeue proves the
    // observed run still owns the record, so a rejected retry leaves the
    // replacement run and its session untouched.
    const requeued = ctx.store.updateIf(taskId, captured, { status: 'queued', startedAt: undefined, endedAt: undefined, error: undefined, failure: undefined, result: undefined, sessionId: undefined, attempt: undefined, runId: undefined, executionOwner: undefined, relayConclusion: undefined, backgroundWait: undefined, suspended: undefined, contextUsage: undefined })
    if (!requeued) return { ok: false, error: '任务状态已变化，请重试' }
    if (task.investigation === true) ctx.runner.sealInvestigationTask?.(taskId)
    // 只关闭属于这次捕获运行的内存会话，陈旧清理不会碰到替换执行
    await ctx.runner.closeSession(taskId, { runId: task.runId, executionOwner: task.executionOwner })
    ctx.runner.enqueue(requeued)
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
      // 持门禁的单移回排队 = queued+hold 僵尸（门禁不随移动释放）：同样拒绝并给可行动提示
      if (task.dispatchHold === true) return { ok: false, error: '建单未完成的委派子单不能移回排队（磁盘归属未核实）；请删除本单后重新委派' }
      if (!ctx.store.updateIf(taskId, captured, { status: 'queued', parked: true, error: undefined, failure: undefined, result: undefined, startedAt: undefined, endedAt: undefined, backgroundWait: undefined, suspended: undefined, contextUsage: undefined })) return { ok: false, error: '任务状态已变化，请重试' }
      if (task.investigation === true) ctx.runner.sealInvestigationTask?.(taskId)
      syncTask(taskId)
    } else {
      if (!ctx.store.updateIf(taskId, captured, { status: parsedStatus, parked: undefined, endedAt: Date.now() })) return { ok: false, error: '任务状态已变化，请重试' }
      if (task.investigation === true) ctx.runner.sealInvestigationTask?.(taskId, { settleCancelled: parsedStatus === 'cancelled' || parsedStatus === 'failed' })
      syncTask(taskId)
    }
    projectTasks()
    return { ok: true }
  })
}
