import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out/smoke-ui-git-workbench.cjs')
const pureOnly = process.argv.includes('--pure-only')
const { window } = new JSDOM('<div id=app></div>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent']) globalThis[key] = window[key]
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.PointerEvent ||= window.MouseEvent
window.HTMLElement.prototype.setPointerCapture ||= () => {}
window.HTMLElement.prototype.releasePointerCapture ||= () => {}
let clipboard = ''
Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: {
  writeText: async value => { clipboard = value }, readText: async () => clipboard
} })
const agents = [
  { id: 'ag_git', name: 'Git 助手', backend: 'codex', color: '', presetId: undefined },
  { id: 'ag_triage', name: '分诊', backend: 'codex', color: '' },
  { id: 'dev', name: '开发', backend: 'codex', color: '' }
]
let pickedDir = ''
let pickCount = 0
const openedUrls = []
window.agentdeck = {
  agents: { list: async () => agents },
  pickDir: async () => { pickCount++; return pickedDir },
  openPath: async target => { openedUrls.push(target) }
}
await build({
  stdin: { resolveDir: root, contents: `
    export { buildSideBySideDiff, computeCommitLanes, parseGitLogOutput, parsePorcelainV2Z, sanitizeGitOutput } from './src/shared/git-ui'
    ${pureOnly ? '' : `
      export { act, createElement } from 'react'
      export { createRoot } from 'react-dom/client'
      export { ui } from './src/renderer/src/ui/interaction-center'
      export { ToastHost } from './src/renderer/src/ui/Toasts'
      export { GitWorkbenchView } from './src/renderer/src/components/git/GitWorkbenchView'
      export { GitDiffViewer } from './src/renderer/src/components/git/GitDiffViewer'
      export { TaskDetail } from './src/renderer/src/components/TaskDetail'
    `}
  ` },
  outfile, bundle: true, format: 'cjs', platform: 'node', jsx: 'automatic', packages: 'external'
})
const bundle = (await import(pathToFileURL(outfile).href)).default
const { buildSideBySideDiff, computeCommitLanes, parseGitLogOutput, parsePorcelainV2Z, sanitizeGitOutput } = bundle

const diff = 'diff --git a/a b/a\r\n--- a/a\r\n+++ b/a\r\n@@ -3,3 +3,2 @@\r\n-old\r\n-removed\r\n+new\r\n same\r\n@@ -9 +8,2 @@\r\n same\r\n+added\r\n\\ No newline at end of file\r\n'
const rows = buildSideBySideDiff(diff)
assert.deepEqual(rows.map(row => [row.oldKind, row.newKind]), [
  ['empty', 'empty'], ['del', 'add'], ['del', 'empty'], ['ctx', 'ctx'], ['empty', 'empty'], ['ctx', 'ctx'], ['empty', 'add']
])
assert.equal(rows[3].oldNo, 5)
assert.equal(rows.at(-1).newNo, 9)
assert.equal(rows[1].newText, 'new')
assert.deepEqual(rows.filter(row => row.kind === 'hunk').map(row => [row.hunkIndex, row.hunkText]), [
  [0, '@@ -3,3 +3,2 @@'], [1, '@@ -9 +8,2 @@']
])
const raw = ['# branch.head main', '# branch.ab +4 -2', '1 MM N... 100644 100644 100644 a b 双 状态',
  '2 R. N... 100644 100644 100644 a b R100 new name', '旧 名', '? a b', '? .agentdeck-worktrees/hidden',
  'u UU N... 100644 100644 100644 100644 a b c 冲 突', ''].join('\0')
const parsed = parsePorcelainV2Z(raw)
assert.deepEqual([parsed.branch, parsed.ahead, parsed.behind, parsed.staged[1].origPath], ['main', 4, 2, '旧 名'])
assert.deepEqual(parsed.conflictFiles, ['冲 突'])
assert.deepEqual(parsed.untracked.map(entry => entry.path), ['a b'])
assert.equal(parsePorcelainV2Z(raw, 1).truncated, true)
assert.doesNotMatch(sanitizeGitOutput('https://user:secret@example.org\nAuthorization: Bearer secret'), /secret/)
assert.equal(sanitizeGitOutput('https://abc@host http://user:pass@host'), 'https://***@host http://***@host')
assert.equal(sanitizeGitOutput('Authorization: Bearer partial'), 'Authorization: Bearer ***')
assert.equal(sanitizeGitOutput('Authorization: abc\nnext'), 'Authorization: ***\nnext')

const head = 'a'.repeat(40)
const firstParent = 'b'.repeat(40)
const secondParent = 'c'.repeat(40)
const base = 'd'.repeat(40)
const record = fields => `\x1e${fields.join('\x1f')}\n`
const logRaw = record([head, 'aaaaaaa', `${firstParent} ${secondParent}`, '作者', 'author@example.test', '2026-12-14T10:00:00+08:00',
  'HEAD -> refs/heads/main, refs/heads/feature/search, refs/remotes/origin/main, tag: refs/tags/v1.0, refs/heads/agentdeck/task-42, refs/remotes/origin/HEAD, refs/stash', '合并提交']) +
  record([firstParent, '', base, 'Alice', 'alice@example.test', '2026-12-13T10:00:00+08:00', '', '搜索\x1f修复']) +
  record([secondParent, 'ccccccc', base, 'Bob', 'bob@example.test', '2026-12-12T10:00:00+08:00', '', '侧分支']) +
  record([base, 'ddddddd', '', 'Root', 'root@example.test', '2026-12-11T10:00:00+08:00', '', '初始提交']) +
  '\x1eincomplete\x1frecord\n'
const commits = parseGitLogOutput(logRaw)
assert.deepEqual(parseGitLogOutput(''), [])
assert.equal(commits.length, 4)
assert.deepEqual(commits[0].parents, [firstParent, secondParent])
assert.deepEqual(commits[0].refs, [
  { name: 'main', kind: 'head', isHead: true },
  { name: 'feature/search', kind: 'branch' },
  { name: 'origin/main', kind: 'remote' },
  { name: 'v1.0', kind: 'tag' },
  { name: 'agentdeck/task-42', kind: 'integration' }
])
assert.equal(commits[1].shortHash, firstParent.slice(0, 7))
assert.equal(commits[1].subject, '搜索\x1f修复')
assert.deepEqual(commits[3].parents, [])
const originalCommits = structuredClone(commits)
const lanes = computeCommitLanes(commits)
assert.deepEqual(commits, originalCommits)
assert.deepEqual(computeCommitLanes([]), [])
assert.deepEqual(lanes.map(row => row.hash), commits.map(commit => commit.hash))
assert.ok(lanes[0].laneCount >= 2 && lanes[0].outgoing.some(edge => edge.kind === 'branch-out'))
assert.ok(lanes.some(row => row.outgoing.some(edge => edge.kind === 'merge-in')))
for (const [index, lane] of lanes.entries()) {
  assert.ok(lane.col >= 0 && lane.col < lane.laneCount && lane.colorIndex >= 0 && lane.colorIndex < 8)
  if (index + 1 < lanes.length) {
    assert.deepEqual([...new Set(lane.outgoing.map(edge => edge.toCol))].sort(),
      [...new Set(lanes[index + 1].incoming.map(edge => edge.fromCol))].sort())
  }
}
const manyRoots = Array.from({ length: 12 }, (_, index) => ({ hash: `root-${index}`, parents: [] }))
assert.ok(computeCommitLanes(manyRoots).every(row => row.colorIndex >= 0 && row.colorIndex < 8))

if (pureOnly) {
  window.close()
  console.log('Git workbench pure smoke passed: log parsing, commit lanes, porcelain, diff and sanitization')
  process.exit(0)
}

