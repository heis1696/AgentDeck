import assert from 'node:assert/strict'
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
Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText: async value => { clipboard = value } } })
const agents = [
  { id: 'ag_git', name: 'Git 助手', backend: 'codex', color: '', presetId: undefined },
  { id: 'ag_triage', name: '分诊', backend: 'codex', color: '' },
  { id: 'dev', name: '开发', backend: 'codex', color: '' }
]
let pickedDir = ''
let pickCount = 0
window.agentdeck = {
  agents: { list: async () => agents },
  pickDir: async () => { pickCount++; return pickedDir }
}
await build({
  stdin: { resolveDir: root, contents: `
    export { buildSideBySideDiff, computeCommitLanes, parseGitLogOutput, parsePorcelainV2Z, sanitizeGitOutput } from './src/shared/git-ui'
    ${pureOnly ? '' : `
      export { act, createElement } from 'react'
      export { createRoot } from 'react-dom/client'
      export { ui } from './src/renderer/src/ui/interaction-center'
      export { GitWorkbenchView } from './src/renderer/src/components/git/GitWorkbenchView'
      export { GitDiffViewer } from './src/renderer/src/components/git/GitDiffViewer'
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
assert.ok(query('[data-layout=split]'))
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
assert.equal(document.activeElement, query('input'))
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
await render(GitDiffViewer, { data: { ...patch, empty: true, diff: '' } })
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

const dir = '/repo'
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
  { name: 'feature/search', current: false, ahead: 2, behind: 1, isIntegration: false }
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
const listeners = { output: new Set(), changed: new Set() }
const ok = data => ({ ok: true, data })
const remember = (name, input) => { calls.push([name, input]); return input }
const last = name => calls.findLast(call => call[0] === name)?.[1]
const count = name => calls.filter(call => call[0] === name).length
const subscribe = name => listener => { listeners[name].add(listener); return () => { listeners[name].delete(listener) } }
const emit = (name, event) => {
  assert.ok(listeners[name].size, `缺少 ${name} 订阅`)
  for (const listener of [...listeners[name]]) listener(event)
}
const command = (name, data = {}) => async request => { remember(name, request); return ok(typeof data === 'function' ? data(request) : data) }
let draftMode = 'success'
let releaseDraft
let syncMode = 'success'
let releaseSync
let pendingStashPreview
let reads = 0
const api = window.agentdeck.gitUi = {
  repos: async dirs => {
    remember('repos', dirs)
    return ok(dirs.filter(candidate => candidate !== '/task').map(candidate => ({
      repoDir: candidate, name: candidate.split('/').at(-1), isRepo: true, ahead: 1, behind: 0,
      staged: 0, unstaged: 0, untracked: 0, conflicted: 0, pendingIntegrationCount: 1, activeTaskCount: 0
    })))
  },
  status: async repo => { reads++; remember('status', repo); return ok({ ...status, dir: repo, repoDir: repo }) },
  integrations: command('integrations', { items: [integration], mainDirty: false }),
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
  ignoreFile: command('ignoreFile', { added: ['src/a.txt'], skipped: [] }),
  revealFile: command('revealFile', request => ({ path: `${request.dir}/${request.file}` })),
  sync: request => {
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
  conflictResolveSide: command('adopt', { file: 'src/a.txt', side: 'ours', staged: true }),
  conflictAbort: command('abort', { kind: 'merge', completed: true, message: '恢复' }),
  outputList: command('outputList', []), openBackupsDir: command('backups', { dir: '/backup' }),
  onOutput: subscribe('output'), onChanged: subscribe('changed')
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

await render(GitWorkbenchView, props)
await waitFor(() => all('.gw-tab').length === 3 && !!query('.gw-commit-row'), '干净工作区默认图谱')
assert.deepEqual(last('repos'), [dir, '/task'])
assert.deepEqual(all('.gw-tab').map(node => node.textContent.trim().replace(/\s+/g, ' ')).map(text => text.match(/提交图谱|工作区变更|集成分支审查/)?.[0]),
  ['提交图谱', '工作区变更', '集成分支审查'])
assert.ok(selectedTab(tab(/提交图谱/)))
assert.equal(last('refs'), dir)
for (const label of [/AgentDeck 联动/, /本地分支/, /远端分支/, /Tags/i, /Stashes/i]) assert.match(host.textContent, label)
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
assert.equal(menuItem(/Revert|还原/i).disabled, true, '合并提交右键不应允许 Revert')
await waitFor(() => last('commitDetail')?.commitSha === head && !!query('.gw-commit-actions'), '合并提交详情')
assert.equal(button(/Cherry.Pick|拣选/i, query('.gw-commit-actions')).disabled, true, '合并提交详情不应允许 Cherry-Pick')
assert.equal(button(/Revert|还原/i, query('.gw-commit-actions')).disabled, true, '合并提交详情不应允许 Revert')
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
assert.equal(button(/Revert|还原/i, query('.gw-commit-actions')).disabled, false, '普通提交仍可 Revert')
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
for (const label of [/检出|Checkout/i, /新建分支/, /标签|Tag/i, /Cherry.Pick|拣选/i, /Revert|还原/i, /重置|Reset/i, /Hash/, /Agent.*解释/]) menuItem(label)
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
await context(commitRow(/搜索/))
await click(menuItem(/重置|Reset/i))
await input(query('.gw-input-dialog select'), 'hard')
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
await click(button(/\+ 分支/))
await input(query('.gw-input-dialog input'), 'new-topic')
await submitDialog()
assert.equal(last('branchOp').name, 'new-topic')
assert.equal(last('branchOp').op, 'create')
assert.equal(last('branchOp').expectedBranch, 'main')
await click(button(/Stash ▾/))
await click(menuItem(/保存贮藏/))
await input(query('.gw-input-dialog input[type=text]'), '保留进行中的工作')
await click(query('.gw-input-dialog input[type=checkbox]'))
await submitDialog()
assert.deepEqual(last('stashOp'), { dir, op: 'save', message: '保留进行中的工作', includeUntracked: true, expectedHeadSha: head, expectedBranch: 'main' })

status = dirty
await open({ dir })
assert.ok(selectedTab(tab(/工作区变更/)), '脏工作区应默认进入工作区变更')
assert.match(tab(/工作区变更/).textContent, /6/)
assert.match(tab(/集成分支审查/).textContent, /1/)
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
await click(button(/Push/))
assert.equal(last('sync').op, 'push')
assert.equal(last('sync').setUpstream, true)
assert.equal(last('sync').expectedHeadSha, head)
assert.equal(last('sync').expectedBranch, 'main')
await input(findText('select', /Pull 策略/, host), 'rebase')
await click(button(/Pull/))
assert.equal(last('sync').op, 'pull')
assert.equal(last('sync').pullMode, 'rebase')
assert.equal(last('sync').expectedHeadSha, head)
assert.equal(last('sync').expectedBranch, 'main')
syncMode = 'pending'
await click(button(/Fetch/))
await click(button(/取消/))
assert.equal(last('cancel'), last('sync').opId)
await act(async () => { releaseSync({ ok: false, code: 'cancelled', error: 'cancelled' }) })
syncMode = 'success'
assert.equal(button(/Fetch/).disabled, false)

const writesBeforeSwitch = count('branchOp')
await click(button(/\+ 分支/))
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

await click(button(/Stash ▾/))
status = { ...dirty, activeTasks: [{ taskId: 'active', issueIdentifier: 'AD-99', title: '后台任务', status: 'running' }] }
await refresh()
const stashBeforeCancel = count('stashOp')
await click(menuItem(/应用最新贮藏/))
assert.match(ui.getState().confirm?.body || '', /1 个运行中任务/, '旧菜单应按最新任务状态确认')
await act(async () => { ui.confirmHost.respond(false) })
assert.equal(count('stashOp'), stashBeforeCancel, '取消确认不得应用贮藏')
assert.ok(query('.gw-soft-banner .gw-dot-live'))
assert.match(query('.gw-soft-banner').textContent, /AD-99|后台任务/)
for (const label of [/Fetch/, /Pull/, /Push/, /全部暂存/, /AI 起草/]) assert.equal(button(label).disabled, false, `${label} 不应被普通任务锁死`)
async function confirmActiveTask(name, before, description) {
  assert.equal(count(name), before, `${description} 确认前不得执行`)
  const activeConfirmation = ui.getState().confirm
  assert.ok(activeConfirmation, `${description} 应请求确认`)
  assert.match(`${activeConfirmation.title} ${activeConfirmation.body}`, /1\s*个?.*运行中|运行中.*1/, `${description} 应提示活跃任务`)
  await confirm(false)
  await waitFor(() => count(name) === before + 1, `${description} 确认后执行`)
}
let beforeWrite = count('sync')
await click(button(/Pull/))
await confirmActiveTask('sync', beforeWrite, 'Pull')
assert.equal(last('sync').op, 'pull')

await input(query('.gw-wt-commit textarea'), '修订提交')
await click(query('.gw-wt-commit input[type=checkbox]'))
beforeWrite = count('commit')
await click(button(/修改提交/, query('.gw-wt-commit')))
await confirmActiveTask('commit', beforeWrite, 'Amend')
assert.deepEqual(last('commit'), { dir, message: '修订提交', amend: true, expectedHeadSha: head, expectedBranch: 'main' })

await click(button(/Stash ▾/))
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
    assert.deepEqual(last('branchOp'), { dir, op, name, refKind, expectedHeadSha: head, expectedBranch: 'main' })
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
  await click(button(/Stash ▾/))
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
  await waitFor(() => !button(/Fetch/).disabled, `${description} 慢速预览结束`)
  assert.notEqual(query('.gw-diffbar strong')?.getAttribute('title'), 'stale-stash.patch', `${description} 后过期贮藏预览不得覆盖`)
}
await staleStashPreview(async () => {
  await click(tab(/提交图谱/))
  assert.ok(selectedTab(tab(/提交图谱/)))
}, '切换 Tab')
assert.ok(selectedTab(tab(/提交图谱/)))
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
  for (const label of [/Pull/, /Push/, /全部暂存/, /全部取消暂存/]) assert.equal(button(label).disabled, true, `${ownership}: ${label}`)
  assert.equal(button(/Fetch/).disabled, false)
  const syncBefore = count('sync')
  await click(button(/Fetch/))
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
  await click(tab(/提交图谱/))
  await waitFor(() => !!query('.gw-commit-row'), `${ownership} 日志`)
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
assert.equal(findText('select', /选择仓库/, host).value, '/picked-repo')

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
  { name: '侧栏', mode: 'working-tree', selector: '.gw-splitter-v', index: 0 },
  { name: '主区和 Diff', mode: 'working-tree', selector: '.gw-splitter-h', index: 0 },
  { name: '文件表和 Commit', mode: 'working-tree', selector: '.gw-splitter-v', index: 1 },
  { name: '图谱和提交详情', mode: 'log', selector: '.gw-splitter-v', index: 1 },
  { name: 'Output 高度', mode: 'working-tree', selector: '.gw-splitter-h', index: 1, output: true }
]
async function prepareSplit(test) {
  await open({ dir, mode: test.mode })
  await waitFor(() => test.mode === 'log' ? !!query('.gw-commit-row') : !!query('.gw-wt-commit'), `${test.name} 布局`)
  if (test.output) await click(button(/Output/))
  const node = all(test.selector)[test.index]
  assert.ok(node, `缺少分割条：${test.name}`)
  return node
}
async function drag(splitter) {
  const event = (type, x, y) => {
    const EventType = type.startsWith('pointer') ? window.PointerEvent : window.MouseEvent
    const result = new EventType(type, { bubbles: true, cancelable: true, button: 0, buttons: type.endsWith('up') ? 0 : 1, clientX: x, clientY: y, pointerId: 1 })
    if (result.pointerId === undefined) Object.defineProperty(result, 'pointerId', { value: 1 })
    return result
  }
  await act(async () => {
    splitter.dispatchEvent(event('pointerdown', 350, 350))
    splitter.dispatchEvent(event('mousedown', 350, 350))
    splitter.dispatchEvent(event('pointermove', 430, 430))
    window.dispatchEvent(event('mousemove', 430, 430))
    splitter.dispatchEvent(event('pointerup', 430, 430))
    window.dispatchEvent(event('mouseup', 430, 430))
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
assert.ok(selectedTab(tab(/提交图谱/)), '显式图谱模式不应被脏状态覆盖')
await open({ dir, mode: 'working-tree' })
draftMode = 'pending'
await click(button(/AI 起草/, commitPane()))
await click(button(/停止/, commitPane()))
assert.equal(last('cancel'), last('draft').opId)
await act(async () => { releaseDraft(ok({ message: '过期草稿', via: 'backend-cli', durationMs: 10, agentName: 'Git 助手' })) })
assert.notEqual(query('.gw-wt-commit textarea').value, '过期草稿')
draftMode = 'success'

await open({ dir, mode: 'integrations', focusTaskId: 'source', focusBranch: 'topic', focusFile: 'review.txt' })
assert.ok(selectedTab(tab(/集成分支审查/)))
await waitFor(() => last('diff')?.scope === 'range', '集成分支 Diff')
assert.deepEqual(last('diff'), { dir, scope: 'range', baseRef: head, targetRef: firstParent, file: 'review.txt' })
assert.match(host.textContent, /AD-42/)
await click(button(/合入当前分支/))
if (ui.getState().confirm) await confirm(false)
assert.deepEqual(last('merge'), { taskId: 'source', expectedSourceBranch: 'topic', expectedTargetBranch: 'main',
  expectedSourceSha: firstParent, expectedTargetSha: head, strategy: 'abort-on-conflict' })

const branchOpsBeforeDelete = count('branchOp')
await open({ dir, mode: 'integrations', focusTaskId: 'source', focusBranch: 'topic', focusFile: 'review.txt' })
await waitFor(() => !!query('.gw-review') && !!button(/删除分支/, query('.gw-review')), '集成分支审查渲染删除按钮')
await click(button(/删除分支/, query('.gw-review')))
const deleteRequest = await confirm()
assert.equal(deleteRequest.danger, true)
assert.match(deleteRequest.body, /2/)
await waitFor(() => count('branchOp') === branchOpsBeforeDelete + 1, '删除集成分支调用 branchOp')
assert.deepEqual(last('branchOp'), { dir, op: 'delete', name: 'topic', force: true, expectedHeadSha: head, expectedBranch: 'main' })

await context(treeItem(/topic/))
for (const label of [/打开原任务/, /复制分支名/, /删除分支 topic/]) menuItem(label)
await click(menuItem(/复制分支名/))
await waitFor(() => clipboard === 'topic', '复制集成分支名')

integration.worktreePath = '/worktrees/topic'
await open({ dir, mode: 'integrations', focusTaskId: 'source', focusBranch: 'topic' })
await waitFor(() => !!query('.gw-review'), '带工作树的集成分支渲染')
assert.ok(button(/查看工作树实时改动/, query('.gw-review')), '集成分支合并工作树后仍可查看实时改动')
const worktreeDelete = button(/删除分支/, query('.gw-review'))
assert.equal(worktreeDelete.disabled, true, '托管工作树检出时删除分支按钮必须禁用')
assert.match(worktreeDelete.title, /工作树/)
delete integration.worktreePath

status = { ...dirty, conflictKind: 'merge', conflictFiles: ['src/a.txt'] }
await open({ dir, mode: 'working-tree', focusFile: 'src/a.txt' })
assert.match(query('.gw-conflict').textContent, /merge.*a\.txt/)
await click(button(/采用己方/))
assert.deepEqual(last('adopt'), { dir, file: 'src/a.txt', side: 'ours', markResolved: true })
await click(button(/中止恢复/))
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
await click(button(/Output/))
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
await act(async () => { app.unmount() })
assert.equal(listeners.output.size, 0)
assert.equal(listeners.changed.size, 0)
window.close()
console.log('Git workbench smoke passed: parsers, graph, selection, menus, hunk actions, ownership, splits, workspaces and legacy behavior')
