import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out/smoke-ui-git-workbench.cjs')
const { window } = new JSDOM('<div id="app"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'KeyboardEvent']) globalThis[key] = window[key]
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.agentdeck = { agents: { list: async () => [{ id: 'ag_git', name: 'Git 助手' }, { id: 'ag_triage', name: '分诊' }, { id: 'dev', name: '开发' }] } }
await build({
  stdin: { resolveDir: root, contents: `
    export { act, createElement } from 'react'
    export { createRoot } from 'react-dom/client'
    export { ui } from './src/renderer/src/ui/interaction-center'
    export { GitWorkbenchView } from './src/renderer/src/components/git/GitWorkbenchView'
    export { GitDiffViewer } from './src/renderer/src/components/git/GitDiffViewer'
    export { buildSideBySideDiff, parsePorcelainV2Z, sanitizeGitOutput } from './src/shared/git-ui'
  ` },
  outfile, bundle: true, format: 'cjs', platform: 'node', jsx: 'automatic', packages: 'external'
})
const { act, createRoot, createElement, ui, GitWorkbenchView, GitDiffViewer, buildSideBySideDiff, parsePorcelainV2Z, sanitizeGitOutput } =
  (await import(pathToFileURL(outfile).href)).default

const diff = 'diff --git a/a b/a\r\n--- a/a\r\n+++ b/a\r\n@@ -3,3 +3,2 @@\r\n-old\r\n-removed\r\n+new\r\n same\r\n@@ -9 +8,2 @@\r\n same\r\n+added\r\n\\ No newline at end of file\r\n'
const rows = buildSideBySideDiff(diff)
assert.deepEqual(rows.map(row => [row.oldKind, row.newKind]), [
  ['empty', 'empty'], ['del', 'add'], ['del', 'empty'], ['ctx', 'ctx'], ['empty', 'empty'], ['ctx', 'ctx'], ['empty', 'add']
])
assert.equal(rows[3].oldNo, 5)
assert.equal(rows.at(-1).newNo, 9)
assert.equal(rows[1].newText, 'new')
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

const host = document.querySelector('#app')
const app = createRoot(host)
const query = selector => host.querySelector(selector)
const button = text => [...host.querySelectorAll('button')].find(node => node.textContent.includes(text) || node.title === text)
async function click(node) {
  assert.ok(node && !node.disabled, `未找到可用按钮：${node?.textContent}`)
  await act(async () => node.click())
}
async function input(node, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set.call(node, value)
    node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
}
const render = (component, props) => act(async () => app.render(createElement(component, props)))
const patch = { file: 'a.txt', diff, additions: 2, deletions: 2, binary: false, truncated: true, empty: false }
await render(GitDiffViewer, { data: patch })
assert.ok(query('[data-layout=split]'))
assert.match(host.textContent, /256 KB/)
await click(button('统一内联'))
assert.match(query('[data-layout=unified]').textContent, /-removed/)
await click(button('左右分栏'))
window.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }))
assert.equal(document.activeElement, query('input'))
await input(query('input'), 'same')
assert.match(host.textContent, /1\/2/)
await click(button('下一匹配'))
assert.match(host.textContent, /2\/2/)
await click(button('下一改动'))
assert.match(query('[data-current=true]').textContent, /@@ -3/)
await click(button('自动换行'))
assert.ok(query('[data-wrap=true]'))
await render(GitDiffViewer, { data: { ...patch, binary: true } })
assert.match(host.textContent, /二进制/)
await render(GitDiffViewer, { data: { ...patch, empty: true, diff: '' } })
assert.match(host.textContent, /没有可显示/)

const dir = '/repo'
const head = 'a'.repeat(40)
const source = 'b'.repeat(40)
const opened = []
const props = { recentWorkspaces: [dir], tasks: [{ workdir: '/task' }], onOpenTask: id => opened.push(id) }
await render(GitWorkbenchView, props)
assert.match(host.textContent, /重启/)
let status = { dir, repoDir: dir, branch: 'main', headSha: head, ownership: 'writable-main', activeTasks: [],
  branches: [{ name: 'main', current: true, ahead: 1, behind: 0 }], conflictFiles: [], ahead: 1, behind: 0,
  staged: [{ path: 'indexed.txt', staged: 'A' }], unstaged: [{ path: 'a.txt', unstaged: 'M' }], untracked: [{ path: 'b.txt', untracked: true }] }
const item = { taskTitle: '集成测试', issueIdentifier: 'AD-42', taskStatus: 'done', taskId: 'source', needsMerge: true,
  kind: 'integration', branch: 'topic', sourceSha: source, targetBranch: 'main', targetSha: head, aheadCount: 2,
  changedFiles: [{ status: 'M', path: 'review.txt' }] }
