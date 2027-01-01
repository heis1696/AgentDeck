import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-issue-store.cjs')
const taskStoreOutfile = path.join(root, 'out', 'smoke-issue-task-store.cjs')
await build({ entryPoints: [path.join(root, 'src/main/issue-store.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
await build({ entryPoints: [path.join(root, 'src/main/store.ts')], outfile: taskStoreOutfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { IssueStore } = await import(pathToFileURL(outfile).href)
const { TaskStore } = await import(pathToFileURL(taskStoreOutfile).href)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-issues-'))
const store = new IssueStore(tmp)
const task = { id: 't_issue', title: 'Issue projection', prompt: 'ship it', workdir: '', backend: 'zcode', agentId: 'ag_zcode', status: 'done', createdAt: 1, startedAt: 2, endedAt: 3, result: 'Report is ready', eventCount: 4, usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0, durationMs: 100, turns: 1 } }
store.sync([task])
const issue = store.list()[0]
const run = store.runs(issue.id)[0]
const comment = store.comments(issue.id)[0]
const ok = (condition, label) => { console.log(`  ${condition ? '✓' : '✗'} ${label}`); if (!condition) process.exitCode = 1 }
ok(issue.identifier === 'YOU-1' && issue.status === 'in_review', 'task becomes an issue')
ok(run?.status === 'completed' && run.transcriptEventCount === 4, 'completed run is projected')
ok(comment?.content === 'Report is ready', 'result creates a report comment')
const reportVersion = store.commentsVersion(issue.id)
ok(reportVersion !== '0' && store.commentsVersion('iss_empty') === '0', 'empty and populated comment versions differ')
store.sync([{ ...task, result: 'Report is final' }])
ok(store.comments(issue.id).length === 1 && store.commentsVersion(issue.id) !== reportVersion, 'same-length report edit invalidates comments')
store.sync([task])
ok(store.commentsVersion(issue.id) === reportVersion, 'same comments keep their version across projection rebuilds')
const added = store.addComment(issue.id, 'A human follow-up')
ok(store.commentsVersion(issue.id) !== reportVersion, 'new comment invalidates the projection version')
ok(!!added && store.comments(issue.id).length === 2, 'comments create activity')
await import('node:fs/promises').then(({ access }) => access(path.join(tmp, 'issues', 'index.json')))
ok(true, 'projection is persisted')
const retryTask = { ...task, id: 't_retry', title: 'Retry history', runId: 'run_retry_a', startedAt: 4, endedAt: 5, result: 'first' }
store.sync([retryTask])
store.sync([{ ...retryTask, runId: 'run_retry_b', startedAt: 6, endedAt: 7, result: 'second' }])
ok(store.runs(store.list().find((item) => item.taskId === 't_retry').id).length === 2, 'retry creates a separate Run history entry')
const followUp = { ...task, id: 't_followup', issueId: issue.id, createdAt: 10, startedAt: 11, endedAt: 12, runId: 'run_followup', status: 'running', result: undefined }
store.sync([task, followUp])
ok(store.get(issue.id).status === 'in_progress' && store.runs(issue.id).length === 2, 'newer run owns issue status while prior run stays in history')
ok(store.get(issue.id).taskId === 't_followup', 'issue opens the latest execution record')
store.sync([{ ...task, issueId: issue.id }, { ...followUp, status: 'failed', error: '429 rate limit', endedAt: 13 }])
ok(store.comments(issue.id).some((item) => item.runId === 'run_followup' && item.content.includes('Agent execution error')), 'failed run creates a report with run association')
store.updateMetadata(issue.id, { priority: 'high', labels: ['review', 'review', 'code'] })
ok(store.get(issue.id).priority === 'high' && store.get(issue.id).labels.join(',') === 'review,code', 'issue metadata persists and normalizes')
// 人工工作流走 ISSUE_TRANSITIONS 矩阵：合法链落盘、非法拒绝且状态不变
store.updateWorkflow(issue.id, 'todo')        // blocked → todo（解除受阻）
store.updateWorkflow(issue.id, 'in_progress') // todo → in_progress
store.updateWorkflow(issue.id, 'in_review')   // in_progress → in_review
store.updateWorkflow(issue.id, 'done')        // in_review → done
store.sync([task])                            // 投影同步：task done → in_review 派生态，人工 override 必须胜出
ok(store.get(issue.id).status === 'done' && store.get(issue.id).statusOverride === 'done', 'human workflow status survives projection sync')
let illegalThrew = false
try { store.updateWorkflow(issue.id, 'todo') } catch (cause) { illegalThrew = cause instanceof Error && /重开/.test(cause.message) }
ok(illegalThrew && store.get(issue.id).status === 'done', '非法流转被拒（done 只能重开为 in_review），状态与 override 不变')
store.updateWorkflow(issue.id, 'in_review')   // done → in_review（重开合法）
store.updateWorkflow(issue.id, 'done')
ok(store.get(issue.id).status === 'done', '终态重开环路合法')
// 矩阵单元：旁路与重开语义钉死（加流转只许改 ISSUE_TRANSITIONS，不许散落实现）
const taskflowOutfile = path.join(root, 'out', 'smoke-issue-taskflow.cjs')
await build({ entryPoints: [path.join(root, 'src/shared/taskflow.ts')], outfile: taskflowOutfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { canTransitionIssue, validateIssueMove } = await import(pathToFileURL(taskflowOutfile).href)
ok(canTransitionIssue('in_review', 'done') && canTransitionIssue('done', 'in_review') && canTransitionIssue('cancelled', 'todo') && canTransitionIssue('blocked', 'in_progress') && canTransitionIssue('todo', 'blocked'), '合法流转：审查→完成 / 终态重开 / 受阻解除 / 开工前受阻')
ok(!canTransitionIssue('done', 'todo') && !canTransitionIssue('backlog', 'in_progress') && !canTransitionIssue('todo', 'done'), '非法流转：跳站直达一律拒绝')
ok(validateIssueMove('in_progress', 'done').ok === false && /审查中/.test(validateIssueMove('in_progress', 'done').error), '拒绝原因是人类可读中文')
ok(canTransitionIssue('todo', 'todo') && canTransitionIssue('done', 'done'), '自流转恒合法（幂等）')
// 机器收口通道：审核裁决/finalize 直达终态，不受人工矩阵约束（等价旧 updateWorkflow 行为）
store.updateWorkflow(issue.id, 'in_review')                 // done → in_review（重开）
store.updateWorkflow(issue.id, 'blocked')                   // in_review → blocked（合法）
const settled = store.settleWorkflow(issue.id, 'done')      // 人工矩阵 blocked→done 非法，机器收口必须放行
ok(settled?.status === 'done' && settled.statusOverride === 'done', '机器收口通道（settleWorkflow）绕过人工矩阵直达终态')
try { store.updateWorkflow(issue.id, 'todo'); ok(false, '人工通道同路径必须仍被拒') } catch { ok(store.get(issue.id).status === 'done', '人工通道同路径仍被矩阵拒绝') }

// 存量缺 id 数据：加载即补齐并持久化，taskId 关联不丢
const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-issues-legacy-'))
const legacyFile = path.join(legacyDir, 'issues', 'index.json')
fs.mkdirSync(path.join(legacyDir, 'issues'), { recursive: true })
fs.writeFileSync(legacyFile, JSON.stringify({ issues: [
  { identifier: 'YOU-1', title: 'Legacy no id', description: '', status: 'done', priority: 'none', labels: [], position: 1, createdBy: 'user', createdAt: 1, updatedAt: 1, taskId: 't_legacy' },
  { id: '', identifier: 'YOU-2', title: 'Legacy empty id', description: '', status: 'todo', priority: 'none', labels: [], position: 2, createdBy: 'user', createdAt: 2, updatedAt: 2, taskId: 't_legacy2' }
], runs: [], comments: [], notifications: [], nextIdentifier: 3 }))
const legacyStore = new IssueStore(legacyDir)
const backfilled = legacyStore.list()
const noIdIssue = backfilled.find((item) => item.taskId === 't_legacy')
const emptyIdIssue = backfilled.find((item) => item.taskId === 't_legacy2')
ok(backfilled.length === 2 && backfilled.every((item) => /^iss_.+$/.test(item.id)), 'missing/empty ids are backfilled on load')
ok(noIdIssue.id === 'iss_t_legacy' && emptyIdIssue.id === 'iss_t_legacy2', 'backfill follows the iss_<taskId> projection convention')
const onDisk = JSON.parse(fs.readFileSync(legacyFile, 'utf8'))
ok(onDisk.issues.length === 2 && onDisk.issues.every((item) => item.id === backfilled.find((issue) => issue.taskId === item.taskId).id), 'backfilled ids are persisted to disk')
const reloaded = new IssueStore(legacyDir)
ok(reloaded.get(noIdIssue.id)?.title === 'Legacy no id' && reloaded.get(emptyIdIssue.id)?.title === 'Legacy empty id', 'backfilled ids stay stable across reloads')
const legacyTask = { id: 't_legacy', title: 'Legacy no id', prompt: 'ship it', workdir: '', backend: 'zcode', agentId: 'ag_zcode', status: 'done', createdAt: 1, startedAt: 2, endedAt: 3, result: 'Report is ready', eventCount: 4, usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, costUsd: 0, durationMs: 100, turns: 1 } }
legacyStore.sync([legacyTask])
ok(legacyStore.list().length === 2 && legacyStore.get(noIdIssue.id).taskId === 't_legacy', 'existing issue is still found by taskId after backfill (no duplicate)')
legacyStore.sync([{ ...legacyTask, id: 't_followup', issueId: noIdIssue.id, createdAt: 10, startedAt: 11, endedAt: 12 }])
ok(legacyStore.list().length === 2 && legacyStore.get(noIdIssue.id).taskId === 't_followup', 'issue is found by backfilled id when task.issueId matches')

/* -------- issues:update 合并落盘：状态与元数据同批提交时两样都要存（专项回归） -------- */
const mergeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-issues-merge-'))
const mergeStore = new IssueStore(mergeDir)
mergeStore.sync([{ ...task, id: 't_merge', title: 'Merge metadata' }])
const mergeIssue = mergeStore.list()[0]
const merged = mergeStore.update(mergeIssue.id, { status: 'in_progress', priority: 'urgent', labels: [' bug ', 'bug', 'ui'], dueDate: 1_700_000_000_000 })
ok(!!merged && merged.status === 'in_progress' && merged.statusOverride === 'in_progress', '同批提交：工作流状态落盘')
ok(merged.priority === 'urgent' && merged.labels.join(',') === 'bug,ui', '同批提交：priority 落盘、labels 归一化去重')
ok(merged.dueDate === 1_700_000_000_000, '同批提交：dueDate 落盘')
const mergeReloaded = new IssueStore(mergeDir).get(mergeIssue.id)
ok(mergeReloaded.status === 'in_progress' && mergeReloaded.statusOverride === 'in_progress', '同批提交的状态跨重启持久（statusOverride 不被投影覆盖）')
ok(mergeReloaded.priority === 'urgent' && mergeReloaded.labels.join(',') === 'bug,ui' && mergeReloaded.dueDate === 1_700_000_000_000, '同批提交的元数据跨重启持久')
const metaOnly = mergeStore.update(mergeIssue.id, { priority: 'low', labels: [] })
ok(metaOnly.status === 'in_progress' && metaOnly.priority === 'low' && metaOnly.labels.length === 0, '仅元数据更新：保留状态并支持清空 labels')
const statusOnly = mergeStore.update(mergeIssue.id, { status: 'in_review' }) // in_progress → in_review（合法流转；矩阵生效后不再是任意直达）
ok(statusOnly.status === 'in_review' && statusOnly.statusOverride === 'in_review' && statusOnly.priority === 'low' && statusOnly.dueDate === 1_700_000_000_000, '仅状态更新：保留 priority/dueDate')
ok(mergeStore.update(mergeIssue.id, { dueDate: 0 }).dueDate === undefined, 'dueDate=0 清除截止日期')
const issueIds = mergeStore.list().map((item) => item.id).join(',')
ok(mergeStore.update('iss_missing', { status: 'done', priority: 'high', labels: ['x'], dueDate: 1 }) === null, '未知 Issue 返回 null')
ok(mergeStore.list().map((item) => item.id).join(',') === issueIds, '未知 Issue 更新不产生副作用')
ok(mergeStore.updateMetadata('iss_missing', { priority: 'high' }) === null && mergeStore.updateWorkflow('iss_missing', 'done') === null, '既有单字段入口对未知 Issue 同样返回 null')

/* -------- issues:update IPC handler：electron 打桩注册，验证同批提交真的走合并路径 -------- */
const electronStub = {
  name: 'electron-ipc-stub',
  setup(build) {
    build.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub' }))
    build.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({
      contents: [
        'const handlers = new Map()',
        'globalThis.__agentdeckIpcHandlers = handlers',
        'export const ipcMain = {',
        '  handle: (channel, handler) => { handlers.set(channel, handler) },',
        '  removeHandler: (channel) => { handlers.delete(channel) }',
        '}'
      ].join('\n'),
      loader: 'js'
    }))
  }
}
const ipcOutfile = path.join(root, 'out', 'smoke-issue-ipc.cjs')
await build({ entryPoints: [path.join(root, 'src/main/ipc/issues.ts')], outfile: ipcOutfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent', plugins: [electronStub] })
const { registerIssueIpc } = await import(pathToFileURL(ipcOutfile).href)
const broadcasts = []
registerIssueIpc({ issueStore: mergeStore, getWindow: () => ({ webContents: { send: (channel, payload) => broadcasts.push({ channel, payload }) } }) })
const updateHandler = globalThis.__agentdeckIpcHandlers.get('issues:update')
ok(typeof updateHandler === 'function', 'issues:update handler 已注册')
const handlerIssue = updateHandler(null, mergeIssue.id, { status: 'in_review', priority: 'medium', labels: ['api', ' api '], dueDate: 42 })
ok(handlerIssue?.status === 'in_review' && handlerIssue.priority === 'medium' && handlerIssue.labels.join(',') === 'api' && handlerIssue.dueDate === 42, 'handler 同批提交：状态与元数据都落盘')
const handlerPersisted = new IssueStore(mergeDir).get(mergeIssue.id)
ok(handlerPersisted.status === 'in_review' && handlerPersisted.priority === 'medium' && handlerPersisted.labels.join(',') === 'api' && handlerPersisted.dueDate === 42, 'handler 合并结果跨重启持久')
ok(broadcasts.length === 1 && broadcasts[0].channel === 'issues:updated' && broadcasts[0].payload.issueId === mergeIssue.id && broadcasts[0].payload.issue.priority === 'medium', 'handler 广播合并后的 Issue')
ok(updateHandler(null, 'iss_missing', { status: 'done', priority: 'high', labels: ['x'], dueDate: 1 }) === null, 'handler 未知 Issue 返回 null')
ok(broadcasts.length === 1, 'handler 未知 Issue 不广播')

/* -------- issues:create projection fault: real IPC + committed Task + retry -------- */
const createDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-issues-create-'))
const createStore = new TaskStore(createDir)
const createIssueStore = new IssueStore(createDir)
const createBroadcasts = []
let createCount = 0
let projectionFault = true
const createIssueFile = path.join(createDir, 'issues', 'index.json')
const originalRename = fs.renameSync
fs.renameSync = (source, destination, ...args) => {
  if (projectionFault && destination === createIssueFile) throw new Error('injected IPC projection rename failure')
  return originalRename(source, destination, ...args)
}
const createTask = (input) => {
  const key = input.requestId || input.idempotencyKey
  const existing = key && createStore.list().find((item) => item.dedupeKey === key)
  if (existing) return existing
  createCount++
  const created = createStore.create({ title: input.title.trim(), prompt: input.prompt.trim(), workdir: input.workdir || '', backend: input.backend || 'fake', trigger: input.trigger || 'assignment', memoryBudget: input.memoryBudget, ...(key ? { dedupeKey: key } : {}) })
  return createStore.update(created.id, { issueId: `iss_${created.id}` })
}
registerIssueIpc({
  issueStore: createIssueStore,
  getWindow: () => ({ webContents: { send: (channel, payload) => createBroadcasts.push({ channel, payload }) } }),
  createTask,
  publishIssueUpdate: (task) => {
    createIssueStore.syncTaskEventually(task)
    createBroadcasts.push({ channel: 'issues:updated', payload: { taskId: task.id, issueId: task.issueId || `iss_${task.id}`, issue: createIssueStore.issueForTask(task) } })
  },
  runner: { enqueue: () => {} },
  agents: []
})
const createHandler = globalThis.__agentdeckIpcHandlers.get('issues:create')
const pendingIssue = createHandler(null, { memoryBudget: { processGiB: 1.25, treeGiB: 2 }, title: 'IPC projection fault', description: 'already committed', startNow: false, requestId: 'ipc-once' })
fs.renameSync = originalRename
projectionFault = false
ok(pendingIssue?.id === `iss_${createStore.list()[0]?.id}` && pendingIssue?.taskId === createStore.list()[0]?.id, 'issues:create returns a stable derived Issue after projection failure')
ok(createStore.get(pendingIssue.taskId)?.memoryBudget?.processGiB === 1.25, 'issues:create forwards memory budget to the committed task')
ok(createBroadcasts.some((item) => item.channel === 'issues:updated' && item.payload.issue?.id === pendingIssue.id), 'failed projection still broadcasts the derived Issue')
await new Promise((resolve) => setTimeout(resolve, 350))
ok(!!new IssueStore(createDir).get(pendingIssue.id), 'background projection retry restores the durable Issue')
const sameIssue = createHandler(null, { title: 'IPC projection fault', description: 'already committed', startNow: false, requestId: 'ipc-once' })
ok(createCount === 1 && sameIssue.id === pendingIssue.id && new IssueStore(createDir).list().length === 1, 'idempotent issues:create does not create a second Task or Issue')

/* -------- 回归 A：结构/模式回填（familyId / fork / 委派标签 / parentIssueId）不得刷新 updatedAt -------- */
{
  const DAY = 86_400_000
  const now = Date.now()
  const tenDaysAgo = now - 10 * DAY
  const historyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-issues-backfill-a-'))
  const historyFile = path.join(historyDir, 'issues', 'index.json')
  fs.mkdirSync(path.join(historyDir, 'issues'), { recursive: true })
  // 0673b63 之前的合法历史卡：updatedAt 就是任务收尾时间（10 天前），尚无 familyId/fork/父链
  fs.writeFileSync(historyFile, JSON.stringify({
    issues: [{
      id: 'iss_t_backfill', identifier: 'YOU-10', title: 'Historical card', description: 'old prompt',
      status: 'in_review', priority: 'high', labels: [], position: 1, createdBy: 'user',
      createdAt: tenDaysAgo - 1000, updatedAt: tenDaysAgo, taskId: 't_backfill'
    }],
    runs: [], comments: [], nextIdentifier: 11
  }))
  const historyStore = new IssueStore(historyDir)
  const parentTask = {
    id: 't_parent', title: 'Parent card', prompt: 'parent prompt', workdir: '', backend: 'zcode',
    status: 'done', createdAt: tenDaysAgo - 3_600_000, startedAt: tenDaysAgo - 1_800_000, endedAt: tenDaysAgo - 900_000, eventCount: 1
  }
  const historyTask = {
    id: 't_backfill', issueId: 'iss_t_backfill', parentTaskId: 't_parent',
    title: 'Historical card', prompt: 'old prompt', workdir: '', backend: 'zcode', status: 'done',
    createdAt: tenDaysAgo - 1000, startedAt: tenDaysAgo - 500, endedAt: tenDaysAgo, eventCount: 2,
    forkedFromIssueId: 'iss_fork_source', forkedFromTaskId: 't_fork_source', forkMode: 'snapshot'
  }
  historyStore.sync([parentTask, historyTask])
  const projected = historyStore.get('iss_t_backfill')
  ok(projected.familyId === 'iss_t_parent', '回归 A：familyId 结构回填生效（沿 parentTaskId 归入根家族）')
  ok(projected.forkedFromIssueId === 'iss_fork_source' && projected.forkedFromTaskId === 't_fork_source' && projected.forkMode === 'snapshot', '回归 A：fork 结构字段回填生效')
  ok(projected.labels.includes('委派') && projected.createdBy === 'agent', '回归 A：委派标签 / createdBy 结构回填生效')
  ok(projected.parentIssueId === 'iss_t_parent', '回归 A：parentIssueId 父链回填生效')
  ok(projected.updatedAt === tenDaysAgo, '回归 A：结构/模式回填绝不刷新 updatedAt（保持 10 天前原值，不被刷成 Date.now()）')
  const followUpAt = tenDaysAgo + 2 * DAY
  historyStore.sync([parentTask, historyTask, {
    ...historyTask, id: 't_backfill_followup', createdAt: followUpAt, startedAt: followUpAt + 500,
    endedAt: undefined, status: 'running', result: undefined, runId: 'run_backfill_followup'
  }])
  ok(historyStore.get('iss_t_backfill').updatedAt === followUpAt + 500, '回归 A：新增实时任务正常推进 updatedAt 到新任务时间戳')
}

/* -------- 回归 B：被 0673b63 批量刷脏的存量 updatedAt 一次性无损恢复 -------- */
{
  const DAY = 86_400_000
  const HOUR = 3_600_000
  const now = Date.now()
  const pollutedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-issues-backfill-b-'))
  const pollutedFile = path.join(pollutedDir, 'issues', 'index.json')
  fs.mkdirSync(path.join(pollutedDir, 'issues'), { recursive: true })
  fs.mkdirSync(path.join(pollutedDir, 'tasks'), { recursive: true })
  const makeTask = (id, issueId, title, activityAt) => ({
    id, issueId, title, prompt: title, workdir: '', backend: 'fake', status: 'done',
    createdAt: activityAt - 3_600_000, startedAt: activityAt - 1_800_000, endedAt: activityAt, eventCount: 2
  })
  const burstBase = now - 400
  // 4 条 5–15 天前完成的历史卡：updatedAt 全被同一批量投影刷进 50ms 窗口
  const burstSpecs = [
    { id: 'iss_b_1', taskId: 't_b_1', age: 5, statusOverride: 'done', priority: 'high' },
    { id: 'iss_b_2', taskId: 't_b_2', age: 7 },
    { id: 'iss_b_3', taskId: 't_b_3', age: 10 },
    { id: 'iss_b_4', taskId: 't_b_4', age: 15 }
  ]
  const seededIssues = []
  const seededTasks = []
  const expected = new Map()
  burstSpecs.forEach((spec, index) => {
    const title = `历史卡 ${index + 1}`
    const derivedActivityAt = now - spec.age * DAY
    seededIssues.push({
      id: spec.id, identifier: `YOU-${index + 10}`, title, description: title,
      status: spec.statusOverride ?? 'in_review',
      ...(spec.statusOverride ? { statusOverride: spec.statusOverride } : {}),
      priority: spec.priority ?? 'none',
      labels: ['委派'], position: index + 1, createdBy: 'user',
      createdAt: derivedActivityAt - 3_600_000,
      updatedAt: burstBase + index * 12,
      taskId: spec.taskId
    })
    seededTasks.push(makeTask(spec.taskId, spec.id, title, derivedActivityAt))
    expected.set(spec.id, derivedActivityAt)
  })
  // 簇内第 3 条还带一条晚于任务收尾 45 分钟的人工评论：真实活动基线必须取评论时间
  const commentActivityAt = now - 10 * DAY + 45 * 60_000
  expected.set('iss_b_3', commentActivityAt)
  const seededComments = [{
    id: 'com_b_3', issueId: 'iss_b_3', author: { type: 'user', id: 'user' },
    content: '人工补的跟进评论', reactions: [], createdAt: commentActivityAt
  }]
  // 2 小时前独立被人工设过 statusOverride 的旧卡：不在突发簇，人工时间戳必须保留
  const manualUpdatedAt = now - 2 * HOUR
  const manualTitle = '人工改过的旧卡'
  seededIssues.push({
    id: 'iss_b_manual', identifier: 'YOU-30', title: manualTitle, description: manualTitle,
    status: 'done', statusOverride: 'done', priority: 'none', labels: ['委派'],
    position: 30, createdBy: 'user', createdAt: now - 6 * DAY - 3_600_000,
    updatedAt: manualUpdatedAt, taskId: 't_b_manual'
  })
  seededTasks.push(makeTask('t_b_manual', 'iss_b_manual', manualTitle, now - 6 * DAY))
  // 无人工编辑痕迹的孤立疑似刷脏旧卡（不在任何突发簇内）
  const orphanDerivedActivityAt = now - 8 * DAY
  const orphanTitle = '无人工痕迹的疑似刷脏卡'
  seededIssues.push({
    id: 'iss_b_orphan', identifier: 'YOU-31', title: orphanTitle, description: orphanTitle,
    status: 'in_review', priority: 'none', labels: ['委派'],
    position: 31, createdBy: 'user', createdAt: orphanDerivedActivityAt - 3_600_000,
    updatedAt: now - 3 * HOUR, taskId: 't_b_orphan'
  })
  seededTasks.push(makeTask('t_b_orphan', 'iss_b_orphan', orphanTitle, orphanDerivedActivityAt))
  fs.writeFileSync(pollutedFile, JSON.stringify({
    issues: seededIssues, runs: [], comments: seededComments, nextIdentifier: 100
  }))
  fs.writeFileSync(path.join(pollutedDir, 'tasks', 'tasks.json'), JSON.stringify({ schemaVersion: 1, tasks: seededTasks }))

  const recovered = new IssueStore(pollutedDir)
  recovered.sync([])
  for (const spec of burstSpecs) {
    const issue = recovered.get(spec.id)
    const label = spec.statusOverride
      ? '回归 B：突发簇内曾人工设过 statusOverride/priority 的卡也整簇恢复'
      : '回归 B：突发簇历史卡恢复为真实 derivedActivityAt'
    ok(issue?.updatedAt === expected.get(spec.id), `${label} (${spec.id})`)
  }
  ok(recovered.get('iss_b_3')?.updatedAt === commentActivityAt, '回归 B：恢复基线计入晚于任务的评论活动时间')
  ok(recovered.get('iss_b_orphan')?.updatedAt === orphanDerivedActivityAt, '回归 B：无人工编辑痕迹的孤立疑似记录恢复为真实活动时间')
  ok(recovered.get('iss_b_manual')?.updatedAt === manualUpdatedAt, '回归 B：2 小时前独立人工修改的 updatedAt 不被误回退')
  const recoveredDoc = JSON.parse(fs.readFileSync(pollutedFile, 'utf8'))
  ok(typeof recoveredDoc.backfillUpdatedAtRepairedAt === 'number' && recoveredDoc.backfillUpdatedAtRepairedAt > 0, '回归 B：backfillUpdatedAtRepairedAt 落盘持久（一次性关闸）')

  // 关闸后再次人工编辑：新实例重跑全量 sync 不得二次修复、不得回退人工时间戳
  const edited = recovered.updateMetadata('iss_b_2', { priority: 'low' })
  ok(edited?.updatedAt >= now, '回归 B：人工编辑照常刷新 updatedAt')
  const afterEdit = new IssueStore(pollutedDir)
  afterEdit.sync([])
  ok(afterEdit.get('iss_b_2')?.updatedAt === edited.updatedAt, '回归 B：关闸后重跑 sync 不重复触发修复、不回退人工编辑')
  ok(afterEdit.get('iss_b_1')?.updatedAt === expected.get('iss_b_1'), '回归 B：关闸后已恢复的批量簇保持稳定')
}

if (!process.exitCode) console.log('\n✓ ISSUE STORE SMOKE PASSED')
