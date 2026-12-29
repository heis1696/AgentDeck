import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { assertGitUiContract, checkChannelMutations, fixture, loadPreload, loadProduction } from './lib/contract-goldens.mjs'

const handlers = new Map()
const registrations = []
const electron = {
  ipcMain: {
    handle(channel, handler) {
      registrations.push(channel)
      assert.ok(!handlers.has(channel), `duplicate handler: ${channel}`)
      handlers.set(channel, handler)
    }
  }
}
const main = await loadProduction(`
  export { registerGitUiIpc } from './src/main/ipc/git-ui'
  export { registerTaskIpc } from './src/main/ipc/tasks'
  export { applyQuotaAttempt } from './src/main/subscriptions/quota-observation'
  export { recordQuotaSamples, projectWindowTrend } from './src/main/subscriptions/quota-trend'
  export { toPublicView } from './src/main/subscriptions/utils'
  export { aggregateUsage } from './src/main/usage'
  export { buildAnalytics } from './src/main/analytics'
  export { PermissionBroker } from './src/main/permission-broker'
  export { PendingFollowUps } from './src/main/runner/pending-follow-ups'
  export { deliverFeedbackBatches, reportIdentity } from './src/main/execution/feedback-delivery'
`, electron)

const preload = await loadPreload(async (channel, ...args) => {
  const handler = handlers.get(channel)
  assert.ok(handler, channel)
  return structuredClone(await handler({}, ...args))
})
const dom = new JSDOM('<div id="root"></div>', { url: 'https://fixture.invalid/' })
const { window } = dom
Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
window.agentdeck = preload.api
const { createRoot } = await import('react-dom/client')
const renderer = await loadProduction(`
  export { getGitUiBridge, enqueueTaskFollowUp, removeTaskPendingFollowUp } from './src/renderer/src/api'
  export { QuotaTrendHint } from './src/renderer/src/components/usage/QuotaTrendHint'
  export { computeQuotaWindowView } from './src/renderer/src/components/usage/subscriptionVisuals'
  export { UsageBreakdown } from './src/renderer/src/components/usage/UsageBreakdown'
  export { usePermissions } from './src/renderer/src/hooks/usePermissions'
  export { PermissionPrompt } from './src/renderer/src/components/task/PermissionPrompt'
  export { PendingFollowUpTray } from './src/renderer/src/components/task/PendingFollowUpTray'
  export { DEFAULT_QUOTA_ALERT_TIERS } from './src/shared/subscriptions'
`)
const container = document.querySelector('#root')
const root = createRoot(container)
const render = (component, props) => act(async () => root.render(createElement(component, props)))
const textOf = selector => container.querySelector(selector)?.textContent ?? null
const wire = value => JSON.parse(JSON.stringify(value))
const noop = () => {}

async function checkIpc() {
  const { gitUi, calls } = fixture('ipc')
  const serviceCalls = []
  const gitWorkbench = {}
  for (const { method, code } of calls) {
    gitWorkbench[method] = (...args) => {
      serviceCalls.push([method, ...args])
      if (code === 'git-failed') throw new Error('private service error')
      return { ok: true, data: method }
    }
  }
  main.registerGitUiIpc({ gitWorkbench })
  await assertGitUiContract(registrations)
  checkChannelMutations()
  const bridge = renderer.getGitUiBridge()
  for (const { method, args, wire: expectedArgs, serviceArgs, code } of calls) {
    const result = await bridge[method](...args)
    assert.deepEqual(preload.calls.splice(0), [[gitUi[method], ...expectedArgs]], method)
    assert.deepEqual(wire(serviceCalls.splice(0)), serviceArgs ? [[method, ...serviceArgs]] : [], method)
    if (code) {
      assert.equal(result.ok, false)
      assert.equal(result.code, code)
      assert.ok(!result.error.includes('private service error'))
    } else {
      assert.deepEqual(result, { ok: true, data: method })
    }
  }
  console.log('IPC: handler, preload, argument, error and mutation checks passed')
}

