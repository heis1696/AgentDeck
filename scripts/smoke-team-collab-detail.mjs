// 联合攻坚主任务详情回归：esbuild 打包生产 TaskDetail，在 JSDOM 里真实挂载与点击（bridge 为桩）。
// 断言只比较布尔值与短字符串，失败时不打印 DOM。运行：node scripts/smoke-team-collab-detail.mjs
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const watchdog = setTimeout(() => { console.error('✗ 超时未结束'); process.exit(1) }, 90_000)

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) {
  globalThis[key] = key === 'window' ? window : window[key]
}
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.Element.prototype.scrollIntoView = function () {}
window.Element.prototype.scrollTo = function () {}
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = globalThis.ResizeObserver = ResizeObserverStub
window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })

const agents = [
  { id: 'ag_root', name: 'Astra', backend: 'pi' },
  { id: 'ag_lin', name: '林舟', backend: 'pi' },
  { id: 'ag_qing', name: '青禾', backend: 'pi' }
]
const calls = []
const resolveValue = (callPath) => {
  if (callPath === 'agents.list') return agents
  if (callPath === 'skills.list') return { skills: [] }
  if (/\.(list|events|comments|runs|checkpoints|pendingPermissions)$/.test(callPath)) return []
  if (callPath === 'tasks.mergeToBase') return { ok: true, targetBranch: 'main', note: '已应用' }
  return null
}
const make = (callPath) => new Proxy(function () {}, {
  get: (_t, prop) => (prop === 'then' ? undefined : make(callPath ? `${callPath}.${String(prop)}` : String(prop))),
  apply: (_t, _this, args) => {
    calls.push({ path: callPath, args })
    return /\.on[A-Z]/.test(callPath) ? () => {} : Promise.resolve(resolveValue(callPath))
  }
})
window.agentdeck = make('')

const outfile = path.join(root, 'out', 'smoke-team-collab-detail.cjs')
await build({
  stdin: {
    contents: `export { act, createElement } from 'react'
      export { createRoot } from 'react-dom/client'
      export { TaskDetail } from './src/renderer/src/components/TaskDetail'`,
    resolveDir: root, loader: 'ts'
  },
  outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', jsx: 'automatic', logLevel: 'error',
  loader: { '.css': 'empty', '.png': 'dataurl', '.svg': 'dataurl' },
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  plugins: [{ name: 'stub-shiki', setup(b) { b.onResolve({ filter: /^shiki(\/|$)/ }, () => ({ path: path.join(root, 'scripts', 'fixtures', 'shiki-stub.ts') })) } }]
})
const { act, createElement, createRoot, TaskDetail } = await import(pathToFileURL(outfile).href)

let failures = 0
const ok = (condition, label) => {
  console.log(`  ${condition ? '✓' : '✗'} ${label}`)
  if (!condition) failures++
}

const container = window.document.getElementById('app')
const q = (selector) => container.querySelector(selector)
const panel = () => q('.tc-panel')
const has = (text) => Boolean(panel()?.textContent.includes(text))
const buttons = (pattern) => [...container.querySelectorAll('button')].filter((b) => pattern.test(b.textContent))
const applyButtons = () => buttons(/应用到 .*工作区/)
const merges = () => calls.filter((c) => c.path === 'tasks.mergeToBase')
const click = (element) => act(async () => { element.click() })

let reactRoot = null
async function mount(task, tasks = [task]) {
  if (reactRoot) await act(async () => { reactRoot.unmount() })
  reactRoot = createRoot(container)
  await act(async () => { reactRoot.render(createElement(TaskDetail, { task, tasks, onSelect() {} })) })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
}

