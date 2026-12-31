import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const { window } = new JSDOM('<div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
for (const key of [
  'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement',
  'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage'
]) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = () => [{ width: 100, height: 24 }]

await build({
  stdin: {
    contents: `
      import './scripts/fixtures/ui-visual-bridge'
      export { act, createElement, Fragment } from 'react'
      export { createRoot } from 'react-dom/client'
      export { AgentsView } from './src/renderer/src/components/AgentsView'
      export { ConfirmHost } from './src/renderer/src/ui/Confirm'
    `,
    resolveDir: process.cwd(),
    loader: 'tsx'
  },
  outfile: 'out/smoke-ui-worker-tune.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react']
})

const { act, createElement, Fragment, createRoot, AgentsView, ConfirmHost } = await import('../out/smoke-ui-worker-tune.cjs')
const api = window.agentdeck.agents
const host = document.getElementById('app')
const query = (selector) => document.querySelector(selector)
const panel = () => query('.worker-tune')
const button = (label, scope = panel()) => [...scope.querySelectorAll('button')].find((node) => node.textContent === label)
const click = (node) => act(async () => {
  assert(node, '缺少点击目标')
  node.click()
})
const respond = (label) => click(button(label, query('.confirm-dialog')))
const save = () => button('确认保存')
const discard = () => button('放弃提案')
let root
async function mount() {
  root = createRoot(host)
  await act(async () => root.render(createElement(Fragment, null, createElement(AgentsView), createElement(ConfirmHost))))
}
const unmount = () => act(async () => root.unmount())
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

const prompt = '<img src=x onerror=alert(1)>\n' + '长文本'.repeat(500) + '结尾'
const proposal = {
  id: 'p1', baseVersion: 'original-v1', createdAt: 1700000000000,
  leaderId: 'lead', leaderName: '假领队', workerId: 'build', workerName: '实现工程师',
  taskId: 'task-123', reason: '核对边界 <b>原文</b>',
  changes: [
    { field: 'name', before: '实现工程师', after: '新名称' },
    { field: 'role', before: '开发', after: '测试' },
    { field: 'systemPrompt', before: '旧提示', after: prompt },
    { field: 'note', before: '', after: '新备注' },
    { field: 'thinking', before: 'low', after: 'high' }
  ]
}
const calls = []
let roster = await api.list()
let reads = 0
let failRoster = false
let genericSaves = 0
api.list = async () => {
  reads++
  if (failRoster) throw new Error('名册不可写')
  return roster
}
api.save = async () => { genericSaves++ }

try {
  await mount()
  assert.equal(panel(), null, '旧桥兼容')
  await unmount()

  let listener
  let proposals = [proposal]
  let list = async () => ({ ok: true, proposals })
  let saveResult = async () => ({ ok: false, error: '保存失败' })
  let discardResult = async () => ({ ok: false, error: '放弃失败' })
  api.listTuneProposals = () => list()
  api.onTuneProposalsChanged = (cb) => {
    assert.equal(listener, undefined)
    listener = cb
    return () => { listener = undefined }
  }
  api.saveTuneProposal = async (...args) => {
    calls.push(['save', ...args])
    return saveResult()
  }
  api.discardTuneProposal = async (...args) => {
    calls.push(['discard', ...args])
    return discardResult()
  }
  const changed = () => act(async () => listener())
  failRoster = true
  await mount()
  assert(save().disabled && discard().disabled, '名册不可写时禁止操作')
  assert.equal(calls.length, 0)
  await unmount()
  assert.equal(listener, undefined)

  failRoster = false
  const first = deferred()
  list = () => first.promise
  await mount()
  assert.equal(panel(), null)
  list = async () => ({ ok: true, proposals })
  await changed()
  await act(async () => first.resolve({ ok: true, proposals: [] }))
  for (const text of [
    '待确认 · 尚未生效', '本次会话的内存', '修订历史', proposal.workerName, proposal.leaderName,
    proposal.taskId, proposal.reason, new Date(proposal.createdAt).toLocaleString('zh-CN')
  ]) assert(panel().textContent.includes(text), text)
  assert.equal(query('.worker-tune details').open, false)
  await click(query('.worker-tune summary'))
  assert(query('.worker-tune details').open)
  assert.deepEqual([...panel().querySelectorAll('.worker-tune-field small')].map((n) => n.textContent),
    ['名称', '岗位', '系统提示词', '备注', '思考强度'])
  assert(panel().textContent.includes(prompt))
  assert.ok(panel().querySelector('img,b') === null, "panel().querySelector('img,b') 应为 null")
  assert(![...host.querySelectorAll('.tm-name')].some((n) => n.textContent === '新名称'))
  assert.equal(calls.length, 0)

  await click(save())
  await respond('取消')
  await click(discard())
  await respond('取消')
  await click(save())
  await changed()
  await respond('确认保存')
  assert.equal(calls.length, 0, '取消和过期确认均不提交')

  list = async () => { throw new Error('列表异常') }
  await changed()
  assert(panel().textContent.includes('列表异常'))
  assert(save().disabled && discard().disabled)
  list = async () => ({ ok: true, proposals })
  await click(button('重新加载'))
  await click(save())
  await respond('确认保存')
  assert(panel().textContent.includes('保存失败'))
  assert.deepEqual(calls, [['save', 'p1', 'original-v1']])

  const pending = deferred()
  const workerCard = [...host.querySelectorAll('.tm-card')].find((card) => card.textContent.includes(proposal.workerName))
  saveResult = () => pending.promise
  await act(async () => {
    save().click()
    save().click()
    discard().click()
  })
  await respond('确认保存')
  assert(save().disabled && discard().disabled)
  await click(workerCard)
  assert.equal(query('.as-studio.dialog'), null, '保存中禁止打开旧名册草稿')
  assert.equal(calls.length, 2)
  await act(async () => pending.resolve({ ok: false, stale: true, error: '基准冲突' }))
  await changed()
  assert(panel().textContent.includes('基准冲突'))
  assert(save().disabled && !discard().disabled)
  await click(save())
  assert.equal(calls.length, 2)

  await click(discard())
  await respond('放弃提案')
  assert(panel().textContent.includes('放弃失败'))
  assert(save().disabled)
  discardResult = async () => {
    proposals = []
    return { ok: true }
  }
  await click(discard())
  await respond('放弃提案')
  assert.equal(panel(), null)
  assert.deepEqual(calls.slice(2), [['discard', 'p1'], ['discard', 'p1']])

  proposals = [{ ...proposal, id: 'p2', baseVersion: 'v2' }]
  await changed()
  await click(workerCard)
  assert(query('.as-studio.dialog'))
  assert.equal(panel(), null)
  await changed()
  assert.equal(panel(), null)
  await click(query('.as-crumb button'))
  assert(panel())

  const previousReads = reads
  saveResult = async () => {
    proposals = []
    roster = roster.map((agent) => agent.id === 'build' ? { ...agent, name: '新名称' } : agent)
    return { ok: true, revisionId: 'rev-1' }
  }
  await click(save())
  await respond('确认保存')
  assert.deepEqual(calls.at(-1), ['save', 'p2', 'v2'])
  assert(reads > previousReads && host.textContent.includes('新名称'))
  assert.equal(panel(), null)
  assert.equal(genericSaves, 0)

  const late = deferred()
  list = () => late.promise
  await act(async () => { listener() })
  await unmount()
  assert.equal(listener, undefined)
  await act(async () => late.resolve({ ok: true, proposals: [proposal] }))
  assert.equal(host.textContent, '')
  console.log('smoke-ui-worker-tune OK')
} finally {
  window.close()
}
process.exit(0)
