import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<div id="root"></div><div id="stage"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  HTMLInputElement: window.HTMLInputElement,
  HTMLTextAreaElement: window.HTMLTextAreaElement,
  HTMLSelectElement: window.HTMLSelectElement,
  HTMLButtonElement: window.HTMLButtonElement,
  Node: window.Node,
  Element: window.Element,
  Event: window.Event,
  MouseEvent: window.MouseEvent,
  KeyboardEvent: window.KeyboardEvent,
  FocusEvent: window.FocusEvent,
  localStorage: window.localStorage,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window),
  cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true
})
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }
window.Element.prototype.scrollIntoView = function () {}
window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
globalThis.ResizeObserver = window.ResizeObserver
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch {}
const listeners = new Set()
const pending = new Map()
const calls = []
let response = async () => ({ ok: true })
let read = async (id) => pending.get(id) ?? []
window.agentdeck = {
  tasks: {
    events: async () => [],
    onEvent: () => () => {},
    onEventsInvalidated: () => () => {},
    pendingPermissions: (id) => read(id),
    onPermission: (callback) => { listeners.add(callback); return () => listeners.delete(callback) },
    respondPermission: (reply) => { calls.push(reply); return response(reply) }
  },
  sidecar: { onStatus: () => () => {} }
}

// 1. Build UI harness + shared permission helpers + StageBanners
const outfile = path.join(root, 'out', 'smoke-ui-permissions.cjs')
await build({
  stdin: {
    contents: [
      "export { PermissionHarness } from './scripts/fixtures/ui-permission-harness'",
      "export { StageBanners } from './src/renderer/src/components/TaskDetail/StageBanners'",
      "export { WorkerPane } from './src/renderer/src/components/task/WorkerPane'",
      "export { DENY_PERMISSION_OPTION, isValidPublishedPermission, matchesPermissionDecision, permissionAction, permissionChoices, permissionKey, sanitizePermissionDecision } from './src/shared/permission'"
    ].join('\n'),
    resolveDir: root,
    loader: 'tsx'
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
  logLevel: 'silent'
})
const {
  PermissionHarness,
  StageBanners,
  WorkerPane,
  DENY_PERMISSION_OPTION,
  isValidPublishedPermission,
  matchesPermissionDecision,
  permissionAction,
  permissionChoices,
  permissionKey,
  sanitizePermissionDecision
} = await import(pathToFileURL(outfile).href)

// 2. Verify preload IPC contract (single PermissionReply argument, zero raw requestId)
const preloadOut = path.join(root, 'out', 'smoke-ui-permissions-preload.cjs')
const ipcInvokes = []
const ipcListeners = new Map()
let exposedPreloadApi = null
globalThis.__electronStub = {
  contextBridge: { exposeInMainWorld: (_name, api) => { exposedPreloadApi = api } },
  ipcRenderer: {
    invoke: (channel, ...args) => { ipcInvokes.push({ channel, args }); return Promise.resolve(channel === 'app:ready' ? undefined : { ok: true }) },
    on: (channel, fn) => { ipcListeners.set(channel, fn) },
    removeListener: (channel, fn) => { if (ipcListeners.get(channel) === fn) ipcListeners.delete(channel) },
    send: () => {}
  }
}
await build({
  entryPoints: [path.join(root, 'src/preload/index.ts')],
  outfile: preloadOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  plugins: [{
    name: 'stub-electron',
    setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron-stub', namespace: 'electron-stub' }))
      b.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({ contents: 'module.exports = globalThis.__electronStub', loader: 'js' }))
    }
  }],
  logLevel: 'silent'
})
await import(pathToFileURL(preloadOut).href)
assert(exposedPreloadApi, 'preload exposes window.agentdeck')
const sampleReply = { brokerId: 'brk-preload', requestToken: 'tok-preload', decision: { decision: 'allow', optionId: 'allow-once' } }
await exposedPreloadApi.tasks.respondPermission(sampleReply)
assert.deepEqual(ipcInvokes.find((entry) => entry.channel === 'tasks:permission-respond'), {
  channel: 'tasks:permission-respond',
  args: [sampleReply]
}, 'preload forwards single PermissionReply without raw requestId')
const receivedFromPreload = []
const offPreload = exposedPreloadApi.tasks.onPermission((taskId, req) => receivedFromPreload.push({ taskId, req }))
const publishedFixture = { brokerId: 'brk-1', requestToken: 'tok-1', requestedAt: 1, expiresAt: 2, toolName: 'Shell', reason: 'test', riskLevel: 'low', options: [] }
ipcListeners.get('task:permission')({}, { taskId: 't-preload', request: publishedFixture })
assert.deepEqual(receivedFromPreload, [{ taskId: 't-preload', req: publishedFixture }])
offPreload()

