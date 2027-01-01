// 标题栏任务通知组件（TaskNotices）独立 jsdom 交互 smoke：
//   node scripts/smoke-task-notices.mjs
// 覆盖：空态、待处理全量优先（提问/权限/计划区分、不展示工具原始参数、
// 直达任务、随 props 移除才消失）、完成汇报（公开顶层过滤、endedAt 倒序、
// 取 10 条、摘要清洗与空正文兜底）、角标（初始历史不标未读、挂载后新增
// 计未读、点击清对应未读、同任务新一轮防重）、Esc/外点/×/铃铛关闭与
// 键盘可达属性。jsdom 冒烟必须显式退出（见工作区避坑记忆）。
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { permission, question } from './fixtures/edge-bar/data.mjs'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only'
})
const { window } = dom
const host = window.document.getElementById('root')
const clock = Date.now
let now = Date.UTC(2026, 11, 30, 0) + 60_000

async function smoke() {
  for (const key of ['document', 'window', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'PointerEvent']) {
    globalThis[key] = window[key]
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.fetch = window.fetch = () => { throw new Error('smoke must stay offline') }
  Date.now = () => now

  const outfile = path.join(root, 'out/smoke-task-notices.cjs')
  await build({
    absWorkingDir: root, entryPoints: ['src/renderer/src/components/attention/TaskNotices.tsx'], outfile,
    bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic',
    loader: { '.css': 'empty' },
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react']
  })
  const { TaskNotices } = await import(pathToFileURL(outfile).href)

  const epoch = Date.UTC(2026, 11, 30, 0)
  const AGENTS = { a1: 'Astra', a2: '疾风码手' }
  const baseTask = (id, endedAt, result, overrides = {}) => ({
    id, title: `任务 ${id}`, prompt: '', workdir: '', backend: 'zcode',
    status: 'done', createdAt: epoch - 3_600_000, endedAt, result, agentId: 'a1',
    eventCount: 0, ...overrides
  })

  const opened = []
  const summaryCalls = []
  const props = {
    tasks: [], pending: [],
    openTask: (id) => opened.push(id),
    summary: (text) => { summaryCalls.push(text); return text.split('\n')[0].trim().slice(0, 24) },
    agentName: (task) => AGENTS[task.agentId] ?? task.agentId ?? ''
  }
  const rerender = () => act(async () => {
    rootRender(createElement(TaskNotices, {
      ...props, tasks: [...props.tasks], pending: [...props.pending]
    }))
  })
  const app = createRoot(host)
  const rootRender = (element) => app.render(element)

  const find = (selector) => host.querySelector(selector)
  const all = (selector) => [...host.querySelectorAll(selector)]
  const click = (node, why) => act(async () => {
    assert.ok(node, why)
    node.click()
  })
  const itemByTitle = (title) => all('.task-notices-item')
    .find((item) => item.querySelector('.task-notices-title')?.textContent === title)
  const reportTitles = () => all('.task-notices-item .task-notices-chip')
    .filter((chip) => chip.textContent === '完成汇报')
    .map((chip) => chip.closest('.task-notices-item')?.querySelector('.task-notices-title')?.textContent)
  const badge = () => find('.task-notices-badge')?.textContent ?? ''

  // ---- 1. 空态：面板可开关，无角标，只有一条兜底文案 ----
  await rerender()
  assert.ok(find('.task-notices-bell'), '铃铛入口应存在')
  assert.ok(!find('.task-notices-badge'), '初始无通知时不应有角标')
  assert.equal(find('.task-notices-bell')?.getAttribute('aria-expanded'), 'false')
  await click(find('.task-notices-bell'), '点击铃铛打开面板')
  assert.ok(find('.task-notices-panel'), '面板应打开')
  assert.equal(find('.task-notices-bell')?.getAttribute('aria-expanded'), 'true')
  assert.equal(find('.task-notices-bell')?.getAttribute('aria-haspopup'), 'dialog')
  assert.match(find('.task-notices-empty.is-all')?.textContent ?? '', /没有新通知/)
  assert.ok(!find('.task-notices-item'), '空态不应有通知行')

  // ---- 2. 初始历史不标未读：模拟 useTasks 异步灌入（挂载首帧空目录），角标只数待处理 ----
  props.tasks = [baseTask('t1', epoch - 1000, '已恢复按更新时间排序，三个回归用例通过。'),
    baseTask('t2', epoch - 2000, '首行汇报\n第二行')]
  await rerender()
  assert.equal(badge(), '', '挂载时刻之前完成的历史汇报不应计入未读角标')
  assert.ok(!all('.task-notices-item.is-unread').length, '历史汇报不应带未读样式')

  // ---- 3. 待处理全量优先：提问/权限/计划区分、不展示原始参数、直达任务 ----
  const ask = question('发布确认')
  ask.taskId = 't1'
  ask.title = '同步发布安装包？'
  ask.question = { ...ask.question, description: '这次是否需要同步发布安装包？' }
  const permit = permission('写系统目录')
  permit.taskId = 't2'
  permit.request = { ...permit.request, reason: '需要写入系统目录', input: { raw: 'RAW-TOOL-ARGS-MARKER' } }
  const plan = permission('重构计划', 'plan')
  plan.taskId = 't1'
  props.pending = [ask, permit, plan]
  await rerender()
  assert.equal(badge(), '3', '角标应等于待处理数（历史汇报不计未读）')
  const chips = all('.task-notices-item .task-notices-chip').map((chip) => chip.textContent)
  assert.deepEqual(chips.slice(0, 3), ['提问', '权限', '计划'], '待处理置顶且区分三类')
  assert.match(find('.task-notices-panel').textContent, /选择报告格式/, '展示实际问题')
  assert.match(find('.task-notices-panel').textContent, /这次是否需要同步发布安装包？/, '提问展示人话描述')
  assert.match(find('.task-notices-panel').textContent, /需要写入系统目录/, '权限展示 reason')
  assert.ok(!find('.task-notices-panel').textContent.includes('RAW-TOOL-ARGS-MARKER'), '绝不展示工具原始参数')
  assert.match(find('.task-notices-panel').textContent, /· Astra/, '待处理行展示执行者名')
  await click(itemByTitle('写系统目录'), '点击权限待处理行')
  assert.deepEqual(opened, ['t2'], '待处理行直达任务')
  assert.ok(!find('.task-notices-panel'), '跳转后面板应关闭')

  // ---- 4. 只有 pending 更新移除才消失 ----
  await click(find('.task-notices-bell'), '重新打开面板')
  assert.ok(itemByTitle('重构计划'), '未移除的待处理应持续展示')
  props.pending = [ask, permit]
  await rerender()
  assert.ok(!itemByTitle('重构计划'), 'pending 更新移除后行应消失')
  assert.equal(badge(), '2')

  // ---- 5. 挂载后新完成的汇报计未读；点击清对应未读并直达（面板保持展开） ----
  now = epoch + 120_000
  props.tasks = [...props.tasks, baseTask('t3', now, '修复看板排序\n回归通过')]
  await rerender()
  assert.equal(badge(), '3', '新增未读汇报应计入角标')
  assert.ok(itemByTitle('任务 t3')?.classList.contains('is-unread'), '新汇报行带未读标记')
  assert.match(itemByTitle('任务 t3')?.textContent ?? '', /修复看板排序/, '摘要使用 summary 清洗结果')
  assert.ok(summaryCalls.includes('修复看板排序\n回归通过'), 'summary 收到完整汇报正文')
  await click(itemByTitle('任务 t3'), '点击未读汇报')
  assert.deepEqual(opened.at(-1), 't3', '汇报行直达任务')
  assert.equal(badge(), '2', '点击后清对应未读')
  assert.ok(!find('.task-notices-panel'), '跳转后面板应关闭')
  await click(find('.task-notices-bell'), '再开面板验证未读已清')
  assert.ok(!find('.task-notices-item.is-unread'), '对应未读应已清除')

  // ---- 6. 同任务新一轮：只留最新一轮，未读重新点亮，防重复（面板保持展开） ----
  now += 5_000
  props.tasks = [props.tasks[0], props.tasks[1],
    baseTask('t3', now, '新一轮汇报：性能优化完成')]
  await rerender()
  assert.equal(badge(), '3', '新一轮汇报重新计未读')
  assert.equal(reportTitles().filter((title) => title === '任务 t3').length, 1, '同任务只留一条汇报')
  assert.match(itemByTitle('任务 t3')?.textContent ?? '', /新一轮汇报：性能优化完成/, '展示最新轮次摘要')
  assert.ok(itemByTitle('任务 t3')?.classList.contains('is-unread'), '新一轮重新标未读')
  props.pending = []
  await rerender()
  assert.equal(badge(), '1', '新一轮未读不与旧轮叠加')

  // ---- 7. 完成汇报过滤：排除内部/子单/会议，endedAt 倒序，只取 10 条（面板保持展开） ----
  const many = Array.from({ length: 12 }, (_, index) =>
    baseTask(`m${index}`, epoch + index, `汇报正文 ${index}`))
  props.tasks = [...many,
    baseTask('inner', epoch + 99, '内部运行', { suppressIssue: true }),
    baseTask('child', epoch + 98, '子单汇报', { parentTaskId: 'm0' }),
    baseTask('meet', epoch + 97, '会议汇报', { meetingTaskRole: 'member' }),
    baseTask('council', epoch + 96, '脑内会议汇报', { council: { id: 'c1' } }),
    baseTask('office', epoch + 95, '办公室汇报', { officeAgentId: 'office-1' })]
  await rerender()
  const titles = reportTitles()
  assert.equal(titles.length, 10, '汇报最多列 10 条')
  assert.equal(titles[0], '任务 m11', 'endedAt 倒序，最新在前')
  assert.equal(titles.at(-1), '任务 m2', '只保留最新 10 条')
  for (const banned of ['任务 inner', '任务 child', '任务 meet', '任务 council', '任务 office', '任务 m0', '任务 m1']) {
    assert.ok(!titles.includes(banned), `应排除：${banned}`)
  }

  // ---- 8. 空正文兜底 + 超长文本不撑爆 ----
  props.tasks = [baseTask('quiet', epoch + 50, '   '),
    baseTask('long', epoch + 51, `超长标题${'很'.repeat(200)}`)]
  props.tasks[1].title = `超长任务标题${'长'.repeat(200)}`
  await rerender()
  const quietDesc = itemByTitle('任务 quiet')?.querySelector('.task-notices-desc')?.textContent
  assert.match(quietDesc ?? '', /未附汇报正文/, '空汇报正文合理兜底')
  assert.ok(summaryCalls.every((text) => typeof text === 'string' && text.trim() !== ''), '空正文不调用 summary')
  assert.ok(itemByTitle(props.tasks[1].title), '超长标题行正常渲染（CSS 截断）')

  // ---- 9. 关闭路径：Esc / 外点 / × / 铃铛 toggle；键盘可达属性（承接第 8 段展开的面板） ----
  assert.ok(find('.task-notices-panel'), '面板应处于展开状态')
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })) })
  assert.ok(!find('.task-notices-panel'), 'Esc 应关闭面板')
  await click(find('.task-notices-bell'), '再次打开')
  await act(async () => { window.document.body.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true })) })
  assert.ok(!find('.task-notices-panel'), '点击面板外应关闭面板')
  await click(find('.task-notices-bell'), '再次打开测 ×')
  await click(find('.task-notices-close'), '点击 × 关闭')
  assert.ok(!find('.task-notices-panel'), '× 应关闭面板')
  assert.equal(find('.task-notices-bell')?.getAttribute('aria-expanded'), 'false', '关闭后 aria-expanded 复位')
  await click(find('.task-notices-bell'), '铃铛 toggle 再开')
  assert.ok(find('.task-notices-panel'), '铃铛点击应展开面板')
  await click(find('.task-notices-bell'), '铃铛 toggle 收起')
  assert.ok(!find('.task-notices-panel'), '铃铛再次点击应收起面板')
}

try {
  await smoke()
  console.log('PASS task notices: bell panel, pending triage (question/permission/plan, no raw tool args, direct open), reports filter/cap/order, unread badge lifecycle, empty state and Esc/outside/close paths')
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  Date.now = clock
  window.close()
}
process.exit(process.exitCode ?? 0)
