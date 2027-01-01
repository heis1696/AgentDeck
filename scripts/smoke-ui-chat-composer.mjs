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
// —— 性能探针：ResizeObserver 构建计数 + scrollHeight 读取计数 + 子组件重渲染探针 ——
let roConstructed = 0
window.ResizeObserver = class ResizeObserverCountingStub {
  constructor() { roConstructed++ }
  observe() {} unobserve() {} disconnect() {}
}
const htmlTextAreaProto = window.HTMLTextAreaElement.prototype
const scrollHeightDesc = [htmlTextAreaProto, window.HTMLElement.prototype, window.Element.prototype]
  .map((proto) => Object.getOwnPropertyDescriptor(proto, 'scrollHeight'))
  .find(Boolean)
let scrollHeightReads = 0
Object.defineProperty(htmlTextAreaProto, 'scrollHeight', {
  configurable: true,
  get() {
    scrollHeightReads++
    return scrollHeightDesc ? scrollHeightDesc.get.call(this) : 0
  }
})
const probeCounts = {}
window.__composerProbe = (name) => { probeCounts[name] = (probeCounts[name] ?? 0) + 1 }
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
  plugins: [{
    name: 'render-probe',
    // 生产代码零测试探针：重渲染计数只在 smoke 的 bundle 里注入（给目标组件包一层计数壳）
    setup(build) {
      const wrap = (file, find, replaceWith, innerName, exportName, probeName) => build.onLoad({ filter: new RegExp(`${file.replace('.', '\\.')}$`) }, async (args) => {
        const fs = await import('node:fs')
        const path = await import('node:path')
        const source = await fs.promises.readFile(args.path, 'utf8')
        if (!source.includes(find)) {
          throw new Error(`render-probe: ${file} 里找不到「${find}」，组件签名变了请同步插件`)
        }
        const patched = source.replace(find, replaceWith)
          // 计数壳本身也要 memo：否则普通函数壳会顶替原 memo 挡住的重渲染，反而制造性能回退
          // memo() 的产物是对象不可直接调用，统一走 createElement（组件是函数或 memo 对象都成立）
          + `\nimport { memo as __probeMemo, createElement as __probeCe } from 'react'\nexport const ${exportName} = __probeMemo(function ${exportName}Probe(props) { window.__composerProbe?.(${JSON.stringify(probeName)}); return __probeCe(${innerName}, props) })\n`
        return { contents: patched, loader: 'tsx', resolveDir: path.dirname(args.path) }
      })
      wrap('ContextWindowMonitor.tsx', 'export function ContextWindowTrigger(', 'function ContextWindowTriggerInner(', 'ContextWindowTriggerInner', 'ContextWindowTrigger', 'context-trigger')
      wrap('PendingFollowUpTray.tsx', 'export const PendingFollowUpTray = memo(', 'const PendingFollowUpTrayInner = memo(', 'PendingFollowUpTrayInner', 'PendingFollowUpTray', 'tray')
    }
  }],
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
const typeOn = (el, value, caret = value.length) => act(async () => {
  el.focus()
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value)
  el.setSelectionRange(caret, caret)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const type = (value, caret = value.length) => typeOn(input(), value, caret)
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
  assert.equal(calls.length, 4)
  assert.equal(input().value, '')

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
  // —— 按键路径减负回归：连续输入不重建 ResizeObserver、最多测量一次、ContextWindowTrigger 与托盘不重渲染 ——
  await render({ rootStatus: 'done', rootPendingFollowUps: [{ id: 'p1', content: '排队草稿', createdAt: 0 }], rootContextUsage: { usedTokens: 1024, maxTokens: 100000 } })
  assert.ok(document.body.textContent.includes('排队草稿'), '托盘已挂载，供重渲染探针观测')
  const roBeforeTyping = roConstructed
  const readsBeforeTyping = scrollHeightReads
  const probeBeforeTyping = { ...probeCounts }
  await type('性能探针一')
  await type('性能探针一二')
  assert.equal(roConstructed, roBeforeTyping, '连续输入不重建 ResizeObserver（挂载时建一次）')
  assert.equal(scrollHeightReads - readsBeforeTyping, 2, '回退路径每次按键最多测量一次（jsdom 恒 0 行高走量高路径）')
  assert.equal((probeCounts['context-trigger'] ?? 0) - (probeBeforeTyping['context-trigger'] ?? 0), 0, '输入文字时 ContextWindowTrigger 不重渲染')
  assert.equal((probeCounts['tray'] ?? 0) - (probeBeforeTyping['tray'] ?? 0), 0, '输入文字时待发送托盘不重渲染')

  // —— field-sizing 假支持环境：可调 computed 样式（lineHeight / minHeight / maxHeight / boxSizing） ——
  const fsProbeStyles = {}
  const shimFieldSizing = () => {
    window.CSS = window.CSS ?? {}
    window.CSS.supports = (prop, value) => prop === 'field-sizing' && value === 'content'
    const origGetComputedStyle = window.getComputedStyle.bind(window)
    window.getComputedStyle = (el, pseudo) => {
      const cs = origGetComputedStyle(el, pseudo)
      if (!(el instanceof window.HTMLTextAreaElement)) return cs
      return new Proxy(cs, {
        get(target, prop) {
          if (prop in fsProbeStyles) return fsProbeStyles[prop]
          const value = Reflect.get(target, prop)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
    }
    return () => {
      window.getComputedStyle = origGetComputedStyle
      delete window.CSS.supports
    }
  }
  const mountFsComposer = async (rootId) => {
    const host = document.body.appendChild(document.createElement('div'))
    const rootHandle = createRoot(host)
    // 独立 rootId：避免与主 composer 共享草稿槽，主 composer 随键入重渲染污染读数
    await act(async () => rootHandle.render(createElement(TaskComposer, { ...props, rootId, rootPendingFollowUps: [], rootContextUsage: undefined })))
    const el = () => host.querySelector('textarea')
    const cleanup = async () => {
      await act(async () => rootHandle.unmount())
      host.remove()
    }
    return { el, cleanup }
  }

  // —— 追问 1：field-sizing 支持但行高不可确定（line-height: normal）时必须真正落到量高回退 ——
  let restore = shimFieldSizing()
  fsProbeStyles.lineHeight = 'normal'
  const roBeforeNormal = roConstructed
  let fs = await mountFsComposer('fs-normal-lh')
  try {
    // 等挂载兜底的下一帧测量落地，再取读数基线（否则它会算进键入增量）
    await act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)))
    assert.equal(roConstructed, roBeforeNormal + 1, '行高不可确定时回退路径照常挂 ResizeObserver（挂载时建一次）')
    const readsBefore = scrollHeightReads
    await typeOn(fs.el(), '行高不明草稿')
    await typeOn(fs.el(), '行高不明草稿二')
    assert.equal(scrollHeightReads - readsBefore, 2, 'field-sizing 支持但 line-height 不可解析时落到量高回退（按键仍有测量）')
    assert.equal(fs.el().style.height, '', '回退路径在 jsdom 不写错误内联高度')
  } finally {
    await fs.cleanup()
    restore()
    fsProbeStyles.lineHeight = undefined
  }

  // —— 追问 2/3：field-sizing 接管，上限取选项与样式表较小者，下限用 lh 表达并叠样式表 min-height ——
  restore = shimFieldSizing()
  Object.assign(fsProbeStyles, { lineHeight: '20px', minHeight: '112px', maxHeight: '136px', boxSizing: 'border-box', paddingTop: '0px', paddingBottom: '0px', borderTopWidth: '0px', borderBottomWidth: '0px' })
  fs = await mountFsComposer('fs-cap-lh')
  try {
    // jsdom 会丢弃未知的 CSS 属性，field-sizing 内联值观察不到；改用该路径的旁证断言
    assert.equal(fs.el().style.minHeight, 'max(112px, calc(2lh))', '下限用 lh 表达（字号运行中变化浏览器实时解析），并与样式表 min-height 取大者')
    assert.equal(fs.el().style.maxHeight, '136px', '上限取选项(240)与样式表(136=矮窗口 34vh)较小者')
    const readsBeforeFs = scrollHeightReads
    await typeOn(fs.el(), '字段尺寸草稿')
    await typeOn(fs.el(), '字段尺寸草稿二')
    assert.equal(scrollHeightReads, readsBeforeFs, 'field-sizing 支持时按键不读 scrollHeight')
    assert.equal(fs.el().style.height, '', 'field-sizing 路径不写内联 height')
    // 窗口变化：34vh 上限与媒体查询 min-height 变体都要跟着重算（resize 事件重读样式表）
    fsProbeStyles.maxHeight = '240px'
    fsProbeStyles.minHeight = '128px'
    await act(async () => window.dispatchEvent(new window.Event('resize')))
    assert.equal(fs.el().style.maxHeight, '240px', '窗口变化后重读样式表上限，不再被旧的 136px 压住')
    assert.equal(fs.el().style.minHeight, 'max(128px, calc(2lh))', '窗口变化后样式表 min-height 变体（128px）同步生效')
  } finally {
    await fs.cleanup()
    restore()
    for (const key of Object.keys(fsProbeStyles)) fsProbeStyles[key] = undefined
  }
  // 收尾：shims 全部还原后主 composer（回退路径）按键仍恰好一次测量
  const readsFinal = scrollHeightReads
  await type('回退路径收尾')
  assert.equal(scrollHeightReads - readsFinal, 1, '切回回退路径后按键恢复每次最多测量一次')

  console.log('✓ Chat composer preserves drafts, completion, IME, history and send gates')
} finally {
  await act(async () => root.unmount())
  window.close()
}
// JSDOM/react-dom 打扫后进程可能不退出：显式结束（断言失败时异常先抛出、以非零码退出）
process.exit(0)
