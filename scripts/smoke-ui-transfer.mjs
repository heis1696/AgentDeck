import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const name of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'Element', 'Event', 'MouseEvent']) globalThis[name] = window[name]
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })
let input, result
window.agentdeck = { agents: { list: async () => [
  { id: 'old', name: '旧队长', backend: 'zcode', model: 'GLM-5.4', role: '队长' },
  { id: 'other', name: '其他', backend: 'codex', role: '程序员' },
  { id: 'new', name: '新队长', backend: 'agy', model: 'gemini-4-neon', role: '架构师' }
] }, issues: {
  transferPreview: async () => ({ ok: true, running: true, hasRunningChildren: true, runningChildrenCount: 2, summary: '自动摘要', stats: { turnsCount: 3, childrenCount: 2, touchedFilesCount: 4, chainLength: 1, gitBranch: 'feature', gitDirtyCount: 1 } }),
  transfer: async (args) => { input = args; return { ok: true, taskId: 'next' } }
} }
const outfile = path.join(root, 'out', 'smoke-ui-transfer.cjs')
await build({ stdin: { contents: "export { TransferIssueModal } from './src/renderer/src/components/TransferIssueModal'", resolveDir: root, loader: 'tsx' }, outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'] })
const { TransferIssueModal } = await import(pathToFileURL(outfile).href)
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act, createElement: h } = React
const app = document.getElementById('app')
const reactRoot = createRoot(app)
const button = (label) => [...app.querySelectorAll('button')].find((b) => b.textContent.includes(label))
const click = async (el) => { assert.ok(el); await act(async () => el.click()) }
const setValue = async (el, value) => { const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype; await act(async () => { Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value); el.dispatchEvent(new window.Event('input', { bubbles: true })) }) }
await act(async () => reactRoot.render(h(TransferIssueModal, { open: true, sourceTask: { id: 'old-task', title: '测试', agentId: 'old', backend: 'zcode' }, onClose() {}, onTransferred: (value) => { result = value } })))
assert.ok(app.textContent.includes('历史 3 轮'))
assert.ok(app.textContent.includes('子单 2 个'))
assert.equal(app.querySelector('optgroup').label, '领队 / 队长（推荐）')
assert.equal(app.querySelector('option[value="old"]').disabled, true)
assert.ok(app.querySelector('option[value="new"]').textContent.includes('gemini-4-neon'))
assert.equal(app.querySelector('select').value, 'new')
assert.ok(button('确认转接并启动').disabled)
await click(button('订阅配额用完'))
assert.equal(app.querySelector('input:not([type=checkbox])').value, '订阅配额用完')
const summary = app.querySelector('textarea[rows="6"]')
await setValue(summary, '手工摘要')
await click(button('重置自动提取'))
assert.equal(summary.value, '自动摘要')
await setValue(summary, '交接内容')
await click(app.querySelector('input[type=checkbox]'))
assert.equal(button('确认转接并启动').disabled, false)
await click(button('确认转接并启动'))
assert.deepEqual(input, { sourceTaskId: 'old-task', targetAgentId: 'new', summary: '交接内容', reason: '订阅配额用完', startNow: true, stopRunning: true })
assert.equal(result.taskId, 'next')
await act(async () => reactRoot.unmount())
dom.window.close()
// Guard wiring that is outside the isolated modal fixture.
const detail = await readFile(path.join(root, 'src/renderer/src/components/TaskDetail.tsx'), 'utf8')
for (const text of ['转接队长', '转接其他队长…', '转接指定队长…', '队长转接', '交接上下文包']) assert.ok(detail.includes(text))
const board = await readFile(path.join(root, 'src/renderer/src/components/BoardView.tsx'), 'utf8')
assert.match(board, /!menuTask\.parentTaskId.*转接指定队长/)
const appSource = await readFile(path.join(root, 'src/renderer/src/App.tsx'), 'utf8')
const filterSource = appSource.match(/const currentPublicList = (publicList\.filter\(\(item\) => \{[\s\S]*?\}\))/)?.[1]
assert.ok(filterSource)
const filterCurrent = new Function('publicList', 'issueLookup', `return ${filterSource}`)
const historical = { id: 'old', issueId: 'issue', status: 'failed' }
const current = { id: 'new', issueId: 'issue', status: 'running' }
const visible = filterCurrent([historical, current], { byId: new Map([['issue', { taskId: 'new' }]]) })
assert.deepEqual(visible, [current])
assert.equal(visible.filter((task) => task.status === 'failed').length, 0)
console.log('UI TRANSFER SMOKE PASSED')
