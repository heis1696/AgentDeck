#!/usr/bin/env node
/**
 * 创建区动效专项 smoke：creation-motion.css 静态契约 + 真实 App 挂载下的动态行为。
 *
 * 静态契约（读 CSS 文本）：
 * - 只作用创建区（选择器仅 .qc-* / .issue-home），无 filter、无循环动画（infinite）；
 * - 关键帧只动 opacity/transform（无布局属性动画、不改变布局）；
 * - 动画/过渡时长一律走 var(--duration-*) 令牌，字面毫秒（延迟）≤ 240ms；
 * - 无 forwards 残留；带 transform 的层级入场一律 fill-mode:backwards——
 *   模态内含 position:fixed 锚定下拉，transform 残留会劫持 fixed 包含块；
 * - prefers-reduced-motion 下动画/过渡/transform 全部硬关闭。
 *
 * 动态行为（esbuild 打包真实 App + ui-draft-bridge，jsdom 渲染）：
 * - Ctrl+N 快捷新建弹窗：遮罩/对话框/头/配置区/底部/输入区等入场选择器全部命中真实 DOM；
 * - 模式切换内容过渡：目标模式条件面板、团队会议表单挂载；
 * - 交接备注展开：aria-expanded 翻转 + 面板入场，收起后移除；
 * - 提交按钮 aria-busy 语义（忙碌反馈的挂载点）；
 * - 焦点落在输入框、草稿跨关闭/重开保留（动效不干扰键盘/焦点/草稿链路）。
 *
 * Run directly with: node scripts/smoke-ui-creation-motion.mjs
 * 刻意不注册进 package.json（共享文件不改动）；请领队按需并入 smoke:ui 串。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')

/* ---------------------------------------------------------------- 静态契约 */

const cssPath = path.join(root, 'src', 'renderer', 'src', 'polish', 'creation-motion.css')
const css = fs.readFileSync(cssPath, 'utf8')
assert.ok(css.length > 500, 'creation-motion.css carries the real motion system')

// 无循环装饰：任何 animation 都不允许 infinite
assert.ok(!/infinite/i.test(css), 'no looping decorations (infinite) allowed')

// 无大面积 filter：本区不用 filter 类特效
assert.ok(!/filter\s*:/.test(css), 'no filter effects in the creation area')

// 字面毫秒（层级入场的延迟步进）全部 ≤ 240ms
const msLiterals = [...css.matchAll(/(\d+(?:\.\d+)?)ms/g)].map((m) => Number(m[1]))
assert.ok(msLiterals.length > 0, 'CSS uses literal ms delays for the stagger steps')
assert.ok(msLiterals.every((ms) => ms >= 0 && ms <= 240), `all literal ms values stay within the 240ms budget: ${msLiterals.join(',')}`)

// 动画/过渡「时长」一律走令牌（不写死原始时长）；字面毫秒只允许出现在
// var(--duration-*) 之后的「延迟」位置（层级入场的步进延迟）
for (const decl of css.matchAll(/(animation|transition)\s*:\s*([^;{]+)/g)) {
  const prop = decl[1]
  const value = decl[2]
  if (prop === 'transition') {
    assert.ok(!/\d+(?:\.\d+)?(?:ms|s)\b/.test(value), `transition durations must use var(--duration-*) tokens: ${value.trim()}`)
    continue
  }
  for (const token of value.split(/\s+/).filter(Boolean)) {
    if (!/\d+(?:\.\d+)?(?:ms|s)\b/.test(token)) continue
    const before = value.slice(0, value.indexOf(token))
    assert.match(before, /var\(--duration-[\w-]*\)/, `animation literal time must sit after the var duration token (delay): ${value.trim()}`)
  }
}

// 关键帧只动 opacity/transform，禁止布局/尺寸类属性（入场不改变布局、不引发重排）
const LAYOUT_PROPS = /\b(?:margin|padding|width|height|min-width|min-height|max-width|max-height|top|right|bottom|left|position|display|flex|grid|gap)\s*:/
for (const frame of css.matchAll(/@keyframes\s+([\w-]+)\s*\{([^}]*)\}/g)) {
  assert.ok(!LAYOUT_PROPS.test(frame[2]), `@keyframes ${frame[1]} must only animate opacity/transform`)
}

// 选择器只落在创建区：.qc-*（快捷新建弹窗）或 .issue-home（首页创建区）
const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
let depth = 0
let buffer = ''
for (const char of stripped) {
  if (char === '{') {
    if (depth === 0) {
      const selector = buffer.trim()
      if (selector && !selector.startsWith('@media') && !selector.startsWith('@keyframes')) {
        for (const part of selector.split(',')) {
          const head = part.trim()
          assert.ok(head.startsWith('.qc-') || head.startsWith('.issue-home'), `selector must stay inside the creation area: ${head}`)
        }
      }
    }
    depth++
    buffer = ''
  } else if (char === '}') {
    depth--
    buffer = ''
  } else {
    buffer += char
  }
}

