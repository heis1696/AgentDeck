import assert from 'node:assert/strict'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const repo = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const name of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'Element', 'Event', 'localStorage']) {
  globalThis[name] = window[name]
}
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window)
})
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.Element.prototype.scrollTo = function ({ top }) { this.scrollTop = top }
window.Element.prototype.scrollIntoView = function () {}

// JSDOM 无布局，模拟舞台实际宽度。保持 window.innerWidth 不变。
let width = 1100
const laneObservers = new Set()
Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', {
  get() { return this.classList.contains('todo-dock-lane') ? width : 0 }
})
globalThis.ResizeObserver = window.ResizeObserver = class {
  constructor(callback) { this.callback = callback }
  observe(target) {
    if (!target.classList.contains('todo-dock-lane')) return
    this.target = target
    laneObservers.add(this)
  }
  unobserve() { this.disconnect() }
  disconnect() { laneObservers.delete(this) }
  notify() { this.callback([{ target: this.target, contentRect: { width } }]) }
}

const todo = (seq, todos, kind = 'status') => ({
  seq, ts: seq, kind, type: 'agentdeck.action', text: '更新待办清单', data: { action: { kind: 'todo', todos } }
})
const item = (content, status = 'in_progress') => ({ content, status })
const rootItems = [item('核对接口', 'completed'), item('实现常驻清单'), item('复查窄屏', 'pending')]
const liveItems = [item('核对接口', 'completed'), item('验证实时更新'), item('复查窄屏', 'pending')]
const task = { id: 'dock-root', title: '常驻待办', prompt: '原始指令', status: 'done', backend: 'zcode', workdir: '', sessionId: 'session', createdAt: 1 }
const child = { ...task, id: 'dock-child', parentTaskId: task.id, title: '子任务' }
const goal = {
  id: 'dock-goal', issueId: 'iss_dock-root', text: '目标视图', status: 'draft',
  completionConditions: [], stopConditions: [], runCount: 0, maxRuns: 3, totalDurationMs: 0, maxDurationMs: 60_000
}
const snapshots = new Map([[task.id, [todo(1, rootItems)]], [child.id, []]])
const eventListeners = new Set()
function bridgeStub(name) {
  return new Proxy(() => {}, {
    get: (_target, key) => key === 'then' ? undefined : bridgeStub(name ? `${name}.${String(key)}` : String(key)),
    apply: (_target, _receiver, [arg, afterSeq]) => {
      if (name === 'tasks.onEvent') {
        eventListeners.add(arg)
        return () => eventListeners.delete(arg)
      }
      if (/\.on[A-Z]/.test(name)) return () => {}
      if (name === 'tasks.events') return Promise.resolve((snapshots.get(arg) ?? []).filter((event) => event.seq > afterSeq))
      if (name === 'goals.list') return Promise.resolve([goal])
      if (name === 'skills.list') return Promise.resolve({ skills: [] })
      if (/\.(list|comments|runs|checkpoints|pendingPermissions)$/.test(name)) return Promise.resolve([])
      return Promise.resolve(null)
    }
  })
}
window.agentdeck = bridgeStub('')

