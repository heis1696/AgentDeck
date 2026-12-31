// Git 工作台「冲突处理与日常操作」界面冒烟（交付 v7 · D 节）
// 覆盖：双方版本解决器、恢复贮藏冲突提示、markerFiles 提示与确认、stagedToken、
// 分离 HEAD 提交防护、焦点移动、文件列表虚拟化、diff 滚动保留与改动块快捷键、
// 干净工作区免确认切分支、硬重置 overwriteFiles、历史刷新保留选中提交。
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out/smoke-ui-git-conflict.cjs')
const { window } = new JSDOM('<div id=app></div>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent']) globalThis[key] = window[key]
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.PointerEvent ||= window.MouseEvent
window.HTMLElement.prototype.setPointerCapture ||= () => {}
window.HTMLElement.prototype.releasePointerCapture ||= () => {}
window.agentdeck = {
  agents: { list: async () => [
    { id: 'ag_git', name: 'Git 助手', backend: 'zcode', color: '', presetId: 'preset' },
    { id: 'dev', name: '开发', backend: 'zcode', color: '' }
  ] },
  openPath: async () => {}
}
await build({
  stdin: { resolveDir: root, contents: `
    export { conflictSummary } from './src/renderer/src/components/git/ConflictResolver'
    export { ConflictBanner } from './src/renderer/src/components/git/ConflictBanner'
    export { ConflictMarkerDialog } from './src/renderer/src/components/git/ConflictResolver'
    export { GitFileList } from './src/renderer/src/components/git/GitFileList'
    export { GitDiffViewer } from './src/renderer/src/components/git/GitDiffViewer'
    export { WorkingTreePane } from './src/renderer/src/components/git/WorkingTreePane'
    export { LogGraphPane } from './src/renderer/src/components/git/LogGraphPane'
    export { useRepoCommands } from './src/renderer/src/components/git/useRepoCommands'
    export { GitInputDialog } from './src/renderer/src/components/git/GitInputDialog'
    export { act, createElement } from 'react'
    export { createRoot } from 'react-dom/client'
    export { ui } from './src/renderer/src/ui/interaction-center'
  ` },
  outfile, bundle: true, format: 'cjs', platform: 'node', jsx: 'automatic', packages: 'external'
})
const bundle = (await import(pathToFileURL(outfile).href)).default
const { act, createRoot, createElement, ui, ConflictBanner, GitFileList, GitDiffViewer, WorkingTreePane, LogGraphPane, useRepoCommands } = bundle

assert.equal(bundle.conflictSummary('UU'), '双方都修改了')
assert.equal(bundle.conflictSummary('AA'), '双方都新增了')
assert.equal(bundle.conflictSummary('DU', { oursLabel: 'main', theirsLabel: 'feature' }), 'main 删除了，feature 修改了')
assert.equal(bundle.conflictSummary('UD', { oursLabel: 'main', theirsLabel: 'feature' }), 'main 修改了，feature 删除了')
assert.equal(bundle.conflictSummary(undefined), '双方都修改了')

const host = document.querySelector('#app')
const app = createRoot(host)
const query = (selector, within = host) => within.querySelector(selector)
const all = (selector, within = host) => [...within.querySelectorAll(selector)]
const textOf = node => [node.textContent, node.getAttribute('aria-label'), node.getAttribute('title')].filter(Boolean).join(' ')
const visible = node => !node.closest('[hidden], [aria-hidden=true]')
function findText(selector, pattern, within = document) {
  const found = all(selector, within).find(node => visible(node) && pattern.test(textOf(node)))
  assert.ok(found, `未找到 ${selector}：${pattern}`)
  return found
}
const button = (pattern, within = document) => findText('button', typeof pattern === 'string' ? new RegExp(pattern) : pattern, within)
const maybeButton = (pattern, within = document) =>
  all('button', within).find(node => visible(node) && (typeof pattern === 'string' ? new RegExp(pattern) : pattern).test(textOf(node)))