const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const host = document.getElementById('root')
const stageHost = document.getElementById('stage')
const app = createRoot(host)
const stageApp = createRoot(stageHost)
const render = async (id) => act(async () => { app.render(createElement(PermissionHarness, { taskId: id })) })
const allowOpt = (id = 'allow-once', name = 'Allow once') => ({ optionId: id, name, response: { decision: 'allow' } })
const alwaysOpt = (id = 'allow-always', name = 'Allow always', scope = 'session') => ({
  optionId: id, name, response: { decision: 'always', scope }, capability: { decision: 'always', scope }
})
const answerOpt = (id = 'answer-opt', name = '提交回答', questions = [{ id: 'env', prompt: '目标环境', choices: ['本地测试', '预发环境'] }, { id: 'dir', prompt: '工作目录' }]) => ({
  optionId: id, name, response: { decision: 'answer' }, capability: { decision: 'answer', questions }
})
const planOpt = (id = 'plan-opt', name = '批准计划', cap = { digest: '8b4a9e07', version: '3', summary: '仅更新本地测试夹具并检查结果' }) => ({
  optionId: id, name, response: { decision: 'approve_plan' }, capability: { decision: 'approve_plan', ...cap }
})
const leaveOpt = (id = 'leave-opt', name = '交还原生客户端', handler = 'Claude Code CLI') => ({
  optionId: id, name, response: { decision: 'leave' }, capability: { decision: 'leave', handler }
})
const denyOpt = (id = 'reject', name = 'Reject') => ({ optionId: id, name, response: { decision: 'reject' } })
const request = (brokerId, options, extra = {}) => ({
  brokerId,
  requestToken: `token-${brokerId}`,
  requestedAt: Date.now() - 10_000,
  expiresAt: Date.now() + 30_000,
  toolName: 'Fixture tool',
  reason: 'Pending permission',
  riskLevel: 'low',
  options,
  ...extra
})
const click = async (matcher, twice = false) => act(async () => {
  const button = [...host.querySelectorAll('button')].find((item) =>
    typeof matcher === 'string' ? item.textContent.includes(matcher) : matcher(item)
  )
  assert(button, `Missing permission choice ${String(matcher)}`)
  button.click()
  if (twice) button.click()
})
const setInputValue = async (selector, value, container = host) => act(async () => {
  const el = container.querySelector(selector)
  assert(el, `Missing input ${selector}`)
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, value)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
  el.dispatchEvent(new window.Event('change', { bubbles: true }))
})
const setSelectValue = async (selector, value, container = host) => act(async () => {
  const el = container.querySelector(selector)
  assert(el, `Missing select ${selector}`)
  el.value = value
  el.dispatchEvent(new window.Event('change', { bubbles: true }))
})
const fire = async (taskId, value) => act(async () => { for (const listener of listeners) listener(taskId, value) })

