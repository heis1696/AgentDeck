import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const { window } = new JSDOM('<div id="app"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent']) globalThis[key] = window[key]
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.PointerEvent ||= window.MouseEvent
window.agentdeck = {}

const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    export { act, createElement } from 'react'
    export { createRoot } from 'react-dom/client'
    export { LogGraphPane } from './src/renderer/src/components/git/LogGraphPane'
  ` },
  write: false, bundle: true, format: 'cjs', platform: 'node', jsx: 'automatic', packages: 'external'
})
const bundle = { exports: {} }
compileFunction(outputFiles[0].text, ['require', 'module'])(createRequire(import.meta.url), bundle)
const { act, createElement, createRoot, LogGraphPane } = bundle.exports
const app = createRoot(document.getElementById('app'))
const requests = []
const actions = {
  busy: false,
  api: {
    async log(request) {
      requests.push(request)
      return { ok: true, data: { commits: [], hasMore: false, nextSkip: 0, headSha: '' } }
    }
  }
}

const render = dir => act(async () => app.render(createElement(LogGraphPane, {
  status: { dir, branch: 'main', headSha: '', conflictFiles: [], ownership: 'writable-main' },
  actions, branches: [], reload: 0, onSelect() {}, onPreview() {}
})))
const find = selector => {
  const target = document.querySelector(selector)
  assert.ok(target, selector)
  return target
}
const button = label => {
  const target = [...document.querySelectorAll('button')].find(node => node.textContent === label)
  assert.ok(target, label)
  return target
}
const click = node => act(async () => node.click())
const input = (node, value) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
  node.dispatchEvent(new window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
})
const filter = () => find('.gw-log-filter button[aria-expanded]')
const search = () => find('.gw-log-filter input[type=search]')
const field = name => {
  const label = [...find('[role=dialog]').querySelectorAll('label')].find(node => node.textContent === name)
  assert.ok(label, name)
  return label.querySelector('input')
}
async function requestAfter(action) {
  const before = requests.length
  await action()
  const deadline = Date.now() + 1800
  while (requests.length === before && Date.now() < deadline) await act(async () => delay(20))
  assert.ok(requests.length > before, '未收到新的 api.log 请求')
  return requests.at(-1)
}
let passed = 0
function ok(name) {
  passed++
  console.log('[ok]', name)
}

try {
  const initial = await requestAfter(() => render('D:/repo'))
  assert.equal(search().placeholder, '搜索提交信息 / 作者 / Hash…')
  for (const field of ['searchMode', 'regex', 'caseSensitive', 'since', 'until', 'committer']) {
    assert.ok(!(field in initial), field)
  }
  const content = await requestAfter(() => click(button('改动内容')))
  assert.equal(search().placeholder, '搜索增删了该内容的提交…')
  assert.equal(content.searchMode, 'content')
  ok('切换改动内容模式')

  const hash = await requestAfter(() => input(search(), 'abc1234'))
  assert.equal(hash.query, 'abc1234')
  assert.match(find('.gw-log-filter').textContent, /按 Hash 前缀精确匹配/)
  ok('Hash 前缀提示')

  await click(filter())
  assert.equal(filter().getAttribute('aria-expanded'), 'true')
  await click(field('正则表达式'))
  await input(field('起始日期'), '2026-10-01')
  const applied = await requestAfter(() => click(button('应用')))
  assert.equal(applied.regex, true)
  assert.equal(applied.since, '2026-10-01')
  assert.equal(filter().textContent, '筛选 · 2')
  assert.ok(filter().classList.contains('gw-btn-primary'))
  ok('应用正则与起始日期')

  const date = [...document.querySelectorAll('.gw-filter-chip')].find(node => node.textContent.includes('2026-10-01'))
  assert.ok(date)
  const removed = await requestAfter(() => click(date.querySelector('button[aria-label="移除"]')))
  assert.ok(!('since' in removed))
  assert.equal(removed.regex, true)
  ok('单独移除日期')

  await click(filter())
  assert.equal(field('区分大小写').disabled, true)
  ok('内容模式禁用区分大小写')

  await input(field('提交者'), '小明')
  await act(async () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  assert.equal(filter().getAttribute('aria-expanded'), 'false')
  assert.ok(document.querySelector('[role=dialog]') === null, "document.querySelector('[role=dialog]') 应为 null")
  ok('Esc 关闭并丢弃草稿')

  const scoped = await requestAfter(() => input(find('select[aria-label="提交范围"]'), 'all'))
  assert.equal(scoped.scope, 'all')
  assert.equal(scoped.searchMode, 'content')
  assert.equal(scoped.regex, true)
  assert.ok(!('committer' in scoped))
  ok('切换提交范围保留筛选')

  const other = await requestAfter(() => render('D:/other'))
  assert.ok(!('searchMode' in other) && !('regex' in other))
  const restored = await requestAfter(() => render('D:/repo'))
  assert.equal(restored.regex, true)
  assert.equal(restored.searchMode, 'content')
  ok('按仓库恢复搜索选项')

  await click(filter())
  await act(async () => document.body.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true })))
  assert.equal(filter().getAttribute('aria-expanded'), 'false')
  ok('外点关闭弹层')

  await requestAfter(() => click(button('提交信息')))
  await click(filter())
  await click(field('区分大小写'))
  await input(field('起始日期'), '2026-10-01')
  await input(field('结束日期'), '2026-12-29')
  await input(field('提交者'), ' 小明 ')
  const combined = await requestAfter(() => click(button('应用')))
  assert.equal(combined.caseSensitive, true)
  assert.equal(combined.since, '2026-10-01')
  assert.equal(combined.until, '2026-12-29')
  assert.equal(combined.committer, '小明')
  assert.equal(filter().textContent, '筛选 · 5')
  assert.match(find('.gw-log-filter').textContent, /2026-10-01 → 2026-12-29/)
  assert.match(find('.gw-log-filter').textContent, /提交者: 小明/)
  ok('双日期合并、提交者与大小写')

  const switched = await requestAfter(() => click(button('改动内容')))
  assert.ok(!('caseSensitive' in switched))
  assert.equal(filter().textContent, '筛选 · 4')
  await click(filter())
  const reset = await requestAfter(() => click(button('重置')))
  assert.equal(reset.searchMode, 'content')
  for (const key of ['regex', 'caseSensitive', 'since', 'until', 'committer']) assert.ok(!(key in reset), key)
  assert.equal(filter().textContent, '筛选')
  assert.ok(document.querySelector('.gw-filter-chip') === null, "document.querySelector('.gw-filter-chip') 应为 null")
  ok('切换模式排除大小写，重置全部筛选')

  console.log(`Git 历史搜索 UI 冒烟通过 ${passed} 组`)
} finally {
  await act(async () => app.unmount())
  window.close()
}