// prefers-reduced-motion：本区动画/过渡/transform 硬关闭
const reducedIndex = css.indexOf('@media (prefers-reduced-motion: reduce)')
assert.ok(reducedIndex >= 0, 'prefers-reduced-motion block exists')
const reducedBody = css.slice(reducedIndex, css.indexOf('}', reducedIndex) + 1)
assert.match(reducedBody, /animation\s*:\s*none\s*!important/, 'reduced motion kills animations')
assert.match(reducedBody, /transition\s*:\s*none\s*!important/, 'reduced motion kills transitions')
assert.match(reducedBody, /transform\s*:\s*none\s*!important/, 'reduced motion kills transforms (incl. busy spin)')

// 无 forwards 残留：入场动画结束即卸样式（fixed 锚定下拉不受 matrix 残留劫持）
assert.ok(!/forwards/.test(css.replace(/\/\*[\s\S]*?\*\//g, '')), 'no fill-mode forwards (no lingering transform residue)')

// 带 transform 的层级入场（qcm-rise*）必须以 backwards 填充延迟段
for (const decl of css.matchAll(/animation\s*:\s*(qcm-rise[\w-]*)[^;{]*/g)) {
  assert.match(decl[0], /backwards/, `qcm-rise entrances must use fill-mode backwards: ${decl[0].trim()}`)
}

// 对话框契约：只淡入（qcm-fade），且 qcm-fade 关键帧本身不含 transform——
// 模态内含 position:fixed 锚定下拉，transform 会劫持 fixed 包含块
assert.match(css, /\.qc-dialog\s*\{[^}]*animation\s*:\s*qcm-fade\b/, 'dialog entrance is fade-only (no transform on fixed-menu ancestor)')
const fadeFrame = css.match(/@keyframes\s+qcm-fade\s*\{([^}]*)\}/)
assert.ok(fadeFrame && !/transform/.test(fadeFrame[1]), 'qcm-fade keyframe animates opacity only')

/* ---------------------------------------------------------------- 动态行为 */

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = () => ({ matches: false, media: '', onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false } })
window.Element.prototype.getClientRects = function () { return [{ x: 0, y: 0, width: 240, height: 28, top: 0, left: 0, right: 240, bottom: 28 }] }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub

const outfile = path.join(root, 'out', 'smoke-ui-creation-motion.cjs')
const shikiStub = path.join(root, 'scripts', 'fixtures', 'shiki-stub.ts')
await build({
  entryPoints: [path.join(root, 'scripts', 'fixtures', 'ui-batch-a-harness.tsx')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  plugins: [
    { name: 'stub-shiki', setup(build) { build.onResolve({ filter: /^shiki(\/|$)/ }, () => ({ path: shikiStub })) } }
  ],
  logLevel: 'silent'
})

const { act, createElement, createRoot, App, ui } = await import(pathToFileURL(outfile).href)
const container = document.getElementById('app')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const query = (selector) => container.querySelector(selector)
const all = (selector) => [...container.querySelectorAll(selector)]
const click = (node) => act(async () => { node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); await sleep(20) })
const input = async (node, value) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(node instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype, 'value').set
  setter.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
  await sleep(20)
})
const tab = (label) => all('.qc-head .workspace-types button').find((button) => button.textContent.includes(label))

ui.reset()
let appRoot = null
await act(async () => { appRoot = createRoot(container); appRoot.render(createElement(App)); await sleep(100) })
// Ctrl+N 真实路径：从非 issues 视图打开（看板），焦点应落在弹窗输入框
await act(async () => { ui.navigate('board'); await sleep(60) })

// 快捷新建弹窗：每个入场选择器都命中真实 DOM（选择器与 TSX 类名不脱节）
await act(async () => { ui.quickCreate.open(); await sleep(80) })
assert.ok(query('.qc-overlay'), 'quick create overlay mounts')
assert.ok(query('.qc-overlay > .qc-dialog'), 'dialog mounts inside the soft mask')
assert.ok(query('.qc-head'), 'modal header row mounts')
assert.ok(query('.qc-head .workspace-types button.active'), 'kind tabs mount with an active pill')
assert.ok(query('.qc-head .qc-close-btn'), 'close button mounts')
assert.ok(query('.qc-composer .workspace-prompt'), 'composer textarea mounts')
assert.ok(query('.qc-composer .qc-suggest-row .suggest-chip'), 'suggestion chips mount (empty draft)')
assert.ok(query('.qc-body > .qc-config-grid'), 'config grid mounts')
assert.ok(query('.qc-body > .qc-config-grid .agent-picker-trigger'), 'agent picker mounts')
assert.ok(query('.qc-body > .qc-context-strip .qc-mini-pill'), 'context pills mount')
assert.ok(query('.qc-body > .qc-context-strip .qc-handoff-pill'), 'handoff pill mounts')
assert.ok(query('.qc-body > .qc-trigger-line'), 'trigger preview line mounts once agents load')
assert.ok(query('.qc-modal-form .qc-foot .qc-actions .btn'), 'footer actions mount')
assert.ok(query('.qc-submit-btn'), 'submit button mounts')

