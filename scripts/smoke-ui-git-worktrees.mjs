import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const { window } = new JSDOM('<div id="app"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent']) {
  globalThis[key] = window[key]
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.agentdeck = {}

const { outputFiles } = await build({
  stdin: { resolveDir: import.meta.dirname, contents: `
    export { GitWorktreeDialog } from "../src/renderer/src/components/git/GitWorktreeDialog"
    export { TopBar } from "../src/renderer/src/components/git/GitWorkbenchView/TopBar"
    export { Repository } from "../src/renderer/src/components/git/GitWorkbenchView/Repository"
    export { setSharedPathKeyPlatform } from "../src/shared/path-key"
  ` },
  write: false, bundle: true, format: 'cjs', platform: 'node', jsx: 'automatic', packages: 'external'
})
const module = { exports: {} }
new Function('require', 'module', outputFiles[0].text)(createRequire(import.meta.url), module)
const { GitWorktreeDialog, TopBar, Repository, setSharedPathKeyPlatform } = module.exports
setSharedPathKeyPlatform('win32')
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const host = document.querySelector('#app')
const root = createRoot(host)
const noop = () => {}
const ok = data => ({ ok: true, data })
const dir = 'D:\\dev\\agentdeck'
const headSha = 'abcdef0'.repeat(5) + '12345'
const expectedHeadSha = headSha
const status = {
  dir, repoDir: dir, branch: 'main', headSha, ownership: 'writable-main', activeTasks: [],
  branches: [], conflictFiles: [], ahead: 0, behind: 0, detached: false, unborn: false,
  staged: [], unstaged: [], untracked: [], totalEntries: 0
}
const refs = {
  localBranches: [{ name: 'main' }, { name: 'login', checkedOutWorktree: dir + '-login' }, { name: 'free' }],
  remoteBranches: [{ name: 'origin/main' }], stashes: [], tags: []
}
const linked = { kind: 'linked', current: false, headSha, detached: false }
const trees = [
  { ...linked, kind: 'main', current: true, path: dir, branch: 'main', dirty: true },
  { ...linked, path: dir + '-login', branch: 'login', dirty: false },
  { ...linked, path: dir + '-fix', detached: true, locked: true, lockReason: '排查中' },
  { ...linked, kind: 'managed', path: dir + '\\task', taskId: 't1', branch: 'task' },
  { ...linked, path: dir + '-old', headSha: '', prunable: true }
]
const items = [{ worktreePath: 'd:/dev/agentdeck/task', taskTitle: '修复超时', taskId: 't1' }]
const inputs = [], confirms = [], visits = [], tasks = []
let reads = 0, refreshes = 0, passed = 0, count
const api = {
  worktrees: async repoDir => {
    reads++
    return ok({ repoDir, mainPath: repoDir, currentPath: repoDir, items: trees })
  },
  worktreeOp: async input => {
    inputs.push(input)
    if (input.op === 'remove' && !input.force) return { ok: false, code: 'dirty-worktree', error: '3 个改动' }
    return ok({ op: input.op, summary: '操作完成' })
  }
}
const actions = {
  api, busy: false, onOpenTask: id => tasks.push(id),
  confirm: async (...args) => { confirms.push(args); return true },
  run: async (call, options) => {
    const result = await call()
    if (result.ok) return result.data
    options.onFailure?.(result)
  }
}
const props = {
  status, refs, actions, items, onRepo: path => visits.push(path), onClose: noop,
  refreshRepos: () => refreshes++, onCount: value => { count = value }
}
const render = node => act(async () => root.render(node))
const button = (text, parent = host) => {
  const node = [...parent.querySelectorAll('button')].find(el => el.textContent === text)
  assert.ok(node, text)
  return node
}
const click = node => act(async () => { node.click() })
const edit = (node, value) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
  node.dispatchEvent(new window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
})
const check = name => { passed++; console.log('[ok]', name) }

