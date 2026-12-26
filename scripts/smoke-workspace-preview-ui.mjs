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
const metas = new Map()
window.agentdeck = { workspace: { readFile: (_dir, name) => new Promise((resolve) => pending.set(name, resolve)), listEntries: (dir, subdir) => new Promise((resolve) => lists.set(`${dir}:${subdir}`, resolve)), previewMeta: (dir, file) => Promise.resolve(metas.get(`${dir}:${file}`) ?? null) } }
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
  "export { MarkdownPreviewPane } from './src/renderer/src/ui/preview/MarkdownPreviewPane'",
  "export { JsonTreePane } from './src/renderer/src/ui/preview/DataPreviewPane'",
  "export { previewDirectory } from './src/renderer/src/ui/openWorkspacePreview'",
  "export { ui } from './src/renderer/src/ui/interaction-center'"
].join('\n'), resolveDir: root, loader: 'tsx' }, outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'], logLevel: 'silent' })
const { act, createElement, createRoot, WorkspacePreview, FilesPane, MarkdownPreviewPane, JsonTreePane, ui, previewDirectory } = await import(pathToFileURL(outfile).href)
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
await act(async () => { lists.get('new:')({ ok: true, entries: [{ name: 'new.txt', kind: 'file' }], truncated: true }); await Promise.resolve() })
assert.equal(host.textContent.includes('new.txt'), true)
assert.equal(host.textContent.includes('仅显示前 500 项'), true, '目录截断在末尾有提示（#12）')
await act(async () => { host.querySelector('.files-file').dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
const entry = ui.getState().docks.root.items[0]
assert.equal(entry.kind, 'preview')
assert.equal(entry.payload.path, 'new.txt')
assert.equal(entry.payload.workdir, 'new')
assert.equal('content' in entry.payload, false)
await act(async () => app2.unmount())

// —— Markdown 预览：图片双重编码（#1）、本地链接（#2）、标题锚点与目录一一对应（#3）、JSON BOM（#4）——
window.__scrolls = []
window.Element.prototype.scrollTo = function scrollTo(options) { window.__scrolls.push(options) }
const mdApp = createRoot(host)
const mdContent = [
  '# 中文标题',
  '',
  '![截图](a%20b.png)',
  '',
  '![编码](%E5%9B%BE.png)',
  '',
  '[说明](guide.md#L12)',
  '',
  '[官网](https://example.com)',
  '',
  '[回跳](#中文标题)',
  '',
  '[越界](../../outside.md)',
  '',
  'Setext 章节',
  '==============',
  '',
  '> # 引用标题',
  ''
].join('\n')
await act(async () => {
  mdApp.render(createElement(MarkdownPreviewPane, {
    content: mdContent,
    filePath: 'docs/readme.md',
    baseUrl: 'http://127.0.0.1:418/w/tok/',
    workdir: 'root',
    taskId: 'task',
    dockRootId: 'root'
  }))
})
await act(async () => { await new Promise((done) => setTimeout(done, 30)) })
const imgSrcs = [...host.querySelectorAll('.pv-md-img')].map((img) => img.getAttribute('src'))
assert.equal(imgSrcs[0], 'http://127.0.0.1:418/w/tok/docs/a%20b.png', '空格文件名不再双重编码（#1，修复前是 a%2520b.png）')
assert.equal(imgSrcs[1], 'http://127.0.0.1:418/w/tok/docs/%E5%9B%BE.png', '百分号编码文件名解码后再定位（#1）')
const resourceButtons = [...host.querySelectorAll('button.chat-resource')]
assert.equal(resourceButtons.length >= 1, true, '本地相对链接核实后变成可点链接（#2）')
assert.equal(
  resourceButtons.some((b) => (b.getAttribute('title') || '').includes('guide.md') && (b.getAttribute('title') || '').includes('第 12 行')),
  true,
  '链接保留 #L12 行号（#2）'
)
const webLink = [...host.querySelectorAll('a')].find((a) => a.getAttribute('href') === 'https://example.com')
assert.equal(webLink?.getAttribute('target'), '_blank', 'http 链接维持外开（#2）')
const outsideLink = [...host.querySelectorAll('a, button')].find((el) => el.textContent === '越界')
assert.equal(outsideLink, undefined, '越出工作区的链接不渲染成链接（#2）')
const article = host.querySelector('.pv-md-article')
const articleHeadings = [...article.querySelectorAll('h1, h2, h3, h4')]
assert.equal(articleHeadings.length, 3, 'Setext 与引用块标题渲染为标题')
assert.equal(articleHeadings.every((h) => h.id), true, '每个标题都有锚点 id（#3）')
assert.equal(document.getElementById('中文标题')?.tagName, 'H1', '中文标题锚点 id 可用（#3）')
const tocItems = [...host.querySelectorAll('.pv-md-toc-item')]
assert.equal(tocItems.length, 3, '目录与实际渲染标题一一对应（#3，修复前只认出 1 个 ATX 标题）')
assert.deepEqual(tocItems.map((b) => b.textContent), articleHeadings.map((h) => h.textContent), '目录条目顺序与页面标题一致（#3）')
const beforeScrolls = window.__scrolls.length
await act(async () => { tocItems[2].dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
assert.equal(window.__scrolls.length, beforeScrolls + 1, '点目录只滚动预览文章区（#3）')
const anchorLink = [...host.querySelectorAll('a')].find((a) => (a.getAttribute('href') || '').startsWith('#'))
assert.ok(anchorLink, '文档内锚点渲染为链接（#3）')
const hrefBefore = window.location.href
await act(async () => { anchorLink.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
assert.equal(window.location.href, hrefBefore, '点锚点不改变主窗口地址（#3）')
assert.equal(window.__scrolls.length > beforeScrolls + 1, true, '点锚点滚动预览区到对应标题（中文锚点按 CommonMark 百分号编码也能命中）（#3）')
// 刷新计数传给 Markdown 内图片：地址带 ?v=N（#8）
await act(async () => {
  mdApp.render(createElement(MarkdownPreviewPane, {
    content: '![截图](a%20b.png)',
    filePath: 'docs/readme.md',
    baseUrl: 'http://127.0.0.1:418/w/tok/',
    refreshKey: 3
  }))
})
await act(async () => { await new Promise((done) => setTimeout(done, 30)) })
assert.equal(
  host.querySelector('.pv-md-img')?.getAttribute('src'),
  'http://127.0.0.1:418/w/tok/docs/a%20b.png?v=3',
  'Markdown 内图片地址随刷新次数变化（#8）'
)
await act(async () => mdApp.unmount())

// —— JSON / JSONL 带 UTF-8 BOM 不再报解析失败（#4）——
const jsonApp = createRoot(host)
await act(async () => { jsonApp.render(createElement(JsonTreePane, { content: '\uFEFF{"name":"deck","n":1}', size: 20 })) })
assert.equal(host.querySelector('.pv-json-tree')?.textContent?.includes('deck'), true, '带 BOM 的 JSON 正常渲染结构树（#4）')
await act(async () => { jsonApp.render(createElement(JsonTreePane, { content: '\uFEFF{"n":1}\n{"n":2}\n', isJsonl: true, size: 22 })) })
assert.match(host.textContent, /JSONL 记录树 · 2 个顶层项/, '带 BOM 的 JSONL 逐行解析正常（#4）')
await act(async () => jsonApp.unmount())

// —— WorkspacePreview：带行号打开直接进源码（#7）；刷新保留用户所选模式（#6，走 previewMeta 主链路）——
const app3 = createRoot(host)
const renderFull = (props) => act(async () => { app3.render(createElement(WorkspacePreview, { workdir: 'root', ...props })) })
const mdFile = '# 标题\n\n正文一行\n\n第二段\n'
metas.set('root:doc2.md', { ok: true, path: 'doc2.md', name: 'doc2.md', ext: 'md', size: mdFile.length, category: 'markdown' })
await renderFull({ path: 'doc.md', line: 3 })
await act(async () => { pending.get('doc.md')({ ok: true, path: 'doc.md', content: mdFile }); await Promise.resolve() })
assert.notEqual(host.querySelector('.code-viewer'), null, '带行号打开 Markdown 直接进源码视图（#7）')
const backToPreview = [...host.querySelectorAll('.pv-seg button')].find((b) => b.textContent === '阅读')
await act(async () => { backToPreview.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
await act(async () => { await new Promise((done) => setTimeout(done, 10)) })
assert.notEqual(host.querySelector('.pv-md-root'), null, '用户仍可切回预览模式（#7）')
await renderFull({ path: 'doc2.md' })
await act(async () => { pending.get('doc2.md')({ ok: true, path: 'doc2.md', content: mdFile }); await Promise.resolve() })
assert.notEqual(host.querySelector('.pv-md-root'), null, '不带行号仍默认预览模式')
const sourceBtn = [...host.querySelectorAll('.pv-seg button')].find((b) => b.textContent === '源码')
await act(async () => { sourceBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
await act(async () => { await new Promise((done) => setTimeout(done, 10)) })
assert.notEqual(host.querySelector('.code-viewer'), null, '手动切到源码视图')
await act(async () => { host.querySelector('[aria-label="刷新"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
await act(async () => { pending.get('doc2.md')({ ok: true, path: 'doc2.md', content: mdFile }); await Promise.resolve() })
assert.notEqual(host.querySelector('.code-viewer'), null, '刷新后保留用户所选的源码模式（#6，修复前会被重置回预览）')
await act(async () => app3.unmount())
dom.window.close()
console.log('workspace preview UI smoke passed')
