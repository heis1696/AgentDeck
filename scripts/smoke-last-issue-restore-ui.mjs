#!/usr/bin/env node
/**
 * scripts/smoke-last-issue-restore-ui.mjs — 「恢复上次打开的 Issue」渲染层回归冒烟（jsdom + 真实 App / LastIssueRestoreNotice）
 *
 * 覆盖：
 *   1. 纯逻辑测试：buildLastOpenIssueInput、resolveLastOpenIssueCandidate(s)、lastOpenIssueSignature、workspaceBasename、
 *      降级副本列表 upsert/删除；
 *   2. App 集成行为：
 *      - 场景 A：启动读取并渲染恢复卡，点击「恢复打开」直达详情并收起；
 *      - 场景 B：打开/切换/关闭回退立即持久化（无防抖、同签名去重），关最后一个页签不清空；
 *      - 场景 C：「稍后」/「×」/「Escape」仅本次隐藏不调 clearLastOpen（含模态让路），手开其他 Issue 自动关闭并写新盘；
 *      - 场景 D：上次打开的 Issue 已全部失效 → 不展示并自动调用 clearLastOpen；
 *      - 场景 E：团队会议恢复（meetings 晚于 tasks 到达时不误判 missing，就绪后展示并可恢复打开）；
 *      - 场景 F：旧版 preload 降级 localStorage（列表语义）、权威 null 不读 localStorage、零额外定时器与卸载无泄漏；
 *      - 场景 G：多条记录列表展示、行点击后浮窗保留继续逐条恢复、手开关闭、「全部恢复」成页签（最新一条为激活页）、
 *        部分失效逐条 removeTargetId 清理（不重发、失败不吞候选）、解析合流去重、目录读失败跳过无法判定条目；
 *   3. CSS 守卫：last-issue-restore.css 存在关键类、零硬编码色值且已在 main.tsx 引入。
 *
 * 运行：node scripts/smoke-last-issue-restore-ui.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) {
  globalThis[key] = window[key]
}
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 120, height: 28 }] }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub

const networkCalls = []
const refuseNetwork = (...args) => { networkCalls.push(args); throw new Error('last-issue-restore smoke must stay offline') }
globalThis.fetch = refuseNetwork
window.fetch = refuseNetwork

const outfile = path.join(root, 'out/smoke-last-issue-restore-ui.cjs')
await build({
  stdin: {
    contents: [
      "import { getDraftBridge } from './scripts/fixtures/ui-draft-bridge'",
      "export { getDraftBridge }",
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { interactionLayers } from './src/renderer/src/ui/interaction-layer'",
      "export { App } from './src/renderer/src/App'",
      "export {",
      "  LAST_OPEN_ISSUE_STORAGE_KEY,",
      "  LastIssueRestoreNotice,",
      "  buildLastOpenIssueInput,",
      "  clearLastOpenIssueFallback,",
      "  clearLastOpenIssueRecord,",
      "  lastOpenIssueSignature,",
      "  loadLastOpenIssueRecords,",
      "  readLastOpenIssueFallback,",
      "  removeLastOpenIssueRecord,",
      "  resolveLastOpenIssueCandidate,",
      "  resolveLastOpenIssueCandidates,",
      "  saveLastOpenIssueRecord,",
      "  workspaceBasename,",
      "  writeLastOpenIssueFallback",
      "} from './src/renderer/src/components/LastIssueRestoreNotice'"
    ].join('\n'),
    resolveDir: root,
    loader: 'tsx'
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
  logLevel: 'silent'
})

const {
  getDraftBridge,
  act,
  createElement,
  createRoot,
  ui,
  interactionLayers,
  App,
  LAST_OPEN_ISSUE_STORAGE_KEY,
  LastIssueRestoreNotice,
  buildLastOpenIssueInput,
  clearLastOpenIssueFallback,
  clearLastOpenIssueRecord,
  lastOpenIssueSignature,
  loadLastOpenIssueRecords,
  readLastOpenIssueFallback,
  removeLastOpenIssueRecord,
  resolveLastOpenIssueCandidate,
  resolveLastOpenIssueCandidates,
  saveLastOpenIssueRecord,
  workspaceBasename,
  writeLastOpenIssueFallback
} = await import(pathToFileURL(outfile).href)

const draft = getDraftBridge()
const api = window.agentdeck
const host = document.getElementById('app')
let reactRoot = null

const unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)

const mountApp = async () => {
  ui.reset()
  await act(async () => {
    reactRoot = createRoot(host)
    reactRoot.render(createElement(App))
  })
}

const unmountApp = async () => {
  if (!reactRoot) return
  await act(async () => {
    reactRoot.render(null)
    reactRoot.unmount()
  })
  reactRoot = null
}

const settle = async (rounds = 5) => {
  await act(async () => {
    for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const click = async (node, label) => {
  assert.ok(Boolean(node), `click target exists: ${label}`)
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
}

const restoreEl = () => host.querySelector('.last-issue-restore-notice')
const restoreBtn = (text) => [...(restoreEl()?.querySelectorAll('button') ?? [])].find((btn) => btn.textContent.includes(text))

const makeTask = (overrides = {}) => ({
  id: 't_1',
  title: '任务标题',
  prompt: 'prompt',
  workdir: 'D:\\agentdeck',
  backend: 'zcode',
  status: 'running',
  createdAt: 1000,
  eventCount: 0,
  ...overrides
})

const makeIssue = (overrides = {}) => ({
  id: 'iss_1',
  identifier: 'ISS-184',
  title: 'Issue 标题',
  description: '',
  status: 'in_progress',
  priority: 'none',
  labels: [],
  position: 0,
  createdBy: 'user',
  createdAt: 1000,
  updatedAt: 2000,
  taskId: 't_1',
  ...overrides
})

const makeMeeting = (overrides = {}) => ({
  id: 'meet_1',
  issueId: 'iss_m1',
  topic: '热更新双通道评审会',
  status: 'waiting_user',
  ownsIssue: true,
  containerTaskId: 't_m1',
  workdir: '/home/dev/agentdeck/',
  participants: [],
  minutes: [],
  pendingChairNotes: [],
  round: 1,
  maxDurationMs: 600000,
  noProgress: 0,
  noProgressCap: 3,
  failures: 0,
  maxRounds: 3,
  maxInnerTurns: 10,
  createdAt: 1000,
  updatedAt: 2000,
  turnVersion: 0,
  ...overrides
})

const origMeetingsList = api.meetings.list

try {
  /* ---------------------------------------- 1. 纯逻辑测试 */
  console.log('[1] 纯逻辑测试：快照构造、签名去重、候选解析、阶段接力与路径basename')

  assert.equal(workspaceBasename(undefined), undefined)
  assert.equal(workspaceBasename('   '), undefined)
  assert.equal(workspaceBasename('D:\\agentdeck'), 'agentdeck')
  assert.equal(workspaceBasename('D:\\agentdeck\\'), 'agentdeck')
  assert.equal(workspaceBasename('/Users/alice/my-repo///'), 'my-repo')
  assert.equal(workspaceBasename('/'), '/')

  assert.equal(
    buildLastOpenIssueInput(null, { tasks: [], issues: [], meetings: [], meetingsReady: true }),
    null,
    'activeId 为空返回 null'
  )

  // 未就绪会议占位态绝不可落盘
  assert.equal(
    buildLastOpenIssueInput('meeting:meet_1', { tasks: [], issues: [], meetings: [], meetingsReady: false }),
    null,
    '未就绪会议占位态返回 null，禁止持久化占位标题'
  )

  // 隐藏内部任务返回 null
  for (const hiddenTask of [
    makeTask({ id: 't_mem', meetingTaskRole: 'member' }),
    makeTask({ id: 't_inv', meetingTaskRole: 'investigation' }),
    makeTask({ id: 't_off', officeAgentId: 'agent_1' }),
    makeTask({ id: 't_cou', council: { id: 'c1', topic: 't', members: [] } }),
    makeTask({ id: 't_sup', suppressIssue: true })
  ]) {
    assert.equal(
      buildLastOpenIssueInput(hiddenTask.id, { tasks: [hiddenTask], issues: [], meetings: [], meetingsReady: true }),
      null,
      `隐藏内部任务 ${hiddenTask.id} 返回 null`
    )
  }

  // 普通 Issue 构造
  const t1 = makeTask({ id: 't_1', title: '任务旧标题', issueId: 'iss_1', workdir: ' D:\\agentdeck\\ ' })
  const i1 = makeIssue({ id: 'iss_1', identifier: 'ISS-184', title: '实时 Issue 标题', taskId: 't_1' })
  const builtTask = buildLastOpenIssueInput('t_1', { tasks: [t1], issues: [i1], meetings: [], meetingsReady: true, openedAt: 1700000000000 })
  assert.deepEqual(builtTask, {
    targetId: 't_1',
    kind: 'task',
    taskId: 't_1',
    issueId: 'iss_1',
    issueIdentifier: 'ISS-184',
    title: '实时 Issue 标题',
    workdir: 'D:\\agentdeck\\',
    openedAt: 1700000000000
  })

  // 签名去重（不含 openedAt）
  const builtTaskLater = buildLastOpenIssueInput('t_1', { tasks: [t1], issues: [i1], meetings: [], meetingsReady: true, openedAt: 1700000005000 })
  assert.equal(lastOpenIssueSignature(builtTask), lastOpenIssueSignature(builtTaskLater), '仅 openedAt 变化时签名一致')
  const builtTaskRenamed = buildLastOpenIssueInput('t_1', {
    tasks: [t1],
    issues: [{ ...i1, title: '改名后标题' }],
    meetings: [],
    meetingsReady: true
  })
  assert.notEqual(lastOpenIssueSignature(builtTask), lastOpenIssueSignature(builtTaskRenamed), '标题变化时签名改变')

  // 会议构造
  const m1 = makeMeeting()
  const im1 = makeIssue({ id: 'iss_m1', identifier: 'ISS-200', title: '会议对应 Issue 标题', taskId: 't_m1' })
  const builtMeeting = buildLastOpenIssueInput('meeting:meet_1', { tasks: [], issues: [im1], meetings: [m1], meetingsReady: true })
  assert.deepEqual(builtMeeting, {
    targetId: 'meeting:meet_1',
    kind: 'meeting',
    meetingId: 'meet_1',
    taskId: 't_m1',
    issueId: 'iss_m1',
    issueIdentifier: 'ISS-200',
    title: '会议对应 Issue 标题',
    workdir: '/home/dev/agentdeck/'
  })

  // resolveLastOpenIssueCandidate 门控与解析
  assert.deepEqual(
    resolveLastOpenIssueCandidate(null, { tasks: [], issues: [], meetings: [], tasksReady: true, issuesReady: true, meetingsReady: true }),
    { status: 'missing' }
  )
  const recTask = { targetId: 't_1', kind: 'task', taskId: 't_1', issueId: 'iss_1', title: '旧标题', openedAt: 5000 }
  assert.deepEqual(
    resolveLastOpenIssueCandidate(recTask, { tasks: [t1], issues: [i1], meetings: [], tasksReady: false, issuesReady: true, meetingsReady: true }),
    { status: 'pending' },
    'tasksReady=false 返回 pending'
  )
  assert.deepEqual(
    resolveLastOpenIssueCandidate(recTask, { tasks: [t1], issues: [i1], meetings: [], tasksReady: true, issuesReady: false, meetingsReady: true }),
    { status: 'pending' },
    'issuesReady=false 返回 pending'
  )

  // 阶段接力自动追到新 stage
  const tStage2 = makeTask({ id: 't_2', title: '阶段2', issueId: 'iss_1', status: 'running', suspended: { reason: 'delegating', since: 6000, waitingCount: 2 }, createdAt: 6000 })
  const i1Stage2 = makeIssue({ id: 'iss_1', identifier: 'ISS-184', title: '接力后的标题', taskId: 't_2' })
  const resStage2 = resolveLastOpenIssueCandidate(recTask, {
    tasks: [t1, tStage2],
    issues: [i1Stage2],
    meetings: [],
    tasksReady: true,
    issuesReady: true,
    meetingsReady: true
  })
  assert.equal(resStage2.status, 'ready')
  assert.equal(resStage2.candidate.openTargetId, 't_2', '阶段接力后追到最新执行 taskId')
  assert.equal(resStage2.candidate.statusKey, 'suspended')
  assert.equal(resStage2.candidate.statusLabel, '挂起')
  assert.equal(resStage2.candidate.title, '接力后的标题')
  assert.equal(resStage2.candidate.workspaceName, 'agentdeck')

  // 若 savedTask 已删除但 issue.taskId 指向 latestTask，也能追到 latestTask
  const resFallbackLatest = resolveLastOpenIssueCandidate(recTask, {
    tasks: [tStage2],
    issues: [i1Stage2],
    meetings: [],
    tasksReady: true,
    issuesReady: true,
    meetingsReady: true
  })
  assert.equal(resFallbackLatest.status, 'ready')
  assert.equal(resFallbackLatest.candidate.openTargetId, 't_2')

  // 会议门控与解析
  const recMeeting = { targetId: 'meeting:meet_1', kind: 'meeting', meetingId: 'meet_1', issueId: 'iss_m1', title: '会议快照', openedAt: 5000 }
  assert.deepEqual(
    resolveLastOpenIssueCandidate(recMeeting, { tasks: [], issues: [], meetings: [], tasksReady: true, issuesReady: true, meetingsReady: false }),
    { status: 'pending' },
    'meetingsReady=false 返回 pending'
  )
  const resMeeting = resolveLastOpenIssueCandidate(recMeeting, {
    tasks: [],
    issues: [im1],
    meetings: [m1],
    tasksReady: true,
    issuesReady: true,
    meetingsReady: true
  })
  assert.equal(resMeeting.status, 'ready')
  assert.equal(resMeeting.candidate.openTargetId, 'meeting:meet_1')
  assert.equal(resMeeting.candidate.kind, 'meeting')
  assert.equal(resMeeting.candidate.statusKey, 'queued')
  assert.equal(resMeeting.candidate.statusLabel, '等你决定')
  assert.equal(resMeeting.candidate.workspaceName, 'agentdeck')

  // 存储读写降级单元测试：权威 null 不读 localStorage；降级副本为列表语义（upsert 去重降序 + 删除单条）
  clearLastOpenIssueFallback()
  writeLastOpenIssueFallback({ targetId: 't_old', kind: 'task', taskId: 't_old', title: '旧缓存', openedAt: 1000 })
  assert.equal(
    await loadLastOpenIssueRecords({ getLastOpen: async () => null }),
    null,
    'IPC 权威返回 null 时不读取旧 localStorage，避免跨 userData 污染'
  )
  assert.equal(
    (await loadLastOpenIssueRecords({ getLastOpen: async () => { throw new Error('ipc failed') } }))?.[0]?.targetId,
    't_old',
    'IPC reject 时降级读 localStorage'
  )
  // 降级副本列表 upsert：同 targetId 覆盖、openedAt 降序
  writeLastOpenIssueFallback({ targetId: 't_new', kind: 'task', taskId: 't_new', title: '新缓存', openedAt: 2000 })
  writeLastOpenIssueFallback({ targetId: 't_old', kind: 'task', taskId: 't_old', title: '旧缓存改名', openedAt: 3000 })
  const fallbackList = readLastOpenIssueFallback()
  assert.deepEqual(fallbackList?.map((item) => item.targetId), ['t_old', 't_new'], '降级列表按 targetId 去重、openedAt 降序')
  assert.equal(fallbackList?.[0]?.title, '旧缓存改名', '同 targetId upsert 覆盖最新快照')
  // 降级副本同毫秒 upsert：新快照放合并序列首位，改名不丢
  writeLastOpenIssueFallback({ targetId: 't_old', kind: 'task', taskId: 't_old', title: '同毫秒改名', openedAt: 3000 })
  assert.equal(readLastOpenIssueFallback()?.[0]?.title, '同毫秒改名', '降级副本同毫秒 upsert 新快照获胜')
  assert.equal(readLastOpenIssueFallback()?.length, 2, '同毫秒 upsert 不新增条目')
  // 无 bridge 删除单条走本地列表
  const afterFallbackRemove = await removeLastOpenIssueRecord('t_new')
  assert.deepEqual(afterFallbackRemove?.map((item) => item.targetId), ['t_old'], '无 bridge 删除单条从本地列表摘除')
  assert.deepEqual(await removeLastOpenIssueRecord('t_not_there'), [{ targetId: 't_old', kind: 'task', taskId: 't_old', title: '同毫秒改名', openedAt: 3000 }], '删除不存在目标幂等返回当前列表')
  clearLastOpenIssueFallback()

  // resolveLastOpenIssueCandidates：多候选降序、部分失效回 missingTargets、任一 pending 则整体 pending
  const multiCtx = { tasks: [t1], issues: [i1], meetings: [], tasksReady: true, issuesReady: true, meetingsReady: true }
  const multiRes = resolveLastOpenIssueCandidates(
    [
      { targetId: 't_gone', kind: 'task', taskId: 't_gone', title: '已删除记录', openedAt: 9000 },
      { targetId: 't_1', kind: 'task', taskId: 't_1', issueId: 'iss_1', title: '候选 A', openedAt: 8000 }
    ],
    multiCtx
  )
  assert.equal(multiRes.status, 'ready', '部分失效但仍有有效候选时整体 ready')
  assert.equal(multiRes.candidates.length, 1)
  assert.deepEqual(multiRes.missingTargets, ['t_gone'], '失效目标进 missingTargets 供逐条清理')
  const pendingRes = resolveLastOpenIssueCandidates(
    [{ targetId: 't_1', kind: 'task', taskId: 't_1', issueId: 'iss_1', title: '候选 A', openedAt: 8000 }],
    { ...multiCtx, issuesReady: false }
  )
  assert.equal(pendingRes.status, 'pending', '任一记录 pending 时整体 pending，绝不提前宣判')
  assert.equal(resolveLastOpenIssueCandidates(null, multiCtx).status, 'missing', '空列表返回 missing')

  // 解析到同一导航目标的历史记录合流去重：阶段接力前驱 t_s1 追到后继 t_s2，与 t_s2 自身解析结果重复
  const lineageCtx = {
    tasks: [
      makeTask({ id: 't_s1', title: '接力前驱', status: 'done', issueId: 'iss_s', createdAt: 1000 }),
      makeTask({ id: 't_s2', title: '接力后继', issueId: 'iss_s', continuesFrom: 't_s1', createdAt: 5000 })
    ],
    issues: [makeIssue({ id: 'iss_s', taskId: 't_s2' })],
    meetings: [],
    tasksReady: true,
    issuesReady: true,
    meetingsReady: true
  }
  const mergedRes = resolveLastOpenIssueCandidates(
    [
      { targetId: 't_s2', kind: 'task', taskId: 't_s2', issueId: 'iss_s', title: '接力后继', openedAt: 4000 },
      { targetId: 't_s1', kind: 'task', taskId: 't_s1', issueId: 'iss_s', title: '接力前驱', openedAt: 1000 }
    ],
    lineageCtx
  )
  assert.equal(mergedRes.status, 'ready')
  assert.equal(mergedRes.candidates.length, 1, '前驱与后继合流为同一候选，不出现重复行与虚高计数')
  assert.equal(mergedRes.candidates[0].openTargetId, 't_s2', '合流后指向后继目标')
  assert.equal(mergedRes.candidates[0].openedAt, 4000, '保留 openedAt 最新的那条')
  assert.deepEqual(mergedRes.candidates[0].sourceTargetIds, ['t_s2', 't_s1'], '记下全部来源记录，行点击时一并摘除')

  // 目录读取失败：卡在失败目录上的条目只跳过（不展示、不清理），不拖累其余已就绪条目；全部无法判定时保持 pending 而非 missing
  const meetingRecord = { targetId: 'meeting:mtg_x', kind: 'meeting', meetingId: 'mtg_x', title: '读取失败的会议', openedAt: 9500 }
  const degradedCtx = { ...multiCtx, meetings: [], meetingsError: 'disk busy' }
  const degradedList = resolveLastOpenIssueCandidates(
    [meetingRecord, { targetId: 't_1', kind: 'task', taskId: 't_1', issueId: 'iss_1', title: '候选 A', openedAt: 8000 }],
    degradedCtx
  )
  assert.equal(degradedList.status, 'ready', '会议目录读失败时普通 Issue 候选仍可恢复')
  assert.deepEqual(degradedList.candidates.map((item) => item.openTargetId), ['t_1'])
  assert.deepEqual(degradedList.missingTargets, [], '无法判定的会议记录绝不进清理清单')
  assert.equal(resolveLastOpenIssueCandidates([meetingRecord], degradedCtx).status, 'pending', '仅有无法判定条目时保持 pending，不宣判 missing')
  console.log('PASS 纯逻辑测试')

  /* ---------------------------------------- 2. App 集成场景 A：启动渲染与恢复打开 */
  console.log('[2] 场景 A：启动读取并渲染恢复卡，点击「恢复打开」直达详情')
  draft.reset()
  localStorage.clear()
  const seededA = draft.seedTask({ id: 't_a1', title: '修复托盘还原偏移', workdir: 'D:\\agentdeck', status: 'done' })
  const issueA = draft.store.issues.find((item) => item.taskId === seededA.id)
  let persistedRecord = [{
    targetId: seededA.id,
    kind: 'task',
    taskId: seededA.id,
    issueId: issueA.id,
    issueIdentifier: issueA.identifier,
    title: '旧标题快照',
    workdir: seededA.workdir,
    openedAt: Date.now() - 10_000
  }]
  const ipcCalls = { get: 0, set: [], clear: 0 }
  // 列表语义桥 mock：单条 upsert（按 targetId 去重、openedAt 降序）/ removeTargetId 删除单条 / get 返回列表
  const mockListUpsert = (input) => {
    if (input && typeof input.removeTargetId === 'string') {
      const next = (persistedRecord ?? []).filter((item) => item.targetId !== input.removeTargetId)
      persistedRecord = next.length > 0 ? next : null
      return persistedRecord
    }
    const record = { ...input, openedAt: input.openedAt ?? Date.now() }
    persistedRecord = [record, ...(persistedRecord ?? []).filter((item) => item.targetId !== record.targetId)]
      .sort((a, b) => b.openedAt - a.openedAt)
      .slice(0, 5)
    return persistedRecord
  }
  api.issues.getLastOpen = async () => { ipcCalls.get++; return persistedRecord }
  api.issues.setLastOpen = async (input) => { ipcCalls.set.push(input); return mockListUpsert(input) }
  api.issues.clearLastOpen = async () => { ipcCalls.clear++; persistedRecord = null; return { ok: true } }

  await mountApp()
  await settle()

  const cardA = restoreEl()
  assert.ok(cardA, '启动后展示恢复上次打开弹窗')
  assert.equal(cardA.querySelector('[data-restore-target]')?.getAttribute('data-restore-target'), 't_a1')
  assert.ok(cardA.textContent.includes('修复托盘还原偏移'), '展示实时 Issue 标题')
  assert.ok(cardA.textContent.includes(issueA.identifier), '展示 Issue 编号')
  assert.ok(cardA.textContent.includes('完成'), '展示状态文案')
  assert.ok(cardA.textContent.includes('agentdeck'), '展示工作区目录名')
  assert.ok(cardA.textContent.includes('刚刚'), '60s 内时间展示为刚刚')
  assert.equal(ipcCalls.set.length, 0, '启动初期 activeId 为空时绝不覆盖落盘记录')

  await click(restoreBtn('恢复打开'), '恢复打开')
  await settle()
  assert.equal(ui.getState().view, 'detail', '点击恢复打开跳转到详情视图')
  assert.equal(ui.getState().activeId, 't_a1', '激活目标 Issue')
  assert.ok(!restoreEl(), '点击恢复打开后关闭恢复卡')
  assert.ok(ipcCalls.set.length >= 1, '恢复打开后更新持久记录')
  await unmountApp()
  console.log('PASS 场景 A')

  /* ---------------------------------------- 3. App 集成场景 B：即时持久化、去重与回退 */
  console.log('[3] 场景 B：打开/切换/关闭回退即时落盘、同签名去重、关末页签不清空')
  draft.reset()
  localStorage.clear()
  persistedRecord = null
  ipcCalls.set.length = 0
  ipcCalls.clear = 0
  draft.seedTask({ id: 't_b1', title: '第一个 Issue', workdir: 'D:\\repo1', status: 'running' })
  draft.seedTask({ id: 't_b2', title: '第二个 Issue', workdir: 'D:\\repo2', status: 'queued' })

  await mountApp()
  await settle()
  assert.ok(!restoreEl(), '无历史记录时不显示弹窗')

  await act(async () => ui.openTask('t_b1'))
  await settle(2)
  assert.equal(ipcCalls.set.length, 1, '打开 t_b1 立即无延迟落盘')
  assert.equal(ipcCalls.set[0].targetId, 't_b1')

  // 流式事件更新 task 状态/计数但标题/目录不变 → 同签名去重不重复刷盘
  const tB1Obj = draft.store.tasks.find((t) => t.id === 't_b1')
  tB1Obj.eventCount = 42
  tB1Obj.status = 'done'
  await act(async () => { draft.fireTaskUpdated('t_b1') })
  await settle(2)
  assert.equal(ipcCalls.set.length, 1, '流式更新同签名不重复调用 setLastOpen')

  // 切换到 t_b2
  await act(async () => ui.openTask('t_b2'))
  await settle(2)
  assert.equal(ipcCalls.set.length, 2, '切换到 t_b2 立即落盘')
  assert.equal(ipcCalls.set[1].targetId, 't_b2')

  // 关闭当前页签 t_b2 → 回退激活 t_b1 → 立即记录 t_b1
  await act(async () => ui.closeTab('t_b2'))
  await settle(2)
  assert.equal(ui.getState().activeId, 't_b1')
  assert.equal(ipcCalls.set.length, 3, '关闭当前页签回退到上一页签时立即落盘')
  assert.equal(ipcCalls.set[2].targetId, 't_b1')

  // 关闭最后一个页签 t_b1 → activeId 变 null → 绝不清空历史记录
  await act(async () => ui.closeTab('t_b1'))
  await settle(2)
  assert.equal(ui.getState().activeId, null)
  assert.equal(ipcCalls.clear, 0, '关闭最后一个页签不清空持久记录')
  assert.equal(persistedRecord?.[0]?.targetId, 't_b1', '列表首位仍保留最后打开的 t_b1')
  assert.deepEqual(persistedRecord?.map((item) => item.targetId).sort(), ['t_b1', 't_b2'], 'upsert 语义下两条历史都在列表中')
  await unmountApp()
  console.log('PASS 场景 B')

  /* ---------------------------------------- 4. App 集成场景 C：三种关闭方式 + 手动开新 Issue 抑制 */
  console.log('[4] 场景 C：稍后 / × / Escape 仅本轮关闭，手开新 Issue 自动关闭并写盘')
  draft.reset()
  draft.seedTask({ id: 't_c1', title: '待恢复任务', workdir: 'D:\\c1', status: 'failed' })
  draft.seedTask({ id: 't_c2', title: '用户手动新开任务', workdir: 'D:\\c2', status: 'running' })
  persistedRecord = [{
    targetId: 't_c1',
    kind: 'task',
    taskId: 't_c1',
    title: '待恢复任务',
    openedAt: Date.now() - 120_000
  }]
  ipcCalls.clear = 0
  ipcCalls.set.length = 0

  // C1: 点「稍后」
  await mountApp()
  await settle()
  assert.ok(restoreEl())
  await click(restoreBtn('稍后'), '稍后')
  assert.ok(!restoreEl(), '点击稍后关闭弹窗')
  assert.equal(ipcCalls.clear, 0, '点击稍后不清空磁盘记录')
  await unmountApp()

  // C2: 点「×」
  await mountApp()
  await settle()
  assert.ok(restoreEl())
  await click(restoreEl().querySelector('.lir-close'), '关闭按钮')
  assert.ok(!restoreEl(), '点击关闭按钮关闭弹窗')
  assert.equal(ipcCalls.clear, 0, '点击关闭按钮不清空磁盘记录')
  await unmountApp()

  // C3: 按 Escape（先测模态打开时不误关，再测正常 window Escape 关闭）
  await mountApp()
  await settle()
  assert.ok(restoreEl())
  await act(async () => ui.palette.open())
  await settle(2)
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  assert.ok(restoreEl(), '命令面板等模态层打开时，window Escape 不误关恢复弹窗')
  await act(async () => ui.palette.close())
  await settle(2)
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  assert.ok(!restoreEl(), '无模态层时 Escape 关闭恢复弹窗')
  assert.equal(ipcCalls.clear, 0, 'Escape 关闭不清空磁盘记录')
  await unmountApp()

  // C4: 弹窗展示期间手动打开其他 Issue → 自动关闭且立即落盘新 Issue
  await mountApp()
  await settle()
  assert.ok(restoreEl())
  await act(async () => ui.openTask('t_c2'))
  await settle(2)
  assert.ok(!restoreEl(), '手动打开其他 Issue 后恢复弹窗自动关闭')
  assert.equal(ipcCalls.set[ipcCalls.set.length - 1]?.targetId, 't_c2', '手动打开的新 Issue 立即落盘')
  await unmountApp()
  console.log('PASS 场景 C')

  /* ---------------------------------------- 5. App 集成场景 D：已删除 Issue 自动清理 */
  console.log('[5] 场景 D：上次打开的 Issue 已全部失效 → 不展示且调用 clearLastOpen')
  draft.reset()
  draft.seedTask({ id: 't_other', title: '别的任务', status: 'done' })
  persistedRecord = [{
    targetId: 't_deleted',
    kind: 'task',
    taskId: 't_deleted',
    issueId: 'iss_deleted',
    title: '已经被删掉的任务',
    openedAt: Date.now() - 3600_000
  }]
  ipcCalls.clear = 0
  await mountApp()
  await settle()
  assert.ok(!restoreEl(), '目标已删除时不展示恢复弹窗')
  assert.equal(ipcCalls.clear, 1, '自动调用 clearLastOpen 清理陈旧记录')
  assert.equal(persistedRecord, null)
  await unmountApp()
  console.log('PASS 场景 D')

  /* ---------------------------------------- 6. App 集成场景 E：团队会议恢复（meetings 延迟就绪） */
  console.log('[6] 场景 E：团队会议恢复（meetings 晚于 tasks 到达时不误判 missing）')
  draft.reset()
  let resolveMeetingsList
  const delayedMeeting = makeMeeting({ id: 'meet_e1', issueId: 'iss_me1', topic: '延迟加载的团队会议', status: 'waiting_user', workdir: 'D:\\meet-ws' })
  const delayedMeetingIssue = makeIssue({ id: 'iss_me1', identifier: 'ISS-301', title: '延迟加载的团队会议', taskId: 't_me1' })
  draft.store.issues.push(delayedMeetingIssue)
  api.meetings.list = () => new Promise((resolve) => { resolveMeetingsList = resolve })
  persistedRecord = [{
    targetId: 'meeting:meet_e1',
    kind: 'meeting',
    meetingId: 'meet_e1',
    issueId: 'iss_me1',
    title: '延迟加载的团队会议',
    openedAt: Date.now() - 180_000
  }]
  ipcCalls.clear = 0

  await mountApp()
  await settle()
  assert.ok(!restoreEl(), 'meetings 未就绪时不提前渲染')
  assert.equal(ipcCalls.clear, 0, 'meetings 未就绪时绝不误判 missing 清空记录')

  await act(async () => { resolveMeetingsList([delayedMeeting]) })
  await settle()
  const cardE = restoreEl()
  assert.ok(cardE, 'meetings 就绪后展示会议恢复卡')
  assert.equal(cardE.querySelector('[data-restore-target]')?.getAttribute('data-restore-target'), 'meeting:meet_e1')
  assert.ok(cardE.textContent.includes('会议'), '展示会议胶囊')
  assert.ok(cardE.textContent.includes('等你决定'), '展示会议状态')
  assert.ok(cardE.textContent.includes('meet-ws'), '展示会议工作区目录名')

  await click(restoreBtn('恢复打开'), '恢复打开会议')
  await settle()
  assert.equal(ui.getState().view, 'detail')
  assert.equal(ui.getState().activeId, 'meeting:meet_e1')
  assert.ok(!restoreEl())
  await unmountApp()
  api.meetings.list = origMeetingsList
  console.log('PASS 场景 E')

  /* ---------------------------------------- 7. App 集成场景 F：旧版 preload 降级、零定时器、卸载守卫 */
  console.log('[7] 场景 F：旧 preload 降级 localStorage、零额外定时器与卸载守卫')
  draft.reset()
  localStorage.clear()
  delete api.issues.getLastOpen
  delete api.issues.setLastOpen
  delete api.issues.clearLastOpen

  draft.seedTask({ id: 't_f1', title: '降级模式任务', workdir: 'D:\\legacy', status: 'queued' })
  draft.seedTask({ id: 't_f2', title: '降级切页任务', workdir: 'D:\\legacy2', status: 'done' })
  writeLastOpenIssueFallback({
    targetId: 't_f1',
    kind: 'task',
    taskId: 't_f1',
    title: '降级模式任务',
    workdir: 'D:\\legacy'
  }, Date.now() - 1000)

  await mountApp()
  await settle()
  assert.ok(restoreEl()?.textContent.includes('降级模式任务'), '旧 preload 降级从 localStorage 读取并展示')

  // 打开新任务，应写入 localStorage（列表 upsert：t_f2 最新在前，t_f1 保留）
  await act(async () => ui.openTask('t_f2'))
  await settle(2)
  assert.equal(readLastOpenIssueFallback()?.[0]?.targetId, 't_f2', '旧 preload 打开新 Issue 时降级写入 localStorage 列表首位')
  assert.deepEqual(readLastOpenIssueFallback()?.map((item) => item.targetId).sort(), ['t_f1', 't_f2'], '降级列表保留历史记录')
  await unmountApp()

  // 滞后 getLastOpen 在 unmount 后返回不应报错；且对比定时器个数不增加
  const origWinInterval = window.setInterval
  const origGlobalInterval = globalThis.setInterval
  const origWinTimeout = window.setTimeout
  const origGlobalTimeout = globalThis.setTimeout
  let componentTimerCalls = 0
  const countTimer = (orig) => (...args) => { componentTimerCalls++; return orig(...args) }
  window.setInterval = countTimer(origWinInterval)
  globalThis.setInterval = countTimer(origGlobalInterval)
  window.setTimeout = countTimer(origWinTimeout)
  globalThis.setTimeout = countTimer(origGlobalTimeout)
  try {
    await act(async () => {
      reactRoot = createRoot(host)
      reactRoot.render(createElement(LastIssueRestoreNotice, {
        candidates: [{
          openTargetId: 't_f1',
          kind: 'task',
          title: '零定时器检查',
          statusKey: 'done',
          statusLabel: '完成',
          openedAt: Date.now()
        }],
        onRestore: () => {},
        onRestoreAll: () => {},
        onDismiss: () => {}
      }))
    })
    await unmountApp()
    assert.equal(componentTimerCalls, 0, 'LastIssueRestoreNotice 组件自身严禁注册任何定时器')
  } finally {
    window.setInterval = origWinInterval
    globalThis.setInterval = origGlobalInterval
    window.setTimeout = origWinTimeout
    globalThis.setTimeout = origGlobalTimeout
  }

  // 对比 App 挂载在有无 getLastOpen 时 setInterval 次数一致
  let intervalsWithoutBridge = 0
  let intervalsWithBridge = 0
  window.setInterval = (...args) => { intervalsWithoutBridge++; return origWinInterval(...args) }
  globalThis.setInterval = (...args) => { intervalsWithoutBridge++; return origGlobalInterval(...args) }
  try {
    await mountApp()
    await unmountApp()
  } finally {
    window.setInterval = origWinInterval
    globalThis.setInterval = origGlobalInterval
  }

  let resolveSlowGetLastOpen
  api.issues.getLastOpen = () => new Promise((resolve) => { resolveSlowGetLastOpen = resolve })
  window.setInterval = (...args) => { intervalsWithBridge++; return origWinInterval(...args) }
  globalThis.setInterval = (...args) => { intervalsWithBridge++; return origGlobalInterval(...args) }
  try {
    await mountApp()
    await unmountApp()
    assert.equal(intervalsWithBridge, intervalsWithoutBridge, '接入 last-open 持久化不新增任何 setInterval')
  } finally {
    window.setInterval = origWinInterval
    globalThis.setInterval = origGlobalInterval
  }

  // unmount 后滞后 promise resolve 不抛错（旧主进程单条对象形态也兼容归一）
  await act(async () => {
    resolveSlowGetLastOpen({ targetId: 't_f1', kind: 'task', taskId: 't_f1', title: '迟到响应', openedAt: Date.now() })
  })
  await settle()
  assert.ok(!restoreEl(), '卸载后滞后 getLastOpen 不渲染节点')
  console.log('PASS 场景 F')

  /* ---------------------------------------- 7a. App 集成场景 G：多条记录列表恢复 */
  console.log('[7a] 场景 G：多条列表恢复、行点击后浮窗保留、手开关闭、「全部恢复」成页签、部分失效逐条清理')
  draft.reset()
  localStorage.clear()
  // 场景 F 删过/改过 last-open 桥方法，这里重新注入列表语义 mock
  const injectListBridge = () => {
    api.issues.getLastOpen = async () => { ipcCalls.get++; return persistedRecord }
    api.issues.setLastOpen = async (input) => { ipcCalls.set.push(input); return mockListUpsert(input) }
    api.issues.clearLastOpen = async () => { ipcCalls.clear++; persistedRecord = null; return { ok: true } }
  }
  injectListBridge()
  draft.seedTask({ id: 't_g1', title: '较旧 Issue', workdir: 'D:\\g1', status: 'done' })
  draft.seedTask({ id: 't_g2', title: '较新 Issue', workdir: 'D:\\g2', status: 'running' })
  draft.seedTask({ id: 't_g_other', title: '用户手开的其他 Issue', workdir: 'D:\\g3', status: 'running' })
  persistedRecord = [
    { targetId: 't_gone', kind: 'task', taskId: 't_gone', title: '已删除记录', openedAt: Date.now() - 400_000 },
    { targetId: 't_gone2', kind: 'task', taskId: 't_gone2', title: '另一条已删除记录', openedAt: Date.now() - 350_000 },
    { targetId: 't_g1', kind: 'task', taskId: 't_g1', title: '较旧 Issue', workdir: 'D:\\g1', openedAt: Date.now() - 200_000 },
    { targetId: 't_g2', kind: 'task', taskId: 't_g2', title: '较新 Issue', workdir: 'D:\\g2', openedAt: Date.now() - 100_000 }
  ]
  ipcCalls.clear = 0
  ipcCalls.set.length = 0

  await mountApp()
  await settle()
  const cardG = restoreEl()
  assert.ok(cardG, '多条记录时展示列表式恢复弹窗')
  const rowsG = [...cardG.querySelectorAll('.lir-row')]
  assert.equal(rowsG.length, 2, '剔除失效记录后展示 2 条有效候选')
  assert.deepEqual(rowsG.map((row) => row.getAttribute('data-restore-target')), ['t_g2', 't_g1'], '按 openedAt 降序排列')
  assert.ok(cardG.textContent.includes('2 条'), '展示候选条数胶囊')
  // 两条失效记录各删一次、不重复：每次 effect 只摘一条，状态更新后接力下一条
  const removals = ipcCalls.set.filter((input) => input && typeof input.removeTargetId === 'string').map((input) => input.removeTargetId)
  assert.equal(removals.length, 2, '每个失效 ID 只发一次 removeTargetId')
  assert.deepEqual([...removals].sort(), ['t_gone', 't_gone2'])
  assert.equal(persistedRecord?.length, 2, '清理后列表只剩有效记录')
  assert.equal(ipcCalls.clear, 0, '部分失效时不清空整份记录')
  assert.ok(rowsG[0].getAttribute('aria-label')?.includes('较新 Issue'), '行按钮的可访问名称含标题')
  assert.ok(rowsG[0].getAttribute('aria-label') !== rowsG[1].getAttribute('aria-label'), '不同行的可访问名称可区分')

  // 点击行 → 打开该 Issue，浮窗保留给剩余候选（降为单条卡片）；被点的行移除后焦点接到剩余卡片的按钮
  await act(async () => rowsG[1].focus())
  assert.equal(document.activeElement, rowsG[1], '点击前行按钮持有焦点')
  await click(rowsG[1], '点击 t_g1 行')
  await settle()
  assert.equal(ui.getState().view, 'detail')
  assert.equal(ui.getState().activeId, 't_g1', '点击行激活对应目标')
  const cardAfterRow = restoreEl()
  assert.ok(cardAfterRow, '多条模式点击一行后浮窗保留，供继续逐条恢复')
  assert.ok(!cardAfterRow.querySelector('.lir-row'), '剩余一条降为卡片式')
  assert.equal(cardAfterRow.querySelector('[data-restore-target]')?.getAttribute('data-restore-target'), 't_g2', '剩余候选是未被点击的那条')
  assert.ok(document.activeElement !== document.body, '被点的行移除后焦点不掉回 body')
  assert.ok(cardAfterRow.contains(document.activeElement), '焦点接到剩余恢复卡片内')

  // 手动打开其他 Issue → 浮窗关闭
  await act(async () => ui.openTask('t_g_other'))
  await settle()
  assert.ok(!restoreEl(), '手动打开其他 Issue 后恢复浮窗自动关闭')
  await unmountApp()

  // 删除失效记录时主进程失败（返回 null）→ 仍有效的候选不消失，且不对同一 ID 反复重试
  draft.reset()
  persistedRecord = [
    { targetId: 't_gone', kind: 'task', taskId: 't_gone', title: '已删除记录', openedAt: Date.now() - 300_000 },
    { targetId: 't_g2', kind: 'task', taskId: 't_g2', title: '较新 Issue', workdir: 'D:\\g2', openedAt: Date.now() - 100_000 }
  ]
  draft.seedTask({ id: 't_g2', title: '较新 Issue', workdir: 'D:\\g2', status: 'running' })
  ipcCalls.set.length = 0
  api.issues.setLastOpen = async (input) => { ipcCalls.set.push(input); return null }
  await mountApp()
  await settle()
  const failedCard = restoreEl()
  assert.ok(failedCard, '删除失效记录失败时仍有效的候选不消失')
  assert.equal(failedCard.querySelector('[data-restore-target]')?.getAttribute('data-restore-target'), 't_g2', '剩余候选仍是有效记录')
  assert.equal(ipcCalls.set.filter((input) => input && input.removeTargetId === 't_gone').length, 1, '失败后不对同一 ID 反复发删除请求')
  await unmountApp()

  // 全部恢复 → 全部打开成页签：页签按时间顺序（旧→新）排列，最新一条成为激活页，落盘顺序保持不变
  draft.reset()
  injectListBridge()
  draft.seedTask({ id: 't_h1', title: '批量较旧 Issue', workdir: 'D:\\h1', status: 'done' })
  draft.seedTask({ id: 't_h2', title: '批量较新 Issue', workdir: 'D:\\h2', status: 'running' })
  const h1OpenedAt = Date.now() - 200_000
  const h2OpenedAt = Date.now() - 100_000
  persistedRecord = [
    { targetId: 't_h1', kind: 'task', taskId: 't_h1', title: '批量较旧 Issue', workdir: 'D:\\h1', openedAt: h1OpenedAt },
    { targetId: 't_h2', kind: 'task', taskId: 't_h2', title: '批量较新 Issue', workdir: 'D:\\h2', openedAt: h2OpenedAt }
  ]
  await mountApp()
  await settle()
  assert.ok(restoreEl(), '重新挂载仍展示恢复列表')
  await click(restoreBtn('全部恢复'), '全部恢复')
  await settle()
  const tabsG = ui.getState().tabs
  assert.deepEqual(tabsG.slice(-2), ['t_h1', 't_h2'], '全部恢复按时间顺序（旧→新）打开成页签')
  assert.equal(ui.getState().activeId, 't_h2', '最新一条最后打开并成为激活页')
  assert.ok(!restoreEl(), '全部恢复后关闭弹窗')
  assert.equal(persistedRecord?.[0]?.targetId, 't_h2', '恢复后落盘顺序保持：最新一条仍在首位')
  assert.ok(persistedRecord?.[0]?.openedAt > Date.now() - 60_000, '最新一条的落盘时间戳被刷新为本次打开（确实写盘，不是沿用旧记录）')
  assert.equal(persistedRecord?.[1]?.targetId, 't_h1', '较旧一条仍在列表中')
  assert.equal(persistedRecord?.[1]?.openedAt, h1OpenedAt, '未激活的候选时间戳保持不变')
  assert.equal(persistedRecord?.length, 2, '恢复不新增也不丢记录')
  await unmountApp()

  // 子任务行：点击后激活页是它的根页签（≠ openTargetId），浮窗仍须保留——打开来源按标记判定，不按激活页 id
  draft.reset()
  injectListBridge()
  draft.seedTask({ id: 't_root', title: '根任务', workdir: 'D:\\root', status: 'running' })
  draft.seedTask({ id: 't_child', title: '子任务', workdir: 'D:\\root', status: 'running', parentTaskId: 't_root' })
  draft.seedTask({ id: 't_g2x', title: '另一候选', workdir: 'D:\\g2', status: 'running' })
  persistedRecord = [
    { targetId: 't_child', kind: 'task', taskId: 't_child', title: '子任务', workdir: 'D:\\root', openedAt: Date.now() - 100_000 },
    { targetId: 't_g2x', kind: 'task', taskId: 't_g2x', title: '另一候选', workdir: 'D:\\g2', openedAt: Date.now() - 200_000 }
  ]
  await mountApp()
  await settle()
  const childRow = restoreEl()?.querySelector('[data-restore-target="t_child"]')
  assert.ok(childRow, '子任务记录解析为可点行')
  await click(childRow, '点击子任务行')
  await settle()
  assert.equal(ui.getState().activeId, 't_root', '子任务行打开后激活的是根页签')
  assert.ok(restoreEl(), '激活页 ≠ openTargetId 时浮窗仍保留')
  await unmountApp()

  // 接力前驱 t_s1 与后继 t_s2 合流为一个候选：恢复后继后，被取代的前驱记录从磁盘摘除，不占最近 N 条的名额
  draft.reset()
  injectListBridge()
  draft.seedTask({ id: 't_s1', title: '接力前驱', status: 'done', issueId: 'iss_s', createdAt: 1000 })
  draft.seedTask({ id: 't_s2', title: '接力后继', status: 'running', issueId: 'iss_s', continuesFrom: 't_s1', createdAt: 5000 })
  draft.store.issues.push(makeIssue({ id: 'iss_s', taskId: 't_s2' }))
  persistedRecord = [
    { targetId: 't_s2', kind: 'task', taskId: 't_s2', issueId: 'iss_s', title: '接力后继', openedAt: 4000 },
    { targetId: 't_s1', kind: 'task', taskId: 't_s1', issueId: 'iss_s', title: '接力前驱', openedAt: 1000 }
  ]
  ipcCalls.set.length = 0
  await mountApp()
  await settle()
  const mergedCard = restoreEl()
  assert.ok(mergedCard, '合流候选仍展示')
  assert.equal(mergedCard.querySelectorAll('[data-restore-target]').length, 1, '前驱与后继只出现一个候选')
  await click(restoreBtn('恢复打开'), '恢复合流候选')
  await settle()
  assert.equal(ui.getState().activeId, 't_s2', '恢复的是后继目标')
  assert.ok(ipcCalls.set.some((input) => input && input.removeTargetId === 't_s1'), '被取代的前驱记录经 removeTargetId 摘除')
  assert.ok(!ipcCalls.set.some((input) => input && input.removeTargetId === 't_s2'), '后继自身的记录不摘除')
  assert.deepEqual(persistedRecord?.map((item) => item.targetId), ['t_s2'], '恢复后历史只剩后继，不再多出一条')
  await unmountApp()

  // 同名同状态的两行靠打开时间区分可访问名称
  await act(async () => {
    reactRoot = createRoot(host)
    reactRoot.render(createElement(LastIssueRestoreNotice, {
      candidates: [
        { openTargetId: 't_dup_new', kind: 'task', title: '同名 Issue', statusKey: 'running', statusLabel: '进行中', openedAt: Date.now() - 2 * 3600_000 },
        { openTargetId: 't_dup_old', kind: 'task', title: '同名 Issue', statusKey: 'running', statusLabel: '进行中', openedAt: Date.now() - 3 * 3600_000 }
      ],
      onRestore: () => {},
      onRestoreAll: () => {},
      onDismiss: () => {}
    }))
  })
  const dupRows = [...restoreEl().querySelectorAll('.lir-row')]
  assert.equal(dupRows.length, 2, '同名候选仍是两行')
  assert.ok(dupRows.every((row) => (row.getAttribute('aria-label') ?? '').includes('同名 Issue')), '可访问名称包含可见标题')
  assert.notEqual(dupRows[0].getAttribute('aria-label'), dupRows[1].getAttribute('aria-label'), '同名同状态的两行可访问名称靠打开时间区分')
  await unmountApp()
  console.log('PASS 场景 G')

  // 审码判官回归覆盖（P1 #1~#3 + P2 #1~#3 + 启动迟到竞态）
  console.log('[7b] 审码回归：写失败可重试、目录读取失败不误删、普通 Issue 转会议、重开刷新时间、超长 ID 拒写、浮层下弹窗内 Esc 让路与迟到竞态')

  // P2 #2: 超长 ID 拒绝而不截断，超长标题裁剪
  const longTitleInput = buildLastOpenIssueInput('t_long', {
    tasks: [{ id: 't_long', title: '长'.repeat(360), prompt: '', workdir: 'D:\\agentdeck', backend: 'zcode', status: 'done', createdAt: 1000, eventCount: 0 }],
    issues: [],
    meetings: [],
    meetingsReady: true
  })
  assert.ok(longTitleInput && longTitleInput.title.length === 300, '超长标题自动裁剪到 300 字符上限')
  const overlongId = 't_' + 'x'.repeat(205)
  assert.equal(
    buildLastOpenIssueInput(overlongId, {
      tasks: [{ id: overlongId, title: '合法标题', prompt: '', workdir: '', backend: 'zcode', status: 'done', createdAt: 1000, eventCount: 0 }],
      issues: [],
      meetings: [],
      meetingsReady: true
    }),
    null,
    '超长身份 ID 拒绝生成记录，绝不截断成另一目标'
  )

  // P1 #2: issues 目录读取失败（issuesError）且旧阶段已删但新阶段仍在 → 保持 pending，绝不误判 missing 清盘
  const degradedRes = resolveLastOpenIssueCandidate(
    { targetId: 't_old', kind: 'task', taskId: 't_old', issueId: 'iss_relay', title: '接力旧阶段', openedAt: 1000 },
    {
      tasks: [{ id: 't_new', title: '接力新阶段', prompt: '', workdir: '', backend: 'zcode', status: 'running', createdAt: 2000, eventCount: 0, issueId: 'iss_relay', continuesFrom: 't_old' }],
      issues: [],
      meetings: [],
      tasksReady: true,
      issuesReady: false,
      issuesError: 'disk busy',
      meetingsReady: true
    }
  )
  assert.equal(degradedRes.status, 'pending', 'issues 读取失败时找不到旧阶段不得误判 missing')

  // P1 #3: 曾按 task 落盘的 Issue 后转为独占会议 → 直接解析为会议恢复目标，不误判 missing
  const convertedMeetingRes = resolveLastOpenIssueCandidate(
    { targetId: 't_conv', kind: 'task', taskId: 't_conv', issueId: 'iss_conv', title: '转会议 Issue', openedAt: 1000 },
    {
      tasks: [{ id: 't_conv', title: '转会议 Issue', prompt: '', workdir: 'D:\\repo', backend: 'zcode', status: 'done', createdAt: 900, eventCount: 0, issueId: 'iss_conv', meetingId: 'm_conv', meetingTaskRole: 'container' }],
      issues: [{ id: 'iss_conv', identifier: 'ISS-77', title: '转会议 Issue', description: '', status: 'in_progress', priority: 'none', labels: [], position: 0, createdBy: 'u', createdAt: 900, updatedAt: 1000, taskId: 't_conv' }],
      meetings: [{ id: 'm_conv', issueId: 'iss_conv', ownsIssue: true, containerTaskId: 't_conv', topic: '转会议 Issue', workdir: 'D:\\repo', status: 'active', participants: [], minutes: [], pendingChairNotes: [], round: 1, maxDurationMs: 0, noProgress: 0, noProgressCap: 2, failures: 0, maxRounds: 3, maxInnerTurns: 3, createdAt: 1000, updatedAt: 1000, turnVersion: 0 }],
      tasksReady: true,
      issuesReady: true,
      meetingsReady: true
    }
  )
  assert.equal(convertedMeetingRes.status, 'ready', '普通任务转独占会议后应成功解析')
  assert.equal(convertedMeetingRes.candidate.kind, 'meeting')
  assert.equal(convertedMeetingRes.candidate.openTargetId, 'meeting:m_conv')

  // P1 #1 + P2 #1: App 集成测试 — 写盘返回 null 后重开仍可重试；元数据刷新不改 openedAt；关末页签重开刷新 openedAt
  draft.reset()
  draft.seedTask({ id: 't_retry', title: '初始标题', status: 'running' })
  const retryWrites = []
  let failNextWrite = true
  api.issues.getLastOpen = async () => null
  api.issues.setLastOpen = async (input) => {
    retryWrites.push({ ...input })
    if (failNextWrite) {
      failNextWrite = false
      return null
    }
    return [{ ...input, openedAt: input.openedAt ?? Date.now() }]
  }
  api.issues.clearLastOpen = async () => ({ ok: true })
  await mountApp()
  await settle()

  await act(async () => ui.openTask('t_retry'))
  await settle()
  assert.equal(retryWrites.length, 1, '首次打开尝试写盘（模拟主进程写失败返回 null）')

  // 关闭末页签再重开同一目标：因上次写盘失败未确认（且已重开），必须重试并成功落盘
  await act(async () => ui.closeTab('t_retry'))
  await settle()
  await act(async () => ui.openTask('t_retry'))
  await settle()
  assert.equal(retryWrites.length, 2, '写盘失败后重开同一目标成功重试写入')
  const confirmedOpenedAt = retryWrites[1].openedAt
  assert.ok(typeof confirmedOpenedAt === 'number' && confirmedOpenedAt > 0, '写入携带打开会话时间戳 openedAt')

  // 同一打开会话内仅元数据（workdir）变化：补写新元数据但保持原 openedAt 不被改写
  const taskRef = draft.store.tasks.find((t) => t.id === 't_retry')
  taskRef.workdir = 'D:\\updated-workspace'
  await act(async () => draft.fireTaskUpdated('t_retry'))
  await settle()
  assert.equal(retryWrites.length, 3, '元数据更新触发同步落盘')
  assert.equal(retryWrites[2].workdir, 'D:\\updated-workspace')
  assert.equal(retryWrites[2].openedAt, confirmedOpenedAt, '元数据刷新沿用原打开时间 openedAt')
  await unmountApp()

  // 启动迟到竞态：挂载期间用户先打开 B，随后滞后的 getLastOpen 返回 A → 不得弹出恢复卡
  draft.reset()
  draft.seedTask({ id: 't_late_a', title: '旧记录 A', status: 'done' })
  draft.seedTask({ id: 't_late_b', title: '手开新目标 B', status: 'running' })
  let resolveMountedSlowGet
  api.issues.getLastOpen = () => new Promise((resolve) => { resolveMountedSlowGet = resolve })
  api.issues.setLastOpen = async (input) => ({ ...input, openedAt: input.openedAt ?? Date.now() })
  await mountApp()
  await settle()
  await act(async () => ui.openTask('t_late_b'))
  await settle()
  await act(async () => {
    resolveMountedSlowGet({ targetId: 't_late_a', kind: 'task', taskId: 't_late_a', title: '旧记录 A', openedAt: Date.now() - 5000 })
  })
  await settle()
  assert.ok(!restoreEl(), '挂载期间已打开新 Issue 后，滞后到达的 getLastOpen 不得弹出恢复卡')
  await unmountApp()

  // P2 #3: 弹窗内按 Escape：无模态时仅触发一次；有模态层或 defaultPrevented 时让路不关闭
  let escDismissCalls = 0
  await act(async () => {
    reactRoot = createRoot(host)
    reactRoot.render(createElement(LastIssueRestoreNotice, {
      candidates: [{
        openTargetId: 't_esc_once',
        kind: 'task',
        title: '单次 Escape 验证',
        statusKey: 'done',
        statusLabel: '已完成',
        openedAt: Date.now()
      }],
      onRestore: () => {},
      onRestoreAll: () => {},
      onDismiss: () => { escDismissCalls++ }
    }))
  })
  const layerToken = interactionLayers.push({ kind: 'modal', name: 'smoke-modal', trap: true })
  try {
    await act(async () => {
      restoreEl().querySelector('.lir-btn.is-primary').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    assert.equal(escDismissCalls, 0, '上层模态打开时，弹窗内按 Escape 必须让路')
  } finally {
    interactionLayers.release(layerToken)
  }
  await act(async () => {
    const pre = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    pre.preventDefault()
    restoreEl().querySelector('.lir-btn.is-primary').dispatchEvent(pre)
  })
  assert.equal(escDismissCalls, 0, 'defaultPrevented 的 Escape 不触发关闭')
  await act(async () => {
    restoreEl().querySelector('.lir-btn.is-primary').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  assert.equal(escDismissCalls, 1, '无模态时弹窗内按 Escape 仅触发一次 onDismiss')
  await unmountApp()
  console.log('PASS 审码回归')

  /* ---------------------------------------- 8. CSS 与入口引入守卫 */
  console.log('[8] CSS 守卫：last-issue-restore.css 样式与 main.tsx 引入')
  const cssPath = path.join(root, 'src/renderer/src/polish/last-issue-restore.css')
  const mainPath = path.join(root, 'src/renderer/src/main.tsx')
  const cssText = fs.readFileSync(cssPath, 'utf8')
  const mainText = fs.readFileSync(mainPath, 'utf8')
  for (const selector of [
    '.floating-confirm-stack > .last-issue-restore-notice',
    '.last-issue-restore-notice',
    '.lir-head',
    '.lir-card',
    '.lir-count',
    '.lir-list',
    '.lir-row',
    '.lir-row-title',
    '.lir-dot',
    '.lir-issue-title',
    '.lir-meta',
    '.lir-id',
    '.lir-id.is-meeting',
    '.lir-status',
    '.lir-workspace',
    '.lir-foot',
    '.lir-btn.is-primary',
    ":root[data-effects='calm']"
  ]) {
    assert.ok(cssText.includes(selector), `last-issue-restore.css 包含选择器 ${selector}`)
  }
  assert.equal(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/.test(cssText), false, 'last-issue-restore.css 零硬编码色值')
  assert.ok(mainText.includes("import './polish/last-issue-restore.css'"), 'main.tsx 已引入 last-issue-restore.css')
  console.log('PASS CSS 守卫')
} finally {
  api.meetings.list = origMeetingsList
  await unmountApp()
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

assert.deepEqual(networkCalls, [], '冒烟全程离线，不得触发真实 fetch')
assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
console.log('\n✅ LAST ISSUE RESTORE UI SMOKE PASSED')
// jsdom / react-dom 断言全过后进程可能因残留句柄不退出，显式收尾；失败路径由 catch 抛出以非零码退出
process.exit(0)