async function click(node, options = {}) {
  assert.ok(node && !node.disabled, `按钮不可用：${node?.textContent}`)
  await act(async () => { node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ...options })) })
}
async function key(node, name, options = {}) {
  assert.ok(node, `按键 ${name} 的目标不存在`)
  await act(async () => { node.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options })) })
}
async function input(node, value) {
  assert.ok(node, `输入目标不存在：${value}`)
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
    node.dispatchEvent(new window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}
async function waitFor(predicate, description, timeout = 2500) {
  const deadline = Date.now() + timeout
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `等待超时：${description}`)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
  }
}
async function respond(accept) {
  const request = ui.getState().confirm
  assert.ok(request, '未请求二次确认')
  await act(async () => { ui.confirmHost.respond(accept) })
  return request
}
const render = (component, props) => act(async () => app.render(createElement(component, props)))

const head = 'a'.repeat(40)
const ok = data => ({ ok: true, data })
const calls = []
const remember = (name, input) => { calls.push([name, input]); return input }
const last = name => calls.findLast(call => call[0] === name)?.[1]
const count = name => calls.filter(call => call[0] === name).length

const previewed = []
const onPreview = file => { previewed.push(file) }

function makeActions(overrides = {}) {
  const run = async (call, opts = {}) => {
    try {
      const result = await call()
      if (!result.ok) { opts.onFailure?.(result); return undefined }
      return result.data
    } catch (error) { opts.onFailure?.({ ok: false, code: 'git-failed', error: String(error) }); return undefined }
  }
  return {
    api: null,
    busy: false,
    choice: { agents: [{ id: 'dev', name: '开发', backend: 'zcode' }], agentId: 'dev', onAgent: () => {} },
    run,
    confirm: async (title, body, confirmText) => { remember('confirm', { title, body, confirmText }); return ui.confirm({ title, body, confirmText, danger: true }) },
    confirmIfActive: async (title, body, confirmText) => ui.confirm({ title, body, confirmText, danger: true }),
    createBranch: ref => { remember('createBranch', ref) },
    dispatch: async input => { remember('dispatch', input) },
    onOpenTask: () => {},
    ...overrides
  }
}

const baseStatus = {
  dir: '/repo', repoDir: '/repo', ownership: 'writable-main', activeTasks: [],
  branch: 'main', headSha: head, detached: false, unborn: false, ahead: 0, behind: 0,
  conflictFiles: [], staged: [], unstaged: [], untracked: [], truncated: false, totalEntries: 0
}
const versionsByFile = {
  'search.ts': {
    file: 'search.ts',
    base: { exists: true, text: 'export function search(q) {\n  return index.find(q)\n}\n' },
    ours: { exists: true, text: 'export function search(q) {\n  return index.find(q.trim())\n}\n' },
    theirs: { exists: true, text: 'export function search(q) {\n  return index.query(q, { limit: 50 })\n}\n' },
    oursLabel: 'main', theirsLabel: 'feature/search'
  },
  'legacy.ts': {
    file: 'legacy.ts',
    base: { exists: true, text: 'legacy()\n' },
    ours: { exists: true, text: 'legacy(true)\n' },
    theirs: { exists: false },
    oursLabel: 'main', theirsLabel: 'feature/search'
  }
}
let stageResults = []
let continueQueue = []
const conflictApi = {
  conflictVersions: async request => { remember('conflictVersions', request); return ok(versionsByFile[request.file]) },
  conflictResolveSide: async request => { remember('adopt', request); return ok({ file: request.file, side: request.side, staged: true }) },
  stage: async request => {
    remember('stage', request)
    const next = stageResults.shift()
    return next || ok({ affected: request.files.length })
  },
  conflictContinue: async request => {
    remember('continue', request)
    const next = continueQueue.shift()
    return next || ok({ kind: request.kind, completed: true, message: '已完成' })
  },
  conflictAbort: async request => { remember('abort', request); return ok({ kind: request.kind, completed: true, message: '已中止并恢复' }) },
  diff: async request => { remember('diff', request); return ok({ file: request.file, scope: request.scope, additions: 1, deletions: 1, diff: '@@ -1 +1 @@\n-old\n+new\n', binary: false, truncated: false, empty: false }) },
  revealFile: async request => { remember('revealFile', request); return ok({ path: `${request.dir}/${request.file}` }) },
  dispatchAgent: async request => { remember('dispatch', request); return ok({ taskId: 't1', title: '解决冲突' }) },
  cancelOp: async () => ({ ok: true })
}