const repo = path.join(root, 'out', 'fake-repo')
const tree = path.join(root, 'out', 'fake-tree')
const plan = {
  groups: [
    { captainId: 'ag_lin', responsibility: '定义导出接口', acceptance: ['导出文件可重新导入'], dependsOn: [], writeScope: ['src/api/'] },
    { captainId: 'ag_qing', responsibility: '实现导出面板', acceptance: ['取消后可再次导出'], dependsOn: ['ag_lin'], writeScope: ['src/ui/'] }
  ],
  coordinatorScope: ['tests/'], sharedFiles: ['src/api/types.ts']
}
const collab = (patch = {}) => ({
  version: 1, mode: 'manual', captainIds: ['ag_lin', 'ag_qing'], planVersion: 1, plan, reviews: [], intents: [], status: 'active',
  groups: [{ groupId: 'ag_lin', status: 'integrated' }, { groupId: 'ag_qing', status: 'blocked', blocker: '导出面板存在冲突' }],
  baseline: { repoDir: repo, targetBranch: 'main', targetSha: 'a'.repeat(40), replayBaseSha: 'b'.repeat(40) },
  ...patch
})
const task = (patch = {}) => ({
  id: 't_root', title: '联合导出', prompt: '做导出', status: 'running', backend: 'pi', agentId: 'ag_root', workdir: repo,
  createdAt: 1, startedAt: 2, runId: 'run1',
  worktree: { repoDir: repo, path: tree, branch: 'agentdeck/task-t_root' },
  integration: { branch: 'agentdeck/task-t_root', targetBranch: 'main', mode: 'integration_branch', note: '联合攻坚隔离基线就绪' },
  teamCollab: collab(), ...patch
})
const groupsDone = [{ groupId: 'ag_lin', status: 'integrated' }, { groupId: 'ag_qing', status: 'integrated' }]
const verification = { planVersion: 1, runId: 'run1', sha: 'c'.repeat(40), evidence: 'npm test 通过' }
const ready = (patch = {}) => task({ status: 'done', teamCollab: collab({ status: 'ready', groups: groupsDone, verification }), ...patch })

