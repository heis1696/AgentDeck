// Real React DOM coverage for the user question form and protocol history.
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const rootDir = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const name of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'Element', 'Event', 'MouseEvent']) globalThis[name] = window[name]
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.agentdeck = { tasks: {} }
window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })

const outfile = path.join(rootDir, 'out', 'smoke-ui-ask-user.cjs')
await build({
  stdin: { contents: `export { UserQuestionCard } from './src/renderer/src/components/task/UserQuestionCard';
    export { TurnTimeline } from './src/renderer/src/components/task/TurnTimeline';
    export { buildTurns } from './src/renderer/src/hooks/turnModel';
    export { taskService } from './src/renderer/src/task-service';
    export { answerUserQuestion } from './src/renderer/src/api';`, resolveDir: rootDir, loader: 'tsx' },
  outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  plugins: [{ name: 'stub-shiki', setup(build) { build.onResolve({ filter: /^shiki(\/|$)/ }, () => ({ path: path.join(rootDir, 'scripts/fixtures/shiki-stub.ts') })) } }]
})
const { UserQuestionCard, TurnTimeline, buildTurns, taskService, answerUserQuestion } = await import(pathToFileURL(outfile).href)
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act, createElement: h } = React
const app = document.getElementById('app')
const reactRoot = createRoot(app)
const question = { questionId: 'q1', status: 'pending', title: '选择方案', description: '请选择', createdAt: 1, questions: [
  { question: '方案？', options: [{ label: '方案 A', recommended: true, description: '建议使用' }, { label: '方案 B' }] },
  { question: '功能？', multiSelect: true, allowCustom: true, options: [{ label: '功能 X' }, { label: '功能 Y' }] }
] }
let calls = []
let result = { ok: true }
let submitted = 0
taskService.answerQuestion = async (...args) => { calls.push(args); return result }
const renderCard = async (q = question) => act(async () => reactRoot.render(h(UserQuestionCard, { taskId: 'task-1', question: q, onSubmitted: () => { submitted++ } })))
const button = (label) => [...app.querySelectorAll('button')].find((el) => el.textContent.includes(label))
const click = async (el) => { assert.ok(el); await act(async () => el.click()) }
const setCustom = async (text) => {
  const el = app.querySelector('textarea')
  await act(async () => { Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, text); el.dispatchEvent(new window.Event('input', { bubbles: true })) })
}
assert.deepEqual(await answerUserQuestion('task-1', { questionId: 'q1', action: 'cancel' }), { ok: false, error: '当前运行环境暂不支持提交选项，请重启应用以加载新版组件' })
await renderCard()
assert.ok(button('提交选择').disabled)
assert.ok(app.textContent.includes('推荐'))
await click(button('方案 A'))
assert.ok(button('提交选择').disabled)
await click(button('功能 X'))
await setCustom('额外说明')
assert.equal(button('提交选择').disabled, false)
await click(button('提交选择'))
assert.deepEqual(calls.pop(), ['task-1', { questionId: 'q1', action: 'submit', answers: [{ selected: ['方案 A'] }, { selected: ['功能 X'], custom: '额外说明' }] }])
assert.equal(submitted, 1)
await click(button('跳过 / 忽略'))
assert.deepEqual(calls.pop(), ['task-1', { questionId: 'q1', action: 'cancel' }])
assert.equal(submitted, 2)
result = { ok: false, error: '服务暂不可用' }
await click(button('提交选择'))
assert.equal(app.querySelector('[role="alert"]').textContent, '服务暂不可用')
assert.equal(button('方案 A').getAttribute('aria-checked'), 'true')
assert.equal(button('功能 X').getAttribute('aria-checked'), 'true')
assert.equal(app.querySelector('textarea').value, '额外说明')
await renderCard({ ...question, questionId: 'q2' })
assert.equal(button('提交选择').disabled, true)
assert.equal(button('方案 A').getAttribute('aria-checked'), 'false')
await click(button('方案 B'))
await setCustom('仅自定义')
assert.equal(button('提交选择').disabled, false)
result = { ok: true }
await click(button('提交选择'))
assert.deepEqual(calls.pop()[1].answers, [{ selected: ['方案 B'] }, { selected: [], custom: '仅自定义' }])

const action = { kind: 'ask_user', questionId: 'q1', title: '历史询问', questions: [{ question: '历史问题？', options: ['历史选项 A', '历史选项 B'] }] }
const turns = buildTurns([{ seq: 1, ts: 1, kind: 'status', type: 'agentdeck.action', data: { action } }])
assert.equal(turns[0].items[0].type, 'action')
const noop = () => {}
await act(async () => reactRoot.render(h(TurnTimeline, { task: { id: 'task-1', status: 'done' }, turns, activeNav: 0, following: true, onFollowLatest: noop, onNavigate: noop, onRewind: noop, logRef: React.createRef(), onScroll: noop })))
assert.ok(app.textContent.includes('选项询问'))
assert.ok(app.textContent.includes('历史询问'))
assert.ok(app.textContent.includes('历史问题？'))
assert.ok(app.textContent.includes('历史选项 A'))
await act(async () => reactRoot.unmount())
dom.window.close()
console.log('✅ UI ASK USER SMOKE PASSED')