const { act, createRoot, createElement, ui, GitWorkbenchView, GitDiffViewer } = bundle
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
async function click(node, options = {}) {
  assert.ok(node && !node.disabled && node.getAttribute('aria-disabled') !== 'true', `按钮不可用：${node?.textContent}`)
  await act(async () => { node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ...options })) })
}
let menuUsesOpenClass = false
async function context(node) {
  assert.ok(node, '右键目标不存在')
  await act(async () => { node.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 200, clientY: 180 })) })
  const menu = query('.gw-ctx-menu', document)
  assert.ok(menu && visible(menu) && menu.style.display !== 'none', '未显示自定义右键菜单')
  menuUsesOpenClass = menu.classList.contains('open')
}
const menuItem = pattern => findText('.gw-ctx-menu .gw-ctx-item', pattern)
function assertMenuClosed() {
  const menu = query('.gw-ctx-menu', document)
  assert.ok(!menu || !visible(menu) || menu.style.display === 'none' || (menuUsesOpenClass && !menu.classList.contains('open')), '右键菜单未关闭')
}
async function closeMenu() {
  await act(async () => { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  assertMenuClosed()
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
async function waitFor(predicate, description, timeout = 1800) {
  const deadline = Date.now() + timeout
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `等待超时：${description}`)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
  }
}
async function confirm(danger = true) {
  const request = ui.getState().confirm
  assert.ok(request, '未请求二次确认')
  if (danger) assert.equal(request.danger, true)
  await act(async () => { ui.confirmHost.respond(true) })
  return request
}
const render = (component, props) => act(async () => app.render(createElement(component, props)))
const hunkHashes = ['1'.repeat(64), '2'.repeat(64)]
const patch = { file: 'a.txt', scope: 'unstaged', diff, additions: 2, deletions: 2, binary: false, truncated: false, empty: false, hunkHashes }
const hunkCalls = []
const diffProps = { data: patch, canApplyHunk: true, onApplyHunk: (...args) => hunkCalls.push(args) }
await render(GitDiffViewer, { ...diffProps, data: { ...patch, truncated: true } })
assert.ok(query('[data-layout=unified]'), '默认使用统一视图')
await click(button(/左右分栏/))
assert.ok(query('[data-layout=split]'))
assert.equal(window.localStorage.getItem('agentdeck:git-workbench:diff-layout'), 'split', '记住差异布局')
assert.match(host.textContent, /256 KB/)
assert.equal(all('.gw-hunk-acts').length, 0)
await render(GitDiffViewer, diffProps)
let hunkBars = all('.gw-hunk-acts')
assert.equal(hunkBars.length, 2)
await click(button(/暂存此块/, hunkBars[1]))
assert.deepEqual(hunkCalls.at(-1), ['stage', 1, '@@ -9 +8,2 @@', hunkHashes[1]])
await click(button(/丢弃此块/, hunkBars[0]))
if (ui.getState().confirm) await confirm()
assert.deepEqual(hunkCalls.at(-1), ['discard', 0, '@@ -3,3 +3,2 @@', hunkHashes[0]])
await click(button(/统一内联/))
assert.match(query('[data-layout=unified]').textContent, /-removed/)
hunkBars = all('.gw-hunk-acts')
assert.equal(hunkBars.length, 2)
await click(button(/暂存此块/, hunkBars[1]))
assert.deepEqual(hunkCalls.at(-1), ['stage', 1, '@@ -9 +8,2 @@', hunkHashes[1]])
await click(button(/左右分栏/))
await key(window, '/')
assert.ok(document.activeElement === query('input'), "document.activeElement 应为 query('input')")
await input(query('input'), 'same')
assert.match(host.textContent, /1\/2/)
await click(button(/下一匹配/))
assert.match(host.textContent, /2\/2/)
await click(button(/下一改动/))
assert.match(query('[data-current=true]').textContent, /@@ -3/)
await click(button(/自动换行/))
assert.ok(query('[data-wrap=true]'))
await render(GitDiffViewer, { ...diffProps, data: { ...patch, scope: 'staged' } })
assert.equal(all('.gw-hunk-acts').length, 2)
await click(button(/取消暂存此块/, all('.gw-hunk-acts')[1]))
assert.deepEqual(hunkCalls.at(-1), ['unstage', 1, '@@ -9 +8,2 @@', hunkHashes[1]])
await render(GitDiffViewer, { ...diffProps, hunkBusy: true })
assert.ok(all('.gw-hunk-acts button').length > 0 && all('.gw-hunk-acts button').every(node => node.disabled))
const hunkCountBeforeMissing = hunkCalls.length
await render(GitDiffViewer, { ...diffProps, data: { ...patch, hunkHashes: undefined } })
assert.ok(all('.gw-hunk-acts button').length > 0 && all('.gw-hunk-acts button').every(node => node.disabled), '缺少 hunkHashes 时必须禁用分块按钮')
await act(async () => { all('.gw-hunk-acts button')[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
assert.equal(hunkCalls.length, hunkCountBeforeMissing, '缺少 hunkHashes 时点击不得触发 applyHunk')
for (const data of [
  { ...patch, scope: 'commit' }, { ...patch, scope: 'range' }, { ...patch, scope: 'untracked' },
  { ...patch, binary: true }, { ...patch, diff: '@@@ -1,1 -1,1 +1,1 @@@\n combined\n' }
]) {
  await render(GitDiffViewer, { ...diffProps, data })
  assert.equal(all('.gw-hunk-acts').length, 0, `不应显示 Hunk 操作：${data.scope}`)
}
await render(GitDiffViewer, { ...diffProps, canApplyHunk: false })
assert.equal(all('.gw-hunk-acts').length, 0)
await render(GitDiffViewer, { data: { ...patch, binary: true } })
assert.match(host.textContent, /二进制/)
await render(GitDiffViewer, { data: { ...patch, scope: 'staged', empty: true, diff: '' } })
assert.match(host.textContent, /没有可显示/)

const embeddedCarriageReturn = '@@ -1,1 +1,2 @@\n-old\n+foo\r@@ -99,1 +99,1 @@\n+bar\n@@ -3,1 +4,1 @@\n-before\n+after\n'
await render(GitDiffViewer, { ...diffProps, data: { ...patch, diff: embeddedCarriageReturn } })
for (const layout of ['split', 'unified']) {
  if (layout === 'unified') await click(button(/统一内联/))
  assert.ok(query(`[data-layout=${layout}]`))
  assert.deepEqual(all('.gw-hunk-bar code').map(node => node.textContent), ['@@ -1,1 +1,2 @@', '@@ -3,1 +4,1 @@'])
  assert.equal(all('.gw-hunk-acts').length, 2, `${layout} 不应将正文中的裸回车误计为 Hunk`)
  assert.match(query('.gw-diff-table').textContent, /foo\r@@ -99,1 \+99,1 @@/)
  await click(button(/暂存此块/, all('.gw-hunk-acts')[1]))
  assert.deepEqual(hunkCalls.at(-1), ['stage', 1, '@@ -3,1 +4,1 @@', hunkHashes[1]])
}

let dir = '/repo'
const opened = []
const added = []
const props = {
  recentWorkspaces: [dir], tasks: [{ workdir: '/task' }],
  onOpenTask: taskId => opened.push(taskId), onAddWorkspace: picked => added.push(picked)
}
await render(GitWorkbenchView, props)
assert.match(host.textContent, /重启/)
const branches = [
  { name: 'main', current: true, ahead: 1, behind: 0, isIntegration: false },
  { name: 'feature/search', sha: firstParent, current: false, ahead: 2, behind: 1, isIntegration: false }
]
const dirty = {
  dir, repoDir: dir, branch: 'main', headSha: head, ownership: 'writable-main', activeTasks: [],
  branches, conflictFiles: [], ahead: 1, behind: 0, detached: false, unborn: false, truncated: false, totalEntries: 6,
  staged: [{ path: 'indexed.txt', staged: 'A', additions: 4, deletions: 0 }, { path: 'staged2.txt', staged: 'M', additions: 1, deletions: 2 }],
  unstaged: [
    { path: 'src/a.txt', unstaged: 'M', additions: 7, deletions: 2 },
    { path: 'src/b.txt', unstaged: 'M', additions: 2, deletions: 1 },
    { path: 'src/c.txt', unstaged: 'D', additions: 0, deletions: 3 }
  ],
  untracked: [{ path: 'new.txt', untracked: true, additions: 3, deletions: 0 }]
}
const clean = { ...dirty, staged: [], unstaged: [], untracked: [], totalEntries: 0 }
let status = clean
const integration = {
  taskTitle: '集成测试', issueIdentifier: 'AD-42', taskStatus: 'done', taskId: 'source', needsMerge: true,
  kind: 'integration', branch: 'topic', sourceSha: firstParent, targetBranch: 'main', targetSha: head, aheadCount: 2,
  changedFiles: [{ status: 'M', path: 'review.txt' }]
}
const refs = {
  localBranches: branches,
  remoteBranches: [{ name: 'origin/main', remote: 'origin', shortName: 'main', sha: head }],
  tags: [{ name: 'v1.0', sha: firstParent, shortSha: firstParent.slice(0, 7) }],
  stashes: [{ index: 0, ref: 'stash@{0}', message: 'WIP: 保存修改', branch: 'main', sha: secondParent }]
}
const snapshotTips = [head, firstParent, secondParent]
const extraCommit = { ...commits[3], hash: 'e'.repeat(40), shortHash: 'eeeeeee', subject: '更早的提交' }
const calls = []
const listeners = { output: new Set(), changed: new Set(), fetchAllProgress: new Set() }
const ok = data => ({ ok: true, data })
const remember = (name, input) => { calls.push([name, input]); return input }
const last = name => calls.findLast(call => call[0] === name)?.[1]
const count = name => calls.filter(call => call[0] === name).length
const subscribe = name => listener => { listeners[name].add(listener); return () => { listeners[name].delete(listener) } }
const emit = (name, event) => {
  assert.ok(listeners[name].size, `缺少 ${name} 订阅`)
  for (const listener of [...listeners[name]]) listener(event)
}
const emitOptional = (name, event) => {
  for (const listener of [...listeners[name]]) listener(event)
}
const command = (name, data = {}) => async request => { remember(name, request); return ok(typeof data === 'function' ? data(request) : data) }
let draftMode = 'success'
let releaseDraft
let syncMode = 'success'
let releaseSync
let fetchAllMode = 'success'
let releaseFetchAll
let pendingStashPreview
let applyDeliveryImpl
let dismissIntegrationImpl
let reads = 0
let opLogEntries = []
let opLogImpl
let opUndoImpl
let savedCredentials = []
let systemHelperAvailable = true
let systemHelperName = 'manager'
let systemLoginMode = 'success'
let releaseSystemLogin
const normalizeOrigin = raw => {
  try {
    const parsed = new URL(raw.trim())
    const def = parsed.protocol === 'https:' ? '443' : '80'
    const port = parsed.port && parsed.port !== def ? `:${parsed.port}` : ''
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${port}`
  } catch { return raw.trim() }
}
const pushPreview = { op: 'push', summary: 'main → origin/main', pushToken: 'confirmed', pushTargetKey: 'main-origin', canAutoPull: true }
const api = window.agentdeck.gitUi = {
  repos: async dirs => {
    remember('repos', dirs)
    return ok(dirs.filter(candidate => candidate !== '/task').map(candidate => ({
      repoDir: candidate, name: candidate.split('/').at(-1), isRepo: true, ahead: 1, behind: 0,
      staged: 0, unstaged: 0, untracked: 0, conflicted: 0, pendingIntegrationCount: 1, activeTaskCount: 0
    })))
  },
  status: async repo => { reads++; remember('status', repo); return ok({ ...status, dir: repo, repoDir: repo }) },
  integrations: async (repo, mode) => {
    remember('integrations', { repo, mode })
    return ok({ items: [integration], mainDirty: false, summaryOnly: mode === 'summary' })
  },
  refs: command('refs', refs),
  log: async request => {
    remember('log', request)
    const filtered = request.query ? commits.filter(commit => `${commit.subject} ${commit.author} ${commit.hash} ${commit.refs.map(ref => ref.name).join(' ')}`.includes(request.query)) : commits
    return ok(request.skip >= 4
      ? { commits: [extraCommit], hasMore: false, nextSkip: 5, headSha: head }
      : { commits: filtered, hasMore: !request.query, nextSkip: 4, headSha: head, snapshotTips })
  },
  commitDetail: command('commitDetail', request => ({
    ...(commits.find(commit => commit.hash === request.commitSha) || commits[0]), body: '完整正文',
    committer: '维护者', committerDate: '2026-12-14T10:00:00+08:00',
    files: [
      { path: 'history.txt', status: 'M', additions: 3, deletions: 1 },
      { path: 'history-two.txt', status: 'A', additions: 2, deletions: 0 },
      { path: 'history-three.txt', status: 'D', additions: 0, deletions: 2 }
    ]
  })),
  diff: command('diff', request => ({ ...patch, file: request.file, scope: request.scope })),
  stage: command('stage', { affected: 4 }), unstage: command('unstage', { affected: 2 }),
  discard: command('discard', { restoredCount: 3, trashedCount: 1 }),
  commit: command('commit', { sha: head, shortSha: 'aaaaaaa', branch: 'main', summary: '已提交' }),
  branchOp: command('branchOp', request => ({ op: request.op, branch: request.name, summary: '完成' })),
  tagOp: command('tagOp', request => ({ op: request.op, name: request.name, summary: '完成' })),
  stashOp: request => {
    remember('stashOp', request)
    if (request.op === 'show-diff' && pendingStashPreview) return pendingStashPreview
    return Promise.resolve(ok({ op: request.op, ref: request.ref, summary: '完成',
      diff: request.op === 'show-diff' ? { ...patch, file: 'stash.patch', scope: 'range' } : undefined }))
  },
  commitOp: command('commitOp', request => ({ op: request.op, summary: '完成' })),
  applyHunk: command('applyHunk', request => ({ file: request.file, action: request.action, hunkIndex: request.hunkIndex })),
  applyLines: command('applyLines', request => ({ file: request.file, action: request.action, hunkIndex: request.hunkIndex, appliedLines: request.lineIndices.length })),
  compareRefs: command('compareRefs', request => ({
    baseRef: request.baseRef,
    targetRef: request.targetRef,
    baseSha: head,
    targetSha: firstParent,
    mergeBaseSha: base,
    mode: request.mode || 'three-dot',
    effectiveMode: request.mode || 'three-dot',
    aheadCount: 2,
    behindCount: 1,
    totalAdditions: 5,
    totalDeletions: 2,
    files: [
      { status: 'M', path: 'src/a.txt', additions: 4, deletions: 2 },
      { status: 'R', path: 'src/renamed.txt', origPath: 'src/old.txt', additions: 1, deletions: 0 }
    ]
  })),
  blame: command('blame', request => ({
    file: request.file,
    ...(request.ref ? { ref: request.ref } : {}),
    ignoreWhitespace: !!request.ignoreWhitespace,
    binary: false,
    truncated: false,
    totalLines: 2,
    lines: [
      { commitSha: firstParent, shortHash: firstParent.slice(0, 7), author: 'Alice', authorEmail: 'alice@example.test', authorTime: 1765700000, summary: '搜索修复', origLine: 1, line: 1, content: 'const alpha = 1' },
      { commitSha: '0'.repeat(40), shortHash: '未提交', author: '未提交改动', authorTime: 1765700060, summary: '当前工作区尚未提交的修改', origLine: 2, line: 2, content: 'const beta = 2', uncommitted: true }
    ]
  })),
  fetchAll: async request => {
    remember('fetchAll', request)
    if (fetchAllMode === 'pending') return new Promise(resolve => { releaseFetchAll = resolve })
    const results = request.dirs.map((repoDir, index) => index === 0
      ? { repoDir, name: repoDir.split('/').at(-1) || repoDir, ok: true, summary: '获取完成 · 已是最新', durationMs: 12, repo: { repoDir, name: repoDir.split('/').at(-1) || repoDir, isRepo: true, branch: 'main', ahead: 1, behind: 2, staged: 0, unstaged: 1, untracked: 0, conflicted: 0, pendingIntegrationCount: 1, activeTaskCount: 0 } }
      : { repoDir, name: repoDir.split('/').at(-1) || repoDir, ok: false, code: 'auth-required', error: '认证失败', authRequired: true, authHost: 'https://git.example.test', durationMs: 15 })
    for (let i = 0; i < results.length; i++) {
      emitOptional('fetchAllProgress', { opId: request.opId, repoDir: results[i].repoDir, name: results[i].name, phase: 'done', completed: i + 1, total: results.length, result: results[i] })
    }
    return ok({ total: results.length, succeeded: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length, cancelled: 0, results })
  },
  ignoreFile: command('ignoreFile', { added: ['src/a.txt'], skipped: [] }),
  revealFile: command('revealFile', request => ({ path: `${request.dir}/${request.file}` })),
  sync: request => {
    if (request.previewPush) return Promise.resolve(ok(pushPreview))
    remember('sync', request)
    return syncMode === 'pending' ? new Promise(resolve => { releaseSync = resolve }) : Promise.resolve(ok({ op: request.op, summary: '同步完成' }))
  },
  aiCommitMsg: request => {
    remember('draft', request)
    if (draftMode === 'pending') return new Promise(resolve => { releaseDraft = resolve })
    return Promise.resolve(draftMode === 'unsupported' || draftMode === 'not-found' ? { ok: false, code: draftMode, error: '请配置 Git 助手' }
      : ok({ message: '提交草稿', via: 'backend-cli', durationMs: 10, agentName: 'Git 助手' }))
  },
  cancelOp: async opId => { remember('cancel', opId); return { ok: true } },
  dispatchAgent: command('dispatch', { taskId: 'new-task', title: '智能审查' }),
  mergeIntegration: command('merge', { merged: true, message: '完成' }),
  applyDelivery: request => {
    if (applyDeliveryImpl) return applyDeliveryImpl(request)
    remember('applyDelivery', request)
    return Promise.resolve(ok({
      applied: request.files,
      conflictFiles: [],
      skipped: [],
      message: `已将 ${request.files.length} 个文件写入工作区`
    }))
  },
  dismissIntegration: request => {
    if (dismissIntegrationImpl) return dismissIntegrationImpl(request)
    remember('dismissIntegration', request)
    return Promise.resolve(ok({
      taskId: request.taskId,
      branch: request.branch,
      updatedTaskIds: request.taskId ? [request.taskId] : [],
      removedWorktree: Boolean(request.cleanup && request.worktreePath),
      deletedBranch: Boolean(request.cleanup && request.branch),
      message: request.cleanup ? '已弃用并清理分支与工作树' : '已标记为已人工同步 / 弃用'
    }))
  },
  conflictResolveSide: command('adopt', { file: 'src/a.txt', side: 'ours', staged: true }),
  conflictAbort: command('abort', { kind: 'merge', completed: true, message: '恢复' }),
  clearStaleLock: command('clearStaleLock', { cleared: true, path: '/repo/.git/index.lock', ageMs: 45_000, size: 0, summary: '已安全清除陈旧锁文件 .git/index.lock（残留 45 秒）' }),
  outputList: command('outputList', []), openBackupsDir: command('backups', { dir: '/backup' }),
  opLog: async repo => {
    remember('opLog', repo)
    if (opLogImpl) return opLogImpl(repo)
    return ok({ entries: opLogEntries })
  },
  opUndo: async request => {
    remember('opUndo', request)
    if (opUndoImpl) return opUndoImpl(request)
    const target = opLogEntries.find(item => item.id === request.id)
    if (!target) return { ok: false, code: 'not-found', error: '操作记录不存在' }
    const undoneAt = Date.now()
    const updated = { ...target, undoable: false, undone: undoneAt }
    const undoEntry = {
      id: `undo_${target.id}`,
      ts: undoneAt,
      repoDir: target.repoDir,
      reason: 'op-undo',
      summary: `撤销 · ${target.summary}`,
      ok: true,
      branch: target.branch,
      headBefore: target.headAfter,
      headAfter: target.headBefore,
      headRefBefore: target.headRefAfter,
      headRefAfter: target.headRefBefore,
      refs: target.refs.map(change => ({ ref: change.ref, before: change.after, after: change.before })),
      undoable: true,
      undoes: target.id
    }
    opLogEntries = [undoEntry, ...opLogEntries.map(item => item.id === target.id ? updated : item)]
    return ok({
      entry: updated,
      undoEntry,
      restored: target.refs.map(change => change.ref),
      filesSynced: status.staged.length === 0 && status.unstaged.length === 0
    })
  },
  credentialList: async () => {
    remember('credentialList', undefined)
    return ok({
      entries: savedCredentials.map(({ id, host, username, mode, provider, updatedAt }) => ({
        id, host, username, ...(mode ? { mode } : {}), ...(provider ? { provider } : {}), updatedAt
      })),
      encryptionAvailable: true,
      systemHelperAvailable,
      systemHelperName
    })
  },
  credentialSave: async input => {
    remember('credentialSave', input)
    const normalized = normalizeOrigin(input.host)
    const existing = savedCredentials.find(item => item.host === normalized)
    const entry = {
      id: existing?.id || `cred_${savedCredentials.length + 1}`,
      host: normalized,
      username: input.username || 'oauth2',
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      updatedAt: Date.now()
    }
    savedCredentials = existing ? savedCredentials.map(item => item.id === entry.id ? entry : item) : [entry, ...savedCredentials]
    return ok(entry)
  },
  credentialDelete: async input => {
    remember('credentialDelete', input)
    const before = savedCredentials.length
    savedCredentials = savedCredentials.filter(item => item.id !== input.id)
    return ok({ deleted: savedCredentials.length !== before })
  },
  credentialSystemLogin: async input => {
    remember('credentialSystemLogin', input)
    if (systemLoginMode === 'pending') return new Promise(resolve => { releaseSystemLogin = resolve })
    if (systemLoginMode === 'oauth-missing') {
      return {
        ok: false,
        code: 'auth-required',
        error: 'fatal: Missing OAuth configuration for https://aka.ms/gcm/gitlab',
        authRequired: true,
        authHost: normalizeOrigin(input.host),
        authHint: 'gcm-oauth-unconfigured',
        authProviderHint: input.provider || 'gitlab'
      }
    }
    const normalized = normalizeOrigin(input.host)
    const existing = savedCredentials.find(item => item.host === normalized)
    const entry = {
      id: existing?.id || `cred_${savedCredentials.length + 1}`,
      host: normalized,
      username: 'alice',
      mode: 'system',
      provider: input.provider || 'gitlab',
      updatedAt: Date.now()
    }
    savedCredentials = existing ? savedCredentials.map(item => item.id === entry.id ? entry : item) : [entry, ...savedCredentials]
    return ok({ entry, verified: true, summary: `已完成 ${normalized} 系统 2FA 授权` })
  },
  onOutput: subscribe('output'), onChanged: subscribe('changed'), onFetchAllProgress: subscribe('fetchAllProgress')
}
const refresh = () => act(async () => { emit('changed', { repoDir: dir, reason: 'test', ts: Date.now() }) })
async function open(target) {
  await act(async () => { ui.openGit(target) })
  await waitFor(() => all('.gw-tab').length === 3 && !!query('.gw-tree-item'), `打开 ${target.dir}`)
}
const tab = pattern => findText('.gw-tab', pattern, host)
const fileRow = pattern => findText('.gw-file-row', pattern, host)
const treeItem = pattern => findText('.gw-tree-item', pattern, host)
const commitRow = pattern => findText('.gw-commit-row', pattern, host)
const selectedTab = node => node.classList.contains('active') || node.classList.contains('selected') || node.getAttribute('aria-selected') === 'true' || node.getAttribute('aria-pressed') === 'true'

// 用可控的 IPC 返回顺序验证可操作时机，不依赖 CI 机器的计时精度。
{
  const original = { repos: api.repos, status: api.status, integrations: api.integrations, refs: api.refs }
  const key = 'agentdeck:git-workbench:selected-repo'
  const repo = '/fast'
  const snapshot = { ...dirty, dir: repo, repoDir: repo }
  const tasks = Array.from({ length: 185 }, (_, i) => ({
    id: `t${i}`, workdir: repo, status: 'done',
    ...(i < 128 ? { worktree: { repoDir: repo } } : {}),
    ...(i < 26 ? { integration: { mode: 'merged' } } : {})
  }))
  const view = { ...props, recentWorkspaces: [repo], tasks }
  const pending = () => {
    let finish
    const result = new Promise(resolve => { finish = resolve })
    return { result, release: data => act(async () => finish(data)) }
  }
  const list = pending(), summary = pending(), branches = pending(), first = pending()
  const order = []
  api.repos = () => { order.push('list'); return list.result }
  api.status = path => { order.push(path); return first.result }
  api.refs = () => { order.push('refs'); return branches.result }
  api.integrations = (_path, mode) => {
    order.push(mode || 'full')
    return mode ? summary.result : Promise.resolve(ok({ items: [], mainDirty: false }))
  }
  await render(GitWorkbenchView, view)
  assert.equal(order[0], repo, '首次无记忆应优先查询当前目录状态')
  assert.equal(window.localStorage.getItem(key), null, '探测成功前不得写选择记忆')
  assert.equal(query('.gw-repo-select').dataset.repoDir, repo, '初始化时触发器应绑定当前目录')
  assert.equal(query('.gw-repo-select .gw-repo-name').textContent, 'fast', '初始化未返回仓库列表前应直接显示工作区名而非完整路径')
  await click(query('.gw-repo-select'))
  assert.ok(query('.gw-repo-popover', document), '点击仓库选择器应展开自定义浮层')
  assert.match(query('.gw-repo-popover', document).textContent, /正在扫描其他本地仓库/, '列表未返回时应在浮层内提示扫描中')
  await act(async () => { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  assert.ok(!query('.gw-repo-popover', document), '按 Escape 应关闭仓库浮层')
  await render(GitWorkbenchView, { ...view, active: false })
  await render(GitWorkbenchView, view)
  await click(button(/^刷新$/, query('.gw-topbar')))
  assert.deepEqual(order, [repo, 'list'], '反复激活不得重复发起在途请求或提前预检')
  await first.release(ok(snapshot))
  assert.equal(button(/全部暂存/).disabled, false, '列表、摘要和 refs 均未返回时可操作工作区')
  assert.ok(query('.gw-head-id') && !query('.gw-progress-bar'))
  assert.equal(window.localStorage.getItem(key), repo)
  assert.deepEqual(order.slice(2).sort(), ['refs', 'summary'])
  let probes = 0
  const lock = { ...snapshot, ownership: 'locked-by-task',
    activeTasks: [{ taskId: 't1', title: '旧任务', status: 'done', gitOperation: true }] }
  api.status = async () => { probes++; return ok(lock) }
  const held = { ...view, tasks: tasks.map(t => t.id === 't1' ? { ...t, gitOperation: { token: 'held' } } : t) }
  await render(GitWorkbenchView, held)
  assert.equal(button(/全部暂存/).disabled, true, '终态任务仍可持有真实 Git 写锁')
  assert.match(host.textContent, /任务已结束，正在等待 Git 操作释放工作区/)
  assert.equal(probes, 1)
  const released = pending()
  api.status = () => { probes++; return released.result }
  await render(GitWorkbenchView, view)
  assert.equal(probes, 2, '无 Git 事件时，已完成任务释放占用也应主动复核')
  assert.equal(button(/全部暂存/).disabled, true, '必须等主进程确认解除')
  await released.release(ok(snapshot))
  assert.equal(button(/全部暂存/).disabled, false)
  await render(GitWorkbenchView, { ...view, tasks: tasks.map(t => ({ ...t, title: '仅改标题' })) })
  assert.equal(probes, 2, '任务元数据更新不应重复读仓')
  assert.equal(order.filter(name => name === 'refs').length, 1, '锁复核不重读无关引用')
  api.status = async () => ok(lock)
  await render(GitWorkbenchView, held)
  assert.equal(button(/全部暂存/).disabled, true)
  // 模拟后台写锁释放未再触发 Git 或任务事件。
  api.status = async () => ok(snapshot)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)) })
  assert.equal(button(/全部暂存/).disabled, false, '终态占用无广播释放也会自动恢复')
  api.status = async () => ok(snapshot)
  await click(tab(/任务交付/))
  assert.equal(order.at(-1), 'full', '显式进入审查无需等待旧摘要')
  await summary.release(ok({ summaryOnly: true, items: [integration], mainDirty: false }))
  await list.release(await original.repos(['/late', repo]))
  await branches.release(ok(refs))
  assert.ok(!query('.gw-review-link'), '迟到摘要不能覆盖完整审查')
  assert.equal(query('.gw-repo-select').dataset.repoDir, repo, '迟到的列表不能抢当前选择')
  assert.equal(query('.gw-repo-select .gw-repo-name').textContent, 'fast', '列表返回后仓库展示名与初始化一致、无跳变')
  await act(async () => app.render(null))

  // 记忆目录已失效，随后收到旧锁快照。相同矛盾只复核一次，仍报锁时继续保护。
  window.localStorage.setItem(key, '/invalid')
  const paths = []
  const slowList = pending()
  api.repos = () => slowList.result
  api.status = async path => {
    paths.push(path)
    return path === '/invalid' ? { ok: false, code: 'not-a-repo', error: '无效目录' } : ok(lock)
  }
  await render(GitWorkbenchView, view)
  assert.deepEqual(paths, ['/invalid', repo, repo])
  assert.equal(window.localStorage.getItem(key), repo)
  assert.ok(!host.textContent.includes('无效目录'))
  await click(tab(/工作区变更/))
  assert.equal(button(/全部暂存/).disabled, true)
  await render(GitWorkbenchView, { ...view, active: false })
  api.status = async () => ok(snapshot)
  await render(GitWorkbenchView, view)
  assert.equal(button(/全部暂存/).disabled, false, '切回保活页复核旧锁')
  await slowList.release({ ok: false, code: 'git-failed', error: '列表失败' })
  assert.equal(button(/全部暂存/).disabled, false)
  const failed = pending()
  api.status = () => failed.result
  await click(button(/暂存 src\/a\.txt/, fileRow(/a\.txt/)))
  assert.ok(button(/全部暂存/).disabled && query('.gw-progress-bar'))
  await failed.release({ ok: false, code: 'git-failed', error: '写后复核失败' })
  assert.ok(!query('.gw-progress-bar') && !query('.gw-file-row'), '写后复核失败不能保留旧快照或卡住进度条')
  assert.ok(button(/^拉取$/, query('.gw-topbar')).disabled)
  api.status = async () => ok(snapshot)
  await click(button(/^重试$/, query('.gw-workspace')))
  assert.equal(button(/全部暂存/).disabled, false)
  await act(async () => app.render(null))
  window.localStorage.removeItem(key)
  Object.assign(api, original)
  calls.length = 0
}

// 后台预热：隐藏挂载即扫描列表并读一次状态；激活时不重复在途请求，预热完成后补一次轻量复核。
{
  const original = { repos: api.repos, status: api.status, integrations: api.integrations }
  const repo = '/warm'
  const key = 'agentdeck:git-workbench:selected-repo'
  const view = { ...props, recentWorkspaces: [repo], tasks: [] }
  const pending = () => {
    let finish
    const result = new Promise(resolve => { finish = resolve })
    return { result, release: data => act(async () => finish(data)) }
  }
  const list = pending(), status = pending()
  const order = []
  api.repos = () => { order.push('list'); return list.result }
  let reads = 0
  api.status = () => { order.push('status'); reads++; return status.result }
  api.integrations = () => { order.push('summary'); return Promise.resolve(ok({ items: [], mainDirty: false })) }
  await render(GitWorkbenchView, { ...view, active: false })
  assert.deepEqual(order, ['status', 'list'], '隐藏挂载应立即预热仓库列表与当前目录状态')
  const other = '/other'
  await render(GitWorkbenchView, { ...view, active: false, tasks: [{ workdir: other }] })
  assert.deepEqual(order, ['status', 'list'], '未激活时候选变化不重复扫描列表')
  await render(GitWorkbenchView, view)
  assert.deepEqual(order, ['status', 'list'], '激活时复用在途预热请求')
  await status.release(ok({ ...dirty, dir: repo, repoDir: repo }))
  await list.release(ok([]))
  await waitFor(() => order.includes('summary'), '预热完成后读取交付摘要')
  assert.equal(reads, 2, '激活时后台预热读过的快照应补一次复核')
  await render(GitWorkbenchView, { ...view, active: false })
  await render(GitWorkbenchView, view)
  await waitFor(() => !host.textContent.includes('读取中'), '再次激活无需重复读仓')
  assert.equal(reads, 2, '在前台读过之后再次激活不再复核')
  await act(async () => app.render(null))
  window.localStorage.removeItem(key)
  Object.assign(api, original)
  calls.length = 0
}

await render(GitWorkbenchView, props)
await waitFor(() => all('.gw-tab').length === 3 && !!query('.gw-commit-row'), '干净工作区默认图谱')
assert.deepEqual(last('repos'), [dir, '/task'])
assert.deepEqual(all('.gw-tab').map(node => node.textContent.trim().replace(/\s+/g, ' ')).map(text => text.match(/提交历史|工作区变更|任务交付/)?.[0]),
  ['提交历史', '工作区变更', '任务交付'])
assert.ok(selectedTab(tab(/提交历史/)))
assert.deepEqual(last('integrations'), { repo: dir, mode: 'summary' })
{
  const before = reads
  await act(async () => {
    for (let index = 0; index < 5; index++) emit('changed', { repoDir: dir, reason: 'burst', ts: Date.now() })
  })
  assert.equal(reads, before + 1)
  const originalStatus = api.status
  let releaseStatus
  api.status = repo => new Promise(resolve => { releaseStatus = () => resolve(originalStatus(repo)) })
  const integrationsBefore = count('integrations')
  await refresh()
  assert.equal(count('integrations'), integrationsBefore + 1, '摘要无需等待状态读取完成')
  await refresh()
  await refresh()
  assert.equal(count('integrations'), integrationsBefore + 1, '刷新期间变更不应启动并发刷新')
  api.status = originalStatus
  await act(async () => releaseStatus())
  assert.equal(count('integrations'), integrationsBefore + 2, '收到新变更后补读一次最新状态')
  await waitFor(() => !!query('.gw-commit-row'), '合并刷新后重新显示提交历史')
  const logBeforeIndex = count('log')
  const refsBeforeIndex = count('refs')
  await act(async () => { emit('changed', { repoDir: dir, reason: 'stage', ts: Date.now() }) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  assert.deepEqual([count('log'), count('refs')], [logBeforeIndex, refsBeforeIndex], '索引变更不得重置提交历史或分支列表')
}
assert.equal(last('refs'), dir)
for (const label of [/AgentDeck 联动/, /本地分支/, /远端分支/, /标签/, /贮藏/]) assert.match(host.textContent, label)
assert.ok(all('.gw-commit-row svg').length >= 2)
assert.ok(query('.gw-commit-row svg circle'))
assert.match(query('.gw-commit-row').innerHTML, /--git-lane-[0-7]/)
const laneColors = new Set(all('.gw-commit-row svg').flatMap(node => [...node.innerHTML.matchAll(/--git-lane-([0-7])/g)].map(match => match[1])))
assert.ok(laneColors.size >= 2, '分叉提交应绘制多条不同色槽的泳道')
for (const refClass of ['head', 'branch', 'remote', 'tag', 'int']) assert.ok(query(`.gw-ref-${refClass}`), `缺少 ${refClass} 引用胶囊`)
assert.equal(last('log').dir, dir)
assert.equal(last('log').snapshotTips, undefined)
if (!calls.some(([name, input]) => name === 'log' && input.skip === 4)) await click(button(/加载更多/))
await waitFor(() => calls.some(([name, input]) => name === 'log' && input.skip === 4), '日志分页')
assert.deepEqual(calls.find(([name, input]) => name === 'log' && input.skip === 4)[1].snapshotTips, snapshotTips)
await waitFor(() => host.textContent.includes('更早的提交'), '分页追加提交')
const logReads = count('log')
await click(button(/刷新/))
await waitFor(() => count('log') > logReads && !!query('.gw-commit-row'), '刷新后重新获取首屏')
assert.equal(last('log').skip, 0)
assert.equal(last('log').snapshotTips, undefined, '刷新不应沿用分页快照')
assert.equal(commits[0].parents.length, 2)
await context(commitRow(/合并提交/))
assert.equal(menuItem(/Cherry.Pick|拣选/i).disabled, true, '合并提交右键不应允许 Cherry-Pick')
assert.equal(menuItem(/Revert|还原|撤销/i).disabled, true, '合并提交右键不应允许 Revert')
await waitFor(() => last('commitDetail')?.commitSha === head && !!query('.gw-commit-actions'), '合并提交详情')
assert.equal(button(/Cherry.Pick|拣选/i, query('.gw-commit-actions')).disabled, true, '合并提交详情不应允许 Cherry-Pick')
assert.equal(button(/Revert|还原|撤销/i, query('.gw-commit-actions')).disabled, true, '合并提交详情不应允许 Revert')
await closeMenu()
const logSearch = query('.gw-log-filter input')
await input(logSearch, 'Alice')
await waitFor(() => last('log')?.query === 'Alice', '日志搜索防抖')
assert.equal(last('log').dir, dir)
assert.equal(last('log').snapshotTips, undefined, '新搜索首屏不应复用旧快照')
assert.match(host.textContent, /搜索/)
const range = query('.gw-log-filter select')
assert.ok(range)
const currentOption = [...range.options].find(option => /仅当前分支/.test(option.textContent))
assert.ok(currentOption)
await input(range, currentOption.value)
await waitFor(() => last('log')?.scope === 'current', '日志范围筛选')
assert.equal(last('log').snapshotTips, undefined, '新范围首屏不应复用旧快照')
await input(logSearch, '')
await waitFor(() => !last('log')?.query, '清除日志筛选')
await click(commitRow(/搜索/))
await waitFor(() => last('commitDetail')?.commitSha === firstParent, '提交详情')
assert.deepEqual(last('commitDetail'), { dir, commitSha: firstParent })
assert.equal(button(/Cherry.Pick|拣选/i, query('.gw-commit-actions')).disabled, false, '普通提交仍可 Cherry-Pick')
assert.equal(button(/Revert|还原|撤销/i, query('.gw-commit-actions')).disabled, false, '普通提交仍可 Revert')
assert.match(host.textContent, /完整正文/)
await click(fileRow(/history\.txt/))
await waitFor(() => last('diff')?.scope === 'commit', '历史文件 Diff')
assert.deepEqual(last('diff'), { dir, scope: 'commit', baseRef: firstParent, file: 'history.txt' })
const rowSelected = node => node.classList.contains('selected') || node.getAttribute('data-selected') === 'true'
  || node.getAttribute('aria-selected') === 'true' || node.getAttribute('aria-pressed') === 'true'
  || !!query('[aria-selected=true], [aria-pressed=true]', node)
await click(fileRow(/history-two\.txt/), { ctrlKey: true })
assert.ok(rowSelected(fileRow(/history\.txt/)) && rowSelected(fileRow(/history-two\.txt/)), '提交文件应支持 Ctrl 多选')
await click(fileRow(/history-three\.txt/), { shiftKey: true })
assert.ok(rowSelected(fileRow(/history-two\.txt/)) && rowSelected(fileRow(/history-three\.txt/)), '提交文件应支持 Shift 区间选择')
await context(fileRow(/history-three\.txt/))
for (const label of [/复制.*路径/, /定位/]) menuItem(label)
await click(menuItem(/定位/))
assert.deepEqual(last('revealFile'), { dir, file: 'history-three.txt' })
await context(commitRow(/搜索/))
for (const label of [/检出|Checkout/i, /新建分支/, /标签|Tag/i, /Cherry.Pick|拣选/i, /Revert|还原|撤销/i, /重置|Reset/i, /Hash/, /Agent.*解释/]) menuItem(label)
await click(menuItem(/Agent.*解释/))
await waitFor(() => last('dispatch')?.action === 'explain-commit', '解释提交派发')
assert.equal(last('dispatch').dir, dir)
assert.equal(last('dispatch').commitSha, firstParent)
assert.equal(opened.at(-1), 'new-task')
await context(commitRow(/搜索/))
await click(menuItem(/Cherry.Pick|拣选/i))
if (ui.getState().confirm) await confirm()
await waitFor(() => last('commitOp')?.op === 'cherry-pick', '拣选提交')
assert.equal(last('commitOp').dir, dir)
assert.equal(last('commitOp').commitSha, firstParent)
assert.equal(last('commitOp').expectedBranch, 'main')

const submitDialog = () => click(query('.gw-input-dialog button[type=submit]'))
await click(button(/^合并$/, query('.gw-topbar')))
const mergeSource = query('.gw-input-dialog select')
assert.ok(!Array.from(mergeSource.options).some(option => option.value === 'refs/heads/main'))
await input(mergeSource, 'refs/heads/feature/search')
await click(query('.gw-input-dialog input[type=radio][value=no-ff]'))
await submitDialog()
assert.equal(last('branchOp').op, 'merge')
assert.equal(last('branchOp').noFf, true)
assert.equal(last('branchOp').expectedSourceSha, firstParent)
assert.equal(last('branchOp').expectedBranch, 'main')
await context(commitRow(/搜索/))
await click(menuItem(/重置|Reset/i))
await click(query('.gw-input-dialog input[type=radio][value=hard]'))
await submitDialog()
assert.equal(last('commitOp').op, 'cherry-pick', 'Hard Reset 在危险确认前不得执行')
assert.match(ui.getState().confirm.body, /丢弃/)
await confirm()
assert.deepEqual(last('commitOp'), { dir, op: 'reset', commitSha: firstParent, resetMode: 'hard', expectedHeadSha: head, expectedBranch: 'main' })
await context(commitRow(/搜索/))
await click(menuItem(/打标签/))
const tagFields = all('.gw-input-dialog input')
await input(tagFields[0], 'v2.0')
await input(tagFields[1], '发布说明')
await submitDialog()
assert.deepEqual(last('tagOp'), { dir, op: 'create', name: 'v2.0', target: firstParent, message: '发布说明', expectedHeadSha: head, expectedBranch: 'main' })
await click(button(/^新建分支$/))
await input(query('.gw-input-dialog input'), 'new-topic')
await submitDialog()
assert.equal(last('branchOp').name, 'new-topic')
assert.equal(last('branchOp').op, 'create')
assert.equal(last('branchOp').expectedBranch, 'main')
await click(button(/^贮藏\d*$/))
await click(menuItem(/保存贮藏/))
await input(query('.gw-input-dialog input[type=text]'), '保留进行中的工作')
await click(query('.gw-input-dialog input[type=checkbox]'))
await submitDialog()
assert.deepEqual(last('stashOp'), { dir, op: 'save', message: '保留进行中的工作', includeUntracked: true, expectedHeadSha: head, expectedBranch: 'main' })

dir = '/dirty-repo'
props.recentWorkspaces = [dir]
status = dirty
await render(GitWorkbenchView, props)
await open({ dir })
assert.ok(selectedTab(tab(/工作区变更/)), '脏工作区应默认进入工作区变更')
assert.match(tab(/工作区变更/).textContent, /6/)
assert.match(tab(/任务交付/).textContent, /1/)
const firstFile = () => fileRow(/a\.txt/)
const middleFile = () => fileRow(/b\.txt/)
const thirdFile = () => fileRow(/c\.txt/)
const untrackedFile = () => fileRow(/new\.txt/)
assert.match(firstFile().textContent, /M/)
assert.match(firstFile().textContent, /a\.txt/)
assert.match(firstFile().textContent, /src/)
assert.match(firstFile().textContent, /\+7/)
assert.match(firstFile().textContent, /[-−]2/)
await click(firstFile())
await click(thirdFile(), { ctrlKey: true })
assert.match(host.textContent, /已选\s*2\s*项/)
await context(thirdFile())
for (const label of [/暂存/, /丢弃/, /gitignore/i, /复制.*路径/, /定位/, /Agent.*审查/]) menuItem(label)
await click(menuItem(/暂存/))
await waitFor(() => count('stage') > 0, 'Ctrl 多选批量暂存')
assert.deepEqual(last('stage'), { dir, expectedHeadSha: head, expectedBranch: 'main', files: ['src/a.txt', 'src/c.txt'] })

await click(firstFile())
await click(thirdFile(), { shiftKey: true })
assert.match(host.textContent, /已选\s*3\s*项/)
await context(thirdFile())
await click(menuItem(/丢弃/))
assert.equal(count('discard'), 0)
let request = ui.getState().confirm
assert.ok(request?.danger)
assert.doesNotMatch(`${request.title} ${request.body}`, /备份|补丁|backup|\.patch/i)
await confirm()

assert.deepEqual(last('discard').files, ['src/a.txt', 'src/b.txt', 'src/c.txt'])
assert.equal(last('discard').dir, dir)
assert.equal(last('discard').expectedHeadSha, head)
assert.equal(last('discard').expectedBranch, 'main')
assert.notEqual(last('discard').includeUntracked, true)

await click(firstFile())
firstFile().focus()
await key(firstFile(), 'a', { ctrlKey: true })
assert.match(host.textContent, /已选\s*4\s*项/)
await click(button(/暂存选中/))
assert.deepEqual(last('stage'), { dir, expectedHeadSha: head, expectedBranch: 'main', files: ['src/a.txt', 'src/b.txt', 'src/c.txt', 'new.txt'] })
await click(firstFile())
await click(middleFile(), { metaKey: true })
assert.match(host.textContent, /已选\s*2\s*项/)
await context(untrackedFile())
await click(menuItem(/丢弃/))
request = ui.getState().confirm
assert.ok(request?.danger)
assert.match(`${request.title} ${request.body}`, /回收站/)
assert.doesNotMatch(`${request.title} ${request.body}`, /备份|补丁|backup|\.patch/i)
await confirm()
assert.deepEqual(last('discard').files, ['new.txt'])
assert.equal(last('discard').includeUntracked, true)

await context(firstFile())
await click(menuItem(/gitignore/i))
assert.deepEqual(last('ignoreFile'), { dir, patterns: ['/src/a.txt'] })
await context(firstFile())
await click(menuItem(/复制.*路径/))
assert.equal(clipboard, 'src/a.txt')
await context(firstFile())
await click(menuItem(/定位/))
assert.deepEqual(last('revealFile'), { dir, file: 'src/a.txt' })
await context(firstFile())
await click(menuItem(/Agent.*审查/))
assert.equal(last('dispatch').action, 'review-changes')
assert.deepEqual(last('dispatch').files, ['src/a.txt'])
await context(firstFile())
await closeMenu()
await context(firstFile())
await act(async () => { document.body.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
assertMenuClosed()

await click(fileRow(/indexed\.txt/))
await click(fileRow(/staged2\.txt/), { ctrlKey: true })
await context(fileRow(/staged2\.txt/))
await click(menuItem(/取消暂存/))
assert.deepEqual(last('unstage'), { dir, expectedHeadSha: head, expectedBranch: 'main', files: ['indexed.txt', 'staged2.txt'] })
await click(fileRow(/indexed\.txt/))
await context(fileRow(/indexed\.txt/))
await click(menuItem(/丢弃全部改动/))
await confirm()
assert.deepEqual(last('discard').files, ['indexed.txt'])
assert.equal(last('discard').includeStaged, true)
assert.equal(last('discard').expectedHeadSha, head)
assert.equal(last('discard').expectedBranch, 'main')

const renamed = { path: 'moved/new name.txt', origPath: 'old name.txt', staged: 'R', additions: 1, deletions: 0 }
status = { ...dirty, staged: [...dirty.staged, renamed], totalEntries: 7 }
await refresh()
await waitFor(() => all('.gw-file-row').some(node => node.getAttribute('data-path') === renamed.path), '已暂存的重命名文件')
await context(fileRow(/new name\.txt/))
await click(menuItem(/取消暂存/))
assert.deepEqual(last('unstage'), { dir, expectedHeadSha: head, expectedBranch: 'main', files: [renamed.path, renamed.origPath] })
await context(fileRow(/new name\.txt/))
await click(menuItem(/丢弃全部改动/))
request = ui.getState().confirm
assert.ok(request?.danger)
assert.ok(`${request.title} ${request.body}`.includes(`${renamed.origPath} → ${renamed.path}`), '确认文案应展示重命名的两端')
await confirm()
assert.deepEqual(last('discard'), { dir, expectedHeadSha: head, expectedBranch: 'main',
  files: [renamed.path, renamed.origPath], includeUntracked: false, includeStaged: true })
status = dirty
await refresh()
await waitFor(() => !all('.gw-file-row').some(node => node.getAttribute('data-path') === renamed.path), '重置重命名夹具')

await click(firstFile())
await waitFor(() => last('diff')?.file === 'src/a.txt' && all('.gw-hunk-acts').length === 2, '工作区 Hunk')
await click(button(/暂存此块/, all('.gw-hunk-acts')[1]))
assert.deepEqual(last('applyHunk'), { dir, file: 'src/a.txt', scope: 'unstaged', action: 'stage', hunkIndex: 1,
  expectedHunkHeader: '@@ -9 +8,2 @@', expectedHunkHash: hunkHashes[1], expectedHeadSha: head, expectedBranch: 'main' })
await waitFor(() => all('.gw-hunk-acts').length === 2, '刷新 Hunk')
const beforeHunkDiscard = count('applyHunk')
await click(button(/丢弃此块/, all('.gw-hunk-acts')[0]))
assert.equal(count('applyHunk'), beforeHunkDiscard)
await confirm()
assert.deepEqual(last('applyHunk'), { dir, file: 'src/a.txt', scope: 'unstaged', action: 'discard', hunkIndex: 0,
  expectedHunkHeader: '@@ -3,3 +3,2 @@', expectedHunkHash: hunkHashes[0], expectedHeadSha: head, expectedBranch: 'main' })

await click(button(/AI 起草/, query('.gw-wt-commit')))
await waitFor(() => query('.gw-wt-commit textarea')?.value === '提交草稿', 'AI 起草')
await key(query('.gw-wt-commit textarea'), 'Enter', { ctrlKey: true })
assert.equal(last('commit').dir, dir)
assert.equal(last('commit').message, '提交草稿')
assert.equal(last('commit').expectedHeadSha, head)
assert.equal(last('commit').expectedBranch, 'main')
const syncMoreBtn = () => button(/同步选项/, query('.gw-topbar'))
async function triggerFetch() {
  await click(syncMoreBtn())
  await click(menuItem(/仅检查远端更新/))
}
const clickPush = () => click(button(/首次推送|推送/, query('.gw-topbar')))
const beforeFirstPush = count('sync')
await clickPush()
assert.equal(ui.getState().confirm?.danger, false, '首次普通推送使用常规确认')
await act(async () => { ui.confirmHost.respond(false) })
assert.equal(count('sync'), beforeFirstPush)
await clickPush()
await confirm(false)
assert.equal(last('sync').op, 'push')
assert.equal(last('sync').setUpstream, true)
assert.equal(last('sync').expectedHeadSha, head)
assert.equal(last('sync').expectedBranch, 'main')
pushPreview.pushToken = 'new-preview'
await clickPush()
assert.ok(!ui.getState().confirm, '相同目标普通推送无需再次确认')
assert.equal(last('sync').pushToken, 'new-preview')
pushPreview.pushWorkerKey = 'legacy'
await clickPush()
await confirm()
pushPreview.pushToken = 'new-head'
await clickPush()
assert.ok(!ui.getState().confirm, '同一批已确认的 Worker 历史不重复提醒')
assert.equal(last('sync').pushToken, 'new-head')
pushPreview.pushWorkerKey = 'more-workers'
await clickPush()
assert.equal(ui.getState().confirm?.danger, true)
await act(async () => { ui.confirmHost.respond(false) })
delete pushPreview.pushWorkerKey
pushPreview.pushTargetKey = 'another-remote'
await clickPush()
assert.equal(ui.getState().confirm?.danger, false, '切换目标应重新确认')
await act(async () => { ui.confirmHost.respond(false) })
pushPreview.pushTargetKey = 'main-origin'
// 默认拉取模式必须是智能合并 (merge)，无需手动选模式
await click(button(/^拉取$/, query('.gw-topbar')))
assert.equal(last('sync').op, 'pull')
assert.equal(last('sync').pullMode, 'merge')
assert.equal(last('sync').expectedHeadSha, head)
assert.equal(last('sync').expectedBranch, 'main')
// 在同步选项菜单切换为变基模式后再拉取
await click(syncMoreBtn())
await click(menuItem(/变基更新/))
await click(button(/^拉取$/, query('.gw-topbar')))
assert.equal(last('sync').op, 'pull')
assert.equal(last('sync').pullMode, 'rebase')
// 切回默认智能合并
await click(syncMoreBtn())
await click(menuItem(/智能合并/))
syncMode = 'pending'
await triggerFetch()
await waitFor(() => !!query('.gw-progress-bar'), '检查远端更新期间应显示进度条')
await click(button(/取消操作/, query('.gw-progress-bar')))
assert.equal(last('cancel'), last('sync').opId)
await act(async () => { releaseSync({ ok: false, code: 'cancelled', error: 'cancelled' }) })
syncMode = 'success'
assert.equal(syncMoreBtn().disabled, false)

const writesBeforeSwitch = count('branchOp')
await click(button(/^新建分支$/))
await input(query('.gw-input-dialog input'), 'stale-topic')
status = { ...dirty, branch: 'other' }
await refresh()
await submitDialog()
assert.equal(count('branchOp'), writesBeforeSwitch, '同一 SHA 切分支后不得提交旧输入框')
await context(treeItem(/feature\/search/))
await click(menuItem(/切换|Checkout/i))
status = dirty
await refresh()
await confirm()
assert.equal(count('branchOp'), writesBeforeSwitch, '同一 SHA 切分支后不得执行旧确认框的写操作')

await click(button(/^贮藏\d*$/))
status = { ...dirty, activeTasks: [{ taskId: 'active', issueIdentifier: 'AD-99', title: '后台任务', status: 'running' }] }
await refresh()
const stashBeforeCancel = count('stashOp')
await click(menuItem(/应用最新贮藏/))
assert.match(ui.getState().confirm?.body || '', /1 个运行中任务/, '旧菜单应按最新任务状态确认')
await act(async () => { ui.confirmHost.respond(false) })
assert.equal(count('stashOp'), stashBeforeCancel, '取消确认不得应用贮藏')
assert.ok(query('.gw-soft-banner .gw-dot-live'))
assert.match(query('.gw-soft-banner').textContent, /AD-99|后台任务/)
for (const label of [/^拉取$/, /首次推送|推送/, /同步选项/, /全部暂存/, /AI 起草/]) assert.equal(button(label).disabled, false, `${label} 不应被普通任务锁死`)
async function confirmActiveTask(name, before, description) {
  assert.equal(count(name), before, `${description} 确认前不得执行`)
  const activeConfirmation = ui.getState().confirm
  assert.ok(activeConfirmation, `${description} 应请求确认`)
  assert.match(`${activeConfirmation.title} ${activeConfirmation.body}`, /1\s*个?.*运行中|运行中.*1/, `${description} 应提示活跃任务`)
  await confirm(false)
  await waitFor(() => count(name) === before + 1, `${description} 确认后执行`)
}
let beforeWrite = count('sync')
await click(button(/^拉取$/, query('.gw-topbar')))
await confirmActiveTask('sync', beforeWrite, 'Pull')
assert.equal(last('sync').op, 'pull')

await input(query('.gw-wt-commit textarea'), '修订提交')
await click(query('.gw-wt-commit input[type=checkbox]'))
beforeWrite = count('commit')
await click(button(/修正提交/, query('.gw-wt-commit')))
await confirmActiveTask('commit', beforeWrite, 'Amend')
assert.deepEqual(last('commit'), { dir, message: '修订提交', amend: true, expectedHeadSha: head, expectedBranch: 'main' })

await click(button(/^贮藏\d*$/))
await click(menuItem(/保存贮藏/))
await input(query('.gw-input-dialog input[type=text]'), '活跃任务期间的贮藏')
beforeWrite = count('stashOp')
await submitDialog()
await confirmActiveTask('stashOp', beforeWrite, 'Stash Save')
assert.deepEqual(last('stashOp'), { dir, op: 'save', message: '活跃任务期间的贮藏', includeUntracked: false,
  expectedHeadSha: head, expectedBranch: 'main' })

const beforeBranch = count('branchOp')
await context(treeItem(/feature\/search/))
for (const label of [/切换|Checkout/i, /新建分支/, /Merge|合并/i, /Rebase|变基/i, /重命名/, /删除/]) menuItem(label)
await click(menuItem(/切换|Checkout/i))
assert.equal(count('branchOp'), beforeBranch)
request = ui.getState().confirm
assert.ok(request)
assert.match(`${request.title} ${request.body}`, /1\s*个?.*运行中|运行中.*1/)
await confirm(false)
assert.equal(last('branchOp').dir, dir)
assert.equal(last('branchOp').op, 'checkout')
assert.equal(last('branchOp').name, 'feature/search')
assert.equal(last('branchOp').expectedHeadSha, head)
assert.equal(last('branchOp').expectedBranch, 'main')

await context(treeItem(/origin\/main/))
for (const label of [/检出|Checkout/i, /Merge|合并/i, /Rebase|变基/i, /复制.*分支/]) menuItem(label)
await click(menuItem(/复制.*分支/))
assert.equal(clipboard, 'origin/main')

for (const [name, refKind, pattern] of [
  ['feature/search', 'local', /feature\/search/], ['origin/main', 'remote', /origin\/main/]
]) {
  for (const [op, label] of [['merge', /Merge|合并/i], ['rebase', /Rebase|变基/i]]) {
    const before = count('branchOp')
    await context(treeItem(pattern))
    await click(menuItem(label))
    await confirmActiveTask('branchOp', before, `${refKind} ${op}`)
    assert.deepEqual(last('branchOp'), { dir, op, name, refKind, expectedHeadSha: head, expectedBranch: 'main', ...(op === 'merge' ? { expectedSourceSha: refKind === 'local' ? firstParent : head } : {}) })
  }
}

await context(treeItem(/v1\.0/))
for (const label of [/检出|Checkout/i, /新建分支/, /删除/]) menuItem(label)
await click(menuItem(/删除/))
if (ui.getState().confirm) await confirm(false)
assert.equal(last('tagOp').dir, dir)
assert.equal(last('tagOp').op, 'delete')
assert.equal(last('tagOp').name, 'v1.0')
assert.equal(last('tagOp').expectedHeadSha, head)
assert.equal(last('tagOp').expectedBranch, 'main')

for (const [op, label] of [['apply', /应用最新贮藏/], ['pop', /弹出最新贮藏/]]) {
  beforeWrite = count('stashOp')
  await click(button(/^贮藏\d*$/))
  await click(menuItem(label))
  await confirmActiveTask('stashOp', beforeWrite, `顶部 Stash ${op}`)
  assert.deepEqual(last('stashOp'), { dir, op, ref: 'stash@{0}', expectedSha: secondParent,
    expectedHeadSha: head, expectedBranch: 'main' })
}

await click(treeItem(/stash@\{0\}|WIP: 保存修改/))
assert.deepEqual(last('stashOp'), { dir, op: 'show-diff', ref: 'stash@{0}', expectedSha: secondParent })
assert.match(host.textContent, /stash\.patch|old/)
await context(treeItem(/stash@\{0\}|WIP: 保存修改/))
for (const label of [/差异|Diff/i, /应用|Apply/i, /弹出|Pop/i, /删除|Drop/i]) menuItem(label)
await click(menuItem(/差异|Diff/i))
assert.deepEqual(last('stashOp'), { dir, op: 'show-diff', ref: 'stash@{0}', expectedSha: secondParent })
for (const [op, label] of [['apply', /应用|Apply/i], ['pop', /弹出|Pop/i], ['drop', /删除|Drop/i]]) {
  beforeWrite = count('stashOp')
  await context(treeItem(/stash@\{0\}|WIP: 保存修改/))
  await click(menuItem(label))
  await confirmActiveTask('stashOp', beforeWrite, `侧边 Stash ${op}`)
  assert.deepEqual(last('stashOp'), { dir, op, ref: 'stash@{0}', expectedSha: secondParent,
    expectedHeadSha: head, expectedBranch: 'main' })
}

async function staleStashPreview(select, description) {
  let releasePreview
  pendingStashPreview = new Promise(resolve => { releasePreview = resolve })
  const before = count('stashOp')
  await click(treeItem(/stash@\{0\}|WIP: 保存修改/))
  await waitFor(() => count('stashOp') === before + 1, `${description} 启动慢速预览`)
  assert.deepEqual(last('stashOp'), { dir, op: 'show-diff', ref: 'stash@{0}', expectedSha: secondParent })
  pendingStashPreview = undefined
  await select()
  await act(async () => { releasePreview(ok({ op: 'show-diff', ref: 'stash@{0}', summary: '完成',
    diff: { ...patch, file: 'stale-stash.patch', scope: 'range' } })) })
  await waitFor(() => !syncMoreBtn().disabled, `${description} 慢速预览结束`)
  assert.notEqual(query('.gw-diffbar strong')?.getAttribute('title'), 'stale-stash.patch', `${description} 后过期贮藏预览不得覆盖`)
}
await staleStashPreview(async () => {
  await click(tab(/提交历史/))
  assert.ok(selectedTab(tab(/提交历史/)))
}, '切换 Tab')
assert.ok(selectedTab(tab(/提交历史/)))
await waitFor(() => !!query('.gw-commit-actions'), '提交详情就绪')
await staleStashPreview(() => click(commitRow(/合并提交/)), '重复点击当前提交')
await staleStashPreview(() => click(fileRow(/history-two\.txt/)), '选择提交文件')
await click(tab(/工作区变更/))
await staleStashPreview(async () => {
  await click(middleFile())
  await waitFor(() => query('.gw-diffbar strong')?.getAttribute('title') === 'src/b.txt', '选中文件后的 Diff')
}, '选择文件')
assert.equal(query('.gw-diffbar strong')?.getAttribute('title'), 'src/b.txt')

await staleStashPreview(() => click(button(/全部暂存/)), '发起写操作')
await context(firstFile())
await click(menuItem(/丢弃/))
request = ui.getState().confirm
assert.ok(request?.danger)
assert.match(`${request.title} ${request.body}`, /1\s*个?.*运行中|运行中.*1/)
assert.doesNotMatch(`${request.title} ${request.body}`, /备份|补丁|backup|\.patch/i)
await confirm()

status = { ...dirty, branch: 'detached-display', detached: true }
await refresh()
await click(firstFile())
await waitFor(() => query('.gw-diffbar strong')?.getAttribute('title') === 'src/a.txt' &&
  all('.gw-hunk-acts').length === 2 && !button(/暂存此块/, all('.gw-hunk-acts')[0]).disabled, '分离 HEAD 的 Hunk')
beforeWrite = count('applyHunk')
await click(button(/暂存此块/, all('.gw-hunk-acts')[0]))
await waitFor(() => count('applyHunk') === beforeWrite + 1, '分离 HEAD 暂存 Hunk')
assert.deepEqual(last('applyHunk'), { dir, file: 'src/a.txt', scope: 'unstaged', action: 'stage', hunkIndex: 0,
  expectedHunkHeader: '@@ -3,3 +3,2 @@', expectedHunkHash: hunkHashes[0], expectedHeadSha: head, expectedBranch: '' })

for (const ownership of ['locked-by-task', 'readonly-managed']) {
  status = { ...dirty, ownership, readOnlyReason: '保护原因', activeTasks: [{ taskId: 'active', title: '后台任务', status: 'running' }] }
  await open({ dir, mode: 'working-tree' })
  assert.match(host.textContent, /保护原因/)
  for (const label of [/^拉取$/, /首次推送|推送/, /全部暂存/, /全部取消暂存/]) assert.equal(button(label).disabled, true, `${ownership}: ${label}`)
  assert.equal(syncMoreBtn().disabled, false)
  const syncBefore = count('sync')
  await triggerFetch()
  assert.equal(count('sync'), syncBefore + 1)
  assert.equal(last('sync').op, 'fetch')
  assert.equal(last('sync').dir, dir)
  const draftBefore = count('draft')
  await click(button(/AI 起草/, query('.gw-wt-commit')))
  assert.equal(count('draft'), draftBefore + 1)
  assert.equal(last('draft').dir, dir)
  const dispatchBefore = count('dispatch')
  await click(button(/Agent.*审查改动/, query('.gw-wt-commit')))
  assert.equal(count('dispatch'), dispatchBefore + 1)
  assert.equal(last('dispatch').action, 'review-changes')
  assert.equal(last('dispatch').dir, dir)
  await context(firstFile())
  await click(menuItem(/定位/))
  assert.deepEqual(last('revealFile'), { dir, file: 'src/a.txt' })
  await click(treeItem(/stash@\{0\}|WIP: 保存修改/))
  assert.deepEqual(last('stashOp'), { dir, op: 'show-diff', ref: 'stash@{0}', expectedSha: secondParent })
  await click(tab(/提交历史/))
  // 脏工作区时 is-pseudo「未提交改动」行会先于真实提交行同步渲染；只等真实提交行，避免下一行偶发找不到「合并提交」
  await waitFor(() => !!query('.gw-commit-row:not(.is-pseudo)'), `${ownership} 日志`)
  await context(commitRow(/合并提交/))
  await click(menuItem(/Agent.*解释/))
  assert.equal(last('dispatch').action, 'explain-commit')
  assert.equal(last('dispatch').dir, dir)
  assert.equal(last('dispatch').commitSha, head)
}

status = dirty
await open({ dir, mode: 'working-tree' })
const commitPane = () => query('.gw-wt-commit')
assert.ok(button(/前往 Agent 管理配置 Git 助手/, commitPane()), '未配置预设时应显示 Git 助手引导')
agents[0] = { ...agents[0], presetId: 'configured-preset' }
for (const failure of ['unsupported', 'not-found']) {
  draftMode = failure
  await open({ dir, mode: 'working-tree' })
  assert.ok(!all('button', commitPane()).some(node => /前往 Agent 管理配置 Git 助手/.test(textOf(node))), '有预设时不应预先显示引导')
  await click(button(/AI 起草/, commitPane()))
  assert.equal(last('draft').dir, dir)
  assert.ok(button(/前往 Agent 管理配置 Git 助手/, commitPane()), `${failure} 应显示配置引导`)
  await click(button(/前往 Agent 管理配置 Git 助手/, commitPane()))
  assert.equal(ui.getState().view, 'agents')
}
agents[0] = { ...agents[0], presetId: undefined }
draftMode = 'success'

pickedDir = ''
const pickedBefore = pickCount
await click(button(/添加/))
assert.equal(pickCount, pickedBefore + 1)
assert.deepEqual(added, [])
pickedDir = '/picked-repo'
await click(button(/添加/))
assert.equal(pickCount, pickedBefore + 2)
assert.deepEqual(added, ['/picked-repo'])
await waitFor(() => last('status') === '/picked-repo', '选中新增仓库')
await waitFor(() => last('repos')?.includes('/picked-repo'), '记住新增仓库')
assert.ok(last('repos').includes(dir))
assert.equal(query('.gw-repo-select').dataset.repoDir, '/picked-repo')
assert.equal(query('.gw-repo-select .gw-repo-name').textContent, 'picked-repo')

status = dirty
const originalRect = window.HTMLElement.prototype.getBoundingClientRect
window.HTMLElement.prototype.getBoundingClientRect = function () {
  return { x: 0, y: 0, top: 0, left: 0, right: 1000, bottom: 700, width: 1000, height: 700, toJSON: () => ({}) }
}
function layoutSnapshot() {
  const instances = new Map()
  const result = new Map()
  for (const node of [document.documentElement, document.body, ...all('*')].filter(element => element instanceof window.HTMLElement)) {
    const kind = `${node.tagName}:${node.getAttribute('class') || ''}`
    const index = instances.get(kind) || 0
    instances.set(kind, index + 1)
    result.set(`${kind}:${index}`, node.getAttribute('style') || '')
  }
  return result
}
const changedLayoutKeys = (before, after) => [...before.keys()].filter(name => after.has(name) && before.get(name) !== after.get(name)
  && /width|height|flex|grid|--/i.test(`${before.get(name)} ${after.get(name)}`))
const layoutMatches = (actual, expected, keys) => keys.every(name => actual.get(name) === expected.get(name))
const storageSnapshot = () => JSON.stringify(Object.keys(window.localStorage).sort().map(name => [name, window.localStorage.getItem(name)]))
const splitCases = [
  { name: '侧栏', mode: 'working-tree', selector: '[aria-label="调整侧栏宽度"]' },
  { name: '主区和 Diff', mode: 'working-tree', selector: '[aria-label="调整主区和 Diff 高度"]' },
  { name: '文件表和 Commit', mode: 'working-tree', selector: '[aria-label="调整提交区宽度"]' },
  { name: '图谱和提交详情', mode: 'log', selector: '[aria-label="调整提交详情宽度"]' },
  { name: 'Output 高度', mode: 'working-tree', selector: '[aria-label="调整 Output 高度"]', output: true }
]
async function prepareSplit(test) {
  await open({ dir, mode: test.mode })
  await waitFor(() => test.mode === 'log' ? !!query('.gw-commit-row:not(.is-pseudo)') : !!query('.gw-wt-commit'), `${test.name} 布局`)
  if (test.output) await click(button(/命令日志/, query('.gw-topbar')))
  const node = query(test.selector)
  assert.ok(node, `缺少分割条：${test.name}`)
  return node
}
async function drag(splitter, startY = 350, endY = 430) {
  const event = (type, x, y) => {
    const EventType = type.startsWith('pointer') ? window.PointerEvent : window.MouseEvent
    const result = new EventType(type, { bubbles: true, cancelable: true, button: 0, buttons: type.endsWith('up') ? 0 : 1, clientX: x, clientY: y, pointerId: 1 })
    if (result.pointerId === undefined) Object.defineProperty(result, 'pointerId', { value: 1 })
    return result
  }
  await act(async () => {
    splitter.dispatchEvent(event('pointerdown', 350, startY))
    splitter.dispatchEvent(event('mousedown', 350, startY))
    splitter.dispatchEvent(event('pointermove', 430, endY))
    window.dispatchEvent(event('pointermove', 430, endY))
    window.dispatchEvent(event('mousemove', 430, endY))
    splitter.dispatchEvent(event('pointerup', 430, endY))
    window.dispatchEvent(event('pointerup', 430, endY))
    window.dispatchEvent(event('mouseup', 430, endY))
  })
}
for (const test of splitCases) {
  let splitter = await prepareSplit(test)
  const beforeLayout = layoutSnapshot()
  const beforeStorage = storageSnapshot()
  await drag(splitter)
  await waitFor(() => changedLayoutKeys(beforeLayout, layoutSnapshot()).length > 0, `${test.name} 拖动生效`)
  await waitFor(() => storageSnapshot() !== beforeStorage, `${test.name} 持久化`)
  const draggedLayout = layoutSnapshot()
  const changedKeys = changedLayoutKeys(beforeLayout, draggedLayout)
  const draggedStorage = storageSnapshot()
  splitter = await prepareSplit(test)
  assert.equal(storageSnapshot(), draggedStorage, `${test.name} 重挂载不应丢失设置`)
  await waitFor(() => layoutMatches(layoutSnapshot(), draggedLayout, changedKeys), `${test.name} 重挂载恢复拖动尺寸`)
  await act(async () => { splitter.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 })) })
  await waitFor(() => storageSnapshot() !== draggedStorage, `${test.name} 双击复位持久化`)
  await waitFor(() => layoutMatches(layoutSnapshot(), beforeLayout, changedKeys), `${test.name} 双击恢复默认尺寸`)
  const resetStorage = storageSnapshot()
  await prepareSplit(test)
  assert.equal(storageSnapshot(), resetStorage, `${test.name} 复位应持久化`)
  await waitFor(() => layoutMatches(layoutSnapshot(), beforeLayout, changedKeys), `${test.name} 重挂载保持复位尺寸`)
}
window.HTMLElement.prototype.getBoundingClientRect = originalRect

status = { ...clean, conflictFiles: ['conflicted.txt'] }
await open({ dir })
assert.ok(selectedTab(tab(/工作区变更/)), '仅存在冲突文件时也应默认进入工作区变更')
status = clean
await open({ dir, mode: 'working-tree' })
assert.ok(selectedTab(tab(/工作区变更/)), '显式工作区模式不应被干净状态覆盖')
status = dirty
await open({ dir, mode: 'log' })
assert.ok(selectedTab(tab(/提交历史/)), '显式图谱模式不应被脏状态覆盖')
await open({ dir, mode: 'working-tree' })
draftMode = 'pending'
await click(button(/AI 起草/, commitPane()))
await click(button(/停止/, commitPane()))
assert.equal(last('cancel'), last('draft').opId)
await act(async () => { releaseDraft(ok({ message: '过期草稿', via: 'backend-cli', durationMs: 10, agentName: 'Git 助手' })) })
assert.notEqual(query('.gw-wt-commit textarea').value, '过期草稿')
draftMode = 'success'

await open({ dir, mode: 'integrations', focusTaskId: 'source', focusBranch: 'topic', focusFile: 'review.txt' })
assert.ok(selectedTab(tab(/任务交付/)))
await waitFor(() => last('diff')?.scope === 'range', '任务交付 Diff')
assert.deepEqual(last('diff'), { dir, scope: 'range', baseRef: head, targetRef: firstParent, file: 'review.txt' })
assert.match(host.textContent, /集成测试/)
assert.equal(all('button', query('.gw-review')).some(node => /应用到工作区/.test(textOf(node))), false, '旧的 mergeIntegration 入口应已移除')
await click(button(/与 main 现状对比/, query('.gw-review')))
await waitFor(() => last('diff')?.compareMode === 'two-dot', '旧版数据也能切换与目标分支现状对比')
assert.deepEqual(last('diff'), { dir, scope: 'range', baseRef: head, targetRef: firstParent, file: 'review.txt', compareMode: 'two-dot' })
await click(button(/任务改了什么/, query('.gw-review')))
await waitFor(() => !last('diff')?.compareMode, '切回任务改了什么')

const dismissBeforeLegacy = count('dismissIntegration')
await click(button(/不需要了/, query('.gw-review')))
await waitFor(() => !!query('.gw-modal[role=dialog]', document), '旧版条目仍可打开不需要弹窗')
await click(button(/确认不需要/, query('.gw-modal[role=dialog]', document)))
await waitFor(() => count('dismissIntegration') === dismissBeforeLegacy + 1 && !query('.gw-modal', document), '旧版条目可标记不需要')

const branchOpsBeforeDelete = count('branchOp')
await context(treeItem(/集成测试/))
for (const label of [/打开原任务/, /复制分支名/, /删除分支 topic/]) menuItem(label)
await click(menuItem(/复制分支名/))
await waitFor(() => clipboard === 'topic', '复制分支名')
await context(treeItem(/集成测试/))
await click(menuItem(/删除分支 topic/))
const deleteRequest = await confirm()
assert.equal(deleteRequest.danger, true)
assert.match(deleteRequest.body, /2/)
await waitFor(() => count('branchOp') === branchOpsBeforeDelete + 1, '侧栏删除任务分支调用 branchOp')
assert.deepEqual(last('branchOp'), { dir, op: 'delete', name: 'topic', force: true, expectedHeadSha: head, expectedBranch: 'main' })

integration.worktreePath = '/worktrees/topic'
await open({ dir, mode: 'integrations', focusTaskId: 'source', focusBranch: 'topic' })
await waitFor(() => !!query('.gw-review'), '带工作树的任务交付渲染')
assert.ok(button(/查看工作树实时改动/, query('.gw-review')), '带工作树交付可查看实时改动')
await context(treeItem(/集成测试/))
assert.equal(menuItem(/删除分支 topic/).disabled, true, '工作树检出时侧栏删除分支菜单应禁用')
await closeMenu()
delete integration.worktreePath

{
  const originalReviews = api.integrations
  const synced = { ...integration, preflight: 'identical', mergeBaseSha: base, preflightReason: '两端快照相同' }
  const managed = { ...integration, kind: 'worktree', taskId: 'viewer', taskTitle: '只读任务', branch: 'viewer', needsMerge: false }
  const result = { currentBranch: 'main', currentHeadSha: head, items: [managed, synced], mainDirty: false }
  const reviewModes = []
  api.integrations = async (_repo, mode) => {
    reviewModes.push(mode)
    return ok(mode === 'summary' ? { ...result, summaryOnly: true, items: result.items.map(item => ({ ...item, changedFiles: [], preflight: undefined })) } : result)
  }
  await open({ dir, mode: 'working-tree' })
  await input(query('.gw-nav-filter'), '只读任务')
  assert.equal(all('.gw-task-branch').length, 1)
  await key(query('.gw-nav-filter'), 'Escape')
  assert.equal(all('.gw-task-branch').length, 2)
  assert.equal(query('.gw-review-link').textContent.trim(), '待合入1')
  assert.equal(query('.badge', tab(/任务交付/)).textContent, '1')
  await click(query('.gw-review-link'))
  assert.deepEqual(reviewModes, ['summary', undefined])
  await waitFor(() => !!query('.gw-delivery-overview'), '待合入先进入交付总览')
  assert.ok(!query('.gw-diff-pane'), '总览不显示空的差异区')
  await click(treeItem(/集成测试/))
  assert.match(query('.gw-review').textContent, /看起来已经合入 main/)
  assert.doesNotMatch(host.textContent, /集成分支|历史待确认|等价同步/)
  assert.equal(last('diff').baseRef, base)
  await click(button(/对比快照/, query('.gw-review')))
  await waitFor(() => last('compareRefs')?.mode === 'two-dot', '按两端提交比较文件快照')
  assert.equal(last('compareRefs').baseRef, head)
  assert.equal(last('compareRefs').targetRef, firstParent)
  await click(button(/关闭对比/, query('.gw-compare-pane')))
  api.integrations = async () => ok({ ...result, currentHeadSha: secondParent })
  await refresh()
  assert.ok(!query('.gw-review-link') && !query('.gw-review'))
  assert.match(host.textContent, /目标分支或提交已变化/)
  let releaseReviews
  api.integrations = () => new Promise(resolve => { releaseReviews = resolve })
  await click(button(/重试审查/))
  api.integrations = async () => ok({ ...result, items: [] })
  await open({ dir: '/review-replacement', mode: 'integrations' })
  await act(async () => releaseReviews(ok(result)))
  assert.ok(!query('.gw-review-link') && !query('.gw-review'), '切仓后不得展示上个仓库的审查')
  api.integrations = originalReviews
}

status = { ...dirty, conflictKind: 'merge', conflictFiles: ['src/a.txt'] }
await open({ dir, mode: 'working-tree', focusFile: 'src/a.txt' })
assert.match(query('.gw-conflict').textContent, /正在合并.*a\.txt/)
await click(button(/采用己方/))
assert.deepEqual(last('adopt'), { dir, file: 'src/a.txt', side: 'ours', markResolved: true })
await click(button(/中止并恢复/))
await confirm()
assert.deepEqual(last('abort'), { dir, kind: 'merge' })
status = dirty

const originalNow = Date.now
try {
  const later = originalNow() + 3500
  Date.now = () => later
  const beforeFocus = reads
  await act(async () => { window.dispatchEvent(new window.Event('focus')); window.dispatchEvent(new window.Event('focus')) })
  assert.equal(reads, beforeFocus + 1)
} finally { Date.now = originalNow }

const entry = { repoDir: dir, id: 'output-1', ts: 2, cmd: 'git status', ok: true, code: 0, durationMs: 12,
  stdout: 'hello', stderr: 'Authorization: Basic secret' }
await act(async () => { emit('output', entry) })
assert.match(query('.gw-output').textContent, /git status/)
await click(button(/命令日志/, query('.gw-topbar')))
assert.doesNotMatch(query('.gw-output').textContent, /secret/)
assert.match(query('.gw-output').textContent, /hello/)

const refsMethod = api.refs
delete api.refs
await open({ dir, mode: 'working-tree' })
assert.ok(fileRow(/a\.txt/), '旧 preload 缺少 refs 时仍应显示工作区')
api.refs = refsMethod
const legacyProps = { recentWorkspaces: props.recentWorkspaces, tasks: props.tasks, onOpenTask: props.onOpenTask }
await render(GitWorkbenchView, legacyProps)
pickedDir = '/legacy-repo'
await click(button(/添加/))
await waitFor(() => last('status') === '/legacy-repo', '旧接口未传 onAddWorkspace 时仍可添加')
assert.deepEqual(added, ['/picked-repo'])
{
  const workbenchStyles = document.createElement('style')
  workbenchStyles.textContent = readFileSync(path.join(root, 'src/renderer/src/polish/git-workbench.css'), 'utf8')
  document.head.append(workbenchStyles)
  await act(async () => { ui.toast.clear() })
  await render(bundle.ToastHost)
  for (const kind of ['error', 'warn']) {
    const message = `${kind}：分支已变化\n请刷新工作区`
    await act(async () => { ui.toast[kind](message) })
    const toast = query(`.toast-${kind}`)
    const range = document.createRange()
    range.selectNodeContents(query('.toast-text', toast))
    window.getSelection().removeAllRanges()
    window.getSelection().addRange(range)
    assert.equal(window.getSelection().toString(), message)
    await click(toast)
    assert.ok(toast.isConnected, '选中 Toast 文本时不可误关闭')
    window.getSelection().removeAllRanges()
    await click(button(/复制/, toast))
    assert.equal(await navigator.clipboard.readText(), message)
    assert.ok(toast.isConnected, '复制不可同时关闭 Toast')
    await click(button(/关闭/, toast))
    assert.ok(!toast.isConnected)
  }
  await render(GitDiffViewer, { data: { ...patch, scope: 'unstaged', empty: true, diff: '' } })
  assert.match(host.textContent, /无文本内容差异/)
  assert.match(host.textContent, /CRLF.*LF/)
  assert.match(host.textContent, /暂存.*丢弃/)

  status = dirty
  await render(GitWorkbenchView, props)
  await open({ dir, mode: 'working-tree' })
  await waitFor(() => !!query('.gw-wt-files .gw-file-row'), '新版工作区')

  const groupCases = [
    [/AgentDeck 联动/, 'agent', 'layers', 1],
    [/本地分支/, 'local', 'git-branch', 2],
    [/远端分支/, 'remote', 'globe', 1],
    [/标签/, 'tag', 'tag', 1],
    [/贮藏/, 'stash', 'archive', 1]
  ]
  await waitFor(() => all('.gw-sidebar .gw-tree-section').length === 5 && all('.gw-tree-item').some(node => /origin\/main/.test(textOf(node))), '五个导航分组')
  for (const [label, category, iconName, expectedCount] of groupCases) {
    const section = findText('.gw-sidebar .gw-tree-section', label, host)
    const heading = query('.gw-tree-head', section)
    const icon = heading && query(`.gw-tree-cat-icon.cat-${category}`, heading)
    assert.ok(heading && query('.gw-tree-chev', heading), `${label} 缺少标题或展开箭头`)
    assert.ok(icon, `${label} 缺少分类图标容器`)
    assert.ok(icon.matches(`svg.lucide-${iconName}`) || query(`svg.lucide-${iconName}`, icon), `${label} 缺少语义图标`)
    assert.equal(query('.cnt', heading)?.textContent.trim(), String(expectedCount), `${label} 计数`)
    assert.ok(query('.gw-tree-items .gw-tree-item', section), `${label} 缺少树形子项容器`)
    const treeItems = query('.gw-tree-items', section)
    const guide = [...workbenchStyles.sheet.cssRules].find(rule => rule.selectorText === '.gw-tree-items' && treeItems.matches(rule.selectorText))
    assert.match(guide?.style.getPropertyValue('border-left') || '', /1px solid var\(--border\)/, `${label} 缺少树形引导线`)
  }
  assert.ok(query('.gw-tree-section .gw-tree-items .gw-tree-item.active[aria-current=true]'), '当前分支应在树中高亮')
  const originalTags = refs.tags
  const originalStashes = refs.stashes
  refs.tags = []
  refs.stashes = []
  await refresh()
  await waitFor(() => /暂无标签/.test(host.textContent) && /暂无贮藏/.test(host.textContent), '空标签及贮藏占位')
  for (const label of [/标签/, /贮藏/]) {
    const section = findText('.gw-sidebar .gw-tree-section', label, host)
    assert.equal(query('.cnt', section)?.textContent.trim(), '0')
    assert.ok(query('.gw-tree-items', section))
  }
  refs.tags = originalTags
  refs.stashes = originalStashes
  await refresh()
  await waitFor(() => all('.gw-tree-item').some(node => /origin\/main/.test(textOf(node))) && all('.gw-tree-item').some(node => /v1\.0/.test(textOf(node))), '恢复导航分组数据')

  async function remountWorkbench() {
    const targetSequence = ui.getState().gitTargetSeq
    await act(async () => { ui.navigate('board'); app.render(null) })
    assert.equal(listeners.output.size, 0, '切出时应卸载工作台')
    await act(async () => { ui.navigate('git') })
    assert.equal(ui.getState().gitTargetSeq, targetSequence, '普通导航不得产生新 openGit 目标')
    await render(GitWorkbenchView, props)
    await waitFor(() => all('.gw-tab').length === 3 && !!query('.gw-tree-item'), '普通导航重挂载')
  }

  const stagedStorage = 'agentdeck:git-workbench:split:staged'
  window.localStorage.removeItem(stagedStorage)
  await open({ dir, mode: 'working-tree' })
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return { x: 0, y: 0, top: 0, left: 0, right: 1000, bottom: 700, width: 1000, height: 700, toJSON: () => ({}) }
  }
  const stagedSplitter = () => query('.gw-splitter-h[aria-label="调整未暂存与已暂存高度"]')
  const stagedHeight = () => Number.parseFloat(stagedSplitter()?.previousElementSibling?.style.height)
  let stagedBar = stagedSplitter()
  assert.ok(stagedBar, '缺少暂存分隔条')
  assert.equal(stagedBar.getAttribute('role'), 'separator')
  assert.equal(stagedBar.getAttribute('aria-orientation'), 'horizontal')
  assert.equal(stagedBar.getAttribute('aria-valuemin'), '20')
  assert.equal(stagedBar.getAttribute('aria-valuemax'), '80')
  assert.ok(stagedBar.previousElementSibling?.matches('.gw-file-section'))
  assert.ok(stagedBar.nextElementSibling?.matches('.gw-file-section'))
  assert.match(stagedBar.previousElementSibling.textContent, /待暂存/)
  assert.match(stagedBar.nextElementSibling.textContent, /已暂存/)
  assert.equal(stagedHeight(), 55)
  assert.equal(stagedBar.previousElementSibling.style.flex, '0 0 auto')
  await drag(stagedBar)
  await waitFor(() => stagedHeight() > 55, '向下拖动暂存分隔条')
  const draggedHeight = stagedHeight()
  assert.ok(Math.abs(draggedHeight - (55 + 80 * 100 / 700)) < 0.2, '高度应按父容器百分比计算')
  assert.equal(Number(window.localStorage.getItem(stagedStorage)), draggedHeight)
  await drag(stagedBar, 430, 350)
  await waitFor(() => stagedHeight() < draggedHeight, '向上拖动暂存分隔条')
  await drag(stagedBar)
  await waitFor(() => stagedHeight() === draggedHeight, '重新调整暂存分隔条')
  await remountWorkbench()
  await waitFor(() => !!stagedSplitter(), '暂存分隔条重挂载')
  stagedBar = stagedSplitter()
  assert.equal(stagedHeight(), draggedHeight, '重挂载应恢复暂存分栏')
  assert.equal(Number(window.localStorage.getItem(stagedStorage)), draggedHeight)
  await key(stagedBar, 'ArrowDown')
  assert.ok(stagedHeight() > draggedHeight, '方向键应调整高度')
  await key(stagedBar, 'ArrowUp')
  assert.equal(stagedHeight(), draggedHeight)
  await drag(stagedBar, 350, 1350)
  assert.equal(stagedHeight(), 80, '拖动应限制最大高度')
  await drag(stagedBar, 350, -650)
  assert.equal(stagedHeight(), 20, '拖动应限制最小高度')
  await act(async () => { stagedBar.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 })) })
  assert.equal(stagedHeight(), 55, '双击应恢复默认高度')
  assert.equal(Number(window.localStorage.getItem(stagedStorage)), 55)
  await remountWorkbench()
  await waitFor(() => !!stagedSplitter(), '暂存分隔条复位后重挂载')
  assert.equal(stagedHeight(), 55)
  window.HTMLElement.prototype.getBoundingClientRect = originalRect

  const originalSync = api.sync
  const authError = 'remote: HTTP Basic: Access denied. You must use a personal access token with read_repository or write_repository scope.\nAuthorization: Bearer secret'
  let syncResult = 'auth-required'
  let syncAuthHost = 'https://gitlab.company.com'
  let syncAuthHint = 'two-factor-required'
  let syncAuthProviderHint = 'gitlab'
  let interactiveAuthOutcome = 'success'
  let failEvenWithSaved = false
  api.sync = async request => {
    if (request.previewPush) return ok(pushPreview)
    remember('sync', request)
    if (request.allowInteractiveAuth) {
      if (interactiveAuthOutcome === 'oauth-missing') {
        return {
          ok: false,
          code: 'auth-required',
          error: 'fatal: Missing OAuth configuration for https://gitlab.company.com (aka.ms/gcm/gitlab)',
          authRequired: true,
          authHost: syncAuthHost,
          authHint: 'gcm-oauth-unconfigured',
          authProviderHint: 'gitlab'
        }
      }
      if (interactiveAuthOutcome === 'interactive-cancelled') {
        return {
          ok: false,
          code: 'auth-required',
          error: 'User cancelled interactive authentication dialog',
          authRequired: true,
          authHost: syncAuthHost,
          authHint: 'interactive-cancelled',
          authProviderHint: 'gitlab'
        }
      }
      return ok({ op: request.op, summary: '同步完成', systemCredentialAdopted: true })
    }
    if (request.ephemeralCredential) {
      if (request.saveCredentialOnSuccess) {
        const entry = {
          id: `cred_${savedCredentials.length + 1}`,
          host: syncAuthHost,
          username: request.ephemeralCredential.username,
          mode: request.ephemeralCredential.mode || 'pat',
          provider: request.ephemeralCredential.provider || 'gitlab',
          updatedAt: Date.now()
        }
        savedCredentials = [entry, ...savedCredentials.filter(item => item.host !== syncAuthHost)]
      }
      return ok({
        op: request.op,
        summary: '同步完成',
        ...(request.saveCredentialOnSuccess ? { credentialSaved: true } : {})
      })
    }
    if (!failEvenWithSaved && savedCredentials.some(item => item.host === syncAuthHost)) {
      return ok({ op: request.op, summary: '同步完成' })
    }
    if (syncResult === 'throw') throw new Error('同步连接异常')
    if (syncResult === 'cancelled') return { ok: false, code: 'cancelled', error: 'cancelled' }
    return {
      ok: false,
      code: syncResult,
      error: authError,
      ...(syncResult === 'auth-required' ? {
        authRequired: true,
        authHost: syncAuthHost,
        ...(syncAuthHint ? { authHint: syncAuthHint } : {}),
        ...(syncAuthProviderHint ? { authProviderHint: syncAuthProviderHint } : {})
      } : {})
    }
  }
  const credTab = (pattern, dialog) => findText('.gw-auth-tab[role=tab]', pattern, dialog)
  // 1) GitLab 2FA 报错弹出诊断横幅与 PAT Tab，用户名留空自动补 oauth2，先验再存绝不提前调 credentialSave
  savedCredentials = []
  openedUrls.length = 0
  await act(async () => { ui.toast.clear() })
  await triggerFetch()
  await waitFor(() => !!query('.gw-cred-dialog[role=dialog]', document), '2FA 认证失败应自动弹出登录窗')
  const loginDialog = query('.gw-cred-dialog[role=dialog]', document)
  assert.equal(query('input[aria-label="远端服务器地址"]', loginDialog).value, 'https://gitlab.company.com')
  assert.equal(query('select[aria-label="平台类型"]', loginDialog).value, 'gitlab')
  assert.ok(query('.gw-auth-callout.gw-auth-callout-warn', loginDialog), '2FA 场景应展示琥珀诊断横幅')
  assert.match(query('.gw-auth-callout', loginDialog).textContent, /双重验证|2FA/)
  assert.equal(credTab(/访问令牌/, loginDialog).getAttribute('aria-selected'), 'true', '2FA 默认应选中 PAT Tab')
  assert.match(query('.gw-pat-guide', loginDialog).textContent, /read_repository.*write_repository/)
  assert.equal(query('input[aria-label="用户名"]', loginDialog).required, false, 'GitLab PAT 用户名应为可选')
  assert.match(loginDialog.textContent, /oauth2/)
  assert.equal(ui.getState().toasts.filter(t => t.kind === 'error').length, 0, '已被横幅/登录窗承接的失败不应同时弹巨型错误 Toast')
  await click(button(/去平台生成令牌/, loginDialog))
  assert.equal(
    openedUrls.at(-1),
    'https://gitlab.company.com/-/user_settings/personal_access_tokens?name=AgentDeck&scopes=read_repository,write_repository',
    '点击去平台生成令牌应正确构造 GitLab PAT URL'
  )
  await input(query('input[aria-label="个人访问令牌"]', loginDialog), 'glpat-2fa-token')
  const savesBeforePat = count('credentialSave')
  const syncBeforePat = count('sync')
  await click(query('button[type=submit]', loginDialog))
  await waitFor(() => count('sync') > syncBeforePat && !query('.gw-cred-dialog', document), 'PAT 先验再存提交重试获取')
  assert.equal(count('credentialSave'), savesBeforePat, '先验再存核心：验证通过前绝不提前调用 credentialSave')
  assert.deepEqual(last('sync').ephemeralCredential, { username: 'oauth2', secret: 'glpat-2fa-token', mode: 'pat', provider: 'gitlab' })
  assert.equal(last('sync').saveCredentialOnSuccess, true)
  assert.ok(!query('.gw-error-banner[role=alert]'), '重试成功后清除错误横幅')
  assert.ok(ui.getState().toasts.some(t => t.kind === 'success' && /已加密保存/.test(t.text)), 'credentialSaved=true 时应提示已加密保存')

  // 2) 取消勾选记住密码时 saveCredentialOnSuccess 为 falsy 且走一次性 ephemeralCredential（覆盖账号密码 Tab）
  savedCredentials = []
  await act(async () => { ui.toast.clear() })
  const savesBeforeEphemeral = count('credentialSave')
  await click(button(/^拉取$/, query('.gw-topbar')))
  await waitFor(() => !!query('.gw-cred-dialog[role=dialog]', document), '拉取认证失败自动弹登录窗')
  const ephDialog = query('.gw-cred-dialog[role=dialog]', document)
  await click(credTab(/账号密码/, ephDialog))
  await input(query('input[aria-label="用户名"]', ephDialog), 'temp-user')
  await input(query('input[aria-label="密码"]', ephDialog), 'once-pass')
  await click(query('input[type=checkbox]', ephDialog))
  await click(query('button[type=submit]', ephDialog))
  await waitFor(() => !query('.gw-cred-dialog', document) && !!last('sync')?.ephemeralCredential, '一次性凭据重试拉取')
  assert.deepEqual(last('sync').ephemeralCredential, { username: 'temp-user', secret: 'once-pass', mode: 'password', provider: 'gitlab' })
  assert.ok(!last('sync').saveCredentialOnSuccess, '取消勾选记住时 saveCredentialOnSuccess 必须为 falsy')
  assert.equal(count('credentialSave'), savesBeforeEphemeral, '未勾选记住时不应写入密码库')

  // 3) 浏览器 / 系统登录 Tab：勾选清除旧缓存与 provider 透传，以及 gcm-oauth-unconfigured 自动降级重开弹窗切回 PAT
  interactiveAuthOutcome = 'oauth-missing'
  await triggerFetch()
  await waitFor(() => !!query('.gw-cred-dialog[role=dialog]', document), '系统登录前弹出登录窗')
  let sysDialog = query('.gw-cred-dialog[role=dialog]', document)
  await click(credTab(/浏览器.*系统登录/, sysDialog))
  assert.match(query('.gw-sys-card', sysDialog).textContent, /manager/, '应展示系统凭据助手名称')
  await click(query('input[type=checkbox]', sysDialog))
  await click(query('button[type=submit]', sysDialog))
  await waitFor(() => last('sync')?.allowInteractiveAuth === true && !!query('.gw-cred-dialog[role=dialog]', document), '自建 GitLab 未配 OAuth 时自动重开登录窗切回 PAT')
  assert.equal(last('sync').resetSystemCredential, true)
  assert.equal(last('sync').authProviderHint, 'gitlab')
  sysDialog = query('.gw-cred-dialog[role=dialog]', document)
  assert.equal(credTab(/访问令牌/, sysDialog).getAttribute('aria-selected'), 'true', 'gcm-oauth-unconfigured 必须自动切回 PAT Tab')
  assert.match(query('.gw-auth-callout', sysDialog).textContent, /OAuth/)

  // 交互取消（interactive-cancelled）不重复弹窗，保留错误横幅
  interactiveAuthOutcome = 'interactive-cancelled'
  await click(credTab(/浏览器.*系统登录/, sysDialog))
  await click(query('button[type=submit]', sysDialog))
  await waitFor(() => !query('.gw-cred-dialog', document) && !!query('.gw-error-banner[role=alert]'), '取消系统登录后不重复弹窗而保留错误横幅')
  await click(button(/展开详情/, query('.gw-error-banner[role=alert]')))
  assert.match(query('.gw-auth-hint', query('.gw-error-banner[role=alert]')).textContent, /已取消/)
  await click(button(/关闭|×|✕|✖/, query('.gw-error-banner[role=alert]')))
  interactiveAuthOutcome = 'success'

  // 3.5) 诊断横幅与智能默认 Tab 规则边界校验（token-scope / gcm-unavailable / systemHelperAvailable=false / matched.mode=system|password）
  systemHelperAvailable = false
  syncAuthHint = 'token-scope'
  await triggerFetch()
  await waitFor(() => !!query('.gw-cred-dialog[role=dialog]', document), 'token-scope 弹登录窗')
  let diagDialog = query('.gw-cred-dialog[role=dialog]', document)
  assert.match(query('.gw-auth-callout', diagDialog).textContent, /过期|权限不足/)
  await click(credTab(/浏览器.*系统登录/, diagDialog))
  assert.match(query('.gw-sys-card', diagDialog).textContent, /未检测到系统凭据管理器/)
  await click(button(/切回访问令牌/, diagDialog))
  assert.equal(credTab(/访问令牌/, diagDialog).getAttribute('aria-selected'), 'true', '应可一键切回 PAT Tab')
  await click(button(/^取消$/, diagDialog))

  failEvenWithSaved = true
  syncAuthHost = 'http://intranet.git.local:8080'
  syncAuthHint = 'invalid-credentials'
  syncAuthProviderHint = ''
  savedCredentials = [{ id: 'c_match_sys', host: 'http://intranet.git.local:8080', username: 'alice', mode: 'system', provider: 'generic', updatedAt: 1 }]
  await triggerFetch()
  await waitFor(() => !!query('.gw-cred-dialog[role=dialog]', document) && credTab(/浏览器.*系统登录/, query('.gw-cred-dialog[role=dialog]', document)).getAttribute('aria-selected') === 'true', '已有 system 凭据时默认激活系统登录 Tab')
  await click(button(/^取消$/, query('.gw-cred-dialog[role=dialog]', document)))

  savedCredentials = [{ id: 'c_match_pwd', host: 'http://intranet.git.local:8080', username: 'alice', mode: 'password', provider: 'generic', updatedAt: 1 }]
  await triggerFetch()
  await waitFor(() => !!query('.gw-cred-dialog[role=dialog]', document) && credTab(/账号密码/, query('.gw-cred-dialog[role=dialog]', document)).getAttribute('aria-selected') === 'true', '已有 password 凭据时默认激活账号密码 Tab')
  await click(button(/^取消$/, query('.gw-cred-dialog[role=dialog]', document)))

  failEvenWithSaved = false
  savedCredentials = []
  systemHelperAvailable = true
  syncAuthHost = 'https://gitlab.company.com'
  syncAuthHint = 'two-factor-required'
  syncAuthProviderHint = 'gitlab'
  await click(button(/关闭|×|✕|✖/, query('.gw-error-banner[role=alert]')))

  // 4) 登录窗取消后，紧凑错误横幅默认折叠，展开可查看并划选复制完整脱敏报错，且支持命令日志联动与从横幅重开登录窗
  await triggerFetch()
  await waitFor(() => !!query('.gw-cred-dialog[role=dialog]', document), '再次弹登录窗')
  await click(button(/^取消$/, query('.gw-cred-dialog', document)))
  await waitFor(() => !!query('.gw-error-banner[role=alert]'), '取消登录后保留紧凑错误横幅')
  let errorBanner = query('.gw-error-banner[role=alert]')
  assert.ok(!query('.gw-error-banner-text', errorBanner), '多行错误横幅默认应折叠收起，不爆窗')
  await click(button(/展开详情/, errorBanner))
  await waitFor(() => !!query('.gw-error-banner-text', errorBanner), '点击展开查看完整错误详情')
  const errorText = query('.gw-error-banner-text', errorBanner)
  assert.equal(query('.gw-error-code', errorBanner)?.textContent.trim(), 'auth-required')
  assert.match(query('.gw-auth-hint', errorBanner)?.textContent || '', /双重验证|2FA/)
  assert.doesNotMatch(query('.gw-auth-hint', errorBanner)?.textContent || '', /SmartGit/)
  assert.equal(errorText?.textContent, sanitizeGitOutput(authError), '显示完整脱敏错误')
  assert.equal(window.getComputedStyle(errorText).userSelect, 'text', '错误正文样式应允许用户选中')
  assert.match(errorBanner.textContent, /获取 · 凭据失效/, '错误横幅胶囊展示分类标题（阶段 4：操作名 · 错误分类短语）')
  const selection = window.getSelection()
  const textRange = document.createRange()
  textRange.selectNodeContents(errorText)
  selection.removeAllRanges()
  selection.addRange(textRange)
  assert.equal(selection.toString(), sanitizeGitOutput(authError), '错误正文应可选中')
  selection.removeAllRanges()
  await navigator.clipboard.writeText('clipboard-before-error')
  await click(button(/复制报错/, errorBanner))
  const copiedError = await navigator.clipboard.readText()
  assert.match(copiedError, /auth-required/)
  assert.ok(copiedError.includes(sanitizeGitOutput(authError)), '应复制完整错误正文')
  assert.doesNotMatch(copiedError, /secret/)
  assert.ok(ui.getState().toasts.some(toast => toast.kind === 'success' && /复制/.test(toast.text)), '复制报错应提示成功')
  const failedOutput = { repoDir: dir, id: 'output-auth-failure', ts: Date.now(), cmd: 'git fetch origin', ok: false, code: 17, durationMs: 42,
    stdout: 'fetch stdout sentinel', stderr: 'fetch stderr sentinel\nAuthorization: Basic secret' }
  await act(async () => { emit('output', failedOutput) })
  assert.ok(query('.gw-topbar .gw-dot-err'), '最近命令失败时命令日志应显示红点')
  await click(button(/命令日志/, errorBanner))
  await waitFor(() => !!query('.gw-output details'), '从错误横幅展开命令日志')
  assert.ok(query('.gw-error-banner[role=alert]'), '打开命令日志不应关闭错误横幅')
  const outputDetail = findText('.gw-output details', /git fetch origin/, host)
  if (!outputDetail.open) await click(query('summary', outputDetail))
  async function assertOutputCopy(copyButton) {
    await navigator.clipboard.writeText('clipboard-before-output')
    await click(copyButton)
    const copied = await navigator.clipboard.readText()
    assert.match(copied, /git fetch origin/)
    assert.match(copied, /exit\D*17/i)
    assert.match(copied, /fetch stdout sentinel/)
    assert.match(copied, /fetch stderr sentinel/)
    assert.doesNotMatch(copied, /secret/)
  }
  await assertOutputCopy(button(/复制/, outputDetail))
  await assertOutputCopy(button(/复制/, query('.gw-output-bar')))
  const syncBeforeRetry = count('sync')
  await act(async () => { ui.toast.clear() })
  await click(button(/凭据登录/, errorBanner))
  await waitFor(() => !!query('.gw-cred-dialog[role=dialog]', document), '从错误横幅重新打开登录窗')
  const reopenedDialog = query('.gw-cred-dialog[role=dialog]', document)
  assert.match(query('.gw-auth-callout', reopenedDialog).textContent, /双重验证|2FA/, '从错误横幅重开登录窗应保留 authHint 诊断提示')
  await click(credTab(/浏览器.*系统登录/, reopenedDialog))
  await click(query('button[type=submit]', reopenedDialog))
  await waitFor(() => count('sync') > syncBeforeRetry, '从登录窗切换系统登录重试同步')
  assert.equal(last('sync').op, 'fetch')
  assert.equal(last('sync').dir, dir)
  assert.equal(last('sync').allowInteractiveAuth, true)
  assert.equal(last('sync').authProviderHint, 'gitlab')
  await waitFor(() => !query('.gw-error-banner[role=alert]'), '成功后清除错误横幅')
  assert.ok(ui.getState().toasts.some(t => t.kind === 'success' && /系统凭据管理器托管/.test(t.text)), 'systemCredentialAdopted=true 时应提示已系统托管')

  await click(syncMoreBtn())
  await click(menuItem(/变基更新/))
  for (const [operation, label] of [['pull', /^拉取$/], ['push', /首次推送|推送/]]) {
    await click(button(label, query('.gw-topbar')))
    if (operation === 'push') assert.ok(!ui.getState().confirm)
    await waitFor(() => !!query('.gw-cred-dialog[role=dialog]', document), `${operation} 认证失败直弹登录窗`)
    const originalRequest = last('sync')
    const opDialog = query('.gw-cred-dialog[role=dialog]', document)
    await click(credTab(/浏览器.*系统登录/, opDialog))
    await click(query('button[type=submit]', opDialog))
    assert.equal(last('sync').op, operation)
    assert.equal(last('sync').allowInteractiveAuth, true)
    if (operation === 'pull') assert.equal(last('sync').pullMode, originalRequest.pullMode)
    if (operation === 'push') assert.equal(last('sync').setUpstream, originalRequest.setUpstream)
    await waitFor(() => !query('.gw-error-banner[role=alert]'), `${operation} 重试成功`)
  }
  await click(syncMoreBtn())
  await click(menuItem(/智能合并/))

  // 5) 密码库管理弹窗（PAT 令牌 / 系统托管 · 2FA / 账号密码三态展示、新增 PAT、系统 2FA 登录、重登与删除）
  savedCredentials = [
    { id: 'c_pat', host: 'https://gitlab.company.com', username: 'oauth2', mode: 'pat', provider: 'gitlab', updatedAt: 300 },
    { id: 'c_sys', host: 'https://gitlab.com', username: 'alice', mode: 'system', provider: 'gitlab', updatedAt: 200 },
    { id: 'c_pwd', host: 'http://192.0.2.10:9080', username: 'alice', mode: 'password', provider: 'generic', updatedAt: 100 }
  ]
  await click(button(/^凭据$/, query('.gw-topbar')))
  await waitFor(() => !!query('.gw-vault-dialog[role=dialog]', document) && all('.gw-vault-item', document).length === 3, '打开密码库管理弹窗并展示三态条目')
  const vaultDialog = query('.gw-vault-dialog[role=dialog]', document)
  assert.match(vaultDialog.textContent, /系统加密已启用/)
  assert.match(vaultDialog.textContent, /GCM 可用/)
  assert.ok(query('.gw-pill-violet', vaultDialog), '应展示 PAT 令牌紫色徽章')
  assert.ok(query('.gw-pill-run', vaultDialog), '应展示系统托管青绿徽章')
  assert.ok(query('.gw-pill-muted', vaultDialog), '应展示账号密码中性徽章')
  const sysItem = all('.gw-vault-item', vaultDialog).find(node => /https:\/\/gitlab\.com\b/.test(node.textContent))
  assert.ok(sysItem && button(/^重登$/, sysItem), '系统托管条目应提供重登按钮')

  // 新增 PAT（用户名留空自动补 oauth2）
  await input(query('input[aria-label="服务器地址"]', vaultDialog), 'https://git.corp.local/team/app.git')
  await input(query('select[aria-label="平台类型"]', vaultDialog), 'gitlab')
  assert.match(vaultDialog.textContent, /将规范化保存为：https:\/\/git\.corp\.local/)
  await input(query('input[aria-label="用户名"]', vaultDialog), '')
  await input(query('input[aria-label="个人访问令牌"]', vaultDialog), 'glpat-vault-secret')
  await click(button(/加密保存令牌/, vaultDialog))
  await waitFor(() => all('.gw-vault-item', vaultDialog).length === 4, '密码库保存 PAT 后刷新条目')
  assert.deepEqual(last('credentialSave'), { host: 'https://git.corp.local', username: 'oauth2', secret: 'glpat-vault-secret', mode: 'pat', provider: 'gitlab' })
  assert.doesNotMatch(vaultDialog.textContent, /glpat-vault-secret/, '密码库界面绝不可回显明文令牌')

  // 系统 2FA 登录：未配 OAuth 自动切回 PAT，取消登录调 cancelOp，成功后刷新列表
  await click(credTab(/浏览器.*系统登录/, vaultDialog))
  await input(query('input[aria-label="服务器地址"]', vaultDialog), 'https://gitlab.internal.test')
  systemLoginMode = 'oauth-missing'
  await click(button(/立即启动浏览器.*系统登录/, vaultDialog))
  await waitFor(() => credTab(/访问令牌/, vaultDialog).getAttribute('aria-selected') === 'true', '密码库系统登录遇 OAuth 未配置自动切回 PAT')
  assert.match(query('.gw-auth-callout', vaultDialog).textContent, /OAuth/)

  await click(credTab(/浏览器.*系统登录/, vaultDialog))
  systemLoginMode = 'pending'
  await click(button(/立即启动浏览器.*系统登录/, vaultDialog))
  await waitFor(() => !!all('button', vaultDialog).find(n => /取消登录/.test(textOf(n))), '系统登录中应显示取消登录按钮')
  await click(button(/取消登录/, vaultDialog))
  assert.equal(last('cancel'), last('credentialSystemLogin').opId, '取消系统登录应调用 cancelOp')
  await act(async () => { releaseSystemLogin({ ok: false, code: 'cancelled', cancelled: true, error: 'cancelled' }) })
  systemLoginMode = 'success'

  const sysLoginBefore = count('credentialSystemLogin')
  await click(button(/立即启动浏览器.*系统登录/, vaultDialog))
  await waitFor(() => count('credentialSystemLogin') === sysLoginBefore + 1 && all('.gw-vault-item', vaultDialog).length === 5, '系统 2FA 登录成功并刷新列表')
  assert.equal(last('credentialSystemLogin').host, 'https://gitlab.internal.test')
  assert.equal(last('credentialSystemLogin').dir, dir)
  assert.equal(last('credentialSystemLogin').provider, 'gitlab')
  assert.equal(last('credentialSystemLogin').resetExisting, true)

  // 点击已有系统托管条目的「重登」与删除条目
  const reloginBefore = count('credentialSystemLogin')
  const sysItemNow = all('.gw-vault-item', vaultDialog).find(node => /https:\/\/gitlab\.com\b/.test(node.textContent))
  await click(button(/^重登$/, sysItemNow))
  await waitFor(() => count('credentialSystemLogin') === reloginBefore + 1, '点击系统托管条目重登')
  assert.equal(last('credentialSystemLogin').host, 'https://gitlab.com')
  const countBeforeDel = all('.gw-vault-item', vaultDialog).length
  await click(button(/删除/, query('.gw-vault-item', vaultDialog)))
  await waitFor(() => all('.gw-vault-item', vaultDialog).length === countBeforeDel - 1, '密码库删除条目')
  savedCredentials = []
  await click(button(/^关闭$/, vaultDialog))

  syncResult = 'git-failed'
  await triggerFetch()
  await waitFor(() => !!query('.gw-error-banner[role=alert]'), '普通失败错误横幅')
  errorBanner = query('.gw-error-banner[role=alert]')
  await click(button(/展开详情/, errorBanner))
  assert.equal(query('.gw-error-code', errorBanner)?.textContent.trim(), 'git-failed')
  assert.ok(!all('button', errorBanner).some(node => /凭据登录/.test(textOf(node))), '非认证错误不应显示凭据登录')
  await click(button(/关闭|×|✕|✖/, errorBanner))
  assert.ok(!query('.gw-error-banner[role=alert]'))
  syncResult = 'cancelled'
  await triggerFetch()
  assert.ok(!query('.gw-error-banner[role=alert]'), '取消操作不应显示错误横幅')
  syncResult = 'throw'
  await triggerFetch()
  await waitFor(() => /同步连接异常/.test(query('.gw-error-banner')?.textContent || ''), '异常错误横幅')
  await click(button(/关闭|×|✕|✖/, query('.gw-error-banner[role=alert]')))
  syncResult = 'git-failed'
  await triggerFetch()
  await waitFor(() => !!query('.gw-error-banner[role=alert]'), '切换仓库前的错误横幅')
  await open({ dir: '/error-other-repo', mode: 'working-tree' })
  assert.ok(!query('.gw-error-banner[role=alert]'), '切换仓库应清除旧仓库错误')
  await open({ dir, mode: 'working-tree' })
  api.sync = originalSync

  // 4.5) 傻瓜式推送（远端领先 non-fast-forward 时自动先拉取再重推）+ 可选冲突自动派 Agent 解决 + 分支胶囊不重叠布局核验
  const branchPill = query('.gw-branch-pill')
  assert.ok(branchPill && query('.gw-sync-up', branchPill) && query('.gw-sync-down', branchPill), '分支胶囊应分列展示上传与下载计数')
  const pillRules = [...workbenchStyles.sheet.cssRules].filter(rule => rule.selectorText === '.gw-branch-pill')
  assert.ok(pillRules.every(rule => !/%/.test(rule.style.getPropertyValue('max-width') || '')), '分支胶囊位于 tooltip 包裹内时不得设百分比 max-width 导致重叠')
  const syncTagRule = [...workbenchStyles.sheet.cssRules].find(rule => rule.selectorText === '.gw-sync-tag')
  assert.equal(syncTagRule?.style.getPropertyValue('flex'), 'none', '上传下载胶囊必须 flex: none 防挤压重叠')

  const mergedHead = 'f'.repeat(40)
  let pushAttempt = 0
  api.sync = async request => {
    if (request.previewPush) return ok({ ...pushPreview, pushTargetKey: 'auto-pull', pushToken: request.expectedHeadSha })
    remember('sync', request)
    if (request.op === 'push' && pushAttempt === 0) {
      pushAttempt++
      return { ok: false, code: 'git-failed', error: '! [rejected] main -> main (non-fast-forward)\nhint: Updates were rejected because the remote contains work that you do not have locally.' }
    }
    if (request.op === 'pull') {
      status = { ...dirty, headSha: mergedHead }
      return ok({ op: 'pull', summary: '拉取完成 · 更新 2 个文件' })
    }
    return ok({ op: request.op, summary: '推送完成' })
  }
  const syncStart = count('sync')
  await click(button(/首次推送|推送/, query('.gw-topbar')))
  await confirm(false)
  assert.ok(!ui.getState().confirm, '自动拉取后同一目标不重复确认')
  await waitFor(() => count('sync') === syncStart + 3, '推送遇 non-fast-forward 应自动拉取并重试推送')
  assert.deepEqual(calls.filter(([name]) => name === 'sync').slice(-3).map(([, req]) => req.op), ['push', 'pull', 'push'])
  assert.equal(last('sync').expectedHeadSha, mergedHead, '自动拉取后重试推送应携带最新 HEAD SHA')
  assert.equal(last('sync').pushToken, mergedHead, '自动拉取后应重新预览')
  status = { ...dirty, behind: 2 }
  await refresh()
  const beforeDrift = count('sync')
  api.sync = async request => {
    if (request.previewPush) return ok(pushPreview)
    remember('sync', request)
    status = { ...dirty, branch: 'changed-elsewhere' }
    return ok({ op: request.op, summary: '拉取完成' })
  }
  await click(button(/首次推送|推送/, query('.gw-topbar')))
  assert.equal(count('sync'), beforeDrift + 1, '自动拉取后分支发生变化，不得继续推送')
  assert.equal(last('sync').op, 'pull')
  status = dirty
  await refresh()

  // 冲突自动派 Agent 解决开关：默认关闭不自动派单；开启后拉取遇冲突自动派发 resolve-conflict
  api.sync = async request => {
    if (request.previewPush) return ok(pushPreview)
    remember('sync', request)
    return { ok: false, code: 'conflict', error: 'CONFLICT in src/a.txt', conflictKind: 'merge', conflictFiles: ['src/a.txt'] }
  }
  const dispatchBeforeConflict = count('dispatch')
  await click(button(/^拉取$/, query('.gw-topbar')))
  await waitFor(() => !!query('.gw-error-banner[role=alert]'), '默认关闭自动解冲突时仅提示不自动派发')
  assert.equal(count('dispatch'), dispatchBeforeConflict, '未开启开关时不得自动派发解冲突任务')
  await click(button(/关闭|×|✕|✖/, query('.gw-error-banner[role=alert]')))
  await click(syncMoreBtn())
  await click(menuItem(/遇冲突时自动派 Agent 智能解决/))
  assert.ok(query('.gw-auto-resolve-badge'), '开启自动解冲突后同步选项按钮应展示状态点')
  await click(button(/^拉取$/, query('.gw-topbar')))
  await waitFor(() => count('dispatch') === dispatchBeforeConflict + 1, '开启开关后拉取遇冲突应自动派发 Agent 解冲突')
  assert.equal(last('dispatch').action, 'resolve-conflict')
  assert.deepEqual(last('dispatch').files, ['src/a.txt'])
  assert.equal(last('dispatch').conflictKind, 'merge')
  await click(syncMoreBtn())
  await click(menuItem(/^手动合并/))
  assert.equal(window.localStorage.getItem('agentdeck:git-workbench:pull-mode'), 'manual-merge')
  assert.ok(!query('.gw-auto-resolve-badge'))
  const pendingMerge = { headSha: '8'.repeat(40), message: 'Merge origin/main into main' }
  const pendingStatus = { ...clean, conflictKind: 'merge', pendingMerge, staged: dirty.staged, totalEntries: dirty.staged.length }
  const manualSyncStart = count('sync')
  const manualCommitStart = count('commit')
  api.sync = async request => {
    remember('sync', request)
    status = pendingStatus
    return ok({ op: 'pull', mergePending: true, summary: '合并待提交' })
  }
  await click(syncMoreBtn())
  await click(menuItem(/一键同步/))
  await waitFor(() => !!query('.gw-conflict') && /合并待提交/.test(query('.gw-conflict').textContent), '手动拉取应在提交前暂停')
  assert.equal(last('sync').pullMode, 'manual-merge')
  assert.equal(count('sync'), manualSyncStart + 1, '待提交时一键同步不得继续推送')
  assert.equal(count('commit'), manualCommitStart)
  assert.equal(button(/首次推送|推送/, query('.gw-topbar')).disabled, true)
  assert.doesNotMatch(query('.gw-conflict').textContent, /冲突已全部解决|完成并继续/)
  const mergeEditor = () => query('.gw-wt-commit textarea')
  assert.equal(mergeEditor().value, pendingMerge.message)
  await input(mergeEditor(), 'reviewed merge')
  status = { ...pendingStatus, conflictFiles: ['src/a.txt'] }
  await refresh()
  assert.equal(button(/^提交合并$/).disabled, true)
  status = { ...pendingStatus, staged: [], untracked: dirty.untracked }
  await refresh()
  assert.equal(mergeEditor().value, 'reviewed merge')
  // 状态列表截断（合并改动超过条目上限）只影响展示，不得禁用合并提交
  status = { ...pendingStatus, staged: [], untracked: dirty.untracked, truncated: true, totalEntries: 2493 }
  await refresh()
  assert.equal(button(/^提交合并$/).disabled, false, '状态列表截断不得禁用合并提交')
  assert.match(query('.gw-commit-hint').textContent, /包含全部暂存改动/)
  const beforeMergeStage = count('stage')
  await click(button(/^提交合并$/))
  assert.equal(count('stage'), beforeMergeStage, '合并不得自动加入未跟踪文件')
  assert.equal(count('commit'), manualCommitStart + 1)
  assert.equal(last('commit').message, 'reviewed merge')
  assert.equal(last('commit').expectedMergeHeadSha, pendingMerge.headSha)
  status = dirty
  await refresh()
  api.sync = async request => {
    remember('sync', request)
    status = { ...pendingStatus, conflictFiles: ['src/a.txt'] }
    return { ok: false, code: 'conflict', error: 'merge conflict', conflictKind: 'merge', conflictFiles: ['src/a.txt'] }
  }
  await click(button(/^拉取$/, query('.gw-topbar')))
  await waitFor(() => !!query('.gw-conflict'), '手动拉取冲突显示解决入口')
  assert.equal(count('dispatch'), dispatchBeforeConflict + 1, '手动合并模式下禁止自动派发')
  status = dirty
  await refresh()
  await click(syncMoreBtn())
  await click(menuItem(/^智能合并/))
  await click(syncMoreBtn())
  await click(menuItem(/遇冲突时自动派 Agent 智能解决/))
  api.sync = originalSync

  // 5) 执行拉取期间：进度条直显 + 全控件禁用锁（含仓库下拉、添加仓库、同步选项、凭据、刷新、工作区按钮），仅命令日志和取消可用
  syncMode = 'pending'
  await click(button(/^拉取$/, query('.gw-topbar')))
  await waitFor(() => !!query('.gw-progress-bar'), '拉取期间显示操作进度条')
  assert.match(query('.gw-progress-bar').textContent, /正在拉取远端更新/)
  assert.match(query('.gw-progress-bar').textContent, /已锁定/)
  assert.equal(query('.gw-repo-select').disabled, true, '拉取中应禁用仓库切换下拉')
  assert.equal(button(/^添加仓库$/, query('.gw-topbar')).disabled, true, '拉取中应禁用添加仓库')
  assert.equal(syncMoreBtn().disabled, true, '拉取中应禁用同步选项')
  assert.equal(button(/^拉取$/, query('.gw-topbar')).disabled, true, '拉取中应禁用拉取')
  assert.equal(button(/首次推送|推送/, query('.gw-topbar')).disabled, true, '拉取中应禁用推送')
  assert.equal(button(/^新建分支$/, query('.gw-topbar')).disabled, true, '拉取中应禁用新建分支')
  assert.equal(button(/^贮藏\d*$/, query('.gw-topbar')).disabled, true, '拉取中应禁用贮藏')
  assert.equal(button(/^凭据$/, query('.gw-topbar')).disabled, true, '拉取中应禁用凭据')
  assert.equal(button(/^刷新$/, query('.gw-topbar')).disabled, true, '拉取中应禁用刷新')
  assert.equal(button(/全部暂存/).disabled, true, '拉取中应禁用工作区写操作')
  assert.equal(button(/命令日志/, query('.gw-topbar')).disabled, false, '拉取中仍可查看命令日志')
  assert.equal(button(/取消操作/, query('.gw-progress-bar')).disabled, false, '拉取中可取消操作')
  await click(button(/取消操作/, query('.gw-progress-bar')))
  await act(async () => { releaseSync({ ok: false, code: 'cancelled', error: 'cancelled' }) })
  syncMode = 'success'
  await waitFor(() => !query('.gw-progress-bar'), '取消后隐藏进度条')

  // 6) 多选 42 个文件批量丢弃时，二次确认框截断为前 5 项 + 剩余统计，绝不爆窗
  const manyUnstaged = Array.from({ length: 42 }, (_, i) => ({ path: `client/Assets/YMX/Material/mat_${i + 1}.mat`, unstaged: 'M' }))
  status = { ...dirty, unstaged: manyUnstaged, untracked: [], totalEntries: 42 }
  await refresh()
  await waitFor(() => all('.gw-file-row').some(node => node.getAttribute('data-path') === 'client/Assets/YMX/Material/mat_42.mat'), '加载 42 个待暂存文件')
  const firstMany = fileRow(/mat_1\.mat/)
  await click(firstMany)
  firstMany.focus()
  await key(firstMany, 'a', { ctrlKey: true })
  await click(button(/丢弃选中/))
  const batchConfirm = ui.getState().confirm
  assert.ok(batchConfirm, '42 个文件丢弃应弹确认框')
  assert.match(batchConfirm.title, /42 个/)
  assert.match(batchConfirm.body, /mat_1\.mat/)
  assert.match(batchConfirm.body, /mat_5\.mat/)
  assert.ok(!batchConfirm.body.includes('mat_6.mat'), '多文件确认框不应列出第 6 个以后的全部文件名')
  assert.match(batchConfirm.body, /另外 37 个文件（共 42 个）/)
  await act(async () => { ui.confirmHost.respond(false) })
  status = dirty
  await refresh()

  // 7) Portal 悬浮提示（GitTooltip）：悬停顶栏拉取按钮展示标题与中文白话解释
  const pullAnchor = button(/^拉取$/, query('.gw-topbar')).closest('.gw-tip-wrap')
  assert.ok(pullAnchor, '拉取按钮应包裹 GitTooltip')
  await act(async () => { pullAnchor.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true })) })
  await waitFor(() => !!query('.gw-tooltip[role=tooltip]', document), '悬停后展示中文悬浮提示')
  assert.match(query('.gw-tooltip', document).textContent, /拉取最新代码/)
  assert.match(query('.gw-tooltip', document).textContent, /一步拉取远端更新/)
  await act(async () => { pullAnchor.dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true })) })
  await waitFor(() => !query('.gw-tooltip[role=tooltip]', document), '移出后隐藏悬浮提示')

  const originalStage = api.stage
  api.stage = async request => { remember('stage', request); return { ok: false, code: 'stale-ref', error: '暂存引用已变化' } }
  await click(button(/全部暂存/))
  await waitFor(() => /暂存引用已变化/.test(query('.gw-error-banner')?.textContent || ''), '写操作失败错误横幅')
  await click(button(/关闭|×|✕|✖/, query('.gw-error-banner[role=alert]')))
  api.stage = originalStage

  const originalReadDiff = api.diff
  api.diff = async request => { remember('diff', request); return { ok: false, code: 'git-failed', error: '读取差异失败' } }
  await click(thirdFile())
  await waitFor(() => /读取差异失败/.test(query('.gw-error-banner')?.textContent || ''), '只读操作失败错误横幅')
  await click(button(/关闭|×|✕|✖/, query('.gw-error-banner[role=alert]')))
  api.diff = originalReadDiff

  await open({ dir, mode: 'working-tree' })
  await click(firstFile())
  await context(firstFile())
  for (const label of [/暂存选中/, /仅贮藏选中文件/, /丢弃改动/, /打开文件.*默认程序/, /资源管理器.*定位/,
    /查看此文件提交历史/, /复制相对路径/, /复制绝对路径/, /复制文件名/, /复制文件差异补丁/,
    /加入 .gitignore/, /按扩展名忽略/, /按目录忽略/, /Agent.*审查选中文件/, /Agent.*按逻辑拆提交/]) menuItem(label)
  await click(menuItem(/打开文件.*默认程序/))
  assert.deepEqual(last('revealFile'), { dir, file: 'src/a.txt', open: true })
  await context(firstFile())
  await click(menuItem(/复制绝对路径/))
  assert.equal(await navigator.clipboard.readText(), `${dir}/src/a.txt`)
  await context(firstFile())
  await click(menuItem(/复制文件名/))
  assert.equal(await navigator.clipboard.readText(), 'a.txt')
  await context(firstFile())
  await navigator.clipboard.writeText('clipboard-before-diff')
  const diffBeforeCopy = count('diff')
  await click(menuItem(/复制文件差异补丁/))
  await waitFor(() => count('diff') > diffBeforeCopy && clipboard !== 'clipboard-before-diff', '复制文件 Diff')
  assert.equal(last('diff').dir, dir)
  assert.equal(last('diff').file, 'src/a.txt')
  assert.equal(last('diff').scope, 'unstaged')
  assert.equal(await navigator.clipboard.readText(), diff)

  const originalDiff = api.diff
  api.diff = async request => { remember('diff', request); return ok({ ...patch, file: request.file, scope: request.scope, binary: true, empty: true, diff: '' }) }
  await act(async () => { ui.toast.clear() })
  await navigator.clipboard.writeText('clipboard-before-empty-diff')
  await context(firstFile())
  await click(menuItem(/复制文件差异补丁/))
  await waitFor(() => ui.getState().toasts.some(toast => /二进制|无.*差异|空/.test(toast.text)), '空或二进制 Diff 的友好提示')
  assert.equal(await navigator.clipboard.readText(), 'clipboard-before-empty-diff')
  api.diff = originalDiff

  await context(firstFile())
  await click(menuItem(/按扩展名忽略/))
  assert.equal(last('ignoreFile').dir, dir)
  assert.ok(last('ignoreFile').patterns.includes('*.txt'), '扩展名忽略应传递通配规则')
  await context(firstFile())
  await click(menuItem(/按目录忽略/))
  assert.equal(last('ignoreFile').dir, dir)
  assert.ok(last('ignoreFile').patterns.some(pattern => /^\/?src\/$/.test(pattern)), '目录忽略应传递父目录规则')
  await context(untrackedFile())
  assert.ok(!all('.gw-ctx-menu .gw-ctx-item', document).some(node => /按目录忽略/.test(textOf(node))), '根目录文件不应提供目录忽略')
  await closeMenu()
  status = { ...dirty, unstaged: [...dirty.unstaged, { path: 'README', unstaged: 'M' }], totalEntries: 7 }
  await refresh()
  await waitFor(() => all('.gw-file-row').some(node => node.getAttribute('data-path') === 'README'), '无扩展名文件')
  await context(all('.gw-file-row').find(node => node.getAttribute('data-path') === 'README'))
  assert.ok(!all('.gw-ctx-menu .gw-ctx-item', document).some(node => /按扩展名忽略|按目录忽略/.test(textOf(node))), '无扩展名根文件不应提供扩展名或目录规则')
  await closeMenu()
  status = dirty
  await refresh()

  async function saveSelectedStash(expectActive) {
    await click(firstFile())
    await click(untrackedFile(), { ctrlKey: true })
    await context(untrackedFile())
    const before = count('stashOp')
    await click(menuItem(/仅贮藏选中文件/))
    const dialog = query('.gw-input-dialog')
    if (dialog) {
      const message = query('input[type=text]', dialog)
      if (message) await input(message, '仅贮藏测试文件')
      await submitDialog()
    }
    if (expectActive) {
      assert.equal(count('stashOp'), before, '活跃任务确认前不得贮藏')
      assert.match(`${ui.getState().confirm?.title} ${ui.getState().confirm?.body}`, /1\s*个?.*运行中|运行中.*1/)
      await confirm(false)
    } else if (ui.getState().confirm) {
      await confirm(false)
    }
    await waitFor(() => count('stashOp') > before && last('stashOp')?.op === 'save', '仅贮藏选中文件')
    assert.equal(last('stashOp').dir, dir)
    assert.deepEqual(last('stashOp').files, ['src/a.txt', 'new.txt'])
    assert.equal(last('stashOp').includeUntracked, true)
  }
  await saveSelectedStash(false)
  status = { ...dirty, activeTasks: [{ taskId: 'active', issueIdentifier: 'AD-99', title: '后台任务', status: 'running' }] }
  await refresh()
  await waitFor(() => !!query('.gw-soft-banner .gw-dot-live'), '活跃任务状态')
  await saveSelectedStash(true)
  status = dirty
  await refresh()

  status = { ...dirty, conflictKind: 'merge', conflictFiles: ['src/a.txt'],
    unstaged: dirty.unstaged.map(entry => entry.path === 'src/a.txt' ? { ...entry, conflicted: true } : entry) }
  await refresh()
  for (const [label, side, resolved] of [
    [/采用己方版本/, 'ours', false], [/采用对方版本/, 'theirs', false],
    [/采用己方并标记已解决/, 'ours', true], [/采用对方并标记已解决/, 'theirs', true]
  ]) {
    await context(firstFile())
    menuItem(/Agent.*智能解决冲突/)
    const before = count('adopt')
    await click(menuItem(label))
    if (ui.getState().confirm) await confirm(false)
    await waitFor(() => count('adopt') > before, `冲突选择 ${side}`)
    assert.equal(last('adopt').file, 'src/a.txt')
    assert.equal(last('adopt').side, side)
    assert.equal(!!last('adopt').markResolved, resolved)
  }
  status = dirty
  await refresh()

  await context(firstFile())
  await click(menuItem(/查看此文件提交历史/))
  await waitFor(() => selectedTab(tab(/提交历史/)) && last('log')?.path === 'src/a.txt', '按文件查看提交历史')
  assert.equal(last('log').dir, dir)
  const filterChip = query('.gw-log-filter .gw-filter-chip')
  assert.ok(filterChip, '文件历史应展示筛选胶囊')
  assert.match(filterChip.textContent, /src\/a\.txt/)
  const clearFilter = query('button', filterChip) || filterChip
  const logBeforeClear = count('log')
  await click(clearFilter)
  await waitFor(() => count('log') > logBeforeClear && !last('log')?.path && !query('.gw-filter-chip'), '清除文件历史筛选')
  await click(commitRow(/搜索/))
  await waitFor(() => last('commitDetail')?.commitSha === firstParent && !!query('.gw-commit-actions'), '文件恢复目标提交')
  await context(fileRow(/history\.txt/))
  for (const label of [/还原此文件到此提交版本/, /查看此文件提交历史/, /打开文件.*默认程序/, /资源管理器.*定位/,
    /复制相对路径/, /复制绝对路径/, /复制文件名/, /Agent.*解释此次提交/]) menuItem(label)
  await click(menuItem(/打开文件.*默认程序/))
  assert.deepEqual(last('revealFile'), { dir, file: 'history.txt', open: true })
  await context(fileRow(/history\.txt/))
  await click(menuItem(/复制绝对路径/))
  assert.equal(await navigator.clipboard.readText(), `${dir}/history.txt`)
  await context(fileRow(/history\.txt/))
  await click(menuItem(/复制文件名/))
  assert.equal(await navigator.clipboard.readText(), 'history.txt')
  await context(fileRow(/history\.txt/))
  await click(menuItem(/查看此文件提交历史/))
  await waitFor(() => last('log')?.path === 'history.txt' && !!query('.gw-filter-chip'), '提交文件的历史筛选')
  const commitFilter = query('.gw-filter-chip')
  const commitLogBeforeClear = count('log')
  await click(query('button', commitFilter) || commitFilter)
  await waitFor(() => count('log') > commitLogBeforeClear && !last('log')?.path, '清除提交文件历史筛选')
  await click(commitRow(/搜索/))
  await waitFor(() => last('commitDetail')?.commitSha === firstParent && all('.gw-file-row').some(node => node.getAttribute('data-path') === 'history.txt'), '重新选择待还原文件')
  await context(fileRow(/history\.txt/))
  const commitOpsBefore = count('commitOp')
  await click(menuItem(/还原此文件到此提交版本/))
  assert.equal(count('commitOp'), commitOpsBefore, '确认前不得还原文件')
  assert.ok(ui.getState().confirm?.danger, '还原历史文件需要危险确认')
  await confirm()
  await waitFor(() => count('commitOp') > commitOpsBefore, '还原历史文件')
  assert.deepEqual(last('commitOp'), { dir, op: 'checkout-file', commitSha: firstParent, file: 'history.txt', expectedHeadSha: head, expectedBranch: 'main' })

  const windowsRepo = 'C:\\Projects\\agentdeck-repo'
  await open({ dir: windowsRepo, mode: 'working-tree' })
  await waitFor(() => query('.gw-repo-select')?.dataset.repoDir === windowsRepo, 'Windows 仓库')
  assert.equal(query('.gw-repo-select .gw-repo-name').textContent, 'agentdeck-repo', 'Windows 仓库应显示工作区名而非完整路径')
  assert.equal(query('.gw-repo-select .gw-repo-path-hint').textContent, '…\\Projects', 'Windows 仓库应显示极简父路径提示')
  await context(firstFile())
  await click(menuItem(/复制绝对路径/))
  assert.equal(await navigator.clipboard.readText(), `${windowsRepo}\\src\\a.txt`)

  const selectedRepoKey = 'agentdeck:git-workbench:selected-repo'
  const addedReposKey = 'agentdeck:git-workbench:added-repos'
  const selectedRepoDir = () => query('.gw-repo-select')?.dataset.repoDir
  const repoPickerOption = targetDir => all('.gw-repo-popover [role=menuitemradio]', document).find(node => node.dataset.repoDir === targetDir)
  async function chooseRepo(targetDir) {
    if (!query('.gw-repo-popover', document)) await click(query('.gw-repo-select'))
    await waitFor(() => !!repoPickerOption(targetDir), `仓库下拉应包含 ${targetDir}`)
    await click(repoPickerOption(targetDir))
    assert.ok(!query('.gw-repo-popover', document), '选择仓库后应自动关闭浮层')
  }
  const storedRepo = () => {
    const value = window.localStorage.getItem(selectedRepoKey)
    try { return JSON.parse(value) } catch { return value }
  }
  const repoB = '/persistent-repo-b'
  await open({ dir, mode: 'working-tree' })
  const consumedTargetSequence = ui.getState().gitTargetSeq
  assert.equal(ui.getState().gitTarget?.dir, dir)
  pickedDir = repoB
  await click(button(/添加/))
  await waitFor(() => selectedRepoDir() === repoB && last('status') === repoB, '添加并选中仓库 B')
  await waitFor(() => storedRepo() === repoB, '持久化所选仓库')
  const storedAddedRepos = JSON.parse(window.localStorage.getItem(addedReposKey) || 'null')
  assert.ok(Array.isArray(storedAddedRepos) && storedAddedRepos.includes(repoB), '持久化添加的仓库列表')
  assert.equal(ui.getState().gitTargetSeq, consumedTargetSequence)
  assert.equal(ui.getState().gitTarget?.dir, dir, '旧定向目标仍指向仓库 A')
  await click(tab(/提交历史/))
  await remountWorkbench()
  await waitFor(() => selectedRepoDir() === repoB && selectedTab(tab(/提交历史/)), '普通重挂载恢复仓库 B 与图谱模式')
  assert.equal(storedRepo(), repoB)
  assert.equal(ui.getState().gitTargetSeq, consumedTargetSequence)
  assert.equal(ui.getState().gitTarget?.dir, dir, '旧目标不得抢回仓库 A')
  await click(query('.gw-repo-select'))
  await waitFor(() => !!repoPickerOption(dir) && !!repoPickerOption(repoB), '恢复仓库列表')
  await click(repoPickerOption(dir))
  await waitFor(() => selectedRepoDir() === dir && selectedTab(tab(/工作区变更/)), '仓库 A 的模式缓存')
  await chooseRepo(repoB)
  await waitFor(() => selectedRepoDir() === repoB && selectedTab(tab(/提交历史/)), '仓库 B 的独立模式缓存')
  await open({ dir, mode: 'working-tree' })
  await waitFor(() => selectedRepoDir() === dir && storedRepo() === dir, '新的定向跳转优先于常驻仓库')
  await chooseRepo(repoB)
  await waitFor(() => selectedRepoDir() === repoB && storedRepo() === repoB, '重新选择仓库 B')
  await click(tab(/工作区变更/))
  await remountWorkbench()
  await waitFor(() => selectedRepoDir() === repoB && selectedTab(tab(/工作区变更/)), '再次重挂载恢复仓库与模式')
  assert.equal(ui.getState().gitTarget?.dir, dir)

  // ===== 阶段 3 UI 交互回归：行级勾选、双提交/分支对比、Blame 视图跳转与多仓总览批量检查 =====
  status = dirty
  await open({ dir, mode: 'working-tree' })
  await waitFor(() => !!query('.gw-wt-files .gw-file-row') && all('.gw-line-select').length >= 3, '行级勾选控件就绪')
  // 1) 行级单击勾选与 Shift+Click 连续勾选（分栏与统一内联）
  const firstHunkLineBtns = all('.gw-line-select[data-hunk="0"]')
  assert.ok(firstHunkLineBtns.length >= 3, '首块应有至少 3 条可勾选变更行')
  await click(query('.gw-line-select[data-hunk="0"][data-hunk-line="0"]'))
  assert.ok(button(/暂存选中行 \(1\)/, all('.gw-hunk-acts')[0]), '单选 1 行后应显示暂存选中行 (1)')
  await click(query('.gw-line-select[data-hunk="0"][data-hunk-line="2"]'), { shiftKey: true })
  assert.ok(button(/暂存选中行 \(3\)/, all('.gw-hunk-acts')[0]), 'Shift+Click 连续勾选应选中 3 行')
  await click(button(/暂存选中行 \(3\)/, all('.gw-hunk-acts')[0]))
  await waitFor(() => count('applyLines') === 1 && !query('.gw-line-select.checked'), '行级暂存调用 applyLines 并在刷新后清空勾选')
  assert.deepEqual(last('applyLines'), {
    dir, file: 'src/a.txt', scope: 'unstaged', action: 'stage', hunkIndex: 0,
    lineIndices: [0, 1, 2], expectedHunkHeader: '@@ -3,3 +3,2 @@', expectedHunkHash: hunkHashes[0],
    expectedHeadSha: head, expectedBranch: 'main'
  })
  // 丢弃选中行需要二次确认
  await click(query('.gw-line-select[data-hunk="0"][data-hunk-line="0"]'))
  const beforeLineDiscard = count('applyLines')
  await click(button(/丢弃选中行 \(1\)/, all('.gw-hunk-acts')[0]))
  assert.equal(count('applyLines'), beforeLineDiscard, '确认前不得丢弃选中行')
  await confirm()
  await waitFor(() => count('applyLines') === beforeLineDiscard + 1, '确认后丢弃选中行')
  assert.equal(last('applyLines').action, 'discard')
  assert.deepEqual(last('applyLines').lineIndices, [0])
  // 统一内联下同样支持勾选与已暂存文件取消暂存选中行
  await click(fileRow(/indexed\.txt/))
  await waitFor(() => last('diff')?.file === 'indexed.txt' && last('diff')?.scope === 'staged', '切到已暂存文件')
  await click(button(/统一内联/))
  await waitFor(() => !!query('[data-layout=unified] .gw-line-select'), '统一内联行选框')
  await click(query('[data-layout=unified] .gw-line-select[data-hunk="0"]'))
  await click(button(/取消暂存选中行 \(1\)/, all('.gw-hunk-acts')[0]))
  await waitFor(() => last('applyLines')?.action === 'unstage' && last('applyLines')?.scope === 'staged', '行级取消暂存')
  await click(button(/左右分栏/))

  // 2) Blame 视图：从 Diff 顶栏进入、切换 -w 忽略空白、点击提交短哈希跳转提交历史
  await click(button(/^追溯$/, query('.gw-diffbar')))
  await waitFor(() => !!query('.gw-blame-pane') && host.textContent.includes('const alpha = 1'), '打开 Blame 视图')
  assert.equal(last('blame').dir, dir)
  assert.equal(last('blame').file, 'indexed.txt')
  assert.equal(last('blame').ignoreWhitespace, false)
  assert.match(query('.gw-blame-pane').textContent, /未提交/)
  const blameCountBeforeWs = count('blame')
  await click(query('.gw-blame-pane input[type=checkbox]'))
  await waitFor(() => count('blame') === blameCountBeforeWs + 1 && last('blame').ignoreWhitespace === true, '切换忽略空白重拉 Blame')
  await click(query('.gw-blame-sha'))
  await waitFor(() => selectedTab(tab(/提交历史/)) && last('commitDetail')?.commitSha === firstParent, '点击 Blame 提交哈希跳转并定位提交')

  // 3) 任意双提交 & 双分支对比：Ctrl+Click 选中两个提交 → 对比面板 → 切换三点/两点 → 互换 → 让 Agent 总结
  await click(commitRow(/合并提交/))
  await click(commitRow(/侧分支/), { ctrlKey: true })
  await waitFor(() => !!query('.gw-compare-pick-bar'), 'Ctrl+Click 选中两个提交应出现对比操作条')
  await click(button(/对比这两次提交/, query('.gw-compare-pick-bar')))
  await waitFor(() => !!query('.gw-compare-pane') && last('compareRefs')?.baseRef === head && last('compareRefs')?.targetRef === secondParent, '进入双提交对比面板')
  assert.equal(last('compareRefs').mode, 'three-dot')
  assert.match(query('.gw-compare-pane').textContent, /renamed\.txt/)
  await waitFor(() => last('diff')?.scope === 'range' && last('diff')?.file === 'src/a.txt', '自动预览对比首文件差异')
  await click(button(/两点/, query('.gw-compare-pane')))
  await waitFor(() => last('compareRefs')?.mode === 'two-dot' && last('diff')?.compareMode === 'two-dot', '切换两点直接对比')
  await click(button(/互换对比方向/, query('.gw-compare-pane')))
  await waitFor(() => last('compareRefs')?.baseRef === secondParent && last('compareRefs')?.targetRef === head, '互换基准与目标')
  const dispatchBeforeCompare = count('dispatch')
  await click(button(/让 Agent 总结本次对比改动/, query('.gw-compare-pane')))
  await waitFor(() => count('dispatch') === dispatchBeforeCompare + 1, '派发 Agent 总结对比改动')
  assert.equal(last('dispatch').action, 'summarize-compare')
  assert.equal(last('dispatch').sourceBranch, secondParent)
  assert.equal(last('dispatch').targetBranch, head)
  assert.equal(last('dispatch').compareMode, 'two-dot')
  await click(button(/关闭对比/, query('.gw-compare-pane')))
  assert.ok(!query('.gw-compare-pane'), '关闭对比面板')

  // 从侧栏分支右键触发「与当前分支对比」
  await context(treeItem(/feature\/search/))
  await click(menuItem(/与当前分支对比/))
  await waitFor(() => !!query('.gw-compare-pane') && last('compareRefs')?.targetRef === 'feature/search', '分支右键与当前分支对比')
  await click(button(/关闭对比/, query('.gw-compare-pane')))

  // 4) 多仓总览 & 一键全部检查更新（搜索筛选、态势快筛、单仓成功/失败展示、点击卡片切换、取消批量检查）
  await click(button(/多仓总览/, query('.gw-topbar')))
  await waitFor(() => !!query('.gw-multirepo-pane') && all('.gw-repo-card').length >= 2, '打开多仓库总览面板')
  const multiPane = () => query('.gw-multirepo-pane')
  const totalRepoCards = all('.gw-repo-card', multiPane()).length
  // 态势快筛胶囊：冲突空态 + 一键重置筛选
  const conflictFilter = button(/^冲突/, query('.gw-repos-filters', multiPane()))
  await click(conflictFilter)
  assert.equal(conflictFilter.getAttribute('aria-pressed'), 'true', '点击态势快筛胶囊应激活')
  assert.equal(all('.gw-repo-card', multiPane()).length, 0, '无冲突仓时按冲突筛选应为空态')
  await click(button(/重置筛选/, multiPane()))
  assert.equal(all('.gw-repo-card', multiPane()).length, totalRepoCards, '点击重置筛选应恢复全部仓库')
  const multiSearch = query('.gw-multirepo-search')
  await input(multiSearch, 'persistent-repo-b')
  assert.equal(all('.gw-repo-card').length, 1, '多仓总览应支持按名称筛选')
  await input(multiSearch, '')
  assert.ok(all('.gw-repo-card').length >= 2)
  await click(button(/一键全部检查更新/, query('.gw-multirepo-pane')))
  await waitFor(() => count('fetchAll') === 1 && /批量检查结果/.test(query('.gw-multirepo-pane').textContent), '批量检查完成并展示汇总')
  assert.match(query('.gw-multirepo-pane').textContent, /需登录认证/, '单仓失败应在卡片展示隔离错误')
  // 取消批量检查
  fetchAllMode = 'pending'
  await click(button(/一键全部检查更新/, query('.gw-multirepo-pane')))
  await waitFor(() => !!query('.gw-batch-bar'), '批量检查进行中展示进度条')
  await click(button(/取消批量检查/, query('.gw-batch-bar')))
  assert.equal(last('cancel'), last('fetchAll').opId)
  await act(async () => { releaseFetchAll(ok({ total: 2, succeeded: 0, failed: 0, cancelled: 2, results: [] })) })
  fetchAllMode = 'success'
  await waitFor(() => !query('.gw-batch-bar'), '取消批量检查后收起进度条')
  // 点击仓库卡片一键切换并关闭总览
  const targetCard = all('.gw-repo-card').find(card => card.getAttribute('data-repo-dir') === dir)
  assert.ok(targetCard, '应存在目标仓库卡片')
  await click(targetCard)
  await waitFor(() => !query('.gw-multirepo-pane') && selectedRepoDir() === dir, '点击多仓卡片立即切换仓库并关闭总览')

  // ===== v6 极简直觉与去噪改造回归 =====
  // 1) 一键提交全部改动（未单独暂存时，输入说明后不再置灰锁死，点击自动暂存全部并提交）
  status = { ...dirty, staged: [], totalEntries: 4 }
  refs.localBranches = [
    ...branches,
    { name: 'agentdeck/t_demo_c1', current: false, ahead: 1, behind: 0, isIntegration: true }
  ]
  await open({ dir, mode: 'working-tree' })
  await waitFor(() => !!query('.gw-guide-bar') && !!query('.gw-sub-tree'), '引导条与 Agent 自动分支折叠子组就绪')
  assert.equal(query('.gw-sub-tree').open, false, 'Agent 自动分支默认应折叠收纳')
  assert.match(query('.gw-guide-bar').textContent, /4 个文件改动未提交/)
  const stageBeforeAuto = count('stage')
  const commitBeforeAuto = count('commit')
  await input(query('.gw-wt-commit textarea'), '一键提交全部')
  const autoCommitBtn = button(/提交全部改动 \(4\)/, query('.gw-wt-commit'))
  assert.equal(autoCommitBtn.disabled, false, '未单独暂存时输入说明即可一键提交全部')
  await click(autoCommitBtn)
  await waitFor(() => count('stage') === stageBeforeAuto + 1 && count('commit') === commitBeforeAuto + 1, '一键提交应自动先暂存全部再提交')
  assert.deepEqual(last('stage').files, ['src/a.txt', 'src/b.txt', 'src/c.txt', 'new.txt'])
  assert.equal(last('commit').message, '一键提交全部')

  // 2) 顶栏分支胶囊一键快速切换 & 侧栏收起/展开
  const branchOpBeforeQuick = count('branchOp')
  await click(query('.gw-branch-pill'))
  await click(menuItem(/feature\/search/))
  await confirm()
  await waitFor(() => count('branchOp') === branchOpBeforeQuick + 1, '顶栏分支菜单应可直接切换分支')
  assert.equal(last('branchOp').op, 'checkout')
  assert.equal(last('branchOp').name, 'feature/search')
  await click(button(/收起仓库侧栏/, query('.gw-topbar')))
  assert.ok(!query('.gw-sidebar'), '点击收起按钮应隐藏左侧分支树')
  await click(button(/展开仓库侧栏/, query('.gw-topbar')))
  assert.ok(!!query('.gw-sidebar'), '再次点击应恢复左侧分支树')

  // 3) 切页保活 active 门控：切出后不响应后台变更/焦点重跑，切回时按需增量同步
  status = dirty
  refs.localBranches = branches
  await render(GitWorkbenchView, { ...props, active: false })
  const statusReadsWhileHidden = count('status')
  await act(async () => { emit('changed', { repoDir: dir, reason: 'external', ts: Date.now() }) })
  assert.equal(count('status'), statusReadsWhileHidden, '切出隐藏状态收到变更事件不得立即刷新')
  await render(GitWorkbenchView, { ...props, active: true })
  await waitFor(() => count('status') === statusReadsWhileHidden + 1, '切回激活态时若期间有变更应静默增量刷新一次')
  const statusReadsCleanReturn = count('status')
  await render(GitWorkbenchView, { ...props, active: false })
  await render(GitWorkbenchView, { ...props, active: true })
  assert.equal(count('status'), statusReadsCleanReturn, '隐藏期间无变更时切回不得重复加载仓库状态')

  {
    const original = { status: api.status, integrations: api.integrations, stage: api.stage, diff: api.diff }
    await open({ dir, mode: 'working-tree' })
    // 两个文件依次选中，先选中的文件最后返回。
    let finishDiff
    api.diff = request => new Promise(resolve => { finishDiff = () => resolve(original.diff(request)) })
    await click(middleFile())
    api.diff = original.diff
    await click(firstFile())
    await act(async () => finishDiff())
    assert.equal(query('.gw-changes-diff-file strong').title, 'src/a.txt')
    const before = ['status', 'refs', 'diff'].map(count)
    let finishStatus, finishReview
    api.stage = async request => {
      const result = await original.stage(request)
      status = { ...dirty, unstaged: dirty.unstaged.slice(1), staged: [...dirty.staged, { path: 'src/a.txt', staged: 'M' }] }
      emit('changed', { repoDir: dir, reason: 'stage', ts: Date.now() })
      return result
    }
    api.status = repo => new Promise(resolve => { finishStatus = () => resolve(original.status(repo)) })
    api.integrations = () => new Promise(resolve => { finishReview = resolve })
    await click(button(/暂存 src\/a\.txt/, firstFile()))
    assert.ok(button(/全部暂存/).disabled, '写后新状态返回前不能再次写入')
    assert.equal(finishReview, undefined, '写后先读取状态，慢审查不抢占复核')
    await act(async () => finishStatus())
    assert.equal(typeof finishReview, 'function')
    Object.assign(api, original)
    assert.ok(!button(/全部暂存/).disabled, '慢审查不应阻塞下一次写入')
    assert.equal(last('diff').scope, 'staged')
    assert.deepEqual(['status', 'refs', 'diff'].map((name, i) => count(name) - before[i]), [1, 0, 1], '本地写入与自身通知合并，仅重读一次状态与选中差异')
    status = dirty
    await click(button(/取消暂存 src\/a\.txt/, firstFile()))
    assert.equal(last('diff').scope, 'unstaged')
    await act(async () => finishReview(ok({ items: [], mainDirty: false, summaryOnly: true })))
    assert.match(tab(/任务交付/).textContent, /1/, '写前审查不得覆盖新结果')

    let finishOld
    api.status = () => new Promise(resolve => { finishOld = resolve })
    await refresh()
    api.status = original.status
    await open({ dir: '/other-slow-repo', mode: 'working-tree' })
    await act(async () => finishOld(ok({ ...clean, dir, repoDir: dir })))
    assert.equal(last('diff').dir, '/other-slow-repo')
    assert.ok(firstFile(), '切仓后不得显示原仓库迟到的干净状态')
    await open({ dir, mode: 'working-tree' })
  }

  // 4) 排雷回归：被 worktree 占用的分支禁用切换/删除 + 冲突「✓ 标记已解决」 + 仅未跟踪文件保存贮藏默认勾 -u
  refs.localBranches = [
    ...branches,
    { name: 'wt-locked', current: false, ahead: 0, behind: 0, isIntegration: false, checkedOutWorktree: '/wt/locked' }
  ]
  status = { ...clean, conflictKind: 'merge', conflictFiles: ['src/a.txt'], unstaged: [{ path: 'src/a.txt', unstaged: 'U', conflicted: true }] }
  await open({ dir, mode: 'working-tree' })
  await waitFor(() => !!query('.gw-conflict') && !!button(/^标记已解决/, query('.gw-conflict')), '冲突横幅展示标记已解决按钮')
  const stageBeforeMark = count('stage')
  await click(button(/^标记已解决/, query('.gw-conflict')))
  assert.equal(count('stage'), stageBeforeMark + 1)
  assert.deepEqual(last('stage').files, ['src/a.txt'])
  await context(treeItem(/wt-locked/))
  assert.equal(menuItem(/切换到 wt-locked/).disabled, true, '被工作树占用的分支应禁用切换')
  assert.equal(menuItem(/删除分支 wt-locked/).disabled, true, '被工作树占用的分支应禁用删除')
  await closeMenu()
  status = { ...clean, untracked: [{ path: 'only-new.txt', untracked: true }], totalEntries: 1 }
  await open({ dir, mode: 'working-tree' })
  await click(button(/^贮藏\d*$/, query('.gw-topbar')))
  await click(menuItem(/保存贮藏/))
  await waitFor(() => !!query('.gw-input-dialog input[type=checkbox]'), '打开保存贮藏弹窗')
  assert.equal(query('.gw-input-dialog input[type=checkbox]').checked, true, '仅含未跟踪新文件时保存贮藏应默认勾选 -u')
  await click(button(/取消/, query('.gw-input-dialog')))
  refs.localBranches = branches
  status = dirty

  // ===== v7 任务交付审查：六种 verdict、脏工作区合入、冲突覆盖、派 Agent、双模式 diff、批量清理部分失败与旧版降级 =====
  {
    const originalReviews = api.integrations
    const originalApply = api.applyDelivery
    const originalRepos = api.repos

    const partialItem = {
      kind: 'integration',
      taskId: 'del-partial',
      issueIdentifier: 'AD-201',
      taskTitle: '配额小窗连续列表',
      taskStatus: 'done',
      branch: 'agentdeck/t_partial_c1',
      sourceSha: firstParent,
      targetBranch: 'main',
      targetSha: head,
      aheadCount: 2,
      worktreePath: '/wt/t_partial_c1',
      needsMerge: true,
      archived: false,
      changedFiles: [
        { status: 'M', path: 'src/a.ts' },
        { status: 'A', path: 'src/b.ts' },
        { status: 'M', path: 'src/c.ts' },
        { status: 'M', path: 'src/d.ts' }
      ],
      delivery: {
        verdict: 'partial',
        baseSha: base,
        snapshotSha: secondParent,
        includesUncommitted: true,
        files: [
          { path: 'src/a.ts', status: 'M', state: 'partial', matchedLines: 1, totalLines: 21, merge: 'conflict', workspaceDirty: true },
          { path: 'src/b.ts', status: 'A', state: 'missing', merge: 'clean' },
          { path: 'src/c.ts', status: 'M', state: 'identical', merge: 'clean' },
          { path: 'src/d.ts', status: 'M', state: 'superseded', merge: 'clean' }
        ]
      }
    }

    const pendingItem = {
      kind: 'worktree',
      taskId: 'del-pending',
      issueIdentifier: 'AD-202',
      taskTitle: '工作区待提交交付',
      taskStatus: 'done',
      branch: 'agentdeck/t_pending_c1',
      sourceSha: head,
      targetBranch: 'main',
      targetSha: head,
      aheadCount: 0,
      worktreePath: '/wt/t_pending_c1',
      needsMerge: true,
      archived: false,
      changedFiles: [{ status: 'M', path: 'src/pending.ts' }],
      delivery: {
        verdict: 'pending',
        baseSha: base,
        snapshotSha: firstParent,
        includesUncommitted: true,
        files: [
          { path: 'src/pending.ts', status: 'M', state: 'missing', merge: 'applied', workspaceDirty: true }
        ]
      }
    }

    const unknownItem = {
      kind: 'integration',
      taskId: 'del-unknown',
      issueIdentifier: 'AD-203',
      taskTitle: '缺少基线的交付',
      taskStatus: 'done',
      branch: 'agentdeck/t_unknown_c1',
      sourceSha: firstParent,
      targetBranch: 'main',
      targetSha: head,
      aheadCount: 1,
      needsMerge: false,
      archived: false,
      changedFiles: [{ status: 'M', path: 'src/unk.ts' }],
      delivery: {
        verdict: 'unknown',
        baseSha: '',
        snapshotSha: firstParent,
        includesUncommitted: false,
        files: [{ path: 'src/unk.ts', status: 'M', state: 'missing', merge: 'unknown' }],
        reason: '无法确定任务起点提交'
      }
    }

    const likelyItem = {
      kind: 'integration',
      taskId: 'del-likely',
      issueIdentifier: 'AD-204',
      taskTitle: 'Git 首屏加载优化',
      taskStatus: 'done',
      branch: 'agentdeck/t_likely_c1',
      sourceSha: firstParent,
      targetBranch: 'main',
      targetSha: head,
      aheadCount: 1,
      needsMerge: false,
      archived: false,
      changedFiles: [{ status: 'M', path: 'src/fast.ts' }],
      delivery: {
        verdict: 'likely-landed',
        baseSha: base,
        snapshotSha: firstParent,
        includesUncommitted: false,
        files: [
          { path: 'src/fast.ts', status: 'M', state: 'contained', matchedLines: 12, totalLines: 12, merge: 'clean' }
        ]
      }
    }

    const landedItem = {
      kind: 'integration',
      taskId: 'del-landed',
      issueIdentifier: 'AD-205',
      taskTitle: '更新提示卡片',
      taskStatus: 'done',
      branch: 'agentdeck/t_landed_c1',
      sourceSha: firstParent,
      targetBranch: 'main',
      targetSha: head,
      aheadCount: 1,
      worktreePath: '/wt/t_landed_c1',
      needsMerge: false,
      archived: true,
      archiveReason: 'equivalent',
      changedFiles: [{ status: 'M', path: 'src/landed.ts' }],
      delivery: {
        verdict: 'landed',
        baseSha: base,
        snapshotSha: firstParent,
        includesUncommitted: false,
        files: [
          { path: 'src/landed.ts', status: 'M', state: 'identical', merge: 'clean' }
        ]
      }
    }

    const emptyItem = {
      kind: 'worktree',
      taskId: 'del-empty',
      issueIdentifier: 'AD-206',
      taskTitle: '扩展中心扫描',
      taskStatus: 'done',
      branch: 'agentdeck/t_empty_c1',
      sourceSha: head,
      targetBranch: 'main',
      targetSha: head,
      aheadCount: 0,
      worktreePath: '/wt/t_empty_c1',
      needsMerge: false,
      archived: true,
      archiveReason: 'equivalent',
      changedFiles: [],
      delivery: {
        verdict: 'empty',
        baseSha: head,
        snapshotSha: head,
        includesUncommitted: false,
        files: []
      }
    }

    const dismissedItem = {
      kind: 'integration',
      taskId: 'del-dismissed',
      issueIdentifier: 'AD-207',
      taskTitle: '已标记不需要草稿',
      taskStatus: 'done',
      branch: 'agentdeck/t_dis_c1',
      sourceSha: firstParent,
      targetBranch: 'main',
      targetSha: head,
      aheadCount: 1,
      needsMerge: false,
      mode: 'dismissed',
      archived: true,
      archiveReason: 'dismissed',
      changedFiles: [{ status: 'M', path: 'src/dis.ts' }],
      delivery: {
        verdict: 'pending',
        baseSha: base,
        snapshotSha: secondParent,
        includesUncommitted: false,
        files: [{ path: 'src/dis.ts', status: 'M', state: 'missing', merge: 'clean' }]
      }
    }

    const runningItem = {
      kind: 'worktree',
      taskId: 'del-running',
      issueIdentifier: 'AD-208',
      taskTitle: '正在执行的任务',
      taskStatus: 'running',
      branch: 'agentdeck/t_running_c1',
      sourceSha: head,
      targetBranch: 'main',
      targetSha: head,
      aheadCount: 0,
      worktreePath: '/wt/t_running_c1',
      needsMerge: false,
      archived: false,
      changedFiles: [{ status: 'M', path: 'src/run.ts' }],
      delivery: {
        verdict: 'unknown',
        baseSha: base,
        snapshotSha: firstParent,
        includesUncommitted: true,
        files: [{ path: 'src/run.ts', status: 'M', state: 'missing', merge: 'clean' }]
      }
    }

    // 没有活动交付也能进入历史。默认不授权，取消、保留项与损坏归档不能进入写请求。
    status = clean
    api.integrations = async () => ok({ repoDir: dir, currentBranch: 'main', currentHeadSha: head, mainDirty: false, items: [] })
    const ready = 'a'.repeat(64), second = 'b'.repeat(64), saved = 'c'.repeat(64)
    const writes = [], restored = []
    api.previewDeliveryHistory = async repo => ok({ repoDir: repo, branch: 'main', headSha: head, items: [
      { version: ready, branch: 'agentdeck/first', action: 'release', evidence: 'landed', detail: '已完整提交' },
      { version: second, branch: 'agentdeck/second', action: 'release', evidence: 'empty', detail: '无增量' },
      { version: 'd'.repeat(64), branch: 'agentdeck/busy', action: 'retain', evidence: 'unknown', reason: 'busy', detail: '正在运行' }
    ], recoveries: [
      { taskId: 'old', title: '历史来源', branch: 'agentdeck/old', status: 'removed', updatedAt: 10, dirty: true, version: saved },
      { taskId: 'bad', title: '损坏归档', branch: 'agentdeck/bad', status: 'failed', updatedAt: 20, reason: 'archive', detail: '凭据已损坏' }
    ] })
    api.organizeDeliveryHistory = async request => {
      writes.push(request)
      return ok({ results: [
        { version: ready, status: 'pooled', detail: '已归池' },
        { version: second, status: 'failed', reason: 'cleanup', detail: '会话未释放' }
      ] })
    }
    api.restoreDeliveryArchive = async request => { restored.push(request); return ok({ path: '/temporary/restored-1' }) }
    await open({ dir, mode: 'log' })
    await click(tab(/任务交付/))
    await waitFor(() => !!query('.gw-review-empty button'), '空列表仍有历史入口')
    await click(button(/历史整理与恢复/))
    const dialog = () => query('.gw-delivery-history')
    await waitFor(() => dialog()?.textContent.includes('正在使用 1'), '历史整理预览')
    assert.equal(all('input[type=checkbox]', dialog()).length, 2)
    assert.equal(button(/整理所选 0/, dialog()).disabled, true)
    await click(button(/全选可整理项/, dialog()))
    await click(button(/整理所选 2/, dialog()))
    assert.equal(writes.length, 0)
    assert.match(ui.getState().confirm.body, /保留来源分支/)
    await act(async () => { ui.confirmHost.respond(false) })
    assert.equal(writes.length, 0)
    await click(button(/整理所选 2/, dialog()))
    await confirm()
    await waitFor(() => dialog()?.textContent.includes('成功 1 · 跳过 0 · 失败 1'), '失败分类与整理数量')
    assert.deepEqual(writes, [{ dir, expectedHeadSha: head, expectedBranch: 'main', versions: [ready, second], confirmed: true }])
    assert.match(dialog().textContent, /会话未释放/)
    await click(button(/归档与记录/, dialog()))
    assert.match(dialog().textContent, /凭据已损坏/)
    assert.equal(all('button', dialog()).filter(b => b.textContent.includes('恢复到新目录')).length, 1)
    await click(button(/恢复到新目录/, dialog()))
    assert.equal(restored.length, 0)
    await confirm()
    await waitFor(() => dialog()?.textContent.includes('/temporary/restored-1'), '显示恢复目录')
    assert.deepEqual(restored, [{ dir, taskId: 'old', version: saved, confirmed: true }])
    await click(button(/关闭/, dialog()))
    delete api.previewDeliveryHistory
    delete api.organizeDeliveryHistory
    delete api.restoreDeliveryArchive
    console.log('PASS Git 工作台 → 任务交付 → 空列表历史整理与恢复 → 取消/确认/部分失败/独立恢复')

    // 1) 全已合入静音场景 + 即使旧字段混入 conflict 也不报错不标红
    const syncedClean = { ...clean, ahead: 0, behind: 0, upstream: 'origin/main' }
    status = syncedClean
    api.integrations = async () => ok({
      repoDir: dir,
      currentBranch: 'main',
      currentHeadSha: head,
      mainDirty: false,
      items: [landedItem, emptyItem, dismissedItem]
    })
    await open({ dir, mode: 'log' })
    await waitFor(() => !!query('.gw-delivery-done-section'), '全已合入交付分组就绪')
    assert.ok(!query('.gw-review-link'), '无 needsMerge 时顶部不应显示待合入按钮')
    assert.ok(query('.gw-guide-bar.is-ok'), '无待合入且工作区干净时引导条应为绿色干净态')
    assert.equal(query('.badge', tab(/任务交付/)).textContent.trim(), '0', 'Tab 徽标只数 needsMerge')
    assert.doesNotMatch(host.textContent, /集成分支|历史待确认|等价同步/)

    await click(tab(/任务交付/))
    await waitFor(() => /所有任务改动都已处理/.test(query('.gw-delivery-overview h2')?.textContent || ''), '无待合入时总览说明已全部处理')
    // 已合入与已弃用项均可点击查看 diff 与切换对比模式
    await click(treeItem(/更新提示卡片/))
    await waitFor(() => !!query('.gw-delivery-pane') && last('diff')?.file === 'src/landed.ts', '已合入交付也能看 diff')
    assert.equal(last('diff').baseRef, base)
    assert.equal(last('diff').targetRef, firstParent)
    await click(button(/与 main 现状对比/, query('.gw-delivery-pane')))
    await waitFor(() => last('diff')?.baseRef === head && last('diff')?.targetRef === firstParent && last('diff')?.compareMode === 'two-dot', '已合入交付可切换现状对比')
    await click(treeItem(/已标记不需要草稿/))
    await waitFor(() => last('diff')?.file === 'src/dis.ts', '已弃用交付也能看 diff')
    assert.equal(last('diff').baseRef, base)
    assert.equal(last('diff').targetRef, secondParent)

    // 2) 混合全部六种 verdict + 运行中任务：侧栏分组、计数口径（只数 needsMerge）与悬停提示
    status = syncedClean
    api.integrations = async () => ok({
      repoDir: dir,
      currentBranch: 'main',
      currentHeadSha: head,
      mainDirty: false,
      items: [partialItem, pendingItem, unknownItem, likelyItem, landedItem, emptyItem, dismissedItem, runningItem]
    })
    await open({ dir, mode: 'log' })
    await waitFor(() => !!query('.gw-review-link'), '混合场景顶栏待合入按钮就绪')
    assert.equal(query('.gw-review-link').textContent.trim(), '待合入2', '只数 needsMerge（partial + pending = 2）')
    assert.equal(query('.badge', tab(/任务交付/)).textContent.trim(), '2')
    assert.match(query('.gw-guide-bar').textContent, /2 份任务交付待合入/)
    // 多仓总览计数同步为 2
    await click(button(/多仓总览/, query('.gw-topbar')))
    await waitFor(() => !!query('.gw-multirepo-pane'), '打开多仓总览核对计数')
    const currentRepoCard = all('.gw-repo-card', query('.gw-multirepo-pane')).find(card => card.getAttribute('data-repo-dir') === dir)
    assert.match(query('.gw-repo-review-btn', currentRepoCard).textContent, /2 待合入/)
    await click(button(/返回当前仓库/, query('.gw-multirepo-pane')))

    const appliedItem = {
      ...pendingItem, taskTitle: '已核对的手工交付', taskId: 'del-applied', branch: 'agentdeck/applied',
      worktreePath: '/wt/verified', needsMerge: false, delivery: { ...pendingItem.delivery, workspaceApplied: true }
    }
    const manualItem = {
      ...appliedItem, taskTitle: '保留替代来源', taskId: 'del-manual', branch: 'agentdeck/manual', worktreePath: '/wt/manual',
      delivery: { ...appliedItem.delivery, decision: { kind: 'superseded', reason: '保留兼容实现' } }
    }
    // 切换主工作区为脏状态 + mainDirty=true
    status = dirty
    api.integrations = async () => ok({
      repoDir: dir,
      currentBranch: 'main',
      currentHeadSha: head,
      mainDirty: true,
      items: [partialItem, pendingItem, unknownItem, likelyItem, landedItem, emptyItem, dismissedItem, runningItem, appliedItem, manualItem]
    })
    await refresh()
    await waitFor(() => !!query('.gw-sidebar .gw-delivery-group'), '脏工作区状态同步就绪')

    const agentSection = findText('.gw-sidebar .gw-tree-section', /AgentDeck 联动/, host)
    const needGroup = query('[aria-label="需要处理"]', agentSection)
    const checkGroup = query('[aria-label="待你确认"]', agentSection)
    const runningGroup = query('[aria-label="运行中"]', agentSection)
    const doneGroup = query('[aria-label="已合入，可清理"]', agentSection)
    assert.equal(query('.gw-delivery-group-cnt', needGroup).textContent.trim(), '3', '需要处理包含 partial/pending/unknown')
    assert.equal(query('.gw-delivery-group-cnt', checkGroup).textContent.trim(), '1', '待你确认包含 likely-landed')
    assert.equal(query('.gw-delivery-group-cnt', runningGroup).textContent.trim(), '1', '运行中任务单独分组')
    assert.equal(query('.gw-delivery-group-cnt', doneGroup).textContent.trim(), '3', '已合入可清理包含 landed/empty/dismissed')
    assert.match(query('[aria-label="已应用，未提交"]', agentSection).textContent, /已核对的手工交付/)
    const partialRow = treeItem(/配额小窗连续列表/)
    assert.ok(!partialRow.textContent.includes('agentdeck/t_partial_c1'), '侧栏行文本不直接塞长分支名')
    assert.match(partialRow.getAttribute('title') || '', /agentdeck\/t_partial_c1/, '分支名放到悬停提示')

    // 3) 进入 partial（主工作区脏 + 预演有冲突）：默认勾选、不可禁用、确认提示、派 Agent 与双模式 diff
    await click(query('.gw-review-link'))
    await waitFor(() => !!query('.gw-delivery-overview'), '待合入进入交付总览')
    assert.equal(query('.gw-delivery-overview h2').textContent, '3 份改动还没合入 main')
    const overviewGroup = name => query(`.gw-overview-group.is-${name}`)
    assert.deepEqual(['need', 'check', 'running', 'done'].map(name => all('.gw-overview-row', overviewGroup(name)).length), [3, 1, 1, 3], '总览四组与侧栏一致')
    assert.equal(all('.gw-overview-row', overviewGroup('applied')).length, 1)
    assert.ok(!all('button', overviewGroup('applied')).some(btn => /清理|确认已合入|查看并合入/.test(btn.textContent)))
    assert.match(button(/清理 2 份/, overviewGroup('done')).textContent, /2/, '批量清理只含已证明合入或无改动的交付')
    assert.ok(button(/确认已合入/, overviewGroup('check')), '看起来已合入的交付可直接确认')
    await click(button(/查看并合入/, all('.gw-overview-row', overviewGroup('need')).find(node => /配额小窗连续列表/.test(node.textContent))))
    await waitFor(() => !!query('.gw-delivery-pane') && /7 个|4 个文件/.test(query('.gw-delivery-verdict').textContent), '进入 partial 交付详情')
    assert.match(query('.gw-delivery-why').textContent, /主工作区有未提交改动，合入时会保留/)
    const fileChecks = all('.gw-delivery-file input[type=checkbox]', query('.gw-delivery-pane'))
    assert.deepEqual(fileChecks.map(cb => cb.checked), [true, true, false, false], '默认只勾选 partial 与 missing')
    const mergeBtn = button(/合入选中的 2 个文件/, query('.gw-delivery-pane'))
    assert.equal(mergeBtn.disabled, false, '主工作区脏且预演有冲突时，合入按钮绝不能禁用')
    assert.match(query('.gw-delivery-hint', query('.gw-delivery-pane')).textContent, /1 个文件会留下冲突标记.*原内容会先备份/)

    await click(button(/全部交付/, query('.gw-delivery-pane')))
    await waitFor(() => !!query('.gw-delivery-overview'), '详情可返回总览')
    await click(treeItem(/配额小窗连续列表/))
    await waitFor(() => !!query('.gw-delivery-pane'), '从侧栏回到详情')
    // 验证两种 diff 对比请求参数
    assert.equal(last('diff').baseRef, base)
    assert.equal(last('diff').targetRef, secondParent)
    await click(button(/与 main 现状对比/, query('.gw-delivery-pane')))
    await waitFor(() => last('diff')?.baseRef === head && last('diff')?.targetRef === secondParent && last('diff')?.compareMode === 'two-dot', '切换为与目标分支现状对比 two-dot')
    await click(button(/任务改了什么/, query('.gw-delivery-pane')))
    await waitFor(() => last('diff')?.baseRef === base && last('diff')?.targetRef === secondParent, '切回任务改了什么')

    // 验证派 Agent 合入参数（integrate-delivery）
    await input(query('select[aria-label="执行 Agent"]', query('.gw-delivery-pane')), 'dev')
    const dispatchBeforeDelivery = count('dispatch')
    await click(button(/派 Agent 合入/, query('.gw-delivery-pane')))
    await waitFor(() => count('dispatch') === dispatchBeforeDelivery + 1, '派发 integrate-delivery 任务')
    assert.deepEqual(last('dispatch'), {
      dir,
      action: 'integrate-delivery',
      agentId: 'dev',
      deliveryBaseSha: base,
      deliverySnapshotSha: secondParent,
      files: ['src/a.ts', 'src/b.ts'],
      relatedTaskId: 'del-partial',
      sourceBranch: 'agentdeck/t_partial_c1',
      targetBranch: 'main'
    })

    // 点击合入选中的 2 个文件 -> 确认弹窗说明保留改动、冲突标记、备份 -> 返回冲突时跳到工作区选中首个冲突文件
    const applyBeforeMerge = count('applyDelivery')
    applyDeliveryImpl = async request => {
      remember('applyDelivery', request)
      status = { ...dirty, unstaged: [{ path: 'src/a.ts', unstaged: 'M' }, ...dirty.unstaged] }
      return ok({
        applied: ['src/a.ts', 'src/b.ts'],
        conflictFiles: ['src/a.ts'],
        skipped: [],
        backupPath: '/backup/p1.patch',
        message: '已写入，1 个文件有冲突'
      })
    }
    await click(button(/合入选中的 2 个文件/, query('.gw-delivery-pane')))
    const mergeConfirm = ui.getState().confirm
    assert.ok(mergeConfirm, '点击合入需先确认')
    assert.match(mergeConfirm.body, /保留现有改动/)
    assert.match(mergeConfirm.body, /1 个文件预计会留下冲突标记/)
    assert.match(mergeConfirm.body, /原内容会先备份/)
    await confirm(false)
    await waitFor(() => count('applyDelivery') === applyBeforeMerge + 1 && selectedTab(tab(/工作区变更/)), '有冲突时跳到工作区变更')
    assert.deepEqual(last('applyDelivery'), {
      dir,
      taskId: 'del-partial',
      branch: 'agentdeck/t_partial_c1',
      worktreePath: '/wt/t_partial_c1',
      files: ['src/a.ts', 'src/b.ts'],
      mode: 'merge',
      expectedBaseSha: base,
      expectedSnapshotSha: secondParent,
      expectedHeadSha: head,
      expectedBranch: 'main'
    })
    assert.equal(query('.gw-file-row[aria-current="true"]')?.getAttribute('data-path'), 'src/a.ts', '应自动选中并预览首个冲突文件')
    assert.equal(last('diff')?.file, 'src/a.ts', '应自动加载首个冲突文件 Diff')
    assert.equal(last('diff')?.scope, 'unstaged')

    // 4) 无冲突合入成功提示 + 单个冲突文件「用任务版本覆盖」(mode=theirs)
    await click(tab(/任务交付/))
    await click(treeItem(/配额小窗连续列表/))
    await waitFor(() => !!query('.gw-delivery-pane'), '回到 partial 交付')
    applyDeliveryImpl = undefined
    await click(button(/用任务版本覆盖/, query('.gw-delivery-pane')))
    const theirsConfirm = ui.getState().confirm
    assert.ok(theirsConfirm && theirsConfirm.danger, '单文件覆盖需危险二次确认')
    await confirm(true)
    await waitFor(() => last('applyDelivery')?.mode === 'theirs', '执行单文件 mode=theirs 覆盖')
    assert.deepEqual(last('applyDelivery').files, ['src/a.ts'])
    assert.ok(query('.gw-delivery-alert.is-ok', query('.gw-delivery-pane')), '无冲突合入应提示检查后提交')

    // 5) 其余 verdict 覆盖：pending(applied)、unknown、likely-landed（派 Agent 核对 + 确认已合入并清理）
    await click(treeItem(/已核对的手工交付/))
    await waitFor(() => /已应用到工作区，尚未提交/.test(query('.gw-delivery-verdict').textContent), '手工落地交付单独展示')
    assert.ok(!query('.gw-delivery-actions button', query('.gw-delivery-pane')), '未提交交付不可重复合入或清理')
    assert.match(query('[aria-label="已人工处理"]', agentSection).textContent, /保留替代来源/)
    await click(treeItem(/保留替代来源/))
    await waitFor(() => /已由其他实现替代/.test(query('.gw-delivery-verdict').textContent), '替代决定有独立说明')
    assert.match(query('.gw-delivery-pane').textContent, /保留兼容实现/)
    assert.ok(!query('.gw-delivery-actions button', query('.gw-delivery-pane')), '人工决定不授权合入或清理')
    await click(treeItem(/工作区待提交交付/))
    await waitFor(() => /已在工作区，待提交/.test(query('.gw-delivery-pane').textContent), 'pending + merge=applied 显示已在工作区，待提交')
    assert.equal(last('diff').baseRef, base)
    assert.equal(last('diff').targetRef, firstParent)

    await click(treeItem(/缺少基线的交付/))
    await waitFor(() => /暂时无法判断/.test(query('.gw-delivery-verdict').textContent), 'unknown verdict 展示')
    assert.equal(button(/合入选中的/, query('.gw-delivery-pane')).disabled, true, '缺少基线时合入禁用')
    assert.match(query('.gw-delivery-hint', query('.gw-delivery-pane')).textContent, /缺少交付起点或快照提交/)

    await click(treeItem(/Git 首屏加载优化/))
    await waitFor(() => /看起来已经合入 main/.test(query('.gw-delivery-verdict').textContent), 'likely-landed verdict 展示')
    assert.match(query('.gw-delivery-why').textContent, /新增的 12 行都能在 main 当前内容里找到/)
    const dispatchBeforeCheck = count('dispatch')
    await click(button(/派 Agent 核对/, query('.gw-delivery-pane')))
    await waitFor(() => count('dispatch') === dispatchBeforeCheck + 1, 'likely-landed 派 Agent 核对参数正确')
    assert.equal(last('dispatch').action, 'integrate-delivery')
    assert.deepEqual(last('dispatch').files, ['src/fast.ts'])
    await click(button(/确认已合入并清理/, query('.gw-delivery-pane')))
    await waitFor(() => !!query('.gw-modal[role=dialog]', document), '确认已合入并清理打开确认弹窗')
    const dismissModal = query('.gw-modal[role=dialog]', document)
    assert.doesNotMatch(dismissModal.textContent, /不可撤销/, '清理弹窗文案不应出现不可撤销')
    assert.match(dismissModal.textContent, /可恢复的快照/, '应说明保留可恢复快照')
    const dismissBeforeLikely = count('dismissIntegration')
    await click(button(/^确认已合入并清理$/, dismissModal))
    await waitFor(() => count('dismissIntegration') === dismissBeforeLikely + 1, '确认已合入并清理调用 dismissIntegration')
    assert.equal(last('dismissIntegration').cleanup, true)

    // 6) 真实禁用原因展示：readonly-managed / locked-by-task / 主仓 conflictKind / running 任务
    await click(treeItem(/正在执行的任务/))
    await waitFor(() => /任务运行中/.test(query('.gw-delivery-verdict').textContent), 'running 任务显示原因')
    assert.match(query('.gw-delivery-hint', query('.gw-delivery-pane')).textContent, /任务尚未结束/)

    await click(treeItem(/配额小窗连续列表/))
    status = { ...dirty, conflictKind: 'merge', conflictFiles: ['src/conflict.ts'] }
    await refresh()
    await waitFor(() => button(/合入选中的/, query('.gw-delivery-pane')).disabled === true, '主仓正在合并时禁用合入')
    assert.match(query('.gw-delivery-hint', query('.gw-delivery-pane')).textContent, /主仓库当前正在合并/)

    status = { ...dirty, ownership: 'readonly-managed', readOnlyReason: '只读目录' }
    await refresh()
    await waitFor(() => /当前目录为只读状态/.test(query('.gw-delivery-hint', query('.gw-delivery-pane')).textContent), '只读目录必须显示禁用原因')
    status = dirty
    await refresh()
    await waitFor(() => !button(/^全部清理/, query('[aria-label="已合入，可清理"]', host)).disabled, '恢复主仓可清理状态')

    // 7) 全部清理：一次确认，同一个 actions.run 顺序处理，部分失败不中断其余并汇总成功/失败数
    await act(async () => { ui.toast.clear() })
    const dismissCalls = []
    dismissIntegrationImpl = async request => {
      dismissCalls.push(request)
      remember('dismissIntegration', request)
      if (request.taskId === 'del-empty') return { ok: false, code: 'git-failed', error: '工作树被占用' }
      return ok({
        taskId: request.taskId,
        branch: request.branch,
        updatedTaskIds: [request.taskId],
        removedWorktree: Boolean(request.cleanup && request.worktreePath),
        deletedBranch: Boolean(request.cleanup && request.branch),
        message: '已清理'
      })
    }
    await click(button(/^全部清理/, query('[aria-label="已合入，可清理"]', host)))
    const batchConfirm = ui.getState().confirm
    assert.ok(batchConfirm, '全部清理应弹出一次确认')
    assert.doesNotMatch(batchConfirm.body, /不可撤销/)
    assert.match(batchConfirm.body, /可恢复的快照/)
    await confirm(false)
    await waitFor(() => dismissCalls.length === 2, '全部清理应在一次 run 内顺序处理全部项，个别失败不中断其余')
    assert.deepEqual(dismissCalls.map(c => c.taskId), ['del-landed', 'del-empty'])
    assert.equal(dismissCalls[0].cleanup, true, 'agentdeck/t_* 托管分支应随全部清理一起清理')
    assert.ok(ui.getState().toasts.some(t => /成功 1 项.*失败 1 项/.test(t.text)), '应汇总全部清理的成功与失败数')

    // 8) 旧版降级：api.applyDelivery 缺失时不报错且显示文件列表与清理操作
    delete api.applyDelivery
    await open({ dir, mode: 'integrations', focusTaskId: 'del-partial' })
    await waitFor(() => !!query('.gw-delivery-pane'), '缺少 applyDelivery 时仍可渲染')
    assert.ok(query('.gw-delivery-file', query('.gw-delivery-pane')), '仍展示文件列表')
    assert.equal(all('button', query('.gw-delivery-pane')).some(b => /合入选中的/.test(textOf(b))), false, '缺少 applyDelivery 时不渲染合入按钮')
    assert.ok(button(/不需要了/, query('.gw-delivery-pane')), '仍提供弃用/清理操作')

    api.applyDelivery = originalApply
    applyDeliveryImpl = undefined
    dismissIntegrationImpl = undefined
    api.integrations = originalReviews
    api.repos = originalRepos
    status = dirty
  }

  // ===== 阶段 A（G3）：本地写盘期进度条取消保护 + interruptedWrite 专项错误横幅 =====
  {
    const originalSync = api.sync
    let releasePull
    api.sync = (input) => {
      calls.push(['sync', input])
      return new Promise((resolve) => { releasePull = resolve })
    }
    try {
      await open({ dir, mode: 'working-tree' })
      await click(button(/^拉取/, query('.gw-topbar')))
      await waitFor(() => !!query('.gw-progress-bar'), '拉取期间应渲染进度条')
      const pullOpId = last('sync')?.opId
      assert.ok(pullOpId, 'pull 请求应携带 opId')
      assert.equal(button(/取消操作/, query('.gw-progress-bar')).disabled, false, '网络阶段允许常规取消')

      // 模拟主进程推送阶段 2 本地写盘进度（cancellable: false）
      await act(async () => {
        for (const cb of listeners.output) {
          cb({
            id: 'out-write-guard',
            repoDir: dir,
            ts: Date.now(),
            cmd: 'git merge --progress',
            durationMs: 1200,
            ok: false,
            code: null,
            stdout: '',
            stderr: '',
            opId: pullOpId,
            progress: {
              phase: 'merge',
              stage: 'writing',
              label: '更新工作区文件 60% (30/50)',
              percent: 60,
              cancellable: false
            }
          })
        }
      })
      await waitFor(() => !!query('.gw-progress-bar.is-writing'), '进入阶段 2 本地写盘时进度条应切换写盘保护态')
      assert.match(query('.gw-progress-bar').textContent, /更新工作区文件 60%/)
      const guardBtn = button(/正在写入工作区，请稍候/, query('.gw-progress-bar'))
      assert.equal(guardBtn.disabled, true, '写盘保护期内应禁用常规取消按钮')
      assert.match(guardBtn.getAttribute('title') || '', /index\.lock/)

      // 模拟写盘阶段被强杀中断（即使 code=cancelled，interruptedWrite=true 仍须弹出专项 ErrorBanner）
      await act(async () => {
        releasePull({
          ok: false,
          code: 'cancelled',
          cancelled: true,
          interruptedWrite: true,
          error: '同步在写入工作区期间被中断，请刷新检查锁文件与工作区状态'
        })
      })
      await waitFor(() => !query('.gw-progress-bar') && !!query('.gw-error-banner[role=alert]'), '写盘强杀必须显示专项错误横幅')
      const banner = query('.gw-error-banner[role=alert]')
      assert.match(banner.textContent, /拉取写入中断/)
      assert.ok(query('.gw-error-write-hint', banner), '应显示写入中断风险提示')
      assert.match(query('.gw-error-write-hint', banner).textContent, /\.git\/index\.lock/)
      assert.ok(button(/刷新检查状态/, banner), '应提供刷新检查状态快捷按钮')
      await click(button(/关闭|×|✕|✖/, banner))
      await waitFor(() => !query('.gw-error-banner[role=alert]'), '可关闭写入中断错误横幅')
    } finally {
      api.sync = originalSync
    }
  }

  // ===== 阶段 B（G4 + G5）：陈旧锁告警横幅与二次确认清除 + 未跟踪覆盖诊断与强制 -u 贮藏联动 =====
  {
    const originalSync = api.sync
    try {
      // 1) G4：疑似陈锁横幅展示「清除死锁」并走二次确认
      status = {
        ...dirty,
        indexLock: { path: `${dir}/.git/index.lock`, size: 0, ageMs: 45_000, likelyStale: true }
      }
      await open({ dir, mode: 'working-tree' })
      await waitFor(() => !!query('.gw-lock-banner.is-stale'), '检测到疑似陈锁时应渲染陈锁告警横幅')
      assert.match(query('.gw-lock-banner').textContent, /疑似陈旧锁文件|45 秒/)
      const clearBefore = count('clearStaleLock')
      await click(button(/^清除死锁$/, query('.gw-lock-banner')))
      const lockConfirm = ui.getState().confirm
      assert.ok(lockConfirm, '点击清除死锁必须弹出二次确认')
      assert.match(`${lockConfirm.title} ${lockConfirm.body}`, /index\.lock/)
      await confirm(false)
      await waitFor(() => count('clearStaleLock') === clearBefore + 1, '确认后应调用 api.clearStaleLock')
      assert.deepEqual(last('clearStaleLock'), { dir, expectedHeadSha: head, expectedBranch: 'main' })

      // 2) G4：非陈旧活锁横幅仅提示可能有活跃进程，不提供清除按钮
      status = {
        ...dirty,
        indexLock: { path: `${dir}/.git/index.lock`, size: 128, ageMs: 3_000, likelyStale: false }
      }
      await open({ dir, mode: 'working-tree' })
      await waitFor(() => !!query('.gw-lock-banner[data-stale="false"]'), '活锁应渲染普通锁提示横幅')
      assert.equal(all('button', query('.gw-lock-banner')).some(el => /清除死锁/.test(el.textContent || '')), false, 'likelyStale=false 时绝不可渲染清除死锁按钮')
      assert.match(query('.gw-lock-banner').textContent, /其他 Git 进程/)

      // 3) G5：混合工作区日常打开贮藏弹窗保留 -u 默认未勾选，但展示醒目的未跟踪数量提示
      status = dirty
      await open({ dir, mode: 'working-tree' })
      await click(button(/^贮藏\d*$/, query('.gw-topbar')))
      await click(menuItem(/保存贮藏/))
      await waitFor(() => !!query('.gw-input-dialog input[type=checkbox]'), '打开保存贮藏弹窗')
      assert.equal(query('.gw-input-dialog input[type=checkbox]').checked, false, '混合状态日常贮藏应维持默认不勾选 -u')
      assert.match(query('.gw-input-dialog').textContent, /当前有 1 个未跟踪文件/)
      await click(button(/取消/, query('.gw-input-dialog')))

      // 4) G5：拉取撞未跟踪文件覆盖 -> ErrorBanner 展示中断残留诊断 + 「贮藏全部（含未跟踪）」快捷按钮强制勾选 -u
      api.sync = async (input) => {
        calls.push(['sync', input])
        return {
          ok: false,
          code: 'git-failed',
          overwriteKind: 'untracked',
          error: '拉取失败：工作区存在与远端同名的未跟踪新文件。请点击「贮藏」并勾选「包含未跟踪文件 (-u)」后再拉取。\nerror: The following untracked working tree files would be overwritten by merge:\n\tleftover.txt\n\tscene.unity',
          interruptedPullDiagnosis: {
            totalConflictFiles: 2,
            matchingRemoteCount: 1,
            differentCount: 1,
            emptyFileCount: 1,
            unmatchedCount: 0,
            fastForwardEligible: true,
            safeToResetHint: true,
            summary: '只读中断残留诊断：检测到 2 个未跟踪冲突文件中 1 个与远端一致（疑似上次拉取中断残留），1 个存在本地差异（含 1 个 0 字节空文件）',
            differentFiles: ['scene.unity']
          }
        }
      }
      await click(button(/^拉取/, query('.gw-topbar')))
      await waitFor(() => !!query('.gw-error-banner[role=alert]') && !!query('.gw-error-diagnosis'), '未跟踪覆盖报错应渲染诊断与快捷按钮')
      const errBanner = query('.gw-error-banner[role=alert]')
      assert.match(query('.gw-error-diagnosis', errBanner).textContent, /1 个与远端一致/)
      assert.match(query('.gw-error-diagnosis', errBanner).textContent, /scene\.unity/)
      await click(button(/贮藏全部（含未跟踪）/, errBanner))
      await waitFor(() => !!query('.gw-input-dialog input[type=checkbox]'), '快捷按钮应打开保存贮藏弹窗')
      assert.equal(query('.gw-input-dialog input[type=checkbox]').checked, true, '未跟踪覆盖快捷入口必须强制勾选 -u')
      const stashBeforeShortcut = count('stashOp')
      await submitDialog()
      await waitFor(() => count('stashOp') === stashBeforeShortcut + 1, '提交快捷贮藏应调用 stashOp')
      assert.equal(last('stashOp').includeUntracked, true, '快捷贮藏提交必须携带 includeUntracked: true')
      await click(button(/关闭|×|✕|✖/, errBanner))
    } finally {
      api.sync = originalSync
      status = dirty
    }
  }

  // ===== 阶段 C（G8）：顶部确定型百分比进度条 + ErrorBanner 内网代理诊断一键复制 + 纯超时排查提示 =====
  {
    const originalSync = api.sync
    let releasePull
    try {
      // 1) 顶部进度条：无百分比时为不确定流动态，收到 percent 后切换确定型填充条，写盘阶段更新百分比
      api.sync = (input) => {
        calls.push(['sync', input])
        return new Promise((resolve) => { releasePull = resolve })
      }
      await open({ dir, mode: 'working-tree' })
      await click(button(/^拉取/, query('.gw-topbar')))
      await waitFor(() => !!query('.gw-progress-bar'), '拉取期间应渲染进度条')
      const pullOpId = last('sync')?.opId
      assert.ok(!query('.gw-progress-bar.is-determinate'), '无确定百分比时应保持不确定流动态')
      assert.ok(!query('.gw-progress-track'), '无确定百分比时不应渲染确定型轨道')

      await act(async () => {
        for (const cb of listeners.output) {
          cb({
            id: 'out-det-fetch',
            repoDir: dir,
            ts: Date.now(),
            cmd: 'git fetch --progress',
            durationMs: 600,
            ok: false,
            code: null,
            stdout: '',
            stderr: '',
            opId: pullOpId,
            progress: {
              phase: 'fetch',
              stage: 'network',
              label: '接收对象 68% (128/188) · 210 MiB | 8.5 MiB/s',
              percent: 68,
              cancellable: true
            }
          })
        }
      })
      await waitFor(() => !!query('.gw-progress-bar.is-determinate .gw-progress-fill'), '有百分比时应渲染确定型进度条')
      const track = query('.gw-progress-track[role=progressbar]')
      assert.equal(track.getAttribute('aria-valuenow'), '68')
      assert.equal(query('.gw-progress-fill', track).style.width, '68%')
      assert.match(query('.gw-progress-bar').textContent, /接收对象 68%/)

      // 2) 结束并返回内网代理诊断错误 -> ErrorBanner 渲染 .gw-error-proxy 与「复制跳过代理命令」按钮
      const bypassCmd = 'git config --global http.http://192.168.10.20:9080.proxy ""'
      await act(async () => {
        releasePull({
          ok: false,
          code: 'timeout',
          error: 'Git 命令无进度响应，等待 120 秒后超时（Git command timed out after 120000 ms）',
          proxyDiagnosis: {
            remoteOrigin: 'http://192.168.10.20:9080',
            proxyUrl: 'http://127.0.0.1:7892',
            proxySource: 'git-config',
            bypassCommand: bypassCmd,
            summary: '检测到远端 http://192.168.10.20:9080 为内网/本机地址，但当前命中 Git 全局代理 http://127.0.0.1:7892，可能导致连接超时或中断。建议为该地址配置跳过代理直连：'
          }
        })
      })
      await waitFor(() => !query('.gw-progress-bar') && !!query('.gw-error-proxy'), '内网代理冲突应渲染专项诊断提示框')
      const proxyBanner = query('.gw-error-banner[role=alert]')
      assert.match(query('.gw-error-pill', proxyBanner).textContent, /拉取超时/)
      assert.match(query('.gw-error-proxy', proxyBanner).textContent, /127\.0\.0\.1:7892/)
      assert.equal(query('.gw-error-proxy-cmd', proxyBanner).textContent.trim(), bypassCmd)
      assert.ok(!query('.gw-error-timeout-hint', proxyBanner), '已有代理诊断时不应重复渲染通用超时提示')
      await navigator.clipboard.writeText('clipboard-before-proxy')
      await click(button(/复制跳过代理命令/, proxyBanner))
      assert.equal(await navigator.clipboard.readText(), bypassCmd, '点击复制跳过代理命令应复制精确命令')
      await click(button(/关闭|×|✕|✖/, proxyBanner))
      await waitFor(() => !query('.gw-error-banner[role=alert]'), '可关闭内网代理诊断横幅')

      // 3) 纯超时（无 interruptedWrite 与 proxyDiagnosis）-> 渲染简洁可读的超时排查建议
      api.sync = async (input) => {
        calls.push(['sync', input])
        return {
          ok: false,
          code: 'timeout',
          error: 'Git command timed out after 120000 ms'
        }
      }
      await click(button(/^拉取/, query('.gw-topbar')))
      await waitFor(() => !!query('.gw-error-timeout-hint'), '纯超时应渲染通用超时排查建议')
      const timeoutBanner = query('.gw-error-banner[role=alert]')
      assert.match(query('.gw-error-timeout-hint', timeoutBanner).textContent, /已下载的 Git 对象会保存在本地/)
      await click(button(/关闭|×|✕|✖/, timeoutBanner))
      await waitFor(() => !query('.gw-error-banner[role=alert]'), '可关闭超时错误横幅')
    } finally {
      api.sync = originalSync
      status = dirty
    }
  }

  // ===== 阶段 3 · 子单 B：Output 抽屉「操作记录」与撤销确认框（GitUndoDialog） =====
  {
    const originalEntries = opLogEntries
    const originalOpLogImpl = opLogImpl
    const originalOpUndoImpl = opUndoImpl
    const originalSyncMode = syncMode
    try {
      const shaDel = '9c8d7e6543210000000000000000000000000000'
      const shaMain0 = '0aa11bb000000000000000000000000000000000'
      const shaMain1 = 'a0f1e2d000000000000000000000000000000000'
      const shaFix0 = 'c2b3a4d000000000000000000000000000000000'
      const shaFix1 = 'd3c4b5e000000000000000000000000000000000'
      const shaNew = '11223344556677889900aabbccddeeff00112233'
      const shaConflictActual = 'c9d0e1f000000000000000000000000000000000'
      const now = Date.now()
      opLogEntries = [
        {
          id: 'op_del',
          ts: now - 10_000,
          repoDir: dir,
          reason: 'branch-op',
          summary: '删除分支 · feat/login',
          ok: true,
          branch: 'main',
          headBefore: head,
          headAfter: head,
          headRefBefore: 'refs/heads/main',
          headRefAfter: 'refs/heads/main',
          refs: [{ ref: 'refs/heads/feat/login', before: shaDel, after: '' }],
          snapshotRef: 'refs/agentdeck/oplog/op_del',
          undoable: true
        },
        {
          id: 'op_rebase',
          ts: now - 20_000,
          repoDir: dir,
          reason: 'commit-op',
          summary: '交互式变基 · main',
          ok: true,
          branch: 'main',
          headBefore: shaMain0,
          headAfter: shaMain1,
          headRefBefore: 'refs/heads/main',
          headRefAfter: 'refs/heads/main',
          refs: [
            { ref: 'refs/heads/main', before: shaMain0, after: shaMain1 },
            { ref: 'refs/heads/fix/retry', before: shaFix0, after: shaFix1 },
            { ref: 'refs/heads/feat/login', before: 'e4f5a60000000000000000000000000000000000', after: 'f5a6b70000000000000000000000000000000000' }
          ],
          snapshotRef: 'refs/agentdeck/oplog/op_rebase',
          undoable: true
        },
        {
          id: 'op_create',
          ts: now - 30_000,
          repoDir: dir,
          reason: 'branch-op',
          summary: '新建分支 · feat/new',
          ok: true,
          branch: 'main',
          headBefore: head,
          headAfter: head,
          headRefBefore: 'refs/heads/main',
          headRefAfter: 'refs/heads/main',
          refs: [{ ref: 'refs/heads/feat/new', before: '', after: shaNew }],
          undoable: true
        },
        {
          id: 'op_undone',
          ts: now - 40_000,
          repoDir: dir,
          reason: 'commit-op',
          summary: '重置分支 · main',
          ok: true,
          branch: 'main',
          headBefore: 'b1a2f30000000000000000000000000000000000',
          headAfter: '3f2e1d0000000000000000000000000000000000',
          headRefBefore: 'refs/heads/main',
          headRefAfter: 'refs/heads/main',
          refs: [{ ref: 'refs/heads/main', before: 'b1a2f30000000000000000000000000000000000', after: '3f2e1d0000000000000000000000000000000000' }],
          undoable: false,
          undone: now - 35_000
        },
        {
          id: 'op_failed',
          ts: now - 50_000,
          repoDir: dir,
          reason: 'push',
          summary: '推送 · main',
          ok: false,
          branch: 'main',
          headBefore: head,
          headAfter: head,
          headRefBefore: 'refs/heads/main',
          headRefAfter: 'refs/heads/main',
          refs: [],
          undoable: false,
          undoBlocked: '操作未成功，无需撤销'
        },
        {
          id: 'op_blocked',
          ts: now - 60_000,
          repoDir: dir,
          reason: 'stage',
          summary: '暂存 · 2 个文件',
          ok: true,
          branch: 'main',
          headBefore: head,
          headAfter: head,
          headRefBefore: 'refs/heads/main',
          headRefAfter: 'refs/heads/main',
          refs: [],
          undoable: false,
          undoBlocked: '没有引用变化，不可撤销'
        }
      ]
      // 仅 untracked 不算工作区不干净
      status = { ...clean, untracked: [{ path: 'only-untracked.txt', untracked: true }], totalEntries: 1 }
      await open({ dir, mode: 'working-tree' })
      if (!query('.gw-output .gw-scroll')) await click(button(/命令日志/, query('.gw-topbar')))
      await waitFor(() => !!query('.gw-oplog-sec'), '展开抽屉应渲染操作记录区')

      // (a) 列表内容、可撤销计数、按钮可见性、展开多引用明细、只看可撤销过滤
      const oplogSec = query('.gw-oplog-sec')
      assert.match(query('.gw-oplog-head', oplogSec).textContent, /操作记录.*可撤销 3.*最多保留 200 条/)
      const opRows = () => all('.gw-oplog-row', oplogSec)
      assert.equal(opRows().length, 6)
      const findOpRow = pattern => opRows().find(node => pattern.test(query('.gw-oplog-sum', node)?.textContent || ''))
      const delRow = findOpRow(/^删除分支 · feat\/login$/)
      assert.match(delRow.textContent, /heads\/feat\/login/)
      assert.match(delRow.textContent, /9c8d7e6/)
      assert.match(delRow.textContent, /已删除/)
      assert.match(delRow.textContent, /快照 9c8d7e6/)
      assert.ok(button(/^撤销$/, delRow), '可撤销行应显示撤销按钮')

      const rebaseRow = findOpRow(/^交互式变基 · main$/)
      assert.match(rebaseRow.textContent, /\+2 个引用/)
      await click(query('.gw-oplog-main', rebaseRow))
      assert.ok(query('.gw-oplog-details table', rebaseRow), '点击行应展开全部引用变化')
      assert.equal(all('.gw-oplog-details tr', rebaseRow).length, 3)

      const createRow = findOpRow(/^新建分支 · feat\/new$/)
      assert.match(createRow.textContent, /1122334/)

      const undoneRow = findOpRow(/^重置分支 · main$/)
      assert.ok(undoneRow.classList.contains('is-undone'), '已撤销行应带置灰与删除线类')
      assert.match(undoneRow.textContent, /已撤销 \d{2}:\d{2}:\d{2}/)
      assert.equal(all('button.gw-oplog-undo', undoneRow).length, 0, '已撤销行不得出现撤销按钮')

      const failedRow = findOpRow(/推送 · main/)
      assert.ok(failedRow.classList.contains('is-failed'), '失败操作应标记失败样式')
      assert.match(failedRow.textContent, /操作未成功，无需撤销/)
      assert.equal(all('button.gw-oplog-undo', failedRow).length, 0, '失败操作不得出现撤销按钮')

      const blockedRow = findOpRow(/暂存 · 2 个文件/)
      assert.match(blockedRow.textContent, /没有引用变化，不可撤销/)
      assert.equal(all('button.gw-oplog-undo', blockedRow).length, 0, '不可撤销行不得出现撤销按钮')

      await click(query('.gw-oplog-filter input[type=checkbox]', oplogSec))
      assert.equal(opRows().length, 3, '勾选只看可撤销后仅保留可撤销项')
      await click(query('.gw-oplog-filter input[type=checkbox]', oplogSec))
      assert.equal(opRows().length, 6, '取消勾选恢复全部记录')

      // (b) 点「撤销」弹确认框，列出引用短 SHA，主按钮聚焦，ESC 与遮罩可关闭
      await click(button(/^撤销$/, delRow))
      await waitFor(() => !!query('.gw-oplog-dialog[role=dialog]', document), '点击撤销应弹出确认框')
      let dialog = query('.gw-oplog-dialog[role=dialog]', document)
      assert.match(query('.gw-oplog-dialog-title', dialog).textContent, /撤销：删除分支 · feat\/login/)
      assert.match(query('.gw-oplog-tbl', dialog).textContent, /refs\/heads\/feat\/login.*已删除.*9c8d7e6/)
      assert.match(query('.gw-oplog-note', dialog).textContent, /工作区干净：引用恢复后，当前分支的文件内容也会一并回到操作前的状态/)
      const primaryBtn = button(/^撤销此操作$/, dialog)
      assert.ok(document.activeElement === primaryBtn, '打开撤销确认框后焦点应落到主按钮')
      await key(dialog, 'Escape')
      await waitFor(() => !query('.gw-oplog-dialog', document), 'ESC 应关闭确认框')

      // 验证遮罩点击可关闭确认框，以及 other failure（bad-request）显示内联错误且保留关闭
      await click(button(/^撤销$/, findOpRow(/^删除分支 · feat\/login$/)))
      await waitFor(() => !!query('.gw-oplog-dialog[role=dialog]', document), '重新打开确认框测遮罩与失败分支')
      await click(query('.gw-oplog-dialog', document).parentElement)
      await waitFor(() => !query('.gw-oplog-dialog', document), '点击遮罩应关闭确认框')

      opUndoImpl = async () => ({ ok: false, code: 'bad-request', error: '该操作已不可撤销' })
      await click(button(/^撤销$/, findOpRow(/^删除分支 · feat\/login$/)))
      await waitFor(() => !!query('.gw-oplog-dialog[role=dialog]', document), '打开确认框测 bad-request')
      await act(async () => { ui.toast.clear() })
      await click(button(/^撤销此操作$/, query('.gw-oplog-dialog', document)))
      await waitFor(() => !!query('.gw-oplog-dialog .gw-inline-err', document), '其他失败应显示内联错误')
      assert.match(query('.gw-oplog-dialog .gw-inline-err', document).textContent, /该操作已不可撤销/)
      assert.equal(ui.getState().toasts.length, 0, '其他失败由 failure 横幅承接，确认框不得重复 toast')
      await click(button(/^关闭$/, query('.gw-oplog-dialog .gw-oplog-dialog-foot', document)))
      await waitFor(() => !query('.gw-oplog-dialog', document), '失败后可点击关闭收起确认框')
      await click(button(/关闭|×|✕|✖/, query('.gw-error-banner[role=alert]')))
      opUndoImpl = undefined

      // (c) 确认撤销 -> pending 时显示「撤销中…」、opUndo({ dir, id }) 调用一次、成功 toast、行变已撤销
      let releaseUndo
      opUndoImpl = () => new Promise(resolve => { releaseUndo = resolve })
      await click(button(/^撤销$/, findOpRow(/^删除分支 · feat\/login$/)))
      await waitFor(() => !!query('.gw-oplog-dialog[role=dialog]', document), '重新打开撤销确认框')
      dialog = query('.gw-oplog-dialog[role=dialog]', document)
      await act(async () => { ui.toast.clear() })
      const undoBeforeOk = count('opUndo')
      await click(button(/^撤销此操作$/, dialog))
      await waitFor(() => !!button(/^撤销中…$/, dialog) && !!button(/^撤销中…$/, findOpRow(/^删除分支 · feat\/login$/)), '撤销进行中确认框与列表行应显示禁用撤销中')
      assert.equal(button(/^撤销中…$/, findOpRow(/^删除分支 · feat\/login$/)).disabled, true)
      opUndoImpl = undefined
      const delEntry = opLogEntries.find(item => item.id === 'op_del')
      const undoneAtOk = Date.now()
      const updatedDel = { ...delEntry, undoable: false, undone: undoneAtOk }
      const undoEntryOk = {
        id: 'undo_op_del',
        ts: undoneAtOk,
        repoDir: dir,
        reason: 'op-undo',
        summary: `撤销 · ${delEntry.summary}`,
        ok: true,
        branch: delEntry.branch,
        headBefore: delEntry.headAfter,
        headAfter: delEntry.headBefore,
        headRefBefore: delEntry.headRefAfter,
        headRefAfter: delEntry.headRefBefore,
        refs: delEntry.refs.map(change => ({ ref: change.ref, before: change.after, after: change.before })),
        undoable: true,
        undoes: delEntry.id
      }
      opLogEntries = [undoEntryOk, ...opLogEntries.map(item => item.id === 'op_del' ? updatedDel : item)]
      await act(async () => {
        releaseUndo(ok({ entry: updatedDel, undoEntry: undoEntryOk, restored: ['refs/heads/feat/login'], filesSynced: true }))
      })
      await waitFor(() => count('opUndo') === undoBeforeOk + 1 && !query('.gw-oplog-dialog', document), '确认后调用 opUndo 并关闭确认框')
      assert.deepEqual(last('opUndo'), { dir, id: 'op_del' })
      assert.ok(ui.getState().toasts.some(t => t.kind === 'success' && /已撤销：删除分支 · feat\/login · 1 个引用已恢复/.test(t.text)), '撤销成功应弹出 toast')
      await waitFor(() => findOpRow(/^删除分支 · feat\/login$/)?.classList.contains('is-undone'), '撤销成功后该行应变为已撤销')
      assert.ok(findOpRow(/^撤销 · 删除分支 · feat\/login$/), '撤销后应出现新的 op-undo 记录')

      // onChanged 防抖：连发多次变更应在 ~150ms 后合并重拉一次 opLog
      const opLogBeforeBurst = count('opLog')
      await act(async () => {
        emit('changed', { repoDir: dir, reason: 'burst-1', ts: Date.now() })
        emit('changed', { repoDir: dir, reason: 'burst-2', ts: Date.now() })
        emit('changed', { repoDir: dir, reason: 'burst-3', ts: Date.now() })
      })
      assert.equal(count('opLog'), opLogBeforeBurst, 'onChanged 防抖窗口内不应立即重拉 opLog')
      await waitFor(() => count('opLog') === opLogBeforeBurst + 1, 'onChanged 防抖后合并重拉一次 opLog')

      // (d) opUndo 返回 stale-ref + undoConflicts -> 冲突态只留「关闭」、无重复 toast、failure 横幅可见
      opUndoImpl = async () => ({
        ok: false,
        code: 'stale-ref',
        error: 'refs/heads/main 当前值与记录不一致',
        undoConflicts: [{ ref: 'refs/heads/main', expected: shaMain1, actual: shaConflictActual }]
      })
      await click(button(/^撤销$/, findOpRow(/^交互式变基 · main$/)))
      await waitFor(() => !!query('.gw-oplog-dialog[role=dialog]', document), '打开变基撤销确认框')
      await act(async () => { ui.toast.clear() })
      await click(button(/^撤销此操作$/, query('.gw-oplog-dialog', document)))
      await waitFor(() => !!query('.gw-oplog-dialog[role=alertdialog]', document), 'stale-ref 应切换为 alertdialog 冲突态')
      const conflictDlg = query('.gw-oplog-dialog[role=alertdialog]', document)
      assert.match(query('.gw-oplog-dialog-title', conflictDlg).textContent, /无法撤销：交互式变基 · main/)
      assert.ok(query('.gw-oplog-tbl tr.is-conflict', conflictDlg), '冲突行应标记冲突样式')
      assert.match(query('.gw-oplog-tbl', conflictDlg).textContent, /refs\/heads\/main.*a0f1e2d.*c9d0e1f ≠/)
      const conflictFootBtns = all('.gw-oplog-dialog-foot button', conflictDlg)
      assert.deepEqual(conflictFootBtns.map(node => node.textContent.trim()), ['关闭'], '冲突态底部只能保留关闭按钮')
      assert.ok(query('.gw-error-banner[role=alert]'), 'failure 横幅应显示撤销失败')
      assert.equal(ui.getState().toasts.length, 0, '确认框处理 stale-ref 时不得重复 toast')
      await click(conflictFootBtns[0])
      await waitFor(() => !query('.gw-oplog-dialog', document), '点击关闭收起冲突确认框')
      await click(button(/关闭|×|✕|✖/, query('.gw-error-banner[role=alert]')))

      // (f) 工作区不干净时主按钮文案为「仅恢复引用」，before 空显示「删除」，成功后 toast 提示文件未改动
      opUndoImpl = undefined
      status = dirty
      await refresh()
      await waitFor(() => !!button(/提交全部改动|提交/, query('.gw-wt-commit')), '同步脏工作区状态')
      await click(button(/^撤销$/, findOpRow(/^新建分支 · feat\/new$/)))
      await waitFor(() => !!query('.gw-oplog-dialog[role=dialog]', document), '脏工作区打开撤销确认框')
      const dirtyDlg = query('.gw-oplog-dialog[role=dialog]', document)
      assert.match(query('.gw-oplog-tbl', dirtyDlg).textContent, /refs\/heads\/feat\/new.*1122334.*删除/)
      assert.match(query('.gw-oplog-warn', dirtyDlg).textContent, /工作区有 5 个未提交改动：撤销只恢复引用/)
      const onlyRefsBtn = button(/^仅恢复引用$/, dirtyDlg)
      await act(async () => { ui.toast.clear() })
      await click(onlyRefsBtn)
      await waitFor(() => !query('.gw-oplog-dialog', document), '仅恢复引用成功后关闭确认框')
      assert.ok(ui.getState().toasts.some(t => t.kind === 'success' && /已撤销：新建分支 · feat\/new · 1 个引用已恢复，文件未改动/.test(t.text)), 'filesSynced=false 应提示文件未改动')

      // busy 时禁用撤销按钮
      syncMode = 'pending'
      await click(button(/^拉取/, query('.gw-topbar')))
      await waitFor(() => !!query('.gw-progress-bar'), '拉取开始进入 busy 态')
      const busyUndoBtns = all('button.gw-oplog-undo', oplogSec)
      assert.ok(busyUndoBtns.length > 0 && busyUndoBtns.every(node => node.disabled), 'busy 时必须禁用操作记录撤销按钮')
      await act(async () => { releaseSync(ok({ op: 'pull', summary: '完成' })) })
      syncMode = 'success'
      await waitFor(() => !query('.gw-progress-bar'), '拉取结束退出 busy 态')

      // (e) opLog 返回 unsupported -> 不渲染「操作记录」区且不报错、不弹横幅
      await act(async () => { ui.toast.clear() })
      opLogImpl = async () => ({ ok: false, code: 'unsupported', error: '操作日志服务不可用' })
      await open({ dir, mode: 'working-tree' })
      if (!query('.gw-output .gw-scroll')) await click(button(/命令日志/, query('.gw-topbar')))
      await waitFor(() => count('opLog') > opLogBeforeBurst + 1 && !!query('.gw-output .gw-scroll'), 'unsupported 场景完成 opLog 探测')
      assert.equal(query('.gw-oplog-sec'), null, 'opLog 返回 unsupported 时不得渲染操作记录区')
      assert.equal(query('.gw-error-banner[role=alert]'), null, 'opLog 返回 unsupported 时不得弹错误横幅')
      assert.equal(ui.getState().toasts.some(t => t.kind === 'error'), false, 'opLog 返回 unsupported 时不得弹错误 toast')
    } finally {
      opLogEntries = originalEntries
      opLogImpl = originalOpLogImpl
      opUndoImpl = originalOpUndoImpl
      syncMode = originalSyncMode
      status = dirty
    }
  }
  // ===== TaskDetail 集成横幅：「在 Git 工作台处理」定位跳转到 integrations =====
  {
    const { TaskDetail } = bundle
    const noopSub = () => () => {}
    window.matchMedia ||= () => ({ matches: false, media: '', onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false } })
    window.Element.prototype.scrollIntoView ||= () => {}
    window.Element.prototype.scrollTo ||= () => {}
    globalThis.ResizeObserver ||= class { observe() {} unobserve() {} disconnect() {} }
    globalThis.requestAnimationFrame ||= window.requestAnimationFrame.bind(window)
    globalThis.cancelAnimationFrame ||= window.cancelAnimationFrame.bind(window)
    globalThis.getComputedStyle ||= window.getComputedStyle.bind(window)
    Object.assign(window.agentdeck, {
      goals: { list: async () => [], onUpdated: noopSub, onDeleted: noopSub },
      meetings: { list: async () => [], onUpdated: noopSub, onDeleted: noopSub },
      skills: { list: async () => ({ skills: [] }) },
      tasks: {
        events: async () => [],
        onEvent: noopSub,
        onEventsInvalidated: noopSub,
        get: async () => null,
        onPermission: noopSub,
        pendingPermissions: async () => [],
        mergeToBase: async () => ({ ok: true })
      },
      sidecar: { onStatus: noopSub },
      issues: { get: async () => null, comments: async () => [], runs: async () => [], onUpdated: noopSub, update: async () => null },
      permissions: { list: async () => [], onPrompt: noopSub, onResolved: noopSub },
      familyNotes: { list: async () => ({ notes: [] }), onUpdated: noopSub, onDeleted: noopSub }
    })
    const bannerTask = {
      id: 't_banner',
      issueId: 'iss_banner',
      title: '交付横幅跳转测试',
      prompt: 'test',
      workdir: '/tmp/wt_banner',
      backend: 'codex',
      status: 'done',
      runId: 'run_banner',
      createdAt: Date.now(),
      worktree: {
        ownerTaskId: 't_banner',
        repoDir: '/repo',
        path: '/tmp/wt_banner',
        branch: 'agentdeck/t_banner',
        baseSha: base,
        createdAt: Date.now(),
        cleanupStatus: 'active'
      },
      integration: {
        branch: 'agentdeck/t_banner',
        targetBranch: 'main',
        mode: 'fallback_conflict',
        note: '自动合入存在冲突，请处理',
        runId: 'run_banner'
      }
    }
    await render(TaskDetail, { task: bannerTask, tasks: [bannerTask], onSelect: () => {} })
    const jumpBtn = await waitFor(() => button(/在 Git 工作台处理/, host), 'TaskDetail 集成横幅应展示在 Git 工作台处理')
      .then(() => button(/在 Git 工作台处理/, host))
    await click(jumpBtn)
    assert.equal(ui.getState().view, 'git')
    assert.deepEqual(ui.getState().gitTarget, {
      dir: '/repo',
      mode: 'integrations',
      focusTaskId: 't_banner',
      focusBranch: 'agentdeck/t_banner'
    })
  }
}
await act(async () => { app.unmount() })
assert.equal(listeners.output.size, 0)
assert.equal(listeners.changed.size, 0)
window.close()
console.log('Git workbench smoke passed: parsers, graph, selection, menus, hunk actions, ownership, splits, workspaces and legacy behavior')
