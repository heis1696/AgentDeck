import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out/smoke-ui-git-restack.cjs')

const { window } = new JSDOM('<div id="app"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent']) {
  globalThis[key] = window[key]
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.PointerEvent ||= window.MouseEvent
window.HTMLElement.prototype.setPointerCapture ||= () => {}
window.HTMLElement.prototype.releasePointerCapture ||= () => {}
window.HTMLElement.prototype.scrollIntoView ||= () => {}
window.agentdeck = {
  agents: { list: async () => [] },
  pickDir: async () => '',
  openPath: async () => {}
}

await build({
  stdin: {
    resolveDir: root,
    contents: `
      export { act, createElement } from 'react'
      export { createRoot } from 'react-dom/client'
      export { ui } from './src/renderer/src/ui/interaction-center'
      export { ToastHost } from './src/renderer/src/ui/Toasts'
      export { GitRepoSidebar } from './src/renderer/src/components/git/GitRepoSidebar'
      export { GitRestackDialog } from './src/renderer/src/components/git/GitRestackDialog'
      export { useBranchActions } from './src/renderer/src/components/git/GitWorkbenchView/useBranchActions'
      export { useGitMenu } from './src/renderer/src/components/git/GitContextMenu'
    `
  },
  outfile,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  packages: 'external'
})

const bundle = (await import(pathToFileURL(outfile).href)).default
const { act, createElement, createRoot, ui, ToastHost, GitRepoSidebar, GitRestackDialog, useBranchActions, useGitMenu } = bundle

const host = document.querySelector('#app')
const app = createRoot(host)

const query = (selector, within = host) => within.querySelector(selector)
const all = (selector, within = host) => [...within.querySelectorAll(selector)]
const textOf = node => [node.textContent, node.getAttribute('aria-label'), node.getAttribute('title')].filter(Boolean).join(' ')
const visible = node => !node.closest('[hidden], [aria-hidden=true], .hidden')
function findText(selector, pattern, within = document) {
  const found = all(selector, within).find(node => visible(node) && pattern.test(textOf(node)))
  assert.ok(found, `未找到 ${selector}：${pattern}`)
  return found
}
const button = (pattern, within = document) => findText('button', typeof pattern === 'string' ? new RegExp(pattern) : pattern, within)
async function click(node) {
  assert.ok(node && !node.disabled, `按钮不可用：${node?.textContent}`)
  await act(async () => { node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })) })
}
async function context(node) {
  assert.ok(node, '右键目标不存在')
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 160, clientY: 160 }))
  })
  const menu = query('.gw-ctx-menu', document)
  assert.ok(menu && visible(menu), '未弹出上下文菜单')
  return menu
}
async function closeMenu() {
  await act(async () => { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
}
async function input(node, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
    node.dispatchEvent(new window.Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}
async function waitFor(predicate, description, timeout = 1500) {
  const deadline = Date.now() + timeout
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `等待超时：${description}`)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  }
}
const render = (component, props) => act(async () => app.render(createElement(component, props)))

const shaMain = 'a1b2c3d000000000000000000000000000000000'
const shaOriginMain = 'e4f5a6b000000000000000000000000000000000'
const shaFeatLogin = '9c8d7e6000000000000000000000000000000000'
const shaDevelop = 'd3v310p000000000000000000000000000000000'
const dir = '/repo/restack-demo'

function makeStatus(overrides = {}) {
  return {
    dir,
    repoDir: dir,
    ownership: 'writable-main',
    activeTasks: [],
    branch: 'feat/login',
    headSha: shaFeatLogin,
    detached: false,
    unborn: false,
    ahead: 1,
    behind: 0,
    conflictFiles: [],
    staged: [],
    unstaged: [],
    untracked: [],
    truncated: false,
    totalEntries: 0,
    branches: [],
    ...overrides
  }
}

function makeRefs(overrides = {}) {
  return {
    localBranches: [
      { name: 'feat/login', sha: shaFeatLogin, current: true, ahead: 1, behind: 0, isIntegration: false, behindBase: 3 },
      { name: 'feat/search', sha: '1111111000000000000000000000000000000000', current: false, ahead: 0, behind: 0, isIntegration: false, mergedInto: 'main' },
      { name: 'feat/merged-gone', sha: '2222222000000000000000000000000000000000', current: false, upstream: 'origin/feat/merged-gone', upstreamGone: true, mergedInto: 'main', behindBase: 4, ahead: 0, behind: 0, isIntegration: false },
      { name: 'fix/retry', sha: '3333333000000000000000000000000000000000', current: false, upstream: 'origin/fix/retry', upstreamGone: true, behindBase: 2, ahead: 2, behind: 0, isIntegration: false },
      { name: 'main', sha: shaMain, current: false, upstream: 'origin/main', ahead: 0, behind: 2, isIntegration: false },
      { name: 'develop', sha: shaDevelop, current: false, ahead: 0, behind: 0, isIntegration: false }
    ],
    remoteBranches: [
      { name: 'origin/main', remote: 'origin', shortName: 'main', sha: shaOriginMain }
    ],
    tags: [],
    stashes: [],
    baseBranch: {
      name: 'main',
      sha: shaMain,
      upstreamRef: 'refs/remotes/origin/main',
      upstreamSha: shaOriginMain,
      source: 'remote-head'
    },
    ...overrides
  }
}

function makeHarness(apiOverrides = {}) {
  const calls = { branchOp: [], restackPlan: [], restack: [], compareRefs: [] }
  let planImpl = async req => ({
    ok: true,
    data: {
      branch: 'feat/login',
      headSha: shaFeatLogin,
      onto: req.onto,
      from: '0000000000000000000000000000000000000001',
      commits: [
        { sha: 'c100000000000000000000000000000000000001', shortHash: 'c100000', subject: 'feat: 登录页接入验证码', author: '小明', authorDate: '2026-12-28T10:00:00Z', parents: [] },
        { sha: 'c200000000000000000000000000000000000002', shortHash: 'c200000', subject: 'fix: 验证码过期提示', author: '小明', authorDate: '2026-12-28T11:00:00Z', parents: ['c100000000000000000000000000000000000001'] },
        { sha: 'c300000000000000000000000000000000000003', shortHash: 'c300000', subject: 'fixup! fix: 验证码过期提示', author: '小明', authorDate: '2026-12-28T12:00:00Z', parents: ['c200000000000000000000000000000000000002'] }
      ],
      mergeCount: 1,
      upToDate: false,
      preview: 'clean',
      conflictFiles: [],
      updateRefsSupported: true,
      movableBranches: ['feat/stack-b']
    }
  })
  let restackImpl = async req => ({
    ok: true,
    data: {
      branch: 'feat/login',
      onto: req.onto,
      from: '0000000000000000000000000000000000000001',
      oldHeadSha: shaFeatLogin,
      newHeadSha: 'n3wh3ad000000000000000000000000000000000',
      replayed: 3,
      skipped: 1,
      summary: '已完成 Restack'
    }
  })

  const api = {
    branchOp: async req => { calls.branchOp.push(req); return { ok: true, data: { op: req.op, branch: req.name, summary: '完成' } } },
    tagOp: async req => ({ ok: true, data: { op: req.op, name: req.name, summary: '完成' } }),
    stashOp: async req => ({ ok: true, data: { op: req.op, summary: '完成' } }),
    commitOp: async req => ({ ok: true, data: { op: req.op, summary: '完成' } }),
    compareRefs: async req => {
      calls.compareRefs.push(req)
      return {
        ok: true,
        data: {
          baseRef: req.baseRef,
          targetRef: req.targetRef,
          baseSha: shaMain,
          targetSha: shaOriginMain,
          mode: 'three-dot',
          effectiveMode: 'three-dot',
          aheadCount: 2,
          behindCount: 0,
          totalAdditions: 10,
          totalDeletions: 2,
          files: []
        }
      }
    },
    restackPlan: async req => { calls.restackPlan.push(req); return planImpl(req) },
    restack: async req => { calls.restack.push(req); return restackImpl(req) },
    ...apiOverrides
  }

  const actions = {
    api,
    busy: false,
    choice: { agents: [], agentId: '', onAgent: () => {} },
    run: async call => {
      const res = await call()
      return res.ok ? res.data : undefined
    },
    confirm: async () => true,
    confirmIfActive: async () => true,
    createBranch: () => {},
    createTag: () => {},
    reset: () => {},
    dispatch: async () => {},
    onOpenTask: () => {}
  }

  const commands = {
    confirm: actions.confirm,
    confirmIfActive: actions.confirmIfActive,
    stash: async () => {},
    open: () => {},
    createBranch: () => {},
    createTag: () => {},
    reset: () => {},
    dialog: null
  }

  return {
    calls,
    api,
    actions,
    commands,
    setPlanImpl: fn => { planImpl = fn },
    setRestackImpl: fn => { restackImpl = fn }
  }
}

let passed = 0
async function check(name, fn) {
  window.localStorage.clear()
  await act(async () => { ui.toast.clear() })
  await fn()
  passed++
  console.log(`[ok] ${name}`)
}

// ① 徽标文案与 pill 类（已并入 / 上游已删 / 落后 ↓3）
await check('徽标文案、pill 类与叠加顺序', async () => {
  const { actions, commands } = makeHarness()
  const status = makeStatus()
  const refs = makeRefs()
  await render(GitRepoSidebar, {
    status,
    items: [],
    onReview: () => {},
    actions,
    commands,
    refs,
    width: 300
  })

  const health = query('.gw-tree-health')
  assert.ok(health, '存在体检信号时应渲染 gw-tree-health')
  assert.match(findText('.gw-pill.gw-pill-ok', /已并入 main · 2/, health).textContent, /已并入 main · 2/)
  assert.match(findText('.gw-pill.gw-pill-warn', /上游已删 · 2/, health).textContent, /上游已删 · 2/)
  const basePill = findText('.gw-pill.gw-pill-muted', /基础分支 main/, health)
  assert.match(basePill.getAttribute('title') || '', /远端 HEAD/)

  const rowFeatLogin = findText('.gw-branch-row', /feat\/login/)
  const behindPill = query('.gw-pill.gw-pill-accent.gw-branch-flag', rowFeatLogin)
  assert.equal(behindPill?.textContent, '落后 ↓3')
  const restackBtn = query('.gw-branch-restack', rowFeatLogin)
  assert.equal(restackBtn?.textContent.trim(), 'Restack', '当前且落后分支应常显 Restack 按钮')

  const rowFeatSearch = findText('.gw-branch-row', /feat\/search/)
  assert.equal(query('.gw-pill.gw-pill-ok.gw-branch-flag', rowFeatSearch)?.textContent, '已并入')
  assert.equal(query('.gw-pill.gw-pill-accent', rowFeatSearch), null, '已并入分支不得显示落后徽标')
  const delBtn = query('.gw-branch-del', rowFeatSearch)
  assert.equal(delBtn?.textContent.trim(), '删除', '非当前且已并入分支应包含删除按钮')

  // 已并入 + 上游已删：只显示已并入 -> 上游已删，不显示落后
  const rowMergedGone = findText('.gw-branch-row', /feat\/merged-gone/)
  assert.deepEqual(
    all('.gw-branch-flag', rowMergedGone).map(node => node.textContent),
    ['已并入', '上游已删']
  )

  // 未并入 + 上游已删 + 落后：同时显示上游已删 -> 落后
  const rowFixRetry = findText('.gw-branch-row', /fix\/retry/)
  assert.deepEqual(
    all('.gw-branch-flag', rowFixRetry).map(node => node.textContent),
    ['上游已删', '落后 ↓2']
  )
})

// ② 点击「已并入」胶囊筛选与恢复 + 关键字叠加 + 改选基础分支
await check('胶囊筛选叠加关键字与改选基础分支', async () => {
  const { actions, commands } = makeHarness()
  await render(GitRepoSidebar, {
    status: makeStatus(),
    items: [],
    onReview: () => {},
    actions,
    commands,
    refs: makeRefs(),
    width: 300
  })

  const health = query('.gw-tree-health')
  const mergedChip = findText('.gw-pill.gw-pill-ok', /已并入 main · 2/, health)
  await click(mergedChip)
  assert.deepEqual(
    all('.gw-branch-row').map(node => query('.gw-clip', node)?.textContent),
    ['feat/search', 'feat/merged-gone'],
    '点击已并入胶囊后列表应只剩已并入分支'
  )

  // 与关键字筛选框叠加（AND）
  await input(query('.gw-nav-filter'), 'merged-gone')
  assert.deepEqual(
    all('.gw-branch-row').map(node => query('.gw-clip', node)?.textContent),
    ['feat/merged-gone'],
    '已并入筛选应与关键字筛选 AND 叠加'
  )
  await input(query('.gw-nav-filter'), '')
  await click(mergedChip)
  assert.equal(all('.gw-branch-row').length, 6, '再点已并入胶囊应恢复全部本地分支')

  // 点击「基础分支 main」改选基础分支并写入 localStorage
  await click(findText('.gw-pill.gw-pill-muted', /基础分支 main/, health))
  const menu = query('.gw-ctx-menu', document)
  assert.ok(menu, '点击基础分支胶囊应打开选择菜单')
  await click(findText('.gw-ctx-item', /^develop/, menu))
  assert.equal(window.localStorage.getItem(`git-base-override:${dir}`), 'develop')
  assert.ok(findText('.gw-pill.gw-pill-muted', /基础分支 develop/, query('.gw-tree-health')))
  const rowFeatLogin = findText('.gw-branch-row', /feat\/login/)
  assert.match(query('.gw-pill.gw-pill-accent', rowFeatLogin).getAttribute('title') || '', /未重算/)
})

// ③ 右键当前分支菜单含「Restack 到最新 main…」+ 非当前切换并 Restack + 快速菜单
await check('右键菜单与分支快速菜单 Restack 入口', async () => {
  const { calls, actions, commands } = makeHarness()
  const restackCalls = []
  const status = makeStatus()
  const refs = makeRefs()

  await render(GitRepoSidebar, {
    status,
    items: [],
    onReview: () => {},
    onRestack: (branch, chooseOnto) => restackCalls.push({ branch, chooseOnto }),
    actions,
    commands,
    refs,
    width: 300
  })

  // 当前分支右键菜单
  await context(findText('.gw-branch-row', /feat\/login/))
  const latestItem = findText('.gw-ctx-menu .gw-ctx-item', /Restack 到最新 main…/)
  findText('.gw-ctx-menu .gw-ctx-item', /^Restack 到…/)
  await click(latestItem)
  assert.deepEqual(restackCalls.at(-1), { branch: 'feat/login', chooseOnto: undefined })

  // 非当前分支「切换并 Restack 到最新 main…」：先 checkout 再回调 onRestack
  await context(findText('.gw-branch-row', /fix\/retry/))
  const switchAndRestack = findText('.gw-ctx-menu .gw-ctx-item', /切换并 Restack 到最新 main…/)
  await click(switchAndRestack)
  await waitFor(() => calls.branchOp.length === 1 && restackCalls.length === 2, '切换并 Restack 应先 checkout 再打开确认框')
  assert.equal(calls.branchOp[0].op, 'checkout')
  assert.equal(calls.branchOp[0].name, 'fix/retry')
  assert.deepEqual(restackCalls.at(-1), { branch: 'fix/retry', chooseOnto: undefined })

  // 分支快速菜单（useBranchActions）
  function QuickMenuProbe() {
    const { open, menu } = useGitMenu(false)
    const { openBranchQuickMenu } = useBranchActions({
      api: actions.api,
      run: actions.run,
      open,
      refs,
      commands,
      status,
      busy: false,
      disabled: false,
      openCompare: () => {},
      onRestack: (branch, chooseOnto) => restackCalls.push({ quick: true, branch, chooseOnto })
    })
    return createElement('div', null,
      createElement('button', { type: 'button', onClick: openBranchQuickMenu }, '打开分支菜单'),
      menu
    )
  }
  await render(QuickMenuProbe, {})
  await click(button(/^打开分支菜单$/))
  findText('.gw-ctx-menu .gw-ctx-item', /Restack 到最新 main…/)
  await click(findText('.gw-ctx-menu .gw-ctx-item', /^Restack 到…/))
  assert.deepEqual(restackCalls.at(-1), { quick: true, branch: 'feat/login', chooseOnto: true })

  // base 不存在时不出现 Restack 项
  await render(GitRepoSidebar, {
    status,
    items: [],
    onReview: () => {},
    onRestack: () => {},
    actions,
    commands,
    refs: makeRefs({ baseBranch: { name: '', source: 'none' } }),
    width: 300
  })
  await context(findText('.gw-branch-row', /feat\/login/))
  assert.equal(all('.gw-ctx-menu .gw-ctx-item', document).some(node => /Restack/.test(node.textContent || '')), false)
  await closeMenu()
})

// ④ 对话框正常态列出 3 条提交、主按钮「Restack 3 个提交」、点击后调用 api.restack 且 onDone 被调用
await check('GitRestackDialog 正常态、切换基底、>8 截断与执行提交', async () => {
  const harness = makeHarness()
  const status = makeStatus()
  const refs = makeRefs()
  const doneResults = []
  let closed = false

  function DialogWithToasts(dialogProps) {
    return createElement('div', null,
      createElement(ToastHost),
      createElement(GitRestackDialog, dialogProps)
    )
  }

  await render(DialogWithToasts, {
    status,
    refs,
    baseBranch: refs.baseBranch,
    actions: harness.actions,
    onClose: () => { closed = true },
    onDone: data => { doneResults.push(data) }
  })

  await waitFor(() => !!query('.gw-restack-dialog table', document), '加载 Restack 计划表格')
  const dlg = query('.gw-restack-dialog', document)
  assert.equal(harness.calls.restackPlan[0].onto, shaMain)
  assert.equal(all('tbody tr', dlg).length, 3, '应列出 3 条待重放提交')
  assert.equal(query('.gw-pill.gw-pill-muted', dlg)?.textContent, '并入上一条', 'fixup! 应标「并入上一条」')
  assert.match(dlg.textContent, /1 个合并提交会被展平/)
  assert.match(dlg.textContent, /未发现冲突/)
  assert.match(dlg.textContent, /同时移动：feat\/stack-b/)
  assert.equal(query('.gw-restack-check input[type=checkbox]', dlg).checked, true, 'updateRefs 应默认勾选')

  await waitFor(() => /远端领先 2/.test(dlg.textContent || ''), '应显示 compareRefs 返回的远端领先 2')
  // 切换基底到远端 origin/main 并确认重新触发 restackPlan
  const radios = all('.gw-restack-onto input[type=radio]', dlg)
  assert.equal(radios.length, 2)
  await click(radios[1])
  await waitFor(() => harness.calls.restackPlan.length === 2, '切换基底应重新请求 restackPlan')
  assert.equal(harness.calls.restackPlan[1].onto, shaOriginMain)

  const submitBtn = button(/^Restack 3 个提交$/, dlg)
  await click(submitBtn)
  await waitFor(() => harness.calls.restack.length === 1 && doneResults.length === 1, '应提交 api.restack 并调用 onDone')

  assert.deepEqual(harness.calls.restack[0], {
    dir,
    onto: shaOriginMain,
    updateRefs: true,
    expectedHeadSha: shaFeatLogin,
    expectedBranch: 'feat/login'
  })
  assert.equal(closed, true)
  assert.ok(ui.getState().toasts.some(t => t.kind === 'success' && /已 Restack：feat\/login · 3 个提交重放到 e4f5a6b 之上 · 1 个空提交被跳过/.test(t.text)))

  // >8 条提交时最多展示 8 行并显示「… 共 10 个提交」
  harness.setPlanImpl(async req => ({
    ok: true,
    data: {
      branch: 'feat/login',
      headSha: shaFeatLogin,
      onto: req.onto,
      from: '0000000000000000000000000000000000000001',
      commits: Array.from({ length: 10 }, (_, idx) => ({
        sha: `c${String(idx).padStart(39, '0')}`,
        shortHash: `c00000${idx}`,
        subject: `commit ${idx + 1}`,
        author: '小明',
        authorDate: '2026-12-28T10:00:00Z',
        parents: []
      })),
      mergeCount: 0,
      upToDate: false,
      preview: 'unknown',
      conflictFiles: [],
      previewReason: '共同祖先距离过远，跳过预检',
      updateRefsSupported: false,
      movableBranches: []
    }
  }))
  await render(DialogWithToasts, {
    key: 'many-commits',
    status,
    refs,
    baseBranch: refs.baseBranch,
    actions: harness.actions,
    onClose: () => {},
    onDone: () => {}
  })
  await waitFor(() => all('.gw-restack-dialog tbody tr', document).length === 8, '加载 10 条提交计划')
  const dlgMany = query('.gw-restack-dialog', document)
  assert.equal(all('tbody tr', dlgMany).length, 8, '最多展示 8 条提交')
  assert.match(query('.gw-restack-more', dlgMany)?.textContent || '', /… 共 10 个提交/)
  assert.match(dlgMany.textContent, /共同祖先距离过远，跳过预检/)
  assert.equal(query('.gw-restack-check', dlgMany), null, 'updateRefsSupported=false 时应隐藏勾选框')
})

// ⑤ 预检 conflict 态主按钮「仍然 Restack」
await check('GitRestackDialog 预检 conflict 态与冲突列表', async () => {
  const harness = makeHarness()
  harness.setPlanImpl(async req => ({
    ok: true,
    data: {
      branch: 'feat/login',
      headSha: shaFeatLogin,
      onto: req.onto,
      from: '0000000000000000000000000000000000000001',
      commits: [
        { sha: 'c100000000000000000000000000000000000001', shortHash: 'c100000', subject: 'feat: 修改登录', author: '小明', authorDate: '2026-12-28T10:00:00Z', parents: [] }
      ],
      mergeCount: 0,
      upToDate: false,
      preview: 'conflict',
      conflictFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'],
      updateRefsSupported: true,
      movableBranches: []
    }
  }))
  harness.setRestackImpl(async () => ({
    ok: false,
    code: 'conflict',
    error: '变基遇到冲突',
    conflictKind: 'rebase',
    conflictFiles: ['src/a.ts']
  }))

  let closed = false
  await render(GitRestackDialog, {
    key: 'conflict-dlg',
    status: makeStatus(),
    refs: makeRefs(),
    baseBranch: makeRefs().baseBranch,
    actions: harness.actions,
    onClose: () => { closed = true },
    onDone: () => {}
  })

  await waitFor(() => !!query('.gw-restack-dialog .gw-restack-files', document), '加载冲突预检列表')
  const dlg = query('.gw-restack-dialog', document)
  assert.equal(all('.gw-restack-files li', dlg).length, 6, '5 个文件 + 1 条总数提示')
  assert.ok(query('.gw-restack-note.is-warn', dlg), 'conflict 预检应呈黄色警示')
  const btn = button(/^仍然 Restack$/, dlg)
  await click(btn)
  await waitFor(() => harness.calls.restack.length === 1 && closed, 'conflict 失败后应交给 run 处理并关闭弹窗不另弹框')
  assert.equal(ui.getState().confirm, null, '不应另弹二次确认框')
})

// ⑥ up-to-date / blocked 态只有「关闭」
await check('GitRestackDialog up-to-date 与 blocked 态只有关闭', async () => {
  const harness = makeHarness()
  const refs = makeRefs()

  harness.setPlanImpl(async req => ({
    ok: true,
    data: {
      branch: 'feat/login',
      headSha: shaFeatLogin,
      onto: req.onto,
      from: req.onto,
      commits: [],
      mergeCount: 0,
      upToDate: true,
      preview: 'clean',
      conflictFiles: [],
      updateRefsSupported: true,
      movableBranches: []
    }
  }))
  await render(GitRestackDialog, {
    key: 'uptodate-dlg',
    status: makeStatus(),
    refs,
    baseBranch: refs.baseBranch,
    actions: harness.actions,
    onClose: () => {},
    onDone: () => {}
  })
  await waitFor(() => !!query('.gw-restack-dialog .gw-restack-note.is-ok', document), '渲染 up-to-date 态')
  let dlg = query('.gw-restack-dialog', document)
  assert.match(dlg.textContent, /已在 main 最新提交之上，无需 Restack/)
  assert.deepEqual(all('.gw-dialog-foot button', dlg).map(node => node.textContent.trim()), ['关闭'])

  harness.setPlanImpl(async req => ({
    ok: true,
    data: {
      branch: 'feat/login',
      headSha: shaFeatLogin,
      onto: req.onto,
      from: '',
      commits: [],
      mergeCount: 0,
      upToDate: false,
      preview: 'unknown',
      conflictFiles: [],
      updateRefsSupported: true,
      movableBranches: [],
      blocked: '工作区有 2 个未提交改动。请先提交或贮藏后再 Restack。'
    }
  }))
  await render(GitRestackDialog, {
    key: 'blocked-dlg',
    status: makeStatus(),
    refs,
    baseBranch: refs.baseBranch,
    actions: harness.actions,
    onClose: () => {},
    onDone: () => {}
  })
  await waitFor(() => !!query('.gw-restack-dialog[role=alertdialog]', document), '渲染 blocked 态')
  dlg = query('.gw-restack-dialog', document)
  assert.ok(query('.gw-restack-note.is-warn', dlg), 'blocked 态应为黄色提示')
  assert.match(dlg.textContent, /工作区有 2 个未提交改动/)
  assert.deepEqual(all('.gw-dialog-foot button', dlg).map(node => node.textContent.trim()), ['关闭'])
})

// ⑦ api.restackPlan 为 undefined（旧 preload）时 Restack 入口全部隐藏且不报错
await check('旧 preload (restackPlan=undefined) 隐藏 Restack 入口且不报错', async () => {
  const { actions, commands } = makeHarness({ restackPlan: undefined, restack: undefined, compareRefs: undefined })
  const status = makeStatus()
  const refs = makeRefs()

  await render(GitRepoSidebar, {
    status,
    items: [],
    onReview: () => {},
    onRestack: () => {},
    actions,
    commands,
    refs,
    width: 300
  })

  const rowFeatLogin = findText('.gw-branch-row', /feat\/login/)
  assert.equal(all('button', rowFeatLogin).some(node => /Restack/.test(node.textContent || '')), false, '旧 preload 下分支行不得显示 Restack 按钮')

  await context(rowFeatLogin)
  assert.equal(all('.gw-ctx-menu .gw-ctx-item', document).some(node => /Restack/.test(node.textContent || '')), false, '旧 preload 下右键菜单不得出现 Restack 项')
  await closeMenu()

  function LegacyQuickMenu() {
    const { open, menu } = useGitMenu(false)
    const { openBranchQuickMenu } = useBranchActions({
      api: actions.api,
      run: actions.run,
      open,
      refs,
      commands,
      status,
      busy: false,
      disabled: false,
      openCompare: () => {},
      onRestack: () => {}
    })
    return createElement('div', null,
      createElement('button', { type: 'button', onClick: openBranchQuickMenu }, '打开旧版分支菜单'),
      menu
    )
  }
  await render(LegacyQuickMenu, {})
  await click(button(/^打开旧版分支菜单$/))
  assert.equal(all('.gw-ctx-menu .gw-ctx-item', document).some(node => /Restack/.test(node.textContent || '')), false, '旧 preload 下分支快速菜单不得出现 Restack 项')
  await closeMenu()
})

await act(async () => { app.unmount() })
window.close()
console.log(`Git restack UI smoke passed: ${passed} groups verified`)
