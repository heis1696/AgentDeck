import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { account, deferred, epoch, permission, question } from './fixtures/edge-bar/data.mjs'

const root = path.resolve(import.meta.dirname, '..')
const html = await fs.readFile(path.join(root, 'src/renderer/index.html'), 'utf8')
const widget = await fs.readFile(path.join(root, 'src/renderer/widget.html'), 'utf8')
const makeDOM = (mode, source = widget) => new JSDOM(source, {
  url: `http://localhost/?window=${mode}`, pretendToBeVisual: true, runScripts: 'outside-only'
})
const dom = makeDOM('edge-bar')
const { window } = dom
const clock = Date.now
let now = epoch

async function smoke() {
  assert.match(html, /src="\/src\/desktop\.tsx"/)
  assert.match(widget, /src="\/src\/main\.tsx"/)
  for (const source of [html, widget]) for (const mode of ['quota-widget', 'edge-bar']) {
    const page = makeDOM(mode, source)
    try {
      page.window.matchMedia = () => { throw new Error('小窗不应启动 splash 播放逻辑') }
      for (const script of page.window.document.querySelectorAll('script:not([src])')) page.window.eval(script.textContent)
      assert.ok(page.window.document.querySelector('#splash') === null, "page.window.document.querySelector('#splash') 应为 null")
      assert.ok(page.window.document.documentElement.classList.contains(`is-${mode}`))
    } finally {
      page.window.close()
    }
  }

  for (const key of ['document', 'HTMLElement', 'Node', 'Element', 'Event', 'MouseEvent', 'localStorage']) globalThis[key] = window[key]
  globalThis.window = window
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  for (const script of document.querySelectorAll('script:not([src])')) window.eval(script.textContent)
  globalThis.fetch = window.fetch = () => { throw new Error('smoke must stay offline') }
  Date.now = () => now
  const clockCallbacks = new Map()
  let nextTimer = 0
  window.setInterval = (callback) => { clockCallbacks.set(++nextTimer, callback); return nextTimer }
  window.clearInterval = (id) => clockCallbacks.delete(id)

  const initial = deferred(), initialAccounts = deferred(), initialTiers = deferred()
  const listeners = new Set(), quotaListeners = new Set()
  const replies = [], answers = [], opened = [], seen = [], toggles = []
  let readSnapshot = () => initial.promise
  let permissionReply = () => Promise.resolve({ ok: true })
  let questionReply = () => Promise.resolve({ ok: true })
  let listCalls = 0
  window.agentdeck = {
    attention: {
      onSnapshot: (cb) => { listeners.add(cb); return () => listeners.delete(cb) },
      snapshot: () => { assert.ok(listeners.size); return readSnapshot() },
      setExpanded: async (value) => { toggles.push(value) },
      openTask: async (id) => { opened.push(id) },
      markSeen: async (key) => { seen.push(key) }
    },
    subscriptions: {
      onUpdated: (cb) => { quotaListeners.add(cb); return () => quotaListeners.delete(cb) },
      list: () => { assert.ok(quotaListeners.size); listCalls++; return initialAccounts.promise },
      getAlertTiers: () => initialTiers.promise
    },
    tasks: {
      respondPermission: (reply) => { replies.push(reply); return permissionReply() },
      answerQuestion: (task, input) => { answers.push([task, input]); return questionReply() }
    }
  }
  const outfile = path.join(root, 'out/smoke-ui-edge-bar.cjs')
  const { metafile } = await build({
    metafile: true,
    absWorkingDir: root, entryPoints: ['src/renderer/src/main.tsx'], outfile,
    bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic',
    loader: { '.css': 'empty' },
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
    plugins: [{
      name: 'assert-isolated-renderer',
      setup(build) {
        build.onResolve({ filter: /^\.\/(App|components\/usage\/QuotaWidgetApp)$/ }, ({ path }) => ({ path, namespace: 'unexpected-app' }))
        build.onLoad({ filter: /.*/, namespace: 'unexpected-app' }, () => ({
          contents: `function unexpected() { throw new Error('edge bar mounted another window') }
            export { unexpected as App, unexpected as QuotaWidgetApp }`
        }))
      }
    }]
  })

  assert.ok(!Object.keys(metafile.inputs).some(file => /(?:^|\/)App(?:\.tsx)?$/.test(file)), 'widget must not load the desktop App')
  const host = document.getElementById('root')
  const find = (selector) => host.querySelector(selector)
  const button = (text) => [...host.querySelectorAll('button')].find((item) => item.textContent.trim() === text)
  const click = (node) => act(async () => { assert.ok(node, 'target button exists'); node.click() })
  const choose = (title) => click([...host.querySelectorAll('.edge-row strong')].find((row) => row.textContent === title)?.closest('button'))
  const label = () => find('.edge-card')?.getAttribute('aria-label')
  const control = () => find('.edge-toggle')
  const assertNoInputs = () => assert.equal(find('input, textarea, select, [contenteditable]'), null)
  let snapshot = { revision: 0, running: 0, expanded: false, pending: [], failures: [] }
  const dispatch = (value) => { for (const listener of listeners) listener(value) }
  const publish = (patch) => act(async () => {
    snapshot = { ...snapshot, ...patch, revision: snapshot.revision + 1 }
    dispatch(snapshot)
  })
  const broadcastQuota = (accounts, alertTiers) => act(async () => {
    for (const cb of quotaListeners) cb({ accounts, alertTiers, alerts: [] })
  })
  const tiers = (a, b, c) => ({
    tier1: { enabled: true, remainingPercent: a }, tier2: { enabled: true, remainingPercent: b }, tier3: { enabled: true, remainingPercent: c }
  })
  const failure = { key: 'failure-1', taskId: 'failed-task', title: '构建失败', createdAt: epoch }
  const old = permission('旧审批')
  const plan = permission('计划', 'plan', [{
    optionId: 'plan', name: '批准计划', response: { decision: 'approve_plan' },
    capability: { decision: 'approve_plan', summary: '同步测试数据', digest: 'fake-plan-digest', version: 'v2' }
  }])
  const provider = permission('后端提问', 'provider-question', [
    { optionId: 'pick', name: '提交格式', response: { decision: 'answer' },
      capability: { decision: 'answer', questions: [{ id: 'format', prompt: '格式', choices: ['JSON', 'CSV'] }] } },
    { optionId: 'type', name: '填写说明', response: { decision: 'answer' },
      capability: { decision: 'answer', questions: [{ id: 'why', prompt: '说明' }] } }
  ])
  const asyncQuestion = question('独立提问')
  const customOnly = question('无选项提问', false, [])

  await act(async () => { await import(pathToFileURL(outfile).href) })
  assert.ok(document.querySelector('#splash') === null, "document.querySelector('#splash') 应为 null")
  assert.match(find('.edge-quota').textContent, /配额 —/)
  const bootLists = listCalls
  await act(async () => initial.reject(new Error('snapshot read failed')))
  assert.equal(control().textContent, '重试队列')
  const retrySnapshot = deferred()
  readSnapshot = () => retrySnapshot.promise
  await click(control())
  await publish({ running: 4, pending: [old, plan, provider, asyncQuestion, customOnly], failures: [failure], featuredKey: old.key })
  await act(async () => retrySnapshot.resolve({ ...snapshot, revision: 0, running: 99 }))
  assert.match(find('.edge-running').textContent, /运行 4/)
  assert.equal(control().textContent, '待处理 5')
  assert.ok(find('.edge-dot'))
  assert.equal(find('.edge-scroll'), null)
  await click(control())
  assert.deepEqual(toggles, [true])
  assert.equal(find('.edge-scroll'), null, 'expand waits for the snapshot')
  await publish({ expanded: true, runningAgents: [
    { key: 1, name: '疾风', phase: 'tool', contextRatio: 0.62 },
    { key: 2, name: 'claude', phase: 'waiting_permission', contextRatio: null }
  ] })
  assert.match(find('.edge-agents').textContent, /疾风.*执行工具中.*上下文 62%/)
  assert.match(find('.edge-agents').textContent, /claude.*等待权限审批.*上下文 —/)
  assert.equal(find('.edge-context').value, 0.62)
  assert.equal(host.querySelectorAll('.edge-context').length, 1)
  assert.equal(label(), old.title)
  assert.equal(button('无效授权'), undefined)
  assertNoInputs()
  await publish({ featuredKey: plan.key })
  assert.equal(label(), plan.title)
  assert.equal(find('[data-plan-version]').textContent.trim(), '版本 v2')
  await publish({ runningAgents: [{ key: 1, name: '疾风', phase: 'tool', action: 'edit', contextRatio: 0.62 }] })
  assert.match(find('.edge-agents').textContent, /疾风.*执行.*正在编辑文件/)
  await publish({ runningAgents: [{ key: 1, name: '疾风', phase: 'streaming', contextRatio: 1.05 }] })
  assert.match(find('.edge-agents').textContent, /正在生成回复.*上下文 105%/)
  assert.equal(find('.edge-context').value, 1)
  assert.equal(label(), plan.title, 'runtime updates preserve the approval card')
  await act(async () => find('.edge-card').dispatchEvent(new window.MouseEvent('pointerover', { bubbles: true })))
  await publish({ featuredKey: provider.key })
  assert.equal(label(), plan.title, 'pointing at a card keeps it stable')
  await click(button('批准计划'))
  assert.deepEqual(replies.at(-1), {
    brokerId: 'fake-broker', requestToken: plan.request.requestToken,
    decision: { decision: 'approve_plan', optionId: 'plan', digest: 'fake-plan-digest', version: 'v2' }
  })

  await choose(old.title)
  await click(button('在主窗填写拒绝理由 ↗'))
  assert.deepEqual(opened, [old.taskId])
  const staleResponse = deferred()
  permissionReply = () => staleResponse.promise
  await click(button('允许一次'))
  const replacement = { ...old, title: '新审批', request: { ...old.request, requestToken: 'replacement-token' } }
  await publish({ pending: [replacement, plan, provider, asyncQuestion, customOnly], featuredKey: replacement.key })
  assert.equal(label(), undefined, 'withdrawal does not replace the focused card')
  await choose(replacement.title)
  await act(async () => staleResponse.resolve({ ok: false, error: '旧请求失败' }))
  assert.doesNotMatch(host.textContent, /旧请求失败/)
  assert.equal(button('允许一次').disabled, false)

  const expired = { ...replacement, request: { ...replacement.request, expiresAt: now + 1 } }
  await publish({ pending: [expired, provider, asyncQuestion, customOnly] })
  now += 2
  const replyCount = replies.length
  await click(button('允许一次'))
  assert.equal(replies.length, replyCount, 'wall time blocks even before the countdown tick')
  await act(async () => { for (const tick of clockCallbacks.values()) tick() })
  assert.equal(button('允许一次').disabled, true)
  assert.match(host.textContent, /请求已到期/)
  await publish({ pending: [{ ...expired, request: { ...expired.request, resolution: 'invalidated' } }, provider, asyncQuestion, customOnly] })
  assert.equal(button('允许一次'), undefined)

  permissionReply = () => Promise.resolve({ ok: true })
  await choose(provider.title)
  await click(button('在主窗填写回答 ↗'))
  assert.equal(opened.at(-1), provider.taskId)
  assertNoInputs()
  assert.equal(button('提交格式').disabled, true)
  await click(button('CSV'))
  await click(button('提交格式'))
  assert.deepEqual(replies.at(-1), {
    brokerId: 'fake-broker', requestToken: provider.request.requestToken,
    decision: { decision: 'answer', optionId: 'pick', answers: { format: 'CSV' } }
  })

  await choose(asyncQuestion.title)
  const choice = find('.uq-option')
  await click(choice)
  await click(button('在主窗填写回答 ↗'))
  assert.equal(opened.at(-1), asyncQuestion.taskId)
  await publish({ pending: [provider, { ...asyncQuestion, disabled: true }, customOnly] })
  assert.equal(button('提交选择').disabled, true)
  await click(button('提交选择'))
  assert.deepEqual(answers, [])
  await publish({ pending: [provider, asyncQuestion, customOnly] })
  const oldAnswer = deferred()
  questionReply = () => oldAnswer.promise
  await click(button('提交选择'))
  assert.deepEqual(answers, [[asyncQuestion.taskId, { questionId: asyncQuestion.question.questionId, action: 'submit', answers: [{ selected: ['JSON'] }] }]])
  await publish({ pending: [provider, customOnly], featuredKey: customOnly.key })
  await choose(customOnly.title)
  assertNoInputs()
  await click(button('在主窗填写回答 ↗'))
  assert.equal(opened.at(-1), customOnly.taskId)
  assert.equal(button('提交选择').disabled, true)
  await act(async () => oldAnswer.reject(new Error('旧提问失败')))
  assert.doesNotMatch(host.textContent, /旧提问失败/)

  await choose(failure.title)
  await click(button('在主窗打开 ↗'))
  assert.equal(opened.at(-1), failure.taskId)
  await click(control())
  assert.equal(toggles.at(-1), false)
  assert.ok(find('.edge-scroll'))
  await publish({ expanded: false })
  assert.ok(find('.edge-agents') === null)
  assert.match(find('.edge-running').textContent, /运行 4/)
  assert.deepEqual(seen, [])
  await publish({ expanded: true, pending: [], featuredKey: failure.key })
  await click(button('标为已读'))
  assert.deepEqual(seen, [failure.key])
  assert.ok(find('.edge-dot'), 'red dot follows authoritative snapshot')
  await publish({ failures: [] })
  assert.equal(find('.edge-dot'), null)
  assert.match(host.textContent, /暂无待处理请求或未读失败/)
  await act(async () => dispatch({ ...snapshot, revision: snapshot.revision - 1, running: 99, failures: [failure] }))
  assert.equal(find('.edge-dot'), null)
  assert.match(find('.edge-running').textContent, /运行 4/)

  const compactPlan = { ...plan, title: '计划审批', detailsInMain: true,
    request: { ...plan.request, toolName: '计划审批', reason: '', options: [] } }
  await publish({ pending: [compactPlan], featuredKey: compactPlan.key })
  await choose(compactPlan.title)
  assert.match(host.textContent, /在主窗查看详情并处理/)
  assert.equal(button('批准计划'), undefined)
  await click(button('在主窗打开 ↗'))
  assert.equal(opened.at(-1), compactPlan.taskId)

  const good = account('good', 18)
  await broadcastQuota([account('error', 1, { status: 'error' }), account('expired', 2, { expiresAt: now }),
    account('reset', 3, { window: { resetAt: now } }), account('unknown', null),
    account('stale', 4, { window: { staleReason: 'partial' } }), good])
  assert.match(find('.edge-quota').textContent, /Codex 5h 18%/)
  assert.ok(find('.edge-quota .tier2'))
  await broadcastQuota([good], tiers(90, 65, 20))
  await act(async () => { initialAccounts.resolve([account('old', 10)]); initialTiers.resolve(tiers(50, 25, 5)) })
  assert.match(find('.edge-quota').textContent, /18%/)
  assert.ok(find('.edge-quota .tier3'), 'delayed list and tiers cannot overwrite the broadcast')
  await broadcastQuota([account('50', 50)], tiers(50, 25, 5))
  assert.ok(find('.edge-quota .tier1'))
  await broadcastQuota([account('25', 25)])
  assert.ok(find('.edge-quota .tier2'))
  await broadcastQuota([account('5', 5)])
  assert.ok(find('.edge-quota .tier3'))
  now = epoch + 3_600_001
  await act(async () => document.dispatchEvent(new window.Event('visibilitychange')))
  assert.match(find('.edge-quota').textContent, /配额 —/)
  assert.equal(find('.edge-quota b'), null)
  assert.equal(listCalls, bootLists, 'clock and updates do not issue a quota refresh')
}

try {
  await smoke()
  console.log('PASS edge HUD running count, live actions, context occupancy, approvals, main-window handoff, unread failures and quota')
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  Date.now = clock
  window.close()
}
process.exit(process.exitCode ?? 0)