let exitCode = 0
try {
  const outfile = path.join(repo, 'out', 'smoke-ui-todo-dock.cjs')
  await build({
    entryPoints: [path.join(repo, 'src/renderer/src/components/TaskDetail/TaskDetailPage.tsx')],
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
    plugins: [{
      name: 'stub-shiki',
      setup(builder) {
        builder.onResolve({ filter: /^shiki(\/|$)/ }, () => ({ path: path.join(repo, 'scripts/fixtures/shiki-stub.ts') }))
      }
    }]
  })
  const { TaskDetail } = await import(pathToFileURL(outfile).href)
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const app = document.getElementById('app')
  const view = createElement(TaskDetail, { task, tasks: [task, child], onSelect() {} })
  let root = createRoot(app)
  const query = (selector) => app.querySelector(selector)
  const position = () => query('.todo-dock-position')
  const dock = () => query('.todo-dock')
  const mini = () => query('.todo-dock-mini')
  const expanded = () => mini()?.getAttribute('aria-expanded')
  const current = () => query('.todo-dock-current')?.textContent
  const history = () => [...app.querySelectorAll('.wb-stage-body .todo-card')]
  const choose = async (value) => act(async () => {
    position().value = value
    position().dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  const click = (selector) => act(async () => {
    assert.ok(query(selector), `找不到 ${selector}`)
    query(selector).click()
  })
  const resize = (nextWidth) => act(async () => {
    assert.equal(laneObservers.size, 1)
    width = nextWidth
    for (const observer of laneObservers) observer.notify()
  })
  const publish = async (id, ...events) => {
    await act(async () => {
      for (const event of events) {
        snapshots.get(id).push(event)
        for (const listener of eventListeners) listener(id, event)
      }
      await delay(75) // useTaskEvents 批处理间隔为 50ms。
    })
  }

  await act(async () => root.render(view))
  assert.equal(position()?.value, 'bottom')
  assert.equal(current(), '实现常驻清单')
  assert.equal(mini().querySelector('strong').textContent, '待办 1/3')
  assert.equal(mini().querySelector('small').textContent, '33%')
  assert.equal(expanded(), 'false')
  const timeline = query('.wb-stage-body')
  assert.ok(timeline.nextElementSibling === dock())
  assert.ok(query('.wb-stage-compose textarea'), '输入框仍挂载在舞台底部')
  assert.equal(history().length, 1)
  await choose('top')
  assert.ok(timeline.previousElementSibling === dock())
  assert.equal(expanded(), 'false')
  await click('.todo-dock-mini')
  assert.equal(query('.todo-dock .todo-card-progress').getAttribute('aria-valuenow'), '1')
  await choose('inline')
  assert.ok(!dock())
  assert.equal(history().length, 1)
  await choose('right')
  assert.ok(query('.todo-dock-lane.is-right > .todo-dock.is-right'))
  assert.ok(query('.wb-stage-body') === timeline, '切换位置保持原时间线 DOM')
  assert.equal(expanded(), 'true')
  await resize(700)
  assert.ok(query('.todo-dock.is-bottom'))
  assert.equal(expanded(), 'false')
  assert.equal(position().value, 'right')
  await resize(1100)
  assert.ok(query('.todo-dock.is-right'))
  assert.equal(expanded(), 'true')
  console.log('PASS 四个位置、输入框保留、实际舞台宽度回落和恢复')

  await click('.wb-goal-dock')
  assert.equal(query('.wb-goal-title')?.textContent, '目标视图')
  assert.ok(!dock() && !position(), '非任务舞台隐藏待办及选择器')
  await click('[data-node-id="dock-child"]')
  assert.ok(!dock(), '没有清单的子任务不沿用父任务清单')
  await publish(child.id, todo(1, [item('子任务清单')]))
  assert.equal(current(), '子任务清单')
  await click('[data-node-id="dock-root"]')
  assert.equal(current(), '实现常驻清单')
  await publish(child.id, todo(2, [item('其他任务事件')]))
  assert.equal(current(), '实现常驻清单')
  await publish(task.id, todo(2, liveItems), todo(3, [item('非法状态', 'invalid')]), todo(4, [item('非状态事件')], 'raw'))
  assert.equal(current(), '验证实时更新')
  assert.equal(history()[0].querySelector('.todo-card-item.is-in_progress .todo-card-item-text').textContent, '实现常驻清单')
  console.log('PASS 非任务视图、父子任务隔离、实时更新、非法事件跳过和历史快照')

  await act(async () => root.unmount())
  root = createRoot(app)
  await act(async () => root.render(view))
  assert.equal(position().value, 'right')
  assert.ok(query('.todo-dock.is-right'))
  assert.equal(expanded(), 'true')
  await publish(task.id, todo(5, liveItems.map(({ content }) => item(content, 'completed'))))
  assert.equal(current(), '全部完成')
  assert.equal(expanded(), 'false')
  await click('.todo-dock-mini')
  assert.equal(expanded(), 'true')
  assert.equal(query('.todo-dock .todo-card-progress').getAttribute('aria-valuenow'), '3')
  await publish(task.id, todo(6, []))
  assert.ok(!dock())
  assert.equal(position().value, 'right')
  assert.equal(history().at(-1).querySelector('.todo-card-empty')?.textContent, '待办已清空')
  assert.equal(history()[0].querySelector('.todo-card-item.is-in_progress .todo-card-item-text').textContent, '实现常驻清单')
  await publish(task.id, todo(7, [item('清空后的新清单', 'pending')]))
  assert.equal(current(), '清空后的新清单')
  assert.equal(expanded(), 'true')
  await act(async () => root.unmount())
  assert.equal(laneObservers.size, 0)
  console.log('PASS 位置持久化、完成收起并可重开、清空及后续新清单')
} catch (error) {
  console.error(error)
  exitCode = 1
} finally {
  window.close()
}
process.exit(exitCode)