async function checkQuota() {
  const { account, window: base, cases } = fixture('quota')
  for (const test of cases) {
    const stored = structuredClone(account)
    const samples = {}
    for (const { at, error, reason, ...reading } of test.attempts) {
      const attempt = error ? { at, error, reason } : { at, quota: { windows: [{ ...base, ...reading }] } }
      const fresh = main.applyQuotaAttempt(stored, attempt)
      main.recordQuotaSamples(samples, stored, fresh)
    }
    const history = test.discardHistory ? {} : samples
    const view = wire(main.toPublicView(stored, (window, owner) =>
      main.projectWindowTrend(history, owner, window, test.now)))
    assert.equal(view.quota.quality, test.quality, test.name)
    assert.equal(view.error, test.error, test.name)
    for (const secret of [account.accessToken, account.refreshToken]) {
      assert.ok(!JSON.stringify(view).includes(secret), test.name)
    }
    const window = view.quota.windows[0]
    assert.deepEqual(window.trend ?? null, test.trend, test.name)
    const now = test.renderAt ?? test.now
    const model = renderer.computeQuotaWindowView(window, renderer.DEFAULT_QUOTA_ALERT_TIERS, now)
    assert.equal(model.rem, test.remaining, test.name)
    assert.equal(model.isUnknown, test.remaining === null, test.name)
    await render(renderer.QuotaTrendHint, { window, now })
    assert.equal(textOf('[data-quota-trend] span'), test.budget, test.name)
    assert.equal(Boolean(textOf('.quota-trend-exhaustion')), test.exhaustion, test.name)
  }
  console.log('quota:', cases.length, 'cases passed')
}

async function checkUsage() {
  const cases = fixture('usage')
  for (const test of cases) {
    const events = test.samples.map(data => ({ kind: 'usage', data }))
    const usage = main.aggregateUsage(events, test.backend)
    const task = { id: 'usage', status: 'done', createdAt: 1, backend: test.backend, usage }
    const { totals } = wire(main.buildAnalytics([task]))
    for (const [key, value] of Object.entries(test.totals)) {
      assert.equal(totals[key], value, `${test.name}: ${key}`)
    }
    for (const key of test.absent ?? []) assert.ok(!Object.hasOwn(totals, key), test.name)
    await render(renderer.UsageBreakdown, { totals })
    const legend = [...container.querySelectorAll('[data-ub-legend] b')].map(node => node.textContent)
    assert.deepEqual(legend, test.legend, test.name)
    assert.equal(textOf('[data-ub-cost-figure]'), test.cost, test.name)
    assert.equal(textOf('[data-ub-cache-figure]'), test.cache, test.name)
    assert.equal(textOf('.ub-model-name'), test.model ?? null, test.name)
  }
  console.log('usage:', cases.length, 'cases passed')
}

const runner = {}
function Approval({ taskId }) {
  const { permission, answerPermission, permissionBusy } = renderer.usePermissions(taskId)
  return permission && createElement(renderer.PermissionPrompt, {
    permission, onAnswer: answerPermission, busy: permissionBusy
  })
}

async function checkPermissions() {
  const { taskId, privateFields, offer, cases } = fixture('permission')
  const published = []
  const broker = new main.PermissionBroker((id, request) => {
    published.push(request)
    preload.events.emit('task:permission', {}, structuredClone({ taskId: id, request }))
  })
  runner.pendingPermissions = id => broker.pendingFor(id)
  runner.resolvePermission = reply => broker.resolve(reply)
  try {
    await render(Approval, { taskId })
    for (const test of cases) {
      preload.calls.length = 0
      published.length = 0
      let answer
      await act(async () => {
        answer = broker.ask(taskId, { ...privateFields, ...offer, options: test.options })
      })
      if (test.published === null) {
        assert.deepEqual(published, [], test.name)
        assert.deepEqual(await answer, test.decision, test.name)
        continue
      }
      const [request] = published
      const { brokerId, requestToken, requestedAt, expiresAt } = request
      assert.ok(brokerId && requestToken && expiresAt > requestedAt, test.name)
      assert.deepEqual(request, { brokerId, requestToken, requestedAt, expiresAt, ...offer, options: test.published }, test.name)
      assert.deepEqual(broker.pendingFor(taskId), [request], test.name)
      assert.ok(container.textContent.includes(offer.reason), test.name)
      if (test.invalidate) {
        await act(async () => broker.invalidateTask(taskId))
        assert.equal(published.at(-1).resolution, 'invalidated', test.name)
        assert.equal(container.querySelector('button'), null, test.name)
        assert.equal(broker.resolve({ brokerId, requestToken, decision: { decision: 'allow', optionId: 'one' } }).ok, false)
      } else {
        const button = container.querySelector(`[data-option-id="${test.click}"]`)
        assert.ok(button && !button.disabled, test.name)
        await act(async () => button.click())
        const replies = preload.calls.filter(([channel]) => channel === 'tasks:permission-respond')
        assert.deepEqual(replies, [['tasks:permission-respond', { brokerId, requestToken, decision: test.decision }]], test.name)
        assert.equal(published.at(-1).resolution, 'answered', test.name)
        assert.equal(broker.resolve(replies[0][1]).ok, false, test.name)
      }
      assert.deepEqual(await answer, test.decision, test.name)
      assert.deepEqual(broker.pendingFor(taskId), [], test.name)
      assert.equal(container.querySelector('button'), null, test.name)
    }
  } finally {
    broker.shutdown()
  }
  console.log('permission:', cases.length, 'cases passed')
}

