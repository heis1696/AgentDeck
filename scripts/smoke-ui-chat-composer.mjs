// Real composer DOM with delayed workspace and task replies. Run with node scripts/smoke-ui-chat-composer.mjs.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<div id="app"></div><button id="outside">outside</button>', {
  url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only'
})
const { window } = dom
const { document } = window
window.IS_REACT_ACT_ENVIRONMENT = true
window.MessageChannel = class {
  port1 = { onmessage: null }
  port2 = { postMessage: () => window.setTimeout(() => this.port1.onmessage?.(), 0) }
}
const calls = []
let accept
let loadRoot
let loadNested
let goalOpened = 0
const entries = (...items) => ({ ok: true, entries: items.map(([kind, name]) => ({ kind, name })) })
window.agentdeck = {
  workspace: {
    listEntries: (_, subdir) => new Promise((resolve) => {
      if (subdir === 'docs') loadNested = resolve
      else loadRoot = resolve
    })
  },
  tasks: {
    followUp: (_, content) => new Promise((resolve) => { calls.push(['send', content]); accept = resolve }),
    enqueueFollowUp: async (_, { content }) => { calls.push(['queue', content]); return { ok: true } },
    sendFollowUpNow: async (_, { content }) => { calls.push(['immediate', content]); return { ok: true } }
  }
}

const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createElement, act } from 'react'
    import { createRoot } from 'react-dom/client'
    import { TaskComposer } from './src/renderer/src/components/task/TaskComposer'
    window.harness = { createElement, act, createRoot, TaskComposer }
  ` },
  bundle: true, write: false, jsx: 'automatic', platform: 'browser', format: 'iife'
})
window.eval(outputFiles[0].text)
const { createElement, act, createRoot, TaskComposer } = window.harness
const root = createRoot(document.querySelector('#app'))
const props = {
  rootId: 'composer-task', rootWorkdir: 'workspace', rootStatus: 'done', rootBackend: 'codex', rootSessionId: 'session',
  rootPendingFollowUps: [], rootHasPendingQuestion: false, rootHasHandoff: false,
  agents: [], skills: [{ name: 'draft-skill', description: '测试技能' }],
  onSentFollowUp() {}, onRefreshEvents() {}, onOpenGoalCreate() { goalOpened++ }, onOpenMeeting() {}, onOpenFork() {}
}
const render = (patch) => act(async () => root.render(createElement(TaskComposer, { ...props, ...patch })))
const input = () => document.querySelector('.chat-composer textarea')
const menu = () => document.querySelector('.chat-composer [role="listbox"]')
const tool = (text) => [...document.querySelectorAll('.chat-composer-tools button')].find((button) => button.textContent.includes(text))
const option = (text) => [...menu().querySelectorAll('[role="option"]')].find((row) => row.textContent.includes(text))
const click = (node) => act(async () => node.click())
const pick = (node) => act(async () => node.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true })))
const key = (value, mods) => act(async () => input().dispatchEvent(new window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...mods })))
const type = (value, caret = value.length) => act(async () => {
  const el = input()
  el.focus()
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value)
  el.setSelectionRange(caret, caret)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const compose = (phase) => act(async () => input().dispatchEvent(new window.CompositionEvent(`composition${phase}`, { bubbles: true })))

try {
  await render()
  assert.match(document.getElementById(input().getAttribute('aria-describedby')).textContent, /Enter.*换行/)
  await type('/draft')
  assert.ok(option('/draft-skill'))
  await key('Escape')
  assert.equal(input().value, '/draft')
  assert.equal(menu(), null)
  await type('/draf')
  await pick(document.querySelector('#outside'))
  assert.equal(input().value, '/draf')
  assert.equal(menu(), null)

  await type('保留这段草稿')
  await click(tool('技能'))
  await pick(option('/goal'))
  assert.equal(goalOpened, 1)
  assert.equal(input().value, '保留这段草稿')
  await click(tool('技能'))
  await pick(option('/draft-skill'))
  assert.equal(input().value, '/draft-skill 保留这段草稿')
  await key('Enter', { repeat: true })
  assert.equal(calls.length, 0)

  await type('前文 后文', 2)
  await click(tool('文件'))
  assert.equal(input().value, '前文 后文')
  await key('Enter')
  assert.equal(calls.length, 0)
  await act(async () => loadRoot(entries(['dir', 'docs'])))
  await key('Enter')
  assert.equal(input().value, '前文 后文')
  await act(async () => loadNested(entries(['file', 'guide.md'])))
  await key('Enter')
  assert.equal(input().value, '前文 @docs/guide.md 后文')
  await type('@do-old 后文', 3)
  assert.ok(option('docs'))
  await act(async () => loadRoot(entries(['dir', 'docs'], ['file', 'download.ts'])))
  assert.ok(option('download.ts'))
  await key('Enter')
  assert.equal(input().value, '@docs/ 后文')
  await type('@docs/gui 后文', 9)
  await key('Tab')
  assert.equal(input().value, '@docs/guide.md 后文')

  await type('先发送')
  await key('Enter')
  assert.deepEqual(calls, [['send', '先发送']])
  await type('新草稿 @doc')
  assert.ok(option('docs'))
  await act(async () => accept({ ok: true }))
  assert.equal(input().value, '新草稿 @doc')
  assert.ok(option('docs'))
  await key('Escape')

  await type('历史浏览草稿', 0)
  await key('ArrowUp')
  assert.equal(input().value, '先发送')
  await key('ArrowDown')
  assert.equal(input().value, '历史浏览草稿')
  await compose('start')
  await key('Enter')
  await compose('end')
  await key('Enter', { isComposing: true })
  await key('Enter', { keyCode: 229 })
  await key('Enter', { ctrlKey: true })
  await key('Enter', { altKey: true })
  await key('Enter', { shiftKey: true })
  assert.equal(calls.length, 1)
  assert.equal(input().value, '历史浏览草稿')

  await render({ rootStatus: 'running' })
  await key('Enter')
  assert.deepEqual(calls.at(-1), ['queue', '历史浏览草稿'])
  await type('立即追问')
  await key('Enter', { metaKey: true })
  assert.deepEqual(calls.at(-1), ['immediate', '立即追问'])
  await render({ rootStatus: 'running', rootBackend: 'dsh' })
  await type('门禁草稿')
  await key('Enter', { ctrlKey: true })
  await render({ rootStatus: 'queued' })
  await key('Enter', { ctrlKey: true })
  assert.equal(calls.length, 3)
  assert.equal(input().value, '门禁草稿')
  console.log('✓ Chat composer preserves drafts, completion, IME, history and send gates')
} finally {
  await act(async () => root.unmount())
  window.close()
}