// ===== 1) 冲突解决器：双方版本、标签、接受删除、选边确认 =====
{
  const status = { ...baseStatus, conflictKind: 'merge',
    conflictFiles: ['search.ts', 'legacy.ts'],
    unstaged: [
      { path: 'search.ts', unstaged: 'U', conflicted: true, conflictCode: 'UU' },
      { path: 'legacy.ts', unstaged: 'U', conflicted: true, conflictCode: 'UD' }
    ], totalEntries: 2 }
  const actions = makeActions({ api: conflictApi })
  await render(ConflictBanner, { status, actions, onPreview })
  await waitFor(() => count('conflictVersions') >= 2, '预取双方版本')
  const resolver = query('.gw-resolver')
  assert.ok(resolver, '展示冲突解决器')
  assert.match(query('.gw-conflict strong').textContent, /正在合并.*2 个文件冲突/s)
  const rows = all('.gw-resolver-file', resolver)
  assert.equal(rows.length, 2)
  assert.match(rows[0].textContent, /search\.ts/)
  await waitFor(() => /双方都修改了/.test(rows[0].textContent), 'search.ts 结论')
  await waitFor(() => /main 修改了，feature\/search 删除了/.test(rows[1].textContent), 'legacy.ts 结论带真实分支名')
  const caps = all('.gw-resolver-cap b', resolver)
  assert.match(caps[0].textContent, /main/)
  assert.match(caps[1].textContent, /feature\/search/)
  // 选边前确认：取消不调用，确认才调用
  await click(button(/用这一版/, all('.gw-resolver-col', resolver)[0]))
  await respond(false)
  assert.equal(count('adopt'), 0, '取消后不得选边')
  await click(button(/用这一版/, all('.gw-resolver-col', resolver)[0]))
  await respond(true)
  assert.deepEqual(last('adopt'), { dir: '/repo', file: 'search.ts', side: 'ours', markResolved: true })
  // 一方删除：按钮为「接受删除」（重新查询行，版本加载后 DOM 已重渲染）
  await click(all('.gw-resolver-file', resolver)[1])
  await waitFor(() => !!button(/接受删除/, resolver), '删除方按钮为接受删除')
  await click(button(/接受删除/, resolver))
  await respond(true)
  assert.equal(last('adopt').side, 'theirs')
  assert.equal(last('adopt').file, 'legacy.ts')
  // 当前文件页签走 unstaged diff 预览
  await click(button(/^当前文件$/, resolver))
  await waitFor(() => last('diff')?.file === 'legacy.ts' && last('diff')?.scope === 'unstaged', '当前文件读取差异')
  assert.ok(query('.gw-diff', resolver), '当前文件差异视图')
  await click(button(/^双方版本$/, resolver))
  // 「标记已解决」传 resolving=true；markerFiles 失败时弹确认，可仍要标记
  stageResults = [{ ok: false, code: 'conflict', error: '仍有冲突标记', markerFiles: [{ path: 'legacy.ts', line: 12 }] }]
  await click(button(/^标记已解决/, resolver))
  await waitFor(() => !!query('.gw-marker-dialog'), '冲突标记确认弹窗')
  const dialog = query('.gw-marker-dialog')
  assert.match(dialog.textContent, /legacy\.ts/)
  assert.match(dialog.textContent, /第 12 行/)
  await click(button(/仍要标记已解决/, dialog))
  await waitFor(() => !!last('stage').allowConflictMarkers, '确认后带 allowConflictMarkers 重试')
  assert.equal(last('stage').resolving, true)
  assert.deepEqual(last('stage').files, ['legacy.ts'])
  // 「去处理」关闭弹窗并打开文件预览
  stageResults = [{ ok: false, code: 'conflict', error: '仍有冲突标记', markerFiles: [{ path: 'search.ts', line: 3 }] }]
  await click(button(/^标记已解决/, resolver))
  await waitFor(() => !!query('.gw-marker-dialog'), '再次弹出标记确认')
  previewed.length = 0
  await click(button(/去处理/, query('.gw-marker-dialog')))
  await waitFor(() => !query('.gw-marker-dialog'), '去处理后关闭弹窗')
  assert.deepEqual(previewed, ['search.ts'])
}

