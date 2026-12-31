#!/usr/bin/env node
/**
 * scripts/smoke-usage-refresh.mjs — UsageView / useUsageSummary 精准失效与单飞节流冒烟
 *
 * 真实组件（<UsageView />）+ JSDOM + 离线假桥 + 可控时钟，验收：
 *   1. 初载与无关突发 0 拉取（runtime-status 窄通道、running/queued 事件数与正文变更、容器任务）；
 *   2. 终态切换（进入/退出/变更终态）、usage 语义变化（运行中与终态补全）、任务删除精确触发失效；
 *   3. 重复相同事件与语义等价 usage（含重复终态、克隆对象、冗余 totalTokens/source/0 值、重复删除）0 拉取；
 *   4. 最小间隔保护与同参在途不作废（在途期间多个失效与重复刷新合并，落地后补拉 1 次）；
 *   5. 持续失效有界等待不饿死（高频连续事件 < debounceMs 仍按 maxWaitMs 触发刷新）；
 *   6. 手动刷新/重试、范围切换保留旧快照与乱序只接受当前范围；
 *   7. 卸载释放（待发定时器与在途请求落地/失败均零补拉、零泄漏、零未处理异常）。
 *
 * 运行：node scripts/smoke-usage-refresh.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) {
  globalThis[key] = window[key]
}
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }

const networkCalls = []
const refuseNetwork = (...args) => {
  networkCalls.push(args)
  throw new Error('usage refresh smoke must stay offline')
}
globalThis.fetch = refuseNetwork
window.fetch = refuseNetwork

const outfile = path.join(root, 'out/smoke-usage-refresh.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-batch-d-bridge'",
      "export { act, createElement, StrictMode } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { UsageView } from './src/renderer/src/components/UsageView'",
      "export { USAGE_REFRESH_DEBOUNCE_MS, USAGE_REFRESH_MIN_INTERVAL_MS, USAGE_REFRESH_MAX_WAIT_MS } from './src/renderer/src/hooks/useUsageSummary'",
      "export { usageSummary } from './scripts/fixtures/ui-batch-d-bridge'"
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
  act,
  createElement,
  StrictMode,
  createRoot,
  UsageView,
  USAGE_REFRESH_DEBOUNCE_MS,
  USAGE_REFRESH_MIN_INTERVAL_MS,
  USAGE_REFRESH_MAX_WAIT_MS,
  usageSummary
} = await import(pathToFileURL(outfile).href)

const api = window.agentdeck
const host = document.getElementById('app')
let reactRoot = null

const origSetTimeout = globalThis.setTimeout
const origClearTimeout = globalThis.clearTimeout
const origDateNow = Date.now
const origWinSetTimeout = window.setTimeout
const origWinClearTimeout = window.clearTimeout
const origWinDateNow = window.Date.now

function createControlledClock(initialNow = 1_798_500_000_000) {
  let fakeNow = initialNow
  let nextId = 100_000
  const timers = new Map()

  const schedule = (fn, ms, ...args) => {
    if (typeof fn !== 'function' || typeof ms !== 'number' || ms <= 0) {
      return origSetTimeout(fn, ms, ...args)
    }
    const id = nextId++
    timers.set(id, { id, fireAt: fakeNow + ms, fn: () => fn(...args) })
    return id
  }
  const cancel = (id) => {
    if (timers.delete(id)) return
    origClearTimeout(id)
  }

  Date.now = () => fakeNow
  window.Date.now = () => fakeNow
  globalThis.setTimeout = schedule
  globalThis.clearTimeout = cancel
  window.setTimeout = (fn, ms, ...args) => {
    if (typeof fn === 'function' && typeof ms === 'number' && ms > 0) return schedule(fn, ms, ...args)
    return origWinSetTimeout(fn, ms, ...args)
  }
  window.clearTimeout = (id) => {
    if (timers.delete(id)) return
    origWinClearTimeout(id)
  }

  const flushMicrotasks = async () => {
    await act(async () => {
      for (let i = 0; i < 4; i++) await new Promise((resolve) => origSetTimeout(resolve, 0))
    })
  }

  return {
    now: () => fakeNow,
    pendingTimerCount: () => timers.size,
    flushMicrotasks,
    async advanceBy(ms) {
      const target = fakeNow + ms
      while (true) {
        let next = null
        for (const entry of timers.values()) {
          if (entry.fireAt <= target && (!next || entry.fireAt < next.fireAt || (entry.fireAt === next.fireAt && entry.id < next.id))) {
            next = entry
          }
        }
        if (!next) break
        fakeNow = next.fireAt
        timers.delete(next.id)
        await act(async () => {
          next.fn()
          await new Promise((resolve) => origSetTimeout(resolve, 0))
        })
      }
      fakeNow = target
      await flushMicrotasks()
    },
    restore() {
      timers.clear()
      Date.now = origDateNow
      window.Date.now = origWinDateNow
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
      window.setTimeout = origWinSetTimeout
      window.clearTimeout = origWinClearTimeout
    }
  }
}

function createFakeBridge(clock) {
  const updatedListeners = new Set()
  const deletedListeners = new Set()
  const runtimeStatusListeners = new Set()
  const calls = []
  let queue = []
  let defaultSummary = usageSummary({ runs: 10, completed: 10, days: 7, until: clock.now() })

  api.tasks.onUpdated = (cb) => {
    updatedListeners.add(cb)
    return () => { updatedListeners.delete(cb) }
  }
  api.tasks.onDeleted = (cb) => {
    deletedListeners.add(cb)
    return () => { deletedListeners.delete(cb) }
  }
  api.tasks.onRuntimeStatus = (cb) => {
    runtimeStatusListeners.add(cb)
    return () => { runtimeStatusListeners.delete(cb) }
  }
  api.analytics.summary = (input) => {
    const call = { at: clock.now(), since: input?.since }
    calls.push(call)
    const scripted = queue.shift()
    if (scripted?.deferred) {
      let resolve
      let reject
      const promise = new Promise((res, rej) => { resolve = res; reject = rej })
      scripted.onCreated({ resolve, reject, call })
      return promise
    }
    if (scripted?.error) return Promise.reject(new Error(scripted.error))
    return Promise.resolve(scripted?.summary ?? defaultSummary)
  }

  return {
    calls,
    listenerCounts: () => ({
      updated: updatedListeners.size,
      deleted: deletedListeners.size,
      runtimeStatus: runtimeStatusListeners.size
    }),
    setDefaultSummary(summary) { defaultSummary = summary },
    scriptNext(...items) { queue.push(...items) },
    deferNext() {
      let handle = null
      const ready = new Promise((res) => {
        queue.push({ deferred: true, onCreated: (h) => { handle = h; res(h) } })
      })
      return { waitForCall: () => ready, current: () => handle }
    },
    emitUpdated(task) {
      return act(async () => {
        for (const cb of [...updatedListeners]) cb(task)
      })
    },
    emitDeleted(id) {
      return act(async () => {
        for (const cb of [...deletedListeners]) cb(id)
      })
    },
    emitRuntimeStatus(payload) {
      return act(async () => {
        for (const cb of [...runtimeStatusListeners]) cb(payload)
      })
    },
    reset() {
      queue = []
      calls.length = 0
      updatedListeners.clear()
      deletedListeners.clear()
      runtimeStatusListeners.clear()
    }
  }
}

const makeTask = (overrides = {}) => ({
  id: 't_base',
  title: '任务',
  prompt: 'prompt',
  workdir: '/tmp/ws',
  backend: 'zcode',
  status: 'running',
  createdAt: 1_798_499_000_000,
  eventCount: 0,
  ...overrides
})

const figures = () => [...host.querySelectorAll('.us-stat-figure')].map((node) => node.textContent)
const usageScope = () => host.querySelector('.us-foot')?.getAttribute('data-usage-scope')
const button = (text, scope = host) => [...scope.querySelectorAll('button')].find((node) => node.textContent.trim().startsWith(text))
const usageTab = (label) => [...host.querySelectorAll('.us-seg button')].find((node) => node.textContent.trim() === label)
const click = (node, label) => act(async () => {
  assert.ok(Boolean(node), `click target exists${label ? `: ${label}` : ''}`)
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})

const mount = async (clock) => {
  await act(async () => {
    reactRoot = createRoot(host)
    reactRoot.render(createElement(UsageView))
  })
  await clock.flushMicrotasks()
}
const unmount = async (clock) => {
  if (reactRoot) {
    await act(async () => {
      reactRoot.render(null)
      reactRoot.unmount()
    })
    reactRoot = null
  }
  await clock.flushMicrotasks()
}

const unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)

const consoleErrors = []
const origConsoleError = console.error
console.error = (...args) => {
  consoleErrors.push(args.map(String).join(' '))
  origConsoleError(...args)
}

const clock = createControlledClock()
const bridge = createFakeBridge(clock)
let failed = false

try {
  /* ---------------------------------------- 0. 初载失败与重试 + StrictMode 双挂载清理 */
  console.log('[0] 初载失败保留错误态、点击重试恢复，StrictMode 双挂载不漏请求与监听')
  const sInit = usageSummary({ runs: 5, completed: 5, days: 7, until: clock.now() })
  bridge.scriptNext({ error: 'analytics unavailable' })
  await mount(clock)
  assert.ok(host.textContent.includes('统计加载失败'), '初载失败进入错误态')
  assert.ok(host.querySelector('.us-stat-figure') === null, '无成功快照时不渲染 0 用量')
  bridge.scriptNext({ summary: sInit })
  await click(button('重试'), '初载重试')
  await clock.flushMicrotasks()
  assert.equal(figures()[1], '5', '重试成功后渲染真实数据')
  await unmount(clock)
  assert.deepEqual(bridge.listenerCounts(), { updated: 0, deleted: 0, runtimeStatus: 0 })

  // StrictMode 双挂载：旧清理期在途请求不得覆盖新挂载，只保留一份订阅
  bridge.reset()
  const sm1 = bridge.deferNext()
  const sm2 = bridge.deferNext()
  await act(async () => {
    reactRoot = createRoot(host)
    reactRoot.render(createElement(StrictMode, null, createElement(UsageView)))
  })
  const hSm1 = await sm1.waitForCall()
  const hSm2 = await sm2.waitForCall()
  assert.deepEqual(bridge.listenerCounts(), { updated: 1, deleted: 1, runtimeStatus: 0 }, 'StrictMode 重挂载后仅保留 1 份监听')
  await act(async () => hSm2.resolve(usageSummary({ runs: 8, completed: 8, days: 7, until: clock.now() })))
  await act(async () => hSm1.resolve(usageSummary({ runs: 999, completed: 999, days: 7, until: clock.now() })))
  await clock.flushMicrotasks()
  assert.equal(figures()[1], '8', 'StrictMode 旧挂载迟到响应不得覆盖新挂载结果')
  await unmount(clock)
  assert.deepEqual(bridge.listenerCounts(), { updated: 0, deleted: 0, runtimeStatus: 0 })
  bridge.reset()

  /* ---------------------------------------- 1. 初载 + 无关突发 0 拉取 */
  console.log('[1] 初载 + 无关突发（runtime-status / running 事件数 / queued->running / 容器任务）0 拉取')
  const s10 = usageSummary({ runs: 10, completed: 10, days: 7, until: clock.now() })
  bridge.setDefaultSummary(s10)
  await mount(clock)
  assert.equal(bridge.calls.length, 1, '挂载仅发起 1 次初载查询')
  assert.equal(figures()[1], '10')
  assert.equal(bridge.listenerCounts().runtimeStatus, 0, 'UsageView 不订阅纯运行态窄通道')

  // 无关突发：大量 running/queued task:updated 与窄通道推送
  await bridge.emitRuntimeStatus({ taskId: 't1', status: 'running', runtimeStatus: { phase: 'tool', group: 'active', since: clock.now() } })
  await bridge.emitUpdated(makeTask({ id: 't1', status: 'queued', eventCount: 0 }))
  await bridge.emitUpdated(makeTask({ id: 't1', status: 'running', startedAt: clock.now(), eventCount: 1 }))
  for (let i = 2; i <= 25; i++) {
    await bridge.emitUpdated(makeTask({
      id: 't1',
      status: 'running',
      eventCount: i,
      title: `运行更新 ${i}`,
      result: `流式正文 ${i}`,
      gitDiff: `diff ${i}`,
      pendingFollowUps: [{ id: `f_${i}`, content: 'hi', createdAt: clock.now() }],
      runtimeStatus: { phase: 'streaming', group: 'active', since: clock.now(), detail: `step ${i}` }
    }))
  }
  await bridge.emitUpdated(makeTask({ id: 't_container', status: 'done', meetingTaskRole: 'container' }))
  await bridge.emitDeleted('t_container')
  await clock.advanceBy(USAGE_REFRESH_MAX_WAIT_MS + USAGE_REFRESH_MIN_INTERVAL_MS + 500)
  assert.equal(bridge.calls.length, 1, '无关突发与容器任务全程 0 拉取')
  assert.equal(clock.pendingTimerCount(), 0, '未武装多余定时器')
  console.log('PASS [1] 无关突发 0 拉取')

  /* ---------------------------------------- 2. 终态切换 / usage 语义变化 / 删除触发失效 */
  console.log('[2] 终态切换 / usage 语义变化 / 删除精确触发重算')
  const s11 = usageSummary({ runs: 11, completed: 11, days: 7, until: clock.now() })
  bridge.setDefaultSummary(s11)
  await bridge.emitUpdated(makeTask({
    id: 't1',
    status: 'done',
    endedAt: clock.now(),
    usage: { inputTokens: 1000, outputTokens: 400, totalTokens: 1400, costUsd: 0.05, durationMs: 2000, turns: 2, source: 'events' }
  }))
  await clock.advanceBy(USAGE_REFRESH_DEBOUNCE_MS + 50)
  assert.equal(bridge.calls.length, 2, 'running -> done 终态切换触发 1 次刷新')
  assert.equal(figures()[1], '11')

  // 终态后再产生 usage 语义变化（如 native 对账修正 tokens/cost）
  const s12 = usageSummary({ runs: 12, completed: 12, days: 7, until: clock.now() })
  bridge.setDefaultSummary(s12)
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS)
  await bridge.emitUpdated(makeTask({
    id: 't1',
    status: 'done',
    endedAt: clock.now(),
    usage: { inputTokens: 1500, outputTokens: 600, totalTokens: 2100, costUsd: 0.08, durationMs: 2000, turns: 2, source: 'native' }
  }))
  await clock.advanceBy(USAGE_REFRESH_DEBOUNCE_MS + 50)
  assert.equal(bridge.calls.length, 3, 'usage 语义变化触发 1 次刷新')
  assert.equal(figures()[1], '12')

  // 运行中任务首次上报非零 usage 也触发刷新
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS)
  const s13 = usageSummary({ runs: 13, completed: 12, days: 7, until: clock.now() })
  bridge.setDefaultSummary(s13)
  await bridge.emitUpdated(makeTask({
    id: 't_live_usage',
    status: 'running',
    usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400, costUsd: 0.01, durationMs: 500, turns: 1 }
  }))
  await clock.advanceBy(USAGE_REFRESH_DEBOUNCE_MS + 50)
  assert.equal(bridge.calls.length, 4, 'running 任务 usage 语义变化触发 1 次刷新')
  assert.equal(figures()[1], '13')

  // 终态 -> 运行中（追问重入）与 终态 -> 失败 均触发刷新
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS)
  const s14 = usageSummary({ runs: 14, completed: 13, failed: 1, days: 7, until: clock.now() })
  bridge.setDefaultSummary(s14)
  await bridge.emitUpdated(makeTask({
    id: 't1',
    status: 'running',
    usage: { inputTokens: 1500, outputTokens: 600, totalTokens: 2100, costUsd: 0.08, durationMs: 2000, turns: 2 }
  }))
  await clock.advanceBy(USAGE_REFRESH_DEBOUNCE_MS + 50)
  assert.equal(bridge.calls.length, 5, 'done -> running 离开终态触发刷新')
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS)
  await bridge.emitUpdated(makeTask({
    id: 't1',
    status: 'failed',
    error: 'boom',
    failure: { code: 'timeout', title: '超时', hint: '', retryable: true },
    usage: { inputTokens: 1500, outputTokens: 600, totalTokens: 2100, costUsd: 0.08, durationMs: 2000, turns: 2 }
  }))
  await clock.advanceBy(USAGE_REFRESH_DEBOUNCE_MS + 50)
  assert.equal(bridge.calls.length, 6, 'running -> failed 终态切换触发刷新')

  // 删除任务（包含挂载前已存在但从未收到过 updated 的任务）触发刷新
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS)
  const s13Del = usageSummary({ runs: 13, completed: 12, failed: 1, days: 7, until: clock.now() })
  bridge.setDefaultSummary(s13Del)
  await bridge.emitDeleted('t_preexisting_deleted')
  await clock.advanceBy(USAGE_REFRESH_DEBOUNCE_MS + 50)
  assert.equal(bridge.calls.length, 7, 'task:deleted 触发 1 次刷新')
  assert.equal(figures()[1], '13')
  console.log('PASS [2] 终态切换 / usage 语义变化 / 删除触发重算')

  /* ---------------------------------------- 3. 重复相同事件（含重复终态、语义等价 usage、重复删除）0 拉取 */
  console.log('[3] 重复相同事件与语义等价 usage 0 拉取')
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS)
  const callsBeforeDup = bridge.calls.length
  // 重复相同失败终态（克隆对象 + eventCount/title/runtimeStatus 变动）
  await bridge.emitUpdated(makeTask({
    id: 't1',
    status: 'failed',
    eventCount: 88,
    title: '重命名后',
    error: 'boom',
    failure: { code: 'timeout', title: '超时', hint: '', retryable: true },
    usage: { inputTokens: 1500, outputTokens: 600, totalTokens: 2100, costUsd: 0.08, durationMs: 2000, turns: 2 }
  }))
  // 语义等价 usage（totalTokens=0 推导出 1500+600=2100，显式 tokensReported/costReported/0 缓存/source）
  await bridge.emitUpdated(makeTask({
    id: 't1',
    status: 'failed',
    eventCount: 89,
    error: 'boom',
    failure: { code: 'timeout', title: '超时', hint: '', retryable: true },
    usage: {
      inputTokens: 1500,
      outputTokens: 600,
      totalTokens: 0,
      costUsd: 0.08,
      durationMs: 2000,
      turns: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      tokensReported: true,
      costReported: true,
      source: 'native'
    }
  }))
  // 重复删除同一 id
  await bridge.emitDeleted('t_preexisting_deleted')
  await clock.advanceBy(USAGE_REFRESH_MAX_WAIT_MS + USAGE_REFRESH_MIN_INTERVAL_MS + 500)
  assert.equal(bridge.calls.length, callsBeforeDup, '重复终态、语义等价 usage 与重复删除 0 拉取')
  console.log('PASS [3] 重复相同事件 0 拉取')

  // Totals can stay identical at Number precision while the pico amount or heatmap changes.
  const end = clock.now()
  const updateExact = async (pico, endedAt) => {
    await bridge.emitUpdated(makeTask({
      id: 't_exact', status: 'done', endedAt,
      usage: { costUsd: 10000, reportedCostPicoUsd: pico, costReported: true }
    }))
    await clock.advanceBy(USAGE_REFRESH_MAX_WAIT_MS + USAGE_REFRESH_MIN_INTERVAL_MS)
  }
  await updateExact('10000000000000000', end)
  const beforeCorrection = bridge.calls.length
  await updateExact('10000000000000001', end)
  assert.equal(bridge.calls.length, beforeCorrection + 1, 'pico-only correction refreshes pricing')
  await updateExact('10000000000000001', end - 3600000)
  await updateExact('10000000000000001', end - 3600000)
  assert.equal(bridge.calls.length, beforeCorrection + 2, 'end-time correction refreshes the heatmap only once')

  /* ---------------------------------------- 4. 最小间隔 + 同参数在途不作废（合并为落地后补 1 次） */
  console.log('[4] 最小间隔与同参数在途单飞（不作废旧请求、期间多个失效合并为落地后补一次）')
  // 4a. 刚完成一次刷新后立刻失效：未满 minInterval 不得提前拉取
  await click(button('刷新'), '触发一次基线刷新')
  await clock.flushMicrotasks()
  const callsAfterManual = bridge.calls.length
  await clock.advanceBy(50)
  await bridge.emitUpdated(makeTask({ id: 't_min_iv', status: 'done' }))
  await clock.advanceBy(USAGE_REFRESH_DEBOUNCE_MS + 100) // 仍小于 minIntervalMs
  assert.equal(bridge.calls.length, callsAfterManual, '未达到最小间隔前不提前发起自动刷新')
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS)
  assert.equal(bridge.calls.length, callsAfterManual + 1, '到达最小间隔后准确触发 1 次自动刷新')

  // 4b. 同参数在途：p1 挂起期间触发 4 个不同失效 + 1 次手动点击，p1 不作废且不发并发第 2 个请求
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS)
  const callsBeforeFlight = bridge.calls.length
  const p1 = bridge.deferNext()
  const p2 = bridge.deferNext()
  const sInFlight1 = usageSummary({ runs: 77, completed: 77, days: 7, until: clock.now() })
  const sInFlight2 = usageSummary({ runs: 88, completed: 88, days: 7, until: clock.now() })

  await bridge.emitUpdated(makeTask({ id: 't_inflight_0', status: 'done' }))
  await clock.advanceBy(USAGE_REFRESH_DEBOUNCE_MS + 20)
  const h1 = await p1.waitForCall()
  assert.equal(bridge.calls.length, callsBeforeFlight + 1, '发起 p1 进入在途')

  // 在途期间连发多个有效失效 + 手动点刷新
  await bridge.emitUpdated(makeTask({ id: 't_inflight_1', status: 'done' }))
  await bridge.emitUpdated(makeTask({ id: 't_inflight_2', status: 'failed' }))
  await bridge.emitUpdated(makeTask({
    id: 't_inflight_1',
    status: 'done',
    usage: { inputTokens: 500, outputTokens: 200, totalTokens: 700, costUsd: 0.03, durationMs: 1000, turns: 1 }
  }))
  await bridge.emitDeleted('t_inflight_del')
  await click(button('刷新'), '在途期间手动刷新保持单飞')
  await clock.advanceBy(500)
  assert.equal(bridge.calls.length, callsBeforeFlight + 1, '同参在途期间绝不并发第 2 次请求')

  // p1 落地：绝不作废，页面立即渲染 77
  await act(async () => h1.resolve(sInFlight1))
  await clock.flushMicrotasks()
  assert.equal(figures()[1], '77', '同参在途响应不被作废，落地即展示 77')

  // 落地后只补发 1 次（4 个失效合为 1 次）
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS + USAGE_REFRESH_DEBOUNCE_MS)
  const h2 = await p2.waitForCall()
  assert.equal(bridge.calls.length, callsBeforeFlight + 2, '在途期间多个失效合并为落地后补拉 1 次')
  await act(async () => h2.resolve(sInFlight2))
  await clock.flushMicrotasks()
  assert.equal(figures()[1], '88', '补拉落地后更新为最新结果 88')

  // 4c. 慢在途（超过 minIntervalMs 与 maxWaitMs）落地后立即补一次，不再白等一个 minInterval
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS)
  const callsSlowStart = bridge.calls.length
  const pSlow1 = bridge.deferNext()
  const pSlow2 = bridge.deferNext()
  await bridge.emitUpdated(makeTask({ id: 't_slow_0', status: 'done' }))
  await clock.advanceBy(USAGE_REFRESH_DEBOUNCE_MS + 20)
  const hSlow1 = await pSlow1.waitForCall()
  await clock.advanceBy(50)
  await bridge.emitUpdated(makeTask({ id: 't_slow_1', status: 'done' }))
  await clock.advanceBy(USAGE_REFRESH_MAX_WAIT_MS + 200)
  assert.equal(bridge.calls.length, callsSlowStart + 1, '慢请求在途期间不发并发第 2 次')
  await act(async () => hSlow1.resolve(usageSummary({ runs: 91, completed: 91, days: 7, until: clock.now() })))
  await clock.flushMicrotasks()
  assert.equal(figures()[1], '91', '慢在途请求仍正常落地')
  const hSlow2 = await pSlow2.waitForCall()
  assert.equal(bridge.calls.length, callsSlowStart + 2, '超过有界等待的慢在途落地后立即补拉 1 次')
  await act(async () => hSlow2.resolve(usageSummary({ runs: 92, completed: 92, days: 7, until: clock.now() })))
  await clock.flushMicrotasks()
  assert.equal(figures()[1], '92')
  console.log('PASS [4] 最小间隔与同参数在途合并补拉')

  /* ---------------------------------------- 5. 持续事件不饿死（有界等待） */
  console.log('[5] 持续高频失效（间隔 < debounceMs）按有界等待触发，绝不饿死')
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS)
  const callsStreamStart = bridge.calls.length
  const sStreamMid = usageSummary({ runs: 120, completed: 120, days: 7, until: clock.now() })
  const sStreamEnd = usageSummary({ runs: 135, completed: 135, days: 7, until: clock.now() })
  bridge.setDefaultSummary(sStreamMid)

  // 每 100ms（小于 250ms 防抖窗）连续发出 15 次终态切换，持续 1400ms
  for (let i = 0; i < 15; i++) {
    if (i === 12) bridge.setDefaultSummary(sStreamEnd)
    await bridge.emitUpdated(makeTask({ id: `t_stream_${i}`, status: 'done' }))
    if (i < 14) await clock.advanceBy(100)
  }
  assert.ok(
    bridge.calls.length >= callsStreamStart + 1,
    `持续事件流期间（1400ms > maxWait=${USAGE_REFRESH_MAX_WAIT_MS}ms）必须至少触发 1 次刷新，实际=${bridge.calls.length - callsStreamStart}`
  )
  // 事件流停止后补齐最终状态
  await clock.advanceBy(USAGE_REFRESH_MIN_INTERVAL_MS + USAGE_REFRESH_MAX_WAIT_MS)
  assert.equal(figures()[1], '135', '持续流停息后同步到最终快照 135')
  console.log('PASS [5] 持续失效有界等待不饿死')

  /* ---------------------------------------- 6. 范围切换保留旧快照 + 错误重试 + 乱序只接受当前范围 */
  console.log('[6] 范围切换按旧快照显示、错误保留与重试、乱序响应只接受当前范围')
  const sAll = usageSummary({ runs: 999, completed: 999, days: 90, until: clock.now() })
  const s7d = usageSummary({ runs: 70, completed: 70, days: 7, until: clock.now() })
  const s30d = usageSummary({ runs: 300, completed: 300, days: 30, until: clock.now() })

  // 切到「全部」并失败 -> 保留旧 'today' 快照并显示陈旧横幅，点击重试恢复
  bridge.scriptNext({ error: 'all scope timeout' })
  await click(usageTab('全部'), '切到全部失败')
  await clock.flushMicrotasks()
  assert.equal(usageScope(), 'today', '切范围失败保留旧快照范围')
  assert.equal(figures()[1], '135', '切范围失败保留旧快照数值')
  const staleBanner = host.querySelector('[data-usage-stale]')
  assert.ok(Boolean(staleBanner), '展示陈旧横幅')
  assert.ok(staleBanner.textContent.includes('全部') && staleBanner.textContent.includes('今天'))

  bridge.scriptNext({ summary: sAll })
  await click(staleBanner.querySelector('button'), '陈旧横幅重试')
  await clock.flushMicrotasks()
  assert.equal(usageScope(), 'all', '重试成功后切到全部')
  assert.equal(figures()[1], '999')

  // 异参并发乱序：先点「近 7 天」挂起，再点「近 30 天」挂起，后者先回、前者后回
  const req7d = bridge.deferNext()
  const req30d = bridge.deferNext()
  await click(usageTab('近 7 天'), '切到 7 天')
  const h7d = await req7d.waitForCall()
  const switchingBanner = host.querySelector('[data-usage-scope-switch]')
  assert.ok(Boolean(switchingBanner), '挂起期间提示正在切换')
  assert.equal(usageScope(), 'all', '切范围在途仍按旧快照范围展示')
  await click(usageTab('近 30 天'), '在途切到 30 天')
  const h30d = await req30d.waitForCall()

  // 30d 先落地，7d 后至必须丢弃
  await act(async () => h30d.resolve(s30d))
  await clock.flushMicrotasks()
  assert.equal(usageScope(), '30d', '最新范围先回即落地')
  assert.equal(figures()[1], '300')
  await act(async () => h7d.resolve(s7d))
  await clock.flushMicrotasks()
  assert.equal(usageScope(), '30d', '先发后至旧范围响应不得覆盖当前范围')
  assert.equal(figures()[1], '300')
  const a = bridge.deferNext()
  const b = bridge.deferNext()
  const before = bridge.calls.length
  await click(usageTab('近 7 天'), '快速切换到 A')
  const first = await a.waitForCall()
  await click(usageTab('全部'), '快速切换到 B')
  const second = await b.waitForCall()
  await click(usageTab('近 7 天'), '快速切回 A')
  assert.equal(bridge.calls.length, before + 2, 'A → B → A 复用同参在途请求')
  await act(async () => first.resolve(s7d))
  await act(async () => second.resolve(sAll))
  await clock.flushMicrotasks()
  assert.equal(usageScope(), '7d')
  assert.equal(figures()[1], '70')
  console.log('PASS [6] 范围切换、错误重试与乱序只接受当前范围')

  await unmount(clock)
  assert.deepEqual(bridge.listenerCounts(), { updated: 0, deleted: 0, runtimeStatus: 0 }, '卸载后解除全部任务监听')
  assert.equal(clock.pendingTimerCount(), 0, '卸载后无残留定时器')

  /* ---------------------------------------- 7. 卸载释放：待发定时器 & 在途请求（resolve/reject）均无泄漏 */
  console.log('[7] 卸载释放：待发定时器与在途请求（成功/失败）零补拉、零报错')
  // 7a. 武装定时器期间卸载
  bridge.setDefaultSummary(s7d)
  await mount(clock)
  const callsBeforeTimerUnmount = bridge.calls.length
  await bridge.emitUpdated(makeTask({ id: 't_unmount_timer', status: 'done' }))
  assert.ok(clock.pendingTimerCount() >= 1, '卸载前已武装调度定时器')
  await unmount(clock)
  assert.equal(clock.pendingTimerCount(), 0, '卸载立即清理调度定时器')
  await clock.advanceBy(5000)
  assert.equal(bridge.calls.length, callsBeforeTimerUnmount, '卸载后定时器不会误触发请求')
  assert.deepEqual(bridge.listenerCounts(), { updated: 0, deleted: 0, runtimeStatus: 0 })

  // 7b. 同参在途 + trailingDirty 期间卸载，随后在途 resolve / reject 都不补拉、不报错
  for (const mode of ['resolve', 'reject']) {
    const deferred = bridge.deferNext()
    await mount(clock)
    const handle = await deferred.waitForCall()
    const callsAtUnmount = bridge.calls.length
    await bridge.emitUpdated(makeTask({ id: `t_unmount_${mode}`, status: 'done' }))
    await unmount(clock)
    await act(async () => {
      if (mode === 'resolve') handle.resolve(s7d)
      else handle.reject(new Error('late rejection after unmount'))
    })
    await clock.advanceBy(5000)
    assert.equal(bridge.calls.length, callsAtUnmount, `卸载后在途 ${mode} 绝不触发补拉`)
    assert.equal(clock.pendingTimerCount(), 0, `卸载后在途 ${mode} 绝不新设定时器`)
    assert.deepEqual(bridge.listenerCounts(), { updated: 0, deleted: 0, runtimeStatus: 0 })
  }
  console.log('PASS [7] 卸载释放全部句柄与在途保护')
} catch (err) {
  failed = true
  origConsoleError(err)
} finally {
  console.error = origConsoleError
  try {
    if (reactRoot) await act(async () => { reactRoot.render(null); reactRoot.unmount() })
  } catch {}
  clock.restore()
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

if (!failed) {
  try {
    assert.deepEqual(networkCalls, [], '用例不得触发任何真实网络调用')
    assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
    assert.deepEqual(consoleErrors, [], '没有任何 console.error / React 警告')
    console.log('USAGE REFRESH SMOKE PASSED')
  } catch (err) {
    failed = true
    origConsoleError(err)
  }
}
process.exit(failed ? 1 : 0)
