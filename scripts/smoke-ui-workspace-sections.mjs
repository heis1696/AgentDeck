#!/usr/bin/env node
/**
 * scripts/smoke-ui-workspace-sections.mjs — 工作区页双页签（项目工作区 / 全局规则）交互冒烟
 *
 * 只驱动真实组件（jsdom + react-dom/client），不改写组件内部判定：
 *   WorkspacesView         —— 顶部「项目工作区 / 全局规则」分区页签拆分：
 *                               1. 默认落「项目工作区」页签；页签 tablist/tab 语义与生效条数徽标
 *                                  （只数 enabled，不含停用）；
 *                               2. 无当前目录也可直接进入全局页签（全局 CRUD 面板照常可用）；
 *                               3. 项目面板「前往『全局规则』页签管理」入口直接切页签（不再滚动页面）；
 *                               4. 页签往返：项目侧 rules/memory 上下文保留（App 受控 tab 语义）、
 *                                  两侧草稿编辑器保留（脏编辑保护）；
 *                               5. 项目侧目录改为位于顶部页签与规则/记忆面板之间的下拉选择器（无左侧独立列）：
 *                                  展开/切换/移除/取消默认、Escape 与外点关闭、键盘导航、
 *                                  项目规则启停与全局规则单项目屏蔽回调照旧；
 *                               6. 键盘左右方向键在页签间移动焦点并激活（roving tabindex）。
 *   workspace-sections.css / foundation.css —— 静态断言：隐藏分区 display:none 撤出布局、单列无左侧目录栏、全局列表自然展开不设 max-height 截断、无外层双壳。
 *
 * 运行：node scripts/smoke-ui-workspace-sections.mjs
 * 注意：独立脚本，需领队注册进 package.json（smoke:all:serial / smoke:ui 链）后才进自动选测。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true, runScripts: 'outside-only' })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent']) globalThis[key] = window[key]
globalThis.window = window
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }

// ---- 假 preload 桥（api.ts 在模块求值期捕获 window.agentdeck，必须先于 bundle import 落位）----
const CURRENT_DIR = 'C:\\Projects\\AgentDeck'
const OTHER_DIR = 'C:\\Work\\sandbox-repo'
const now = Date.now()
const rule = (id, title, enabled, target = 'all') => ({ id, title, content: `${title}：硬约束正文。`, enabled, target, createdAt: now, updatedAt: now })
const rulesState = {
  globalRules: [
    rule('g-test', '交付前运行测试', true),
    rule('g-leader', '汇总前先自检', true, 'leader'),
    rule('g-off', '已停用的旧规则', false)
  ],
  workspaceRules: [rule('w-only', '本仓库禁止改 package.json', true)],
  mutedGlobalIds: []
}
const calls = { choose: [], remove: [], pick: 0, changed: 0, setEnabled: [], setMuted: [] }
window.agentdeck = {
  platform: 'win32',
  openPath: async () => {},
  notify: () => {},
  workspace: {
    gitSummary: async () => ({ ok: false, code: 'not-a-repo' }),
    rulesList: async (dir) => ({
      ok: true,
      workspaceRoot: dir || undefined,
      globalRules: rulesState.globalRules,
      workspaceRules: dir ? rulesState.workspaceRules : [],
      mutedGlobalIds: rulesState.mutedGlobalIds
    }),
    memoryList: async (dir) => ({ ok: true, workspaceRoot: dir, entries: [] }),
    rulesUpsert: async () => ({ ok: true }),
    rulesDelete: async () => ({ ok: true }),
    rulesSetEnabled: async (dir, scope, id, enabled) => { calls.setEnabled.push([dir, scope, id, enabled]); return { ok: true } },
    rulesSetGlobalMuted: async (dir, id, muted) => { calls.setMuted.push([dir, id, muted]); return { ok: true } },
    rulesOpenDir: async () => ({ ok: true }),
    memoryOpenDir: async () => ({ ok: true })
  }
}

const outfile = path.join(root, 'out/smoke-ui-workspace-sections.cjs')
await build({
  stdin: {
    contents: [
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { WorkspacesView } from './src/renderer/src/components/WorkspacesView'"
    ].join('\n'),
    resolveDir: root,
    loader: 'tsx'
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
  logLevel: 'silent'
})

const { act, createElement, createRoot, WorkspacesView } = await import(pathToFileURL(outfile).href)

let failures = 0
const ok = (condition, label) => {
  console.log(`  ${condition ? '✓' : '✗'} ${label}`)
  if (!condition) { failures++; process.exitCode = 1 }
}
const section = (title) => console.log(`\n── ${title}`)

// ---- 渲染宿主：WorkspacesView 的 tab 由宿主受控（同 App → ui.openWorkspaces 的数据流）----
const hostState = { dir: CURRENT_DIR, tab: 'rules', recent: [OTHER_DIR, CURRENT_DIR] }
const host = document.getElementById('app')
let reactRoot
await act(async () => { reactRoot = createRoot(host) })
const renderHost = async () => {
  await act(async () => {
    reactRoot.render(createElement(WorkspacesView, {
      dir: hostState.dir,
      recent: hostState.recent,
      tab: hostState.tab,
      onTab: (tab) => { hostState.tab = tab },
      onChoose: (dir) => calls.choose.push(dir),
      onPick: () => { calls.pick += 1 },
      onRemoveRecent: (dir) => calls.remove.push(dir),
      onChanged: () => { calls.changed += 1 }
    }))
  })
}
const settle = async (rounds = 4) => {
  await act(async () => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
}
const click = async (node, label) => act(async () => {
  assert.ok(node, `click target exists${label ? `: ${label}` : ''}`)
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
const pressKey = async (node, key) => act(async () => {
  assert.ok(node, `key target exists: ${key}`)
  node.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
})
const setInput = async (el, value) => act(async () => {
  assert.ok(el, 'input element exists')
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const all = (selector, scope = document) => [...scope.querySelectorAll(selector)]
const byText = (selector, text, scope = document) => all(selector, scope).find((el) => el.textContent.includes(text))
const panelProject = () => document.getElementById('ws-section-panel-project')
const panelGlobal = () => document.getElementById('ws-section-panel-global')
const tabProject = () => document.getElementById('ws-section-tab-project')
const tabGlobal = () => document.getElementById('ws-section-tab-global')
const fieldInput = (scope, label) => all('.wm-editor label', scope).find((el) => el.textContent.includes(label))?.querySelector('input, textarea')

const pickerTrigger = () => panelProject()?.querySelector('.ws-picker-trigger')
const pickerMenu = () => document.getElementById('ws-picker-menu')
const tabsBar = () => document.querySelector('.ws-section-tabs')

await renderHost()
await settle()

section('S1 默认结构：项目页签默认激活，全局页签带生效条数徽标，目录为页签与记忆面板之间的下拉框')
ok(tabsBar()?.getAttribute('role') === 'tablist', '顶部渲染 role=tablist 分区页签')
ok(all('.ws-section-tabs [role="tab"]').length === 2, '恰好两个分区页签（项目工作区 / 全局规则）')
ok(tabProject()?.getAttribute('aria-selected') === 'true', '默认激活「项目工作区」页签')
ok(tabGlobal()?.getAttribute('aria-selected') === 'false', '「全局规则」页签默认未激活')
ok(panelProject()?.hidden === false && panelGlobal()?.hidden === true, '初始只见项目分区，全局分区整块隐藏')
ok(tabProject()?.tabIndex === 0 && tabGlobal()?.tabIndex === -1, 'roving tabindex：激活页签可 Tab 聚焦，未激活移出 Tab 序')
ok(tabGlobal()?.querySelector('.ws-section-tab-count')?.textContent === '2', '全局页签徽标=生效条数 2（3 条全局规则中 1 条停用不计入）')
ok(byText('#ws-section-panel-global .ws-hub-default-tag', '2 条生效'), '全局分区头仍标注「2 条生效」')
ok(document.querySelector('.ws-hub-rail') === null, '已移除左侧独立工作区目录列（无 .ws-hub-rail）')
const triggerNode = pickerTrigger()
const panelNode = panelProject()?.querySelector('.wm-panel')
ok(Boolean(triggerNode) && triggerNode.getAttribute('aria-expanded') === 'false' && pickerMenu() === null, '工作区目录收敛为下拉框，默认收起')
ok(
  Boolean(tabsBar() && triggerNode && panelNode)
    && Boolean(tabsBar().compareDocumentPosition(triggerNode) & window.Node.DOCUMENT_POSITION_FOLLOWING)
    && Boolean(triggerNode.compareDocumentPosition(panelNode) & window.Node.DOCUMENT_POSITION_FOLLOWING),
  '工作区下拉框位于顶部「项目工作区 / 全局规则」页签与下方规则/记忆面板之间'
)
ok(all('#ws-section-panel-project .wm-card').length >= 1, '项目分区渲染出规则卡（面板未受布局调整影响）')

section('S2 无当前目录也可直接进入全局页签，且项目页下拉框仍可选目录')
hostState.dir = ''
await renderHost()
await settle()
ok(pickerTrigger()?.textContent?.includes('不分配工作区'), '无目录时下拉框显示「不分配工作区」')
ok(byText('#ws-section-panel-project .ws-hub-empty p', '当前默认不分配工作区'), '无目录时项目分区显示空态引导')
await click(tabGlobal(), '全局规则页签')
ok(panelGlobal()?.hidden === false && panelProject()?.hidden === true, '点击页签后切换到全局分区')
ok(all('#ws-section-panel-global .wm-card').length === 3, '全局列表渲染全部 3 条规则卡')
ok(all('#ws-section-panel-global .wm-section-head').length === 0, '全局页签不重复渲染内层「全局默认规则」二级头')
ok(byText('#ws-section-panel-global button', '新建规则'), '无目录时全局 CRUD 入口（新建规则）可用')
await click(tabProject(), '回到项目工作区页签')

section('S3 页签往返：项目侧 rules/memory 上下文与草稿保留')
hostState.dir = CURRENT_DIR
await renderHost()
await settle()
await click(byText('#ws-section-panel-project .wm-tab', '避坑记忆'), '项目面板切到避坑记忆')
ok(hostState.tab === 'memory', 'App 受控 tab 已切到 memory')
await renderHost()
ok(byText('#ws-section-panel-project .wm-tab', '避坑记忆')?.getAttribute('aria-selected') === 'true', '项目面板记忆页签选中态回流')
await click(byText('#ws-section-panel-project button', '新建记忆'), '打开记忆草稿编辑器')
await setInput(fieldInput(panelProject(), '一句话标题'), '页签往返草稿不丢')
await click(tabGlobal(), '切到全局页签')
await click(tabProject(), '切回项目页签')
const memTitle = fieldInput(panelProject(), '一句话标题')
ok(panelProject()?.querySelector('.wm-editor'), '切回后记忆草稿编辑器仍在（脏编辑保护）')
ok(memTitle?.value === '页签往返草稿不丢', `草稿正文保留（实际：${memTitle?.value}）`)
ok(byText('#ws-section-panel-project .wm-tab', '避坑记忆')?.getAttribute('aria-selected') === 'true', '切回后仍是记忆页签（上下文保留）')

section('S4 全局侧草稿跨页签保留（脏编辑保护）')
await click(tabGlobal(), '切到全局页签')
await click(byText('#ws-section-panel-global button', '新建规则'), '打开全局规则草稿')
await setInput(fieldInput(panelGlobal(), '规则标题'), '全局草稿跨页签保留')
const scopeSelect = all('.wm-editor label', panelGlobal()).find((el) => el.textContent.includes('作用域'))?.querySelector('select')
ok(scopeSelect?.disabled === true && scopeSelect?.value === 'global', '全局页签下草稿作用域锁定为全局')
await click(tabProject(), '切回项目页签')
await click(tabGlobal(), '再次进入全局页签')
ok(fieldInput(panelGlobal(), '规则标题')?.value === '全局草稿跨页签保留', '全局规则草稿正文在页签往返后保留')

section('S5 项目规则「前往全局规则页签管理」入口直接切页签')
await click(tabProject(), '回到项目页签')
await click(byText('#ws-section-panel-project .wm-tab', '开发规则'), '项目面板切回开发规则')
await renderHost()
await settle()
const details = panelProject()?.querySelector('.ws-inherited-rules')
if (details) details.open = true
ok(all('#ws-section-panel-project .ws-inherited-rules .wm-card').length === 3, '继承的全局规则列表照常展示（3 条）')
await click(byText('#ws-section-panel-project .ws-inherited-rules button', '前往「全局规则」页签管理'), '管理全局入口')
ok(panelGlobal()?.hidden === false && panelProject()?.hidden === true, '入口点击后切换到全局页签（不再滚动页面）')

section('S6 项目侧目录下拉框与规则 CRUD：展开/切换/移除/Escape/外点关闭/取消默认/单项目屏蔽')
await click(tabProject(), '回到项目页签')
await click(pickerTrigger(), '展开工作区目录下拉框')
ok(pickerTrigger()?.getAttribute('aria-expanded') === 'true' && Boolean(pickerMenu()), '点击触发器展开目录列表下拉框')
await click(byText('#ws-picker-menu .ws-hub-item-btn', 'sandbox-repo'), '在下拉框选择另一目录')
ok(calls.choose.at(-1) === OTHER_DIR, 'onChoose 收到目录切换回调')
ok(pickerMenu() === null && pickerTrigger()?.getAttribute('aria-expanded') === 'false', '选择目录后自动收起下拉框')
await click(pickerTrigger(), '再次展开目录下拉框')
await click(pickerMenu()?.querySelector('.ws-hub-remove'), '下拉框内移除按钮')
ok(calls.remove.at(-1) === OTHER_DIR, 'onRemoveRecent 收到移除回调')
ok(Boolean(pickerMenu()), '移除目录后下拉框保持展开便于连续清理')
await pressKey(document, 'Escape')
ok(pickerMenu() === null && pickerTrigger()?.getAttribute('aria-expanded') === 'false', 'Escape 关闭目录下拉框')
pickerTrigger()?.focus()
await pressKey(pickerTrigger(), 'ArrowDown')
ok(Boolean(pickerMenu()), '触发器聚焦时按 ArrowDown 展开目录下拉框')
await act(async () => {
  document.body.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }))
})
ok(pickerMenu() === null, '点击外部区域收起目录下拉框')
await click(byText('#ws-section-panel-project button', '取消默认'), '取消默认')
ok(calls.choose.at(-1) === '', '取消默认回调 onChoose(\'\')')
const changedBefore = calls.changed
const powerBtn = all('#ws-section-panel-project .wm-card .wm-card-actions .icon-btn', panelProject()).find((btn) => btn.getAttribute('aria-label') === '停用规则')
await click(powerBtn, '项目规则停用开关')
ok(calls.setEnabled.at(-1)?.[1] === 'workspace' && calls.setEnabled.at(-1)?.[2] === 'w-only' && calls.setEnabled.at(-1)?.[3] === false, 'rulesSetEnabled(workspace, w-only, false) 照旧触发')
const inheritedDetails = panelProject()?.querySelector('.ws-inherited-rules')
if (inheritedDetails) inheritedDetails.open = true
await settle()
const muteBtn = all('#ws-section-panel-project .ws-inherited-rules .wm-card-actions .icon-btn').find((btn) => btn.getAttribute('aria-label') === '在本项目屏蔽')
await click(muteBtn, '全局规则单项目屏蔽')
ok(calls.setMuted.at(-1)?.[0] === CURRENT_DIR && calls.setMuted.at(-1)?.[2] === true, 'rulesSetGlobalMuted 照旧触发')
ok(calls.changed >= changedBefore + 2, 'CRUD 后 onChanged 通知宿主刷新')
await settle()

section('S7 键盘方向键在页签间移动并激活（roving tabindex）')
tabProject()?.focus()
await pressKey(tabProject(), 'ArrowRight')
ok(tabGlobal()?.getAttribute('aria-selected') === 'true' && panelGlobal()?.hidden === false, 'ArrowRight 激活全局页签')
ok(document.activeElement === tabGlobal(), '焦点随激活移动到全局页签')
await pressKey(tabGlobal(), 'ArrowLeft')
ok(tabProject()?.getAttribute('aria-selected') === 'true' && panelProject()?.hidden === false, 'ArrowLeft 回到项目页签')
ok(document.activeElement === tabProject(), '焦点随激活移动到项目页签')
await pressKey(tabProject(), 'End')
ok(tabGlobal()?.getAttribute('aria-selected') === 'true', 'End 键直达最后一个页签')
await pressKey(tabGlobal(), 'Home')
ok(tabProject()?.getAttribute('aria-selected') === 'true', 'Home 键回到第一个页签')

section('S8 workspace-sections.css / foundation.css：单列无左侧目录栏 + 隐藏撤出布局 + 全局列表无外层双壳且自然展开不截断')
const css = fs.readFileSync(path.join(root, 'src/renderer/src/polish/workspace-sections.css'), 'utf8')
const foundationCss = fs.readFileSync(path.join(root, 'src/renderer/src/polish/foundation.css'), 'utf8')
const wsHubRule = foundationCss.match(/\.ws-hub\s*\{[^}]*\}/)?.[0] ?? ''
const globalSectionRule = foundationCss.match(/\.ws-global-section\s*\{[^}]*\}/)?.[0] ?? ''
ok(!/grid-template-columns/.test(wsHubRule), '.ws-hub 不再使用双列 grid 布局')
ok(!foundationCss.includes('.ws-hub-rail') && !css.includes('.ws-hub-rail'), '已清理左侧目录列 .ws-hub-rail 样式')
ok(foundationCss.includes('.ws-picker-trigger') && foundationCss.includes('.ws-picker-menu'), 'foundation.css 包含工作区下拉选择器样式')
ok(css.includes('.ws-section-panel[hidden]') && css.includes('.ws-global-section[hidden]') && css.includes('display: none'), '隐藏分区 display:none 撤出布局与无障碍树')
ok(/\.ws-global-section \.wm-body\s*\{[^}]*overflow:\s*visible/.test(css), '全局列表主体 overflow: visible（由页面主滚区统一滚动）')
ok(!/\.ws-global-section[^{]*\.wm-body\s*\{[^}]*max-height/.test(css), '全局列表主体不设 max-height 截断')
ok(!/\b(?:border|padding|background)\s*:/.test(globalSectionRule) && !/:is\([^)]*\.ws-global-section[^)]*\)/.test(css), 'ws-global-section 不再叠外层卡片壳（无重复边框/内边距/阴影）')
ok(!/#[0-9a-fA-F]{3,8}\b/.test(css.replace(/\/\*[\s\S]*?\*\//g, '')), '未写硬编码色值（走 tokens 令牌）')

console.log(failures ? `\n✗ ${failures} 项断言失败` : '\n✓ 工作区双页签交互冒烟全部通过')
process.exit(failures ? 1 : 0)