// ===== 2) 变基继续返回 emptyStep 时询问是否跳过 =====
{
  const status = { ...baseStatus, conflictKind: 'rebase', conflictFiles: [] }
  continueQueue = [{ ok: false, code: 'conflict', error: '当前提交已无改动', emptyStep: { sha: head, subject: '空提交' } }]
  const actions = makeActions({ api: conflictApi })
  await render(ConflictBanner, { status, actions, onPreview })
  await click(button(/完成(合并|变基|拣选|撤销)/))
  await waitFor(() => count('continue') >= 1, '发起继续')
  const request = await respond(true)
  assert.match(`${request.title}${request.body}`, /跳过|空提交/)
  await waitFor(() => count('continue') >= 2 && !!last('continue').skipEmpty, '确认后带 skipEmpty 重试')
  assert.equal(last('continue').kind, 'rebase')
}

// ===== 3) 无 conflictKind 的未合并文件：按恢复贮藏冲突提示，不显示完成/放弃 =====
{
  const status = { ...baseStatus, conflictFiles: ['pulled.txt'],
    unstaged: [{ path: 'pulled.txt', unstaged: 'U', conflicted: true, conflictCode: 'UU' }], totalEntries: 1 }
  const actions = makeActions({ api: conflictApi })
  await render(ConflictBanner, { status, actions, onPreview })
  const banner = query('.gw-conflict')
  assert.match(banner.textContent, /1 个未合并文件/)
  assert.match(banner.textContent, /恢复贮藏/)
  assert.match(banner.textContent, /直接在工作区提交/)
  assert.ok(!maybeButton(/完成合并/, banner), '无 kind 时不得显示完成合并')
  assert.ok(!maybeButton(/放弃合并/, banner), '无 kind 时不得显示放弃合并')
}

// ===== 4) status.markerFiles 提示：可点开、打开编辑器、派 Agent =====
{
  const status = { ...baseStatus, markerFiles: ['notes.txt', 'docs/a.md'] }
  const actions = makeActions({ api: conflictApi })
  await render(ConflictBanner, { status, actions, onPreview })
  const banner = query('.gw-conflict')
  assert.match(banner.textContent, /2 个文件仍残留冲突标记/)
  assert.doesNotMatch(banner.textContent, /已处理完毕|完成合并/, '只有标记时不得提示冲突已处理完')
  previewed.length = 0
  await click(button(/^notes\.txt/, banner))
  assert.deepEqual(previewed, ['notes.txt'])
  await click(button(/打开编辑器/, banner))
  assert.deepEqual(last('revealFile'), { dir: '/repo', file: 'notes.txt', open: true })
  await click(button(/派 Agent 处理/, banner))
  assert.equal(last('dispatch').action, 'resolve-conflict')
  assert.deepEqual(last('dispatch').files, ['notes.txt', 'docs/a.md'])
}

// ===== 5) 旧版主进程（无 api.conflictVersions）降级为原有列表 =====
{
  const status = { ...baseStatus, conflictKind: 'merge', conflictFiles: ['src/a.txt'],
    unstaged: [{ path: 'src/a.txt', unstaged: 'U', conflicted: true, conflictCode: 'UU' }], totalEntries: 1 }
  const legacyApi = { ...conflictApi, conflictVersions: undefined }
  const actions = makeActions({ api: legacyApi })
  await render(ConflictBanner, { status, actions, onPreview })
  const banner = query('.gw-conflict')
  assert.match(banner.textContent, /正在合并.*src\/a\.txt/s)
  assert.ok(!query('.gw-resolver'), '缺少 conflictVersions 时不得渲染解决器')
  await click(button(/采用己方（本地）/, banner))
  assert.deepEqual(last('adopt'), { dir: '/repo', file: 'src/a.txt', side: 'ours', markResolved: true }, '降级路径保持原有直调行为')
  await click(button(/^标记已解决/, banner))
  await waitFor(() => !!last('stage')?.resolving, '标记已解决传 resolving=true')
  assert.deepEqual(last('stage').files, ['src/a.txt'])
}

