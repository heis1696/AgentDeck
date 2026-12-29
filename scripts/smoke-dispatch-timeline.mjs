#!/usr/bin/env node
// UI 冒烟：派单泳道（DispatchTimeline + dispatchTimelineModel，teardown §7.1 ⑮ 派单泳道可视化）。
// 覆盖：无派单不占位、父子分行与角色芯片、统一时间基准刻度与百分比时间片、
// 六类泳道状态（未启动/活动/待交付/失败取消/时序异常/已完成）、用量未知与合法零、
// 父行不虚构等待、懒读调用次数与缓存重跑、乱序切换/收起隔离、追问新轮次 roundKey 失效重读、
// 失败重试、打开任务导航、键盘可达性、CSS 令牌红线与 320px 窄抽屉断点。
// 运行：node scripts/smoke-dispatch-timeline.mjs（离线假数据，不访问真实 CLI/账号/网络）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true
})
const { window } = dom
for (const key of [
  'document', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement',
  'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage'
]) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub
window.MessageChannel = class {
  port1 = { onmessage: null }
  port2 = { postMessage: () => window.setTimeout(() => this.port1.onmessage?.(), 0) }
}
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch { /* keep jsdom default */ }

// ---- bridge 桩：记录每次 bridge.tasks.events 调用；按 taskId 注入处理器（含手动 deferred） ----
const eventCalls = []
const eventHandlers = new Map()
window.agentdeck = {
  tasks: {
    events: (id, afterSeq) => {
      eventCalls.push({ id, afterSeq })
      const handler = eventHandlers.get(id)
      if (!handler) return Promise.resolve([])
      return handler()
    }
  }
}

const { outputFiles } = await build({
  stdin: {
    resolveDir: root,
    loader: 'tsx',
    contents: `
      import { createElement, act } from 'react'
      import { createRoot } from 'react-dom/client'
      import { DispatchTimeline } from './src/renderer/src/components/task/DispatchTimeline'
      import {
        buildDispatchTimeline, collectDispatchTree, buildDispatchLane, buildDispatchWindow,
        axisPercent, formatAxisOffset, DISPATCH_LANE_STATE_LABELS
      } from './src/renderer/src/components/task/dispatchTimelineModel'
      import {
        T0, makeTask, closedFamily, mixedFamily, singleChildFamily, emptyFamily, childEvents
      } from './scripts/fixtures/dispatch-timeline/tasks'
      window.harness = {
        createElement, act, createRoot, DispatchTimeline,
        buildDispatchTimeline, collectDispatchTree, buildDispatchLane, buildDispatchWindow,
        axisPercent, formatAxisOffset, DISPATCH_LANE_STATE_LABELS,
        T0, makeTask, closedFamily, mixedFamily, singleChildFamily, emptyFamily, childEvents
      }
    `
  },
  bundle: true,
  write: false,
  jsx: 'automatic',
  platform: 'browser',
  format: 'iife',
  loader: { '.css': 'empty' },
  logLevel: 'silent'
})
window.eval(outputFiles[0].text)

const {
  createElement, createRoot, DispatchTimeline,
  buildDispatchTimeline, collectDispatchTree, buildDispatchLane, buildDispatchWindow,
  axisPercent, formatAxisOffset,
  T0, makeTask, closedFamily, mixedFamily, singleChildFamily, emptyFamily, childEvents
} = window.harness

