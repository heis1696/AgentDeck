// 真实 App、设置读写和新建表单，运行时、任务与目录选择使用隔离的本地夹具。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-onboarding-'))
const bundle = async (entry, name, plugins) => {
  const outfile = path.join(root, 'out', 'smoke-onboarding-' + name + '.cjs')
  await build({
    entryPoints: [path.join(root, entry)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18',
    jsx: 'automatic', external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'], plugins
  })
  return import(pathToFileURL(outfile).href)
}
async function check() {
  const { loadSettings, saveSettings } = await bundle('src/main/settings.ts', 'settings', [{
    name: 'user-data', setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'test' }))
      b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export const app = {getPath:()=>' + JSON.stringify(temp) + '}' }))
    }
  }])
  const fresh = loadSettings()
  assert.equal(fresh.onboarding?.status, 'pending')
  const file = path.join(temp, 'settings.json')
  for (const raw of ['{}', '{', '{"onboarding":{"status":"pending","version":0}}']) {
    fs.writeFileSync(file, raw)
    assert.equal(loadSettings().onboarding, undefined)
  }
  saveSettings(fresh)
  const { window } = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost', pretendToBeVisual: true })
  globalThis.window = window
  for (const key of ['document','HTMLElement','HTMLInputElement','HTMLTextAreaElement','HTMLSelectElement','HTMLButtonElement','Node','Element','Event','MouseEvent','KeyboardEvent','FocusEvent','localStorage']) globalThis[key] = window[key]
  for (const key of ['getComputedStyle','requestAnimationFrame','cancelAnimationFrame']) globalThis[key] = window[key].bind(window)
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver = window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  window.Element.prototype.scrollIntoView = () => {}
  window.Element.prototype.getClientRects = () => [{ width: 250, height: 24 }]
  const { act, createElement, createRoot, App, ui, getDraftBridge } = await bundle('scripts/fixtures/ui-batch-a-harness.tsx', 'app', [{
    name: 'shiki', setup(b) { b.onResolve({ filter: /^shiki(\/|$)/ }, () => ({ path: path.join(root, 'scripts/fixtures/shiki-stub.ts') })) }
  }])
  const api = window.agentdeck
  const mock = getDraftBridge()
  api.settings.get = async () => loadSettings()
  api.settings.set = async (patch) => saveSettings({ ...loadSettings(), ...patch })
  const agents = mock.store.agents
  agents[1].backend = 'claude'
  agents[2].backend = 'claude'
  agents[2].disabled = true
  agents[3].backend = 'codex'
  const online = ['claude', 'codex']
  api.runtimes.snapshot = async () => ['zcode', 'claude', 'codex'].map((backend) => ({
    backend, id: backend, label: backend, health: online.includes(backend) ? 'online' : 'offline', detail: ''
  }))
  const created = []
  const create = api.issues.create
  api.issues.create = async (input) => { created.push(input); return create(input) }
  api.pickDir = async () => 'D:/sample'
  const container = document.getElementById('root')
  const q = (selector) => container.querySelector(selector)
  const all = (selector) => [...container.querySelectorAll(selector)]
  const wait = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms))
  const settle = () => act(async () => { await wait() })
  const click = async (node) => {
    assert.ok(node, '目标按钮存在')
    await act(async () => { node.click(); await wait() })
    await settle()
  }
  const key = (key, opts = {}) => act(async () => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts }))
    await wait()
  })
  const step = (i) => click(all('.ob-stepper button')[i])
  const next = () => click(q('.ob-action-dock .primary'))
  const open = () => click(all('.view-header button').find((el) => el.textContent.includes('新手引导')))
  let app
  const start = async () => {
    if (app) await act(async () => { app.unmount() })
    ui.reset()
    app = createRoot(container)
    await act(async () => { app.render(createElement(App)) })
    await settle()
    await settle()
  }
  const splash = document.createElement('div')
  splash.id = 'splash'
  document.body.appendChild(splash)
  await start()
  assert.ok(!q('.ob-backdrop'), '片头未摘除时不打开')
  await act(async () => { await wait(770) })
  await settle()
  assert.ok(q('.ob-step-welcome'), '全新用户首启')
  await key('ArrowRight', { isComposing: true })
  assert.ok(q('.ob-step-welcome'), '输入法上屏不推进')
  await key('ArrowRight')
  await click(all('.ob-ap-skin-tile')[2])
  assert.equal(loadSettings().skin, 'aurora')
  await next()
  await next()
  assert.match(q('.ob-group').textContent, /甲队长/)
  assert.ok(!q('.ob-eng-grid').textContent.includes('乙队长'))
  await next()
  await key('Escape')
  assert.equal(loadSettings().onboarding.status, 'skipped')
  await start()
  assert.ok(!q('.ob-backdrop') && q('.ob-checklist'), '跳过后重启只展示进度')
  assert.match(q('.ob-checklist').textContent, /3\/4/)
  await click(q('.ob-checklist .icon-btn'))
  await start()
  assert.ok(!q('.ob-checklist'))
  console.log('PASS 首次安装、旧设置和损坏文件、片头、键盘、主题持久化、离线避让、跳过与进度收起')

  online.length = 0
  await open()
  await step(4)
  await click(q('.ob-tpl-btn'))
  await next()
  assert.ok(q('.ob-step-engines') && !q('.qc-dialog'), '全离线时返回引擎页')
  assert.equal(created.length, 0)
  await key('Escape')
  online.push('claude', 'codex')
  await act(async () => { ui.quickCreate.open() })
  await settle()
  const original = q('.qc-dialog .workspace-prompt')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set.call(original,'保留我的草稿')
    original.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await key('Escape')
  agents[1].thinking = 'auto'
  api.triage = { assess: async () => { throw new Error('unexpected assessment') }, cancel: async () => ({ ok: true }) }
  await open()
  await step(4)
  await click(q('.ob-tpl-btn'))
  const triagePrompt = q('.ob-cockpit-prompt').value
  await next()
  await click(q('.qc-submit-btn'))
  assert.ok(q('.triage-bar') && !q('.qc-overlay'), '分诊接手时关闭首单弹窗')
  await click(q('.triage-close'))
  assert.equal(created.length, 0)
  assert.equal(q('.qc-dialog .workspace-prompt')?.value, triagePrompt, '取消分诊后恢复首单')
  await key('Escape')
  delete agents[1].thinking
  for (const mode of [1, 2, 3, 0]) {
    await open()
    await step(4)
    await click(q('.ob-pane-left .ctrl-label button'))
    await click(all('.ob-cockpit-modes button')[mode])
    await click(q('.ob-tpl-btn'))
    const text = q('.ob-cockpit-prompt').value
    const goal = q('.ob-cockpit-goal textarea')?.value
    await next()
    assert.equal(created.length, 0, '确认前不建单')
    assert.equal(q(mode === 3 ? '.qc-dialog .mc-idea' : '.qc-dialog .workspace-prompt').value, text)
    if (mode === 1) assert.equal(all('.qc-mini-pill').find((el) => el.textContent.includes('持续施工')).getAttribute('aria-pressed'), 'true')
    if (mode === 2) assert.equal(q('.qc-mode-panel textarea').value, goal)
    if (mode === 0) break
    await key('Escape')
  }
  await click(q('.qc-actions button'))
  assert.equal(created.length, 1)
  assert.equal(created[0].agentId, 'agent_c1')
  assert.equal(created[0].startNow, false)
  assert.equal(created[0].workdir, 'D:/sample')
  await settle()
  assert.ok(loadSettings().onboarding.completedSteps.includes('launchpad'), '创建成功后记为首单完成')
  await act(async () => { ui.navigate('board'); ui.quickCreate.open() })
  await settle()
  assert.equal(q('.qc-dialog .workspace-prompt').value, '保留我的草稿')
  await key('Escape')
  assert.equal(loadSettings().onboarding.status,'completed')
  await start()
  assert.ok(!q('.ob-backdrop'), '完成后重启不打开')
  saveSettings(fresh)
  await start()
  assert.ok(!q('.ob-backdrop'), '有历史记录不打开')
  assert.equal(loadSettings().onboarding.checklistDismissed, true)
  await act(async () => { ui.openSettings('general') })
  await settle()
  await click(all('.settings-card button').find((el) => el.textContent.includes('重新打开新手引导')))
  assert.ok(q('.ob-step-welcome'), '设置可手动重开')
  await key('Escape')
  assert.equal(loadSettings().onboarding.status, 'completed')
  console.log('PASS 全离线拦截、分诊取消、四种首单表单、原草稿保留、确认后只创建一次、历史放行与设置重开')
  await act(async () => { app.unmount() })
  window.close()
}
let status = 0
try { await check() } catch (error) { console.error(error); status = 1 }
finally { fs.rmSync(temp, { recursive: true, force: true }) }
process.exit(status)