// ===== 6) WorkingTreePane：stagedToken 回传、markerFiles 确认、分离 HEAD、焦点移动 =====
const commitApi = {
  ...conflictApi,
  commit: async request => {
    remember('commit', request)
    const next = commitResults.shift()
    return next || ok({ sha: head, shortSha: 'aaaaaaa', branch: 'main', summary: '已提交' })
  }
}
let commitResults = []
{
  const status = { ...baseStatus, staged: [{ path: 'one.txt', staged: 'M' }, { path: 'two.txt', staged: 'M' }], stagedToken: 'tok-1', totalEntries: 2 }
  const actions = makeActions({ api: commitApi })
  await render(WorkingTreePane, { status, actions, onSelect: entry => remember('select', entry) })
  const messageBox = () => query('textarea[aria-label="提交说明"]')
  await input(messageBox(), '提交说明')
  await click(button(/^提交 \(2 个已暂存\)/))
  await waitFor(() => count('commit') === 1, '提交调用')
  assert.equal(last('commit').expectedStagedToken, 'tok-1', '提交回传 stagedToken')
  assert.equal(last('commit').expectedBranch, 'main')
  // 提交成功后说明被清空，重新填写再触发 markerFiles 流程
  commitResults = [{ ok: false, code: 'conflict', error: '存在冲突标记', markerFiles: [{ path: 'one.txt', line: 4 }] }]
  await input(messageBox(), '提交说明')
  await click(button(/^提交 \(2 个已暂存\)/))
  await waitFor(() => !!query('.gw-marker-dialog'), '提交冲突标记弹窗')
  const dialog = query('.gw-marker-dialog')
  assert.match(dialog.textContent, /one\.txt/)
  assert.match(dialog.textContent, /第 4 行/)
  await click(button(/仍要提交/, dialog))
  await waitFor(() => count('commit') === 3 && !!last('commit').allowConflictMarkers, '仍要提交带 allowConflictMarkers')
  await waitFor(() => !query('.gw-marker-dialog'), '提交成功后弹窗关闭')

  // 自动暂存路径不回传 stagedToken
  const autoStatus = { ...baseStatus, staged: [], unstaged: [{ path: 'a.txt', unstaged: 'M' }, { path: 'b.txt', unstaged: 'M' }, { path: 'c.txt', unstaged: 'M' }], stagedToken: 'tok-2', totalEntries: 3 }
  commitResults = []
  await render(WorkingTreePane, { status: autoStatus, actions, onSelect: entry => remember('select', entry) })
  await input(messageBox(), '一键提交')
  await click(button(/^提交全部改动 \(3\)/))
  await waitFor(() => count('commit') === 4, '自动暂存并提交')
  assert.equal(last('stage').resolving, undefined)
  assert.equal(last('commit').expectedStagedToken, undefined, '自动暂存路径不回传 stagedToken')

  // 暂存单文件后焦点移动到下一个文件
  await render(WorkingTreePane, { status: autoStatus, actions, onSelect: entry => remember('select', entry) })
  const plusButton = all('button').find(node => node.getAttribute('aria-label') === '暂存 a.txt')
  assert.ok(plusButton, '找到 a.txt 的暂存按钮')
  await click(plusButton)
  await waitFor(() => document.activeElement?.getAttribute?.('data-path') === 'b.txt', '暂存后焦点移到下一个文件')

  // 筛选隐藏的待提交数量提示
  const filterStatus = { ...baseStatus, staged: [{ path: 'one.txt', staged: 'M' }, { path: 'two.txt', staged: 'M' }], unstaged: [{ path: 'x.txt', unstaged: 'M' }], totalEntries: 3 }
  await render(WorkingTreePane, { status: filterStatus, actions, onSelect: entry => remember('select', entry) })
  await input(query('input[aria-label="筛选文件路径"]'), 'zz')
  await waitFor(() => /2 项被筛选隐藏/.test(host.textContent), '筛选隐藏的待提交数量提示')
}