const host = document.getElementById('app')
let appRoot = createRoot(host)
const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async (rounds = 5) => {
  await window.harness.act(async () => {
    for (let i = 0; i < rounds; i++) await sleep(0)
  })
}
const render = async (props) => {
  await window.harness.act(async () => {
    appRoot.render(createElement(DispatchTimeline, props))
    await sleep(0)
  })
  await settle()
}
const rerender = render
const unmountAll = async () => {
  await window.harness.act(async () => {
    appRoot.unmount()
    appRoot = createRoot(host)
  })
  eventCalls.length = 0
  eventHandlers.clear()
}
const click = async (node, label = '') => {
  assert.ok(node, `点击目标必须存在${label ? ` (${label})` : ''}`)
  await window.harness.act(async () => {
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await sleep(0)
  })
  await settle(2)
}
const deferred = () => {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}
const text = () => host.textContent ?? ''
const rows = () => [...host.querySelectorAll('.dtl-row')]
const toggles = () => [...host.querySelectorAll('.dtl-toggle')]
const pctClose = (actual, expected) => Math.abs(parseFloat(actual) - expected) < 1e-6
const clock = (ts) => {
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
const callsFor = (id) => eventCalls.filter((call) => call.id === id)
const pct = (offsetSeconds, spanSeconds) => (offsetSeconds / spanSeconds) * 100

try {
  // ============ 1. 模型单元断言：无派单/树收集/父行不虚构等待 ============
  assert.equal(collectDispatchTree(emptyFamily()[0], emptyFamily()), null, '无派单返回 null')
  assert.equal(buildDispatchTimeline(emptyFamily()[0], emptyFamily(), T0), null, '无派单模型为 null（不占位）')
  const closed = closedFamily()
  const closedModel = buildDispatchTimeline(closed[0], closed, T0)
  assert.ok(closedModel, 'closed 模型存在')
  assert.equal(closedModel.lanes.length, 3, '领队 + 2 队员三行')
  assert.deepEqual(closedModel.lanes.map((l) => l.taskId), ['dt_root', 'dt_w1', 'dt_w2'], '父子分行顺序')
  // 统一时间基准：窗口只由真实分段决定；父行 delegateDeliveredAt(140s) 不得延长窗口
  assert.deepEqual(
    { start: closedModel.window.start, end: closedModel.window.end, span: closedModel.window.spanMs },
    { start: T0, end: T0 + 130_000, span: 130_000 },
    '窗口 [T0, T0+130s]，父行交付时间不延长'
  )
  const repeated = closedFamily()
  repeated[0].dispatchLedger = { records: [{ childTaskId: 'dt_w1', attempts: { counts: { followup: 1 } } }] }
  const retried = buildDispatchTimeline(repeated[0], repeated, T0 + 140_000, [{ taskId: 'dt_root' }, { taskId: 'dt_root' }])
  assert.equal(retried.lanes[0].queueMs, null)
  assert.equal(retried.lanes[1].queueMs, null)
  assert.equal(retried.lanes[2].queueMs, closedModel.lanes[2].queueMs)
  const rootLane = closedModel.lanes[0]
  assert.equal(rootLane.role, 'root')
  assert.deepEqual(rootLane.segments.map((seg) => seg.kind), ['queue', 'run'], '父行只有排队+执行')
  assert.equal(rootLane.waitMs, null, '父行不虚构等待交付时长')
  const w1 = closedModel.lanes[1]
  assert.equal(w1.role, 'child')
  assert.deepEqual(w1.segments.map((seg) => seg.kind), ['queue', 'run', 'wait'], '子单三段')
  assert.deepEqual(
    { q: w1.queueMs, r: w1.runMs, w: w1.waitMs },
    { q: 10_000, r: 60_000, w: 15_000 },
    '子单排队/执行/等待交付时长'
  )
  assert.equal(w1.usageTotal, 3400, '用量取 input+output 与 totalTokens 大值')
  assert.deepEqual(closedModel.lanes[2].usageTotal, 0, '合法零保留 0，不当未知')
  assert.equal(closedModel.lanes[2].usageCostUsd, null, 'costUsd=0 且未回报 → 费用不可信不给')
  assert.equal(w1.usageCostUsd, 0.1234, 'costReported 费用可信')

  // 倒序时戳 → inconsistent，时长不给
  const reversedTask = makeTask({ id: 'rv', status: 'done', createdAt: T0, startedAt: T0 + 100_000, endedAt: T0 + 50_000 })
  const reversedLane = buildDispatchLane(reversedTask, 'child', 1, T0)
  assert.equal(reversedLane.state, 'inconsistent', '倒序 → 时序异常')
  assert.equal(reversedLane.runMs, null, '倒序不给执行时长')
  assert.equal(reversedLane.queueMs, null, '倒序不给排队时长')
  // 未启动：排队画到 now
  const pendingLane = buildDispatchLane(makeTask({ id: 'pd', status: 'queued', createdAt: T0 + 1000 }), 'child', 1, T0 + 5000)
  assert.equal(pendingLane.state, 'pending')
  assert.deepEqual(pendingLane.segments, [{ kind: 'queue', start: T0 + 1000, end: T0 + 5000 }], '未启动排队画到 now')
  // 轴定位钳制与偏移文案
  assert.equal(axisPercent(closedModel.window, T0 - 5000), 0, '轴前钳制 0%')
  assert.equal(axisPercent(closedModel.window, T0 + 999_999), 100, '轴后钳制 100%')
  assert.equal(formatAxisOffset(0), '00:00')
  assert.equal(formatAxisOffset(65_000), '01:05')
  assert.equal(formatAxisOffset(130_000), '02:10')
  assert.equal(formatAxisOffset(3_600_000 + 60_000), '1:01:00', '超一小时 h:mm:ss')
  assert.equal(buildDispatchWindow([], T0), null, '空泳道无轴')

  console.log('1) 模型单元断言通过')

  // ============ 2. 无派单不占位 + 打开面板不读事件 ============
  await render({ rootTask: emptyFamily()[0], task: emptyFamily()[0], tasks: emptyFamily(), onOpenTask: () => {} })
  assert.equal(text().trim(), '', '无派单渲染为空占位')
  assert.equal(eventCalls.length, 0, '无派单不读事件')
  await unmountAll()

  console.log('2) 无派单不占位通过')

  // ============ 3. closed 场景：父子分行 / 角色芯片 / 刻度 / 时间片百分比 / 用量 ============
  const closedTasks = closedFamily()
  const openedIds = []
  await render({ rootTask: closedTasks[0], task: closedTasks[0], tasks: closedTasks, onOpenTask: (id) => openedIds.push(id) })
  assert.equal(rows().length, 3, '渲染三行泳道')
  assert.ok(text().includes('最近一次执行'), '标注最近一次执行')
  assert.ok(text().includes('排队') && text().includes('执行') && text().includes('等待交付'), '图例三项')
  assert.ok(text().includes('最近 4 次尝试未记录各自的结束时间'), '局限说明入页脚')
  assert.deepEqual(
    [...host.querySelectorAll('.dtl-axis-tick')].map((tick) => tick.textContent),
    ['00:00', '01:05', '02:10'],
    '统一时间基准刻度 00:00/01:05/02:10'
  )
  const [rootRow, w1Row, w2Row] = rows()
  assert.ok(rootRow.classList.contains('is-done'), '领队行已完成态')
  assert.ok(w1Row.classList.contains('is-nested') && w2Row.classList.contains('is-nested'), '子单行嵌套缩进')
  assert.ok(w1Row.querySelector('.dtl-role--child').textContent === '队员 1', '队员序号芯片')
  assert.ok(rootRow.querySelector('.dtl-role--root').textContent === '领队', '领队角色芯片')
  // 用量三态：未知 / 3.4k+费用 / 合法零
  assert.ok(rootRow.querySelector('.dtl-usage').textContent.includes('用量未知'), 'usage 缺失显示未知')
  assert.ok(w1Row.querySelector('.dtl-usage').textContent.includes('3.4k Token'), 'token 人类可读')
  assert.ok(w1Row.querySelector('.dtl-usage').textContent.includes('$0.1234'), '可信费用展示')
  assert.equal(w2Row.querySelector('.dtl-usage').textContent.trim(), '0 Token', '合法零显示 0 Token')
  assert.ok(!w2Row.querySelector('.dtl-usage').textContent.includes('$'), '零费用不臆造 $')
  // 时间片：折叠时泳道条也在，百分比按统一轴精确落位（span=130s）
  for (const row of rows()) assert.ok(row.querySelector('.dtl-track'), '每行折叠时也有泳道条')
  const segsOf = (row) => [...row.querySelectorAll('.dtl-seg')]
  const segByKind = (row, kind) => segsOf(row).find((seg) => seg.classList.contains(`dtl-seg--${kind}`))
  const rootQueue = segByKind(rootRow, 'queue')
  const rootRun = segByKind(rootRow, 'run')
  assert.ok(rootQueue && rootRun, '领队行两段')
  assert.ok(!segByKind(rootRow, 'wait'), '父行无等待段（即便数据带 delegateDeliveredAt）')
  assert.ok(pctClose(rootQueue.style.left, pct(0, 130)) && pctClose(rootQueue.style.width, pct(5, 130)), '领队排队 0→5s')
  assert.ok(pctClose(rootRun.style.left, pct(5, 130)) && pctClose(rootRun.style.width, pct(125, 130)), '领队执行 5→130s')
  const w1Queue = segByKind(w1Row, 'queue')
  const w1Run = segByKind(w1Row, 'run')
  const w1Wait = segByKind(w1Row, 'wait')
  assert.ok(pctClose(w1Queue.style.left, pct(10, 130)) && pctClose(w1Queue.style.width, pct(10, 130)), 'w1 排队 10→20s')
  assert.ok(pctClose(w1Run.style.left, pct(20, 130)) && pctClose(w1Run.style.width, pct(60, 130)), 'w1 执行 20→80s')
  assert.ok(pctClose(w1Wait.style.left, pct(80, 130)) && pctClose(w1Wait.style.width, pct(15, 130)), 'w1 等待交付 80→95s')
  assert.ok(
    w1Row.querySelector('.dtl-track').getAttribute('aria-label').includes('排队 10s')
      && w1Row.querySelector('.dtl-track').getAttribute('aria-label').includes('执行 1m0s')
      && w1Row.querySelector('.dtl-track').getAttribute('aria-label').includes('等待交付 15s'),
    '泳道条 aria-label 含三段时长'
  )
  assert.equal(eventCalls.length, 0, '面板打开但未展开：零事件读取、不遍扫')
  // 导航：点击行头打开任务
  await click(w1Row.querySelector('.dtl-open'), 'w1 行头')
  assert.deepEqual(openedIds, ['dt_w1'], '行头点击触发 onOpenTask 打开任务')

  console.log('3) closed 场景（分行/刻度/时间片/用量/父行不虚构等待）通过')

  // ============ 4. 懒读：展开单行才读、缓存重跑、单行展开互斥 ============
  await unmountAll()
  const single = singleChildFamily({ id: 'lr_w1' })
  let eventsResolve
  eventHandlers.set('lr_w1', () => new Promise((resolve) => { eventsResolve = resolve }))
  await render({ rootTask: single[0], task: single[0], tasks: single, onOpenTask: () => {} })
  assert.equal(eventCalls.length, 0, '懒读场景初始零读取')
  const [sRootRow, sChildRow] = rows()
  await click(sChildRow.querySelector('.dtl-toggle'), '子单展开')
  assert.equal(eventCalls.length, 1, '展开一行恰好一次读取')
  assert.deepEqual({ id: eventCalls[0].id, afterSeq: eventCalls[0].afterSeq }, { id: 'lr_w1', afterSeq: 0 }, '按对应 id + afterSeq=0 读')
  assert.ok(text().includes('读取事件中'), 'loading 态可见')
  await window.harness.act(async () => {
    eventsResolve(childEvents(T0 + 10_000))
    await sleep(0)
  })
  await settle()
  assert.ok(text().includes(`${clock(T0 + 11_000)} 首条事件`), '里程碑：首条匹配事件')
  assert.ok(text().includes(`${clock(T0 + 19_000)} 回复完成`), '里程碑：回复完成时刻')
  assert.ok(text().includes('排队 5s') && text().includes('执行 30s') && text().includes('等待交付 10s'), '展开时长明细')
  // 折叠 → 收起隔离；重跑（再次展开同轮次）走缓存不重读
  await click(sChildRow.querySelector('.dtl-toggle'), '子单收起')
  assert.ok(!text().includes('回复完成'), '收起后详情隐藏')
  await click(sChildRow.querySelector('.dtl-toggle'), '子单重跑展开')
  assert.equal(callsFor('lr_w1').length, 1, '同轮次重跑走缓存，不重读')
  // 单行展开互斥：展开领队行收起子单行，只补读领队 id
  await click(sRootRow.querySelector('.dtl-toggle'), '领队展开')
  assert.equal(callsFor('lr_root').length, 1, '领队行按自身 id 读取一次')
  assert.equal(eventCalls.length, 2, '全程共两次懒读（不遍扫子单）')
  assert.ok(!text().includes('回复完成'), '切行后旧详情不残留（互斥单行展开）')
  assert.ok(text().includes('暂无事件记录'), '空事件态可见（领队无事件）')

  console.log('4) 懒读调用次数/缓存重跑/单行互斥通过')

  // ============ 5. 乱序切换：迟到响应按 seq 丢弃 ============
  await unmountAll()
  const mixed = mixedFamily()
  const slow = deferred()
  eventHandlers.set('mx_failed', () => slow.promise)
  await render({ rootTask: mixed[0], task: mixed[0], tasks: mixed, onOpenTask: () => {} })
  const mixedRows = rows()
  const failedRow = mixedRows.find((row) => row.querySelector('.dtl-state--failed'))
  const cancelledRow = mixedRows.find((row) => row.querySelector('.dtl-state--cancelled'))
  await click(failedRow.querySelector('.dtl-toggle'), '慢行展开')
  assert.ok(text().includes('读取事件中'), '慢行 loading')
  await click(cancelledRow.querySelector('.dtl-toggle'), '快行展开（互斥切走）')
  assert.ok(text().includes('暂无事件记录'), '快行就绪')
  await window.harness.act(async () => {
    slow.resolve(childEvents(T0))
    await sleep(0)
  })
  await settle()
  assert.ok(!text().includes(`${clock(T0 + 1000)} 首条事件`), '迟到响应不落地（seq 隔离）')
  assert.equal(callsFor('mx_failed').length, 1, '慢行只读一次')
  assert.equal(callsFor('mx_cancelled').length, 1, '快行只读一次')

  console.log('5) 乱序切换隔离通过')

  // ============ 6. 追问新轮次：roundKey 失效重读 + 展开中自动刷新 ============
  await unmountAll()
  const round1 = singleChildFamily({ id: 'lr_w1' })
  eventHandlers.set('lr_w1', () => Promise.resolve(childEvents(T0 + 10_000)))
  await render({ rootTask: round1[0], task: round1[0], tasks: round1, onOpenTask: () => {} })
  const r1Child = rows()[1]
  await click(r1Child.querySelector('.dtl-toggle'), '第一轮展开')
  assert.equal(callsFor('lr_w1').length, 1, '第一轮读取一次')
  await click(r1Child.querySelector('.dtl-toggle'), '收起')
  // 追问：覆盖 startedAt、清空 endedAt/delegateDeliveredAt（claim.ts:77,84 语义）
  const round2 = singleChildFamily({ id: 'lr_w1', status: 'running', startedAt: T0 + 40_000, endedAt: undefined, delegateDeliveredAt: undefined })
  await rerender({ rootTask: round2[0], task: round2[0], tasks: round2, onOpenTask: () => {} })
  const r2Child = rows()[1]
  assert.ok(r2Child.querySelector('.dtl-state--active'), '追问后子单为执行中')
  await click(r2Child.querySelector('.dtl-toggle'), '第二轮展开')
  assert.equal(callsFor('lr_w1').length, 2, '新轮次 roundKey 失效 → 重读')
  assert.ok(!text().includes('回复完成'), '新轮次不展示前轮 final')
  // 展开中轮次再变（第二轮完成交付）：自动失效重读，不需要用户收起再展开
  const round3 = singleChildFamily({ id: 'lr_w1' })
  await rerender({ rootTask: round3[0], task: round3[0], tasks: round3, onOpenTask: () => {} })
  await settle()
  assert.equal(callsFor('lr_w1').length, 3, '展开中进入新轮次自动重读一次')
  assert.ok(text().includes('回复完成'), '自动重读后详情就绪')

  console.log('6) 新轮次隔离与自动失效重读通过')

  await unmountAll()
  const long = singleChildFamily({ id: 'long', runId: 'old', eventCount: 9000 })
  const oldRead = deferred()
  eventHandlers.set('long', () => oldRead.promise)
  await render({ rootTask: long[0], task: long[0], tasks: long })
  await click(rows()[1].querySelector('.dtl-toggle'), '长记录展开')
  assert.equal(callsFor('long')[0].afterSeq, 8760, '按游标只取最近事件')
  const newer = singleChildFamily({ id: 'long', runId: 'new', eventCount: 9001 })
  eventHandlers.set('long', async () => [
    { ts: T0 + 11000, kind: 'error', execution: { runId: 'old' } },
    { ts: T0 + 12000, kind: 'final', execution: { runId: 'new' } }
  ])
  await rerender({ rootTask: newer[0], task: newer[0], tasks: newer })
  await settle()
  assert.equal(callsFor('long').length, 2, '时间戳相同也按 runId 更新，不等待旧轮次返回')
  oldRead.resolve([{ ts: T0 + 15000, kind: 'error' }])
  await settle()
  assert.ok(text().includes('回复完成') && !text().includes('出错'), '不显示旧轮次事件或迟到响应')

  // ============ 7. 失败与重试 ============
  await unmountAll()
  const retryTasks = singleChildFamily({ id: 'lr_w1' })
  let failNext = true
  eventHandlers.set('lr_w1', () => {
    if (failNext) {
      failNext = false
      return Promise.reject(new Error('IPC 桩失败'))
    }
    return Promise.resolve(childEvents(T0 + 10_000))
  })
  await render({ rootTask: retryTasks[0], task: retryTasks[0], tasks: retryTasks, onOpenTask: () => {} })
  const retryRow = rows()[1]
  await click(retryRow.querySelector('.dtl-toggle'), '失败场景展开')
  await settle()
  assert.ok(text().includes('事件读取失败') && text().includes('IPC 桩失败'), '失败态可见')
  const retryBtn = host.querySelector('.dtl-retry')
  assert.ok(retryBtn, '重试按钮存在')
  await click(retryBtn, '重试')
  assert.equal(callsFor('lr_w1').length, 2, '重试再读一次')
  assert.ok(text().includes('回复完成'), '重试后就绪')

  console.log('7) 失败与重试通过')

  // ============ 8. mixed 场景：六类状态芯片 + 用量未知 + 键盘可达 ============
  await unmountAll()
  const mixedTasks = mixedFamily()
  await render({ rootTask: mixedTasks[0], task: mixedTasks[0], tasks: mixedTasks, onOpenTask: () => {} })
  assert.equal(rows().length, 7, '领队 + 6 队员')
  const stateText = rows().map((row) => row.querySelector('.dtl-state').textContent).join('|')
  for (const label of ['执行中', '未启动', '待交付', '失败', '已取消', '时序异常']) {
    assert.ok(stateText.includes(label), `状态芯片含 ${label}`)
  }
  const unknownRow = rows().find((row) => row.querySelector('.dtl-usage').textContent.includes('用量未知'))
  assert.ok(unknownRow, '无 usage 队员显示用量未知')
  // 失败/取消行泳道条仍有执行段（降透明度由 CSS 类承担）
  assert.ok(rows().find((row) => row.classList.contains('is-failed'))?.querySelector('.dtl-seg--run'), '失败行执行段在')
  assert.ok(rows().find((row) => row.classList.contains('is-cancelled'))?.querySelector('.dtl-seg--run'), '取消行执行段在')
  // 时序异常行展开：警告文案，无精确时长
  const inconsistentRow = rows().find((row) => row.classList.contains('is-inconsistent'))
  await click(inconsistentRow.querySelector('.dtl-toggle'), '时序异常行展开')
  assert.ok(text().includes('时间戳缺失或倒序'), '时序异常警告可见')
  assert.ok(!text().includes('排队 '), '时序异常不给精确排队时长')
  assert.ok(text().includes('追问会覆盖执行时间'), '局限说明可见')
  // 键盘可达性：toggle 为原生 button、type=button、aria-expanded/aria-controls 联动
  for (const toggle of toggles()) {
    assert.equal(toggle.tagName, 'BUTTON', 'toggle 是按钮（原生 Enter/Space 可操作）')
    assert.equal(toggle.getAttribute('type'), 'button', 'type=button')
    const controls = toggle.getAttribute('aria-controls')
    assert.ok(controls && document.getElementById(controls), 'aria-controls 指向存在的详情区')
  }
  const expandedToggle = inconsistentRow.querySelector('.dtl-toggle')
  assert.equal(expandedToggle.getAttribute('aria-expanded'), 'true', '展开行 aria-expanded=true')
  expandedToggle.focus()
  assert.equal(document.activeElement, expandedToggle, 'toggle 可聚焦')
  await click(expandedToggle, '键盘路径收起')
  assert.equal(expandedToggle.getAttribute('aria-expanded'), 'false', '收起后 aria-expanded=false')
  // 活动行（mx_root 执行中）执行段画到 now：宽 ≥ 排队段且左缘在 0
  const activeRun = segByKind(rows()[0], 'run')
  assert.ok(parseFloat(activeRun.style.width) > 0, '执行中分段画到 now')

  console.log('8) mixed 状态/用量未知/键盘可达通过')

  // ============ 9. CSS 红线与窄抽屉断点（静态断言） ============
  const tsxText = fs.readFileSync(path.join(root, 'src/renderer/src/components/task/DispatchTimeline.tsx'), 'utf8')
  assert.ok(tsxText.includes("import './dispatch-timeline.css'"), 'CSS 组件内 import')
  const cssText = fs.readFileSync(path.join(root, 'src/renderer/src/components/task/dispatch-timeline.css'), 'utf8')
  assert.equal(/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(cssText), false, 'dispatch-timeline.css 严禁硬编码颜色')
  assert.equal(/font-size\s*:\s*\d+(?:\.\d+)?px/i.test(cssText), false, '严禁裸 px 字号')
  assert.ok(cssText.includes('@container (max-width: 360px)'), '含 320px 窄抽屉容器断点')
  for (const token of ['--status-queued', '--status-running', '--status-cancelled', '--bg-inset', '--text-dim', '--radius-md', '--space-2', '--text-micro']) {
    assert.ok(cssText.includes(`var(${token})`), `CSS 引用主题令牌 ${token}`)
  }
  assert.ok(cssText.includes('overflow-wrap'), '长任务名折行保护')
  for (const file of [
    'src/renderer/src/components/task/DispatchTimeline.tsx',
    'src/renderer/src/components/task/dispatchTimelineModel.ts',
    'src/renderer/src/components/task/dispatch-timeline.css',
    'src/renderer/src/components/task/RightDrawer.tsx'
  ]) {
    const lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n').length
    assert.ok(lines <= 1000, `${file} 行数 ${lines} ≤ 1000`)
  }

  console.log('9) CSS 令牌红线/窄抽屉断点/行数护栏通过')

  await unmountAll()
  console.log('smoke-dispatch-timeline: 模型/渲染/时间片/懒读/隔离/重试/键盘/CSS 全部通过')
} catch (error) {
  console.error('smoke-dispatch-timeline FAILED:', error.message)
  console.error(error.stack)
  process.exitCode = 1
} finally {
  // JSDOM/react-dom 冒烟必须在末尾显式退出，防止句柄悬挂阻塞队员验证
  await unmountAll().catch(() => {})
  appRoot = null
  window.close?.()
  dom.window.close?.()
}
process.exit(process.exitCode ?? 0)
