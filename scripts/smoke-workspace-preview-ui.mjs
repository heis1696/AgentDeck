import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<div id="app"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
globalThis.window = window
for (const key of ['document', 'HTMLElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage']) globalThis[key] = window[key]
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const pending = new Map()
const lists = new Map()
window.agentdeck = { workspace: { readFile: (_dir, name) => new Promise((resolve) => pending.set(name, resolve)), listEntries: (dir, subdir) => new Promise((resolve) => lists.set(`${dir}:${subdir}`, resolve)) } }
const revoked = []
let next = 0
URL.createObjectURL = () => `blob:test-${++next}`
URL.revokeObjectURL = (url) => revoked.push(url)
const outfile = path.join(root, 'out/smoke-workspace-preview-ui.cjs')
await build({ stdin: { contents: [
  "export { act, createElement } from 'react'",
  "export { createRoot } from 'react-dom/client'",
  "export { WorkspacePreview } from './src/renderer/src/ui/WorkspacePreview'",
  "export { FilesPane } from './src/renderer/src/components/task/FilesPane'",
  "export { previewDirectory } from './src/renderer/src/ui/openWorkspacePreview'",
  "export { ui } from './src/renderer/src/ui/interaction-center'"
].join('\n'), resolveDir: root, loader: 'tsx' }, outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'], logLevel: 'silent' })
const { act, createElement, createRoot, WorkspacePreview, FilesPane, ui, previewDirectory } = await import(pathToFileURL(outfile).href)
for (const cleanupStatus of ['active', 'pooled', 'removed', 'retained']) {
  const task = { workdir: 'worker', worktree: { path: 'worker', repoDir: 'repo', cleanupStatus } }
  assert.equal(previewDirectory(task), ['pooled', 'removed'].includes(cleanupStatus) ? 'repo' : 'worker')
}
const host = document.getElementById('app')
const app = createRoot(host)
const render = (name) => act(async () => { app.render(createElement(WorkspacePreview, { workdir: 'root', path: name })) })
const image = (name) => ({ ok: true, path: name, size: 8, image: { mime: 'image/png', base64: 'iVBORw0KGgo=' } })
await render('a.png')
await render('b.png')
await act(async () => { pending.get('a.png')(image('a.png')); await Promise.resolve() })
assert.equal(host.querySelector('img'), null, '旧请求不覆盖新预览')
await act(async () => { pending.get('b.png')(image('b.png')); await Promise.resolve() })
assert.equal(host.querySelector('img')?.getAttribute('src'), 'blob:test-1')
await render('c.png')
assert.deepEqual(revoked, ['blob:test-1'], '切换释放图片')
await act(async () => { pending.get('c.png')(image('c.png')); await Promise.resolve() })
const zoom = host.querySelector('[aria-label="放大图片"]')
await act(async () => { zoom.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
assert.match(host.textContent, /125%/)
await act(async () => app.unmount())
assert.deepEqual(revoked, ['blob:test-1', 'blob:test-2'], '关闭释放图片')
const app2 = createRoot(host)
const tree = (dir) => act(async () => { app2.render(createElement(FilesPane, { taskId: 'task', workdir: dir, dockRootId: 'root' })) })
await tree('old')
await tree('new')
await act(async () => { lists.get('old:')({ ok: true, entries: [{ name: 'old.txt', kind: 'file' }] }); await Promise.resolve() })
assert.equal(host.textContent.includes('old.txt'), false)
await act(async () => { lists.get('new:')({ ok: true, entries: [{ name: 'new.txt', kind: 'file' }] }); await Promise.resolve() })
assert.equal(host.textContent.includes('new.txt'), true)
await act(async () => { host.querySelector('.files-file').dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
const entry = ui.getState().docks.root.items[0]
assert.equal(entry.kind, 'preview')
assert.equal(entry.payload.path, 'new.txt')
assert.equal(entry.payload.workdir, 'new')
assert.equal('content' in entry.payload, false)
await act(async () => app2.unmount())
dom.window.close()
console.log('workspace preview UI smoke passed')