// ===== 7) 分离 HEAD：提交禁用并提示先建分支 =====
{
  const status = { ...baseStatus, detached: true, branch: '', staged: [{ path: 'one.txt', staged: 'M' }], totalEntries: 1 }
  const actions = makeActions({ api: commitApi })
  await render(WorkingTreePane, { status, actions, onSelect: () => {} })
  await input(query('textarea[aria-label="提交说明"]'), '分离提交')
  assert.equal(button(/^提交 \(1 个已暂存\)/).disabled, false, '分离 HEAD 只提示，不禁止提交')
  assert.match(host.textContent, /分离 HEAD/)
  await click(button(/新建分支/, query('.gw-wt-commit')))
  assert.equal(count('createBranch'), 1, '提示区按钮触发新建分支')
}

// ===== 8) useRepoCommands：干净工作区免确认切分支；硬重置 overwriteFiles 确认 =====
let commandsRef = { current: null }
function Harness({ status, api, run }) {
  const commands = useRepoCommands(status, api, run, { current: status }, () => 1, () => {})
  commandsRef.current = commands
  return createElement('div', null,
    commands.dialog,
    createElement('button', { id: 'mk-branch', onClick: () => commands.createBranch() }, '分支'),
    createElement('button', { id: 'mk-reset', onClick: () => commands.reset(head) }, '重置'))
}
const branchApi = { branchOp: async request => { remember('branchOp', request); return ok({ op: request.op, branch: request.name, summary: '完成' }) } }
{
  const cleanStatus = { ...baseStatus }
  const actions = makeActions({ api: branchApi })
  await render(Harness, { status: cleanStatus, api: branchApi, run: actions.run })
  await click(query('#mk-branch'))
  await waitFor(() => !!query('.gw-input-dialog'), '打开新建分支弹窗')
  await input(query('.gw-input-dialog input[type=text]'), 'feature/x')
  await click(query('.gw-input-dialog input[type=checkbox]'))
  await click(button(/创建分支/, query('.gw-input-dialog')))
  await waitFor(() => count('branchOp') === 1, '干净工作区直接创建')
  assert.equal(last('branchOp').checkout, true)
  assert.ok(!ui.getState().confirm, '干净工作区不得请求二次确认')

  // 有未提交改动时仍需确认
  calls.length = 0
  const dirtyStatus = { ...baseStatus, unstaged: [{ path: 'a.txt', unstaged: 'M' }], totalEntries: 1 }
  await render(Harness, { status: dirtyStatus, api: branchApi, run: actions.run })
  await click(query('#mk-branch'))
  await waitFor(() => !!query('.gw-input-dialog'), '再次打开新建分支弹窗')
  await input(query('.gw-input-dialog input[type=text]'), 'feature/y')
  await click(query('.gw-input-dialog input[type=checkbox]'))
  await click(button(/创建分支/, query('.gw-input-dialog')))
  await waitFor(() => !!ui.getState().confirm, '脏工作区请求确认')
  await respond(true)
  await waitFor(() => count('branchOp') === 1, '确认后创建分支')

  // 硬重置：主进程返回 overwriteFiles + overwriteToken → 列出文件确认 → 带 token 重试放行
  calls.length = 0
  let resetCalls = 0
  const resetApi = { commitOp: async request => {
    remember('commitOp', request)
    resetCalls++
    if (resetCalls === 1) return { ok: false, code: 'git-failed', error: '将覆盖未跟踪文件', overwriteFiles: ['build/out.js', 'tmp/cache.bin'], overwriteToken: 'a'.repeat(64) }
    return ok({ op: 'reset', summary: '完成' })
  } }
  await render(Harness, { status: cleanStatus, api: resetApi, run: actions.run })
  await click(query('#mk-reset'))
  await waitFor(() => !!query('.gw-input-dialog'), '打开重置弹窗')
  await click(query('.gw-input-dialog input[type=radio][value=hard]'))
  await click(button(/^重置$/, query('.gw-input-dialog')))
  const dangerRequest = await respond(true)
  assert.ok(dangerRequest.danger, '硬重置为危险确认')
  await waitFor(() => !!ui.getState().confirm, 'overwriteFiles 再次确认')
  const overwriteRequest = await respond(true)
  assert.match(`${overwriteRequest.title}${overwriteRequest.body}`, /build\/out\.js/)
  await waitFor(() => resetCalls === 2, '确认后重试')
  assert.equal(last('commitOp').allowOverwriteUntracked, true, '重试带 allowOverwriteUntracked')
  assert.equal(last('commitOp').overwriteToken, 'a'.repeat(64), '重试回传首次返回的清单标识')

  // 清单变化：重试被主进程拒绝并返回新清单 → 重新确认一次 → 带新标识重试成功（最多再确认一次，防死循环）
  calls.length = 0
  let reconfirmCalls = 0
  const reconfirmApi = { commitOp: async request => {
    remember('commitOp', request)
    reconfirmCalls++
    if (reconfirmCalls === 1) return { ok: false, code: 'git-failed', error: '将覆盖未跟踪文件', overwriteFiles: ['old.txt'], overwriteToken: '1'.repeat(64) }
    if (reconfirmCalls === 2) return { ok: false, code: 'git-failed', error: '待覆盖文件清单已变化，请重新确认', overwriteFiles: ['new.txt'], overwriteToken: '2'.repeat(64) }
    return ok({ op: 'reset', summary: '完成' })
  } }
  await render(Harness, { status: cleanStatus, api: reconfirmApi, run: actions.run })
  await click(query('#mk-reset'))
  await waitFor(() => !!query('.gw-input-dialog'), '再开重置弹窗')
  await click(query('.gw-input-dialog input[type=radio][value=hard]'))
  await click(button(/^重置$/, query('.gw-input-dialog')))
  await respond(true)
  await waitFor(() => !!ui.getState().confirm, '首次覆盖清单确认')
  const firstList = await respond(true)
  assert.match(`${firstList.title}${firstList.body}`, /old\.txt/)
  await waitFor(() => reconfirmCalls === 2 && !!ui.getState().confirm, '清单变化后重新确认')
  const secondList = await respond(true)
  assert.match(secondList.title, /清单已变化/, '重新确认提示清单变化')
  assert.match(`${secondList.title}${secondList.body}`, /new\.txt/)
  await waitFor(() => reconfirmCalls === 3 && last('commitOp').overwriteToken === '2'.repeat(64), '带新标识重试成功')
}