const ok = data => ({ ok: true, data })
const calls = []
const record = (name, result) => async input => { calls.push([name, input]); return ok(result) }
const last = name => calls.findLast(call => call[0] === name)?.[1]
const listeners = {}
const subscribe = name => listener => { listeners[name] = listener; return () => { delete listeners[name] } }
let releaseDraft, releaseDiff
let mergeCode = 'stale-ref'
let reads = 0
const api = window.agentdeck.gitUi = {
  repos: record('repos', [{ repoDir: dir, name: 'Repo', isRepo: true }]),
  status: async () => { reads++; return ok(status) },
  integrations: async () => ok({ items: [item], mainDirty: false }),
  outputList: async () => ok([]), onOutput: subscribe('output'), onChanged: subscribe('changed'),
  diff: async request => { calls.push(['diff', request]); return ok({ ...patch, file: request.file }) },
  stage: record('stage', {}), unstage: record('unstage', {}), discard: record('discard', { restoredCount: 1, backupPath: 'backup.patch' }),
  commit: record('commit', { shortSha: 'abc', summary: 'new' }), sync: record('sync', { summary: 'synced' }),
  aiCommitMsg: input => new Promise(resolve => { calls.push(['draft', input]); releaseDraft = resolve }),
  cancelOp: record('cancel', {}), openBackupsDir: record('backups', {}),
  conflictResolveSide: record('adopt', {}), conflictAbort: record('abort', { message: '恢复' }),
  dispatchAgent: record('dispatch', { taskId: 'new-task', title: '智能审查' }),
  mergeIntegration: async input => {
    calls.push(['merge', input])
    if (input.strategy === 'keep-conflict-for-agent') {
      status = { ...status, conflictKind: 'merge', conflictFiles: ['a.txt'] }
      return ok({ conflict: true, keptConflictForAgent: true, conflictFiles: ['a.txt'], dispatchedTaskId: 'resolver', dispatchedTaskTitle: '处理冲突' })
    }
    return { ok: false, code: mergeCode, error: mergeCode, conflictFiles: mergeCode === 'conflict' ? ['a.txt'] : undefined }
  }
}
const refresh = () => act(async () => listeners.changed({ repoDir: dir }))
await render(GitWorkbenchView, props)
assert.deepEqual(last('repos'), [dir, '/task'])
assert.equal(query('[aria-label="执行 Agent"]').options.length, 2)
await input(query('[aria-label="执行 Agent"]'), 'dev')
await click(button('全部暂存'))
assert.deepEqual(last('stage'), { dir, expectedHeadSha: head, files: ['a.txt', 'b.txt'] })
await click(button('全部取消暂存'))
assert.deepEqual(last('unstage').files, ['indexed.txt'])
await click(query('[aria-label="丢弃 b.txt"]'))
assert.equal(ui.getState().confirm.danger, true)
assert.equal(last('discard'), undefined)
await act(async () => ui.confirmHost.respond(true))
assert.equal(last('discard').includeUntracked, true)
assert.match(ui.getState().toasts.at(-1).text, /backup.patch/)
await click(button('AI 起草'))
await click(button('停止'))
assert.equal(last('cancel'), last('draft').opId)
await act(async () => releaseDraft(ok({ message: '过期' })))
assert.equal(query('textarea').value, '')
await click(button('AI 起草'))
await act(async () => releaseDraft(ok({ message: '提交草稿' })))
await act(async () => query('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })))
assert.equal(last('commit').message, '提交草稿')
await click(button('让 Agent 审查'))
assert.equal(last('dispatch').agentId, 'dev')
assert.equal(opened.at(-1), 'new-task')
await click(button('Push'))
assert.equal(last('sync').setUpstream, true)
await input(query('[aria-label="Pull 策略"]'), 'rebase')
await click(button('Pull'))
assert.equal(last('sync').pullMode, 'rebase')
let finishSync
api.sync = input => new Promise(resolve => { calls.push(['sync', input]); finishSync = resolve })
await click(button('Fetch'))
await click(button('取消'))
assert.equal(last('cancel'), last('sync').opId)
await act(async () => finishSync({ ok: false, code: 'cancelled', error: 'cancelled' }))
assert.equal(button('Fetch').disabled, false)
const now = Date.now
try {
  const later = now() + 3500
  Date.now = () => later
  const beforeFocus = reads
  await act(async () => { window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('focus')) })
  assert.equal(reads, beforeFocus + 1)
} finally { Date.now = now }

const originalDiff = api.diff
api.diff = request => request.file === 'b.txt' ? new Promise(resolve => { releaseDiff = resolve }) : originalDiff(request)
await click(button('b.txt'))
assert.equal(query('.gw-path[title="b.txt"]').getAttribute('aria-pressed'), 'true')
assert.equal(query('.gw-path[title="a.txt"]').getAttribute('aria-pressed'), 'false')
await click(button('indexed.txt'))
await act(async () => releaseDiff(ok({ ...patch, file: 'b.txt' })))
assert.equal(query('.gw-diffbar strong').textContent, 'indexed.txt')
api.diff = originalDiff
for (const ownership of ['readonly-managed', 'locked-by-task']) {
  status = { ...status, ownership, readOnlyReason: '保护原因', activeTasks: [{ taskId: 'active', title: '正在运行', status: 'running' }] }
  await refresh()
  assert.match(host.textContent, /保护原因.*正在运行/)
  for (const label of ['Fetch', 'Pull', 'Push', '全部暂存', '全部取消暂存', 'AI 起草', '让 Agent 按逻辑']) assert.ok(button(label).disabled, label)
  assert.ok(query('textarea').disabled)
}
status = { ...status, ownership: 'writable-main', activeTasks: [], readOnlyReason: undefined }
await refresh()
const target = { dir, mode: 'integrations', focusTaskId: 'source', focusBranch: 'topic', focusFile: 'review.txt' }
await act(async () => ui.openGit(target))
assert.match(query('.gw-review').textContent, /AD-42.*只读托管/)
assert.deepEqual(last('diff'), { dir, file: 'review.txt', scope: 'range', baseRef: head, targetRef: source })
const before = reads
await click(button('合入当前分支'))
assert.ok(reads > before)
assert.equal(query('.gw-review .gw-path').getAttribute('aria-pressed'), 'true')
assert.deepEqual(last('merge'), { taskId: 'source', expectedSourceBranch: 'topic', expectedTargetBranch: 'main', expectedSourceSha: source, expectedTargetSha: head, strategy: 'abort-on-conflict' })
mergeCode = 'dirty-worktree'
await click(button('合入当前分支'))
await click(button('去工作区提交清理'))
assert.equal(query('.gw-workspace').hidden, false)
mergeCode = 'conflict'
await act(async () => ui.openGit(target))
await click(button('合入当前分支'))
assert.match(query('.gw-review').textContent, /a.txt/)
await input(query('.gw-review [aria-label="执行 Agent"]'), 'dev')
await click(button('保留冲突并派 Agent'))
assert.equal(last('merge').conflictAgentId, 'dev')
assert.equal(last('dispatch').action, 'review-changes')
assert.equal(opened.at(-1), 'resolver')
assert.match(ui.getState().toasts.at(-1).text, /处理冲突/)
await act(async () => ui.openGit({ dir, mode: 'working-tree', focusFile: 'a.txt' }))
assert.match(query('.gw-conflict').textContent, /merge.*a.txt/)
assert.equal(query('.gw-workspace').hidden, false)
await click(button('采用己方'))
assert.deepEqual(last('adopt'), { dir, file: 'a.txt', side: 'ours', markResolved: true })
await click(button('中止恢复'))
assert.equal(ui.getState().confirm.danger, true)
await act(async () => ui.confirmHost.respond(true))
assert.equal(last('abort').kind, 'merge')
const entry = { repoDir: dir, id: '2', ts: 2, cmd: 'git status', ok: true, durationMs: 12, stdout: 'hello', stderr: 'Authorization: Basic secret' }
await act(async () => { listeners.output(entry); listeners.output({ ...entry, id: '1', ts: 1, cmd: 'git diff' }) })
assert.match(query('.gw-output').textContent, /git status.*12 ms/)
await click(button('Output'))
assert.doesNotMatch(query('.gw-output').textContent, /secret/)
assert.match(query('.gw-output details').textContent, /hello/)
await click(button('打开备份补丁目录'))
assert.equal(last('backups'), dir)
let releaseStatus
api.status = repo => repo === '/slow' ? new Promise(resolve => { releaseStatus = resolve }) : Promise.resolve(ok(status))
await act(async () => ui.openGit({ dir: '/slow' }))
await act(async () => ui.openGit({ dir, mode: 'working-tree', focusFile: 'indexed.txt' }))
await act(async () => releaseStatus(ok({ ...status, branch: 'obsolete' })))
assert.equal(query('.gw-head strong').textContent, 'main')
assert.equal(last('diff').file, 'indexed.txt')
await act(async () => app.unmount())
assert.deepEqual(listeners, {})
window.close()
console.log('Git workbench smoke passed: parsers, diff, ownership, commit, cancellation, dispatch, merge, conflict, output, legacy preload')