try {
  // ---- A. Shared protocol & capability negative cases ----
  assert.equal(permissionKey({ brokerId: 'b1', requestToken: 't1' }), '["b1","t1"]')
  assert.equal(permissionKey({ requestId: 'raw-only', requestToken: 't1' }), '', 'raw requestId never becomes permissionKey')
  assert.equal(isValidPublishedPermission({ requestId: 42, requestToken: 't1', options: [] }), false, 'missing brokerId rejected')
  assert.equal(isValidPublishedPermission({ brokerId: 'b1', options: [] }), false, 'missing requestToken rejected')
  assert.equal(permissionAction({ optionId: 'a', name: 'Always', response: { decision: 'always' } }), null, 'always without capability rejected')
  assert.equal(permissionAction({ optionId: 'a', name: 'Allow', response: { decision: 'allow', scope: 'session' } }), null, 'unknown scope allow without capability rejected')
  assert.equal(permissionAction({ optionId: 'a', name: 'Always', response: { decision: 'always' }, capability: { decision: 'always', scope: 'once' } }), null, 'once scope invalid for always')
  assert.equal(permissionAction({ optionId: 'a', name: 'Answer', response: { decision: 'answer' } }), null, 'answer without capability rejected')
  assert.equal(permissionAction({ optionId: 'a', name: 'Plan', response: { decision: 'approve_plan' } }), null, 'approve_plan without capability rejected')
  assert.equal(permissionAction({ optionId: 'a', name: 'Leave', response: { decision: 'leave' } }), null, 'leave without capability rejected')
  assert.equal(permissionAction({ optionId: 'a', name: 'Unknown', response: { decision: 'later' } }), null, 'unknown decision rejected')
  assert.equal(permissionAction({ optionId: DENY_PERMISSION_OPTION, name: 'Deny', response: { decision: 'deny' } }), null, 'reserved deny optionId cannot be spoofed')

  const dupChoices = permissionChoices({ options: [allowOpt('dup', 'A'), allowOpt('dup', 'B')] })
  assert.deepEqual(dupChoices.map((c) => c.optionId), [DENY_PERMISSION_OPTION], 'duplicate optionIds are rejected and fall back to deny only')

  const sixOpts = [allowOpt(), alwaysOpt(), answerOpt(), planOpt(), leaveOpt(), denyOpt()]
  assert.equal(matchesPermissionDecision(sixOpts, { decision: 'allow', optionId: 'allow-always' }), false, 'cannot downgrade always into allow')
  assert.equal(matchesPermissionDecision(sixOpts, { decision: 'always', optionId: 'allow-always', scope: 'global' }), false, 'tampered scope rejected')
  assert.equal(matchesPermissionDecision(sixOpts, { decision: 'approve_plan', optionId: 'plan-opt', digest: 'wrong', version: '3' }), false, 'tampered plan digest rejected')
  assert.equal(matchesPermissionDecision(sixOpts, { decision: 'answer', optionId: 'answer-opt', answers: { env: '非法选项', dir: '/tmp' } }), false, 'out-of-choices answer rejected')
  assert.equal(matchesPermissionDecision(sixOpts, { decision: 'answer', optionId: 'answer-opt', answers: { env: '本地测试', dir: '   ' } }), false, 'whitespace answer rejected')
  assert.equal(matchesPermissionDecision(sixOpts, { decision: 'deny', optionId: DENY_PERMISSION_OPTION, reason: 'no' }), true)
  const stripped = sanitizePermissionDecision({ decision: 'approve_plan', optionId: 'plan-opt', digest: '8b4a9e07', version: '3', label: 'UI label', summary: 'leak' })
  assert.deepEqual(stripped, { decision: 'approve_plan', optionId: 'plan-opt', digest: '8b4a9e07', version: '3' })

  // ---- B. Standard allow / always (explicit scope) / deny / double-click / error recovery ----
  const first = request('broker-42', [allowOpt(), alwaysOpt(), denyOpt()], { toolName: 'Write', riskLevel: 'medium', input: { path: 'config.json' } })
  pending.set('A', [first])
  await render('A')
  assert.equal(host.querySelectorAll('button').length, 3)
  assert.equal(host.querySelector('[role="alert"]').getAttribute('aria-live'), 'assertive')
  assert(host.querySelector('.permission-wait').textContent.includes('10'), 'Wait starts at broker timestamp')
  assert.equal(host.querySelector('.permission-id').textContent, 'broker-42')
  const inputDetails = [...host.querySelectorAll('details.permission-input')].find((d) => d.textContent.includes('查看工具入参'))
  assert(inputDetails && inputDetails.open === false, 'Tool input starts collapsed')
  const alwaysBtn = host.querySelector('button[data-decision="always"]')
  assert(alwaysBtn.textContent.includes('当前会话'), 'always explicitly shows session scope')
  assert.equal(alwaysBtn.getAttribute('data-scope'), 'session')

  let settle
  response = () => new Promise((resolve) => { settle = resolve })
  await click((b) => b.dataset.decision === 'always', true)
  assert.equal(calls.length, 1, 'Double click submits once')
  assert.deepEqual(calls[0], {
    brokerId: 'broker-42',
    requestToken: 'token-broker-42',
    decision: { decision: 'always', optionId: 'allow-always', scope: 'session' }
  })
  assert([...host.querySelectorAll('button')].every((button) => button.disabled), 'Pending answers disable options')
  await act(async () => { settle({ ok: false, error: 'Approval not accepted' }) })
  assert(host.querySelector('[data-error]').textContent.includes('Approval not accepted'))
  assert.equal(host.querySelectorAll('button').length, 3, 'Failed answer retains choices')

  response = async () => { throw new Error('Connection lost') }
  await click('Reject')
  assert(host.querySelector('[data-error]').textContent.includes('Connection lost'))
  assert.equal(host.querySelectorAll('button').length, 3)

  // Optional reject reason
  response = async () => ({ ok: true })
  await setInputValue('input[data-deny-reason]', '  禁止修改配置  ')
  await click('Reject')
  assert.deepEqual(calls.at(-1), {
    brokerId: 'broker-42',
    requestToken: 'token-broker-42',
    decision: { decision: 'deny', optionId: 'reject', reason: '禁止修改配置' }
  })

  // Custom always scope displayed verbatim
  const customScopeReq = request('broker-scope', [alwaysOpt('always-dir', 'Always allow', 'dir:/workspace/src'), denyOpt()])
  pending.set('scope-task', [customScopeReq])
  await render('scope-task')
  assert(host.querySelector('button[data-decision="always"]').textContent.includes('dir:/workspace/src'), 'always displays custom scope verbatim')

  // ---- C. Cross-task isolation, empty provider fallback, expiration & reentry ----
  pending.set('A', [first])
  await render('A')
  response = () => new Promise((resolve) => { settle = resolve })
  await click('Allow once')
  const second = request('second', [])
  pending.set('B', [second])
  await render('B')
  await act(async () => { settle({ ok: true }) })
  assert.equal(host.querySelector('.permission-id').textContent, 'second', 'Late A response cannot erase B')
  assert.equal(host.querySelectorAll('button').length, 1, 'Empty provider options offer rejection only')
  response = async () => ({ ok: true })
  await click('拒绝')
  assert.deepEqual(calls.at(-1), {
    brokerId: 'second',
    requestToken: 'token-second',
    decision: { decision: 'deny', optionId: DENY_PERMISSION_OPTION }
  })

  await render('A')
  assert.equal(host.querySelector('.permission-id').textContent, 'broker-42', 'Reentry restores authoritative pending request')
  pending.set('A', [])
  await fire('A', { ...first, resolution: 'expired' })
  assert.ok(host.querySelector('.permission-banner') === null, "host.querySelector('.permission-banner') 应为 null")
  assert(host.querySelector('[data-notice]').textContent.includes('超时'), 'Expiration is reported')

  // ---- D. answer decision: per-id collection, choice/nonempty validation & cross-approval input reset ----
  const answerReq = request('ans-1', [answerOpt(), denyOpt()], { toolName: '确认运行选项', riskLevel: '' })
  pending.set('ans-task', [answerReq])
  await render('ans-task')
  const submitAnsBtn = () => host.querySelector('button[data-decision="answer"]')
  const rejectAnsBtn = () => host.querySelector('button[data-decision="deny"]')
  assert.equal(submitAnsBtn().disabled, true, 'answer submit disabled before answering all questions')
  assert.equal(rejectAnsBtn().disabled, false, 'deny remains enabled even when answer form is incomplete')
  await setSelectValue('select[data-question-id="env"]', '本地测试')
  assert.equal(submitAnsBtn().disabled, true, 'answer submit stays disabled when text question is empty')
  await setInputValue('input[data-question-id="dir"]', '   ')
  assert.equal(submitAnsBtn().disabled, true, 'whitespace-only text fails non-empty validation')
  await setInputValue('input[data-question-id="dir"]', '/tmp/work')
  assert.equal(submitAnsBtn().disabled, false, 'answer submit enables once all questions are valid')
  await setInputValue('input[data-deny-reason]', 'should not leak to next approval')

  // Cross-approval input isolation: switch to ans-2 (same brokerId, different requestToken)
  const answerReq2 = { ...answerReq, requestToken: 'token-ans-2' }
  pending.set('ans-task', [answerReq2])
  await fire('ans-task', { ...answerReq, resolution: 'invalidated' })
  await fire('ans-task', answerReq2)
  assert.equal(host.querySelector('select[data-question-id="env"]').value, '', 'select resets across approvals')
  assert.equal(host.querySelector('input[data-question-id="dir"]').value, '', 'input resets across approvals')
  assert.equal(host.querySelector('input[data-deny-reason]').value, '', 'deny reason resets across approvals')
  await setSelectValue('select[data-question-id="env"]', '预发环境')
  await setInputValue('input[data-question-id="dir"]', '  /repo/app  ')
  await click((b) => b.dataset.decision === 'answer')
  assert.deepEqual(calls.at(-1), {
    brokerId: 'ans-1',
    requestToken: 'token-ans-2',
    decision: { decision: 'answer', optionId: 'answer-opt', answers: { env: '预发环境', dir: '/repo/app' } }
  })
  assert.equal('label' in calls.at(-1).decision, false)

  // ---- E. approve_plan + leave decisions ----
  const planReq = request('plan-1', [planOpt(), leaveOpt(), denyOpt()], { toolName: '执行计划', reason: '' })
  const planReq2 = { ...planReq, requestToken: 'token-plan-2' }
  pending.set('plan-task', [planReq])
  await render('plan-task')
  assert(host.querySelector('[data-plan-version]').textContent.includes('3'), 'plan version shown')
  assert(host.querySelector('[data-plan-summary]').textContent.includes('仅更新本地测试夹具并检查结果'), 'plan summary shown')
  assert(host.querySelector('[data-plan-digest]').textContent.includes('8b4a9e07'), 'plan digest shown')
  assert(host.querySelector('[data-leave-handler]').textContent.includes('Claude Code CLI'), 'leave handler shown')
  await click((b) => b.dataset.decision === 'approve_plan')
  assert.deepEqual(calls.at(-1), {
    brokerId: 'plan-1',
    requestToken: 'token-plan-1',
    decision: { decision: 'approve_plan', optionId: 'plan-opt', digest: '8b4a9e07', version: '3' }
  })
  assert.equal('summary' in calls.at(-1).decision, false, 'approve_plan payload omits UI summary')

  pending.set('plan-task', [planReq2])
  await fire('plan-task', planReq2)
  await click((b) => b.dataset.decision === 'leave')
  assert.deepEqual(calls.at(-1), {
    brokerId: 'plan-1',
    requestToken: 'token-plan-2',
    decision: { decision: 'leave', optionId: 'leave-opt' }
  })
  assert.equal('handler' in calls.at(-1).decision, false, 'leave payload omits UI handler')

  // ---- F. Negative capability cases in UI (never downgraded to allow) ----
  const untrustedReq = request('untrusted-1', [
    { optionId: 'bad-always', name: '始终允许', response: { decision: 'always' } },
    { optionId: 'bad-scope', name: '放行会话', response: { decision: 'allow', scope: 'session' } },
    { optionId: 'bad-answer', name: '回答', response: { decision: 'answer' } },
    { optionId: 'bad-plan', name: '批准计划', response: { decision: 'approve_plan' } },
    { optionId: 'bad-leave', name: '交还', response: { decision: 'leave' } }
  ])
  pending.set('untrusted-task', [untrustedReq])
  await render('untrusted-task')
  assert.equal(host.querySelectorAll('button').length, 1, 'options missing capability never render or downgrade to allow')
  assert.equal(host.querySelector('button').dataset.decision, 'deny')

  // ---- G. Concurrent approvals (same raw origin / multiple requests), replacement & late events ----
  const queuedA = request('queue-a', [allowOpt('Allow', 'Allow')])
  const queuedB = request('queue-b', [allowOpt('Allow', 'Allow')])
  pending.set('queue', [queuedA, queuedB])
  await render('queue')
  assert.equal(host.querySelector('[data-permission-count]').getAttribute('data-permission-count'), '2')
  response = async () => { pending.set('queue', [queuedB]); return { ok: true } }
  await click('Allow')
  assert.equal(host.querySelector('.permission-id').textContent, 'queue-b', 'Multiple requests advance without dropping the next one')
  response = async () => { pending.set('queue', []); return { ok: true } }
  await click('Allow')
  assert.ok(host.querySelector('.permission-banner') === null, "host.querySelector('.permission-banner') 应为 null")
  // Late unresolved push for already-answered queuedA must not resurrect it
  await fire('queue', queuedA)
  assert.ok(host.querySelector('.permission-banner') === null, 'Late unresolved push cannot resurrect already-answered approval')

  // Replacement race with same brokerId but new requestToken
  pending.set('replaced', [queuedA])
  await render('replaced')
  response = () => new Promise((resolve) => { settle = resolve })
  await click('Allow')
  const newer = { ...queuedA, requestToken: 'new-generation' }
  pending.set('replaced', [newer])
  await fire('replaced', { ...queuedA, resolution: 'invalidated' })
  await fire('replaced', newer)
  await act(async () => { settle({ ok: false, error: 'Old generation rejected' }) })
  assert(host.querySelector('.permission-banner'), 'Old same-broker answer cannot clear its replacement')
  assert.ok(host.querySelector('[data-error]') === null, 'Old same-broker answer does not attach an error to a new request')
  response = async () => { pending.set('replaced', []); return { ok: false, error: 'Already handled elsewhere' } }
  await click('Allow')
  assert.ok(host.querySelector('.permission-banner') === null, "host.querySelector('.permission-banner') 应为 null")
  assert.ok(host.querySelector('[data-error]') === null, 'Authoritative empty snapshot clears a retired reply error')

  // ---- H. Raw-id-only payload rejected + Legacy preload without snapshots ----
  pending.set('raw-only', [{ requestId: 99, requestToken: 'tok-99', toolName: 'Bash', reason: 'bad', riskLevel: 'high', options: [allowOpt()] }])
  await render('raw-only')
  assert.ok(host.querySelector('.permission-banner') === null, 'Snapshot missing brokerId is ignored')
  await fire('raw-only', { requestId: 99, requestToken: 'tok-99', toolName: 'Bash', reason: 'bad', riskLevel: 'high', options: [allowOpt()] })
  assert.ok(host.querySelector('.permission-banner') === null, 'Live push missing brokerId is ignored')

  const snapshotApi = window.agentdeck.tasks.pendingPermissions
  delete window.agentdeck.tasks.pendingPermissions
  await render('legacy')
  await fire('legacy', queuedA)
  assert(host.querySelector('.permission-banner'), 'Old preload without snapshots still receives live approvals')
  response = async () => ({ ok: true })
  await click('Allow')
  assert.ok(host.querySelector('.permission-banner') === null, 'Live approvals work without the optional snapshot API')
  // Also verify two live concurrent approvals coexist without snapshot API
  await fire('legacy', queuedB)
  const queuedC = request('queue-c', [allowOpt('Allow', 'Allow')])
  await fire('legacy', queuedC)
  assert.equal(host.querySelector('[data-permission-count]').getAttribute('data-permission-count'), '2', 'Two live approvals coexist in legacy mode')
  window.agentdeck.tasks.pendingPermissions = snapshotApi

  // ---- I. Late snapshot isolation, expired snapshot & malformed snapshot ----
  let oldSnapshot
  read = (id) => id === 'slow' ? new Promise((resolve) => { oldSnapshot = resolve }) : Promise.resolve(pending.get(id) ?? [])
  await render('slow')
  pending.set('B', [second])
  await render('B')
  await act(async () => { oldSnapshot([first]) })
  assert.equal(host.querySelector('.permission-id').textContent, 'second', 'Late snapshot cannot cross task scope')
  const expired = { ...request('expired', [allowOpt('Allow', 'Allow')]), expiresAt: Date.now() - 1 }
  pending.set('expired-task', [expired])
  await render('expired-task')
  assert([...host.querySelectorAll('button')].every((button) => button.disabled), 'Expired snapshot cannot authorize')
  read = async () => null
  await render('invalid-snapshot')
  assert(host.querySelector('[data-error]')?.textContent.includes('格式无效'), 'Malformed snapshots report an error without crashing')
  read = async (id) => pending.get(id) ?? []

  // ---- J. StageBanners React key resets form input across brokerId/requestToken changes ----
  const stageTask = { id: 'stage-task', title: 'Stage', prompt: 'p', workdir: '/tmp', backend: 'zcode', status: 'running', createdAt: 1, eventCount: 0 }
  const renderStage = async (perm) => act(async () => {
    stageApp.render(createElement(StageBanners, {
      bgWait: null, bgCompleteBusy: false, handleCompleteBgWait: async () => {},
      permission: perm, answerPermission: async () => {}, permissionBusy: false, permissionCount: perm ? 1 : 0,
      permissionError: null, permissionNotice: null, showErrorBanner: false, focusedTask: stageTask,
      canTransferRoot: false, setTransferOpen: () => {}, showHandoffSuccessorBanner: false, handoffSuccessor: null,
      onSelect: () => {}, showIntegrationBanner: false, currentIntegration: undefined, isIntegrationWarn: false,
      canMergeToBase: false, mergingToBase: false, handleMergeToBase: async () => {}, mergeTargetLabel: '',
      canOpenGitDelivery: false, gitRepoDir: '', rootTask: stageTask
    }))
  })
  await renderStage(request('sb-1', [denyOpt()]))
  await setInputValue('input[data-deny-reason]', 'stage stale input', stageHost)
  await renderStage(request('sb-2', [denyOpt()]))
  assert.equal(stageHost.querySelector('input[data-deny-reason]').value, '', 'StageBanners React key isolates inputs across approvals')

  // ---- K. WorkerPane renders PublishedPermission and resets across brokerId/requestToken ----
  const workerHost = document.createElement('div')
  document.body.appendChild(workerHost)
  const workerApp = createRoot(workerHost)
  const workerTask = { id: 'wp-task', title: 'Worker', prompt: 'p', workdir: '/tmp', backend: 'zcode', status: 'running', createdAt: 1, eventCount: 0 }
  const wp1 = request('wp-1', [alwaysOpt('always-opt', '始终允许', 'workspace'), denyOpt()])
  const wp2 = { ...wp1, requestToken: 'token-wp-2' }
  pending.set('wp-task', [wp1])
  await act(async () => { workerApp.render(createElement(WorkerPane, { taskId: 'wp-task', tasks: [workerTask], onOpen: () => {} })) })
  assert(workerHost.querySelector('.permission-banner .permission-id').textContent === 'wp-1', 'WorkerPane shows brokerId')
  assert(workerHost.querySelector('button[data-decision="always"]').textContent.includes('当前工作区'), 'WorkerPane shows always scope')
  await setInputValue('input[data-deny-reason]', 'worker stale reason', workerHost)
  pending.set('wp-task', [wp2])
  await fire('wp-task', { ...wp1, resolution: 'invalidated' })
  await fire('wp-task', wp2)
  assert.equal(workerHost.querySelector('input[data-deny-reason]').value, '', 'WorkerPane React key resets input across token rotation')
  await act(async () => { workerApp.unmount() })

  console.log('UI PERMISSIONS SMOKE PASSED: 6 decisions, capability guards, preload single-reply, brokerId+token matching, concurrency & isolation')
} finally {
  await act(async () => {
    app.unmount()
    stageApp.unmount()
  })
  dom.window.close()
}
if (!process.exitCode) process.exit(0)