// ===== 9) GitFileList：>300 项窗口化渲染，保留多选、方向键与读屏标签 =====
{
  const files = Array.from({ length: 400 }, (_, index) => ({ path: `f${String(index).padStart(3, '0')}.txt`, status: 'M' }))
  const selections = []
  const previews = []
  await render(GitFileList, { files, onPreview: path => previews.push(path), onSelectionChange: paths => selections.push(paths), label: '批量文件' })
  const list = query('.gw-file-list')
  assert.ok(list.classList.contains('is-virtual'), '超长列表启用虚拟化')
  const rows = all('.gw-file-row')
  assert.ok(rows.length > 5 && rows.length < 400, `窗口化渲染行数（${rows.length}）`)
  assert.equal(rows[0].getAttribute('data-path'), 'f000.txt')
  assert.equal(rows[0].getAttribute('aria-setsize'), '400')
  assert.ok(Number(rows[0].getAttribute('aria-posinset')) >= 1, '读屏位置标签')
  // Ctrl+A 全选所有路径
  await key(list, 'a', { ctrlKey: true })
  await waitFor(() => selections.at(-1)?.length === 400, 'Ctrl+A 全选 400 项')
  // 方向键移动选择与预览
  await act(async () => { rows[0].focus() })
  await key(list, 'ArrowDown')
  await waitFor(() => previews.at(-1) === 'f001.txt', '方向键预览下一项')
  assert.equal(document.activeElement.getAttribute('data-path'), 'f001.txt')
  // End 跳到末尾：滚动后补焦点
  await key(list, 'End')
  await waitFor(() => document.activeElement?.getAttribute?.('data-path') === 'f399.txt', 'End 定位最后一项')
  await key(list, 'ArrowUp')
  assert.equal(document.activeElement.getAttribute('data-path'), 'f398.txt', '末尾继续向上导航')
  // 小列表不虚拟化
  await render(GitFileList, { files: files.slice(0, 10), onPreview: () => {}, label: '少量文件' })
  assert.ok(!query('.gw-file-list').classList.contains('is-virtual'), '小列表保持全量渲染')
}

