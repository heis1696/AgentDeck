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
    import { createElement, act, useRef, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { TaskComposer } from './src/renderer/src/components/task/TaskComposer'
    import { useFileReferenceMenu } from './src/renderer/src/hooks/useFileReferenceMenu'
    import { ToastHost } from './src/renderer/src/ui/Toasts'
    // @ 引用补全探针：直接驱动 useFileReferenceMenu（WorkspaceView 同款状态机）
    function RefMenuProbe() {
      const textareaRef = useRef(null)
      const [value, setValue] = useState('')
      const menu = useFileReferenceMenu({ workdir: 'workspace', textareaRef })
      window.harness.refMenu = {
        set(next, caret) { setValue(next); menu.onTextChange(next, caret) },
        pick(item) {
          const result = menu.pick(item, value)
          if (result) setValue(result.value)
          return result
        },
        items: menu.items,
        open: menu.open
      }
      return <textarea ref={textareaRef} value={value} data-ref-menu-probe="true" onChange={(event) => { setValue(event.target.value); menu.onTextChange(event.target.value, event.currentTarget.selectionStart) }} />
    }
    window.harness = { createElement, act, createRoot, TaskComposer, ToastHost, RefMenuProbe }
  ` },
  bundle: true, write: false, jsx: 'automatic', platform: 'browser', format: 'iife'
})
window.eval(outputFiles[0].text)
const { createElement, act, createRoot, TaskComposer, ToastHost, RefMenuProbe } = window.harness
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

  // 回归（点击瞬间任务已被拉起）：直发被主进程以 task_busy 拒绝 → 顺势加入待发送队列，内容不丢不重发
  const toastHost = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => toastHost.render(createElement(ToastHost)))
  await render({ rootStatus: 'done' })
  await type('竞态消息')
  const sendsBefore = calls.filter(([kind]) => kind === 'send').length
  const sendButton = [...document.querySelectorAll('.followup-row button')].find((node) => node.textContent.trim() === '发送')
  await click(sendButton)
  assert.deepEqual(calls.at(-1), ['send', '竞态消息'])
  await act(async () => accept({ ok: false, code: 'task_busy', error: '任务正在运行（长时间无输出时可先「停止」再「重新运行」）' }))
  assert.deepEqual(calls.at(-1), ['queue', '竞态消息'])
  assert.equal(input().value, '')
  assert.ok(document.body.textContent.includes('任务已在执行，该追问已加入待发送队列'), 'task_busy 兜底入队给出提示（修复前只有「发送失败」）')
  assert.equal(calls.filter(([kind]) => kind === 'send').length, sendsBefore + 1, '竞态消息只直发一次，不重复发送')

  // 回归（@ 片段中间选中文件）：整段替换 @ 片段，不留后半截字符（对齐 useComposerFilePicker）
  const probeRoot = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => probeRoot.render(createElement(RefMenuProbe)))
  const probeArea = () => document.querySelector('[data-ref-menu-probe]')
  await act(async () => window.harness.refMenu.set('@docs/gui 尾巴', 7))
  await act(async () => loadNested(entries(['file', 'guide.md'])))
  const probeItem = window.harness.refMenu.items[0]
  assert.ok(probeItem?.path === 'docs/guide.md', '探针候选列表就位')
  probeArea().setSelectionRange(7, 7)
  let picked
  await act(async () => { picked = window.harness.refMenu.pick(probeItem) })
  assert.equal(picked?.value, '@docs/guide.md 尾巴', '光标在 @ 片段中间：后半截被一起替换（修复前残留「i」）')
  assert.equal(picked?.caret, '@docs/guide.md'.length, '落点在插入文本之后')
  assert.equal(probeArea().value, '@docs/guide.md 尾巴', '受控输入框与返回值一致')
  await act(async () => probeRoot.unmount())
  await act(async () => toastHost.unmount())
  console.log('✓ Chat composer preserves drafts, completion, IME, history and send gates')
} finally {
  await act(async () => root.unmount())
  window.close()
}