async function checkFeedback(test) {
  const report = main.reportIdentity({ kind: 'delegate', sourceTaskId: 'child', fullText: 'result' })
  const sent = []
  const submit = {
    owner: { taskId: 'parent', memory: {} },
    channel: 'delegate',
    contextDigest: 'context',
    batches: [{ batchIndex: 0, reportIds: ['child'], prompt: 'result' }],
    versions: () => [report],
    isStillActive: () => true,
    onCommitted: noop,
    sendTurn: async prompt => {
      sent.push(prompt)
      return sent.length === 1 ? test.turn : { ok: true, response: 'done', delivery: 'accepted' }
    }
  }
  const first = await main.deliverFeedbackBatches(submit)
  assert.equal(first.delivery, test.first, test.name)
  const retry = await main.deliverFeedbackBatches(submit)
  assert.equal(retry.ok, test.retryOk, test.name)
  assert.equal(sent.length, test.sends, test.name)
  if (!retry.ok) assert.match(retry.error, /核对/, test.name)
  if (first.ok) assert.equal(retry.deduplicated, true, test.name)
}

async function checkQueue(test) {
  const task = { id: 'queue', status: 'done', backend: 'codex' }
  const store = {
    get: id => id === task.id ? task : undefined,
    list: () => [task],
    transaction: fn => fn(store),
    update: (id, patch) => Object.assign(store.get(id), patch)
  }
  const sent = []
  const queue = new main.PendingFollowUps({
    store, pushTask: noop, note: noop, enforceMeetingGuard: () => true,
    taskScopes: { of: () => ({}) }, isShuttingDown: () => false,
    followUp: async (id, content) => {
      sent.push([id, content])
      if (test.throw) throw new Error(test.throw)
      return test.result
    }
  })
  runner.enqueuePendingFollowUp = queue.enqueuePendingFollowUp.bind(queue)
  runner.removePendingFollowUp = queue.removePendingFollowUp.bind(queue)
  const result = await renderer.enqueueTaskFollowUp(task.id, { content: test.content })
  assert.equal(result.queued, true, test.name)
  assert.equal(result.item.state, test.state, test.name)
  assert.deepEqual(result.item, task.pendingFollowUps[0], test.name)
  assert.deepEqual(sent, [[task.id, test.content]], test.name)
  if (test.state === 'uncertain') {
    queue.maybeSchedulePendingFollowUpDrain(task.id)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(sent.length, 1, test.name)
  }
  let withdrawal
  await render(renderer.PendingFollowUpTray, {
    taskId: task.id, items: [result.item], taskStatus: task.status, busy: false, canImmediateSend: true,
    onRemove: async id => { withdrawal = await renderer.removeTaskPendingFollowUp(task.id, id) }
  })
  assert.equal(textOf('.wb-pending-text'), test.content, test.name)
  assert.equal(textOf('.wb-pending-err'), test.message, test.name)
  await act(async () => container.querySelector('.wb-pending-actions .is-danger').click())
  assert.equal(withdrawal.withdrawal, test.withdrawal, test.name)
  assert.equal(Boolean(task.pendingFollowUps?.length), !withdrawal.ok, test.name)
}

try {
  await checkIpc()
  main.registerTaskIpc({ runner, store: { list: () => [] }, issueStore: { sync: noop } })
  await checkQuota()
  await checkUsage()
  await checkPermissions()
  const { feedback, queue } = fixture('delivery')
  for (const test of feedback) await checkFeedback(test)
  for (const test of queue) await checkQueue(test)
  console.log('delivery:', feedback.length + queue.length, 'cases passed')
} finally {
  await act(async () => root.unmount())
  window.close()
}
process.exit(0)