try {
  console.log('── 整体 active、单组受阻')
  await mount(task())
  ok(Boolean(panel()?.open), '面板默认展开')
  ok(q('.tc-summary')?.textContent.includes('1 组受阻'), '折叠标题行显示受阻组数')
  ok(has('阻塞原因：导出面板存在冲突'), '显示阻塞原因')
  ok(has('总协调 Astra') && has('协作队长 林舟、青禾') && has('手动分工') && has('计划 v1'), '角色、模式、版本')
  ok(['定义导出接口', '导出文件可重新导入', 'src/api/', '前置组 林舟 · 已集成', 'src/api/types.ts', 'tests/'].every(has), '职责、验收、范围、依赖、共享文件')
  ok(q('[data-group="ag_qing"] details').open && !q('[data-group="ag_lin"] details').open, '仅受阻组展开范围')
  ok(has('组集成 1 / 2') && has('尚未交付') && has('不代表已交付到主区'), '组集成不等于交付')
  ok(applyButtons().length === 0 && buttons(/Git 工作台/).length === 0, '未就绪根无应用入口')
  await click(q('.tc-summary'))
  ok(!panel().open, '可折叠')
  ok(q('.tc-body').tabIndex === 0, '滚动区可键盘聚焦')

  console.log('── 未出计划与恢复中断')
  for (const parked of [true, false]) {
    const label = parked ? '等待启动' : '排队中'
    await mount(task({ status: 'queued', parked, teamCollab: collab({ groups: plan.groups.map(g => ({ groupId: g.captainId, status: 'pending' })) }) }))
    ok(has(label) && !has('进行中'), `尚未启动：${label}`)
  }
  await mount(task({ teamCollab: collab({ mode: 'negotiated', plan: undefined, planVersion: 0, groups: [], status: 'planning' }) }))
  ok(has('尚未出计划') && has('未出计划') && has('协商计划'), '协商未出计划')
  await mount(task({ status: 'failed', teamCollab: collab({ groups: [{ groupId: 'ag_lin', status: 'running' }] }) }))
  ok(has('恢复中断') && has('运行中断') && !has('进行中'), '停止的根不显示为进行中')

  console.log('── needs_check')
  await mount(task({ status: 'done', teamCollab: collab({ status: 'needs_check', detail: '缺少快照，无法确认', verification, intents: [{ kind: 'deliver' }] }) }))
  ok(has('待核对') && has('缺少快照，无法确认') && has('不能视为已交付'), '待核对及原因')
  ok(applyButtons().length === 0, '待核对无应用入口')

  console.log('── 合格根手动应用')
  await mount(ready())
  ok(has('已验证，待交付到主区') && has('npm test 通过') && has('cccccccccccc'), '验证与待交付')
  ok(applyButtons().length === 1, '唯一应用按钮')
  if (applyButtons()[0]) await click(applyButtons()[0])
  ok(merges().length === 1 && merges()[0].args[0] === 't_root', '点击调用现有 mergeToBase')

  console.log('── 不合格根')
  const rejected = {
    '运行中': ready({ status: 'running' }),
    '验证属于旧运行': ready({ runId: 'run2' }),
    '计划版本不符': ready({ teamCollab: collab({ status: 'ready', planVersion: 2, verification }) }),
    '有未决意图': ready({ teamCollab: collab({ status: 'ready', verification, intents: [{ kind: 'deliver' }] }) }),
    '空证据': ready({ teamCollab: collab({ status: 'ready', verification: { ...verification, evidence: ' ' } }) }),
    '交付已转接': ready({ deliveryTransferToTaskId: 't_other' }),
    'Git 操作中': ready({ gitOperation: { token: 'x' } })
  }
  for (const [label, candidate] of Object.entries(rejected)) {
    await mount(candidate)
    ok(Boolean(panel()) && applyButtons().length === 0, `${label}：无应用入口`)
    if (['验证属于旧运行', '计划版本不符', '空证据'].includes(label)) {
      ok(!has('已验证') && has('记录已失效'), `${label}：不显示验证通过`)
    }
    if (label === '有未决意图') ok(!has('待交付到主区') && has('交付结果待确认'), '写入尚未记账时不提示再次交付')
  }

  console.log('── 已交付')
  await mount(ready({
    teamCollab: collab({ status: 'delivered', groups: groupsDone, verification, detail: '净改动已应用' }),
    integration: { branch: 'main', targetBranch: 'main', mode: 'merged_to_base', runId: 'run1', note: '净改动已应用' }
  }))
  ok(has('已交付到 main 工作区，未提交') && applyButtons().length === 0, '显示已交付且无应用入口')

  console.log('── 子单无旁路')
  const parent = task()
  const child = task({
    id: 't_child', parentTaskId: 't_root', status: 'done', teamCollab: undefined,
    teamCollabRef: { rootTaskId: 't_root', groupId: 'ag_lin', planVersion: 1, role: 'captain' },
    integration: { branch: 'agentdeck/task-t_child', targetBranch: 'main', mode: 'integration_branch', runId: 'run1', note: '子单集成记录' }
  })
  await mount(child, [parent, child])
  ok(!panel(), '子单视图不显示面板')
  ok(Boolean(q('.integration-banner')), '子单保留记录提示')
  ok(applyButtons().length === 0 && buttons(/Git 工作台/).length === 0, '子单无应用与 Git 工作台入口')

  console.log('── 普通任务兼容')
  await mount(task({ teamCollab: undefined, status: 'done', integration: { branch: 'agentdeck/task-t_root', targetBranch: 'main', mode: 'integration_branch', runId: 'run1', note: '待合入' } }))
  ok(!panel(), '普通任务无面板')
  ok(applyButtons().length === 1 && buttons(/Git 工作台/).length === 1, '普通任务保留原入口')
  if (applyButtons()[0]) await click(applyButtons()[0])
  ok(merges().length === 2, '普通任务点击应用照旧')
} catch (error) {
  failures++
  console.error(`✗ 异常：${String(error?.message ?? error).slice(0, 500)}`)
}

clearTimeout(watchdog)
console.log(failures ? `\n失败 ${failures} 项` : '\n联合攻坚详情回归通过')
process.exit(failures ? 1 : 0)