// ===== 10) GitDiffViewer：同文件刷新保留滚动位置 + Alt+方向键跳改动块 =====
const patch = { file: 'a.txt', scope: 'unstaged', diff: '@@ -1,2 +1,2 @@\n-old\n+new\n@@ -9,1 +9,2 @@\n same\n+added\n', additions: 2, deletions: 1, binary: false, truncated: false, empty: false }
{
  await render(GitDiffViewer, { data: patch })
  const viewport = query('.gw-diff-scroll')
  viewport.scrollTop = 500
  await render(GitDiffViewer, { data: { ...patch, additions: 3 } })
  assert.equal(query('.gw-diff-scroll').scrollTop, 500, '同一文件刷新保留滚动位置')
  await render(GitDiffViewer, { data: { ...patch, file: 'b.txt' } })
  assert.equal(query('.gw-diff-scroll').scrollTop, 0, '切换文件复位滚动')
  // '/' 聚焦查找框保持可用
  await key(window, '/')
  assert.ok(document.activeElement === query('input[aria-label=查找差异]'), "document.activeElement 应为 query('input[aria-label=查找差异]')")
  // Alt+↓ 依次跳到下一处改动
  await key(window, 'ArrowDown', { altKey: true })
  assert.match(query('[data-current=true]').textContent, /@@ -1,2/)
  await key(window, 'ArrowDown', { altKey: true })
  assert.match(query('[data-current=true]').textContent, /@@ -9,1/)
  await key(window, 'ArrowUp', { altKey: true })
  assert.match(query('[data-current=true]').textContent, /@@ -1,2/)
}

// ===== 11) LogGraphPane：历史刷新后保留选中的提交 =====
{
  const commits = [
    { hash: head, shortHash: 'aaaaaaa', parents: [], subject: 'HEAD 提交', author: 'A', authorEmail: 'a@x', authorDate: '2026-12-20T10:00:00+08:00', refs: [] },
    { hash: 'b'.repeat(40), shortHash: 'bbbbbbb', parents: [], subject: '较早提交', author: 'B', authorEmail: 'b@x', authorDate: '2026-12-19T10:00:00+08:00', refs: [] }
  ]
  const logApi = {
    log: async request => { remember('log', request); return ok({ commits, hasMore: false, nextSkip: 2, headSha: head }) },
    commitDetail: async request => { remember('commitDetail', request); return ok({ ...commits.find(item => item.hash === request.commitSha), body: '', committer: 'A', committerDate: '', files: [] }) },
    revealFile: conflictApi.revealFile
  }
  const actions = makeActions({ api: logApi })
  const status = { ...baseStatus }
  await render(LogGraphPane, { status, actions, branches: [], reload: 0, onSelect: () => {}, onPreview: () => {} })
  await waitFor(() => all('.gw-commit-row').length === 2, '提交历史渲染')
  await click(all('.gw-commit-row')[1])
  assert.ok(all('.gw-commit-row')[1].classList.contains('selected'), '选中较早提交')
  const detailBefore = count('commitDetail')
  await render(LogGraphPane, { status, actions, branches: [], reload: 1, onSelect: () => {}, onPreview: () => {} })
  await waitFor(() => count('log') >= 2, '历史刷新')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
  assert.ok(all('.gw-commit-row')[1].classList.contains('selected'), '刷新后仍保留选中提交')
  assert.equal(count('commitDetail'), detailBefore, '选中提交未变化时不得重复读取详情')
}

window.close()
console.log('Git conflict & daily-ops UI smoke passed: resolver versions/labels/deleted-side, stash-conflict hint, marker dialogs (stage/commit), stagedToken, detached guard, focus move, virtualized list, diff scroll & hotkeys, branch confirm skip, reset overwriteFiles, log selection kept')
process.exit(0)