// 打开即聚焦输入框（键盘/焦点链路不受动效影响）
assert.equal(document.activeElement?.classList.contains('workspace-prompt'), true, 'composer keeps focus after entrance')

// 草稿保留 + 模式切换内容过渡：目标模式条件面板挂载，输入不丢
await input(query('.qc-composer .workspace-prompt'), '保留草稿 123')
await click(tab('目标模式'))
assert.equal(query('.qc-composer .workspace-prompt')?.value, '保留草稿 123', 'kind switch keeps the draft')
assert.ok(query('.qc-body > .qc-mode-panel'), 'goal conditions panel transitions in')

// 团队会议：会议表单整体入场
await click(tab('团队会议'))
assert.ok(query('.qc-modal-form .mc'), 'meeting form mounts inside the quick create modal')

// 切回普通任务：交接备注展开/收起（aria-expanded + 面板入场）
await click(tab('任务'))
assert.equal(query('.qc-handoff-pill')?.getAttribute('aria-expanded'), 'false', 'handoff toggle starts collapsed')
await click(query('.qc-handoff-pill'))
assert.equal(query('.qc-handoff-pill')?.getAttribute('aria-expanded'), 'true', 'handoff toggle expands')
assert.ok(query('.qc-body > .handoff-input'), 'handoff textarea enters softly')
await click(query('.qc-handoff-pill'))
assert.equal(query('.qc-body > .handoff-input'), null, 'handoff textarea unmounts on collapse')

// 提交按钮 busy 语义挂载点（忙碌反馈的光标/动画钩子）
assert.equal(query('.qc-submit-btn')?.getAttribute('aria-busy'), null, 'submit button is not busy while idle')

// Escape 关闭（模态层链路不受动效影响），重开后草稿仍在
await act(async () => { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await sleep(30) })
assert.equal(query('.qc-overlay'), null, 'Escape closes the modal')
await act(async () => { ui.navigate('issues'); await sleep(60) })

// 首页创建区：每个入场/反馈选择器都命中真实 DOM
assert.ok(query('.issue-home .workspace-card'), 'issue home creation card exists')
assert.ok(query('.issue-home .workspace-types button.active'), 'home kind tabs mount with an active pill')
assert.ok(query('.issue-home .workspace-card .suggest-chip'), 'home suggestion chips mount')
assert.ok(query('.issue-home .workspace-card .agent-picker-trigger'), 'home agent picker mounts')
assert.ok(query('.issue-home .workspace-card .workspace-prompt'), 'home composer mounts')
assert.ok(query('.issue-home .workspace-actions .btn.primary'), 'home submit button mounts')
assert.equal(query('.issue-home .workspace-actions .btn.primary')?.getAttribute('aria-busy'), null, 'home submit button is not busy while idle')
assert.ok(query('.issue-home .trigger-preview'), 'home trigger preview mounts once agents load')
assert.equal(query('.issue-home .handoff-toggle')?.getAttribute('aria-expanded'), 'false', 'home handoff toggle starts collapsed')
await click(query('.issue-home .handoff-toggle'))
assert.equal(query('.issue-home .handoff-toggle')?.getAttribute('aria-expanded'), 'true', 'home handoff toggle expands')
assert.ok(query('.issue-home .handoff-zone .handoff-input'), 'home handoff textarea mounts')

// 重开弹窗：草稿跨关闭/重开保留（入场动画重放不影响草稿）
await act(async () => { ui.quickCreate.open(); await sleep(40) })
assert.equal(query('.qc-composer .workspace-prompt')?.value, '保留草稿 123', 'draft survives close and reopen')

console.log('CREATION MOTION SMOKE PASSED: scoped selectors, no loops/filters/layout-props, token-only durations, 240ms budget, reduced-motion hard-off, no forwards residue, fade-only dialog, layered entrance DOM coverage, goal & meeting content transitions, handoff expand/collapse, busy hooks, focus + draft + Escape unaffected')
await act(async () => appRoot.unmount())
dom.window.close()