try {
  await render(h(GitWorktreeDialog, props))
  const rows = [...host.querySelectorAll('[role=listitem]')]
  assert.equal(rows.length, 5)
  assert.equal(count, 5)
  for (const [index, labels] of [
    ['主工作树', '当前', '有改动'], ['自建', '已干净', 'abcdef0'], ['已锁定 · 排查中', '游离 HEAD'],
    ['托管 · 修复超时'], ['目录已丢失 · 可清理登记', '空分支']
  ].entries()) {
    for (const label of labels) assert.ok(rows[index].textContent.includes(label), label)
    assert.ok(rows[index].querySelector('.gw-wt-name span').title === trees[index].path)
  }
  for (const [index, label, reason] of [
    [0, '跳转', '当前所在工作树'], [0, '移除…', '主工作树'], [2, '移除…', 'git worktree unlock'],
    [3, '跳转', '托管工作树请从任务页打开'], [3, '移除…', '托管工作树'],
    [4, '跳转', '目录已丢失'], [4, '资源管理器', '目录已丢失'], [4, '移除…', '目录已丢失']
  ]) {
    const node = button(label, rows[index])
    assert.ok(node.disabled && node.title.includes(reason), reason)
  }
  check('列表徽标、路径、短 SHA 与禁用原因')

  await click(button('跳转', rows[1]))
  await click(button('跳转', rows[3]))
  await click(button('打开原任务', rows[3]))
  await click(button('资源管理器', rows[1]))
  assert.deepEqual(visits, [trees[1].path])
  assert.deepEqual(tasks, ['t1'])
  assert.deepEqual(inputs.pop(), { dir, op: 'reveal', path: trees[1].path })
  check('跳转、托管限制、原任务与目录定位')

  await click(button('移除…', rows[1]))
  const remove = { dir, op: 'remove', path: trees[1].path, expectedHeadSha }
  assert.deepEqual(inputs, [remove, { ...remove, force: true }])
  assert.deepEqual(confirms[0], ['移除工作树', trees[1].path + ' · 分支 login\n工作区干净，移除后分支与提交保留。', '移除'])
  assert.deepEqual(confirms[1], ['仍然移除？', '该工作树有未提交改动（3 个改动），移除会一并丢弃且不可恢复。分支与提交会保留。', '仍然移除'])
  assert.equal(refreshes, 1)
  assert.equal(reads, 2)
  check('移除二次确认与 force 重试')

  await click(button('清理失效登记 · 1'))
  assert.equal(confirms[2][0], '清理失效登记？')
  assert.equal(confirms[2][2], '清理')
  assert.deepEqual(inputs.at(-1), { dir, op: 'prune', expectedHeadSha })
  assert.equal(reads, 3)
  check('清理失效登记与列表刷新')

  await click(button('添加工作树'))
  const path = host.querySelector('#gw-wt-path')
  const name = host.querySelector('#gw-wt-name')
  const start = host.querySelector('#gw-wt-start')
  assert.equal(start.value, 'HEAD')
  await edit(name, 'search')
  assert.equal(path.value, dir + '-search')
  await edit(name, 'feat/login')
  assert.equal(path.value, dir + '-feat\\login')
  await edit(start, 'origin/main')
  await click(button('添加工作树'))
  assert.deepEqual(inputs.at(-1), { dir, op: 'add', path: dir + '-feat\\login', newBranch: 'feat/login', startPoint: 'origin/main', expectedHeadSha })
  assert.equal(refreshes, 2)
  assert.equal(reads, 4)
  check('目录联动、起点与添加入参')

  await click(button('添加工作树'))
  await edit(host.querySelector('#gw-wt-path'), 'relative')
  await edit(host.querySelector('#gw-wt-name'), 'new')
  assert.equal(host.querySelector('#gw-wt-path').value, 'relative')
  assert.ok(button('添加工作树').disabled && button('添加工作树').title.includes('绝对路径'))
  await click(button('检出已有'))
  assert.deepEqual([...host.querySelector('#gw-wt-branch').options].map(o => o.value), ['', 'free'])
  await click(button('游离检出'))
  assert.equal(button('游离检出').getAttribute('aria-pressed'), 'true')
  await click(button('收起'))
  assert.ok(host.querySelector('form') === null, "host.querySelector('form') 应为 null")
  check('手动目录、绝对路径校验、分支过滤与折叠')

  let finish
  const delayed = { ...api, worktrees: () => new Promise(resolve => { finish = resolve }) }
  await render(h(GitWorktreeDialog, { ...props, actions: { ...actions, api: delayed } }))
  await render(h(GitWorktreeDialog, { ...props, status: { ...status, repoDir: '/other' } }))
  await act(async () => finish(ok({ mainPath: dir, items: [] })))
  assert.equal(count, 5)
  assert.ok(host.textContent.includes('other · 5'))
  check('切换仓库后忽略旧请求')

  const top = { status, dir, refs, repos: [], entries: [], pending: [], commands: {}, openWorktrees: noop, worktreeCount: count }
  await render(h(TopBar, top))
  assert.equal(button('工作树5').querySelector('.gw-tool-count').textContent, '5')
  await render(h(TopBar, { ...top, openWorktrees: undefined }))
  assert.doesNotMatch(host.textContent, /工作树/)
  const legacy = {
    ...api, worktrees: undefined, status: async () => ok(status), refs: async () => ok(refs),
    integrations: async () => ok({ repoDir: dir, items: [] }), outputList: async () => ok([]),
    onChanged: () => noop, onOutput: () => noop
  }
  const repoProps = {
    active: true, location: { dir }, repos: [], tasks: [], choice: { agents: [] },
    onRepo: noop, onProbe: noop, onOpenTask: noop, refreshRepos: noop, addRepo: noop, dismiss: noop
  }
  await render(h(Repository, { ...repoProps, api: legacy }))
  assert.ok(host.querySelector('.gw-topbar'))
  assert.doesNotMatch(host.querySelector('.gw-topbar').textContent, /工作树/)
  check('顶栏角标与旧桥静默降级')
  await render(h(Repository, { ...repoProps, api: { ...legacy, ...api } }))
  await click(button('工作树'))
  assert.equal(host.querySelectorAll('.gw-wt-row').length, 5)
  await click(host.querySelector('.gw-dialog-close'))
  assert.ok(button('工作树5'))
  const unsupported = { ...legacy, worktrees: async () => ({ ok: false, code: 'unsupported', error: 'unsupported' }) }
  await render(h(Repository, { ...repoProps, api: unsupported }))
  await click(button('工作树5'))
  assert.ok(host.querySelector('.gw-wt-dialog') === null, "host.querySelector('.gw-wt-dialog') 应为 null")
  assert.doesNotMatch(host.querySelector('.gw-topbar').textContent, /工作树/)
  check('仓库入口、加载后计数与服务未就绪降级')
  console.log('工作树 UI 冒烟通过，共 ' + passed + ' 组')
} finally {
  await act(async () => root.unmount())
  window.close()
}
